import test from 'node:test'
import assert from 'node:assert/strict'
import { EMPTY_ENTITY, canonicalEntityKey, editEntity } from '../js/sync-v3/kernel.js'
import { decodePack, encodePack } from '../js/sync-v3/codec.js'
import { makeBookKey, makeProgressKey, makePdfDrawingKey } from '../js/sync-v3/domain.js'
import { encodeInkBranch, INK_SCHEMA_MINOR, InkEventWriter, keyOfInkEvent } from '../js/sync-v3/ink.js'
import { checkpointPlan } from '../js/sync-v3/compactor.js'
import { SyncV3Engine, isCovered } from '../js/sync-v3/engine.js'
import { createObjectStore, WebDavBudget, ObjectStoreError } from '../js/sync-v3/transport.js'

const libraryId = 'lib_budget'
let serial = 0

async function pack(pubSeq, parents = [], lane = 'main') {
    const progress = lane === 'hot'
    const book = 'bk' + pubSeq
    const key = canonicalEntityKey(progress ? makeProgressKey(book, 'v1') : makeBookKey(book))
    const fields = progress ? { position: ['put', { fraction: 0.3 }] }
        : { presence: ['put', true], coreMeta: ['put', { title: book, format: 'epub' }] }
    const state = editEntity(EMPTY_ENTITY, 'author', fields).state
    const plan = parents.length ? checkpointPlan(parents) : { stateMap: new Map([[key, state]]) }
    const enc = await encodePack({ libraryId, lane, streamId: 'source', pubSeq, ...plan })
    return { ...await decodePack(enc.bytes), fileName: enc.fileName, bytes: enc.bytes }
}

const group = (count, lane) => Promise.all(Array.from({ length: count }, (_, i) => pack(i + 1, [], lane)))
const books = await group(96)
const old = books.slice(0, 40)
const covered = [...old, await pack(41, old)]

// Real transport and codec. Only the Tauri IPC boundary and local persistence are in memory.
function fixture(packs, { mobile = true, tag = () => '"v"', reject = false, lane = 'main' } = {}) {
    let time = 1e12
    const now = () => time
    const core = { libraryId, endpointGeneration: 'ep', bindingRevision: 1, epoch: 1, autoCleanup: true, pubSeqByLane: {} }
    const live = new Map(packs.map(p => ['ll4/' + libraryId + '/' + lane + '/' + p.fileName, p]))
    const pending = new Map()
    const calls = { lists: 0, reads: [], deletes: [], puts: 0 }
    const bridge = {
        isTauri: true,
        async webdavListDir(_, path) {
            calls.lists++
            return { files: [...live].filter(([id]) => id.startsWith(path + '/'))
                .map(([name, p]) => ({ name, etag: tag(p), size: p.bytes.length })) }
        },
        async webdavReadBytes(_, path) {
            calls.reads.push(path)
            return { exists: live.has(path), bytes: live.get(path)?.bytes }
        },
        async webdavDeletePath(_, path, etag) {
            assert.equal(etag, '"v"')
            calls.deletes.push(path)
            return !reject && live.delete(path)
        },
        async webdavWriteBytes(_, path, bytes) {
            calls.puts++
            assert.ok(!live.has(path))
            live.set(path, { ...await decodePack(bytes), bytes, fileName: path.split('/').at(-1) })
            return { success: true }
        }
    }
    const config = { serverUrl: 'https://example.invalid/', username: 'fixture' + ++serial }
    const store = createObjectStore('webdav', config, null, bridge, { libraryId, now })
    const repo = {
        streamId: 'peer',
        ensureMeta: async () => core,
        async persistFrozenPending(row) {
            const frozen = { ...row, id: row.objectName }
            pending.set(frozen.id, frozen)
            core.pubSeqByLane[row.lane] = row.pubSeq
            return frozen
        },
        async updatePending(id, patch) { return Object.assign(pending.get(id), patch) },
        async ackPending(id) { return { acked: pending.delete(id) } },
        async receiveVerifiedPacks(rows) {
            return { appliedPacks: rows.length, appliedEntities: 0, equivocations: [],
                packResults: rows.map(p => ({ ...p, applied: true })) }
        }
    }
    const engine = new SyncV3Engine({ mobile, repo, store, now })
    async function scan() {
        const context = { core, assertHeld: async () => {}, quarantine: new Set(),
            counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0,
                corrupt: [], equivocations: [], deferred: 0 } }
        const refs = await engine.list(lane, context)
        const applied = [...live].map(([physicalId, p]) => ({
            ...p.header, sha256: p.sha256, canCompact: true, physicalId,
            appliedAt: p.header.streamId === 'peer' ? time : 1
        }))
        return { context, input: { refs, applied } }
    }
    return { store, engine, repo, core, config, now, live, pending, calls, scan, bridge, advance: () => { time += 1800000 } }
}

for (const etag of [null, 'W/"v"', 'invalid']) {
    test('WebDAV skips ineligible objects before refreshing, reading or calling native delete: ' + etag, async () => {
        const f = fixture(covered, { tag: () => etag })
        const { input, context } = await f.scan()
        await f.engine.sweepDominatedObjects('main', input, context)
        assert.equal(context.counts.cleanupLimited, true)
        assert.equal(await f.store.remove('main', input.refs[0]), false)
        assert.equal(f.store.budget.tokens, 31)
        assert.deepEqual(f.calls, { lists: 1, reads: [], deletes: [], puts: 0 })
    })
}

test('Mixed tags never orphan an undeletable direct input', async () => {
    const [a, b, c] = books
    const child = await pack(4, [a, b])
    const parent = await pack(5, [child, c])
    const f = fixture([a, b, c, child, parent], { tag: p => p === a ? null : '"v"' })
    const { input, context } = await f.scan()
    await f.engine.sweepDominatedObjects('main', input, context)
    assert.deepEqual([...f.live.values()], [a, child, parent])
    assert.ok(!f.calls.reads.some(id => id.endsWith(a.fileName)))
})

for (const reject of [false, true]) {
    test('One witness read, at most eight attempts, fair retry. Conditional refusal = ' + reject, async () => {
        const f = fixture(covered, { reject })
        for (let i = 0; i < 2; i++) {
            const { input, context } = await f.scan()
            await f.engine.sweepDominatedObjects('main', input, context)
            assert.equal(context.counts.removed, reject ? 0 : 8)
            assert.equal(context.counts.cleanupAttempts, 8)
            assert.equal(f.calls.reads.length, (i + 1) * 9)
            assert.equal(f.store.budget.tokens, 13)
            f.advance()
        }
        assert.equal(new Set(f.calls.deletes).size, 16)
    })
}

for (const [mobile, lane, spent] of [[true, 'main', 0], [false, 'main', 10], [true, 'hot', 10]]) {
    test('Compaction publishes and confirms with reserve: ' + [mobile, lane, spent], async () => {
        const f = fixture(lane === 'main' ? books : await group(48, lane), { mobile, lane })
        let previous = Infinity
        for (let round = 0; round < 2; round++) {
            if (spent) await f.store.budget.run(async () => {}, spent)
            const { input, context } = await f.scan()
            const roots = input.refs.filter(ref => !input.applied.some(w => isCovered(ref, w, context.quarantine)))
            assert.ok(roots.length < previous)
            previous = roots.length
            await f.engine.compactLane(lane, input, context)
            assert.equal(context.counts.compacted, 1)
            assert.equal(f.calls.puts, round + 1)
            assert.equal(f.pending.size, 0)
            assert.ok(f.store.budget.tokens >= 8)
            f.advance()
        }
    })
}

test('Low budget and append-only listings do not issue maintenance requests', async () => {
    for (const limited of [false, true]) {
        const f = fixture(books, { tag: () => limited ? null : '"v"' })
        if (!limited) await f.store.budget.run(async () => {}, 22)
        const { input, context } = await f.scan()
        await f.engine.compactLane('main', input, context)
        assert.equal(limited ? context.counts.cleanupLimited : context.counts.maintenanceDeferred, true)
        assert.equal(f.calls.lists, 1)
        assert.equal(f.calls.reads.length, 0)
    }
})

test('Nested maintenance requests cannot consume the foreground reserve', async () => {
    const f = fixture(books)
    const { input } = await f.scan()
    await f.store.budget.run(async () => {}, 23)
    await assert.rejects(f.store.forMaintenance().get('main', input.refs[0]), e => e.isLocalBudget)
    assert.equal(f.calls.reads.length, 0)
    await f.store.get('main', input.refs[0])
    assert.equal(f.store.budget.tokens, 7)
})

test('Cold sync reports maintenance separately and leaves the foreground store available', async () => {
    const f = fixture(books)
    const { input } = await f.scan()
    const engine = f.engine
    engine.lock = async (_id, run) => ({ acquired: true, value: await run({ assertHeld: async () => {} }) })
    Object.assign(engine.repo, {
        getAppliedObjectsForEndpoint: async (_lib, _endpoint, { lane }) => lane === 'main' ? input.applied : [],
        getPendingForEndpoint: async () => [],
        getReadyInkPacks: async () => ({ packs: [], waiting: 0 }),
        freezeLaneSnapshot: async () => null,
        setSyncOptions: async () => {},
        countRemainingWork: async () => ({ remainingDirty: 0, remainingPending: 0 })
    })
    f.core.bindingRevision = 4
    await f.store.budget.run(async () => {}, 11)
    const outcome = await engine.sync()
    assert.equal(outcome.complete, true)
    assert.equal(outcome.bindingRevision, 4)
    assert.equal(outcome.maintenanceDeferred, true)
    assert.equal(outcome.maintenanceErrors, undefined)
    assert.equal(f.calls.lists, 5)
    assert.equal(f.calls.reads.length, 0)
    const hot = await engine.sync({ hotOnly: true })
    assert.equal(hot.complete, true)
    assert.equal(hot.maintenanceDeferred, undefined)
    assert.equal(f.calls.lists, 6)
})

test('Rollback retains available capacity and an outstanding HTTP-date cooldown', async () => {
    let now = 1e12
    const wall = Date.UTC(2026, 0, 1)
    const budget = new WebDavBudget(() => now, () => wall)
    now -= 86400000
    assert.equal(budget.available(), 32)
    await assert.rejects(budget.run(async () => {
        throw new ObjectStoreError('throttled', 503, new Date(wall + 60000).toUTCString())
    }), { status: 503 })
    now -= 86400000
    await assert.rejects(budget.run(async () => {}), { isLocalBudget: true, retryAfter: '60' })
    now += 60000
    assert.equal(budget.available(), 32)
})

test('Ink closure uses only local referenced strokes, without inventing promotions or covering donors', async () => {
    const page = canonicalEntityKey(makePdfDrawingKey('book', 'revision', 0))
    const stroke = new InkEventWriter('1'.repeat(32)).create(page,
        { tool: 'marker', color: '#ffaa00', width: 3, points: [[0.3, 0.2], [0.8, 0.2]] })
    const key = keyOfInkEvent(stroke)
    const state = editEntity(EMPTY_ENTITY, 'writer', { branch: ['put', encodeInkBranch([stroke.eventId])] }).state
    const inputs = await Promise.all(Array.from({ length: 32 }, async (_, i) => {
        const enc = await encodePack({
            libraryId, lane: 'ink', streamId: 'source', pubSeq: i + 1, schemaMinor: INK_SCHEMA_MINOR,
            stateMap: new Map([[page, state]]), ink: { G: new Map(), I: new Map() }
        })
        return { ...await decodePack(enc.bytes), bytes: enc.bytes, fileName: enc.fileName }
    }))
    for (const local of [false, true]) {
        const f = fixture(inputs, { lane: 'ink', mobile: false })
        const { input, context } = await f.scan()
        f.engine.repo.getCheckpointInkEvents = async keys => {
            assert.deepEqual([...keys], [key])
            return local ? new Map([[key, stroke]]) : new Map()
        }
        await f.engine.compactLane('ink', input, context)
        assert.ok(f.store.budget.tokens >= 8)
        if (!local) {
            assert.equal(context.counts.maintenanceDeferred, true)
            assert.equal(f.calls.puts, 0)
            assert.equal(f.calls.reads.length, 15)
            continue
        }
        assert.equal(f.calls.reads.length, 13)
        const checkpoint = [...f.live.values()].find(p => p.header.height > 0)
        assert.equal(checkpoint.header.cover.exact.length, 12)
        assert.equal(checkpoint.ink.standalone, true)
        assert.deepEqual(checkpoint.ink.I.get(key), stroke)
        assert.equal(checkpoint.ink.G.size, 0)
    }
})

test('Sweep cursor persists across stores sharing an endpoint budget', async () => {
    const f = fixture(covered, { reject: true })
    const first = await f.scan()
    await f.engine.sweepDominatedObjects('main', first.input, first.context)
    assert.equal(f.calls.deletes.length, 8)
    f.advance()
    const store2 = createObjectStore('webdav', f.config, null, f.bridge, { libraryId, now: f.now })
    assert.notEqual(store2, f.store)
    assert.equal(store2.budget, f.store.budget)
    const engine2 = new SyncV3Engine({ mobile: true, repo: f.repo, store: store2, now: f.now })
    const second = await f.scan()
    await engine2.sweepDominatedObjects('main', second.input, second.context)
    assert.equal(new Set(f.calls.deletes).size, 16)
})
