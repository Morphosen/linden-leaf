import { DEFAULT_PACK_LIMITS, parseBlobObjectName, sha256Hex } from './codec.js'
import { parseLibraryIdentityDoc } from './endpoint.js'

/** @typedef {{signal?: AbortSignal, id?: string, fresh?: boolean}} ObjectStoreOptions */
/** @typedef {RequestInit & {accept?: number[], withAuth?: boolean}} StoreRequestOptions */

const MAX_BLOB_BYTES = 32 * 1024 * 1024
const objectNamePattern = /^[a-z0-9][a-z0-9_.-]{0,240}$/
const supportedLanes = new Set(['hot', 'main', 'trans', 'ink', 'assets'])
export const NO_AUTO_DELETE = 'NO_AUTO_DELETE'
export const VERIFIED_DELETE = 'VERIFIED_DELETE'

function inferErrorKind(status) {
    if (status === 401 || status === 403) return 'auth'
    if (status === 429) return 'rate_limit'
    if (status === 0 || status >= 500) return 'transient'
    if (status === 409 || status === 412) return 'conflict'
    return 'permanent'
}

export class ObjectStoreError extends Error {
    constructor(message, status = 0, retryAfter = null, errorKind = null) {
        super(message)
        this.name = 'ObjectStoreError'
        this.status = status
        this.retryAfter = retryAfter
        this.errorKind = errorKind || inferErrorKind(status)
    }
}
const isMissing = status => status === 404 || status === 410
const isConflict = status => status === 409 || status === 412
const httpError = (operation, response, errorKind = null) => new ObjectStoreError(
    operation + ' returned HTTP ' + response.status, response.status, response.headers.get('Retry-After'), errorKind
)
async function classifyHttpResponseError(operation, response) {
    let errorKind = inferErrorKind(response.status)
    if (response.status === 403 && typeof response.clone === 'function') {
        try {
            const payload = await response.clone().json()
            const reasons = Array.isArray(payload?.error?.errors)
                ? payload.error.errors.map(e => e?.reason).filter(Boolean)
                : []
            const code = String(payload?.error?.code || '')
            if (reasons.some(r => ['userRateLimitExceeded', 'rateLimitExceeded', 'sharingRateLimitExceeded', 'dailyLimitExceeded'].includes(r)) ||
                ['activityLimitReached', 'throttledRequest'].includes(code)) {
                errorKind = 'rate_limit'
            } else if (reasons.includes('storageQuotaExceeded') || code === 'quotaLimitReached') {
                errorKind = 'quota'
            } else if (reasons.length || code === 'accessDenied' || code === 'unauthenticated') {
                errorKind = 'auth'
            }
        } catch (parseErr) {
            console.debug('[transport] Non-JSON HTTP 403 error body:', parseErr?.message || parseErr)
        }
    }
    return httpError(operation, response, errorKind)
}
const encodePath = value => value.split('/').map(encodeURIComponent).join('/')
const lastSegment = path => path.split('/').at(-1)

export function retryAfterMs(value, now) {
    if (!value) return 0
    return /^\d+$/.test(value) ? Number(value) * 1000 : Math.max(0, Date.parse(value) - now) || 0
}

const DAV_CAPACITY = 32
const REFILL_MS = 12000
const FOREGROUND_RESERVE = 8
const monotonicNow = () => globalThis.performance?.now?.() ?? Date.now()

export class WebDavBudget {
    constructor(now = monotonicNow, wallNow = Date.now) {
        this.now = now
        this.wallNow = wallNow
        this.updatedAt = now()
        this.tokens = DAV_CAPACITY
        this.until = 0
        this.failures = 0
    }

    available(reserve = 0) {
        const time = this.now()
        const elapsed = time - this.updatedAt
        // A reset of the elapsed-time clock must neither mint tokens nor cancel Retry-After.
        if (elapsed < 0) this.until = time + Math.max(0, this.until - this.updatedAt)
        this.tokens = Math.min(DAV_CAPACITY, this.tokens + Math.max(0, elapsed) / REFILL_MS)
        this.updatedAt = time
        return this.until > time ? 0 : Math.max(0, Math.floor(this.tokens) - reserve)
    }

    async run(operation, cost = 1, reserve = 0) {
        if (this.available(reserve) < cost) {
            const wait = Math.max(this.until - this.updatedAt, REFILL_MS * (cost + reserve - this.tokens))
            const error = new ObjectStoreError('WebDAV request budget exhausted', 429, String(Math.ceil(wait / 1000)))
            error.isLocalBudget = true
            throw error
        }
        this.tokens -= cost
        try {
            const result = await operation()
            this.failures = 0
            return result
        } catch (error) {
            if (error.status === 429 || error.status === 503) {
                this.failures++
                const delay = Math.max(retryAfterMs(error.retryAfter, this.wallNow()), 5000 * 2 ** Math.min(7, this.failures))
                this.until = Math.max(this.until, this.now() + delay)
            }
            throw error
        }
    }
}

function nativeError(error) {
    if (error instanceof ObjectStoreError) return error
    try {
        const parsed = typeof error === 'string' ? JSON.parse(error) : error
        if (parsed?.status || parsed?.errorKind) {
            return new ObjectStoreError(parsed.error || String(error), parsed.status || 0, parsed.retryAfter || null, parsed.errorKind || null)
        }
    } catch { return new ObjectStoreError(String(error)) }
    return new ObjectStoreError(error?.error || error?.message || String(error))
}

function checkedNative(result) {
    if (result?.error || result?.unsupported || result?.success === false) throw nativeError(result)
    return result
}

async function readBytes(response, lane) {
    const limit = lane === 'assets' ? MAX_BLOB_BYTES : DEFAULT_PACK_LIMITS.maxCompressedBytes
    if (Number(response.headers.get('Content-Length') || 0) > limit) throw new ObjectStoreError('Object exceeds size limit')
    if (!response.body) throw new ObjectStoreError('Missing binary response body')
    const reader = response.body.getReader()
    const chunks = []
    let count = 0
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            count += value.byteLength
            if (count > limit) {
                await reader.cancel()
                throw new ObjectStoreError('Object exceeds size limit')
            }
            chunks.push(value)
        }
    } finally {
        reader.releaseLock()
    }
    const bytes = new Uint8Array(count)
    let offset = 0
    for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.byteLength
    }
    return bytes
}

function descriptor(name, id, metadata = {}) {
    return {
        name, id, etag: metadata.eTag || metadata.etag || null,
        size: Number(metadata.size) || 0,
        modifiedAt: Number(metadata.modifiedTime) ||
            Date.parse(metadata.lastModifiedDateTime || metadata.lastModified || metadata.modifiedTime) || 0
    }
}

function requireName(name) {
    if (!objectNamePattern.test(name || '')) throw new ObjectStoreError('Invalid immutable object name')
    return name
}

function bytesEqual(a, b) {
    if (!a || !b || a.byteLength !== b.byteLength) return false
    for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false
    return true
}

function isStrongQuotedEtag(etag) {
    return typeof etag === 'string' && /^"[^"\r\n\0]*"$/.test(etag.trim())
}

async function checkExisting(store, lane, ref, bytes, signal) {
    const copy = await store.get(lane, ref, { signal })
    if (!copy || !bytesEqual(copy, bytes)) {
        throw new ObjectStoreError('Immutable object conflict: ' + ref.name, 409)
    }
    return { ...ref, verified: true }
}

class ScopedStore {
    constructor(libraryId, signal, fetchFn) {
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(libraryId)) throw new TypeError('Invalid sync library ID')
        this.libraryId = libraryId
        this.signal = signal
        this.fetch = fetchFn
        this.deletePolicy = VERIFIED_DELETE
    }

    path(lane, name = null) {
        if (!supportedLanes.has(lane)) throw new ObjectStoreError('Unknown sync lane')
        return ['ll4', this.libraryId, lane, ...(name === null ? [] : [requireName(name)])].join('/')
    }

    identityPath(libId = this.libraryId) {
        return ['ll4', libId, 'library.json'].join('/')
    }

    canRemove(lane, ref) {
        return this.deletePolicy === VERIFIED_DELETE && lane !== 'assets' && Boolean(ref.id)
    }

    async reserve() { return null }
}

class FolderStore extends ScopedStore {
    constructor(type, config, bridge, options) {
        super(options.libraryId, options.signal, options.fetchFn)
        this.config = config
        this.bridge = bridge
        this.local = type === 'local_folder'
        if (this.local) this.deletePolicy = NO_AUTO_DELETE
        this.budget = options.budget
        this.createdDirectories = options.createdDirectories || new Set()
        this.reservedTokens = options.reservedTokens || 0
    }

    // Separate view, shared bucket. Even nested GETs, MKCOLs and continuation pages
    // must respect the same floor, without changing concurrent foreground requests.
    forMaintenance() {
        if (this.local || this.reservedTokens) return this
        return new FolderStore('webdav', this.config, this.bridge, {
            libraryId: this.libraryId, signal: this.signal, fetchFn: this.fetch,
            budget: this.budget, createdDirectories: this.createdDirectories, reservedTokens: FOREGROUND_RESERVE
        })
    }

    maintenanceCapacity() {
        return this.local ? 0 : this.budget.available(FOREGROUND_RESERVE)
    }

    canRemove(lane, ref) {
        return super.canRemove(lane, ref) && isStrongQuotedEtag(ref.etag)
    }

    native(operation, cost = 1) {
        const call = async () => {
            try { return await operation() } catch (error) { throw nativeError(error) }
        }
        return this.local ? call() : this.budget.run(call, cost, this.reservedTokens)
    }

    localPath(relative) {
        const root = String(this.config.folderPath || '').replace(/[\\/]+$/, '')
        if (!root) throw new ObjectStoreError('No authorized sync folder configured')
        return root + '/' + relative
    }

    url(path) {
        const url = new URL(this.config.serverUrl || 'https://dav.jianguoyun.com/dav/')
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
            throw new ObjectStoreError('Invalid WebDAV URL')
        }
        const root = String(this.config.remoteDir || 'LindenLeaf').split('/').map(x => x.trim()).filter(Boolean)
        if (root.some(p => /[\\%?#]|^\.\.?$/.test(p))) throw new ObjectStoreError('Invalid WebDAV directory')
        url.pathname = url.pathname.replace(/\/+$/, '') + '/' + [...root.map(encodeURIComponent), encodePath(path)].join('/')
        return url
    }

    async requestUrl(method, url, options = /** @type {StoreRequestOptions} */ ({})) {
        const { accept = [], signal = this.signal, ...init } = options
        return this.budget.run(async () => {
            const headers = new Headers(init.headers)
            const login = this.config.username || ''
            const password = this.config.password || ''
            if (login || password) {
                const bytes = new TextEncoder().encode(login + ':' + password)
                headers.set('Authorization', 'Basic ' + btoa(String.fromCharCode(...bytes)))
            }
            const response = await this.fetch(url, { ...init, method, headers, signal, redirect: 'error' })
            if (!response.ok && !accept.includes(response.status)) throw await classifyHttpResponseError('WebDAV ' + method, response)
            return response
        }, 1, this.reservedTokens)
    }

    request(method, path, options = /** @type {StoreRequestOptions} */ ({})) {
        return this.requestUrl(method, this.url(path), options)
    }

    async list(lane, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        return this.listDirectory(this.path(lane), false, signal)
    }

    async listDirectory(path, directories, signal) {
        if (this.local || this.bridge.isTauri) {
            const data = await this.native(async () => checkedNative(this.local
                ? await this.bridge.localListSyncFiles(this.config.folderPath, path)
                : await this.bridge.webdavListDir(this.config, path)))
            return data.files.filter(file => Boolean(file.isDir || file.isCollection) === directories).map(file => descriptor(lastSegment(file.name), file.name, file))
        }
        const listingUrl = this.url(path + '/')
        const byName = new Map()
        const seenCursors = new Set()
        let nextUrl = new URL(listingUrl)
        let pageToken = null
        const propfindBody = '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>'
        for (let page = 0; page < 200; page++) {
            const headers = { Depth: '1', 'Content-Type': 'application/xml', ...(pageToken ? { 'X-Page-Token': pageToken } : {}) }
            const response = await this.requestUrl('PROPFIND', nextUrl, { signal, accept: [404, 410], headers, body: propfindBody })
            if (isMissing(response.status)) {
                if (page) throw new ObjectStoreError('Missing WebDAV continuation page')
                return []
            }
            const xml = new DOMParser().parseFromString(await response.text(), 'application/xml')
            if (xml.documentElement.localName !== 'multistatus' || xml.documentElement.namespaceURI !== 'DAV:') {
                throw new ObjectStoreError('Invalid WebDAV directory listing')
            }
            for (const item of xml.getElementsByTagNameNS('DAV:', 'response')) {
                const tag = name => item.getElementsByTagNameNS('DAV:', name)[0]?.textContent
                const href = tag('href')
                if (!href || Boolean(item.getElementsByTagNameNS('DAV:', 'collection').length) !== directories) continue
                const child = new URL(href, listingUrl)
                if (child.origin !== listingUrl.origin || !child.pathname.startsWith(listingUrl.pathname)) continue
                const name = decodeURIComponent(child.pathname.slice(listingUrl.pathname.length)).replace(/\/$/, "")
                if (!objectNamePattern.test(name)) continue
                byName.set(name, descriptor(name, path + '/' + name, {
                    etag: tag('getetag'), size: tag('getcontentlength'), lastModified: tag('getlastmodified')
                }))
            }
            const xmlTag = (...names) => {
                for (const el of xml.getElementsByTagName('*')) {
                    if (names.includes(el.localName) && el.textContent?.trim()) return el.textContent.trim()
                }
                return null
            }
            const linkHeader = response.headers?.get?.('Link') || ''
            const nextLinkMatch = /<([^>]+)>\s*;\s*[^;]*rel="?next"?/i.exec(linkHeader)
            const nextHref = nextLinkMatch?.[1]?.trim() || xmlTag('next-href', 'nextHref')
            const headerToken = response.headers?.get?.('X-Next-Page-Token') || response.headers?.get?.('X-Continuation-Token')
            const nextToken = (headerToken && headerToken.trim()) || xmlTag('next-page-token', 'nextPageToken', 'continuation-token')
            const truncFlag = (response.headers?.get?.('X-Truncated') || xmlTag('truncated', 'is-truncated') || '').toLowerCase() === 'true'
            if (nextHref) {
                const resolved = new URL(nextHref, nextUrl)
                if (resolved.origin !== listingUrl.origin) throw new ObjectStoreError('WebDAV pagination crossed origin')
                const cursorKey = 'href:' + resolved.href
                if (seenCursors.has(cursorKey)) throw new ObjectStoreError('Repeated WebDAV listing cursor', 502, null, 'transient')
                seenCursors.add(cursorKey)
                nextUrl = resolved
                pageToken = null
                continue
            }
            if (nextToken) {
                const cursorKey = 'tok:' + nextToken
                if (seenCursors.has(cursorKey)) throw new ObjectStoreError('Repeated WebDAV listing cursor', 502, null, 'transient')
                seenCursors.add(cursorKey)
                nextUrl = new URL(listingUrl)
                nextUrl.searchParams.set('pageToken', nextToken)
                pageToken = nextToken
                continue
            }
            if (truncFlag) {
                throw Object.assign(
                    new ObjectStoreError('WebDAV directory listing was truncated without a continuation cursor', 503, null, 'transient'),
                    { code: 'WEBDAV_LISTING_TRUNCATED' }
                )
            }
            return Array.from(byName.values())
        }
        throw Object.assign(
            new ObjectStoreError('WebDAV directory listing exceeded pagination limit', 503, null, 'transient'),
            { code: 'WEBDAV_LISTING_TRUNCATED' }
        )
    }

    async get(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const path = this.path(lane, ref.name)
        if (this.local || this.bridge.isTauri) {
            const result = await this.native(async () => checkedNative(this.local
                ? await this.bridge.localReadSyncBytes(this.localPath(path))
                : await this.bridge.webdavReadBytes(this.config, path)))
            return result.exists ? result.bytes : null
        }
        const response = await this.request('GET', path, { signal, accept: [404, 410] })
        return isMissing(response.status) ? null : await readBytes(response, lane)
    }

    async _ensureParentCollections(relativePath, signal) {
        const baseUrl = new URL(this.config.serverUrl || 'https://dav.jianguoyun.com/dav/')
        if (!['https:', 'http:'].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
            throw new ObjectStoreError('Invalid WebDAV URL')
        }
        const rootSegs = String(this.config.remoteDir || 'LindenLeaf').split('/').map(x => x.trim()).filter(Boolean)
        if (rootSegs.some(p => /[\\%?#]|^\.\.?$/.test(p))) throw new ObjectStoreError('Invalid WebDAV directory')
        const relParentSegs = String(relativePath || '').split('/').slice(0, -1).filter(Boolean)
        const allSegs = [...rootSegs, ...relParentSegs]
        const basePath = baseUrl.pathname.replace(/\/+$/, '')
        for (let i = 0; i < allSegs.length; i++) {
            const chain = allSegs.slice(0, i + 1)
            const cacheKey = chain.join('/')
            if (this.createdDirectories.has(cacheKey)) continue
            const dirUrl = new URL(baseUrl)
            dirUrl.pathname = basePath + '/' + chain.map(encodeURIComponent).join('/') + '/'
            await this.requestUrl('MKCOL', dirUrl, { signal, accept: [405] })
            this.createdDirectories.add(cacheKey)
        }
    }

    async put(lane, name, bytes, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const path = this.path(lane, name)
        const ref = descriptor(name, path)
        if (this.local || this.bridge.isTauri) {
            const data = await this.native(async () => {
                const result = this.local ? await this.bridge.localWriteSyncBytes(this.localPath(path), bytes, { createOnly: true })
                    : await this.bridge.webdavWriteBytes(this.config, path, bytes, { ifNoneMatch: true })
                return result?.conflict || result?.isConflict ? result : checkedNative(result)
            }, 5)
            if (data.conflict || data.isConflict) return await checkExisting(this, lane, ref, bytes, signal)
            const out = descriptor(name, path, data)
            return this.local ? { ...out, verified: true } : out
        }
        const headers = { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' }
        let response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [404, 409, 412] })
        if (response.status === 404 || response.status === 409) {
            await this._ensureParentCollections(path, signal)
            response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [412] })
        }
        if (response.status === 412) return await checkExisting(this, lane, ref, bytes, signal)
        return descriptor(name, path, { etag: response.headers.get('ETag') })
    }

    async _readPathBytes(path, signal) {
        if (this.local || this.bridge.isTauri) {
            const res = await this.native(async () => checkedNative(this.local
                ? await this.bridge.localReadSyncBytes(this.localPath(path))
                : await this.bridge.webdavReadBytes(this.config, path)))
            return res.exists ? res.bytes : null
        }
        const response = await this.request('GET', path, { signal, accept: [404, 410] })
        return isMissing(response.status) ? null : new Uint8Array(await response.arrayBuffer())
    }

    async readLibraryIdentity({ signal } = {}) {
        const bytes = await this._readPathBytes(this.identityPath(), signal)
        return bytes ? new TextDecoder().decode(bytes) : null
    }

    async writeLibraryIdentity(doc, { signal } = {}) {
        const path = this.identityPath(doc?.libraryId || this.libraryId)
        const bytes = new TextEncoder().encode(JSON.stringify(doc, null, 2))
        if (this.local || this.bridge.isTauri) {
            const res = await this.native(async () => {
                const r = this.local
                    ? await this.bridge.localWriteSyncBytes(this.localPath(path), bytes, { createOnly: true })
                    : await this.bridge.webdavWriteBytes(this.config, path, bytes, { ifNoneMatch: true })
                return r?.conflict || r?.isConflict ? r : checkedNative(r)
            })
            if (res?.conflict || res?.isConflict) return true
            return true
        }
        const headers = { 'Content-Type': 'application/json', 'If-None-Match': '*' }
        let response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [404, 409, 412] })
        if (response.status === 404 || response.status === 409) {
            await this._ensureParentCollections(path, signal)
            response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [412] })
        }
        return true
    }

    async listLibraries({ signal } = {}) {
        const dirs = (await this.listDirectory('ll4', true, signal))
            .map(entry => entry.name)
            .filter(name => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name))
        const out = []
        for (const libId of [...new Set(dirs)]) {
            const raw = await this._readPathBytes(this.identityPath(libId), signal)
            if (!raw) {
                out.push({ libraryId: libId, libraryUid: null, updatedAt: 0, hasIdentityFile: false, invalid: true, reason: 'missing_identity' })
                continue
            }
            const parsed = parseLibraryIdentityDoc(new TextDecoder().decode(raw))
            if (!parsed || parsed.libraryId !== libId || parsed.libraryUid !== libId) {
                out.push({ libraryId: libId, libraryUid: null, updatedAt: 0, hasIdentityFile: true, invalid: true, reason: 'invalid_identity' })
                continue
            }
            out.push(identityEntry(parsed, libId))
        }
        return out
    }

    async remove(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        if (this.local || lane === 'assets') throw new ObjectStoreError('This sync namespace is append-only')
        const path = this.path(lane, ref.name)
        if (ref.id !== path) throw new ObjectStoreError('Refusing deletion with a different WebDAV identity')
        if (!this.canRemove(lane, ref)) return false
        if (this.bridge.isTauri) {
            return await this.native(() => this.bridge.webdavDeletePath(this.config, path, ref.etag))
        }
        const response = await this.request('DELETE', path, { signal, accept: [404, 410, 412], headers: { 'If-Match': ref.etag.trim() } })
        return response.status !== 412
    }
}

class OAuthStore extends ScopedStore {
    constructor(provider, options) {
        super(options.libraryId, options.signal, options.fetchFn)
        this.provider = provider
        this._refreshInFlight = null
    }

    async _tryRefreshOnce(usedToken) {
        if (this._refreshInFlight) return await this._refreshInFlight
        const run = (async () => {
            if (typeof this.provider?.refreshAccessToken === 'function') {
                const ok = await this.provider.refreshAccessToken()
                return Boolean(ok && this.provider.accessToken)
            }
            if (typeof this.provider?.authenticate === 'function') {
                const auth = await this.provider.authenticate({ forceRefresh: true })
                return Boolean(auth?.success && this.provider.accessToken && this.provider.accessToken !== usedToken)
            }
            return false
        })()
        this._refreshInFlight = run
        try { return await run } finally { if (this._refreshInFlight === run) this._refreshInFlight = null }
    }

    async request(url, { accept = [], signal = this.signal, withAuth = true, ...options } = /** @type {StoreRequestOptions} */ ({})) {
        const send = async token => {
            const headers = new Headers(options.headers)
            if (withAuth) headers.set('Authorization', 'Bearer ' + token)
            return await this.fetch(url, { ...options, signal, headers, redirect: 'error' })
        }
        let usedToken = null
        if (withAuth) {
            const auth = await this.provider.authenticate()
            if (!auth.success) throw new ObjectStoreError(auth.error, 401, null, 'auth')
            usedToken = this.provider.accessToken
        }
        let response = await send(usedToken)
        const replayable = options.body == null || typeof options.body === 'string' ||
            options.body instanceof Uint8Array || options.body instanceof Blob || options.body instanceof ArrayBuffer
        if (withAuth && response.status === 401 && !accept.includes(401) && replayable) {
            const refreshed = await this._tryRefreshOnce(usedToken)
            if (refreshed && this.provider.accessToken) {
                response = await send(this.provider.accessToken)
            }
        }
        if (!response.ok && !accept.includes(response.status)) throw await classifyHttpResponseError(this.provider.id, response)
        return response
    }
}

function identityEntry(doc, libraryId) {
    if (!libraryId || doc?.libraryId !== libraryId || (doc.libraryUid && doc.libraryUid !== libraryId)) {
        throw new ObjectStoreError('Inconsistent library identity')
    }
    return { libraryId, libraryUid: libraryId, updatedAt: doc.updatedAt || 0, hasIdentityFile: true }
}

class DriveStore extends OAuthStore {
    async find(lane, name, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        this.path(lane, name ?? null)
        const prefix = 'll4-' + this.libraryId + '-'
        const lanePrefix = prefix + lane + '-'
        const query = name ? "trashed = false and name = '" + requireName(name) + "'"
            : "trashed = false and name contains '" + lanePrefix + "' and appProperties has { key='lindenLane' and value='" + lane + "' }"
        const files = await this.queryFiles(query, signal)
        return files.filter(file => name ? file.name === name : file.name?.startsWith(lanePrefix))
            .map(file => descriptor(file.name, file.id, file))
    }

    async queryFiles(query, signal) {
        const parameters = new URLSearchParams({
            spaces: 'appDataFolder', q: query, pageSize: '1000',
            fields: 'nextPageToken,incompleteSearch,files(id,name,size,modifiedTime)'
        })
        const files = []
        const seenTokens = new Set()
        for (;;) {
            const response = await this.request(this.provider.endpoint + '/files?' + parameters, { signal })
            const page = await response.json()
            if (page.incompleteSearch || !Array.isArray(page.files)) throw new ObjectStoreError('Google Drive listing is incomplete', 503)
            for (const file of page.files) {
                if (!file.id) throw new ObjectStoreError('Missing Drive object ID')
                files.push(file)
            }
            if (!page.nextPageToken) return files
            if (seenTokens.has(page.nextPageToken)) throw new ObjectStoreError('Repeated Google Drive page token')
            seenTokens.add(page.nextPageToken)
            parameters.set('pageToken', page.nextPageToken)
        }
    }

    list(lane, options) { return this.find(lane, null, options) }

    async reserve(_lane, _name, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const response = await this.request(this.provider.endpoint + '/files/generateIds?count=1&space=appDataFolder', { signal })
        const [id] = (await response.json()).ids || []
        if (!id) throw new ObjectStoreError('Google Drive did not reserve a file ID')
        return id
    }

    async get(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const ids = ref.id ? [ref.id] : (await this.find(lane, ref.name, { signal })).map(file => file.id)
        const blob = !ref.id && lane === 'assets' ? parseBlobObjectName(ref.name) : null
        for (const id of ids) {
            const response = await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(id) + '?alt=media', {
                signal, accept: [404, 410]
            })
            if (isMissing(response.status)) continue
            const bytes = await readBytes(response, lane)
            if (!blob || await sha256Hex(bytes) === blob.sha256) return bytes
        }
        return null
    }

    async put(lane, name, bytes, { id, signal } = /** @type {ObjectStoreOptions} */ ({})) {
        this.path(lane, name)
        if (!id) throw new ObjectStoreError('Google Drive immutable create requires a reserved ID')
        const meta = { id, name, parents: ['appDataFolder'], mimeType: 'application/octet-stream', appProperties: { lindenLane: lane } }
        const boundary = 'll4_' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('_')
        const body = new Blob([
            '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta),
            '\r\n--' + boundary + '\r\nContent-Type: application/octet-stream\r\n\r\n', bytes,
            '\r\n--' + boundary + '--\r\n'
        ])
        const response = await this.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size,sha256Checksum', {
            method: 'POST', body, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
            signal, accept: [409]
        })
        const ref = descriptor(name, id)
        if (response.status === 409) return await checkExisting(this, lane, ref, bytes, signal)
        const created = await response.json()
        if (created.id !== id || created.name !== name) throw new ObjectStoreError('Google Drive returned a different file identity')
        return {
            ...ref,
            size: Number(created.size) || bytes.byteLength,
            sha256: created.sha256Checksum || null
        }
    }

    async remove(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        if (lane === 'assets') throw new ObjectStoreError('The asset namespace is append-only')
        if (!ref.id) throw new ObjectStoreError('Google Drive deletion requires a physical file ID')
        await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(ref.id), {
            method: 'DELETE', signal, accept: [404, 410]
        })
        return true
    }

    async readLibraryIdentity({ signal } = {}) {
        const files = await this.queryFiles("trashed = false and name = 'll4-lib-" + this.libraryId + ".json'", signal)
        const unique = []
        const seenIds = new Set()
        for (const entry of files) {
            if (entry?.id && !seenIds.has(entry.id)) {
                seenIds.add(entry.id)
                unique.push(entry)
            }
        }
        if (!unique.length) return null
        if (unique.length === 1) {
            const dl = await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(unique[0].id) + '?alt=media', { signal, accept: [404, 410] })
            return isMissing(dl.status) ? null : await dl.text()
        }
        let agreed = null
        let agreedRaw = null
        for (const entry of unique) {
            const dl = await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(entry.id) + '?alt=media', { signal, accept: [404, 410] })
            if (isMissing(dl.status)) continue
            const raw = await dl.text()
            const parsed = parseLibraryIdentityDoc(raw)
            if (!parsed || parsed.libraryId !== this.libraryId || parsed.libraryUid !== this.libraryId) {
                throw new ObjectStoreError('Duplicate library identity conflict')
            }
            if (!agreed) {
                agreed = parsed
                agreedRaw = raw
            } else if (agreed.libraryId !== parsed.libraryId || agreed.libraryUid !== parsed.libraryUid) {
                throw new ObjectStoreError('Duplicate library identity conflict')
            }
        }
        return agreedRaw
    }

    async writeLibraryIdentity(doc, { signal } = {}) {
        const name = 'll4-lib-' + (doc?.libraryId || this.libraryId) + '.json'
        const existing = await this.readLibraryIdentity({ signal })
        if (existing) return true
        const id = await this.reserve('main', name, { signal })
        const meta = { id, name, parents: ['appDataFolder'], mimeType: 'application/json', appProperties: { lindenKind: 'library_identity', libraryId: doc?.libraryId || this.libraryId } }
        const boundary = 'll4_' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('_')
        const body = new Blob([
            '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta),
            '\r\n--' + boundary + '\r\nContent-Type: application/json\r\n\r\n', JSON.stringify(doc, null, 2),
            '\r\n--' + boundary + '--\r\n'
        ])
        await this.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
            method: 'POST', body, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, signal, accept: [409]
        })
        return true
    }

    async listLibraries({ signal } = {}) {
        const files = await this.queryFiles("trashed = false and appProperties has { key='lindenKind' and value='library_identity' }", signal)
        const byLib = new Map()
        const invalid = []
        for (const f of files) {
            const dl = await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(f.id) + '?alt=media', { signal, accept: [404, 410] })
            if (isMissing(dl.status)) {
                invalid.push({ libraryId: f.name || f.id, libraryUid: null, updatedAt: 0, hasIdentityFile: false, invalid: true, reason: 'missing_identity' })
                continue
            }
            const parsed = parseLibraryIdentityDoc(await dl.text())
            if (!parsed || f.name !== 'll4-lib-' + parsed.libraryId + '.json' || parsed.libraryUid !== parsed.libraryId) {
                invalid.push({ libraryId: parsed?.libraryId || f.name || f.id, libraryUid: null, updatedAt: 0, hasIdentityFile: true, invalid: true, reason: 'invalid_identity' })
                continue
            }
            const prev = byLib.get(parsed.libraryId)
            if (prev && prev.libraryUid !== parsed.libraryUid) {
                byLib.delete(parsed.libraryId)
                invalid.push({ libraryId: parsed.libraryId, libraryUid: null, updatedAt: 0, hasIdentityFile: true, invalid: true, reason: 'duplicate_conflict' })
                continue
            }
            byLib.set(parsed.libraryId, identityEntry(parsed, parsed.libraryId))
        }
        return [...byLib.values(), ...invalid]
    }
}

class OneDriveStore extends OAuthStore {
    constructor(provider, options) {
        super(provider, options)
        this.folders = new Map()
        this.cursors = new Map()
    }

    graph(path, options) {
        const endpoint = this.provider.endpoint
        const url = new URL(path, endpoint + '/')
        if (url.protocol !== 'https:' || url.origin !== new URL(endpoint).origin || !url.pathname.startsWith('/v1.0/')) {
            throw new ObjectStoreError('Unexpected Microsoft Graph paging URL')
        }
        return this.request(url, options)
    }

    async folder(lane, create, signal) {
        const path = this.path(lane)
        if (this.folders.has(path)) return this.folders.get(path)
        const approot = this.provider.endpoint + '/me/drive/special/approot'
        const existing = await this.graph(approot + ':/' + encodePath(path), { signal, accept: [404] })
        if (existing.ok) {
            const item = await existing.json()
            if (!item.folder || !item.id) throw new ObjectStoreError('OneDrive sync path is not a folder')
            this.folders.set(path, item.id)
            return item.id
        }
        if (!create) return null
        let { id } = await (await this.graph(approot, { signal })).json()
        for (const name of path.split('/')) {
            const parent = this.provider.endpoint + '/me/drive/items/' + encodeURIComponent(id)
            const created = await this.graph(parent + '/children', {
                method: 'POST', signal, accept: [409],
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' })
            })
            const item = await (created.ok ? created : await this.graph(parent + ':/' + encodeURIComponent(name), { signal })).json()
            if (!item.id || !item.folder) throw new ObjectStoreError('OneDrive folder create returned a non-folder item')
            id = item.id
        }
        this.folders.set(path, id)
        return id
    }

    async list(lane, { signal, fresh = false } = /** @type {ObjectStoreOptions} */ ({})) {
        const id = await this.folder(lane, false, signal)
        if (!id) return []
        const path = this.provider.endpoint + '/me/drive/items/' + encodeURIComponent(id)
        const previous = fresh ? null : this.cursors.get(id)
        let cursor = previous?.link || path + '/delta'
        let entries = new Map(previous?.entries)
        const visited = new Set()
        let nextDeltaLink = null
        while (cursor) {
            if (visited.has(cursor)) throw new ObjectStoreError('Repeated Microsoft Graph page link')
            visited.add(cursor)
            const response = await this.graph(cursor, { signal, accept: [400, 404, 405, 410, 501] })
            if ((response.status === 410 || response.status === 400) && previous) {
                this.cursors.delete(id)
                return await this.list(lane, { signal, fresh: true })
            }
            if (!response.ok && cursor === path + '/delta') {
                // Some drive types only allow delta on the drive root.
                cursor = path + '/children'
                entries = new Map()
                nextDeltaLink = null
                continue
            }
            if (!response.ok) throw httpError('Microsoft Graph listing', response)
            const data = await response.json()
            if (!Array.isArray(data.value)) throw new ObjectStoreError('Incomplete Microsoft Graph listing')
            for (const item of data.value) {
                if (item.deleted) entries.delete(item.id)
                else if (item.file && item.parentReference?.id === id && objectNamePattern.test(item.name)) {
                    entries.set(item.id, descriptor(item.name, item.id, item))
                }
            }
            if (data['@odata.deltaLink']) nextDeltaLink = data['@odata.deltaLink']
            cursor = data['@odata.nextLink']
        }
        if (nextDeltaLink) this.cursors.set(id, { link: nextDeltaLink, entries })
        return Array.from(entries.values())
    }

    signedUrl(value) {
        const url = new URL(value)
        if (url.protocol !== 'https:' || url.username || url.password ||
            !/(?:^|\.)(?:1drv\.com|onedrive\.com|sharepoint\.com|sharepoint-df\.com|officeapps\.live\.com)$/i.test(url.hostname)) {
            throw new ObjectStoreError('Unexpected OneDrive signed URL host')
        }
        return url
    }

    async _readItemWithMeta(lane, ref, signal) {
        const parent = this.provider.endpoint + '/me/drive/items/'
        const folder = ref.id ? null : await this.folder(lane, false, signal)
        if (!ref.id && !folder) return null
        const path = ref.id ? parent + encodeURIComponent(ref.id)
            : parent + encodeURIComponent(folder) + ':/' + encodeURIComponent(requireName(ref.name))
        const response = await this.graph(path, { signal, accept: [404, 410] })
        if (isMissing(response.status)) return null
        const item = await response.json()
        if (item.name !== ref.name || !item['@microsoft.graph.downloadUrl']) {
            throw new ObjectStoreError('OneDrive returned an unexpected object identity')
        }
        const download = await this.request(this.signedUrl(item['@microsoft.graph.downloadUrl']), {
            signal, withAuth: false, accept: [404, 410]
        })
        if (isMissing(download.status)) return null
        return { item, bytes: await readBytes(download, lane) }
    }

    async _checkExistingByName(lane, name, bytes, signal) {
        const loaded = await this._readItemWithMeta(lane, descriptor(name, null), signal)
        if (!loaded || !loaded.item?.id || !bytesEqual(loaded.bytes, bytes)) {
            throw new ObjectStoreError('Immutable object conflict: ' + name, 409)
        }
        return { ...descriptor(name, loaded.item.id, loaded.item), verified: true }
    }

    async get(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const loaded = await this._readItemWithMeta(lane, ref, signal)
        return loaded ? loaded.bytes : null
    }

    async put(lane, name, bytes, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const folder = await this.folder(lane, true, signal)
        const path = this.provider.endpoint + '/me/drive/items/' + encodeURIComponent(folder) + ':/' + encodeURIComponent(requireName(name))
        const existing = await this.graph(path, { signal, accept: [404] })
        if (existing.ok) {
            const item = await existing.json()
            return await checkExisting(this, lane, descriptor(name, item.id, item), bytes, signal)
        }
        const start = await this.graph(path + ':/createUploadSession', {
            signal, method: 'POST', accept: [409, 412], headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' },
            body: JSON.stringify({ item: { name, '@microsoft.graph.conflictBehavior': 'fail' } })
        })
        if (isConflict(start.status)) return await this._checkExistingByName(lane, name, bytes, signal)
        const upload = this.signedUrl((await start.json()).uploadUrl)
        const chunkSize = 16 * 320 * 1024
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const end = Math.min(offset + chunkSize, bytes.length)
            const result = await this.request(upload, {
                method: 'PUT', headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + bytes.length },
                body: bytes.subarray(offset, end), signal, withAuth: false, accept: [409, 412]
            })
            if (isConflict(result.status)) return await this._checkExistingByName(lane, name, bytes, signal)
            if (result.status !== 202) {
                const item = await result.json()
                if (!item.id || item.name !== name || end !== bytes.length) throw new ObjectStoreError('Unexpected OneDrive upload response')
                return descriptor(name, item.id, item)
            }
        }
        throw new ObjectStoreError('OneDrive did not confirm immutable creation')
    }

    async remove(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        if (lane === 'assets') throw new ObjectStoreError('The asset namespace is append-only')
        if (!ref.id) throw new ObjectStoreError('OneDrive deletion requires a physical item ID')
        await this.graph(this.provider.endpoint + '/me/drive/items/' + encodeURIComponent(ref.id), {
            method: 'DELETE', signal, accept: [404, 410], headers: ref.etag ? { 'If-Match': ref.etag } : {}
        })
        return true
    }

    async readLibraryIdentity({ signal } = {}) {
        const path = this.provider.endpoint + '/me/drive/special/approot:/' + encodePath(this.identityPath()) + ':/content'
        const res = await this.graph(path, { signal, accept: [404, 410] })
        return isMissing(res.status) ? null : await res.text()
    }

    async writeLibraryIdentity(doc, { signal } = {}) {
        await this.folder('main', true, signal)
        const path = this.provider.endpoint + '/me/drive/special/approot:/' + encodePath(this.identityPath(doc?.libraryId || this.libraryId)) + ':/content'
        await this.graph(path, {
            method: 'PUT', signal, headers: { 'Content-Type': 'application/json', 'If-None-Match': '*' },
            body: JSON.stringify(doc, null, 2)
        })
        return true
    }

    async listLibraries({ signal } = {}) {
        const root = this.provider.endpoint + '/me/drive/special/approot:/ll4:/children'
        const items = []
        const seen = new Set()
        let cursor = root
        while (cursor) {
            if (seen.has(cursor)) throw new ObjectStoreError('Repeated Microsoft Graph page link')
            seen.add(cursor)
            const res = await this.graph(cursor, { signal, accept: cursor === root ? [404, 410] : [] })
            if (isMissing(res.status)) return []
            const page = await res.json()
            if (!Array.isArray(page.value)) throw new ObjectStoreError('Incomplete Microsoft Graph listing')
            items.push(...page.value)
            cursor = page['@odata.nextLink']
        }
        const out = []
        for (const item of items) {
            if (!item.folder || !item.name || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(item.name)) continue
            const idRes = await this.graph(
                this.provider.endpoint + '/me/drive/special/approot:/' + encodePath(this.identityPath(item.name)) + ':/content',
                { signal, accept: [404, 410] }
            )
            if (isMissing(idRes.status)) {
                out.push({ libraryId: item.name, libraryUid: null, updatedAt: 0, hasIdentityFile: false, invalid: true, reason: 'missing_identity' })
                continue
            }
            const parsed = parseLibraryIdentityDoc(await idRes.text())
            if (!parsed || parsed.libraryId !== item.name || parsed.libraryUid !== item.name) {
                out.push({ libraryId: item.name, libraryUid: null, updatedAt: 0, hasIdentityFile: true, invalid: true, reason: 'invalid_identity' })
                continue
            }
            out.push(identityEntry(parsed, item.name))
        }
        return out
    }
}

const budgets = new Map()

export function createObjectStore(type, config, provider, bridge, {
    libraryId = undefined, fetchFn = globalThis.fetch?.bind(globalThis), signal = undefined, now = monotonicNow
} = {}) {
    const options = { libraryId, fetchFn, signal }
    if (type === 'google_drive') return new DriveStore(provider, options)
    if (type === 'onedrive') return new OneDriveStore(provider, options)
    if (type === 'local_folder') return new FolderStore(type, config, bridge, options)
    if (type !== 'webdav' && type !== 'jianguoyun') throw new ObjectStoreError('Invalid sync provider')
    const endpoint = JSON.stringify([config.serverUrl, config.remoteDir, config.username])
    if (!budgets.has(endpoint)) budgets.set(endpoint, new WebDavBudget(now))
    return new FolderStore(type, config, bridge, { ...options, budget: budgets.get(endpoint) })
}
