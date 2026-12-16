import assert from 'node:assert/strict'
import test from 'node:test'
import { decodePack, encodePack, gzipCompressBytes, normalizeSlotsToIntervals, SCHEMA_MAJOR } from '../js/sync-v3/codec.js'
import { checkpointPlan, isDeletionWitness } from '../js/sync-v3/compactor.js'
import { makePdfDrawingKey, projectPdfDrawingBranches } from '../js/sync-v3/domain.js'
import { assembleInkClosure, checkedInkEvents, encodeInkBranch, INK_SCHEMA_MINOR, InkEventWriter,
    iterateInkBranch, keyOfInkEvent, needInkEvents, planInkPublication, unionInkEvents } from '../js/sync-v3/ink.js'
import { canonicalEntityKey, canonicalJson, editEntity, EMPTY_ENTITY, fieldValues, joinPackMaps } from '../js/sync-v3/kernel.js'

const writer = digit => new InkEventWriter(digit.repeat(32))
const page = index => canonicalEntityKey(makePdfDrawingKey('book', 'revision', index))
const pageKey = page(0)
const pen = { tool: 'marker', color: 'rgba(250, 204, 21, 0.45)', width: 18, points: [[0.1, 0.2], [0.3, 0.4]] }
const erase = { ...pen, tool: 'eraser' }
const eventMap = events => new Map(events.map(event => [keyOfInkEvent(event), event]))
const ink = (G = [], I = []) => ({ G: eventMap(G), I: eventMap(I) })
const write = (state, actor, events, seen = null) => editEntity(state, actor,
    { branch: ['put', encodeInkBranch(events.map(event => event.eventId))] }, seen).state
const stateMap = (state, key = pageKey) => new Map([[key, state]])
const noCover = { mode: 'intervals', intervals: [] }
const pack = (stateMap, ink, pubSeq, height = 0, cover = noCover) => ({
    sha256: pubSeq.toString(16).padStart(64, '0'), canCompact: true, stateMap, ink,
    header: { libraryId: 'test-library', lane: 'ink', streamId: 'stream', pubSeq, height, cover,
        schemaMajor: SCHEMA_MAJOR, schemaMinor: INK_SCHEMA_MINOR, blobs: [] }
})
const checkpoint = (inputs, seq) => {
    const plan = checkpointPlan(inputs)
    assert.ok(plan)
    return pack(plan.stateMap, plan.ink, seq, plan.height, plan.cover)
}
const permutations = values => values.length <= 1 ? [values] : values.flatMap((value, i) =>
    permutations(values.filter((_, j) => i !== j)).map(rest => [value, ...rest]))

function product(packs) {
    const stateMap = joinPackMaps(packs.map(pack => pack.stateMap))
    const G = packs.reduce((events, pack) => unionInkEvents(events, pack.ink.G), new Map())
    return canonicalJson([[...stateMap].sort(), [...G].sort()])
}

test('ink product yields 128 physical states and 588 direct-input publish/delete transitions', () => {
    const id = writer('1')
    const [a, b, c] = [0, 1, 2].map(i => id.create(page(i), pen))
    const atomic = (event, seq) => pack(stateMap(write(EMPTY_ENTITY, 'actor', [event]), event.pageKey), ink([event]), seq)
    const A = atomic(a, 1)
    const B = checkpoint([A, atomic(b, 8)], 2)
    const C = atomic(c, 3)
    const catalog = [A, B, C, checkpoint([B, C], 4), checkpoint([B, C], 5), checkpoint([B], 6), checkpoint([B], 7)]
    let states = 0
    let transitions = 0
    for (let mask = 0; mask < (1 << catalog.length); mask++) {
        const active = catalog.filter((_, i) => mask & (1 << i))
        const before = product(active)
        states++
        for (const candidate of catalog) {
            if (!active.includes(candidate)) {
                const after = [...active, candidate]
                assert.equal(product([...after, candidate]), product(after), 'publication replay must be idempotent')
                assert.equal(product(after), product([...after].reverse()))
                transitions++
            } else if (active.some(witness => isDeletionWitness(witness, candidate))) {
                assert.equal(product(active.filter(input => input !== candidate)), before)
                transitions++
            }
        }
    }
    assert.equal(states, 128)
    assert.equal(transitions, 588)
    assert.equal(isDeletionWitness(catalog[3], A), false,
        'direct-input checkpoint does not transitively witness grand-input A')

    const { stateMap: head } = B
    assert.equal(isDeletionWitness(pack(head, ink([b], [a]), 9, B.header.height, B.header.cover), A), false,
        'inline bytes cannot replace a permanent promotion')
    assert.equal(isDeletionWitness(pack(head, ink([a]), 9, B.header.height, B.header.cover), A), false,
        'the output needs its own closure for physical deletion')
    assert.equal(isDeletionWitness(pack(head, ink([{ ...a, geometry: [[0.7, 0.7]] }, b]), 9, B.header.height, B.header.cover), A), false,
        'an immutable event ID cannot prove dominance for a different payload')
})

test('24 pack orders and replay preserve promoted facts and active inline closure', () => {
    const local = writer('1')
    const peer = writer('2')
    const a = local.create(pageKey, pen)
    const b = local.create(pageKey, pen)
    const c = local.create(pageKey, null)
    const d = peer.create(pageKey, pen)
    const s1 = write(EMPTY_ENTITY, 'local', [a])
    const s2 = write(s1, 'local', [a, b])
    const s3 = write(s2, 'local', [c])
    const s4 = write(s1, 'peer', [a, d])
    const inputs = [pack(stateMap(s1), ink([], [a]), 1), pack(stateMap(s2), ink([a, b]), 2),
        pack(stateMap(s3), ink([], [c]), 3), pack(stateMap(s4), ink([], [d]), 4)]
    let observed = 0
    for (const order of permutations(inputs)) {
        const output = checkpoint([...order, order[0], order[2]], 5)
        assert.equal(product([output]), product(inputs))
        assert.deepEqual([...output.ink.I.keys()].sort(), [keyOfInkEvent(c), keyOfInkEvent(d)].sort())
        observed++
    }
    assert.equal(observed, 24)

    assert.equal(checkpointPlan([inputs[2], inputs[3]]), null, 'an offline branch must resend discarded inline payloads')
    const recovered = checkpoint([inputs[2], pack(stateMap(s4), ink([], [a, d]), 4)], 6)
    assert.equal(recovered.ink.I.size, 3)
    const cleared = checkpoint([inputs[1], inputs[2]], 7)
    assert.equal(cleared.ink.G.size, 2)
    assert.deepEqual([...cleared.ink.I.keys()], [keyOfInkEvent(c)])
})

test('100 rounds of ten gestures and clear retain only the live clear event', async () => {
    const local = writer('3')
    let state = EMPTY_ENTITY
    const packs = []
    for (let round = 0; round < 100; round++) {
        const strokes = Array.from({ length: 10 }, () => local.create(pageKey, pen))
        state = write(state, 'artist', strokes)
        let plan = await planInkPublication(stateMap(state), eventMap(strokes), new Set(), new Map(), gzipCompressBytes)
        assert.equal(plan.G.size, 0)
        assert.equal(plan.I.size, 10)
        packs.push(pack(stateMap(state), plan, round * 2 + 1))
        const clear = local.create(pageKey, null)
        state = write(state, 'artist', [clear])
        plan = await planInkPublication(stateMap(state), eventMap([clear]), new Set(), new Map(), gzipCompressBytes)
        packs.push(pack(stateMap(state), plan, round * 2 + 2))
    }
    const c1 = checkpoint(packs.slice(0, 64), 201)
    const c2 = checkpoint(packs.slice(64, 128), 202)
    const c3 = checkpoint(packs.slice(128, 192), 203)
    const result = checkpoint([c1, c2, c3, ...packs.slice(192)], 204)
    assert.equal(result.ink.G.size, 0)
    assert.equal(result.ink.I.size, 1)
    const rendered = projectPdfDrawingBranches(fieldValues([...result.stateMap.values()][0], 'branch'), {
        pageKey, events: result.ink.I
    })
    assert.equal(rendered.cleared, true)
    assert.deepEqual(rendered.strokes, [])
})

test('ink runs preserve order and explicit gaps, reject malformed expansion and duplicate payloads', async () => {
    const local = '1'.repeat(32)
    const peer = '2'.repeat(32)
    const ordered = [[local, 3], [local, 9], [peer, 1], [peer, 2], [local, 2]]
    const encoded = encodeInkBranch(ordered)
    assert.deepEqual(encoded.order, [[0, 3, 1], [0, 9, 1], [1, 1, 2], [0, 2, 1]])
    assert.deepEqual([...iterateInkBranch(encoded)], ordered)
    for (const order of [[[0, 1, 2], [0, 1, 1]], [[0, 2, 1], [0, 3, 1]], [[0, 1, 0]],
        [[0, 1, 200001]], [[0, Number.MAX_SAFE_INTEGER, 2]], [[1, 1, 1]], [[0, 1.5, 1]]]) {
        assert.throws(() => [...iterateInkBranch({ writers: [local], order })], /ink/i)
    }
    const event = writer('1').create(pageKey, pen)
    assert.throws(() => checkedInkEvents([event, event]), /Duplicate/)
    const missing = stateMap(editEntity(EMPTY_ENTITY, 'artist', { branch: ['put', encoded] }).state)
    assert.equal(needInkEvents(missing).get(pageKey).size, 5)
    assert.equal(assembleInkClosure(missing, new Map(), new Map()), null)
    const header = { libraryId: 'test-library', lane: 'ink', streamId: 'stream', pubSeq: 1 }
    await assert.rejects(encodePack({ ...header, stateMap: missing }), /Unexpected ink/)
    const legacy = await encodePack({ ...header, stateMap: stateMap(editEntity(EMPTY_ENTITY, 'legacy',
        { branch: ['put', { strokes: [pen] }] }).state) })
    assert.equal((await decodePack(legacy.bytes)).canCompact, true)
    const future = await encodePack({ ...header, stateMap: missing, schemaMinor: 2, ink: ink() })
    assert.equal((await decodePack(future.bytes)).canCompact, false)
})

test('shared eraser history, six arrivals, ordered translucent duplicates, and conflicting cycles', () => {
    const local = writer('1')
    const first = local.create(pageKey, pen)
    const eraser = local.create(pageKey, erase)
    const a = local.create(pageKey, pen)
    const b = writer('2').create(pageKey, pen)
    const c = writer('3').create(pageKey, pen)
    const events = eventMap([first, eraser, a, b, c])
    const candidate = (actor, sequence) => ({ actor, seq: 1, value: encodeInkBranch(sequence.map(event => event.eventId)) })
    const candidates = [candidate('a', [first, eraser, a, b]), candidate('b', [first, eraser, c, b]),
        candidate('c', [first, eraser, a])]
    const render = seq => projectPdfDrawingBranches(seq, { pageKey, events })
    for (const arrival of permutations(candidates)) {
        const result = render(arrival)
        assert.equal(result.conflict, false)
        assert.deepEqual(result.strokes.map(s => s.id), [first, eraser, a, c, b].map(e => e.eventId.join(':')))
        assert.equal(result.strokes[1].tool, 'eraser')
        assert.deepEqual(result.strokes[2].points, result.strokes[4].points)
        assert.notEqual(result.strokes[2].id, result.strokes[4].id)
    }
    assert.equal(render([candidates[0], candidate('z', [first, eraser, b, a])]).conflictReason, 'ink_order_cycle')
    assert.equal(render([candidates[0], candidate('z', [first, a])]).conflictReason, 'concurrent_erase_or_clear')
})

test('the actual gzip pack for the 1,001st pen gesture stays under 1.5 KB', async () => {
    const local = writer('1')
    let seed = 0x41c6ce57
    const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
        return Number((seed / 2 ** 32).toFixed(7))
    }
    const stroke = () => ({ ...pen, points: Array.from({ length: 30 }, () => [random(), random()]) })
    const first = Array.from({ length: 1000 }, () => local.create(pageKey, stroke()))
    const firstState = write(EMPTY_ENTITY, 'artist', first)
    const initial = await planInkPublication(stateMap(firstState), eventMap(first), new Set(), new Map(), gzipCompressBytes)
    assert.equal(initial.G.size, 1000)
    const next = local.create(pageKey, stroke())
    const nextState = stateMap(write(firstState, 'artist', [...first, next]))
    const confirmed = new Set(initial.G.keys())
    const thin = await planInkPublication(nextState, eventMap([...first, next]), confirmed, new Map(), gzipCompressBytes)
    assert.deepEqual([...thin.G], [[keyOfInkEvent(next), next]])
    assert.equal(thin.I.size, 0)
    const header = { libraryId: 'test-library', lane: 'ink', streamId: 'stream', pubSeq: 2,
        schemaMinor: INK_SCHEMA_MINOR, cover: { mode: 'intervals', intervals: normalizeSlotsToIntervals([]) } }
    const result = await encodePack({ ...header, stateMap: nextState, ink: thin })
    assert.ok(result.bytes.length < 1500, 'single gesture after 1,000 produced ' + result.bytes.length + ' compressed bytes')
    assert.equal((await decodePack(result.bytes, { fileNameHint: result.fileName })).ink.standalone, false)
    assert.equal(await planInkPublication(nextState, eventMap([next]), new Set(), new Map(), gzipCompressBytes), null)
    console.log('1,001st PDF gesture gzip bytes:', result.bytes.length)
})
