import { DEFAULT_PACK_LIMITS, parseBlobObjectName, sha256Hex } from './codec.js'

/** @typedef {{signal?: AbortSignal, id?: string, fresh?: boolean}} ObjectStoreOptions */
/** @typedef {RequestInit & {accept?: number[], withAuth?: boolean}} StoreRequestOptions */

const MAX_BLOB_BYTES = 32 * 1024 * 1024
const objectNamePattern = /^[a-z0-9][a-z0-9_.-]{0,240}$/
const supportedLanes = new Set(['hot', 'main', 'trans', 'ink', 'assets'])
export const NO_AUTO_DELETE = 'NO_AUTO_DELETE'
export const VERIFIED_DELETE = 'VERIFIED_DELETE'

export class ObjectStoreError extends Error {
    constructor(message, status = 0, retryAfter = null) {
        super(message)
        this.name = 'ObjectStoreError'
        this.status = status
        this.retryAfter = retryAfter
    }
}
const isMissing = status => status === 404 || status === 410
const isConflict = status => status === 409 || status === 412
const httpError = (operation, response) => new ObjectStoreError(
    operation + ' returned HTTP ' + response.status, response.status, response.headers.get('Retry-After')
)
const encodePath = value => value.split('/').map(encodeURIComponent).join('/')
const lastSegment = path => path.split('/').at(-1)

function retryAfterMs(value, now) {
    if (!value) return 0
    return /^\d+$/.test(value) ? Number(value) * 1000 : Math.max(0, Date.parse(value) - now) || 0
}

class WebDavBudget {
    constructor(now) {
        this.now = now
        this.updatedAt = now()
        this.tokens = 32
        this.until = 0
        this.failures = 0
    }

    async run(operation, cost = 1) {
        const time = this.now()
        this.tokens = Math.min(32, this.tokens + (time - this.updatedAt) / 12000)
        this.updatedAt = time
        if (this.until > time || this.tokens < cost) {
            throw new ObjectStoreError('WebDAV request budget exhausted', 429,
                String(Math.ceil(Math.max(this.until - time, 12000 * (cost - this.tokens)) / 1000)))
        }
        this.tokens -= cost
        try {
            const result = await operation()
            this.failures = 0
            return result
        } catch (error) {
            if (error.status === 429 || error.status === 503) {
                this.failures++
                this.until = time + Math.max(retryAfterMs(error.retryAfter, time), 5000 * 2 ** Math.min(7, this.failures))
            }
            throw error
        }
    }
}

function nativeError(error) {
    if (error instanceof ObjectStoreError) return error
    try {
        const parsed = typeof error === 'string' ? JSON.parse(error) : error
        if (parsed?.status) return new ObjectStoreError(parsed.error, parsed.status, parsed.retryAfter)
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

async function checkExisting(store, lane, ref, bytes, signal) {
    const copy = await store.get(lane, ref, { signal })
    if (!copy || await sha256Hex(copy) !== await sha256Hex(bytes)) {
        throw new ObjectStoreError('Immutable object conflict: ' + ref.name, 409)
    }
    return ref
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
        return ['ll3', this.libraryId, lane, ...(name === null ? [] : [requireName(name)])].join('/')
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
        this.createdDirectories = new Set()
    }

    native(operation, cost = 1) {
        const call = async () => {
            try { return await operation() } catch (error) { throw nativeError(error) }
        }
        return this.local ? call() : this.budget.run(call, cost)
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

    request(method, path, options = /** @type {StoreRequestOptions} */ ({})) {
        const { accept = [], signal = this.signal, ...init } = options
        return this.budget.run(async () => {
            const headers = new Headers(init.headers)
            const login = this.config.username || ''
            const password = this.config.password || ''
            if (login || password) {
                const bytes = new TextEncoder().encode(login + ':' + password)
                headers.set('Authorization', 'Basic ' + btoa(String.fromCharCode(...bytes)))
            }
            const response = await this.fetch(this.url(path), { ...init, method, headers, signal, redirect: 'error' })
            if (!response.ok && !accept.includes(response.status)) throw httpError('WebDAV ' + method, response)
            return response
        })
    }

    async list(lane, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        const path = this.path(lane)
        if (this.local || this.bridge.isTauri) {
            const data = await this.native(async () => checkedNative(this.local
                ? await this.bridge.localListSyncFiles(this.config.folderPath, path)
                : await this.bridge.webdavListDir(this.config, path)))
            return data.files.map(file => descriptor(lastSegment(file.name), file.name, file))
        }
        const response = await this.request('PROPFIND', path + '/', {
            signal, accept: [404, 410], headers: { Depth: '1', 'Content-Type': 'application/xml' },
            body: '<D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/><D:getetag/><D:getcontentlength/><D:getlastmodified/></D:prop></D:propfind>'
        })
        if (isMissing(response.status)) return []
        const xml = new DOMParser().parseFromString(await response.text(), 'application/xml')
        if (xml.documentElement.localName !== 'multistatus' || xml.documentElement.namespaceURI !== 'DAV:') {
            throw new ObjectStoreError('Invalid WebDAV directory listing')
        }
        const listingUrl = this.url(path + '/')
        const files = []
        for (const item of xml.getElementsByTagNameNS('DAV:', 'response')) {
            const tag = name => item.getElementsByTagNameNS('DAV:', name)[0]?.textContent
            const href = tag('href')
            if (!href || item.getElementsByTagNameNS('DAV:', 'collection').length) continue
            const child = new URL(href, listingUrl)
            if (child.origin !== listingUrl.origin || !child.pathname.startsWith(listingUrl.pathname)) continue
            const name = decodeURIComponent(child.pathname.slice(listingUrl.pathname.length))
            if (!objectNamePattern.test(name)) continue
            files.push(descriptor(name, path + '/' + name, {
                etag: tag('getetag'), size: tag('getcontentlength'), lastModified: tag('getlastmodified')
            }))
        }
        return files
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
            return descriptor(name, path, data)
        }
        const headers = { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' }
        let response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [409, 412] })
        if (response.status === 409) {
            const parts = [String(this.config.remoteDir || 'LindenLeaf'), this.path(lane)].join('/').split('/').filter(Boolean)
            const baseParts = String(this.config.remoteDir || 'LindenLeaf').split('/').filter(Boolean).length
            for (let i = 0; i < parts.length; i++) {
                const relative = parts.slice(baseParts, i + 1).join('/')
                if (i < baseParts - 1 || this.createdDirectories.has(relative)) continue
                await this.request('MKCOL', relative, { signal, accept: [405] })
                this.createdDirectories.add(relative)
            }
            response = await this.request('PUT', path, { signal, headers, body: bytes, accept: [412] })
        }
        if (response.status === 412) return await checkExisting(this, lane, ref, bytes, signal)
        return descriptor(name, path, { etag: response.headers.get('ETag') })
    }

    async remove(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        if (this.local || lane === 'assets') throw new ObjectStoreError('This sync namespace is append-only')
        const path = this.path(lane, ref.name)
        if (ref.id !== path) throw new ObjectStoreError('Refusing deletion with a different WebDAV identity')
        if (this.bridge.isTauri) {
            return await this.native(() => this.bridge.webdavDeletePath(this.config, path, ref.etag))
        }
        await this.request('DELETE', path, { signal, accept: [404, 410], headers: ref.etag ? { 'If-Match': ref.etag } : {} })
        return true
    }
}

class OAuthStore extends ScopedStore {
    constructor(provider, options) {
        super(options.libraryId, options.signal, options.fetchFn)
        this.provider = provider
    }

    async request(url, { accept = [], signal = this.signal, withAuth = true, ...options } = /** @type {StoreRequestOptions} */ ({})) {
        const headers = new Headers(options.headers)
        if (withAuth) {
            const auth = await this.provider.authenticate()
            if (!auth.success) throw new ObjectStoreError(auth.error, 401)
            headers.set('Authorization', 'Bearer ' + this.provider.accessToken)
        }
        const response = await this.fetch(url, { ...options, signal, headers, redirect: 'error' })
        if (!response.ok && !accept.includes(response.status)) throw httpError(this.provider.id, response)
        return response
    }
}

class DriveStore extends OAuthStore {
    async find(lane, name, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        this.path(lane, name ?? null)
        const prefix = 'll3-' + this.libraryId + '-e'
        const query = name ? "trashed = false and name = '" + requireName(name) + "'"
            : "trashed = false and name contains '" + prefix + "' and appProperties has { key='lindenLane' and value='" + lane + "' }"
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
                if (file.id && file.name?.startsWith(prefix) && file.name.slice(prefix.length).includes('-' + lane + '-')) {
                    files.push(descriptor(file.name, file.id, file))
                }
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
        const boundary = 'll3_' + Array.from(crypto.getRandomValues(new Uint32Array(4))).join('_')
        const body = new Blob([
            '--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(meta),
            '\r\n--' + boundary + '\r\nContent-Type: application/octet-stream\r\n\r\n', bytes,
            '\r\n--' + boundary + '--\r\n'
        ])
        const response = await this.request('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name', {
            method: 'POST', body, headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
            signal, accept: [409]
        })
        const ref = descriptor(name, id)
        if (response.status === 409) return await checkExisting(this, lane, ref, bytes, signal)
        const created = await response.json()
        if (created.id !== id || created.name !== name) throw new ObjectStoreError('Google Drive returned a different file identity')
        return ref
    }

    async remove(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
        if (lane === 'assets') throw new ObjectStoreError('The asset namespace is append-only')
        if (!ref.id) throw new ObjectStoreError('Google Drive deletion requires a physical file ID')
        await this.request(this.provider.endpoint + '/files/' + encodeURIComponent(ref.id), {
            method: 'DELETE', signal, accept: [404, 410]
        })
        return true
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
        while (cursor) {
            if (visited.has(cursor)) throw new ObjectStoreError('Repeated Microsoft Graph page link')
            visited.add(cursor)
            const response = await this.graph(cursor, { signal, accept: [400, 404, 405, 410, 501] })
            if (response.status === 410 && previous) {
                this.cursors.delete(id)
                return await this.list(lane, { signal, fresh: true })
            }
            if (!response.ok && cursor === path + '/delta') {
                // Some drive types only allow delta on the drive root.
                cursor = path + '/children'
                entries = new Map()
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
            if (data['@odata.deltaLink']) this.cursors.set(id, { link: data['@odata.deltaLink'], entries })
            cursor = data['@odata.nextLink']
        }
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

    async get(lane, ref, { signal } = /** @type {ObjectStoreOptions} */ ({})) {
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
        return isMissing(download.status) ? null : await readBytes(download, lane)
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
        if (isConflict(start.status)) return await checkExisting(this, lane, descriptor(name, null), bytes, signal)
        const upload = this.signedUrl((await start.json()).uploadUrl)
        const chunkSize = 16 * 320 * 1024
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            const end = Math.min(offset + chunkSize, bytes.length)
            const result = await this.request(upload, {
                method: 'PUT', headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + bytes.length },
                body: bytes.subarray(offset, end), signal, withAuth: false, accept: [409, 412]
            })
            if (isConflict(result.status)) return await checkExisting(this, lane, descriptor(name, null), bytes, signal)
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
}

const budgets = new Map()

export function createObjectStore(type, config, provider, bridge, {
    libraryId = undefined, fetchFn = globalThis.fetch?.bind(globalThis), signal = undefined, now = Date.now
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
