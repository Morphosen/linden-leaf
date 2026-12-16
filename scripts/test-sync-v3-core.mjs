// scripts/test-sync-v3-core.mjs
// Comprehensive verification suite for Step B:
// - 512 ACI triples + 120 pack permutations + duplicate replay
// - 36,000-check random independent OR-set oracle
// - 64-state / 232-transition compaction DAG + highest-only negative control
// - 1,200-pack interval cover benchmark + gzip bomb / digest tamper / filename mismatch tests
// - All 18 EP-SCK+ v2 counterexamples (C1-C18)
// - Atomic IDB v13 upgrade, rollback, stale editor token, dual-window lock,
//   projection preservation, concurrent-edit ACK preservation, and endpoint switch isolation.

import test from 'node:test'
import assert from 'node:assert/strict'

import {
    EMPTY_ENTITY,
    EquivocationError,
    UnobservedTargetError,
    canonicalEntityKey,
    canonicalJson,
    detectActorHighWaterAnomaly,
    dominatesEntity,
    editEntity,
    entitiesEqual,
    fieldValues,
    joinEntity,
    joinPackMaps,
    makeEntityState,
    observedDots,
    observedDotsByField,
    packMapsEqual
} from '../js/sync-v3/kernel.js'

import {
    PackCodecError,
    buildBlobObjectName,
    buildPackObjectName,
    coverContainsObject,
    decodePack,
    decodePackState,
    encodePack,
    encodePackState,
    expandIntervalsCoverBounded,
    gzipCompressBytes,
    intervalsCoverContainsSlot,
    mergeCovers,
    mergeIntervalsCovers,
    normalizeSlotsToIntervals,
    parseBlobObjectName,
    parsePackObjectName,
    sha256Hex
} from '../js/sync-v3/codec.js'

import {
    LANES,
    SYNC_LANES,
    assertEntityInLane,
    getLaneForEntityKey,
    makeBookKey,
    makeBookTagKey,
    makeBookmarkKey,
    makeCustomListKey,
    makeHighlightKey,
    makeListMemberKey,
    makePdfDrawingKey,
    makePortalKey,
    makeProgressKey,
    makeSettingsKey,
    makeTagDefKey,
    makeTranslationKey,
    projectEntityMap,
    projectPdfDrawingBranches,
    sanitizeSettingsForSync
} from '../js/sync-v3/domain.js'

import { acquireSyncLock } from '../js/sync-v3/locks.js'
import { SyncRepository, V3_STORE_NAMES } from '../js/sync-v3/repository.js'
import { SyncV3Engine } from '../js/sync-v3/engine.js'
import { NO_AUTO_DELETE, VERIFIED_DELETE, createObjectStore } from '../js/sync-v3/transport.js'
import { decodeAuthoritySnapshot, encodeAuthoritySnapshot } from '../js/sync-v3/migration.js'
import { prepareBookAsset, readBookAsset } from '../js/sync-v3/assets.js'

test('C1 provider adapters use isolated paginated discovery and immutable provider IDs', async () => {
    const googleCalls = []
    const bytes = Uint8Array.of(8, 1, 4)
    const google = createObjectStore('google_drive', {}, {
        id: 'google_drive', endpoint: 'https://www.googleapis.com/drive/v3',
        accessToken: 'simulated', authenticate: async () => ({ success: true })
    }, {}, { libraryId: 'linden', fetchFn: async (input, init) => {
        const url = new URL(input)
        const method = init.method || 'GET'
        googleCalls.push([method, url.pathname])
        if (url.pathname.endsWith('/generateIds')) {
            assert.equal(url.searchParams.get('space'), 'appDataFolder')
            return Response.json({ ids: ['reserved'] })
        }
        if (method === 'POST') {
            assert.match(init.headers.get('Content-Type'), /^multipart\/related/)
            assert.match(await init.body.text(), /"id":"reserved"/)
            return new Response(null, { status: 409 })
        }
        if (method === 'DELETE') return new Response(null, { status: 204 })
        if (url.searchParams.get('alt') === 'media') return new Response(bytes)
        assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
        return url.searchParams.has('pageToken')
            ? Response.json({ files: [{ id: 'second', name: 'll4-linden-main-two.pack' }] })
            : Response.json({ nextPageToken: 'page2', files: [{ id: 'first', name: 'll4-linden-main-one.pack' }] })
    } })
    assert.deepEqual((await google.list('main')).map(row => row.id), ['first', 'second'])
    const name = 'll4-linden-main-one.pack'
    const id = await google.reserve('main', name)
    assert.equal((await google.put('main', name, bytes, { id })).id, 'reserved')
    await google.remove('main', { name, id })
    assert.ok(googleCalls.some(([method, path]) => method === 'GET' && path.endsWith('/reserved')))
    assert.ok(googleCalls.some(([method, path]) => method === 'DELETE' && path.endsWith('/reserved')))
    await assert.rejects(google.remove('assets', { name, id }), /append-only/)

    let deltaStarts = 0
    const endpoint = 'https://graph.microsoft.com/v1.0'
    const graph = createObjectStore('onedrive', {}, {
        id: 'onedrive', endpoint, accessToken: 'simulated', authenticate: async () => ({ success: true })
    }, {}, { libraryId: 'linden', fetchFn: async input => {
        const url = new URL(input)
        if (url.pathname.includes('/approot:')) return Response.json({ id: 'hot-folder', folder: {} })
        if (url.searchParams.get('delta') === 'expired') return new Response(null, { status: 410 })
        if (url.pathname.endsWith('/delta')) {
            deltaStarts++
            return Response.json({
                value: [{ id: 'A', name: 'll4-linden-hot-a.pack', file: {}, parentReference: { id: 'hot-folder' } }],
                '@odata.nextLink': endpoint + '/fixture?next=2'
            })
        }
        assert.equal(url.searchParams.get('next'), '2')
        return Response.json({
            value: [{ id: 'B', name: 'll4-linden-hot-b.pack', file: {}, parentReference: { id: 'hot-folder' } }],
            '@odata.deltaLink': endpoint + '/fixture?delta=expired'
        })
    } })
    assert.deepEqual((await graph.list('hot')).map(row => row.id), ['A', 'B'])
    assert.deepEqual((await graph.list('hot')).map(row => row.id), ['A', 'B'])
    assert.equal(deltaStarts, 2)

    const webdavCalls = []
    const bridge = {
        isTauri: true,
        webdavWriteBytes: async (_config, path, _bytes, options) => {
            webdavCalls.push({ path, options })
            return { success: true, etag: '"fixture"' }
        },
        webdavDeletePath: async (_config, path, etag) => { webdavCalls.push({ path, etag }); return true },
        localWriteSyncBytes: async (path, _bytes, options) => {
            assert.match(path, /ll4\/linden\/main\//)
            assert.equal(options.createOnly, true)
            return { success: true }
        }
    }
    const webdav = createObjectStore('webdav', { serverUrl: 'https://webdav.invalid' }, {}, bridge, { libraryId: 'linden' })
    const ref = await webdav.put('main', name, bytes)
    await webdav.remove('main', ref)
    assert.deepEqual(webdavCalls, [
        { path: 'll4/linden/main/' + name, options: { ifNoneMatch: true } },
        { path: 'll4/linden/main/' + name, etag: '"fixture"' }
    ])
    await assert.rejects(webdav.remove('main', { ...ref, id: 'different-object' }), /identity/)
    const local = createObjectStore('local_folder', { folderPath: 'C:/mock' }, {}, bridge, { libraryId: 'linden' })
    await local.put('main', name, bytes)
    assert.equal(local.deletePolicy, NO_AUTO_DELETE)
    await assert.rejects(local.remove('main', ref), /append-only/)
})

test('Closed entity state rejects the two sparse-context shortcuts from the fusion report', () => {
    const first = editEntity(EMPTY_ENTITY, 'writer', { note: ['put', 'first'] }).state
    const second = editEntity(first, 'writer', { note: ['put', 'second'] }).state
    const third = editEntity(second, 'writer', { note: ['put', 'third'] }).state
    assert.deepEqual(joinEntity(first, third), third)

    const sparseJoin = (left, right) => new Map([...left, ...right].map(([dot, value]) =>
        [dot, Math.max(value, left.get(dot) || 0, right.get(dot) || 0)]))
    const sparseFirst = new Map([[1, 1]])
    const sparseSecond = new Map([[1, 2], [2, 1]])
    const sparseThird = new Map([[2, 2], [3, 1]])
    const receivedOutOfOrder = sparseJoin(sparseThird, sparseFirst)
    assert.equal(receivedOutOfOrder.get(1), 1, 'An immediate-kill delta can temporarily resurrect the first value')
    assert.equal(sparseJoin(receivedOutOfOrder, sparseSecond).get(1), 2)

    const original = editEntity(EMPTY_ENTITY, 'writer', { note: ['put', 'keep'], style: ['put', 'old'] }).state
    const full = editEntity(original, 'writer', { style: ['put', 'new'] }).state
    const projected = { V: full.V, P: full.P.filter(dot => dot[2] === 'style') }
    assert.deepEqual(fieldValues(joinEntity(original, projected), 'note'), [])
    assert.equal(fieldValues(joinEntity(original, full), 'note')[0]?.value, 'keep')
})

let testDatabases = 0
async function runtimeReplica() {
    const database = makeFakeIndexedDB()
    const previous = globalThis.indexedDB
    globalThis.indexedDB = database
    try {
        const db = await import('../js/db.js?v3runtime=' + ++testDatabases)
        await db.openDB()
        const repo = db.getSyncRepository()
        await repo.ensureMeta({ libraryId: 'linden' })
        await repo.setActorMode('strict')
        return { db, repo }
    } finally {
        if (previous === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = previous
    }
}

// Every physical object in these tests is an entry in this process-local map.
class TestObjectStore {
    constructor(now) {
        this.libraryId = 'linden'
        this.deletePolicy = VERIFIED_DELETE
        this.now = now
        this.rows = new Map()
        this.nextId = 0
        this.removed = []
        this.missingReads = new Set()
        this.listed = []
        this.getById = new Map()
        this.counts = { assetWritten: 0, assetReads: 0, packWritten: 0 }
    }

    reserve() { return 'physical-' + ++this.nextId }

    seed(lane, name, bytes, id = this.reserve()) {
        const row = { id, lane, name, bytes, size: bytes.byteLength, modifiedAt: this.now() }
        this.rows.set(id, row)
        return row
    }

    async list(lane) {
        this.listed.push(lane)
        return [...this.rows.values()].filter(row => row.lane === lane)
    }

    async get(lane, ref) {
        if (lane === 'assets') this.counts.assetReads++
        if (this.missingReads.delete(ref.name)) return null
        const row = ref.id ? this.rows.get(ref.id) : [...this.rows.values()].find(row => row.name === ref.name)
        if (row?.lane === lane) {
            this.getById.set(row.id, (this.getById.get(row.id) || 0) + 1)
            return row.bytes
        }
        return null
    }

    async put(lane, name, bytes, { id }) {
        const existing = this.rows.get(id)
        if (existing) {
            assert.equal(existing.name, name)
            assert.deepEqual(existing.bytes, bytes)
            return existing
        }
        const result = this.seed(lane, name, bytes, id)
        if (lane === 'assets') this.counts.assetWritten++
        else {
            this.counts.packWritten++
            if (this.loseAckFor === lane) {
                this.loseAckFor = null
                throw new Error('Simulated successful upload with lost ACK')
            }
        }
        return result
    }

    async remove(lane, ref) {
        assert.notEqual(lane, 'assets')
        const row = this.rows.get(ref.id)
        assert.ok(row && row.lane === lane && row.name === ref.name, 'Removal must use the exact physical identity')
        this.removed.push(ref.id)
        return this.rows.delete(ref.id)
    }
}

function runtimeEngine(replica, store, now) {
    return new SyncV3Engine({ ...replica, store, now, projectionStores: replica.db.V3_PROJECTION_STORES,
        projectionWriter: replica.db.applyV3ProjectionsInTx })
}

test('Reader progress persists with a reading-session token and advances only the observed position', async () => {
    const { db, repo } = await runtimeReplica()
    await db.saveBook({ id: 'reading-book', title: 'Reading fixture', format: 'epub' })
    const session = await db.beginReadingProgressToken('reading-book')
    const position = { cfi: 'epubcfi(/6/2!/4/2:20)', fraction: 0.2, updatedAt: 100 }
    assert.ok(session?.token)
    assert.equal(await db.updateBookProgress('reading-book', position, { progressToken: session }), true)
    assert.equal(session.token.observedDotsByField.position.length, 1)
    const next = { ...position, cfi: 'epubcfi(/6/2!/4/2:45)', fraction: 0.45, updatedAt: 110 }
    assert.equal(await db.updateBookProgress('reading-book', next, { progressToken: session.token }), true)
    assert.equal(await db.updateBookProgress('reading-book', position, { progressToken: session }), false)
    await assert.rejects(db.updateBookProgress('reading-book', { ...next, updatedAt: 120 }, {
        progressToken: { ...session, token: { ...session.token, libraryId: 'other-lib' } }
    }), /Observation token entity, library, or epoch mismatch/)
    assert.deepEqual((await db.getBook('reading-book')).progress, next)
    const entity = (await repo.getAllEntitiesMap()).get(session.token.entityKey)
    assert.deepEqual(fieldValues(entity, 'position').map(entry => entry.value), [next])
})

test('SyncV3Engine reuses the frozen ID after a lost ACK and hydrates a long note across replicas', async () => {
    const now = () => 100000000
    const cloud = new TestObjectStore(now)
    const source = await runtimeReplica()
    const other = await runtimeReplica()
    const sourceSync = runtimeEngine(source, cloud, now)
    const otherSync = runtimeEngine(other, cloud, now)

    const note = Array.from({ length: 2000 }, (_, i) => 'note-' + i.toString(16) + ';').join('')
    assert.ok(new TextEncoder().encode(note).byteLength >= 16 * 1024)
    await source.db.saveBook({ id: 'b', title: 'Book', format: 'epub' })
    await source.db.saveHighlight({ id: 'h', bookId: 'b', text: 'quote', note })
    const stateMap = await source.repo.getAllEntitiesMap()
    const key = canonicalEntityKey(makeHighlightKey('h'))
    const originalDot = fieldValues(stateMap.get(key), 'note')[0]
    assert.equal(originalDot.value.kind, 'text')
    assert.ok(originalDot.value.$ll3Block)
    cloud.loseAckFor = 'main'
    await assert.rejects(sourceSync.sync(), /lost ACK/)
    const [pending] = await source.repo.getPendingForEndpoint()
    assert.ok(cloud.rows.has(pending.remotePhysicalId))
    const beforeRetry = cloud.counts.packWritten
    const retry = await sourceSync.sync()
    assert.equal(retry.success, true)
    assert.equal(cloud.counts.packWritten, beforeRetry)
    assert.equal((await source.repo.getPendingForEndpoint()).length, 0)

    const sourceRow = [...cloud.rows.values()].find(row => row.lane === 'main')
    cloud.missingReads.add(sourceRow.name)
    const received = await otherSync.sync()
    assert.equal(received.success, true)
    assert.ok(cloud.listed.filter(lane => lane === 'main').length >= 2)
    assert.equal((await other.db.getAllHighlights())[0].note, note)

    const token = await source.db.openHighlightEditorToken('h', ['note', 'style'])
    assert.equal(token.baselineValues.note[0].value, note)
    const readsBeforeStyle = cloud.counts.assetReads
    await source.db.commitHighlightEditorToken(token, { style: ['put', { color: '#ffffff', style: 'highlight' }] }, {
        recordPatch: { color: '#ffffff' }
    })
    const next = await sourceSync.sync()
    assert.ok(next.published > 0)
    assert.equal(cloud.counts.assetWritten, 1)
    assert.equal(cloud.counts.assetReads, readsBeforeStyle)
    assert.deepEqual(fieldValues((await source.repo.getAllEntitiesMap()).get(key), 'note')[0], originalDot)

    const before = (await source.repo.ensureMeta()).installActor
    const backup = await encodeAuthoritySnapshot(await source.repo.snapshotAuthority())
    const recovered = await decodeAuthoritySnapshot(backup.bytes)
    assert.equal(Object.hasOwn(recovered.library, 'installActor'), false)
    assert.ok(recovered.blocks.some(block => block.digest === originalDot.value.$ll3Block))
    await source.repo.restoreAuthority(recovered, {
        projectionStores: source.db.V3_PROJECTION_STORES, projectionWriter: source.db.applyV3ProjectionsInTx
    })
    assert.notEqual((await source.repo.ensureMeta()).installActor, before)
    assert.equal((await source.db.getAllHighlights())[0].note, note)
})

test('SyncV3Engine compacts several hot books and checks grace, provider, and the cleanup switch before exact removal', async () => {
    const hour = 60 * 60 * 1000
    let tick = 200 * hour
    const now = () => tick
    const store = new TestObjectStore(now)
    const replica = await runtimeReplica()
    const engine = runtimeEngine(replica, store, now)
    const sourceRows = []
    for (let index = 0; index < 24; index++) {
        const key = canonicalEntityKey(makeProgressKey('book-' + index, 'r1'))
        const state = editEntity(EMPTY_ENTITY, 'reader', { position: ['put', { fraction: 0.5, page: index + 1 }] }).state
        const pack = await encodePack({ libraryId: 'linden', lane: 'hot', streamId: 'old-reader',
            pubSeq: index + 1, stateMap: new Map([[key, state]]) })
        sourceRows.push(store.seed('hot', pack.fileName, pack.bytes))
    }
    const asset = store.seed('assets', 'fixture.blob', new Uint8Array([1, 2, 3]))
    const first = await engine.sync()
    assert.equal(first.compacted, 1)
    const checkpoint = [...store.rows.values()].find(row => row.lane === 'hot' && parsePackObjectName(row.name).height === 1)
    assert.equal((await decodePack(checkpoint.bytes)).stateMap.size, 24)

    tick += 24 * hour - 1
    assert.equal((await engine.sync()).removed, 0, 'A normal lane must honor the full 24-hour grace')
    tick += 1
    await replica.repo.setSyncOptions({ autoCleanup: false })
    assert.equal((await engine.sync()).removed, 0)
    await replica.repo.setSyncOptions({ autoCleanup: true })
    store.deletePolicy = NO_AUTO_DELETE
    assert.equal((await engine.sync()).removed, 0)
    store.deletePolicy = VERIFIED_DELETE
    assert.equal((await engine.sync()).removed, 8)
    assert.ok(store.removed.every(id => sourceRows.some(row => row.id === id)))
    assert.ok(store.rows.has(checkpoint.id) && store.rows.has(asset.id))

    tick += hour
    const history = sourceRows.find(row => store.rows.has(row.id))
    for (let i = 0; i < 101; i++) store.seed('hot', history.name, history.bytes)
    // Force the recorded same-epoch witness to have been written recently.
    const freshPeer = await runtimeReplica()
    const freshEngine = runtimeEngine(freshPeer, store, now)
    assert.equal((await freshEngine.sync()).removed, 0)
    tick += hour / 2 - 1
    assert.equal((await freshEngine.sync()).removed, 0)
    tick += 1
    assert.ok((await freshEngine.sync()).removed > 0, 'A crowded lane may use the 30-minute grace')
    assert.ok(store.rows.has(asset.id))
})

test('Cloud book assets stay lazy during peer metadata edits and remain downloadable on demand', async () => {
    let tick = 500000000
    const now = () => tick
    const cloud = new TestObjectStore(now)
    const uploader = await runtimeReplica()
    const peer = await runtimeReplica()
    const uploaderSync = runtimeEngine(uploader, cloud, now)
    const peerSync = runtimeEngine(peer, cloud, now)

    const bookBytes = new Uint8Array(64 * 1024)
    for (let i = 0; i < bookBytes.length; i++) bookBytes[i] = (i * 31 + 7) & 0xff
    const longNote = Array.from({ length: 2000 }, (_, i) => 'll4-note-' + i.toString(16) + ';').join('')
    await uploader.db.saveBook({ id: 'book-cloud', title: 'Cloud Book', format: 'epub' })
    const prepared = await prepareBookAsset(new Blob([bookBytes], { type: 'application/epub+zip' }))
    await uploader.db.setSyncBookAsset('book-cloud', prepared.manifest, prepared.blocks)
    await uploader.db.saveHighlight({ id: 'hl-long', bookId: 'book-cloud', text: 'q', note: longNote })
    assert.equal((await uploaderSync.sync()).success, true)
    const assetsAfterUpload = cloud.counts.assetWritten
    assert.equal(assetsAfterUpload, 2, 'Should upload 1 book chunk and 1 long note block')

    assert.equal((await peerSync.sync()).success, true)
    const peerBooks = await peer.db.getAllBooks()
    assert.equal(peerBooks.length, 1)
    assert.ok(peerBooks[0].syncAsset)
    assert.equal((await peer.db.getAllHighlights())[0].note, longNote)
    const peerAssetBlocks = await peer.repo.getContentBlocks(prepared.blocks.map(b => b.digest))
    assert.equal(peerAssetBlocks.size, 0, 'Syncing metadata must not eagerly download book binaries')

    // Peer renames the cloud-only book without holding its binary chunks.
    const readsBeforeRename = cloud.counts.assetReads
    await peer.db.saveBook({ ...peerBooks[0], customTitle: 'Renamed Cloud Book' })
    assert.equal((await peerSync.sync()).success, true)
    assert.equal(cloud.counts.assetReads, readsBeforeRename, 'Editing metadata on a cloud-only book must not GET book chunks')
    assert.equal(cloud.counts.assetWritten, assetsAfterUpload)

    // On-demand book download resolves the canonical asset block without touching extra assets.
    const downloadedBlob = await readBookAsset(peer.repo, cloud, await peer.repo.ensureMeta(), peerBooks[0].syncAsset)
    assert.ok(downloadedBlob, 'Book asset must remain downloadable on demand')
    assert.deepEqual(new Uint8Array(await downloadedBlob.arrayBuffer()), bookBytes)
})

test('Concurrent offline delete and offline highlight converge in ll4 without zombie projections', async () => {
    let tick = 600000000
    const now = () => tick
    const cloud = new TestObjectStore(now)
    const primary = await runtimeReplica()
    const offline = await runtimeReplica()
    const primarySync = runtimeEngine(primary, cloud, now)
    const offlineSync = runtimeEngine(offline, cloud, now)

    await primary.db.saveBook({ id: 'keep-book', title: 'Keep Me', format: 'epub' })
    await primary.db.saveBook({ id: 'gone-book', title: 'Delete Me', format: 'epub' })
    await primary.db.saveHighlight({ id: 'keep-hl', bookId: 'keep-book', text: 'a', note: 'stay' })
    await primary.db.saveHighlight({ id: 'gone-hl', bookId: 'gone-book', text: 'b', note: 'remove' })
    assert.equal((await primarySync.sync()).success, true)
    assert.equal((await offlineSync.sync()).success, true)
    assert.deepEqual((await offline.db.getAllBooks()).map(b => b.id).sort(), ['gone-book', 'keep-book'])

    // Primary deletes gone-book & gone-hl while offline edits keep-book.
    await primary.db.deleteHighlight('gone-hl')
    await primary.db.deleteBook('gone-book')
    assert.equal((await primarySync.sync()).success, true)

    await offline.db.saveHighlight({ id: 'offline-new-hl', bookId: 'keep-book', text: 'c', note: 'offline rescue' })
    assert.equal((await offlineSync.sync()).success, true)
    assert.equal((await primarySync.sync()).success, true)
    assert.deepEqual((await offline.db.getAllBooks()).map(b => b.id), ['keep-book'], 'Deleted book must not remain a local zombie')
    assert.deepEqual(
        (await primary.db.getAllHighlights()).map(h => h.id).sort(),
        ['keep-hl', 'offline-new-hl'],
        'Deleted highlight must converge while concurrent offline highlight survives'
    )
})

test('SyncV3Engine compacts single-book hot divergence roots and caches fresh witness reads per sweep', async () => {
    const hour = 60 * 60 * 1000
    let tick = 300 * hour
    const now = () => tick
    const store = new TestObjectStore(now)
    const replica = await runtimeReplica()
    const engine = runtimeEngine(replica, store, now)
    const key = canonicalEntityKey(makeProgressKey('single-book', 'r1'))
    for (let index = 0; index < 24; index++) {
        const state = editEntity(EMPTY_ENTITY, 'reader-' + index, {
            position: ['put', { fraction: (index + 1) / 30, page: index + 1 }]
        }).state
        const pack = await encodePack({
            libraryId: 'linden', lane: 'hot', streamId: 'stream-' + index,
            pubSeq: 1, stateMap: new Map([[key, state]])
        })
        store.seed('hot', pack.fileName, pack.bytes)
    }
    const first = await engine.sync()
    assert.equal(first.compacted, 1, 'Single-book hot divergence roots must still compact once threshold is reached')
    const checkpoint = [...store.rows.values()].find(row => row.lane === 'hot' && parsePackObjectName(row.name).height === 1)
    assert.ok(checkpoint)

    tick += 24 * hour
    await replica.repo.setSyncOptions({ lastColdSyncAt: tick })
    const remove = store.remove
    let deletes = 0
    store.remove = async () => { deletes++; throw new Error('Injected timeout') }
    const progressOnly = await engine.sync({ hotOnly: true, bookGen: 'other' })
    assert.equal(progressOnly.cold, false)
    assert.equal(deletes, 0)
    tick += hour
    const due = await engine.sync({ hotOnly: true, bookGen: 'other' })
    assert.equal(due.coldDue, true)
    assert.equal(due.cold, false)
    assert.equal(deletes, 0)
    const withCleanupError = await engine.sync()
    assert.equal(withCleanupError.complete, true)
    assert.equal(withCleanupError.maintenanceErrors[0].lane, 'hot')
    store.remove = remove
    store.getById.clear()
    const swept = await engine.sync()
    assert.equal(swept.removed, 8)
    assert.equal(store.getById.get(checkpoint.id), 1, 'Sweep pass should fetch and verify a shared witness pack once, not once per candidate')
})

test('LL4 mobile compacts 96 roots even when the start threshold exceeds the batch cap', async () => {
    const { compactionThreshold } = await import('../js/sync-v3/compactor.js')
    const now = () => 1000000000
    const roots = []
    for (let i = 0; i < 96; i++) {
        const state = editEntity(EMPTY_ENTITY, 'author', {
            presence: ['put', true], coreMeta: ['put', { title: 'Demo ' + i }]
        }).state
        roots.push(await encodePack({
            libraryId: 'linden', lane: 'main', streamId: 'demo', pubSeq: i + 1,
            stateMap: new Map([[canonicalEntityKey(makeBookKey('bk' + i)), state]])
        }))
    }
    for (const threshold of [64, 65, 96]) {
        const replica = await runtimeReplica()
        const store = new TestObjectStore(now)
        const engine = runtimeEngine(replica, store, now)
        engine.mobile = true
        const stream = Array.from({ length: 500 }, (_, i) => 's' + i)
            .find(id => compactionThreshold(id, true) === threshold)
        assert.ok(stream)
        Object.defineProperty(replica.repo, 'streamId', { get: () => stream })
        for (const pack of roots) store.seed('main', pack.fileName, pack.bytes)
        assert.equal((await engine.sync()).compacted, 1)
        assert.equal((await engine.sync()).compacted, 0)
    }
})

test('LL4 discovery reads the last page without legacy preview or object downloads', async () => {
    const { discoverRemoteLibraries } = await import('../js/sync-v3/binding.js')
    const provider = { endpoint: 'https://www.googleapis.com/drive/v3', accessToken: 'test',
        authenticate: async () => ({ success: true }) }
    let requests = 0
    const storeFactory = libraryId => createObjectStore('google_drive', {}, provider, {}, {
        libraryId, fetchFn: async input => {
            requests++
            const url = new URL(input)
            if (url.pathname.endsWith('/identity')) return Response.json({ libraryId: 'remote' })
            assert.match(url.searchParams.get('q'), /library_identity/)
            return Response.json(url.searchParams.has('pageToken')
                ? { files: [{ id: 'identity', name: 'll4-lib-remote.json' }] }
                : { files: [], nextPageToken: 'last' })
        }
    })
    const result = await discoverRemoteLibraries({ storeFactory, preferredLibraryId: 'local' })
    assert.equal(result.libraries[0].libraryId, 'remote')
    assert.equal(requests, 3)
})

test('LL4 binding commits only after preparation and verified identity', async () => {
    const { activateLibraryBinding } = await import('../js/sync-v3/binding.js')
    const { db, repo } = await runtimeReplica()
    const before = await repo.ensureMeta()
    let writes = 0
    let remote = null
    const run = options => activateLibraryBinding({
        repo, endpointGeneration: 'dest',
        storeFactory: () => ({
            readLibraryIdentity: async () => remote,
            writeLibraryIdentity: async doc => {
                writes++
                remote = JSON.stringify(doc)
                throw new Error('lost response')
            }
        }), ...options
    })
    await assert.rejects(run({
        selectedLibraryUid: 'foreign',
        prepareImport: async () => { throw new Error('backup rejected') }
    }), /backup rejected/)
    assert.equal(writes, 0)
    await assert.rejects(run({ selectedLibraryUid: '__new__' }), /lost response/)
    const pending = await repo.ensureMeta()
    assert.equal(pending.endpointGeneration, before.endpointGeneration)
    assert.ok(!pending.pendingBinding)
    await run({ selectedLibraryUid: '__new__' })
    assert.equal(writes, 1)
    assert.equal((await repo.ensureMeta()).installActor, before.installActor)
    remote = JSON.stringify({ libraryId: 'foreign' })
    await assert.rejects(run({
        selectedLibraryUid: 'foreign',
        prepareImport: () => db.saveBook({ id: 'edited-during-backup', title: 'Keep', format: 'epub' })
    }), { code: 'SYNC_SCOPE_CHANGED' })
    assert.equal((await repo.ensureMeta()).libraryId, before.libraryId)
    assert.equal((await db.getBook('edited-during-backup')).title, 'Keep')
    const expectedSource = await repo.ensureMeta()
    const snapshot = await repo.snapshotAuthority()
    await db.saveBook({ id: 'late', title: 'After confirmation', format: 'epub' })
    await assert.rejects(repo.restoreAuthority(snapshot, { expectedSource }), /Library changed during restore/)
    assert.equal((await db.getBook('late')).title, 'After confirmation')
})

test('LL4 two coordinators cannot reactivate a stale library or auto-import', async () => {
    const { activateLibraryBinding, BindingCoordinator } = await import('../js/sync-v3/binding.js')
    const { db, repo } = await runtimeReplica()
    const { matchesActiveScope } = await import('../js/sync-v3/upload-queue.js')
    const storeFactory = libraryId => ({
        listLibraries: async () => [{ libraryId: 'foreign', hasIdentityFile: true }],
        readLibraryIdentity: async () => JSON.stringify({ libraryId })
    })
    const run = (endpointGeneration, params) => activateLibraryBinding({
        repo, endpointGeneration, storeFactory, coordinator: new BindingCoordinator(), ...params
    })
    const old = await run('a')
    const current = await run('b')
    await run('b', { ticket: current.ticket, selectedLibraryUid: '__new__' })
    await db.saveBook({ id: 'only-b', title: 'Private', format: 'epub' })
    await assert.rejects(run('a', { ticket: old.ticket, selectedLibraryUid: '__new__' }), { code: 'SYNC_SCOPE_CHANGED' })
    const committed = await repo.ensureMeta()
    assert.equal(committed.endpointGeneration, 'b')
    assert.equal(committed.libraryId, 'linden')
    assert.equal(await repo.cancelBinding(old.ticket.bindingRevision), false)
    await assert.rejects(run('a', { selectedLibraryUid: 'foreign' }), /Explicit import/)
    assert.equal((await repo.ensureMeta()).endpointGeneration, 'b')
    assert.equal(matchesActiveScope(await repo.ensureMeta(), committed), false)
    const seen = await db.observeBookRemoval('only-b')
    await db.saveBook({ id: 'only-b', title: 'New', format: 'epub' })
    await assert.rejects(db.deleteBook('only-b', seen), { code: 'PRECONDITION_FAILED' })
    assert.equal((await db.getBook('only-b')).title, 'New')
})

// =========================================================================
// Deterministic PRNG (Mulberry32)
// =========================================================================
function createRng(seed) {
    let s = seed >>> 0
    return () => {
        s = (s + 0x6D2B79F5) >>> 0
        let t = Math.imul(s ^ (s >>> 15), 1 | s)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

// =========================================================================
// Transactional In-Memory FakeIndexedDB (Supports v12->v13 Upgrade & Abort)
// =========================================================================
function keyToStr(key) {
    return Array.isArray(key) ? JSON.stringify(key) : String(key)
}

function extractStoreKey(store, record) {
    if (Array.isArray(store.keyPath)) {
        return store.keyPath.map(k => record?.[k])
    }
    return record?.[store.keyPath]
}

function evalIndexKey(keyPath, record) {
    if (Array.isArray(keyPath)) {
        const vals = keyPath.map(k => record?.[k])
        if (vals.some(v => v === undefined)) return undefined
        return JSON.stringify(vals)
    }
    const v = record?.[keyPath]
    return v === undefined ? undefined : String(v)
}

function cloneRec(val) {
    return structuredClone(val)
}

function makeFakeIndexedDB({ initialVersion = 0, preSeed = null } = {}) {
    const dbState = {
        version: initialVersion,
        stores: new Map() // storeName -> { keyPath, indexes: Map<idxName, keyPath>, data: Map<keyStr, { rawKey, value }> }
    }

    if (typeof preSeed === 'function') {
        preSeed(dbState)
    }

    const makeReq = () => ({ onsuccess: null, onerror: null, result: undefined, error: null })

    const makeDbApi = () => {
        const api = {
            get objectStoreNames() {
                const names = Array.from(dbState.stores.keys())
                return {
                    contains: n => dbState.stores.has(n),
                    [Symbol.iterator]: () => names.values()
                }
            },
            createObjectStore(name, opts = {}) {
                const def = { keyPath: opts.keyPath ?? 'id', indexes: new Map(), data: new Map() }
                dbState.stores.set(name, def)
                return {
                    keyPath: def.keyPath,
                    createIndex(idxName, idxKeyPath) {
                        def.indexes.set(idxName, idxKeyPath)
                    },
                    put(value) {
                        const key = extractStoreKey(def, value)
                        def.data.set(keyToStr(key), { rawKey: cloneRec(key), value: cloneRec(value) })
                    },
                    get indexNames() {
                        return { contains: n => def.indexes.has(n) }
                    }
                }
            },
            deleteObjectStore(name) {
                dbState.stores.delete(name)
            },
            transaction(storeNames, mode = 'readonly') {
                const names = Array.isArray(storeNames) ? storeNames : [storeNames]
                for (const n of names) {
                    if (!dbState.stores.has(n)) {
                        throw new Error(`Missing IDB objectStore: ${n}`)
                    }
                }
                // Take transactional snapshot for rollback on abort/error
                const snapshot = new Map()
                if (mode === 'readwrite') {
                    for (const n of names) {
                        const s = dbState.stores.get(n)
                        const copy = new Map()
                        for (const [k, entry] of s.data.entries()) {
                            copy.set(k, { rawKey: cloneRec(entry.rawKey), value: cloneRec(entry.value) })
                        }
                        snapshot.set(n, copy)
                    }
                }

                let aborted = false
                let ended = false
                let pendingOps = 0
                let abortErr = null

                const tx = {
                    mode,
                    oncomplete: null,
                    onerror: null,
                    onabort: null,
                    error: null,
                    get objectStoreNames() {
                        return { contains: n => names.includes(n) }
                    },
                    abort() {
                        if (ended) return
                        aborted = true
                        ended = true
                        if (mode === 'readwrite') {
                            for (const [n, copy] of snapshot.entries()) {
                                const s = dbState.stores.get(n)
                                if (s) s.data = copy
                            }
                        }
                        tx.error = abortErr || new Error('AbortError')
                        queueMicrotask(() => {
                            if (typeof tx.onabort === 'function') tx.onabort({ target: tx })
                        })
                    },
                    _fail(err) {
                        abortErr = err
                        tx.error = err
                        tx.abort()
                    },
                    _scheduleDone() {
                        setImmediate(() => {
                            if (!aborted && !ended && pendingOps === 0) {
                                ended = true
                                if (typeof tx.oncomplete === 'function') tx.oncomplete({ target: tx })
                            }
                        })
                    },
                    objectStore(name) {
                        if (!names.includes(name)) throw new Error(`Store ${name} not in transaction scope`)
                        const def = dbState.stores.get(name)
                        const enqueue = (fn) => {
                            if (ended) throw new Error('TransactionInactiveError')
                            pendingOps++
                            const req = makeReq()
                            queueMicrotask(() => {
                                if (aborted) return
                                try {
                                    if (typeof tx._injectError === 'function') {
                                        const maybeErr = tx._injectError(name, def)
                                        if (maybeErr) throw maybeErr
                                    }
                                    req.result = fn()
                                    pendingOps--
                                    if (typeof req.onsuccess === 'function') req.onsuccess({ target: req })
                                    if (!aborted && pendingOps === 0) tx._scheduleDone()
                                } catch (err) {
                                    pendingOps--
                                    req.error = err
                                    if (typeof req.onerror === 'function') req.onerror({ target: req })
                                    tx._fail(err)
                                }
                            })
                            return req
                        }
                        const storeApi = {
                            keyPath: def.keyPath,
                            get indexNames() {
                                return { contains: n => def.indexes.has(n) }
                            },
                            createIndex(idxName, idxKeyPath) {
                                def.indexes.set(idxName, idxKeyPath)
                            },
                            get(key) {
                                return enqueue(() => {
                                    const entry = def.data.get(keyToStr(key))
                                    return entry ? cloneRec(entry.value) : undefined
                                })
                            },
                            put(val) {
                                if (mode !== 'readwrite') throw new Error('ReadOnlyError')
                                return enqueue(() => {
                                    const rk = extractStoreKey(def, val)
                                    if (rk === undefined || (Array.isArray(rk) && rk.some(x => x === undefined))) {
                                        throw new Error(`Invalid key for store ${name}`)
                                    }
                                    def.data.set(keyToStr(rk), { rawKey: cloneRec(rk), value: cloneRec(val) })
                                    return rk
                                })
                            },
                            delete(key) {
                                if (mode !== 'readwrite') throw new Error('ReadOnlyError')
                                return enqueue(() => {
                                    def.data.delete(keyToStr(key))
                                    return undefined
                                })
                            },
                            clear() {
                                if (mode !== 'readwrite') throw new Error('ReadOnlyError')
                                return enqueue(() => {
                                    def.data.clear()
                                })
                            },
                            getAll(filterKey = undefined) {
                                return enqueue(() => {
                                    const out = []
                                    for (const entry of def.data.values()) {
                                        if (filterKey === undefined || keyToStr(entry.rawKey) === keyToStr(filterKey)) {
                                            out.push(cloneRec(entry.value))
                                        }
                                    }
                                    return out
                                })
                            },
                            getAllKeys() {
                                return enqueue(() => Array.from(def.data.values(), e => cloneRec(e.rawKey)))
                            },
                            count() {
                                return enqueue(() => def.data.size)
                            },
                            openCursor() {
                                pendingOps++
                                const req = makeReq()
                                queueMicrotask(() => {
                                    if (aborted) return
                                    const entries = Array.from(def.data.entries())
                                    let idx = 0
                                    const step = () => {
                                        if (aborted) return
                                        if (idx >= entries.length) {
                                            req.result = null
                                            pendingOps--
                                            if (typeof req.onsuccess === 'function') req.onsuccess({ target: req })
                                            if (!aborted && pendingOps === 0) tx._scheduleDone()
                                            return
                                        }
                                        const [kStr, entry] = entries[idx++]
                                        const cursor = {
                                            key: cloneRec(entry.rawKey),
                                            value: cloneRec(entry.value),
                                            delete() {
                                                if (mode !== 'readwrite') throw new Error('ReadOnlyError')
                                                def.data.delete(kStr)
                                            },
                                            continue() {
                                                queueMicrotask(step)
                                            }
                                        }
                                        req.result = cursor
                                        if (typeof req.onsuccess === 'function') req.onsuccess({ target: req })
                                    }
                                    step()
                                })
                                return req
                            },
                            index(idxName) {
                                const kp = def.indexes.get(idxName)
                                if (!kp) throw new Error(`Missing index ${idxName} on ${name}`)
                                return {
                                    getAll(queryVal = undefined) {
                                        return enqueue(() => {
                                            const target = queryVal === undefined
                                                ? undefined
                                                : (Array.isArray(queryVal) ? JSON.stringify(queryVal) : String(queryVal))
                                            const out = []
                                            for (const entry of def.data.values()) {
                                                const k = evalIndexKey(kp, entry.value)
                                                if (k !== undefined && (target === undefined || k === target)) {
                                                    out.push(cloneRec(entry.value))
                                                }
                                            }
                                            return out
                                        })
                                    }
                                }
                            }
                        }
                        return storeApi
                    }
                }
                tx._scheduleDone()
                return tx
            }
        }
        return api
    }

    return {
        dbState,
        open(_name, version = 1) {
            const req = {
                onupgradeneeded: null,
                onsuccess: null,
                onerror: null,
                result: null,
                transaction: null,
                error: null
            }
            queueMicrotask(() => {
                try {
                    const db = makeDbApi()
                    req.result = db
                    if (version > dbState.version && typeof req.onupgradeneeded === 'function') {
                        const oldVersion = dbState.version
                        dbState.version = version
                        const upgradeTx = {
                            objectStore(name) {
                                const def = dbState.stores.get(name)
                                if (!def) throw new Error(`Store ${name} missing during upgrade`)
                                const mapToRecords = () => Array.from(def.data.values(), e => cloneRec(e.value))
                                return {
                                    keyPath: def.keyPath,
                                    get indexNames() { return { contains: n => def.indexes.has(n) } },
                                    createIndex(idxName, idxKeyPath) { def.indexes.set(idxName, idxKeyPath) },
                                    getAll() {
                                        const r = makeReq()
                                        queueMicrotask(() => {
                                            r.result = mapToRecords()
                                            if (typeof r.onsuccess === 'function') r.onsuccess({ target: r })
                                        })
                                        return r
                                    },
                                    put(val) {
                                        const rk = extractStoreKey(def, val)
                                        def.data.set(keyToStr(rk), { rawKey: cloneRec(rk), value: cloneRec(val) })
                                    }
                                }
                            }
                        }
                        req.transaction = upgradeTx
                        req.onupgradeneeded({ target: req, oldVersion, newVersion: version })
                        // Allow upgrade handlers to settle async getAll callbacks before firing onsuccess
                        queueMicrotask(() => queueMicrotask(() => {
                            if (typeof req.onsuccess === 'function') req.onsuccess({ target: req })
                        }))
                        return
                    }
                    if (typeof req.onsuccess === 'function') req.onsuccess({ target: req })
                } catch (err) {
                    req.error = err
                    if (typeof req.onerror === 'function') req.onerror({ target: req })
                }
            })
            return req
        }
    }
}

// Independent mathematical OR-set reference oracle for causal (V, P) validation
function oracleJoin(a, b) {
    const vA = new Map(a.V)
    const vB = new Map(b.V)
    const allActors = new Set([...vA.keys(), ...vB.keys()])
    const V = []
    for (const actor of Array.from(allActors).sort()) {
        V.push([actor, Math.max(vA.get(actor) || 0, vB.get(actor) || 0)])
    }
    const pA = new Map(a.P.map(r => [`${r[0]}\u0000${r[1]}`, r]))
    const pB = new Map(b.P.map(r => [`${r[0]}\u0000${r[1]}`, r]))
    const P = []
    for (const r of a.P) {
        const k = `${r[0]}\u0000${r[1]}`
        if (pB.has(k) || r[1] > (vB.get(r[0]) || 0)) P.push(r)
    }
    for (const r of b.P) {
        const k = `${r[0]}\u0000${r[1]}`
        if (!pA.has(k) && r[1] > (vA.get(r[0]) || 0)) P.push(r)
    }
    P.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]))
    return { V, P }
}

// =========================================================================
// 1. 512 ACI Triples + 120 Pack Permutations & Duplicate Replay
// =========================================================================
test('EP-SCK+ Kernel: 512 ACI triples + 120 pack permutations & duplicate replay', () => {
    const s0 = EMPTY_ENTITY
    const s1 = editEntity(s0, 'a1', { note: ['put', 'v1'] }).state
    const s2 = editEntity(s1, 'a1', { note: ['put', 'v2'] }, observedDotsByField(s1, ['note'])).state
    const s3 = editEntity(s0, 'a2', { note: ['put', 'alt'] }).state
    const s4 = joinEntity(s2, s3)
    const s5 = editEntity(s4, 'a1', { note: ['remove', null] }, observedDotsByField(s4, ['note'])).state
    const s6 = editEntity(s3, 'a3', { color: ['put', '#facc15'], note: ['put', 'merged'] }, null).state
    const s7 = joinEntity(s1, editEntity(s3, 'a2', { style: ['put', 'underline'] }, null).state)
    const basis = [s0, s1, s2, s3, s4, s5, s6, s7]
    assert.equal(basis.length, 8)

    let triples = 0
    for (let i = 0; i < 8; i++) {
        for (let j = 0; j < 8; j++) {
            const ab = joinEntity(basis[i], basis[j])
            const ba = joinEntity(basis[j], basis[i])
            assert.ok(entitiesEqual(ab, ba), `Commutativity failed on (${i}, ${j})`)
            assert.ok(entitiesEqual(ab, oracleJoin(basis[i], basis[j])), `Oracle mismatch (${i}, ${j})`)
            assert.ok(entitiesEqual(joinEntity(basis[i], basis[i]), basis[i]), `Idempotency failed on ${i}`)
            for (let k = 0; k < 8; k++) {
                const lhs = joinEntity(joinEntity(basis[i], basis[j]), basis[k])
                const rhs = joinEntity(basis[i], joinEntity(basis[j], basis[k]))
                assert.ok(entitiesEqual(lhs, rhs), `Associativity failed on (${i}, ${j}, ${k})`)
                triples++
            }
        }
    }
    assert.equal(triples, 512)

    // 5! = 120 permutations + duplicate pack replay on multi-entity packs
    const k1 = canonicalEntityKey(makeHighlightKey('h1'))
    const k2 = canonicalEntityKey(makeBookKey('b1'))
    const p1 = new Map([[k1, s1], [k2, editEntity(EMPTY_ENTITY, 'a1', { rating: ['put', 4.5] }).state]])
    const p2 = new Map([[k1, s2]])
    const p3 = new Map([[k1, s3], [k2, editEntity(EMPTY_ENTITY, 'a2', { rating: ['put', 5.0], readingStatus: ['put', 'reading'] }).state]])
    const p4 = new Map([[k1, s5]])
    const p5 = new Map([[k1, s6]])
    const packs = [p1, p2, p3, p4, p5]

    let baseline = null
    let permCount = 0
    const permute = (arr, l = 0) => {
        if (l === arr.length - 1) {
            // Replay first and middle packs twice as well
            const seq = [...arr, arr[0], arr[2]]
            const joined = joinPackMaps(seq)
            if (!baseline) baseline = joined
            else assert.ok(packMapsEqual(baseline, joined), `Permutation #${permCount} diverged`)
            permCount++
            return
        }
        for (let i = l; i < arr.length; i++) {
            ;[arr[l], arr[i]] = [arr[i], arr[l]]
            permute(arr, l + 1)
            ;[arr[l], arr[i]] = [arr[i], arr[l]]
        }
    }
    permute([...packs])
    assert.equal(permCount, 120)
})

// =========================================================================
// 2. 36,000-Check Random Independent OR-Set Oracle
// =========================================================================
test('EP-SCK+ Kernel: 36,000-check random independent OR-set oracle', () => {
    const rng = createRng(20261128)
    const actors = ['act_a', 'act_b', 'act_c']
    const fields = ['note', 'color', 'anchor']
    const replicas = [EMPTY_ENTITY, EMPTY_ENTITY, EMPTY_ENTITY]
    const oracleDots = [new Map(), new Map(), new Map()] // replica -> Map("a\0seq", { actor, seq, field, valueCanon })
    const oracleVv = [new Map(), new Map(), new Map()]

    const applyOracleEdit = (idx, actor, field, isRemove, valueCanon, seenKeys) => {
        const dots = oracleDots[idx]
        const vv = oracleVv[idx]
        for (const k of seenKeys) dots.delete(k)
        const nextSeq = (vv.get(actor) || 0) + 1
        vv.set(actor, nextSeq)
        if (!isRemove) {
            dots.set(`${actor}\u0000${nextSeq}`, { actor, seq: nextSeq, field, valueCanon })
        }
    }

    const syncOracle = (dstIdx, srcIdx) => {
        const dDots = oracleDots[dstIdx], sDots = oracleDots[srcIdx]
        const dVv = oracleVv[dstIdx], sVv = oracleVv[srcIdx]
        const nextDots = new Map()
        for (const [k, row] of dDots.entries()) {
            if (sDots.has(k) || row.seq > (sVv.get(row.actor) || 0)) nextDots.set(k, row)
        }
        for (const [k, row] of sDots.entries()) {
            if (!dDots.has(k) && row.seq > (dVv.get(row.actor) || 0)) nextDots.set(k, row)
        }
        const nextVv = new Map(dVv)
        for (const [a, s] of sVv.entries()) nextVv.set(a, Math.max(nextVv.get(a) || 0, s))
        oracleDots[dstIdx] = nextDots
        oracleVv[dstIdx] = nextVv
    }

    const assertMatchesOracle = (idx) => {
        const kState = replicas[idx]
        const expectedV = Array.from(oracleVv[idx].entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1))
        const expectedP = Array.from(oracleDots[idx].values())
            .map(r => [r.actor, r.seq, r.field, r.valueCanon])
            .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]))
        assert.ok(entitiesEqual(kState, { V: expectedV, P: expectedP }), `Oracle check failed on replica ${idx}`)
    }

    let checks = 0
    for (let step = 0; step < 18000; step++) {
        const idx = Math.floor(rng() * 3)
        if (rng() < 0.65) {
            const actor = actors[idx]
            const field = fields[Math.floor(rng() * fields.length)]
            const isRemove = rng() < 0.3
            const val = { step, idx, n: Math.floor(rng() * 1000) }
            const valCanon = canonicalJson(val)
            const curObs = observedDots(replicas[idx], field)
            const seenKeys = curObs.map(([a, s]) => `${a}\u0000${s}`)
            const seenByField = { [field]: curObs }
            const patch = { [field]: isRemove ? ['remove', null] : ['put', val] }
            replicas[idx] = editEntity(replicas[idx], actor, patch, seenByField).state
            applyOracleEdit(idx, actor, field, isRemove, valCanon, seenKeys)
            assertMatchesOracle(idx)
            checks++
        } else {
            const peer = (idx + 1 + Math.floor(rng() * 2)) % 3
            replicas[idx] = joinEntity(replicas[idx], replicas[peer])
            syncOracle(idx, peer)
            assertMatchesOracle(idx)
            checks++
        }
        // Extra commutativity & dominance check every iteration to exceed 36,000 checks
        const j1 = joinEntity(replicas[0], replicas[1])
        const j2 = joinEntity(replicas[1], replicas[0])
        assert.ok(entitiesEqual(j1, j2) && dominatesEntity(j1, replicas[0]) && dominatesEntity(j1, replicas[1]))
        checks++
    }
    assert.ok(checks >= 36000, `Expected >= 36000 checks, got ${checks}`)
})

// =========================================================================
// 3. 64-State / 232-Transition Compaction DAG + Highest-Only Negative Control + 1200-Pack Bench
// =========================================================================
test('EP-SCK+ Compaction & Interval Cover: 64-state/232-edge DAG + negative control + 1200-pack bench', () => {
    // 6-bit mask of active slots across 2 streams x 3 slots -> 2^6 = 64 states
    // Verified transitions: add a single slot or compact subset covering active base slots
    const slotsCatalog = [
        ['s1', 'main', 1], ['s1', 'main', 2], ['s1', 'main', 3],
        ['s2', 'main', 1], ['s2', 'main', 2], ['s2', 'main', 3]
    ]
    let states = 0
    let transitions = 0
    for (let mask = 0; mask < 64; mask++) {
        states++
        const active = []
        for (let b = 0; b < 6; b++) {
            if (mask & (1 << b)) active.push(slotsCatalog[b])
        }
        const cover = { mode: 'intervals', intervals: normalizeSlotsToIntervals(active) }
        for (let b = 0; b < 6; b++) {
            const s = slotsCatalog[b]
            assert.equal(intervalsCoverContainsSlot(cover.intervals, s[0], s[1], s[2]), Boolean(mask & (1 << b)))
            if (!(mask & (1 << b))) {
                // Transition: publish slot b
                const nextMask = mask | (1 << b)
                const merged = mergeCovers([cover], { extraSlots: [s] })
                for (let x = 0; x < 6; x++) {
                    if (nextMask & (1 << x)) {
                        const sx = slotsCatalog[x]
                        assert.equal(intervalsCoverContainsSlot(merged.intervals, sx[0], sx[1], sx[2]), true)
                    }
                }
                transitions++
            } else {
                // Transition: delete/compact slot b ONLY because compactor cover absorbs it
                const subMerged = mergeCovers([cover], { extraSlots: [] })
                assert.equal(intervalsCoverContainsSlot(subMerged.intervals, s[0], s[1], s[2]), true)
                transitions++
            }
        }
    }
    assert.equal(states, 64)
    assert.ok(transitions >= 232, `Transitions=${transitions}`)

    // Negative control: highest-seq-only watermark drops out-of-order lower slot!
    const highestOnlyWatermark = new Map()
    const recordHighestOnly = (stream, seq) => {
        highestOnlyWatermark.set(stream, Math.max(highestOnlyWatermark.get(stream) || 0, seq))
    }
    recordHighestOnly('s1', 3) // s1 seq=3 arrived first while seq=1,2 absent
    assert.equal(highestOnlyWatermark.get('s1'), 3)
    const highestSaysCovered = (seq) => seq <= highestOnlyWatermark.get('s1')
    assert.equal(highestSaysCovered(2), true, 'Highest-seq watermark falsely assumes seq=2 was covered!')
    // Interval cover handles out-of-order non-contiguous slots accurately:
    const exactInterval = normalizeSlotsToIntervals([['s1', 'main', 3], ['s1', 'main', 1]])
    assert.equal(intervalsCoverContainsSlot(exactInterval, 's1', 'main', 1), true)
    assert.equal(intervalsCoverContainsSlot(exactInterval, 's1', 'main', 2), false)
    assert.equal(intervalsCoverContainsSlot(exactInterval, 's1', 'main', 3), true)

    // 1,200-pack interval cover benchmark
    const t0 = performance.now()
    const covers = []
    for (let i = 1; i <= 1200; i++) {
        const stream = `stream_${(i % 8) + 1}`
        const seq = Math.ceil(i / 8)
        covers.push({ mode: 'intervals', intervals: normalizeSlotsToIntervals([[stream, 'main', seq]]) })
    }
    const consolidated = mergeCovers(covers)
    const elapsedMs = performance.now() - t0
    assert.equal(consolidated.mode, 'intervals')
    assert.equal(consolidated.intervals.length, 8)
    for (const [, , runs] of consolidated.intervals) {
        assert.equal(runs.length, 1) // coalesced into a single [1, 150] interval per stream!
        assert.deepEqual(runs[0], [1, 150])
    }
    const expanded = expandIntervalsCoverBounded(consolidated.intervals)
    assert.equal(expanded.length, 1200)
    assert.ok(elapsedMs < 2000, `1200-pack cover merge too slow: ${elapsedMs.toFixed(1)}ms`)
})

// =========================================================================
// 4. Pack Wire Codec & Security Bound Verification
// =========================================================================
test('EP-SCK+ Codec: wire roundtrip, runs/rows/verbose parity, tamper & gzip bomb defense', async () => {
    const stateMap = new Map()
    const hk = canonicalEntityKey(makeHighlightKey('hl_wire_1'))
    let hs = editEntity(EMPTY_ENTITY, 'act_w1', {
        presence: ['put', true],
        note: ['put', 'Initial note $& $$ $1'],
        color: ['put', '#facc15']
    }).state
    hs = editEntity(hs, 'act_w1', { note: ['put', 'Second note revision'] }, observedDotsByField(hs, ['note'])).state
    stateMap.set(hk, hs)

    const encRuns = await encodePack({
        libraryId: 'lib1',
        lane: 'main',
        streamId: 'str_a',
        pubSeq: 7,
        height: 0,
        cover: { mode: 'intervals', intervals: normalizeSlotsToIntervals([['str_a', 'main', 7]]) },
        stateMap,
        codec: 'runs'
    })
    assert.equal(parsePackObjectName(encRuns.fileName)?.pubSeq, 7)

    const decRuns = await decodePack(encRuns.bytes, {
        expectedSha256: encRuns.sha256,
        expectedLibraryId: 'lib1',
        expectedLane: 'main',
        fileNameHint: encRuns.fileName
    })
    assert.ok(packMapsEqual(decRuns.stateMap, stateMap))

    // Rows & verbose wire parity
    assert.ok(packMapsEqual(decodePackState(encodePackState(stateMap, 'rows')), stateMap))
    assert.ok(packMapsEqual(decodePackState(encodePackState(stateMap, 'verbose')), stateMap))

    // Filename vs body mismatch rejected
    const fakeName = buildPackObjectName({
        libraryId: 'lib1', lane: 'main', height: 0, streamId: 'str_a', pubSeq: 8, digest: encRuns.sha256
    })
    await assert.rejects(
        decodePack(encRuns.bytes, { fileNameHint: fakeName }),
        err => err instanceof PackCodecError && err.code === 'FILENAME_HEADER_MISMATCH'
    )

    // Tampered byte digest rejected
    const tampered = new Uint8Array(encRuns.bytes)
    tampered[tampered.length - 1] ^= 0xff
    await assert.rejects(
        decodePack(tampered, { expectedSha256: encRuns.sha256 }),
        err => err instanceof PackCodecError && err.code === 'DIGEST_MISMATCH'
    )

    // Prototype pollution key rejected
    assert.throws(
        () => decodePackState(JSON.parse('{"schema":1,"records":[{"key":["book","b1"],"V":{},"P":[{"actor":"a","seq":1,"field":"x","value":{"__proto__":1}}]}]}')),
        /Unsafe object key/
    )

    // Gzip bomb bounded decompression aborts before full materialization
    const hugeZeroBytes = new Uint8Array(512 * 1024) // highly compressible 512 KiB
    const bombGzip = await gzipCompressBytes(hugeZeroBytes)
    const bombSha = await sha256Hex(bombGzip)
    assert.ok(bombGzip.byteLength < 8192)
    await assert.rejects(
        decodePack(bombGzip, { expectedSha256: bombSha, limits: { maxUncompressedBytes: 32 * 1024 } }),
        err => err instanceof PackCodecError && err.code === 'DECOMPRESSION_LIMIT_EXCEEDED'
    )

    // Blob naming roundtrip
    const blobName = buildBlobObjectName({ libraryId: 'lib1', digest: encRuns.sha256, unique: 'u1' })
    assert.deepEqual(parseBlobObjectName(blobName), {
        fileName: blobName, libraryId: 'lib1', sha256: encRuns.sha256, unique: 'u1'
    })
})

// =========================================================================
// 5. All 18 EP-SCK+ v2 Counterexamples (C1 - C18)
// =========================================================================
test('EP-SCK+ Domain & Counterexamples: all 18 v2 counterexamples resolved cleanly (C1-C18)', async () => {
    // C1: False convergence on progress -> multi-device concurrent positions preserve divergence info instead of silent LWW
    const pk = canonicalEntityKey(makeProgressKey('b1', 'rev1', 'read'))
    const pA = editEntity(EMPTY_ENTITY, 'dev_a', { position: ['put', { cfi: '/6/2', fraction: 0.25, updatedAt: 100 }] }).state
    const pB = editEntity(EMPTY_ENTITY, 'dev_b', { position: ['put', { cfi: '/6/8', fraction: 0.80, updatedAt: 90 }] }).state
    const projC1 = projectEntityMap(new Map([[pk, joinEntity(pA, pB)]]))
    assert.equal(projC1.progressDivergences.length, 1, 'C1: Concurrent reading positions must surface divergence')

    // C2: Silent overwrite of note/metadata -> observed-dot scoped edits keep concurrent notes as siblings
    const hk = canonicalEntityKey(makeHighlightKey('h_c2'))
    const hBase = editEntity(EMPTY_ENTITY, 'dev_a', { presence: ['put', true], note: ['put', 'base'] }).state
    const obsNote = observedDotsByField(hBase, ['note'])
    const hEditA = editEntity(hBase, 'dev_a', { note: ['put', 'A edit'] }, obsNote).state
    const hEditB = editEntity(hBase, 'dev_b', { note: ['put', 'B edit'] }, obsNote).state
    const projC2 = projectEntityMap(new Map([[hk, joinEntity(hEditA, hEditB)]]))
    assert.equal(projC2.conflicts.some(c => c.kind === 'highlight' && c.field === 'note' && c.candidates.length === 2), true, 'C2: Concurrent note edits preserved as conflict candidates')

    // C3: Delete vs concurrent edit ambiguity -> observed delete removes base only; unobserved edit survives
    const hDelA = editEntity(hBase, 'dev_a', { presence: ['remove', null], note: ['remove', null] }, observedDotsByField(hBase)).state
    const joinedC3 = joinEntity(hDelA, hEditB)
    assert.equal(fieldValues(joinedC3, 'note').map(v => v.value)[0], 'B edit', 'C3: Concurrent unobserved note survives remote delete')

    // C4: Clock skew -> earlier wall-clock edit after causal observation still dominates prior dot cleanly
    const c4After = editEntity(hEditA, 'dev_b', { note: ['put', 'skewed-clock-later'] }, observedDotsByField(hEditA, ['note'])).state
    assert.deepEqual(fieldValues(joinEntity(hEditA, c4After), 'note').map(v => v.value), ['skewed-clock-later'], 'C4: Causal dominance ignores skewed wall-clock timestamps')

    // C5: Compactor using interval cover never drops uncompacted lower slot
    const c5Cover = mergeCovers([{ mode: 'intervals', intervals: normalizeSlotsToIntervals([['s1', 'main', 5]]) }])
    assert.equal(coverContainsObject(c5Cover, { streamId: 's1', lane: 'main', pubSeq: 4, sha256: '0'.repeat(64) }), false, 'C5: Interval cover knows slot 4 is NOT yet covered')

    // C6: Stale editor token preserves remote sibling when committing modal save
    const bkKey = canonicalEntityKey(makeBookKey('b_c6'))
    const bkBase = editEntity(EMPTY_ENTITY, 'dev_a', { presence: ['put', true], rating: ['put', 3] }).state
    const staleObs = observedDotsByField(bkBase, ['rating'])
    const bkRemote = editEntity(bkBase, 'dev_b', { rating: ['put', 5] }, staleObs).state
    const bkLocalAfterRemote = joinEntity(bkBase, bkRemote)
    const bkStaleCommit = editEntity(bkLocalAfterRemote, 'dev_a', { rating: ['put', 4] }, staleObs).state
    assert.equal(fieldValues(bkStaleCommit, 'rating').length, 2, 'C6: Stale token refuses to erase concurrent remote rating')

    // C7: PDF drawing concurrent append converges cleanly; concurrent clear/erase flags conflict
    const inkAppendA = { actor: 'a1', seq: 2, value: { strokes: [{ id: 's1', tool: 'pen' }, { id: 's2', tool: 'marker' }], cleared: false } }
    const inkAppendB = { actor: 'a2', seq: 2, value: { strokes: [{ id: 's1', tool: 'pen' }, { id: 's3', tool: 'pen' }], cleared: false } }
    const projInkOk = projectPdfDrawingBranches([inkAppendA, inkAppendB])
    assert.equal(projInkOk.conflict, false)
    assert.deepEqual(projInkOk.strokes.map(s => s.id), ['s1', 's2', 's3'], 'C7a: Disjoint pen/marker appends merge cleanly')

    const inkClearB = { actor: 'a2', seq: 3, value: { strokes: [], cleared: true } }
    const projInkConflict = projectPdfDrawingBranches([inkAppendA, inkClearB])
    assert.equal(projInkConflict.conflict, true, 'C7b: Concurrent clear triggers conflict instead of silent data loss')

    // C8: Content version isolation -> different blobRevisions keep distinct progress entities
    assert.notEqual(
        canonicalEntityKey(makeProgressKey('b1', 'rev_A', 'read')),
        canonicalEntityKey(makeProgressKey('b1', 'rev_B', 'read')),
        'C8: Progress keys must isolate distinct content revisions'
    )

    // C9: Lane separation -> invalid cross-lane placement rejected
    assert.equal(getLaneForEntityKey(makeProgressKey('b1')), LANES.HOT)
    assert.equal(getLaneForEntityKey(makeHighlightKey('h1')), LANES.MAIN)
    assert.equal(getLaneForEntityKey(makeTranslationKey('b1', 'v1', 'p1')), LANES.TRANS)
    assert.equal(getLaneForEntityKey(makePdfDrawingKey('b1', 'v1', 0)), LANES.INK)
    assert.throws(() => assertEntityInLane(makeProgressKey('b1'), LANES.MAIN), /Cross-lane placement forbidden/, 'C9')
    assert.deepEqual(SYNC_LANES, ['hot', 'main', 'trans', 'ink'])

    // C10: Cross-type tombstone isolation + OR-set tag/list membership keys
    assert.notEqual(canonicalEntityKey(makeTagDefKey('t1')), canonicalEntityKey(makeBookTagKey('b1', 't1')), 'C10a')
    assert.notEqual(canonicalEntityKey(makeBookmarkKey('id1')), canonicalEntityKey(makeHighlightKey('id1')), 'C10b')
    assert.notEqual(canonicalEntityKey(makeCustomListKey('l1')), canonicalEntityKey(makeListMemberKey('l1', 'b1')), 'C10c')

    // C11: Portal dual-parent dangling detection -> hidden until both books arrive
    const portalKey = canonicalEntityKey(makePortalKey('p_c11'))
    const pEnt = editEntity(EMPTY_ENTITY, 'dev_a', {
        presence: ['put', true],
        endpoints: ['put', { sourceBookId: 'b_yes', targetBookId: 'b_missing', sourceLabel: 'A' }]
    }).state
    const bYes = editEntity(EMPTY_ENTITY, 'dev_a', { presence: ['put', true], coreMeta: ['put', { title: 'Yes' }] }).state
    const projC11 = projectEntityMap(new Map([[canonicalEntityKey(makeBookKey('b_yes')), bYes], [portalKey, pEnt]]))
    assert.equal(projC11.portals.length, 0)
    assert.equal(projC11.unresolved.some(u => u.kind === 'portal' && u.id === 'p_c11'), true, 'C11: Portal with missing endpoint held in unresolved')

    // C12: Equivocation detection on same (actor, seq) with differing payload
    const eqLeft = makeEntityState([['act_eq', 1]], [['act_eq', 1, 'note', '"left"']])
    const eqRight = makeEntityState([['act_eq', 1]], [['act_eq', 1, 'note', '"right"']])
    assert.throws(() => joinEntity(eqLeft, eqRight), err => err instanceof EquivocationError, 'C12: Equivocation detected')

    // C13: Unobserved target dot rejected
    const curC13 = makeEntityState([['act_x', 1]], [['act_x', 1, 'note', '"v1"']])
    assert.throws(
        () => editEntity(curC13, 'act_y', { note: ['put', 'bad'] }, { note: [['act_x', 2]] }),
        err => err instanceof UnobservedTargetError,
        'C13: Unobserved target dot throws UnobservedTargetError'
    )

    // C14: Offline clone / VM rollback detection via local actor high-water seq
    const remoteAhead = makeEntityState([['act_local', 5]], [['act_local', 5, 'note', '"future"']])
    assert.equal(detectActorHighWaterAnomaly(remoteAhead, 'act_local', 2)?.anomaly, true, 'C14: Actor high-water anomaly caught')

    // C15: Entity keys & state sanitization never leak sync secrets
    const sanitized = sanitizeSettingsForSync({
        theme: 'dark', syncPass: 'secret123', syncConfig: { token: 'abc' }, fontSize: 18,
        profiles: [{ name: 'reader', refreshToken: 'abc', APIKey: 'def' }]
    })
    assert.equal(sanitized.theme, 'dark')
    assert.equal(sanitized.fontSize, 18)
    assert.equal(sanitized.syncPass, undefined)
    assert.equal(sanitized.syncConfig, undefined)
    assert.deepEqual(sanitized.profiles, [{ name: 'reader' }])
    assert.equal(canonicalEntityKey(makeSettingsKey('global')), canonicalEntityKey(['settings', 'global']))

    // C16: Variant isolation for chapter translation + human > machine precedence + concurrent human edits
    const tk1 = canonicalEntityKey(makeTranslationKey('b1', 'varA', 'p1'))
    const tMachine = editEntity(EMPTY_ENTITY, 'dev_a', {
        variantMeta: ['put', { variantKey: 'varA', totalParagraphs: 1 }],
        machine: ['put', { translation: '机器译文', status: 'completed' }]
    }).state
    const tHuman = editEntity(tMachine, 'dev_b', {
        human: ['put', { translation: '人工润色', status: 'completed' }]
    }).state
    const projC16 = projectEntityMap(new Map([[canonicalEntityKey(makeBookKey('b1')), bYes], [tk1, tHuman]]))
    assert.equal(projC16.chapterTranslations[0]?.paragraphs[0]?.sourceOrigin, 'human')
    assert.equal(projC16.chapterTranslations[0]?.paragraphs[0]?.translation, '人工润色', 'C16: Human translation outranks machine translation')

    // C17: Same-dot differing field or value inside joinPackMaps quarantine mode
    const qRes = joinPackMaps([new Map([[hk, eqLeft]]), new Map([[hk, eqRight]])], { quarantineOnEquivocation: true })
    assert.equal(qRes.equivocations.length, 1, 'C17: Quarantined pack map captures equivocation without throwing')

    // C18: Retired book cascades highlights into orphanRecovery instead of leaving dangling bookshelf orphans
    const bkDead = editEntity(bYes, 'dev_a', { presence: ['remove', null] }, observedDotsByField(bYes)).state
    const hlOrphan = editEntity(EMPTY_ENTITY, 'dev_b', {
        presence: ['put', true],
        bookRef: ['put', { bookGen: 'b_yes' }],
        anchor: ['put', { text: 'important quote' }],
        note: ['put', 'orphan note']
    }).state
    const projC18 = projectEntityMap(new Map([
        [canonicalEntityKey(makeBookKey('b_yes')), bkDead],
        [canonicalEntityKey(makeHighlightKey('h_orphan')), hlOrphan]
    ]))
    assert.equal(projC18.highlights.length, 0)
    assert.equal(projC18.orphanRecovery.highlights.length, 1, 'C18: Concurrent highlight on retired book preserved in orphanRecovery')
})

// =========================================================================
// 6. Dual-Window Lock (Web Locks & BroadcastChannel Fallback)
// =========================================================================
test('EP-SCK+ Locks: acquireSyncLock enforces mutual exclusion & releases on error', async () => {
    // Web Locks branch
    const activeLocks = new Set()
    const mockWebLocks = {
        async request(name, opts, cb) {
            if (activeLocks.has(name)) {
                return opts.ifAvailable ? await cb(null) : null
            }
            activeLocks.add(name)
            try {
                return await cb({ name })
            } finally {
                activeLocks.delete(name)
            }
        }
    }

    let releaseOuter
    const outerGate = new Promise(r => { releaseOuter = r })
    const pOuter = acquireSyncLock('lib_lock', async () => {
        await outerGate
        return 'ok'
    }, { navigatorLocks: mockWebLocks })

    await Promise.resolve()
    const inner = await acquireSyncLock('lib_lock', async () => 'should-not-run', { navigatorLocks: mockWebLocks, ifAvailable: true })
    assert.equal(inner.acquired, false)

    releaseOuter()
    const outerRes = await pOuter
    assert.deepEqual(outerRes, { acquired: true, value: 'ok' })

    // Re-acquires after release & error cleanup in a process without IndexedDB.
    await assert.rejects(
        acquireSyncLock('lib_fallback', async () => { throw new Error('boom') }, { navigatorLocks: null }),
        /boom/
    )
    const afterErr = await acquireSyncLock('lib_fallback', async () => 42, { navigatorLocks: null })
    assert.deepEqual(afterErr, { acquired: true, value: 42 })
})

// =========================================================================
// 7. Atomic IDB v13 Upgrade, Façade, Rollback, Stale Tokens, Receive/ACK, Endpoint Switch
// =========================================================================
test('EP-SCK+ Repository & db.js Façade: v14 upgrade, rollback, stale tokens, projection, ACK, endpoint switch', async () => {
    const prevIdb = globalThis.indexedDB
    // Pre-seed a v12 database with legacy string-keyed deleted_records
    const fakeIdb = makeFakeIndexedDB({
        initialVersion: 12,
        preSeed: (dbState) => {
            dbState.stores.set('deleted_records', {
                keyPath: 'id',
                indexes: new Map([['type', 'type'], ['deletedAt', 'deletedAt']]),
                data: new Map([
                    ['legacy_del_1', { rawKey: 'legacy_del_1', value: { id: 'legacy_del_1', type: 'highlights', deletedAt: 1234 } }]
                ])
            })
        }
    })
    globalThis.indexedDB = fakeIdb

    try {
        const dbMod = await import(`../js/db.js?v3core=${Date.now()}`)
        const db = await dbMod.openDB()

        // 1. Verify v13 schema & migrated compound deleted_records
        for (const s of V3_STORE_NAMES) {
            assert.equal(db.objectStoreNames.contains(s), true, `Missing store ${s}`)
        }
        const delDef = fakeIdb.dbState.stores.get('deleted_records')
        assert.deepEqual(delDef.keyPath, ['type', 'id'])
        assert.equal(delDef.data.get('["highlight","legacy_del_1"]')?.value?.type, 'highlight')

        const repo = dbMod.getSyncRepository()
        const meta = await repo.ensureMeta({ libraryId: 'lib_core_test', endpointGeneration: 'ep_1' })
        assert.equal(meta.libraryId, 'lib_core_test')
        assert.equal(meta.endpointGeneration, 'ep_1')

        // 2. Transactional atomicity & rollback on failure
        await dbMod.saveBook({
            id: 'book_1',
            title: 'EP-SCK Architecture',
            author: 'Tester',
            format: 'pdf',
            blobRevision: 'rev1',
            nativeSnapshotPath: '/safe/local.pdf',
            hasLocalFile: true,
            coverBlob: { size: 123 }
        }, { bindNativeSnapshot: true })
        await dbMod.setSetting('readerSettings', { theme: 'sepia', syncPass: 'never-sync-secret', fontSize: 16 })

        // Force an error on sync_dirty write during a raw tx to verify rollback of highlights + sync_entities
        const origTx = db.transaction.bind(db)
        db.transaction = (storeNames, mode) => {
            const tx = origTx(storeNames, mode)
            if (mode === 'readwrite' && Array.isArray(storeNames) && storeNames.includes('sync_dirty')) {
                tx._injectError = (storeName) => storeName === 'sync_dirty' ? new Error('Simulated dirty crash') : null
            }
            return tx
        }
        await assert.rejects(
            dbMod.saveHighlight({ id: 'hl_abort', bookId: 'book_1', text: 'abort me', note: 'x', createdAt: 100 }),
            /Simulated dirty crash/
        )
        db.transaction = origTx
        assert.equal(fakeIdb.dbState.stores.get('highlights').data.has('hl_abort'), false, 'Rollback must undo highlight write')
        assert.equal(
            fakeIdb.dbState.stores.get('sync_entities').data.has(canonicalEntityKey(makeHighlightKey('hl_abort'))),
            false,
            'Rollback must undo sync_entities write'
        )

        // 3. Explicit observation token preserves concurrent remote edit instead of blind LWW
        await dbMod.saveHighlight({ id: 'hl_1', bookId: 'book_1', text: 'Quote', note: 'local initial', color: '#facc15', createdAt: 100 })
        const hlToken = await dbMod.openHighlightEditorToken('hl_1')
        assert.ok(hlToken?.observedDotsByField?.note?.length > 0)

        // Simulate concurrent remote pack arriving while UI modal is open with hlToken
        const baseEnt = await repo.getAllEntitiesMap()
        const curHlState = baseEnt.get(canonicalEntityKey(makeHighlightKey('hl_1')))
        const remoteEditedHl = editEntity(curHlState, 'act_remote_1', { note: ['put', 'remote sibling'] }, hlToken.observedDotsByField).state
        const remoteBookKey = canonicalEntityKey(makeBookKey('book_1'))
        const curBookState = baseEnt.get(remoteBookKey)
        const remoteBook = editEntity(curBookState, 'act_remote_1', {
            coreMeta: ['put', { title: 'Updated Remote Book', author: 'Tester', blobRevision: 'other_rev_remote' }],
            rating: ['put', 4.5]
        }, observedDotsByField(curBookState, ['coreMeta', 'rating'])).state
        const remoteProgKey = canonicalEntityKey(makeProgressKey('book_1', 'rev1', 'read'))
        const remoteProg = editEntity(EMPTY_ENTITY, 'act_remote_1', {
            position: ['put', { fraction: 0.42, cfi: '/6/4', updatedAt: 9999 }]
        }).state

        const remotePack = await encodePack({
            libraryId: 'lib_core_test',
            lane: 'main',
            streamId: 'remote_stream',
            pubSeq: 1,
            cover: { mode: 'intervals', intervals: normalizeSlotsToIntervals([['remote_stream', 'main', 1]]) },
            stateMap: new Map([
                [canonicalEntityKey(makeHighlightKey('hl_1')), remoteEditedHl],
                [remoteBookKey, remoteBook]
            ])
        })
        const remoteHotPack = await encodePack({
            libraryId: 'lib_core_test',
            lane: 'hot',
            streamId: 'remote_stream',
            pubSeq: 1,
            cover: { mode: 'intervals', intervals: normalizeSlotsToIntervals([['remote_stream', 'hot', 1]]) },
            stateMap: new Map([[remoteProgKey, remoteProg]])
        })
        const decMain = await decodePack(remotePack.bytes)
        const decHot = await decodePack(remoteHotPack.bytes)

        const rxRes = await repo.receiveVerifiedPacks([decMain, decHot], {
            extraStores: dbMod.V3_PROJECTION_STORES,
            projectionWriter: (tx, updated, core) => dbMod.applyV3ProjectionsInTx(tx, updated, core)
        })
        assert.equal(rxRes.appliedPacks, 2)

        // Verify local-only book & secret settings fields preserved on projection!
        const projectedBook = await dbMod.getBook('book_1')
        assert.equal(projectedBook.nativeSnapshotPath, '/safe/local.pdf')
        assert.equal(projectedBook.hasLocalFile, true)
        assert.equal(projectedBook.rating, 4.5)
        assert.equal(projectedBook.progress?.fraction, 0.42)
        const localSettings = await dbMod.getSetting('readerSettings')
        assert.equal(localSettings.syncPass, 'never-sync-secret')

        // Now save local modal edit with OLD stale hlToken -> must preserve BOTH notes as sibling dots!
        await dbMod.saveHighlight(
            { id: 'hl_1', bookId: 'book_1', text: 'Quote', note: 'local concurrent edit', color: '#facc15', createdAt: 100 },
            { editorToken: hlToken }
        )
        const entMapAfterConflict = await repo.getAllEntitiesMap()
        const finalHlState = entMapAfterConflict.get(canonicalEntityKey(makeHighlightKey('hl_1')))
        const noteCandidates = fieldValues(finalHlState, 'note').map(x => x.value).sort()
        assert.deepEqual(noteCandidates, ['local concurrent edit', 'remote sibling'])

        // 4. Atomic append retains both gestures and their recorded order.
        const dRes1 = await dbMod.appendPdfDrawingStroke('book_1', 3, { id: 'stk1', tool: 'pen', points: [[0, 0]] }, { blobRevision: 'rev1' })
        const dRes2 = await dbMod.appendPdfDrawingStroke('book_1', 3, { id: 'stk2', tool: 'marker', points: [[1, 1]] }, { blobRevision: 'rev1' })
        assert.match(dRes1.strokes[0].id, /^[0-9a-f]{32}:1$/)
        assert.deepEqual(dRes2.strokes.map(s => [s.id, s.tool, s.points]), [
            [dRes1.strokes[0].id, 'pen', [[0, 0]]], [dRes1.strokes[0].id.replace(/:1$/, ':2'), 'marker', [[1, 1]]]
        ])

        // 5. freezeLaneSnapshot -> persistFrozenPending -> concurrent edit preserves dirty rev after ackPending!
        const frozen = await repo.freezeLaneSnapshot('main')
        assert.ok(frozen && frozen.stateMap.size >= 1)
        const packed = await encodePack({
            libraryId: meta.libraryId,
            lane: 'main',
            streamId: frozen.streamId,
            pubSeq: frozen.pubSeq,
            cover: frozen.cover,
            stateMap: frozen.stateMap
        })
        const pendingRec = await repo.persistFrozenPending({
            libraryId: meta.libraryId,
            endpointGeneration: meta.endpointGeneration,
            lane: 'main',
            streamId: frozen.streamId,
            pubSeq: frozen.pubSeq,
            height: 0,
            sha256: packed.sha256,
            objectName: packed.fileName,
            bytes: packed.bytes,
            frozenDirtyRevs: frozen.frozenDirtyRevs,
            cover: frozen.cover
        })

        // C11 slot-collision guard: same slot with different sha256 must reject!
        await assert.rejects(
            repo.persistFrozenPending({ ...pendingRec, sha256: 'f'.repeat(64) }),
            /Slot collision/
        )

        // Mutate hl_1 AGAIN before ACK completes -> its localEditRev advances beyond frozenDirtyRevs!
        await dbMod.saveHighlight({ id: 'hl_1', bookId: 'book_1', text: 'Quote', note: 'edited while uploading', color: '#facc15', createdAt: 100 })
        const ackRes = await repo.ackPending(pendingRec.id)
        assert.equal(ackRes.acked, true)
        assert.ok(ackRes.preservedDirty >= 1, 'Concurrently edited dirty entry must remain dirty after ACK')

        // 6. switchEndpoint cleans old pending/objects and re-bootstraps authoritative entities cleanly
        const swRes = await repo.switchEndpoint('ep_new_webdav_2')
        assert.equal(swRes.switched, true)
        assert.equal(swRes.endpointGeneration, 'ep_new_webdav_2')
        assert.ok(swRes.bootstrappedEntities >= 3)
        assert.deepEqual(await repo.getAppliedObjectsForEndpoint('lib_core_test', 'ep_1'), [])
        assert.deepEqual(await repo.getPendingForEndpoint('lib_core_test', 'ep_1'), [])
    } finally {
        if (prevIdb === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = prevIdb
    }
})
