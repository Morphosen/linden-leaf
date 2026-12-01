import { canonicalJson, KernelValidationError, parseEntityKey, safeJsonParse } from './kernel.js'

export const INK_SCHEMA_MINOR = 1
export const MAX_INK_REFERENCES = 200_000
export const DEFAULT_INK_PROMOTION = Object.freeze({ enterStrokes: 48, retainStrokes: 32, compressedBytes: 64 * 1024 })

const writerPattern = /^[0-9a-f]{32}$/
const positive = value => Number.isSafeInteger(value) && value > 0
const invalid = message => { throw new KernelValidationError(message) }

export const isInkBranch = value => value && typeof value === 'object' && Object.hasOwn(value, 'order')
export const inkEventKey = (pageKey, writer, seq) => JSON.stringify([pageKey, writer, seq])
export const keyOfInkEvent = ({ pageKey, eventId }) => inkEventKey(pageKey, ...eventId)

export class InkEventWriter {
    constructor(incarnation) {
        if (!writerPattern.test(incarnation)) invalid('Invalid ink event writer incarnation')
        this.incarnation = incarnation
        this.sequenceByPage = new Map()
    }

    create(pageKey, stroke) {
        const seq = (this.sequenceByPage.get(pageKey) || 0) + 1
        this.sequenceByPage.set(pageKey, seq)
        return makeInkEvent(pageKey, [this.incarnation, seq], stroke)
    }
}

export function makeInkEvent(pageKey, eventId, stroke) {
    if (!stroke) return { pageKey, eventId, kind: 'clear' }
    const { points, tool, color, width, smoothingMode } = stroke
    const kind = tool === 'eraser' ? 'eraser' : 'pen'
    const style = { tool: tool === 'marker' ? 'marker' : kind }
    if (typeof color === 'string') style.color = color
    if (Number.isFinite(width)) style.width = width
    if (typeof smoothingMode === 'string') style.smoothingMode = smoothingMode
    return { pageKey, eventId, kind, geometry: points, style }
}

function validatePageKey(pageKey) {
    const page = parseEntityKey(pageKey)
    if (page.key !== pageKey || page.kind !== 'pdf_drawing' || page.tuple.length !== 4 ||
        !/^\d+$/.test(page.subkey) || !Number.isSafeInteger(Number(page.subkey))) invalid('Invalid ink page identity')
}

export function validateInkEvent(event) {
    if (!event || !Array.isArray(event.eventId) || event.eventId.length !== 2 ||
        typeof event.eventId[0] !== 'string' || !writerPattern.test(event.eventId[0]) || !positive(event.eventId[1])) {
        invalid('Invalid ink event identity')
    }
    validatePageKey(event.pageKey)
    if (event.kind === 'clear') {
        if (Object.keys(event).length !== 3) invalid('Invalid clear event')
        return event
    }
    const { kind, geometry, style } = event
    const isPointsReference = geometry && typeof geometry === 'object' && geometry.kind === 'points' &&
        /^[0-9a-f]{64}$/.test(geometry.$ll3Block) && positive(geometry.size)
    if (!style || !(kind === 'pen' && ['pen', 'marker'].includes(style.tool) || kind === 'eraser' && style.tool === 'eraser') ||
        !(isPointsReference || Array.isArray(geometry) && geometry.length > 0 && geometry.every(point =>
            Array.isArray(point) && point.length >= 2 && point.every(Number.isFinite)))) invalid('Invalid ink event payload')
    return event
}

export function inkStroke(event) {
    return { ...event.style, id: event.eventId.join(':'), points: event.geometry }
}

export function encodeInkBranch(ids) {
    const writers = [...new Set(ids.map(id => id[0]))].sort()
    const indices = new Map(writers.map((writer, index) => [writer, index]))
    const order = []
    for (const [writer, seq] of ids) {
        const index = indices.get(writer)
        const last = order.at(-1)
        if (last && last[0] === index && last[1] + last[2] === seq) last[2]++
        else order.push([index, seq, 1])
    }
    return { writers, order }
}

export function* iterateInkBranch(branch, maxReferences = MAX_INK_REFERENCES) {
    const { writers, order } = branch || {}
    if (!Array.isArray(writers) || !Array.isArray(order) || writers.length > maxReferences || order.length > maxReferences ||
        Object.keys(branch).length !== 2 || writers.some((writer, i) => typeof writer !== 'string' ||
            !writerPattern.test(writer) || i > 0 && writers[i - 1] >= writer)) invalid('Invalid ink writer dictionary')
    let total = 0
    let previous = null
    const used = new Set()
    const spansByWriter = new Map()
    for (const run of order) {
        if (!Array.isArray(run) || run.length !== 3) invalid('Invalid ink run')
        const [index, start, count] = run
        const end = start + (count - 1)
        if (!Number.isSafeInteger(index) || index < 0 || index >= writers.length || !positive(start) || !positive(count) ||
            !Number.isSafeInteger(end) || count > maxReferences - total ||
            previous && previous[0] === index && previous[1] + previous[2] === start) invalid('Invalid or oversized ink run')
        total += count
        used.add(index)
        if (!spansByWriter.has(index)) spansByWriter.set(index, [])
        spansByWriter.get(index).push([start, end])
        previous = run
    }
    if (used.size !== writers.length) invalid('Unused ink writer')
    for (const spans of spansByWriter.values()) {
        spans.sort((a, b) => a[0] - b[0])
        if (spans.some((span, i) => i > 0 && spans[i - 1][1] >= span[0])) invalid('Duplicate ink event in branch')
    }
    for (const [index, start, count] of order) {
        for (let offset = 0; offset < count; offset++) yield [writers[index], start + offset]
    }
}

// The bound applies to the entire expanded pack, including overlapping branches.
export function needInkEvents(stateMap, maxReferences = MAX_INK_REFERENCES) {
    const pages = new Map()
    let remaining = maxReferences
    for (const [pageKey, state] of stateMap) {
        for (const [, , field, canon] of state.P) {
            if (field !== 'branch' || !canon.includes('"order"')) continue
            const branch = safeJsonParse(canon)
            if (!isInkBranch(branch)) continue
            validatePageKey(pageKey)
            if (!pages.has(pageKey)) pages.set(pageKey, new Set())
            for (const [writer, seq] of iterateInkBranch(branch, Math.min(MAX_INK_REFERENCES, remaining))) {
                pages.get(pageKey).add(inkEventKey(pageKey, writer, seq))
                remaining--
            }
        }
    }
    return pages
}

export function checkedInkEvents(events, maxEvents = MAX_INK_REFERENCES) {
    if (!Array.isArray(events) || events.length > maxEvents) invalid('Invalid or oversized ink event dictionary')
    const result = new Map()
    for (const event of events) {
        const key = keyOfInkEvent(validateInkEvent(event))
        if (result.has(key)) invalid('Duplicate ink dictionary entry')
        result.set(key, event)
    }
    return result
}

export function unionInkEvents(target, source) {
    for (const [key, event] of source || []) {
        const old = target.get(key)
        if (old && canonicalJson(old) !== canonicalJson(event)) invalid('Ink event ID has conflicting payloads')
        target.set(key, event)
    }
    return target
}

export function assembleInkClosure(stateMap, G, payloads, durableKeys = new Set()) {
    const I = new Map()
    for (const keys of needInkEvents(stateMap).values()) {
        for (const key of keys) {
            if (G.has(key) || durableKeys.has(key)) continue
            if (!payloads.has(key)) return null
            I.set(key, payloads.get(key))
        }
    }
    return I
}

export async function planInkPublication(stateMap, events, durableKeys, knownPromotions, compress, policy = DEFAULT_INK_PROMOTION) {
    const G = new Map(knownPromotions)
    for (const keys of needInkEvents(stateMap).values()) {
        if ([...keys].some(key => !events.has(key))) return null
        const live = [...keys].map(key => [key, events.get(key)]).filter(([, event]) => event.kind !== 'clear')
        const retained = live.some(([key]) => durableKeys.has(key))
        let promote = live.length >= (retained ? policy.retainStrokes : policy.enterStrokes)
        if (!promote && live.length > 0) {
            const raw = new TextEncoder().encode(canonicalJson(live.map(([, event]) => event)))
            if (raw.byteLength >= policy.compressedBytes) promote = (await compress(raw)).byteLength >= policy.compressedBytes
        }
        if (promote) {
            for (const key of keys) if (!durableKeys.has(key)) G.set(key, events.get(key))
        }
    }
    const I = assembleInkClosure(stateMap, G, events, durableKeys)
    return I ? { G, I } : null
}

class InkMinHeap {
    constructor() { this.items = [] }

    push(value) {
        const items = this.items
        let next = items.length
        items.push(value)
        while (next > 0) {
            const parent = (next - 1) >> 1
            if (items[parent] <= value) break
            items[next] = items[parent]
            next = parent
        }
        items[next] = value
    }

    pop() {
        const [top] = this.items
        const last = this.items.pop()
        if (this.items.length === 0) return top
        let next = 0
        while (next * 2 + 1 < this.items.length) {
            let child = next * 2 + 1
            if (child + 1 < this.items.length && this.items[child + 1] < this.items[child]) child++
            if (last <= this.items[child]) break
            this.items[next] = this.items[child]
            next = child
        }
        this.items[next] = last
        return top
    }
}

// All edges express observed adjacent order. Clearing is represented as the
// first event of a new sequence, allowing unpromoted prior strokes to expire.
export function mergeInkOrders(orders, events) {
    const first = orders[0] || []
    if (orders.length <= 1) return { order: first }
    let prefix = 0
    while (prefix < first.length && orders.every(order => order[prefix] === first[prefix])) prefix++
    const outgoing = new Map()
    const degree = new Map()
    for (const order of orders) {
        for (let i = prefix; i < order.length; i++) {
            const key = order[i]
            if (events.get(key)?.kind !== 'pen') return { order: first, conflictReason: 'concurrent_erase_or_clear' }
            if (!degree.has(key)) degree.set(key, 0)
            if (i === prefix) continue
            const previous = order[i - 1]
            if (!outgoing.has(previous)) outgoing.set(previous, new Set())
            const edges = outgoing.get(previous)
            if (edges.has(key)) continue
            edges.add(key)
            degree.set(key, degree.get(key) + 1)
        }
    }
    const ready = new InkMinHeap()
    for (const [key, count] of degree) if (count === 0) ready.push(key)
    const order = first.slice(0, prefix)
    while (ready.items.length) {
        const key = ready.pop()
        order.push(key)
        for (const child of outgoing.get(key) || []) {
            const count = degree.get(child) - 1
            degree.set(child, count)
            if (count === 0) ready.push(child)
        }
    }
    return order.length === prefix + degree.size ? { order } : { order: first, conflictReason: 'ink_order_cycle' }
}
