import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { EXTRACTOR_VERSION, FullTextSearchEngine, tokenizeText } from '../js/fulltext-search.js'
import { OpdsBrowser, parseOpdsFeed, opdsFilename } from '../js/opds-browser.js'
import { registerOfflineShell } from '../js/pwa-register.js'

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
        await fetch('/verdict', { method: 'POST', body: 'PASS' })
    } catch (error) {
        await fetch('/verdict', { method: 'POST', body: error.stack || String(error) })
    }
</script>`

test('Edge renders Atom OPDS, routes download to import, and reloads the built PWA without its server', {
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
        child = spawn(browser, ['--headless=new', '--no-first-run', '--disable-background-networking', '--disable-extensions',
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
