importScripts('./offline-shell.js')

const root = new URL('./', self.location.href)
const scopeCachePrefix = `linden-offline:${root.pathname}:`
const { revision, files } = self.LINDEN_OFFLINE_SHELL
const cacheName = scopeCachePrefix + revision
const indexUrl = new URL('index.html', root).href
const bundled = new Set(files)
const sourcePreview = revision.startsWith('source-')

function relativePath(url) {
    if (url.origin !== root.origin || url.search || !url.pathname.startsWith(root.pathname)) return null
    return url.pathname.slice(root.pathname.length)
}

function staticPath(url) {
    const relative = relativePath(url)
    return relative != null && (bundled.has(relative) || sourcePreview &&
        /^(?:js|css|assets|foliate-js-main|vendor\/mammoth|services)\/[a-z0-9_./-]+\.(?:js|mjs|css|png|svg|woff2|wasm|bcmap|pfb|ttf)$/i.test(relative))
}

self.addEventListener('install', event => {
    event.waitUntil((async () => {
        const cache = await caches.open(cacheName)
        try {
            for (let offset = 0; offset < files.length; offset += 24) {
                const requests = files.slice(offset, offset + 24)
                    .map(file => new Request(new URL(file, root), { cache: 'reload', redirect: 'error' }))
                await cache.addAll(requests)
            }
        } catch (error) {
            if (!sourcePreview) await caches.delete(cacheName)
            throw error
        }
    })())
})

self.addEventListener('activate', event => {
    event.waitUntil((async () => {
        const names = await caches.keys()
        await Promise.all(names.filter(name => name.startsWith(scopeCachePrefix) && name !== cacheName).map(name => caches.delete(name)))
        await self.clients.claim()
    })())
})

async function readStatic(request) {
    const cache = await caches.open(cacheName)
    const saved = await cache.match(request)
    if (saved && !sourcePreview) return saved
    try {
        const response = await fetch(request, { cache: 'no-cache' })
        if (response.ok && response.type === 'basic' && !response.redirected) await cache.put(request, response.clone())
        return response.ok ? response : saved || response
    } catch (error) {
        if (saved) return saved
        throw error
    }
}

self.addEventListener('fetch', event => {
    const { request } = event
    if (request.method !== 'GET' || request.headers.has('Range')) return
    const url = new URL(request.url)
    if (request.mode === 'navigate' && url.origin === root.origin &&
        (url.pathname === root.pathname || url.pathname === new URL(indexUrl).pathname)) {
        event.respondWith(readStatic(indexUrl))
    } else if (staticPath(url)) event.respondWith(readStatic(request))
})

// Source previews also retain the first page's already loaded module graph.
self.addEventListener('message', event => {
    if (!sourcePreview || event.data?.type !== 'linden-shell-resources' ||
        !Array.isArray(event.data.urls) || !event.source?.url) return
    const client = new URL(event.source.url)
    if (client.origin !== root.origin || !client.pathname.startsWith(root.pathname)) return
    const urls = event.data.urls.filter(value => typeof value === 'string' && URL.canParse(value) && staticPath(new URL(value)))
    event.waitUntil(Promise.allSettled(urls.slice(0, 400).map(url => readStatic(url))))
})
