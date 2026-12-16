// js/sync-v3/endpoint.js
// Unified endpoint identity, credential fingerprinting, and remote library discovery (ll4).

import { parsePackObjectName } from './codec.js'

export const LIBRARY_IDENTITY_FILE = 'library.json'
export const LIBRARY_IDENTITY_FORMAT = 'linden-library-identity-v2'
export const libraryIdentityPath = libraryId => `ll4/${libraryId}/${LIBRARY_IDENTITY_FILE}`

export function normalizeProviderType(type) {
    const raw = String(type || '').trim().toLowerCase()
    if (raw === 'googledrive' || raw === 'google_drive') return 'google_drive'
    if (raw === 'onedrive') return 'onedrive'
    if (raw === 'local_folder' || raw === 'localfolder') return 'local_folder'
    if (raw === 'jianguoyun' || raw === 'custom' || raw === 'webdav') return 'webdav'
    return raw || 'webdav'
}

function normalizedServerUrl(rawUrl) {
    const raw = String(rawUrl || 'https://dav.jianguoyun.com/dav/').trim()
    try {
        const u = new URL(raw)
        u.hash = ''
        u.search = ''
        u.pathname = u.pathname.replace(/\/+$/, '') || '/'
        return `${u.protocol}//${u.host.toLowerCase()}${u.pathname}`
    } catch {
        return raw.replace(/\/+$/, '').toLowerCase()
    }
}

export function computeEndpointIdentity(config = {}) {
    const cfg = config || {}
    const type = normalizeProviderType(cfg.providerType || cfg.serverType)
    if (type === 'local_folder') {
        const folder = String(cfg.folderPath || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/')
        return `v2:local_folder:${folder}`
    }
    if (type === 'google_drive' || type === 'onedrive') {
        const scope = cfg.includeUserFiles ? 'files' : 'approot'
        const account = String(cfg.accountId || '').trim().toLowerCase()
        if (!account) {
            return `v2:oauth-unauthenticated:${type}:${scope}:${String(cfg.clientId || '').trim()}`
        }
        return `v2:oauth::${type}::${scope}::${account}`
    }
    const server = normalizedServerUrl(cfg.serverUrl)
    const user = String(cfg.username || '').trim()
    const dir = String(cfg.remoteDir || 'LindenLeaf').trim().replace(/^\/+|\/+$/g, '')
    return `v2:webdav:${server}|${user}|${dir}`
}

export function hasEndpointAccountSubject(config = {}, provider = null) {
    const cfg = config || {}
    const type = normalizeProviderType(cfg.providerType || cfg.serverType)
    if (type === 'google_drive' || type === 'onedrive') {
        return Boolean(String(provider?.accountId || cfg.accountId || '').trim())
    }
    return true
}

export function isAmbiguousEndpointConfirmation(identity, providerType) {
    const type = normalizeProviderType(providerType)
    const raw = String(identity || '')
    if (type === 'google_drive' || type === 'onedrive') {
        return !raw.startsWith('v2:oauth::')
    }
    return false
}

export function isConfirmedEndpoint(config, endpointIdentity = computeEndpointIdentity(config)) {
    const cfg = config || {}
    const type = normalizeProviderType(cfg.providerType || cfg.serverType)
    if (type === 'google_drive' || type === 'onedrive') {
        if (!String(endpointIdentity || '').startsWith('v2:oauth::')) return false
    }
    const list = Array.isArray(cfg.confirmedEndpoints) ? cfg.confirmedEndpoints : []
    if (cfg.confirmedEndpoint === endpointIdentity || list.includes(endpointIdentity)) {
        return !isAmbiguousEndpointConfirmation(endpointIdentity, type)
    }
    return false
}

export function computeCredentialFingerprint(config = {}, provider = null) {
    const cfg = config || {}
    const type = normalizeProviderType(cfg.providerType || cfg.serverType)
    const base = computeEndpointIdentity(cfg)
    if (type === 'webdav') {
        return JSON.stringify([base, cfg.password || '', Boolean(cfg.hasPassword), Boolean(cfg.enabled)])
    }
    if (type === 'local_folder') {
        return JSON.stringify([base, Boolean(cfg.enabled)])
    }
    return JSON.stringify([
        base,
        cfg.clientId || '',
        provider?.accountId || cfg.accountId || '',
        provider?.accessToken || cfg.accessToken || '',
        Boolean(cfg.hasOAuthToken),
        Boolean(cfg.enabled)
    ])
}

export function parseLibraryIdentityDoc(raw) {
    if (!raw) return null
    let obj = raw
    if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) return null
        try {
            obj = JSON.parse(trimmed)
        } catch (err) {
            console.debug('[sync-v3/endpoint] Malformed library identity JSON:', err?.message || err)
            return null
        }
    }
    if (!obj || typeof obj !== 'object') return null
    const libraryId = typeof obj.libraryId === 'string' ? obj.libraryId.trim() : ''
    const libraryUid = typeof obj.libraryUid === 'string' ? obj.libraryUid.trim() : ''
    if (!libraryId || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(libraryId)) return null
    return {
        format: obj.format || LIBRARY_IDENTITY_FORMAT,
        libraryId,
        libraryUid: libraryUid || libraryId,
        updatedAt: Number(obj.updatedAt) || 0,
        legacy: Boolean(obj.legacy)
    }
}

export function buildLibraryIdentityDoc({ libraryId, libraryUid, updatedAt = Date.now(), legacy = false }) {
    return {
        format: LIBRARY_IDENTITY_FORMAT,
        libraryId,
        libraryUid: libraryUid || libraryId,
        updatedAt,
        legacy: Boolean(legacy)
    }
}

async function scanStoreLibrary(store, libraryId) {
    if (!store || typeof store.list !== 'function') return { packCount: 0 }
    const [mainRefs, hotRefs] = await Promise.all([
        store.list('main').catch(err => {
            if (err?.status === 404 || err?.status === 410) return []
            throw err
        }),
        store.list('hot').catch(err => {
            if (err?.status === 404 || err?.status === 410) return []
            throw err
        })
    ])
    let packCount = 0
    for (const ref of [...(mainRefs || []), ...(hotRefs || [])]) {
        const parsed = parsePackObjectName(ref?.name)
        if (parsed && parsed.libraryId === libraryId) packCount++
    }
    return { packCount }
}

export async function readRemoteLibraryIdentity({ provider = null, store = null, libraryId = null } = {}) {
    if (store && typeof store.readLibraryIdentity === 'function') {
        const doc = parseLibraryIdentityDoc(await store.readLibraryIdentity())
        if (doc) return doc
    }
    if (provider && typeof provider.readFile === 'function' && libraryId) {
        const res = await provider.readFile(libraryIdentityPath(libraryId))
        if (!res || res.missing || res.status === 'missing') return null
        if (res.error || res.authError || res.offline || res.status === 'auth-error' || res.status === 401 || res.status === 403) {
            throw new Error(res.error || 'Failed to read remote library identity')
        }
        return parseLibraryIdentityDoc(res.content)
    }
    return null
}

export async function writeRemoteLibraryIdentity({ provider = null, store = null, doc }) {
    const cleanDoc = buildLibraryIdentityDoc(doc)
    if (store && typeof store.writeLibraryIdentity === 'function') {
        await store.writeLibraryIdentity(cleanDoc)
        return cleanDoc
    }
    if (provider && typeof provider.writeFile === 'function') {
        await provider.writeFile(libraryIdentityPath(cleanDoc.libraryId), JSON.stringify(cleanDoc, null, 2), {
            contentType: 'application/json'
        })
        return cleanDoc
    }
    return null
}

export async function probeRemoteLibrary({ provider = null, storeFactory = null, store = null, preferredLibraryId = null } = {}) {
    const candidateStore = store || (typeof storeFactory === 'function' ? storeFactory(preferredLibraryId || 'linden') : null)
    if (candidateStore && typeof candidateStore.listLibraries === 'function') {
        const listed = await candidateStore.listLibraries().catch(err => {
            if (err?.status === 404 || err?.status === 410) return []
            throw err
        })
        if (Array.isArray(listed) && listed.length > 0) {
            const preferred = preferredLibraryId ? listed.find(x => x.libraryId === preferredLibraryId || x.libraryUid === preferredLibraryId) : null
            const first = preferred || listed[0]
            const targetStore = store || (typeof storeFactory === 'function' ? storeFactory(first.libraryId) : null)
            const { packCount } = await scanStoreLibrary(targetStore, first.libraryId)
            return {
                exists: true,
                hasIdentityFile: Boolean(first.hasIdentityFile),
                libraryId: first.libraryId,
                libraryUid: first.libraryUid,
                packCount,
                legacy: false,
                libraries: listed
            }
        }
    }

    if (preferredLibraryId) {
        const targetStore = store || (typeof storeFactory === 'function' ? storeFactory(preferredLibraryId) : null)
        const identityDoc = await readRemoteLibraryIdentity({ provider, store: targetStore, libraryId: preferredLibraryId })
        if (identityDoc) {
            const { packCount } = await scanStoreLibrary(targetStore, identityDoc.libraryId)
            return {
                exists: true,
                hasIdentityFile: true,
                libraryId: identityDoc.libraryId,
                libraryUid: identityDoc.libraryUid,
                packCount,
                legacy: false
            }
        }
        const { packCount } = await scanStoreLibrary(targetStore, preferredLibraryId)
        if (packCount > 0) {
            return {
                exists: true,
                hasIdentityFile: false,
                libraryId: preferredLibraryId,
                libraryUid: preferredLibraryId,
                packCount,
                legacy: false
            }
        }
    }

    return {
        exists: false,
        hasIdentityFile: false,
        libraryId: null,
        libraryUid: null,
        packCount: 0,
        legacy: false
    }
}
