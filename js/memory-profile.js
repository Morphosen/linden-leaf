// js/memory-profile.js - Pure 3-tier memory profile + runtime memory-pressure & WebView-compat controller
// Cross-platform (Windows + Android), tuned for 2GB-4GB Android 8+ / E-Ink / older WebViews.

const WEBVIEW_WARN_SESSION_KEY = 'linden_webview_outdated_warned'
// Real JS syntax floor across core modules (`??=` in ES2021 requires Chrome 85+).
export const MIN_RECOMMENDED_WEBVIEW_MAJOR = 85

/**
 * Pure policy deciding whether opening a PDF may fall back to PDF.js when native
 * MuPDF is unavailable or fails. Single source of truth for AdaptivePdfDriver and UI.
 */
export function resolvePdfFallbackPolicy({
    isTauri = false,
    isAndroid = false,
    preferNativePdfOnly = false,
    explicitEnginePreference = null,
    nativeAvailable = false,
    failureKind = 'unavailable',
} = {}) {
    if (failureKind === 'password') {
        return Object.freeze({ allowPdfJsFallback: false, reason: 'PASSWORD_REQUIRED' })
    }
    if (!isTauri) {
        return Object.freeze({ allowPdfJsFallback: true, reason: 'WEB_BROWSER' })
    }
    if (isAndroid && preferNativePdfOnly) {
        if (explicitEnginePreference === 'pdfjs') {
            return Object.freeze({ allowPdfJsFallback: true, reason: 'EXPLICIT_PDFJS' })
        }
        return Object.freeze({
            allowPdfJsFallback: false,
            reason: 'LOW_RAM_NATIVE_PDF_REQUIRED',
            nativeAvailable: Boolean(nativeAvailable),
        })
    }
    return Object.freeze({ allowPdfJsFallback: true, reason: 'DEFAULT_FALLBACK' })
}

/**
 * Pure UI state for the Android PDF engine selector so settings and error hints never contradict.
 */
export function resolveAndroidPdfEngineControlState({
    isTauri = false,
    isAndroid = false,
    nativeAvailable = false,
    preferNativePdfOnly = false,
    explicitEnginePreference = null,
    effectiveEngine = 'mupdf',
    switching = false,
    activeDriverKind = null,
} = {}) {
    const canUseNative = nativeAvailable === true
    const policy = resolvePdfFallbackPolicy({
        isTauri,
        isAndroid,
        preferNativePdfOnly,
        explicitEnginePreference,
        nativeAvailable: canUseNative,
        failureKind: 'unavailable',
    })
    const allowManualPdfJsChoice = !canUseNative && !policy.allowPdfJsFallback
    const selectValue = canUseNative
        ? (effectiveEngine === 'pdfjs' ? 'pdfjs' : 'mupdf')
        : (allowManualPdfJsChoice ? 'mupdf' : 'pdfjs')
    const selectDisabled = Boolean(switching) || (!canUseNative && !allowManualPdfJsChoice)
    return Object.freeze({
        selectValue,
        selectDisabled,
        allowManualPdfJsChoice,
        showUnavailableHint: nativeAvailable === false,
        showFallbackHint: Boolean(canUseNative && !switching && effectiveEngine === 'mupdf' && activeDriverKind === 'pdfjs'),
    })
}

/**
 * Serializes PDF teardown across direct book switches, reader close, cancellation,
 * and rapid A->B->C transitions without allowing an early waiter to clear in-flight closes.
 */
export class PdfCloseQueue {
    constructor() {
        this._inFlight = new Set()
        this.lastCloseTimedOut = false
    }

    enqueue(viewport = null, driver = null) {
        const tasks = []
        if (viewport) {
            try {
                const res = typeof viewport.destroyAsync === 'function'
                    ? viewport.destroyAsync()
                    : viewport.destroy?.()
                if (res && typeof res.then === 'function') tasks.push(res)
            } catch (err) {
                console.warn('[PdfCloseQueue] viewport destroy warning:', err)
            }
        }
        if (driver) {
            try {
                const res = typeof driver.destroyAsync === 'function'
                    ? driver.destroyAsync()
                    : driver.destroy?.()
                if (res && typeof res.then === 'function') tasks.push(res)
            } catch (err) {
                console.warn('[PdfCloseQueue] driver destroy warning:', err)
            }
        }
        if (!tasks.length) return Promise.resolve({ status: 'closed', closed: true, timedOut: false })
        const tracked = Promise.allSettled(tasks).then((settled) => {
            let timedOut = false
            for (const entry of settled) {
                const val = entry.status === 'fulfilled' ? entry.value : null
                if (val && (val.status === 'timeout' || val.timedOut === true)) {
                    timedOut = true
                }
            }
            if (timedOut) this.lastCloseTimedOut = true
            return { status: timedOut ? 'timeout' : 'closed', closed: !timedOut, timedOut }
        }).finally(() => {
            this._inFlight.delete(tracked)
        })
        this._inFlight.add(tracked)
        return tracked
    }

    async drain() {
        while (this._inFlight.size > 0) {
            const batch = Array.from(this._inFlight)
            await Promise.allSettled(batch)
        }
        return { timedOut: this.lastCloseTimedOut }
    }

    consumeCloseTimeout() {
        const timedOut = this.lastCloseTimedOut
        this.lastCloseTimedOut = false
        return timedOut
    }

    get pendingCount() {
        return this._inFlight.size
    }
}

/**
 * Detect Chromium/Android WebView major version from native profile or User-Agent.
 * @param {object|null} [nativeProfile]
 * @param {string|null} [ua]
 * @returns {number} Major version (>0) or 0 when undetectable
 */
export function detectWebViewMajorVersion(nativeProfile = null, ua = null) {
    const nativeMajor = Number(nativeProfile?.webviewMajorVersion)
    if (Number.isFinite(nativeMajor) && nativeMajor > 0) {
        return Math.floor(nativeMajor)
    }
    const agent = typeof ua === 'string'
        ? ua
        : (typeof globalThis.navigator?.userAgent === 'string' ? globalThis.navigator.userAgent : '')
    if (!agent) return 0
    const match = agent.match(/(?:Chrome|Chromium|EdgA|WebView)\/(\d+)\./i)
    if (match) {
        const parsed = parseInt(match[1], 10)
        if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    return 0
}

/**
 * Pure 3-tier memory budget resolver.
 * @param {object} [params]
 * @param {object|null} [params.nativeProfile] Native Android memory profile from `android_get_memory_profile`
 * @param {string} [params.os] Operating system ('android' | 'windows' | 'macos' | 'linux' | 'browser')
 * @param {boolean} [params.isAndroid]
 * @param {number|null} [params.deviceMemory] navigator.deviceMemory in GiB
 * @returns {Readonly<object>}
 */
export function resolveMemoryProfile({ nativeProfile = null, os = '', isAndroid = false, deviceMemory = undefined } = {}) {
    const android = Boolean(isAndroid || os === 'android')
    const resolvedOs = os || (android ? 'android' : 'browser')
    const np = (nativeProfile && typeof nativeProfile === 'object') ? nativeProfile : null
    const totalRamMb = Number(np?.totalRamMb)
    const hasNativeRam = Number.isFinite(totalRamMb) && totalRamMb > 0
    const dm = (typeof deviceMemory === 'number' && Number.isFinite(deviceMemory) && deviceMemory > 0)
        ? deviceMemory
        : null

    let tier = 'high'
    if (android && hasNativeRam) {
        if (Boolean(np?.isLowRamDevice) || totalRamMb <= 2560) {
            tier = 'ultra_low'
        } else if (totalRamMb <= 4608) {
            tier = 'standard'
        } else {
            tier = 'high'
        }
    } else if (android) {
        if (dm !== null && dm <= 2) tier = 'ultra_low'
        else tier = 'standard'
    } else {
        if (dm !== null && dm <= 2) tier = 'ultra_low'
        else if (dm !== null && dm <= 4) tier = 'standard'
        else tier = 'high'
    }

    const webviewMajorVersion = detectWebViewMajorVersion(np)
    const meta = {
        tier,
        os: resolvedOs,
        isAndroid: android,
        totalRamMb: hasNativeRam ? Math.round(totalRamMb) : 0,
        isLowRamDevice: Boolean(np?.isLowRamDevice),
        webviewMajorVersion,
    }

    if (tier === 'ultra_low') {
        return Object.freeze({
            ...meta,
            isLowMemoryDevice: true,
            mupdfStoreMb: 16,
            bitmapCacheLimitBytes: 12 * 1024 * 1024,
            bufferPages: 1,
            renderConcurrency: 1,
            maxDpr: 1.5,
            maxCompositePixels: 4_000_000,
            maxCompositeViewportFactor: 2.0,
            zipBlobCacheMaxBytes: 12 * 1024 * 1024,
            zipBlobCacheMaxEntries: 16,
            zipTextCacheMaxEntries: 24,
            zipTextCacheMaxBytes: 8 * 1024 * 1024,
            coverPoolMaxCapacity: 64,
            preferNativePdfOnly: android,
            defaultOcrIdlePrefetch: false,
            defaultPageTurnEffect: 'none',
            allowAutoFulltextIndex: false,
            preferSystemFontsForUi: true,
            ocrWorkerIdleMs: 15_000,
        })
    }

    if (tier === 'standard') {
        return Object.freeze({
            ...meta,
            isLowMemoryDevice: true,
            mupdfStoreMb: 32,
            bitmapCacheLimitBytes: 24 * 1024 * 1024,
            bufferPages: 1,
            renderConcurrency: 1,
            maxDpr: 2.0,
            maxCompositePixels: 6_000_000,
            maxCompositeViewportFactor: 2.2,
            zipBlobCacheMaxBytes: 24 * 1024 * 1024,
            zipBlobCacheMaxEntries: 24,
            zipTextCacheMaxEntries: 48,
            zipTextCacheMaxBytes: 16 * 1024 * 1024,
            coverPoolMaxCapacity: 180,
            preferNativePdfOnly: false,
            defaultOcrIdlePrefetch: !android,
            defaultPageTurnEffect: null,
            allowAutoFulltextIndex: !android,
            preferSystemFontsForUi: false,
            ocrWorkerIdleMs: 45_000,
        })
    }

    return Object.freeze({
        ...meta,
        isLowMemoryDevice: false,
        mupdfStoreMb: android ? 48 : 64,
        bitmapCacheLimitBytes: android ? 32 * 1024 * 1024 : 128 * 1024 * 1024,
        bufferPages: android ? 1 : 2,
        renderConcurrency: android ? 1 : 2,
        maxDpr: android ? 2.5 : 3.0,
        maxCompositePixels: 10_000_000,
        maxCompositeViewportFactor: 2.5,
        zipBlobCacheMaxBytes: 64 * 1024 * 1024,
        zipBlobCacheMaxEntries: 32,
        zipTextCacheMaxEntries: 64,
        zipTextCacheMaxBytes: 32 * 1024 * 1024,
        coverPoolMaxCapacity: android ? 300 : 800,
        preferNativePdfOnly: false,
        defaultOcrIdlePrefetch: true,
        defaultPageTurnEffect: null,
        allowAutoFulltextIndex: true,
        preferSystemFontsForUi: false,
        ocrWorkerIdleMs: 120_000,
    })
}

/**
 * Publish resolved memory profile to globalThis and document root attributes/classes.
 * @param {object} profile
 */
export function applyMemoryProfileToDocument(profile) {
    if (!profile || typeof profile !== 'object') return null
    globalThis.__LINDEN_MEMORY_PROFILE__ = profile
    if (typeof document !== 'undefined' && document.documentElement) {
        const root = document.documentElement
        if (root.dataset) root.dataset.memoryTier = profile.tier || 'standard'
        root.classList?.toggle?.('memory-tier-ultra-low', profile.tier === 'ultra_low' || Boolean(profile.preferSystemFontsForUi))
    }
    return profile
}

function maybeWarnOutdatedWebView({ profile, nativeProfile, platformBridge, dialogs, t }) {
    if (!platformBridge?.isAndroid && !profile?.isAndroid) return false
    const major = detectWebViewMajorVersion(nativeProfile || profile)
    if (!(major > 0 && major < MIN_RECOMMENDED_WEBVIEW_MAJOR)) return false
    try {
        if (typeof sessionStorage !== 'undefined') {
            if (sessionStorage.getItem(WEBVIEW_WARN_SESSION_KEY) === '1') return false
            sessionStorage.setItem(WEBVIEW_WARN_SESSION_KEY, '1')
        }
    } catch (err) {
        console.warn('[MemoryProfile] sessionStorage check failed:', err)
    }
    const msg = typeof t === 'function'
        ? t('app.webviewOutdatedWarning', { version: major })
        : `Android System WebView (${major}) is outdated; updating it is recommended.`
    dialogs?.showToast?.(msg, 'warning')
    return true
}

function applyInitialMuPdfStoreLimit(profile, platformBridge) {
    if (!platformBridge?.isTauri || !profile) return
    let targetMb = profile.mupdfStoreMb
    if (!platformBridge.isAndroid && typeof localStorage !== 'undefined') {
        try {
            const raw = localStorage.getItem('linden_pdf_store_mb')
            const saved = raw != null ? Number(raw) : NaN
            if (Number.isFinite(saved) && saved >= 8 && saved <= 1024) {
                targetMb = saved
            }
        } catch (err) {
            console.warn('[MemoryProfile] Could not read linden_pdf_store_mb:', err)
        }
    }
    if (Number.isFinite(targetMb) && targetMb >= 8) {
        platformBridge._invokeTauri?.('mupdf_set_store_limit', { maxMb: Math.round(targetMb) })
            ?.catch?.(err => console.warn('[MemoryProfile] mupdf_set_store_limit notice:', err))
    }
}

/**
 * Install runtime memory-profile bootstrap, outdated WebView toast, and memory-pressure listeners.
 */
export function installMemoryPressureManager({ app = null, platformBridge = null, coverUrlPool = null, dialogs = null, t = null, onProfileResolved = null } = {}) {
    if (typeof globalThis !== 'undefined') globalThis.__LINDEN_APP_BOOTED__ = true
    const syncBudgetConsumers = (profile) => {
        if (!profile) return
        applyMemoryProfileToDocument(profile)
        coverUrlPool?.setMaxCapacity?.(profile.coverPoolMaxCapacity)
        const resourceBudget = platformBridge?.getResourceBudget?.() || {
            isLowMemoryDevice: profile.isLowMemoryDevice,
            maxConcurrent: profile.renderConcurrency,
        }
        const merged = { ...resourceBudget, tier: profile.tier, allowAutoFulltextIndex: profile.allowAutoFulltextIndex }
        app?.importQueue?.setResourceBudget?.(merged)
        app?.fullTextSearchEngine?.setResourceBudget?.(merged)
        globalThis.__LINDEN_FULLTEXT_ENGINE__?.setResourceBudget?.(merged)
        if (app?.pdfViewport && typeof app.pdfViewport.setResourceBudget === 'function') {
            app.pdfViewport.setResourceBudget(platformBridge?.getPdfRenderBudget?.() || profile)
        }
    }

    // Apply synchronous fallback immediately before async native IPC completes
    const initialProfile = platformBridge?.getMemoryProfile?.() || resolveMemoryProfile()
    syncBudgetConsumers(initialProfile)

    let resolvedProfile = null
    const ready = Promise.resolve().then(async () => {
        const profile = (typeof platformBridge?.initMemoryProfile === 'function')
            ? await platformBridge.initMemoryProfile()
            : initialProfile
        resolvedProfile = profile
        syncBudgetConsumers(profile)
        applyInitialMuPdfStoreLimit(profile, platformBridge)
        try {
            onProfileResolved?.(profile)
        } catch (err) {
            console.warn('[MemoryProfile] onProfileResolved warning:', err)
        }
        maybeWarnOutdatedWebView({
            profile,
            nativeProfile: platformBridge?._nativeMemoryProfile || null,
            platformBridge,
            dialogs: dialogs || app?.dialogs,
            t,
        })
        return profile
    }).catch(err => {
        console.warn('[MemoryProfile] Startup profile init warning:', err)
        resolvedProfile = initialProfile
        return initialProfile
    })

    const waitForStartupProfile = async (timeoutMs = 250) => {
        if (resolvedProfile) return resolvedProfile
        if (!platformBridge?.isAndroid) return await ready
        let timer = null
        try {
            return await Promise.race([
                ready,
                new Promise(resolve => {
                    timer = setTimeout(() => resolve(platformBridge?.getMemoryProfile?.() || initialProfile), Math.max(0, timeoutMs))
                    timer.unref?.()
                })
            ])
        } finally {
            if (timer) clearTimeout(timer)
        }
    }

    const trim = (severity = 'moderate') => {
        const level = ['background', 'moderate', 'critical'].includes(severity) ? severity : 'moderate'
        const aggressive = level === 'critical'
        try {
            coverUrlPool?.pruneUnused?.(true)
        } catch (err) {
            console.warn('[MemoryPressure] coverUrlPool prune warning:', err)
        }
        try {
            globalThis.__LINDEN_TRIM_ZIP_CACHES__?.(aggressive)
        } catch (err) {
            console.warn('[MemoryPressure] zip cache trim warning:', err)
        }
        try {
            app?.pdfViewport?.trimMemory?.(level)
        } catch (err) {
            console.warn('[MemoryPressure] pdfViewport trim warning:', err)
        }
        try {
            platformBridge?.trimMuPdfMemory?.(aggressive)?.catch?.(err => {
                console.warn('[MemoryPressure] MuPDF trim warning:', err)
            })
        } catch (err) {
            console.warn('[MemoryPressure] MuPDF trim invoke warning:', err)
        }
        try {
            globalThis.__LINDEN_TRIM_OCR__?.(level)
        } catch (err) {
            console.warn('[MemoryPressure] OCR trim warning:', err)
        }
    }

    const onMemoryPressure = (event) => {
        const severity = event?.detail?.severity || 'moderate'
        trim(severity)
    }

    const onVisibilityChange = () => {
        if (typeof document === 'undefined') return
        if (document.hidden) {
            trim('background')
        } else {
            try {
                app?.pdfViewport?.resumeFromBackground?.()
            } catch (err) {
                console.warn('[MemoryPressure] pdfViewport resume warning:', err)
            }
        }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('linden:memory-pressure', onMemoryPressure)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibilityChange)
    }

    return {
        ready,
        waitForStartupProfile,
        trim,
        dispose() {
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('linden:memory-pressure', onMemoryPressure)
            }
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
                document.removeEventListener('visibilitychange', onVisibilityChange)
            }
        }
    }
}
