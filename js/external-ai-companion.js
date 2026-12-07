/**
 * external-ai-companion.js
 * Manages Linden Leaf's External AI Browser Companion ("Bring Your Own AI"):
 * - Portable versioned ReadingReference snapshots & recent-reference anchor history
 * - Per-book external conversation URL / tab / window binding
 * - Extension-gated reference delivery to a trusted browser editor
 * - Low-coupling knowledge backflow (Clipboard / Explicit Selection Menu -> Confirmed Origin Reference Note)
 * - Browser tab reuse, DWM side-by-side docking, and lazy snap watcher
 */

import { t } from './i18n.js'
import { escapeHTML } from './ui-format.js'
import {
    createReferenceSnapshot,
    extractEnclosingSentenceContext,
    formatExternalAiReferencePrompt
} from './ai-context.js'
import * as db from './db.js'
import { normalizeHighlightColor, DEFAULT_HIGHLIGHT_COLOR } from './highlight-palette.js'

const COMPANION_CFG_KEY = 'linden_ai_companion_config'
const COMPANION_SESSIONS_KEY = 'linden_ai_companion_sessions'
const MAX_RECENT_REFERENCES = 25
const MAX_BOOK_SESSIONS = 100

export const EXTERNAL_AI_PROVIDERS = Object.freeze({
    chatgpt: Object.freeze({
        id: 'chatgpt',
        name: 'ChatGPT',
        url: 'https://chatgpt.com',
        origin: 'https://chatgpt.com',
        hasAdapter: true
    }),
    gemini: Object.freeze({
        id: 'gemini',
        name: 'Gemini',
        url: 'https://gemini.google.com/app',
        origin: 'https://gemini.google.com',
        hasAdapter: true
    }),
    aistudio: Object.freeze({
        id: 'aistudio',
        name: 'Google AI Studio',
        url: 'https://aistudio.google.com/prompts/new_chat',
        origin: 'https://aistudio.google.com',
        hasAdapter: true
    }),
    deepseek: Object.freeze({
        id: 'deepseek',
        name: 'DeepSeek',
        url: 'https://chat.deepseek.com',
        origin: 'https://chat.deepseek.com',
        hasAdapter: true
    }),
    custom: Object.freeze({
        id: 'custom',
        name: 'Custom HTTPS',
        url: '',
        origin: '',
        hasAdapter: false
    })
})

export const DEFAULT_COMPANION_CONFIG = Object.freeze({
    companionMode: 'sidebar', // 'sidebar' | 'external'
    providerId: 'chatgpt',
    customUrl: '',
    allowGenericCustomInsert: false,
    browserId: 'auto', // 'auto' | 'edge' | 'chrome' | 'brave' | 'default'
    profileDirectory: 'Default',
    autoDock: true,
    snapEnabled: true,
    compactMode: true,
    collapseSidebar: true,
    zoomPercent: 90,
    allowContextMenu: false,
    placement: 'right',
    splitRatio: 0.58,
    extensionId: ''
})

export const isCompanionExtensionId = value => /^[a-p]{32}$/.test(value || '')

export function companionConnectionReason(status, config = getCompanionConfig()) {
    if (!isCompanionExtensionId(config.extensionId)) return 'setup_required'
    if (status?.nativeHostNeedsRegistration) return 'registration_outdated'
    if (status?.nativeConnected && status.nativeExtensionId === config.extensionId) {
        const version = String(status.nativeExtensionVersion || '').split('.').map(Number)
        if (version[0] > 1 || version[0] === 1 && (version[1] > 0 || version[2] >= 2)) return ''
        return 'extension_update_required'
    }
    if (status && !status.chromeManifestRegistered && !status.edgeManifestRegistered) return 'setup_required'
    return 'bridge_offline'
}

export const connectionLabel = reason => ({
    setup_required: 'companion.extBridgeSetup',
    bridge_offline: 'companion.extBridgeRegistered',
    registration_outdated: 'companion.extBridgeRepair',
    extension_update_required: 'companion.extBridgeUpdate',
    platform_unavailable: 'companion.extBridgeUnavailable'
}[reason] || 'companion.extBridgeConnected')

const deliveryLabel = reason => ({
    page_loading_timeout: 'companion.toastPageNotReady',
    editor_not_found: 'companion.toastEditorMissing',
    ambiguous_editor: 'companion.toastEditorAmbiguous',
    low_confidence_editor: 'companion.toastEditorAmbiguous',
    untrusted_or_changed_origin: 'companion.toastOriginMismatch',
    provider_mismatch: 'companion.toastOriginMismatch',
    ime_composing: 'companion.toastImeComposing',
    insert_unverified: 'companion.toastInsertUnverified',
    popup_unavailable: 'companion.toastPopupUnavailable',
    custom_permission_required: 'companion.toastCustomPermission',
    generic_not_authorized: 'companion.toastCustomPermission',
    timeout: 'companion.toastPageNotReady'
}[reason] || 'companion.toastTabUnavailable')

export function validateCustomHttpsUrl(raw) {
    const trimmed = String(raw || '').trim()
    if (!trimmed) return { valid: false, error: t('companion.error.customUrlEmpty') }
    try {
        const parsed = new URL(trimmed)
        if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
            return { valid: false, error: t('companion.error.customUrlHttpsOnly') }
        }
        return { valid: true, url: parsed.toString(), origin: parsed.origin }
    } catch (_) {
        return { valid: false, error: t('companion.error.customUrlInvalid') }
    }
}

export function getCompanionConfig() {
    try {
        const raw = localStorage.getItem(COMPANION_CFG_KEY)
        if (raw) {
            const parsed = JSON.parse(raw)
            return { ...DEFAULT_COMPANION_CONFIG, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
        }
    } catch (_) {}
    return { ...DEFAULT_COMPANION_CONFIG }
}

export function saveCompanionConfig(patch = {}) {
    const cur = getCompanionConfig()
    const next = { ...cur }
    if (patch.companionMode === 'sidebar' || patch.companionMode === 'external') {
        next.companionMode = patch.companionMode
    }
    if (patch.providerId && EXTERNAL_AI_PROVIDERS[patch.providerId]) {
        next.providerId = patch.providerId
    }
    if (patch.customUrl !== undefined) {
        const val = String(patch.customUrl || '').trim()
        if (val) {
            const check = validateCustomHttpsUrl(val)
            if (!check.valid) throw new Error(check.error)
            next.customUrl = check.url
        } else {
            next.customUrl = ''
        }
    }
    if (patch.allowGenericCustomInsert !== undefined) next.allowGenericCustomInsert = Boolean(patch.allowGenericCustomInsert)
    if (patch.browserId !== undefined) next.browserId = String(patch.browserId || 'auto')
    if (patch.profileDirectory !== undefined) next.profileDirectory = String(patch.profileDirectory || 'Default')
    if (patch.autoDock !== undefined) next.autoDock = Boolean(patch.autoDock)
    if (patch.snapEnabled !== undefined) next.snapEnabled = Boolean(patch.snapEnabled)
    if (patch.compactMode !== undefined) next.compactMode = Boolean(patch.compactMode)
    if (patch.collapseSidebar !== undefined) next.collapseSidebar = Boolean(patch.collapseSidebar)
    if (patch.zoomPercent !== undefined) {
        const z = Number(patch.zoomPercent)
        if (Number.isFinite(z)) next.zoomPercent = Math.max(60, Math.min(150, Math.round(z)))
    }
    if (patch.allowContextMenu !== undefined) next.allowContextMenu = Boolean(patch.allowContextMenu)
    if (patch.placement === 'left' || patch.placement === 'right') next.placement = patch.placement
    if (patch.splitRatio !== undefined) {
        const r = Number(patch.splitRatio)
        if (Number.isFinite(r)) next.splitRatio = Math.max(0.45, Math.min(0.75, r))
    }
    if (patch.extensionId !== undefined) next.extensionId = String(patch.extensionId || '').trim().toLowerCase()

    try {
        localStorage.setItem(COMPANION_CFG_KEY, JSON.stringify(next))
    } catch (_) {}
    return next
}

function readSessionsMap() {
    try {
        const raw = localStorage.getItem(COMPANION_SESSIONS_KEY)
        const parsed = raw ? JSON.parse(raw) : {}
        return parsed && typeof parsed === 'object' ? parsed : {}
    } catch (_) {
        return {}
    }
}

function writeSessionsMap(map) {
    try {
        const entries = Object.entries(map)
            .sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0))
            .slice(0, MAX_BOOK_SESSIONS)
        localStorage.setItem(COMPANION_SESSIONS_KEY, JSON.stringify(Object.fromEntries(entries)))
    } catch (_) {}
}

export function getBookCompanionSession(bookId) {
    if (!bookId) return null
    const map = readSessionsMap()
    return map[String(bookId)] || null
}

export function saveBookCompanionSession(bookId, data) {
    if (!bookId || !data) return null
    const key = String(bookId)
    const map = readSessionsMap()
    const next = {
        ...(map[key] || {}),
        ...data,
        bookId: key,
        updatedAt: Date.now()
    }
    map[key] = next
    writeSessionsMap(map)
    return next
}

export function clearBookCompanionSession(bookId) {
    if (!bookId) return
    const map = readSessionsMap()
    delete map[String(bookId)]
    writeSessionsMap(map)
}

export function resolveProviderTarget(cfg = getCompanionConfig(), bookSession = null) {
    const providerId = cfg.providerId && EXTERNAL_AI_PROVIDERS[cfg.providerId] ? cfg.providerId : 'chatgpt'
    const spec = EXTERNAL_AI_PROVIDERS[providerId]
    let baseUrl = spec.url
    let baseOrigin = spec.origin
    if (providerId === 'custom') {
        const check = validateCustomHttpsUrl(cfg.customUrl)
        if (!check.valid) return { ok: false, error: check.error, providerId, hasAdapter: false }
        baseUrl = check.url
        baseOrigin = check.origin
    }
    let effectiveUrl = baseUrl
    if (bookSession?.conversationUrl && bookSession.providerId === providerId) {
        try {
            const parsedSaved = new URL(bookSession.conversationUrl)
            const allowedOrigins = providerId === 'chatgpt'
                ? ['https://chatgpt.com', 'https://chat.openai.com']
                : [baseOrigin]
            if (!parsedSaved.username && !parsedSaved.password && allowedOrigins.includes(parsedSaved.origin)) {
                effectiveUrl = parsedSaved.toString()
            }
        } catch (_) {}
    }
    return {
        ok: true,
        providerId,
        providerName: spec.name,
        hasAdapter: spec.hasAdapter,
        url: effectiveUrl,
        defaultUrl: baseUrl,
        baseOrigin
    }
}

export class ExternalAiCompanionManager {
    constructor(app) {
        this.app = app
        this.isActive = false
        this.activeTabId = null
        this._sessionRevision = 0
        this.companionHwnd = null
        this.extensionConnected = false
        this.snapDetachedByUser = false
        this.tightScreenWarned = false
        this.recentReferences = []
        this.lastDeliveredRefId = null
        this._bridgeInitialized = false
        this._tauriUnlistenEvent = null
        this._tauriUnlistenDetach = null
        this._boundWindowResize = null
        this._pillBound = false
    }

    isEnabledExternalMode() {
        return getCompanionConfig().companionMode === 'external'
    }

    recordReference(ref) {
        if (!ref || !ref.referenceId) return
        const filtered = this.recentReferences.filter(r => r.referenceId !== ref.referenceId)
        filtered.unshift(ref)
        this.recentReferences = filtered.slice(0, MAX_RECENT_REFERENCES)
        this.lastDeliveredRefId = ref.referenceId
        this._refreshPillUI()
    }

    getReferenceById(referenceId) {
        if (!referenceId) return this.recentReferences[0] || null
        return this.recentReferences.find(r => r.referenceId === referenceId) || this.recentReferences[0] || null
    }

    async buildSelectionReference(selectionInfo, { isWordContext = false } = {}) {
        const book = this.app?.currentBookData || this.app?.currentBook || null
        let sentenceContext = selectionInfo?.sentenceContext || selectionInfo?.context || ''
        if (isWordContext && !sentenceContext && selectionInfo?.text) {
            const iframe = this.app?.foliateView?.shadowRoot?.querySelector('iframe')
                || this.app?.foliateView?.querySelector('iframe')
            const doc = iframe?.contentDocument || this.app?.foliateView?.renderer?.getContents?.()?.[0]?.doc || null
            let pageText = ''
            const pageIdx = selectionInfo?.pageIndex ?? (typeof selectionInfo?.pdfTarget?.page === 'number' ? selectionInfo.pdfTarget.page : null)
            if (!doc && pageIdx != null && typeof document !== 'undefined') {
                const pageEl = document.querySelector(`.pdf-page-slot[data-page-index="${pageIdx}"], .pdf-page-container[data-page-index="${pageIdx}"]`)
                pageText = pageEl?.innerText || ''
                if (!pageText && typeof this.app?.pdfViewport?.driver?.getPlainText === 'function') {
                    pageText = await this.app.pdfViewport.driver.getPlainText(pageIdx).catch(() => '')
                }
            }
            sentenceContext = extractEnclosingSentenceContext({
                doc,
                range: selectionInfo?.range || null,
                pageText,
                selectedText: selectionInfo.text,
                maxChars: 360
            })
        }
        const enriched = {
            ...(selectionInfo || {}),
            sentenceContext,
            kind: isWordContext ? 'word_context' : (selectionInfo?.kind || 'passage')
        }
        const ref = createReferenceSnapshot(book, enriched)
        if (!ref.bookId && this.app?.currentBookId) ref.bookId = this.app.currentBookId
        return ref
    }

    async _ensureListenersAttached() {
        if (this._bridgeInitialized) return
        this._bridgeInitialized = true
        if (globalThis.__TAURI__?.event?.listen) {
            try {
                this._tauriUnlistenEvent = await globalThis.__TAURI__.event.listen('companion:event', (ev) => {
                    this._handleNativeBridgeEvent(ev?.payload)
                })
                this._tauriUnlistenDetach = await globalThis.__TAURI__.event.listen('companion:snap-detached', () => {
                    this.snapDetachedByUser = true
                    saveCompanionConfig({ snapEnabled: false })
                    this._refreshPillUI()
                    this.app?.dialogs?.showToast?.(t('companion.toastSnapDetached'), 'info')
                })
            } catch (_) {}
        }
    }

    _handleNativeBridgeEvent(msg) {
        if (!msg || typeof msg !== 'object') return
        if (msg.type === 'extension_hello') {
            this.extensionConnected = !companionConnectionReason({
                nativeConnected: true, nativeExtensionId: msg.extensionId, nativeExtensionVersion: msg.version
            }, getCompanionConfig())
            this.app?.appearance?.refreshCompanionBridgeStatusUI?.()
            if (this.isActive && this.extensionConnected) void this._syncExtensionSession()
            this._refreshPillUI()
            return
        }
        if (msg.type === 'host_disconnected') {
            this.extensionConnected = false
            this.app?.appearance?.refreshCompanionBridgeStatusUI?.()
            this._refreshPillUI()
            return
        }
        if (!this.extensionConnected) return
        if (msg.type === 'tab_bound' || msg.type === 'tab_navigated') {
            const cfg = getCompanionConfig()
            const target = resolveProviderTarget(cfg, { providerId: cfg.providerId, conversationUrl: msg.url })
            if (msg.bookId && target.ok && msg.url && target.url === msg.url) {
                saveBookCompanionSession(msg.bookId, {
                    providerId: cfg.providerId,
                    conversationUrl: msg.url,
                    conversationTitle: msg.title || '',
                    tabId: msg.tabId ?? null,
                    windowId: msg.windowId ?? null
                })
            }
            this._refreshPillUI()
            return
        }
        if (msg.type === 'tab_closed') {
            if (msg.tabId === this.activeTabId) void this.closeCompanion({ deactivate: false })
            return
        }
        if (msg.type === 'selection_backflow' && msg.selectionText) {
            this.openSaveBackflowModal(String(msg.selectionText), {
                sourceType: 'extension_menu',
                pageUrl: msg.pageUrl || '',
                pageTitle: msg.title || ''
            })
        }
    }

    async _invokeTauri(cmd, args = {}) {
        if (!globalThis.__TAURI__?.core?.invoke) return null
        return globalThis.__TAURI__.core.invoke(cmd, args)
    }

    async _readClipboardSafe() {
        try {
            if (globalThis.__TAURI__?.core?.invoke) {
                const text = await this._invokeTauri('companion_clipboard_read')
                if (typeof text === 'string' && text.trim()) return text
            }
        } catch (_) {}
        try {
            if (navigator?.clipboard?.readText) {
                return await navigator.clipboard.readText()
            }
        } catch (_) {}
        return ''
    }

    async startConfiguredBridge() {
        const cfg = getCompanionConfig()
        if (!globalThis.__TAURI__?.core?.invoke || !isCompanionExtensionId(cfg.extensionId)) return null
        await this._ensureListenersAttached()
        const status = await this._invokeTauri('companion_start_bridge', { extensionId: cfg.extensionId }).catch(() => null)
        this.extensionConnected = !companionConnectionReason(status, cfg)
        this._refreshPillUI()
        return status
    }

    _showSetup(reason, retry) {
        const session = this.app?._activeSession
        const bookId = this.app?.currentBookId
        const continueReading = retry && (() => {
            if ((!session || session.isCurrent()) && this.app?.currentBookId === bookId) return retry()
        })
        if (reason !== 'platform_unavailable' && this.app?.appearance?.openCompanionExtWizard) {
            this.app.appearance.openCompanionExtWizard({ reason, onReady: continueReading })
        } else {
            this.app?.dialogs?.showToast?.(t(connectionLabel(reason)), 'warning')
        }
    }

    async _requireConnection(retry, current) {
        const cfg = getCompanionConfig()
        const status = await this.startConfiguredBridge()
        if (!current()) return 'session_changed'
        const reason = globalThis.__TAURI__?.core?.invoke ? companionConnectionReason(status, cfg) : 'platform_unavailable'
        if (reason) this._showSetup(reason, retry)
        return reason
    }

    async _syncExtensionSession() {
        if (!this.extensionConnected) return
        const cfg = getCompanionConfig()
        const bookId = this.app?.currentBookId || null
        const target = resolveProviderTarget(cfg, bookId ? getBookCompanionSession(bookId) : null)
        await this._invokeTauri('companion_send_command', {
            command: { type: 'sync_session', bookId, providerId: cfg.providerId,
                expectedOrigin: target.ok ? target.baseOrigin : '',
                compactMode: cfg.compactMode, collapseSidebar: cfg.collapseSidebar, zoomPercent: cfg.zoomPercent,
                allowContextMenu: cfg.allowContextMenu, allowGenericFallback: cfg.allowGenericCustomInsert },
            timeoutMs: 800
        }).catch(error => console.debug('[Companion] Session sync:', error))
    }

    _currentReaderGuard() {
        const revision = this._sessionRevision
        const book = this.app?.currentBookId
        const session = this.app?._activeSession
        return () => revision === this._sessionRevision && book === this.app?.currentBookId
            && (!session || session.isCurrent())
    }

    async _bindForBook(cfg, target, bookId, previous, { dock = cfg.autoDock, current }) {
        const otherBookTabIds = Object.values(readSessionsMap())
            .filter(item => item?.bookId !== bookId && item?.providerId === cfg.providerId && Number.isInteger(item.tabId))
            .map(item => item.tabId)
        const beforeHwnds = dock
            ? await this._invokeTauri('companion_snapshot_browser_hwnds').catch(() => null)
            : null
        if (!current()) return { ok: false, reason: 'session_changed' }
        const bound = await this._invokeTauri('companion_send_command', {
            command: { type: 'open_or_bind_tab', bookId, providerId: target.providerId,
                url: target.url, expectedOrigin: target.baseOrigin, preferredTabId: previous?.tabId,
                reopenConversation: Boolean(previous?.conversationUrl && target.url !== target.defaultUrl),
                otherBookTabIds, focusWindow: true, dock, compactMode: cfg.compactMode,
                collapseSidebar: cfg.collapseSidebar, zoomPercent: cfg.zoomPercent,
                allowContextMenu: cfg.allowContextMenu, allowGenericFallback: cfg.allowGenericCustomInsert },
            timeoutMs: 4500
        }).catch(() => null)
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (!bound?.ok) return bound || { ok: false, reason: 'bridge_error' }
        if (!bound.dedicated) return { ok: false, reason: 'popup_unavailable' }
        if (previous?.windowId !== bound.windowId) this.companionHwnd = null
        if (bookId) saveBookCompanionSession(bookId, {
            providerId: target.providerId, conversationUrl: bound.url || target.url,
            conversationTitle: bound.title || '', tabId: bound.tabId, windowId: bound.windowId,
            hwnd: previous?.windowId === bound.windowId ? previous?.hwnd || null : null
        })
        this.isActive = true
        this.activeTabId = bound.tabId
        this._bindPillEvents()
        this._refreshPillUI()
        return { ...bound, beforeHwnds }
    }

    async _dockBoundTab(bound, bookId, { force = false, notify = false, current }) {
        const stillReading = () => current() && this.isActive && this.activeTabId === bound.tabId
        if (!stillReading()) return false
        const hwnd = bound.bounds
            ? await this._invokeTauri('companion_browser_window_for_bounds', {
                bounds: bound.bounds, tabTitle: bound.title || '',
                beforeHwnds: bound.createdWindow && Array.isArray(bound.beforeHwnds) ? bound.beforeHwnds : null
            }).catch(() => null)
            : null
        if (!stillReading()) return false
        if (!hwnd) {
            this.app?.dialogs?.showToast?.(t('companion.toastWindowLost'), 'warning')
            return false
        }
        if (!force && hwnd === this.companionHwnd) return true
        this.companionHwnd = hwnd
        const docked = await this._dockWindow(notify)
        if (docked?.ok && stillReading() && bookId) saveBookCompanionSession(bookId, { hwnd })
        return Boolean(docked?.ok)
    }

    _reportDeliveryFailure(reason, retry) {
        if (reason === 'bridge_offline' || reason === 'bridge_error') {
            this.extensionConnected = false
            this._refreshPillUI()
            this._showSetup('bridge_offline', retry)
        } else {
            this.app?.dialogs?.showToast?.(t(deliveryLabel(reason)), 'warning')
        }
        return { ok: false, reason }
    }

    async openCompanionForBook({ autoLaunch = true, dock = getCompanionConfig().autoDock, notifyDock = false } = {}) {
        const current = this._currentReaderGuard()
        const retry = () => this.openCompanionForBook({ autoLaunch, dock, notifyDock })
        const reason = await this._requireConnection(retry, current)
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (reason) return { ok: false, reason }
        if (!autoLaunch) return { ok: true, waitingLaunch: true }
        const cfg = getCompanionConfig()
        const bookId = this.app?.currentBookId || null
        const previous = getBookCompanionSession(bookId)
        const target = resolveProviderTarget(cfg, previous)
        if (!target.ok) {
            this.app?.dialogs?.showToast?.(target.error, 'warning')
            return { ok: false, reason: 'invalid_url' }
        }
        const bound = await this._bindForBook(cfg, target, bookId, previous, { dock, current })
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (!bound.ok) return this._reportDeliveryFailure(bound.reason, retry)
        const docked = dock && await this._dockBoundTab(bound, bookId, { force: true, notify: notifyDock, current })
        return { ...bound, docked }
    }

    async sendReference(selectionInfo, { isWordContext = false, userQuestion = '' } = {}) {
        const retry = () => this.sendReference(selectionInfo, { isWordContext, userQuestion })
        const current = this._currentReaderGuard()
        const activeBook = this.app?.currentBookId
        const reason = await this._requireConnection(retry, current)
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (reason) return { ok: false, reason }
        const ref = await this.buildSelectionReference(selectionInfo, { isWordContext })
        if (!ref?.selectedText) return { ok: false, reason: 'empty_selection' }
        if (!current()) return { ok: false, reason: 'session_changed' }
        const cfg = getCompanionConfig()
        const bookId = ref.bookId || activeBook || null
        const previous = getBookCompanionSession(bookId)
        const target = resolveProviderTarget(cfg, previous)
        if (!target.ok) {
            this.app?.dialogs?.showToast?.(target.error, 'warning')
            return { ok: false, reason: 'invalid_url' }
        }
        const bound = await this._bindForBook(cfg, target, bookId, previous, { current })
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (!bound.ok) return this._reportDeliveryFailure(bound.reason, retry)
        if (bound.created) this.app?.dialogs?.showToast?.(t('companion.toastWaitingEditor'), 'info')
        const docking = cfg.autoDock ? this._dockBoundTab(bound, bookId, { current }) : null
        const inserted = await this._invokeTauri('companion_send_command', {
            command: {
                type: 'insert_reference', bookId, providerId: target.providerId, tabId: bound.tabId,
                expectedOrigin: target.baseOrigin, deadline: Date.now() + 8000,
                promptText: formatExternalAiReferencePrompt(ref, { surroundingContext: ref.context, userQuestion }),
                verifySnippet: ref.selectedText.trim().slice(0, 28),
                allowGenericFallback: target.providerId === 'custom' && Boolean(cfg.allowGenericCustomInsert)
            },
            timeoutMs: 10000
        }).catch(() => ({ ok: false, reason: 'bridge_error' }))
        await docking
        if (!current()) return { ok: false, reason: 'session_changed' }
        if (!inserted?.ok) return this._reportDeliveryFailure(inserted?.reason, retry)
        this.recordReference(ref)
        if (bookId && inserted.url) saveBookCompanionSession(bookId, {
            conversationUrl: inserted.url, conversationTitle: inserted.title || ''
        })
        if (current()) {
            this.app?.dialogs?.showToast?.(t(inserted.focused ? 'companion.toastSentToAi' : 'companion.toastSentManualFocus',
                { provider: target.providerName }), 'success')
        }
        return { ok: true, method: inserted.method || 'adapter', referenceId: ref.referenceId }
    }

    async dockNow() {
        const bound = await this.openCompanionForBook({ dock: true, notifyDock: true })
        if (bound.ok && !bound.docked) await this.openWindowPickerModal()
        return bound
    }

    async _dockWindow(notify = true) {
        const cfg = getCompanionConfig()
        const isCompactReader = (typeof window !== 'undefined' && window.innerWidth <= 1100) || (typeof document !== 'undefined' && Boolean(document.body?.classList?.contains('compact-reader-layout')))
        try {
            const res = await this._invokeTauri('companion_dock_side_by_side', {
                companionHwnd: this.companionHwnd,
                placement: cfg.placement,
                splitRatio: cfg.splitRatio,
                compactReader: isCompactReader,
                snapEnabled: cfg.snapEnabled
            })
            if (!res?.ok) throw new Error(res?.error || 'Window docking did not complete')
            if (res?.tightScreen) {
                this.app?.dialogs?.showToast?.(t('companion.toastTightScreen'), 'info')
            } else if (notify) {
                this.app?.dialogs?.showToast?.(t('companion.toastDocked'), 'success')
            }
            this._refreshPillUI()
            return res
        } catch (err) {
            this.app?.dialogs?.showToast?.(t('companion.toastWindowLost'), 'warning')
            this.companionHwnd = null
            this._refreshPillUI()
            return { ok: false, error: err?.message }
        }
    }

    async toggleSnap() {
        const cfg = getCompanionConfig()
        const nextSnap = !cfg.snapEnabled
        saveCompanionConfig({ snapEnabled: nextSnap })
        this.snapDetachedByUser = !nextSnap
        if (this.companionHwnd && globalThis.__TAURI__?.core?.invoke) {
            await this._invokeTauri('companion_set_snap_state', {
                enabled: nextSnap,
                companionHwnd: this.companionHwnd,
                placement: cfg.placement,
                splitRatio: cfg.splitRatio,
                compactReader: window.innerWidth <= 1100
            }).catch(() => {})
        }
        this._refreshPillUI()
    }

    async toggleCompactMode() {
        const cfg = getCompanionConfig()
        const nextCompact = !cfg.compactMode
        saveCompanionConfig({ compactMode: nextCompact })
        await this._syncExtensionSession()
        this._refreshPillUI()
    }

    async openWindowPickerModal() {
        if (await this._requireConnection(() => this.openWindowPickerModal())) return
        const modal = document.getElementById('modal-companion-window-picker')
        const listEl = document.getElementById('companion-window-picker-list')
        if (!modal || !listEl) return
        listEl.innerHTML = `<div style="padding:12px;color:var(--text-muted);">${escapeHTML(t('common.loading'))}</div>`
        modal.style.display = 'flex'
        modal.classList.add('show')

        const windows = (await this._invokeTauri('companion_list_candidate_windows').catch(() => [])) || []
        if (!windows.length) {
            listEl.innerHTML = `<div style="padding:12px;color:var(--text-muted);">${escapeHTML(t('companion.pickerEmpty'))}</div>`
            return
        }
        listEl.innerHTML = windows.map(w => `
            <button type="button" class="companion-window-pick-item" data-hwnd="${escapeHTML(String(w.hwnd))}">
                <span class="companion-win-title">${escapeHTML(w.title || '-')}</span>
                <span class="companion-win-meta">${escapeHTML(w.processName || '')}${w.isBrowser ? ' · Browser' : ''}</span>
            </button>
        `).join('')
        listEl.querySelectorAll('.companion-window-pick-item').forEach(btn => {
            btn.addEventListener('click', async () => {
                const hwnd = Number(btn.dataset.hwnd)
                if (!Number.isFinite(hwnd)) return
                this.companionHwnd = hwnd
                this.isActive = true
                const bookId = this.app?.currentBookId
                if (bookId) {
                    saveBookCompanionSession(bookId, {
                        providerId: getCompanionConfig().providerId,
                        hwnd
                    })
                }
                modal.classList.remove('show')
                setTimeout(() => { if (!modal.classList.contains('show')) modal.style.display = 'none' }, 180)
                await this._dockWindow()
            })
        })
    }

    async openSaveBackflowModal(preselectedText = null, sourceMeta = {}) {
        const modal = document.getElementById('modal-companion-backflow')
        const textarea = document.getElementById('companion-backflow-text')
        const refSelect = document.getElementById('companion-backflow-ref-select')
        const sourceLabel = document.getElementById('companion-backflow-source-label')
        const colorSelect = document.getElementById('companion-backflow-color')
        if (!modal || !textarea || !refSelect) return

        const clipText = preselectedText !== null ? String(preselectedText) : await this._readClipboardSafe()
        textarea.value = clipText.trim()

        if (sourceLabel) {
            sourceLabel.textContent = sourceMeta?.pageUrl
                ? t('companion.backflowSourceUrl', { url: sourceMeta.pageUrl })
                : t('companion.backflowSourceClipboard')
        }

        // Populate exact reference choices explicitly (NEVER guess active page!)
        refSelect.innerHTML = ''
        if (!this.recentReferences.length) {
            const opt = document.createElement('option')
            opt.value = ''
            opt.textContent = t('companion.backflowNoReference')
            refSelect.appendChild(opt)
        } else {
            for (const ref of this.recentReferences) {
                const opt = document.createElement('option')
                opt.value = ref.referenceId
                const excerpt = (ref.selectedText || '').replace(/\s+/g, ' ').slice(0, 46)
                const loc = ref.chapterOrPage ? ` · ${ref.chapterOrPage}` : ''
                opt.textContent = `[${ref.bookTitle || t('book.defaultTitleCurrent')}${loc}] “${excerpt}${ref.selectedText.length > 46 ? '…' : ''}”`
                if (ref.referenceId === this.lastDeliveredRefId) opt.selected = true
                refSelect.appendChild(opt)
            }
        }
        if (colorSelect && !colorSelect.value) {
            colorSelect.value = DEFAULT_HIGHLIGHT_COLOR
        }

        modal.style.display = 'flex'
        modal.classList.add('show')
        textarea.focus()
    }

    async commitBackflowModal() {
        const modal = document.getElementById('modal-companion-backflow')
        const textarea = document.getElementById('companion-backflow-text')
        const refSelect = document.getElementById('companion-backflow-ref-select')
        const colorSelect = document.getElementById('companion-backflow-color')
        const noteBody = (textarea?.value || '').trim()
        if (!noteBody) {
            this.app?.dialogs?.showToast?.(t('companion.backflowEmptyWarn'), 'warning')
            return false
        }
        const refId = refSelect?.value
        const ref = refId ? this.getReferenceById(refId) : null
        if (!ref) {
            this.app?.dialogs?.showToast?.(t('companion.backflowNeedRefWarn'), 'warning')
            return false
        }

        const color = normalizeHighlightColor(colorSelect?.value || DEFAULT_HIGHLIGHT_COLOR)
        const formattedNote = `${t('companion.backflowNotePrefix')}\n${noteBody}`

        if (ref.highlightId) {
            // Append cleanly to the exact existing highlight
            const existing = await db.getHighlightsByBook(ref.bookId).catch(() => [])
            const targetHl = existing.find(h => h.id === ref.highlightId)
            if (targetHl) {
                targetHl.note = targetHl.note?.trim() ? `${targetHl.note}\n\n${formattedNote}` : formattedNote
                targetHl.updatedAt = Date.now()
                await db.saveHighlight(targetHl)
                if (ref.bookId === this.app?.currentBookId) {
                    this.app.annotations?.loadNotesList?.()
                }
                this.closeBackflowModal()
                this.app?.dialogs?.showToast?.(t('companion.backflowSavedToast'), 'success')
                return true
            }
        }

        if (ref.bookId === this.app?.currentBookId && this.app?.annotations?.createHighlight && (ref.cfi || ref.pdfTarget)) {
            await this.app.annotations.createHighlight(color, 'highlight', formattedNote, { ...ref, appendNote: true })
        } else if (ref.bookId && (ref.cfi || ref.pdfTarget)) {
            const hl = {
                id: `hl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                bookId: ref.bookId,
                formatType: ref.pdfTarget ? 'pdf' : 'epub',
                cfi: ref.cfi || undefined,
                pdfTarget: ref.pdfTarget || undefined,
                text: ref.selectedText,
                color,
                style: 'highlight',
                note: formattedNote,
                chapterTitle: ref.chapter || ref.chapterOrPage || '',
                createdAt: Date.now(),
                blobRevision: ref.blobRevision || null,
                revisionOrigin: ref.revisionOrigin || null,
                documentHash: ref.documentVersion || null
            }
            await db.saveHighlight(hl)
        } else {
            this.app?.dialogs?.showToast?.(t('companion.backflowNoAnchorWarn'), 'warning')
            return false
        }

        this.closeBackflowModal()
        this.app?.dialogs?.showToast?.(t('companion.backflowSavedToast'), 'success')
        return true
    }

    closeBackflowModal() {
        const modal = document.getElementById('modal-companion-backflow')
        if (!modal) return
        modal.classList.remove('show')
        setTimeout(() => { if (!modal.classList.contains('show')) modal.style.display = 'none' }, 180)
    }

    onReaderClosed() {
        void this.closeCompanion()
        this.closeBackflowModal()
    }

    async closeCompanion({ deactivate = true } = {}) {
        const revision = ++this._sessionRevision
        this.isActive = false
        this.activeTabId = null
        const hwnd = this.companionHwnd
        this.companionHwnd = null
        if (typeof window !== 'undefined') window.mobileShell?.handleResize?.()
        this._refreshPillUI()
        if (deactivate && this.extensionConnected && globalThis.__TAURI__?.core?.invoke) {
            await this._invokeTauri('companion_send_command', {
                command: { type: 'deactivate_companion' },
                timeoutMs: 450
            }).catch(() => {})
        }
        if (hwnd && this._sessionRevision === revision && !this.isActive) {
            await this._invokeTauri('companion_set_snap_state', { enabled: false, restoreReaderLayout: true }).catch(() => {})
        }
    }

    _bindPillEvents() {
        if (this._pillBound || typeof document === 'undefined') return
        this._pillBound = true

        const popover = document.getElementById('companion-controls-popover')
        const toggle = document.getElementById('btn-companion-controls')
        popover?.addEventListener('toggle', event => toggle?.setAttribute('aria-expanded', String(event.newState === 'open')))
        const closeControls = () => popover?.hidePopover?.()
        document.getElementById('btn-companion-dock')?.addEventListener('click', () => this.dockNow())
        document.getElementById('btn-companion-connection')?.addEventListener('click', () => {
            closeControls()
            this.app?.appearance?.openCompanionExtWizard?.()
        })
        document.getElementById('btn-companion-snap')?.addEventListener('click', () => this.toggleSnap())
        document.getElementById('btn-companion-compact')?.addEventListener('click', () => this.toggleCompactMode())
        document.getElementById('btn-companion-pick-win')?.addEventListener('click', () => {
            closeControls()
            this.openWindowPickerModal()
        })
        document.getElementById('btn-companion-save-back')?.addEventListener('click', () => {
            closeControls()
            this.openSaveBackflowModal()
        })
        document.getElementById('btn-companion-end')?.addEventListener('click', () => this.closeCompanion())

        document.getElementById('btn-close-companion-backflow')?.addEventListener('click', () => this.closeBackflowModal())
        document.getElementById('btn-cancel-companion-backflow')?.addEventListener('click', () => this.closeBackflowModal())
        document.getElementById('btn-confirm-companion-backflow')?.addEventListener('click', () => this.commitBackflowModal())

        const pickerModal = document.getElementById('modal-companion-window-picker')
        document.getElementById('btn-close-companion-picker')?.addEventListener('click', () => {
            if (!pickerModal) return
            pickerModal.classList.remove('show')
            setTimeout(() => { if (!pickerModal.classList.contains('show')) pickerModal.style.display = 'none' }, 180)
        })
    }

    syncControlsPlacement(isMobile) {
        const toggle = document.getElementById('btn-companion-controls')
        const bar = document.querySelector(isMobile ? '#mobile-reader-bottom-bar .mobile-reader-meta-row' : '#reader-bottom-bar')
        if (!toggle || !bar || toggle.parentElement === bar) return
        document.getElementById('companion-controls-popover')?.hidePopover?.()
        bar.append(toggle)
    }

    _refreshPillUI() {
        if (typeof document === 'undefined') return
        this.syncControlsPlacement(document.documentElement.classList.contains('is-mobile-viewport'))
        const toggle = document.getElementById('btn-companion-controls')
        if (!toggle) return
        toggle.hidden = !this.isActive
        if (!this.isActive) {
            document.getElementById('companion-controls-popover')?.hidePopover?.()
            return
        }

        const cfg = getCompanionConfig()
        const provider = EXTERNAL_AI_PROVIDERS[cfg.providerId] || EXTERNAL_AI_PROVIDERS.chatgpt
        const label = document.getElementById('companion-bar-provider-label')
        const dot = document.getElementById('companion-bar-conn-dot')
        const status = document.getElementById('companion-bar-status')
        if (label) {
            label.textContent = provider.name
        }
        const toolbarLabel = document.getElementById('companion-toolbar-provider')
        if (toolbarLabel) toolbarLabel.textContent = provider.name
        toggle.querySelector('.companion-conn-dot')?.classList.toggle('is-connected', this.extensionConnected)
        if (dot) {
            dot.classList.toggle('is-connected', this.extensionConnected)
        }
        if (status) status.textContent = t(this.extensionConnected ? 'companion.statusExtConnected' : 'companion.statusDisconnected')
        const connect = document.getElementById('btn-companion-connection')
        if (connect) connect.hidden = this.extensionConnected
        for (const [id, active] of [['btn-companion-snap', cfg.snapEnabled], ['btn-companion-compact', cfg.compactMode]]) {
            const button = document.getElementById(id)
            button?.classList.toggle('active', Boolean(active))
            button?.setAttribute('aria-pressed', String(Boolean(active)))
            if (button) button.disabled = !this.extensionConnected
        }
        const refCount = this.recentReferences.length
        const saveBtn = document.getElementById('btn-companion-save-back')
        if (saveBtn) {
            saveBtn.disabled = refCount === 0
        }
    }

    onBookOpened(bookId) {
        if (!this.isActive && !this.isEnabledExternalMode()) return
        this._refreshPillUI()
        if (this.extensionConnected && bookId) {
            this._syncExtensionSession().catch(() => {})
        }
    }

    dispose() {
        if (this._tauriUnlistenEvent) {
            try { this._tauriUnlistenEvent() } catch (_) {}
            this._tauriUnlistenEvent = null
        }
        if (this._tauriUnlistenDetach) {
            try { this._tauriUnlistenDetach() } catch (_) {}
            this._tauriUnlistenDetach = null
        }
        this._bridgeInitialized = false
        Promise.resolve(this.closeCompanion()).catch(() => {})
    }
}
