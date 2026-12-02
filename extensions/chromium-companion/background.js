/**
 * Linden Leaf Chromium Companion - MV3 Service Worker
 * Transport: Native Messaging Host ('com.lindenleaf.companion').
 */

const NATIVE_HOST_NAME = 'com.lindenleaf.companion'
const OFFICIAL_PATTERNS = [
    'https://chatgpt.com/*',
    'https://chat.openai.com/*',
    'https://gemini.google.com/*',
    'https://aistudio.google.com/*',
    'https://chat.deepseek.com/*'
]
const RECONNECT_DELAYS_MS = [800, 1600, 3200, 6400]
const RECONNECT_ALARM = 'linden-native-reconnect'

let nativePort = null
let nativeStatus = 'disconnected'
let lastNativeError = ''
let reconnectTimer = null
let reconnectAttempts = 0
let rulesCache = null
let sessionQueue = Promise.resolve()
let activeSession = {
    bookId: null,
    providerId: 'chatgpt',
    expectedOrigin: '',
    tabId: null,
    windowId: null,
    compactMode: false,
    collapseSidebar: false,
    zoomPercent: 100,
    prevZoomFactor: null,
    allowContextMenu: false,
    allowGenericFallback: false,
    pendingInitialApply: false
}

const MAX_RECENT_RESULTS = 40
const recentRequestResults = new Map()

async function loadState() {
    try {
        const stored = await chrome.storage.local.get('llCompanionSession')
        if (stored?.llCompanionSession && typeof stored.llCompanionSession === 'object') {
            for (const key of Object.keys(activeSession)) {
                if (Object.hasOwn(stored.llCompanionSession, key)) activeSession[key] = stored.llCompanionSession[key]
            }
        }
    } catch (_) {}
}

async function saveState() {
    try {
        await chrome.storage.local.set({ llCompanionSession: activeSession })
    } catch (_) {}
}

function postToDesktop(message) {
    const port = nativePort
    if (port) {
        try {
            port.postMessage(message)
            return true
        } catch (err) {
            nativeStatus = 'error'
            lastNativeError = err?.message || String(err)
            nativePort = null
            port.disconnect()
            scheduleReconnect()
        }
    }
    return false
}

async function loadRulesInBackground() {
    if (rulesCache) return rulesCache
    try {
        const resp = await fetch(chrome.runtime.getURL('adapters/rules.json'))
        if (resp.ok) {
            const json = await resp.json()
            if (json && typeof json === 'object' && json.providers) {
                rulesCache = json
                return rulesCache
            }
        }
    } catch (_) {}
    return { providers: {}, generic: { unsafeExcludeSelectors: [] } }
}

function clearReconnect() {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
    void chrome.alarms.clear(RECONNECT_ALARM)
}

function scheduleReconnect() {
    if (nativePort || reconnectTimer) return
    const delay = RECONNECT_DELAYS_MS[reconnectAttempts++]
    if (delay) {
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            connectNative()
        }, delay)
    }
    // Alarms can wake a suspended MV3 service worker after the short retries.
    chrome.alarms.create(RECONNECT_ALARM, { delayInMinutes: 0.5 })
}

function connectNative({ resetBackoff = false } = {}) {
    if (resetBackoff) {
        reconnectAttempts = 0
        clearReconnect()
    }
    if (nativePort) return nativePort
    try {
        const port = chrome.runtime.connectNative(NATIVE_HOST_NAME)
        nativePort = port
        nativeStatus = 'connecting'
        lastNativeError = ''
        const disconnected = (status, error = '') => {
            clearTimeout(handshakeTimer)
            if (nativePort !== port) return
            nativePort = null
            nativeStatus = status
            lastNativeError = error
            scheduleReconnect()
        }
        const handshakeTimer = setTimeout(() => {
            disconnected('bridge_inactive')
            port.disconnect()
        }, 3000)
        port.onMessage.addListener(msg => {
            if (nativePort !== port) return
            if (msg?.type === 'host_offline') {
                disconnected('bridge_inactive')
                port.disconnect()
                return
            }
            if (msg?.type === 'host_ready') {
                clearTimeout(handshakeTimer)
                nativeStatus = 'connected'
                reconnectAttempts = 0
                clearReconnect()
                return
            }
            if (nativeStatus !== 'connected') return
            const handle = () => {
                if (nativePort === port) return handleDesktopCommand(msg)
            }
            const changesSession = ['sync_session', 'open_or_bind_tab', 'deactivate_companion'].includes(msg?.type)
            const command = changesSession ? sessionQueue.then(handle) : Promise.resolve().then(handle)
            const reported = command.catch(error => {
                if (msg?.requestId) postToDesktop({
                    type: 'command_error', requestId: msg.requestId, ok: false,
                    reason: 'command_failed', error: error?.message || String(error)
                })
            })
            if (changesSession) sessionQueue = reported
        })
        port.onDisconnect.addListener(() => {
            const error = chrome.runtime.lastError?.message || ''
            disconnected(error ? 'error' : 'disconnected', error)
        })
        port.postMessage({
            type: 'extension_hello', extensionId: chrome.runtime.id,
            version: chrome.runtime.getManifest().version,
            session: { tabId: activeSession.tabId, windowId: activeSession.windowId, bookId: activeSession.bookId }
        })
        return port
    } catch (error) {
        nativeStatus = 'error'
        lastNativeError = error?.message || String(error)
        nativePort = null
        scheduleReconnect()
        return null
    }
}

chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === RECONNECT_ALARM) connectNative()
})

function originFromUrl(raw) {
    try { return new URL(raw).origin } catch (_) { return '' }
}

function originsEquivalent(a, b) {
    if (!a || !b) return false
    if (a === b) return true
    const chatgptPair = new Set(['https://chatgpt.com', 'https://chat.openai.com'])
    return chatgptPair.has(a) && chatgptPair.has(b)
}

function isUrlAllowedForSession(urlStr) {
    if (!urlStr || !urlStr.startsWith('https://')) return false
    const actualOrigin = originFromUrl(urlStr)
    if (!actualOrigin) return false
    if (activeSession.expectedOrigin) {
        return originsEquivalent(actualOrigin, activeSession.expectedOrigin)
    }
    return OFFICIAL_PATTERNS.some(pat => originsEquivalent(actualOrigin, originFromUrl(pat.replace('/*', ''))))
}

function isOfficialAiUrl(urlStr) {
    if (!urlStr || !urlStr.startsWith('https://')) return false
    const actualOrigin = originFromUrl(urlStr)
    if (!actualOrigin) return false
    return OFFICIAL_PATTERNS.some(pat => originsEquivalent(actualOrigin, originFromUrl(pat.replace('/*', ''))))
}

async function findTab(tabId) {
    if (!Number.isInteger(tabId)) return null
    return chrome.tabs.get(tabId).catch(() => null)
}

function candidateOrigin(tab) {
    return originFromUrl(tab?.pendingUrl || tab?.url)
}

async function findCompanionTab(msg, expectedOrigin) {
    const tabId = msg.preferredTabId ?? (activeSession.bookId === msg.bookId ? activeSession.tabId : null)
    const known = await findTab(tabId)
    if (known && originsEquivalent(candidateOrigin(known), expectedOrigin) &&
        (!msg.reopenConversation || (known.pendingUrl || known.url) === msg.url)) return known
    const tabs = await chrome.tabs.query({})
    const excluded = new Set(msg.otherBookTabIds || [])
    const matches = tabs.filter(tab => originsEquivalent(candidateOrigin(tab), expectedOrigin) && !excluded.has(tab.id))
    const exact = matches.find(tab => (tab.pendingUrl || tab.url) === msg.url)
    return exact || (!msg.reopenConversation && (matches.find(tab => tab.active) || matches[0])) || null
}

async function focusTab(tab) {
    try {
        await chrome.tabs.update(tab.id, { active: true })
        return Boolean((await chrome.windows.update(tab.windowId, { focused: true })).focused)
    } catch (_) {
        return false
    }
}

async function applyTabZoom(tabId, zoomPercent, enabled) {
    if (!tabId) return
    try {
        await chrome.tabs.setZoomSettings(tabId, { mode: 'automatic', scope: 'per-tab' })
        if (enabled && Number.isFinite(Number(zoomPercent))) {
            if (activeSession.prevZoomFactor == null) {
                activeSession.prevZoomFactor = await chrome.tabs.getZoom(tabId).catch(() => 1.0)
            }
            const factor = Math.max(0.5, Math.min(2.0, Number(zoomPercent) / 100))
            await chrome.tabs.setZoom(tabId, factor)
        } else if (activeSession.prevZoomFactor != null) {
            await chrome.tabs.setZoom(tabId, activeSession.prevZoomFactor)
            activeSession.prevZoomFactor = null
        }
        await saveState()
    } catch (_) {}
}

async function applyTabCompactStyle(tabId, enabled, providerId, collapseSidebar, rules = null) {
    if (!tabId) return
    try {
        const loadedRules = rules || await loadRulesInBackground()
        const providerSpec = providerId ? (loadedRules.providers?.[providerId] || null) : null
        if (enabled) {
            await chrome.scripting.insertCSS({
                target: { tabId },
                files: ['styles/compact.css']
            }).catch(() => {})
        } else {
            await chrome.scripting.removeCSS({
                target: { tabId },
                files: ['styles/compact.css']
            }).catch(() => {})
        }
        await chrome.tabs.sendMessage(tabId, {
            type: 'LL_APPLY_COMPACT',
            enabled: Boolean(enabled),
            providerId,
            collapseSidebar: Boolean(collapseSidebar),
            providerSpec,
            genericRules: loadedRules.generic || null
        }).catch(() => {})
    } catch (_) {}
}

async function restoreTabLayout(tabId) {
    await applyTabCompactStyle(tabId, false, activeSession.providerId, false)
    await applyTabZoom(tabId, 100, false)
}

function syncContextMenu() {
    chrome.contextMenus.removeAll(() => {
        if (!activeSession.allowContextMenu) return
        const patterns = [...OFFICIAL_PATTERNS]
        if (activeSession.expectedOrigin && activeSession.allowGenericFallback) {
            patterns.push(`${activeSession.expectedOrigin}/*`)
        }
        chrome.contextMenus.create({
            id: 'linden-save-selection',
            title: chrome.i18n.getMessage('menuSaveSelection') || '保存选中文本到 Linden Leaf 原文批注',
            contexts: ['selection'],
            documentUrlPatterns: patterns
        }, () => { void chrome.runtime.lastError })
    })
}

async function ensureCustomScriptInjected(tabId, urlStr) {
    try {
        const origin = originFromUrl(urlStr)
        if (!origin) return false
        const granted = await chrome.permissions.contains({ origins: [`${origin}/*`] })
        if (!granted) return false
        await chrome.scripting.executeScript({
            target: { tabId },
            files: ['content.js']
        })
        return true
    } catch (_) {
        return false
    }
}

async function handleDesktopCommand(msg) {
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'ping') {
        postToDesktop({ type: 'pong', requestId: msg.requestId || null, extensionId: chrome.runtime.id })
        return
    }

    if (msg.type === 'sync_session') {
        const bookId = msg.bookId === undefined ? activeSession.bookId : msg.bookId
        const changedDestination = bookId !== activeSession.bookId ||
            (msg.expectedOrigin && !originsEquivalent(msg.expectedOrigin, activeSession.expectedOrigin))
        if (changedDestination && activeSession.tabId != null) {
            await restoreTabLayout(activeSession.tabId)
        }
        activeSession = {
            ...activeSession,
            ...(changedDestination ? { tabId: null, windowId: null, prevZoomFactor: null } : {}),
            bookId,
            providerId: msg.providerId || activeSession.providerId,
            expectedOrigin: msg.expectedOrigin ?? activeSession.expectedOrigin,
            compactMode: msg.compactMode ?? activeSession.compactMode,
            collapseSidebar: msg.collapseSidebar ?? activeSession.collapseSidebar,
            zoomPercent: msg.zoomPercent ?? activeSession.zoomPercent,
            allowContextMenu: msg.allowContextMenu ?? activeSession.allowContextMenu,
            allowGenericFallback: msg.allowGenericFallback ?? activeSession.allowGenericFallback
        }
        await saveState()
        syncContextMenu()
        postToDesktop({ type: 'session_result', requestId: msg.requestId, ok: true })
        if (activeSession.tabId != null) {
            await applyTabCompactStyle(activeSession.tabId, activeSession.compactMode, activeSession.providerId, activeSession.collapseSidebar)
            await applyTabZoom(activeSession.tabId, activeSession.zoomPercent, activeSession.compactMode)
        }
        return
    }

    if (msg.type === 'deactivate_companion') {
        activeSession.compactMode = false
        activeSession.pendingInitialApply = false
        activeSession.allowContextMenu = false
        syncContextMenu()
        if (activeSession.tabId != null) {
            await restoreTabLayout(activeSession.tabId)
        }
        await saveState()
        postToDesktop({ type: 'deactivate_result', requestId: msg.requestId || null, ok: true })
        return
    }

    if (msg.type === 'open_or_bind_tab') {
        const url = String(msg.url || '').trim()
        const expectedOrigin = originFromUrl(url)
        if (!url.startsWith('https://') || !expectedOrigin ||
            (msg.expectedOrigin && !originsEquivalent(expectedOrigin, msg.expectedOrigin))) {
            postToDesktop({ type: 'bind_result', requestId: msg.requestId, ok: false, reason: 'invalid_url' })
            return
        }
        let tab = await findCompanionTab(msg, expectedOrigin)
        const created = !tab
        let win = tab ? await chrome.windows.get(tab.windowId, { populate: true }).catch(() => null) : null
        const createdWindow = win?.type !== 'popup' || win.tabs?.length !== 1
        if (createdWindow) {
            const destination = tab ? { tabId: tab.id, incognito: Boolean(tab.incognito) } : { url }
            win = await chrome.windows.create({ ...destination, type: 'popup',
                focused: msg.focusWindow !== false, width: 720, height: 700 }).catch(() => null)
            tab = win?.tabs?.[0] || (tab && await findTab(tab.id))
        }
        if (win?.type !== 'popup' || !Number.isInteger(tab?.id) || tab.windowId !== win.id) {
            postToDesktop({ type: 'bind_result', requestId: msg.requestId, ok: false, reason: 'popup_unavailable' })
            return
        }
        if (activeSession.tabId != null && activeSession.tabId !== tab.id) {
            await restoreTabLayout(activeSession.tabId)
        }
        if (msg.dock && win.state !== 'normal') {
            await chrome.windows.update(win.id, { state: 'normal' }).catch(() => null)
        }
        const focused = msg.focusWindow === false ? false : await focusTab(tab)
        win = await chrome.windows.get(tab.windowId).catch(() => win)
        const bounds = [win.left, win.top, win.width, win.height].every(Number.isSafeInteger)
            ? { left: win.left, top: win.top, right: win.left + win.width, bottom: win.top + win.height }
            : null
        const openedUrl = originsEquivalent(candidateOrigin(tab), expectedOrigin) ? tab.pendingUrl || tab.url : url
        activeSession = { ...activeSession, bookId: msg.bookId ?? null, providerId: msg.providerId || 'chatgpt',
            expectedOrigin, tabId: tab.id, windowId: tab.windowId, compactMode: Boolean(msg.compactMode),
            collapseSidebar: Boolean(msg.collapseSidebar), zoomPercent: Number(msg.zoomPercent) || 100,
            allowContextMenu: Boolean(msg.allowContextMenu), allowGenericFallback: Boolean(msg.allowGenericFallback),
            pendingInitialApply: created }
        await saveState()
        syncContextMenu()
        postToDesktop({ type: 'bind_result', requestId: msg.requestId, ok: true, tabId: tab.id, windowId: tab.windowId,
            dedicated: true, bounds, createdWindow, url: openedUrl, title: tab.title || '', focused, created })
        if (tab.status === 'complete') {
            await applyTabCompactStyle(tab.id, activeSession.compactMode, activeSession.providerId, activeSession.collapseSidebar)
            await applyTabZoom(tab.id, activeSession.zoomPercent, activeSession.compactMode)
        }
        return
    }

    if (msg.type === 'insert_reference') {
        const requestId = msg.requestId || `req_${Date.now()}`
        if (recentRequestResults.has(requestId)) {
            postToDesktop(recentRequestResults.get(requestId))
            return
        }
        const tabId = msg.tabId ?? (msg.bookId === activeSession.bookId ? activeSession.tabId : null)
        const origin = msg.expectedOrigin
        const providerId = msg.providerId
        const rules = await loadRulesInBackground()
        const providerSpec = rules.providers?.[providerId] || null
        const mayInject = Boolean(providerSpec || msg.allowGenericFallback)
        const deadline = Math.min(Number(msg.deadline) || Date.now() + 8000, Date.now() + 8500)
        let result = { ok: false, reason: 'page_loading_timeout' }
        let tab = null
        let injected = false
        while (Date.now() < deadline) {
            tab = await findTab(tabId)
            if (activeSession.tabId !== tabId || activeSession.bookId !== (msg.bookId ?? null)) {
                result = { ok: false, reason: 'no_bound_tab' }
                break
            }
            if (!tab) { result = { ok: false, reason: 'no_bound_tab' }; break }
            const expected = originsEquivalent(candidateOrigin(tab), origin)
            if (!expected && (tab.url?.startsWith('https://') || tab.status === 'complete')) {
                result = { ok: false, reason: 'untrusted_or_changed_origin' }
                break
            }
            if (expected && originsEquivalent(originFromUrl(tab.url), origin)) {
                try {
                    result = await chrome.tabs.sendMessage(tab.id, {
                        type: 'LL_INSERT_REF', requestId, expectedOrigin: origin, deadline, providerId, providerSpec,
                        genericRules: rules.generic, promptText: msg.promptText, verifySnippet: msg.verifySnippet,
                        allowGenericFallback: Boolean(msg.allowGenericFallback)
                    }, { frameId: 0 }) || { ok: false, reason: 'insert_unverified' }
                    if (result.ok || result.reason !== 'editor_not_found') break
                } catch (error) {
                    // A closed channel may already have delivered the quote. Only retry a missing receiver.
                    if (!/receiving end does not exist/i.test(error?.message || '')) {
                        result = { ok: false, reason: 'insert_unverified' }
                        break
                    }
                    result = { ok: false, reason: 'page_loading_timeout' }
                    if (!injected && mayInject && tab.status === 'complete') {
                        injected = true
                        const allowed = await ensureCustomScriptInjected(tab.id, tab.url)
                        if (!allowed && !providerSpec) { result.reason = 'custom_permission_required'; break }
                    }
                }
            }
            await new Promise(resolve => setTimeout(resolve, 160))
        }
        const focused = result.ok && tab ? await focusTab(tab) : false
        const out = { ...result, type: 'insert_result', requestId, focused, tabId: tab?.id,
            windowId: tab?.windowId, url: result.url || tab?.url, title: result.title || tab?.title }
        recentRequestResults.set(requestId, out)
        if (recentRequestResults.size > MAX_RECENT_RESULTS) recentRequestResults.delete(recentRequestResults.keys().next().value)
        postToDesktop(out)
    }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.status === 'complete' && tab?.url && (isOfficialAiUrl(tab.url) || isUrlAllowedForSession(tab.url)) && !nativePort) {
        connectNative({ resetBackoff: true })
    }
    if (tabId !== activeSession.tabId) return
    if (changeInfo.status === 'complete' && tab?.url && isUrlAllowedForSession(tab.url)) {
        if (activeSession.compactMode) {
            applyTabCompactStyle(tabId, true, activeSession.providerId, activeSession.collapseSidebar)
            applyTabZoom(tabId, activeSession.zoomPercent, true)
        }
        if (activeSession.pendingInitialApply) {
            activeSession.pendingInitialApply = false
            saveState()
        }
        postToDesktop({
            type: 'tab_navigated',
            bookId: activeSession.bookId,
            tabId,
            windowId: tab.windowId,
            url: tab.url,
            title: tab.title || ''
        })
    }
})

chrome.tabs.onActivated.addListener(({ tabId }) => {
    if (nativePort) return
    chrome.tabs.get(tabId).then((tab) => {
        if (tab?.url && (isOfficialAiUrl(tab.url) || isUrlAllowedForSession(tab.url))) {
            connectNative({ resetBackoff: true })
        }
    }).catch(() => {})
})

chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === activeSession.tabId) {
        activeSession.tabId = null
        activeSession.windowId = null
        activeSession.prevZoomFactor = null
        saveState()
        postToDesktop({ type: 'tab_closed', bookId: activeSession.bookId, tabId })
    }
})

chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== 'linden-save-selection' || !info.selectionText) return
    postToDesktop({
        type: 'selection_backflow',
        bookId: activeSession.bookId,
        selectionText: info.selectionText,
        pageUrl: info.pageUrl || tab?.url || '',
        title: tab?.title || '',
        tabId: tab?.id ?? null,
        windowId: tab?.windowId ?? null,
        capturedAt: Date.now()
    })
})

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg !== 'object') return false
    if (msg.type === 'POPUP_GET_STATE') {
        if (!nativePort && !reconnectTimer) connectNative()
        sendResponse({
            extensionId: chrome.runtime.id,
            nativeStatus,
            lastNativeError,
            session: activeSession
        })
        return false
    }
    if (msg.type === 'POPUP_CONNECT_NATIVE') {
        connectNative({ resetBackoff: true })
        setTimeout(() => {
            sendResponse({ nativeStatus, lastNativeError })
        }, 320)
        return true
    }
    if (msg.type === 'POPUP_BIND_ACTIVE_TAB') {
        chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
            if (!tab || !isUrlAllowedForSession(tab.url)) {
                sendResponse({ ok: false, reason: 'unexpected_site' })
                return
            }
            activeSession.tabId = tab.id
            activeSession.windowId = tab.windowId
            activeSession.expectedOrigin = originFromUrl(tab.url)
            await saveState()
            postToDesktop({
                type: 'tab_bound',
                bookId: activeSession.bookId,
                tabId: tab.id,
                windowId: tab.windowId,
                url: tab.url,
                title: tab.title || ''
            })
            sendResponse({ ok: true, tabId: tab.id, url: tab.url })
        }).catch(() => sendResponse({ ok: false, reason: 'tab_unavailable' }))
        return true
    }
    if (msg.type === 'POPUP_UPDATE_PREFS') {
        (async () => {
            if (msg.compactMode !== undefined) activeSession.compactMode = Boolean(msg.compactMode)
            if (msg.zoomPercent !== undefined) activeSession.zoomPercent = Number(msg.zoomPercent) || 100
            if (msg.allowContextMenu !== undefined) activeSession.allowContextMenu = Boolean(msg.allowContextMenu)
            await saveState()
            syncContextMenu()
            if (activeSession.tabId != null) {
                await applyTabCompactStyle(activeSession.tabId, activeSession.compactMode, activeSession.providerId, activeSession.collapseSidebar)
                await applyTabZoom(activeSession.tabId, activeSession.zoomPercent, activeSession.compactMode)
            }
            sendResponse({ ok: true, session: activeSession })
        })()
        return true
    }
    return false
})

loadState().then(() => {
    connectNative()
    syncContextMenu()
})
