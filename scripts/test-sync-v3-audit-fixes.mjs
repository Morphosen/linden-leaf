// scripts/test-sync-v3-audit-fixes.mjs
// End-to-end regression suite for Sync v3 audit fixes (Batches 1-4):
// - Pure Node unit & binary snapshot tests
// - Real IndexedDB headless Chromium dual-device tests via isolated origin ports + Node cloud buckets

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
    computeEndpointIdentity,
    computeCredentialFingerprint,
    isConfirmedEndpoint,
    probeRemoteLibrary,
    LIBRARY_IDENTITY_FILE
} from '../js/sync-v3/endpoint.js'
import { encodeAuthoritySnapshot, decodeAuthoritySnapshot } from '../js/sync-v3/migration.js'
import { encodePack, decodePack, sha256Hex, coverContainsExactObject } from '../js/sync-v3/codec.js'
import { EMPTY_ENTITY, canonicalEntityKey, canonicalJson, editEntity, indexValidatedFields, joinEntity, KernelValidationError } from '../js/sync-v3/kernel.js'
import { buildSettingsPatch, isEntityLive, makeBookKey, makeCustomListKey, makeHighlightKey, makeListMemberKey, makeSettingsKey, projectEntityMap } from '../js/sync-v3/domain.js'
import { checkpointPlan, planAdaptiveCheckpoint } from '../js/sync-v3/compactor.js'
import { SyncV3Engine } from '../js/sync-v3/engine.js'
import { classifyUploadError } from '../js/sync-v3/upload-queue.js'
import { createSyncScheduler } from '../js/sync-v3/scheduler.js'
import { fetchAssetReferences, prepareBookAsset, readBookAsset, uploadAssetReferences, uploadSingleAssetBlock } from '../js/sync-v3/assets.js'
import { SyncController } from '../js/sync-controller.js'

const browser = process.env.LINDEN_CHROMIUM_PATH || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome'
].find(existsSync)

test('Batch 1 Node: endpoint identity & credential fingerprints isolate OAuth accounts from stale WebDAV fields', () => {
    const driveA = computeEndpointIdentity({
        providerType: 'google_drive',
        accountId: 'alice@example.com',
        clientId: 'client-1',
        includeUserFiles: false,
        username: 'stale-webdav-user',
        serverUrl: 'https://stale.example/dav',
        remoteDir: 'StaleDir'
    })
    const driveAWithOtherWebdav = computeEndpointIdentity({
        providerType: 'google_drive',
        accountId: 'alice@example.com',
        clientId: 'client-1',
        includeUserFiles: false,
        username: 'another-webdav-user',
        serverUrl: 'https://other.example/dav',
        remoteDir: 'OtherDir'
    })
    const driveB = computeEndpointIdentity({
        providerType: 'google_drive',
        accountId: 'bob@example.com',
        clientId: 'client-1',
        includeUserFiles: false
    })
    const driveUnauth = computeEndpointIdentity({
        providerType: 'google_drive',
        accountId: '',
        clientId: 'client-1'
    })
    assert.equal(driveA, driveAWithOtherWebdav)
    assert.notEqual(driveA, driveB)
    assert.equal(isConfirmedEndpoint({ providerType: 'google_drive', confirmedEndpoint: driveUnauth }, driveUnauth), false)
    assert.equal(isConfirmedEndpoint({ providerType: 'google_drive', confirmedEndpoint: driveA }, driveB), false)
    assert.equal(isConfirmedEndpoint({ providerType: 'google_drive', confirmedEndpoint: driveA }, driveA), true)

    const fpA = computeCredentialFingerprint({ providerType: 'google_drive', accountId: 'alice@example.com', clientId: 'c1', accessToken: 'tok-a' })
    const fpB = computeCredentialFingerprint({ providerType: 'google_drive', accountId: 'bob@example.com', clientId: 'c1', accessToken: 'tok-b' })
    assert.notEqual(fpA, fpB)
})

test('Batch 1 Node: probeRemoteLibrary discovers explicit ll4 libraries and distinguishes missing ones', async () => {
    const emptyProbe = await probeRemoteLibrary({
        provider: { async readFile() { return { missing: true } } },
        storeFactory: () => ({ async list() { return [] }, async listLibraries() { return [] } })
    })
    assert.equal(emptyProbe.exists, false)

    const uidDoc = JSON.stringify({ format: 'linden-library-identity-v2', libraryId: 'lib-abc', libraryUid: 'uid_xyz', legacy: false })
    const ll4Pack = await encodePack({
        libraryId: 'lib-abc', lane: 'main', streamId: 's2', pubSeq: 1, height: 0, stateMap: new Map()
    })
    const explicitProbe = await probeRemoteLibrary({
        preferredLibraryId: 'lib-abc',
        provider: {
            async readFile(name) {
                return name.endsWith('/' + LIBRARY_IDENTITY_FILE) ? { content: uidDoc } : { missing: true }
            }
        },
        storeFactory: () => ({
            async list(lane) {
                return lane === 'main' ? [{ name: ll4Pack.fileName, sha256: ll4Pack.sha256, id: 'p3' }] : []
            },
            async listLibraries() {
                return [{ libraryId: 'lib-abc', libraryUid: 'uid_xyz', hasIdentityFile: true }]
            },
            async readLibraryIdentity() { return uidDoc }
        })
    })
    assert.equal(explicitProbe.exists, true)
    assert.equal(explicitProbe.hasIdentityFile, true)
    assert.equal(explicitProbe.libraryId, 'lib-abc')
    assert.equal(explicitProbe.libraryUid, 'uid_xyz')
    assert.equal(explicitProbe.packCount, 1)
})

test('Batch 2 Node: LLBK2 binary segmented backup encodes/decodes cleanly and rejects tampered segments', async () => {
    const bookKey = canonicalEntityKey(makeBookKey('b1'))
    const hlKey = canonicalEntityKey(makeHighlightKey('h1'))
    const bookState = editEntity(EMPTY_ENTITY, 'act_1', { presence: ['put', true], title: ['put', 'Book 1'] }).state
    const hlState = editEntity(EMPTY_ENTITY, 'act_1', { presence: ['put', true], bookRef: ['put', 'b1'], text: ['put', 'Hello'], note: ['put', 'World'] }).state
    const textBytes = new TextEncoder().encode('large text block payload')
    const textDigest = await sha256Hex(textBytes)

    const snapshot = {
        library: { libraryId: 'lib_1', libraryUid: 'uid_1', epoch: 2, endpointGeneration: 'ep_1' },
        entities: [
            { key: bookKey, tuple: JSON.parse(bookKey), lane: 'main', kind: 'book', epoch: 2, bookGen: 'b1', ...bookState, stateRev: 1, localEditRev: 1 },
            { key: hlKey, tuple: JSON.parse(hlKey), lane: 'main', kind: 'highlight', epoch: 2, bookGen: 'b1', ...hlState, stateRev: 1, localEditRev: 1 }
        ],
        dirty: [],
        pending: [],
        objects: [],
        blocks: [{ digest: textDigest, size: textBytes.byteLength, kind: 'text', bytes: textBytes, publishedScopes: ['should-strip'] }],
        events: []
    }
    const encoded = await encodeAuthoritySnapshot(snapshot)
    assert.equal(String.fromCharCode(...encoded.bytes.slice(0, 5)), 'LLBK2')
    const decoded = await decodeAuthoritySnapshot(encoded.bytes)
    assert.equal(decoded.library.libraryUid, 'uid_1')
    assert.equal(decoded.blocks.length, 1)
    assert.equal(Object.hasOwn(decoded.blocks[0], 'publishedScopes'), false)
    assert.deepEqual(decoded.blocks[0].bytes, textBytes)

    // Tamper 1 byte in footer / payload -> must reject
    const tampered = encoded.bytes.slice()
    tampered[encoded.bytes.byteLength - 5] ^= 0xff
    await assert.rejects(decodeAuthoritySnapshot(tampered), /digest check failed/)
})

test('Batches 1-2 Real IndexedDB Edge Suite: Bugs #1, #2, #3, #13 & Two-Phase Recovery / Completeness', async () => {
    assert.ok(browser, 'Chromium/Edge executable is required for real IndexedDB browser tests')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-test-'))

    // Multi-bucket simulated remote cloud in Node process
    const buckets = new Map()
    const getBucket = name => {
        if (!buckets.has(name)) {
            buckets.set(name, { rows: new Map(), identity: null, nextId: 1, failGets: new Set(), stats: { assetReads: 0 } })
        }
        return buckets.get(name)
    }

    const handleRequest = async (req, res, originTag) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        const path = u.pathname
        if (path === '/result' && req.method === 'POST') {
            let body = ''
            for await (const chunk of req) body += chunk
            res.end('OK')
            finishTest(body)
            return
        }
        if (path.startsWith('/__cloud/')) {
            const parts = path.split('/').filter(Boolean)
            // /__cloud/<bucket>/<op>
            const bucketName = decodeURIComponent(parts[1] || 'default')
            const op = parts[2] || ''
            const b = getBucket(bucketName)
            res.setHeader('Access-Control-Allow-Origin', '*')
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
            res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
            if (req.method === 'OPTIONS') { res.writeHead(204).end(); return }

            if (op === 'list') {
                const lane = u.searchParams.get('lane')
                const lib = u.searchParams.get('libraryId')
                const list = [...b.rows.values()]
                    .filter(r => (!lane || r.lane === lane) && (!lib || r.name.includes(`ll4-${lib}-`) || r.lane === 'assets'))
                    .map(r => ({ id: r.id, name: r.name, sha256: r.sha256, size: r.bytes.byteLength, modifiedAt: r.modifiedAt }))
                res.setHeader('Content-Type', 'application/json')
                res.end(JSON.stringify(list))
                return
            }
            if (op === 'get') {
                const lane = u.searchParams.get('lane')
                const id = u.searchParams.get('id')
                const name = u.searchParams.get('name')
                if (name && b.failGets.has(name)) {
                    res.writeHead(404).end()
                    return
                }
                const row = id ? b.rows.get(id) : [...b.rows.values()].find(r => r.lane === lane && r.name === name)
                if (!row || (lane && row.lane !== lane)) {
                    res.writeHead(404).end()
                    return
                }
                if (lane === 'assets') b.stats.assetReads++
                res.setHeader('Content-Type', 'application/octet-stream')
                res.end(Buffer.from(row.bytes))
                return
            }
            if (op === 'put') {
                const lane = u.searchParams.get('lane')
                const name = u.searchParams.get('name')
                const id = u.searchParams.get('id') || `phy_${bucketName}_${b.nextId++}`
                const sha = u.searchParams.get('sha256') || null
                const chunks = []
                for await (const ch of req) chunks.push(ch)
                const bytes = new Uint8Array(Buffer.concat(chunks))
                b.rows.set(id, { id, lane, name, sha256: sha, bytes, modifiedAt: Date.now() })
                res.setHeader('Content-Type', 'application/json')
                res.end(JSON.stringify({ id, name, size: bytes.byteLength }))
                return
            }
            if (op === 'remove') {
                const id = u.searchParams.get('id')
                const name = u.searchParams.get('name')
                const row = id ? b.rows.get(id) : null
                if (!row || (name && row.name !== name)) { res.writeHead(404).end(); return }
                b.rows.delete(id)
                res.setHeader('Content-Type', 'application/json')
                res.end(JSON.stringify({ deleted: true }))
                return
            }
            if (op === 'identity') {
                if (req.method === 'GET') {
                    if (!b.identity) { res.writeHead(404).end(); return }
                    res.setHeader('Content-Type', 'application/json')
                    res.end(JSON.stringify(b.identity))
                    return
                }
                if (req.method === 'PUT' || req.method === 'POST') {
                    let body = ''
                    for await (const ch of req) body += ch
                    b.identity = JSON.parse(body)
                    res.setHeader('Content-Type', 'application/json')
                    res.end(JSON.stringify(b.identity))
                    return
                }
            }
            if (op === 'control') {
                let body = ''
                for await (const ch of req) body += ch
                const cmd = JSON.parse(body || '{}')
                if (cmd.action === 'failGet') b.failGets.add(cmd.name)
                if (cmd.action === 'allowGet') b.failGets.delete(cmd.name)
                if (cmd.action === 'corruptPack') {
                    for (const [id, r] of b.rows.entries()) {
                        if (r.name === cmd.name) r.bytes = new Uint8Array([1, 2, 3, 4])
                    }
                }
                if (cmd.action === 'clear') {
                    b.rows.clear(); b.identity = null; b.failGets.clear(); b.nextId = 1
                }
                res.setHeader('Content-Type', 'application/json')
                res.end(JSON.stringify({ ok: true, rowCount: b.rows.size, identity: b.identity }))
                return
            }
            res.writeHead(404).end()
            return
        }

        if (path === '/peer.html') {
            res.setHeader('Content-Type', 'text/html')
            res.end(peerHtml)
            return
        }
        if (path === '/' || path === '/index.html') {
            res.setHeader('Content-Type', 'text/html')
            res.end(mainHtml)
            return
        }
        if (/^\/(?:js|foliate-js-main)\/[a-z0-9_./-]+\.js$/i.test(path)) {
            try {
                res.setHeader('Content-Type', 'text/javascript')
                res.end(await readFile(new URL('..' + path, import.meta.url)))
            } catch {
                res.writeHead(404).end()
            }
            return
        }
        res.writeHead(404).end()
    }

    let finishTest
    const testResult = new Promise(resolve => { finishTest = resolve })
    const serverA = createServer((req, res) => handleRequest(req, res, 'A'))
    const serverB = createServer((req, res) => handleRequest(req, res, 'B'))

    await new Promise((resolve, reject) => { serverA.once('error', reject); serverA.listen(0, '127.0.0.1', resolve) })
    await new Promise((resolve, reject) => { serverB.once('error', reject); serverB.listen(0, '127.0.0.1', resolve) })
    const portA = serverA.address().port
    const portB = serverB.address().port
    const cloudBase = `http://127.0.0.1:${portA}/__cloud`

    const deviceHelperJs = String.raw`
        import * as db from '/js/db.js'
        import { acquireSyncLock } from '/js/sync-v3/locks.js'
        import { SyncV3Engine } from '/js/sync-v3/engine.js'
        import { decodeAuthoritySnapshot, encodeAuthoritySnapshot } from '/js/sync-v3/migration.js'
        import { computeEndpointIdentity, computeCredentialFingerprint, probeRemoteLibrary, writeRemoteLibraryIdentity } from '/js/sync-v3/endpoint.js'
        import { VERIFIED_DELETE } from '/js/sync-v3/transport.js'
        import { prepareBookAsset } from '/js/sync-v3/assets.js'
        import { encodePack, sha256Hex } from '/js/sync-v3/codec.js'
        import { selectMatchingProgress } from '/js/sync-v3/domain.js'
        import { processSnapshotCleanupQueue } from '/js/sync-v3/local-state.js'
        import * as syncEngine from '/js/syncEngine.js'

        const CLOUD_BASE = ${JSON.stringify(cloudBase)};

        export function makeHttpStore(bucketName, libraryId = 'linden') {
            let nextSeq = 0
            return {
                libraryId,
                deletePolicy: VERIFIED_DELETE,
                async readLibraryIdentity() {
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/identity')
                    return r.ok ? await r.json() : null
                },
                async writeLibraryIdentity(doc) {
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/identity', {
                        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(doc)
                    })
                    return r.json()
                },
                async list(lane) {
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/list?lane=' + encodeURIComponent(lane) + '&libraryId=' + encodeURIComponent(libraryId))
                    return await r.json()
                },
                async reserve(lane, name) {
                    return 'res_' + bucketName + '_' + (++nextSeq) + '_' + Date.now()
                },
                async get(lane, ref) {
                    const qs = new URLSearchParams({ lane })
                    if (ref.id) qs.set('id', ref.id)
                    if (ref.name) qs.set('name', ref.name)
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/get?' + qs.toString())
                    if (!r.ok) return null
                    return new Uint8Array(await r.arrayBuffer())
                },
                async put(lane, name, bytes, { id } = {}) {
                    const sha = await sha256Hex(bytes)
                    const qs = new URLSearchParams({ lane, name, sha256: sha })
                    if (id) qs.set('id', id)
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/put?' + qs.toString(), {
                        method: 'PUT', body: bytes
                    })
                    if (!r.ok) throw new Error('put failed')
                    return await r.json()
                },
                async remove(lane, ref) {
                    const qs = new URLSearchParams({ name: ref.name, id: ref.id })
                    const r = await fetch(CLOUD_BASE + '/' + bucketName + '/remove?' + qs.toString(), { method: 'DELETE' })
                    return r.ok
                }
            }
        }

        export async function resetAllStores() {
            const database = await db.openDB()
            const names = [...database.objectStoreNames]
            await new Promise((resolve, reject) => {
                const tx = database.transaction(names, 'readwrite')
                for (const n of names) tx.objectStore(n).clear()
                tx.oncomplete = resolve
                tx.onerror = () => reject(tx.error)
            })
            syncEngine.resetActiveV3SyncEngine('test_reset')
        }

        export { db, acquireSyncLock, SyncV3Engine,
            decodeAuthoritySnapshot, encodeAuthoritySnapshot,
            computeEndpointIdentity, computeCredentialFingerprint, probeRemoteLibrary, writeRemoteLibraryIdentity,
            prepareBookAsset, encodePack, sha256Hex, selectMatchingProgress, processSnapshotCleanupQueue, syncEngine }
    `

    const peerHtml = `<!doctype html><meta charset="utf-8"><script type="module">
        ${deviceHelperJs}
        let store = null
        let engine = null
        async function runOp(op, args) {
            if (op === 'reset') {
                await resetAllStores()
                store = makeHttpStore(args.bucket || 'bucket1', args.libraryId || 'linden')
                engine = new SyncV3Engine({
                    repo: db.getSyncRepository(),
                    store,
                    projectionStores: db.V3_PROJECTION_STORES,
                    projectionWriter: db.applyV3ProjectionsInTx
                })
                await db.getSyncRepository().ensureMeta({ libraryId: args.libraryId || 'linden', epoch: args.epoch || 1, endpointGeneration: args.endpoint || 'ep_b' })
                if (args.actorMode) await db.getSyncRepository().setActorMode(args.actorMode)
                return { ok: true }
            }
            if (op === 'bindBucket') {
                const meta = await db.getSyncRepository().ensureMeta()
                store = makeHttpStore(args.bucket, meta.libraryId)
                engine = new SyncV3Engine({
                    repo: db.getSyncRepository(), store,
                    projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
                })
                return { ok: true }
            }
            if (op === 'sync') return await engine.sync(args || {})
            if (op === 'saveBook') { await db.saveBook(args.book); return { ok: true } }
            if (op === 'hideBookLocally') { await db.hideBookLocally(args.id); return { ok: true } }
            if (op === 'deleteBook') { await db.deleteBook(args.id, args.options || {}); return { ok: true } }
            if (op === 'saveHighlight') { await db.saveHighlight(args.hl); return { ok: true } }
            if (op === 'saveBookFile') {
                const database = await db.openDB()
                await new Promise((resolve, reject) => {
                    const tx = database.transaction(['books', 'book_files'], 'readwrite')
                    const bStore = tx.objectStore('books')
                    const r = bStore.get(args.book.id)
                    r.onsuccess = () => {
                        if (r.result) {
                            bStore.put({ ...r.result, hasLocalFile: true, isCloudOnly: false, nativeSnapshotPath: args.book.nativeSnapshotPath || null })
                        }
                    }
                    tx.objectStore('book_files').put({ id: args.book.id, nativeSnapshotPath: args.book.nativeSnapshotPath || null, blob: new Blob(['x']) })
                    tx.oncomplete = resolve
                    tx.onerror = () => reject(tx.error)
                })
                return { ok: true }
            }
            if (op === 'getBook') return await db.getBook(args.id)
            if (op === 'getBooks') return await db.getAllBooks()
            if (op === 'getHighlights') return await db.getAllHighlights()
            if (op === 'getBookmarks') return await db.getAllBookmarks()
            if (op === 'getLists') return await db.getAllCustomLists()
            if (op === 'getPdfDrawing') return await db.getPdfPageDrawing(args.bookId, args.pageIndex, args.versionMeta || {})
            if (op === 'getChapterTranslation') return await db.getChapterTranslation(args.bookId, args.chapterKey)
            if (op === 'getCleanupQueue') {
                const database = await db.openDB()
                const rows = await new Promise((resolve, reject) => {
                    const r = database.transaction(['sync_cleanup_queue'], 'readonly').objectStore('sync_cleanup_queue').getAll()
                    r.onsuccess = () => resolve(r.result || [])
                    r.onerror = () => reject(r.error)
                })
                const hasFile = await new Promise((resolve, reject) => {
                    const r = database.transaction(['book_files'], 'readonly').objectStore('book_files').get(args.bookId)
                    r.onsuccess = () => resolve(Boolean(r.result))
                    r.onerror = () => reject(r.error)
                })
                const reclaimed = []
                await processSnapshotCleanupQueue(database, async (_db, p) => { reclaimed.push(p); return true })
                return { rows, hasFile, reclaimed }
            }
            if (op === 'projectAll') {
                await db.getSyncRepository().projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx)
                return { ok: true }
            }
            if (op === 'getMeta') return await db.getSyncRepository().ensureMeta()
            if (op === 'getOrphans') {
                const database = await db.openDB()
                return await new Promise((resolve, reject) => {
                    const tx = database.transaction(['sync_orphan_items'], 'readonly')
                    const r = tx.objectStore('sync_orphan_items').getAll()
                    r.onsuccess = () => resolve(r.result || [])
                    r.onerror = () => reject(r.error)
                })
            }
            throw new Error('Unknown peer op: ' + op)
        }
        window.addEventListener('message', async ev => {
            const { id, op, args } = ev.data || {}
            if (!id) return
            try {
                const result = await runOp(op, args)
                ev.source.postMessage({ id, ok: true, result }, '*')
            } catch (err) {
                ev.source.postMessage({
                    id, ok: false, error: err?.message || String(err), name: err?.name,
                    remoteEpoch: err?.remoteEpoch, currentEpoch: err?.currentEpoch
                }, '*')
            }
        })
        window.parent.postMessage({ peerReady: true }, '*')
    </script>`

    const mainHtml = `<!doctype html><meta charset="utf-8"><script type="module">
        ${deviceHelperJs}

        function check(cond, msg) { if (!cond) throw new Error(msg) }
        async function cloudCtrl(bucket, body) {
            await fetch(CLOUD_BASE + '/' + bucket + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
        }

        const iframe = document.createElement('iframe')
        iframe.src = 'http://127.0.0.1:${portB}/peer.html'
        document.body.appendChild(iframe)
        await new Promise(resolve => {
            const onMsg = ev => { if (ev.data?.peerReady) { window.removeEventListener('message', onMsg); resolve() } }
            window.addEventListener('message', onMsg)
        })

        let rpcSeq = 0
        const pendingRpc = new Map()
        window.addEventListener('message', ev => {
            const d = ev.data || {}
            if (d.id && pendingRpc.has(d.id)) {
                const { resolve, reject } = pendingRpc.get(d.id)
                pendingRpc.delete(d.id)
                if (d.ok) resolve(d.result)
                else {
                    const err = new Error(d.error)
                    err.name = d.name || 'Error'
                    if (d.remoteEpoch !== undefined) err.remoteEpoch = d.remoteEpoch
                    if (d.currentEpoch !== undefined) err.currentEpoch = d.currentEpoch
                    reject(err)
                }
            }
        })
        function peer(op, args = {}) {
            const id = ++rpcSeq
            return new Promise((resolve, reject) => {
                pendingRpc.set(id, { resolve, reject })
                iframe.contentWindow.postMessage({ id, op, args }, '*')
            })
        }

        async function setupDeviceA(bucket, libraryId = 'linden', epoch = 1, endpoint = 'ep_a') {
            await resetAllStores()
            const store = makeHttpStore(bucket, libraryId)
            const repo = db.getSyncRepository()
            await repo.ensureMeta({ libraryId, epoch, endpointGeneration: endpoint })
            const engine = new SyncV3Engine({
                repo, store,
                projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            return { store, repo, engine }
        }

        try {
            // === TEST 1: Bug #1 Local hide vs Global delete ===
            await cloudCtrl('b1_hide', { action: 'clear' })
            const devA1 = await setupDeviceA('b1_hide', 'linden', 1, 'ep_hide_a')
            await peer('reset', { bucket: 'b1_hide', libraryId: 'linden', epoch: 1, endpoint: 'ep_hide_b' })
            await db.saveBook({ id: 'book-hide-1', title: 'Shared Book', format: 'epub', updatedAt: 1000 })
            await db.saveBook({ id: 'book-keep-1', title: 'Kept Book', format: 'epub', updatedAt: 1000 })
            check((await devA1.engine.sync()).complete === true, 'Device A initial sync complete')
            check((await peer('sync')).complete === true, 'Device B initial sync complete')
            check((await peer('getBooks')).length === 2, 'Device B received both books')

            // Device B hides book-hide-1 locally -> persists across rebuild & does NOT delete from Device A!
            await peer('hideBookLocally', { id: 'book-hide-1' })
            check((await peer('getBooks')).map(b => b.id).join(',') === 'book-keep-1', 'Hidden book excluded on B')
            await peer('projectAll')
            check((await peer('getBooks')).map(b => b.id).join(',') === 'book-keep-1', 'Hidden book stays excluded after full projectAll on B')
            await peer('sync')
            await devA1.engine.sync()
            check((await db.getAllBooks()).map(b => b.id).sort().join(',') === 'book-hide-1,book-keep-1', 'Device A must NOT lose locally hidden book')

            // Re-save un-hides locally on Device B; sync before Device A observes & globally deletes
            await peer('saveBook', { book: { id: 'book-hide-1', title: 'Shared Book', format: 'epub', updatedAt: 1001 } })
            check((await peer('getBooks')).length === 2, 'Re-saving book un-hides it on B')
            await peer('sync')
            await devA1.engine.sync()

            // Global delete on Device A propagates deletion to Device B
            await db.deleteBook('book-hide-1', { broadcastDelete: true })
            await devA1.engine.sync()
            await peer('sync')
            check((await peer('getBooks')).map(b => b.id).join(',') === 'book-keep-1', 'Global delete propagates to B')

            // === TEST 1b: Bug #2 OAuth account isolation in getV3SyncEngine & Bug #13 test-connection non-mutation ===
            await cloudCtrl('b2_oauth_a', { action: 'clear' })
            await cloudCtrl('b2_oauth_b', { action: 'clear' })
            const mockProviderA = {
                accountId: 'alice@example.com',
                clientId: 'cli-1',
                accessToken: 'tok-a',
                async readFile() { return { missing: true } },
                async writeFile() { return { ok: true } },
                async listFiles() { return [] }
            }
            const mockProviderB = {
                ...mockProviderA,
                accountId: 'bob@example.com',
                accessToken: 'tok-b'
            }
            const cfgA = { providerType: 'google_drive', accountId: 'alice@example.com', clientId: 'cli-1', username: 'stale-webdav', serverUrl: 'https://stale.example/dav' }
            const cfgB = { providerType: 'google_drive', accountId: 'bob@example.com', clientId: 'cli-1', username: 'stale-webdav', serverUrl: 'https://stale.example/dav' }
            check(syncEngine.syncEndpointIdentity(cfgA) !== syncEngine.syncEndpointIdentity(cfgB), 'OAuth endpoint identity changes across accounts')
            check(computeCredentialFingerprint(cfgA, mockProviderA) !== computeCredentialFingerprint(cfgB, mockProviderB), 'Credential fingerprint changes across accounts')
            // Failed connection test / probe does NOT alter saved config or active endpoint
            const metaBeforeTest = await db.getSyncRepository().ensureMeta()
            const badProbe = await probeRemoteLibrary({
                provider: { async readFile() { return { missing: true } } },
                storeFactory: () => ({ async list() { return [] } })
            })
            check(badProbe.exists === false, 'Empty probe reports exists=false cleanly')
            const metaAfterTest = await db.getSyncRepository().ensureMeta()
            check(metaAfterTest.endpointGeneration === metaBeforeTest.endpointGeneration, 'Connection probe must not alter active endpointGeneration')

            // === TEST 2: Bug #3 Cross-library foreign_merge between two ll4 clouds ===
            await cloudCtrl('b3_c1', { action: 'clear' })
            await cloudCtrl('b3_c2', { action: 'clear' })
            // Seed book on Cloud 2
            await peer('reset', { bucket: 'b3_c2', libraryId: 'lib_c2', endpoint: 'ep_seed_c2' })
            await peer('saveBook', { book: { id: 'legacy-c2-book', title: 'Cloud2 Book', format: 'epub', updatedAt: 100 } })
            await peer('sync')

            // Device A on Cloud 1 syncs lib_c1, adds offline book, then switches to Cloud 2 (foreign_merge into lib_c2)
            const devA3 = await setupDeviceA('b3_c1', 'lib_c1', 1, 'ep_c1')
            await writeRemoteLibraryIdentity({ store: devA3.store, doc: { libraryId: 'lib_c1', libraryUid: 'uid_cloud1' } })
            await db.saveBook({ id: 'c1-book', title: 'Cloud1 Book', format: 'epub', updatedAt: 200 })
            await devA3.engine.sync()

            const store2 = makeHttpStore('b3_c2', 'lib_c2')
            const probed2 = await probeRemoteLibrary({ store: store2, storeFactory: () => store2, preferredLibraryId: 'lib_c2' })
            check(probed2.exists && probed2.libraryId === 'lib_c2', 'Probed Cloud 2 library')
            await db.saveBook({ id: 'a-local-unsynced', title: 'Local Re-mint Book', format: 'epub', updatedAt: 300 })
            const sw = await devA3.repo.switchEndpoint('ep_c2', {
                mode: 'foreign_merge',
                targetLibraryId: probed2.libraryId,
                targetLibraryUid: 'uid_cloud2'
            })
            check(sw.switched && sw.bootstrappedEntities >= 1, 'foreign_merge re-minted live entities cleanly')
            const eng2 = new SyncV3Engine({ repo: devA3.repo, store: store2, projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            await eng2.sync({ force: true })
            const mergedBooks = (await db.getAllBooks()).map(b => b.id).sort()
            check(mergedBooks.includes('legacy-c2-book') && mergedBooks.includes('a-local-unsynced'),
                'foreign_merge must keep Cloud 2 book AND Device A book, got: ' + mergedBooks.join(','))

            // === TEST 3: Batch 2 Completeness (1,025 dirty entities & corrupt pack & >100 MiB book block exclusion) ===
            await cloudCtrl('b2_complete', { action: 'clear' })
            const devA2 = await setupDeviceA('b2_complete', 'lib_b2', 1, 'ep_b2')
            await devA2.repo.setSyncOptions({ selectiveSync: { trans: true, ink: true } })

            // Write 1,025 dirty books in one batch
            for (let i = 0; i < 1025; i++) {
                await db.saveBook({ id: 'bulk-b-' + String(i).padStart(4, '0'), title: 'B' + i, format: 'epub', updatedAt: 5000 + i })
            }
            const firstPass = await devA2.engine.sync()
            check(firstPass.status === 'partial' && firstPass.complete === false && firstPass.remainingDirty === 1,
                '1025 dirty entities must return complete=false, remainingDirty=1; got ' + JSON.stringify(firstPass))
            const secondPass = await devA2.engine.sync()
            check(secondPass.status === 'complete' && secondPass.complete === true && secondPass.remainingDirty === 0,
                'Second pass must finish 1025th item with complete=true; got ' + JSON.stringify(secondPass))

            // Corrupt pack on cloud in a clean bucket -> sync reports corrupt and complete: false
            await cloudCtrl('b2_corrupt', { action: 'clear' })
            const devA2CorruptWriter = await setupDeviceA('b2_corrupt', 'lib_cor', 1, 'ep_cor_w')
            await db.saveBook({ id: 'corrupt-b1', title: 'Corrupt Target', format: 'epub', updatedAt: 5000 })
            await devA2CorruptWriter.engine.sync()
            const corList = await (await fetch(CLOUD_BASE + '/b2_corrupt/list?lane=main&libraryId=lib_cor')).json()
            await cloudCtrl('b2_corrupt', { action: 'corruptPack', name: corList[0].name })
            await resetAllStores()
            const devA2Verify = await setupDeviceA('b2_corrupt', 'lib_cor', 1, 'ep_cor_r')
            const corruptRes = await devA2Verify.engine.sync()
            check(corruptRes.status === 'partial' && corruptRes.complete === false && corruptRes.corrupt.length >= 1,
                'Corrupt pack must return status=partial, complete=false; got ' + JSON.stringify(corruptRes))
            await resetAllStores()
            const devA2Restore = await setupDeviceA('b2_complete', 'lib_b2', 1, 'ep_b2_r')
            await db.saveBook({ id: 'bulk-b-0000', title: 'B0', format: 'epub', updatedAt: 6000 })

            // Test >100 MiB book blocks excluded from snapshotAuthority
            const bigPrepared = {
                manifest: { size: 108 * 1024 * 1024, type: 'application/epub+zip', chunks: [] },
                blocks: Array.from({ length: 27 }, (_, idx) => ({
                    digest: String(idx).padStart(64, 'a'),
                    size: 4 * 1024 * 1024,
                    kind: 'book',
                    bytes: new Uint8Array(1024) // representative size in block table; verify kind==='book' exclusion
                }))
            }
            await db.setSyncBookAsset('bulk-b-0000', bigPrepared.manifest, bigPrepared.blocks)
            const snapDefault = await devA2.repo.snapshotAuthority()
            check(!snapDefault.blocks.some(b => b.kind === 'book'), 'snapshotAuthority() must exclude kind=book blocks by default')

            // === TEST 4: ll4 Concurrent Offline Deletes/Edits + Add-Wins Convergence + Manual .llbackup Restore ===
            await cloudCtrl('b2_recover', { action: 'clear' })
            const devA4 = await setupDeviceA('b2_recover', 'lib_rec', 1, 'ep_rec_a')
            await peer('reset', { bucket: 'b2_recover', libraryId: 'lib_rec', endpoint: 'ep_rec_b' })
            await db.saveBook({ id: 'shared-1', title: 'Shared v1', format: 'epub', updatedAt: 100 })
            await db.saveBook({ id: 'retired-by-a', title: 'Retired By A', format: 'epub', updatedAt: 100 })
            await db.saveBook({ id: 'retired-untouched', title: 'Retired Untouched', format: 'epub', updatedAt: 100 })
            await db.saveBook({ id: 'retired-rating-only', title: 'Retired Rating Only', format: 'epub', updatedAt: 100 })
            await devA4.engine.sync()
            await peer('sync')
            // Manual backup BEFORE deletes for restoreAuthority test
            const snapPreDelete = await devA4.repo.snapshotAuthority()
            const binPreDelete = await encodeAuthoritySnapshot(snapPreDelete)

            // Device A deletes retired books and adds a new book
            await db.deleteBook('retired-by-a', { broadcastDelete: true })
            await db.deleteBook('retired-untouched', { broadcastDelete: true })
            await db.deleteBook('retired-rating-only', { broadcastDelete: true })
            await db.saveBook({ id: 'added-on-a', title: 'Added On A', format: 'epub', updatedAt: 200 })
            await devA4.engine.sync()

            // Offline peer creates offline book, note, updates rating on retired book, and re-saves retired-by-a
            await peer('saveBook', { book: { id: 'b-offline-new', title: 'Offline New', format: 'epub', updatedAt: 400 } })
            await peer('saveBook', { book: { id: 'shared-1', title: 'Shared Offline Edit', format: 'epub', updatedAt: 400 } })
            await peer('saveHighlight', { hl: { id: 'hl-offline', bookId: 'shared-1', text: 'q', note: 'offline note', updatedAt: 400 } })
            await peer('saveBook', { book: { id: 'retired-rating-only', rating: 5 } })
            await peer('saveBook', { book: { id: 'retired-by-a', title: 'Edited While Retired', format: 'epub', updatedAt: 400 } })
            await peer('sync')

            const bBookRows = await peer('getBooks')
            const bBooks = bBookRows.map(b => b.id).sort()
            const revivedRow = bBookRows.find(b => b.id === 'retired-by-a')
            check(bBooks.includes('b-offline-new') && bBooks.includes('added-on-a') &&
                bBooks.includes('retired-by-a') && revivedRow?.title === 'Edited While Retired' &&
                !bBooks.includes('retired-untouched') && !bBooks.includes('retired-rating-only'),
                'Converged books must keep Add-Wins and prevent reviving non-presence/untouched retired books: ' + bBooks.join(','))
            check((await peer('getHighlights')).some(h => h.id === 'hl-offline'), 'Offline highlight survived sync')

            await devA4.engine.sync({ force: true })
            check((await db.getAllBooks()).some(b => b.id === 'b-offline-new'), 'Device A received peer offline book')
            check(!(await db.getAllBooks()).some(b => b.id === 'retired-untouched' || b.id === 'retired-rating-only'),
                'Device A must not revive untouched or rating-only retired books')

            // Explicit user .llbackup restore mints fresh library identity and brings back backed-up live books
            const prevLibId = (await devA4.repo.ensureMeta()).libraryId
            const decodedBackup = await decodeAuthoritySnapshot(binPreDelete.bytes)
            await devA4.repo.restoreAuthority(decodedBackup, {
                projectionStores: db.V3_PROJECTION_STORES,
                projectionWriter: db.applyV3ProjectionsInTx
            })
            check((await devA4.repo.ensureMeta()).libraryId !== prevLibId, 'restoreAuthority must assign a fresh libraryId')
            check((await db.getAllBooks()).some(b => b.id === 'retired-untouched'), 'Explicit .llbackup restore brings back backed-up live books')

            // === TEST 5: Batch 3b Bugs #5, #6, #7, #8, #9 ===
            await cloudCtrl('b3b_test', { action: 'clear' })
            const devA5 = await setupDeviceA('b3b_test', 'lib_3b', 1, 'ep_3b_a')
            await peer('reset', { bucket: 'b3b_test', libraryId: 'lib_3b', epoch: 1, endpoint: 'ep_3b_b' })

            // Bug #5: Delete convergence for highlight, bookmark, custom_list + book cleanup queue
            await db.saveBook({ id: 'b5-book', title: 'Delete Target', format: 'epub', updatedAt: 100 })
            await db.saveHighlight({ id: 'h5', bookId: 'b5-book', text: 'q', note: 'n', updatedAt: 100 })
            await db.saveBookmark({ id: 'bm5', bookId: 'b5-book', cfi: 'epubcfi(/6/2)', label: 'B1', createdAt: 100 })
            await db.saveCustomList({ id: 'list5', name: 'My List', description: 'desc', bookIds: ['b5-book'], createdAt: 100 })
            await devA5.engine.sync()
            await peer('sync')
            // Simulate Device B also holding a nativeSnapshotPath file on b5-book
            await peer('saveBookFile', { book: { id: 'b5-book', title: 'Delete Target', format: 'epub', nativeSnapshotPath: '/snap/b5.pdf', updatedAt: 100 } })
            check((await peer('getHighlights')).length === 1 && (await peer('getBookmarks')).length === 1 && (await peer('getLists')).length === 1,
                'Device B initially has h5, bm5, list5')

            await db.deleteHighlight('h5')
            await db.deleteBookmark('bm5')
            await db.deleteCustomList('list5')
            await devA5.engine.sync()
            await peer('sync')
            check((await peer('getHighlights')).length === 0 && (await peer('getBookmarks')).length === 0 && (await peer('getLists')).length === 0,
                'Bug #5: Incremental delete must remove highlight, bookmark, and custom_list without pruneMissing')

            await db.deleteBook('b5-book', true)
            await devA5.engine.sync()
            await peer('sync')
            const cleanupInfo = await peer('getCleanupQueue', { bookId: 'b5-book' })
            check(!cleanupInfo.hasFile && cleanupInfo.reclaimed.includes('/snap/b5.pdf'),
                'Bug #5: Remote book delete cleans book_files and queues/reclaims nativeSnapshotPath')

            // Bug #6: Multi-version reading progress isolation
            await db.saveBook({ id: 'b6-book', title: 'Multi Edition', format: 'pdf', documentHash: 'dh_v1', blobRevision: 'rev_1', updatedAt: 200 })
            await db.updateBookProgress('b6-book', { page: 70, fraction: 0.7, documentHash: 'dh_v1', blobRevision: 'rev_1', updatedAt: 2000 })
            await db.updateBookProgress('b6-book', { page: 25, fraction: 0.25, documentHash: 'dh_v2', blobRevision: 'rev_2', updatedAt: 1500 })
            await devA5.engine.sync()
            await peer('sync')
            const b6Peer = await peer('getBook', { id: 'b6-book' })
            check(selectMatchingProgress(b6Peer.progressEntries, { documentHash: 'dh_v1' })?.fraction === 0.7 &&
                selectMatchingProgress(b6Peer.progressEntries, { documentHash: 'dh_v2' })?.fraction === 0.25,
                'Bug #6: Both edition progress entries preserved independently across sync')

            // Bug #7: Cross-device PDF ink uses documentHash identity even when local blobRevision differs
            await db.saveBook({ id: 'b7-pdf', title: 'Shared PDF', format: 'pdf', documentHash: 'dh_shared_pdf', blobRevision: 'rev_devA', updatedAt: 300 })
            await db.appendPdfDrawingStroke('b7-pdf', 0, { id: 'stk-a1', tool: 'pen', points: [[10, 10], [20, 20]] }, {
                documentHash: 'dh_shared_pdf', blobRevision: 'rev_devA'
            })
            await devA5.engine.sync()
            await peer('sync')
            const b7Drawing = await peer('getPdfDrawing', { bookId: 'b7-pdf', pageIndex: 0, versionMeta: { documentHash: 'dh_shared_pdf', blobRevision: 'rev_devB' } })
            check(b7Drawing && b7Drawing.documentHash === 'dh_shared_pdf' && b7Drawing.strokes?.length === 1,
                'Bug #7: Device B finds PDF ink via shared documentHash even with distinct blobRevision')

            // Bug #8: Chapter translation projection (variant id vs chapter id) + delete convergence
            await db.saveBook({ id: 'b8-book', title: 'Trans Book', format: 'epub', updatedAt: 400 })
            await db.saveChapterTranslation({
                id: 'b8-book::ch1',
                bookId: 'b8-book',
                chapterKey: 'ch1',
                variantKey: 'var_zh_1',
                totalParagraphs: 1,
                updatedAt: 500,
                paragraphs: [{ id: 'p1', translation: '你好世界', sourceText: 'Hello world', status: 'completed', updatedAt: 500 }]
            })
            await devA5.engine.sync()
            await peer('sync')
            const ctPeer = await peer('getChapterTranslation', { bookId: 'b8-book', chapterKey: 'ch1' })
            check(ctPeer && ctPeer.id === 'b8-book::ch1' && ctPeer.paragraphs?.[0]?.translation === '你好世界',
                'Bug #8: Chapter translation projects under canonical bookId::chapterKey')
            await db.deleteChapterTranslation('b8-book', 'ch1')
            await devA5.engine.sync()
            await peer('sync')
            check((await peer('getChapterTranslation', { bookId: 'b8-book', chapterKey: 'ch1' })) === null,
                'Bug #8: Chapter translation delete converges without pruneMissing')

            // Bug #9: Cloud book availability accuracy (catalog_only vs cloud_ready)
            await db.saveBook({ id: 'b9-catalog', title: 'Catalog Only', format: 'epub', updatedAt: 600 })
            await db.saveBook({ id: 'b9-ready', title: 'Cloud Ready', format: 'epub', updatedAt: 600 })
            const b9Bytes = new TextEncoder().encode('hello epub bytes for b9')
            const prep9 = await prepareBookAsset(new Blob([b9Bytes], { type: 'application/epub+zip' }))
            await db.setSyncBookAsset('b9-ready', prep9.manifest, prep9.blocks)
            await devA5.engine.sync()
            await peer('sync')
            const b9Cat = await peer('getBook', { id: 'b9-catalog' })
            const b9Rdy = await peer('getBook', { id: 'b9-ready' })
            check(b9Cat?.availabilityState === 'catalog_only' && b9Cat?.isCloudOnly === true,
                'Bug #9: Metadata-only book must report availabilityState=catalog_only')
            check(b9Rdy?.availabilityState === 'cloud_ready' && b9Rdy?.isCloudOnly === true,
                'Bug #9: Book with uploaded syncAsset must report availabilityState=cloud_ready')

            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child
    let timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            `http://127.0.0.1:${portA}/`
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finishTest('Chromium error: ' + e.message))
        child.once('exit', code => finishTest('Chromium exited early: ' + code))
        timeout = setTimeout(() => finishTest('Browser audit suite timed out after 90s'), 90000)
        const verdict = await testResult
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        serverA.closeAllConnections()
        serverB.closeAllConnections()
        serverA.close()
        serverB.close()
        if (child?.pid && child.exitCode === null) {
            await new Promise(resolve => {
                child.once('exit', resolve)
                child.kill()
            })
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})


test('Batch 3a Node: indexValidatedFields rejects all 4 malformed state classes & projectEntityMap aggregates O(N) lists cleanly', () => {
    // 1. Unsorted V
    assert.throws(
        () => indexValidatedFields({ V: [['z_act', 1], ['a_act', 1]], P: [] }),
        err => err instanceof KernelValidationError && /sorted by actor/.test(err.message)
    )
    // 2. Dot exceeding V
    assert.throws(
        () => indexValidatedFields({ V: [['a_act', 1]], P: [['a_act', 2, 'note', '"hi"']] }),
        err => err instanceof KernelValidationError && /exceeds V/.test(err.message)
    )
    // 3. Non-canonical JSON in P
    assert.throws(
        () => indexValidatedFields({ V: [['a_act', 1]], P: [['a_act', 1, 'anchor', '{"b":2,"a":1}']] }),
        err => err instanceof KernelValidationError && /Non-canonical JSON/.test(err.message)
    )
    // 4. Duplicate dot in P
    assert.throws(
        () => indexValidatedFields({
            V: [['a_act', 2]],
            P: [['a_act', 1, 'note', '"a"'], ['a_act', 1, 'note', '"b"']]
        }),
        err => err instanceof KernelValidationError && /Duplicate dot/.test(err.message)
    )

    // O(N) list membership parity across multi-book / multi-list fixture
    const stateMap = new Map()
    for (let i = 0; i < 40; i++) {
        const bk = canonicalEntityKey(makeBookKey(`bk-${i}`))
        stateMap.set(bk, editEntity(EMPTY_ENTITY, 'act_1', {
            presence: ['put', true],
            coreMeta: ['put', { title: `Book ${i}`, format: 'epub' }]
        }).state)
    }
    const list1 = canonicalEntityKey(makeCustomListKey('list-1'))
    stateMap.set(list1, editEntity(EMPTY_ENTITY, 'act_1', {
        presence: ['put', true],
        name: ['put', 'Favorites']
    }).state)
    for (let i = 0; i < 20; i++) {
        const mk = canonicalEntityKey(makeListMemberKey('list-1', `bk-${i * 2}`))
        stateMap.set(mk, editEntity(EMPTY_ENTITY, 'act_1', {
            presence: ['put', true],
            order: ['put', 100 - i]
        }).state)
    }
    const proj = projectEntityMap(stateMap)
    assert.equal(proj.booksMeta.length, 40)
    assert.equal(proj.customLists.length, 1)
    assert.equal(proj.customLists[0].bookIds.length, 20)
    assert.equal(proj.customLists[0].bookIds[0], 'bk-38')
    const bk0 = proj.booksMeta.find(b => b.id === 'bk-0')
    const bk1 = proj.booksMeta.find(b => b.id === 'bk-1')
    assert.deepEqual(bk0.customListIds, ['list-1'])
    assert.deepEqual(bk1.customListIds, [])
})

test('Batch 3c Real IndexedDB Edge Suite: Full-Oracle Differential (16 direct + 48 mixed + rollback) & 1,000-Book Incremental Benchmark', async () => {
    assert.ok(browser, 'Chromium/Edge executable required')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-3c-'))
    const packs = []
    let finish3c
    const result3c = new Promise(resolve => { finish3c = resolve })

    const srvInc = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        const path = u.pathname
        if (path === '/result' && req.method === 'POST') {
            let body = ''
            for await (const ch of req) body += ch
            res.end('OK')
            finish3c(body)
            return
        }
        if (path === '/' || path === '/index.html') {
            res.setHeader('Content-Type', 'text/html')
            res.end(incHtml)
            return
        }
        if (/^\/(?:js|foliate-js-main)\/[a-z0-9_./-]+\.js$/i.test(path)) {
            try {
                res.setHeader('Content-Type', 'text/javascript')
                res.end(await readFile(new URL('..' + path, import.meta.url)))
            } catch { res.writeHead(404).end() }
            return
        }
        res.writeHead(404).end()
    })
    const srvOra = createServer(async (req, res) => {
        const path = new URL(req.url, 'http://127.0.0.1').pathname
        if (path === '/oracle.html') {
            res.setHeader('Content-Type', 'text/html')
            res.end(oraHtml)
            return
        }
        if (/^\/(?:js|foliate-js-main)\/[a-z0-9_./-]+\.js$/i.test(path)) {
            try {
                res.setHeader('Content-Type', 'text/javascript')
                res.end(await readFile(new URL('..' + path, import.meta.url)))
            } catch { res.writeHead(404).end() }
            return
        }
        res.writeHead(404).end()
    })
    await new Promise(r => srvInc.listen(0, '127.0.0.1', r))
    await new Promise(r => srvOra.listen(0, '127.0.0.1', r))
    const pInc = srvInc.address().port
    const pOra = srvOra.address().port

    const commonImports = String.raw`
        import * as db from '/js/db.js'
        import { EMPTY_ENTITY, canonicalEntityKey, canonicalJson, editEntity, joinEntity } from '/js/sync-v3/kernel.js'
        import { encodePack, decodePack } from '/js/sync-v3/codec.js'
        import { makeBookKey, makeTagDefKey, makeBookTagKey, makeCustomListKey, makeListMemberKey,
            makeHighlightKey, makeBookmarkKey, makePortalKey, makeProgressKey, makePdfDrawingKey, makeTranslationKey } from '/js/sync-v3/domain.js'
        import { encodeInkBranch, makeInkEvent } from '/js/sync-v3/ink.js'
        import { prepareNoteContent, prepareDrawingStrokes } from '/js/sync-v3/assets.js'

        async function clearDb() {
            const d = await db.openDB()
            const names = [...d.objectStoreNames]
            await new Promise((res, rej) => {
                const tx = d.transaction(names, 'readwrite')
                for (const n of names) tx.objectStore(n).clear()
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
        }
        function reqAsync(r) {
            return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) })
        }
        async function dumpNormalizedState() {
            const d = await db.openDB()
            const orphanRecovery = await db.getSyncOrphanRecovery()
            const stores = ['books', 'highlights', 'bookmarks', 'portals', 'custom_lists', 'pdf_drawings', 'chapter_translations', 'sync_orphan_items']
            return await new Promise((res, rej) => {
                const tx = d.transaction(stores, 'readonly')
                Promise.all(stores.map(s => reqAsync(tx.objectStore(s).getAll()))).then(vals => {
                    const out = {}
                    stores.forEach((s, i) => { out[s] = vals[i] || [] })
                    const stripTime = rows => rows.map(r => {
                        const c = { ...r }
                        delete c.updatedAt
                        delete c.lastReadAt
                        if (c.inkObservation) c.inkObservation = { ...c.inkObservation }
                        return c
                    }).sort((a, b) => String(a.id ?? a.key).localeCompare(String(b.id ?? b.key)))
                    res({
                        books: stripTime(out.books),
                        highlights: stripTime(out.highlights),
                        bookmarks: stripTime(out.bookmarks),
                        portals: stripTime(out.portals),
                        custom_lists: stripTime(out.custom_lists),
                        pdf_drawings: stripTime(out.pdf_drawings),
                        chapter_translations: stripTime(out.chapter_translations),
                        sync_orphan_items: out.sync_orphan_items.sort((a, b) => String(a.id).localeCompare(String(b.id))),
                        orphanSetting: orphanRecovery || null
                    })
                }).catch(rej)
            })
        }
    `

    const oraHtml = `<!doctype html><meta charset="utf-8"><script type="module">
        ${commonImports}
        let repo = null
        window.addEventListener('message', async ev => {
            const { id, op, args } = ev.data || {}
            if (!id) return
            try {
                let res = null
                if (op === 'init') {
                    await clearDb()
                    repo = db.getSyncRepository()
                    await repo.ensureMeta({ libraryId: 'lib_3c', epoch: 1, endpointGeneration: 'ep_ora' })
                    res = true
                } else if (op === 'applyAndRebuild') {
                    const blocks = (args.blocks || []).map(b => ({ ...b, bytes: new Uint8Array(b.bytes) }))
                    if (blocks.length) await repo.putContentBlocks(blocks)
                    const decoded = []
                    for (const raw of args.packBytesList) decoded.push(await decodePack(new Uint8Array(raw)))
                    await repo.receiveVerifiedPacks(decoded, {
                        extraStores: db.V3_PROJECTION_STORES,
                        projectionWriter: (tx, u, c, o) => db.applyV3ProjectionsInTx(tx, u, c, { ...o, pruneMissing: true })
                    })
                    if (args.putBlocksLater) {
                        const late = args.putBlocksLater.map(b => ({ ...b, bytes: new Uint8Array(b.bytes) }))
                        await repo.putContentBlocks(late)
                        await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
                    }
                    res = await dumpNormalizedState()
                } else if (op === 'dump') {
                    res = await dumpNormalizedState()
                }
                ev.source.postMessage({ id, ok: true, res }, '*')
            } catch (err) {
                ev.source.postMessage({ id, ok: false, error: err?.stack || err?.message || String(err) }, '*')
            }
        })
        window.parent.postMessage({ oraReady: true }, '*')
    </script>`

    const incHtml = `<!doctype html><meta charset="utf-8"><script type="module">
        ${commonImports}
        function check(c, m) { if (!c) throw new Error(m) }
        const iframe = document.createElement('iframe')
        iframe.src = 'http://127.0.0.1:${pOra}/oracle.html'
        document.body.appendChild(iframe)
        await new Promise(r => {
            const f = ev => { if (ev.data?.oraReady) { window.removeEventListener('message', f); r() } }
            window.addEventListener('message', f)
        })
        let seq = 0
        const pend = new Map()
        window.addEventListener('message', ev => {
            const d = ev.data || {}
            if (d.id && pend.has(d.id)) {
                const { resolve, reject } = pend.get(d.id)
                pend.delete(d.id)
                d.ok ? resolve(d.res) : reject(new Error(d.error))
            }
        })
        const ora = (op, args = {}) => new Promise((resolve, reject) => {
            const id = ++seq
            pend.set(id, { resolve, reject })
            iframe.contentWindow.postMessage({ id, op, args }, '*')
        })

        try {
            await clearDb()
            const repo = db.getSyncRepository()
            await repo.ensureMeta({ libraryId: 'lib_3c', epoch: 1, endpointGeneration: 'ep_inc' })
            // Initial full build sets depIndexReady = 2
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            await ora('init')

            const shadowState = new Map()
            let pubSeqCounter = { main: 0, hot: 0, trans: 0, ink: 0 }
            const actor = 'act_oracle_writer'
            async function makeDeltaPack(lane, entityTuplesAndPatches, { inkEvents = [], blocks = [], omitBlocksInInitialPut = false } = {}) {
                const stateMap = new Map()
                for (const [tuple, patch] of entityTuplesAndPatches) {
                    const key = canonicalEntityKey(tuple)
                    const cur = shadowState.get(key) || EMPTY_ENTITY
                    const edited = editEntity(cur, actor, patch).state
                    shadowState.set(key, edited)
                    stateMap.set(key, edited)
                }
                const ink = inkEvents.length
                    ? { G: new Map(inkEvents.map(e => [canonicalJson([e.eventId[0], e.eventId[1]]), e])), I: new Map(), standalone: true }
                    : null
                const pubSeq = ++pubSeqCounter[lane]
                const blobs = blocks.map(b => ({ digest: b.digest, size: b.size, kind: b.kind }))
                const pack = await encodePack({
                    libraryId: 'lib_3c', epoch: 1, lane, streamId: 'stream_ora', pubSeq, height: 0, stateMap, ink, blobs,
                    ...(lane === 'ink' ? { schemaMinor: 1 } : {})
                })
                return { packBytes: pack.bytes, blocks, omitBlocksInInitialPut }
            }

            const metrics = { sourceFullScans: 0, incrementalRuns: 0 }
            async function runStepAndCompare(label, rawDeltaPacks) {
                const list = Array.isArray(rawDeltaPacks) ? rawDeltaPacks : [rawDeltaPacks]
                const allBlocks = list.filter(x => !x.omitBlocksInInitialPut).flatMap(x => x.blocks || [])
                const lateBlocks = list.filter(x => x.omitBlocksInInitialPut).flatMap(x => x.blocks || [])
                if (allBlocks.length) await repo.putContentBlocks(allBlocks)
                const decoded = []
                for (const x of list) decoded.push(await decodePack(x.packBytes))
                await repo.receiveVerifiedPacks(decoded, {
                    extraStores: db.V3_PROJECTION_STORES,
                    projectionWriter: (tx, u, c, o) => db.applyV3ProjectionsInTx(tx, u, c, { ...o, metrics })
                })
                if (lateBlocks.length) {
                    await repo.putContentBlocks(lateBlocks)
                    await repo.projectAll(db.V3_PROJECTION_STORES, (tx, u, c, o) =>
                        db.applyV3ProjectionsInTx(tx, u, c, { ...o, downloadedDigests: lateBlocks.map(b => b.digest), pruneMissing: false, metrics })
                    )
                }
                const serBlocks = allBlocks.map(b => ({ ...b, bytes: [...b.bytes] }))
                const serLate = lateBlocks.map(b => ({ ...b, bytes: [...b.bytes] }))
                const oraState = await ora('applyAndRebuild', {
                    packBytesList: list.map(x => [...x.packBytes]),
                    blocks: serBlocks,
                    putBlocksLater: serLate.length ? serLate : null
                })
                const incState = await dumpNormalizedState()
                if (canonicalJson(incState) !== canonicalJson(oraState)) {
                    throw new Error('Oracle mismatch at [' + label + ']:\\nINC=' + JSON.stringify(incState) + '\\nORA=' + JSON.stringify(oraState))
                }
            }

            // === 16 Direct Mutation Cases ===
            // 1. Book create
            await runStepAndCompare('1-book-create', await makeDeltaPack('main', [
                [makeBookKey('b1'), { presence: ['put', true], coreMeta: ['put', { title: 'Book 1', format: 'epub', documentHash: 'dh1' }] }],
                [makeBookKey('b2'), { presence: ['put', true], coreMeta: ['put', { title: 'Book 2', format: 'pdf', documentHash: 'dh2' }] }]
            ]))
            // 2. Book metadata edit
            await runStepAndCompare('2-book-edit', await makeDeltaPack('main', [
                [makeBookKey('b1'), { customTitle: ['put', 'Book One Custom'], rating: ['put', 5] }]
            ]))
            // 3. Tag def + book_tag + tag rename
            await runStepAndCompare('3-tags-add', await makeDeltaPack('main', [
                [makeTagDefKey('t1'), { presence: ['put', true], name: ['put', 'Sci-Fi'] }],
                [makeBookTagKey('b1', 't1'), { presence: ['put', true] }]
            ]))
            await runStepAndCompare('3b-tag-rename', await makeDeltaPack('main', [
                [makeTagDefKey('t1'), { name: ['put', 'Speculative Fiction'] }]
            ]))
            // 4. Remove book_tag
            await runStepAndCompare('4-tag-remove', await makeDeltaPack('main', [
                [makeBookTagKey('b1', 't1'), { presence: ['remove', null] }]
            ]))
            // 5. Custom list + members
            await runStepAndCompare('5-list-add', await makeDeltaPack('main', [
                [makeCustomListKey('l1'), { presence: ['put', true], name: ['put', 'Reading Queue'], createdAt: ['put', 10] }],
                [makeListMemberKey('l1', 'b1'), { presence: ['put', true], order: ['put', 2] }],
                [makeListMemberKey('l1', 'b2'), { presence: ['put', true], order: ['put', 1] }]
            ]))
            // 6. List member remove
            await runStepAndCompare('6-list-remove', await makeDeltaPack('main', [
                [makeListMemberKey('l1', 'b1'), { presence: ['remove', null], order: ['remove', null] }]
            ]))
            // 7. Highlight create
            await runStepAndCompare('7-hl-create', await makeDeltaPack('main', [
                [makeHighlightKey('h1'), { presence: ['put', true], bookRef: ['put', { bookGen: 'b1' }], anchor: ['put', { text: 'Quote', createdAt: 10 }], note: ['put', 'Short'] }]
            ]))
            // 8. Highlight with >16KiB block (arrives unresolved, then downloadedDigests resolves!)
            const longText = 'X'.repeat(17000)
            const prepLong = await prepareNoteContent(longText)
            await runStepAndCompare('8-hl-long-block', await makeDeltaPack('main', [
                [makeHighlightKey('h2'), { presence: ['put', true], bookRef: ['put', { bookGen: 'b1' }], anchor: ['put', { text: 'Q2', createdAt: 20 }], note: ['put', prepLong.value] }]
            ], { blocks: [prepLong.block], omitBlocksInInitialPut: true }))
            // 9. Highlight delete convergence
            await runStepAndCompare('9-hl-delete', await makeDeltaPack('main', [
                [makeHighlightKey('h1'), { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null], note: ['remove', null] }]
            ]))
            // 10. Bookmark create + delete
            await runStepAndCompare('10-bm-create', await makeDeltaPack('main', [
                [makeBookmarkKey('bm1'), { presence: ['put', true], bookRef: ['put', { bookGen: 'b1' }], anchor: ['put', { cfi: '/2', createdAt: 30 }] }]
            ]))
            await runStepAndCompare('10b-bm-delete', await makeDeltaPack('main', [
                [makeBookmarkKey('bm1'), { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null] }]
            ]))
            // 11. Portal create linking b1 & b2
            await runStepAndCompare('11-portal', await makeDeltaPack('main', [
                [makePortalKey('p1'), { presence: ['put', true], endpoints: ['put', { sourceBookId: 'b1', targetBookId: 'b2', label: 'link' }] }]
            ]))
            // 12. Multi-version progress
            await runStepAndCompare('12-progress', await makeDeltaPack('hot', [
                [makeProgressKey('b1', 'dh:dh1', 'read'), { position: ['put', { fraction: 0.4, documentHash: 'dh1', updatedAt: 100 }] }],
                [makeProgressKey('b1', 'dh:dh_alt', 'read'), { position: ['put', { fraction: 0.8, documentHash: 'dh_alt', updatedAt: 90 }] }]
            ]))
            // 13. PDF drawing with large points block + ink event
            const pageKey13 = canonicalEntityKey(makePdfDrawingKey('b2', 'dh:dh2', 0))
            const bigPts = Array.from({ length: 5000 }, (_, i) => [i, i % 500])
            const prepDraw = await prepareDrawingStrokes([{ id: 's1', tool: 'pen', points: bigPts }])
            const inkEv = makeInkEvent(pageKey13, ['a'.repeat(32), 1], prepDraw.strokes[0])
            const brVal = encodeInkBranch([inkEv.eventId])
            await runStepAndCompare('13-pdf-ink', await makeDeltaPack('ink', [
                [makePdfDrawingKey('b2', 'dh:dh2', 0), { branch: ['put', brVal] }]
            ], { inkEvents: [inkEv], blocks: prepDraw.blocks }))
            // 14. Chapter translation multi-variant + delete
            await runStepAndCompare('14-trans', await makeDeltaPack('trans', [
                [makeTranslationKey('b1', 'v1', 'p1'), { variantMeta: ['put', { variantKey: 'v1', chapterKey: 'ch1', updatedAt: 50 }], machine: ['put', { translation: 'T1', updatedAt: 50 }] }],
                [makeTranslationKey('b1', 'v2', 'p1'), { variantMeta: ['put', { variantKey: 'v2', chapterKey: 'ch1', updatedAt: 60 }], machine: ['put', { translation: 'T2', updatedAt: 60 }] }]
            ]))
            await runStepAndCompare('14b-trans-del', await makeDeltaPack('trans', [
                [makeTranslationKey('b1', 'v2', 'p1'), { variantMeta: ['remove', null], human: ['remove', null], machine: ['remove', null] }]
            ]))
            // 15. Orphan highlight arriving BEFORE missing parent b_late -> then b_late arrives!
            await runStepAndCompare('15-orphan-hl', await makeDeltaPack('main', [
                [makeHighlightKey('h_orphan'), { presence: ['put', true], bookRef: ['put', { bookGen: 'b_late' }], anchor: ['put', { text: 'WaitParent', createdAt: 70 }], note: ['put', 'OrphanNote'] }]
            ]))
            await runStepAndCompare('15b-parent-arrives', await makeDeltaPack('main', [
                [makeBookKey('b_late'), { presence: ['put', true], coreMeta: ['put', { title: 'Late Parent', format: 'epub' }] }]
            ]))
            // 16. Parent b1 retired -> h2 & p1 leave live stores and move to orphans!
            await runStepAndCompare('16-retire-parent', await makeDeltaPack('main', [
                [makeBookKey('b1'), { presence: ['remove', null] }]
            ]))

            // === 48 Seeded Mixed Batches ===
            let seed = 1337
            const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 }
            const packHistory = []
            for (let step = 0; step < 48; step++) {
                const bi = 'rb-' + Math.floor(rand() * 6)
                const roll = rand()
                let dp
                if (roll < 0.22) {
                    dp = await makeDeltaPack('main', [[makeBookKey(bi), rand() < 0.25 && shadowState.has(canonicalEntityKey(makeBookKey(bi)))
                        ? { presence: ['remove', null] }
                        : { presence: ['put', true], coreMeta: ['put', { title: 'RB ' + step, format: 'epub' }] }]])
                } else if (roll < 0.45) {
                    const hi = 'rh-' + Math.floor(rand() * 10)
                    dp = await makeDeltaPack('main', [[makeHighlightKey(hi), rand() < 0.25 && shadowState.has(canonicalEntityKey(makeHighlightKey(hi)))
                        ? { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null], note: ['remove', null] }
                        : { presence: ['put', true], bookRef: ['put', { bookGen: bi }], anchor: ['put', { text: 'T' + step, createdAt: step }], note: ['put', 'N' + step] }]])
                } else if (roll < 0.65) {
                    const li = 'rl-' + Math.floor(rand() * 2)
                    dp = await makeDeltaPack('main', [
                        [makeCustomListKey(li), { presence: ['put', true], name: ['put', 'RL ' + li], createdAt: ['put', 1] }],
                        [makeListMemberKey(li, bi), rand() < 0.35 && shadowState.has(canonicalEntityKey(makeListMemberKey(li, bi)))
                            ? { presence: ['remove', null], order: ['remove', null] }
                            : { presence: ['put', true], order: ['put', step] }]
                    ])
                } else if (roll < 0.85) {
                    const ti = 'rt-' + Math.floor(rand() * 3)
                    dp = await makeDeltaPack('main', [
                        [makeTagDefKey(ti), { presence: ['put', true], name: ['put', 'Tag ' + step] }],
                        [makeBookTagKey(bi, ti), { presence: ['put', rand() >= 0.3] }]
                    ])
                } else {
                    dp = await makeDeltaPack('hot', [
                        [makeProgressKey(bi, 'default', 'read'), { position: ['put', { fraction: (step % 100) / 100, updatedAt: 1000 + step }] }]
                    ])
                }
                packHistory.push(dp)
                await runStepAndCompare('mix-' + step, dp)
            }

            // Duplicate / out-of-order replay parity
            const replayBatch = [packHistory[2], packHistory[0], packHistory[5]]
            await repo.receiveVerifiedPacks(await Promise.all(replayBatch.map(p => decodePack(p.packBytes))), {
                extraStores: db.V3_PROJECTION_STORES,
                projectionWriter: (tx, u, c, o) => db.applyV3ProjectionsInTx(tx, u, c, { ...o, metrics })
            })
            check(canonicalJson(await dumpNormalizedState()) === canonicalJson(await ora('dump')), 'Replay matches Oracle')

            // Aborted transaction rollback leaves DB untouched & Oracle-identical
            let aborted = false
            try {
                const d = await db.openDB()
                await new Promise((resolve, reject) => {
                    const tx = d.transaction(['books', 'sync_dep_edges', 'sync_entities'], 'readwrite')
                    tx.objectStore('books').put({ id: 'should-rollback', title: 'X', format: 'epub' })
                    tx.abort()
                    tx.onabort = () => resolve()
                })
                aborted = true
            } catch { aborted = true }
            check(aborted && canonicalJson(await dumpNormalizedState()) === canonicalJson(await ora('dump')), 'Aborted tx keeps DB equal to Oracle')
            check(metrics.sourceFullScans === 0 && metrics.incrementalRuns >= 64,
                'Full-Oracle incremental suite must perform 0 full scans; got ' + JSON.stringify(metrics))

            // === Part B: 1,000-Book / 10,000-Note Real-IDB Edge Incremental Benchmark ===
            await clearDb()
            await repo.ensureMeta({ libraryId: 'lib_bench', epoch: 1, endpointGeneration: 'ep_bench' })
            {
                const d = await db.openDB()
                const totalBooks = 1000
                const totalNotes = 10000
                const bEnts = []
                const bRows = []
                const hRows = []
                for (let i = 0; i < totalBooks; i++) {
                    const id = 'bk-' + String(i).padStart(4, '0')
                    const ek = canonicalEntityKey(makeBookKey(id))
                    const st = editEntity(EMPTY_ENTITY, 'act_seed', { presence: ['put', true], coreMeta: ['put', { title: 'Title ' + i, format: 'epub' }] }).state
                    bEnts.push({ key: ek, tuple: ['book', id], lane: 'main', kind: 'book', epoch: 1, bookGen: id, ...st, stateRev: 1, localEditRev: 0, originScope: 'cloud_synced' })
                    bRows.push({ id, title: 'Title ' + i, format: 'epub', isCloudOnly: true, availabilityState: 'catalog_only', updatedAt: 1000 })
                }
                for (let j = 0; j < totalNotes; j++) {
                    const hid = 'hn-' + String(j).padStart(5, '0')
                    const bid = 'bk-' + String(j % totalBooks).padStart(4, '0')
                    const ek = canonicalEntityKey(makeHighlightKey(hid))
                    const st = editEntity(EMPTY_ENTITY, 'act_seed', {
                        presence: ['put', true], bookRef: ['put', { bookGen: bid }], anchor: ['put', { text: 'Q' + j, createdAt: j }], note: ['put', 'Note ' + j]
                    }).state
                    bEnts.push({ key: ek, tuple: ['highlight', hid], lane: 'main', kind: 'highlight', epoch: 1, bookGen: bid, ...st, stateRev: 1, localEditRev: 0, originScope: 'cloud_synced' })
                    hRows.push({ id: hid, bookId: bid, text: 'Q' + j, note: 'Note ' + j, createdAt: j, color: '#facc15', style: 'highlight' })
                }
                // Write seed directly in one fast IDB tx, then build depIndexReady = 2
                await new Promise((resolve, reject) => {
                    const tx = d.transaction(['sync_entities', 'books', 'highlights', 'sync_dep_edges', 'sync_meta'], 'readwrite')
                    const es = tx.objectStore('sync_entities')
                    const bs = tx.objectStore('books')
                    const hs = tx.objectStore('highlights')
                    const ds = tx.objectStore('sync_dep_edges')
                    for (const e of bEnts) {
                        es.put(e)
                        if (e.kind === 'book') {
                            ds.put({ id: e.key + '\\u0000book:' + e.bookGen + '\\u0000provides', entityKey: e.key, depKey: 'book:' + e.bookGen, role: 'provides', epoch: 1 })
                        } else {
                            ds.put({ id: e.key + '\\u0000book:' + e.bookGen + '\\u0000requires', entityKey: e.key, depKey: 'book:' + e.bookGen, role: 'requires', epoch: 1 })
                        }
                    }
                    for (const b of bRows) bs.put(b)
                    for (const h of hRows) hs.put(h)
                    const mr = tx.objectStore('sync_meta').get('core_meta')
                    mr.onsuccess = () => {
                        if (mr.result) tx.objectStore('sync_meta').put({ ...mr.result, depIndexReady: 3, dirtyDepKeys: [] })
                    }
                    tx.oncomplete = resolve
                    tx.onerror = () => reject(tx.error)
                })
            }

            const benchMetrics = { sourceFullScans: 0, incrementalRuns: 0 }
            const applyBenchPack = async (lane, pairs) => {
                const sm = new Map()
                for (const [k, s] of pairs) sm.set(k, s)
                const pk = await encodePack({
                    libraryId: 'lib_bench', epoch: 1, lane, streamId: 's_bench', pubSeq: ++pubSeqCounter[lane], height: 0, stateMap: sm
                })
                const dec = await decodePack(pk.bytes)
                await repo.receiveVerifiedPacks([dec], {
                    extraStores: db.V3_PROJECTION_STORES,
                    projectionWriter: (tx, u, c, o) => db.applyV3ProjectionsInTx(tx, u, c, { ...o, metrics: benchMetrics })
                })
            }

            // 1. Highlight edit on bk-0000
            const hn0Key = canonicalEntityKey(makeHighlightKey('hn-00000'))
            const hn0Prev = (await repo.getAllEntitiesMap()).get(hn0Key)
            await applyBenchPack('main', [[hn0Key, editEntity(hn0Prev, 'act_bench', { note: ['put', 'Inc Edited Note'] }).state]])
            // 2. Book title edit on bk-0000
            const bk0Key = canonicalEntityKey(makeBookKey('bk-0000'))
            const bk0Prev = (await repo.getAllEntitiesMap()).get(bk0Key)
            await applyBenchPack('main', [[bk0Key, editEntity(bk0Prev, 'act_bench', { customTitle: ['put', 'Bench Custom Title'] }).state]])
            // 3. Progress update on bk-0000
            const pg0Key = canonicalEntityKey(makeProgressKey('bk-0000', 'default', 'read'))
            await applyBenchPack('hot', [[pg0Key, editEntity(EMPTY_ENTITY, 'act_bench', { position: ['put', { fraction: 0.77, updatedAt: 9999 }] }).state]])
            // 4. List membership toggle on bk-0500
            await applyBenchPack('main', [
                [canonicalEntityKey(makeCustomListKey('l_bench')), editEntity(EMPTY_ENTITY, 'act_bench', { presence: ['put', true], name: ['put', 'Bench List'] }).state],
                [canonicalEntityKey(makeListMemberKey('l_bench', 'bk-0500')), editEntity(EMPTY_ENTITY, 'act_bench', { presence: ['put', true], order: ['put', 1] }).state]
            ])

            check(benchMetrics.sourceFullScans === 0 && benchMetrics.incrementalRuns === 4,
                '1,000-book benchmark must do 0 full scans and 4 incremental runs; got ' + JSON.stringify(benchMetrics))
            const bk0After = await db.getBook('bk-0000')
            const bk500After = await db.getBook('bk-0500')
            const hl0After = (await db.getHighlightsByBook('bk-0000')).find(h => h.id === 'hn-00000')
            check(bk0After?.title === 'Bench Custom Title' && bk0After?.progress?.fraction === 0.77, 'Bench book 0 updated cleanly')
            check(bk500After?.customListIds?.includes('l_bench'), 'Bench book 500 added to list cleanly')
            check(hl0After?.note === 'Inc Edited Note', 'Bench highlight 0 updated cleanly')

            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child
    let timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            `http://127.0.0.1:${pInc}/`
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish3c('Chromium error: ' + e.message))
        child.once('exit', code => finish3c('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish3c('Batch 3c Edge test timed out'), 120000)
        const verdict = await result3c
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srvInc.closeAllConnections()
        srvOra.closeAllConnections()
        srvInc.close()
        srvOra.close()
        if (child?.pid && child.exitCode === null) {
            await new Promise(resolve => { child.once('exit', resolve); child.kill() })
        }
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})


test('Batch 4 Node: 4-state sync status separates lastAttemptAt from lastCompleteSyncAt', () => {
    const fakeCtrl = Object.create(SyncController.prototype)
    fakeCtrl.syncConfig = {
        enabled: true,
        lastSyncTime: null,
        lastSyncStatus: null,
        lastSyncSummary: null,
        syncState: null,
        lastAttemptAt: null,
        lastCompleteSyncAt: null,
        lastSyncedEndpoint: null
    }

    const p1 = fakeCtrl.applySyncOutcome({ complete: true, deferred: 0, pendingBookUploads: 0 }, {
        endpointIdentity: 'ep1', summaryStr: 'ok', now: 1000
    })
    assert.equal(p1.syncState, 'synced')
    assert.equal(fakeCtrl.syncConfig.lastCompleteSyncAt, 1000)
    assert.equal(fakeCtrl.syncConfig.lastSyncTime, 1000)
    assert.equal(fakeCtrl.syncConfig.lastAttemptAt, 1000)

    const p2 = fakeCtrl.applySyncOutcome({ complete: false, deferred: 1, pendingBookUploads: 1 }, {
        endpointIdentity: 'ep1', summaryStr: 'partial upload', now: 2000
    })
    assert.equal(p2.syncState, 'partial')
    assert.equal(fakeCtrl.syncConfig.lastAttemptAt, 2000)
    assert.equal(fakeCtrl.syncConfig.lastCompleteSyncAt, 1000)
    assert.equal(fakeCtrl.syncConfig.lastSyncTime, 1000)

    const p3 = fakeCtrl.applySyncOutcome(null, {
        isError: true, errorMessage: 'HTTP 429', now: 3000
    })
    assert.equal(p3.syncState, 'error')
    assert.equal(fakeCtrl.syncConfig.lastAttemptAt, 3000)
    assert.equal(fakeCtrl.syncConfig.lastCompleteSyncAt, 1000)
    assert.equal(fakeCtrl.syncConfig.lastSyncSummary, 'HTTP 429')

    const p4 = fakeCtrl.applySyncOutcome({ complete: true, deferred: 0, pendingBookUploads: 0 }, {
        endpointIdentity: 'ep1', summaryStr: 'aligned', now: 4000
    })
    assert.equal(p4.syncState, 'synced')
    assert.equal(fakeCtrl.syncConfig.lastAttemptAt, 4000)
    assert.equal(fakeCtrl.syncConfig.lastCompleteSyncAt, 4000)
    assert.equal(fakeCtrl.syncConfig.lastSyncTime, 4000)
})

test('Batch 4 Node: planAdaptiveCheckpoint and compactLane bypass oversized-raw-pack compaction traps', async () => {
    const smallPacks = []
    for (let i = 1; i <= 18; i++) {
        const key = canonicalEntityKey(makeBookKey('b_adp_' + i))
        const st = editEntity(EMPTY_ENTITY, 'act_a', { presence: ['put', true], coreMeta: ['put', { title: 'B' + i, format: 'epub' }] }).state
        const pk = await encodePack({
            libraryId: 'lib_adp', epoch: 1, lane: 'main', streamId: 'stream_a', pubSeq: i, height: 0,
            stateMap: new Map([[key, st]])
        })
        smallPacks.push({ ...await decodePack(pk.bytes), fileName: pk.fileName })
    }
    const bigRawSt = editEntity(EMPTY_ENTITY, 'act_a', {
        presence: ['put', true],
        coreMeta: ['put', { title: 'Gigantic', format: 'epub' }],
        customTitle: ['put', 'A'.repeat(15 * 1024 * 1024)]
    }).state
    const bigKey = canonicalEntityKey(makeBookKey('b_big'))
    const bigPk = await encodePack({
        libraryId: 'lib_adp', epoch: 1, lane: 'main', streamId: 'stream_a', pubSeq: 99, height: 0,
        stateMap: new Map([[bigKey, bigRawSt]])
    })
    const bigDec = { ...await decodePack(bigPk.bytes), fileName: bigPk.fileName }
    assert.ok(bigDec.rawByteLength > 15 * 1024 * 1024 && bigDec.compressedByteLength < 64 * 1024,
        'Fixture must be small compressed (<64 KiB) but >15 MiB raw')

    const adaptive = planAdaptiveCheckpoint([...smallPacks, bigDec], new Set())
    assert.ok(adaptive, 'planAdaptiveCheckpoint should return a bounded subset plan')
    assert.equal(adaptive.packs.length, 18)
    assert.equal(adaptive.skippedCount, 1)
    assert.equal(adaptive.plan.height, 1)

    // Verify SyncV3Engine.compactLane completes compaction instead of failing with LIMIT_EXCEEDED
    const storedObjects = new Map()
    for (const p of [...smallPacks, bigDec]) {
        const refBytes = (await encodePack({
            libraryId: 'lib_adp', epoch: 1, lane: 'main', streamId: p.header.streamId, pubSeq: p.header.pubSeq, height: 0,
            stateMap: p.stateMap
        })).bytes
        storedObjects.set(p.fileName, { lane: 'main', name: p.fileName, id: p.fileName, size: refBytes.byteLength, bytes: refBytes, modifiedAt: 1000 })
    }
    // Add 8 more small packs so threshold (16..32) is met cleanly
    for (let i = 19; i <= 34; i++) {
        const key = canonicalEntityKey(makeBookKey('b_adp_' + i))
        const st = editEntity(EMPTY_ENTITY, 'act_a', { presence: ['put', true], coreMeta: ['put', { title: 'B' + i, format: 'epub' }] }).state
        const pk = await encodePack({
            libraryId: 'lib_adp', epoch: 1, lane: 'main', streamId: 'stream_a', pubSeq: i, height: 0,
            stateMap: new Map([[key, st]])
        })
        storedObjects.set(pk.fileName, { lane: 'main', name: pk.fileName, id: pk.fileName, size: pk.bytes.byteLength, bytes: pk.bytes, modifiedAt: 1000 })
    }
    const core = {
        libraryId: 'lib_adp', epoch: 1, endpointGeneration: 'ep_adp', installActor: 'act_adp',
        pubSeqByLane: { main: 0, hot: 0, trans: 0, ink: 0 }, selectiveSync: { trans: true, ink: true }, quarantinedStreams: []
    }
    const pendingRows = new Map()
    let pendingSeq = 0
    const mockRepo = {
        streamId: 'stream_comp',
        async ensureMeta() { return core },
        async persistFrozenPending(rec) { const row = { id: 'p_' + (++pendingSeq), ...rec, status: 'FROZEN' }; pendingRows.set(row.id, row); core.pubSeqByLane[rec.lane] = rec.pubSeq; return row },
        async updatePending(id, ch) { const next = { ...pendingRows.get(id), ...ch }; pendingRows.set(id, next); return next },
        async ackPending(id) { pendingRows.delete(id); return { acked: true } },
        async receiveVerifiedPacks(ps) { return { appliedPacks: ps.length, appliedEntities: 0, equivocations: [], anomalies: [], packResults: ps.map(p => ({ header: p.header, sha256: p.sha256, applied: true, canCompact: true })) } }
    }
    const mockStore = {
        libraryId: 'lib_adp', deletePolicy: 'VERIFIED_DELETE',
        async list(lane) { return [...storedObjects.values()].filter(o => o.lane === lane) },
        async get(_l, ref) { return storedObjects.get(ref.name)?.bytes || null },
        async reserve(_l, name) { return name },
        async put(lane, name, bytes) { const row = { lane, name, id: name, bytes, size: bytes.byteLength, modifiedAt: 2000 }; storedObjects.set(name, row); return row },
        async delete(_l, ref) { storedObjects.delete(ref.name); return true }
    }
    const engine = new SyncV3Engine({ repo: mockRepo, store: mockStore, lock: async (_id, fn) => ({ acquired: true, value: await fn({ signal: new AbortController().signal, assertHeld: async () => {} }) }) })
    const refs = await engine.list('main', { core, signal: new AbortController().signal })
    const context = {
        core, quarantine: new Set(), signal: new AbortController().signal, assertHeld: async () => {},
        counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
    }
    await engine.compactLane('main', { refs, applied: [] }, context)
    assert.ok(context.counts.compacted >= 1, 'compactLane must compact smaller packs instead of stalling on oversized raw pack')
})

test('Batch 4 Real IndexedDB Edge Suite: 20 MiB WebDAV Resumable Queue (429 pause/resume) & Lazy strict actor / sync_actor_hw', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const rootDir = join(import.meta.dirname, '..')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-b4-'))
    const mimeMap = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json' }
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return }
        if (u.pathname === '/result') {
            const chunks = []; for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8')); res.writeHead(200); res.end('ok'); return
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            const ext = fp.slice(fp.lastIndexOf('.'))
            const data = await readFile(fp)
            res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
            res.end(data)
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8"><script type="module">
        import * as db from '/js/db.js'
        import { prepareBookAsset } from '/js/sync-v3/assets.js'
        import { WebDavBudget, ObjectStoreError } from '/js/sync-v3/transport.js'
        import { enqueueBookUpload, getPendingBookUploads, processBookUploadQueue } from '/js/sync-v3/upload-queue.js'
        import { makeBookKey } from '/js/sync-v3/domain.js'
        import { encodePack, decodePack } from '/js/sync-v3/codec.js'
        import { EMPTY_ENTITY, canonicalEntityKey, canonicalJson, editEntity } from '/js/sync-v3/kernel.js'

        function check(c, m) { if (!c) throw new Error(m) }
        function reqAsync(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) }) }

        try {
            // 1. Part A: 20 MiB (5 x 4 MiB chunks) WebDAV resumable upload with 429 pause & resume
            const d = await db.openDB()
            await db.saveBook({ id: 'b20', title: 'Large 20 MiB Book', format: 'pdf' })
            const raw20 = new Uint8Array(20 * 1024 * 1024)
            for (let i = 0; i < raw20.length; i += 4096) raw20[i] = ((i >>> 12) + (i >>> 22)) & 0xff
            const { manifest, blocks } = await prepareBookAsset(new Blob([raw20], { type: 'application/pdf' }))
            check(manifest.chunks.length === 5, 'Expected 5 x 4 MiB chunks for 20 MiB blob')

            const repo = db.getSyncRepository()
            const core = await repo.ensureMeta({ libraryId: 'lib_b4', epoch: 1, endpointGeneration: 'ep_b4' })
            await repo.putContentBlocks(blocks)
            await enqueueBookUpload(d, core, { bookId: 'b20', manifest, now: () => 1000 })

            let fakeNow = 1000
            const budget = new WebDavBudget(() => fakeNow)
            const remoteAssets = new Map()
            const putDigests = []
            let inject429On3rd = true
            let commitCalls = 0
            const store = {
                async get(_lane, ref) { return remoteAssets.get(ref.name) || null },
                async reserve(_lane, name) { return name },
                async put(_lane, name, bytes) {
                    return await budget.run(async () => {
                        if (inject429On3rd && putDigests.length === 2) {
                            throw new ObjectStoreError('Rate limited', 429, '1')
                        }
                        remoteAssets.set(name, new Uint8Array(bytes))
                        putDigests.push(name)
                        return { name, id: name, size: bytes.byteLength }
                    })
                }
            }

            const pass1 = await processBookUploadQueue(d, repo, store, core, {
                now: () => fakeNow,
                commitBookAsset: async (id, m, b, exp) => { commitCalls++; await db.setSyncBookAsset(id, m, b, exp) }
            })
            check(pass1.paused === 1 && pass1.remaining === 1 && commitCalls === 0, 'Pass 1 should pause cleanly after 429')
            check(putDigests.length === 2, 'Pass 1 should upload exactly chunks 1-2; got ' + putDigests.length)
            const queued1 = await getPendingBookUploads(d, core)
            check(queued1.length === 1 && queued1[0].uploadedDigests.length === 2 && queued1[0].status === 'paused',
                'Queue must persist 2 uploaded digests while paused')

            // Attempt while backoff window is active -> deferred without hitting store.put
            fakeNow = 1500
            const passEarly = await processBookUploadQueue(d, repo, store, core, {
                now: () => fakeNow,
                commitBookAsset: async (id, m, b, exp) => { commitCalls++; await db.setSyncBookAsset(id, m, b, exp) }
            })
            check(passEarly.deferred === 1 && putDigests.length === 2, 'Should defer while nextAttemptAt is in the future')

            // Advance clock past backoff & retry -> resumes from chunk 3 without re-uploading chunks 1-2
            inject429On3rd = false
            fakeNow = 100000
            const pass2 = await processBookUploadQueue(d, repo, store, core, {
                now: () => fakeNow,
                commitBookAsset: async (id, m, b, exp) => { commitCalls++; await db.setSyncBookAsset(id, m, b, exp) }
            })
            check(pass2.completed === 1 && pass2.remaining === 0 && commitCalls === 1, 'Pass 2 should complete and commit book asset')
            check(putDigests.length === 5, 'Chunks 1-2 must not be re-uploaded on resume; total puts=' + putDigests.length)
            check((await db.getBook('b20'))?.syncAsset?.chunks?.length === 5, 'Book metadata must have 5-chunk manifest committed')

            // 2. Part B: Lazy _processStrictActor & sync_actor_hw (normal -> strict -> normal)
            const r2 = db.createSyncRepository({ actorMode: 'normal', defaultLibraryId: 'lib_b4' })
            check(r2._processStrictActor === null, '_processStrictActor must start null in normal mode')
            const k1 = canonicalEntityKey(makeBookKey('hw_b1'))
            const w1 = await r2.mutate([{ entityKey: k1, patch: { presence: ['put', true], coreMeta: ['put', { title: 'HW1', format: 'epub' }] } }])
            const hwRows1 = await new Promise((res, rej) => {
                const tx = d.transaction(['sync_actor_hw', 'sync_meta'], 'readonly')
                Promise.all([reqAsync(tx.objectStore('sync_actor_hw').getAll()), reqAsync(tx.objectStore('sync_meta').get('core_meta'))])
                    .then(res, rej)
            })
            check(Object.keys(hwRows1[1].actorHighWater || {}).length === 0, 'core_meta.actorHighWater must stay empty')
            check(hwRows1[0].some(row => row.entityKey === k1 && row.actor === w1.actor && row.seq === 2),
                'Normal write must persist monotonic seq into sync_actor_hw')

            // Seed legacy core_meta.actorHighWater and verify migration to sync_actor_hw
            const kLeg = canonicalEntityKey(makeBookKey('hw_legacy'))
            await new Promise((res, rej) => {
                const tx = d.transaction('sync_meta', 'readwrite')
                const ms = tx.objectStore('sync_meta')
                const gr = ms.get('core_meta')
                gr.onsuccess = () => {
                    ms.put({ ...gr.result, actorHighWater: { [kLeg]: { [w1.actor]: 5 } } })
                }
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            const legState = { V: [[w1.actor, 5]], P: [[w1.actor, 1, 'presence', 'true'], [w1.actor, 5, 'coreMeta', canonicalJson({ format: 'epub', title: 'Leg' })]] }
            const legPk = await encodePack({ libraryId: hwRows1[1].libraryId, epoch: hwRows1[1].epoch, lane: 'main', streamId: 's_leg', pubSeq: 1, stateMap: new Map([[kLeg, legState]]) })
            const recvLeg = await r2.receiveVerifiedPacks([await decodePack(legPk.bytes)])
            check(recvLeg.anomalies.length === 0, 'Migrated legacy actorHighWater must prevent false anomaly on legitimate own seq=5')
            const postLeg = await new Promise((res, rej) => {
                const tx = d.transaction(['sync_actor_hw', 'sync_meta'], 'readonly')
                Promise.all([reqAsync(tx.objectStore('sync_actor_hw').getAll()), reqAsync(tx.objectStore('sync_meta').get('core_meta'))]).then(res, rej)
            })
            check(Object.keys(postLeg[1].actorHighWater || {}).length === 0, 'Legacy core_meta.actorHighWater must be cleared after migration')
            check(postLeg[0].some(row => row.entityKey === kLeg && row.actor === w1.actor && row.seq === 5),
                'Legacy actorHighWater must migrate into sync_actor_hw')

            // Switch to strict & receive remote pack -> _processStrictActor stays null until actual write
            await r2.setActorMode('strict')
            check(r2._processStrictActor === null, 'setActorMode(strict) must NOT eagerly allocate _processStrictActor')
            const kRem = canonicalEntityKey(makeBookKey('hw_remote'))
            const stRem = editEntity(EMPTY_ENTITY, 'act_peer', { presence: ['put', true], coreMeta: ['put', { title: 'Rem', format: 'epub' }] }).state
            const pkRem = await encodePack({ libraryId: hwRows1[1].libraryId, epoch: hwRows1[1].epoch, lane: 'main', streamId: 's_peer', pubSeq: 1, stateMap: new Map([[kRem, stRem]]) })
            await r2.receiveVerifiedPacks([await decodePack(pkRem.bytes)])
            check(r2._processStrictActor === null, 'receiveVerifiedPacks in strict mode must keep _processStrictActor null')

            // First write in strict mode lazily allocates _processStrictActor and does NOT pollute sync_actor_hw
            const wStrict = await r2.mutate([{ entityKey: k1, patch: { customTitle: ['put', 'Strict Edit'] } }])
            check(typeof r2._processStrictActor === 'string' && wStrict.actor === r2._processStrictActor && wStrict.actor !== w1.actor,
                'First strict write should lazily allocate ephemeral _processStrictActor')
            const hwAfterStrict = await reqAsync(d.transaction('sync_actor_hw', 'readonly').objectStore('sync_actor_hw').getAll())
            check(!hwAfterStrict.some(row => row.actor === wStrict.actor), 'Ephemeral strict actor must not write into sync_actor_hw')

            // Switch back to normal: installActor is preserved and clone anomaly detection uses sync_actor_hw (seq=3)
            await r2.setActorMode('normal')
            const w2 = await r2.mutate([{ entityKey: k1, patch: { customTitle: ['put', 'Normal Again'] } }])
            check(w2.actor === w1.actor, 'Switching normal -> strict -> normal must preserve installActor')
            const okEchoState = { V: w2.results[0].state.V, P: w2.results[0].state.P }
            const okEchoPk = await encodePack({ libraryId: hwRows1[1].libraryId, epoch: hwRows1[1].epoch, lane: 'main', streamId: 's_echo', pubSeq: 1, stateMap: new Map([[k1, okEchoState]]) })
            const recvOk = await r2.receiveVerifiedPacks([await decodePack(okEchoPk.bytes)])
            check(recvOk.anomalies.length === 0, 'Own seq=3 must NOT trigger anomaly when sync_actor_hw recorded seq=3')

            const cloneState = { V: [[w1.actor, 5]], P: [[w1.actor, 5, 'customTitle', canonicalJson('ClonedSeq5')]] }
            const clonePk = await encodePack({ libraryId: hwRows1[1].libraryId, epoch: hwRows1[1].epoch, lane: 'main', streamId: 's_clone', pubSeq: 1, stateMap: new Map([[k1, cloneState]]) })
            const recvClone = await r2.receiveVerifiedPacks([await decodePack(clonePk.bytes)])
            check(recvClone.anomalies.length === 1 && recvClone.anomalies[0].localSeq === 3 && recvClone.anomalies[0].remoteSeq === 5,
                'Clone anomaly must report localSeq=3 from sync_actor_hw and remoteSeq=5')

            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('Batch 4 Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})

test('Batch 5 Node: hotOnly status preserves lastCompleteSyncAt', async () => {
    // Test SyncController.applySyncOutcome leaves lastCompleteSyncAt intact when cold=false
    const ctrl = new SyncController({ bookshelf: {}, dialogs: {}, appearance: {}, updateUserProfileDisplay() {} })
    ctrl.syncConfig = { syncState: 'synced', lastCompleteSyncAt: 1000, lastSyncTime: 1000, lastAttemptAt: 1000 }
    const hotOutcome = ctrl.applySyncOutcome({ success: true, cold: false, complete: true }, { now: 5000 })
    assert.equal(hotOutcome.lastAttemptAt, 5000)
    assert.equal(hotOutcome.lastCompleteSyncAt, undefined)
    assert.equal(ctrl.syncConfig.lastCompleteSyncAt, 1000)
})

test('Batch 5 Node: hot publish 0 unrelated GETs, exact cover & error contracts, duplicate chunks & Drive/OneDrive/scheduler', async () => {
    // 1. coverContainsExactObject rejects intervals without exact digest & buildSettingsPatch preserves untouched split keys
    const exactPlan = checkpointPlan([], new Set())
    assert.equal(exactPlan, null)
    const intCover = { mode: 'intervals', intervals: [['s1', 'main', [[1, 5]]]] }
    assert.equal(coverContainsExactObject(intCover, { streamId: 's1', lane: 'main', pubSeq: 1, sha256: 'a'.repeat(64) }), false)
    assert.equal(coverContainsExactObject({ ...intCover, exact: [['s1', 'main', 1, 'a'.repeat(64)]] }, { streamId: 's1', lane: 'main', pubSeq: 1, sha256: 'a'.repeat(64) }), true)
    const curSet = editEntity(EMPTY_ENTITY, 'a', { userName: ['put', 'KeepMe'], customPalette: ['put', { bgPrimary: '#000' }] }).state
    const nextPatch = buildSettingsPatch(curSet, { userName: 'Updated' })
    assert.deepEqual(nextPatch.customPalette, undefined)
    assert.deepEqual(nextPatch.userName, ['put', 'Updated'])

    // 2. publishLane('hot') with 32 other books makes 0 unrelated store.get calls
    let hotGets = 0
    const appliedHot = Array.from({ length: 32 }, (_, i) => ({
        fileName: `s${i}.pack`, lane: 'hot', epoch: 1, height: 0, canCompact: true, hotBookGen: `other_${i}`
    }))
    const hotRefs = appliedHot.map((a, i) => ({ name: a.fileName, id: 'id_' + i, epoch: 1, lane: 'hot', height: 0, streamId: `s${i}`, pubSeq: 1 }))
    let savedPending = null
    const hotEngine = new SyncV3Engine({
        repo: {
            streamId: 's_me',
            async ensureMeta() { return { libraryId: 'lib_h', endpointGeneration: 'ep', epoch: 1, pubSeqByLane: { hot: 0 } } },
            async getPendingForEndpoint() { return [] },
            async freezeLaneSnapshot() {
                if (hotEngine._frozeOnce) return { stateMap: new Map(), frozenDirtyRevs: [] }
                hotEngine._frozeOnce = true
                return {
                    stateMap: new Map([[canonicalEntityKey(['progress', 'target_bk', 'default', 'read']), editEntity(EMPTY_ENTITY, 'a', { position: ['put', { fraction: 0.5, updatedAt: 10 }] }).state]]),
                    frozenDirtyRevs: [[canonicalEntityKey(['progress', 'target_bk', 'default', 'read']), 1]]
                }
            },
            async persistFrozenPending(row) { savedPending = { ...row, id: 'p_hot', status: 'READY' }; return savedPending },
            async updatePending(_id, ch) { savedPending = { ...savedPending, ...ch }; return savedPending },
            async ackPending() { return { acked: true } },
            async receiveVerifiedPacks(packs) { return { appliedPacks: packs.length, appliedEntities: 0, equivocations: [], packResults: packs.map(p => ({ applied: true, header: p.header, fileName: p.fileName, sha256: p.sha256 })) } }
        },
        store: {
            libraryId: 'lib_h',
            async reserve(_l, n) { return 'id_' + n },
            async get(_l, ref) { if (ref.name.startsWith('s')) { hotGets++; } return hotEngine._lastPut || null },
            async put(_l, name, bytes) { hotEngine._lastPut = bytes; return { id: 'id_' + name, name, verified: true } }
        },
        lock: async (_id, fn) => ({ acquired: true, value: await fn({ signal: new AbortController().signal, assertHeld: async () => {} }) })
    })
    await hotEngine.publishLane('hot', { refs: hotRefs, applied: appliedHot }, {
        core: { libraryId: 'lib_h', endpointGeneration: 'ep', epoch: 1 },
        quarantine: new Set(), signal: new AbortController().signal, assertHeld: async () => {},
        counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
    })
    assert.equal(hotGets, 0, 'publishLane(hot) must skip reading 32 unrelated books using hotBookGen')

    // 3. Duplicate-chunk 8 MiB file -> 1 GET on readBookAsset & Drive sha256Checksum + OneDrive physical id readback + scheduler dedup
    const dupChunk = new Uint8Array(4 * 1024 * 1024).fill(0x5a)
    const blockDigest = await sha256Hex(dupChunk)
    const dupManifest = {
        size: 8 * 1024 * 1024, type: 'application/pdf',
        chunks: [{ $ll3Block: blockDigest, size: dupChunk.byteLength, kind: 'book' }, { $ll3Block: blockDigest, size: dupChunk.byteLength, kind: 'book' }]
    }
    const storedBlocks = new Map()
    let getCalls = 0
    const blockRepo = {
        async getContentBlocks(ds) { return new Map(ds.filter(d => storedBlocks.has(d)).map(d => [d, storedBlocks.get(d)])) },
        async putContentBlocks(bs) { for (const b of bs) storedBlocks.set(b.digest, b) },
        async getPublishedBlockDigests() { return new Set() },
        async markPublishedBlock() {}
    }
    let driveReserveCount = 0
    let driveGetCount = 0
    const driveStore = {
        async reserve() { driveReserveCount++; return 'drv_res_' + driveReserveCount },
        async put(_l, name, bytes, { id }) { return { id, name, size: bytes.byteLength, sha256: blockDigest } },
        async get() { driveGetCount++; return dupChunk }
    }
    let retainedId = null
    await assert.doesNotReject(() => uploadSingleAssetBlock(blockRepo, driveStore, { libraryId: 'lib_d', epoch: 1, endpointGeneration: 'ep' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book', bytes: dupChunk },
        { onReservedId: (_d, id) => { retainedId = id } }))
    assert.equal(driveGetCount, 0, 'Drive sha256Checksum match must skip readback GET')
    assert.equal(retainedId, 'drv_res_1')
    await uploadSingleAssetBlock(blockRepo, driveStore, { libraryId: 'lib_d', epoch: 1, endpointGeneration: 'ep' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book', bytes: dupChunk },
        { reservedId: retainedId })
    assert.equal(driveReserveCount, 1, 'Reusing reservedId must skip reserve()')

    let odGetRef = null
    const odStore = {
        async reserve() { return null },
        async put(_l, name) { return { id: 'od_phys_99', name } },
        async get(_l, ref) { odGetRef = ref; return dupChunk }
    }
    await uploadSingleAssetBlock(blockRepo, odStore, { libraryId: 'lib_o', epoch: 1, endpointGeneration: 'ep' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book' },
        { digest: blockDigest, size: dupChunk.byteLength, kind: 'book', bytes: dupChunk })
    assert.equal(odGetRef?.id, 'od_phys_99', 'OneDrive upload verification must read back using physical item id')

    storedBlocks.clear()
    const readStore = {
        async get() { getCalls++; return dupChunk }
    }
    const reassembled = await readBookAsset(blockRepo, readStore, { libraryId: 'lib_d', epoch: 1, endpointGeneration: 'ep' }, dupManifest)
    assert.equal(reassembled.size, 8 * 1024 * 1024)
    assert.equal(getCalls, 1, '8 MiB duplicate-chunk readBookAsset must do only 1 cloud GET')

    const sched = createSyncScheduler({ acquireLock: async (_k, fn) => ({ acquired: true, value: await fn({}) }) })
    let drainRuns = 0
    const d1 = sched.drainUploads('lib_s', async () => { await new Promise(r => setTimeout(r, 15)); drainRuns++; return { completed: 1 } })
    const d2 = sched.drainUploads('lib_s', async () => { drainRuns++; return { completed: 2 } })
    await Promise.all([d1, d2])
    assert.equal(drainRuns, 1, 'Concurrent drainUploads for same library must deduplicate to 1 run')
})

test('Batch 5 Real IndexedDB Edge Suite: v16 upgrade, retire safety, settings/presets mirror, read-only conflicts, PDF ink versions & op-counts', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const rootDir = join(import.meta.dirname, '..')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-b5-'))
    const mimeMap = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json' }
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return }
        if (u.pathname === '/result') {
            const chunks = []; for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8')); res.writeHead(200); res.end('ok'); return
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            const ext = fp.slice(fp.lastIndexOf('.'))
            const data = await readFile(fp)
            res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
            res.end(data)
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8"><script type="module">
        import * as db from '/js/db.js'
        import { queryActiveConflicts } from '/js/sync-v3/conflicts.js'
        import { makeBookKey, makeHighlightKey, makePdfDrawingKey, makeReadingPresetKey } from '/js/sync-v3/domain.js'
        import { encodePack, decodePack, sha256Hex } from '/js/sync-v3/codec.js'
        import { EMPTY_ENTITY, canonicalEntityKey, editEntity } from '/js/sync-v3/kernel.js'
        import { enqueueBookUpload, processBookUploadQueue } from '/js/sync-v3/upload-queue.js'
        import { executeSyncLifecycle, resetActiveV3SyncEngine } from '/js/syncEngine.js'

        function check(c, m) { if (!c) throw new Error(m) }
        function reqAsync(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) }) }

        try {
            const d = await db.openDB()
            check(d.version >= 16, 'DB_VERSION must be >= 16')
            for (const s of ['sync_dep_dirty', 'sync_block_receipts', 'sync_recovery_blobs']) {
                check(d.objectStoreNames.contains(s), 'Missing store ' + s)
            }
            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_edge_b5' })
            const core = await repo.ensureMeta()

            // 1. Metadata-only book without presence & pruneMissing must preserve book_files; explicit retire removes it
            await new Promise((res, rej) => {
                const tx = d.transaction('book_files', 'readwrite')
                tx.objectStore('book_files').put({ id: 'meta_only_no_pres', blob: new Blob([new Uint8Array([4, 5, 6])]) })
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            const noPresKey = canonicalEntityKey(makeBookKey('meta_only_no_pres'))
            const pkNoPres = await encodePack({
                libraryId: core.libraryId, epoch: core.epoch, lane: 'main', streamId: 's_r', pubSeq: 1,
                stateMap: new Map([[noPresKey, editEntity(EMPTY_ENTITY, 'act_rem', { customTitle: ['put', 'OnlyMetaNoPres'] }).state]])
            })
            await repo.receiveVerifiedPacks([await decodePack(pkNoPres.bytes)], {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            check(Boolean(await db.getBookFile('meta_only_no_pres')), 'Metadata-only book entity without presence must NOT delete local book_files')

            await db.saveBook({ id: 'keep_meta', title: 'KeepMeta', format: 'epub', hasLocalFile: true, blob: new Blob([new Uint8Array([1, 2, 3])]) })
            const metaOnlyKey = canonicalEntityKey(makeBookKey('keep_meta'))
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            check(Boolean(await db.getBookFile('keep_meta')), 'pruneMissing alone must NOT delete local book_files')

            // Explicit live -> retired transition must reclaim book_files
            await db.saveBook({ id: 'exp_ret', title: 'ExpRet', format: 'epub', hasLocalFile: true, blob: new Blob([new Uint8Array([9, 8, 7])]) })
            const retKey = canonicalEntityKey(makeBookKey('exp_ret'))
            const curRetEnt = (await repo.getAllEntitiesMap()).get(retKey)
            const tombSt = editEntity(curRetEnt, 'act_rem', { presence: ['remove'] }).state
            const pkTomb = await encodePack({ libraryId: core.libraryId, epoch: core.epoch, lane: 'main', streamId: 's_r', pubSeq: 3, stateMap: new Map([[retKey, tombSt]]) })
            await repo.receiveVerifiedPacks([await decodePack(pkTomb.bytes)], {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            check(!(await db.getBookFile('exp_ret')), 'Explicit live->retired book transition must delete local book_files')

            // 2. Read-only queryActiveConflicts with depIndexReady=false (0 writes)
            const cKey = canonicalEntityKey(makeHighlightKey('hl_conf'))
            const h1 = editEntity(EMPTY_ENTITY, 'act_c1', { bookId: ['put', 'keep_meta'], presence: ['put', true], note: ['put', 'NoteA'] }).state
            const h2 = editEntity(EMPTY_ENTITY, 'act_c2', { bookId: ['put', 'keep_meta'], presence: ['put', true], note: ['put', 'NoteB'] }).state
            const confHl = { V: [['act_c1', 3], ['act_c2', 3]], P: [...h1.P, ...h2.P] }
            await new Promise((res, rej) => {
                const tx = d.transaction(['sync_entities', 'sync_meta'], 'readwrite')
                tx.objectStore('sync_entities').put({ key: cKey, kind: 'highlight', bookGen: 'keep_meta', lane: 'main', epoch: core.epoch, V: confHl.V, P: confHl.P, stateRev: 1 })
                const mr = tx.objectStore('sync_meta').get('core_meta')
                mr.onsuccess = () => tx.objectStore('sync_meta').put({ ...mr.result, depIndexReady: false })
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            const qConf = await queryActiveConflicts(repo)
            check(qConf.conflicts.length >= 1, 'queryActiveConflicts must detect conflict with depIndexReady=false')
            const metaAfterConf = await reqAsync(d.transaction('sync_meta', 'readonly').objectStore('sync_meta').get('core_meta'))
            check(metaAfterConf.depIndexReady === false, 'queryActiveConflicts must remain strictly read-only')

            // 3. Rating edit with 500 highlights does 0 highlight puts & 0 orphan getAll reads
            const bkOp = await db.getBook('keep_meta') || { id: 'keep_meta', title: 'KeepMeta', format: 'epub' }
            await new Promise((res, rej) => {
                const tx = d.transaction(['sync_entities', 'sync_dep_edges', 'highlights', 'books', 'sync_meta'], 'readwrite')
                const es = tx.objectStore('sync_entities')
                const ds = tx.objectStore('sync_dep_edges')
                const hs = tx.objectStore('highlights')
                tx.objectStore('books').put({ ...bkOp, id: 'keep_meta', rating: 3 })
                es.put({ key: metaOnlyKey, kind: 'book', bookGen: 'keep_meta', lane: 'main', epoch: core.epoch, ...editEntity(EMPTY_ENTITY, 'act_x', { presence: ['put', true], coreMeta: ['put', { title: 'KeepMeta', format: 'epub' }] }).state, stateRev: 1 })
                ds.put({ id: metaOnlyKey + '\\u0000book:keep_meta\\u0000provides', entityKey: metaOnlyKey, depKey: 'book:keep_meta', role: 'provides', epoch: core.epoch })
                for (let i = 0; i < 500; i++) {
                    const hk = canonicalEntityKey(makeHighlightKey('h500_' + i))
                    const hs0 = editEntity(EMPTY_ENTITY, 'act_x', { presence: ['put', true], bookId: ['put', 'keep_meta'], text: ['put', 'T' + i] }).state
                    es.put({ key: hk, kind: 'highlight', bookGen: 'keep_meta', lane: 'main', epoch: core.epoch, ...hs0, stateRev: 1 })
                    ds.put({ id: hk + '\\u0000book:keep_meta\\u0000requires', entityKey: hk, depKey: 'book:keep_meta', role: 'requires', epoch: core.epoch })
                    hs.put({ id: 'h500_' + i, bookId: 'keep_meta', text: 'T' + i })
                }
                const mr = tx.objectStore('sync_meta').get('core_meta')
                mr.onsuccess = () => tx.objectStore('sync_meta').put({ ...mr.result, depIndexReady: 3 })
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            let hlPutCount = 0
            let orphanGetAllCount = 0
            await new Promise((res, rej) => {
                const tx = d.transaction(db.V3_PROJECTION_STORES, 'readwrite')
                const origStore = tx.objectStore.bind(tx)
                tx.objectStore = name => {
                    const st = origStore(name)
                    if (name === 'highlights') {
                        return new Proxy(st, { get(t, p) { return p === 'put' ? (v => { hlPutCount++; return t.put(v) }) : (typeof t[p] === 'function' ? t[p].bind(t) : t[p]) } })
                    }
                    if (name === 'sync_orphan_items') {
                        return new Proxy(st, { get(t, p) { return p === 'getAll' ? (() => { orphanGetAllCount++; return t.getAll() }) : (typeof t[p] === 'function' ? t[p].bind(t) : t[p]) } })
                    }
                    return st
                }
                Promise.resolve(db.applyV3ProjectionsInTx(tx, null, core, {
                    updatedKeys: [metaOnlyKey],
                    bookTransitions: new Map([[metaOnlyKey, { presenceChanged: false, docHashChanged: false }]])
                })).then(() => { tx.oncomplete = res; tx.onerror = () => rej(tx.error) }, rej)
            })
            check(hlPutCount === 0, 'Metadata rating edit must do 0 highlight puts, got ' + hlPutCount)
            check(orphanGetAllCount === 0, 'Incremental projection must do 0 orphan getAll reads, got ' + orphanGetAllCount)

            // 4. 300+ sync_dep_dirty queue test & 2,048 hot freeze isolation
            const manyOps = []
            for (let i = 0; i < 300; i++) {
                manyOps.push({ entityKey: canonicalEntityKey(makeHighlightKey('h300_' + i)), patch: { presence: ['put', true], bookId: ['put', 'b300_' + i], text: ['put', 'S' + i] } })
            }
            await repo.mutate(manyOps)
            const depDirtyCount = await reqAsync(d.transaction('sync_dep_dirty', 'readonly').objectStore('sync_dep_dirty').count())
            check(depDirtyCount >= 300, 'All 300+ dirty dep keys must persist in sync_dep_dirty without 256 cap, got ' + depDirtyCount)

            const hotFreeze = await repo.freezeLaneSnapshot('hot', { bookGen: 'only_nonexistent' })
            check(!hotFreeze || hotFreeze.stateMap.size === 0, 'Hot freeze filtered by bookGen must read cleanly with 0 unrelated rows')

            // 5. snapshotAuthority({ includeBookBlobs: false }) reads 0 book bytes
            const hugeBookBytes = new Uint8Array(4 * 1024 * 1024).fill(0x33)
            const hugeDigest = await sha256Hex(hugeBookBytes)
            await repo.putContentBlocks([{ digest: hugeDigest, size: hugeBookBytes.byteLength, kind: 'book', bytes: hugeBookBytes }])
            const snap = await repo.snapshotAuthority({ includeBookBlobs: false })
            check(!snap.blocks.some(b => b.kind === 'book'), 'snapshotAuthority(includeBookBlobs=false) must omit all book blobs')

            // 6. Bad upload job isolated so next healthy book uploads
            const smallChunk = new Uint8Array(1024).fill(0x21)
            const smallDig = await sha256Hex(smallChunk)
            await repo.putContentBlocks([{ digest: smallDig, size: 1024, kind: 'book', bytes: smallChunk }])
            await db.saveBook({ id: 'bad_bk', title: 'Book with missing upload chunk' })
            await db.saveBook({ id: 'good_bk', title: 'Book with available upload chunk' })
            await enqueueBookUpload(d, core, { bookId: 'bad_bk', manifest: { size: 1024, type: 'application/pdf', chunks: [{ $ll3Block: 'a'.repeat(64), size: 1024, kind: 'book' }] } })
            await enqueueBookUpload(d, core, { bookId: 'good_bk', manifest: { size: 1024, type: 'application/pdf', chunks: [{ $ll3Block: smallDig, size: 1024, kind: 'book' }] } })
            let committedGood = false
            const qRes = await processBookUploadQueue(d, repo, {
                async reserve() { return 'r1' },
                async put(_l, n, _b, { id }) { return { id, name: n, verified: true } }
            }, core, { commitBookAsset: async id => { if (id === 'good_bk') committedGood = true } })
            check(qRes.failed >= 1 && qRes.completed >= 1 && committedGood, 'Bad upload job must isolate so healthy book uploads')

            // 7. Delta readingPresets + settingsEntries shelf bidirectional sync & legacy PDF docHash isolation
            localStorage.setItem('linden_reading_presets', JSON.stringify([{ id: 'keep_p', name: 'KeepMe' }]))
            localStorage.setItem('linden_user_name', 'ReaderAlice')
            await db.syncShelfPreferencesFromStorage()
            const shelfEnt = (await repo.getAllEntitiesMap()).get(canonicalEntityKey(['settings', 'shelf']))
            check(JSON.stringify(shelfEnt?.P || []).includes('ReaderAlice'), 'syncShelfPreferencesFromStorage must write pen name to shelf scope')

            // Legacy PDF docHash isolation (versioned orphan keys + rev mismatch does not steal active documentHash)
            await db.saveBook({ id: 'pdf_v', title: 'Edition B', format: 'pdf', blobRevision: 'rev-B', documentHash: 'doc_B' })
            const pkPdf = await encodePack({
                libraryId: core.libraryId, epoch: core.epoch, lane: 'ink', streamId: 's_pdf', pubSeq: 1,
                stateMap: new Map([[canonicalEntityKey(makePdfDrawingKey('pdf_v', 'rev-A', 0)), editEntity(EMPTY_ENTITY, 'act_i', { branch: ['put', { strokes: [{ id: 's1', points: [[0,0]] }] }] }).state]])
            })
            await repo.receiveVerifiedPacks([await decodePack(pkPdf.bytes)], {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            const drawn = await reqAsync(d.transaction('pdf_drawings', 'readonly').objectStore('pdf_drawings').get(db.buildPdfDrawingKey('pdf_v', 0, { blobRevision: 'rev-A' })))
            check(drawn && drawn.documentHash !== 'doc_B', 'Legacy rev-A drawing must not inherit Edition B doc_B hash')

            // Orphaned PDF drawings for default & rev-A on retired book keep distinct orphan_pdf keys
            const pkOrph = await encodePack({
                libraryId: core.libraryId, epoch: core.epoch, lane: 'ink', streamId: 's_pdf', pubSeq: 2,
                stateMap: new Map([
                    [canonicalEntityKey(makePdfDrawingKey('pdf_ret', 'default', 0)), editEntity(EMPTY_ENTITY, 'act_i', { branch: ['put', { strokes: [{ id: 'sd', points: [[0,0]] }] }] }).state],
                    [canonicalEntityKey(makePdfDrawingKey('pdf_ret', 'rev-A', 0)), editEntity(EMPTY_ENTITY, 'act_i', { branch: ['put', { strokes: [{ id: 'sa', points: [[1,1]] }] }] }).state]
                ])
            })
            await repo.receiveVerifiedPacks([await decodePack(pkOrph.bytes)], {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            const orphans = await reqAsync(d.transaction('sync_orphan_items', 'readonly').objectStore('sync_orphan_items').getAll())
            check(orphans.some(o => o.id === 'orphan_pdf:pdf_ret::default::0') && orphans.some(o => o.id === 'orphan_pdf:pdf_ret::rev-A::0'),
                'Orphaned default & rev-A drawings must keep distinct versioned orphan_pdf keys')

            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('Batch 5 Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})

test('Batch 6 Node: scheduler multi-book/endpoint, readback retry, zero-body upload, warm 4MiB read, v15 hot GET=0 & conflicting seals', async () => {
    // 1. Scheduler queues multiple hot books, uses latest closure, and isolates endpoints
    const sched = createSyncScheduler({ acquireLock: async (_k, fn) => ({ acquired: true, value: await fn({}) }) })
    const calls = []
    let relA
    const gateA = new Promise(r => { relA = r })
    const p1 = sched.scheduleSync('lib::epA', async opts => { calls.push(['A', opts.bookGen, 'c1']); await gateA; return { caller: 'c1', book: opts.bookGen } }, { hotOnly: true, bookGen: 'b1' })
    const p2 = sched.scheduleSync('lib::epA', async opts => { calls.push(['A', opts.bookGen, 'c2']); return { caller: 'c2', book: opts.bookGen } }, { hotOnly: true, bookGen: 'b2' })
    const p3 = sched.scheduleSync('lib::epB', async opts => { calls.push(['B', opts.bookGen, 'c3']); return { caller: 'c3', book: opts.bookGen } }, { hotOnly: true, bookGen: 'b3' })
    relA()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    assert.equal(r1.book, 'b1')
    assert.equal(r2.book, 'b2')
    assert.equal(r3.caller, 'c3')
    assert.ok(calls.some(c => c[1] === 'b1') && calls.some(c => c[1] === 'b2') && calls.some(c => c[0] === 'B'))

    // 2. uploadSingleAssetBlock awaitingVerification retry + uploadAssetReferences skips reading published chunks + warm 4MiB read
    const chunk4 = new Uint8Array(4 * 1024 * 1024).fill(0x7a)
    const dig4 = await sha256Hex(chunk4)
    let blockGets = 0
    let cloudPuts = 0
    let visible = false
    const publishedSet = new Set()
    const memRepo = {
        async getPublishedBlockDigests(_sk, ds) { return new Set(ds.filter(d => publishedSet.has(d))) },
        async getContentBlocks(ds) { blockGets++; return new Map(ds.filter(d => d === dig4).map(d => [d, { digest: dig4, size: chunk4.byteLength, kind: 'book', bytes: chunk4 }])) },
        async putContentBlocks() {},
        async markPublishedBlock(b) { publishedSet.add(b.digest) }
    }
    const delayedStore = {
        async reserve() { return 'phys_wait_1' },
        async put(_l, name) { cloudPuts++; return { id: 'phys_wait_1', name } },
        async get() { return visible ? chunk4 : null }
    }
    await assert.rejects(
        () => uploadSingleAssetBlock(memRepo, delayedStore, { libraryId: 'lib_b6', epoch: 1, endpointGeneration: 'ep' },
            { digest: dig4, size: chunk4.byteLength, kind: 'book' },
            { digest: dig4, size: chunk4.byteLength, kind: 'book', bytes: chunk4 }),
        err => err.retryable === true && err.isAwaitingVerification === true && err.status === 503
    )
    visible = true
    const retryRes = await uploadSingleAssetBlock(memRepo, delayedStore, { libraryId: 'lib_b6', epoch: 1, endpointGeneration: 'ep' },
        { digest: dig4, size: chunk4.byteLength, kind: 'book' }, null, { reservedId: 'phys_wait_1', awaitingVerification: true })
    assert.equal(retryRes.uploaded, true)
    assert.equal(cloudPuts, 1, 'Retry after awaitingVerification visibility must do 0 extra PUT')

    blockGets = 0
    await uploadAssetReferences(memRepo, delayedStore, { libraryId: 'lib_b6', epoch: 1, endpointGeneration: 'ep' },
        [{ digest: dig4, size: chunk4.byteLength, kind: 'book' }, { digest: dig4, size: chunk4.byteLength, kind: 'book' }])
    assert.equal(blockGets, 0, 'Already-published refs must do 0 getContentBlocks reads')

    blockGets = 0
    const dupBlob = await readBookAsset(memRepo, delayedStore, { libraryId: 'lib_b6', epoch: 1, endpointGeneration: 'ep' }, {
        size: 8 * 1024 * 1024, type: 'application/pdf',
        chunks: [{ $ll3Block: dig4, size: chunk4.byteLength, kind: 'book' }, { $ll3Block: dig4, size: chunk4.byteLength, kind: 'book' }]
    })
    assert.equal(dupBlob.size, 8 * 1024 * 1024)
    assert.equal(blockGets, 1, 'Warm duplicate-chunk readBookAsset must query getContentBlocks only once')

    // 3. Historical v15 receipts without hotBookGen trigger 0 store.get calls in publishLane('hot')
    let legacyGets = 0
    const appliedLegacy = Array.from({ length: 32 }, (_, i) => ({ fileName: `v15_${i}.pack`, lane: 'hot', epoch: 1, height: 0, canCompact: true }))
    const refsLegacy = appliedLegacy.map((a, i) => ({ name: a.fileName, id: 'id_' + i, epoch: 1, lane: 'hot', height: 0, streamId: `sv${i}`, pubSeq: 1 }))
    const legEng = new SyncV3Engine({
        repo: {
            streamId: 's_me',
            async ensureMeta() { return { libraryId: 'lib_v15', endpointGeneration: 'ep', epoch: 1, pubSeqByLane: { hot: 0 } } },
            async getPendingForEndpoint() { return [] },
            async freezeLaneSnapshot() {
                if (legEng._done) return { stateMap: new Map(), frozenDirtyRevs: [] }
                legEng._done = true
                return { stateMap: new Map([[canonicalEntityKey(['progress', 'bk_new', 'default', 'read']), editEntity(EMPTY_ENTITY, 'a', { position: ['put', { fraction: 0.4, updatedAt: 1 }] }).state]]), frozenDirtyRevs: [[canonicalEntityKey(['progress', 'bk_new', 'default', 'read']), 1]] }
            },
            async persistFrozenPending(row) { legEng._pend = { ...row, id: 'p_leg', status: 'READY' }; return legEng._pend },
            async updatePending(_id, ch) { legEng._pend = { ...legEng._pend, ...ch }; return legEng._pend },
            async ackPending() { return { acked: true } },
            async receiveVerifiedPacks(ps) { return { appliedPacks: ps.length, appliedEntities: 0, equivocations: [], packResults: ps.map(p => ({ applied: true, header: p.header, fileName: p.fileName, sha256: p.sha256 })) } }
        },
        store: {
            libraryId: 'lib_v15',
            async reserve(_l, n) { return 'id_' + n },
            async get(_l, ref) { if (ref.name.startsWith('v15_')) legacyGets++; return legEng._put || null },
            async put(_l, n, bytes) { legEng._put = bytes; return { id: 'id_' + n, name: n, verified: true } }
        },
        lock: async (_id, fn) => ({ acquired: true, value: await fn({ signal: new AbortController().signal, assertHeld: async () => {} }) })
    })
    await legEng.publishLane('hot', { refs: refsLegacy, applied: appliedLegacy }, {
        core: { libraryId: 'lib_v15', endpointGeneration: 'ep', epoch: 1 },
        quarantine: new Set(), signal: new AbortController().signal, assertHeld: async () => {},
        counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
    })
    assert.equal(legacyGets, 0, 'publishLane(hot) must do 0 GETs for historical v15 rows missing hotBookGen')
})

test('Batch 6 Real IndexedDB Edge Suite: offline delete recovery, receiver baseline pin, jobVersion guard, dual-hash PDF, settings mirror & escalated cold', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const rootDir = join(import.meta.dirname, '..')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-b6-'))
    const mimeMap = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json' }
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return }
        if (u.pathname === '/result') {
            const chunks = []; for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8')); res.writeHead(200); res.end('ok'); return
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            const ext = fp.slice(fp.lastIndexOf('.'))
            const data = await readFile(fp)
            res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
            res.end(data)
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8"><script type="module">
        import * as db from '/js/db.js'
        import { SyncV3Engine } from '/js/sync-v3/engine.js'
        import { encodePack, decodePack, sha256Hex } from '/js/sync-v3/codec.js'
        import { EMPTY_ENTITY, canonicalEntityKey, canonicalJson, editEntity } from '/js/sync-v3/kernel.js'
        import { makeBookKey, makeHighlightKey, makePdfDrawingKey, makeReadingPresetKey, makeSettingsKey } from '/js/sync-v3/domain.js'
        import { enqueueBookUpload, processBookUploadQueue } from '/js/sync-v3/upload-queue.js'
        import { themeCustomizer } from '/js/theme-customizer.js'
        import { readPendingSettingsMirrorInDb } from '/js/sync-v3/local-state.js'

        function check(c, m) { if (!c) throw new Error(m) }
        function reqAsync(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) }) }

        try {
            const d = await db.openDB()
            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_b6_edge' })
            const core = await repo.ensureMeta()

            // 1. Offline highlight delete converges cleanly in ll4 without reappearing
            const bkKey = canonicalEntityKey(makeBookKey('bk_del'))
            const hlKey = canonicalEntityKey(makeHighlightKey('hl_del'))
            const stBk = editEntity(EMPTY_ENTITY, 'act_pub', { presence: ['put', true], coreMeta: ['put', { title: 'DelBook', format: 'epub' }] }).state
            const stHl = editEntity(EMPTY_ENTITY, 'act_pub', { presence: ['put', true], bookId: ['put', 'bk_del'], text: ['put', 'Bye'] }).state
            const pk1 = await encodePack({ libraryId: core.libraryId, lane: 'main', streamId: 's1', pubSeq: 1, stateMap: new Map([[bkKey, stBk], [hlKey, stHl]]) })
            await repo.receiveVerifiedPacks([await decodePack(pk1.bytes)], { extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            await repo.mutate([{ entityKey: hlKey, patch: { presence: ['remove'] } }])
            const pk2 = await encodePack({ libraryId: core.libraryId, lane: 'main', streamId: 's2', pubSeq: 1, stateMap: new Map([[bkKey, stBk]]) })
            const cloudObjs = new Map([
                ['main:' + pk2.fileName, { name: pk2.fileName, id: 'p2', sha256: pk2.sha256, bytes: pk2.bytes, modifiedAt: 1000 }]
            ])
            const cloudStore = {
                libraryId: core.libraryId, deletePolicy: 'VERIFIED_DELETE',
                async reserve(_l, n) { return 'id_' + n },
                async list(l) { return [...cloudObjs.entries()].filter(([k]) => k.startsWith(l + ':')).map(([, v]) => ({ name: v.name, id: v.id, sha256: v.sha256, modifiedAt: v.modifiedAt })) },
                async get(l, r) { return cloudObjs.get(l + ':' + r.name)?.bytes || null },
                async put(l, n, bytes, { id } = {}) { const row = { name: n, id: id || 'id_' + n, sha256: await sha256Hex(bytes), bytes, modifiedAt: 2000 }; cloudObjs.set(l + ':' + n, row); return { id: row.id, name: n, verified: true } }
            }
            const eng = new SyncV3Engine({ repo, store: cloudStore, projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const syncRes = await eng.sync({ force: true })
            check(syncRes.success === true, 'll4 sync must succeed')
            check(!(await db.getHighlightsByBook('bk_del')).some(h => h.id === 'hl_del'), 'Offline deleted highlight must NOT reappear after ll4 sync')

            // 2. jobVersion prevents stale worker from overwriting newer upload version
            const chOld = new Uint8Array(512).fill(1), chNew = new Uint8Array(512).fill(2)
            const dOld = await sha256Hex(chOld), dNew = await sha256Hex(chNew)
            await repo.putContentBlocks([{ digest: dOld, size: 512, kind: 'book', bytes: chOld }, { digest: dNew, size: 512, kind: 'book', bytes: chNew }])
            const curCore = await repo.ensureMeta()
            await db.saveBook({ id: 'ver_bk', title: 'Versioned book', documentHash: 'h_old' })
            await enqueueBookUpload(d, curCore, { bookId: 'ver_bk', manifest: { size: 512, type: 'application/pdf', chunks: [{ $ll3Block: dOld, size: 512, kind: 'book' }] }, expected: { documentHash: 'h_old' } })
            let releaseOldPut, notifyOldPut
            const oldPutting = new Promise(resolve => { releaseOldPut = resolve })
            const oldPutStarted = new Promise(resolve => { notifyOldPut = resolve })
            let firstCall = true
            const raceStore = {
                async reserve() { return 'r1' },
                async put(_l, n, _b, { id }) {
                    if (firstCall) {
                        firstCall = false
                        notifyOldPut()
                        await oldPutting
                    }
                    return { id, name: n, verified: true }
                }
            }
            const staleRun = processBookUploadQueue(d, repo, raceStore, curCore, {
                commitBookAsset: async () => { throw new Error('This book changed while its backup was prepared') }
            })
            await oldPutStarted
            await db.saveBook({ id: 'ver_bk', title: 'Versioned book', documentHash: 'h_new' })
            await enqueueBookUpload(d, curCore, { bookId: 'ver_bk', manifest: { size: 512, type: 'application/pdf', chunks: [{ $ll3Block: dNew, size: 512, kind: 'book' }] }, expected: { documentHash: 'h_new' } })
            releaseOldPut()
            await staleRun
            const qAfter = await reqAsync(d.transaction('sync_upload_queue', 'readonly').objectStore('sync_upload_queue').getAll())
            const verRow = qAfter.find(r => r.bookId === 'ver_bk')
            check(verRow && verRow.expected?.documentHash === 'h_new' && verRow.status === 'queued', 'Stale worker must not overwrite newer upload job')

            // 3. Two content-hash versions of same PDF materialize as two rows and read independently
            await db.saveBook({ id: 'pdf_dh', title: 'DualDH', format: 'pdf', documentHash: 'hash_B' })
            const curE = (await repo.ensureMeta()).epoch
            const inkA = await encodePack({ libraryId: core.libraryId, epoch: curE, lane: 'ink', streamId: 'si', pubSeq: 1,
                stateMap: new Map([[canonicalEntityKey(makePdfDrawingKey('pdf_dh', 'dh:hash_A', 0)), editEntity(EMPTY_ENTITY, 'ai', { branch: ['put', { strokes: [{ id: 'sA', points: [[0,0]] }] }] }).state]]) })
            const inkB = await encodePack({ libraryId: core.libraryId, epoch: curE, lane: 'ink', streamId: 'si', pubSeq: 2,
                stateMap: new Map([[canonicalEntityKey(makePdfDrawingKey('pdf_dh', 'dh:hash_B', 0)), editEntity(EMPTY_ENTITY, 'ai', { branch: ['put', { strokes: [{ id: 'sB', points: [[1,1]] }] }] }).state]]) })
            await repo.receiveVerifiedPacks([await decodePack(inkA.bytes), await decodePack(inkB.bytes)], {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
            const gotA = await db.getPdfPageDrawing('pdf_dh', 0, { documentHash: 'hash_A' })
            const gotB = await db.getPdfPageDrawing('pdf_dh', 0, { documentHash: 'hash_B' })
            check(gotA?.strokes?.[0]?.id === 'sA' && gotB?.strokes?.[0]?.id === 'sB', 'Dual documentHash versions must resolve independently')

            // 4. Per-field shelf merge + durable pending_settings_mirror + palette CSS reset
            await db.setSyncPreferenceScope('shelf', { userName: 'OldName', customPalette: { _active: true, bgPrimary: '#111111' } })
            await db.setSyncPreferenceScope('shelf', { userName: 'NewName', customPalette: { _active: true, bgPrimary: '#111111' } })
            const shRow = (await repo.getAllEntitiesMap()).get(canonicalEntityKey(makeSettingsKey('shelf')))
            check(!shRow.P.some(x => x[2] === 'data'), 'setSyncPreferenceScope must split object fields instead of single data blob')
            themeCustomizer.currentPalette.bgPrimary = '#222222'
            themeCustomizer.isCustomActive = true
            themeCustomizer.applyTheme()
            check(Boolean(themeCustomizer.styleElement && themeCustomizer.styleElement.parentNode), 'Custom theme style should be active before reset')
            localStorage.removeItem('linden_custom_semantic_palette_v1')
            themeCustomizer.load()
            check(!themeCustomizer.styleElement && !themeCustomizer.isCustomActive, 'themeCustomizer.load() must strip CSS when customPalette is removed')

            const pmPre = await readPendingSettingsMirrorInDb(d)
            const rpKey = canonicalEntityKey(makeReadingPresetKey('pre_b6'))
            const pkPre = await encodePack({ libraryId: core.libraryId, epoch: curE, lane: 'main', streamId: 'sp', pubSeq: 1,
                stateMap: new Map([[rpKey, editEntity(EMPTY_ENTITY, 'ap', { presence: ['put', true], data: ['put', { id: 'pre_b6', name: 'DurablePreset' }] }).state]]) })
            await repo.receiveVerifiedPacks([await decodePack(pkPre.bytes)], { extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const pmPost = await readPendingSettingsMirrorInDb(d)
            check(pmPost?.readingPresets?.some(p => p.id === 'pre_b6'), 'pending_settings_mirror must persist preset updates atomically in projection tx')

            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('Batch 6 Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})

test('Batch 7 Node: classifyUploadError classification matrix', async () => {
    assert.equal(classifyUploadError({ status: 403, errorKind: 'rate_limit' }).status, 'paused')
    assert.equal(classifyUploadError({ status: 403, errorKind: 'quota' }).status, 'paused')
    assert.equal(classifyUploadError({ status: 403, errorKind: 'auth' }).status, 'auth_required')
    assert.equal(classifyUploadError({ status: 401 }).status, 'auth_required')
    assert.equal(classifyUploadError({ status: 502 }).status, 'paused')
    assert.equal(classifyUploadError({ status: 400 }).status, 'failed')
})

test('Batches 7–8 Edge Real IndexedDB: interruption, hot I/O, epoch recovery, uploads and settings', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const rootDir = join(import.meta.dirname, '..')
    const profile = await mkdtemp(join(tmpdir(), 'linden-audit-b7-'))
    const mimeMap = { '.html': 'text/html', '.js': 'application/javascript', '.mjs': 'application/javascript', '.css': 'text/css', '.json': 'application/json' }
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return }
        if (u.pathname === '/result') {
            const chunks = []; for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8')); res.writeHead(200); res.end('ok'); return
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            const ext = fp.slice(fp.lastIndexOf('.'))
            const data = await readFile(fp)
            res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
            res.end(data)
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8"><script type="module">
        import * as db from '/js/db.js'
        import { SyncV3Engine } from '/js/sync-v3/engine.js'
        import { encodePack, decodePack, sha256Hex, buildBlobObjectName } from '/js/sync-v3/codec.js'
        import { EMPTY_ENTITY, canonicalEntityKey, canonicalJson, editEntity, joinEntity } from '/js/sync-v3/kernel.js'
        import { makeBookKey, makeHighlightKey, makeSettingsKey } from '/js/sync-v3/domain.js'
        import { prepareNoteContent } from '/js/sync-v3/assets.js'
        import {
            recordPendingSettingsMirrorInTx,
            readPendingSettingsMirrorWithScopeInDb,
            clearPendingSettingsMirrorInDb
        } from '/js/sync-v3/local-state.js'
        import { executeSyncLifecycle, syncEndpointIdentity, getV3SyncEngine } from '/js/syncEngine.js'
        import { runBatch8 } from '/scripts/sync-v3-batch8-browser.mjs'

        function check(c, m) { if (!c) throw new Error(m) }
        function reqAsync(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error) }) }

        try {
            const d = await db.openDB()
            check(d.version === 18, 'Expected DB_VERSION === 18')
            const pendingStore = d.transaction('sync_pending', 'readonly').objectStore('sync_pending')
            check(pendingStore.indexNames.contains('byScopeLane') && pendingStore.indexNames.contains('byScopeLaneStatus'),
                'Expected v17 sync_pending indexes')
            const uploadQueueStore = d.transaction('sync_upload_queue', 'readonly').objectStore('sync_upload_queue')
            check(uploadQueueStore.indexNames.contains('byScope') && uploadQueueStore.indexNames.contains('byScopeNextAttempt'),
                'Expected v18 sync_upload_queue indexes')

            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_b7_edge' })
            const core = await repo.ensureMeta()

            // 1. Self-heal pre-existing durable content_block + clear pendingAssets in single tx with 0 cloud GETs
            const longNote = 'Self heal block content. '.repeat(3500)
            const prepNote = await prepareNoteContent(longNote)
            const bkKey = canonicalEntityKey(makeBookKey('bk_heal'))
            const hlKey = canonicalEntityKey(makeHighlightKey('hl_heal'))
            const pkBk = await encodePack({ libraryId: core.libraryId, lane: 'main', streamId: 'sh1', pubSeq: 1,
                stateMap: new Map([[bkKey, editEntity(EMPTY_ENTITY, 'ah', { presence: ['put', true], coreMeta: ['put', { title: 'HealBook', format: 'epub' }] }).state]]) })
            const pkHl = await encodePack({ libraryId: core.libraryId, lane: 'main', streamId: 'sh1', pubSeq: 2,
                blobs: [{ digest: prepNote.block.digest, size: prepNote.block.size, kind: 'text' }],
                stateMap: new Map([[hlKey, editEntity(EMPTY_ENTITY, 'ah', { presence: ['put', true], bookRef: ['put', { bookGen: 'bk_heal' }], anchor: ['put', { text: 'q' }], note: ['put', prepNote.value] }).state]]) })
            let cloudGets = 0
            const healObjs = new Map([
                ['main:' + pkBk.fileName, { name: pkBk.fileName, id: 'hb', sha256: pkBk.sha256, bytes: pkBk.bytes }],
                ['main:' + pkHl.fileName, { name: pkHl.fileName, id: 'hh', sha256: pkHl.sha256, bytes: pkHl.bytes }]
            ])
            const healStore = {
                libraryId: core.libraryId,
                async list(l) { return [...healObjs.entries()].filter(([k]) => k.startsWith(l + ':')).map(([, v]) => ({ name: v.name, id: v.id, sha256: v.sha256 })) },
                async get(l, r) { cloudGets++; return healObjs.get(l + ':' + r.name)?.bytes || null },
                async put(l, n, bytes, { id } = {}) { const sha = await sha256Hex(bytes); healObjs.set(l + ':' + n, { name: n, id: id || 'i', sha256: sha, bytes }); return { id: id || 'i', name: n, verified: true } },
                async reserve(_l, n) { return 'r_' + n }
            }
            const engHeal = new SyncV3Engine({ repo, store: healStore, projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const firstPass = await engHeal.sync({ force: true })
            check(firstPass.missingAssets === 1, 'Expected missingAssets=1 before block exists')
            // Put block durably into content_blocks directly (simulating interruption right before projection/pendingAssets clear)
            await repo.putContentBlocks([prepNote.block])
            cloudGets = 0
            const secondPass = await engHeal.sync({ force: true })
            check(secondPass.complete === true && secondPass.missingAssets === 0, 'Self-heal pass must finish complete with missingAssets=0')
            check(cloudGets === 0, 'Self-heal must not re-fetch durable block from cloud')
            const healedHl = (await db.getHighlightsByBook('bk_heal')).find(h => h.id === 'hl_heal')
            check(healedHl?.note === longNote, 'Self-heal must materialize the previously unresolved note')

            // 2. Split settings writes preserve sibling keys & scan 0 sync_entities rows
            await db.setSyncPreferenceScope('shelf', { userName: 'OrigName', customPalette: { _active: true, bgPrimary: '#123456' } })
            await db.setSetting('readerSettings', { fontSize: 19 })
            const openScanOrig = IDBObjectStore.prototype.getAll
            let entityScans = 0
            IDBObjectStore.prototype.getAll = function (...args) {
                const req = openScanOrig.apply(this, args)
                if (this.name === 'sync_entities') req.addEventListener('success', () => { entityScans += req.result.length })
                return req
            }
            try { await db.setSyncPreferenceScope('shelf', { userName: 'UpdatedName' }) }
            finally { IDBObjectStore.prototype.getAll = openScanOrig }
            check(entityScans === 0, 'setSyncPreferenceScope must scan 0 sync_entities rows')
            const shState = (await repo.getAllEntitiesMap()).get(canonicalEntityKey(makeSettingsKey('shelf')))
            const shProj = canonicalJson(shState)
            check(shProj.includes('#123456') && shProj.includes('UpdatedName'),
                'Updating userName in shelf settings must preserve untouched customPalette key')

            // 3. Versioned settings mirror guard prevents stale clear
            await new Promise((res, rej) => {
                const tx = d.transaction('sync_meta', 'readwrite')
                Promise.resolve(recordPendingSettingsMirrorInTx(tx, { settingsEntries: [{ scope: 'shelf', data: { userName: 'V1' } }] }, false, core)).then(() => {}, rej)
                tx.oncomplete = res
            })
            const r1 = await readPendingSettingsMirrorWithScopeInDb(d)
            await new Promise((res, rej) => {
                const tx = d.transaction('sync_meta', 'readwrite')
                Promise.resolve(recordPendingSettingsMirrorInTx(tx, { settingsEntries: [{ scope: 'shelf', data: { userName: 'V2' } }] }, false, core)).then(() => {}, rej)
                tx.oncomplete = res
            })
            const clearedOld = await clearPendingSettingsMirrorInDb(d, r1.mirror.version)
            const afterOld = await readPendingSettingsMirrorWithScopeInDb(d)
            check(clearedOld === false && afterOld.mirror?.settingsEntries?.[0]?.data?.userName === 'V2',
                'Stale mirror version must not clear newer pending_settings_mirror')
            check(await clearPendingSettingsMirrorInDb(d, afterOld.mirror.version) === true, 'Matching version must clear mirror')

            // 4. DB v17 idle hot sync: 0 sync_meta write tx, 0 B unrelated sync_pending reads
            const cfg = { enabled: true, providerType: 'webdav', serverUrl: 'https://b7.invalid/dav', username: 'u', password: 'p', remoteDir: 'Test' }
            const prov = { readFile: async () => ({ missing: true }) }
            const epGen = 'ep_' + await sha256Hex(new TextEncoder().encode(syncEndpointIdentity(cfg)))
            await repo.switchEndpoint(epGen, { mode: 'same_library', targetLibraryId: core.libraryId, targetLibraryUid: 'uid_b7' })
            const activeEng = await getV3SyncEngine(cfg, { provider: prov })
            activeEng.store = { libraryId: core.libraryId, list: async () => [], get: async () => null, put: async (_l, n) => ({ name: n, id: n, verified: true }), reserve: async (_l, n) => n }
            const hotCore = await repo.ensureMeta()
            await repo.setSyncOptions({ lastColdSyncAt: Date.now() }, hotCore)
            // Complete one-time first-connect v2 migration flags before measuring steady-state idle hot I/O
            await executeSyncLifecycle(cfg, { provider: prov, hotOnly: true, bookGen: 'none' })
            const settledCore = await repo.ensureMeta()
            await repo.setSyncOptions({ lastColdSyncAt: Date.now() }, settledCore)
            const bigBytes = new Uint8Array(2 * 1024 * 1024)
            await new Promise((res, rej) => {
                const tx = d.transaction('sync_pending', 'readwrite')
                tx.objectStore('sync_pending').put({ id: 'b7-main-4m', libraryId: settledCore.libraryId, endpointGeneration: settledCore.endpointGeneration, epoch: settledCore.epoch, lane: 'main', status: 'FROZEN', bytes: bigBytes })
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            const origTx = IDBDatabase.prototype.transaction
            const origIdxGetAll = IDBIndex.prototype.getAll
            let metaRwTx = 0, pendingBytesRead = 0
            IDBDatabase.prototype.transaction = function (names, mode, opts) {
                const arr = typeof names === 'string' ? [names] : names
                if (this.name === d.name && arr.includes('sync_meta') && mode === 'readwrite') metaRwTx++
                return origTx.call(this, names, mode, opts)
            }
            IDBIndex.prototype.getAll = function (...args) {
                const req = origIdxGetAll.apply(this, args)
                if (this.objectStore.name === 'sync_pending') {
                    req.addEventListener('success', () => { pendingBytesRead += (req.result || []).reduce((s, r) => s + (r.bytes?.byteLength || 0), 0) })
                }
                return req
            }
            let hotRes
            try { hotRes = await executeSyncLifecycle(cfg, { provider: prov, hotOnly: true, bookGen: 'none' }) }
            finally {
                IDBDatabase.prototype.transaction = origTx
                IDBIndex.prototype.getAll = origIdxGetAll
            }
            check(hotRes.success && hotRes.cold === false, 'Expected warm hotOnly sync')
            check(metaRwTx === 0, 'Idle hot sync must run 0 sync_meta readwrite tx, got ' + metaRwTx)
            check(pendingBytesRead === 0, 'Idle hot sync must read 0 bytes of unrelated main pending packs, got ' + pendingBytesRead)

            await runBatch8()
            await fetch('/result', { method: 'POST', body: 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('Batch 7 Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})
