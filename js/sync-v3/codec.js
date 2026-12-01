// js/sync-v3/codec.js
// Pure EP-SCK+ Pack & Cover Interval codec with wire integrity and bounded decompression.
// Uses standard Web Streams (CompressionStream/DecompressionStream) and Web Crypto SHA-256.

import {
    KernelValidationError,
    assertSafeObjectKeys,
    canonicalEntityKey,
    canonicalJson,
    makeEntityState,
    parseEntityKey,
    safeJsonParse,
    validateEntityState
} from './kernel.js'
import { checkedInkEvents, INK_SCHEMA_MINOR, needInkEvents, unionInkEvents } from './ink.js'

export const PACK_MAGIC = 'LL3'
export const SCHEMA_MAJOR = 1
export const SCHEMA_MINOR = 0
export const VALID_LANES = Object.freeze(['hot', 'main', 'trans', 'ink'])

export const DEFAULT_PACK_LIMITS = Object.freeze({
    maxCompressedBytes: 8 * 1024 * 1024,
    maxUncompressedBytes: 16 * 1024 * 1024,
    maxRecords: 200000,
    maxCoverStreams: 8192,
    maxCoverIntervalsPerStream: 4096,
    maxCoverExactEntries: 65536
})

const SAFE_ASCII_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const HEX128_OR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const PACK_FILENAME_RE = /^ll3-([a-z0-9][a-z0-9_-]{0,63})-e(\d+)-(hot|main|trans|ink)-h(\d+)-([a-z0-9][a-z0-9_-]{0,63})-s(\d+)-([0-9a-f]{64})\.pack$/
const BLOB_FILENAME_RE = /^ll3-([a-z0-9][a-z0-9_-]{0,63})-e(\d+)-assets-([0-9a-f]{64})-([a-z0-9][a-z0-9_-]{0,31})\.blob$/

export class PackCodecError extends Error {
    constructor(message, code = 'PACK_CODEC_ERROR', details = {}) {
        super(message)
        this.name = 'PackCodecError'
        this.code = code
        this.details = details
    }
}

export async function sha256Hex(bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
    if (!globalThis.crypto?.subtle?.digest) {
        throw new PackCodecError('crypto.subtle.digest is unavailable for SHA-256 verification', 'CRYPTO_UNAVAILABLE')
    }
    const digestBuf = await globalThis.crypto.subtle.digest('SHA-256', u8)
    const out = new Uint8Array(digestBuf)
    let hex = ''
    for (let i = 0; i < out.length; i++) {
        hex += out[i].toString(16).padStart(2, '0')
    }
    return hex
}

export async function gzipCompressBytes(rawBytes) {
    const u8 = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes || [])
    if (typeof CompressionStream === 'undefined') {
        throw new PackCodecError('CompressionStream("gzip") is unavailable', 'GZIP_UNAVAILABLE')
    }
    const stream = new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
}

export async function gzipDecompressBounded(compressedBytes, maxUncompressedBytes = DEFAULT_PACK_LIMITS.maxUncompressedBytes) {
    const u8 = compressedBytes instanceof Uint8Array ? compressedBytes : new Uint8Array(compressedBytes || [])
    if (u8.length < 2 || u8[0] !== 0x1f || u8[1] !== 0x8b) {
        throw new PackCodecError('Invalid gzip magic header', 'CORRUPT_GZIP')
    }
    if (typeof DecompressionStream === 'undefined') {
        throw new PackCodecError('DecompressionStream("gzip") is unavailable', 'GZIP_UNAVAILABLE')
    }
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))
    const reader = stream.getReader()
    const chunks = []
    let total = 0
    try {
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            if (!value || value.byteLength === 0) continue
            total += value.byteLength
            if (total > maxUncompressedBytes) {
                try { await reader.cancel('Uncompressed byte limit exceeded') } catch (_) {}
                throw new PackCodecError(
                    `Decompressed payload exceeded limit (${total} > ${maxUncompressedBytes})`,
                    'DECOMPRESSION_LIMIT_EXCEEDED',
                    { total, maxUncompressedBytes }
                )
            }
            chunks.push(value)
        }
    } catch (err) {
        if (err instanceof PackCodecError) throw err
        throw new PackCodecError(`Corrupt gzip stream: ${err?.message || err}`, 'CORRUPT_GZIP')
    }
    const out = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) {
        out.set(c, offset)
        offset += c.byteLength
    }
    return out
}

function comparePairStr(a, b) {
    return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Convert [[streamId, lane, pubSeq], ...] into canonical sorted non-overlapping intervals:
 * [[streamId, lane, [[start, end], ...]], ...]
 */
export function normalizeSlotsToIntervals(slots = []) {
    const byStreamLane = new Map()
    for (const slot of slots) {
        if (!Array.isArray(slot) || slot.length !== 3) {
            throw new PackCodecError('Invalid cover slot tuple', 'INVALID_COVER')
        }
        const [streamId, lane, seq] = slot
        if (typeof streamId !== 'string' || !HEX128_OR_ID_RE.test(streamId)) {
            throw new PackCodecError(`Invalid streamId in cover slot: ${streamId}`, 'INVALID_COVER')
        }
        if (!VALID_LANES.includes(lane)) {
            throw new PackCodecError(`Invalid lane in cover slot: ${lane}`, 'INVALID_COVER')
        }
        if (!Number.isSafeInteger(seq) || seq <= 0) {
            throw new PackCodecError(`Invalid pubSeq in cover slot: ${seq}`, 'INVALID_COVER')
        }
        const k = `${streamId}\u0000${lane}`
        if (!byStreamLane.has(k)) byStreamLane.set(k, { streamId, lane, seqs: new Set() })
        byStreamLane.get(k).seqs.add(seq)
    }

    const groups = Array.from(byStreamLane.values()).sort((a, b) =>
        comparePairStr(a.streamId, b.streamId) || comparePairStr(a.lane, b.lane)
    )

    return groups.map(g => {
        const sortedSeqs = Array.from(g.seqs).sort((x, y) => x - y)
        const runs = []
        for (const n of sortedSeqs) {
            if (runs.length > 0 && n === runs[runs.length - 1][1] + 1) {
                runs[runs.length - 1][1] = n
            } else {
                runs.push([n, n])
            }
        }
        return [g.streamId, g.lane, runs]
    })
}

export function validateIntervalsCover(intervals, limits = DEFAULT_PACK_LIMITS) {
    if (!Array.isArray(intervals)) {
        throw new PackCodecError('Cover intervals must be an array', 'INVALID_COVER')
    }
    if (intervals.length > limits.maxCoverStreams) {
        throw new PackCodecError('Cover stream count exceeds budget', 'INVALID_COVER')
    }
    let prevKey = null
    for (const entry of intervals) {
        if (!Array.isArray(entry) || entry.length !== 3) {
            throw new PackCodecError('Invalid interval entry shape', 'INVALID_COVER')
        }
        const [streamId, lane, runs] = entry
        if (typeof streamId !== 'string' || !HEX128_OR_ID_RE.test(streamId)) {
            throw new PackCodecError(`Invalid streamId in cover: ${streamId}`, 'INVALID_COVER')
        }
        if (!VALID_LANES.includes(lane)) {
            throw new PackCodecError(`Invalid lane in cover: ${lane}`, 'INVALID_COVER')
        }
        const curKey = `${streamId}\u0000${lane}`
        if (prevKey !== null && comparePairStr(prevKey, curKey) >= 0) {
            throw new PackCodecError('Cover stream/lane entries must be strictly sorted and unique', 'INVALID_COVER')
        }
        prevKey = curKey
        if (!Array.isArray(runs) || runs.length === 0 || runs.length > limits.maxCoverIntervalsPerStream) {
            throw new PackCodecError('Invalid runs list in cover', 'INVALID_COVER')
        }
        let prevEnd = 0
        for (const run of runs) {
            if (!Array.isArray(run) || run.length !== 2) {
                throw new PackCodecError('Invalid interval range [start, end]', 'INVALID_COVER')
            }
            const [start, end] = run
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start) {
                throw new PackCodecError(`Invalid range bounds [${start}, ${end}]`, 'INVALID_COVER')
            }
            if (prevEnd > 0 && start <= prevEnd + 1) {
                throw new PackCodecError(`Overlapping or unmerged intervals [${start}, ${end}] after ${prevEnd}`, 'INVALID_COVER')
            }
            prevEnd = end
        }
    }
    return intervals
}

export function mergeIntervalsCovers(coverList = []) {
    const byStreamLane = new Map()
    for (const cover of coverList) {
        if (!Array.isArray(cover)) continue
        validateIntervalsCover(cover)
        for (const [streamId, lane, runs] of cover) {
            const k = `${streamId}\u0000${lane}`
            if (!byStreamLane.has(k)) byStreamLane.set(k, { streamId, lane, rawRuns: [] })
            const target = byStreamLane.get(k).rawRuns
            for (const [s, e] of runs) target.push([s, e])
        }
    }

    const groups = Array.from(byStreamLane.values()).sort((a, b) =>
        comparePairStr(a.streamId, b.streamId) || comparePairStr(a.lane, b.lane)
    )
    return groups.map(g => {
        const sorted = g.rawRuns.sort((a, b) => a[0] - b[0] || a[1] - b[1])
        const merged = []
        for (const [s, e] of sorted) {
            if (merged.length > 0 && s <= merged[merged.length - 1][1] + 1) {
                merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e)
            } else {
                merged.push([s, e])
            }
        }
        return [g.streamId, g.lane, merged]
    })
}

export function intervalsCoverContainsSlot(intervals, streamId, lane, seq) {
    if (!Array.isArray(intervals) || !Number.isSafeInteger(seq) || seq <= 0) return false
    for (const [sId, sLane, runs] of intervals) {
        if (sId !== streamId || sLane !== lane) continue
        let lo = 0
        let hi = runs.length - 1
        while (lo <= hi) {
            const mid = (lo + hi) >> 1
            const [start, end] = runs[mid]
            if (seq < start) hi = mid - 1
            else if (seq > end) lo = mid + 1
            else return true
        }
        return false
    }
    return false
}

export function expandIntervalsCoverBounded(intervals, maxExpand = 250000) {
    validateIntervalsCover(intervals)
    const out = []
    for (const [streamId, lane, runs] of intervals) {
        for (const [start, end] of runs) {
            const span = end - start + 1
            if (out.length + span > maxExpand) {
                throw new PackCodecError('Cover interval expansion exceeds safe bound', 'COVER_EXPAND_LIMIT')
            }
            for (let n = start; n <= end; n++) {
                out.push([streamId, lane, n])
            }
        }
    }
    return out
}

/** @typedef {{mode: 'intervals', intervals: any[][], exact?: any[][]} | {mode: 'exact', exact: any[][]}} PackCover */

/** @returns {PackCover} */
export function validateCoverObject(cover, limits = DEFAULT_PACK_LIMITS) {
    if (!cover || typeof cover !== 'object') {
        throw new PackCodecError('Cover must be an object', 'INVALID_COVER')
    }
    const mode = cover.mode || 'intervals'
    if (mode === 'intervals') {
        const intervals = validateIntervalsCover(cover.intervals || [], limits)
        const exact = Array.isArray(cover.exact) ? validateExactEntries(cover.exact, limits) : []
        return { mode: 'intervals', intervals, ...(exact.length > 0 ? { exact } : {}) }
    }
    if (mode === 'exact') {
        const exact = validateExactEntries(cover.exact || [], limits)
        return { mode: 'exact', exact }
    }
    throw new PackCodecError(`Unsupported cover mode: ${mode}`, 'INVALID_COVER')
}

function validateExactEntries(exact, limits = DEFAULT_PACK_LIMITS) {
    if (!Array.isArray(exact) || exact.length > limits.maxCoverExactEntries) {
        throw new PackCodecError('Invalid exact cover entries', 'INVALID_COVER')
    }
    for (const row of exact) {
        if (!Array.isArray(row) || row.length !== 4) {
            throw new PackCodecError('Exact cover row must be [streamId, lane, pubSeq, sha256]', 'INVALID_COVER')
        }
        const [streamId, lane, seq, digest] = row
        if (typeof streamId !== 'string' || !HEX128_OR_ID_RE.test(streamId)) {
            throw new PackCodecError(`Invalid streamId in exact cover: ${streamId}`, 'INVALID_COVER')
        }
        if (!VALID_LANES.includes(lane)) {
            throw new PackCodecError(`Invalid lane in exact cover: ${lane}`, 'INVALID_COVER')
        }
        if (!Number.isSafeInteger(seq) || seq <= 0) {
            throw new PackCodecError(`Invalid seq in exact cover: ${seq}`, 'INVALID_COVER')
        }
        if (typeof digest !== 'string' || !SHA256_HEX_RE.test(digest)) {
            throw new PackCodecError('Invalid SHA-256 digest in exact cover', 'INVALID_COVER')
        }
    }
    return exact
}

/** @returns {PackCover} */
export function mergeCovers(covers = [], options = {}) {
    const quarantinedStreams = options.quarantinedStreams instanceof Set ? options.quarantinedStreams : new Set()
    const intervalCovers = []
    const exactMap = new Map()
    let hasExactFallback = false

    for (const raw of covers) {
        if (!raw) continue
        const c = validateCoverObject(raw)
        if (c.mode === 'exact') {
            hasExactFallback = true
            for (const row of c.exact) {
                exactMap.set(`${row[0]}\u0000${row[1]}\u0000${row[2]}\u0000${row[3]}`, row)
            }
        } else {
            const safeIntervals = []
            for (const [sId, lane, runs] of c.intervals) {
                if (!quarantinedStreams.has(sId)) {
                    safeIntervals.push([sId, lane, runs])
                } else {
                    hasExactFallback = true
                }
            }
            if (safeIntervals.length > 0) intervalCovers.push(safeIntervals)
            if (Array.isArray(c.exact)) {
                for (const row of c.exact) {
                    exactMap.set(`${row[0]}\u0000${row[1]}\u0000${row[2]}\u0000${row[3]}`, row)
                }
            }
        }
    }

    const extraExact = Array.isArray(options.extraExact) ? options.extraExact : []
    for (const row of extraExact) {
        exactMap.set(`${row[0]}\u0000${row[1]}\u0000${row[2]}\u0000${row[3]}`, row)
    }

    const extraSlots = Array.isArray(options.extraSlots)
        ? options.extraSlots.filter(s => !quarantinedStreams.has(s[0]))
        : []
    if (extraSlots.length > 0) {
        intervalCovers.push(normalizeSlotsToIntervals(extraSlots))
    }

    const mergedIntervals = mergeIntervalsCovers(intervalCovers)
    const exactList = Array.from(exactMap.values()).sort((a, b) =>
        comparePairStr(a[0], b[0]) || comparePairStr(a[1], b[1]) || (a[2] - b[2]) || comparePairStr(a[3], b[3])
    )
    if (hasExactFallback && mergedIntervals.length === 0) {
        return { mode: 'exact', exact: exactList }
    }
    return exactList.length > 0
        ? { mode: 'intervals', intervals: mergedIntervals, exact: exactList }
        : { mode: 'intervals', intervals: mergedIntervals }
}

export function coverContainsObject(cover, obj, quarantinedStreams = new Set()) {
    if (!cover || !obj) return false
    const c = validateCoverObject(cover)
    if (c.exact) {
        for (const [sId, lane, seq, digest] of c.exact) {
            if (sId === obj.streamId && lane === obj.lane && seq === obj.pubSeq && digest === obj.sha256) {
                return true
            }
        }
    }
    if (c.mode === 'intervals' && !quarantinedStreams.has(obj.streamId)) {
        return intervalsCoverContainsSlot(c.intervals, obj.streamId, obj.lane, obj.pubSeq)
    }
    return false
}

export function encodePackState(stateMap, codec = 'runs') {
    const entries = stateMap instanceof Map
        ? Array.from(stateMap.entries())
        : Object.entries(stateMap || {})
    const normalized = entries.map(([rawKey, state]) => {
        const parsed = parseEntityKey(rawKey)
        validateEntityState(state)
        return [parsed.key, parsed.tuple, state]
    }).sort((a, b) => comparePairStr(a[0], b[0]))

    if (codec === 'verbose') {
        return {
            schema: 1,
            records: normalized.map(([, tuple, state]) => ({
                key: tuple,
                V: Object.fromEntries(state.V),
                P: state.P.map(([actor, seq, field, valueCanon]) => ({
                    actor,
                    seq,
                    field,
                    value: safeJsonParse(valueCanon)
                }))
            }))
        }
    }

    if (codec !== 'runs' && codec !== 'rows') {
        throw new PackCodecError(`Unsupported pack state codec: ${codec}`, 'INVALID_CODEC')
    }

    const actorSet = new Set()
    const fieldSet = new Set()
    for (const [, , state] of normalized) {
        for (const [actor] of state.V) actorSet.add(actor)
        for (const [, , field] of state.P) fieldSet.add(field)
    }
    const actors = Array.from(actorSet).sort(comparePairStr)
    const fields = Array.from(fieldSet).sort(comparePairStr)
    const actorIdx = new Map(actors.map((a, i) => [a, i]))
    const fieldIdx = new Map(fields.map((f, i) => [f, i]))

    const records = normalized.map(([, tuple, state]) => {
        const vPairs = state.V.map(([actor, seq]) => [actorIdx.get(actor), seq])
        let pEncoded
        if (codec === 'rows') {
            pEncoded = state.P.map(([actor, seq, field, valueCanon]) => [
                actorIdx.get(actor),
                seq,
                fieldIdx.get(field),
                safeJsonParse(valueCanon)
            ])
        } else {
            pEncoded = []
            for (const [actor, seq, field, valueCanon] of state.P) {
                const ai = actorIdx.get(actor)
                const fi = fieldIdx.get(field)
                const val = safeJsonParse(valueCanon)
                const last = pEncoded[pEncoded.length - 1]
                if (last && last[0] === ai && last[1] + last[2].length === seq) {
                    last[2].push([fi, val])
                } else {
                    pEncoded.push([ai, seq, [[fi, val]]])
                }
            }
        }
        return [tuple, vPairs, pEncoded]
    })

    return { schema: 2, codec, actors, fields, records }
}

export function decodePackState(doc, limits = DEFAULT_PACK_LIMITS) {
    if (!doc || typeof doc !== 'object') {
        throw new PackCodecError('Pack state must be an object', 'INVALID_STATE')
    }
    assertSafeObjectKeys(doc)
    const out = new Map()

    if (doc.schema === 1) {
        if (!Array.isArray(doc.records) || doc.records.length > limits.maxRecords) {
            throw new PackCodecError('Invalid or oversized schema=1 records array', 'INVALID_STATE')
        }
        for (const rec of doc.records) {
            if (!rec || typeof rec !== 'object') throw new PackCodecError('Invalid record', 'INVALID_STATE')
            const key = canonicalEntityKey(rec.key)
            if (out.has(key)) throw new PackCodecError(`Duplicate entity key in pack: ${key}`, 'DUPLICATE_KEY')
            const vEntries = Object.entries(rec.V || {})
            const pEntries = (rec.P || []).map(p => [p.actor, p.seq, p.field, canonicalJson(p.value)])
            out.set(key, makeEntityState(vEntries, pEntries))
        }
        return out
    }

    if (doc.schema !== 2) {
        throw new PackCodecError(`Unsupported pack state schema: ${doc.schema}`, 'UNSUPPORTED_SCHEMA')
    }
    const { codec, actors, fields, records } = doc
    if (!Array.isArray(actors) || !Array.isArray(fields) || !Array.isArray(records)) {
        throw new PackCodecError('Malformed schema=2 pack state', 'INVALID_STATE')
    }
    if (records.length > limits.maxRecords) {
        throw new PackCodecError('Record count exceeds limit', 'LIMIT_EXCEEDED')
    }
    if (new Set(actors).size !== actors.length || new Set(fields).size !== fields.length) {
        throw new PackCodecError('Duplicate actors or fields dictionary entry', 'INVALID_STATE')
    }

    for (const rec of records) {
        if (!Array.isArray(rec) || rec.length !== 3) {
            throw new PackCodecError('Invalid schema=2 record tuple', 'INVALID_STATE')
        }
        const [rawTuple, vPairs, pEncoded] = rec
        const key = canonicalEntityKey(rawTuple)
        if (out.has(key)) {
            throw new PackCodecError(`Duplicate entity key in pack: ${key}`, 'DUPLICATE_KEY')
        }
        if (!Array.isArray(vPairs) || !Array.isArray(pEncoded)) {
            throw new PackCodecError('Invalid V/P arrays in schema=2 record', 'INVALID_STATE')
        }
        const vEntries = vPairs.map(pair => {
            if (!Array.isArray(pair) || pair.length !== 2) throw new PackCodecError('Invalid V pair', 'INVALID_STATE')
            const [ai, seq] = pair
            if (!Number.isSafeInteger(ai) || ai < 0 || ai >= actors.length) {
                throw new PackCodecError(`Actor index out of range: ${ai}`, 'INVALID_STATE')
            }
            return [actors[ai], seq]
        })

        const pEntries = []
        if (codec === 'rows') {
            for (const row of pEncoded) {
                if (!Array.isArray(row) || row.length !== 4) throw new PackCodecError('Invalid row entry', 'INVALID_STATE')
                const [ai, seq, fi, val] = row
                if (!Number.isSafeInteger(ai) || ai < 0 || ai >= actors.length ||
                    !Number.isSafeInteger(fi) || fi < 0 || fi >= fields.length) {
                    throw new PackCodecError('Dictionary index out of range', 'INVALID_STATE')
                }
                pEntries.push([actors[ai], seq, fields[fi], canonicalJson(val)])
            }
        } else if (codec === 'runs') {
            for (const runEntry of pEncoded) {
                if (!Array.isArray(runEntry) || runEntry.length !== 3) throw new PackCodecError('Invalid run entry', 'INVALID_STATE')
                const [ai, startSeq, items] = runEntry
                if (!Number.isSafeInteger(ai) || ai < 0 || ai >= actors.length ||
                    !Number.isSafeInteger(startSeq) || startSeq <= 0 || !Array.isArray(items)) {
                    throw new PackCodecError('Invalid run header', 'INVALID_STATE')
                }
                for (let i = 0; i < items.length; i++) {
                    const item = items[i]
                    if (!Array.isArray(item) || item.length !== 2) throw new PackCodecError('Invalid run item', 'INVALID_STATE')
                    const [fi, val] = item
                    if (!Number.isSafeInteger(fi) || fi < 0 || fi >= fields.length) {
                        throw new PackCodecError('Field dictionary index out of range', 'INVALID_STATE')
                    }
                    pEntries.push([actors[ai], startSeq + i, fields[fi], canonicalJson(val)])
                }
            }
        } else {
            throw new PackCodecError(`Unsupported codec: ${codec}`, 'UNSUPPORTED_CODEC')
        }

        out.set(key, makeEntityState(vEntries, pEntries))
    }

    return out
}

export function buildPackObjectName({ libraryId, epoch, lane, height, streamId, pubSeq, digest }) {
    if (!SAFE_ASCII_ID_RE.test(libraryId || '')) {
        throw new PackCodecError(`Invalid libraryId for object name: ${libraryId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(epoch) || epoch <= 0) {
        throw new PackCodecError(`Invalid epoch: ${epoch}`, 'INVALID_HEADER')
    }
    if (!VALID_LANES.includes(lane)) {
        throw new PackCodecError(`Invalid lane: ${lane}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(height) || height < 0) {
        throw new PackCodecError(`Invalid height: ${height}`, 'INVALID_HEADER')
    }
    if (!HEX128_OR_ID_RE.test(streamId || '')) {
        throw new PackCodecError(`Invalid streamId: ${streamId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(pubSeq) || pubSeq <= 0) {
        throw new PackCodecError(`Invalid pubSeq: ${pubSeq}`, 'INVALID_HEADER')
    }
    if (!SHA256_HEX_RE.test(digest || '')) {
        throw new PackCodecError(`Invalid SHA-256 digest: ${digest}`, 'INVALID_HEADER')
    }
    return `ll3-${libraryId}-e${epoch}-${lane}-h${height}-${streamId}-s${pubSeq}-${digest}.pack`
}

export function parsePackObjectName(fileName) {
    const base = String(fileName || '').split('/').pop() || ''
    const m = PACK_FILENAME_RE.exec(base)
    if (!m) return null
    const epoch = Number(m[2])
    const height = Number(m[4])
    const pubSeq = Number(m[6])
    if (!Number.isSafeInteger(epoch) || epoch <= 0 || !Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(pubSeq) || pubSeq <= 0) {
        return null
    }
    return {
        fileName: base,
        libraryId: m[1],
        epoch,
        lane: m[3],
        height,
        streamId: m[5],
        pubSeq,
        sha256: m[7]
    }
}

export function buildBlobObjectName({ libraryId, epoch, digest, unique }) {
    if (!SAFE_ASCII_ID_RE.test(libraryId || '')) {
        throw new PackCodecError(`Invalid libraryId for blob name: ${libraryId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(epoch) || epoch <= 0) {
        throw new PackCodecError(`Invalid epoch for blob: ${epoch}`, 'INVALID_HEADER')
    }
    if (!SHA256_HEX_RE.test(digest || '')) {
        throw new PackCodecError(`Invalid digest for blob: ${digest}`, 'INVALID_HEADER')
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(unique || '')) {
        throw new PackCodecError(`Invalid unique suffix for blob: ${unique}`, 'INVALID_HEADER')
    }
    return `ll3-${libraryId}-e${epoch}-assets-${digest}-${unique}.blob`
}

export function parseBlobObjectName(fileName) {
    const base = String(fileName || '').split('/').pop() || ''
    const m = BLOB_FILENAME_RE.exec(base)
    if (!m) return null
    const epoch = Number(m[2])
    if (!Number.isSafeInteger(epoch) || epoch <= 0) return null
    return {
        fileName: base,
        libraryId: m[1],
        epoch,
        sha256: m[3],
        unique: m[4]
    }
}

const KNOWN_ENVELOPE_KEYS = new Set([
    'magic', 'schemaMajor', 'schemaMinor', 'libraryId', 'epoch',
    'lane', 'streamId', 'pubSeq', 'height', 'cover', 'blobs', 'state'
])

export function supportsPackMinor(lane, minor) {
    return minor === SCHEMA_MINOR || lane === 'ink' && minor === INK_SCHEMA_MINOR
}

function decodeInkEnvelope(wire, lane, schemaMinor, stateMap, limit = DEFAULT_PACK_LIMITS.maxRecords) {
    const needed = lane === 'ink' ? needInkEvents(stateMap, limit) : new Map()
    if (lane !== 'ink' || schemaMinor < INK_SCHEMA_MINOR) {
        if (wire !== undefined || needed.size > 0) throw new PackCodecError('Unexpected ink event data for pack schema', 'INVALID_INK')
        return null
    }
    if (!wire || Object.keys(wire).length !== 2) throw new PackCodecError('Missing ink event data', 'INVALID_INK')
    const G = checkedInkEvents(wire.G, limit)
    const I = checkedInkEvents(wire.I, limit - G.size)
    for (const [key, event] of I) {
        if (!needed.get(event.pageKey)?.has(key)) throw new PackCodecError('Unreferenced inline ink event', 'INVALID_INK')
    }
    const payloads = unionInkEvents(new Map(G), I)
    const standalone = [...needed.values()].every(keys => [...keys].every(key => payloads.has(key)))
    return { G, I, standalone }
}

export async function encodePack({
    libraryId,
    epoch,
    lane,
    streamId,
    pubSeq,
    height = 0,
    cover = { mode: 'intervals', intervals: [] },
    blobs = [],
    stateMap,
    codec = 'runs',
    schemaMinor = SCHEMA_MINOR,
    ink = null,
    extraMeta = null
}, options = {}) {
    if (!SAFE_ASCII_ID_RE.test(libraryId || '')) {
        throw new PackCodecError(`Invalid libraryId: ${libraryId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(epoch) || epoch <= 0) {
        throw new PackCodecError(`Invalid epoch: ${epoch}`, 'INVALID_HEADER')
    }
    if (!VALID_LANES.includes(lane)) {
        throw new PackCodecError(`Invalid lane: ${lane}`, 'INVALID_HEADER')
    }
    if (!HEX128_OR_ID_RE.test(streamId || '')) {
        throw new PackCodecError(`Invalid streamId: ${streamId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(pubSeq) || pubSeq <= 0) {
        throw new PackCodecError(`Invalid pubSeq: ${pubSeq}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(height) || height < 0) {
        throw new PackCodecError(`Invalid height: ${height}`, 'INVALID_HEADER')
    }

    const validatedCover = validateCoverObject(cover)
    const cleanBlobs = Array.isArray(blobs) ? blobs.map(b => {
        if (!b || !SHA256_HEX_RE.test(b.digest || '') || !Number.isSafeInteger(b.size) || b.size < 0) {
            throw new PackCodecError('Invalid blob reference in pack', 'INVALID_BLOB_REF')
        }
        return { digest: b.digest, size: b.size, ...(b.kind ? { kind: String(b.kind) } : {}) }
    }) : []

    const envelope = {
        ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
        magic: PACK_MAGIC,
        schemaMajor: SCHEMA_MAJOR,
        schemaMinor: Number.isSafeInteger(schemaMinor) && schemaMinor >= 0 ? schemaMinor : SCHEMA_MINOR,
        libraryId,
        epoch,
        lane,
        streamId,
        pubSeq,
        height,
        cover: validatedCover,
        blobs: cleanBlobs,
        state: encodePackState(stateMap, codec)
    }
    if (ink) {
        const sortedValues = map => [...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, value]) => value)
        envelope.ink = { G: sortedValues(ink.G), I: sortedValues(ink.I) }
    }
    decodeInkEnvelope(envelope.ink, lane, envelope.schemaMinor, stateMap)

    const rawText = canonicalJson(envelope)
    const rawBytes = new TextEncoder().encode(rawText)
    const maxUncompressed = options.maxUncompressedBytes || DEFAULT_PACK_LIMITS.maxUncompressedBytes
    if (rawBytes.byteLength > maxUncompressed) {
        throw new PackCodecError(`Pack uncompressed size ${rawBytes.byteLength} exceeds ${maxUncompressed}`, 'LIMIT_EXCEEDED')
    }

    const native = options.compress !== false && options.nativeCodec ? await options.nativeCodec(rawBytes) : null
    const bytes = native?.bytes || (options.compress === false ? rawBytes : await gzipCompressBytes(rawBytes))
    if (options.compress !== false && bytes.byteLength > DEFAULT_PACK_LIMITS.maxCompressedBytes) {
        throw new PackCodecError('Pack compressed size exceeds limit', 'LIMIT_EXCEEDED')
    }
    const sha256 = native?.sha256 || await sha256Hex(bytes)
    const fileName = buildPackObjectName({ libraryId, epoch, lane, height, streamId, pubSeq, digest: sha256 })

    return {
        bytes,
        sha256,
        fileName,
        rawByteLength: rawBytes.byteLength,
        compressedByteLength: bytes.byteLength,
        header: {
            magic: PACK_MAGIC,
            schemaMajor: SCHEMA_MAJOR,
            schemaMinor: envelope.schemaMinor,
            libraryId,
            epoch,
            lane,
            streamId,
            pubSeq,
            height,
            cover: validatedCover,
            blobs: cleanBlobs
        }
    }
}

export async function decodePack(bytes, options = {}) {
    const limits = { ...DEFAULT_PACK_LIMITS, ...(options.limits || {}) }
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
    if (u8.byteLength === 0 || u8.byteLength > limits.maxCompressedBytes) {
        throw new PackCodecError(
            `Pack compressed size ${u8.byteLength} out of bounds (1..${limits.maxCompressedBytes})`,
            'CORRUPT_SIZE'
        )
    }

    const isGzip = u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b
    const expected = options.expectedSha256 || parsePackObjectName(options.fileNameHint || '')?.sha256
    let native = null
    if (isGzip && expected && options.nativeCodec) {
        try {
            native = await options.nativeCodec(u8, { decompress: true, digest: expected })
        } catch (error) {
            throw new PackCodecError(String(error?.message || error), 'NATIVE_DECODE_FAILED')
        }
    }
    const actualSha256 = native?.sha256 || await sha256Hex(u8)
    if (options.expectedSha256 && options.expectedSha256 !== actualSha256) {
        throw new PackCodecError(
            `Pack SHA-256 mismatch: expected ${options.expectedSha256}, got ${actualSha256}`,
            'DIGEST_MISMATCH',
            { expected: options.expectedSha256, actual: actualSha256 }
        )
    }

    let rawBytes
    if (isGzip) {
        rawBytes = native?.bytes || await gzipDecompressBounded(u8, limits.maxUncompressedBytes)
        if (rawBytes.byteLength > limits.maxUncompressedBytes) throw new PackCodecError('Pack exceeds decoded size limit', 'LIMIT_EXCEEDED')
    } else if (options.allowUncompressed === true) {
        if (u8.byteLength > limits.maxUncompressedBytes) {
            throw new PackCodecError('Uncompressed pack exceeds size limit', 'LIMIT_EXCEEDED')
        }
        rawBytes = u8
    } else {
        throw new PackCodecError('Pack payload is not valid gzip data', 'CORRUPT_GZIP')
    }

    let doc
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes)
        doc = safeJsonParse(text)
    } catch (err) {
        if (err instanceof KernelValidationError) {
            throw new PackCodecError(err.message, 'UNSAFE_OBJECT')
        }
        throw new PackCodecError(`Invalid pack JSON/UTF-8: ${err?.message || err}`, 'CORRUPT_JSON')
    }

    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new PackCodecError('Pack root must be a JSON object', 'INVALID_HEADER')
    }
    if (doc.magic !== PACK_MAGIC) {
        throw new PackCodecError(`Invalid pack magic: ${doc.magic}`, 'INVALID_MAGIC')
    }
    if (!Number.isSafeInteger(doc.schemaMajor) || doc.schemaMajor !== SCHEMA_MAJOR) {
        throw new PackCodecError(`Unsupported schemaMajor: ${doc.schemaMajor}`, 'UNSUPPORTED_MAJOR')
    }
    if (!Number.isSafeInteger(doc.schemaMinor) || doc.schemaMinor < 0) {
        throw new PackCodecError(`Invalid schemaMinor: ${doc.schemaMinor}`, 'INVALID_HEADER')
    }
    if (!SAFE_ASCII_ID_RE.test(doc.libraryId || '')) {
        throw new PackCodecError(`Invalid libraryId: ${doc.libraryId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(doc.epoch) || doc.epoch <= 0) {
        throw new PackCodecError(`Invalid epoch: ${doc.epoch}`, 'INVALID_HEADER')
    }
    if (!VALID_LANES.includes(doc.lane)) {
        throw new PackCodecError(`Unknown or invalid lane: ${doc.lane}`, 'UNKNOWN_LANE')
    }
    if (!HEX128_OR_ID_RE.test(doc.streamId || '')) {
        throw new PackCodecError(`Invalid streamId: ${doc.streamId}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(doc.pubSeq) || doc.pubSeq <= 0) {
        throw new PackCodecError(`Invalid pubSeq: ${doc.pubSeq}`, 'INVALID_HEADER')
    }
    if (!Number.isSafeInteger(doc.height) || doc.height < 0) {
        throw new PackCodecError(`Invalid height: ${doc.height}`, 'INVALID_HEADER')
    }

    if (options.expectedLibraryId && doc.libraryId !== options.expectedLibraryId) {
        throw new PackCodecError('Pack libraryId mismatch', 'LIBRARY_MISMATCH')
    }
    if (options.expectedEpoch != null && doc.epoch !== options.expectedEpoch) {
        throw new PackCodecError('Pack epoch mismatch', 'EPOCH_MISMATCH')
    }
    if (options.expectedLane && doc.lane !== options.expectedLane) {
        throw new PackCodecError('Pack lane mismatch', 'LANE_MISMATCH')
    }

    if (options.fileNameHint) {
        const hint = parsePackObjectName(options.fileNameHint)
        if (!hint) {
            throw new PackCodecError(`Malformed pack file name: ${options.fileNameHint}`, 'INVALID_FILENAME')
        }
        if (
            hint.libraryId !== doc.libraryId ||
            hint.epoch !== doc.epoch ||
            hint.lane !== doc.lane ||
            hint.height !== doc.height ||
            hint.streamId !== doc.streamId ||
            hint.pubSeq !== doc.pubSeq ||
            hint.sha256 !== actualSha256
        ) {
            throw new PackCodecError('Pack filename hint does not match verified wire header/digest', 'FILENAME_HEADER_MISMATCH', {
                hint,
                actualSha256
            })
        }
    }

    const cover = validateCoverObject(doc.cover, limits)
    const blobs = Array.isArray(doc.blobs) ? doc.blobs : []
    for (const b of blobs) {
        if (!b || !SHA256_HEX_RE.test(b.digest || '') || !Number.isSafeInteger(b.size) || b.size < 0) {
            throw new PackCodecError('Invalid blob reference in pack', 'INVALID_BLOB_REF')
        }
    }

    const stateMap = decodePackState(doc.state, limits)
    const ink = decodeInkEnvelope(doc.ink, doc.lane, doc.schemaMinor, stateMap, limits.maxRecords)
    const unknownFields = {}
    for (const [k, v] of Object.entries(doc)) {
        if (!KNOWN_ENVELOPE_KEYS.has(k) && (k !== 'ink' || doc.schemaMinor > INK_SCHEMA_MINOR)) {
            unknownFields[k] = v
        }
    }

    return {
        sha256: actualSha256,
        compressedByteLength: u8.byteLength,
        rawByteLength: rawBytes.byteLength,
        canCompact: supportsPackMinor(doc.lane, doc.schemaMinor) && Object.keys(unknownFields).length === 0,
        header: {
            magic: doc.magic,
            schemaMajor: doc.schemaMajor,
            schemaMinor: doc.schemaMinor,
            libraryId: doc.libraryId,
            epoch: doc.epoch,
            lane: doc.lane,
            streamId: doc.streamId,
            pubSeq: doc.pubSeq,
            height: doc.height,
            cover,
            blobs
        },
        ink,
        unknownFields,
        stateMap
    }
}
