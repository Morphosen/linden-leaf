// A remote library is read into a private replica before the local import transaction.
import { SyncV3Engine } from './engine.js'
import {
    buildEntityRecord, generateCsprngId128, idbReq, installInkEventsAndPromotionsInTx, runIdbTx, SyncRepository, upgradeDbToV18
} from './repository.js'
import { canonicalJson, fieldValues, joinEntity } from './kernel.js'
import { isEntityLive } from './domain.js'

const contentStores = [
    'books', 'book_files', 'bookmarks', 'highlights', 'custom_lists', 'pdf_drawings',
    'reading_sessions', 'chapter_translations', 'deleted_records', 'portals',
    'sync_entities', 'sync_pending', 'sync_dirty', 'sync_upload_queue', 'sync_orphan_items'
]

export async function isEmptyReplica(database) {
    const stores = contentStores.filter(name => database.objectStoreNames.contains(name))
    if (!stores.includes('sync_entities') || !stores.includes('books')) return false
    return runIdbTx(database, stores, 'readonly', async tx => {
        const counts = await Promise.all(stores.map(name => idbReq(tx.objectStore(name).count())))
        return counts.every(count => count === 0)
    })
}

// Keep incomplete downloads out of the active database. Only the verified
// target snapshot is passed to the transaction that changes the active library.
export async function stageRemoteLibrary(store, endpointGeneration, db) {
    const name = 'll4-join-' + generateCsprngId128()
    const request = indexedDB.open(name, 18)
    request.onupgradeneeded = event => upgradeDbToV18(request.result, request.transaction, event.oldVersion)
    const database = await idbReq(request)
    try {
        const repo = new SyncRepository({ openDbFn: () => database })
        const libraryId = store.libraryId
        await repo.ensureMeta({ libraryId, libraryUid: libraryId, endpointGeneration })
        const engine = new SyncV3Engine({ repo, store, endpointGeneration })
        const result = await engine.sync({ pullOnly: true })
        if (!result.complete) {
            throw Object.assign(new Error('Remote library synchronization did not complete'), {
                code: 'SYNC_IMPORT_INCOMPLETE'
            })
        }
        const snapshot = await repo.snapshotAuthority({ includeBookBlobs: false })
        return {
            projectionStores: db.V3_PROJECTION_STORES,
            install: (tx, core, localRows, opts) =>
                installStagedLibrary(tx, core, snapshot, localRows, db.applyV3ProjectionsInTx, opts)
        }
    } finally {
        database.close()
        indexedDB.deleteDatabase(name)
    }
}

async function installStagedLibrary(tx, core, snapshot, localRows, projectionWriter, { replaceMode = false } = {}) {
    if (snapshot.library.libraryId !== core.libraryId ||
        snapshot.library.endpointGeneration !== core.endpointGeneration) {
        throw Object.assign(new Error('Wrong staged library'), { code: 'SYNC_SCOPE_CHANGED' })
    }
    const entities = tx.objectStore('sync_entities')
    const dirty = tx.objectStore('sync_dirty')
    const localKeys = new Set(replaceMode ? [] : (localRows || []).map(row => row.key))
    for (const remoteRaw of snapshot.entities) {
        const remote = { ...remoteRaw, epoch: core.epoch }
        const local = !replaceMode && localKeys.has(remote.key) ? await idbReq(entities.get(remote.key)) : null
        if (local && remote.kind === 'book') {
            const hashes = [local, remote].map(row => fieldValues(row, 'coreMeta')[0]?.value?.documentHash)
            if (!isEntityLive(remote.kind, remote) || !hashes[0] || hashes[0] !== hashes[1]) {
                throw Object.assign(new Error('Incompatible editions share a book ID'), { code: 'BOOK_ID_COLLISION' })
            }
        }
        if (!local) {
            entities.put(remote)
            continue
        }
        // Only carry genuinely distinct local field values into remote; skip duplicate equal values
        const remotePairs = new Set((remote.P || []).map(d => `${d[2]}\u0000${d[3]}`))
        const novelLocalDots = (local.P || []).filter(d => !remotePairs.has(`${d[2]}\u0000${d[3]}`))
        const dirtyKey = canonicalJson([core.libraryId, core.endpointGeneration, remote.key])
        if (novelLocalDots.length === 0) {
            entities.put(remote)
            dirty.delete(dirtyKey)
            continue
        }
        const actor = core.installActor
        const compactLocal = {
            V: [[actor, novelLocalDots.length]],
            P: novelLocalDots.map((dot, idx) => [actor, idx + 1, dot[2], dot[3]])
        }
        const merged = joinEntity(compactLocal, remote)
        const row = buildEntityRecord(local.key, merged, local.stateRev, {
            epoch: core.epoch,
            localEditRev: local.localEditRev
        })
        entities.put(row)
        const waiting = await idbReq(dirty.get(dirtyKey))
        if (waiting) dirty.put({ ...waiting, stateRev: row.stateRev })
    }
    for (const block of snapshot.blocks) {
        const clean = { ...block }
        delete clean.publishedScopes
        tx.objectStore('content_blocks').put(clean)
    }
    for (const object of snapshot.objects) tx.objectStore('sync_objects').put({ ...object, epoch: core.epoch })
    const events = new Map((snapshot.events || []).map(row => [row.key, row.event]))
    const promotedKeys = new Set()
    for (const receipt of snapshot.promotions || []) {
        if (!receipt?.available || !receipt?.id) continue
        try {
            const parsed = JSON.parse(receipt.id)
            if (Array.isArray(parsed) && parsed.length >= 4 && typeof parsed[3] === 'string') promotedKeys.add(parsed[3])
        } catch (err) {
            console.debug('[library-import] Ignoring malformed promotion id:', err?.message || err)
        }
    }
    const promotedG = new Map()
    for (const row of snapshot.events || []) {
        if (row?.key && row?.event && (row.promotedEpoch != null || promotedKeys.has(row.key))) {
            promotedG.set(row.key, row.event)
        }
    }
    const conflict = await installInkEventsAndPromotionsInTx(tx, core, {
        events,
        promotedG,
        promotions: snapshot.promotions || []
    })
    if (conflict) {
        throw new Error('Conflicting staged ink event')
    }
    await projectionWriter(tx, null, core, {
        pruneMissing: true,
        rebindLocalFiles: Boolean(replaceMode),
        replaceLibrary: Boolean(replaceMode)
    })
}
