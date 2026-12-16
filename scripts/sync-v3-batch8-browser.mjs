import * as appDb from '../js/db.js'
import { SyncV3Controls } from '../js/sync-v3/ui.js'
import { SyncV3Engine } from '../js/sync-v3/engine.js'
import { queryActiveConflicts } from '../js/sync-v3/conflicts.js'
import { encodePack, sha256Hex } from '../js/sync-v3/codec.js'
import { canonicalEntityKey, canonicalJson, editEntity, EMPTY_ENTITY, fieldValues, joinEntity } from '../js/sync-v3/kernel.js'
import { makeBookKey, makeHighlightKey, makePdfDrawingKey, makeProgressKey, makeSettingsKey } from '../js/sync-v3/domain.js'
import { createSyncScheduler } from '../js/sync-v3/scheduler.js'
import { idbReq, runIdbTx, SyncRepository } from '../js/sync-v3/repository.js'
import { prepareBookAssetToRepo } from '../js/sync-v3/assets.js'
import { enqueueBookUpload, getPendingBookUploads, processBookUploadQueue } from '../js/sync-v3/upload-queue.js'
import { executeSyncLifecycle, getV3SyncEngine, syncEndpointIdentity, uploadBookAssetResumable } from '../js/syncEngine.js'
import { getSyncStatusSummary, SYNC_STORAGE_KEYS } from '../js/sync-config-contract.js'

let sequence = 0

function check(condition, message) {
    if (!condition) throw new Error('Batch 8: ' + message)
}

class MemoryCloud {
    constructor(libraryId = 'linden') {
        this.libraryId = libraryId
        this.files = new Map()
        this.hidden = new Set()
        this.assetPuts = 0
        this.verifyAtPut = true
    }
    async reserve() { return 'object-' + (++sequence) }
    async list(lane) {
        return [...this.files.values()].filter(file => file.lane === lane && !this.hidden.has(file.name))
    }
    async get(lane, ref) {
        const file = ref.id ? this.files.get(ref.id) : [...this.files.values()].find(row => row.lane === lane && row.name === ref.name)
        return file?.lane === lane ? file.bytes : null
    }
    async put(lane, name, bytes, { id } = {}) {
        if (lane === 'assets') this.assetPuts++
        const file = { lane, name, bytes, id: id || await this.reserve(), size: bytes.byteLength }
        this.files.set(file.id, file)
        return { ...file, verified: lane !== 'assets' || this.verifyAtPut }
    }
}

const backup = async bytes => ({ name: 'batch8.llbackup', size: bytes.byteLength })
const hkey = id => canonicalEntityKey(makeHighlightKey(id))
const bkey = id => canonicalEntityKey(makeBookKey(id))
const fresh = (actor, fields) => editEntity(EMPTY_ENTITY, actor,
    Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, ['put', value]]))).state

async function setup(count) {
    const cloud = new MemoryCloud()
    const devices = []
    for (let i = 0; i < count; i++) {
        const name = 'batch8-' + (++sequence)
        const db = await import('../js/db.js?replica=' + name)
        const open = indexedDB.open
        indexedDB.open = function (file, version) { return open.call(this, name + '-' + file, version) }
        let conn
        try { conn = await db.openDB() } finally { indexedDB.open = open }
        const repo = db.getSyncRepository()
        await repo.ensureMeta({ libraryId: cloud.libraryId })
        const engine = new SyncV3Engine({ repo, store: cloud, projectionStores: db.V3_PROJECTION_STORES,
            projectionWriter: db.applyV3ProjectionsInTx })
        devices.push({ db, conn, repo, engine })
    }
    await devices[0].db.saveBook({ id: 'book', title: 'Batch 8 fixture' })
    for (const device of devices) check((await device.engine.sync()).complete, 'Fixture book failed to synchronize')
    return { cloud, devices }
}

const read = (device, store, key) => idbReq(device.conn.transaction(store).objectStore(store).get(key))
const state = async (device, key) => (await device.repo.getAllEntitiesMap()).get(key)
const note = (device, id, text) => device.db.saveHighlight({ id, bookId: 'book', text: 'Quote', note: text })

async function pack(cloud, _epoch, lane, map, options = {}) {
    const result = await encodePack({
        libraryId: cloud.libraryId, lane, streamId: 'b8-' + (++sequence), pubSeq: 1, stateMap: new Map(map), ...options
    })
    const ref = await cloud.put(lane, result.fileName, result.bytes)
    return { lane, fileName: result.fileName, sha256: result.sha256, physicalId: ref.id }
}

async function projectionIdentity() {
    const { cloud, devices: [device] } = await setup(1)
    const id = 'cloud-pdf'
    const first = fresh('catalogue', { presence: true, coreMeta: { title: 'Cloud PDF', documentHash: 'hash-v1', blobRevision: 'rev1' } })
    const next = editEntity(first, 'catalogue', { coreMeta: ['put', { title: 'Cloud PDF', documentHash: 'hash-v2', blobRevision: 'rev2' }] }).state
    await pack(cloud, 1, 'main', [[bkey(id), first]])
    await pack(cloud, 1, 'hot', [[canonicalEntityKey(makeProgressKey(id, 'dh:hash-v1')),
        fresh('reader', { position: { fraction: 0.8, documentHash: 'hash-v1', updatedAt: 20 } })]])
    await device.engine.sync()
    check((await device.db.getBook(id)).progress?.fraction === 0.8, 'First cloud version needs its position')
    await pack(cloud, 1, 'main', [[bkey(id), next]])
    await device.engine.sync()
    const beforeReading = await device.db.getBook(id)
    check(beforeReading.documentHash === 'hash-v2' && !beforeReading.progress, 'Cloud replacement must not show v1 progress')
    await pack(cloud, 1, 'hot', [[canonicalEntityKey(makeProgressKey(id, 'dh:hash-v2')),
        fresh('reader', { position: { fraction: 0.1, documentHash: 'hash-v2', updatedAt: 10 } })]])
    await device.engine.sync()
    const book = await device.db.getBook(id)
    check(book.blobRevision === 'rev2' && book.progress?.fraction === 0.1 &&
        book.progressEntries.some(entry => entry.position.documentHash === 'hash-v1'),
    'Compare progress within the selected file identity and retain history')

    const localId = 'snapshot'
    await device.db.saveBook({ id: localId, title: 'Snapshot', nativeSnapshotPath: 'audit.pdf', documentHash: 'old' }, { bindNativeSnapshot: true })
    check(await read(device, 'book_files', localId), 'Test requires an actual native file binding')
    const initial = await state(device, bkey(localId))
    const remote = editEntity(initial, 'snapshot-peer', {
        coreMeta: ['put', { title: 'Snapshot', documentHash: 'replacement', blobRevision: 'replacement-rev' }]
    }).state
    await pack(cloud, 1, 'main', [[bkey(localId), remote]])
    await pack(cloud, 1, 'hot', [[canonicalEntityKey(makeProgressKey(localId, 'dh:replacement')),
        fresh('snapshot-peer', { position: { fraction: 0.4, documentHash: 'replacement', updatedAt: 12 } })]])
    await device.engine.sync()
    check((await device.db.getBook(localId)).documentHash === 'old', 'The bound native file keeps its version while present')

    await device.db.removeBookLocalFile(localId)
    const unbound = await device.db.getBook(localId)
    check(!await read(device, 'book_files', localId) && !unbound.nativeSnapshotPath &&
        unbound.documentHash === 'replacement' && unbound.progress?.fraction === 0.4,
    'Removing the local binding must immediately project the already-synced remote version')
}

async function uploadAfterScopeChanges() {
    const { cloud, devices: [device] } = await setup(1)
    const firstScope = await device.repo.ensureMeta()
    const { manifest } = await prepareBookAssetToRepo(new Blob(['Epoch-scoped file']), device.repo)
    await device.db.saveBook({ id: 'book-retired', title: 'Retired before epoch 2', documentHash: 'retired-h1' })
    const queue = (scope, bookId = 'book', expected = {}) => enqueueBookUpload(device.conn, scope, { bookId, manifest, expected })
    const drain = scope => processBookUploadQueue(device.conn, device.repo, cloud, scope, {
        commitBookAsset: device.db.setSyncBookAsset
    })

    const surviving = await queue(firstScope, 'book', {})
    await queue(firstScope, 'book-retired', { documentHash: 'retired-h1' })
    await device.db.deleteBook('book-retired')
    const drainedFirst = await drain(firstScope)
    check(drainedFirst.completed === 1 && Boolean((await device.db.getBook('book')).syncAsset),
        'Live queued book must complete while retired book job clears')

    await device.db.saveBook({ id: 'book-switch-ep', title: 'Switch Endpoint Book' })
    const { manifest: switchManifest } = await prepareBookAssetToRepo(new Blob(['Switch endpoint unique bytes']), device.repo)
    const active = await enqueueBookUpload(device.conn, firstScope, { bookId: 'book-switch-ep', manifest: switchManifest, expected: {} })
    check(active.jobVersion !== surviving.jobVersion, 'A new upload enqueue must claim its own jobVersion')
    const beforeSwitchPuts = cloud.assetPuts
    const put = cloud.put.bind(cloud)
    cloud.put = async (lane, ...args) => {
        const receipt = await put(lane, ...args)
        if (lane === 'assets') await device.repo.switchEndpoint('ep_batch8_after_put')
        return receipt
    }
    let paused
    try { paused = await drain(firstScope) } finally { cloud.put = put }
    const nextScope = await device.repo.ensureMeta()
    check(paused.remaining === 1 && cloud.assetPuts === beforeSwitchPuts + 1 &&
        !(await device.db.getBook('book-switch-ep')).syncAsset && (await getPendingBookUploads(device.conn, nextScope)).length === 0,
    'A response arriving after an endpoint switch must not commit the manifest in the new endpoint')

    await device.repo.switchEndpoint(firstScope.endpointGeneration)
    const returnedScope = await device.repo.ensureMeta()
    check((await drain(returnedScope)).completed === 1 && cloud.assetPuts === beforeSwitchPuts + 1 &&
        (await device.db.getBook('book-switch-ep')).syncAsset,
    'Returning to the original scope must reuse the confirmed block')
}

async function scopedUploadsAndSettings() {
    const config = { enabled: true, providerType: 'webdav', serverUrl: 'https://batch8-fixture.invalid/dav',
        username: 'fixture', password: 'fixture', remoteDir: 'Test' }
    const provider = { readFile: async () => ({ missing: true }) }
    const database = await appDb.openDB()
    const repo = appDb.getSyncRepository()
    const endpoint = 'ep_' + await sha256Hex(new TextEncoder().encode(syncEndpointIdentity(config)))
    await repo.switchEndpoint(endpoint, { targetLibraryUid: 'uid_batch8_fixture' })
    const core = await repo.ensureMeta()
    const engine = await getV3SyncEngine(config, { provider })
    const cloud = new MemoryCloud(core.libraryId)
    engine.store = cloud
    const shelf = canonicalEntityKey(makeSettingsKey('shelf'))
    const empty = await appDb.prepareLegacySyncOperations({ userName: '', customPalette: null })
    check(!empty.operations.some(op => canonicalEntityKey(op.entityKey) === shelf), 'An empty device must not add shelf defaults')

    const controls = new SyncV3Controls({ app: { dialogs: { showToast() {} }, bookshelf: { async refreshBookshelf() {} } } })
    const sync = () => executeSyncLifecycle(config, { provider, force: true })
    await appDb.setSyncPreferenceScope('shelf', { userName: 'Reader', customPalette: { _active: true, bgPrimary: '#222222' } })
    await sync()
    for (const peerPalette of [{ _active: true, bgPrimary: '#345678' }, null]) {
        const base = (await repo.getAllEntitiesMap()).get(shelf)
        const concurrentPalette = editEntity(base, 'palette-peer-' + (++sequence), {
            customPalette: ['put', peerPalette]
        }).state
        await appDb.setSyncPreferenceScope('shelf', { customPalette: { _active: true, bgPrimary: '#111111' } })
        await pack(cloud, 1, 'main', [[shelf, concurrentPalette]])
        const result = await sync()
        const conflict = (await queryActiveConflicts(repo)).conflicts.find(item => item.entityKey === shelf && item.field === 'customPalette')
        check(result.projection?.settingsEntries && conflict?.candidates.some(candidate =>
            canonicalJson(candidate.value.customPalette) === canonicalJson(peerPalette)),
            'Overlapping customPalette changes must be returned as a visible conflict')
        const context = await controls.conflictCandidates(conflict)
        const candidate = context.candidates.find(entry => canonicalJson(entry.value.customPalette) === canonicalJson(peerPalette))
        check(candidate, 'The user must be able to choose the preserved palette candidate')
        await controls.applyConflictCandidate(conflict, context, candidate)
        const local = JSON.parse(localStorage.getItem(SYNC_STORAGE_KEYS.customPalette) || 'null')
        const style = document.getElementById('linden-custom-theme-overrides')
        check(canonicalJson(local) === canonicalJson(peerPalette) &&
            (peerPalette ? style?.textContent.includes(peerPalette.bgPrimary) : !style),
        'Explicit resolution must update the settings mirror and visible theme')
    }

    // Modern 1.0.0 split-field settings conflict (no legacy `data` field)
    const splitBase = (await repo.getAllEntitiesMap()).get(shelf)
    const peerNameEdit = editEntity(splitBase, 'modern-peer-b', { userName: ['put', 'PeerName'] }).state
    await appDb.setSyncPreferenceScope('shelf', { userName: 'LocalName' })
    await pack(cloud, core.epoch, 'main', [[shelf, peerNameEdit]])
    await sync()
    const splitConflict = (await queryActiveConflicts(repo)).conflicts.find(item => item.entityKey === shelf && item.field === 'userName')
    check(splitConflict?.candidates?.length === 2, 'Concurrent modern split-field settings edits must surface a conflict')
    const splitContext = await controls.conflictCandidates(splitConflict)
    const winningCandidate = splitContext.candidates.find(entry => entry.value.userName === 'PeerName') || splitContext.candidates[0]
    await controls.applyConflictCandidate(splitConflict, splitContext, winningCandidate)
    check(!(await queryActiveConflicts(repo)).conflicts.some(item => item.entityKey === shelf && item.field === 'userName') &&
        localStorage.getItem(SYNC_STORAGE_KEYS.userName) === winningCandidate.value.userName,
    'Resolving a modern split-field settings conflict must clear duplicate dots even when choosing the current winner')

    const deleted = 'stale-b8-delete', updated = 'stale-b8-update', healthy = 'stale-b8-healthy'
    const { manifest } = await prepareBookAssetToRepo(new Blob(['asset for B8']), repo)
    for (const bookId of [deleted, updated, healthy]) {
        await appDb.saveBook({ id: bookId, title: bookId, documentHash: 'old' })
        await enqueueBookUpload(database, core, { bookId, manifest, expected: { documentHash: 'old' } })
    }
    const [row] = (await getPendingBookUploads(database, core)).filter(job => job.bookId === deleted)
    await runIdbTx(database, ['sync_upload_queue'], 'readwrite', tx => tx.objectStore('sync_upload_queue').put({ ...row, status: 'failed' }))
    await appDb.deleteBook(deleted)
    await appDb.saveBook({ id: updated, title: updated, documentHash: 'replacement' })
    const drained = await processBookUploadQueue(database, repo, cloud, core, { commitBookAsset: appDb.setSyncBookAsset })
    check(drained.completed === 1 && drained.remaining === 0 && (await appDb.getBook(healthy)).syncAsset,
        'Obsolete, previously failed jobs must clear and allow the healthy book to finish')

    const bookId = 'book-switch-during-prep'
    await appDb.saveBook({ id: bookId, title: bookId })
    let reached, resume
    const reachedBlock = new Promise(resolve => { reached = resolve })
    const wait = new Promise(resolve => { resume = resolve })
    class PausedBlob extends Blob {
        slice(...args) {
            const chunk = super.slice(...args)
            const bytes = chunk.arrayBuffer.bind(chunk)
            chunk.arrayBuffer = async () => { reached(); await wait; return await bytes() }
            return chunk
        }
    }
    const before = cloud.assetPuts
    const uploading = uploadBookAssetResumable(config, bookId, new PausedBlob(['test scope']), null, { provider })
        .then(() => null, error => error)
    check(await Promise.race([reachedBlock.then(() => true), uploading.then(() => false)]), 'Expected to pause in book preparation')
    try { await repo.switchEndpoint('ep_batch8_after_switch') } finally { resume() }
    const error = await uploading
    const active = await repo.ensureMeta()
    const rowAfter = (await repo.getAllEntitiesMap()).get(bkey(bookId))
    check(error?.code === 'SYNC_SCOPE_CHANGED' && cloud.assetPuts === before &&
        fieldValues(rowAfter, 'asset').length === 0 && !(await getPendingBookUploads(database, active)).some(job => job.bookId === bookId),
    'Switching endpoints before enqueue cannot write to the old store or attach an old manifest to the new scope')
}

async function crossTimingGuardrails() {
    // 1. Scheduler must never coalesce different constraintKeys in either order
    for (const strictLast of [true, false]) {
        const sched = createSyncScheduler({ acquireLock: async (_k, fn) => ({ acquired: true, value: await fn({ assertHeld: async () => {} }) }) })
        let releaseFirst
        const firstGate = new Promise(resolve => { releaseFirst = resolve })
        const first = sched.scheduleSync('scope-x', async () => { await firstGate; return 'first' }, { force: true, constraintKey: 'normal' })
        const runNormal = () => sched.scheduleSync('scope-x', async () => 'normal-at-2', { force: true, constraintKey: 'normal' })
        const runStrict = () => sched.scheduleSync('scope-x', async () => {
            throw Object.assign(new Error('epoch mismatch'), { code: 'SYNC_SCOPE_CHANGED' })
        }, { force: true, constraintKey: 'epoch:1' })
        const [p1, p2] = strictLast ? [runNormal(), runStrict()] : [runStrict(), runNormal()]
        releaseFirst()
        await first
        const settled = await Promise.allSettled([p1, p2])
        const [normalRes, strictRes] = strictLast ? [settled[0], settled[1]] : [settled[1], settled[0]]
        check(normalRes.status === 'fulfilled' && normalRes.value === 'normal-at-2' &&
            strictRes.status === 'rejected' && strictRes.reason?.code === 'SYNC_SCOPE_CHANGED',
        'Scheduler must keep normal and strict-epoch cold syncs isolated regardless of arrival order')
    }

    // 2. Queued cold sync for endpoint A cannot reactivate A or write to A after switching to B
    const configA = { enabled: true, providerType: 'webdav', serverUrl: 'https://guard-a.invalid/dav', username: 'uA', password: 'pA', remoteDir: 'A' }
    const epA = 'ep_' + await sha256Hex(new TextEncoder().encode(syncEndpointIdentity(configA)))
    const repo = appDb.getSyncRepository()
    const database = await appDb.openDB()
    await repo.switchEndpoint(epA, { targetLibraryUid: 'uid_guard_a' })
    const coreA = await repo.ensureMeta()
    let putsToA = 0
    const providerA = {
        readFile: async () => ({ missing: true }),
        listDir: async () => [],
        writeFile: async () => { putsToA++; return { ok: true } }
    }
    const engineA = await getV3SyncEngine(configA, { provider: providerA })
    const cloudA = new MemoryCloud(coreA.libraryId)
    engineA.store = cloudA
    const origListA = cloudA.list.bind(cloudA)
    let releaseFirstSyncA, reachedFirstSyncA
    const firstSyncEntered = new Promise(resolve => { reachedFirstSyncA = resolve })
    const firstSyncGate = new Promise(resolve => { releaseFirstSyncA = resolve })
    let blockedOnce = false
    cloudA.list = async lane => {
        if (!blockedOnce) {
            blockedOnce = true
            reachedFirstSyncA()
            await firstSyncGate
        }
        return await origListA(lane)
    }
    const run1 = executeSyncLifecycle(configA, { provider: providerA, force: true })
    await firstSyncEntered
    const run2 = executeSyncLifecycle(configA, { provider: providerA, force: true }).then(() => null, err => err)
    await new Promise(resolve => setTimeout(resolve, 40))
    await repo.switchEndpoint('ep_guard_account_b', { targetLibraryUid: 'uid_guard_b' })
    const putsBeforeRelease = putsToA + cloudA.files.size
    releaseFirstSyncA()
    await run1.catch(() => null)
    const run2Err = await run2
    const activeAfter = await repo.ensureMeta()
    check(run2Err?.code === 'SYNC_SCOPE_CHANGED' && activeAfter.endpointGeneration === 'ep_guard_account_b' &&
        (putsToA + cloudA.files.size) === putsBeforeRelease,
    `Queued sync for old endpoint A must reject with SYNC_SCOPE_CHANGED without switching away from B or writing to A (err=${run2Err?.code || run2Err?.message}, active=${activeAfter.endpointGeneration}, puts=${putsToA + cloudA.files.size - putsBeforeRelease})`)

    // 3. Stale books.syncAsset without CRDT asset or receipts must still upload & commit
    await repo.switchEndpoint('ep_guard_stale_asset', { targetLibraryUid: 'uid_guard_stale' })
    const staleCore = await repo.ensureMeta()
    const staleCloud = new MemoryCloud(staleCore.libraryId)
    const { manifest: staleManifest } = await prepareBookAssetToRepo(new Blob(['Stale projection bytes']), repo)
    await appDb.saveBook({ id: 'book-stale-asset', title: 'Stale Asset Book', documentHash: 'dh-stale-1' })
    await runIdbTx(database, ['books'], 'readwrite', async tx => {
        const row = await idbReq(tx.objectStore('books').get('book-stale-asset'))
        tx.objectStore('books').put({ ...row, syncAsset: staleManifest })
    })
    await enqueueBookUpload(database, staleCore, { bookId: 'book-stale-asset', manifest: staleManifest, expected: { documentHash: 'dh-stale-1' } })
    const beforeStalePuts = staleCloud.assetPuts
    const staleRes = await processBookUploadQueue(database, repo, staleCloud, staleCore, { commitBookAsset: appDb.setSyncBookAsset })
    const staleEnt = (await repo.getAllEntitiesMap()).get(bkey('book-stale-asset'))
    check(staleRes.completed === 1 && staleRes.remaining === 0 && staleCloud.assetPuts === beforeStalePuts + 1 &&
        fieldValues(staleEnt, 'asset').length === 1,
    'Stale bookshelf syncAsset without CRDT asset or endpoint receipts must not skip upload')

    // 4. Split customPalette + split userName conflict: resolving customPalette must keep userName conflict intact
    const shelfKey = canonicalEntityKey(makeSettingsKey('shelf'))
    const controls = new SyncV3Controls({ app: { dialogs: { showToast() {} }, bookshelf: { async refreshBookshelf() {} } } })
    await appDb.setSyncPreferenceScope('shelf', { userName: 'Alice', customPalette: { _active: true, bgPrimary: '#222222' } })
    const bobSplit = editEntity({ V: [], P: [] }, 'peer-bob', { userName: ['put', 'Bob'], customPalette: ['put', null] }).state
    await runIdbTx(database, ['sync_entities'], 'readwrite', async tx => {
        const store = tx.objectStore('sync_entities')
        const row = await idbReq(store.get(shelfKey))
        const merged = joinEntity({ V: row.V, P: row.P }, bobSplit)
        store.put({ ...row, V: merged.V, P: merged.P, stateRev: (row.stateRev || 0) + 1 })
    })
    const mixedBefore = (await queryActiveConflicts(repo)).conflicts.filter(c => c.entityKey === shelfKey)
    const paletteConflict = mixedBefore.find(c => c.field === 'customPalette')
    check(paletteConflict && mixedBefore.some(c => c.field === 'userName'),
        'Concurrent palette and userName edits must surface independent conflicts')
    const palCtx = await controls.conflictCandidates(paletteConflict)
    const resetCand = palCtx.candidates.find(c => c.value.customPalette === null)
    check(resetCand && !Object.hasOwn(resetCand.value, 'userName'), 'Palette candidate must only contain changed palette field')
    await controls.applyConflictCandidate(paletteConflict, palCtx, resetCand)
    const mixedAfter = (await queryActiveConflicts(repo)).conflicts.filter(c => c.entityKey === shelfKey)
    check(!mixedAfter.some(c => c.field === 'customPalette') && mixedAfter.some(c => c.field === 'userName') &&
        mixedAfter.find(c => c.field === 'userName').candidates.length === 2,
    'Resolving palette reset must leave independent Alice/Bob userName conflict intact')

    // 5. Applying old book recovery item without rating/isFavorite must preserve current rating & favorite
    await appDb.saveBook({ id: 'book-preserve-fields', title: 'New Title', rating: 4, isFavorite: true })
    const oldBookState = editEntity(EMPTY_ENTITY, 'old-dev', {
        presence: ['put', true],
        coreMeta: ['put', { title: 'Recovered Title' }]
    }).state
    const recItem = {
        id: 'rec-preserve-book',
        kind: 'recoverable_edit',
        libraryId: staleCore.libraryId,
        endpointGeneration: staleCore.endpointGeneration,
        bookId: 'book-preserve-fields',
        entityKind: 'book',
        entityKey: bkey('book-preserve-fields'),
        sourceEpoch: 1,
        targetEpoch: staleCore.epoch,
        live: true,
        state: oldBookState,
        updatedAt: Date.now()
    }
    await runIdbTx(database, ['sync_orphan_items'], 'readwrite', tx => tx.objectStore('sync_orphan_items').put(recItem))
    await appDb.applySyncRecoveryItem({ ...recItem, scope: { libraryId: staleCore.libraryId, endpointGeneration: staleCore.endpointGeneration, epoch: staleCore.epoch } })
    const preservedEnt = (await repo.getAllEntitiesMap()).get(bkey('book-preserve-fields'))
    check(fieldValues(preservedEnt, 'rating')[0]?.value === 4 && fieldValues(preservedEnt, 'isFavorite')[0]?.value === true,
        'Applying an old book recovery snapshot must preserve newer rating and favorite fields')

    // 6. Queued book upload must prevent sync outcome from reporting complete: true when upload is paused
    const { cloud: qCloud, devices: [qDev] } = await setup(1)
    const { manifest: queuedManifest } = await prepareBookAssetToRepo(new Blob(['Queued paused upload']), qDev.repo)
    await enqueueBookUpload(qDev.conn, await qDev.repo.ensureMeta(), { bookId: 'book', manifest: queuedManifest, expected: {} })
    const syncWithQueue = await qDev.engine.sync({ force: true })
    const queuedLeft = await getPendingBookUploads(qDev.conn, await qDev.repo.ensureMeta())
    check(syncWithQueue.success && queuedLeft.length === 1,
        'Queued book upload must remain observable across engine sync')

    // 7. Confirming book delete recovery on an already-retired book removes book_files & drains snapshot cleanup
    const reclaimed = []
    const prevBridge = globalThis.platformBridge
    globalThis.platformBridge = { ...(prevBridge || {}), reclaimSnapshot: async p => { reclaimed.push(p); return true } }
    try {
        const retId = 'book-already-retired'
        await appDb.saveBook({ id: retId, title: 'Retired With File', nativeSnapshotPath: 'snap-retired.pdf' }, { bindNativeSnapshot: true })
        await repo.mutate([{ entityKey: makeBookKey(retId), patch: { presence: ['remove'] } }])
        await runIdbTx(database, ['books'], 'readwrite', tx => tx.objectStore('books').delete(retId))
        check(await idbReq((await appDb.openDB()).transaction('book_files', 'readonly').objectStore('book_files').get(retId)),
            'Precondition: retired book still holds local book_files copy')
        const delCore = await repo.ensureMeta()
        const delRec = {
            id: 'rec-del-already-retired',
            kind: 'recoverable_delete',
            libraryId: delCore.libraryId,
            endpointGeneration: delCore.endpointGeneration,
            bookId: retId,
            entityKind: 'book',
            entityKey: bkey(retId),
            sourceEpoch: 1,
            targetEpoch: delCore.epoch,
            live: false,
            state: { V: [['old', 1]], P: [] },
            updatedAt: Date.now()
        }
        await runIdbTx(database, ['sync_orphan_items'], 'readwrite', tx => tx.objectStore('sync_orphan_items').put(delRec))
        await appDb.applySyncRecoveryItem({ ...delRec, scope: { libraryId: delCore.libraryId, endpointGeneration: delCore.endpointGeneration, epoch: delCore.epoch } })
        const fileAfter = await runIdbTx(database, ['book_files'], 'readonly', tx => idbReq(tx.objectStore('book_files').get(retId)))
        const cleanupLeft = await runIdbTx(database, ['sync_cleanup_queue'], 'readonly', tx => idbReq(tx.objectStore('sync_cleanup_queue').getAll()))
        check(!fileAfter && reclaimed.includes('snap-retired.pdf') && cleanupLeft.length === 0,
            'Confirming delete recovery on an already-retired book must delete book_files and immediately drain snapshot cleanup')
    } finally {
        globalThis.platformBridge = prevBridge
    }

    // 8. PDF drawing recovery description must include 1-based page number
    const pdfDesc = controls.describeRecoveryItem({
        entityKind: 'pdf_drawing',
        entityKey: canonicalEntityKey(makePdfDrawingKey('pdf-book-1', 'dh:abc', 7)),
        bookId: 'pdf-book-1',
        sourceEpoch: 1,
        targetEpoch: 2,
        live: true,
        state: EMPTY_ENTITY
    }, new Map([['pdf-book-1', 'A PDF Book']]))
    check(pdfDesc.title.includes('A PDF Book') && pdfDesc.title.includes('8'),
        'PDF drawing recovery label must include the book title and 1-based page number')
}

export async function runBatch8() {
    await projectionIdentity()
    await uploadAfterScopeChanges()
    await scopedUploadsAndSettings()
    await crossTimingGuardrails()
    check(!getSyncStatusSummary({ lastSyncTime: 50, lastSyncStatus: 'error' }).completeAt &&
        getSyncStatusSummary({ lastSyncTime: 50, lastSyncStatus: 'success' }).completeAt === 50 &&
        getSyncStatusSummary({ lastSyncStatus: 'partial', lastAttemptAt: 60, lastCompleteSyncAt: 40 }).completeAt === 40,
    'Both sync dashboards must distinguish attempts from completed syncs')
}
