// js/sync-v3/repository.js
// Single authoritative IndexedDB transaction repository for EP-SCK+.
// Enforces zero non-IDB awaits inside transactions, endpoint isolation,
// business actor vs transport streamId separation, and explicit observation tokens.

import {
    EMPTY_ENTITY,
    EquivocationError,
    canonicalEntityKey,
    canonicalJson,
    detectActorHighWaterAnomaly,
    entitiesEqual,
    editEntity,
    joinEntity,
    observedDotsByField,
    parseEntityKey
} from './kernel.js'
import {
    getLaneForEntityKey,
    makeBookKey,
    makeBookSettingsKey,
    makeBookTagKey,
    makeBookmarkKey,
    makeCustomListKey,
    makeHighlightKey,
    makeListMemberKey,
    makePdfDrawingKey,
    makePortalKey,
    makeProgressKey,
    makeReadingPresetKey,
    makeSessionKey,
    makeSettingsKey,
    makeTagDefKey,
    makeTranslationKey
} from './domain.js'
import { checkedInkEvents, InkEventWriter, needInkEvents, unionInkEvents } from './ink.js'

export const V3_STORE_NAMES = Object.freeze([
    'sync_entities',
    'sync_dirty',
    'sync_pending',
    'sync_objects',
    'sync_meta',
    'content_blocks',
    'sync_events',
    'sync_event_promotions'
])

export const CANONICAL_TOMB_TYPES = Object.freeze({
    book: 'book', books: 'book',
    highlight: 'highlight', highlights: 'highlight',
    bookmark: 'bookmark', bookmarks: 'bookmark',
    customlist: 'custom_list', custom_list: 'custom_list', customlists: 'custom_list', list: 'custom_list', lists: 'custom_list',
    pdfdrawing: 'pdf_drawing', pdf_drawing: 'pdf_drawing', pdfdrawings: 'pdf_drawing', drawing: 'pdf_drawing', drawings: 'pdf_drawing',
    chaptertranslation: 'chapter_translation', chapter_translation: 'chapter_translation', chaptertranslations: 'chapter_translation', translation: 'chapter_translation', translations: 'chapter_translation',
    portal: 'portal', portals: 'portal',
    readingsession: 'reading_session', reading_session: 'reading_session', readingsessions: 'reading_session', session: 'reading_session', sessions: 'reading_session'
})

export function normalizeTombstoneTypeCanonical(type) {
    const clean = String(type || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
    return Object.hasOwn(CANONICAL_TOMB_TYPES, clean) ? CANONICAL_TOMB_TYPES[clean]
        : (String(type || 'unknown').trim().toLowerCase() || 'unknown')
}

export function generateCsprngId128() {
    if (globalThis.crypto?.getRandomValues) {
        const buf = new Uint8Array(16)
        globalThis.crypto.getRandomValues(buf)
        let out = ''
        for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, '0')
        return out
    }
    if (globalThis.crypto?.randomUUID) {
        return globalThis.crypto.randomUUID().replace(/-/g, '')
    }
    throw new Error('CSPRNG unavailable for EP-SCK+ identity generation')
}

export function upgradeDbToV14(db, upgradeTx, oldVersion) {
    upgradeDbToV13(db, upgradeTx, oldVersion)
    if (!db.objectStoreNames.contains('sync_events')) {
        const events = db.createObjectStore('sync_events', { keyPath: 'key' })
        events.createIndex('byPromotedPage', ['promotedEpoch', 'event.pageKey'])
    }
    if (!db.objectStoreNames.contains('sync_event_promotions')) {
        const promotions = db.createObjectStore('sync_event_promotions', { keyPath: 'id' })
        promotions.createIndex('byEndpoint', ['libraryId', 'endpointGeneration'])
    }
}

/**
 * Upgrade IndexedDB schema cleanly to v13:
 * - Compound key ['type', 'id'] on deleted_records (fixes N2 cross-type collision)
 * - 6 EP-SCK+ authoritative stores: sync_entities, sync_dirty, sync_pending, sync_objects, sync_meta, content_blocks
 */
export function upgradeDbToV13(db, upgradeTx, oldVersion) {
    if (!db.objectStoreNames.contains('deleted_records')) {
        const delStore = db.createObjectStore('deleted_records', { keyPath: ['type', 'id'] })
        delStore.createIndex('type', 'type', { unique: false })
        delStore.createIndex('id', 'id', { unique: false })
        delStore.createIndex('deletedAt', 'deletedAt', { unique: false })
    } else if (oldVersion > 0 && oldVersion < 13 && upgradeTx) {
        const existingStore = upgradeTx.objectStore('deleted_records')
        if (!Array.isArray(existingStore.keyPath)) {
            const getAllReq = existingStore.getAll()
            getAllReq.onsuccess = () => {
                const rows = Array.isArray(getAllReq.result) ? getAllReq.result : []
                db.deleteObjectStore('deleted_records')
                const delStore = db.createObjectStore('deleted_records', { keyPath: ['type', 'id'] })
                delStore.createIndex('type', 'type', { unique: false })
                delStore.createIndex('id', 'id', { unique: false })
                delStore.createIndex('deletedAt', 'deletedAt', { unique: false })
                for (const row of rows) {
                    if (row && row.id != null) {
                        delStore.put({
                            ...row,
                            id: String(row.id),
                            type: normalizeTombstoneTypeCanonical(row.type || row.recordType)
                        })
                    }
                }
            }
        }
    }

    if (!db.objectStoreNames.contains('sync_entities')) {
        const entStore = db.createObjectStore('sync_entities', { keyPath: 'key' })
        entStore.createIndex('lane', 'lane', { unique: false })
        entStore.createIndex('kind', 'kind', { unique: false })
        entStore.createIndex('bookGen', 'bookGen', { unique: false })
        entStore.createIndex('stateRev', 'stateRev', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_dirty')) {
        const dirtyStore = db.createObjectStore('sync_dirty', { keyPath: 'key' })
        dirtyStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        dirtyStore.createIndex('lane', 'lane', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_pending')) {
        const pendingStore = db.createObjectStore('sync_pending', { keyPath: 'id' })
        pendingStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        pendingStore.createIndex('status', 'status', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_objects')) {
        const objStore = db.createObjectStore('sync_objects', { keyPath: 'id' })
        objStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        objStore.createIndex('lane', 'lane', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_meta')) {
        db.createObjectStore('sync_meta', { keyPath: 'key' })
    }

    if (!db.objectStoreNames.contains('content_blocks')) {
        db.createObjectStore('content_blocks', { keyPath: 'digest' })
    }
}

function idbReq(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error || new Error('IDB request failed'))
    })
}

const promotionId = (core, key) => canonicalJson([core.libraryId, core.endpointGeneration, core.epoch, key])

export async function readInkEvents(store, keys) {
    const entries = await Promise.all([...keys].map(key => idbReq(store.get(key))))
    return new Map(entries.filter(Boolean).map(({ key, event }) => [key, event]))
}

async function saveInkEvents(store, events, G = new Map(), epoch = null) {
    const stored = await Promise.all([...events.keys()].map(key => idbReq(store.get(key))))
    const existing = new Map(stored.filter(Boolean).map(row => [row.key, row]))
    for (const [key, event] of events) {
        const old = existing.get(key)
        if (old && canonicalJson(old.event) !== canonicalJson(event)) return key
    }
    for (const [key, event] of events) {
        const old = existing.get(key)
        if (G.has(key) || !old) {
            store.put({ ...old, key, event, ...(G.has(key) && { promotedEpoch: epoch }) })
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

const recordEpoch = row => row?.epoch ?? 1

function buildEntityRecord(entityKey, state, prevRev = 0, extra = {}) {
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
        unresolved: Boolean(extra.unresolved),
        updatedAt: Date.now()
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
        // Strict-mode business actor is ephemeral per writer process (reused within same process)
        this._processStrictActor = this._actorMode === 'strict' ? `act_${generateCsprngId128()}` : null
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
        return await runIdbTx(db, ['sync_meta'], 'readwrite', async tx => {
            const store = tx.objectStore('sync_meta')
            let core = await idbReq(store.get('core_meta'))
            if (!core) {
                const libId = options.libraryId || this._defaultLibraryId || `lib_${generateCsprngId128().slice(0, 24)}`
                core = {
                    key: 'core_meta',
                    libraryId: libId,
                    epoch: Math.max(1, Number(options.epoch) || 1),
                    endpointGeneration: String(options.endpointGeneration || 'ep_local_0'),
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
    }

    async _resolveWriterActorAndMeta(metaStore, options = {}) {
        let core = await idbReq(metaStore.get('core_meta'))
        if (!core) {
            core = {
                key: 'core_meta',
                libraryId: options.libraryId || this._defaultLibraryId || `lib_${generateCsprngId128().slice(0, 24)}`,
                epoch: Math.max(1, Number(options.epoch) || 1),
                endpointGeneration: String(options.endpointGeneration || 'ep_local_0'),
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
        if (options.actorOverride) return { core, actor: String(options.actorOverride) }
        if (effectiveMode === 'strict') {
            if (!this._processStrictActor) this._processStrictActor = `act_${generateCsprngId128()}`
            return { core, actor: this._processStrictActor }
        }
        if (!core.installActor) {
            core.installActor = `act_${generateCsprngId128()}`
            metaStore.put(core)
        }
        return { core, actor: core.installActor }
    }

    async setActorMode(mode) {
        const normalized = mode === 'strict' ? 'strict' : 'normal'
        this._actorMode = normalized
        if (normalized === 'strict' && !this._processStrictActor) {
            this._processStrictActor = `act_${generateCsprngId128()}`
        }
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
            if (core.actorMode === 'strict') this._processStrictActor = nextActor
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
        const storeNames = Array.from(new Set(['sync_entities', 'sync_dirty', 'sync_meta', ...extraStores,
            ...(options.inkEvents ? ['sync_events'] : [])]))

        return await runIdbTx(db, storeNames, 'readwrite', tx => this._mutateInTx(tx, operations, options))
    }

    async _mutateInTx(tx, operations, options) {
        const entStore = tx.objectStore('sync_entities')
        const dirtyStore = tx.objectStore('sync_dirty')
        const metaStore = tx.objectStore('sync_meta')
        const { core, actor } = await this._resolveWriterActorAndMeta(metaStore, options)
        const results = []
        if (options.inkEvents) {
            const conflict = await saveInkEvents(tx.objectStore('sync_events'), checkedInkEvents(options.inkEvents))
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
            const operation = typeof op.patch === 'function' ? op.patch(prevState, existing) : op
            if (!operation?.patch) continue
            const edited = editEntity(prevState, actor, operation.patch, operation.seenByField ?? null)
            const dirtyKey = canonicalJson([core.libraryId, core.endpointGeneration, parsed.key])
            const existingDirty = await idbReq(dirtyStore.get(dirtyKey))
            const nextLocalRev = Math.max(existing?.localEditRev || 0, existingDirty?.localEditRev || 0) + 1
            const rec = buildEntityRecord(parsed.key, edited.state, existing?.stateRev, { ...op, epoch: core.epoch, localEditRev: nextLocalRev })
            entStore.put(rec)

            const maxForActor = edited.state.V.find(v => v[0] === actor)?.[1] || 0
            if (maxForActor > (core.actorHighWater?.[parsed.key]?.[actor] ?? 0)) {
                core.actorHighWater ??= {}
                core.actorHighWater[parsed.key] = { ...core.actorHighWater[parsed.key], [actor]: maxForActor }
            }

            dirtyStore.put({
                key: dirtyKey,
                libraryId: core.libraryId,
                endpointGeneration: core.endpointGeneration,
                epoch: core.epoch,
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
        metaStore.put(core)
        if (options.projectionWriter) await options.projectionWriter(tx, results, core)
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
            const libraryId = options.libraryId || core.libraryId
            const endpointGeneration = options.endpointGeneration || core.endpointGeneration

            const allDirty = await idbReq(dirtyStore.index('byLibraryEndpoint').getAll([libraryId, endpointGeneration]))
            let laneDirty = (allDirty || []).filter(d => d?.lane === lane && recordEpoch(d) === core.epoch)
            const bookGen = lane === 'hot' ? options.bookGen || (laneDirty[0] && parseEntityKey(laneDirty[0].entityKey).generationId) : null
            if (bookGen) laneDirty = laneDirty.filter(d => parseEntityKey(d.entityKey).generationId === bookGen)
            if (laneDirty.length === 0 && !options.includeCleanEntities) {
                return null
            }

            const stateMap = new Map()
            const frozenDirtyRevs = []
            const maxEntities = Number(options.maxEntities) || 1000

            if (options.includeCleanEntities) {
                const allLaneEnts = await idbReq(entStore.index('lane').getAll(lane))
                for (const ent of (allLaneEnts || [])) {
                    if (!ent || recordEpoch(ent) !== core.epoch || bookGen && ent.bookGen !== bookGen) continue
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

            if (pendingInput.libraryId !== core.libraryId || pendingInput.endpointGeneration !== core.endpointGeneration) {
                throw new Error('Refusing to persist pending pack for stale library/endpoint')
            }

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
                status: pendingInput.status || 'FROZEN',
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

    async getInkPublicationInputs(stateMap, expected) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_meta', 'sync_events', 'sync_event_promotions'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            if (core.libraryId !== expected.libraryId || core.endpointGeneration !== expected.endpointGeneration ||
                core.epoch !== expected.epoch) throw new Error('Synchronization scope changed while freezing ink')
            const eventStore = tx.objectStore('sync_events')
            const promotionStore = tx.objectStore('sync_event_promotions')
            const needed = [...needInkEvents(stateMap).values()].flatMap(keys => [...keys])
            const events = await readInkEvents(eventStore, needed)
            const known = new Map()
            for (const page of stateMap.keys()) {
                const rows = await idbReq(eventStore.index('byPromotedPage').getAll([core.epoch, page]))
                for (const row of rows) known.set(row.key, row.event)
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

    async getPendingForEndpoint(libraryId = null, endpointGeneration = null) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_pending')) return []
        return await runIdbTx(db, ['sync_pending', 'sync_meta'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const lib = libraryId || core?.libraryId
            const ep = endpointGeneration || core?.endpointGeneration
            if (!lib || !ep) return []
            return await idbReq(tx.objectStore('sync_pending').index('byLibraryEndpoint').getAll([lib, ep])) || []
        })
    }

    async receiveVerifiedPacks(decodedPacks = [], options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_entities')) return { appliedEntities: 0, equivocations: [], anomalies: [] }
        const extraStores = Array.isArray(options.extraStores) ? options.extraStores : []
        const storeNames = Array.from(new Set(['sync_entities', 'sync_objects', 'sync_meta', ...extraStores,
            ...(decodedPacks.some(pack => pack?.ink) ? ['sync_events', 'sync_event_promotions'] : [])]))

        return await runIdbTx(db, storeNames, 'readwrite', async tx => {
            const entStore = tx.objectStore('sync_entities')
            const objStore = tx.objectStore('sync_objects')
            const metaStore = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(metaStore, options)

            const endpointGen = options.endpointGeneration || core.endpointGeneration
            const libraryId = options.libraryId || core.libraryId
            if (libraryId !== core.libraryId || endpointGen !== core.endpointGeneration) {
                throw new Error('Refusing receiveVerifiedPacks for mismatched library or endpointGeneration')
            }

            let appliedEntities = 0
            let appliedPacks = 0
            const equivocations = []
            const anomalies = []
            const updatedEntities = new Map()
            const deferredInk = []

            for (const pack of decodedPacks) {
                if (!pack || !pack.header || !pack.stateMap) continue
                if (pack.header.libraryId !== core.libraryId || pack.header.epoch !== core.epoch) {
                    continue
                }
                const objId = canonicalJson([
                    libraryId, endpointGen, pack.physicalId || pack.header.streamId, pack.header.lane, pack.header.pubSeq, pack.sha256
                ])
                let packFailedEquivocation = false

                // Pre-check anomalies & join against current DB state
                const stagedForPack = new Map()
                for (const [rawKey, incomingState] of pack.stateMap.entries()) {
                    const key = canonicalEntityKey(rawKey)
                    const stored = updatedEntities.get(key) || await idbReq(entStore.get(key))
                    const currentRec = recordEpoch(stored) === core.epoch ? stored : null
                    const currentState = currentRec ? { V: currentRec.V, P: currentRec.P } : EMPTY_ENTITY

                    // High-water diagnostic for stable actor
                    const localHw = core.actorHighWater?.[key]?.[core.installActor] || 0
                    const hwAnomaly = core.actorMode === 'normal'
                        ? detectActorHighWaterAnomaly(incomingState, core.installActor, localHw)
                        : null
                    if (hwAnomaly) {
                        anomalies.push({ entityKey: key, ...hwAnomaly })
                    }

                    try {
                        const joined = joinEntity(currentState, incomingState)
                        if (!entitiesEqual(currentState, joined)) {
                            stagedForPack.set(key, buildEntityRecord(key, joined, currentRec?.stateRev, { ...currentRec, epoch: core.epoch }))
                        }
                    } catch (err) {
                        if (err instanceof EquivocationError) {
                            packFailedEquivocation = true
                            equivocations.push({
                                entityKey: key,
                                packObject: pack.fileName || pack.header.streamId,
                                ...err.details
                            })
                        } else {
                            throw err
                        }
                    }
                }

                if (pack.ink) {
                    if (packFailedEquivocation) continue
                    const eventStore = tx.objectStore('sync_events')
                    const promotionStore = tx.objectStore('sync_event_promotions')
                    const payloads = unionInkEvents(new Map(pack.ink.G), pack.ink.I)
                    const needed = [...needInkEvents(pack.stateMap).values()].flatMap(keys => [...keys])
                    const external = needed.filter(key => !payloads.has(key))
                    const receipts = await Promise.all(external.map(key => idbReq(promotionStore.get(promotionId(core, key)))))
                    const waiting = external.filter((key, i) => !receipts[i]?.available)
                    const conflict = await saveInkEvents(eventStore, payloads, waiting.length ? undefined : pack.ink.G, core.epoch)
                    if (conflict) {
                        equivocations.push({ packObject: pack.fileName, eventKey: conflict })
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
                        continue
                    }
                    for (const key of pack.ink.G.keys()) {
                        const id = promotionId(core, key)
                        const existing = await idbReq(promotionStore.get(id))
                        if (!existing) promotionStore.put({ id, libraryId, endpointGeneration: endpointGen, available: true, confirmed: false })
                    }
                }

                // Commit merged entities even if one entity in pack had equivocation (other valid entities merge;
                // only mark object applied if zero equivocations on that pack!)
                for (const [k, nextRec] of stagedForPack.entries()) {
                    entStore.put(nextRec)
                    updatedEntities.set(k, nextRec)
                    appliedEntities++
                }

                if (!packFailedEquivocation) {
                    const previous = await idbReq(objStore.get(objId))
                    objStore.put({
                        id: objId,
                        libraryId,
                        endpointGeneration: endpointGen,
                        physicalId: pack.physicalId || null,
                        fileName: pack.fileName || null,
                        lane: pack.header.lane,
                        streamId: pack.header.streamId,
                        pubSeq: pack.header.pubSeq,
                        height: pack.header.height,
                        epoch: pack.header.epoch,
                        schemaMajor: pack.header.schemaMajor,
                        schemaMinor: pack.header.schemaMinor,
                        canCompact: pack.canCompact,
                        inkStandalone: pack.ink?.standalone,
                        pendingAssets: pack.pendingAssets || [],
                        sha256: pack.sha256,
                        cover: pack.header.cover,
                        appliedAt: previous?.appliedAt ?? options.appliedAt ?? Date.now()
                    })
                    appliedPacks++
                }
            }

            if (equivocations.length > 0) {
                core.equivocations = [...(core.equivocations || []), ...equivocations].slice(-200)
            }
            if (anomalies.length > 0) {
                core.actorAnomalies = [...(core.actorAnomalies || []), ...anomalies].slice(-50)
                // Quarantine & rotate local actor immediately when offline clone / rollback detected
                core.installActor = `act_${generateCsprngId128()}`
            }
            metaStore.put(core)

            if (typeof options.projectionWriter === 'function' && (updatedEntities.size || appliedPacks)) {
                await options.projectionWriter(tx, updatedEntities, core)
            }

            return { appliedEntities, appliedPacks, equivocations, anomalies, updatedEntities, deferredInk }
        })
    }

    async ackPending(pendingId, options = {}) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_pending')) return { acked: false }
        return await runIdbTx(db, ['sync_pending', 'sync_dirty', 'sync_meta', 'sync_event_promotions'], 'readwrite', async tx => {
            const pendingStore = tx.objectStore('sync_pending')
            const dirtyStore = tx.objectStore('sync_dirty')
            const metaStore = tx.objectStore('sync_meta')

            const core = await idbReq(metaStore.get('core_meta'))
            const pending = await idbReq(pendingStore.get(pendingId))
            if (!pending || !core) return { acked: false, reason: 'missing' }

            const targetEp = options.endpointGeneration || core.endpointGeneration
            const targetLib = options.libraryId || core.libraryId
            if (pending.libraryId !== targetLib || targetLib !== core.libraryId ||
                pending.endpointGeneration !== targetEp || targetEp !== core.endpointGeneration ||
                (pending.epoch || core.epoch) !== core.epoch) {
                return { acked: false, reason: 'endpoint_mismatch' }
            }

            if (pending.promotedInkKeys?.length) {
                if (options.confirmedSha256 !== pending.sha256) return { acked: false, reason: 'unverified_promotion' }
                const promotions = tx.objectStore('sync_event_promotions')
                const ids = pending.promotedInkKeys.map(key => promotionId(core, key))
                const rows = await Promise.all(ids.map(id => idbReq(promotions.get(id))))
                if (rows.some(row => !row?.available)) return { acked: false, reason: 'unverified_promotion' }
                for (const row of rows) promotions.put({ ...row, confirmed: true })
            }

            let clearedDirty = 0
            let preservedDirty = 0
            for (const [entityKey, frozenRev] of (pending.frozenDirtyRevs || [])) {
                const dirtyKey = canonicalJson([pending.libraryId, pending.endpointGeneration, entityKey])
                const curDirty = await idbReq(dirtyStore.get(dirtyKey))
                if (!curDirty) continue
                if (curDirty.localEditRev === frozenRev) {
                    dirtyStore.delete(dirtyKey)
                    clearedDirty++
                } else {
                    preservedDirty++
                }
            }
            pendingStore.delete(pendingId)
            for (const id of pending.supersedes || []) pendingStore.delete(id)
            return { acked: true, clearedDirty, preservedDirty }
        })
    }

    async switchEndpoint(newEndpointGeneration, options = {}) {
        const nextEp = String(newEndpointGeneration || '').trim()
        if (!nextEp) throw new Error('Endpoint generation identifier required')
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_meta', 'sync_entities', 'sync_dirty', 'sync_pending', 'sync_objects', 'sync_event_promotions'], 'readwrite', async tx => {
            const metaStore = tx.objectStore('sync_meta')
            const entStore = tx.objectStore('sync_entities')
            const dirtyStore = tx.objectStore('sync_dirty')
            const pendingStore = tx.objectStore('sync_pending')
            const objStore = tx.objectStore('sync_objects')

            const { core } = await this._resolveWriterActorAndMeta(metaStore, options)
            const prevEp = core.endpointGeneration
            const targetLibraryId = options.targetLibraryId || core.libraryId
            if (prevEp === nextEp && targetLibraryId === core.libraryId) return { switched: false, endpointGeneration: nextEp }

            // Clean old endpoint pending & object tracking without discarding authoritative entities
            const oldPendings = await idbReq(pendingStore.index('byLibraryEndpoint').getAll([core.libraryId, prevEp])) || []
            for (const p of oldPendings) pendingStore.delete(p.id)
            const oldObjs = await idbReq(objStore.index('byLibraryEndpoint').getAll([core.libraryId, prevEp])) || []
            for (const o of oldObjs) objStore.delete(o.id)
            const oldDirty = await idbReq(dirtyStore.index('byLibraryEndpoint').getAll([core.libraryId, prevEp])) || []
            for (const d of oldDirty) dirtyStore.delete(d.key)

            const promotionStore = tx.objectStore('sync_event_promotions')
            for (const scope of [[core.libraryId, prevEp], [targetLibraryId, nextEp]]) {
                const receipts = await idbReq(promotionStore.index('byEndpoint').getAll(scope))
                for (const receipt of receipts) promotionStore.delete(receipt.id)
            }

            core.endpointGeneration = nextEp
            core.libraryId = targetLibraryId
            core.importedRemoteV2 = false
            core.lastColdSyncAt = 0
            core.quarantinedStreams = []
            if (core.epoch > 1) core.epochInitialization = { previousEpoch: core.epoch - 1 }
            metaStore.put(core)

            // Mark all current authoritative entities dirty for bootstrap to new endpoint
            const allEnts = await idbReq(entStore.getAll()) || []
            for (const ent of allEnts) {
                if (recordEpoch(ent) !== core.epoch) continue
                const dirtyKey = canonicalJson([core.libraryId, nextEp, ent.key])
                dirtyStore.put({
                    key: dirtyKey,
                    libraryId: core.libraryId,
                    endpointGeneration: nextEp,
                    epoch: core.epoch,
                    entityKey: ent.key,
                    lane: ent.lane,
                    localEditRev: ent.localEditRev || 0,
                    stateRev: ent.stateRev,
                    updatedAt: Date.now()
                })
            }
            return { switched: true, previousEndpoint: prevEp, endpointGeneration: nextEp, bootstrappedEntities: allEnts.length }
        })
    }

    async updatePending(pendingId, change) {
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_pending', 'sync_meta'], 'readwrite', async tx => {
            const store = tx.objectStore('sync_pending')
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const row = await idbReq(store.get(pendingId))
            if (!row || !core || row.libraryId !== core.libraryId || row.endpointGeneration !== core.endpointGeneration ||
                (row.epoch || core.epoch) !== core.epoch) throw new Error('Pending publication is no longer active')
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
            if (expected && (core.libraryId !== expected.libraryId || core.epoch !== expected.epoch ||
                core.endpointGeneration !== expected.endpointGeneration)) throw new Error('Sync settings belong to a stale endpoint')
            if (change.selectiveSync) core.selectiveSync = { ...core.selectiveSync, ...change.selectiveSync }
            if (typeof change.autoCleanup === 'boolean') core.autoCleanup = change.autoCleanup
            if (change.epochSealed === true) delete core.epochInitialization
            if (change.quarantinedStreams) {
                core.quarantinedStreams = Array.from(new Set([...(core.quarantinedStreams || []), ...change.quarantinedStreams])).sort()
            }
            if (change.lastColdSyncAt !== undefined) core.lastColdSyncAt = change.lastColdSyncAt
            store.put(core)
            return core
        })
    }

    async getContentBlocks(digests) {
        const db = await this._openDb()
        return await runIdbTx(db, ['content_blocks'], 'readonly', async tx => {
            const store = tx.objectStore('content_blocks')
            const rows = await Promise.all(Array.from(digests, digest => idbReq(store.get(digest))))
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

    async markPublishedBlock(block, scopeKey) {
        const db = await this._openDb()
        await runIdbTx(db, ['content_blocks'], 'readwrite', async tx => {
            const store = tx.objectStore('content_blocks')
            const current = await idbReq(store.get(block.digest))
            const publishedScopes = [...new Set([...(current?.publishedScopes || []), scopeKey])]
            store.put({ ...block, publishedScopes })
        })
    }

    async projectAll(projectionStores, projectionWriter) {
        const db = await this._openDb()
        return await runIdbTx(db, [...new Set(['sync_entities', 'sync_meta', 'content_blocks', 'sync_events', ...projectionStores])], 'readwrite',
            async tx => {
                const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
                return await projectionWriter(tx, null, core)
            })
    }

    async snapshotAuthority() {
        await this.ensureMeta()
        const db = await this._openDb()
        return await runIdbTx(db, V3_STORE_NAMES, 'readonly', async tx => {
            const read = name => idbReq(tx.objectStore(name).getAll())
            const [entities, dirty, pending, objects, meta, blocks, events] = await Promise.all(
                V3_STORE_NAMES.slice(0, -1).map(read))
            const { installActor, actorHighWater, pubSeqByLane, ...library } = meta.find(record => record.key === 'core_meta')
            const active = row => recordEpoch(row) === library.epoch
            const current = row => active(row) && row.libraryId === library.libraryId && row.endpointGeneration === library.endpointGeneration
            const activeEntities = entities.filter(active)
            const activeObjects = objects.filter(current)
            const needed = new Set([...needInkEvents(new Map(activeEntities.map(row => [row.key, row])), Number.MAX_SAFE_INTEGER)
                .values()].flatMap(keys => [...keys]))
            for (const row of activeObjects) {
                if (!row.unresolvedInk) continue
                for (const key of [...row.unresolvedInk.G, ...row.unresolvedInk.I]) needed.add(key)
            }
            return { library, entities: activeEntities, dirty: dirty.filter(current),
                pending: pending.filter(current), objects: activeObjects, blocks,
                events: events.filter(row => needed.has(row.key) || row.promotedEpoch === library.epoch) }
        })
    }

    async importOperationsOnce(operations, marker = 'migratedFromV2', blocks = []) {
        if (!['migratedFromV2', 'importedRemoteV2'].includes(marker)) throw new Error('Unknown sync migration')
        const db = await this._openDb()
        return await runIdbTx(db, ['sync_entities', 'sync_dirty', 'sync_meta', 'content_blocks'], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(meta)
            if (core[marker]) return false
            const { core: updated } = await this._mutateInTx(tx, operations, { skipExisting: true })
            for (const block of blocks) tx.objectStore('content_blocks').put(block)
            updated[marker] = true
            meta.put(updated)
            return true
        })
    }

    async advanceEpoch(epoch, snapshot, { initialize = false, backupName = null } = {}) {
        if (!backupName) throw new Error('A verified backup is required to advance the epoch')
        const db = await this._openDb()
        const actor = 'act_' + generateCsprngId128()
        const next = await runIdbTx(db, V3_STORE_NAMES, 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(meta)
            if (!Number.isSafeInteger(epoch) || epoch <= core.epoch || (initialize && epoch !== core.epoch + 1) ||
                snapshot.library.libraryId !== core.libraryId || snapshot.library.epoch !== core.epoch ||
                snapshot.library.endpointGeneration !== core.endpointGeneration) {
                throw new Error('The backup does not match the active synchronization scope')
            }
            const entities = tx.objectStore('sync_entities')
            const dirty = tx.objectStore('sync_dirty')
            const pendingStore = tx.objectStore('sync_pending')
            const objects = tx.objectStore('sync_objects')
            const old = await idbReq(entities.getAll())
            const active = old.filter(row => recordEpoch(row) === core.epoch)
            const backed = new Map(snapshot.entities.map(row => [row.key, row.stateRev]))
            if (active.length !== backed.size || active.some(row => backed.get(row.key) !== row.stateRev)) {
                throw new Error('Synchronization data changed while the backup was being written')
            }
            const scope = [core.libraryId, core.endpointGeneration]
            const [dirtyRows, pendingRows, objectRows] = await Promise.all([dirty, pendingStore, objects].map(
                store => idbReq(store.index('byLibraryEndpoint').getAll(scope))))
            if (pendingRows.filter(row => recordEpoch(row) === core.epoch).length !== snapshot.pending.length) {
                throw new Error('Frozen publications changed while the backup was being written')
            }

            // Retain the original records in the same transaction as the
            // scope change. Epoch selection keeps archived data out of sync.
            meta.put({
                key: 'epoch_archive:' + canonicalJson([...scope, core.epoch]),
                backupName, epoch: core.epoch, createdAt: Date.now(),
                entities: active, dirty: dirtyRows.filter(row => recordEpoch(row) === core.epoch),
                pending: pendingRows.filter(row => recordEpoch(row) === core.epoch),
                objects: objectRows.filter(row => recordEpoch(row) === core.epoch),
                eventKeys: (snapshot.events || []).map(row => row.key)
            })
            core.epoch = epoch
            core.installActor = actor
            core.actorHighWater = {}
            core.pubSeqByLane = {}
            core.quarantinedStreams = []
            core.lastColdSyncAt = 0
            if (initialize) core.epochInitialization = { previousEpoch: snapshot.library.epoch }
            else delete core.epochInitialization

            if (initialize) {
                for (const old of active) {
                    if (!old.P.length || (old.kind === 'book' && !old.P.some(dot => dot[2] === 'presence' && dot[3] === 'true'))) continue
                    const state = { V: [[actor, old.P.length]], P: old.P.map((dot, index) => [actor, index + 1, dot[2], dot[3]]) }
                    const row = buildEntityRecord(old.key, state, old.stateRev, { epoch, localEditRev: 1 })
                    entities.put(row)
                    core.actorHighWater[row.key] = { [actor]: row.P.length }
                    const key = canonicalJson([core.libraryId, core.endpointGeneration, row.key])
                    dirty.put({
                        key, libraryId: core.libraryId, endpointGeneration: core.endpointGeneration, epoch,
                        entityKey: row.key, lane: row.lane, stateRev: row.stateRev, localEditRev: row.localEditRev, updatedAt: Date.now()
                    })
                }
            }
            meta.put(core)
            return core
        })
        this._processStreamId = generateCsprngId128()
        if (next.actorMode === 'strict') this._processStrictActor = 'act_' + generateCsprngId128()
        return next
    }

    async restoreAuthority(snapshot, { projectionStores = [], projectionWriter = null, allowOlder = false, pruneMissing = false } = {}) {
        const db = await this._openDb()
        const actor = 'act_' + generateCsprngId128()
        const result = await runIdbTx(db, [...new Set([...V3_STORE_NAMES, ...projectionStores])], 'readwrite', async tx => {
            const meta = tx.objectStore('sync_meta')
            const { core } = await this._resolveWriterActorAndMeta(meta)
            if (core.libraryId !== snapshot.library.libraryId || snapshot.library.epoch > core.epoch ||
                (snapshot.library.epoch < core.epoch && !allowOlder)) throw new Error('Backup is from a different synchronization scope')
            const entities = tx.objectStore('sync_entities')
            const dirty = tx.objectStore('sync_dirty')
            const content = tx.objectStore('content_blocks')
            const unpublished = new Set(snapshot.dirty.map(row => row.entityKey))
            const rebasing = snapshot.library.epoch < core.epoch
            for (const block of snapshot.blocks) content.put(block)
            const snapshotEvents = snapshot.events || []
            const events = checkedInkEvents(snapshotEvents.map(row => row.event), Number.MAX_SAFE_INTEGER)
            const retained = new Map(snapshotEvents.filter(row => row.promotedEpoch === core.epoch).map(row => [row.key, row.event]))
            if (await saveInkEvents(tx.objectStore('sync_events'), events, retained, core.epoch)) {
                throw new Error('Synchronization backup contains a conflicting ink event')
            }
            if (!rebasing && core.endpointGeneration === snapshot.library.endpointGeneration) {
                const objects = tx.objectStore('sync_objects')
                for (const row of snapshot.objects) {
                    if (row.unresolvedInk && !await idbReq(objects.get(row.id))) objects.put(row)
                }
            }
            for (const source of snapshot.entities) {
                const row = await idbReq(entities.get(source.key))
                const existing = row && recordEpoch(row) === core.epoch ? row : null
                let state = { V: source.V, P: source.P }
                if (rebasing) {
                    // Old deletes and retired book generations have no
                    // authority in the new epoch. Keep unpublished children.
                    if (!unpublished.has(source.key) || !source.P.length || source.kind === 'book') continue
                    state = { V: [[actor, source.P.length]], P: source.P.map((dot, index) => [actor, index + 1, dot[2], dot[3]]) }
                }
                const joined = joinEntity(existing || EMPTY_ENTITY, state)
                const localEditRev = Math.max(existing?.localEditRev || 0, source.localEditRev || 0) + 1
                const active = buildEntityRecord(source.key, joined, existing?.stateRev, { epoch: core.epoch, localEditRev })
                entities.put(active)
                const key = canonicalJson([core.libraryId, core.endpointGeneration, active.key])
                dirty.put({
                    key, libraryId: core.libraryId, endpointGeneration: core.endpointGeneration, epoch: core.epoch,
                    entityKey: active.key, lane: active.lane, stateRev: active.stateRev, localEditRev, updatedAt: Date.now()
                })
            }
            core.installActor = actor
            core.actorHighWater = {}
            meta.put(core)
            if (projectionWriter) await projectionWriter(tx, null, core, { pruneMissing: Boolean(pruneMissing) })
            return core
        })
        this._processStreamId = generateCsprngId128()
        if (result.actorMode === 'strict') this._processStrictActor = 'act_' + generateCsprngId128()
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

    async getAppliedObjectsForEndpoint(libraryId = null, endpointGeneration = null) {
        const db = await this._openDb()
        if (!db.objectStoreNames.contains('sync_objects')) return []
        return await runIdbTx(db, ['sync_objects', 'sync_meta'], 'readonly', async tx => {
            const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            const lib = libraryId || core?.libraryId
            const ep = endpointGeneration || core?.endpointGeneration
            if (!lib || !ep) return []
            const rows = await idbReq(tx.objectStore('sync_objects').index('byLibraryEndpoint').getAll([lib, ep])) || []
            return rows.filter(row => !row.unresolvedInk)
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
        queued.catch(() => {
            try { tx.abort() } catch (error) {
                if (error.name !== 'InvalidStateError') throw error
            }
        })
        return queued
    }

    // Key helpers exposed on repository for db.js Façade
    static keys = Object.freeze({
        progress: makeProgressKey,
        book: makeBookKey,
        tagDef: makeTagDefKey,
        bookTag: makeBookTagKey,
        customList: makeCustomListKey,
        listMember: makeListMemberKey,
        highlight: makeHighlightKey,
        bookmark: makeBookmarkKey,
        portal: makePortalKey,
        session: makeSessionKey,
        settings: makeSettingsKey,
        readingPreset: makeReadingPresetKey,
        bookSettings: makeBookSettingsKey,
        translation: makeTranslationKey,
        pdfDrawing: makePdfDrawingKey
    })
}
