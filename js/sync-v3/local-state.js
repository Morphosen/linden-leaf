// js/sync-v3/local-state.js
// Device-local book visibility, shared IndexedDB receipt/ACK/seal helpers,
// and retryable cleanup/mirror state helpers.

import { canonicalJson } from './kernel.js'
import { progressBook } from './compactor.js'

function idbReq(req) {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result)
        req.onerror = () => reject(req.error || new Error('IndexedDB request failed'))
    })
}

let mirrorVersionSeq = 0
function nextMirrorVersion() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
    if (globalThis.crypto?.getRandomValues) {
        const buf = new Uint8Array(16)
        globalThis.crypto.getRandomValues(buf)
        return Array.from(buf, b => b.toString(16).padStart(2, '0')).join('')
    }
    return `${Date.now()}_${++mirrorVersionSeq}`
}

export const mirrorPromotionId = (core, key) => canonicalJson([core.libraryId, core.endpointGeneration, core.epoch, key])

export async function hideBookLocallyInDb(db, bookId, { hiddenAt = Date.now(), reclaimFn = null } = {}) {
    if (!db || !bookId) return false
    const candidateStores = ['local_book_visibility', 'books', 'book_files', 'fulltext_index']
    const storeNames = candidateStores.filter(name => db.objectStoreNames.contains(name))
    if (storeNames.length === 0) return false

    let oldSnapshotPath = null
    let changed = false
    await new Promise((resolve, reject) => {
        const tx = db.transaction(storeNames, 'readwrite')
        if (storeNames.includes('local_book_visibility')) {
            tx.objectStore('local_book_visibility').put({
                bookId: String(bookId),
                hidden: true,
                hiddenAt
            })
            changed = true
        }
        if (storeNames.includes('books')) {
            const bookStore = tx.objectStore('books')
            const req = bookStore.get(bookId)
            req.onsuccess = () => {
                if (req.result) changed = true
                bookStore.delete(bookId)
            }
        }
        if (storeNames.includes('book_files')) {
            const fileStore = tx.objectStore('book_files')
            const req = fileStore.get(bookId)
            req.onsuccess = () => {
                oldSnapshotPath = req.result?.nativeSnapshotPath || null
                fileStore.delete(bookId)
            }
        }
        if (storeNames.includes('fulltext_index')) {
            tx.objectStore('fulltext_index').delete(bookId)
        }
        tx.oncomplete = () => resolve(changed)
        tx.onerror = () => reject(tx.error || new Error(`Failed hiding book ${bookId} locally`))
        tx.onabort = () => reject(tx.error || new Error(`Transaction aborted hiding book ${bookId} locally`))
    })

    if (oldSnapshotPath && typeof reclaimFn === 'function') {
        await reclaimFn(db, oldSnapshotPath)
    }
    return changed
}

export function unhideBookLocallyInTx(tx, bookId) {
    if (!tx || !bookId || !tx.objectStoreNames?.contains?.('local_book_visibility')) return
    tx.objectStore('local_book_visibility').delete(String(bookId))
}

export async function getLocallyHiddenBookIdsInTx(tx) {
    const hidden = new Set()
    if (!tx || !tx.objectStoreNames?.contains?.('local_book_visibility')) return hidden
    const rows = await idbReq(tx.objectStore('local_book_visibility').getAll()) || []
    for (const row of rows) {
        if (row?.bookId && row.hidden !== false) {
            hidden.add(String(row.bookId))
        }
    }
    return hidden
}

export function enqueueSnapshotCleanupInTx(tx, snapshotPath, { reason = 'retired', bookId = null } = {}) {
    if (!tx || !snapshotPath || !tx.objectStoreNames?.contains?.('sync_cleanup_queue')) return
    tx.objectStore('sync_cleanup_queue').put({
        id: `snap::${snapshotPath}`,
        kind: 'snapshot',
        path: snapshotPath,
        bookId,
        reason,
        attempts: 0,
        createdAt: Date.now()
    })
}

export async function processSnapshotCleanupQueue(db, reclaimFn) {
    if (!db || typeof reclaimFn !== 'function' || !db.objectStoreNames?.contains?.('sync_cleanup_queue')) return 0
    let rows = []
    try {
        rows = await new Promise((resolve, reject) => {
            const req = db.transaction('sync_cleanup_queue', 'readonly').objectStore('sync_cleanup_queue').getAll()
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => reject(req.error)
        })
    } catch (err) {
        console.warn('[sync-v3/local-state] Could not read sync_cleanup_queue:', err?.message || err)
        return 0
    }
    let cleaned = 0
    for (const row of rows) {
        if (!row?.path) continue
        try {
            const outcome = await reclaimFn(db, row.path)
            const status = typeof outcome === 'object' && outcome !== null
                ? outcome.status
                : (outcome === false ? 'error' : 'removed')
            if (status === 'removed' || status === 'not_found' || status === 'in_use') {
                await new Promise((resolve, reject) => {
                    const tx = db.transaction('sync_cleanup_queue', 'readwrite')
                    tx.objectStore('sync_cleanup_queue').delete(row.id)
                    tx.oncomplete = () => resolve(true)
                    tx.onerror = () => reject(tx.error)
                })
                cleaned++
            } else {
                const errText = typeof outcome === 'object' ? (outcome.error || 'Native cleanup returned error') : 'Native cleanup returned false'
                await new Promise((resolve, reject) => {
                    const tx = db.transaction('sync_cleanup_queue', 'readwrite')
                    tx.objectStore('sync_cleanup_queue').put({
                        ...row,
                        attempts: (row.attempts || 0) + 1,
                        lastError: errText,
                        updatedAt: Date.now()
                    })
                    tx.oncomplete = () => resolve(true)
                    tx.onerror = () => reject(tx.error)
                })
            }
        } catch (err) {
            console.warn(`[sync-v3/local-state] Snapshot reclaim deferred for ${row.path}:`, err?.message || err)
            try {
                await new Promise((resolve, reject) => {
                    const tx = db.transaction('sync_cleanup_queue', 'readwrite')
                    tx.objectStore('sync_cleanup_queue').put({
                        ...row,
                        attempts: (row.attempts || 0) + 1,
                        lastError: err?.message || String(err),
                        updatedAt: Date.now()
                    })
                    tx.oncomplete = () => resolve(true)
                    tx.onerror = () => reject(tx.error)
                })
            } catch (writeErr) {
                console.warn(`[sync-v3/local-state] Could not persist deferred attempt for ${row.path}:`, writeErr?.message || writeErr)
            }
        }
    }
    return cleaned
}

export const actorHwId = (entityKey, actor) => `${String(entityKey)}\u0000${String(actor)}`

export async function migrateLegacyActorHighWaterInTx(tx, core) {
    if (!core?.actorHighWater || typeof core.actorHighWater !== 'object') return false
    const entries = Object.entries(core.actorHighWater)
    if (entries.length === 0) return false
    if (tx?.objectStoreNames?.contains?.('sync_actor_hw')) {
        const hwStore = tx.objectStore('sync_actor_hw')
        for (const [entityKey, actors] of entries) {
            if (!actors || typeof actors !== 'object') continue
            for (const [actor, seq] of Object.entries(actors)) {
                const nSeq = Number(seq) || 0
                if (nSeq <= 0 || !actor) continue
                const id = actorHwId(entityKey, actor)
                const cur = await idbReq(hwStore.get(id))
                if (nSeq > (Number(cur?.seq) || 0)) {
                    hwStore.put({ id, entityKey, actor, seq: nSeq, updatedAt: Date.now() })
                }
            }
        }
        core.actorHighWater = {}
        return true
    }
    return false
}

export async function readActorHighWaterInTx(tx, core, entityKey, actor) {
    if (!entityKey || !actor) return 0
    const legacy = Number(core?.actorHighWater?.[entityKey]?.[actor]) || 0
    if (!tx?.objectStoreNames?.contains?.('sync_actor_hw')) return legacy
    const row = await idbReq(tx.objectStore('sync_actor_hw').get(actorHwId(entityKey, actor)))
    return Math.max(legacy, Number(row?.seq) || 0)
}

export async function writeActorHighWaterInTx(tx, core, entityKey, actor, seq, { isStrictEphemeral = false } = {}) {
    if (isStrictEphemeral || !entityKey || !actor) return false
    const nSeq = Number(seq) || 0
    if (nSeq <= 0) return false
    if (tx?.objectStoreNames?.contains?.('sync_actor_hw')) {
        await migrateLegacyActorHighWaterInTx(tx, core)
        const hwStore = tx.objectStore('sync_actor_hw')
        const id = actorHwId(entityKey, actor)
        const cur = await idbReq(hwStore.get(id))
        if (nSeq > (Number(cur?.seq) || 0)) {
            hwStore.put({ id, entityKey, actor, seq: nSeq, updatedAt: Date.now() })
        }
        if (core && Object.keys(core.actorHighWater || {}).length > 0) core.actorHighWater = {}
        return true
    }
    if (nSeq > (core.actorHighWater?.[entityKey]?.[actor] ?? 0)) {
        core.actorHighWater ??= {}
        core.actorHighWater[entityKey] = { ...core.actorHighWater[entityKey], [actor]: nSeq }
        return true
    }
    return false
}

export const blockReceiptId = (scopeKey, digest) => `${String(scopeKey)}\u0000${String(digest)}`

export async function getPublishedBlockDigestsInDb(db, scopeKey, digests) {
    const out = new Set()
    const unique = [...new Set(digests || [])].filter(Boolean)
    if (!db || !scopeKey || !unique.length || !db.objectStoreNames?.contains?.('sync_block_receipts')) return out
    await new Promise((resolve, reject) => {
        const tx = db.transaction(['sync_block_receipts'], 'readonly')
        const recStore = tx.objectStore('sync_block_receipts')
        Promise.all(unique.map(async d => {
            const r = await idbReq(recStore.get(blockReceiptId(scopeKey, d)))
            if (r?.verifiedAt) out.add(d)
        })).catch(reject)
        tx.oncomplete = resolve
        tx.onerror = () => reject(tx.error)
    })
    return out
}

export async function putPublishedBlockReceiptInDb(db, blockOrDigest, scopeKey, meta = {}) {
    if (!db || !scopeKey || !blockOrDigest) return
    const digest = typeof blockOrDigest === 'string' ? blockOrDigest : blockOrDigest.digest
    if (!digest) return
    const size = Number(meta.size || (typeof blockOrDigest === 'object' ? blockOrDigest.size : 0)) || 0
    if (db.objectStoreNames?.contains?.('sync_block_receipts')) {
        await new Promise((resolve, reject) => {
            const tx = db.transaction('sync_block_receipts', 'readwrite')
            tx.objectStore('sync_block_receipts').put({
                id: blockReceiptId(scopeKey, digest),
                scopeKey,
                digest,
                size,
                physicalId: meta.physicalId || null,
                verifiedAt: Date.now()
            })
            tx.oncomplete = resolve
            tx.onerror = () => reject(tx.error)
        })
        return
    }
    if (typeof blockOrDigest === 'object' && db.objectStoreNames?.contains?.('content_blocks')) {
        await new Promise((resolve, reject) => {
            const tx = db.transaction('content_blocks', 'readwrite')
            const store = tx.objectStore('content_blocks')
            const req = store.get(digest)
            req.onsuccess = () => {
                const current = req.result
                const publishedScopes = [...new Set([...(current?.publishedScopes || []), scopeKey])]
                store.put({ ...blockOrDigest, publishedScopes })
            }
            tx.oncomplete = resolve
            tx.onerror = () => reject(tx.error)
        })
    }
}

export function markDepDirtyInTx(tx, entityKeys) {
    if (!tx?.objectStoreNames?.contains?.('sync_dep_dirty') || !entityKeys?.length) return
    const store = tx.objectStore('sync_dep_dirty')
    for (const key of entityKeys) if (key) store.put({ key })
}

export async function drainDepDirtyInTx(tx) {
    if (!tx?.objectStoreNames?.contains?.('sync_dep_dirty')) return []
    const store = tx.objectStore('sync_dep_dirty')
    const keys = typeof store.getAllKeys === 'function'
        ? await idbReq(store.getAllKeys())
        : (await idbReq(store.getAll()) || []).map(r => r?.key).filter(Boolean)
    store.clear()
    return keys || []
}

export function clearScopeStoresInTx(tx) {
    if (tx?.objectStoreNames?.contains?.('sync_dep_edges')) tx.objectStore('sync_dep_edges').clear()
    if (tx?.objectStoreNames?.contains?.('sync_dep_dirty')) tx.objectStore('sync_dep_dirty').clear()
}

export const LIBRARY_SCOPED_STORES = Object.freeze([
    'sync_entities',
    'sync_dirty',
    'sync_pending',
    'sync_objects',
    'sync_events',
    'sync_event_promotions',
    'sync_upload_queue',
    'sync_actor_hw',
    'sync_dep_edges',
    'sync_dep_dirty',
    'sync_orphan_items',
    'local_book_visibility'
])

export function clearLibraryScopedStoresInTx(tx, {
    keepVisibility = false,
    keepEvents = false,
    keepPromotions = false,
    keepUploads = false
} = {}) {
    if (!tx?.objectStoreNames) return
    for (const name of LIBRARY_SCOPED_STORES) {
        if (keepVisibility && name === 'local_book_visibility') continue
        if (keepEvents && name === 'sync_events') continue
        if (keepPromotions && name === 'sync_event_promotions') continue
        if (keepUploads && name === 'sync_upload_queue') continue
        if (tx.objectStoreNames.contains(name)) tx.objectStore(name).clear()
    }
}

export async function writeVerifiedObjectReceiptInTx(tx, core, pack, options = {}) {
    if (!tx?.objectStoreNames?.contains?.('sync_objects') || !core || !pack?.header) return null
    const objStore = tx.objectStore('sync_objects')
    const objId = canonicalJson([
        core.libraryId,
        core.endpointGeneration,
        pack.physicalId || pack.header.streamId,
        pack.header.lane,
        pack.header.pubSeq,
        pack.sha256
    ])
    const previous = options.preserveAppliedAt === false ? null : await idbReq(objStore.get(objId))
    const blobs = (pack.header.blobs || [])
        .filter(b => b && b.kind !== 'book')
        .map(b => ({ digest: b.digest, size: b.size, kind: b.kind }))
    const hotBookGen = pack.header.lane === 'hot'
        ? (options.hotBookGen !== undefined ? options.hotBookGen : progressBook(pack.stateMap))
        : undefined
    const record = {
        id: objId,
        libraryId: core.libraryId,
        endpointGeneration: core.endpointGeneration,
        physicalId: pack.physicalId || null,
        fileName: pack.fileName || null,
        lane: pack.header.lane,
        streamId: pack.header.streamId,
        pubSeq: pack.header.pubSeq,
        height: pack.header.height,
        epoch: core.epoch ?? 1,
        schemaMajor: pack.header.schemaMajor,
        schemaMinor: pack.header.schemaMinor,
        canCompact: pack.canCompact,
        inkStandalone: pack.ink?.standalone,
        pendingAssets: options.pendingAssets ?? pack.pendingAssets ?? [],
        ...(hotBookGen !== undefined ? { hotBookGen } : {}),
        blobs,
        sha256: pack.sha256,
        cover: pack.header.cover,
        appliedAt: previous?.appliedAt ?? options.appliedAt ?? Date.now()
    }
    objStore.put(record)
    return record
}

export async function ackPendingInTx(tx, core, pendingId, options = {}) {
    if (!tx?.objectStoreNames?.contains?.('sync_pending')) return { acked: false, reason: 'missing' }
    const pendingStore = tx.objectStore('sync_pending')
    const dirtyStore = tx.objectStore('sync_dirty')
    const entStore = tx.objectStore('sync_entities')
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
        const ids = pending.promotedInkKeys.map(key => mirrorPromotionId(core, key))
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
            const ent = await idbReq(entStore.get(entityKey))
            if (ent && ent.originScope !== 'cloud_synced') entStore.put({ ...ent, originScope: 'cloud_synced' })
        } else {
            preservedDirty++
        }
    }
    pendingStore.delete(pendingId)
    for (const id of pending.supersedes || []) pendingStore.delete(id)
    return { acked: true, clearedDirty, preservedDirty }
}

export async function countRemainingWorkInTx(tx, core, lanes = null) {
    if (!core) return { remainingDirty: 0, remainingPending: 0, missingAssets: 0, deferredInk: 0 }
    const scope = [core.libraryId, core.endpointGeneration]
    const epoch = core.epoch ?? 1
    const targetLanes = lanes ? [...new Set(lanes)] : ['hot', 'main', 'trans', 'ink']
    const laneSet = new Set(targetLanes)
    const dirtyStore = tx.objectStore('sync_dirty')
    let remainingDirty = 0
    if (dirtyStore.indexNames.contains('byScopeLane')) {
        const idx = dirtyStore.index('byScopeLane')
        const counts = await Promise.all(targetLanes.map(l => typeof idx.count === 'function'
            ? idbReq(idx.count([core.libraryId, core.endpointGeneration, epoch, l]))
            : idbReq(idx.getAll([core.libraryId, core.endpointGeneration, epoch, l])).then(r => r?.length || 0)))
        remainingDirty = counts.reduce((s, c) => s + (Number(c) || 0), 0)
    } else {
        const dirtyRows = await idbReq(dirtyStore.index('byLibraryEndpoint').getAll(scope))
        remainingDirty = (dirtyRows || []).filter(r => (r?.epoch ?? 1) === epoch && laneSet.has(r.lane)).length
    }

    const pendingStore = tx.objectStore('sync_pending')
    let remainingPending = 0
    if (pendingStore.indexNames.contains('byScopeLane') && pendingStore.indexNames.contains('byScopeLaneStatus') &&
        typeof pendingStore.index('byScopeLaneStatus').count === 'function') {
        const statusIdx = pendingStore.index('byScopeLaneStatus')
        const counts = await Promise.all(targetLanes.map(async l => {
            const counts = await Promise.all(['FROZEN', 'PUBLISHING'].map(status =>
                idbReq(statusIdx.count([core.libraryId, core.endpointGeneration, epoch, l, status]))))
            return counts.reduce((total, n) => total + n, 0)
        }))
        remainingPending = counts.reduce((s, c) => s + c, 0)
    } else {
        const pendingRows = await idbReq(pendingStore.index('byLibraryEndpoint').getAll(scope))
        remainingPending = (pendingRows || []).filter(r => (r?.epoch ?? 1) === epoch && r.status !== 'SUPERSEDED' && r.purpose !== 'checkpoint' && laneSet.has(r.lane)).length
    }

    const objStore = tx.objectStore('sync_objects')
    const objRows = objStore.indexNames.contains('byScopeLane')
        ? (await Promise.all(targetLanes.map(l => idbReq(objStore.index('byScopeLane').getAll([core.libraryId, core.endpointGeneration, epoch, l]))))).flat()
        : await idbReq(objStore.index('byLibraryEndpoint').getAll(scope))
    let deferredInk = 0
    const assetCheck = new Set()
    for (const row of objRows || []) {
        if ((row?.epoch ?? 1) !== epoch) continue
        if (row.unresolvedInk && laneSet.has('ink')) deferredInk++
        if (laneSet.has(row.lane)) {
            for (const a of row.pendingAssets || []) if (a && a.kind !== 'book' && a.digest) assetCheck.add(a.digest)
        }
    }
    let missingAssets = 0
    if (assetCheck.size && tx.objectStoreNames.contains('content_blocks')) {
        const cStore = tx.objectStore('content_blocks')
        const found = typeof cStore.getKey === 'function'
            ? await Promise.all([...assetCheck].map(d => idbReq(cStore.getKey(d))))
            : await Promise.all([...assetCheck].map(d => idbReq(cStore.get(d))))
        missingAssets = found.filter(b => !b).length
    }
    return { remainingDirty, remainingPending, missingAssets, deferredInk }
}

const PENDING_SETTINGS_MIRROR_KEY = 'pending_settings_mirror'

export async function recordPendingSettingsMirrorInTx(tx, proj, isFullRebuild = false, core = null, { resetMissing = false } = {}) {
    if (!tx?.objectStoreNames?.contains?.('sync_meta') || !proj) return
    const hasDelta = Boolean(
        proj.settingsEntries?.length ||
        proj.readingPresets?.length ||
        proj.retiredReadingPresetIds?.length ||
        Object.keys(proj.bookSettingsOverrides || {}).length
    )
    if (!isFullRebuild && !hasDelta) return
    const metaStore = tx.objectStore('sync_meta')
    const liveCore = core || await idbReq(metaStore.get('core_meta'))
    const libraryId = liveCore?.libraryId || null
    const endpointGeneration = liveCore?.endpointGeneration || null
    const version = nextMirrorVersion()
    if (isFullRebuild) {
        metaStore.put({
            key: PENDING_SETTINGS_MIRROR_KEY,
            version,
            libraryId,
            endpointGeneration,
            scope: 'full',
            resetMissing: Boolean(resetMissing),
            settingsEntries: proj.settingsEntries || [],
            readingPresets: proj.readingPresets || [],
            retiredReadingPresetIds: proj.retiredReadingPresetIds || [],
            bookSettingsOverrides: proj.bookSettingsOverrides || {},
            updatedAt: Date.now()
        })
        return
    }
    const rawExisting = await idbReq(metaStore.get(PENDING_SETTINGS_MIRROR_KEY))
    const sameScope = rawExisting &&
        (!libraryId || !rawExisting.libraryId || rawExisting.libraryId === libraryId) &&
        (!endpointGeneration || !rawExisting.endpointGeneration || rawExisting.endpointGeneration === endpointGeneration)
    const existing = sameScope ? rawExisting : null
    const entryMap = new Map((existing?.settingsEntries || []).map(e => [e.scope, e]))
    for (const e of proj.settingsEntries || []) if (e?.scope) entryMap.set(e.scope, e)
    const presetMap = new Map((existing?.readingPresets || []).map(p => [p.id, p]))
    const retiredSet = new Set(existing?.retiredReadingPresetIds || [])
    for (const p of proj.readingPresets || []) { if (p?.id != null) { presetMap.set(p.id, p); retiredSet.delete(p.id) } }
    for (const rid of proj.retiredReadingPresetIds || []) { presetMap.delete(rid); retiredSet.add(rid) }
    metaStore.put({
        key: PENDING_SETTINGS_MIRROR_KEY,
        version,
        libraryId,
        endpointGeneration,
        scope: existing?.scope === 'full' ? 'full' : 'delta',
        settingsEntries: [...entryMap.values()],
        readingPresets: [...presetMap.values()],
        retiredReadingPresetIds: [...retiredSet],
        bookSettingsOverrides: { ...(existing?.bookSettingsOverrides || {}), ...(proj.bookSettingsOverrides || {}) },
        updatedAt: Date.now()
    })
}

export async function readPendingSettingsMirrorInDb(db) {
    if (!db?.objectStoreNames?.contains?.('sync_meta')) return null
    return await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readonly')
        const req = tx.objectStore('sync_meta').get(PENDING_SETTINGS_MIRROR_KEY)
        req.onsuccess = () => resolve(req.result || null)
        req.onerror = () => reject(req.error)
    })
}

export async function readPendingSettingsMirrorWithScopeInDb(db) {
    if (!db?.objectStoreNames?.contains?.('sync_meta')) return { core: null, mirror: null }
    return await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readonly')
        const store = tx.objectStore('sync_meta')
        let core = null
        let mirror = null
        const r1 = store.get('core_meta')
        r1.onsuccess = () => { core = r1.result || null }
        const r2 = store.get(PENDING_SETTINGS_MIRROR_KEY)
        r2.onsuccess = () => { mirror = r2.result || null }
        tx.oncomplete = () => resolve({ core, mirror })
        tx.onerror = () => reject(tx.error)
    })
}

export async function clearPendingSettingsMirrorInDb(db, expectedVersion = null, { force = false } = {}) {
    if (!db?.objectStoreNames?.contains?.('sync_meta')) return false
    return await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_meta', 'readwrite')
        const store = tx.objectStore('sync_meta')
        let cleared = false
        if (force) {
            store.delete(PENDING_SETTINGS_MIRROR_KEY)
            cleared = true
        } else {
            const req = store.get(PENDING_SETTINGS_MIRROR_KEY)
            req.onsuccess = () => {
                const cur = req.result
                if (!cur) return
                const matches = expectedVersion != null
                    ? cur.version === expectedVersion
                    : cur.version == null
                if (matches) {
                    store.delete(PENDING_SETTINGS_MIRROR_KEY)
                    cleared = true
                }
            }
        }
        tx.oncomplete = () => resolve(cleared)
        tx.onerror = () => reject(tx.error)
    })
}

export async function commitDownloadedAssetsInTx(tx, core, blocks = [], resolvedDigests = []) {
    const resolvedSet = new Set((resolvedDigests || []).filter(Boolean))
    if (tx.objectStoreNames.contains('content_blocks')) {
        const cStore = tx.objectStore('content_blocks')
        for (const block of blocks || []) {
            const current = await idbReq(cStore.get(block.digest))
            const mergedScopes = [...new Set([...(current?.publishedScopes || []), ...(block.publishedScopes || [])])]
            cStore.put(mergedScopes.length ? { ...block, publishedScopes: mergedScopes } : block)
            resolvedSet.add(block.digest)
        }
    }
    if (resolvedSet.size > 0 && tx.objectStoreNames.contains('sync_objects')) {
        const objStore = tx.objectStore('sync_objects')
        const objRows = await idbReq(objStore.index('byLibraryEndpoint').getAll([core.libraryId, core.endpointGeneration])) || []
        for (const row of objRows) {
            if ((row?.epoch ?? 1) !== core.epoch || !Array.isArray(row.pendingAssets) || !row.pendingAssets.length) continue
            const remaining = row.pendingAssets.filter(a => !resolvedSet.has(a?.digest))
            if (remaining.length !== row.pendingAssets.length) {
                objStore.put({ ...row, pendingAssets: remaining })
            }
        }
    }
    return resolvedSet
}

export async function backfillHotBookGenInDb(db, updates = []) {
    if (!db?.objectStoreNames?.contains?.('sync_objects') || !updates?.length) return 0
    return await new Promise((resolve, reject) => {
        const tx = db.transaction('sync_objects', 'readwrite')
        const store = tx.objectStore('sync_objects')
        let updated = 0
        for (const item of updates) {
            if (!item?.id) continue
            const req = store.get(item.id)
            req.onsuccess = () => {
                if (req.result && req.result.hotBookGen === undefined) {
                    store.put({ ...req.result, hotBookGen: item.hotBookGen })
                    updated++
                }
            }
        }
        tx.oncomplete = () => resolve(updated)
        tx.onerror = () => reject(tx.error)
    })
}

export async function advanceBaselineInTx(tx, core) {
    const range = core.baselineCursor ? IDBKeyRange.lowerBound(core.baselineCursor, true) : undefined
    const rows = await idbReq(tx.objectStore('sync_entities').getAll(range, 128))
    const dirty = tx.objectStore('sync_dirty')
    for (const ent of rows) {
        if ((ent.epoch ?? 1) !== core.epoch) continue
        dirty.put({
            key: canonicalJson([core.libraryId, core.endpointGeneration, ent.key]),
            libraryId: core.libraryId, endpointGeneration: core.endpointGeneration,
            epoch: core.epoch, bookGen: ent.bookGen, entityKey: ent.key, lane: ent.lane,
            localEditRev: ent.localEditRev || 0, stateRev: ent.stateRev, updatedAt: Date.now()
        })
    }
    if (rows.length === 128) core.baselineCursor = rows.at(-1).key
    else {
        delete core.baselinePending
        delete core.baselineCursor
    }
    tx.objectStore('sync_meta').put(core)
}

let _cachedActiveLibraryId = null
export const getCachedActiveLibraryId = () => _cachedActiveLibraryId
export const setCachedActiveLibraryId = libraryId => {
    if (typeof libraryId === 'string' && libraryId.trim()) _cachedActiveLibraryId = libraryId.trim()
}

const PROGRESS_BACKUP_MAP_KEY = 'linden_pending_progress_backups'
const PROGRESS_BACKUP_LEGACY_KEY = 'linden_pending_progress_backup'
const progressBackupMapKey = (libraryId, bookId) => `${libraryId}::${bookId}`

function parseBackupStorageJson(key, fallback) {
    try {
        const raw = localStorage.getItem(key)
        return raw ? (JSON.parse(raw) || fallback) : fallback
    } catch (err) {
        console.warn('[sync-v3/local-state] Ignoring corrupt progress backup JSON:', err?.message || err)
        return fallback
    }
}

export function writePendingProgressBackupRecord(bookId, progress, libraryId = null) {
    if (!bookId || !progress || typeof localStorage === 'undefined') return false
    const resolvedLibId = (typeof libraryId === 'string' && libraryId.trim()) ? libraryId.trim() : getCachedActiveLibraryId()
    if (!resolvedLibId) return false
    try {
        const backupId = `pbk_${bookId}_${progress.updatedAt || Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        progress._backupId = backupId
        const payload = {
            backupId,
            bookId,
            libraryId: resolvedLibId,
            progress,
            timestamp: Date.now(),
            version: progress.updatedAt || Date.now()
        }
        const allBackups = parseBackupStorageJson(PROGRESS_BACKUP_MAP_KEY, {})
        allBackups[progressBackupMapKey(resolvedLibId, bookId)] = payload
        localStorage.setItem(PROGRESS_BACKUP_MAP_KEY, JSON.stringify(allBackups))
        localStorage.setItem(PROGRESS_BACKUP_LEGACY_KEY, JSON.stringify(payload))
        return true
    } catch (err) {
        console.warn('[sync-v3/local-state] Failed writing pending progress backup:', err?.message || err)
        return false
    }
}

function progressEntryMatchesClear(existing, updatedAt, backupId) {
    if (!existing) return false
    const idMatches = backupId != null && existing.backupId === backupId
    const isStrictlyOlder = updatedAt != null && existing.version < updatedAt && (existing.progress?.updatedAt || 0) < updatedAt
    const isExactTimeMatchWithoutId = backupId == null && updatedAt != null && existing.progress?.updatedAt === updatedAt
    return idMatches || isStrictlyOlder || isExactTimeMatchWithoutId || (backupId == null && updatedAt == null)
}

export function removePendingProgressBackupRecord(bookId, updatedAt = null, backupId = null, libraryId = null) {
    if (!bookId || typeof localStorage === 'undefined') return
    const resolvedLibId = (typeof libraryId === 'string' && libraryId.trim()) ? libraryId.trim() : getCachedActiveLibraryId()
    try {
        let shouldClearLegacy = false
        const rawMap = localStorage.getItem(PROGRESS_BACKUP_MAP_KEY)
        if (rawMap) {
            const allBackups = parseBackupStorageJson(PROGRESS_BACKUP_MAP_KEY, {})
            const candidateKeys = resolvedLibId
                ? [progressBackupMapKey(resolvedLibId, bookId), bookId]
                : Object.keys(allBackups).filter(k => k === bookId || allBackups[k]?.bookId === bookId)
            let modified = false
            for (const key of new Set(candidateKeys)) {
                const existing = allBackups[key]
                if (!existing) continue
                if (resolvedLibId && existing.libraryId && existing.libraryId !== resolvedLibId) continue
                if (progressEntryMatchesClear(existing, updatedAt, backupId)) {
                    delete allBackups[key]
                    modified = true
                    shouldClearLegacy = true
                }
            }
            if (modified) localStorage.setItem(PROGRESS_BACKUP_MAP_KEY, JSON.stringify(allBackups))
            else if (!candidateKeys.some(k => allBackups[k])) shouldClearLegacy = true
        }
        const parsed = parseBackupStorageJson(PROGRESS_BACKUP_LEGACY_KEY, null)
        if (parsed?.bookId === bookId) {
            if (!resolvedLibId || !parsed.libraryId || parsed.libraryId === resolvedLibId) {
                if (progressEntryMatchesClear(parsed, updatedAt, backupId) || shouldClearLegacy) {
                    localStorage.removeItem(PROGRESS_BACKUP_LEGACY_KEY)
                }
            }
        }
    } catch (err) {
        console.warn('[sync-v3/local-state] Failed clearing pending progress backup:', err?.message || err)
    }
}

export function collectPendingProgressBackupRecords() {
    if (typeof localStorage === 'undefined') return []
    const out = []
    const rawMap = localStorage.getItem(PROGRESS_BACKUP_MAP_KEY)
    const rawMapExists = Boolean(rawMap)
    if (rawMap) {
        const parsedMap = parseBackupStorageJson(PROGRESS_BACKUP_MAP_KEY, null)
        if (parsedMap && typeof parsedMap === 'object') {
            for (const [storageKey, entry] of Object.entries(parsedMap)) {
                if (entry && typeof entry === 'object') out.push({ ...entry, _storageKey: storageKey })
            }
        }
    }
    const parsedLegacy = parseBackupStorageJson(PROGRESS_BACKUP_LEGACY_KEY, null)
    if (parsedLegacy?.bookId) {
        const inMap = out.some(b => b.bookId === parsedLegacy.bookId && (b.libraryId || null) === (parsedLegacy.libraryId || null))
        if (!inMap && !rawMapExists) {
            out.push({ ...parsedLegacy, _legacyOnly: true })
        } else if (!inMap && rawMapExists) {
            localStorage.removeItem(PROGRESS_BACKUP_LEGACY_KEY)
        }
    }
    return out
}

export function deletePendingProgressBackupStorageKey(storageKey, legacyOnly = false) {
    if (typeof localStorage === 'undefined') return
    try {
        if (storageKey) {
            const allBackups = parseBackupStorageJson(PROGRESS_BACKUP_MAP_KEY, {})
            if (Object.hasOwn(allBackups, storageKey)) {
                delete allBackups[storageKey]
                localStorage.setItem(PROGRESS_BACKUP_MAP_KEY, JSON.stringify(allBackups))
            }
        }
        if (legacyOnly) localStorage.removeItem(PROGRESS_BACKUP_LEGACY_KEY)
    } catch (err) {
        console.warn('[sync-v3/local-state] Failed deleting progress backup key:', err?.message || err)
    }
}
