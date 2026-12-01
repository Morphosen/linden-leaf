import { buildBlobObjectName, sha256Hex } from './codec.js'
import { canonicalJson, safeJsonParse } from './kernel.js'
import { ASSET_INLINE_THRESHOLD_BYTES } from './domain.js'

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

const ASSET_NAMESPACE_EPOCH = 1
const nameFor = (scope, digest) =>
    buildBlobObjectName({ libraryId: scope.libraryId, epoch: ASSET_NAMESPACE_EPOCH, digest, unique: 'content' })
const legacyEpochNameFor = (scope, digest) =>
    buildBlobObjectName({ libraryId: scope.libraryId, epoch: scope.epoch, digest, unique: 'content' })
const assetScopeKey = scope =>
    canonicalJson([scope.libraryId, scope.endpointGeneration || null])

async function readNamedBlock(store, name, ref, signal) {
    const bytes = await store.get('assets', { name }, { signal })
    if (!bytes) return null
    if (bytes.length !== ref.size || await sha256Hex(bytes) !== ref.digest) {
        throw new Error('Synchronization content block digest mismatch')
    }
    return { ...ref, bytes }
}

async function tryReadBlock(store, scope, ref, signal) {
    const canonical = await readNamedBlock(store, nameFor(scope, ref.digest), ref, signal)
    if (canonical) return canonical
    if (scope.epoch > ASSET_NAMESPACE_EPOCH) {
        return await readNamedBlock(store, legacyEpochNameFor(scope, ref.digest), ref, signal)
    }
    return null
}

export async function uploadAssetReferences(repo, store, scope, refs, context) {
    const blocks = await repo.getContentBlocks(refs.map(ref => ref.digest))
    const scopeKey = assetScopeKey(scope)
    for (const ref of refs) {
        const local = blocks.get(ref.digest)
        if (local?.publishedScopes?.includes(scopeKey)) continue
        // Book binaries are fetched on demand. Metadata edits, compaction, and
        // epoch rotation on a device without local book chunks must neither pull
        // whole books from the cloud nor fail because those chunks are absent.
        if (ref.kind === 'book' && !local) continue
        const current = await tryReadBlock(store, scope, ref, context.signal)
        if (current) {
            await repo.markPublishedBlock(current, scopeKey)
            continue
        }
        if (!local || local.bytes.byteLength !== ref.size) throw new Error('Local synchronization content block is missing')
        const name = nameFor(scope, ref.digest)
        await context.assertHeld()
        const id = await store.reserve('assets', name, context)
        await store.put('assets', name, local.bytes, { id, signal: context.signal })
        if (!await readNamedBlock(store, name, ref, context.signal)) throw new Error('Content block upload is awaiting verification')
        await repo.markPublishedBlock(local, scopeKey)
    }
}

export async function fetchAssetReferences(repo, store, scope, refs, signal) {
    const requested = Array.from(refs)
    const known = await repo.getContentBlocks(requested.map(ref => ref.digest))
    const scopeKey = scope?.endpointGeneration ? assetScopeKey(scope) : null
    const downloaded = []
    const missing = []
    for (const ref of requested) {
        if (known.get(ref.digest)?.size === ref.size) continue
        const block = await tryReadBlock(store, scope, ref, signal)
        if (block) downloaded.push(scopeKey ? { ...block, publishedScopes: [scopeKey] } : block)
        else missing.push(ref)
    }
    await repo.putContentBlocks(downloaded)
    return { downloaded: downloaded.length, missing }
}

export async function readBookAsset(repo, store, scope, manifest, signal) {
    const refs = manifest.chunks.map(reference)
    if (refs.some(ref => ref?.kind !== 'book') || refs.reduce((size, ref) => size + ref.size, 0) !== manifest.size) {
        throw new Error('Invalid synchronization book manifest')
    }
    const { missing } = await fetchAssetReferences(repo, store, scope, refs, signal)
    if (missing.length) return null
    const blocks = await repo.getContentBlocks(refs.map(ref => ref.digest))
    return new Blob(refs.map(ref => blocks.get(ref.digest).bytes), { type: manifest.type })
}
