import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { EXTRACTOR_VERSION, FullTextSearchEngine, tokenizeText } from '../js/fulltext-search.js'
import { OpdsBrowser, parseOpdsFeed, opdsFilename } from '../js/opds-browser.js'
import { registerOfflineShell } from '../js/pwa-register.js'
import { makeStreamingTXT, makeTXT } from '../foliate-js-main/txt.js'
import { platformBridge, safeExternalUrl } from '../js/platformBridge.js'

test('startup hydration ignores a retired manual system palette and preserves green and e-ink', () => {
    const script = readFileSync(new URL('../js/boot-hydrate.js', import.meta.url), 'utf8')
    const hydrate = theme => {
        const attrs = {}
        runInNewContext(script, {
            window: { innerWidth: 1024, matchMedia: () => ({ matches: true }) },
            navigator: { language: 'en', userAgent: 'Desktop' },
            localStorage: { getItem: key => ({ linden_leaf_theme_mode: 'manual', linden_leaf_theme: theme }[key]) },
            document: {
                documentElement: { dataset: {}, style: {}, setAttribute: (key, value) => { attrs[key] = value } },
                body: { style: {} },
                addEventListener() {},
            },
        })
        return attrs['data-theme']
    }
    assert.equal(hydrate('system'), 'black')
    assert.equal(hydrate('green'), 'green')
    assert.equal(hydrate('eink'), 'eink')
})

test('PDF link policy rejects non-browser schemes and accepts ordinary external URLs', () => {
    assert.equal(safeExternalUrl(' https://example.test/reader#chapter-2 '), 'https://example.test/reader#chapter-2')
    assert.equal(safeExternalUrl('mailto:reader@example.test'), 'mailto:reader@example.test')
    assert.equal(safeExternalUrl('file:///example.pdf'), null)
    assert.equal(safeExternalUrl('mailto:'), null)
    assert.equal(safeExternalUrl('/unexpected-relative-link'), null)
})

test('Android exports stored book bytes in bounded chunks and releases the staged file after the result', async () => {
    const previousWindow = globalThis.window
    const previousInvoke = platformBridge._invokeTauri
    const events = []
    let fail = false
    globalThis.window = { __TAURI__: {}, __TAURI_PLATFORM__: 'android' }
    platformBridge._invokeTauri = async (name, args) => {
        events.push([name, args])
        if (name === 'android_export_book_file') {
            if (fail) throw new Error('fixture export error')
            return { success: true }
        }
        return args.offset && args.data ? '/fixture/books/exports/book.epub' : null
    }
    const chunkSize = 256 * 1024
    const book = new Blob([new Uint8Array(chunkSize + 1)])
    try {
        const capabilities = platformBridge.getCapabilities()
        assert.ok(capabilities.hasContentUriSupport && capabilities.hasPersistentUriPermission && capabilities.hasSecureStorage)
        assert.deepEqual(await platformBridge.exportBookBlob(book, 'book.epub', true), { success: true })
        assert.deepEqual(events.slice(0, 2).map(([, args]) => [args.offset, Buffer.from(args.data, 'base64').length]),
            [[0, chunkSize], [chunkSize, 1]])
        assert.equal(events[2][1].filePath, '/fixture/books/exports/book.epub')
        assert.equal(events[3][1].data, null)
        fail = true
        await assert.rejects(platformBridge.exportBookBlob(book, 'book.epub'), /fixture export error/)
        assert.equal(events.at(-1)[1].data, null)
    } finally {
        platformBridge._invokeTauri = previousInvoke
        if (previousWindow === undefined) delete globalThis.window
        else globalThis.window = previousWindow
    }
})

test('large TXT uses the detected encoding for every chapter and falls back when the first read fails', async () => {
    const calls = []
    let failed = false
    const previous = globalThis.window
    const warnings = []
    const originalWarn = console.warn
    console.warn = (...args) => warnings.push(args)
    globalThis.window = { platformBridge: {
        isTauri: true,
        async txtOpenStream() {
            return { streamId: 'txt-fixture', encoding: 'big5', chapters: [
                { title: '第一章', startByte: 0, endByte: 40 }, { title: '第二章', startByte: 40, endByte: 80 },
            ] }
        },
        async txtReadChapter(id, index, encoding) {
            calls.push([id, index, encoding])
            if (failed) throw new Error('fixture read failure')
            return index ? '第二章\n這是後續正文。' : '第一章\n這是開頭正文。'
        },
        async txtCloseStream(id) { calls.push(['closed', id]) },
    } }
    const file = new File(['第一章\n這是記憶體載入的內容。'], 'fixture.txt', { type: 'text/plain' })
    Object.defineProperties(file, { size: { value: 5 * 1024 * 1024 }, nativePath: { value: 'fixture.txt' } })
    try {
        const streamed = await makeStreamingTXT(file)
        const chapter = await fetch(await streamed.sections[1].load()).then(response => response.text())
        assert.match(chapter, /這是後續正文/)
        streamed.destroy()
        failed = true
        const fallback = await makeTXT(file)
        assert.ok(!fallback.isStreamingTxt)
        assert.equal(fallback.toc[0].label, '第一章')
        fallback.destroy()
        assert.equal(warnings.length, 1)
        assert.deepEqual(calls, [['txt-fixture', 0, 'big5'], ['txt-fixture', 1, 'big5'],
            ['closed', 'txt-fixture'], ['txt-fixture', 0, 'big5'], ['closed', 'txt-fixture']])
    } finally {
        console.warn = originalWarn
        if (previous === undefined) delete globalThis.window
        else globalThis.window = previous
    }
})

const section = (text, index) => ({ id: `s${index}`, sectionIndex: index, sectionTitle: `Chapter ${index}`,
    text, location: { cfi: `/6/${index}` }, tokens: [...tokenizeText(text)] })
const book = { id: 'b1', title: 'Book', format: 'epub', blobRevision: 'rev-1' }
const source = [section('rainforest and unread forest', 1), section('阅览：阅读体验', 2)]

test('desktop shelf search selects the native revision before opening any book', async () => {
    let queries = 0
    const engine = new FullTextSearchEngine({ bridge: { isTauri: true,
        searchIndexQuery(id, revision, version, terms) {
            assert.deepEqual([id, revision, version, terms], [book.id, book.blobRevision, EXTRACTOR_VERSION, ['forest']])
            queries++
            return [source[0]]
        }
    } })
    engine.indexBook = () => assert.fail('native cache hit should avoid IndexedDB extraction')
    const progress = []
    const summary = await engine.searchBooks('"forest"', [book], { onProgress: update => progress.push(update) })
    assert.equal(queries, 1)
    assert.equal(summary.searched, 1)
    assert.equal(summary.bookGroups[0].totalHits, 2)
    assert.equal(summary.results[0].location.cfi, '/6/1')
    assert.equal(progress.at(-1).matches, 2)
})

test('native cache miss rebuilds from the authoritative revision and Web keeps search parity', async () => {
    let persisted = null
    const bridge = { isTauri: true, searchIndexQuery: () => persisted,
        searchIndexReplaceBook(id, revision, version, rows) {
            assert.deepEqual([id, revision, version], [book.id, book.blobRevision, EXTRACTOR_VERSION])
            assert.equal(rows[1].foldedText, source[1].text.toLowerCase())
            persisted = rows.map(row => row.section)
        }
    }
    const makeEngine = nativeBridge => {
        const engine = new FullTextSearchEngine({ bridge: nativeBridge })
        engine.indexBook = async id => {
            engine.index.set(id, { meta: { title: book.title, blobRevision: book.blobRevision, extractorVersion: EXTRACTOR_VERSION },
                sections: source.map(row => ({ ...row, tokens: new Set(row.tokens) })) })
            return true
        }
        return engine
    }
    const desktop = await makeEngine(bridge).searchBooks('阅读', [book])
    const web = await makeEngine({ isTauri: false }).searchBooks('阅读', [book])
    assert.equal(desktop.bookGroups[0].totalHits, 1)
    assert.deepEqual(desktop.results, web.results)
})

test('OPDS JSON resolves page and download URLs, renders feed strings as text, and excludes unsafe links', () => {
    const title = '<img src=x onerror=alert(1)>'
    const catalog = parseOpdsFeed(JSON.stringify({ metadata: { title },
        links: [{ rel: ['next'], href: '?page=2' }],
        navigation: [{ title: 'Unsafe', href: 'javascript:alert(1)' }, { href: 'http://example.test/cleartext' }],
        publications: [{ metadata: { title, author: [{ name: '<author>' }] }, images: [{ href: 'data:image/svg+xml,unsafe' }],
            links: [{ rel: 'http://opds-spec.org/acquisition/open-access', href: '../books/ebook.epub', type: 'application/epub+zip' },
                { rel: ['http://opds-spec.org/acquisition/open-access'], href: 'https://user:secret@example.test/a.epub' }] }]
    }), 'https://catalog.example.test/fiction/feed.json')
    assert.equal(catalog.title, title)
    assert.deepEqual(catalog.navigation.map(link => link.url), ['https://catalog.example.test/fiction/feed.json?page=2'])
    assert.equal(catalog.publications[0].cover, '')
    assert.deepEqual(catalog.publications[0].downloads.map(link => link.url), ['https://catalog.example.test/books/ebook.epub'])
    const panel = { results: { querySelectorAll: () => [], innerHTML: '' }, releaseCovers() {}, loadCovers() {} }
    OpdsBrowser.prototype.render.call(panel, catalog, 1)
    assert.ok(panel.results.innerHTML.includes('&lt;img'))
    assert.ok(panel.results.innerHTML.includes('&lt;author&gt;'))
    assert.ok(!panel.results.innerHTML.includes('<img src=x'))
    assert.equal(opdsFilename(' test / a? ', 'epub'), 'test _ a_.epub')
})

test('offline registration runs only on secure web origins and the manifest ships real icons', async () => {
    const messages = []
    const calls = []
    const serviceWorker = {
        async register(url, options) { calls.push([url.pathname, options]) },
        ready: Promise.resolve({ active: { postMessage: message => messages.push(message) } })
    }
    const browser = { isSecureContext: true, navigator: { serviceWorker }, location: { protocol: 'https:' },
        performance: { getEntriesByType: () => [{ name: 'https://localhost/js/app.js' }] } }
    assert.equal(await registerOfflineShell({ ...browser, __TAURI_INTERNALS__: {} }), null)
    assert.equal(await registerOfflineShell({ ...browser, isSecureContext: false }), null)
    assert.equal(calls.length, 0)
    await registerOfflineShell(browser)
    assert.match(calls[0][0], /\/sw\.js$/)
    assert.deepEqual(calls[0][1], { updateViaCache: 'none' })
    assert.equal(messages[0].type, 'linden-shell-resources')
    const manifest = JSON.parse(readFileSync(new URL('../manifest.webmanifest', import.meta.url)))
    assert.equal(manifest.display, 'standalone')
    for (const icon of manifest.icons) {
        const bytes = readFileSync(new URL('../' + icon.src, import.meta.url))
        assert.equal(icon.sizes, `${bytes.readUInt32BE(16)}x${bytes.readUInt32BE(20)}`)
    }
})

const browserPage = String.raw`<!doctype html><body><script type="module">
    function check(value, message) { if (!value) throw new Error(message) }
    const progress = step => fetch('/progress', { method: 'POST', body: step })
    async function frame(url) {
        const iframe = document.createElement('iframe')
        const loaded = new Promise(resolve => iframe.onload = resolve)
        iframe.src = url
        document.body.append(iframe)
        await loaded
        return iframe
    }
    const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    async function checkRangeHandles() {
        const { View } = await import('/reader/foliate-js-main/view.js')
        const { EPUB } = await import('/reader/foliate-js-main/epub.js')
        const { Overlayer } = await import('/reader/foliate-js-main/overlayer.js')
        const rects = [20, 46].map(top => new DOMRect(8, top, 125, 21))
        const marker = Overlayer.highlight(rects, { color: '#e87a94', opacity: .35 })
        check(marker.children.length === 2 && marker.querySelectorAll('path').length > 2, 'Missing per-line pigment')
        check(!marker.querySelector('filter') && marker.style.mixBlendMode === 'multiply', 'Light marker paint')
        const plain = Overlayer.highlight(rects, { realisticPen: false, isDark: true })
        check(plain.querySelectorAll('rect').length === 2 && plain.style.mixBlendMode === 'screen', 'Plain marker fallback')
        const { EpubRangeEditor, validateEditedHighlightRange } = await import('/reader/js/epub-range-editor.js')
        const passage = 'Alpha beta gamma delta epsilon zeta. The next sentence follows.'
        const files = {
            'META-INF/container.xml': '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
            'book.opf': '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">fixture</dc:identifier><dc:title>Fixture</dc:title><dc:language>en</dc:language></metadata><manifest><item id="page" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="page"/></spine></package>',
            'chapter.xhtml': '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Fixture</title></head><body><p>' + passage + '</p></body></html>'
        }
        const epub = new EPUB({
            loadText: async path => files[path],
            loadBlob: async (path, type) => new Blob([files[path]], { type }),
            getSize: path => files[path]?.length ?? 0
        })
        await epub.init()
        const txt = new File([passage], 'range-fixture.txt', { type: 'text/plain' })
        for (const [format, book] of [['EPUB', epub], ['TXT', txt]]) {
            await progress('dragging ' + format + ' highlights in Foliate')
            const view = new View()
            view.style.cssText = 'display:block;width:460px;height:320px;'
            document.body.prepend(view)
            await view.open(book, { disableStreaming: true })
            await view.init({})
            await paint()
            const resizeErrors = []
            const onResizeError = event => {
                if (event.message?.includes('ResizeObserver loop')) resizeErrors.push(event.message)
            }
            window.addEventListener('error', onResizeError)
            for (const width of [700, 530, 430, 610, 460]) {
                view.style.width = width + 'px'
                await paint()
            }
            window.removeEventListener('error', onResizeError)
            check(resizeErrors.length === 0, format + ' emitted a ResizeObserver loop while changing width')
            const section = view.renderer.getContents().find(item => item.doc?.body.textContent.includes(passage))
            check(section?.overlayer, format + ' section did not mount its annotation layer')
            const { doc, index, overlayer } = section
            const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT)
            let node
            while ((node = walker.nextNode()) && !node.textContent.includes(passage)) {}
            check(node, 'Missing fixture text')
            const start = node.data.indexOf(passage)
            const range = doc.createRange()
            range.setStart(node, start + 6)
            range.setEnd(node, start + 16)
            const cfi = view.getCFI(index, range)
            check(validateEditedHighlightRange(view, index, cfi, range), format + ' range did not round-trip through Foliate CFI')
            const id = format + '-highlight'
            view.addEventListener('draw-annotation', ({ detail }) => {
                if (!detail.annotation.fail) detail.draw(Overlayer.underline, { color: '#da7756' })
            })
            check(await view.addAnnotation({ id, value: cfi }, false, { requireDraw: true }), 'Original highlight was not painted')
            const mark = overlayer.element.lastElementChild
            check(!await view.addAnnotation({ id, value: cfi, fail: true }, false, { requireDraw: true }), 'A failed redraw reported success')
            check(mark.isConnected, 'A failed replacement erased the existing highlight')

            let attempts = 0
            let saveErrors = 0
            let saved
            const editor = new EpubRangeEditor({ onCommit: async edit => {
                attempts++
                saved = edit
                return attempts > 1 && Boolean(await view.addAnnotation({ id, value: edit.newCfi }, false, { requireDraw: true }))
            }, onSaveError: () => { saveErrors++ } })
            editor.attach({ highlight: { id, cfi, text: range.toString() }, range, sectionIndex: index, foliateView: view })
            const captured = editor._startHandle
            const stationary = editor._endHandle
            check(captured?.isConnected && stationary?.isConnected, 'Range handles did not mount')
            const pointer = (type, x) => new PointerEvent(type, { bubbles: true, cancelable: true,
                pointerId: 5, pointerType: 'mouse', clientX: x, clientY: 80, button: 0 })
            const translated = doc.createElement('span')
            translated.className = 'linden-bilingual-target'
            translated.textContent = 'translation overlay'
            doc.body.append(translated)
            doc.caretPositionFromPoint = x => {
                check(captured.style.pointerEvents === 'none' && stationary.style.pointerEvents === 'none', 'Handles intercepted caret hit-testing')
                return x === 99 ? { offsetNode: translated.firstChild, offset: 4 }
                    : { offsetNode: node, offset: start + x }
            }
            let docClicks = 0
            doc.addEventListener('click', () => { docClicks++ })
            captured.dispatchEvent(pointer('pointerdown', 6))
            captured.dispatchEvent(pointer('pointermove', 23))
            check(captured.dataset.handleRole === 'end' && stationary.dataset.handleRole === 'start', 'Crossing reversed pointer ownership')
            captured.dispatchEvent(pointer('pointermove', 99))
            check(editor._dragState.previewRange.endOffset === start + 23, 'The translation layer corrupted the preview')
            captured.dispatchEvent(pointer('pointermove', 3))
            check(captured.dataset.handleRole === 'start', 'Crossing back lost the captured handle')
            captured.dispatchEvent(pointer('pointerup', 3))
            node.parentElement.dispatchEvent(new PointerEvent('click', { bubbles: true, cancelable: true,
                pointerId: 5, detail: 1, clientX: 3, clientY: 80 }))
            await paint()
            check(editor.isActive && docClicks === 0, 'A synthetic release click closed or retriggered the highlight')
            check(saveErrors === 1 && attempts === 1, format + ' failed commit did not report exactly one save error')
            check(editor.activeHighlight.cfi === cfi && overlayer.element.querySelector('g[fill="#da7756"] rect'),
                format + ' failed saving discarded the original annotation')
            captured.dispatchEvent(pointer('pointerdown', 6))
            captured.dispatchEvent(pointer('pointerup', 23))
            await paint()
            check(attempts === 2 && saved?.newCfi !== cfi && editor.activeHighlight.cfi === saved?.newCfi &&
                overlayer.element.querySelector('g[fill="#da7756"] rect'), format + ' valid edit was not committed and painted')
            editor.hide()
            view.close()
            view.remove()
        }
    }
    async function checkCompanionLayout(online) {
        const doc = online.contentDocument
        const win = online.contentWindow
        online.style.cssText = 'width:610px;height:455px;'
        await paint()
        doc.documentElement.classList.remove('is-mobile-viewport')
        const reader = doc.getElementById('reader-view')
        reader.classList.add('active', 'is-pdf-mode')
        reader.style.display = 'block'
        const companion = doc.getElementById('companion-controls-popover')
        const companionToggle = doc.getElementById('btn-companion-controls')
        const footer = doc.getElementById('reader-bottom-bar')
        footer.classList.remove('autohide')
        companionToggle.hidden = false
        doc.getElementById('companion-toolbar-provider').textContent = 'Google AI Studio'
        doc.getElementById('companion-bar-provider-label').textContent = 'Google AI Studio'
        doc.getElementById('companion-bar-status').textContent = 'Connected'
        const toolbar = doc.getElementById('pdf-zoom-control-bar')
        toolbar.style.display = 'flex'
        const panel = doc.getElementById('pdf-more-tools-panel')
        panel.hidden = false
        const bounds = element => element.getBoundingClientRect()
        const separated = (a, b) => a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom
        const paper = () => win.getComputedStyle(doc.documentElement).getPropertyValue('--paper-raised').trim()
        const probe = doc.createElement('div')
        doc.body.append(probe)
        for (const theme of ['light', 'dark']) {
            doc.documentElement.dataset.theme = theme
            probe.style.backgroundColor = paper()
            const toggle = bounds(companionToggle)
            check(toggle.width > 0 && toggle.right <= win.innerWidth && toggle.top >= bounds(footer).top,
                'The collapsed companion control must fit inside the reader toolbar')
            check(!companion.getClientRects().length && separated(toggle, bounds(toolbar)) && separated(toggle, bounds(panel)),
                'Collapsed companion controls must leave the PDF body and tools clear')
            companion.showPopover()
            const controls = bounds(companion)
            check(controls.width > 0 && controls.left >= 0 && controls.right <= win.innerWidth && controls.bottom <= bounds(footer).top,
                'Expanded companion controls must fit above the footer')
            companion.hidePopover()
            const wizard = doc.getElementById('modal-companion-ext-wizard')
            wizard.style.display = 'flex'
            wizard.classList.add('show')
            const card = wizard.firstElementChild
            check(doc.getElementById('btn-wizard-done').disabled, 'The wizard bypasses extension connection')
            check(bounds(card).width <= win.innerWidth && bounds(card).height <= win.innerHeight && card.scrollWidth <= card.clientWidth + 1,
                'The extension wizard overflows the narrow reader')
            check(win.getComputedStyle(card).backgroundColor === win.getComputedStyle(probe).backgroundColor, 'The wizard did not use the paper theme')
            check(win.getComputedStyle(doc.getElementById('companion-wizard-heading')).fontFamily.includes('Lora'), 'The wizard did not use the serif heading style')
            wizard.style.display = 'none'
            const opds = doc.getElementById('opds-dialog')
            opds.showModal()
            const catalog = bounds(opds)
            check(Math.abs(catalog.left - (win.innerWidth - catalog.right)) < 2, 'The OPDS dialog is not centered')
            check(win.getComputedStyle(opds).backgroundColor === win.getComputedStyle(probe).backgroundColor &&
                win.getComputedStyle(doc.getElementById('opds-heading')).fontFamily.includes('Lora'), 'OPDS did not use the reading theme')
            opds.close()
        }
        online.style.cssText = ''
        companion.style.display = 'none'
        doc.documentElement.removeAttribute('data-theme')
        probe.remove()
    }
    async function checkDraftInsertion() {
        await progress('inserting a quote into an isolated browser draft')
        let receive
        chrome.runtime = { onMessage: { addListener(callback) { receive = callback } } }
        await import('/companion-content.js')
        const editor = document.createElement('textarea')
        editor.id = 'fixture-composer'
        editor.value = 'Existing draft containing the same quotation'
        document.body.prepend(editor)
        const message = { type: 'LL_INSERT_REF', requestId: 'fixture', expectedOrigin: location.origin, providerId: 'custom',
            providerSpec: { editorSelectors: ['#fixture-composer'] }, promptText: 'New quotation with its source',
            verifySnippet: 'quotation', deadline: Date.now() + 3000 }
        const send = command => new Promise(resolve => receive(command, {}, resolve))
        check((await send({ ...message, expectedOrigin: 'https://other.example.test' })).ok === false, 'Cross-origin insertion proceeded')
        editor.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
        check((await send(message)).reason === 'ime_composing', 'Insertion interrupted IME composition')
        editor.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
        const before = editor.value
        check((await send(message)).ok, 'The composer did not accept the quote')
        const inserted = editor.value
        check(inserted.startsWith(before) && inserted.includes('New quotation with its source'), 'The original draft or the new quote was lost')
        check((await send(message)).ok && editor.value === inserted, 'Retry duplicated the quote')
        editor.remove()
    }
    async function checkReadingProgress(online) {
        const { getBook } = await import('/reader/js/db.js')
        const web = online.contentWindow
        await progress('saving the reader position through the real progress transaction')
        online.style.cssText = 'width:800px;height:550px;'
        const text = Array.from({ length: 90 }, (_, index) =>
            'Paragraph ' + (index + 1) + '. This fixture checks whether the reader restores the position after closing the book.'
        ).join('\n\n')
        const txt = new web.File([text], 'progress-fixture.txt', { type: 'text/plain' })
        const fixture = (await web.app.importFilesAndWait([txt])).find(job => job.status === 'succeeded')
        check(fixture?.bookId, 'Progress fixture import failed')
        const importPanel = web.document.getElementById('import-task-panel')
        const dock = web.document.getElementById('import-dock-badge')
        check(!importPanel.offsetWidth && dock.offsetWidth > 0, 'Single import should only show its compact receipt')
        const errors = []
        const originalError = web.console.error
        web.console.error = (...args) => { errors.push(args.map(arg => arg?.message || String(arg)).join(' ')) }
        try {
            await web.app.openBook(fixture.bookId, null, { forceInPlace: true })
        } finally {
            web.console.error = originalError
        }
        check(!importPanel.offsetWidth && !dock.offsetWidth, 'Import UI crossed into the reader')
        const reader = web.app.foliateView
        check(reader?.book.sections.length, 'Progress fixture did not open in the reader: ' + errors.join(' | '))
        await reader.goToFraction(0.7)
        let saved
        for (let attempts = 0; attempts < 32; attempts++) {
            saved = (await getBook(fixture.bookId))?.progress
            if (saved?.cfi && saved.fraction >= 0.35) break
            await new Promise(resolve => setTimeout(resolve, 125))
        }
        check(saved?.cfi && saved.fraction >= 0.35, 'Reading progress did not reach IndexedDB: ' + JSON.stringify(saved))
        await web.app.closeReader()
        await web.app.openBook(fixture.bookId, null, { forceInPlace: true })
        await paint()
        const restored = web.app.foliateView?.lastLocation?.fraction
        check(Math.abs(restored - saved.fraction) < 0.12, 'Reopening the book did not restore its saved position')
        await web.app.closeReader()
    }
    try {
        await progress('opening the online bookshelf')
        const online = await frame('/reader/')
        const root = online.contentWindow
        await progress('waiting for the precache to activate')
        const registration = await root.navigator.serviceWorker.ready
        check(registration.active.scriptURL.endsWith('/reader/sw.js'), 'Wrong offline worker scope')
        if (!root.navigator.serviceWorker.controller) {
            await new Promise(resolve => root.navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
        }
        const { OpdsBrowser } = await import('/reader/js/opds-browser.js')
        const dialog = document.importNode(online.contentDocument.getElementById('opds-dialog'), true)
        document.body.append(dialog)
        let imported
        let resolveImport
        const done = new Promise(resolve => { resolveImport = resolve })
        const catalog = new OpdsBrowser({ async importFilesAndWait(files) {
            imported = files[0]
            resolveImport()
            return [{ status: 'succeeded' }]
        } }, dialog, { isTauri: true,
            async opdsFetchFeed() { return { url: 'https://catalog.example.test/feed', content:
                '<feed xmlns="http://www.w3.org/2005/Atom" xml:base="./books/"><title>Local fixture</title>' +
                '<entry><title>&lt;Safe&gt; ebook</title><author><name>Fixture</name></author>' +
                '<link rel="http://opds-spec.org/acquisition/open-access" type="application/epub+zip" href="sample.epub"/>' +
                '</entry></feed>' } },
            async opdsDownloadBook(url, ext) {
                check(url === 'https://catalog.example.test/books/sample.epub' && ext === 'epub', 'Atom acquisition resolution failed')
                return Uint8Array.of(80, 75, 3, 4).buffer
            }
        })
        catalog.open()
        await catalog.load('https://catalog.example.test/feed')
        check(dialog.querySelector('.opds-books strong')?.textContent === '<Safe> ebook', 'OPDS title did not render as text')
        await progress('routing the mocked OPDS download to the import queue')
        dialog.querySelector('[data-opds-book]').click()
        await done
        check(imported.name === '_Safe_ ebook.epub' && imported.size === 4, 'Book did not reach standard import entry')
        dialog.close()
        await checkRangeHandles()
        await checkDraftInsertion()
        await checkReadingProgress(online)
        await progress('checking narrow reader and theme layouts')
        await checkCompanionLayout(online)
        await fetch('/go-offline', { method: 'POST' })
        await progress('reloading without the asset server')
        const offline = await frame('/reader/?offline=1')
        check(offline.contentDocument.getElementById('btn-open-opds'), 'Cached offline index did not open')
        check(offline.contentWindow.navigator.serviceWorker.controller, 'Offline page is not controlled')
        check(offline.contentWindow.performance.getEntriesByType('resource').some(entry => entry.name.endsWith('/js/app.js')),
            'Offline app entry did not load')
        const web = offline.contentWindow
        check(web.app, 'Offline bookshelf did not initialize')
        await progress('importing a local TXT file while offline')
        const txt = new web.File(['Chapter 1\nThe local test book works without a server.'], 'offline-fixture.txt', { type: 'text/plain' })
        const jobs = await web.app.importFilesAndWait([txt])
        check(jobs.some(job => job.status === 'succeeded'), 'Offline local file import failed')
        await new Promise(resolve => setTimeout(resolve, 2100))
        check(!web.document.querySelector('#import-dock-badge').offsetWidth &&
            !web.document.querySelector('#import-task-panel').offsetWidth, 'Completed import still visible')
        check(web.app.importQueue.getSummary().total === 0 && jobs[0].bookId, 'Receipt cleanup lost the returned job')
        await fetch('/verdict', { method: 'POST', body: 'PASS' })
    } catch (error) {
        await fetch('/verdict', { method: 'POST', body: error.stack || String(error) })
    }
</script>`

test('Edge renders OPDS, safely edits EPUB/TXT ranges, inserts companion drafts, and reloads the PWA offline', {
    skip: process.env.LINDEN_RUN_PHASE2_BROWSER !== '1'
}, async () => {
    const browser = process.env.LINDEN_CHROMIUM_PATH || [
        'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
        'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium'
    ].find(existsSync)
    assert.ok(browser, 'Set LINDEN_CHROMIUM_PATH to a Chromium executable')
    const dist = fileURLToPath(new URL('../dist-tauri/', import.meta.url))
    assert.match(await readFile(join(dist, 'offline-shell.js'), 'utf8'), /"revision":"[0-9a-f]{24}"/)
    const profile = await mkdtemp(join(tmpdir(), 'linden-phase2-'))
    let finish
    const result = new Promise(resolve => { finish = resolve })
    let offline = false
    let phase = 'starting Edge'
    let assetRequests = 0
    let missingAsset = ''
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
        '.webmanifest': 'application/manifest+json', '.wasm': 'application/wasm', '.png': 'image/png' }
    const server = createServer(async (request, response) => {
        const path = new URL(request.url, 'http://localhost').pathname
        if (['/verdict', '/progress'].includes(path) && request.method === 'POST') {
            let body = ''
            for await (const chunk of request) body += chunk
            response.end('OK')
            if (path === '/verdict') finish(body)
            else phase = body
        } else if (path === '/go-offline' && request.method === 'POST') {
            offline = true
            response.end('OK')
        } else if (path === '/companion-content.js') {
            response.setHeader('Content-Type', mime['.js'])
            response.end(await readFile(new URL('../extensions/chromium-companion/content.js', import.meta.url)))
        } else if (path.startsWith('/reader/')) {
            if (offline) { response.destroy(); return }
            assetRequests++
            const file = resolve(dist, path.slice('/reader/'.length) || 'index.html')
            const rel = relative(dist, file)
            if (!rel || isAbsolute(rel) || rel.startsWith('..')) { response.writeHead(404).end(); return }
            try {
                const content = await readFile(file)
                response.setHeader('Content-Type', mime[extname(file)] || 'application/octet-stream')
                response.setHeader('Cache-Control', 'no-store')
                response.end(content)
            } catch (error) {
                if (error.code !== 'ENOENT' && error.code !== 'EISDIR') console.error(error)
                missingAsset = path
                response.writeHead(404).end()
            }
        } else {
            response.setHeader('Content-Type', 'text/html')
            response.end(browserPage)
        }
    })
    let child
    let timeout
    try {
        await new Promise((ready, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', ready) })
        child = spawn(browser, ['--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + server.address().port], { stdio: 'ignore', windowsHide: true })
        child.once('error', error => finish(error.message))
        child.once('exit', code => finish('Chromium exited before the Phase 2 test completed: ' + code))
        timeout = setTimeout(() => finish(`Phase 2 browser test timed out while ${phase} (${assetRequests} asset requests, last missing: ${missingAsset || 'none'})`), 75000)
        const verdict = await result
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        server.closeAllConnections()
        server.close()
        if (child?.pid && child.exitCode === null) await new Promise(resolve => { child.once('exit', resolve); child.kill() })
        const profileDir = relative(tmpdir(), profile)
        assert.match(profileDir, /^linden-phase2-[a-z0-9]+$/i)
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})
