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
    import { fieldValues } from '/js/sync-v3/kernel.js'
    import { decodeAuthoritySnapshot, encodeAuthoritySnapshot } from '/js/sync-v3/migration.js'

    function check(value, message) {
        if (!value) throw new Error(message)
    }

    function request(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
    }

    async function test() {
        const legacy = indexedDB.open('UniversalReaderDB', 12)
        legacy.onupgradeneeded = () => legacy.result
            .createObjectStore('deleted_records', { keyPath: 'id' })
            .put({ id: 'old-highlight', type: 'highlights', deletedAt: 1 })
        const v12 = await request(legacy)
        v12.close()

        const nativeDb = await db.openDB()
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
    console.log('Real IndexedDB: migration, strict actors, stale edits, abort, backup, epoch archive, and two-window locks passed.')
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
