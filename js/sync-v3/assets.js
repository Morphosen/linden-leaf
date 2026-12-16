import { buildBlobObjectName, sha256Hex } from './codec.js'
import { canonicalJson, safeJsonParse } from './kernel.js'
import { ASSET_INLINE_THRESHOLD_BYTES } from './domain.js'
import { needInkEvents } from './ink.js'
import { ObjectStoreError } from './transport.js'

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })
const BOOK_CHUNK_BYTES = 4 * 1024 * 1024
export const NOTE_INLINE_THRESHOLD_BYTES = 16 * 1024
const MAX_BLOB_BYTES = 32 * 1024 * 1024

function reference(value) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, '$ll3Block')) return null
    if (!/^[0-9a-f]{64}$/.test(value.$ll3Block) || !Number.isSafeInteger(value.size) || value.size < 1 ||
        value.size > MAX_BLOB_BYTES || !['points', 'book', 'text'].includes(value.kind)) {
        throw new Error('Invalid synchronization block reference')
    }
    return { digest: value.$ll3Block, size: value.size, kind: value.kind }
}

async function makeBlock(bytes, kind) {
    return { digest: await sha256Hex(bytes), size: bytes.byteLength, kind, bytes }
}

const toReference = block => ({ $ll3Block: block.digest, size: block.size, kind: block.kind })

export async function prepareNoteContent(note) {
    const text = typeof note === 'string' ? note : ''
    const bytes = encoder.encode(text)
    if (bytes.byteLength < NOTE_INLINE_THRESHOLD_BYTES) return { value: text, block: null }
    if (bytes.byteLength > MAX_BLOB_BYTES) throw new Error('Note exceeds synchronization block size limit')
    const block = await makeBlock(bytes, 'text')
    return { value: toReference(block), block }
}

export const noteBlockReference = value => {
    const ref = reference(value)
    return ref?.kind === 'text' ? ref : null
}

export function readNoteContent(value, blocks) {
    if (typeof value === 'string') return value
    const ref = noteBlockReference(value)
    const block = ref && blocks.get(ref.digest)
    return block?.size === ref?.size && block ? decoder.decode(block.bytes) : null
}

export async function prepareDrawingStrokes(strokes) {
    const blocks = new Map()
    const prepared = []
    for (const stroke of Array.isArray(strokes) ? strokes : []) {
        const points = stroke?.points
        if (!Array.isArray(points)) { prepared.push(stroke); continue }
        const raw = encoder.encode(canonicalJson(points))
        if (raw.byteLength < ASSET_INLINE_THRESHOLD_BYTES) { prepared.push(stroke); continue }
        if (raw.byteLength > MAX_BLOB_BYTES) throw new Error('PDF stroke exceeds synchronization block size limit')
        const block = await makeBlock(raw, 'points')
        blocks.set(block.digest, block)
        prepared.push({ ...stroke, points: toReference(block) })
    }
    return { strokes: prepared, blocks: Array.from(blocks.values()) }
}

export async function prepareBookAsset(blob) {
    if (!Number.isSafeInteger(blob?.size) || blob.size <= 0 || typeof blob.slice !== 'function') {
        throw new Error('A local book file is required')
    }
    const blocks = []
    for (let offset = 0; offset < blob.size; offset += BOOK_CHUNK_BYTES) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + BOOK_CHUNK_BYTES).arrayBuffer())
        blocks.push(await makeBlock(bytes, 'book'))
    }
    return { manifest: { size: blob.size, type: blob.type || 'application/octet-stream', chunks: blocks.map(toReference) }, blocks }
}

export async function prepareBookAssetToRepo(blob, repo) {
    if (!Number.isSafeInteger(blob?.size) || blob.size <= 0 || typeof blob.slice !== 'function') {
        throw new Error('A local book file is required')
    }
    const chunks = []
    const uniqueRefs = new Map()
    for (let offset = 0; offset < blob.size; offset += BOOK_CHUNK_BYTES) {
        const bytes = new Uint8Array(await blob.slice(offset, offset + BOOK_CHUNK_BYTES).arrayBuffer())
        const block = await makeBlock(bytes, 'book')
        await repo.putContentBlocks([block])
        const refObj = toReference(block)
        chunks.push(refObj)
        if (!uniqueRefs.has(block.digest)) {
            uniqueRefs.set(block.digest, { digest: block.digest, size: block.size, kind: block.kind })
        }
    }
    return {
        manifest: { size: blob.size, type: blob.type || 'application/octet-stream', chunks },
        refs: [...uniqueRefs.values()],
        totalSize: blob.size
    }
}

function walk(value, onReference) {
    const ref = reference(value)
    if (ref) return onReference(ref, value)
    if (Array.isArray(value)) return value.map(child => walk(child, onReference))
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, walk(child, onReference)]))
}

export function collectAssetReferences(stateMap, ink = null) {
    const refs = new Map()
    const remember = (ref, value) => {
        const old = refs.get(ref.digest)
        if (old && (ref.kind !== old.kind || ref.size !== old.size)) throw new Error('Conflicting synchronization block references')
        refs.set(ref.digest, ref)
        return value
    }
    for (const state of stateMap.values()) {
        for (const dot of state.P) {
            if (!dot[3].includes('"$ll3Block"')) continue
            walk(safeJsonParse(dot[3]), remember)
        }
    }
    for (const events of [ink?.G, ink?.I]) {
        for (const event of events?.values() || []) {
            const ref = reference(event.geometry)
            if (ref) remember(ref, event.geometry)
        }
    }
    return Array.from(refs.values())
}

/**
 * Shared single-pass traversal computing required ink events and content blocks
 * for export (`snapshotAuthority`), backup validation (`decodeAuthoritySnapshot`),
 * and restore preflight (`restoreAuthority`).
 */
export function collectRequiredResourceRefs(entities, eventSource = null, {
    includeBookBlobs = false,
    extraEvents = null,
    maxInkRefs = Number.MAX_SAFE_INTEGER
} = {}) {
    const stateMap = entities instanceof Map
        ? entities
        : new Map((entities || []).filter(row => row?.key).map(row => [row.key, { V: row.V || [], P: row.P || [] }]))
    const eventMap = eventSource instanceof Map
        ? eventSource
        : new Map((eventSource || []).filter(row => row?.key && row?.event).map(row => [row.key, row.event]))
    const neededByPage = needInkEvents(stateMap, maxInkRefs)
    const neededEventKeys = new Set()
    const missingEvents = []
    const referencedEvents = new Map()
    for (const keys of neededByPage.values()) {
        for (const k of keys) {
            neededEventKeys.add(k)
            if (eventMap.has(k)) referencedEvents.set(k, eventMap.get(k))
            else missingEvents.push(k)
        }
    }
    if (extraEvents) {
        const extraIter = extraEvents instanceof Map
            ? extraEvents.entries()
            : (extraEvents || []).filter(row => row?.key && row?.event).map(row => [row.key, row.event])
        for (const [k, ev] of extraIter) {
            if (!referencedEvents.has(k)) referencedEvents.set(k, ev)
        }
    }
    const allRefs = collectAssetReferences(stateMap, { I: referencedEvents })
    const refs = includeBookBlobs ? allRefs : allRefs.filter(r => r.kind !== 'book')
    return { refs, neededByPage, neededEventKeys, missingEvents, referencedEvents }
}

export function findMissingSnapshotBlocks(snapshot, { includeBookBlobs = false, maxInkRefs = Number.MAX_SAFE_INTEGER } = {}) {
    const { refs, missingEvents } = collectRequiredResourceRefs(snapshot?.entities || [], snapshot?.events || [], {
        includeBookBlobs,
        extraEvents: snapshot?.events || [],
        maxInkRefs
    })
    const blockByDigest = new Map((snapshot?.blocks || []).filter(b => b?.digest).map(b => [b.digest, b]))
    const missingBlocks = []
    for (const ref of refs) {
        const block = blockByDigest.get(ref.digest)
        if (!block || block.kind !== ref.kind || block.size !== ref.size) {
            missingBlocks.push(ref)
        }
    }
    return { refs, missingBlocks, missingEvents }
}

export function hydrateInkStroke(stroke, blocks) {
    const ref = reference(stroke.points)
    if (!ref) return stroke
    const block = blocks.get(ref.digest)
    if (!block || block.size !== ref.size || ref.kind !== 'points') return null
    return { ...stroke, points: safeJsonParse(decoder.decode(block.bytes)) }
}

function hydrateState(state, field, restore) {
    let unresolved = false
    const P = state.P.map(dot => {
        if (dot[2] !== field || !dot[3].includes('"$ll3Block"')) return dot
        const value = restore(safeJsonParse(dot[3]), () => { unresolved = true })
        return [dot[0], dot[1], dot[2], canonicalJson(value)]
    })
    return unresolved ? null : { V: state.V, P }
}

export function hydrateDrawingState(state, blocks) {
    return hydrateState(state, 'branch', (value, missing) => walk(value, (ref, original) => {
        const block = blocks.get(ref.digest)
        if (!block || block.size !== ref.size || ref.kind !== 'points') {
            missing()
            return original
        }
        return safeJsonParse(decoder.decode(block.bytes))
    }))
}

export function hydrateNoteState(state, blocks) {
    return hydrateState(state, 'note', (value, missing) => {
        const note = readNoteContent(value, blocks)
        if (note === null) missing()
        return note
    })
}

const nameFor = (scope, digest) =>
    buildBlobObjectName({ libraryId: scope.libraryId, digest, unique: 'content' })
export const assetScopeKey = scope =>
    canonicalJson([scope.libraryId, scope.endpointGeneration || null])

async function readNamedBlock(store, name, ref, signal) {
    const bytes = await store.get('assets', { name, ...(ref?.physicalId ? { id: ref.physicalId } : {}) }, { signal })
    if (!bytes) return null
    if (bytes.length !== ref.size || await sha256Hex(bytes) !== ref.digest) {
        throw new Error('Synchronization content block digest mismatch')
    }
    return { ...ref, bytes }
}

export async function tryReadBlock(store, scope, ref, signal) {
    return await readNamedBlock(store, nameFor(scope, ref.digest), ref, signal)
}

export async function uploadSingleAssetBlock(repo, store, scope, ref, local, context = null) {
    const scopeKey = assetScopeKey(scope)
    if (local?.publishedScopes?.includes(scopeKey)) {
        return { uploaded: false, alreadyPublished: true, digest: ref.digest }
    }
    if (!context?.receiptChecked && typeof repo.getPublishedBlockDigests === 'function') {
        const published = await repo.getPublishedBlockDigests(scopeKey, [ref.digest])
        if (published?.has?.(ref.digest)) {
            return { uploaded: false, alreadyPublished: true, digest: ref.digest }
        }
    }
    const signal = context?.signal
    const name = nameFor(scope, ref.digest)
    if (context?.awaitingVerification) {
        const verifyRef = { ...ref, physicalId: context?.reservedId || null }
        const existingVerified = await readNamedBlock(store, name, verifyRef, signal)
        if (existingVerified) {
            await repo.markPublishedBlock(local || existingVerified, scopeKey, { physicalId: verifyRef.physicalId, size: ref.size })
            return { uploaded: true, alreadyPublished: false, digest: ref.digest, physicalId: verifyRef.physicalId }
        }
        const attempts = Number(context?.verificationAttempts) || 0
        const maxPolls = Number.isFinite(context?.maxVerificationPolls) ? context.maxVerificationPolls : 3
        if (attempts < maxPolls) {
            const err = new ObjectStoreError('Content block upload is awaiting verification', 503, null, 'transient')
            err.retryable = true
            err.isAwaitingVerification = true
            err.code = 'AWAITING_VERIFICATION'
            throw err
        }
    }
    if (!local || local.bytes.byteLength !== ref.size) throw new Error('Local synchronization content block is missing')
    let id = context?.reservedId || null
    if (!id) {
        id = await store.reserve('assets', name, context)
        if (id && typeof context?.onReservedId === 'function') {
            await context.onReservedId(ref.digest, id)
        }
    }
    await context?.beforePut?.({ name, physicalId: id })
    if (typeof context?.assertHeld === 'function') await context.assertHeld()
    const putRes = await store.put('assets', name, local.bytes, { id, signal })
    const effectiveId = putRes?.id || id || null
    if (putRes?.id && putRes.id !== id && typeof context?.onReservedId === 'function') {
        await context.onReservedId(ref.digest, putRes.id)
    }
    const verifiedByProvider = Boolean(
        putRes?.verified === true ||
        (putRes?.sha256 === ref.digest && Number(putRes?.size) === ref.size)
    )
    const readbackRef = { ...ref, physicalId: effectiveId }
    if (!verifiedByProvider && !await readNamedBlock(store, name, readbackRef, signal)) {
        const err = new ObjectStoreError('Content block upload is awaiting verification', 503)
        err.retryable = true
        err.isAwaitingVerification = true
        err.code = 'AWAITING_VERIFICATION'
        throw err
    }
    await repo.markPublishedBlock(local, scopeKey, { physicalId: readbackRef.physicalId, size: ref.size })
    return { uploaded: true, alreadyPublished: false, digest: ref.digest, physicalId: readbackRef.physicalId }
}

export async function uploadAssetReferences(repo, store, scope, refs, context) {
    const deduped = new Map()
    for (const r of refs || []) {
        if (r?.digest && !deduped.has(r.digest)) deduped.set(r.digest, r)
    }
    const uniqueRefs = [...deduped.values()]
    if (!uniqueRefs.length) return
    const scopeKey = assetScopeKey(scope)
    const published = typeof repo.getPublishedBlockDigests === 'function'
        ? await repo.getPublishedBlockDigests(scopeKey, uniqueRefs.map(r => r.digest))
        : new Set()
    const unpublished = uniqueRefs.filter(r => !published?.has?.(r.digest))
    if (!unpublished.length) return

    const nonBookRefs = unpublished.filter(r => r.kind !== 'book')
    const blocks = nonBookRefs.length ? await repo.getContentBlocks(nonBookRefs.map(r => r.digest)) : new Map()
    const uploadContext = { ...context, receiptChecked: true }
    for (const ref of unpublished) {
        const local = ref.kind === 'book'
            ? (await repo.getContentBlocks([ref.digest])).get(ref.digest)
            : blocks.get(ref.digest)
        // Book binaries are fetched on demand. Metadata edits, compaction, and
        // epoch rotation on a device without local book chunks must neither pull
        // whole books from the cloud nor fail because those chunks are absent.
        if (ref.kind === 'book' && !local) continue
        await uploadSingleAssetBlock(repo, store, scope, ref, local, uploadContext)
    }
}

export async function fetchAssetReferences(repo, store, scope, refs, signal, { persist = true } = {}) {
    const deduped = new Map()
    for (const r of refs || []) {
        if (!r?.digest) continue
        const existing = deduped.get(r.digest)
        if (existing && (existing.size !== r.size || existing.kind !== r.kind)) {
            throw new Error('Conflicting synchronization block references')
        }
        deduped.set(r.digest, r)
    }
    const requested = [...deduped.values()]
    const known = await repo.getContentBlocks(requested.map(ref => ref.digest))
    const scopeKey = scope?.endpointGeneration ? assetScopeKey(scope) : null
    const downloaded = []
    const missing = []
    const blocks = new Map()
    for (const ref of requested) {
        const hit = known.get(ref.digest)
        if (hit?.size === ref.size) {
            if (hit.bytes) blocks.set(ref.digest, hit)
            continue
        }
        const block = await tryReadBlock(store, scope, ref, signal)
        if (block) {
            downloaded.push(scopeKey ? { ...block, publishedScopes: [scopeKey] } : block)
            blocks.set(ref.digest, block)
        } else {
            missing.push(ref)
        }
    }
    if (persist && downloaded.length) await repo.putContentBlocks(downloaded)
    return {
        downloaded: downloaded.length,
        downloadedDigests: downloaded.map(block => block.digest),
        downloadedBlocks: downloaded,
        missing,
        blocks
    }
}

export function classifyBookAvailability(book, { hasLocalFile = false, localBlockDigests = null, libraryId = null } = {}) {
    if (hasLocalFile || book?.hasLocalFile) return 'local'
    const chunks = book?.syncAsset?.chunks
    if (Array.isArray(chunks) && chunks.length > 0) {
        if (localBlockDigests && chunks.every(c => c?.$ll3Block && localBlockDigests.has(c.$ll3Block))) {
            return 'local'
        }
        if (book.syncAsset.libraryId && libraryId && book.syncAsset.libraryId !== libraryId) {
            return 'catalog_only'
        }
        return 'cloud_ready'
    }
    if (book?.cloudBackup?.hasBackup) return 'cloud_ready'
    return 'catalog_only'
}

export async function readBookAsset(repo, store, scope, manifest, signal) {
    const refs = manifest.chunks.map(reference)
    if (refs.some(ref => ref?.kind !== 'book') || refs.reduce((size, ref) => size + ref.size, 0) !== manifest.size) {
        throw new Error('Invalid synchronization book manifest')
    }
    const { missing, blocks } = await fetchAssetReferences(repo, store, scope, refs, signal)
    if (missing.length) return null
    const needFallback = [...new Set(refs.map(r => r.digest).filter(d => !blocks?.get(d)?.bytes))]
    const fallback = needFallback.length ? await repo.getContentBlocks(needFallback) : new Map()
    return new Blob(refs.map(ref => (blocks?.get(ref.digest) || fallback.get(ref.digest)).bytes), { type: manifest.type })
}
