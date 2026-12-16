// scripts/test-sync-invariants.mjs
// Stage 0-5 Sync Architecture Invariant & Fault-Injection Regression Suite.
// Verifies the core safety, convergence, UI, and I/O invariants across Sync v4.

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'

import { EMPTY_ENTITY, canonicalEntityKey, editEntity, joinEntity, packMapsEqual } from '../js/sync-v3/kernel.js'
import { decodePack, encodePack, sha256Hex } from '../js/sync-v3/codec.js'
import { makeBookKey, makeHighlightKey, makeProgressKey, projectEntityMap } from '../js/sync-v3/domain.js'
import { checkpointPlan } from '../js/sync-v3/compactor.js'
import { SyncController } from '../js/sync-controller.js'

const browser = process.env.LINDEN_CHROMIUM_PATH || [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome'
].find(existsSync)

test('Invariant 4/7 (Node): manual cancel and late outcome cannot corrupt syncState or wrong endpoint', async () => {
    const makeCfg = (overrides = {}) => ({
        enabled: true,
        providerType: 'webdav',
        serverType: 'custom',
        serverUrl: 'https://a.invalid/dav/',
        username: 'alice',
        password: 'pw',
        remoteDir: 'LibA',
        confirmedEndpoint: 'v2:webdav:https://a.invalid/dav/|alice|LibA',
        confirmedEndpoints: ['v2:webdav:https://a.invalid/dav/|alice|LibA'],
        syncState: 'synced',
        lastSyncedEndpoint: 'v2:webdav:https://a.invalid/dav/|alice|LibA',
        lastCompleteSyncAt: 1000,
        lastSyncTime: 1000,
        ...overrides
    })

    const prevDoc = globalThis.document
    globalThis.document = {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => []
    }
    try {
        // 1. Cancelling first-sync confirmation must restore prior syncState instead of leaving "syncing"
        const cancelApp = {
            dialogs: {
                showConfirmDialog: async () => false,
                showToast() {}
            },
            updateUserProfileDisplay() {},
            bookshelf: { dom: {}, shelfCategory: 'all' }
        }
        const ctrlCancel = new SyncController(cancelApp)
        ctrlCancel.syncConfig = makeCfg({
            confirmedEndpoint: null,
            confirmedEndpoints: [],
            lastCompleteSyncAt: null,
            lastSyncTime: null,
            lastSyncedEndpoint: null,
            syncState: null
        })
        ctrlCancel.dom = {}
        ctrlCancel.getSyncConfigFromUI = () => ({ ...ctrlCancel.syncConfig })
        ctrlCancel.saveSyncConfig = async patch => {
            ctrlCancel.syncConfig = { ...ctrlCancel.syncConfig, ...patch }
            return true
        }
        ctrlCancel.prepareFirstSync = async () => ({ shouldProceed: false, cancelled: true })
        await ctrlCancel.triggerManualSync()
        assert.notEqual(
            ctrlCancel.syncConfig.syncState,
            'syncing',
            'Cancelling manual first sync must not leave syncConfig.syncState stuck on syncing'
        )
    } finally {
        if (prevDoc === undefined) delete globalThis.document
        else globalThis.document = prevDoc
    }

    // 2. Late applySyncOutcome from endpoint A must not overwrite state once active endpoint is B
    const ctrlSwitch = new SyncController({
        dialogs: { showToast() {} },
        updateUserProfileDisplay() {},
        bookshelf: { dom: {}, shelfCategory: 'all' }
    })
    const epA = 'v2:webdav:https://a.invalid/dav/|alice|LibA'
    const epB = 'v2:webdav:https://b.invalid/dav/|bob|LibB'
    ctrlSwitch.syncConfig = makeCfg({
        serverUrl: 'https://b.invalid/dav/',
        username: 'bob',
        remoteDir: 'LibB',
        confirmedEndpoint: epB,
        confirmedEndpoints: [epA, epB],
        lastSyncedEndpoint: epB,
        lastCompleteSyncAt: 5000,
        lastSyncTime: 5000,
        syncState: 'synced'
    })
    const stalePatch = ctrlSwitch.applySyncOutcome(
        { success: true, complete: true, pendingBookUploads: 0, stats: {} },
        { endpointIdentity: epA, summaryStr: 'stale A', now: 9999 }
    )
    assert.equal(stalePatch.lastSyncedEndpoint, undefined, 'Stale outcome for A must not mutate B config')
    assert.equal(stalePatch.lastCompleteSyncAt, undefined, 'Stale outcome for A must not advance B lastCompleteSyncAt')
})

test('Invariant 8/9 (Node): 20-cycle multi-writer compaction keeps packet size flat and converges with offline deletes', async () => {
    const libraryId = 'lib_long_lived_inv'
    const bookKey = canonicalEntityKey(makeBookKey('bk_long'))
    const hlKeepKey = canonicalEntityKey(makeHighlightKey('hl_keep'))
    const hlDelKey = canonicalEntityKey(makeHighlightKey('hl_del'))

    let devA = new Map([
        [bookKey, editEntity(EMPTY_ENTITY, 'devA', { presence: ['put', true], coreMeta: ['put', { title: 'Long Book', format: 'epub' }] }).state],
        [hlKeepKey, editEntity(EMPTY_ENTITY, 'devA', { presence: ['put', true], bookRef: ['put', { bookGen: 'bk_long' }], note: ['put', 'init'] }).state],
        [hlDelKey, editEntity(EMPTY_ENTITY, 'devA', { presence: ['put', true], bookRef: ['put', { bookGen: 'bk_long' }], note: ['put', 'remove-me'] }).state]
    ])
    let devB = new Map([...devA.entries()])

    // Device B goes offline and deletes hlDelKey while editing hlKeepKey
    devB.set(hlDelKey, editEntity(devB.get(hlDelKey), 'devB', { presence: ['remove'], note: ['remove'] }).state)
    devB.set(hlKeepKey, editEntity(devB.get(hlKeepKey), 'devB', { note: ['put', 'offline-edit-kept'] }).state)

    const cloudPacks = []
    for (let i = 1; i <= 20; i++) {
        devA.set(hlKeepKey, editEntity(devA.get(hlKeepKey), 'devA', { note: ['put', `step-${i}`] }).state)
        const pack = await encodePack({
            libraryId,
            lane: 'main',
            streamId: 'a0000000000000000000000000000001',
            pubSeq: i,
            height: 0,
            cover: [],
            stateMap: new Map([[hlKeepKey, devA.get(hlKeepKey)]])
        })
        cloudPacks.push(pack)
    }

    assert.ok(cloudPacks[19].bytes.byteLength < 1024, `Expected flat incremental pack size, got ${cloudPacks[19].bytes.byteLength}`)

    const decodedInputs = await Promise.all(cloudPacks.map(p => decodePack(p.bytes)))
    const ckpt = checkpointPlan(decodedInputs, new Set())
    assert.ok(ckpt && ckpt.stateMap.size >= 1 && ckpt.height >= 1)

    const oracle = new Map()
    for (const key of new Set([...devA.keys(), ...devB.keys()])) {
        oracle.set(key, joinEntity(devA.get(key) || EMPTY_ENTITY, devB.get(key) || EMPTY_ENTITY))
    }
    const oracleReverse = new Map()
    for (const key of new Set([...devA.keys(), ...devB.keys()])) {
        oracleReverse.set(key, joinEntity(devB.get(key) || EMPTY_ENTITY, devA.get(key) || EMPTY_ENTITY))
    }
    assert.equal(packMapsEqual(oracle, oracleReverse), true)
    assert.equal(oracle.get(hlDelKey)?.P?.some(d => d[2] === 'presence') || false, false, 'Offline delete on B must stay deleted')
    const proj = projectEntityMap(oracle)
    assert.equal(proj.highlights.length, 1)
    assert.ok(proj.highlights[0].note === 'offline-edit-kept' || proj.highlights[0].note === 'step-20')
})

test('Stage 5 (Node): seeded 3-device 250-op fault-injection converges with delayed visibility, duplicates, dropped ACKs, and checkpoints', async () => {
    const mulberry32 = seed => {
        let a = seed >>> 0
        return () => {
            a |= 0
            a = (a + 0x6D2B79F5) | 0
            let t = Math.imul(a ^ (a >>> 15), 1 | a)
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296
        }
    }
    const rng = mulberry32(0x51a7c4)
    const libraryId = 'lib_3dev_prop'
    const actors = ['actor_dev0', 'actor_dev1', 'actor_dev2']
    const replicas = [new Map(), new Map(), new Map()]
    const oracle = new Map()
    const pubSeq = [0, 0, 0]
    const dirty = [new Set(), new Set(), new Set()]
    const pendingInflight = [] // { targetTick, pack, decoded }
    const compactedHashes = new Set()
    const publishedLog = []

    const bookIds = ['bk_1', 'bk_2', 'bk_3']
    const hlIds = ['hl_1', 'hl_2', 'hl_3', 'hl_4']

    const applyLocal = (devIdx, entityKey, patch) => {
        const key = canonicalEntityKey(entityKey)
        const cur = replicas[devIdx].get(key) || EMPTY_ENTITY
        const { state } = editEntity(cur, actors[devIdx], patch)
        replicas[devIdx].set(key, state)
        oracle.set(key, joinEntity(oracle.get(key) || EMPTY_ENTITY, state))
        dirty[devIdx].add(key)
    }

    const deliverPackTo = (devIdx, decoded) => {
        for (const [key, remoteState] of decoded.stateMap.entries()) {
            replicas[devIdx].set(key, joinEntity(replicas[devIdx].get(key) || EMPTY_ENTITY, remoteState))
        }
    }

    for (let tick = 1; tick <= 250; tick++) {
        const dev = Math.floor(rng() * 3)
        const opRoll = rng()
        const bId = bookIds[Math.floor(rng() * bookIds.length)]
        if (opRoll < 0.25) {
            if (rng() < 0.15) {
                applyLocal(dev, makeBookKey(bId), { presence: ['remove'] })
            } else {
                applyLocal(dev, makeBookKey(bId), {
                    presence: ['put', true],
                    coreMeta: ['put', { title: `Title-${tick}`, format: 'epub' }],
                    rating: ['put', Math.floor(rng() * 5) + 1]
                })
            }
        } else if (opRoll < 0.50) {
            const hId = hlIds[Math.floor(rng() * hlIds.length)]
            if (rng() < 0.2) {
                applyLocal(dev, makeHighlightKey(hId), { presence: ['remove'], note: ['remove'] })
            } else {
                applyLocal(dev, makeHighlightKey(hId), {
                    presence: ['put', true],
                    bookRef: ['put', { bookGen: bId }],
                    note: ['put', `note-${dev}-${tick}`]
                })
            }
        } else if (opRoll < 0.75) {
            applyLocal(dev, makeProgressKey(bId, 'rev1'), {
                position: ['put', { percentage: Math.round(rng() * 100), updatedAt: tick * 100 }]
            })
        } else {
            applyLocal(dev, makeBookKey(bId), {
                presence: ['put', true],
                asset: ['put', { size: 1024 + dev, hash: `h_${dev}_${tick}`, chunks: [{ digest: `c_${dev}`, size: 1024 }] }]
            })
        }

        // Publish with random dropped-ACK simulation (keep dirty when ACK dropped)
        if (dirty[dev].size > 0 && rng() < 0.65) {
            const stateMap = new Map([...dirty[dev]].map(k => [k, replicas[dev].get(k)]))
            const pack = await encodePack({
                libraryId,
                lane: 'main',
                streamId: `s000000000000000000000000000000${dev + 1}`,
                pubSeq: ++pubSeq[dev],
                height: 0,
                cover: [],
                stateMap
            })
            const decoded = await decodePack(pack.bytes)
            decoded.sha256 = pack.sha256 || await sha256Hex(pack.bytes)
            publishedLog.push(decoded)
            const dropAck = rng() < 0.2
            if (!dropAck) dirty[dev].clear()
            // Delayed visibility to peers; sometimes duplicate delivery
            for (let peer = 0; peer < 3; peer++) {
                if (peer === dev) continue
                const delay = Math.floor(rng() * 8)
                pendingInflight.push({ targetTick: tick + delay, peer, decoded })
                if (rng() < 0.2) pendingInflight.push({ targetTick: tick + delay + 2, peer, decoded })
            }
        }

        // Deliver ready inflight packs out-of-order
        for (let i = pendingInflight.length - 1; i >= 0; i--) {
            if (pendingInflight[i].targetTick <= tick) {
                const { peer, decoded } = pendingInflight[i]
                pendingInflight.splice(i, 1)
                deliverPackTo(peer, decoded)
            }
        }

        // Periodic bounded direct-input checkpointing every 40 ticks
        const uncompacted = publishedLog.filter(p => !compactedHashes.has(p.sha256))
        if (tick % 40 === 0 && uncompacted.length >= 2) {
            const batch = uncompacted.slice(0, 64)
            const ckpt = checkpointPlan(batch, compactedHashes, { maxDirectInputs: 64 })
            if (ckpt) {
                assert.equal(ckpt.cover.mode, 'exact')
                assert.ok(ckpt.cover.exact.length <= 64, `Checkpoint direct-input cover exceeded 64: ${ckpt.cover.exact.length}`)
                const ckptPack = await encodePack({
                    libraryId,
                    lane: 'main',
                    streamId: 'c0000000000000000000000000000001',
                    pubSeq: Math.floor(tick / 40),
                    height: ckpt.height,
                    cover: ckpt.cover,
                    stateMap: ckpt.stateMap
                })
                const ckptDecoded = await decodePack(ckptPack.bytes)
                ckptDecoded.sha256 = ckptPack.sha256 || await sha256Hex(ckptPack.bytes)
                for (const [,,, sha] of ckpt.cover.exact) compactedHashes.add(sha)
                for (let peer = 0; peer < 3; peer++) deliverPackTo(peer, ckptDecoded)
            }
        }
    }

    // Drain remaining inflight & final unacked packs across all 3 replicas
    for (const item of pendingInflight) deliverPackTo(item.peer, item.decoded)
    for (let dev = 0; dev < 3; dev++) {
        for (const [key, state] of replicas[dev].entries()) {
            for (let peer = 0; peer < 3; peer++) {
                if (peer !== dev) replicas[peer].set(key, joinEntity(replicas[peer].get(key) || EMPTY_ENTITY, state))
            }
        }
    }

    assert.equal(packMapsEqual(replicas[0], oracle), true, 'Replica 0 diverged from join oracle after 250-op fault injection')
    assert.equal(packMapsEqual(replicas[1], oracle), true, 'Replica 1 diverged from join oracle after 250-op fault injection')
    assert.equal(packMapsEqual(replicas[2], oracle), true, 'Replica 2 diverged from join oracle after 250-op fault injection')
    assert.deepEqual(projectEntityMap(replicas[0]).booksMeta, projectEntityMap(replicas[1]).booksMeta)
})

test('Stage 5 (Node): SyncController coalesces rapid hot progress writes and flushes on reader close', async () => {
    const calls = []
    const ctrl = new SyncController({
        dialogs: { showToast() {} },
        updateUserProfileDisplay() {},
        bookshelf: { dom: {}, shelfCategory: 'all' }
    })
    ctrl.syncConfig = {
        enabled: true,
        providerType: 'webdav',
        serverUrl: 'https://a.invalid/dav/',
        username: 'u',
        password: 'p',
        remoteDir: 'Lib'
    }
    ctrl.triggerSilentBackgroundSync = async opts => {
        calls.push(opts)
        return { success: true }
    }

    for (let i = 0; i < 5; i++) {
        assert.equal(ctrl.scheduleHotProgressSync('bk_coalesce', { debounceMs: 40, maxWaitMs: 300 }), true)
    }
    assert.equal(calls.length, 0, 'Rapid hot progress updates should wait for coalesce window')
    await new Promise(r => setTimeout(r, 90))
    assert.equal(calls.length, 1, `5 rapid relocates should coalesce into 1 hot sync, got ${calls.length}`)
    assert.deepEqual(calls[0], { hotOnly: true, bookGen: 'bk_coalesce', bypassCooldown: true })

    // Reader close flushes immediately without waiting 3.5s debounce
    ctrl.scheduleHotProgressSync('bk_flush', { debounceMs: 5000, maxWaitMs: 30000 })
    const flushed = await ctrl.flushHotProgressSync({ bookGen: 'bk_flush' })
    assert.equal(flushed, 1)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], { hotOnly: true, bookGen: 'bk_flush', bypassCooldown: true })
    ctrl._clearHotProgressTimers()
})

test('Batch 0 (Node): publishPending >30min stream replacement allocates new streamId and preserves frozenDirtyRevs', async () => {
    const { SyncV3Engine } = await import('../js/sync-v3/engine.js')
    const { VERIFIED_DELETE } = await import('../js/sync-v3/transport.js')
    const libraryId = 'lib_retry_stream'
    const bkKey = canonicalEntityKey(makeBookKey('bk_retry'))
    const st = editEntity(EMPTY_ENTITY, 'devA', { presence: ['put', true], coreMeta: ['put', { title: 'Retry Book', format: 'epub' }] }).state
    const initialPack = await encodePack({
        libraryId, lane: 'main', streamId: 'oldstream00000000000000000000001', pubSeq: 1, height: 0,
        stateMap: new Map([[bkKey, st]])
    })
    const core = {
        libraryId, libraryUid: libraryId, endpointGeneration: 'ep_retry', bindingRevision: 1, epoch: 1,
        pubSeqByLane: { main: 1, hot: 0, trans: 0, ink: 0 }, quarantinedStreams: []
    }
    const frozenDirtyRevs = [{ entityKey: bkKey, stateRev: 7 }]
    const pendingStore = new Map()
    const ackedIds = []
    let persistedReplacement = null
    const uploaded = new Map()
    const mockRepo = {
        streamId: 'oldstream00000000000000000000001',
        async ensureMeta() { return core },
        async persistFrozenPending(rec) {
            const row = { id: 'p_rep_' + rec.pubSeq, ...rec, status: 'FROZEN' }
            pendingStore.set(row.id, row)
            persistedReplacement = row
            return row
        },
        async updatePending(id, patch) {
            const next = { ...(pendingStore.get(id) || {}), ...patch }
            pendingStore.set(id, next)
            return next
        },
        async receiveVerifiedPacks(packs, opts) {
            if (opts?.ackPendingId) ackedIds.push(opts.ackPendingId)
            return { appliedPacks: packs.length, appliedEntities: 1, equivocations: [], anomalies: [], packResults: packs.map(p => ({ ...p, applied: true })), ackResult: { acked: true } }
        },
        async ackPending(id) { ackedIds.push(id); return { acked: true } }
    }
    const mockStore = {
        libraryId, deletePolicy: VERIFIED_DELETE,
        async list() { return [] },
        async get(_l, ref) { return uploaded.get(ref.name || ref.id) || null },
        async reserve(_l, name) { return name },
        async put(_l, name, bytes) { uploaded.set(name, bytes); return { id: name, name } }
    }
    const nowMs = 60 * 60 * 1000
    const engine = new SyncV3Engine({ repo: mockRepo, store: mockStore, now: () => nowMs })
    const oldPending = {
        id: 'p_old_1', libraryId, endpointGeneration: 'ep_retry', epoch: 1, lane: 'main',
        streamId: 'oldstream00000000000000000000001', pubSeq: 1, height: 0,
        objectName: initialPack.fileName, bytes: initialPack.bytes, sha256: initialPack.sha256,
        frozenDirtyRevs, attemptedAt: nowMs - 31 * 60 * 1000, retryCount: 2, purpose: 'data'
    }
    pendingStore.set(oldPending.id, oldPending)
    const context = {
        core, quarantine: new Set(), signal: new AbortController().signal, assertHeld: async () => {},
        counts: { appliedPacks: 0, appliedEntities: 0, published: 0, compacted: 0, removed: 0, deferred: 0, corrupt: [], equivocations: [] }
    }
    const res = await engine.publishPending(oldPending, { refs: [], applied: [] }, context)
    assert.ok(res, 'Replacement publication should succeed after 30 min retry threshold')
    assert.ok(persistedReplacement, 'Expected replacement pending record to be persisted')
    assert.notEqual(persistedReplacement.streamId, oldPending.streamId, 'Replacement must use a fresh streamId')
    assert.equal(persistedReplacement.replacesId, oldPending.id, 'Replacement must supersede old pending ID')
    assert.deepEqual(persistedReplacement.frozenDirtyRevs, frozenDirtyRevs, 'Replacement must preserve frozenDirtyRevs')
    assert.equal(ackedIds.length, 1, 'Should acknowledge replacement exactly once')
})

test('Invariants 1, 3, 5, 6, 8 (Edge Real IndexedDB & DOM): scope race, full rebuild, Escape focus, cleanup retain, single chunk read', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const rootDir = join(import.meta.dirname, '..')
    const profile = await mkdtemp(join(tmpdir(), 'linden-invariants-'))
    const mimeMap = {
        '.html': 'text/html',
        '.js': 'application/javascript',
        '.mjs': 'application/javascript',
        '.css': 'text/css',
        '.json': 'application/json'
    }
    const davBuckets = { A: new Map(), B: new Map() }
    let releaseProbeA = null
    const probePausedPromise = new Promise(res => { releaseProbeA = res })
    let markProbeStartedA = null
    const probeStartedPromise = new Promise(res => { markProbeStartedA = res })
    let pausedProbeOnce = false
    let finish
    const resultPromise = new Promise(r => { finish = r })

    const davXml = (prefix, keys) => {
        const items = keys.map(k => `<D:response><D:href>${prefix}${k}</D:href><D:propstat><D:prop><D:getcontentlength>${davBuckets[prefix.includes('/davA/') ? 'A' : 'B'].get(k)?.byteLength || 0}</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`).join('')
        return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items}</D:multistatus>`
    }

    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            res.end(html)
            return
        }
        if (u.pathname === '/__wait_probe_a') {
            await probeStartedPromise
            res.writeHead(200); res.end('ok'); return
        }
        if (u.pathname === '/__release_probe_a') {
            releaseProbeA?.()
            res.writeHead(200); res.end('ok'); return
        }
        if (u.pathname === '/__bucket_a_dump') {
            const entries = [...davBuckets.A.entries()].map(([k, v]) => [k, Buffer.from(v).toString('base64')])
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(entries))
            return
        }
        if (u.pathname === '/result') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8'))
            res.writeHead(200); res.end('ok'); return
        }
        if (u.pathname.startsWith('/davPaginated/') || u.pathname.startsWith('/davPaginatedCycle/') || u.pathname.startsWith('/davTrunc/')) {
            if (req.method !== 'PROPFIND') { res.writeHead(200); res.end(); return }
            if (u.pathname.startsWith('/davTrunc/')) {
                res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
                res.end('<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/davTrunc/LibP/ll4/lib_p/main/a.ll4</D:href><D:propstat><D:prop><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response><D:truncated>true</D:truncated></D:multistatus>')
                return
            }
            if (u.pathname.startsWith('/davPaginatedCycle/')) {
                res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8', 'X-Next-Page-Token': 'loop_tok' })
                res.end('<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/davPaginatedCycle/LibP/ll4/lib_p/main/a.ll4</D:href><D:propstat><D:prop><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>')
                return
            }
            const basePrefix = '/davPaginated/LibP/ll4/lib_p/main/'
            const tok = u.searchParams.get('pageToken') || req.headers['x-page-token'] || ''
            const cur = u.searchParams.get('cursor') || ''
            if (cur === 'p3') {
                res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
                res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${basePrefix}p3.ll4</D:href><D:propstat><D:prop><D:getcontentlength>30</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`)
                return
            }
            if (tok === 'tok_2') {
                res.writeHead(207, {
                    'Content-Type': 'application/xml; charset=utf-8',
                    Link: `<${basePrefix}?cursor=p3>; rel="next"`
                })
                res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${basePrefix}p2.ll4</D:href><D:propstat><D:prop><D:getcontentlength>20</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`)
                return
            }
            res.writeHead(207, {
                'Content-Type': 'application/xml; charset=utf-8',
                'X-Next-Page-Token': 'tok_2'
            })
            res.end(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${basePrefix}p1.ll4</D:href><D:propstat><D:prop><D:getcontentlength>10</D:getcontentlength></D:prop></D:propstat></D:response></D:multistatus>`)
            return
        }
        if (u.pathname.startsWith('/davA/') || u.pathname.startsWith('/davB/')) {
            const isA = u.pathname.startsWith('/davA/')
            const bucket = isA ? davBuckets.A : davBuckets.B
            const prefix = isA ? '/davA/' : '/davB/'
            const rel = decodeURIComponent(u.pathname.slice(prefix.length))
            const chunks = []
            for await (const c of req) chunks.push(c)
            const body = Buffer.concat(chunks)
            if (req.method === 'PROPFIND') {
                if (isA && !pausedProbeOnce) {
                    pausedProbeOnce = true
                    markProbeStartedA?.()
                    await probePausedPromise
                }
                const listed = [...bucket.keys()].filter(k => k.startsWith(rel.replace(/\/+$/, '')))
                res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' })
                res.end(davXml(prefix, listed))
                return
            }
            if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return }
            if (req.method === 'PUT') { bucket.set(rel, body); res.writeHead(201); res.end(); return }
            if (req.method === 'GET' || req.method === 'HEAD') {
                const val = bucket.get(rel)
                if (!val) { res.writeHead(404); res.end(); return }
                res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
                res.end(req.method === 'HEAD' ? undefined : val)
                return
            }
            if (req.method === 'DELETE') { bucket.delete(rel); res.writeHead(204); res.end(); return }
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            const ext = fp.slice(fp.lastIndexOf('.'))
            const data = await readFile(fp)
            res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' })
            res.end(data)
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8">
    <script>
        window.addEventListener('error', e => {
            fetch('/result', { method: 'POST', body: 'WIN_ERR: ' + (e.error?.stack || e.message) })
        })
        window.addEventListener('unhandledrejection', e => {
            fetch('/result', { method: 'POST', body: 'UNHANDLED_REJ: ' + (e.reason?.stack || e.reason?.message || String(e.reason)) })
        })
    </script>
    <script type="module">
        const failures = []
        function check(cond, msg) { if (!cond) failures.push(msg) }
        const withTimeout = (p, ms, label) => Promise.race([
            p,
            new Promise((_, rej) => setTimeout(() => rej(new Error('Timeout: ' + label)), ms))
        ])
        function reqAsync(req) {
            return new Promise((res, rej) => {
                req.onsuccess = () => res(req.result)
                req.onerror = () => rej(req.error)
            })
        }

        try {
            const db = await import('/js/db.js')
            const { decodePack, encodePack, sha256Hex } = await import('/js/sync-v3/codec.js')
            const { canonicalEntityKey } = await import('/js/sync-v3/kernel.js')
            const { makeBookKey, projectEntityMap } = await import('/js/sync-v3/domain.js')
            const { processSnapshotCleanupQueue } = await import('/js/sync-v3/local-state.js')
            const { executeSyncLifecycle, bindSyncEndpoint } = await import('/js/syncEngine.js')
            const { prepareBookAsset, uploadAssetReferences } = await import('/js/sync-v3/assets.js')
            const { createObjectStore } = await import('/js/sync-v3/transport.js')
            const { queryActiveConflicts } = await import('/js/sync-v3/conflicts.js')
            const { SyncV3Controls } = await import('/js/sync-v3/ui.js')
            const { EMPTY_ENTITY, editEntity } = await import('/js/sync-v3/kernel.js')
            const { DesktopSettingsPage } = await import('/js/desktop-settings-page.js')

            const d = await db.openDB()
            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_inv_edge' })
            await repo.ensureMeta()

            // A. Invariant 1: scope-change-during-first-probe must upload 0 bytes from B into A
            const cfgA = { enabled: true, providerType: 'webdav', serverType: 'custom', serverUrl: location.origin + '/davA/', username: 'uA', password: 'pA', remoteDir: 'LibA' }
            const cfgB = { enabled: true, providerType: 'webdav', serverType: 'custom', serverUrl: location.origin + '/davB/', username: 'uB', password: 'pB', remoteDir: 'LibB' }
            const mkProv = url => ({
                id: 'webdav',
                endpoint: url,
                async authenticate() { return { success: true } },
                async readFile() { return { missing: true } }
            })
            const connect = async config => {
                const provider = mkProv(config.serverUrl)
                const { ticket } = await bindSyncEndpoint(config, { provider })
                return bindSyncEndpoint(config, { provider, ticket, selectedLibraryUid: '__new__' })
            }
            const { SyncController } = await import('/js/sync-controller.js')
            const controller = new SyncController({ dialogs: { showToast: () => {} } })
            const panel = document.createElement('section')
            panel.innerHTML = '<button id="sync-v3-choose-library"></button><div id="sync-library-options"></div>'
            document.body.appendChild(panel)
            controller.syncConfig = cfgB
            controller.getSyncConfigFromUI = () => cfgB
            let configWrites = 0
            controller.saveSyncConfig = async () => { configWrites++; return true }
            const originalCore = await repo.ensureMeta()
            const prep = await controller.prepareFirstSync(cfgB, { provider: mkProv(cfgB.serverUrl), isManual: true })
            check(prep.needsLibraryChoice && controller.pendingRemoteLibraries.empty, 'A blank replica must preview an independent publish')
            const cancel = panel.querySelector('.dset-inline-actions .btn-secondary-action')
            check(cancel && !document.querySelector('dialog[open]'), 'Connection choices must be inline and cancellable')
            cancel.click()
            await new Promise(resolve => setTimeout(resolve, 0))
            const cancelled = await repo.ensureMeta()
            check(!cancelled.pendingBinding && configWrites === 0 && cancelled.endpointGeneration === originalCore.endpointGeneration,
                'Cancelling the first connection changed local state')
            const interrupted = await repo.beginBinding('interrupted', cancelled)
            const restarted = new SyncController(controller.app)
            await restarted.syncV3Controls.refresh('webdav')
            const oldCancel = panel.querySelector('#sync-library-options button')
            check(oldCancel, 'A restarted controller must offer cancellation without cloud access')
            const newer = await repo.beginBinding('newer', interrupted)
            oldCancel.click()
            const latest = await repo.ensureMeta()
            check(latest.pendingBinding?.endpointGeneration === 'newer', 'Stale cancellation crossed windows')
            await restarted.syncV3Controls.refresh('webdav')
            panel.querySelector('#sync-library-options button').click()
            check(!(await repo.ensureMeta()).pendingBinding, 'Interrupted binding could not be cancelled')
            check(newer.bindingRevision === (await repo.ensureMeta()).bindingRevision, 'Cancellation rewound the revision')
            panel.remove()
            const syncPromiseA = connect(cfgA).catch(err => ({ error: err.code }))
            await withTimeout(fetch('/__wait_probe_a'), 15000, 'probeStartedA')
            const targetB = await connect(cfgB)
            await withTimeout(executeSyncLifecycle(cfgB, { provider: mkProv(cfgB.serverUrl) }), 15000, 'syncB')
            const bBytes = new Uint8Array(32 * 1024).fill(66)
            await db.saveBook({ id: 'bk_B_secret', title: 'Secret Book B', format: 'epub', blob: new Blob([bBytes]) })
            await fetch('/__release_probe_a')
            const late = await withTimeout(syncPromiseA, 15000, 'syncPromiseA')
            check(late.error === 'SYNC_SCOPE_CHANGED', 'A must be rejected after B commits')
            check((await repo.ensureMeta()).endpointGeneration === targetB.endpointGeneration, 'B must remain active')
            const stale = await executeSyncLifecycle(cfgA, { provider: mkProv(cfgA.serverUrl) }).catch(err => err)
            check(stale.code === 'SYNC_SCOPE_CHANGED', 'Getting an engine must not rebind A')
            const aDump = await (await fetch('/__bucket_a_dump')).json()
            check(aDump.length === 0, 'A received a write after supersession')
            let aHasBData = false
            for (const [k, b64] of aDump) {
                const rawBytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
                if (k.includes('/packs/') || k.endsWith('.ll4') || k.endsWith('.pack') || rawBytes[0] === 0x1f) {
                    try {
                        const pack = await decodePack(rawBytes)
                        const proj = projectEntityMap(pack.stateMap)
                        if (proj.booksMeta.some(b => b.id === 'bk_B_secret' || b.title === 'Secret Book B')) aHasBData = true
                    } catch (_) {}
                }
            }
            check(!aHasBData, 'Scope race during first probe leaked B data into endpoint A bucket')

            // A foreign library must be complete before any local identity or content changes.
            const { stageRemoteLibrary } = await import('/js/sync-v3/library-import.js')
            const { activateLibraryBinding } = await import('/js/sync-v3/binding.js')
            const foreignId = 'lib_join_test'
            const incomingBook = canonicalEntityKey(makeBookKey('remote-only'))
            const incoming = editEntity(EMPTY_ENTITY, 'peer', {
                presence: ['put', true], coreMeta: ['put', { title: 'Remote book', format: 'epub' }]
            }).state
            const foreignPack = await encodePack({ libraryId: foreignId, lane: 'main', streamId: 'peer',
                pubSeq: 1, stateMap: new Map([[incomingBook, incoming]]) })
            let readable = false
            let writes = 0
            const source = {
                libraryId: foreignId,
                readLibraryIdentity: async () => JSON.stringify({ libraryId: foreignId }),
                list: async lane => lane === 'main' ? [{ name: foreignPack.fileName, id: 'one' }] : [],
                get: async () => readable ? foreignPack.bytes : null,
                put: async () => { writes++; throw new Error('Unexpected publish while staging') }
            }
            const join = () => activateLibraryBinding({
                repo, endpointGeneration: 'ep_target', storeFactory: () => source, selectedLibraryUid: foreignId,
                prepareImport: async () => {}, stageRemoteLibrary: (store, ep) => stageRemoteLibrary(store, ep, db)
            })
            let incompleteErr = null
            try { await join() } catch (e) { incompleteErr = e }
            check(incompleteErr?.code === 'SYNC_IMPORT_INCOMPLETE' && (await repo.ensureMeta()).libraryId === targetB.libraryId,
                'Incomplete join must fail with SYNC_IMPORT_INCOMPLETE without replacing active library, got: ' + (incompleteErr?.code || incompleteErr?.message))
            readable = true
            await join()
            check(writes === 0 && (await repo.ensureMeta()).libraryId === foreignId, 'Join must be read-only on the target')
            check((await db.getBook('remote-only'))?.title === 'Remote book' && (await db.getBook('bk_B_secret'))?.title === 'Secret Book B',
                'Explicit import must retain both local and staged remote books')

            // B. Invariant 3: full rebuild must remove deleted rating & syncAsset instead of ghosting them
            const bkGhostId = 'bk_ghost_rebuild'
            const bkGhostKey = canonicalEntityKey(makeBookKey(bkGhostId))
            await db.saveBook({
                id: bkGhostId,
                title: 'Ghost Book',
                format: 'epub',
                rating: 5,
                syncAsset: { chunks: [{ digest: 'abc', size: 10 }], size: 10, hash: 'h1', format: 'epub' }
            })
            await repo.mutate([{ entityKey: bkGhostKey, patch: { rating: ['remove'], asset: ['remove'] } }])
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            const rebuiltBook = await db.getBook(bkGhostId)
            check(rebuiltBook?.rating == null, 'Full rebuild ghosted deleted rating field: ' + rebuiltBook?.rating)
            check(!rebuiltBook?.syncAsset, 'Full rebuild ghosted deleted syncAsset field')

            // C. Invariant 5: focused Escape in two-card inline confirm closes only focused second card
            const page = new DesktopSettingsPage({ isMobile: () => false })
            page._ensureShell()
            if (!page.root.isConnected && document.body) document.body.appendChild(page.root)
            page.root.hidden = false
            page.isOpen = true
            page.root.classList.add('is-open')
            const closed = []
            page.mainHost.innerHTML = \`
                <div class="dset-recovery-card" data-id="1">
                    <div class="dset-recovery-confirm">
                        <button type="button" class="dset-recovery-confirm-apply" id="apply1">Apply 1</button>
                        <button type="button" class="dset-recovery-cancel" id="cancel1">Cancel 1</button>
                    </div>
                </div>
                <div class="dset-recovery-card" data-id="2">
                    <div class="dset-recovery-confirm">
                        <button type="button" class="dset-recovery-confirm-apply" id="apply2">Apply 2</button>
                        <button type="button" class="dset-recovery-cancel" id="cancel2">Cancel 2</button>
                    </div>
                </div>\`
            page.mainHost.querySelector('#cancel1').addEventListener('click', () => closed.push('card1'))
            page.mainHost.querySelector('#cancel2').addEventListener('click', () => closed.push('card2'))
            const btn2 = page.mainHost.querySelector('#apply2')
            btn2.focus()
            window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
            page.isOpen = false
            check(closed.length === 1 && closed[0] === 'card2', 'Escape with focus in card2 closed: ' + JSON.stringify(closed))

            // D. Invariant 6: cleanup queue must retain entry when native reclaim returns false
            const prevBridge = globalThis.platformBridge
            globalThis.platformBridge = {
                async reclaimSnapshot() { return false }
            }
            const cleanPath = 'C:/fake/snapshot-keep.epub'
            await new Promise((res, rej) => {
                const tx = d.transaction('sync_cleanup_queue', 'readwrite')
                tx.objectStore('sync_cleanup_queue').put({ id: 'cln_false', path: cleanPath, createdAt: Date.now() })
                tx.oncomplete = res
                tx.onerror = () => rej(tx.error)
            })
            try {
                await processSnapshotCleanupQueue(d, path => db.reclaimUnusedBookSnapshot(d, path))
            } finally {
                globalThis.platformBridge = prevBridge
            }
            const remQueue = await reqAsync(d.transaction('sync_cleanup_queue', 'readonly').objectStore('sync_cleanup_queue').getAll())
            check(remQueue.some(item => item.path === cleanPath), 'Cleanup queue dropped entry after native reclaim returned false')

            // E. Invariant 8: duplicate chunk upload should read each unique block at most once
            const dupChunk = new Uint8Array(4 * 1024 * 1024).fill(7)
            const dupPrep = await prepareBookAsset(new Blob([dupChunk, dupChunk]), { format: 'epub' })
            await repo.putContentBlocks(dupPrep.blocks)
            const origGet = IDBObjectStore.prototype.get
            let blockGets = 0
            IDBObjectStore.prototype.get = function (...args) {
                if (this.name === 'content_blocks') blockGets++
                return origGet.apply(this, args)
            }
            try {
                const coreNow = await repo.ensureMeta()
                const memStore = {
                    libraryId: coreNow.libraryId,
                    async put(_l, n, bytes) { return { id: n, name: n, sha256: await sha256Hex(bytes), verified: true } },
                    async get() { return dupChunk },
                    async list() { return [] },
                    async reserve(_l, n) { return n }
                }
                await uploadAssetReferences(repo, memStore, coreNow, dupPrep.manifest.chunks)
            } finally {
                IDBObjectStore.prototype.get = origGet
            }
            check(blockGets <= 1, 'Expected <= 1 content_blocks read for deduplicated chunk upload, got ' + blockGets)

            // F. Stage 4/5: WebDAV JS FolderStore multi-page pagination, cycle guard, and truncation fail-closed
            const fakeBridge = { isTauri: false }
            const pageStore = createObjectStore('webdav', { serverUrl: location.origin + '/davPaginated/', remoteDir: 'LibP', username: 'u', password: 'p' }, null, fakeBridge, { libraryId: 'lib_p' })
            const pageItems = await pageStore.list('main')
            check(pageItems.map(i => i.name).sort().join(',') === 'p1.ll4,p2.ll4,p3.ll4', 'Paginated WebDAV list mismatch: ' + pageItems.map(i => i.name).join(','))
            const cycleStore = createObjectStore('webdav', { serverUrl: location.origin + '/davPaginatedCycle/', remoteDir: 'LibP', username: 'u', password: 'p' }, null, fakeBridge, { libraryId: 'lib_p' })
            let cycleErr = ''
            try { await cycleStore.list('main') } catch (e) { cycleErr = e?.message || String(e) }
            check(cycleErr.includes('Repeated WebDAV listing cursor'), 'Expected repeated cursor guard, got: ' + cycleErr)
            const truncStore = createObjectStore('webdav', { serverUrl: location.origin + '/davTrunc/', remoteDir: 'LibP', username: 'u', password: 'p' }, null, fakeBridge, { libraryId: 'lib_p' })
            let truncErr = null
            try { await truncStore.list('main') } catch (e) { truncErr = e }
            check(truncErr?.code === 'WEBDAV_LISTING_TRUNCATED', 'Expected WEBDAV_LISTING_TRUNCATED error code, got: ' + truncErr?.code)

            // G. Stage 3/5: Concurrent book_asset conflict surfaces as user-selectable edition choice and resolves cleanly
            const bkAssetId = 'bk_asset_conflict'
            const localManifest = { size: 111, format: 'epub', hash: 'h_local_111', chunks: [{ digest: 'c_local_1', size: 111 }] }
            const remoteManifest = { size: 222, format: 'epub', hash: 'h_remote_222', chunks: [{ digest: 'c_remote_2', size: 222 }] }
            await db.saveBook({ id: bkAssetId, title: 'Edition Book', format: 'epub' })
            await db.setSyncBookAsset(bkAssetId, localManifest)
            const bkAssetKey = canonicalEntityKey(makeBookKey(bkAssetId))
            const { state: remoteAssetState } = editEntity(EMPTY_ENTITY, 'rem_actor_asset', {
                presence: ['put', true],
                coreMeta: ['put', { title: 'Edition Book', format: 'epub' }],
                asset: ['put', remoteManifest]
            })
            const coreAsset = await repo.ensureMeta()
            const assetPack = await encodePack({
                libraryId: coreAsset.libraryId,
                lane: 'main',
                streamId: 'a1111111111111111111111111111111',
                pubSeq: 1,
                height: 0,
                cover: [],
                stateMap: new Map([[bkAssetKey, remoteAssetState]])
            })
            const assetDecoded = await decodePack(assetPack.bytes)
            assetDecoded.fileName = 'a1111111111111111111111111111111.main.1.0.ll4'
            assetDecoded.sha256 = assetPack.sha256 || await sha256Hex(assetPack.bytes)
            await repo.receiveVerifiedPacks([assetDecoded], { extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const beforeAssetConflicts = await queryActiveConflicts(repo)
            const assetConflict = beforeAssetConflicts.conflicts.find(c => c.kind === 'book_asset' && c.bookId === bkAssetId)
            check(Boolean(assetConflict && assetConflict.candidates?.length === 2), 'Expected book_asset conflict with 2 candidates, got ' + JSON.stringify(beforeAssetConflicts.conflicts))
            if (assetConflict) {
                const uiCtrl = new SyncV3Controls({ app: { dialogs: { showToast() {} }, bookshelf: { async refreshBookshelf() {} } } })
                const ctx = await uiCtrl.conflictCandidates(assetConflict)
                const remoteCand = ctx?.candidates?.find(c => c.value?.hash === 'h_remote_222')
                check(Boolean(remoteCand), 'Expected remote book_asset candidate in conflictCandidates')
                if (remoteCand) await uiCtrl.applyConflictCandidate(assetConflict, ctx, remoteCand)
                const afterAssetConflicts = await queryActiveConflicts(repo)
                check(!afterAssetConflicts.conflicts.some(c => c.kind === 'book_asset' && c.bookId === bkAssetId), 'book_asset conflict remained after resolution')
                const resolvedBook = await db.getBook(bkAssetId)
                check(resolvedBook?.syncAsset?.hash === 'h_remote_222', 'Resolved book_asset hash mismatch: ' + resolvedBook?.syncAsset?.hash)
            }

            // H. Stage 3/5: Destructive preconditions fail with PRECONDITION_FAILED when entity/file revision changed
            const bkPreId = 'bk_precond_check'
            await db.saveBook({ id: bkPreId, title: 'Precond V1', format: 'epub', documentHash: 'h_v1', blob: new Blob([new Uint8Array([1, 2, 3])]) })
            await db.saveBook({ id: bkPreId, title: 'Precond V2', format: 'epub', documentHash: 'h_v2', blob: new Blob([new Uint8Array([4, 5, 6])]) })
            let removePreErr = null
            try { await db.removeBookLocalFile(bkPreId, { expectedDocumentHash: 'h_v1' }) } catch (e) { removePreErr = e }
            check(removePreErr?.code === 'PRECONDITION_FAILED', 'removeBookLocalFile must fail on stale documentHash, got ' + removePreErr?.code)
            let deletePreErr = null
            try { await db.deleteBook(bkPreId, true, Date.now(), { expectedDocumentHash: 'h_v1' }) } catch (e) { deletePreErr = e }
            check(deletePreErr?.code === 'PRECONDITION_FAILED', 'deleteBook must fail on stale documentHash, got ' + deletePreErr?.code)
            const keptPreBook = await db.getBook(bkPreId)
            check(Boolean(keptPreBook && keptPreBook.documentHash === 'h_v2'), 'Book v2 was lost after stale precondition check')

            const coreNow2 = await repo.ensureMeta()
            const recItem = {
                id: 'rec_pre_1',
                kind: 'recoverable_book',
                entityKind: 'book',
                entityKey: canonicalEntityKey(makeBookKey(bkPreId)),
                bookId: bkPreId,
                live: false,
                updatedAt: Date.now(),
                scope: { libraryId: coreNow2.libraryId, endpointGeneration: coreNow2.endpointGeneration, bindingRevision: coreNow2.bindingRevision || 1, epoch: coreNow2.epoch },
                precondition: { expectedDocumentHash: 'h_v1' },
                state: { V: {}, P: [] }
            }
            await reqAsync(d.transaction('sync_orphan_items', 'readwrite').objectStore('sync_orphan_items').put(recItem))
            let recPreErr = null
            try { await db.applySyncRecoveryItem(recItem) } catch (e) { recPreErr = e }
            check(recPreErr?.code === 'PRECONDITION_FAILED', 'applySyncRecoveryItem must fail on stale documentHash, got ' + recPreErr?.code)

            await fetch('/result', { method: 'POST', body: failures.length ? ('FAIL: ' + failures.join(' | ')) : 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('Sync invariant Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})

test('Batches 3-5 (Node): scheduler FIFO, book-close & OAuth logout, adapter fault recovery, sweep witness protection & pull skip', async () => {
    const { createSyncScheduler } = await import('../js/sync-v3/scheduler.js')
    const { SyncV3Engine } = await import('../js/sync-v3/engine.js')
    const { checkpointPlan, isDeletionWitness } = await import('../js/sync-v3/compactor.js')
    const { createObjectStore, VERIFIED_DELETE } = await import('../js/sync-v3/transport.js')
    const { hasEndpointAccountSubject } = await import('../js/sync-v3/endpoint.js')
    const { discoverRemoteLibraries } = await import('../js/sync-v3/binding.js')

    // 1. Scheduler FIFO + upload lock rescan
    const scheduler = createSyncScheduler({ acquireLock: async (_k, task) => ({ acquired: true, value: await task({}) }) })
    const triple = []
    await Promise.all([1, 2, 3].map(i =>
        scheduler.scheduleSync('fifo', async () => i, { hotOnly: true, bookGen: 'bk' + i }).then(v => triple.push(v))
    ))
    assert.deepEqual(triple, [1, 2, 3])

    const coldColdHot = []
    let third
    const submit = (i, opts = {}) => scheduler.scheduleSync('fifo2', async () => {
        if (i === 2) third = submit(3, { hotOnly: true, bookGen: 'bk' })
        return i
    }, opts).then(v => coldColdHot.push(v))
    await Promise.all([submit(1), submit(2)])
    await third
    assert.deepEqual(coldColdHot, [1, 2, 3])

    let activeDrains = 0, peakDrains = 0, passSeq = 0
    const drainResults = await Promise.all([
        scheduler.drainUploads('lib::ep', async () => {
            peakDrains = Math.max(peakDrains, ++activeDrains)
            await new Promise(r => setTimeout(r, 10))
            activeDrains--
            return ++passSeq
        }),
        scheduler.drainUploads('lib::ep', async () => {
            peakDrains = Math.max(peakDrains, ++activeDrains)
            await new Promise(r => setTimeout(r, 10))
            activeDrains--
            return ++passSeq
        }, { rescan: true })
    ])
    assert.equal(peakDrains, 1)
    assert.deepEqual(drainResults, [1, 2])

    // 2. Book-close sync, separate hot/cold cooldown, monotonic outcome sequence, hasEndpointAccountSubject & OAuth logout
    const ctrl = new SyncController({
        dialogs: { showToast() {} },
        updateUserProfileDisplay() {},
        bookshelf: { dom: {}, shelfCategory: 'all' }
    })
    const savedPatches = []
    ctrl.saveSyncConfig = async patch => { savedPatches.push(patch); return true }
    ctrl.syncConfig = {
        enabled: true, autoSyncOnBookClose: true,
        providerType: 'local_folder', folderPath: 'dummy'
    }
    let preflightCalls = 0
    ctrl.prepareFirstSync = async () => { preflightCalls++; return { shouldProceed: false } }
    ctrl._hotProgressTimers.set('b_close', { firstAt: Date.now(), timer: setTimeout(() => {}, 60000) })
    await ctrl.flushHotProgressSync({ bookGen: 'b_close' })
    assert.equal(preflightCalls, 1)
    await ctrl.triggerSilentBackgroundSync()
    assert.equal(preflightCalls, 2, 'Cold background sync must not be blocked by hot sync cooldown')

    // Book-close cancels hot timer and invokes single cold sync
    const bgCalls = []
    ctrl.triggerSilentBackgroundSync = async opts => { bgCalls.push(opts); return { success: true } }
    ctrl.scheduleHotProgressSync('b_close2', { debounceMs: 5000 })
    await ctrl.triggerBookCloseSync('b_close2')
    assert.equal(ctrl._hotProgressTimers.has('b_close2'), false)
    assert.deepEqual(bgCalls, [{ hotOnly: false, bypassCooldown: true }])

    // Monotonic outcome guard rejects older runSeq
    const pNew = ctrl.applySyncOutcome({ complete: true, cold: true }, { runSeq: 5, summaryStr: 'new' })
    const pOld = ctrl.applySyncOutcome({ complete: false, cold: true, deferred: 1 }, { runSeq: 4, summaryStr: 'stale' })
    assert.equal(pNew.syncState, 'synced')
    assert.deepEqual(pOld, {})
    assert.equal(ctrl.syncConfig.syncState, 'synced')

    // Account subject helper & OAuth logout persists signed-out state even if remote revoke fails
    assert.equal(hasEndpointAccountSubject({ providerType: 'google_drive', accountId: '' }), false)
    assert.equal(hasEndpointAccountSubject({ providerType: 'google_drive', accountId: 'sub_1' }), true)
    assert.equal(hasEndpointAccountSubject({ providerType: 'webdav' }), true)
    let revokedCalled = false
    ctrl.syncConfig = { enabled: true, providerType: 'google_drive', hasOAuthToken: true, accountId: 'sub_1' }
    const outLogout = await ctrl.logoutOAuthAccount({
        async revokeToken() { revokedCalled = true; return { localCleared: true, remoteRevoked: false, remoteError: 'network' } }
    })
    assert.equal(revokedCalled, true)
    assert.equal(outLogout.signedOut, true)
    assert.equal(ctrl.syncConfig.hasOAuthToken, false)
    assert.equal(ctrl.syncConfig.accountId, '')
    assert.equal(savedPatches.at(-1).hasOAuthToken, false)
    assert.equal(savedPatches.at(-1).accountId, '')

    // 3. Simulated cloud adapters (OAuth 401 single-flight refresh, Drive duplicate identity, Folder/OneDrive discovery, WebDAV MKCOL/ETag, OneDrive 400 & 409)
    const jsonResp = (val, status = 200) => new Response(JSON.stringify(val), { status, headers: { 'Content-Type': 'application/json' } })
    let refreshCount = 0
    const refreshProvider = {
        id: 'google_drive', endpoint: 'https://example.invalid/drive/v3', accessToken: 'expired',
        async authenticate() { return { success: true } },
        async refreshAccessToken() {
            refreshCount++
            await new Promise(r => setTimeout(r, 10))
            this.accessToken = 'fresh_tok'
            return true
        }
    }
    const gRefresh = createObjectStore('google_drive', {}, refreshProvider, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async (_url, init) => {
            const auth = new Headers(init?.headers).get('Authorization')
            if (auth === 'Bearer expired') return jsonResp({}, 401)
            return jsonResp({ files: [] })
        }
    })
    await Promise.all([gRefresh.list('main'), gRefresh.list('hot')])
    assert.equal(refreshCount, 1, 'Concurrent 401s must share a single token refresh')

    const identicalDupe = createObjectStore('google_drive', {}, { id: 'g', endpoint: 'https://example.invalid/v3', accessToken: 'ok', authenticate: async () => ({ success: true }) }, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async url => String(url).includes('alt=media')
            ? jsonResp({ libraryId: 'lib_a', libraryUid: 'lib_a' })
            : jsonResp({ files: [{ id: 'f1', name: 'll4-lib-lib_a.json' }, { id: 'f2', name: 'll4-lib-lib_a.json' }] })
    })
    assert.equal(JSON.parse(await identicalDupe.readLibraryIdentity()).libraryId, 'lib_a')

    const conflictDupe = createObjectStore('google_drive', {}, { id: 'g', endpoint: 'https://example.invalid/v3', accessToken: 'ok', authenticate: async () => ({ success: true }) }, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async url => String(url).includes('/f2')
            ? jsonResp({ libraryId: 'lib_other', libraryUid: 'lib_other' })
            : (String(url).includes('alt=media') ? jsonResp({ libraryId: 'lib_a', libraryUid: 'lib_a' }) : jsonResp({ files: [{ id: 'f1' }, { id: 'f2' }] }))
    })
    await assert.rejects(() => conflictDupe.readLibraryIdentity(), /Duplicate library identity conflict/)

    // Broken sibling dir does not block discovering valid library
    const webDiscover = createObjectStore('webdav', { serverUrl: 'https://example.invalid/dav/', remoteDir: 'outer/inner' }, null, { isTauri: false }, {
        libraryId: 'lib_ok', fetchFn: async () => { throw new Error('unexpected') }
    })
    webDiscover.listDirectory = async () => [{ name: 'lib_ok' }, { name: 'lib_broken' }]
    webDiscover._readPathBytes = async p => p.includes('lib_broken') ? null : new TextEncoder().encode(JSON.stringify({ libraryId: 'lib_ok' }))
    const disc = await discoverRemoteLibraries({ storeFactory: () => webDiscover, preferredLibraryId: 'lib_ok' })
    assert.deepEqual(disc.libraries.map(l => l.libraryId), ['lib_ok'])
    assert.equal(disc.invalidDirectories.length, 1)
    assert.equal(disc.invalidDirectories[0].libraryId, 'lib_broken')

    // Multi-segment remoteDir MKCOL walks from authorized root on 404/409 + conditional DELETE skips weak/missing ETag
    const mkcolPaths = []
    let putTries = 0
    const webMk = createObjectStore('webdav', { serverUrl: 'https://example.invalid/dav/', remoteDir: 'outer/inner' }, null, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async (url, init) => {
            const p = new URL(url).pathname
            mkcolPaths.push([init.method, p])
            if (init.method === 'PUT' && putTries++ === 0) return jsonResp({}, 404)
            if (init.method === 'DELETE') return new Response(null, { status: new Headers(init.headers).get('If-Match') === '"v1"' ? 204 : 412 })
            return new Response(null, { status: 201, headers: { ETag: '"v1"' } })
        }
    })
    await webMk.writeLibraryIdentity({ libraryId: 'lib_a' })
    assert.equal(mkcolPaths[1][0], 'MKCOL')
    assert.equal(mkcolPaths[1][1], '/dav/outer/')
    assert.equal(await webMk.remove('main', { name: 'll4-lib_a-main-x.pack', id: 'll4/lib_a/main/ll4-lib_a-main-x.pack', etag: null }), false)
    assert.equal(await webMk.remove('main', { name: 'll4-lib_a-main-x.pack', id: 'll4/lib_a/main/ll4-lib_a-main-x.pack', etag: 'W/"weak"' }), false)
    assert.equal(await webMk.remove('main', { name: 'll4-lib_a-main-x.pack', id: 'll4/lib_a/main/ll4-lib_a-main-x.pack', etag: '"v1"' }), true)
    assert.equal(await webMk.remove('main', { name: 'll4-lib_a-main-x.pack', id: 'll4/lib_a/main/ll4-lib_a-main-x.pack', etag: '"wrong"' }), false)

    // OneDrive 400 cursor reset + 409 conflict resolves physical ID
    const odProv = { id: 'onedrive', endpoint: 'https://example.invalid/v1.0', accessToken: 'ok', authenticate: async () => ({ success: true }) }
    const od400 = createObjectStore('onedrive', {}, odProv, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async url => String(url).endsWith('/delta')
            ? jsonResp({ value: [], '@odata.deltaLink': odProv.endpoint + '/stale' })
            : jsonResp({}, 400)
    })
    od400.folder = async () => 'fld1'
    assert.deepEqual(await od400.list('main'), [])
    assert.deepEqual(await od400.list('main'), [])

    const sampleBytes = new Uint8Array([1, 2, 3, 4])
    let odStage = 0
    const odRace = createObjectStore('onedrive', {}, odProv, { isTauri: false }, {
        libraryId: 'lib_a',
        fetchFn: async url => {
            if (String(url).includes('1drv.com')) return new Response(sampleBytes)
            odStage++
            if (odStage === 1) return jsonResp({}, 404)
            if (odStage === 2) return jsonResp({}, 409)
            return jsonResp({ name: 'll4-lib_a-main-a.pack', id: 'phys_1', '@microsoft.graph.downloadUrl': 'https://example.1drv.com/obj' })
        }
    })
    odRace.folder = async () => 'fld1'
    const racePut = await odRace.put('main', 'll4-lib_a-main-a.pack', sampleBytes)
    assert.equal(racePut.id, 'phys_1')
    assert.equal(racePut.verified, true)

    // 4. Batch 5: Sweep ascending witness protection (normal, budget=1, delete fail), pull 1-read skip, stuck checkpoint retire
    const libId = 'lib_b5', lane = 'main'
    const makePack = async (pubSeq, parents = []) => {
        const fields = { presence: ['put', true], coreMeta: ['put', { title: 'Book ' + pubSeq, format: 'epub' }] }
        const plan = parents.length ? checkpointPlan(parents) : {
            stateMap: new Map([[canonicalEntityKey(makeBookKey('bk' + pubSeq)), editEntity(EMPTY_ENTITY, 'author', fields).state]])
        }
        const enc = await encodePack({ libraryId: libId, lane, streamId: 'peer', pubSeq, ...plan })
        return { ...await decodePack(enc.bytes), fileName: enc.fileName, bytes: enc.bytes }
    }
    const p1 = await makePack(1), p2 = await makePack(2), c1 = await makePack(3, [p1, p2]), p3 = await makePack(4), c2 = await makePack(5, [c1, p3])
    const buildSweepModel = (packs, { failDeleteSeq = null } = {}) => {
        const live = new Map(packs.map(x => [x.fileName, x]))
        const read = [], removed = []
        const core = { libraryId: libId, endpointGeneration: 'ep', bindingRevision: 1, epoch: 1, autoCleanup: true }
        const store = {
            libraryId: libId, deletePolicy: VERIFIED_DELETE,
            list: async () => [...live.keys()].map(name => ({ name, id: name, modifiedAt: 1 })),
            get: async (_l, ref) => { read.push(live.get(ref.name)?.header.pubSeq ?? 'missing'); return live.get(ref.name)?.bytes || null },
            remove: async (_l, ref) => {
                const seq = live.get(ref.name)?.header.pubSeq
                if (failDeleteSeq != null && seq === failDeleteSeq) return false
                removed.push(seq)
                return live.delete(ref.name)
            }
        }
        const repo = {
            ensureMeta: async () => core,
            getAppliedObjectsForEndpoint: async () => [],
            receiveVerifiedPacks: async batch => ({ packResults: batch.map(p => ({ ...p, applied: true })), equivocations: [], appliedPacks: batch.length, appliedEntities: batch.length })
        }
        const engine = new SyncV3Engine({ repo, store, now: () => 1e12 })
        const applied = packs.map(x => ({ ...x.header, sha256: x.sha256, canCompact: true, appliedAt: 1, physicalId: x.fileName }))
        const ctx = () => ({ core, assertHeld: async () => {}, quarantine: new Set(), activeQuarantine: new Set(), counts: { removed: 0, corrupt: [], equivocations: [], appliedPacks: 0, appliedEntities: 0, deferred: 0 } })
        return { engine, applied, read, removed, ctx, remaining: () => [...live.values()].map(p => p.header.pubSeq).sort((a, b) => a - b) }
    }

    // Normal full sweep -> leaves only C2
    const mFull = buildSweepModel([p1, p2, c1, p3, c2])
    const ctxFull = mFull.ctx()
    await mFull.engine.sweepDominatedObjects(lane, { refs: await mFull.engine.list(lane, ctxFull, true), applied: mFull.applied }, ctxFull)
    assert.deepEqual(mFull.removed, [1, 2, 4, 3])
    assert.deepEqual(mFull.remaining(), [5])

    // Failed delete on P1 protects C1 (its direct witness)
    const mFail = buildSweepModel([p1, p2, c1, p3, c2], { failDeleteSeq: 1 })
    const ctxFail = mFail.ctx()
    await mFail.engine.sweepDominatedObjects(lane, { refs: await mFail.engine.list(lane, ctxFail, true), applied: mFail.applied }, ctxFail)
    assert.ok(mFail.remaining().includes(1) && mFail.remaining().includes(3) && mFail.remaining().includes(5),
        'C1 must stay live when its direct input P1 failed deletion: ' + JSON.stringify(mFail.remaining()))

    // Budget=1 across 4 rounds converges to only C2 without ever deleting C1 prematurely
    const mBudget = buildSweepModel([p1, p2, c1, p3, c2])
    for (let round = 0; round < 4; round++) {
        const c = mBudget.ctx()
        c.counts.removed = 7 // allows exactly 1 deletion before hitting cap 8
        await mBudget.engine.sweepDominatedObjects(lane, { refs: await mBudget.engine.list(lane, c, true), applied: mBudget.applied }, c)
        if (mBudget.remaining().includes(1) || mBudget.remaining().includes(2)) {
            assert.ok(mBudget.remaining().includes(3), `Round ${round}: C1 deleted while P1/P2 still live`)
        }
    }
    assert.deepEqual(mBudget.remaining(), [5])

    // Pull incremental checkpoint update: reads ONLY C1 (1 read instead of 3)
    const mPull = buildSweepModel([p1, p2, c1])
    const pullRes = await mPull.engine.pullLane(lane, mPull.ctx())
    assert.deepEqual(mPull.read, [3])
    assert.deepEqual(pullRes.applied.map(r => r.pubSeq), [3])

    // Stuck checkpoint pending retires after retry budget + 30m grace without touching data pending
    let ackedId = null
    const ckEngine = new SyncV3Engine({
        repo: {
            ensureMeta: async () => ({ libraryId: libId, endpointGeneration: 'ep', bindingRevision: 1, epoch: 1 }),
            ackPending: async id => { ackedId = id; return { acked: true } }
        },
        store: { libraryId: libId, deletePolicy: VERIFIED_DELETE, get: async () => null },
        now: () => 10_000_000
    })
    const ckOut = await ckEngine.publishPending({
        ...c1.header, id: 'ckpt_stuck', objectName: c1.fileName, bytes: c1.bytes, sha256: c1.sha256,
        purpose: 'checkpoint', frozenDirtyRevs: [], attemptedAt: 1000, retryCount: 3
    }, { refs: [], applied: [] }, { core: { libraryId: libId, endpointGeneration: 'ep', bindingRevision: 1, epoch: 1 }, assertHeld: async () => {}, quarantine: new Set(), counts: { published: 0, deferred: 0, corrupt: [], equivocations: [] } })
    assert.equal(ckOut?.retiredStaleCheckpoint, true)
    assert.equal(ackedId, 'ckpt_stuck')
})

test('Batches 1-3 (Edge Real IndexedDB): all 7 acceptance rows in isolated fixtures', async t => {
    if (!browser) { t.skip('Headless Chromium/Edge unavailable'); return }
    const root = resolve(join(import.meta.dirname, '..'))
    const profile = await mkdtemp(join(tmpdir(), 'linden-ll4-remed-'))
    const mime = { '.html': 'text/html;charset=utf-8', '.js': 'text/javascript;charset=utf-8', '.mjs': 'text/javascript;charset=utf-8', '.css': 'text/css;charset=utf-8', '.json': 'application/json;charset=utf-8' }
    let html = ''
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/result' && req.method === 'POST') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            res.end('ok')
            finish(Buffer.concat(chunks).toString('utf8'))
            return
        }
        if (u.pathname === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' })
            res.end(html)
            return
        }
        try {
            const p = resolve(root, u.pathname.slice(1))
            if (!p.startsWith(root)) { res.writeHead(403).end(); return }
            const data = await readFile(p)
            res.writeHead(200, { 'Content-Type': mime[extname(p)] || 'application/octet-stream' })
            res.end(data)
        } catch {
            res.writeHead(404).end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const { port } = srv.address()

    html = `<!doctype html><meta charset="utf-8"><body></body><script type="module">
        import * as db from '/js/db.js'
        import { prepareNoteContent, collectAssetReferences, prepareBookAsset, readBookAsset } from '/js/sync-v3/assets.js'
        import { encodeAuthoritySnapshot, decodeAuthoritySnapshot } from '/js/sync-v3/migration.js'
        import { queryActiveConflicts } from '/js/sync-v3/conflicts.js'
        import { describeConflictCandidate } from '/js/sync-v3/ui.js'
        import { canonicalEntityKey, editEntity, EMPTY_ENTITY, fieldValues, joinEntity } from '/js/sync-v3/kernel.js'
        import { makeBookKey, makeHighlightKey, makePdfDrawingKey } from '/js/sync-v3/domain.js'
        import { encodePack, decodePack, sha256Hex } from '/js/sync-v3/codec.js'
        import { InkEventWriter, encodeInkBranch, keyOfInkEvent } from '/js/sync-v3/ink.js'
        import { runIdbTx, idbReq, buildEntityRecord } from '/js/sync-v3/repository.js'
        import { stageRemoteLibrary } from '/js/sync-v3/library-import.js'
        import { activateLibraryBinding } from '/js/sync-v3/binding.js'
        import { SyncV3Engine } from '/js/sync-v3/engine.js'
        import { uploadJobId, processBookUploadQueue, retryFailedBookUpload, dismissFailedBookUpload } from '/js/sync-v3/upload-queue.js'

        const failures = []
        const check = (cond, msg) => { if (!cond) failures.push(msg) }
        const hash = 'd'.repeat(64)
        const state = (old, fields) => editEntity(old, 'peer', fields).state
        const branch = events => ({ branch: ['put', encodeInkBranch(events.map(e => e.eventId))] })
        const writer = new InkEventWriter('a'.repeat(32))
        const mkStroke = (page, points = [[0.1, 0.2], [0.4, 0.3]]) => writer.create(page, { color: '#000', tool: 'pen', points, width: 3 })
        const bookPatch = (title, dh = hash) => ({ presence: ['put', true], coreMeta: ['put', { title, format: 'pdf', documentHash: dh }] })
        const mkMainPack = (libraryId, entityKey, row, pubSeq = 1) => encodePack({ libraryId, lane: 'main', streamId: 'peer', pubSeq, stateMap: new Map([[entityKey, row]]) })
        const mkSource = (libraryId, packs) => ({
            libraryId,
            readLibraryIdentity: async () => JSON.stringify({ libraryId }),
            list: async lane => (packs[lane] || []).map(x => ({ id: x.fileName, name: x.fileName })),
            get: async (lane, ref) => (packs[lane] || []).find(x => x.fileName === (ref.name || ref))?.bytes || null,
            put: async () => { throw new Error('unexpected write') }
        })
        const emptySnap = { library: { libraryId: 'lib_empty' }, entities: [], events: [], blocks: [], objects: [], pending: [], dirty: [] }

        try {
            const d = await db.openDB()
            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_a' })
            const getAll = name => idbReq(d.transaction(name).objectStore(name).getAll())
            const putRow = (name, val) => runIdbTx(d, [name], 'readwrite', tx => idbReq(tx.objectStore(name).put(val)))
            const restoreSnap = async snap => {
                const rt = await decodeAuthoritySnapshot((await encodeAuthoritySnapshot(snap)).bytes)
                return await repo.restoreAuthority(rt, { expectedSource: await repo.ensureMeta(), projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            }

            // === Row 4: Staged join + referencing ink pack on pass 1 (0 manual receipts) + replace_library ===
            await repo.ensureMeta()
            const localBk = canonicalEntityKey(makeBookKey('local-only'))
            await repo.mutate([{ entityKey: localBk, patch: bookPatch('Original A') }])
            const origRow = (await getAll('sync_entities')).find(x => x.key === localBk)
            const page0 = canonicalEntityKey(makePdfDrawingKey('remote-only', 'dh:' + hash, 0))
            const evA = mkStroke(page0), evB = mkStroke(page0), evC = mkStroke(page0)
            const firstInk = state(EMPTY_ENTITY, branch([evA]))
            const mkInk = (pubSeq, row, G, I) => encodePack({
                libraryId: 'lib_b', lane: 'ink', schemaMinor: 1, streamId: 'peer', pubSeq,
                stateMap: new Map([[page0, row]]),
                ink: { G: new Map(G.map(e => [keyOfInkEvent(e), e])), I: new Map(I.map(e => [keyOfInkEvent(e), e])) }
            })
            const bPacks = { main: [await mkMainPack('lib_b', canonicalEntityKey(makeBookKey('remote-only')), state(EMPTY_ENTITY, bookPatch('B')))], ink: [await mkInk(1, firstInk, [evA], [])] }
            const bStore = mkSource('lib_b', bPacks)
            await activateLibraryBinding({
                repo, endpointGeneration: 'ep_b', storeFactory: () => bStore, selectedLibraryUid: 'lib_b',
                prepareImport: async () => {}, stageRemoteLibrary: (s, ep) => stageRemoteLibrary(s, ep, db)
            })
            check((await getAll('sync_event_promotions')).length === 1, 'Expected exactly 1 promotion receipt after join, got ' + (await getAll('sync_event_promotions')).length)
            bPacks.ink.push(await mkInk(2, state(firstInk, branch([evA, evB])), [], [evB]))
            const engB = new SyncV3Engine({ repo, store: bStore, endpointGeneration: 'ep_b' })
            const p1Res = await engB.sync({ pullOnly: true })
            check(p1Res.complete === true && p1Res.appliedPacks === 1 && p1Res.deferred === 0, 'Referencing ink pack must apply on pass 1 without manual receipt: ' + JSON.stringify(p1Res))
            // Second referencing pack from peer2 after fresh repo instance (simulates reopen)
            bPacks.ink.push(await mkInk(3, editEntity(firstInk, 'peer2', branch([evA, evC])).state, [], [evC]))
            const repoReopen = db.createSyncRepository({ defaultLibraryId: 'lib_b' })
            const p2Res = await new SyncV3Engine({ repo: repoReopen, store: bStore, endpointGeneration: 'ep_b' }).sync({ pullOnly: true })
            check(p2Res.complete === true && p2Res.appliedPacks === 1 && p2Res.deferred === 0, 'Post-reopen ink pack must also apply cleanly: ' + JSON.stringify(p2Res))

            // Same-value merge return produces 1 dot (not 2)
            const aStore = mkSource('lib_a', { main: [await mkMainPack('lib_a', localBk, { P: origRow.P, V: origRow.V })] })
            await activateLibraryBinding({
                repo, endpointGeneration: 'ep_back', storeFactory: () => aStore, selectedLibraryUid: 'lib_a',
                prepareImport: async () => {}, stageRemoteLibrary: (s, ep) => stageRemoteLibrary(s, ep, db)
            })
            const mergedLocal = (await getAll('sync_entities')).find(x => x.key === localBk)
            check(fieldValues(mergedLocal, 'coreMeta').length === 1, 'Same-value return merge must keep 1 dot, got ' + fieldValues(mergedLocal, 'coreMeta').length)

            // Explicit replace_library mode installs remote verbatim with 0 A->B bleed
            await activateLibraryBinding({
                repo, endpointGeneration: 'ep_b_rep', storeFactory: () => bStore, selectedLibraryUid: 'lib_b',
                mode: 'replace_library', prepareImport: async () => {}, stageRemoteLibrary: (s, ep) => stageRemoteLibrary(s, ep, db)
            })
            const repBooks = (await getAll('books')).map(b => b.id)
            check(repBooks.length === 1 && repBooks[0] === 'remote-only', 'replace_library must contain only remote book, got ' + JSON.stringify(repBooks))

            // === Row 5: 7-page / 6-block PDF dep graph ===
            const pageKeys = []
            for (let i = 0; i < 6; i++) {
                const pk = canonicalEntityKey(makePdfDrawingKey('remote-only', 'dh:' + hash, 1 + i))
                pageKeys.push(pk)
                const ev = mkStroke(pk, { $ll3Block: (i + 10).toString(16).repeat(64), size: 7, kind: 'points' })
                await putRow('sync_entities', buildEntityRecord(pk, state(EMPTY_ENTITY, branch([ev]))))
                await putRow('sync_events', { key: keyOfInkEvent(ev), event: ev })
            }
            const countBlockEdges = async () => {
                const rows = (await getAll('sync_dep_edges')).filter(x => x.depKey.startsWith('block:'))
                return { total: rows.length, p0: rows.filter(x => x.entityKey === pageKeys[0]).length }
            }
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            const gFull = await countBlockEdges()
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { updatedKeys: [pageKeys[0]] })
            const gDelta = await countBlockEdges()
            check(gFull.total === 6 && gFull.p0 === 1 && gDelta.total === 6 && gDelta.p0 === 1,
                '7-page dep graph mismatch: full=' + JSON.stringify(gFull) + ' delta=' + JSON.stringify(gDelta))

            // === Row 1: Empty restore -> export & same-page ink write (0 old events/blocks) ===
            const { value: longNoteVal, block: longNoteBlk } = await prepareNoteContent('old private note '.repeat(1300))
            await putRow('content_blocks', longNoteBlk)
            await repo.mutate([{ entityKey: canonicalEntityKey(makeHighlightKey('old_hl')), patch: { presence: ['put', true], anchor: ['put', { bookId: 'remote-only', text: 'q' }], note: ['put', longNoteVal] } }])
            await restoreSnap(emptySnap)
            const snapEmpty = await decodeAuthoritySnapshot((await encodeAuthoritySnapshot(await repo.snapshotAuthority())).bytes)
            check(snapEmpty.entities.length === 0 && snapEmpty.events.length === 0 && snapEmpty.blocks.length === 0,
                'Empty restore export leaked prior items: ' + JSON.stringify({ e: snapEmpty.entities.length, ev: snapEmpty.events.length, b: snapEmpty.blocks.length }))

            await restoreSnap({ ...emptySnap, entities: [buildEntityRecord(canonicalEntityKey(makeBookKey('remote-only')), state(EMPTY_ENTITY, bookPatch('Fresh Book')))] })
            const evFresh = mkStroke(page0)
            await repo.mutate([{ entityKey: page0, patch: branch([evFresh]) }], { inkEvents: [evFresh] })
            const freshId = (await repo.ensureMeta()).libraryId
            const outgoing = []
            const outStore = {
                ...mkSource(freshId, {}), reserve: async () => null,
                put: async (l, n, b) => { outgoing.push({ l, n, b }); return { id: n, name: n } },
                get: async (_l, r) => outgoing.find(x => x.n === r.name)?.b || null
            }
            const pubRes = await new SyncV3Engine({ repo, store: outStore }).sync()
            const inkPut = outgoing.find(x => x.l === 'ink')
            const decInk = inkPut ? await decodePack(inkPut.b) : null
            check(pubRes.complete === true && Boolean(decInk) && !decInk.ink.G.has(keyOfInkEvent(evA)) && decInk.ink.I.has(keyOfInkEvent(evFresh)),
                'Fresh ink upload leaked old event or missed new event')

            // === Row 2: Missing long-note block backup/restore preflight preserves original DB ===
            const missNote = await prepareNoteContent('missing block text '.repeat(1400))
            const missHlKey = canonicalEntityKey(makeHighlightKey('hl_miss'))
            const missRows = [
                buildEntityRecord(localBk, state(EMPTY_ENTITY, bookPatch('Keep Orig'))),
                buildEntityRecord(missHlKey, state(EMPTY_ENTITY, { presence: ['put', true], anchor: ['put', { bookId: 'local-only', text: 'sel' }], note: ['put', missNote.value] }))
            ]
            await restoreSnap(emptySnap)
            const curLib = (await repo.ensureMeta()).libraryId
            const missStates = new Map(missRows.map(r => [r.key, { V: r.V, P: r.P }]))
            const missArrival = await encodePack({ libraryId: curLib, lane: 'main', streamId: 'peer', pubSeq: 1, stateMap: missStates, blobs: collectAssetReferences(missStates) })
            await new SyncV3Engine({ repo, store: mkSource(curLib, { main: [missArrival] }), projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx }).sync({ pullOnly: true })
            const partialSnap = await repo.snapshotAuthority()
            let incompleteCode = null
            try { await restoreSnap(partialSnap) } catch (e) { incompleteCode = e?.code }
            check(incompleteCode === 'SYNC_BACKUP_INCOMPLETE', 'Missing block restore must throw SYNC_BACKUP_INCOMPLETE, got ' + incompleteCode)
            check((await repo.countRemainingWork()).missingAssets === 1, 'Failed incomplete restore must leave original DB intact')
            await restoreSnap({ ...partialSnap, blocks: [...partialSnap.blocks, missNote.block] })
            check((await getAll('highlights')).length === 1, 'Completed backup restore must project 1 highlight')

            // === Row 3: Same-ID different-edition file rebinding + fresh library manifest ===
            const bytesA = new TextEncoder().encode('file-a'), bytesB = new TextEncoder().encode('file-b')
            const hashA = await sha256Hex(bytesA), hashB = await sha256Hex(bytesB)
            const { manifest: manB } = await prepareBookAsset(new Blob([bytesB]))
            const edBk = canonicalEntityKey(makeBookKey('same-ed'))
            await restoreSnap({ ...emptySnap, library: { libraryId: 'lib_src' }, entities: [buildEntityRecord(edBk, state(EMPTY_ENTITY, bookPatch('Edition A', hashA)))] })
            await putRow('book_files', { id: 'same-ed', blob: new Blob([bytesA]), documentHash: hashA })
            await restoreSnap({ ...emptySnap, library: { libraryId: 'lib_src' }, entities: [buildEntityRecord(edBk, state(EMPTY_ENTITY, bookPatch('Edition B', hashB)))] })
            const bkB = await db.getBook('same-ed')
            const blobB = await db.getBookFileBlob('same-ed')
            check(bkB.title === 'Edition B' && bkB.documentHash === hashB && bkB.availabilityState === 'catalog_only' && blobB === null,
                'Edition B must not open file-a: ' + JSON.stringify({ title: bkB.title, avail: bkB.availabilityState, hasBlob: Boolean(blobB) }))
            // Restoring Edition A auto-reattaches preserved file-a
            await restoreSnap({ ...emptySnap, library: { libraryId: 'lib_src' }, entities: [buildEntityRecord(edBk, state(EMPTY_ENTITY, bookPatch('Edition A', hashA)))] })
            const blobARestored = await (await db.getBookFileBlob('same-ed'))?.text()
            check(blobARestored === 'file-a', 'Edition A file should be recoverable & re-attached, got ' + blobARestored)
            // Fresh library asset manifest without chunks on target classifies catalog_only
            await restoreSnap({ ...emptySnap, library: { libraryId: 'lib_src' }, entities: [buildEntityRecord(canonicalEntityKey(makeBookKey('only-src')), state(EMPTY_ENTITY, { ...bookPatch('No File'), asset: ['put', manB] }))] })
            const noFile = await db.getBook('only-src')
            check(noFile.availabilityState === 'catalog_only' && noFile.syncAsset?.libraryId === 'lib_src', 'Fresh library manifest must be catalog_only with source libraryId')

            // === Row 6: Active slot conflict -> partial; failed upload separated & retry/dismiss; book & ink conflicts ===
            await restoreSnap(emptySnap)
            const slotLib = (await repo.ensureMeta()).libraryId
            const sPacks = await Promise.all(['s1', 's2'].map(i => mkMainPack(slotLib, canonicalEntityKey(makeBookKey(i)), state(EMPTY_ENTITY, bookPatch(i)), 1)))
            const slotEng = new SyncV3Engine({ repo, store: mkSource(slotLib, { main: sPacks }), projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const slotPull = await slotEng.sync({ pullOnly: true })
            const slotFull = await slotEng.sync()
            check(slotPull.complete === false && slotFull.complete === false && slotFull.partialReasons.includes('slot_conflict'),
                'Active slot conflict must prevent complete=true on both pullOnly and sync')

            const coreUp = await repo.ensureMeta()
            const ghostId = uploadJobId(coreUp, 'ghost')
            await putRow('sync_upload_queue', { id: ghostId, bookId: 'ghost', libraryId: coreUp.libraryId, endpointGeneration: coreUp.endpointGeneration, status: 'failed', nextAttemptAt: Number.MAX_SAFE_INTEGER, lastError: '403' })
            const qPass = await processBookUploadQueue(d, repo, {}, coreUp)
            check(qPass.remaining === 0 && qPass.deferred === 0 && qPass.failedCount === 1, 'Failed job must be separated from active remaining: ' + JSON.stringify(qPass))
            const retried = await retryFailedBookUpload(d, coreUp, ghostId)
            check(retried?.status === 'queued', 'retryFailedBookUpload must requeue failed job')
            check(await dismissFailedBookUpload(d, coreUp, ghostId) === true, 'dismissFailedBookUpload must remove job')

            // Book rating conflict visible, same-value rating produces 0 conflicts, event-based PDF conflict has readable preview
            const baseBk = state(EMPTY_ENTITY, bookPatch('Rated'))
            await putRow('sync_entities', buildEntityRecord(localBk, joinEntity(editEntity(baseBk, 'a1', { rating: ['put', 1] }).state, editEntity(baseBk, 'a2', { rating: ['put', 5] }).state)))
            const sameBkKey = canonicalEntityKey(makeBookKey('same-val'))
            await putRow('sync_entities', buildEntityRecord(sameBkKey, joinEntity(editEntity(baseBk, 'a1', { rating: ['put', 5] }).state, editEntity(baseBk, 'a2', { rating: ['put', 5] }).state)))
            const pdfKey = canonicalEntityKey(makePdfDrawingKey('local-only', 'dh:' + hash, 2))
            const s1 = mkStroke(pdfKey), clr = writer.create(pdfKey, null)
            await putRow('sync_events', { key: keyOfInkEvent(s1), event: s1 })
            await putRow('sync_events', { key: keyOfInkEvent(clr), event: clr })
            await putRow('sync_entities', buildEntityRecord(pdfKey, joinEntity(
                editEntity(EMPTY_ENTITY, 'a1', branch([s1])).state,
                editEntity(EMPTY_ENTITY, 'a2', branch([clr])).state
            )))
            const conf = await queryActiveConflicts(repo)
            check(conf.conflicts.some(c => c.kind === 'book' && c.field === 'rating' && c.bookId === 'local-only'), 'Book rating conflict should surface by default')
            check(!conf.conflicts.some(c => c.bookId === 'same-val'), 'Equal-value concurrent book rating must not emit conflict')
            const pdfConf = conf.conflicts.find(c => c.kind === 'pdf_drawing' && c.entityKey === pdfKey)
            check(Boolean(pdfConf && pdfConf.candidates.length === 2), 'PDF drawing clear conflict must surface')
            if (pdfConf) {
                const desc0 = describeConflictCandidate(pdfConf, 'branch', pdfConf.candidates[0])
                const desc1 = describeConflictCandidate(pdfConf, 'branch', pdfConf.candidates[1])
                check(!desc0.includes('"writers"') && !desc1.includes('"writers"'), 'PDF conflict preview must not dump raw event branch JSON: ' + desc0 + ' / ' + desc1)
            }

            await fetch('/result', { method: 'POST', body: failures.length ? ('FAIL: ' + failures.join(' | ')) : 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('LL4 remediation Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})

test('PC final wrap-up (real Edge IndexedDB): whole-library state isolation, scoped crash recovery, and unknown-version file detach', async t => {
    if (!browser) {
        t.skip('No Chromium/Edge binary available')
        return
    }
    const rootDir = resolve('.')
    const profile = await mkdtemp(join(tmpdir(), 'linden-pc-final-edge-'))
    const mimeMap = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8' }
    let finish
    const resultPromise = new Promise(r => { finish = r })
    const srv = createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(html); return }
        if (u.pathname === '/result') {
            const chunks = []
            for await (const c of req) chunks.push(c)
            finish(Buffer.concat(chunks).toString('utf8'))
            res.writeHead(200); res.end('ok'); return
        }
        try {
            const fp = join(rootDir, u.pathname.slice(1))
            res.writeHead(200, { 'Content-Type': mimeMap[extname(fp)] || 'application/octet-stream' })
            res.end(await readFile(fp))
        } catch {
            if (!res.headersSent) res.writeHead(404)
            res.end('not found')
        }
    })
    await new Promise(r => srv.listen(0, '127.0.0.1', r))
    const port = srv.address().port

    const html = `<!doctype html><meta charset="utf-8"><script type="module">
        const failures = []
        const check = (cond, msg) => { if (!cond) failures.push(msg) }
        try {
            const db = await import('/js/db.js')
            const { tracker } = await import('/js/tracker.js')
            const { encodeAuthoritySnapshot, decodeAuthoritySnapshot } = await import('/js/sync-v3/migration.js')
            const { canonicalEntityKey: key, editEntity, EMPTY_ENTITY } = await import('/js/sync-v3/kernel.js')
            const { makeBookKey, makeProgressKey } = await import('/js/sync-v3/domain.js')
            const { encodePack, decodePack } = await import('/js/sync-v3/codec.js')
            const { runIdbTx, idbReq, buildEntityRecord } = await import('/js/sync-v3/repository.js')
            const { stageRemoteLibrary } = await import('/js/sync-v3/library-import.js')
            const { activateLibraryBinding } = await import('/js/sync-v3/binding.js')
            const { SyncV3Engine } = await import('/js/sync-v3/engine.js')

            const d = await db.openDB()
            const repo = db.createSyncRepository({ defaultLibraryId: 'lib_a' })
            await repo.ensureMeta()
            const getAll = name => idbReq(d.transaction(name).objectStore(name).getAll())
            const putRow = (name, val) => runIdbTx(d, [name], 'readwrite', tx => idbReq(tx.objectStore(name).put(val)))
            const state = (old, fields) => editEntity(old, 'peer', fields).state
            const hashA = 'd'.repeat(64)
            const hashC = 'c'.repeat(64)
            const vsA = 'dh:' + hashA
            const bookPatch = (title, h = hashA) => ({ presence: ['put', true], coreMeta: ['put', { title, format: 'pdf', ...(h ? { documentHash: h } : {}) }] })
            const mkMain = (lib, ek, row) => encodePack({ libraryId: lib, lane: 'main', streamId: 'peer', pubSeq: 1, stateMap: new Map([[ek, row]]) })
            const mkHot = (lib, id, frac, time) => encodePack({
                libraryId: lib, lane: 'hot', streamId: 'peer', pubSeq: 1,
                stateMap: new Map([[key(makeProgressKey(id, vsA, 'read')), state(EMPTY_ENTITY, { position: ['put', { fraction: frac, documentHash: hashA, updatedAt: time }] })]])
            })
            const mkStore = (libraryId, packs) => ({
                libraryId,
                readLibraryIdentity: async () => JSON.stringify({ libraryId }),
                list: async lane => (packs[lane] || []).map(p => ({ name: p.fileName, id: p.fileName })),
                get: async (lane, ref) => (packs[lane] || []).find(p => p.fileName === ref.name)?.bytes || null
            })

            // === 1. replace_library isolation, selectiveSync, aborted switch, scoped backups, late writes, return to A ===
            const id = 'same', bk = key(makeBookKey(id)), now = Date.now()
            const progress = (fraction, time) => ({ fraction, documentHash: hashA, updatedAt: time })
            await repo.mutate([{ entityKey: bk, patch: bookPatch('A') }])
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            await db.updateBookProgress(id, progress(0.8, now - 1000))
            await db.recordReadingSession({ id: 'session-a', bookId: id, startTime: now - 61000, endTime: now - 1000, durationSeconds: 60 })
            await putRow('chapter_translations', { id: 'tr-a', bookId: id, translation: 'A only' })
            await putRow('pdf_drawings', { id: db.buildPdfDrawingKey(id, 0, { documentHash: hashA }), bookId: id, pageIndex: 0, strokes: [{ color: '#123456', points: [[1, 1], [2, 2]] }] })
            await putRow('deleted_records', { id: 'del-a', type: 'highlight', deletedAt: now - 500 })
            await repo.setSyncOptions({ selectiveSync: { ink: false, trans: false } })

            // Same-library rebuild MUST keep local ink/trans when selectiveSync is off
            await repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx, { pruneMissing: true })
            check((await getAll('pdf_drawings')).length === 1 && (await getAll('chapter_translations')).length === 1,
                'Same-library sync must retain local ink & translations when selectiveSync is disabled')

            // Write scoped progress backup (90%), scoped session backup (90s), and untagged legacy backup
            check(db.backupPendingProgress(id, progress(0.9, now)) === true, 'Scoped progress backup for lib_a must succeed')
            check(tracker.backupPendingSession(0.9, { sessionId: 'sess-crash-a', bookId: id, libraryId: 'lib_a', durationSeconds: 90, startTime: now - 90000 }) === true, 'Scoped session backup for lib_a must succeed')
            const rawBackups = JSON.parse(localStorage.getItem('linden_pending_progress_backups') || '{}')
            rawBackups['legacy_untagged'] = { backupId: 'pbk_legacy', bookId: id, progress: progress(0.95, now + 100), timestamp: now, version: now + 100 }
            localStorage.setItem('linden_pending_progress_backups', JSON.stringify(rawBackups))

            // Aborted switch must leave lib_a and cached active libraryId untouched
            const packB = await mkMain('lib_new', bk, state(EMPTY_ENTITY, bookPatch('B')))
            const hotB = await mkHot('lib_new', id, 0.2, now - 180000)
            const storeB = mkStore('lib_new', { main: [packB], hot: [hotB] })
            let abortFailed = false
            try {
                await activateLibraryBinding({
                    repo, endpointGeneration: 'ep_b', storeFactory: () => storeB, selectedLibraryUid: 'lib_new', mode: 'replace_library',
                    prepareImport: async () => { throw new Error('backup cancelled') },
                    stageRemoteLibrary: (s, e) => stageRemoteLibrary(s, e, db)
                })
            } catch { abortFailed = true }
            check(abortFailed && (await repo.ensureMeta()).libraryId === 'lib_a' && db.getActiveSyncLibraryId() === 'lib_a',
                'Aborted switch must preserve lib_a and cached libraryId')
            check((await db.getBook(id))?.progress?.fraction === 0.8 && (await db.getAllReadingSessions()).length === 1,
                'Aborted switch must leave lib_a progress and sessions intact')

            // Real replace_library switch A -> B
            await activateLibraryBinding({
                repo, endpointGeneration: 'ep_b', storeFactory: () => storeB, selectedLibraryUid: 'lib_new', mode: 'replace_library',
                prepareImport: async () => {}, stageRemoteLibrary: (s, e) => stageRemoteLibrary(s, e, db)
            })
            const bookAfterB = await db.getBook(id)
            check(bookAfterB?.title === 'B' && bookAfterB?.progress?.fraction === 0.2 && bookAfterB?.totalReadingSeconds === 0,
                'After replace_library to B, book must have 0.2 progress & 0s reading time: ' + JSON.stringify({ title: bookAfterB?.title, frac: bookAfterB?.progress?.fraction, sec: bookAfterB?.totalReadingSeconds }))
            check((await db.getAllReadingSessions()).length === 0 && (await getAll('pdf_drawings')).length === 0 &&
                (await getAll('chapter_translations')).length === 0 && (await getAll('deleted_records')).length === 0 &&
                (await getAll('sync_dirty')).length === 0,
                'After replace_library to B, sessions/ink/trans/deleted_records/dirty must all be isolated')

            // Crash recovery on B must block lib_a & untagged backups
            const progRec = await db.recoverPendingProgressBackup()
            const sessRec = await tracker.recoverPendingBackup()
            check(progRec.recovered.length === 0 && progRec.filtered.some(f => f.reason === 'library_mismatch') && progRec.filtered.some(f => f.reason === 'missing_library_origin'),
                'Progress recovery on B must filter mismatch & untagged: ' + JSON.stringify(progRec))
            check(sessRec.recovered.length === 0 && sessRec.filtered.some(f => f.reason === 'library_mismatch'),
                'Session recovery on B must filter mismatch: ' + JSON.stringify(sessRec))

            // Late async writes from lib_a must be rejected atomically
            const lateProg = await db.updateBookProgress(id, progress(0.92, now + 500), { expectedLibraryId: 'lib_a' })
            const lateSess = await db.recordReadingSession({ id: 'late-a', bookId: id, startTime: now, endTime: now + 120000, durationSeconds: 120 }, true, { expectedLibraryId: 'lib_a' })
            check(lateProg === false && lateSess === null && (await db.getBook(id))?.progress?.fraction === 0.2 && (await db.getAllReadingSessions()).length === 0 && (await getAll('sync_dirty')).length === 0,
                'Late lib_a progress/session writes must be rejected cleanly')

            // Publish on B must emit 0 packets before B edits, then publish 0.30 cleanly
            const sent = []
            const targetB = { ...storeB, reserve: async () => null, put: async (lane, name, bytes) => { sent.push({ lane, name, bytes }); return { id: name, name } }, get: async (lane, ref) => sent.find(p => p.name === ref.name)?.bytes || await storeB.get(lane, ref) }
            const engineB = new SyncV3Engine({ repo, store: targetB, endpointGeneration: 'ep_b', projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx })
            const resEmpty = await engineB.sync({ hotOnly: true, bookGen: id })
            check(resEmpty.complete === true && sent.length === 0, 'B hot sync must publish 0 packets from A')

            await db.updateBookProgress(id, progress(0.3, now + 2000))
            const res30 = await engineB.sync({ hotOnly: true, bookGen: id })
            const uploadedFracs = []
            for (const { lane, bytes } of sent) {
                const { header, stateMap } = await decodePack(bytes)
                for (const ent of stateMap.values()) for (const dot of ent.P) if (dot[2] === 'position') uploadedFracs.push({ lib: header.libraryId, lane, frac: JSON.parse(dot[3]).fraction })
            }
            check(res30.complete === true && uploadedFracs.length === 1 && uploadedFracs[0].lib === 'lib_new' && uploadedFracs[0].frac === 0.3,
                'B normal 30% read must publish 0.30 cleanly: ' + JSON.stringify(uploadedFracs))

            // Same-library crash recovery on B MUST still work
            check(db.backupPendingProgress(id, progress(0.45, now + 5000)) === true, 'Scoped progress backup on B must succeed')
            check(tracker.backupPendingSession(0.45, { sessionId: 'sess-crash-b', bookId: id, libraryId: 'lib_new', durationSeconds: 90, startTime: now }) === true, 'Scoped session backup on B must succeed')
            const progRecB = await db.recoverPendingProgressBackup()
            const sessRecB = await tracker.recoverPendingBackup()
            check(progRecB.recovered.length === 1 && (await db.getBook(id))?.progress?.fraction === 0.45, 'Same-library progress recovery on B must succeed')
            check(sessRecB.recovered.length === 1 && (await db.getAllReadingSessions()).some(s => s.id === 'sess-crash-b'), 'Same-library session recovery on B must succeed')

            // Return to A must isolate B's 0.45 & sess-crash-b
            const packA = await mkMain('lib_a', bk, state(EMPTY_ENTITY, bookPatch('A')))
            const hotA = await mkHot('lib_a', id, 0.8, now - 1000)
            const storeA = mkStore('lib_a', { main: [packA], hot: [hotA] })
            await activateLibraryBinding({
                repo, endpointGeneration: 'ep_a2', storeFactory: () => storeA, selectedLibraryUid: 'lib_a', mode: 'replace_library',
                prepareImport: async () => {}, stageRemoteLibrary: (s, e) => stageRemoteLibrary(s, e, db)
            })
            check((await db.getBook(id))?.progress?.fraction === 0.8 && (await db.getAllReadingSessions()).length === 0,
                'Returning to A must isolate B progress and sessions')

            // === 2. Unknown-version detach, known-same reuse, known-different detach, A recovery, normal unhashed local read ===
            const uid = 'id-unknown', ubk = key(makeBookKey(uid))
            const restoreFields = async fields => {
                const snap = { library: { libraryId: 'lib_x' }, entities: [buildEntityRecord(ubk, state(EMPTY_ENTITY, fields))], events: [], objects: [], pending: [], dirty: [], blocks: [] }
                await repo.restoreAuthority(await decodeAuthoritySnapshot((await encodeAuthoritySnapshot(snap)).bytes), {
                    expectedSource: await repo.ensureMeta(), projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
                })
            }
            await restoreFields(bookPatch('A-verified', hashA))
            await putRow('book_files', { id: uid, blob: new Blob(['A OLD FILE']), documentHash: hashA, nativePath: 'C:/books/a.pdf' })
            await putRow('fulltext_index', { bookId: uid, text: 'stale-a-index' })
            await db.recordReadingSession({ id: 'sess-prev', bookId: uid, startTime: now - 70000, endTime: now, durationSeconds: 70 })

            await restoreFields({ presence: ['put', true], coreMeta: ['put', { title: 'B-unverified', format: 'pdf' }] })
            const bUnk = await db.getBook(uid)
            check(bUnk?.title === 'B-unverified' && bUnk?.hasLocalFile === false && bUnk?.documentHash == null && bUnk?.blobRevision == null,
                'Unknown version restore must detach file and never inherit old hash: ' + JSON.stringify({ title: bUnk?.title, local: bUnk?.hasLocalFile, hash: bUnk?.documentHash }))
            check((await db.getBookFileBlob(uid)) === null && (await db.getBookNativePath(uid)) === null && (await db.hasBookFileBlob(uid)) === false && (await db.getBookFileSnapshot(uid)) === null,
                'Unknown version must refuse blob, nativePath, hasBookFileBlob, and snapshot reads')
            check((await getAll('fulltext_index')).every(r => r.bookId !== uid) && (await db.getAllReadingSessions()).length === 0,
                'Unknown version restore must clear stale fulltext_index and old sessions')

            // Restoring verified A auto-reattaches preserved file
            await restoreFields(bookPatch('A-verified', hashA))
            check((await (await db.getBookFileBlob(uid))?.text()) === 'A OLD FILE' && (await db.getBookNativePath(uid)) === 'C:/books/a.pdf',
                'Restoring A must re-attach preserved A OLD FILE and nativePath')

            // Known same hash reuses file immediately
            await restoreFields(bookPatch('B-same-hash', hashA))
            check((await db.getBook(uid))?.hasLocalFile === true && (await (await db.getBookFileBlob(uid))?.text()) === 'A OLD FILE',
                'Known identical documentHash must reuse local file immediately')

            // Known different hash isolates file
            await restoreFields(bookPatch('C-diff-hash', hashC))
            check((await db.getBook(uid))?.hasLocalFile === false && (await db.getBookFileBlob(uid)) === null,
                'Known different documentHash must detach old file')

            // Normal unhashed local book continues reading normally
            await putRow('books', { id: 'local-unhashed', title: 'Local Unhashed', format: 'txt', hasLocalFile: true })
            await putRow('book_files', { id: 'local-unhashed', blob: new Blob(['LOCAL OK']) })
            check((await (await db.getBookFileBlob('local-unhashed'))?.text()) === 'LOCAL OK',
                'Ordinary unhashed local book must continue reading normally')

            await fetch('/result', { method: 'POST', body: failures.length ? ('FAIL: ' + failures.join(' | ')) : 'PASS' })
        } catch (err) {
            await fetch('/result', { method: 'POST', body: 'FAIL: ' + (err?.stack || err?.message || String(err)) })
        }
    </script>`

    let child, timeout
    try {
        child = spawn(browser, [
            '--edge-skip-compat-layer-relaunch', '--headless=new', '--no-first-run', '--disable-background-networking',
            '--disable-extensions', '--disable-gpu', '--user-data-dir=' + profile,
            'http://127.0.0.1:' + port + '/'
        ], { stdio: 'ignore', windowsHide: true })
        child.once('error', e => finish('Chromium error: ' + e.message))
        child.once('exit', code => finish('Chromium exited early: ' + code))
        timeout = setTimeout(() => finish('PC final wrap-up Edge suite timed out'), 90000)
        const verdict = await resultPromise
        assert.equal(verdict, 'PASS', verdict)
    } finally {
        clearTimeout(timeout)
        srv.closeAllConnections()
        srv.close()
        if (child?.pid && child.exitCode === null) await new Promise(r => { child.once('exit', r); child.kill() })
        await rm(profile, { recursive: true, force: true, maxRetries: 5 })
    }
})
