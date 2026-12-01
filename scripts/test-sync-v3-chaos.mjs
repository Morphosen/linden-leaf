import assert from 'node:assert/strict'
import { checkpointPlan, deletionGrace, isDeletionWitness } from '../js/sync-v3/compactor.js'
import { findSlotConflicts, isCovered } from '../js/sync-v3/engine.js'
import { SCHEMA_MAJOR, SCHEMA_MINOR } from '../js/sync-v3/codec.js'
import { canonicalEntityKey, canonicalJson, editEntity, EMPTY_ENTITY, joinEntity, observedDotsByField } from '../js/sync-v3/kernel.js'
import { getLaneForEntityKey, makeBookKey, makeHighlightKey, makePdfDrawingKey, makeProgressKey, makeTranslationKey, projectEntityMap } from '../js/sync-v3/domain.js'

const arg = process.argv.find(value => value.startsWith('--rounds='))
const rounds = arg ? Number(arg.split('=')[1]) : 300
assert.ok(Number.isSafeInteger(rounds) && rounds > 0, 'Use --rounds=N for a positive number of rounds')

const lanes = ['main', 'hot', 'trans', 'ink']
const emptyCover = { mode: 'intervals', intervals: [] }
const original = canonicalEntityKey(makeBookKey('old-book'))
const reimport = canonicalEntityKey(makeBookKey('new-book'))
const notes = ['original-note', 'offline-note', 'new-note'].map(id => canonicalEntityKey(makeHighlightKey(id)))
const progress = canonicalEntityKey(makeProgressKey('new-book', 'verified-revision'))
const translation = canonicalEntityKey(makeTranslationKey('new-book', 'translated-edition', 'p1'))
const drawing = canonicalEntityKey(makePdfDrawingKey('new-book', 'verified-revision', 0))

const stateBytes = map => canonicalJson([...map].sort(([a], [b]) => a.localeCompare(b)))
const label = number => number.toString(16).padStart(64, '0')
function seeded(seed) {
    let n = seed >>> 0
    return max => {
        n ^= n << 13; n ^= n >>> 17; n ^= n << 5
        return (n >>> 0) % max
    }
}
function shuffle(items, draw) {
    for (let i = items.length - 1; i > 0; i--) {
        const j = draw(i + 1)
        const swap = items[i]
        items[i] = items[j]
        items[j] = swap
    }
    return items
}

class SimulatedDrive {
    constructor(draw, hits) {
        this.clock = 0
        this.objects = new Map()
        this.serial = 0
        this.draw = draw
        this.hits = hits
    }

    reserve() { return 'physical-' + ++this.serial }

    create(id, pack, faulty) {
        const known = this.objects.get(id)
        if (known) {
            assert.equal(known.pack.sha256, pack.sha256)
            this.hits.sameId++
            return true
        }
        const delay = faulty ? this.draw(4) : 0
        const row = { id, pack, visibleAt: this.clock + delay, durableAt: this.clock }
        this.objects.set(id, row)
        if (delay) this.hits.delayed++
        if (faulty && this.draw(3) === 0) {
            this.hits.lostAck++
            return false
        }
        return true
    }

    list(lane, faulty) {
        if (faulty && this.draw(9) === 0) { this.hits.rateLimited++; return { status: 429 } }
        const rows = [...this.objects.values()].filter(x => x.visibleAt <= this.clock && x.pack.header.lane === lane)
        return { status: 200, rows: shuffle(rows, this.draw) }
    }

    read(row, faulty) {
        if (!this.objects.has(row.id)) { this.hits.missing++; return { status: 404 } }
        if (faulty && this.draw(16) === 0) { this.hits.truncated++; return { status: 200, verified: false, body: 'truncated' } }
        if (faulty && this.draw(16) === 0) { this.hits.html++; return { status: 200, verified: false, body: '<html>' } }
        return { status: 200, verified: true, pack: row.pack }
    }

    compact(lane, include, makeCheckpoint) {
        const rows = [...this.objects.values()].filter(row => row.pack.header.lane === lane && include(row))
        if (!rows.length) return null
        const plan = checkpointPlan(rows.map(row => row.pack))
        if (!plan) return null
        const witness = makeCheckpoint(lane, plan)
        const witnessId = this.reserve()
        this.create(witnessId, witness, false)
        // This simulator owns these in-memory records. The clock advances
        // explicitly so no deletion can race an unobserved grace period.
        this.clock += deletionGrace(rows.length)
        for (const row of rows) {
            assert.ok(this.objects.has(witnessId))
            assert.ok(this.clock - this.objects.get(witnessId).durableAt >= deletionGrace(rows.length))
            assert.ok(isDeletionWitness(witness, row.pack))
            this.objects.delete(row.id)
        }
        return rows[0]
    }
}

function round(seed, hits) {
    const draw = seeded(seed ^ 0x9e3779b9)
    const drive = new SimulatedDrive(draw, hits)
    let serial = 0
    const durable = new Map()
    const clients = Array.from({ length: 3 }, (_, index) => ({
        actor: 'actor-' + index, stream: 'stream-' + index, seen: [], seq: 0, state: new Map(), pending: null
    }))
    const [a, b, c] = clients
    const fixture = {
        book: { title: 'A book', format: 'epub' },
        anchor: { text: 'persist this quote', cfi: '/6/2' }
    }
    const edit = (client, key, patch, observed = null) => {
        const next = editEntity(client.state.get(key) || EMPTY_ENTITY, client.actor, patch, observed).state
        client.state.set(key, next)
        durable.set(key, joinEntity(durable.get(key) || EMPTY_ENTITY, next))
    }
    const pack = (client, lane, stateMap, extra = {}) => ({
        header: {
            libraryId: 'test', epoch: 1, lane, streamId: client.stream, pubSeq: ++client.seq,
            schemaMajor: SCHEMA_MAJOR, schemaMinor: SCHEMA_MINOR, height: extra.height || 0,
            cover: extra.cover || emptyCover, blobs: []
        },
        stateMap, sha256: label(++serial), canCompact: true
    })
    const checkpoint = (lane, plan) => pack(c, lane, plan.stateMap, plan)
    const flush = (client, lane, keys, faulty = true) => {
        const map = new Map(keys.map(key => {
            assert.equal(getLaneForEntityKey(key), lane)
            return [key, client.state.get(key)]
        }))
        const next = { id: drive.reserve(), pack: pack(client, lane, map) }
        client.pending = next
        if (drive.create(next.id, next.pack, faulty)) client.pending = null
        return next
    }
    const pull = (client, selected, faulty) => {
        for (const lane of selected) {
            const response = drive.list(lane, faulty)
            if (response.status !== 200) continue
            const listed = response.rows.map(row => ({ ...row.pack.header, sha256: row.pack.sha256 }))
            const quarantine = findSlotConflicts(listed, client.seen)
            for (const row of response.rows.sort((x, y) => y.pack.header.height - x.pack.header.height)) {
                const digest = row.pack.sha256
                if (client.seen.some(item => item.sha256 === digest)) continue
                const descriptor = { ...row.pack.header, sha256: digest }
                if (client.seen.some(item => isCovered(descriptor, item, quarantine))) continue
                const result = drive.read(row, faulty)
                if (result.status !== 200 || !result.verified) continue
                for (const [key, state] of result.pack.stateMap) {
                    client.state.set(key, joinEntity(client.state.get(key) || EMPTY_ENTITY, state))
                }
                client.seen.push({ ...row.pack.header, sha256: digest, canCompact: row.pack.canCompact })
            }
        }
    }

    edit(a, original, { presence: ['put', true], coreMeta: ['put', fixture.book] })
    edit(a, notes[0], {
        presence: ['put', true], bookRef: ['put', { bookGen: 'old-book' }],
        anchor: ['put', fixture.anchor], note: ['put', 'the original note']
    })
    const root = flush(a, 'main', [original, notes[0]], false)
    pull(b, ['main'], false)
    const seenNote = observedDotsByField(b.state.get(notes[0]), ['note'])

    edit(a, original, { presence: ['remove'] })
    edit(a, reimport, { presence: ['put', true], coreMeta: ['put', fixture.book] })
    const deletion = flush(a, 'main', [original, reimport])
    edit(b, notes[1], {
        presence: ['put', true], bookRef: ['put', { bookGen: 'old-book' }],
        anchor: ['put', fixture.anchor], note: ['put', 'offline note']
    })
    edit(b, notes[0], { note: ['put', 'edited offline'] }, seenNote)
    const retry = flush(b, 'main', notes.slice(0, 2))
    // Crash after persistence. The new process changes its writer and
    // transport identities and keeps the existing immutable request record.
    b.actor = 'actor-b-after-restart'
    b.stream = 'stream-b-after-restart'
    b.seq = 0
    assert.ok(drive.create(retry.id, retry.pack, false))

    edit(a, notes[2], {
        presence: ['put', true], bookRef: ['put', { bookGen: 'new-book' }],
        anchor: ['put', fixture.anchor], note: ['put', 'note on the new generation']
    })
    flush(a, 'main', [notes[2]])
    edit(a, progress, { position: ['put', { contentVersion: 'verified-revision', fraction: 0.62, page: 4 }] })
    edit(b, progress, { position: ['put', { contentVersion: 'verified-revision', fraction: 0.15, page: 1 }] })
    flush(a, 'hot', [progress])
    flush(b, 'hot', [progress])
    edit(b, translation, { variantMeta: ['put', { chapterSourceKey: 'chapter-1' }], human: ['put', { translation: 'reviewed' }] })
    flush(b, 'trans', [translation])
    edit(c, drawing, { branch: ['put', { strokes: [{ id: 's1', tool: 'pen', points: [[0, 0]] }] }] })
    flush(c, 'ink', [drawing])
    drive.create(drive.reserve(), retry.pack, false) // Drive same-name twin with a different physical ID
    hits.twins++

    // An older reader listed an object just as the test backend installed
    // a complete witness. A 404 never becomes a causal deletion.
    const early = drive.objects.get(root.id)
    for (const client of shuffle([...clients], draw)) pull(client, shuffle([...lanes], draw), true)
    const removed = drive.compact('main', () => true, checkpoint)
    assert.ok(removed && !drive.objects.has(deletion.id))
    assert.equal(drive.read(early, true).status, 404)
    drive.clock += 10
    for (const lane of lanes.slice(1)) drive.compact(lane, () => true, checkpoint)
    for (const client of clients) pull(client, ['main', 'hot', 'trans', 'ink'], false)

    const expected = stateBytes(durable)
    for (const client of clients) assert.equal(stateBytes(client.state), expected, 'replicas differ at seed ' + seed)
    const projected = projectEntityMap(a.state, { requireSurvivingParent: true })
    assert.deepEqual(projected.booksMeta.map(book => book.id), ['new-book'])
    assert.equal(projected.highlights.length, 1)
    assert.equal(projected.orphanRecovery.highlights.length, 2)
    assert.equal(projected.chapterTranslations[0]?.paragraphs[0]?.translation, 'reviewed')
    assert.equal(projected.pdfDrawings[0]?.strokes.length, 1)
    assert.equal(drive.objects.size, 4, 'unexpected immutable objects at seed ' + seed)
}

const hits = { lostAck: 0, delayed: 0, sameId: 0, rateLimited: 0, truncated: 0, html: 0, missing: 0, twins: 0 }
const start = performance.now()
for (let seed = 1; seed <= rounds; seed++) round(seed, hits)
if (rounds >= 300) for (const [fault, count] of Object.entries(hits)) assert.ok(count, 'Fault not exercised: ' + fault)
console.log('EP-SCK+ chaos: ' + rounds + ' deterministic rounds passed in ' + ((performance.now() - start) / 1000).toFixed(2) + 's.')
console.log('Faults exercised:', JSON.stringify(hits))
