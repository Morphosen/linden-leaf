import { acquireSyncLock } from './locks.js'
import { PackCodecError, SCHEMA_MAJOR, coverContainsObject, decodePack, encodePack, gzipCompressBytes, parsePackObjectName, supportsPackMinor } from './codec.js'
import { assertEntityInLane } from './domain.js'
import { canonicalJson, dominatesPackMap, joinPackMaps } from './kernel.js'
import { VERIFIED_DELETE } from './transport.js'
import { checkpointPlan, chooseCompactionBatch, compactionThreshold, deletionGrace, isDeletionWitness, progressBook } from './compactor.js'
import { collectAssetReferences, fetchAssetReferences, uploadAssetReferences } from './assets.js'
import { generateCsprngId128 } from './repository.js'
import { INK_SCHEMA_MINOR, needInkEvents, planInkPublication } from './ink.js'

const COLD_INTERVAL_MS = 20 * 60 * 1000
const LANE_ORDER = ['main', 'hot', 'trans', 'ink']
/** @type {{mode: 'intervals', intervals: any[][]}} */
const EMPTY_COVER = { mode: 'intervals', intervals: [] }
const slotKey = obj => canonicalJson([obj.epoch, obj.lane, obj.streamId, obj.pubSeq])
const scopeMatches = (a, b) => a.libraryId === b.libraryId && a.epoch === b.epoch && a.endpointGeneration === b.endpointGeneration
const invalidPack = error => error instanceof PackCodecError || error.name === 'KernelValidationError'

export class EpochRecoveryRequired extends Error {
    constructor(currentEpoch, remoteEpoch) {
        super('Cloud synchronization advanced to epoch ' + remoteEpoch)
        this.name = 'EpochRecoveryRequired'
        this.currentEpoch = currentEpoch
        this.remoteEpoch = remoteEpoch
    }
}

export function findSlotConflicts(entries, previous = []) {
    const slots = new Map()
    const conflicts = new Set()
    for (const entry of [...previous, ...entries]) {
        const slot = slotKey(entry)
        const existing = slots.get(slot)
        if (existing && existing !== entry.sha256) conflicts.add(entry.streamId)
        slots.set(slot, entry.sha256)
    }
    return conflicts
}

export function isCovered(ref, witness, quarantined) {
    return witness.epoch === ref.epoch && witness.lane === ref.lane && witness.height > ref.height &&
        witness.canCompact !== false && witness.schemaMajor === SCHEMA_MAJOR && supportsPackMinor(witness.lane, witness.schemaMinor) &&
        (witness.lane !== 'ink' || witness.schemaMinor !== INK_SCHEMA_MINOR || witness.inkStandalone === true) &&
        coverContainsObject(witness.cover, ref, quarantined)
}

export class SyncV3Engine {
    constructor({ repo, store, projectionStores = [], projectionWriter = null, nativeCodec = null,
        initialize = null, now = Date.now, mobile = false, lock = acquireSyncLock, inkPromotionPolicy }) {
        this.repo = repo
        this.store = store
        this.projectionStores = [...new Set([...projectionStores, 'content_blocks'])]
        this.projectionWriter = projectionWriter
        this.nativeCodec = nativeCodec
        this.initialize = initialize
        this.now = now
        this.mobile = mobile
        this.lock = lock
        this.inkPromotionPolicy = inkPromotionPolicy
        this.cache = new Map()
    }

    async assertScope(context) {
        await context.assertHeld()
        if (!scopeMatches(await this.repo.ensureMeta(), context.core)) throw new Error('Synchronization endpoint or epoch changed')
        context.signal?.throwIfAborted()
    }

    async sync({ hotOnly = false, bookGen = null, force = false } = {}) {
        const first = await this.repo.ensureMeta()
        const result = await this.lock(first.libraryId, async lock => {
            await this.initialize?.()
            const core = await this.repo.ensureMeta()
            if (this.store.libraryId !== core.libraryId) throw new Error('Sync storage library is not active')
            const cold = force || !hotOnly || core.epochInitialization ||
                this.now() - (core.lastColdSyncAt || 0) >= COLD_INTERVAL_MS
            const lanes = (cold ? LANE_ORDER : ['hot']).filter(lane => core.selectiveSync?.[lane] !== false)
            const context = {
                ...lock, core, quarantine: new Set(core.quarantinedStreams || []),
                counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
            }
            const scans = new Map()
            for (const lane of lanes) scans.set(lane, await this.pullLane(lane, context))
            for (const [lane, scan] of scans) {
                await this.publishLane(lane, scan, context, cold ? null : bookGen)
                if (cold) await this.compactLane(lane, scan, context)
                await this.sweepDominatedObjects(lane, scan, context)
            }
            const epochSealed = await this.sealEpoch(scans, context)
            if (cold) await this.repo.setSyncOptions({ lastColdSyncAt: this.now() }, core)
            return { success: true, cold: Boolean(cold), epoch: core.epoch, epochSealed, ...context.counts, projection: context.projection || null }
        })
        return result.acquired ? result.value : { success: false, busy: true }
    }

    async sealEpoch(scans, context) {
        if (!context.core.epochInitialization || context.counts.deferred) return false
        const pending = await this.repo.getPendingForEndpoint()
        if (pending.some(row => row.purpose !== 'epoch-seal' && row.epoch === context.core.epoch)) return false
        for (const lane of scans.keys()) {
            if ((await this.repo.freezeLaneSnapshot(lane))?.stateMap.size) return false
        }
        for (const lane of ['main', 'hot']) {
            const scan = scans.get(lane)
            let sealed = false
            for (const ref of scan.refs) {
                const verified = await this.readPack(ref, context)
                if (verified?.unknownFields?.epochSeal?.previousEpoch === context.core.epochInitialization.previousEpoch) {
                    sealed = true
                    break
                }
            }
            if (sealed) continue
            const pending = await this.freezePack(lane, {
                height: 1, cover: EMPTY_COVER, stateMap: new Map(), extraMeta: { epochSeal: context.core.epochInitialization }
            }, context, { purpose: 'epoch-seal' })
            if (!await this.publishPending(pending, scan, context)) return false
        }
        await this.repo.setSyncOptions({ epochSealed: true }, context.core)
        return true
    }

    async list(lane, context, fresh = false) {
        const raw = await this.store.list(lane, { signal: context.signal, fresh })
        return raw.flatMap(ref => {
            const parsed = parsePackObjectName(ref.name)
            return parsed?.libraryId === context.core.libraryId && parsed.lane === lane ? [{ ...ref, ...parsed }] : []
        }).sort((a, b) => b.height - a.height || (lane === 'ink' ?
            a.streamId.localeCompare(b.streamId) || a.pubSeq - b.pubSeq : a.name.localeCompare(b.name)))
    }

    async verifyPack(bytes, ref) {
        const pack = await decodePack(bytes, {
            expectedSha256: ref.sha256, fileNameHint: ref.name, nativeCodec: this.nativeCodec
        })
        for (const key of pack.stateMap.keys()) assertEntityInLane(key, ref.lane)
        let required
        try { required = collectAssetReferences(pack.stateMap, pack.ink) } catch (error) {
            throw new PackCodecError(error.message, 'INVALID_BLOB_REF')
        }
        const advertised = new Map(pack.header.blobs.map(blob => [blob.digest, blob]))
        if (required.some(ref => advertised.get(ref.digest)?.size !== ref.size || advertised.get(ref.digest)?.kind !== ref.kind)) {
            throw new PackCodecError('Pack omitted synchronization block references', 'INVALID_BLOB_REF')
        }
        return { ...pack, fileName: ref.name }
    }

    async readPack(ref, context, { fresh = false } = {}) {
        try {
            let pack = fresh ? null : this.cache.get(ref.name)
            if (!pack) {
                const bytes = await this.store.get(ref.lane, ref, { signal: context.signal })
                if (!bytes) return null
                pack = await this.verifyPack(bytes, ref)
                this.cache.set(ref.name, pack)
                if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value)
            }
            return { ...pack, ref, physicalId: ref.id }
        } catch (error) {
            if (!invalidPack(error)) throw error
            context.counts.corrupt.push({ name: ref.name, code: error.code || error.name })
            return null
        }
    }

    async applyPack(pack, context) {
        if (pack.ink && !pack.canCompact) {
            context.counts.deferred++
            return false
        }
        let pendingAssets = []
        const required = collectAssetReferences(pack.stateMap, pack.ink).filter(blob => blob.kind !== 'book')
        if (required.length) {
            const { missing } = await fetchAssetReferences(this.repo, this.store, context.core, required, context.signal)
            pendingAssets = missing
        }
        const applied = await this.repo.receiveVerifiedPacks([{ ...pack, pendingAssets }], {
            ...context.core, extraStores: this.projectionStores, appliedAt: this.now(),
            projectionWriter: this.projectionWriter && (async (tx, updated, core) => {
                context.projection = await this.projectionWriter(tx, updated, core)
            })
        })
        context.counts.appliedPacks += applied.appliedPacks
        context.counts.appliedEntities += applied.appliedEntities
        context.counts.equivocations.push(...applied.equivocations)
        return applied.appliedPacks > 0
    }

    async pullLane(lane, context) {
        const applied = (await this.repo.getAppliedObjectsForEndpoint()).filter(row => row.lane === lane && row.epoch === context.core.epoch)
        const missingAssets = new Map(applied.flatMap(row => (row.pendingAssets || []).map(asset => [asset.digest, asset])))
        if (missingAssets.size) {
            const { downloaded } = await fetchAssetReferences(this.repo, this.store, context.core, missingAssets.values(), context.signal)
            if (downloaded && this.projectionWriter) context.projection = await this.repo.projectAll(this.projectionStores, this.projectionWriter)
        }
        const digests = new Set(applied.map(row => row.sha256))
        let refs = await this.list(lane, context)
        let needsRefresh = false
        for (let attempt = 0; attempt < 2; attempt++) {
            const latest = findSlotConflicts(refs, applied)
            for (const stream of latest) context.quarantine.add(stream)
            if (latest.size) await this.repo.setSyncOptions({ quarantinedStreams: [...latest] }, context.core)
            needsRefresh = false
            for (const ref of refs) {
                if (ref.epoch < context.core.epoch) continue
                const future = ref.epoch > context.core.epoch
                if (!future && (digests.has(ref.sha256) || lane !== 'ink' && applied.some(w => isCovered(ref, w, context.quarantine)))) continue
                const corruptCount = context.counts.corrupt.length
                const pack = await this.readPack(ref, context)
                if (!pack) {
                    if (context.counts.corrupt.length === corruptCount) needsRefresh = true
                    continue
                }
                if (future) {
                    if (pack.unknownFields?.epochSeal?.previousEpoch === ref.epoch - 1) {
                        throw new EpochRecoveryRequired(context.core.epoch, ref.epoch)
                    }
                    continue
                }
                if (await this.applyPack(pack, context)) {
                    digests.add(pack.sha256)
                    applied.push({ ...pack.header, sha256: pack.sha256, canCompact: pack.canCompact, inkStandalone: pack.ink?.standalone })
                }
            }
            if (!needsRefresh || attempt > 0) break
            refs = await this.list(lane, context, true)
        }
        if (lane === 'ink') {
            for (;;) {
                const { packs, waiting } = await this.repo.getReadyInkPacks(context.core)
                let progress = false
                for (const pack of packs) {
                    if (await this.applyPack(pack, context)) {
                        progress = true
                        applied.push({ ...pack.header, sha256: pack.sha256, canCompact: pack.canCompact, inkStandalone: false })
                    }
                }
                if (progress) continue
                context.counts.deferred += waiting + packs.length
                break
            }
        }
        if (needsRefresh) context.counts.deferred++
        return { refs: refs.filter(r => r.epoch === context.core.epoch), applied }
    }

    async freezePack(lane, plan, context, { purpose = 'data', streamId = this.repo.streamId, byteBudget = Infinity, replacesId = null } = {}) {
        const meta = await this.repo.ensureMeta()
        const pubSeq = (meta.pubSeqByLane?.[lane] || 0) + 1
        const refs = collectAssetReferences(plan.stateMap, plan.ink)
        const packed = await encodePack({ ...context.core, lane, streamId, pubSeq, ...plan, blobs: refs }, { nativeCodec: this.nativeCodec })
        if (packed.bytes.byteLength > byteBudget) return null
        if (refs.length) await uploadAssetReferences(this.repo, this.store, context.core, refs, context)
        await this.assertScope(context)
        const remotePhysicalId = await this.store.reserve(lane, packed.fileName, context)
        return await this.repo.persistFrozenPending({
            ...context.core, lane, streamId, pubSeq, purpose, height: packed.header.height, cover: packed.header.cover,
            sha256: packed.sha256, objectName: packed.fileName, bytes: packed.bytes,
            frozenDirtyRevs: plan.frozenDirtyRevs, remotePhysicalId, replacesId,
            promotedInkKeys: plan.ink ? [...plan.ink.G.keys()] : []
        })
    }

    async witnessFor(pack, scan, context) {
        for (const entry of scan.refs) {
            if (entry.height <= pack.header.height) continue
            const known = scan.applied.find(row => row.sha256 === entry.sha256)
            if (known && !isCovered({ ...pack.header, sha256: pack.sha256 }, known, context.quarantine)) continue
            const witness = await this.readPack(entry, context)
            if (witness && isDeletionWitness(witness, pack, context.quarantine)) return witness
        }
        return null
    }

    async publishPending(pending, scan, context) {
        const ref = { name: pending.objectName, id: pending.remotePhysicalId, lane: pending.lane, sha256: pending.sha256 }
        let confirmed = pending.attemptedAt == null ? null : await this.store.get(pending.lane, ref, { signal: context.signal })
        let physical = ref
        if (!confirmed && pending.attemptedAt != null) {
            const frozen = await this.verifyPack(pending.bytes, ref)
            const witness = await this.witnessFor(frozen, scan, context)
            if (witness && await this.applyPack(witness, context)) {
                const ack = await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: pending.sha256 })
                return ack.acked ? witness : null
            }
            if (this.store.deletePolicy === VERIFIED_DELETE && pending.retryCount >= 2 &&
                this.now() - pending.attemptedAt >= 30 * 60 * 1000 && pending.purpose === 'data') {
                const { height, cover, schemaMinor } = frozen.header
                const replacement = await this.freezePack(pending.lane, {
                    height, cover, schemaMinor, ink: frozen.ink, stateMap: frozen.stateMap, frozenDirtyRevs: pending.frozenDirtyRevs
                }, context, { streamId: generateCsprngId128(), replacesId: pending.id })
                return await this.publishPending(replacement, scan, context)
            }
        }
        if (!confirmed) {
            await this.assertScope(context)
            pending = await this.repo.updatePending(pending.id, {
                status: 'PUBLISHING', attemptedAt: pending.attemptedAt ?? this.now(), retryCount: (pending.retryCount || 0) + 1
            })
            physical = await this.store.put(pending.lane, ref.name, pending.bytes, { id: ref.id, signal: context.signal })
            if (physical.id && physical.id !== ref.id) await this.repo.updatePending(pending.id, { remotePhysicalId: physical.id })
            confirmed = await this.store.get(pending.lane, physical, { signal: context.signal })
        }
        if (!confirmed) { context.counts.deferred++; return null }
        const verified = { ...await this.verifyPack(confirmed, ref), physicalId: physical.id, ref: physical }
        if (!await this.applyPack(verified, context)) return null
        const ack = await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: verified.sha256 })
        if (!ack.acked) return null
        context.counts.published++
        return verified
    }

    async publishLane(lane, scan, context, bookGen) {
        const pendingRows = (await this.repo.getPendingForEndpoint()).filter(row =>
            row.lane === lane && (row.epoch || context.core.epoch) === context.core.epoch && row.status !== 'SUPERSEDED')
        for (const pending of pendingRows) if (!await this.publishPending(pending, scan, context)) return

        for (let pass = 0; pass < (bookGen ? 1 : 16); pass++) {
            const frozen = await this.repo.freezeLaneSnapshot(lane, { bookGen, maxEntities: 64 })
            if (!frozen?.stateMap.size) break
            let plan = { height: 0, cover: /** @type {import('./codec.js').PackCover} */ (EMPTY_COVER),
                stateMap: frozen.stateMap, frozenDirtyRevs: frozen.frozenDirtyRevs }
            if (lane === 'hot') {
                const book = progressBook(frozen.stateMap)
                const previous = []
                for (const ref of scan.refs.slice(0, 32)) {
                    if (scan.applied.some(w => isCovered(ref, w, context.quarantine))) continue
                    const pack = await this.readPack(ref, context)
                    if (pack?.canCompact && progressBook(pack.stateMap) === book &&
                        dominatesPackMap(frozen.stateMap, pack.stateMap)) previous.push(pack)
                }
                const rolled = checkpointPlan(previous, context.quarantine)
                if (rolled) plan = { ...plan, height: rolled.height, cover: rolled.cover }
            }
            let pending
            for (;;) {
                try {
                    if (lane === 'ink') {
                        const { events, durablePromotions, known } = await this.repo.getInkPublicationInputs(plan.stateMap, context.core)
                        const ink = await planInkPublication(plan.stateMap, events, durablePromotions, known,
                            gzipCompressBytes, this.inkPromotionPolicy)
                        if (!ink) { context.counts.deferred++; return }
                        plan = { ...plan, ink, schemaMinor: INK_SCHEMA_MINOR }
                    }
                    pending = await this.freezePack(lane, plan, context)
                    break
                } catch (error) {
                    if (error.code !== 'LIMIT_EXCEEDED' || plan.stateMap.size < 2) throw error
                    const keep = Math.floor(plan.stateMap.size / 2)
                    plan = { ...plan, height: 0, cover: EMPTY_COVER, stateMap: new Map([...plan.stateMap].slice(0, keep)), frozenDirtyRevs: plan.frozenDirtyRevs.slice(0, keep) }
                }
            }
            if (!await this.publishPending(pending, scan, context)) break
        }
    }

    async compactLane(lane, scan, context) {
        const hot = lane === 'hot'
        const roots = scan.refs.filter(ref => !scan.applied.some(w => isCovered(ref, w, context.quarantine)))
        const threshold = hot ? (this.mobile ? 48 : 24) : compactionThreshold(this.repo.streamId, this.mobile)
        if (roots.length < threshold) return
        const fresh = await this.list(lane, context, true)
        const live = new Set(fresh.map(r => r.id + '\0' + r.name))
        const selected = chooseCompactionBatch(roots.filter(ref => live.has(ref.id + '\0' + ref.name)),
            threshold, { hot, now: this.now(), applied: scan.applied })
        if (!selected) return
        const packs = []
        for (const ref of selected.batch) {
            const pack = await this.readPack(ref, context)
            if (pack?.canCompact) packs.push(pack)
        }
        if (packs.length < threshold) return
        let plan = checkpointPlan(packs, context.quarantine, { crossBook: hot })
        let byteBudget = selected.maxCompressedBytes
        if (!plan && lane === 'ink') {
            const merged = joinPackMaps(packs.map(pack => pack.stateMap), { quarantineOnEquivocation: true })
            if (merged.equivocations.length) return
            const needed = new Set([...needInkEvents(merged.stateMap).values()].flatMap(keys => [...keys]))
            const removeProvided = pack => {
                for (const map of [pack.ink?.G, pack.ink?.I]) for (const key of map?.keys() || []) needed.delete(key)
            }
            for (const pack of packs) removeProvided(pack)
            const selectedNames = new Set(packs.map(pack => pack.fileName))
            const donors = roots.filter(ref => live.has(ref.id + '\0' + ref.name) && !selectedNames.has(ref.name))
                .sort((a, b) => b.height - a.height || b.size - a.size).slice(0, 64)
            for (const ref of donors) {
                if (!needed.size) break
                if (ref.height > 0 && ref.size > 64 * 1024 && this.now() - (ref.modifiedAt || this.now()) < 30 * 60 * 1000) continue
                const pack = await this.readPack(ref, context)
                if (!pack?.canCompact) continue
                const before = needed.size
                removeProvided(pack)
                if (needed.size === before) continue
                packs.push(pack)
                byteBudget += Math.floor(pack.compressedByteLength * 0.9)
            }
            if (!needed.size) plan = checkpointPlan(packs, context.quarantine)
        }
        if (!plan) return
        try {
            const pending = await this.freezePack(lane, plan, context, {
                purpose: 'checkpoint', byteBudget
            })
            if (pending && await this.publishPending(pending, scan, context)) context.counts.compacted++
        } catch (error) {
            if (error.code !== 'LIMIT_EXCEEDED') throw error
        }
    }

    async sweepDominatedObjects(lane, scan, context) {
        if (context.core.autoCleanup === false || this.store.deletePolicy !== VERIFIED_DELETE ||
            !LANE_ORDER.includes(lane) || context.counts.removed >= 8) return
        const grace = deletionGrace(scan.refs.length)
        const aged = scan.applied.filter(row => row.canCompact && row.appliedAt != null &&
            this.now() - row.appliedAt >= grace && row.physicalId)
        if (!aged.length || !scan.refs.some(ref => aged.some(w => isCovered(ref, w, context.quarantine)))) return

        const listing = await this.list(lane, context, true)
        const detected = findSlotConflicts(listing, scan.applied)
        for (const stream of detected) context.quarantine.add(stream)
        if (detected.size) await this.repo.setSyncOptions({ quarantinedStreams: [...detected] }, context.core)
        const byId = new Map(listing.filter(ref => ref.id).map(ref => [ref.id, ref]))
        const verifiedWitnesses = new Map()

        for (const candidate of listing) {
            if (context.counts.removed >= 8) return
            if (!candidate.id || candidate.epoch !== context.core.epoch) continue
            const durable = aged.find(w => {
                const current = byId.get(w.physicalId)
                return w.physicalId !== candidate.id && current?.sha256 === w.sha256 &&
                    this.now() - Math.max(current.modifiedAt || 0, w.appliedAt) >= grace &&
                    isCovered(candidate, w, context.quarantine)
            })
            if (!durable) continue
            let witness = verifiedWitnesses.get(durable.physicalId)
            if (witness === undefined) {
                witness = await this.readPack(byId.get(durable.physicalId), context, { fresh: true })
                verifiedWitnesses.set(durable.physicalId, witness)
            }
            const input = await this.readPack(candidate, context, { fresh: true })
            if (!witness || !input || !isDeletionWitness(witness, input, context.quarantine)) continue
            await this.assertScope(context)
            if ((await this.repo.ensureMeta()).autoCleanup === false) return
            // Only the exact physical object read and proven above is eligible.
            if (await this.store.remove(lane, candidate, { signal: context.signal })) context.counts.removed++
        }
    }
}
