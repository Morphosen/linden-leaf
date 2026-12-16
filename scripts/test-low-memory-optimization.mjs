// scripts/test-low-memory-optimization.mjs
// Focused verification suite for cross-platform low-memory optimization, 3-tier memory profiles,
// old WebView compatibility, byte-bounded Zip LRU, serialized MuPDF close, and idle OCR/cover cleanup.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import {
    resolveMemoryProfile,
    applyMemoryProfileToDocument,
    detectWebViewMajorVersion,
    installMemoryPressureManager,
    resolvePdfFallbackPolicy,
    resolveAndroidPdfEngineControlState,
    PdfCloseQueue,
    MIN_RECOMMENDED_WEBVIEW_MAJOR,
} from '../js/memory-profile.js'
import { platformBridge } from '../js/platformBridge.js'
import { PdfViewport } from '../js/pdf-viewport.js'
import { AdaptivePdfDriver, MuPdfTauriDriver, PdfJsDriver } from '../js/pdf-driver.js'
import { ObjectUrlPool } from '../js/cover-url-pool.js'
import { OcrService } from '../js/ocr-service.js'
import { FullTextSearchEngine } from '../js/fulltext-search.js'
import { resolveDefaultOcrIdlePrefetch } from '../js/advanced-settings-schema.js'
import { getDefaultReaderSettings, migrateLegacyReaderSettings } from '../js/reader-style-builder.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('resolveMemoryProfile resolves 3 tiers accurately across Android and Desktop', () => {
    const androidUltra = resolveMemoryProfile({
        nativeProfile: { totalRamMb: 2048, isLowRamDevice: true, webviewMajorVersion: 80 },
        os: 'android',
        isAndroid: true,
    })
    assert.equal(Object.isFrozen(androidUltra), true)
    assert.equal(androidUltra.tier, 'ultra_low')
    assert.equal(androidUltra.mupdfStoreMb, 16)
    assert.equal(androidUltra.bitmapCacheLimitBytes, 12 * 1024 * 1024)
    assert.equal(androidUltra.maxDpr, 1.5)
    assert.equal(androidUltra.maxCompositePixels, 4_000_000)
    assert.equal(androidUltra.maxCompositeViewportFactor, 2.0)
    assert.equal(androidUltra.zipBlobCacheMaxBytes, 12 * 1024 * 1024)
    assert.equal(androidUltra.zipBlobCacheMaxEntries, 16)
    assert.equal(androidUltra.zipTextCacheMaxEntries, 24)
    assert.equal(androidUltra.coverPoolMaxCapacity, 64)
    assert.equal(androidUltra.preferNativePdfOnly, true)
    assert.equal(androidUltra.defaultOcrIdlePrefetch, false)
    assert.equal(androidUltra.defaultPageTurnEffect, 'none')
    assert.equal(androidUltra.allowAutoFulltextIndex, false)
    assert.equal(androidUltra.preferSystemFontsForUi, true)
    assert.equal(androidUltra.ocrWorkerIdleMs, 15_000)

    const androidStd = resolveMemoryProfile({
        nativeProfile: { totalRamMb: 4096, isLowRamDevice: false, webviewMajorVersion: 112 },
        os: 'android',
        isAndroid: true,
    })
    assert.equal(androidStd.tier, 'standard')
    assert.equal(androidStd.mupdfStoreMb, 32)
    assert.equal(androidStd.bitmapCacheLimitBytes, 24 * 1024 * 1024)
    assert.equal(androidStd.maxDpr, 2.0)
    assert.equal(androidStd.preferNativePdfOnly, false)
    assert.equal(androidStd.defaultOcrIdlePrefetch, false)
    assert.equal(androidStd.allowAutoFulltextIndex, false)
    assert.equal(androidStd.coverPoolMaxCapacity, 180)
    assert.equal(androidStd.ocrWorkerIdleMs, 45_000)

    const androidFallbackNoNative = resolveMemoryProfile({ os: 'android', isAndroid: true, deviceMemory: 8 })
    assert.equal(androidFallbackNoNative.tier, 'standard', 'Android without native profile stays conservative')

    const androidHigh = resolveMemoryProfile({
        nativeProfile: { totalRamMb: 8192, isLowRamDevice: false, webviewMajorVersion: 126 },
        os: 'android',
        isAndroid: true,
    })
    assert.equal(androidHigh.tier, 'high')
    assert.equal(androidHigh.mupdfStoreMb, 48)
    assert.equal(androidHigh.bitmapCacheLimitBytes, 32 * 1024 * 1024)
    assert.equal(androidHigh.bufferPages, 1)
    assert.equal(androidHigh.renderConcurrency, 1)
    assert.equal(androidHigh.maxDpr, 2.5)
    assert.equal(androidHigh.coverPoolMaxCapacity, 300)

    const winUltra = resolveMemoryProfile({ os: 'windows', isAndroid: false, deviceMemory: 2 })
    assert.equal(winUltra.tier, 'ultra_low')
    assert.equal(winUltra.preferNativePdfOnly, false, 'Desktop ultra_low does not block PDF.js')

    const winHigh = resolveMemoryProfile({ os: 'windows', isAndroid: false, deviceMemory: 16 })
    assert.equal(winHigh.tier, 'high')
    assert.equal(winHigh.mupdfStoreMb, 64)
    assert.equal(winHigh.bitmapCacheLimitBytes, 128 * 1024 * 1024)
    assert.equal(winHigh.bufferPages, 2)
    assert.equal(winHigh.renderConcurrency, 2)
    assert.equal(winHigh.maxDpr, 3.0)
    assert.equal(winHigh.coverPoolMaxCapacity, 800)
})

test('detectWebViewMajorVersion and installMemoryPressureManager handle warnings & trim hooks', async () => {
    assert.equal(detectWebViewMajorVersion({ webviewMajorVersion: 79 }), 79)
    assert.equal(detectWebViewMajorVersion(null, 'Mozilla/5.0 Chrome/81.0.4044.138 Mobile Safari/537.36'), 81)
    assert.equal(detectWebViewMajorVersion(null, 'UnknownAgent'), 0)

    const prevWin = globalThis.window
    const prevDoc = globalThis.document
    const prevSession = globalThis.sessionStorage
    const prevTrimZip = globalThis.__LINDEN_TRIM_ZIP_CACHES__
    const prevTrimOcr = globalThis.__LINDEN_TRIM_OCR__
    const prevProfile = globalThis.__LINDEN_MEMORY_PROFILE__

    const winListeners = new Map()
    const docListeners = new Map()
    const classes = new Set()
    const sessionStore = new Map()
    const events = []

    try {
        globalThis.window = {
            addEventListener(type, fn) { winListeners.set(type, fn) },
            removeEventListener(type) { winListeners.delete(type) },
        }
        globalThis.document = {
            hidden: false,
            documentElement: {
                dataset: {},
                classList: {
                    toggle(name, force) {
                        if (force) classes.add(name)
                        else classes.delete(name)
                    },
                    contains(name) { return classes.has(name) },
                },
            },
            addEventListener(type, fn) { docListeners.set(type, fn) },
            removeEventListener(type) { docListeners.delete(type) },
        }
        globalThis.sessionStorage = {
            getItem: k => sessionStore.get(k) ?? null,
            setItem: (k, v) => sessionStore.set(k, String(v)),
        }

        const profile = resolveMemoryProfile({
            nativeProfile: { totalRamMb: 2048, isLowRamDevice: true, webviewMajorVersion: 79 },
            os: 'android',
            isAndroid: true,
        })
        const mockBridge = {
            isAndroid: true,
            isTauri: true,
            _nativeMemoryProfile: { totalRamMb: 2048, isLowRamDevice: true, webviewMajorVersion: 79 },
            getMemoryProfile: () => profile,
            initMemoryProfile: async () => profile,
            getResourceBudget: () => ({ isLowMemoryDevice: true, maxConcurrent: 1 }),
            getPdfRenderBudget: () => profile,
            _invokeTauri: async (cmd, args) => { events.push({ cmd, args }); return true },
            trimMuPdfMemory: async (aggressive) => { events.push({ trimMuPdf: aggressive }); return 1 },
        }
        const mockPool = {
            setMaxCapacity: cap => events.push({ poolCap: cap }),
            pruneUnused: force => events.push({ prunePool: force }),
        }
        const mockApp = {
            pdfViewport: {
                trimMemory: sev => events.push({ trimViewport: sev }),
                resumeFromBackground: () => events.push({ resumeViewport: true }),
            },
            importQueue: { setResourceBudget: () => {} },
        }
        const toasts = []
        const mockDialogs = { showToast: (msg, type) => toasts.push({ msg, type }) }

        globalThis.__LINDEN_TRIM_ZIP_CACHES__ = (agg) => events.push({ trimZip: agg })
        globalThis.__LINDEN_TRIM_OCR__ = (sev) => events.push({ trimOcr: sev })

        const mgr = installMemoryPressureManager({
            app: mockApp,
            platformBridge: mockBridge,
            coverUrlPool: mockPool,
            dialogs: mockDialogs,
            t: (k, params) => `${k}:${params?.version || ''}`,
        })
        await mgr.ready

        assert.equal(globalThis.document.documentElement.dataset.memoryTier, 'ultra_low')
        assert.equal(classes.has('memory-tier-ultra-low'), true)
        assert.equal(toasts.length, 1)
        assert.equal(toasts[0].msg, 'app.webviewOutdatedWarning:79')
        assert.ok(events.some(e => e.poolCap === 64))
        assert.ok(events.some(e => e.cmd === 'mupdf_set_store_limit' && e.args?.maxMb === 16))

        // Dispatch memory pressure critical event
        winListeners.get('linden:memory-pressure')({ detail: { severity: 'critical' } })
        assert.ok(events.some(e => e.prunePool === true))
        assert.ok(events.some(e => e.trimZip === true))
        assert.ok(events.some(e => e.trimViewport === 'critical'))
        assert.ok(events.some(e => e.trimMuPdf === true))
        assert.ok(events.some(e => e.trimOcr === 'critical'))

        // Dispatch background visibilitychange, then foreground resume
        globalThis.document.hidden = true
        docListeners.get('visibilitychange')()
        assert.ok(events.some(e => e.trimViewport === 'background'))
        assert.ok(events.some(e => e.trimMuPdf === false))
        globalThis.document.hidden = false
        docListeners.get('visibilitychange')()
        assert.ok(events.some(e => e.resumeViewport === true))

        mgr.dispose()
        assert.equal(winListeners.size, 0)
        assert.equal(docListeners.size, 0)
    } finally {
        if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
        if (prevSession === undefined) delete globalThis.sessionStorage; else globalThis.sessionStorage = prevSession
        globalThis.__LINDEN_TRIM_ZIP_CACHES__ = prevTrimZip
        globalThis.__LINDEN_TRIM_OCR__ = prevTrimOcr
        globalThis.__LINDEN_MEMORY_PROFILE__ = prevProfile
    }
})

test('boot-hydrate.js installs spec-compliant Map.groupBy polyfill when absent', () => {
    const bootSrc = fs.readFileSync(path.join(ROOT, 'js', 'boot-hydrate.js'), 'utf8')
    const sandbox = {
        window: {
            matchMedia: () => ({ matches: false }),
            innerWidth: 1024,
            innerHeight: 768,
            location: { search: '', hash: '' },
            addEventListener(type, fn) { sandbox._winListeners[type] = fn },
        },
        _winListeners: {},
        navigator: { userAgent: 'Mozilla/5.0 Android 9 Chrome/79.0.0.0', language: 'zh-CN' },
        document: {
            readyState: 'complete',
            addEventListener() {},
            getElementById(id) { return id === 'startup-loading-label' ? sandbox._label : null },
            documentElement: {
                dataset: {},
                classList: { add() {}, remove() {}, toggle() {} },
                setAttribute() {},
                style: { setProperty() {} },
            },
        },
        _label: { textContent: '正在打开…' },
        localStorage: { getItem: () => null },
        setTimeout: (fn) => { sandbox._timers.push(fn); return sandbox._timers.length },
        _timers: [],
    }
    const ctx = vm.createContext(sandbox)
    vm.runInContext('delete Map.groupBy; delete Object.groupBy;', ctx)
    assert.equal(vm.runInContext('typeof Map.groupBy', ctx), 'undefined')
    vm.runInContext(bootSrc, ctx)
    assert.equal(vm.runInContext('typeof Map.groupBy', ctx), 'function')
    assert.equal(vm.runInContext('__LINDEN_WEBVIEW_GATE__.unsupported', ctx), true)
    assert.equal(vm.runInContext('__LINDEN_WEBVIEW_GATE__.minMajor', ctx), MIN_RECOMMENDED_WEBVIEW_MAJOR)
    assert.equal(vm.runInContext('__LINDEN_WEBVIEW_GATE__.detectedMajor', ctx), 79)
    // Triggering scheduled fallback before __LINDEN_APP_BOOTED__ displays upgrade notice
    for (const fn of sandbox._timers) fn()
    assert.equal(sandbox.document.documentElement.dataset.startupView, 'error')
    assert.match(sandbox._label.textContent, /Chrome 85\+/)
    const grouped = JSON.parse(vm.runInContext(`
        const s = new Set([1, 2, 3, 4]);
        const m = Map.groupBy(s, (v, idx) => (v % 2 === 0 ? 'even' : 'odd') + ':' + (idx >= 2));
        JSON.stringify(Array.from(m.entries()));
    `, ctx))
    assert.deepEqual(grouped, [
        ['odd:false', [1]],
        ['even:false', [2]],
        ['odd:true', [3]],
        ['even:true', [4]],
    ])
})

test('SimpleLRU enforces byte cap, entry cap, and skips oversized blobs (> maxBytes/2)', async () => {
    const prevNodeFilter = globalThis.NodeFilter
    const prevHTMLElement = globalThis.HTMLElement
    const prevCustomElements = globalThis.customElements
    try {
        if (!globalThis.NodeFilter) globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 }
        if (!globalThis.HTMLElement) globalThis.HTMLElement = class HTMLElement {}
        if (!globalThis.customElements) globalThis.customElements = { get: () => null, define: () => {} }
        const { SimpleLRU } = await import('../foliate-js-main/view.js')
        const lru = new SimpleLRU(4, 1000, b => b.size)
        assert.equal(lru.set('huge', { size: 600 }), false, 'Blob > maxBytes/2 is not cached')
        assert.equal(lru.size, 0)
        assert.equal(lru.bytes, 0)

        assert.equal(lru.set('a', { size: 400 }), true)
        assert.equal(lru.set('b', { size: 400 }), true)
        assert.equal(lru.bytes, 800)
        // Refresh 'a' so 'b' becomes LRU
        assert.deepEqual(lru.get('a'), { size: 400 })
        assert.equal(lru.set('c', { size: 400 }), true)
        assert.equal(lru.get('b'), undefined, 'LRU entry evicted to stay under maxBytes')
        assert.deepEqual(lru.get('a'), { size: 400 })
        assert.equal(lru.bytes, 800)

        lru.clear()
        assert.equal(lru.size, 0)
        assert.equal(lru.bytes, 0)
        assert.equal(typeof globalThis.__LINDEN_TRIM_ZIP_CACHES__, 'function')
    } finally {
        if (prevNodeFilter === undefined) delete globalThis.NodeFilter; else globalThis.NodeFilter = prevNodeFilter
        if (prevHTMLElement === undefined) delete globalThis.HTMLElement; else globalThis.HTMLElement = prevHTMLElement
        if (prevCustomElements === undefined) delete globalThis.customElements; else globalThis.customElements = prevCustomElements
    }
})

test('PdfViewport dynamic maxCompositePixels, DPR cap, trimMemory, and serialized destroyAsync', async () => {
    const prevWin = globalThis.window
    try {
        globalThis.window = { ...(prevWin || {}), devicePixelRatio: 3 }
        const vp = Object.create(PdfViewport.prototype)
        vp._destroyed = false
        vp.scale = 1.0
        vp.currentPage = 1
        vp.pageSizes = [{ width: 600, height: 800 }, { width: 600, height: 800 }]
        vp.options = {
            bufferPages: 2,
            maxCanvasEdge: 4096,
            maxCanvasPixels: 10_000_000,
            bitmapCacheLimitBytes: 64 * 1024 * 1024,
        }
        vp._bitmapCache = new Map()
        vp._bitmapCacheBytes = 0
        vp._bitmapCacheLimitBytes = 64 * 1024 * 1024
        vp.activeSlots = new Map()
        vp._nativeGeometry = new Map([[0, []], [1, []]])
        vp._nativeGeometryUse = new Map([[0, 1], [1, 2]])
        vp._updateRenderConcurrency = () => {}

        const ultra = resolveMemoryProfile({
            nativeProfile: { totalRamMb: 2048, isLowRamDevice: true },
            os: 'android',
            isAndroid: true,
        })
        vp.setResourceBudget(ultra)
        assert.equal(vp._bitmapCacheLimitBytes, 12 * 1024 * 1024, 'setResourceBudget preserves 12 MiB UltraLow limit')
        assert.equal(vp.options.maxDpr, 1.5)
        assert.equal(vp._renderScale(0, true), 1.5, 'DPR=3 capped to 1.5 on UltraLow')

        // 360x780 phone at DPR=1.5 * factor 2.0 => ~1.26M, floored to 1.5M (well below 4M cap & old 8M/10M!)
        const phoneComposite = vp._computeMaxCompositePixels(360, 780, true)
        assert.equal(phoneComposite, 1_500_000)
        // Large tablet 1024x1366 clamped by UltraLow 4M ceiling
        const tabletComposite = vp._computeMaxCompositePixels(1024, 1366, true)
        assert.equal(tabletComposite, 4_000_000)

        // trimMemory evicts non-current pages on moderate and clears all on critical
        const c0 = { width: 500, height: 500 }
        const c1 = { width: 500, height: 500 }
        vp._bitmapCache.set('k0', { canvas: c0, bytes: 1_000_000, page: 0 })
        vp._bitmapCache.set('k1', { canvas: c1, bytes: 1_000_000, page: 1 })
        vp._bitmapCacheBytes = 2_000_000

        vp.trimMemory('moderate')
        assert.equal(c0.width, 0)
        assert.equal(c0.height, 0)
        assert.equal(c1.width, 500, 'Current page cached canvas kept on moderate trim')
        assert.equal(vp._bitmapCache.size, 1)

        vp.trimMemory('critical')
        assert.equal(c1.width, 0)
        assert.equal(vp._bitmapCache.size, 0)
        assert.equal(vp._nativeGeometry.size, 0)

        // destroyAsync awaits native close promise before resolving
        let closeResolved = false
        let finishClose
        const closeWaiter = new Promise(resolve => { finishClose = () => { closeResolved = true; resolve(true) } })
        vp.driver = {
            destroy() { return closeWaiter },
            async destroyAsync() { await closeWaiter },
        }
        vp.destroy = function () { this._destroyed = true; this.driver?.destroy?.(); this.driver = null }
        const p = vp.destroyAsync()
        await Promise.resolve()
        assert.equal(closeResolved, false, 'destroyAsync must wait for native close completion')
        finishClose()
        await p
        assert.equal(closeResolved, true)
    } finally {
        if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin
    }
})

test('AdaptivePdfDriver enforces native-only policy matrix on Android UltraLow and MuPdfTauriDriver uses profile store limit', async () => {
    const origAvail = MuPdfTauriDriver.isAvailable
    const origNativeOpen = MuPdfTauriDriver.prototype.open
    const origJsOpen = PdfJsDriver.prototype.open
    const origGetBudget = platformBridge.getPdfRenderBudget
    const origGetExplicitPref = platformBridge.getExplicitAndroidPdfEnginePreference
    const origInvoke = platformBridge._invokeTauri
    const origIsAndroidDesc = Object.getOwnPropertyDescriptor(platformBridge, 'isAndroid')
    const origIsTauriDesc = Object.getOwnPropertyDescriptor(platformBridge, 'isTauri')

    try {
        const ultra = resolveMemoryProfile({
            nativeProfile: { totalRamMb: 2048, isLowRamDevice: true },
            os: 'android',
            isAndroid: true,
        })
        platformBridge.getPdfRenderBudget = () => ultra
        Object.defineProperty(platformBridge, 'isAndroid', { value: true, configurable: true })

        let jsCalls = 0
        PdfJsDriver.prototype.open = async () => { jsCalls++; return { numPages: 1 } }
        MuPdfTauriDriver.isAvailable = async () => false

        // 1. Android Web browser (isTauri=false, pref=null) -> MUST allow PDF.js
        Object.defineProperty(platformBridge, 'isTauri', { value: false, configurable: true })
        platformBridge.getExplicitAndroidPdfEnginePreference = () => null
        const webDriver = new AdaptivePdfDriver({ snapshot: { blob: new Blob(['%PDF-1.4']) } })
        await webDriver.open({})
        assert.equal(webDriver.kind, 'pdfjs')
        assert.equal(jsCalls, 1)
        await webDriver.destroyAsync()

        // 2. Android Tauri (isTauri=true, pref=null) -> MUST block automatic PDF.js fallback
        Object.defineProperty(platformBridge, 'isTauri', { value: true, configurable: true })
        platformBridge.getExplicitAndroidPdfEnginePreference = () => null
        const blockedDefault = new AdaptivePdfDriver({ snapshot: { blob: new Blob(['%PDF-1.4']) } })
        await assert.rejects(blockedDefault.open({}), err => err && err.code === 'LOW_RAM_NATIVE_PDF_REQUIRED')
        assert.equal(jsCalls, 1)

        // 3. Android Tauri (isTauri=true, pref='mupdf') -> MUST NOT silently fall back to PDF.js!
        platformBridge.getExplicitAndroidPdfEnginePreference = () => 'mupdf'
        const blockedMupdf = new AdaptivePdfDriver({ snapshot: { blob: new Blob(['%PDF-1.4']) } })
        await assert.rejects(blockedMupdf.open({}), err => err && err.code === 'LOW_RAM_NATIVE_PDF_REQUIRED')
        assert.equal(jsCalls, 1)

        // 4. Android Tauri (isTauri=true, pref='pdfjs') -> Explicit user PDF.js preference MUST be honored
        platformBridge.getExplicitAndroidPdfEnginePreference = () => 'pdfjs'
        const explicitJs = new AdaptivePdfDriver({ snapshot: { blob: new Blob(['%PDF-1.4']) } })
        await explicitJs.open({})
        assert.equal(explicitJs.kind, 'pdfjs')
        assert.equal(jsCalls, 2)
        await explicitJs.destroyAsync()

        // 5. Native available but fails with password error -> MUST keep PasswordException
        MuPdfTauriDriver.isAvailable = async () => true
        MuPdfTauriDriver.prototype.open = async () => { throw Object.assign(new Error('Password required'), { name: 'PasswordException' }) }
        platformBridge.getExplicitAndroidPdfEnginePreference = () => null
        const pwdDriver = new AdaptivePdfDriver({
            snapshot: { nativeSnapshotOnly: true, nativeSnapshotPath: '/tmp/a.pdf', nativeSnapshotSize: 1234 },
        })
        await assert.rejects(pwdDriver.open({}), err => err && err.name === 'PasswordException')

        // 6. Native available but fails with decode error -> MUST block PDF.js when pref !== 'pdfjs'
        MuPdfTauriDriver.prototype.open = async () => { throw new Error('native decode error') }
        const failDriver = new AdaptivePdfDriver({
            snapshot: { nativeSnapshotOnly: true, nativeSnapshotPath: '/tmp/a.pdf', nativeSnapshotSize: 1234 },
        })
        await assert.rejects(failDriver.open({}), err => err && err.code === 'LOW_RAM_NATIVE_PDF_REQUIRED')
        assert.equal(jsCalls, 2)

        // 7. Settings UI control state unlocks manual PDF.js choice when UltraLow blocks auto-fallback
        const blockedUi = resolveAndroidPdfEngineControlState({
            isTauri: true, isAndroid: true, nativeAvailable: false,
            preferNativePdfOnly: true, explicitEnginePreference: null, effectiveEngine: 'mupdf',
        })
        assert.equal(blockedUi.selectDisabled, false, 'Select must remain enabled so user can manually switch to PDF.js')
        assert.equal(blockedUi.selectValue, 'mupdf')
        assert.equal(blockedUi.allowManualPdfJsChoice, true)
        assert.equal(resolvePdfFallbackPolicy({ isTauri: true, isAndroid: true, preferNativePdfOnly: true, explicitEnginePreference: 'mupdf' }).allowPdfJsFallback, false)

        // 8. MuPdfTauriDriver.open passes profile.mupdfStoreMb (16) and destroyAsync awaits structured mupdf_close_document
        MuPdfTauriDriver.prototype.open = origNativeOpen
        const calls = []
        let resolveClose
        platformBridge._invokeTauri = async (cmd, args) => {
            calls.push({ cmd, args })
            if (cmd === 'mupdf_open_document') return { docId: 'doc-42', numPages: 2, defaultWidth: 600, defaultHeight: 800 }
            if (cmd === 'mupdf_close_document') return await new Promise(r => { resolveClose = () => r({ closed: true, status: 'closed' }) })
            return null
        }
        const mupdf = new MuPdfTauriDriver()
        await mupdf.open({ nativePath: '/tmp/test.pdf' })
        const openCall = calls.find(c => c.cmd === 'mupdf_open_document')
        assert.equal(openCall.args.maxStoreMb, 16)

        let closed = false
        const closeTask = mupdf.destroyAsync().then(res => { closed = true; return res })
        await Promise.resolve()
        assert.equal(closed, false)
        resolveClose()
        const outcome = await closeTask
        assert.equal(closed, true)
        assert.equal(outcome.status, 'closed')
        assert.equal(calls.filter(c => c.cmd === 'mupdf_close_document').length, 1)
    } finally {
        MuPdfTauriDriver.isAvailable = origAvail
        MuPdfTauriDriver.prototype.open = origNativeOpen
        PdfJsDriver.prototype.open = origJsOpen
        platformBridge.getPdfRenderBudget = origGetBudget
        platformBridge.getExplicitAndroidPdfEnginePreference = origGetExplicitPref
        platformBridge._invokeTauri = origInvoke
        if (origIsAndroidDesc) Object.defineProperty(platformBridge, 'isAndroid', origIsAndroidDesc)
        else delete platformBridge.isAndroid
        if (origIsTauriDesc) Object.defineProperty(platformBridge, 'isTauri', origIsTauriDesc)
        else delete platformBridge.isTauri
    }
})

test('ObjectUrlPool enforces setMaxCapacity and pruneUnused(true)', () => {
    const prevCreate = URL.createObjectURL
    const prevRevoke = URL.revokeObjectURL
    const prevDoc = globalThis.document
    let seq = 0
    const revoked = []
    try {
        URL.createObjectURL = () => `blob:cover-${++seq}`
        URL.revokeObjectURL = (url) => revoked.push(url)
        globalThis.document = { querySelectorAll: () => [{ src: 'blob:cover-2', getAttribute: () => null }] }

        const pool = new ObjectUrlPool(10)
        pool.get('b1', { size: 10, type: 'image/jpeg' }, 1)
        pool.get('b2', { size: 10, type: 'image/jpeg' }, 1)
        pool.get('b3', { size: 10, type: 'image/jpeg' }, 1)
        pool.get('b4', { size: 10, type: 'image/jpeg' }, 1)
        assert.equal(pool.cache.size, 4)

        pool.setMaxCapacity(2)
        assert.equal(pool.maxCapacity, 2)
        assert.ok(pool.cache.size <= 2, 'setMaxCapacity prunes excess unused URLs')

        pool.pruneUnused(true)
        assert.equal(pool.cache.has('b2'), true, 'Active DOM-mounted URL stays live')
        assert.equal(pool.cache.size, 1)
        assert.ok(revoked.includes('blob:cover-1'))
    } finally {
        URL.createObjectURL = prevCreate
        URL.revokeObjectURL = prevRevoke
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc
    }
})

test('OcrService tears down idle workers on timer and trimIdleWorkers without killing active runs', async () => {
    const prevProfile = globalThis.__LINDEN_MEMORY_PROFILE__
    try {
        globalThis.__LINDEN_MEMORY_PROFILE__ = { ocrWorkerIdleMs: 25 }
        const svc = new OcrService()
        let terminated = 0
        svc._worker = {
            recognize: async () => ({ data: { text: 'hello', lines: [] } }),
            terminate: async () => { terminated++ },
        }
        const res = await svc.recognizeCanvas({ width: 10, height: 10 })
        assert.equal(res.text, 'hello')
        assert.ok(svc._idleTimer != null, 'Idle timer should be scheduled after recognition completes')

        await new Promise(r => setTimeout(r, 60))
        assert.equal(terminated, 1, 'Idle worker terminated automatically after timeout')
        assert.equal(svc._worker, null)

        // Active recognition must NOT be terminated by moderate trimIdleWorkers
        let releaseRecognize
        let activeTerminated = 0
        svc._worker = {
            recognize: () => new Promise(r => { releaseRecognize = () => r({ data: { text: 'ok', lines: [] } }) }),
            terminate: async () => { activeTerminated++ },
        }
        const pending = svc.recognizeCanvas({ width: 10, height: 10 })
        await Promise.resolve()
        const trimmedWhileActive = await svc.trimIdleWorkers('moderate')
        assert.equal(trimmedWhileActive, false)
        assert.equal(activeTerminated, 0)
        releaseRecognize()
        await pending
        const trimmedAfter = await svc.trimIdleWorkers('moderate')
        assert.equal(trimmedAfter, true)
        assert.equal(activeTerminated, 1)
    } finally {
        globalThis.__LINDEN_MEMORY_PROFILE__ = prevProfile
    }
})

test('UltraLow smart defaults and lazy-loading invariants hold', async () => {
    const prevProfile = globalThis.__LINDEN_MEMORY_PROFILE__
    try {
        applyMemoryProfileToDocument(resolveMemoryProfile({
            nativeProfile: { totalRamMb: 2048, isLowRamDevice: true },
            os: 'android',
            isAndroid: true,
        }))
        assert.equal(resolveDefaultOcrIdlePrefetch(), false)
        assert.equal(getDefaultReaderSettings({ isMobile: true, isAndroid: true }).pageTurnMode, 'none')

        let persistedLoads = 0
        const engine = new FullTextSearchEngine({
            db: { getAllBookSearchIndexes: async () => { persistedLoads++; return [] } },
            bridge: { isTauri: false },
        })
        engine.setResourceBudget(globalThis.__LINDEN_MEMORY_PROFILE__)
        assert.equal(await engine.loadPersistedIndexes(), 0)
        assert.equal(persistedLoads, 0, 'Auto fulltext hydration skipped on UltraLow')
        assert.equal(await engine.loadPersistedIndexes({ manual: true }), 0)
        assert.equal(persistedLoads, 1, 'Manual fulltext hydration still works')
    } finally {
        globalThis.__LINDEN_MEMORY_PROFILE__ = prevProfile
    }

    // Verify lazy dynamic imports for heavy optional modules
    const pdfToolsSrc = fs.readFileSync(path.join(ROOT, 'js', 'pdf-tools-controller.js'), 'utf8')
    const advSettingsSrc = fs.readFileSync(path.join(ROOT, 'js', 'advanced-settings.js'), 'utf8')
    const pageTurnSrc = fs.readFileSync(path.join(ROOT, 'js', 'page-turn-controller.js'), 'utf8')
    const pdfCoverSrc = fs.readFileSync(path.join(ROOT, 'js', 'pdf-cover.js'), 'utf8')
    assert.equal(/^import\s+.*from\s+['"]\.\/ocr-service\.js['"]/m.test(pdfToolsSrc), false)
    assert.equal(/^import\s+.*from\s+['"]\.\/ocr-service\.js['"]/m.test(advSettingsSrc), false)
    assert.equal(/^import\s+.*from\s+['"]\.\/curl-webgl\.js['"]/m.test(pageTurnSrc), false)
    assert.equal(pdfCoverSrc.includes('view.js?v='), false, 'pdf-cover.js must not instantiate a duplicate view.js module')
})

test('P1-1: PdfViewport trimMemory preserves dual/continuous visible pages, avoids canvas re-caching, and resumes cleanly', () => {
    let resumeRenders = 0
    const makeSlot = () => {
        const cvs = { width: 1000, height: 1000, removed: false, remove() { this.removed = true } }
        return {
            _fullRaster: { generation: 1, canvas: cvs, scale: 1 },
            removed: false,
            remove() { this.removed = true },
            querySelectorAll() { return [cvs] },
        }
    }
    const vp = Object.assign(Object.create(PdfViewport.prototype), {
        _destroyed: false,
        _inFlightRenders: new Map([[11, { abortController: { aborted: false, abort() { this.aborted = true } } }]]),
        _activeDriverTasks: new Map(),
        _renderQueue: [{ page: 9 }, { page: 10 }, { page: 11 }],
        _bitmapCache: new Map(),
        _bitmapCacheBytes: 0,
        _bitmapCacheLimitBytes: 12 * 1024 * 1024,
        _nativeGeometry: new Map([[9, []], [10, []], [11, []]]),
        _nativeGeometryUse: new Map([[9, 1], [10, 2], [11, 3]]),
        _loadGeneration: 1,
        options: {},
        currentPage: 9,
        scrollArea: { scrollTop: 0, clientHeight: 800 },
        pageOffsets: [{}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}],
        activeSlots: new Map([[9, makeSlot()], [10, makeSlot()], [11, makeSlot()]]),
        _failPageReadyWaiters() {},
        _findVisibleRange() { return { first: 9, last: 10 } },
        _renderVisibleSlots() { resumeRenders++ },
    })

    const offscreenSlot = vp.activeSlots.get(11)
    const offscreenCanvas = offscreenSlot._fullRaster.canvas
    vp.trimMemory('critical')
    assert.deepEqual([...vp.activeSlots.keys()], [9, 10], 'Both visible dual/continuous pages must survive critical trim')
    assert.equal(vp._bitmapCacheBytes, 0, 'Critical trim must NEVER park discarded canvases back into _bitmapCache')
    assert.equal(vp._bitmapCache.size, 0)
    assert.equal(offscreenCanvas.width, 0)
    assert.equal(offscreenCanvas.height, 0)
    assert.deepEqual(vp._renderQueue.map(x => x.page), [9, 10], 'Offscreen queued renders must be dropped')

    // Second consecutive critical trim must remain stable at 0 cached bytes
    vp.trimMemory('critical')
    assert.deepEqual([...vp.activeSlots.keys()], [9, 10])
    assert.equal(vp._bitmapCacheBytes, 0)

    // Foreground recovery triggers visible-slot reconciliation without requiring scroll
    vp.resumeFromBackground()
    assert.equal(resumeRenders, 1)
})

test('P1-3: PdfCloseQueue serializes direct switches, A->B->C transitions, and surfaces close timeouts', async () => {
    const queue = new PdfCloseQueue()
    let finishA, finishB
    const pA = new Promise(r => { finishA = () => r({ closed: true, status: 'closed' }) })
    const pB = new Promise(r => { finishB = () => r({ closed: false, status: 'timeout' }) })

    queue.enqueue({ destroyAsync: () => pA }, null)
    assert.equal(queue.pendingCount, 1)

    let waiterBSettled = false
    let waiterCSettled = false
    const drainB = queue.drain().then(() => { waiterBSettled = true })
    // C enqueues B's close while A is still pending; neither B nor C may finish prematurely
    queue.enqueue(null, { destroyAsync: () => pB })
    const drainC = queue.drain().then(() => { waiterCSettled = true })

    await Promise.resolve()
    assert.equal(waiterBSettled, false)
    assert.equal(waiterCSettled, false)

    finishA()
    await new Promise(r => setTimeout(r, 10))
    assert.equal(waiterCSettled, false, 'C must still wait for B to finish')

    finishB()
    await Promise.all([drainB, drainC])
    assert.equal(waiterBSettled, true)
    assert.equal(waiterCSettled, true)
    assert.equal(queue.pendingCount, 0)
    assert.equal(queue.consumeCloseTimeout(), true, 'Timeout outcome must be surfaced once for low-RAM open throttling')
    assert.equal(queue.consumeCloseTimeout(), false)
})

test('P1-4: withZipLoader cleans up temporary ZIP caches & callbacks across repeated cover extractions', async () => {
    const prevNodeFilter = globalThis.NodeFilter
    const prevHTMLElement = globalThis.HTMLElement
    const prevCustomElements = globalThis.customElements
    try {
        if (!globalThis.NodeFilter) globalThis.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 }
        if (!globalThis.HTMLElement) globalThis.HTMLElement = class HTMLElement {}
        if (!globalThis.customElements) globalThis.customElements = { get: () => null, define: () => {} }
        const { withZipLoader } = await import('../foliate-js-main/view.js')
        const { crc32 } = await import('node:zlib')

        const u16 = n => [n & 255, n >> 8 & 255]
        const u32 = n => [...u16(n), ...u16(n >>> 16)]
        const name = Buffer.from('cover.jpg')
        const data = Buffer.alloc(65536, 0x42)
        const crc = crc32(data)
        const head = [...u16(20), ...Array(8).fill(0), ...u32(crc), ...u32(data.length), ...u32(data.length), ...u16(name.length), 0, 0]
        const local = Buffer.from([80, 75, 3, 4, ...head, ...name])
        const central = Buffer.from([80, 75, 1, 2, 20, 0, ...head, ...Array(14).fill(0), ...name])
        const end = Buffer.from([80, 75, 5, 6, 0, 0, 0, 0, 1, 0, 1, 0, ...u32(central.length), ...u32(local.length + data.length), 0, 0])
        const zipBlob = new Blob([local, data, central, end])

        const baseline = globalThis.__LINDEN_ZIP_TRIM_REGISTRY__?.size || 0
        for (let i = 0; i < 8; i++) {
            const cover = await withZipLoader(zipBlob, loader => loader.loadBlob('cover.jpg', 'image/jpeg'))
            assert.equal(cover.size, 65536)
        }
        assert.equal(globalThis.__LINDEN_ZIP_TRIM_REGISTRY__.size, baseline, 'All temporary ZIP loaders must unregister on completion')
    } finally {
        if (prevNodeFilter === undefined) delete globalThis.NodeFilter; else globalThis.NodeFilter = prevNodeFilter
        if (prevHTMLElement === undefined) delete globalThis.HTMLElement; else globalThis.HTMLElement = prevHTMLElement
        if (prevCustomElements === undefined) delete globalThis.customElements; else globalThis.customElements = prevCustomElements
    }
})

test('Startup timing: waitForStartupProfile resolves ultra_low before default settings & late arrival preserves explicit choice', async () => {
    const prevProfile = globalThis.__LINDEN_MEMORY_PROFILE__
    const prevIsAndroid = Object.getOwnPropertyDescriptor(platformBridge, 'isAndroid')
    const prevIsTauri = Object.getOwnPropertyDescriptor(platformBridge, 'isTauri')
    const prevInvoke = platformBridge._invokeTauri
    const prevNative = platformBridge._nativeMemoryProfile
    try {
        Object.defineProperty(platformBridge, 'isAndroid', { value: true, configurable: true })
        Object.defineProperty(platformBridge, 'isTauri', { value: true, configurable: true })
        platformBridge._nativeMemoryProfile = null
        let deliver
        platformBridge._invokeTauri = async cmd => cmd === 'android_get_memory_profile'
            ? await new Promise(r => { deliver = r })
            : true

        const lateProfiles = []
        const mgr = installMemoryPressureManager({
            platformBridge,
            onProfileResolved: p => lateProfiles.push(p),
        })
        setTimeout(() => deliver?.({ totalRamMb: 2048, isLowRamDevice: true }), 15)
        const waited = await mgr.waitForStartupProfile(250)
        assert.equal(waited.tier, 'ultra_low')
        const defaults = migrateLegacyReaderSettings(null, { isMobile: true, isAndroid: true }).settings
        assert.equal(defaults.pageTurnMode, 'none', 'UltraLow startup must resolve pageTurnMode to none before first settings use')
        const preserved = migrateLegacyReaderSettings({ pageTurnMode: 'slide' }, { isMobile: true, isAndroid: true }).settings
        assert.equal(preserved.pageTurnMode, 'slide', 'Explicit user pageTurnMode must never be overridden by RAM tier')
        assert.equal(lateProfiles.length, 1)
        mgr.dispose()
    } finally {
        platformBridge._invokeTauri = prevInvoke
        platformBridge._nativeMemoryProfile = prevNative
        globalThis.__LINDEN_MEMORY_PROFILE__ = prevProfile
        if (prevIsAndroid) Object.defineProperty(platformBridge, 'isAndroid', prevIsAndroid)
        else delete platformBridge.isAndroid
        if (prevIsTauri) Object.defineProperty(platformBridge, 'isTauri', prevIsTauri)
        else delete platformBridge.isTauri
    }
})
