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
    import { AnnotationsDrawerController } from '/js/annotations-drawer-controller.js'
    import { assembleFullBackupData, restoreFullDataBackup } from '/js/backup-service.js'
    import { computeContentHash } from '/js/document-identity.js'
    import { ImportQueue } from '/js/import-queue.js'
    import { platformBridge } from '/js/platformBridge.js'
    import { canonicalEntityKey, EMPTY_ENTITY } from '/js/sync-v3/kernel.js'
    import { makeBookKey, makeCustomListKey, makeHighlightKey, makeListMemberKey, makePdfDrawingKey, makeTranslationKey } from '/js/sync-v3/domain.js'

    function check(value, message) {
        if (!value) throw new Error(message)
    }

    function request(req) {
        return new Promise((resolve, reject) => {
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
        })
    }

    async function checkRestoreAndImport(repo) {
        const bookId = 'restore-book'
        const noteId = 'restore-note'
        const noteKey = canonicalEntityKey(makeHighlightKey(noteId))
        await db.saveBook({ id: bookId, title: 'Restore book', format: 'pdf' })
        await db.saveHighlight({ id: noteId, bookId, text: 'Quote', note: 'Cloud text', updatedAt: 100 })
        await db.saveCustomList({ id: 'restore-list', name: 'Remove me', createdAt: 100 })
        const readNote = async () => (await db.getHighlightsByBook(bookId)).find(note => note.id === noteId)?.note
        const authority = async () => fieldValues((await repo.getAllEntitiesMap()).get(noteKey), 'note')[0]?.value
        const backup = await assembleFullBackupData(db)
        backup.highlights = [{ id: noteId, bookId, text: 'Quote', note: 'Restored text', updatedAt: 200 }]
        backup.customLists = []
        backup.deletedRecords.push({ id: 'restore-list', type: 'custom_list', deletedAt: Date.now() + 1000 })
        let rejected = false
        try {
            await restoreFullDataBackup(backup, db, () => { throw new Error('Restore settings fixture') })
        } catch (error) {
            rejected = error.message === 'Restore settings fixture'
        }
        check(rejected && await readNote() === 'Cloud text' && await authority() === 'Cloud text', 'Failed restore escaped the journal')
        check((await db.getAllCustomLists()).some(list => list.id === 'restore-list'), 'Failed restore removed a list')

        const restored = await restoreFullDataBackup(backup, db)
        check(restored.restoredHighlights === 1 && await readNote() === 'Restored text' && await authority() === 'Restored text',
            'Restored note was not committed to v3 authority')
        const core = await repo.ensureMeta()
        const unrelated = editEntity(EMPTY_ENTITY, 'restore-peer', {
            presence: ['put', true], coreMeta: ['put', { title: 'Unrelated book', format: 'epub' }]
        }).state
        const wire = await encodePack({ libraryId: core.libraryId, lane: 'main', streamId: 'restore-peer',
            pubSeq: 1, stateMap: new Map([[canonicalEntityKey(makeBookKey('unrelated-book')), unrelated]]) })
        const result = await repo.receiveVerifiedPacks([await decodePack(wire.bytes)], { ...core,
            extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
        check(result.appliedPacks === 1 && await readNote() === 'Restored text', 'Unrelated sync reverted the restored note')
        check(!(await db.getAllCustomLists()).some(list => list.id === 'restore-list'), 'Canonical tombstone left a deleted list active')

        const oldEdition = new Blob(['Earlier edition'])
        const localEdition = new Blob(['A second edition'])
        const firstHash = await computeContentHash(oldEdition)
        const secondHash = await computeContentHash(localEdition)
        const survivingId = 'same-id-other-edition'
        const deletedId = 'same-id-same-edition'
        await db.saveBook({ id: survivingId, title: 'Second edition', format: 'txt', documentHash: secondHash, blob: localEdition })
        await db.saveBook({ id: deletedId, title: 'First edition', format: 'txt', documentHash: firstHash, blob: oldEdition })
        const deletedAt = Date.now() + 1000
        await restoreFullDataBackup({ format: 'linden-leaf-full-backup', schemaVersion: 4,
            deletedRecords: [survivingId, deletedId].map(id => ({ id, type: 'book', documentHash: firstHash, deletedAt })) }, db)
        check((await db.getBook(survivingId))?.documentHash === secondHash && await db.hasBookFileBlob(survivingId),
            'A deletion record for another edition removed local metadata or its file')
        check(!await db.getBook(deletedId) && !await db.hasBookFileBlob(deletedId),
            'A scoped backup deletion did not remove the matching file')
        const editions = await repo.getAllEntitiesMap()
        check(fieldValues(editions.get(canonicalEntityKey(makeBookKey(survivingId))), 'presence').length === 1,
            'Restoring a deletion for another edition retired the surviving sync entity')

        const imported = new ImportQueue({ maxConcurrent: 1 })
        const txt = new File(['An ordinary book.'], 'audit-import.txt', { type: 'text/plain' })
        const [recent] = await imported.enqueueAndWait([{ file: txt, filename: txt.name, isRecentOnly: true }])
        const [shelf] = await imported.enqueueAndWait([txt])
        check(recent.status === 'succeeded' && shelf.status === 'succeeded' && shelf.bookId === recent.bookId &&
            !(await db.getBook(shelf.bookId)).isRecentOnly, 'Explicit import failed to promote the recent book')

        let started, finishRead
        const reading = new Promise(resolve => { started = resolve })
        const originalRead = platformBridge.readFileBuffer
        platformBridge.readFileBuffer = () => {
            started()
            return new Promise(resolve => { finishRead = resolve })
        }
        try {
            const pending = imported.enqueueAndWait([{ filePath: 'audit-cancel.txt', filename: 'audit-cancel.txt' }])
            await reading
            imported.cancelAll()
            finishRead(new TextEncoder().encode('Some text.').buffer)
            const [cancelled] = await pending
            check(cancelled.status === 'cancelled' && cancelled.phase === 'cancelled', 'Import cancellation never reached a terminal state')
        } finally {
            platformBridge.readFileBuffer = originalRead
        }

        const drawer = new AnnotationsDrawerController({})
        const source = [{ page: 0, subtype: 'ink', inkStrokes: [[[0.25, 0.5], [0.6, 0.7]]], color: '#123456', opacity: 0.6, inkWidth: 3 }]
        const first = await drawer._importPdfEmbeddedAnnotations(bookId, {}, source)
        const repeat = await drawer._importPdfEmbeddedAnnotations(bookId, {}, source)
        const drawing = await db.getPdfPageDrawing(bookId, 0)
        check(first.count === 1 && repeat.count === 0 && drawing.strokes.length === 1 && drawing.strokes[0].points[1][1] === 0.7,
            'PDF embedded ink was not imported as an idempotent stroke')

        const coreMeta = await repo.ensureMeta()
        const inkBackup = await assembleFullBackupData(db)
        check(inkBackup.drawings.every(d => d.inkObservation === undefined && d.syncStrokes === undefined),
            'Backup export leaked internal Sync v3 ink metadata')
        const page0Backup = inkBackup.drawings.find(d => d.bookId === bookId && d.pageIndex === 0)
        check(Boolean(page0Backup), 'Backup omitted PDF drawing')
        const page0Key = canonicalEntityKey(makePdfDrawingKey(bookId, 'default', 0))
        page0Backup.strokes = [{ tool: 'pen', color: '#ef4444', width: 3, points: [[0.2, 0.2], [0.4, 0.4]] }]
        page0Backup.updatedAt = Date.now() + 500
        page0Backup.inkObservation = {
            entityKey: page0Key,
            libraryId: coreMeta.libraryId,
            sourceDrawingId: page0Backup.id,
            observedDotsByField: { branch: [['stale-actor', 99]] },
            syncStrokes: []
        }
        page0Backup.syncStrokes = []

        const ghostListId = 'ghost-list'
        const ghostTransKey = makeTranslationKey(bookId, 'v-ghost', 'p1')
        const ghostDrawingKey = makePdfDrawingKey(bookId, 'default', 2)
        await repo.mutate([
            { entityKey: makeCustomListKey(ghostListId), patch: { presence: ['put', true], name: ['put', 'Ghost'], description: ['put', ''], createdAt: ['put', 1] } },
            { entityKey: makeListMemberKey(ghostListId, bookId), patch: { presence: ['put', true], order: ['put', 0] } },
            { entityKey: ghostTransKey, patch: {
                variantMeta: ['put', { variantKey: 'v-ghost', chapterSourceKey: 'ch-ghost', contentHash: '', sourceHash: null, parserVersion: 1, targetLanguage: 'zh', promptVersion: 1, modelPolicy: null, totalParagraphs: 1 }],
                machine: ['put', { translation: '译文', sourceText: 'Hello', sourceHash: '', status: 'completed', model: null, updatedAt: 1 }]
            } },
            { entityKey: ghostDrawingKey, patch: { branch: ['put', { strokes: [{ points: [[0.1, 0.1], [0.2, 0.2]] }], cleared: false }] } }
        ])
        const tombstoneNow = Date.now() + 1000
        inkBackup.deletedRecords.push(
            { id: 'key:alias-skip-1', type: 'book', deletedAt: tombstoneNow },
            { id: 'docHash:sha256-skip-1', type: 'book', deletedAt: tombstoneNow },
            { id: ghostListId, type: 'custom_list', deletedAt: tombstoneNow },
            { id: bookId + '::ch-ghost', type: 'chapter_translation', deletedAt: tombstoneNow },
            { id: bookId + '_page_2', type: 'pdf_drawing', deletedAt: tombstoneNow }
        )

        await restoreFullDataBackup(inkBackup, db)
        const restoredObs = await db.observePdfPageDrawing(bookId, 0)
        check(restoredObs.record?.inkObservation?.observedDotsByField?.branch?.[0]?.[0] !== 'stale-actor',
            'Backup restore retained stale inkObservation')
        await db.clearPdfPageDrawing(bookId, 0, true, Date.now(), {}, restoredObs.observation)
        const clearedPage0 = await db.getPdfPageDrawing(bookId, 0)
        const page0Branches = fieldValues((await repo.getAllEntitiesMap()).get(page0Key), 'branch')
        check(clearedPage0?.cleared === true && (clearedPage0?.strokes?.length || 0) === 0 && page0Branches.length === 1,
            'Clearing restored PDF drawing left concurrent strokes un-cleared')

        const postEntities = await repo.getAllEntitiesMap()
        check(!postEntities.has(canonicalEntityKey(makeBookKey('key:alias-skip-1'))) &&
            !postEntities.has(canonicalEntityKey(makeBookKey('docHash:sha256-skip-1'))),
            'Alias book tombstones created spurious book entities')
        check(fieldValues(postEntities.get(canonicalEntityKey(makeListMemberKey(ghostListId, bookId))), 'presence').length === 0 &&
            fieldValues(postEntities.get(canonicalEntityKey(makeCustomListKey(ghostListId))), 'presence').length === 0,
            'Absent deleted custom_list tombstone did not retire list_member authority')
        const transEntity = postEntities.get(canonicalEntityKey(ghostTransKey))
        check(fieldValues(transEntity, 'machine').length === 0 && fieldValues(transEntity, 'variantMeta').length === 0,
            'Absent deleted chapter_translation tombstone did not clear translation authority')
        const ghostDrawBranch = fieldValues(postEntities.get(canonicalEntityKey(ghostDrawingKey)), 'branch')
        check(ghostDrawBranch.length === 1 && ghostDrawBranch[0].value?.cleared === true && ghostDrawBranch[0].value?.strokes?.length === 0,
            'Absent deleted pdf_drawing tombstone did not clear drawing authority')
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
        const header = { libraryId: 'linden', lane: 'ink', streamId: 'foreign', schemaMinor: 1 }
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
        const pendingStore = nativeDb.transaction('sync_pending').objectStore('sync_pending')
        const uploadStore = nativeDb.transaction('sync_upload_queue').objectStore('sync_upload_queue')
        check(nativeDb.version === 18 && nativeDb.objectStoreNames.contains('sync_events') &&
            nativeDb.objectStoreNames.contains('local_book_visibility') && nativeDb.objectStoreNames.contains('sync_recovery_state') &&
            nativeDb.objectStoreNames.contains('sync_dep_dirty') && nativeDb.objectStoreNames.contains('sync_block_receipts') &&
            nativeDb.objectStoreNames.contains('sync_recovery_blobs') &&
            pendingStore.indexNames.contains('byScopeLane') && pendingStore.indexNames.contains('byScopeLaneStatus') &&
            uploadStore.indexNames.contains('byScope') && uploadStore.indexNames.contains('byScopeNextAttempt'),
            'v18 store upgrade failed')
        const tombstones = nativeDb.transaction('deleted_records').objectStore('deleted_records')
        const migrated = await request(tombstones.get(['highlight', 'old-highlight']))
        check(migrated?.type === 'highlight', 'v12 tombstone was not migrated')

        const repo = db.getSyncRepository()
        await repo.ensureMeta({ libraryId: 'linden' })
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
        await checkRestoreAndImport(repo)

        const previous = await repo.ensureMeta()
        const encoded = await encodeAuthoritySnapshot(await repo.snapshotAuthority())
        const snapshot = await decodeAuthoritySnapshot(encoded.bytes)
        const restoredLib = await repo.restoreAuthority(snapshot, {
            projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
        })
        check(restoredLib.libraryId !== previous.libraryId && restoredLib.installActor !== previous.installActor,
            'Restoring authority backup must allocate a fresh library identity and writer')
        check((await actual()).join(',') === 'editor,peer', 'Authority backup restore discarded active conflict candidates')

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
    } else if (/^\/(?:js|foliate-js-main)\/[a-z0-9_./-]+\.js$/i.test(path)) {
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
        '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
        '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
        'http://127.0.0.1:' + server.address().port
    ], { stdio: 'ignore', windowsHide: true })
    child.once('error', error => finish(error.message))
    child.once('exit', code => finish('Chromium exited before completing the test: ' + code))
    timeout = setTimeout(() => finish('Browser IndexedDB test timed out'), 45000)
    const verdict = await result
    assert.equal(verdict, 'PASS', verdict)
    console.log('Real IndexedDB: migration, stale edits, ink closure and ACK, rollback, backup restore, import, and two-window locks passed.')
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
