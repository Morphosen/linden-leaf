// js/sync-v3/kernel.js
// Pure EP-SCK+ per-entity causal state kernel: E = (V, P)
// Zero DOM, IndexedDB, Tauri, or network dependencies.

export class EquivocationError extends Error {
    constructor(message, details = {}) {
        super(message)
        this.name = 'EquivocationError'
        this.details = details
    }
}

export class UnobservedTargetError extends Error {
    constructor(message, details = {}) {
        super(message)
        this.name = 'UnobservedTargetError'
        this.details = details
    }
}

export class KernelValidationError extends Error {
    constructor(message, details = {}) {
        super(message)
        this.name = 'KernelValidationError'
        this.details = details
    }
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const KIND_RE = /^[a-z][a-z0-9_]{0,31}$/

export function assertSafeObjectKeys(value, path = '$') {
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
            assertSafeObjectKeys(value[i], `${path}[${i}]`)
        }
        return value
    }
    const keys = Object.keys(value)
    for (const k of keys) {
        if (UNSAFE_OBJECT_KEYS.has(k)) {
            throw new KernelValidationError(`Unsafe object key "${k}" at ${path}`, { key: k, path })
        }
        assertSafeObjectKeys(value[k], `${path}.${k}`)
    }
    return value
}

export function canonicalJson(value) {
    if (value === null) return 'null'
    if (value === undefined) {
        throw new KernelValidationError('Cannot canonicalize top-level undefined value')
    }
    const t = typeof value
    if (t === 'boolean') return value ? 'true' : 'false'
    if (t === 'number') {
        if (!Number.isFinite(value)) {
            throw new KernelValidationError(`Non-finite number in canonical JSON: ${value}`)
        }
        return Object.is(value, -0) ? '0' : JSON.stringify(value)
    }
    if (t === 'string') return JSON.stringify(value)
    if (t !== 'object') {
        throw new KernelValidationError(`Unsupported value type in canonical JSON: ${t}`)
    }
    if (Array.isArray(value)) {
        const parts = new Array(value.length)
        for (let i = 0; i < value.length; i++) {
            const item = value[i]
            parts[i] = item === undefined ? 'null' : canonicalJson(item)
        }
        return `[${parts.join(',')}]`
    }
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const parts = []
    for (const k of keys) {
        if (UNSAFE_OBJECT_KEYS.has(k)) {
            throw new KernelValidationError(`Unsafe object key "${k}" in canonical JSON`)
        }
        const v = value[k]
        if (v === undefined) continue
        parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`)
    }
    return `{${parts.join(',')}}`
}

export function safeJsonParse(raw) {
    const parsed = JSON.parse(raw)
    assertSafeObjectKeys(parsed)
    return parsed
}

export function normalizeEntityTuple(input) {
    if (!Array.isArray(input) || input.length < 2 || input.length > 4) {
        throw new KernelValidationError('Entity key tuple must have 2..4 elements [kind, generationId, version?, subkey?]')
    }
    const kind = String(input[0] ?? '')
    if (!KIND_RE.test(kind)) {
        throw new KernelValidationError(`Invalid entity kind: ${kind}`)
    }
    const generationId = input[1]
    if (typeof generationId !== 'string' || generationId.length === 0 || generationId.length > 256) {
        throw new KernelValidationError('Entity generationId must be a non-empty string (<=256 chars)')
    }
    const version = input.length >= 3 && input[2] !== undefined && input[2] !== null ? String(input[2]) : null
    const subkey = input.length >= 4 && input[3] !== undefined && input[3] !== null ? String(input[3]) : null
    if (version !== null && (version.length === 0 || version.length > 256)) {
        throw new KernelValidationError('Entity version must be null or a non-empty string (<=256 chars)')
    }
    if (subkey !== null && (subkey.length === 0 || subkey.length > 256)) {
        throw new KernelValidationError('Entity subkey must be null or a non-empty string (<=256 chars)')
    }
    if (subkey !== null) return [kind, generationId, version, subkey]
    if (version !== null) return [kind, generationId, version]
    return [kind, generationId]
}

export function canonicalEntityKey(tupleOrKey) {
    const tuple = typeof tupleOrKey === 'string'
        ? normalizeEntityTuple(safeJsonParse(tupleOrKey))
        : normalizeEntityTuple(tupleOrKey)
    return canonicalJson(tuple)
}

export function parseEntityKey(tupleOrKey) {
    const tuple = typeof tupleOrKey === 'string'
        ? normalizeEntityTuple(safeJsonParse(tupleOrKey))
        : normalizeEntityTuple(tupleOrKey)
    return {
        tuple,
        key: canonicalJson(tuple),
        kind: tuple[0],
        generationId: tuple[1],
        version: tuple.length >= 3 ? tuple[2] : null,
        subkey: tuple.length >= 4 ? tuple[3] : null
    }
}

export const EMPTY_ENTITY = Object.freeze({
    V: Object.freeze([]),
    P: Object.freeze([])
})

function compareStr(a, b) {
    return a < b ? -1 : a > b ? 1 : 0
}

function compareDot(aActor, aSeq, bActor, bSeq) {
    if (aActor !== bActor) return compareStr(aActor, bActor)
    return aSeq - bSeq
}

export function validateEntityState(state, collectFields = null) {
    if (!state || typeof state !== 'object') {
        throw new KernelValidationError('Entity state must be an object { V, P }')
    }
    const { V, P } = state
    if (!Array.isArray(V) || !Array.isArray(P)) {
        throw new KernelValidationError('Entity state V and P must be arrays')
    }
    const vMap = new Map()
    let prevActor = null
    for (const entry of V) {
        if (!Array.isArray(entry) || entry.length !== 2) {
            throw new KernelValidationError('Invalid V entry')
        }
        const [actor, seq] = entry
        if (typeof actor !== 'string' || actor.length === 0 || actor.length > 128) {
            throw new KernelValidationError(`Invalid actor in V: ${actor}`)
        }
        if (!Number.isSafeInteger(seq) || seq <= 0) {
            throw new KernelValidationError(`Invalid seq in V for actor ${actor}: ${seq}`)
        }
        if (vMap.has(actor)) {
            throw new KernelValidationError(`Duplicate actor in V: ${actor}`)
        }
        if (prevActor !== null && compareStr(prevActor, actor) > 0) {
            throw new KernelValidationError('V entries must be sorted by actor')
        }
        prevActor = actor
        vMap.set(actor, seq)
    }

    const seenDots = new Set()
    let prevDot = null
    const parsedRows = collectFields ? [] : null
    for (const row of P) {
        if (!Array.isArray(row) || row.length !== 4) {
            throw new KernelValidationError('Invalid P entry')
        }
        const [actor, seq, field, valueCanon] = row
        if (typeof actor !== 'string' || actor.length === 0) {
            throw new KernelValidationError(`Invalid actor in P: ${actor}`)
        }
        if (!Number.isSafeInteger(seq) || seq <= 0) {
            throw new KernelValidationError(`Invalid seq in P: ${seq}`)
        }
        const maxSeq = vMap.get(actor) || 0
        if (seq > maxSeq) {
            throw new KernelValidationError(`Dot (${actor}, ${seq}) exceeds V[${actor}]=${maxSeq}`)
        }
        if (typeof field !== 'string' || field.length === 0 || field.length > 256) {
            throw new KernelValidationError(`Invalid field name in P: ${field}`)
        }
        if (typeof valueCanon !== 'string') {
            throw new KernelValidationError('P value must be a canonical JSON string')
        }
        const parsedVal = safeJsonParse(valueCanon)
        const reCanon = canonicalJson(parsedVal)
        if (reCanon !== valueCanon) {
            throw new KernelValidationError(`Non-canonical JSON in P for (${actor}, ${seq})`)
        }
        const dotKey = `${actor}\u0000${seq}`
        if (seenDots.has(dotKey)) {
            throw new KernelValidationError(`Duplicate dot (${actor}, ${seq}) in P`)
        }
        seenDots.add(dotKey)
        if (prevDot !== null && compareDot(prevDot[0], prevDot[1], actor, seq) >= 0) {
            throw new KernelValidationError('P entries must be strictly sorted by (actor, seq)')
        }
        prevDot = [actor, seq]
        if (parsedRows) parsedRows.push([actor, seq, field, valueCanon, parsedVal])
    }
    if (collectFields && parsedRows) {
        for (const [actor, seq, field, valueCanon, value] of parsedRows) {
            let bucket = collectFields.get(field)
            if (!bucket) {
                bucket = []
                collectFields.set(field, bucket)
            }
            bucket.push({ actor, seq, valueCanon, value })
        }
    }
    return state
}

export function indexValidatedFields(state) {
    const fields = new Map()
    validateEntityState(state, fields)
    return fields
}

export function makeEntityState(vEntries = [], pEntries = []) {
    const vSorted = [...vEntries].sort((a, b) => compareStr(a[0], b[0]))
    const pSorted = [...pEntries].sort((a, b) => compareDot(a[0], a[1], b[0], b[1]))
    const state = { V: vSorted, P: pSorted }
    return validateEntityState(state)
}

export function entitiesEqual(a, b) {
    validateEntityState(a)
    validateEntityState(b)
    if (a.V.length !== b.V.length || a.P.length !== b.P.length) return false
    for (let i = 0; i < a.V.length; i++) {
        if (a.V[i][0] !== b.V[i][0] || a.V[i][1] !== b.V[i][1]) return false
    }
    for (let i = 0; i < a.P.length; i++) {
        if (
            a.P[i][0] !== b.P[i][0] ||
            a.P[i][1] !== b.P[i][1] ||
            a.P[i][2] !== b.P[i][2] ||
            a.P[i][3] !== b.P[i][3]
        ) {
            return false
        }
    }
    return true
}

export function joinEntity(a, b) {
    validateEntityState(a)
    validateEntityState(b)

    const vA = new Map(a.V)
    const vB = new Map(b.V)
    const pA = new Map()
    const pB = new Map()

    for (const row of a.P) pA.set(`${row[0]}\u0000${row[1]}`, row)
    for (const row of b.P) pB.set(`${row[0]}\u0000${row[1]}`, row)

    for (const [dotKey, rowA] of pA.entries()) {
        const rowB = pB.get(dotKey)
        if (rowB && (rowA[2] !== rowB[2] || rowA[3] !== rowB[3])) {
            throw new EquivocationError(
                `Dot equivocation on (${rowA[0]}, ${rowA[1]})`,
                { actor: rowA[0], seq: rowA[1], left: rowA, right: rowB }
            )
        }
    }

    const vJoined = new Map()
    for (const [actor, seq] of vA.entries()) vJoined.set(actor, seq)
    for (const [actor, seq] of vB.entries()) {
        const cur = vJoined.get(actor) || 0
        if (seq > cur) vJoined.set(actor, seq)
    }

    const pJoined = []
    for (const [dotKey, rowA] of pA.entries()) {
        const [actor, seq] = rowA
        if (pB.has(dotKey) || seq > (vB.get(actor) || 0)) {
            pJoined.push(rowA)
        }
    }
    for (const [dotKey, rowB] of pB.entries()) {
        if (pA.has(dotKey)) continue
        const [actor, seq] = rowB
        if (seq > (vA.get(actor) || 0)) {
            pJoined.push(rowB)
        }
    }

    const V = Array.from(vJoined.entries()).sort((x, y) => compareStr(x[0], y[0]))
    const P = pJoined.sort((x, y) => compareDot(x[0], x[1], y[0], y[1]))
    return { V, P }
}

/**
 * @overload
 * @param {any[]} packs
 * @param {{quarantineOnEquivocation: true}} options
 * @returns {{stateMap: Map<string, ReturnType<typeof makeEntityState>>, equivocations: object[]}}
 */
/**
 * @overload
 * @param {any[]} [packs]
 * @param {{quarantineOnEquivocation?: false}} [options]
 * @returns {Map<string, ReturnType<typeof makeEntityState>>}
 */
export function joinPackMaps(packs = [], options = {}) {
    const quarantine = Boolean(options.quarantineOnEquivocation)
    const out = new Map()
    const equivocations = []
    for (const pack of packs) {
        if (!pack) continue
        const entries = pack instanceof Map ? pack.entries() : Object.entries(pack)
        for (const [rawKey, state] of entries) {
            const key = canonicalEntityKey(rawKey)
            validateEntityState(state)
            const cur = out.get(key) || EMPTY_ENTITY
            try {
                out.set(key, joinEntity(cur, state))
            } catch (err) {
                if (quarantine && err instanceof EquivocationError) {
                    equivocations.push({ entityKey: key, ...err.details, incomingState: state })
                } else {
                    throw err
                }
            }
        }
    }
    return quarantine ? { stateMap: out, equivocations } : out
}

export function dominatesEntity(newState, oldState) {
    validateEntityState(newState)
    validateEntityState(oldState)
    return entitiesEqual(joinEntity(newState, oldState), newState)
}

export function dominatesPackMap(newMap, oldMap) {
    const entries = oldMap instanceof Map ? oldMap.entries() : Object.entries(oldMap || {})
    for (const [rawKey, oldState] of entries) {
        const key = canonicalEntityKey(rawKey)
        const newState = newMap instanceof Map ? (newMap.get(key) || EMPTY_ENTITY) : (newMap?.[key] || EMPTY_ENTITY)
        if (!dominatesEntity(newState, oldState)) return false
    }
    return true
}

export function packMapsEqual(mapA, mapB) {
    const a = mapA instanceof Map ? mapA : new Map(Object.entries(mapA || {}))
    const b = mapB instanceof Map ? mapB : new Map(Object.entries(mapB || {}))
    if (a.size !== b.size) return false
    for (const [k, sA] of a.entries()) {
        if (!b.has(k)) return false
        if (!entitiesEqual(sA, b.get(k))) return false
    }
    return true
}

export function observedDots(state, field) {
    validateEntityState(state)
    const out = []
    for (const [actor, seq, rowField] of state.P) {
        if (rowField === field) out.push([actor, seq])
    }
    return out
}

export function observedDotsByField(state, fields = null) {
    validateEntityState(state)
    const allow = fields ? new Set(fields) : null
    const map = {}
    if (allow) {
        for (const f of allow) map[f] = []
    }
    for (const [actor, seq, rowField] of state.P) {
        if (allow && !allow.has(rowField)) continue
        if (!map[rowField]) map[rowField] = []
        map[rowField].push([actor, seq])
    }
    return map
}

export function fieldValues(state, field) {
    validateEntityState(state)
    const out = []
    for (const [actor, seq, rowField, valueCanon] of state.P) {
        if (rowField === field) {
            out.push({
                actor,
                seq,
                valueCanon,
                value: safeJsonParse(valueCanon)
            })
        }
    }
    return out
}

export function editEntity(state, actor, patch, seenByField = null) {
    validateEntityState(state)
    if (typeof actor !== 'string' || actor.length === 0 || actor.length > 128) {
        throw new KernelValidationError(`Invalid actor for editEntity: ${actor}`)
    }

    const vMap = new Map(state.V)
    let pRows = [...state.P]
    const pByDot = new Map()
    for (const row of pRows) pByDot.set(`${row[0]}\u0000${row[1]}`, row)

    const entries = patch instanceof Map
        ? Array.from(patch.entries())
        : Object.entries(patch || {})
    entries.sort((a, b) => compareStr(a[0], b[0]))

    const newDots = []
    const removedDots = []

    for (const [field, op] of entries) {
        if (typeof field !== 'string' || field.length === 0 || field.length > 256) {
            throw new KernelValidationError(`Invalid field name in patch: ${field}`)
        }
        if (!Array.isArray(op) || op.length < 1) {
            throw new KernelValidationError(`Invalid patch operation for field ${field}`)
        }
        const action = op[0]
        const value = op[1]

        let targets = []
        if (seenByField !== null && seenByField !== undefined) {
            const rawTargets = seenByField instanceof Map ? (seenByField.get(field) || []) : (seenByField[field] || [])
            for (const pair of rawTargets) {
                if (!Array.isArray(pair) || pair.length !== 2) {
                    throw new UnobservedTargetError(`Malformed seen dot target for field ${field}`)
                }
                const [ta, tseq] = pair
                if (typeof ta !== 'string' || !Number.isSafeInteger(tseq) || tseq <= 0) {
                    throw new UnobservedTargetError(`Invalid seen dot (${ta}, ${tseq})`)
                }
                if (tseq > (vMap.get(ta) || 0)) {
                    throw new UnobservedTargetError(`Unobserved target dot (${ta}, ${tseq}) exceeds V[${ta}]=${vMap.get(ta) || 0}`, { actor: ta, seq: tseq, field })
                }
                const activeRow = pByDot.get(`${ta}\u0000${tseq}`)
                if (activeRow && activeRow[2] !== field) {
                    throw new UnobservedTargetError(`Target dot (${ta}, ${tseq}) belongs to field "${activeRow[2]}", not "${field}"`, { actor: ta, seq: tseq, field })
                }
                targets.push(`${ta}\u0000${tseq}`)
            }
        } else {
            for (const row of pRows) {
                if (row[2] === field) targets.push(`${row[0]}\u0000${row[1]}`)
            }
        }

        if (targets.length > 0) {
            const targetSet = new Set(targets)
            pRows = pRows.filter(row => {
                const k = `${row[0]}\u0000${row[1]}`
                if (targetSet.has(k)) {
                    removedDots.push([row[0], row[1]])
                    pByDot.delete(k)
                    return false
                }
                return true
            })
        }

        const nextSeq = (vMap.get(actor) || 0) + 1
        if (!Number.isSafeInteger(nextSeq)) {
            throw new KernelValidationError(`Sequence overflow for actor ${actor}`)
        }
        vMap.set(actor, nextSeq)

        if (action === 'put') {
            const valCanon = canonicalJson(value)
            const newRow = [actor, nextSeq, field, valCanon]
            pRows.push(newRow)
            pByDot.set(`${actor}\u0000${nextSeq}`, newRow)
            newDots.push([actor, nextSeq])
        } else if (action !== 'remove') {
            throw new KernelValidationError(`Unsupported patch action: ${action}`)
        }
    }

    const nextState = makeEntityState(Array.from(vMap.entries()), pRows)
    return { state: nextState, newDots, removedDots }
}

export function detectActorHighWaterAnomaly(remoteEntity, localActor, localMaxSeq) {
    validateEntityState(remoteEntity)
    if (!localActor) return null
    for (const [actor, seq] of remoteEntity.V) {
        if (actor === localActor && seq > (localMaxSeq || 0)) {
            return {
                anomaly: true,
                actor: localActor,
                remoteSeq: seq,
                localSeq: localMaxSeq || 0
            }
        }
    }
    return null
}
