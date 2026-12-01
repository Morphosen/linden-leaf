import { coverContainsObject, mergeCovers, normalizeSlotsToIntervals, SCHEMA_MAJOR, supportsPackMinor } from './codec.js'
import { parseEntityKey, dominatesPackMap, joinPackMaps, canonicalJson, KernelValidationError } from './kernel.js'
import { assembleInkClosure, INK_SCHEMA_MINOR, unionInkEvents } from './ink.js'

const HOUR = 60 * 60 * 1000

function header(pack) { return pack.header }
function sameDomain(one, other) {
    return one.libraryId === other.libraryId && one.epoch === other.epoch && one.lane === other.lane &&
        one.schemaMajor === other.schemaMajor && (one.lane === 'ink' || one.schemaMinor === other.schemaMinor)
}

function supported(pack) {
    const h = header(pack)
    return pack.canCompact !== false && h.schemaMajor === SCHEMA_MAJOR && supportsPackMinor(h.lane, h.schemaMinor)
}

function compactInk(packs, stateMap) {
    const G = new Map()
    const payloads = new Map()
    try {
        for (const pack of packs) {
            unionInkEvents(G, pack.ink?.G)
            unionInkEvents(payloads, pack.ink?.I)
        }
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

export function checkpointPlan(packs, quarantinedStreams = new Set(), { crossBook = false } = {}) {
    const [first] = packs
    if (!first || packs.some(p => !supported(p) || !sameDomain(header(first), header(p)))) return null
    const hotBook = header(first).lane === 'hot' ? progressBook(first.stateMap) : null
    if (header(first).lane === 'hot' && !crossBook &&
        (!hotBook || packs.some(p => progressBook(p.stateMap) !== hotBook))) return null
    const merged = joinPackMaps(packs.map(p => p.stateMap), { quarantineOnEquivocation: true })
    if (merged.equivocations.length > 0) return null
    const ink = packs.some(p => header(p).lane === 'ink' && header(p).schemaMinor === INK_SCHEMA_MINOR)
        ? compactInk(packs, merged.stateMap) : undefined
    if (ink === null) return null
    const intervals = []
    const exact = []
    const blobs = new Map()
    for (const pack of packs) {
        const h = header(pack)
        const slot = [h.streamId, h.lane, h.pubSeq]
        if (quarantinedStreams.has(h.streamId)) exact.push([...slot, pack.sha256])
        else intervals.push(slot)
        for (const blob of h.blobs || []) {
            if (blobs.has(blob.digest) && blobs.get(blob.digest).size !== blob.size) return null
            blobs.set(blob.digest, blob)
        }
    }
    const cover = mergeCovers([
        ...packs.map(p => header(p).cover),
        { mode: 'intervals', intervals: normalizeSlotsToIntervals(intervals), exact }
    ], { quarantinedStreams })
    return {
        height: 1 + Math.max(...packs.map(p => header(p).height)), cover,
        stateMap: merged.stateMap, blobs: Array.from(blobs.values()),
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

export function chooseCompactionBatch(refs, threshold, { hot = false, now = Date.now(), applied = [] } = {}) {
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
        const batch = candidates.slice(0, hot ? Math.max(64, threshold) : threshold)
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
