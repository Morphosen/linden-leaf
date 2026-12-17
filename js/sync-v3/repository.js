// js/sync-v3/repository.js
// Single authoritative IndexedDB transaction repository for EP-SCK+.
// Enforces zero non-IDB awaits inside transactions, endpoint isolation,
// business actor vs transport streamId separation, and explicit observation tokens.

import {
    EMPTY_ENTITY, EquivocationError, canonicalEntityKey, canonicalJson,
    detectActorHighWaterAnomaly, entitiesEqual, editEntity, joinEntity,
    observedDotsByField, parseEntityKey, safeJsonParse
} from './kernel.js'
import { ENTITY_KEY_BUILDERS, getLaneForEntityKey, isEntityLive, makeProgressKey } from './domain.js'
import { checkedInkEvents, InkEventWriter, needInkEvents, unionInkEvents } from './ink.js'
import { findMissingSnapshotBlocks } from './assets.js'
import { applyAuthorityRestoreInTx, buildAuthoritySnapshotInTx } from './migration.js'
export {
    V3_STORE_NAMES, CANONICAL_TOMB_TYPES, normalizeTombstoneTypeCanonical,
    upgradeDbToV13, upgradeDbToV14, upgradeDbToV15, upgradeDbToV16, upgradeDbToV17, upgradeDbToV18
} from './schema.js'
import { V3_STORE_NAMES } from './schema.js'
import {
    ackPendingInTx, advanceBaselineInTx, clearLibraryScopedStoresInTx, clearScopeStoresInTx,
    commitDownloadedAssetsInTx, countRemainingWorkInTx, getPublishedBlockDigestsInDb,
    LIBRARY_SCOPED_STORES, markDepDirtyInTx, migrateLegacyActorHighWaterInTx,
    mirrorPromotionId as promotionId, putPublishedBlockReceiptInDb,
    readActorHighWaterInTx, setCachedActiveLibraryId, writeActorHighWaterInTx, writeVerifiedObjectReceiptInTx
} from './local-state.js'
export { promotionId }

export function generateCsprngId128() {
    if (globalThis.crypto?.getRandomValues) {
        const buf = new Uint8Array(16)
        globalThis.crypto.getRandomValues(buf)
        let out = ''
        for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, '0')
        return out
    }
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID().replace(/-/g, '')
    throw new Error('CSPRNG unavailable for EP-SCK+ identity generation')
}

export function assertScopeMatches(core, expected, message = 'Synchronization scope or binding changed') {
    if (!core) throw Object.assign(new Error(message), { code: 'SYNC_SCOPE_CHANGED' })
    if (!expected) return core
    if (core.pendingBinding) {
        throw Object.assign(new Error(message), { code: 'SYNC_SCOPE_CHANGED' })
    }
    if ((expected.libraryId && core.libraryId !== expected.libraryId) ||
        (expected.libraryUid && core.libraryUid !== expected.libraryUid) ||
        (expected.endpointGeneration && core.endpointGeneration !== expected.endpointGeneration) ||
        (expected.epoch != null && core.epoch !== expected.epoch) ||
        (expected.bindingRevision != null && (core.bindingRevision || 1) !== expected.bindingRevision)) {
        throw Object.assign(new Error(message), { code: 'SYNC_SCOPE_CHANGED' })
    }
    return core
}

export function idbReq(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error || new Error('IDB request failed'))
    })
}

export async function readInkEvents(store, keys) {
    const entries = await Promise.all([...keys].map(key => idbReq(store.get(key))))
    return new Map(entries.filter(Boolean).map(({ key, event }) => [key, event]))
}

export async function saveInkEvents(store, events, G = new Map(), epoch = null, libraryId = null) {
    const stored = await Promise.all([...events.keys()].map(key => idbReq(store.get(key))))
    const existing = new Map(stored.filter(Boolean).map(row => [row.key, row]))
    for (const [key, event] of events) {
        const old = existing.get(key)
        if (old && canonicalJson(old.event) !== canonicalJson(event)) return key
    }
    for (const [key, event] of events) {
        const old = existing.get(key)
        const promote = Boolean(G && G.has(key))
        if (promote || !old || (libraryId && !old.libraryId)) {
            store.put({
                ...old,
                key,
                event,
                ...(libraryId ? { libraryId } : {}),
                ...(promote ? { promotedEpoch: epoch, ...(libraryId ? { promotedLibraryId: libraryId } : {}) } : {})
            })
        }
    }
    return null
}

/**
 * Unified ink event + endpoint availability promotion installer shared by
 * formal pack reception (`receiveVerifiedPacks`) and staged library joins (`installStagedLibrary`).
 */
export async function installInkEventsAndPromotionsInTx(tx, core, {
    events = new Map(),
    promotedG = new Map(),
    promotions = []
} = {}) {
    const eventStore = tx.objectStore('sync_events')
    const promotionStore = tx.objectStore('sync_event_promotions')
    const conflict = events.size
        ? await saveInkEvents(eventStore, events, promotedG, core.epoch, core.libraryId)
        : null
    if (conflict) return conflict
    const seenIds = new Set()
    for (const receipt of promotions || []) {
        if (!receipt?.id) continue
        const parsed = safeJsonParse(receipt.id)
        const eventKey = Array.isArray(parsed) && parsed.length >= 4 ? parsed[3] : null
        const id = eventKey ? promotionId(core, eventKey) : receipt.id
        seenIds.add(id)
        const existing = await idbReq(promotionStore.get(id))
        promotionStore.put({
            id,
            libraryId: core.libraryId,
            endpointGeneration: core.endpointGeneration,
            available: Boolean(existing?.available || receipt.available),
            confirmed: Boolean(existing?.confirmed)
        })
    }
    for (const key of promotedG?.keys?.() || []) {
        const id = promotionId(core, key)
        if (seenIds.has(id)) continue
        const existing = await idbReq(promotionStore.get(id))
        if (!existing) {
            promotionStore.put({
                id,
                libraryId: core.libraryId,
                endpointGeneration: core.endpointGeneration,
                available: true,
                confirmed: false
            })
        }
    }
    return null
}

export function runIdbTx(db, storeNames, mode, executor) {
    return new Promise((resolve, reject) => {
        const available = storeNames.filter(s => db.objectStoreNames.contains(s))
        if (available.length === 0) {
            return reject(new Error(`Required stores missing from IDB: ${storeNames.join(', ')}`))
        }
        let resultValue
        let executorDone = false
        let txCompleted = false
        let settled = false
        const maybeResolve = () => {
            if (!settled && executorDone && txCompleted) {
                settled = true
                resolve(resultValue)
            }
        }
        const fail = (err) => {
            if (!settled) {
                settled = true
                reject(err)
            }
        }
        const tx = db.transaction(available, mode)
        tx.oncomplete = () => { txCompleted = true; maybeResolve() }
        tx.onerror = () => fail(tx.error || new Error('IDB transaction error'))
        tx.onabort = () => fail(tx.error || new Error('IDB transaction aborted'))
        const execute = async () => executor(tx)
        execute()
            .then(val => { resultValue = val; executorDone = true; maybeResolve() })
            .catch(err => {
                try { tx.abort() } catch (_) {}
                fail(err)
            })
    })
}

export const recordEpoch = row => row?.epoch ?? 1

export function buildEntityRecord(entityKey, state, prevRev = 0, extra = {}) {
    const parsed = parseEntityKey(entityKey)
    const lane = getLaneForEntityKey(parsed.tuple)
    return {
        key: parsed.key,
        tuple: parsed.tuple,
        lane,
        kind: parsed.kind,
        epoch: extra?.epoch ?? 1,
        bookGen: parsed.generationId,
        V: state.V,
        P: state.P,
        stateRev: (Number(prevRev) || 0) + 1,
        localEditRev: Number(extra.localEditRev) || 0,
        originScope: extra?.originScope || null,
        unresolved: Boolean(extra.unresolved),
        updatedAt: Date.now()
    }
}

function assertBindingTicket(core, ticket, endpoint, target = null) {
    if (!ticket || core.bindingRevision !== ticket.bindingRevision ||
        core.pendingBinding?.source !== ticket.libraryId ||
        (target && core.pendingBinding?.target !== target) ||
        core.pendingBinding?.sourceChanged ||
        core.pendingBinding?.endpointGeneration !== endpoint) {
        throw Object.assign(new Error('Binding selection expired'), { code: 'SYNC_SCOPE_CHANGED' })
    }
}

export class SyncRepository {
    constructor({ openDbFn = null, actorMode = 'normal', defaultLibraryId = null } = {}) {
        if (typeof openDbFn !== 'function') {
            throw new Error('SyncRepository requires openDbFn')
        }
        this._openDb = openDbFn
        this._actorMode = actorMode === 'strict' ? 'strict' : 'normal'
        this._defaultLibraryId = defaultLibraryId
        this._queuedMutations = new WeakMap()
        this._inkEventWriter = null
        // Transport streamId is ALWAYS ephemeral 128-bit CSPRNG per writer process!
        this._processStreamId = generateCsprngId128()
        // Strict-mode business actor is ephemeral per writer process and allocated lazily on first write
        this._processStrictActor = null
    }

    get streamId() {
        return this._processStreamId
    }

    createInkEvent(pageKey, stroke) {
        this._inkEventWriter ??= new InkEventWriter(generateCsprngId128())
        return this._inkEventWriter.create(pageKey, stroke)
    }

    async ensureMeta(options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_meta')) return null
        const existing = await runIdbTx(db, ['sync_meta'], 'readonly', tx => idbReq(tx.objectStore('sync_meta').get('core_meta')))
        if (existing) {
            setCachedActiveLibraryId(existing.libraryId)
            return existing
        }
        const created = await runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const store = tx.objectStore('sync_meta')
            let core = await idbReq(store.get('core_meta'))
            if (!core) {
                const libId = options.libraryId || this._defaultLibraryId || `lib_${generateCsprngId128().slice(0, 24)}`
                core = {
                    key: 'core_meta',
                    libraryId: libId,
                    libraryUid: options.libraryUid || null,
                    epoch: Math.max(1, Number(options.epoch) || 1),
                    endpointGeneration: String(options.endpointGeneration || 'ep_local_0'),
                    bindingRevision: Math.max(1, Number(options.bindingRevision) || 1),
                    actorMode: options.actorMode || this._actorMode,
                    installActor: `act_${generateCsprngId128()}`,
                    pubSeqByLane: { hot: 0, main: 0, trans: 0, ink: 0 },
                    selectiveSync: { trans: true, ink: true },
                    quarantinedStreams: [],
                    actorHighWater: {},
                    migratedFromV2: false
                }
                store.put(core)
            }
            return core
        })
        setCachedActiveLibraryId(created?.libraryId)
        return created
    }

    async _resolveWriterActorAndMeta(metaStore, options = {}) {
        let core = await idbReq(metaStore.get('core_meta'))
        if (!core) {
            core = {
                key: 'core_meta',
                libraryId: options.libraryId || this._defaultLibraryId || `lib_${generateCsprngId128().slice(0, 24)}`,
                libraryUid: options.libraryUid || null,
                epoch: Math.max(1, Number(options.epoch) || 1),
                endpointGeneration: String(options.endpointGeneration || 'ep_local_0'),
                bindingRevision: Math.max(1, Number(options.bindingRevision) || 1),
                actorMode: options.actorMode || this._actorMode,
                installActor: `act_${generateCsprngId128()}`,
                pubSeqByLane: { hot: 0, main: 0, trans: 0, ink: 0 },
                selectiveSync: { trans: true, ink: true },
                quarantinedStreams: [],
                actorHighWater: {},
                migratedFromV2: false
            }
            metaStore.put(core)
        }
        const effectiveMode = options.actorMode || core.actorMode || this._actorMode
        if (options.actorOverride) return { core, actor: String(options.actorOverride), effectiveMode }
        if (effectiveMode === 'strict') {
            if (options.forWrite && !this._processStrictActor) {
                this._processStrictActor = `act_${generateCsprngId128()}`
            }
            return { core, actor: this._processStrictActor, effectiveMode }
        }
        if (!core.installActor) {
            core.installActor = `act_${generateCsprngId128()}`
            metaStore.put(core)
        }
        return { core, actor: core.installActor, effectiveMode }
    }

    async setActorMode(mode) {
        const normalized = mode === 'strict' ? 'strict' : 'normal'
        this._actorMode = normalized
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_meta')) return normalized
        await runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(metaStore)
            core.actorMode = normalized
            metaStore.put(core)
        })
        return normalized
    }

    async rotateActor({ reason = 'recovery' } = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_meta')) return null
        return await runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(metaStore)
            const nextActor = `act_${generateCsprngId128()}`
            core.installActor = nextActor
            core.lastActorRotation = { reason, at: Date.now() }
            if (core.actorMode === 'strict') this._processStrictActor = null
            metaStore.put(core)
            this._processStreamId = generateCsprngId128()
            return nextActor
        })
    }

    async mutate(operations = [], options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) {
            return { applied: 0, skipped: true }
        }
        const extraStores = Array.isArray(options.extraStores) ? options.extraStores : []
        const storeNames = Array.from(new Set(['sync_entities', 'sync_dirty', 'sync_meta', 'sync_actor_hw', 'sync_dep_dirty', ...extraStores,
            ...(options.inkEvents ? ['sync_events'] : [])]))

        const res = await runIdbTx(db, storeNames, 'readwrite', tx => this._mutateInTx(tx, operations, options))
        setCachedActiveLibraryId(res?.core?.libraryId)
        return res
    }

    async _mutateInTx(tx, operations, options) {
        const entStore = tx.objectStore('sync_entities')
        const dirtyStore = tx.objectStore('sync_dirty')
        const metaStore = tx.objectStore('sync_meta')
        const { core, actor, effectiveMode } = await this._resolveWriterActorAndMeta(metaStore, { ...options, forWrite: true })
        const expected = options.expectedBinding || options.expectedScope
        if (expected) {
            assertScopeMatches(core, expected, 'Synchronization scope changed before mutation')
        }
        const results = []
        if (options.inkEvents) {
            const conflict = await saveInkEvents(tx.objectStore('sync_events'), checkedInkEvents(options.inkEvents), new Map(), core.epoch, core.libraryId)
            if (conflict) throw new Error(`Ink event ID has conflicting payloads: ${conflict}`)
        }

        for (const op of operations) {
            const parsed = parseEntityKey(op.entityKey)
            const token = op.token || options.token
            if (token && (token.entityKey !== parsed.key || token.libraryId !== core.libraryId || token.epoch !== core.epoch)) {
                throw new Error('Observation token entity, library, or epoch mismatch')
            }
            const stored = await idbReq(entStore.get(parsed.key))
            const existing = recordEpoch(stored) === core.epoch ? stored : null
            if (existing && options.skipExisting) continue
            const prevState = existing ? { V: existing.V, P: existing.P } :
                op.tombstone ? editEntity(EMPTY_ENTITY, actor, { presence: ['put', true] }).state : EMPTY_ENTITY
            const operation = typeof op.patch === 'function' ? op.patch(prevState, existing, core) : op
            if (!operation?.patch) continue
            const edited = editEntity(prevState, actor, operation.patch, operation.seenByField ?? null)
            const dirtyKey = canonicalJson([core.libraryId, core.endpointGeneration, parsed.key])
            const existingDirty = await idbReq(dirtyStore.get(dirtyKey))
            const nextLocalRev = Math.max(existing?.localEditRev || 0, existingDirty?.localEditRev || 0) + 1
            const originScope = existing ? (existing.originScope || (existing.localEditRev === existing.stateRev ? 'local_only' : 'cloud_synced')) : 'local_only'
            const rec = buildEntityRecord(parsed.key, edited.state, existing?.stateRev, { ...op, epoch: core.epoch, localEditRev: nextLocalRev, originScope })
            entStore.put(rec)

            const maxForActor = edited.state.V.find(v => v[0] === actor)?.[1] || 0
            await writeActorHighWaterInTx(tx, core, parsed.key, actor, maxForActor, {
                isStrictEphemeral: effectiveMode === 'strict' && !options.actorOverride
            })

            dirtyStore.put({
                key: dirtyKey,
                libraryId: core.libraryId,
                endpointGeneration: core.endpointGeneration,
                epoch: core.epoch,
                bookGen: rec.bookGen,
                entityKey: parsed.key,
                lane: rec.lane,
                localEditRev: nextLocalRev,
                stateRev: rec.stateRev,
                updatedAt: Date.now()
            })
            const result = {
                entityKey: parsed.key,
                tuple: parsed.tuple,
                lane: rec.lane,
                record: rec,
                state: edited.state,
                newDots: edited.newDots,
                stateRev: rec.stateRev,
                localEditRev: nextLocalRev
            }
            op.onMutated?.(result)
            results.push(result)
        }
        if (results.length) core.dataRevision = (core.dataRevision || 0) + 1
        if (results.length && (core.pendingBinding?.operation === 'import' || core.pendingBinding?.operation === 'replace')) {
            core.pendingBinding.sourceChanged = true
        }
        if (results.length > 0 && core.depIndexReady) {
            markDepDirtyInTx(tx, results.map(r => r.entityKey))
        }
        metaStore.put(core)
        if (options.projectionWriter) {
            const extraOpts = { updatedKeys: results.map(r => r.entityKey), updatedRows: new Map(results.map(r => [r.entityKey, r.record])) }
            await options.projectionWriter(tx, results, core, extraOpts)
        }
        return { results, core, actor }
    }

    async openEditor(entityKeyOrTuple, fields = null) {
        const db = await this._openDb()
        const parsed = parseEntityKey(entityKeyOrTuple)
        if (!db.objectStoreNames.contains('sync_entities')) {
            return null
        }
        await this.ensureMeta()
        return await runIdbTx(db, ['sync_entities', 'sync_meta'], 'readonly', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const entStore = tx.objectStore('sync_entities')
            const core = await idbReq(metaStore.get('core_meta'))
            const stored = await idbReq(entStore.get(parsed.key))
            const rec = recordEpoch(stored) === core.epoch ? stored : null
            const state = rec ? { V: rec.V, P: rec.P } : EMPTY_ENTITY
            const observedDots = observedDotsByField(state, fields)
            const baselineValues = {}
            for (const [actor, seq, field, valueCanon] of state.P) {
                if (fields && !fields.includes(field)) continue
                if (!baselineValues[field]) baselineValues[field] = []
                baselineValues[field].push({ actor, seq, value: JSON.parse(valueCanon) })
            }
            return {
                tokenId: `tok_${generateCsprngId128().slice(0, 16)}`,
                entityKey: parsed.key,
                tuple: parsed.tuple,
                libraryId: core?.libraryId || this._defaultLibraryId || 'default',
                epoch: core?.epoch || 1,
                observedDotsByField: observedDots,
                baselineValues,
                stateRev: rec?.stateRev || 0
            }
        })
    }

    async commitEditor(token, patch, options = {}) {
        if (!token || !token.entityKey || !token.observedDotsByField) {
            throw new Error('Explicit observation token required for commitEditor')
        }
        const parsed = parseEntityKey(token.entityKey)
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) return null

        const res = await this.mutate([{
            entityKey: parsed.key,
            patch,
            seenByField: token.observedDotsByField
        }], { ...options, token })

        // Refresh caller token if mutated successfully so consecutive saves in same modal stay consistent
        const mutated = res?.results?.[0]
        if (mutated) {
            const nextObs = { ...token.observedDotsByField }
            const patchFields = patch instanceof Map ? Array.from(patch.keys()) : Object.keys(patch || {})
            for (const f of patchFields) {
                const matchingNew = mutated.state.P
                    .filter(r => r[2] === f && mutated.newDots.some(nd => nd[0] === r[0] && nd[1] === r[1]))
                    .map(r => [r[0], r[1]])
                nextObs[f] = matchingNew
            }
            token.observedDotsByField = nextObs
            token.stateRev = mutated.record.stateRev
        }
        return res
    }

    async beginReading(bookGen, contentVersion = 'default', mode = 'read') {
        const tuple = makeProgressKey(bookGen, contentVersion, mode)
        const token = await this.openEditor(tuple, ['position'])
        if (!token) return null
        return {
            sessionId: `rsess_${generateCsprngId128().slice(0, 12)}`,
            bookGen: String(bookGen),
            contentVersion: String(contentVersion || 'default'),
            mode: String(mode || 'read'),
            token
        }
    }

    async recordPosition(sessionOrToken, newPosition, options = {}) {
        const token = sessionOrToken?.token || sessionOrToken
        if (!token || !token.entityKey) return null
        return await this.commitEditor(token, { position: ['put', newPosition] }, options)
    }

    async acceptRemoteProgress(sessionOrToken, remotePositionEntry) {
        const token = sessionOrToken?.token || sessionOrToken
        if (!token || !remotePositionEntry) return false
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) return false
        const latest = await this.openEditor(token.entityKey, ['position'])
        if (!latest || token.libraryId !== latest.libraryId || token.epoch !== latest.epoch) return false
        const candidate = latest.baselineValues.position?.find(value => value.actor === remotePositionEntry.actor && value.seq === remotePositionEntry.seq)
        if (!candidate) return false
        const observed = token.observedDotsByField.position || []
        if (!observed.some(([actor, seq]) => actor === candidate.actor && seq === candidate.seq)) {
            token.observedDotsByField = { ...token.observedDotsByField, position: [...observed, [candidate.actor, candidate.seq]] }
        }
        token.stateRev = latest.stateRev
        return true
    }

    async freezeLaneSnapshot(lane, options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_dirty')) return null
        return await runIdbTx(db, ['sync_dirty', 'sync_entities', 'sync_meta'], 'readonly', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const dirtyStore = tx.objectStore('sync_dirty')
            const entStore = tx.objectStore('sync_entities')

            const core = await idbReq(metaStore.get('core_meta'))
            if (!core) return null
            if (options.expectedBinding || options.expectedScope) {
                assertScopeMatches(core, options.expectedBinding || options.expectedScope, 'Synchronization scope changed while freezing lane')
            }
            const libraryId = options.libraryId || core.libraryId
            const endpointGeneration = options.endpointGeneration || core.endpointGeneration

            const bookGen = lane === 'hot' && options.bookGen ? String(options.bookGen) : null
            let laneDirty
            if (bookGen && dirtyStore.indexNames.contains('byScopeLaneBook')) {
                laneDirty = await idbReq(dirtyStore.index('byScopeLaneBook').getAll([libraryId, endpointGeneration, core.epoch, lane, bookGen])) || []
            } else if (dirtyStore.indexNames.contains('byScopeLane')) {
                laneDirty = await idbReq(dirtyStore.index('byScopeLane').getAll([libraryId, endpointGeneration, core.epoch, lane])) || []
            } else {
                const allDirty = await idbReq(dirtyStore.index('byLibraryEndpoint').getAll([libraryId, endpointGeneration]))
                laneDirty = (allDirty || []).filter(d => d?.lane === lane && recordEpoch(d) === core.epoch)
            }
            const resolvedBook = lane === 'hot' ? bookGen || (laneDirty[0] && parseEntityKey(laneDirty[0].entityKey).generationId) : null
            if (resolvedBook) laneDirty = laneDirty.filter(d => (d.bookGen || parseEntityKey(d.entityKey).generationId) === resolvedBook)
            if (laneDirty.length === 0 && !options.includeCleanEntities) {
                return null
            }

            const stateMap = new Map()
            const frozenDirtyRevs = []
            const maxEntities = Number(options.maxEntities) || 1000

            if (options.includeCleanEntities) {
                const allLaneEnts = await idbReq(entStore.index('lane').getAll(lane))
                for (const ent of (allLaneEnts || [])) {
                    if (!ent || recordEpoch(ent) !== core.epoch || resolvedBook && ent.bookGen !== resolvedBook) continue
                    stateMap.set(ent.key, { V: ent.V, P: ent.P })
                }
                for (const d of laneDirty) {
                    frozenDirtyRevs.push([d.entityKey, d.localEditRev])
                }
            } else {
                for (const d of laneDirty.slice(0, maxEntities)) {
                    const ent = await idbReq(entStore.get(d.entityKey))
                    if (!ent || recordEpoch(ent) !== core.epoch) continue
                    stateMap.set(ent.key, { V: ent.V, P: ent.P })
                    frozenDirtyRevs.push([d.entityKey, d.localEditRev])
                }
            }

            const currentPubSeq = (core.pubSeqByLane?.[lane] || 0) + 1
            return {
                libraryId,
                epoch: core.epoch,
                endpointGeneration,
                lane,
                streamId: this._processStreamId,
                pubSeq: currentPubSeq,
                height: 0,
                stateMap,
                frozenDirtyRevs
            }
        })
    }

    async persistFrozenPending(pendingInput) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_pending', 'sync_meta'], 'readwrite', async tx => {
            const pendingStore = tx.objectStore('sync_pending')
            const metaStore = tx.objectStore('sync_meta')
            const core = await idbReq(metaStore.get('core_meta'))
            if (!core) throw new Error('Missing core_meta when persisting sync_pending')
            assertScopeMatches(core, {
                libraryId: pendingInput.libraryId,
                endpointGeneration: pendingInput.endpointGeneration,
                epoch: pendingInput.epoch ?? core.epoch,
                ...(pendingInput.bindingRevision != null ? { bindingRevision: pendingInput.bindingRevision } : {})
            }, 'Refusing to persist pending pack for stale library/endpoint')

            core.pubSeqByLane = core.pubSeqByLane || {}
            const epoch = pendingInput.epoch ?? core.epoch
            if (epoch !== core.epoch) throw new Error('Cannot publish to an inactive epoch')
            const id = canonicalJson([
                pendingInput.libraryId,
                pendingInput.endpointGeneration,
                epoch,
                pendingInput.lane,
                pendingInput.streamId,
                pendingInput.pubSeq
            ])
            const existing = await idbReq(pendingStore.get(id))
            if (existing && existing.sha256 !== pendingInput.sha256) {
                throw new Error('Slot collision: cannot overwrite existing pending slot with different bytes')
            }
            if (existing) return existing
            const reserved = core.pubSeqByLane[pendingInput.lane] || 0
            if (!Number.isSafeInteger(pendingInput.pubSeq) || pendingInput.pubSeq <= reserved) {
                throw new Error('Publication sequence is already reserved')
            }
            let supersedes = []
            if (pendingInput.replacesId) {
                const previous = await idbReq(pendingStore.get(pendingInput.replacesId))
                if (!previous || previous.libraryId !== core.libraryId || previous.endpointGeneration !== core.endpointGeneration ||
                    previous.epoch !== epoch || previous.lane !== pendingInput.lane || previous.status === 'SUPERSEDED') {
                    throw new Error('Cannot supersede an inactive publication')
                }
                supersedes = [...(previous.supersedes || []), previous.id]
                pendingStore.put({ ...previous, status: 'SUPERSEDED' })
            }
            const record = {
                id,
                libraryId: pendingInput.libraryId,
                endpointGeneration: pendingInput.endpointGeneration,
                epoch,
                lane: pendingInput.lane,
                streamId: pendingInput.streamId,
                pubSeq: pendingInput.pubSeq,
                height: pendingInput.height || 0,
                sha256: pendingInput.sha256,
                objectName: pendingInput.objectName,
                bytes: pendingInput.bytes,
                frozenDirtyRevs: pendingInput.frozenDirtyRevs || [],
                promotedInkKeys: pendingInput.promotedInkKeys || [],
                cover: pendingInput.cover || { mode: 'intervals', intervals: [] },
                status: pendingInput.purpose === 'checkpoint' ? 'CHECKPOINT' : (pendingInput.status || 'FROZEN'),
                purpose: pendingInput.purpose || 'data',
                supersedes,
                remotePhysicalId: pendingInput.remotePhysicalId || null,
                retryCount: pendingInput.retryCount || 0,
                createdAt: existing?.createdAt || Date.now(),
                updatedAt: Date.now()
            }
            pendingStore.put(record)
            core.pubSeqByLane[pendingInput.lane] = pendingInput.pubSeq
            metaStore.put(core)
            return record
        })
    }

    async getCheckpointInkEvents(keys, expected) {
        const db = await this._openDb()
        return runIdbTx(db, ['sync_meta', 'sync_events'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            assertScopeMatches(core, expected, 'Library changed while resolving ink')
            return readInkEvents(tx.objectStore('sync_events'), keys)
        })
    }
    async getInkPublicationInputs(stateMap, expected) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_meta', 'sync_events', 'sync_event_promotions'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            assertScopeMatches(core, expected, 'Synchronization scope changed while freezing ink')
            const eventStore = tx.objectStore('sync_events')
            const promotionStore = tx.objectStore('sync_event_promotions')
            const needed = [...needInkEvents(stateMap).values()].flatMap(keys => [...keys])
            const events = await readInkEvents(eventStore, needed)
            const known = new Map()
            for (const page of stateMap.keys()) {
                const rows = await idbReq(eventStore.index('byPromotedPage').getAll([core.epoch, page]))
                for (const row of rows) {
                    if (!row?.event) continue
                    if (row.promotedLibraryId && row.promotedLibraryId !== core.libraryId) continue
                    if (row.libraryId && row.libraryId !== core.libraryId) continue
                    known.set(row.key, row.event)
                }
            }
            const durablePromotions = new Set()
            const candidates = [...new Set([...needed, ...known.keys()])]
            const receipts = await Promise.all(candidates.map(key => idbReq(promotionStore.get(promotionId(core, key)))))
            receipts.forEach((receipt, index) => {
                if (receipt?.confirmed) durablePromotions.add(candidates[index])
            })
            for (const key of durablePromotions) known.delete(key)
            return { events, durablePromotions, known }
        })
    }

    async getPendingForEndpoint(libraryId = null, endpointGeneration = null, { lane = null, epoch = null, dataOnly = false } = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_pending')) return []
        return await runIdbTx(db, ['sync_pending', 'sync_meta'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const lib = libraryId || core?.libraryId
            const ep = endpointGeneration || core?.endpointGeneration
            const targetEpoch = epoch ?? core?.epoch ?? 1
            if (!lib || !ep) return []
            const store = tx.objectStore('sync_pending')
            if (dataOnly && lane && store.indexNames.contains('byScopeLaneStatus')) {
                const idx = store.index('byScopeLaneStatus')
                const rows = await Promise.all(['FROZEN', 'PUBLISHING'].map(status =>
                    idbReq(idx.getAll([lib, ep, targetEpoch, lane, status]))))
                return rows.flat()
            }
            if (lane && store.indexNames.contains('byScopeLane')) {
                return await idbReq(store.index('byScopeLane').getAll([lib, ep, targetEpoch, lane])) || []
            }
            const rows = await idbReq(store.index('byLibraryEndpoint').getAll([lib, ep])) || []
            return lane ? rows.filter(r => r && (r.epoch ?? 1) === targetEpoch && r.lane === lane) : rows
        })
    }

    async receiveVerifiedPacks(decodedPacks = [], options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) return { appliedEntities: 0, equivocations: [], anomalies: [] }
        const extraStores = Array.isArray(options.extraStores) ? options.extraStores : []
        const hasInk = decodedPacks.some(pack => pack?.ink)
        const storeNames = Array.from(new Set([
            'sync_entities', 'sync_objects', 'sync_meta', 'sync_actor_hw',
            ...(hasInk || options.ackPendingId ? ['sync_events', 'sync_event_promotions'] : []),
            ...(options.ackPendingId ? ['sync_pending', 'sync_dirty'] : []),
            ...extraStores
        ]))

        return await runIdbTx(db, storeNames, 'readwrite', async tx => {
            const entStore = tx.objectStore('sync_entities')
            const objStore = tx.objectStore('sync_objects')
            const metaStore = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(metaStore, options)
            await migrateLegacyActorHighWaterInTx(tx, core)

            const endpointGen = options.endpointGeneration || core.endpointGeneration
            const libraryId = options.libraryId || core.libraryId
            assertScopeMatches(core, {
                libraryId,
                endpointGeneration: endpointGen,
                bindingRevision: options.bindingRevision,
                ...(options.expectedBinding || {})
            }, 'Refusing receiveVerifiedPacks for mismatched library, endpointGeneration, or bindingRevision')

            let appliedEntities = 0
            let appliedPacks = 0
            const equivocations = []
            const anomalies = []
            const updatedEntities = new Map()
            const deferredInk = []
            const packResults = []
            const explicitlyRetiredBookIds = new Set()
            const bookTransitions = new Map()

            for (const pack of decodedPacks) {
                if (!pack || !pack.header || !pack.stateMap) continue
                if (pack.header.libraryId !== core.libraryId || (pack.header.epoch != null && pack.header.epoch !== core.epoch)) {
                    packResults.push({
                        fileName: pack.fileName || null,
                        sha256: pack.sha256 || null,
                        header: pack.header,
                        canCompact: pack.canCompact,
                        inkStandalone: pack.ink?.standalone,
                        applied: false,
                        deferredInk: false,
                        equivocations: []
                    })
                    continue
                }
                const objId = canonicalJson([
                    libraryId, endpointGen, pack.physicalId || pack.header.streamId, pack.header.lane, pack.header.pubSeq, pack.sha256
                ])
                let packFailedEquivocation = false
                const packEquivocations = []

                // Pre-check anomalies & join against current DB state
                const stagedForPack = new Map()
                for (const [rawKey, incomingState] of pack.stateMap.entries()) {
                    const key = canonicalEntityKey(rawKey)
                    const stored = updatedEntities.get(key) || await idbReq(entStore.get(key))
                    const currentRec = recordEpoch(stored) === core.epoch ? stored : null
                    const currentState = currentRec ? { V: currentRec.V, P: currentRec.P } : EMPTY_ENTITY

                    // High-water diagnostic for stable actor
                    const localHw = await readActorHighWaterInTx(tx, core, key, core.installActor)
                    const hwAnomaly = core.actorMode === 'normal'
                        ? detectActorHighWaterAnomaly(incomingState, core.installActor, localHw)
                        : null
                    if (hwAnomaly) {
                        anomalies.push({ entityKey: key, ...hwAnomaly })
                    }

                    try {
                        const joined = joinEntity(currentState, incomingState)
                        const changed = !entitiesEqual(currentState, joined)
                        if (changed && parseEntityKey(key).kind === 'book') {
                            const wasLive = Boolean(currentRec && currentState.P.some(d => d[2] === 'presence' && d[3] === 'true'))
                            const nowLive = joined.P.some(d => d[2] === 'presence' && d[3] === 'true')
                            if (wasLive && !nowLive) explicitlyRetiredBookIds.add(parseEntityKey(key).generationId)
                            const dhSig = st => st.P.filter(d => d[2] === 'coreMeta').map(d => { const m = safeJsonParse(d[3]); return `${m?.documentHash || ''}|${m?.blobRevision || ''}` }).sort().join('\0')
                            const docHashChanged = dhSig(currentState) !== dhSig(joined)
                            const prevT = bookTransitions.get(key)
                            bookTransitions.set(key, {
                                presenceChanged: Boolean(prevT?.presenceChanged || wasLive !== nowLive),
                                docHashChanged: Boolean(prevT?.docHashChanged || docHashChanged)
                            })
                        }
                        if (changed) {
                            stagedForPack.set(key, buildEntityRecord(key, joined, currentRec?.stateRev, { ...currentRec, epoch: core.epoch, originScope: 'cloud_synced' }))
                        } else if (currentRec && currentRec.originScope !== 'cloud_synced') {
                            stagedForPack.set(key, { ...currentRec, originScope: 'cloud_synced' })
                        }
                    } catch (err) {
                        if (err instanceof EquivocationError) {
                            packFailedEquivocation = true
                            const eq = {
                                entityKey: key,
                                packObject: pack.fileName || pack.header.streamId,
                                ...err.details
                            }
                            equivocations.push(eq)
                            packEquivocations.push(eq)
                        } else {
                            throw err
                        }
                    }
                }

                if (pack.ink) {
                    if (packFailedEquivocation) {
                        packResults.push({
                            fileName: pack.fileName || null,
                            sha256: pack.sha256 || null,
                            header: pack.header,
                            canCompact: pack.canCompact,
                            inkStandalone: pack.ink?.standalone,
                            applied: false,
                            deferredInk: false,
                            equivocations: packEquivocations
                        })
                        continue
                    }
                    const eventStore = tx.objectStore('sync_events')
                    const promotionStore = tx.objectStore('sync_event_promotions')
                    const payloads = unionInkEvents(new Map(pack.ink.G), pack.ink.I)
                    const needed = [...needInkEvents(pack.stateMap).values()].flatMap(keys => [...keys])
                    const external = needed.filter(key => !payloads.has(key))
                    const receipts = await Promise.all(external.map(key => idbReq(promotionStore.get(promotionId(core, key)))))
                    const waiting = external.filter((key, i) => !receipts[i]?.available)
                    const conflict = waiting.length
                        ? await saveInkEvents(eventStore, payloads, undefined, core.epoch, core.libraryId)
                        : await installInkEventsAndPromotionsInTx(tx, core, { events: payloads, promotedG: pack.ink.G })
                    if (conflict) {
                        const eq = { packObject: pack.fileName, eventKey: conflict }
                        equivocations.push(eq)
                        packEquivocations.push(eq)
                        packResults.push({
                            fileName: pack.fileName || null,
                            sha256: pack.sha256 || null,
                            header: pack.header,
                            canCompact: pack.canCompact,
                            inkStandalone: pack.ink?.standalone,
                            applied: false,
                            deferredInk: false,
                            equivocations: packEquivocations
                        })
                        continue
                    }
                    if (waiting.length) {
                        objStore.put({ id: objId, libraryId, endpointGeneration: endpointGen, epoch: core.epoch,
                            physicalId: pack.physicalId || null, fileName: pack.fileName || null, sha256: pack.sha256,
                            lane: pack.header.lane, streamId: pack.header.streamId, pubSeq: pack.header.pubSeq,
                            pendingAssets: pack.pendingAssets || [],
                            canCompact: pack.canCompact,
                            unresolvedInk: { header: pack.header, states: [...pack.stateMap],
                                G: [...pack.ink.G.keys()], I: [...pack.ink.I.keys()], waiting } })
                        deferredInk.push(objId)
                        packResults.push({
                            fileName: pack.fileName || null,
                            sha256: pack.sha256 || null,
                            header: pack.header,
                            canCompact: pack.canCompact,
                            inkStandalone: pack.ink?.standalone,
                            applied: false,
                            deferredInk: true,
                            equivocations: packEquivocations
                        })
                        continue
                    }
                }

                // Commit merged entities even if one entity in pack had equivocation (other valid entities merge;
                // only mark object applied if zero equivocations on that pack!)
                for (const [k, nextRec] of stagedForPack.entries()) {
                    entStore.put(nextRec)
                    updatedEntities.set(k, nextRec)
                    appliedEntities++
                }

                let receipt = null
                if (!packFailedEquivocation) {
                    receipt = await writeVerifiedObjectReceiptInTx(tx, core, pack, {
                        appliedAt: options.appliedAt,
                        verifiedSealV2: pack.verifiedSealV2 || null
                    })
                    appliedPacks++
                }
                packResults.push({
                    fileName: pack.fileName || null,
                    sha256: pack.sha256 || null,
                    header: pack.header,
                    canCompact: pack.canCompact,
                    inkStandalone: pack.ink?.standalone,
                    ...(receipt?.hotBookGen !== undefined ? { hotBookGen: receipt.hotBookGen } : {}),
                    applied: !packFailedEquivocation,
                    deferredInk: false,
                    equivocations: packEquivocations
                })
            }

            if (equivocations.length > 0) {
                core.equivocations = [...(core.equivocations || []), ...equivocations].slice(-200)
            }
            if (anomalies.length > 0) {
                core.actorAnomalies = [...(core.actorAnomalies || []), ...anomalies].slice(-50)
                // Quarantine & rotate local actor immediately when offline clone / rollback detected
                core.installActor = `act_${generateCsprngId128()}`
            }
            if (appliedEntities) core.dataRevision = (core.dataRevision || 0) + 1
            metaStore.put(core)

            let ackResult = null
            if (options.ackPendingId && equivocations.length === 0 && deferredInk.length === 0) {
                ackResult = await ackPendingInTx(tx, core, options.ackPendingId, {
                    ...core,
                    confirmedSha256: options.confirmedSha256
                })
            }

            const downloadedDigests = Array.isArray(options.downloadedDigests) ? options.downloadedDigests : []
            let projectionResult = null
            if (typeof options.projectionWriter === 'function' && (updatedEntities.size || appliedPacks || downloadedDigests.length)) {
                projectionResult = await options.projectionWriter(tx, updatedEntities, core, {
                    updatedKeys: [...updatedEntities.keys()],
                    updatedRows: updatedEntities,
                    bookTransitions,
                    explicitlyRetiredBookIds: [...explicitlyRetiredBookIds],
                    downloadedDigests
                })
            }

            return {
                appliedEntities,
                appliedPacks,
                equivocations,
                anomalies,
                updatedEntities,
                deferredInk,
                packResults,
                ackResult,
                explicitlyRetiredBookIds: [...explicitlyRetiredBookIds],
                touchedEntityKeys: projectionResult?.touchedEntityKeys || [...updatedEntities.keys()]
            }
        })
    }

    async commitDownloadedAssetsAndProject(blocks = [], expected = null, {
        projectionStores = [], projectionWriter = null, resolvedDigests = []
    } = {}) {
        const db = await this._openDb()
        const storeNames = Array.from(new Set([
            'content_blocks', 'sync_objects', 'sync_entities', 'sync_meta', 'sync_events',
            'sync_dep_edges', 'sync_dep_dirty', 'sync_orphan_items', 'local_book_visibility', ...projectionStores
        ])).filter(name => db.objectStoreNames.contains(name))

        return await runIdbTx(db, storeNames, 'readwrite', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            if (!core) throw new Error('Missing core_meta during asset commit')
            if (expected) {
                assertScopeMatches(core, expected, 'Synchronization scope changed during asset download')
            }
            const resolvedSet = await commitDownloadedAssetsInTx(tx, core, blocks, resolvedDigests)
            let projectionResult = null
            if (typeof projectionWriter === 'function' && resolvedSet.size > 0) {
                projectionResult = await projectionWriter(tx, null, core, { downloadedDigests: [...resolvedSet], pruneMissing: false })
            }
            return {
                resolvedDigests: [...resolvedSet],
                touchedEntityKeys: projectionResult?.touchedEntityKeys || [],
                explicitlyRetiredBookIds: projectionResult?.explicitlyRetiredBookIds || []
            }
        })
    }

    async ackPending(pendingId, options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_pending')) return { acked: false }
        return await runIdbTx(db, ['sync_pending', 'sync_dirty', 'sync_meta', 'sync_entities', 'sync_event_promotions'], 'readwrite', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            if (!core) return { acked: false, reason: 'missing' }
            if (options.expectedBinding || options.libraryId || options.endpointGeneration || options.bindingRevision != null) {
                assertScopeMatches(core, options.expectedBinding || options, 'Synchronization scope changed before ack')
            }
            return await ackPendingInTx(tx, core, pendingId, options)
        })
    }

    async beginBinding(endpointGeneration, observed) {
        const db = await this._openDb()
        return runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const core = await idbReq(meta.get('core_meta'))
            if (!observed || observed.bindingRevision !== core.bindingRevision || observed.libraryId !== core.libraryId) {
                throw Object.assign(new Error('Binding selection expired'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            core.bindingRevision = (core.bindingRevision || 1) + 1
            core.pendingBinding = { endpointGeneration, source: core.libraryId }
            meta.put(core)
            return core
        })
    }

    async selectBindingTarget(ticket, endpoint, target, operation) {
        const db = await this._openDb()
        return runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const core = await idbReq(meta.get('core_meta'))
            assertBindingTicket(core, ticket, endpoint)
            if (core.pendingBinding.target) {
                throw Object.assign(new Error('Selection already in progress'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            core.pendingBinding = { ...core.pendingBinding, target, operation }
            meta.put(core)
        })
    }

    async cancelBinding(revision) {
        const db = await this._openDb()
        return runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const core = await idbReq(meta.get('core_meta'))
            if (!core?.pendingBinding || core.bindingRevision !== revision) return false
            delete core.pendingBinding
            meta.put(core)
            return true
        })
    }

    // Connection changes never rewrite entity clocks. Publish the initial state in bounded batches.
    async commitConnection(ticket, target) {
        const db = await this._openDb()
        const txStores = ['sync_meta', 'sync_pending', 'sync_dirty', 'sync_objects']
            .filter(name => db.objectStoreNames.contains(name))
        const result = await runIdbTx(db, txStores, 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const core = await idbReq(meta.get('core_meta'))
            assertBindingTicket(core, ticket, target.endpointGeneration, target.libraryId)
            const prevEp = core.endpointGeneration
            const switched = prevEp !== target.endpointGeneration
            if (switched) {
                for (const [storeName, keyField] of [['sync_pending', 'id'], ['sync_dirty', 'key'], ['sync_objects', 'id']]) {
                    if (!tx.objectStoreNames.contains(storeName)) continue
                    const st = tx.objectStore(storeName)
                    const stale = await idbReq(st.index('byLibraryEndpoint').getAll([core.libraryId, prevEp])) || []
                    for (const row of stale) st.delete(row[keyField])
                }
                core.endpointGeneration = target.endpointGeneration
                core.baselinePending = true
                delete core.baselineCursor
                core.lastColdSyncAt = 0
                core.quarantinedStreams = []
            }
            core.libraryUid = core.libraryId
            delete core.pendingBinding
            meta.put(core)
            return { switched, ...target, bindingRevision: core.bindingRevision, mode: 'same_library' }
        })
        setCachedActiveLibraryId(result?.libraryId)
        return result
    }

    async publishBaselineBatch(expected) {
        const db = await this._openDb()
        return runIdbTx(db, ['sync_meta', 'sync_entities', 'sync_dirty'], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const core = await idbReq(meta.get('core_meta'))
            assertScopeMatches(core, expected)
            if (!core.baselinePending) return false
            await advanceBaselineInTx(tx, core)
            return Boolean(core.baselinePending)
        })
    }

    async switchEndpoint(newEndpointGeneration, options = {}) {
        const nextEp = String(newEndpointGeneration || '').trim()
        if (!nextEp) throw new Error('Endpoint generation identifier required')
        const db = await this._openDb()
        const nextActor = 'act_' + generateCsprngId128()
        const stores = new Set([
            ...V3_STORE_NAMES,
            ...LIBRARY_SCOPED_STORES,
            'sync_recovery_blobs',
            'book_files',
            'fulltext_index',
            ...(options.staged?.projectionStores || [])
        ])
        const result = await runIdbTx(db, [...stores], 'readwrite', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const entStore = tx.objectStore('sync_entities')
            const dirtyStore = tx.objectStore('sync_dirty')
            const pendingStore = tx.objectStore('sync_pending')
            const objStore = tx.objectStore('sync_objects')

            const { core } = await this._resolveWriterActorAndMeta(metaStore, options)
            if (options.ticket) {
                const op = core.pendingBinding?.operation
                if (!options.staged || (op !== 'import' && op !== 'replace')) {
                    throw Object.assign(new Error('Missing staged import'), { code: 'SYNC_SCOPE_CHANGED' })
                }
                assertBindingTicket(core, options.ticket, nextEp, options.targetLibraryId)
                delete core.pendingBinding
            } else if (core.pendingBinding) {
                throw Object.assign(new Error('Binding in progress'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            delete core.baselinePending
            delete core.baselineCursor
            const prevEp = core.endpointGeneration
            const prevLibraryId = core.libraryId
            const prevLibraryUid = core.libraryUid || null
            const sourceEpoch = core.epoch || 1
            const mode = options.mode || 'same_library'
            const isReplace = mode === 'replace_library'
            const targetLibraryId = options.targetLibraryId || prevLibraryId
            const targetLibraryUid = options.targetLibraryUid !== undefined ? options.targetLibraryUid : prevLibraryUid
            const targetEpoch = Number.isSafeInteger(options.targetEpoch) && options.targetEpoch >= 1
                ? options.targetEpoch
                : (mode === 'new_empty_library' || isReplace ? 1 : sourceEpoch)

            const scopeChanged = prevEp !== nextEp || targetLibraryId !== prevLibraryId ||
                targetEpoch !== sourceEpoch || (targetLibraryUid && prevLibraryUid && targetLibraryUid !== prevLibraryUid)
            if (!scopeChanged && mode === 'same_library') {
                if (!core.libraryUid && targetLibraryUid) {
                    core.libraryUid = targetLibraryUid
                    metaStore.put(core)
                }
                return { switched: false, endpointGeneration: nextEp, libraryId: core.libraryId, libraryUid: core.libraryUid || null, epoch: core.epoch, bindingRevision: core.bindingRevision || 1 }
            }

            // Clean old endpoint pending & object tracking without discarding authoritative entities
            const oldPendings = await idbReq(pendingStore.index('byLibraryEndpoint').getAll([prevLibraryId, prevEp])) || []
            for (const p of oldPendings) pendingStore.delete(p.id)
            const oldObjs = await idbReq(objStore.index('byLibraryEndpoint').getAll([prevLibraryId, prevEp])) || []
            for (const o of oldObjs) objStore.delete(o.id)
            const oldDirty = await idbReq(dirtyStore.index('byLibraryEndpoint').getAll([prevLibraryId, prevEp])) || []
            for (const d of oldDirty) dirtyStore.delete(d.key)

            const promotionStore = tx.objectStore('sync_event_promotions')
            for (const scope of [[prevLibraryId, prevEp], [targetLibraryId, nextEp]]) {
                const receipts = await idbReq(promotionStore.index('byEndpoint').getAll(scope))
                for (const receipt of receipts) promotionStore.delete(receipt.id)
            }

            const allEnts = await idbReq(entStore.getAll()) || []
            const activeEnts = isReplace ? [] : allEnts.filter(ent => recordEpoch(ent) === sourceEpoch)
            const rekeyingScope = isReplace || mode === 'foreign_merge' || mode === 'new_empty_library' || targetEpoch !== sourceEpoch || targetLibraryId !== prevLibraryId

            core.endpointGeneration = nextEp
            core.libraryId = targetLibraryId
            core.libraryUid = targetLibraryUid || `uid_${generateCsprngId128()}`
            core.epoch = targetEpoch
            core.bindingRevision = Math.max((core.bindingRevision || 1) + 1, Number(options.targetBindingRevision) || 0)
            core.importedRemoteV2 = false
            core.lastColdSyncAt = 0
            core.quarantinedStreams = []
            delete core.epochInitialization
            metaStore.delete('pending_settings_mirror')
            if (rekeyingScope) {
                core.installActor = nextActor
                core.actorHighWater = {}
                core.pubSeqByLane = { hot: 0, main: 0, trans: 0, ink: 0 }
                core.depIndexReady = false
                core.dirtyDepKeys = []
                if (isReplace) {
                    clearLibraryScopedStoresInTx(tx)
                } else {
                    clearLibraryScopedStoresInTx(tx, { keepEvents: true, keepVisibility: true })
                    // Restore surviving entities via loop below (clearLibraryScopedStoresInTx cleared sync_entities)
                }
            }
            metaStore.put(core)

            let bootstrappedEntities = 0
            for (const ent of activeEnts) {
                const dirtyKey = canonicalJson([core.libraryId, nextEp, ent.key])
                if (rekeyingScope) {
                    if (!isEntityLive(ent.kind, ent)) {
                        entStore.delete(ent.key)
                        dirtyStore.delete(dirtyKey)
                        continue
                    }
                    const remintedState = {
                        V: [[nextActor, ent.P.length]],
                        P: ent.P.map((dot, index) => {
                            if (ent.kind === 'book' && dot[2] === 'asset') {
                                const parsedVal = safeJsonParse(dot[3])
                                if (parsedVal && typeof parsedVal === 'object' && !parsedVal.libraryId && prevLibraryId) {
                                    return [nextActor, index + 1, dot[2], canonicalJson({ ...parsedVal, libraryId: prevLibraryId })]
                                }
                            }
                            return [nextActor, index + 1, dot[2], dot[3]]
                        })
                    }
                    const nextRow = buildEntityRecord(ent.key, remintedState, ent.stateRev, {
                        epoch: targetEpoch,
                        localEditRev: (ent.localEditRev || 0) + 1
                    })
                    entStore.put(nextRow)
                    await writeActorHighWaterInTx(tx, core, nextRow.key, nextActor, nextRow.P.length)
                    dirtyStore.put({
                        key: dirtyKey,
                        libraryId: core.libraryId,
                        endpointGeneration: nextEp,
                        epoch: targetEpoch,
                        bookGen: nextRow.bookGen,
                        entityKey: nextRow.key,
                        lane: nextRow.lane,
                        localEditRev: nextRow.localEditRev,
                        stateRev: nextRow.stateRev,
                        updatedAt: Date.now()
                    })
                    bootstrappedEntities++
                } else {
                    dirtyStore.put({
                        key: dirtyKey,
                        libraryId: core.libraryId,
                        endpointGeneration: nextEp,
                        epoch: core.epoch,
                        bookGen: ent.bookGen,
                        entityKey: ent.key,
                        lane: ent.lane,
                        localEditRev: ent.localEditRev || 0,
                        stateRev: ent.stateRev,
                        updatedAt: Date.now()
                    })
                    bootstrappedEntities++
                }
            }
            if (rekeyingScope) metaStore.put(core)
            if (options.staged) await options.staged.install(tx, core, activeEnts, { replaceMode: isReplace })
            return {
                switched: true,
                mode,
                previousEndpoint: prevEp,
                previousLibraryId: prevLibraryId,
                previousEpoch: sourceEpoch,
                endpointGeneration: nextEp,
                libraryId: core.libraryId,
                libraryUid: core.libraryUid,
                epoch: core.epoch,
                bindingRevision: core.bindingRevision,
                bootstrappedEntities
            }
        })
        if (result.switched && (result.mode === 'foreign_merge' || result.mode === 'new_empty_library' ||
            result.epoch !== result.previousEpoch || result.libraryId !== result.previousLibraryId)) {
            this._processStreamId = generateCsprngId128()
            if (this._actorMode === 'strict') this._processStrictActor = null
        }
        setCachedActiveLibraryId(result?.libraryId)
        return result
    }

    async updatePending(pendingId, change) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_pending', 'sync_meta'], 'readwrite', async tx => {
            const store = tx.objectStore('sync_pending')
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const row = await idbReq(store.get(pendingId))
            if (!row || !core || core.pendingBinding || row.libraryId !== core.libraryId || row.endpointGeneration !== core.endpointGeneration ||
                (row.epoch || core.epoch) !== core.epoch ||
                (change?.expectedBinding && ((core.bindingRevision || 1) !== change.expectedBinding.bindingRevision ||
                    core.endpointGeneration !== change.expectedBinding.endpointGeneration ||
                    core.libraryId !== change.expectedBinding.libraryId))) {
                throw Object.assign(new Error('Pending publication is no longer active'), { code: 'SYNC_SCOPE_CHANGED' })
            }
            const next = { ...row }
            for (const name of ['status', 'remotePhysicalId', 'retryCount', 'attemptedAt']) {
                if (Object.hasOwn(change, name)) next[name] = change[name]
            }
            store.put(next)
            return next
        })
    }

    async setSyncOptions(change, expected = null) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const store = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(store)
            if (expected && (core.libraryId !== expected.libraryId ||
                core.endpointGeneration !== expected.endpointGeneration)) throw new Error('Sync settings belong to a stale endpoint')
            if (change.selectiveSync) core.selectiveSync = { ...core.selectiveSync, ...change.selectiveSync }
            if (typeof change.autoCleanup === 'boolean') core.autoCleanup = change.autoCleanup
            if (change.quarantinedStreams) {
                core.quarantinedStreams = Array.from(new Set([...(core.quarantinedStreams || []), ...change.quarantinedStreams])).sort()
            }
            if (change.lastColdSyncAt !== undefined) core.lastColdSyncAt = change.lastColdSyncAt
            store.put(core)
            return core
        })
    }

    async getContentBlocks(digests) {
        const unique = [...new Set(digests || [])].filter(Boolean)
        if (!unique.length) return new Map()
        const db = await this._openDb()
        return await runIdbTx(db, ['content_blocks'], 'readonly', async tx => {
            const store = tx.objectStore('content_blocks')
            const rows = await Promise.all(unique.map(digest => idbReq(store.get(digest))))
            return new Map(rows.filter(Boolean).map(row => [row.digest, row]))
        })
    }

    async putContentBlocks(blocks) {
        if (!blocks.length) return
        const db = await this._openDb()
        await runIdbTx(db, ['content_blocks'], 'readwrite', async tx => {
            const store = tx.objectStore('content_blocks')
            for (const block of blocks) {
                const current = await idbReq(store.get(block.digest))
                const mergedScopes = [...new Set([...(current?.publishedScopes || []), ...(block.publishedScopes || [])])]
                store.put(mergedScopes.length ? { ...block, publishedScopes: mergedScopes } : block)
            }
        })
    }

    async getPublishedBlockDigests(scopeKey, digests) {
        return await getPublishedBlockDigestsInDb(await this._openDb(), scopeKey, digests)
    }

    async markPublishedBlock(blockOrDigest, scopeKey, meta = {}) {
        await putPublishedBlockReceiptInDb(await this._openDb(), blockOrDigest, scopeKey, meta)
    }

    async projectAll(projectionStores, projectionWriter, options = {}) {
        const db = await this._openDb()
        return await runIdbTx(db, [...new Set(['sync_entities', 'sync_meta', 'content_blocks', 'sync_events', ...projectionStores])], 'readwrite',
            async tx => {
                const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
                return await projectionWriter(tx, null, core, options)
            })
    }

    async countRemainingWork(lanes = null, expected = null) {
        const db = await this._openDb()
        const need = ['sync_dirty', 'sync_pending', 'sync_objects', 'sync_meta', 'content_blocks'].filter(n => db.objectStoreNames.contains(n))
        return await runIdbTx(db, need, 'readonly', async tx => {
            const core = expected || await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            return await countRemainingWorkInTx(tx, core, lanes)
        })
    }

    async snapshotAuthority({ includeBookBlobs = false } = {}) {
        await this.ensureMeta()
        const db = await this._openDb()
        return await runIdbTx(db, V3_STORE_NAMES, 'readonly', tx =>
            buildAuthoritySnapshotInTx(tx, { includeBookBlobs, idbReq }))
    }

    async restoreAuthority(snapshot, { expectedSource = null, projectionStores = [], projectionWriter = null, pruneMissing = true } = {}) {
        const completeness = findMissingSnapshotBlocks(snapshot || {}, { includeBookBlobs: false })
        if (completeness.missingEvents.length || completeness.missingBlocks.length) {
            throw Object.assign(
                new Error(`Synchronization backup is missing ${completeness.missingBlocks.length} required content block(s)`),
                { code: 'SYNC_BACKUP_INCOMPLETE', missingBlocks: completeness.missingBlocks, missingEvents: completeness.missingEvents }
            )
        }
        const db = await this._openDb()
        const nextLibraryId = `lib_${generateCsprngId128().slice(0, 24)}`
        const actor = 'act_' + generateCsprngId128()
        const txStores = [...new Set([
            ...V3_STORE_NAMES, ...LIBRARY_SCOPED_STORES, 'book_files', 'fulltext_index', ...projectionStores
        ])].filter(name => db.objectStoreNames.contains(name))
        const result = await runIdbTx(db, txStores, 'readwrite', async tx => {
            const { core } = await this._resolveWriterActorAndMeta(tx.objectStore('sync_meta'))
            return await applyAuthorityRestoreInTx(tx, core, snapshot, {
                nextLibraryId, actor, pruneMissing, expectedSource, projectionWriter,
                assertScopeMatches, saveInkEvents, buildEntityRecord, writeActorHighWaterInTx
            })
        })
        this._processStreamId = generateCsprngId128()
        if (result.actorMode === 'strict') this._processStrictActor = null
        setCachedActiveLibraryId(result?.libraryId)
        return result
    }

    async getAllEntitiesMap() {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) return new Map()
        return await runIdbTx(db, ['sync_entities', 'sync_meta'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const rows = await idbReq(tx.objectStore('sync_entities').getAll()) || []
            const map = new Map()
            for (const r of rows) {
                if (recordEpoch(r) !== (core?.epoch ?? 1)) continue
                map.set(r.key, { V: r.V, P: r.P })
            }
            return map
        })
    }

    async getAppliedObjectsForEndpoint(libraryId = null, endpointGeneration = null, { epoch = null, lane = null } = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_objects')) return []
        return await runIdbTx(db, ['sync_objects', 'sync_meta'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const lib = libraryId || core?.libraryId
            const ep = endpointGeneration || core?.endpointGeneration
            const epNum = epoch ?? core?.epoch
            if (!lib || !ep) return []
            const objStore = tx.objectStore('sync_objects')
            const rows = (lane && epNum != null && objStore.indexNames.contains('byScopeLane'))
                ? (await idbReq(objStore.index('byScopeLane').getAll([lib, ep, epNum, lane])) || [])
                : (await idbReq(objStore.index('byLibraryEndpoint').getAll([lib, ep])) || [])
            return rows.filter(row => !row.unresolvedInk && (epNum == null || (row.epoch ?? 1) === epNum) && (!lane || row.lane === lane))
        })
    }

    async getReadyInkPacks(expected) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_objects', 'sync_events', 'sync_event_promotions'], 'readonly', async tx => {
            const rows = await idbReq(tx.objectStore('sync_objects').index('byLibraryEndpoint')
                .getAll([expected.libraryId, expected.endpointGeneration])) || []
            const events = tx.objectStore('sync_events')
            const promotions = tx.objectStore('sync_event_promotions')
            const packs = []
            let waiting = 0
            for (const row of rows) {
                const deferred = row.unresolvedInk
                if (row.epoch !== expected.epoch || !deferred) continue
                const receipts = await Promise.all(deferred.waiting.map(key => idbReq(promotions.get(promotionId(expected, key)))))
                if (receipts.some(receipt => !receipt?.available)) {
                    waiting++
                    continue
                }
                packs.push({ ...row, header: deferred.header, stateMap: new Map(deferred.states),
                    ink: { G: await readInkEvents(events, deferred.G), I: await readInkEvents(events, deferred.I), standalone: false } })
            }
            return { packs, waiting }
        })
    }

    /**
     * Enqueue one or more entity mutations synchronously onto an already-open IDB
     * readwrite transaction (callback style) so legacy db.js operations and CRDT
     * state/dirty metadata commit atomically in the exact same transaction.
     */
    enqueueMutationInTx(tx, operations = [], options = {}) {
        const stores = tx?.objectStoreNames
        if (!['sync_entities', 'sync_dirty', 'sync_meta'].every(name => stores?.contains?.(name))) return
        const ops = (Array.isArray(operations) ? operations : [operations]).filter(Boolean)
        if (ops.length === 0) return

        const previous = this._queuedMutations.get(tx)
        const apply = () => this._mutateInTx(tx, ops, options)
        const queued = previous ? previous.then(apply) : apply()
        this._queuedMutations.set(tx, queued)
        queued.then(res => {
            if (res?.core?.libraryId && typeof tx?.addEventListener === 'function') {
                tx.addEventListener('complete', () => setCachedActiveLibraryId(res.core.libraryId), { once: true })
            }
        }, () => {
            try { tx.abort() } catch (error) {
                if (error.name !== 'InvalidStateError') throw error
            }
        })
        return queued
    }

    static keys = ENTITY_KEY_BUILDERS
}
