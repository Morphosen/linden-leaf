import { coverContainsObject, SCHEMA_MAJOR, supportsPackMinor } from './codec.js'
import { parseEntityKey, dominatesPackMap, joinPackMaps, canonicalJson, KernelValidationError } from './kernel.js'
import { assembleInkClosure, INK_SCHEMA_MINOR, unionInkEvents } from './ink.js'

const HOUR = 60 * 60 * 1000
const compareStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function header(pack) { return pack.header }
function sameDomain(one, other) {
    return one.libraryId === other.libraryId && one.lane === other.lane &&
        one.schemaMajor === other.schemaMajor && (one.lane === 'ink' || one.schemaMinor === other.schemaMinor)
}

function supported(pack) {
    const h = header(pack)
    return pack.canCompact !== false && h.schemaMajor === SCHEMA_MAJOR && supportsPackMinor(h.lane, h.schemaMinor)
}

function compactInk(packs, stateMap, inlineEvents = null) {
    const G = new Map()
    const payloads = new Map()
    try {
        for (const pack of packs) {
            unionInkEvents(G, pack.ink?.G)
            unionInkEvents(payloads, pack.ink?.I)
        }
        // Local payloads can fill referenced inline strokes, never prove a promotion.
        if (inlineEvents) unionInkEvents(payloads, inlineEvents)
        unionInkEvents(payloads, G)
        const I = assembleInkClosure(stateMap, G, payloads)
        return I && { G, I }
    } catch (error) {
        if (error instanceof KernelValidationError) return null
        throw error
    }
}

export function progressBook(stateMap) {
    const books = new Set(Array.from(stateMap.keys(), key => parseEntityKey(key).generationId))
    return books.size === 1 ? books.values().next().value : null
}

export function compactionThreshold(streamId, mobile = false) {
    let hash = 0
    for (const c of streamId) hash = (Math.imul(hash, 31) + c.charCodeAt(0)) >>> 0
    return mobile ? 64 + hash % 33 : 16 + hash % 17
}

export function checkpointPlan(packs, _quarantinedStreams = new Set(), { crossBook = false, maxDirectInputs = 64, inlineEvents = null } = {}) {
    const [first] = packs
    if (!first || (Number.isFinite(maxDirectInputs) && packs.length > maxDirectInputs) ||
        packs.some(p => !supported(p) || !sameDomain(header(first), header(p)) || !p.sha256)) return null
    const hotBook = header(first).lane === 'hot' ? progressBook(first.stateMap) : null
    if (header(first).lane === 'hot' && !crossBook &&
        (!hotBook || packs.some(p => progressBook(p.stateMap) !== hotBook))) return null
    const merged = joinPackMaps(packs.map(p => p.stateMap), { quarantineOnEquivocation: true })
    if (merged.equivocations.length > 0) return null
    const ink = packs.some(p => header(p).lane === 'ink' && header(p).schemaMinor === INK_SCHEMA_MINOR)
        ? compactInk(packs, merged.stateMap, inlineEvents) : undefined
    if (ink === null) return null
    const exactMap = new Map()
    const blobs = new Map()
    for (const pack of packs) {
        const h = header(pack)
        const entry = [h.streamId, h.lane, h.pubSeq, pack.sha256]
        exactMap.set(`${entry[0]}\u0000${entry[1]}\u0000${entry[2]}\u0000${entry[3]}`, entry)
        for (const blob of h.blobs || []) {
            if (blobs.has(blob.digest) && blobs.get(blob.digest).size !== blob.size) return null
            blobs.set(blob.digest, blob)
        }
    }
    const exact = Array.from(exactMap.values()).sort((a, b) =>
        compareStr(a[0], b[0]) || compareStr(a[1], b[1]) || (a[2] - b[2]) || compareStr(a[3], b[3])
    )
    return {
        height: 1 + Math.max(...packs.map(p => header(p).height)),
        cover: { mode: 'exact', exact },
        stateMap: merged.stateMap,
        blobs: Array.from(blobs.values()),
        ...(ink && { schemaMinor: INK_SCHEMA_MINOR, ink })
    }
}

export function isDeletionWitness(witness, candidate, quarantinedStreams = new Set()) {
    const w = header(witness)
    const x = header(candidate)
    if (!supported(witness) || !supported(candidate) || !sameDomain(w, x) || w.height <= x.height) return false
    if (w.schemaMinor < x.schemaMinor) return false
    if (!coverContainsObject(w.cover, { ...x, sha256: candidate.sha256 }, quarantinedStreams)) return false
    try {
        if (w.lane === 'ink' && w.schemaMinor === INK_SCHEMA_MINOR) {
            if (!witness.ink || !compactInk([witness], witness.stateMap) || !compactInk([witness, candidate], witness.stateMap)) return false
            for (const [key, event] of candidate.ink?.G || []) {
                const kept = witness.ink.G.get(key)
                if (!kept || canonicalJson(kept) !== canonicalJson(event)) return false
            }
        }
        return dominatesPackMap(witness.stateMap, candidate.stateMap)
    } catch (error) {
        if (error.name === 'EquivocationError') return false
        throw error
    }
}

export function deletionGrace(objectCount) {
    return objectCount > 100 ? HOUR / 2 : 24 * HOUR
}

export function chooseCompactionBatch(refs, threshold, { hot = false, now = Date.now(), applied = [], maxDirectInputs = 64 } = {}) {
    const observed = new Map(applied.map(row => [row.fileName, row.appliedAt]))
    const tiers = [[], [], [], []]
    for (const ref of refs) {
        const size = ref.size || 0
        const tier = size <= 64 * 1024 ? 0 : size <= 512 * 1024 ? 1 : size <= 2 * 1024 * 1024 ? 2 : 3
        const observedAt = Math.max(ref.modifiedAt || 0, observed.get(ref.name) || 0)
        if (tier > 0 && ref.height > 0 && (observedAt === 0 || now - observedAt < HOUR / 2)) continue
        tiers[tier].push(ref)
    }
    for (const [tier, candidates] of tiers.entries()) {
        if (candidates.length < threshold) continue
        const ordered = candidates.slice().sort((a, b) =>
            ((a.height || 0) - (b.height || 0)) || String(a.name || '').localeCompare(String(b.name || ''))
        )
        const limit = Math.min(maxDirectInputs, hot ? Math.max(24, threshold) : threshold)
        const batch = ordered.slice(0, limit)
        const knownBytes = batch.reduce((sum, ref) => sum + (ref.size || 0), 0)
        // Object count matters for small packs. Large packs must also save
        // enough actual compressed bytes to amortize a rewrite.
        const maxCompressedBytes = knownBytes > 0
            ? Math.floor(knownBytes * [1, 0.85, 0.75, 0.65][tier] + (tier === 0 ? 256 * (batch.length - 1) : 0))
            : Infinity
        return { batch, maxCompressedBytes }
    }
    return null
}

export function planAdaptiveCheckpoint(packs, quarantinedStreams = new Set(), {
    crossBook = false,
    exactPackNames = null,
    inlineEvents = null,
    maxUncompressedBytes = 16 * 1024 * 1024,
    maxCompressedBytes = 8 * 1024 * 1024,
    minPacks = 2
} = {}) {
    if (!Array.isArray(packs) || packs.length < minPacks) return null
    const estRaw = p => Number(p?.rawByteLength) ||
        (Number(p?.compressedByteLength || p?.bytes?.byteLength || p?.ref?.size || 0) * 2) ||
        ((p?.stateMap?.size || 1) * 256)
    const estComp = p => Number(p?.compressedByteLength || p?.bytes?.byteLength || p?.ref?.size || 0)
    const rawBudget = Math.floor(maxUncompressedBytes * 0.85)
    const compBudget = Math.floor(maxCompressedBytes * 0.9)

    const sorted = packs
        .filter(p => supported(p))
        .slice()
        .sort((a, b) =>
            (estRaw(a) - estRaw(b)) ||
            (estComp(a) - estComp(b)) ||
            ((header(a).height || 0) - (header(b).height || 0)) ||
            String(a.fileName || '').localeCompare(String(b.fileName || ''))
        )

    const chosen = []
    let rawSum = 0
    let compSum = 0
    for (const pack of sorted) {
        const r = estRaw(pack)
        const c = estComp(pack)
        if (r > rawBudget || c > compBudget) continue
        if (chosen.length >= minPacks && (rawSum + r > rawBudget || compSum + c > compBudget)) break
        if (rawSum + r > rawBudget || compSum + c > compBudget) continue
        chosen.push(pack)
        rawSum += r
        compSum += c
    }
    if (chosen.length < minPacks) return null
    const plan = checkpointPlan(chosen, quarantinedStreams, { crossBook, exactPackNames, inlineEvents })
    if (!plan) return null
    return { plan, packs: chosen, skippedCount: packs.length - chosen.length }
}
