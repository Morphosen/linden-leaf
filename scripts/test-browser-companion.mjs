import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const extension = new URL('../extensions/chromium-companion/', import.meta.url)
const worker = await readFile(new URL('background.js', extension), 'utf8')
const rules = JSON.parse(await readFile(new URL('adapters/rules.json', extension), 'utf8'))
const origin = 'https://chatgpt.com'
const home = origin + '/'

function event() {
    const listeners = []
    return { addListener(callback) { listeners.push(callback) }, emit(...args) { for (const callback of listeners) callback(...args) } }
}

async function setupBrowser() {
    const tabs = new Map([
        [10, { id: 10, windowId: 3, url: 'https://unrelated.example.test/', status: 'complete' }],
        [11, { id: 11, windowId: 3, active: true, url: home, status: 'complete', title: 'ChatGPT' }]
    ])
    const windows = new Map([[3, { id: 3, type: 'normal', state: 'maximized' }]])
    const calls = { newWindows: [], windowUpdates: [], insert: [], injections: [], alarms: [] }
    const ports = []
    const pending = new Map()
    const onAlarm = event()
    const onMessage = event()
    let createdTabId = 12
    let createdWindowId = 4
    let failWindowCreation = false
    let editor = async () => ({ ok: true })
    let now = Date.now()
    const chrome = {
        runtime: {
            id: 'a'.repeat(32), getManifest: () => ({ version: '1.0.2' }), getURL: path => path,
            onInstalled: event(), onStartup: event(), onMessage,
            connectNative(host) {
                assert.equal(host, 'com.lindenleaf.companion')
                const port = {
                    onMessage: event(), onDisconnect: event(), sent: [],
                    postMessage(message) {
                        port.sent.push(message)
                        if (message.requestId) pending.get(message.requestId)?.(structuredClone(message))
                    },
                    disconnect() { port.onDisconnect.emit() }
                }
                ports.push(port)
                return port
            }
        },
        storage: { local: { get: async () => ({}), set: async () => {} } },
        alarms: { onAlarm, create(name, config) { calls.alarms.push({ name, config }) }, clear: async () => true },
        tabs: {
            onUpdated: event(), onActivated: event(), onRemoved: event(),
            get: async id => tabs.get(id),
            query: async () => [...tabs.values()],
            update: async id => tabs.get(id),
            create: async () => { throw Error('Unexpected regular tab creation') },
            sendMessage: async (id, payload, options) => {
                if (payload.type !== 'LL_INSERT_REF') return { ok: true }
                calls.insert.push({ id, payload, options })
                return editor(id, payload)
            },
            setZoomSettings: async () => {}, getZoom: async () => 1, setZoom: async () => {}
        },
        windows: {
            get: async (id, { populate } = {}) => {
                if (!windows.has(id)) throw Error('Window is closed')
                const win = windows.get(id)
                const windowTabs = [...tabs.values()].filter(tab => tab.windowId === id)
                return populate ? { ...win, tabs: windowTabs } : { ...win }
            },
            update: async (id, options) => {
                calls.windowUpdates.push({ id, options })
                return Object.assign(windows.get(id), options)
            },
            create: async options => {
                calls.newWindows.push(options)
                if (failWindowCreation) throw Error('Unable to create popup')
                const id = createdWindowId++
                const tab = options.tabId ? tabs.get(options.tabId)
                    : { id: createdTabId++, pendingUrl: options.url, status: 'loading' }
                tab.windowId = id
                tabs.set(tab.id, tab)
                const win = { id, type: options.type, state: 'normal', left: 70, top: 90,
                    width: options.width, height: options.height, focused: options.focused }
                windows.set(id, win)
                return { ...win, tabs: [tab] }
            }
        },
        contextMenus: { onClicked: event(), removeAll: async () => {}, create() {} },
        permissions: { contains: async () => true },
        scripting: { executeScript: async request => { calls.injections.push(request); return [] } }
    }
    runInNewContext(worker, {
        chrome, URL, console, Date: class extends Date { static now() { return now } },
        fetch: async () => ({ ok: true, json: async () => rules }),
        setTimeout(callback, ms) {
            if (ms <= 160) { now += ms; queueMicrotask(callback) }
            return 0
        },
        clearTimeout() {}
    }, { filename: 'background.js' })
    await new Promise(setImmediate)
    let requestId = 1
    return {
        calls, tabs, windows, ports, onAlarm, now: () => now,
        useEditor(callback) { editor = callback },
        failPopup() { failWindowCreation = true },
        popupState() { let state; onMessage.emit({ type: 'POPUP_GET_STATE' }, {}, value => { state = value }); return state },
        async command(message) {
            const id = requestId++
            const port = ports.at(-1)
            try {
                return await new Promise(resolve => {
                    pending.set(id, resolve)
                    port.onMessage.emit({ ...message, requestId: id })
                })
            } finally { pending.delete(id) }
        }
    }
}

test('Native companion does not report connected before acknowledgement and reconnects after a port closes', { timeout: 5000 }, async () => {
    const browser = await setupBrowser()
    const first = browser.ports[0]
    assert.equal(first.sent[0].type, 'extension_hello')
    assert.equal(first.sent[0].version, '1.0.2')
    assert.equal(browser.popupState().nativeStatus, 'connecting')
    first.onMessage.emit({ type: 'host_ready' })
    assert.equal(browser.popupState().nativeStatus, 'connected')
    first.disconnect()
    assert.ok(browser.calls.alarms.length > 0)
    browser.onAlarm.emit({ name: browser.calls.alarms[0].name })
    assert.equal(browser.ports.length, 2)
    first.onMessage.emit({ type: 'host_ready' })
    assert.equal(browser.popupState().nativeStatus, 'connecting')
    browser.ports[1].onMessage.emit({ type: 'host_ready' })
    assert.equal(browser.popupState().nativeStatus, 'connected')
})

test('Browser companion reuses tabs, waits safely for the editor, and avoids duplicate inserts', { timeout: 5000 }, async () => {
    const browser = await setupBrowser()
    browser.ports[0].onMessage.emit({ type: 'host_ready' })
    const target = { type: 'open_or_bind_tab', url: home, expectedOrigin: origin, providerId: 'chatgpt', dock: true }
    const existing = await browser.command({ ...target, bookId: 'first-book' })
    assert.equal(existing.tabId, 11)
    assert.equal(existing.created, false)
    assert.equal(existing.createdWindow, true)
    assert.equal(browser.calls.newWindows[0].type, 'popup')
    assert.equal(browser.calls.newWindows[0].tabId, 11)
    assert.equal(browser.calls.newWindows[0].url, undefined)
    assert.notEqual(existing.windowId, 3)
    assert.equal(browser.tabs.get(10).windowId, 3)
    assert.equal(browser.windows.get(3).state, 'maximized')
    assert.deepEqual(existing.bounds, { left: 70, top: 90, right: 790, bottom: 790 })
    browser.windows.get(existing.windowId).state = 'maximized'
    const reopened = await browser.command({ ...target, bookId: 'first-book' })
    assert.equal(reopened.windowId, existing.windowId)
    assert.equal(reopened.createdWindow, false)
    assert.equal(browser.calls.newWindows.length, 1)
    assert.ok(browser.calls.windowUpdates.some(({ id, options }) => id === existing.windowId && options.state === 'normal'))

    const fresh = await browser.command({ ...target, bookId: 'next-book', otherBookTabIds: [11] })
    assert.equal(fresh.created, true)
    assert.equal(fresh.createdWindow, true)
    assert.equal(fresh.dedicated, true)
    assert.equal(browser.calls.newWindows.length, 2)
    assert.equal(browser.calls.newWindows[1].type, 'popup')
    assert.equal(browser.calls.newWindows[1].url, home)
    const opened = browser.tabs.get(fresh.tabId)
    Object.assign(opened, { pendingUrl: '', url: home, status: 'complete' })

    browser.useEditor(async () => {
        switch (browser.calls.insert.length) {
            case 1: throw Error('Could not establish connection. Receiving end does not exist.')
            case 2: return { ok: false, reason: 'editor_not_found' }
            default: return { ok: true, method: 'adapter' }
        }
    })
    const insert = { type: 'insert_reference', bookId: 'next-book', tabId: fresh.tabId, providerId: 'chatgpt',
        expectedOrigin: origin, deadline: browser.now() + 1200, promptText: 'A local test quote', verifySnippet: 'local test' }
    assert.equal((await browser.command(insert)).ok, true)
    assert.equal(browser.calls.insert.length, 3)
    assert.equal(browser.calls.injections.length, 1)
    assert.ok(browser.calls.insert.every(({ id, payload, options }) =>
        id === fresh.tabId && options.frameId === 0 && payload.expectedOrigin === origin && payload.promptText === insert.promptText))
    assert.equal(new Set(browser.calls.insert.map(({ payload }) => payload.requestId)).size, 1)

    browser.useEditor(async () => { throw Error('The message port closed before a response was received.') })
    assert.equal((await browser.command(insert)).reason, 'insert_unverified')
    assert.equal(browser.calls.insert.length, 4)
    opened.url = 'https://accounts.example.test/'
    assert.equal((await browser.command(insert)).reason, 'untrusted_or_changed_origin')
    assert.equal(browser.calls.insert.length, 4)

    browser.failPopup()
    const blocked = await browser.command({ ...target, bookId: 'cold-book', otherBookTabIds: [11, fresh.tabId] })
    assert.equal(blocked.reason, 'popup_unavailable')
    assert.ok(browser.calls.newWindows.every(options => options.type === 'popup'))
})
