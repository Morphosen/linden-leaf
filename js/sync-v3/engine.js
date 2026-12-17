import { matchesActiveScope } from './binding.js'
import { acquireSyncLock } from './locks.js'
import { generateCsprngId128 } from './repository.js'
import { DEFAULT_PACK_LIMITS, PackCodecError, SCHEMA_MAJOR, coverContainsObject, decodePack, encodePack, gzipCompressBytes, parsePackObjectName, supportsPackMinor } from './codec.js'
import { assertEntityInLane } from './domain.js'
import { canonicalJson, joinPackMaps } from './kernel.js'
import { NO_AUTO_DELETE, VERIFIED_DELETE } from './transport.js'
import { checkpointPlan, chooseCompactionBatch, compactionThreshold, deletionGrace, isDeletionWitness, planAdaptiveCheckpoint } from './compactor.js'
import { collectAssetReferences, fetchAssetReferences, uploadAssetReferences } from './assets.js'
import { queryFinalSyncOutcome } from './conflicts.js'
import { INK_SCHEMA_MINOR, needInkEvents, planInkPublication } from './ink.js'

const COLD_INTERVAL_MS = 20 * 60 * 1000
const MAX_PULL_BATCH_PACKS = 16
const MAX_PULL_BATCH_BYTES = 1024 * 1024
const LANE_ORDER = ['main', 'hot', 'trans', 'ink']
/** @type {{mode: 'exact', exact: any[]}} */
const EMPTY_COVER = { mode: 'exact', exact: [] }
const slotKey = obj => canonicalJson([obj.lane, obj.streamId, obj.pubSeq])
const invalidPack = error => error instanceof PackCodecError || error.name === 'KernelValidationError'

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

export function evaluateSyncCompletion({ work, counts, activeQuarantine = [], includePending = true } = {}) {
    const reasons = []
    if (includePending && (work?.remainingDirty || 0) > 0) reasons.push('remaining_dirty')
    if (includePending && (work?.remainingPending || 0) > 0) reasons.push('remaining_pending')
    if ((work?.missingAssets || 0) > 0) reasons.push('missing_assets')
    if ((work?.deferredInk || 0) > 0) reasons.push('deferred_ink')
    if ((counts?.deferred || 0) > 0) reasons.push('deferred_packs')
    if ((counts?.corrupt?.length || 0) > 0) reasons.push('corrupt_pack')
    if ((counts?.equivocations?.length || 0) > 0) reasons.push('equivocation')
    if ((activeQuarantine?.length || 0) > 0) reasons.push('slot_conflict')
    return { complete: reasons.length === 0, reasons }
}

export function isCovered(ref, witness, quarantined) {
    return witness.lane === ref.lane && witness.height > ref.height &&
        witness.canCompact !== false && witness.schemaMajor === SCHEMA_MAJOR && supportsPackMinor(witness.lane, witness.schemaMinor) &&
        (witness.lane !== 'ink' || witness.schemaMinor !== INK_SCHEMA_MINOR || witness.inkStandalone === true) &&
        coverContainsObject(witness.cover, ref, quarantined)
}

const PACK_CACHE_SIZE = 12
const SWEEP_LIMIT = 8
// Native WebDAV charges five units for a PUT. Keep room for a conflict read and confirmation.
const CHECKPOINT_COST = 5 + 1 + 1
const maintenanceCursors = new WeakMap()

function cursorFor(store) {
    const key = store?.budget ?? store
    if (!key || typeof key !== 'object') return { lane: 0, after: new Map() }
    if (!maintenanceCursors.has(key)) {
        maintenanceCursors.set(key, { lane: 0, after: new Map() })
    }
    return maintenanceCursors.get(key)
}

// Narrow the search by digest only. isCovered still decides the full slot, schema
// and ink semantics, including interval covers from previously applied packs.
function coverageLookup(rows, quarantine) {
    const exact = new Map()
    const intervals = []
    for (const row of rows) {
        if (!row.height || row.canCompact === false) continue
        if (row.cover?.mode !== 'exact') {
            intervals.push(row)
            continue
        }
        for (const [, , , digest] of row.cover.exact) {
            if (!exact.has(digest)) exact.set(digest, [])
            exact.get(digest).push(row)
        }
    }
    return ref => {
        const candidates = exact.get(ref.sha256) || []
        return (intervals.length ? candidates.concat(intervals) : candidates)
            .filter(row => isCovered(ref, row, quarantine))
    }
}

function maintenanceCapacity(store) {
    return store.maintenanceCapacity?.() ?? Infinity
}

function hasRoom(store, context, cost) {
    if (maintenanceCapacity(store) >= cost) return true
    context.counts.maintenanceDeferred = true
    return false
}

function canRemove(store, lane, ref) {
    return Boolean(ref.id) && (store.canRemove?.(lane, ref) ?? true)
}

export class SyncV3Engine {
    constructor({ repo, store, projectionStores = [], projectionWriter = null, nativeCodec = null,
        initialize = null, now = Date.now, mobile = false, lock = acquireSyncLock, inkPromotionPolicy,
        endpointGeneration = null, bindingRevision = null, abortSignal = null }) {
        this.repo = repo
        this.store = store
        this.maintenanceStore = store?.forMaintenance?.() ?? store
        this.endpointGeneration = endpointGeneration
        this.bindingRevision = bindingRevision
        this.abortSignal = abortSignal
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
        if (this.abortSignal?.aborted) {
            throw Object.assign(new Error('Synchronization session aborted'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        await context.assertHeld()
        if (!matchesActiveScope(await this.repo.ensureMeta(), context.core)) {
            throw Object.assign(new Error('Synchronization endpoint or epoch changed'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        context.signal?.throwIfAborted()
    }

    async sync({ hotOnly = false, bookGen = null, force = false, pullOnly = false } = {}) {
        if (this.abortSignal?.aborted) {
            throw Object.assign(new Error('Synchronization session aborted'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        const first = await this.repo.ensureMeta()
        if (this.bindingRevision != null && (first.bindingRevision || 1) !== this.bindingRevision) {
            throw Object.assign(new Error('Synchronization binding changed'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        const result = await this.lock(first.libraryId, async lock => {
            if (this.abortSignal?.aborted) {
                throw Object.assign(new Error('Synchronization session aborted'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            const core = await this.repo.ensureMeta()
            if (core.pendingBinding || this.store.libraryId !== core.libraryId ||
                (this.endpointGeneration && this.endpointGeneration !== core.endpointGeneration) ||
                (this.bindingRevision != null && (core.bindingRevision || 1) !== this.bindingRevision)) {
                throw Object.assign(new Error('Sync storage library is not active'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            const context = {
                ...lock, core, maintenance: new Map(), quarantine: new Set(core.quarantinedStreams || []),
                activeQuarantine: new Set(),
                touchedEntityKeys: new Set(),
                retiredBookIds: new Set(),
                counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
            }
            const cold = force || !hotOnly
            const coldDue = !cold && this.now() - (core.lastColdSyncAt || 0) >= COLD_INTERVAL_MS
            context.cold = cold
            if (cold && core.baselinePending) {
                while (await this.repo.publishBaselineBatch(core)) await this.assertScope(context)
            }
            const lanes = (cold ? LANE_ORDER : ['hot']).filter(lane => core.selectiveSync?.[lane] !== false)
            const skippedLanes = cold ? LANE_ORDER.filter(lane => !lanes.includes(lane)) : []
            const scans = new Map()
            for (const lane of lanes) {
                await this.assertScope(context)
                scans.set(lane, await this.pullLane(lane, context))
            }
            // A staged join owns an isolated local replica, never a remote publication.
            if (pullOnly) {
                const work = await this.repo.countRemainingWork(lanes, core)
                const activeQuarantinedStreams = [...context.activeQuarantine]
                const completion = evaluateSyncCompletion({ work, counts: context.counts, activeQuarantine: activeQuarantinedStreams, includePending: false })
                return {
                    success: true,
                    complete: completion.complete,
                    status: completion.complete ? 'complete' : 'partial',
                    partialReasons: completion.reasons,
                    activeQuarantinedStreams,
                    ...context.counts
                }
            }
            for (const [lane, scan] of scans) {
                await this.assertScope(context)
                await this.publishLane(lane, scan, context, cold ? null : bookGen)
                await this.assertScope(context)
            }
            if (cold) await this.maintain(scans, context)
            if (cold) await this.repo.setSyncOptions({ lastColdSyncAt: this.now() }, core)
            const laneWork = await this.repo.countRemainingWork(lanes, core)
            const projection = (context.touchedEntityKeys.size > 0 || context.retiredBookIds.size > 0)
                ? (typeof this.repo._openDb === 'function'
                    ? await queryFinalSyncOutcome(this.repo, {
                        touchedEntityKeys: [...context.touchedEntityKeys],
                        retiredBookIds: [...context.retiredBookIds]
                    })
                    : (context.projection || null))
                : null
            const activeQuarantinedStreams = [...context.activeQuarantine]
            const completion = evaluateSyncCompletion({ work: laneWork, counts: context.counts, activeQuarantine: activeQuarantinedStreams, includePending: true })
            const complete = completion.complete
            return {
                success: true,
                status: complete ? 'complete' : 'partial',
                complete,
                bindingRevision: core.bindingRevision || 1,
                partialReasons: completion.reasons,
                activeQuarantinedStreams,
                quarantinedStreams: [...context.quarantine],
                remainingDirty: laneWork.remainingDirty,
                remainingPending: laneWork.remainingPending,
                missingAssets: laneWork.missingAssets,
                deferredInk: laneWork.deferredInk,
                skippedLanes,
                cold: Boolean(cold), coldDue,
                ...context.counts,
                touchedEntityKeys: [...context.touchedEntityKeys],
                retiredBookIds: [...context.retiredBookIds],
                projection
            }
        })
        return result.acquired ? result.value : { success: false, busy: true }
    }

    async maintain(scans, context) {
        const store = this.maintenanceStore
        const cursor = cursorFor(this.store)
        const order = [...scans.keys()]
        // Rotate the first lane across sessions sharing this endpoint. A busy
        // main lane must not monopolize a small budget or the global sweep cap.
        const first = cursor.lane % Math.max(1, order.length)
        cursor.lane = first + 1
        context = { ...context, store }
        for (const lane of order.slice(first).concat(order.slice(0, first))) {
            const scan = scans.get(lane)
            await this.assertScope(context)
            try {
                let stillPending = false
                for (const pending of context.maintenance.get(lane) || []) {
                    if (!hasRoom(store, context, CHECKPOINT_COST + 1)) {
                        stillPending = true
                        break
                    }
                    if (!await this.publishPending(pending, scan, context)) stillPending = true
                }
                if (!stillPending) await this.compactLane(lane, scan, context)
                await this.assertScope(context)
                await this.sweepDominatedObjects(lane, scan, context)
            } catch (error) {
                await this.assertScope(context)
                if (error.code === 'SYNC_SCOPE_CHANGED' || error.name === 'AbortError') throw error
                if (error.isLocalBudget) {
                    context.counts.maintenanceDeferred = true
                    break
                }
                context.counts.maintenanceErrors ??= []
                context.counts.maintenanceErrors.push({ lane, code: error.code || error.name, status: error.status })
                if (error.status === 429 || error.status === 503) break
            }
        }
    }

    async list(lane, context, fresh = false) {
        const raw = await (context.store ?? this.store).list(lane, { signal: context.signal, fresh })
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
                const bytes = await (context.store ?? this.store).get(ref.lane, ref, { signal: context.signal })
                if (!bytes) return null
                pack = await this.verifyPack(bytes, ref)
                this.cache.set(ref.name, pack)
                if (this.cache.size > PACK_CACHE_SIZE) this.cache.delete(this.cache.keys().next().value)
            }
            return { ...pack, ref, physicalId: ref.id }
        } catch (error) {
            if (!invalidPack(error)) throw error
            context.counts.corrupt.push({ name: ref.name, code: error.code || error.name })
            return null
        }
    }

    async applyBatch(packs, digests, applied, context, extraRepoOpts = {}) {
        if (!packs.length) return []
        const batchWithAssets = []
        const batchDownloadedDigests = []
        for (const pack of packs) {
            let pendingAssets = []
            const required = collectAssetReferences(pack.stateMap, pack.ink).filter(blob => blob.kind !== 'book')
            if (required.length) {
                const { missing, downloadedDigests = [] } = await fetchAssetReferences(
                    this.repo, context.store ?? this.store, context.core, required, context.signal
                )
                pendingAssets = missing
                for (const d of downloadedDigests) batchDownloadedDigests.push(d)
            }
            batchWithAssets.push({ ...pack, pendingAssets })
        }
        await this.assertScope(context)
        const res = await this.repo.receiveVerifiedPacks(batchWithAssets, {
            ...context.core,
            ...extraRepoOpts,
            extraStores: this.projectionStores,
            appliedAt: this.now(),
            downloadedDigests: batchDownloadedDigests,
            projectionWriter: this.projectionWriter && (async (tx, updated, core, projOpts) => {
                const out = await this.projectionWriter(tx, updated, core, projOpts)
                if (typeof this.repo._openDb !== 'function' && out) context.projection = out
                return out
            })
        })
        if (context.touchedEntityKeys) {
            for (const k of res.touchedEntityKeys || []) context.touchedEntityKeys.add(k)
        }
        if (context.retiredBookIds) {
            for (const id of res.explicitlyRetiredBookIds || []) context.retiredBookIds.add(id)
        }
        context.lastAckResult = res.ackResult ?? null
        context.counts.appliedPacks += res.appliedPacks
        context.counts.appliedEntities += res.appliedEntities
        context.counts.equivocations.push(...res.equivocations)
        const results = res.packResults || []
        for (const pr of results) {
            if (pr.applied) {
                if (pr.sha256) digests?.add(pr.sha256)
                applied?.push({ ...pr.header, fileName: pr.fileName || undefined, sha256: pr.sha256, canCompact: pr.canCompact, inkStandalone: pr.inkStandalone, ...(pr.hotBookGen !== undefined ? { hotBookGen: pr.hotBookGen } : {}) })
            }
        }
        return results
    }

    async applyPack(pack, context, digests = new Set(), applied = [], extraRepoOpts = {}) {
        if (pack.ink && !pack.canCompact) {
            context.counts.deferred++
            return false
        }
        const results = await this.applyBatch([pack], digests, applied, context, extraRepoOpts)
        return Boolean(results[0]?.applied)
    }

    async pullLane(lane, context) {
        const applied = await this.repo.getAppliedObjectsForEndpoint(
            context.core.libraryId, context.core.endpointGeneration, { epoch: context.core.epoch, lane }
        )
        const missingAssets = new Map(applied.flatMap(row => (row.pendingAssets || []).map(asset => [asset.digest, asset])))
        if (missingAssets.size) {
            const hasAtomicAssetCommit = typeof this.repo.commitDownloadedAssetsAndProject === 'function'
            const knownBlocks = typeof this.repo.getContentBlocks === 'function'
                ? await this.repo.getContentBlocks([...missingAssets.keys()])
                : new Map()
            const alreadyDurable = [...missingAssets.keys()].filter(d => knownBlocks.has(d))
            const remoteNeed = [...missingAssets.values()].filter(a => !knownBlocks.has(a.digest))
            const { downloaded, downloadedDigests = [], downloadedBlocks = [] } = remoteNeed.length
                ? await fetchAssetReferences(this.repo, context.store ?? this.store, context.core, remoteNeed, context.signal, { persist: !hasAtomicAssetCommit })
                : { downloaded: 0, downloadedDigests: [], downloadedBlocks: [] }
            const resolvedDigests = [...new Set([...alreadyDurable, ...downloadedDigests])]
            if (resolvedDigests.length > 0 && this.projectionWriter) {
                if (hasAtomicAssetCommit) {
                    const commitOut = await this.repo.commitDownloadedAssetsAndProject(downloadedBlocks, context.core, {
                        projectionStores: this.projectionStores,
                        projectionWriter: this.projectionWriter,
                        resolvedDigests
                    })
                    for (const k of commitOut?.touchedEntityKeys || []) context.touchedEntityKeys?.add(k)
                    for (const id of commitOut?.explicitlyRetiredBookIds || []) context.retiredBookIds?.add(id)
                } else if (downloaded) {
                    const out = await this.repo.projectAll(this.projectionStores, this.projectionWriter, {
                        downloadedDigests, pruneMissing: false
                    })
                    if (out && typeof this.repo._openDb !== 'function') context.projection = out
                }
            }
        }
        const digests = new Set(applied.map(row => row.sha256))
        let refs = await this.list(lane, context)
        let needsRefresh = false
        context.activeQuarantine ??= new Set()
        for (let attempt = 0; attempt < 2; attempt++) {
            const latest = findSlotConflicts(refs, applied)
            for (const stream of latest) {
                context.quarantine.add(stream)
                context.activeQuarantine.add(stream)
            }
            if (latest.size) await this.repo.setSyncOptions({ quarantinedStreams: [...latest] }, context.core)
            needsRefresh = false

            let batch = []
            let batchBytes = 0
            const checkpoints = applied.filter(w =>
                w.height > 0 && w.canCompact !== false &&
                (lane !== 'ink' || w.inkStandalone === true) &&
                !context.quarantine.has(w.streamId)
            )
            const flushBatch = async () => {
                if (!batch.length) return
                const currentBatch = batch
                batch = []
                batchBytes = 0
                const beforeLen = applied.length
                await this.applyBatch(currentBatch, digests, applied, context)
                for (let i = beforeLen; i < applied.length; i++) {
                    const row = applied[i]
                    if (row && row.height > 0 && row.canCompact !== false &&
                        (lane !== 'ink' || row.inkStandalone === true) &&
                        !context.quarantine.has(row.streamId)) {
                        checkpoints.push(row)
                    }
                }
            }

            for (const ref of refs) {
                if (digests.has(ref.sha256) || (lane !== 'ink' && checkpoints.some(w => isCovered(ref, w, context.quarantine)))) continue
                const corruptCount = context.counts.corrupt.length
                const pack = await this.readPack(ref, context)
                if (!pack) {
                    if (context.counts.corrupt.length === corruptCount) needsRefresh = true
                    continue
                }
                if (pack.ink && !pack.canCompact) {
                    context.counts.deferred++
                    continue
                }
                batch.push(pack)
                batchBytes += pack.rawByteLength || pack.compressedByteLength || pack.bytes?.byteLength || 1024
                const isCheckpointPack = pack.header.height > 0 && pack.canCompact && (lane !== 'ink' || pack.ink?.standalone)
                if (isCheckpointPack || batch.length >= MAX_PULL_BATCH_PACKS || batchBytes >= MAX_PULL_BATCH_BYTES) {
                    await flushBatch()
                }
            }
            await flushBatch()
            if (!needsRefresh || attempt > 0) break
            refs = await this.list(lane, context, true)
        }
        if (lane === 'ink') {
            for (;;) {
                const { packs, waiting } = await this.repo.getReadyInkPacks(context.core)
                let progress = false
                for (const pack of packs) {
                    if (await this.applyPack(pack, context, digests, applied)) {
                        progress = true
                    }
                }
                if (progress) continue
                context.counts.deferred += waiting + packs.length
                break
            }
        }
        if (needsRefresh) context.counts.deferred++
        return { refs, applied, digests }
    }

    async freezePack(lane, plan, context, { purpose = 'data', streamId = this.repo.streamId, byteBudget = Infinity, replacesId = null } = {}) {
        const store = context.store ?? this.store
        await this.assertScope(context)
        const meta = await this.repo.ensureMeta()
        const pubSeq = (meta.pubSeqByLane?.[lane] || 0) + 1
        const refs = collectAssetReferences(plan.stateMap, plan.ink)
        const packed = await encodePack({ ...context.core, lane, streamId, pubSeq, ...plan, blobs: refs }, { nativeCodec: this.nativeCodec })
        if (packed.bytes.byteLength > byteBudget) return null
        if (refs.length) {
            await uploadAssetReferences(this.repo, store, context.core, refs, {
                ...context,
                beforePut: () => this.assertScope(context)
            })
        }
        await this.assertScope(context)
        const remotePhysicalId = typeof store.reserve === 'function'
            ? await store.reserve(lane, packed.fileName, context)
            : null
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
        const store = context.store ?? this.store
        const ref = { name: pending.objectName, id: pending.remotePhysicalId, lane: pending.lane, sha256: pending.sha256 }
        const hasDurableReceipt = (scan?.applied || []).some(row =>
            row && row.sha256 === pending.sha256 && row.lane === pending.lane &&
            row.streamId === pending.streamId && row.pubSeq === pending.pubSeq
        )
        if (hasDurableReceipt) {
            const ack = await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: pending.sha256 })
            if (!ack.acked) return null
            context.counts.published++
            return { sha256: pending.sha256, header: pending, ref, physicalId: pending.remotePhysicalId }
        }
        let confirmed = pending.attemptedAt == null ? null : await store.get(pending.lane, ref, { signal: context.signal })
        let physical = ref
        if (!confirmed && pending.attemptedAt != null) {
            const frozen = await this.verifyPack(pending.bytes, ref)
            const witness = await this.witnessFor(frozen, scan, context)
            if (witness) {
                context.lastAckResult = null
                if (await this.applyPack(witness, context, undefined, scan?.applied || [], {
                    ackPendingId: pending.id, confirmedSha256: pending.sha256
                })) {
                    const ack = context.lastAckResult || await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: pending.sha256 })
                    return ack.acked ? witness : null
                }
            }
            if (this.store.deletePolicy === VERIFIED_DELETE && pending.retryCount >= 2 &&
                this.now() - pending.attemptedAt >= 30 * 60 * 1000 && pending.purpose === 'data') {
                const { height, cover, schemaMinor } = frozen.header
                const replacement = await this.freezePack(pending.lane, {
                    height, cover, schemaMinor, ink: frozen.ink, stateMap: frozen.stateMap, frozenDirtyRevs: pending.frozenDirtyRevs
                }, context, { streamId: generateCsprngId128(), replacesId: pending.id })
                return await this.publishPending(replacement, scan, context)
            }
            if (pending.purpose === 'checkpoint' && (!pending.frozenDirtyRevs || pending.frozenDirtyRevs.length === 0) &&
                pending.retryCount >= 3 && this.now() - pending.attemptedAt >= 30 * 60 * 1000) {
                await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: pending.sha256 })
                return { retiredStaleCheckpoint: true }
            }
        }
        if (!confirmed) {
            await this.assertScope(context)
            pending = await this.repo.updatePending(pending.id, {
                expectedBinding: context.core,
                status: pending.purpose === 'checkpoint' ? 'CHECKPOINT' : 'PUBLISHING',
                attemptedAt: pending.attemptedAt ?? this.now(), retryCount: (pending.retryCount || 0) + 1
            })
            physical = await store.put(pending.lane, ref.name, pending.bytes, { id: ref.id, signal: context.signal })
            if (physical.id && physical.id !== ref.id) await this.repo.updatePending(pending.id, { remotePhysicalId: physical.id, expectedBinding: context.core })
            confirmed = await store.get(pending.lane, physical, { signal: context.signal })
        }
        if (!confirmed) {
            if (pending.purpose === 'checkpoint') context.counts.maintenanceDeferred = true
            else context.counts.deferred++
            return null
        }
        const verified = { ...await this.verifyPack(confirmed, ref), physicalId: physical.id, ref: physical }
        context.lastAckResult = null
        if (!await this.applyPack(verified, context, undefined, scan?.applied || [], {
            ackPendingId: pending.id, confirmedSha256: verified.sha256
        })) return null
        const ack = context.lastAckResult || await this.repo.ackPending(pending.id, { ...context.core, confirmedSha256: verified.sha256 })
        if (!ack.acked) return null
        context.counts.published++
        return verified
    }

    async publishLane(lane, scan, context, bookGen) {
        const pendingRows = (await this.repo.getPendingForEndpoint(
            context.core.libraryId, context.core.endpointGeneration, { lane, dataOnly: !context.cold }
        )).filter(row => row.lane === lane && row.status !== 'SUPERSEDED')
        const checkpoints = pendingRows.filter(row => row.purpose === 'checkpoint')
        if (checkpoints.length) context.maintenance.set(lane, checkpoints)
        for (const pending of pendingRows) {
            if (pending.purpose === 'checkpoint') continue
            if (!await this.publishPending(pending, scan, context)) return
        }

        for (let pass = 0; pass < (bookGen ? 1 : 16); pass++) {
            const frozen = await this.repo.freezeLaneSnapshot(lane, {
                bookGen,
                maxEntities: 64,
                expectedBinding: context.core,
                libraryId: context.core.libraryId,
                endpointGeneration: context.core.endpointGeneration
            })
            if (!frozen?.stateMap.size) break
            let plan = { height: 0, cover: EMPTY_COVER,
                stateMap: frozen.stateMap, frozenDirtyRevs: frozen.frozenDirtyRevs }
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
        if (this.store.deletePolicy === NO_AUTO_DELETE) return
        const store = this.maintenanceStore
        if (!context.store) context = { ...context, store }
        const hot = lane === 'hot'
        const threshold = hot ? (this.mobile ? 24 : 12) : compactionThreshold(this.repo.streamId, this.mobile)
        if (scan.refs.length < threshold) return
        const covering = coverageLookup(scan.applied, context.quarantine)
        const roots = scan.refs.filter(ref => !covering(ref).length)
        if (roots.length < threshold) return
        // Creating more checkpoints cannot shrink an append-only WebDAV listing.
        if (store.maintenanceCapacity && !roots.some(ref => canRemove(store, lane, ref))) {
            context.counts.cleanupLimited = true
            return
        }
        if (!hasRoom(store, context, 1 + 2 + CHECKPOINT_COST)) return
        const fresh = await this.list(lane, context, true)
        const live = new Set(fresh.map(r => r.id + '\0' + r.name))
        if (!hasRoom(store, context, 2 + CHECKPOINT_COST)) return
        const available = maintenanceCapacity(store) - CHECKPOINT_COST
        const maxDirectInputs = Number.isFinite(available) ? Math.min(PACK_CACHE_SIZE, available) : 64
        const selected = chooseCompactionBatch(roots.filter(ref => live.has(ref.id + '\0' + ref.name)),
            threshold, { hot, now: this.now(), applied: scan.applied, maxDirectInputs })
        if (!selected) return
        const packs = []
        for (const ref of selected.batch) {
            const pack = await this.readPack(ref, context)
            if (pack?.canCompact) packs.push(pack)
        }
        if (packs.length < 2) return
        let plan = checkpointPlan(packs, context.quarantine, { crossBook: hot })
        let inlineEvents = null
        let byteBudget = selected.maxCompressedBytes
        if (!plan && lane === 'ink') {
            if (packs.length === 64) packs.splice(48)
            const merged = joinPackMaps(packs.map(pack => pack.stateMap), { quarantineOnEquivocation: true })
            if (merged.equivocations.length) return
            const needed = new Set([...needInkEvents(merged.stateMap).values()].flatMap(keys => [...keys]))
            const removeProvided = pack => {
                for (const map of [pack.ink?.G, pack.ink?.I]) for (const key of map?.keys() || []) needed.delete(key)
            }
            for (const pack of packs) removeProvided(pack)
            // Already applied strokes usually exist locally. Only missing keys need
            // donor packs, and local data never expands the exact coverage list.
            if (needed.size && this.repo.getCheckpointInkEvents) {
                inlineEvents = await this.repo.getCheckpointInkEvents(needed, context.core)
                for (const key of inlineEvents.keys()) needed.delete(key)
            }
            const selectedNames = new Set(packs.map(pack => pack.fileName))
            const donors = roots.filter(ref => live.has(ref.id + '\0' + ref.name) && !selectedNames.has(ref.name))
                .sort((a, b) => b.height - a.height || b.size - a.size).slice(0, 64)
            for (const ref of donors) {
                if (!needed.size || packs.length >= 64) break
                if (ref.height > 0 && ref.size > 64 * 1024 && this.now() - (ref.modifiedAt || this.now()) < 30 * 60 * 1000) continue
                if (!this.cache.has(ref.name) && !hasRoom(store, context, CHECKPOINT_COST + 1)) return
                const pack = await this.readPack(ref, context)
                if (!pack?.canCompact) continue
                const before = needed.size
                removeProvided(pack)
                if (needed.size === before) continue
                packs.push(pack)
                byteBudget += Math.floor(pack.compressedByteLength * 0.9)
            }
            if (!needed.size) plan = checkpointPlan(packs, context.quarantine, { inlineEvents })
        }
        if (!plan || !hasRoom(store, context, CHECKPOINT_COST)) return
        const totalEstRaw = packs.reduce((sum, p) => sum + (Number(p?.rawByteLength) || (Number(p?.compressedByteLength || p?.bytes?.byteLength || p?.ref?.size || 0) * 2) || ((p?.stateMap?.size || 1) * 256)), 0)
        const maxCompCap = Math.min(byteBudget, DEFAULT_PACK_LIMITS.maxCompressedBytes)
        const tryFreezeAdaptive = async (candPacks) => {
            let subset = candPacks
            for (let step = 0; step < 4 && subset.length >= 2; step++) {
                const adaptive = planAdaptiveCheckpoint(subset, context.quarantine, {
                    crossBook: hot,
                    inlineEvents,
                    maxUncompressedBytes: DEFAULT_PACK_LIMITS.maxUncompressedBytes,
                    maxCompressedBytes: maxCompCap,
                    minPacks: 2
                })
                if (!adaptive) return
                const fullComp = packs.reduce((s, p) => s + (p.compressedByteLength || p.bytes?.byteLength || p.ref?.size || 0), 0)
                const subComp = adaptive.packs.reduce((s, p) => s + (p.compressedByteLength || p.bytes?.byteLength || p.ref?.size || 0), 0)
                const subBudget = Number.isFinite(byteBudget) && fullComp > 0
                    ? Math.min(DEFAULT_PACK_LIMITS.maxCompressedBytes, Math.max(Math.floor(byteBudget * (subComp / fullComp)), subComp + 1024))
                    : byteBudget
                try {
                    const pending = await this.freezePack(lane, adaptive.plan, context, {
                        purpose: 'checkpoint', byteBudget: subBudget
                    })
                    if (pending && await this.publishPending(pending, scan, context)) {
                        context.counts.compacted++
                        return
                    }
                    return
                } catch (err) {
                    if (err.code !== 'LIMIT_EXCEEDED') throw err
                    if (adaptive.packs.length <= 2) return
                    subset = adaptive.packs.slice(0, Math.max(2, Math.floor(adaptive.packs.length / 2)))
                }
            }
        }
        if (totalEstRaw > Math.floor(DEFAULT_PACK_LIMITS.maxUncompressedBytes * 0.85)) {
            await tryFreezeAdaptive(packs)
            return
        }
        try {
            const pending = await this.freezePack(lane, plan, context, {
                purpose: 'checkpoint', byteBudget
            })
            if (pending && await this.publishPending(pending, scan, context)) context.counts.compacted++
        } catch (error) {
            if (error.code !== 'LIMIT_EXCEEDED') throw error
            await tryFreezeAdaptive(packs)
        }
    }

    async sweepDominatedObjects(lane, scan, context) {
        if (context.core.autoCleanup === false || this.store.deletePolicy !== VERIFIED_DELETE ||
            !LANE_ORDER.includes(lane) || context.counts.removed >= SWEEP_LIMIT ||
            context.counts.cleanupAttempts >= SWEEP_LIMIT) return
        const store = this.maintenanceStore
        if (!context.store) context = { ...context, store }
        const grace = deletionGrace(scan.refs.length)
        const aged = scan.applied.filter(row => row.canCompact && row.appliedAt != null &&
            this.now() - row.appliedAt >= grace && row.physicalId)
        if (!aged.length) return
        const covering = coverageLookup(aged, context.quarantine)
        const eligible = scan.refs.some(ref => {
            if (!covering(ref).length) return false
            if (canRemove(store, lane, ref)) return true
            context.counts.cleanupLimited = true
            return false
        })
        // Refresh listing + one witness, one candidate and one conditional delete.
        if (!eligible || !hasRoom(store, context, 4)) return

        const listing = await this.list(lane, context, true)
        const detected = findSlotConflicts(listing, scan.applied)
        context.activeQuarantine ??= new Set()
        for (const stream of detected) {
            context.quarantine.add(stream)
            context.activeQuarantine.add(stream)
        }
        if (detected.size) await this.repo.setSyncOptions({ quarantinedStreams: [...detected] }, context.core)
        const liveById = new Map(listing.filter(ref => ref.id).map(ref => [ref.id, ref]))
        // Keep undeletable inputs in the graph. Until the last direct input is
        // actually gone, its checkpoint is still required, even on a mixed server.
        const liveWitnesses = scan.applied.filter(w => w.physicalId && liveById.get(w.physicalId)?.sha256 === w.sha256)
        const liveCovering = coverageLookup(liveWitnesses, context.quarantine)
        const dependents = new Map()
        const parents = new Map()
        for (const ref of liveById.values()) {
            const witnesses = liveCovering(ref).filter(w => w.physicalId !== ref.id)
            parents.set(ref.id, witnesses)
            for (const w of witnesses) {
                if (!dependents.has(w.physicalId)) dependents.set(w.physicalId, new Set())
                dependents.get(w.physicalId).add(ref.id)
            }
        }
        const verifiedWitnesses = new Map()
        const sweepOrder = [...liveById.values()].sort((a, b) =>
            ((a.height || 0) - (b.height || 0)) || String(a.name || '').localeCompare(String(b.name || ''))
        )
        const after = cursorFor(this.store).after
        const start = sweepOrder.findIndex(ref => ref.id === after.get(lane)) + 1
        for (const candidate of sweepOrder.slice(start).concat(sweepOrder.slice(0, start))) {
            if (context.counts.removed >= SWEEP_LIMIT || context.counts.cleanupAttempts >= SWEEP_LIMIT) return
            if (dependents.get(candidate.id)?.size) continue
            const durable = parents.get(candidate.id).find(w => {
                const current = liveById.get(w.physicalId)
                return current && w.canCompact && w.appliedAt != null &&
                    this.now() - Math.max(current.modifiedAt || 0, w.appliedAt) >= grace
            })
            if (!durable) continue
            if (!canRemove(store, lane, candidate)) {
                context.counts.cleanupLimited = true
                continue
            }
            const cost = verifiedWitnesses.has(durable.physicalId) ? 2 : 3
            if (!hasRoom(store, context, cost)) return
            context.counts.cleanupAttempts = (context.counts.cleanupAttempts || 0) + 1
            after.set(lane, candidate.id)
            let witness = verifiedWitnesses.get(durable.physicalId)
            if (witness === undefined) {
                witness = await this.readPack(liveById.get(durable.physicalId), context, { fresh: true })
                verifiedWitnesses.set(durable.physicalId, witness)
            }
            if (!witness) continue
            const input = await this.readPack(candidate, context, { fresh: true })
            if (!input || !isDeletionWitness(witness, input, context.quarantine)) continue
            if ((input.header.height || 0) > 0) {
                const candMeta = { ...input.header, sha256: input.sha256, canCompact: input.canCompact, inkStandalone: input.ink?.standalone }
                let hasLiveDirectInput = false
                for (const other of liveById.values()) {
                    if (other.id !== candidate.id && isCovered(other, candMeta, context.quarantine)) {
                        hasLiveDirectInput = true
                        break
                    }
                }
                if (hasLiveDirectInput) continue
            }
            await this.assertScope(context)
            if ((await this.repo.ensureMeta()).autoCleanup === false) return
            // Only the exact physical object read and proven above is eligible.
            if (await store.remove(lane, candidate, { signal: context.signal })) {
                context.counts.removed++
                liveById.delete(candidate.id)
                for (const parent of parents.get(candidate.id)) dependents.get(parent.physicalId).delete(candidate.id)
            } else {
                context.counts.cleanupRejected = (context.counts.cleanupRejected || 0) + 1
            }
        }
    }
}
