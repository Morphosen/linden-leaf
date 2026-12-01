import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const browser = process.env.LINDEN_CHROMIUM_PATH || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome'
].find(existsSync)
assert.ok(browser, 'Set LINDEN_CHROMIUM_PATH to a Chromium browser executable')
const profile = await mkdtemp(join(tmpdir(), 'linden-indexeddb-test-'))

const page = String.raw`
<!doctype html>
<meta charset="utf-8">
<script type="module">
    import * as db from '/js/db.js'
    import { acquireSyncLock } from '/js/sync-v3/locks.js'
    import { editEntity, fieldValues } from '/js/sync-v3/kernel.js'
    import { decodeAuthoritySnapshot, encodeAuthoritySnapshot } from '/js/sync-v3/migration.js'
    import { upgradeDbToV13 } from '/js/sync-v3/repository.js'
    import { decodePack, encodePack, parsePackObjectName } from '/js/sync-v3/codec.js'
    import { encodeInkBranch, InkEventWriter, iterateInkBranch, keyOfInkEvent } from '/js/sync-v3/ink.js'
    import { SyncV3Engine } from '/js/sync-v3/engine.js'
    import { PdfDrawingController } from '/js/pdf-drawing-controller.js'

    function check(value, message) {
        if (!value) throw new Error(message)
    }

    function request(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
    }

    async function checkInk(repo, nativeDb) {
        const bookId = 'ink-book'
        await db.saveBook({ id: bookId, title: 'Ink book', format: 'pdf' })
        const marker = { tool: 'marker', color: 'rgba(250, 204, 21, 0.45)', width: 20, points: [[0.3, 0.5], [0.7, 0.5]] }
        const start = await db.observePdfPageDrawing(bookId, 0)
        const one = await db.appendPdfDrawingStroke(bookId, 0, marker, {}, start.observation)
        const two = await db.appendPdfDrawingStroke(bookId, 0, marker, {}, one.observation)
        check(two.strokes.length === 2 && two.strokes[0].id !== two.strokes[1].id, 'Identical marker gestures were deduplicated')

        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 100
        const ctx = canvas.getContext('2d')
        const controller = new PdfDrawingController({})
        controller.drawSingleStrokeOnCanvas(ctx, two.strokes[0], 100, 100)
        const alpha = ctx.getImageData(50, 50, 1, 1).data[3]
        controller.drawSingleStrokeOnCanvas(ctx, two.strokes[1], 100, 100)
        check(ctx.getImageData(50, 50, 1, 1).data[3] > alpha && alpha > 0, 'Canvas did not composite both marker events')

        const objects = new Map()
        let loseAck = false
        let hidden = null
        const store = {
            libraryId: 'linden', deletePolicy: 'NO_AUTO_DELETE',
            async list(lane) { return [...objects.values()].filter(row => row.lane === lane) },
            async reserve(_lane, name) { return name },
            async put(lane, name, bytes) {
                const ref = { lane, name, id: name, bytes, size: bytes.length }
                objects.set(name, ref)
                if (loseAck && lane === 'ink') { hidden = name; loseAck = false }
                return ref
            },
            async get(_lane, ref) {
                if (hidden === ref.name) { hidden = null; return null }
                return objects.get(ref.name)?.bytes || null
            }
        }
        const engine = new SyncV3Engine({ repo, store, projectionStores: db.V3_PROJECTION_STORES,
            projectionWriter: db.applyV3ProjectionsInTx, inkPromotionPolicy: { enterStrokes: 3, retainStrokes: 2, compressedBytes: 65536 } })
        await engine.sync({ force: true })
        const inkPacks = () => [...objects.values()].filter(row => row.lane === 'ink')
        const first = await decodePack(inkPacks()[0].bytes)
        check(first.ink.I.size === 2 && first.ink.G.size === 0, 'Small page was promoted')

        const pageKey = two.observation.entityKey
        const peer = new InkEventWriter('a'.repeat(32))
        const third = peer.create(pageKey, marker)
        const value = encodeInkBranch([...iterateInkBranch(two.observation.branch), third.eventId])
        const progressed = editEntity(first.stateMap.get(pageKey), 'foreign-artist', { branch: ['put', value] }).state
        const header = { libraryId: 'linden', epoch: 1, lane: 'ink', streamId: 'foreign', schemaMinor: 1 }
        const thin = await encodePack({ ...header, pubSeq: 1, stateMap: new Map([[pageKey, progressed]]),
            ink: { I: new Map([[keyOfInkEvent(third), third]]), G: new Map() } })
        const addRemote = packed => objects.set(packed.fileName, { lane: 'ink', name: packed.fileName, id: packed.fileName, bytes: packed.bytes })
        addRemote(thin)
        const blocked = await engine.sync({ force: true })
        check(blocked.deferred === 1, 'The thin pack was not persistently deferred')
        check((await db.getPdfPageDrawing(bookId, 0)).strokes.length === 2, 'Missing ink blanked the last readable page')
        check(!(await repo.getAppliedObjectsForEndpoint()).some(row => row.sha256 === thin.sha256), 'Unresolved ink was marked applied')
        const unresolvedBackup = await decodeAuthoritySnapshot((await encodeAuthoritySnapshot(await repo.snapshotAuthority())).bytes)
        check(unresolvedBackup.objects.some(row => row.sha256 === thin.sha256 && row.unresolvedInk?.states.length), 'Backup omitted unresolved ink')

        const promotion = await encodePack({ ...header, pubSeq: 2, stateMap: first.stateMap, ink: { G: first.ink.I, I: new Map() } })
        addRemote(promotion)
        const pulled = await engine.sync({ force: true })
        check(pulled.deferred === 0 && (await db.getPdfPageDrawing(bookId, 0)).strokes.length === 3, 'Late promoted events did not resolve the page')
        const inputs = await repo.getInkPublicationInputs(new Map([[pageKey, progressed]]), await repo.ensureMeta())
        check(inputs.durablePromotions.size === 0 && inputs.known.size === 2, 'Foreign read conferred a local promotion ACK')

        // The token was captured before the foreign append reached the screen.
        await db.clearPdfPageDrawing(bookId, 0, true, Date.now(), {}, two.observation)
        const cleared = fieldValues((await repo.getAllEntitiesMap()).get(pageKey), 'branch')
        check(cleared.length === 2 && cleared.some(row => row.actor === 'foreign-artist'), 'Clear removed a branch it had never displayed')

        for (let i = 0; i < 3; i++) await db.appendPdfDrawingStroke(bookId, 1, marker)
        loseAck = true
        check((await engine.sync({ force: true })).deferred > 0, 'Lost ACK did not defer publication')
        const pending = (await repo.getPendingForEndpoint()).find(row => row.lane === 'ink')
        check(pending.promotedInkKeys.length > 0 && !(await repo.ackPending(pending.id)).acked, 'An unknown ACK promoted events')
        await engine.sync({ force: true })
        check(!(await repo.getPendingForEndpoint()).some(row => row.lane === 'ink'), 'Verified exact readback did not ACK the publication')
        const appended = await db.appendPdfDrawingStroke(bookId, 1, marker)
        await engine.sync({ force: true })
        const latest = inkPacks().filter(row => parsePackObjectName(row.name).streamId === repo.streamId)
            .sort((a, b) => parsePackObjectName(b.name).pubSeq - parsePackObjectName(a.name).pubSeq)[0]
        const decoded = await decodePack(latest.bytes)
        check(decoded.ink.G.size === 1 && decoded.ink.I.size === 0 && !decoded.ink.standalone, 'Confirmed large page did not publish only its new event')

        const event = peer.create(appended.observation.entityKey, marker)
        await repo.mutate([{ entityKey: appended.observation.entityKey,
            patch: { branch: ['put', encodeInkBranch([event.eventId])] } }], {
            inkEvents: [event], projectionWriter() { throw new Error('ink-abort') }
        }).then(() => { throw new Error('Ink write did not abort') }, error => check(error.message === 'ink-abort', error.message))
        const events = nativeDb.transaction('sync_events').objectStore('sync_events')
        check(!(await request(events.get(keyOfInkEvent(event)))), 'Ink payload survived an aborted authority transaction')
        check((await db.getPdfPageDrawing(bookId, 1)).strokes.length === 4, 'Aborted ink changed the projection')
    }

    async function test() {
        const legacy = indexedDB.open('UniversalReaderDB', 12)
        legacy.onupgradeneeded = () => legacy.result
            .createObjectStore('deleted_records', { keyPath: 'id' })
            .put({ id: 'old-highlight', type: 'highlights', deletedAt: 1 })
        const v12 = await request(legacy)
        v12.close()
        const upgrade = indexedDB.open('UniversalReaderDB', 13)
        upgrade.onupgradeneeded = () => upgradeDbToV13(upgrade.result, upgrade.transaction, 12)
        const v13 = await request(upgrade)
        v13.close()

        const nativeDb = await db.openDB()
        check(nativeDb.version === 14 && nativeDb.objectStoreNames.contains('sync_events'), 'v13 ink store upgrade failed')
        const tombstones = nativeDb.transaction('deleted_records').objectStore('deleted_records')
        const migrated = await request(tombstones.get(['highlight', 'old-highlight']))
        check(migrated?.type === 'highlight', 'v12 tombstone was not migrated')

        const repo = db.getSyncRepository()
        await repo.setActorMode('strict')
        const original = { id: 'h1', bookId: 'b1', text: 'Example', note: 'first' }
        await db.saveHighlightsBatch([original, { ...original, note: 'second' }])
        const token = await db.openHighlightEditorToken('h1', ['note'])
        check(token.baselineValues.note.length === 1 && token.baselineValues.note[0].value === 'second', 'Repeated writes lost order')

        const peer = db.createSyncRepository({ actorMode: 'strict' })
        const remote = await peer.mutate([{ entityKey: token.entityKey, patch: { note: ['put', 'peer'] } }])
        check(remote.actor !== token.baselineValues.note[0].actor, 'Strict actor was reused across writers')
        await db.commitHighlightEditorToken(token, { note: ['put', 'editor'] }, { recordPatch: { note: 'editor' } })
        const actual = async () => fieldValues((await repo.getAllEntitiesMap()).get(token.entityKey), 'note').map(x => x.value).sort()
        check((await actual()).join(',') === 'editor,peer', 'A stale editor discarded an unseen note')

        let aborted = false
        try {
            await repo.mutate([{ entityKey: token.entityKey, patch: { note: ['put', 'partial'] } }], {
                extraStores: ['highlights'],
                projectionWriter(tx) {
                    tx.objectStore('highlights').put({ ...original, note: 'partial' })
                    throw new Error('Injected abort')
                }
            })
        } catch (error) {
            aborted = error.message === 'Injected abort'
        }
        check(aborted && (await actual()).join(',') === 'editor,peer', 'Native IndexedDB failed to roll back CRDT writes')
        check((await db.getAllHighlights())[0].note === 'editor', 'Native IndexedDB failed to roll back projection')

        await checkInk(repo, nativeDb)

        const previous = await repo.ensureMeta()
        const encoded = await encodeAuthoritySnapshot(await repo.snapshotAuthority())
        const snapshot = await decodeAuthoritySnapshot(encoded.bytes)
        const updated = await repo.advanceEpoch(2, snapshot, { initialize: true, backupName: 'verified-browser-fixture' })
        check(updated.epoch === 2 && updated.installActor !== previous.installActor, 'Epoch rotation must assign a new writer')
        const archived = await request(nativeDb.transaction('sync_meta').objectStore('sync_meta').getAll())
        check(archived.some(row => row.key.startsWith('epoch_archive:') && row.entities.length), 'The previous epoch was not retained')
        check((await actual()).join(',') === 'editor,peer', 'Epoch rotation discarded active conflict candidates')

        const frame = document.createElement('iframe')
        const ready = new Promise(resolve => frame.addEventListener('load', resolve, { once: true }))
        frame.src = '/peer'
        document.body.append(frame)
        await ready
        for (const fallback of [false, true]) {
            const options = { navigatorLocks: fallback ? null : undefined }
            const name = fallback ? 'lease-case' : 'web-lock-case'
            const result = await acquireSyncLock(name, async () => {
                const competing = await frame.contentWindow.tryLock(name, fallback)
                check(!competing.acquired, 'Second window acquired a held lock')
            }, options)
            check(result.acquired && (await frame.contentWindow.tryLock(name, fallback)).acquired, 'Lock was not released')
        }
    }

    try {
        await test()
        await fetch('/result', { method: 'POST', body: 'PASS' })
    } catch (error) {
        await fetch('/result', { method: 'POST', body: String(error.stack || error) })
    }
</script>
`

const peer = `
<!doctype html>
<script type="module">
    import { acquireSyncLock } from '/js/sync-v3/locks.js'
    window.tryLock = (name, fallback) => acquireSyncLock(name, () => true, {
        navigatorLocks: fallback ? null : undefined
    })
</script>
`

let finish
const result = new Promise(resolve => { finish = resolve })
const server = createServer(async (request, response) => {
    const path = new URL(request.url, 'http://localhost').pathname
    if (path === '/result' && request.method === 'POST') {
        let body = ''
        for await (const chunk of request) body += chunk
        response.end('OK')
        finish(body)
    } else if (path === '/' || path === '/peer') {
        response.setHeader('Content-Type', 'text/html')
        response.end(path === '/' ? page : peer)
    } else if (/^\/js\/[a-z0-9_./-]+\.js$/i.test(path)) {
        try {
            response.setHeader('Content-Type', 'text/javascript')
            response.end(await readFile(new URL('..' + path, import.meta.url)))
        } catch (error) {
            response.writeHead(404).end()
            console.error(error.message)
        }
    } else {
        response.writeHead(404).end()
    }
})
let child
let timeout
try {
    await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
    })
    child = spawn(browser, [
        '--headless=new', '--no-first-run', '--disable-background-networking',
        '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
        'http://127.0.0.1:' + server.address().port
    ], { stdio: 'ignore', windowsHide: true })
    child.once('error', error => finish(error.message))
    child.once('exit', code => finish('Chromium exited before completing the test: ' + code))
    timeout = setTimeout(() => finish('Browser IndexedDB test timed out'), 25000)
    const verdict = await result
    assert.equal(verdict, 'PASS', verdict)
    console.log('Real IndexedDB: v14 migration, stale edits, ink closure and ACK, Canvas alpha, atomic rollback, backup, and two-window locks passed.')
} finally {
    clearTimeout(timeout)
    server.closeAllConnections()
    server.close()
    if (child?.pid && child.exitCode === null) {
        await new Promise(resolve => {
            child.once('exit', resolve)
            child.kill()
        })
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 5 })
}
