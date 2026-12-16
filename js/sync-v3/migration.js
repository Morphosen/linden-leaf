import { decodePack, sha256Hex } from './codec.js'
import { canonicalEntityKey, canonicalJson, safeJsonParse, validateEntityState } from './kernel.js'
import { getLaneForEntityKey, isEntityLive } from './domain.js'
import { checkedInkEvents, keyOfInkEvent, needInkEvents } from './ink.js'
import { collectRequiredResourceRefs, findMissingSnapshotBlocks } from './assets.js'
import { clearLibraryScopedStoresInTx } from './local-state.js'

const FORMAT_V2 = 'linden-ep-sck-backup-v2'
const MAGIC_V2 = new Uint8Array([0x4c, 0x4c, 0x42, 0x4b, 0x32, 0x00]) // "LLBK2\0"
const MAX_BYTES = 128 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2)
    for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return out
}

function bytesToHex(u8) {
    let hex = ''
    for (let i = 0; i < u8.length; i++) hex += u8[i].toString(16).padStart(2, '0')
    return hex
}

function hasMagicV2(bytes) {
    if (bytes.byteLength < MAGIC_V2.length + 2) return false
    for (let i = 0; i < MAGIC_V2.length; i++) if (bytes[i] !== MAGIC_V2[i]) return false
    return true
}

function u32BE(n) {
    const buf = new Uint8Array(4)
    new DataView(buf.buffer).setUint32(0, n >>> 0, false)
    return buf
}

function readU32BE(bytes, offset) {
    return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0, false)
}

async function buildSegment(tagStr, payloadBytes) {
    const tag = encoder.encode(tagStr)
    if (tag.length !== 4) throw new Error('Backup segment tag must be 4 bytes')
    const len = u32BE(payloadBytes.byteLength)
    const digest = hexToBytes(await sha256Hex(payloadBytes))
    return { parts: [tag, len, payloadBytes, digest], byteLength: 4 + 4 + payloadBytes.byteLength + 32 }
}

export async function encodeAuthoritySnapshot(snapshot) {
    const pendingRows = (snapshot.pending || []).map(({ bytes, ...row }) => ({
        meta: row,
        bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
    }))
    const blockRows = (snapshot.blocks || []).map(({ bytes, ...row }) => ({
        meta: row,
        bytes: bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
    }))

    const headerObj = {
        format: FORMAT_V2,
        library: snapshot.library,
        entities: snapshot.entities,
        dirty: snapshot.dirty,
        objects: snapshot.objects,
        events: snapshot.events || [],
        pending: pendingRows.map(r => r.meta),
        blocks: blockRows.map(r => r.meta)
    }
    const metaBytes = encoder.encode(JSON.stringify(headerObj))
    const segments = [await buildSegment('META', metaBytes)]
    for (const row of pendingRows) segments.push(await buildSegment('PEND', row.bytes))
    for (const row of blockRows) segments.push(await buildSegment('BLOK', row.bytes))

    const headerBytes = new Uint8Array(8)
    headerBytes.set(MAGIC_V2, 0)
    const bodyLen = 8 + segments.reduce((acc, s) => acc + s.byteLength, 0)
    const doneFrameLen = 4 + 4 + 32
    if (bodyLen + doneFrameLen > MAX_BYTES) {
        throw new Error('Synchronization backup exceeds its file size limit')
    }

    const prefix = new Uint8Array(bodyLen)
    prefix.set(headerBytes, 0)
    let pos = 8
    for (const seg of segments) {
        for (const p of seg.parts) {
            prefix.set(p, pos)
            pos += p.byteLength
        }
    }
    const totalDigestHex = await sha256Hex(prefix)
    const doneTag = encoder.encode('DONE')
    const doneLen = u32BE(32)
    const doneDigest = hexToBytes(totalDigestHex)

    const out = new Uint8Array(bodyLen + doneFrameLen)
    out.set(prefix, 0)
    out.set(doneTag, bodyLen)
    out.set(doneLen, bodyLen + 4)
    out.set(doneDigest, bodyLen + 8)
    return { bytes: out, digest: await sha256Hex(out) }
}

async function decodeV2BinarySnapshot(bytes) {
    if (bytes.byteLength < 8 + 4 + 4 + 32 || bytes.byteLength > MAX_BYTES) {
        throw new Error('Invalid synchronization backup size')
    }
    let pos = 8
    let headerObj = null
    const pendingBlobs = []
    const blockBlobs = []
    let sawDone = false

    while (pos < bytes.byteLength) {
        if (pos + 8 > bytes.byteLength) throw new Error('Truncated backup segment header')
        const tag = decoder.decode(bytes.subarray(pos, pos + 4))
        const len = readU32BE(bytes, pos + 4)
        pos += 8
        if (tag === 'DONE') {
            if (len !== 32 || pos + 32 !== bytes.byteLength) throw new Error('Corrupt backup footer segment')
            const expectedHex = bytesToHex(bytes.subarray(pos, pos + 32))
            const actualHex = await sha256Hex(bytes.subarray(0, pos - 8))
            if (expectedHex !== actualHex) throw new Error('Synchronization backup digest check failed')
            sawDone = true
            pos += 32
            break
        }
        if (pos + len + 32 > bytes.byteLength) throw new Error('Truncated backup segment payload')
        const payload = bytes.slice(pos, pos + len)
        pos += len
        const segDigestHex = bytesToHex(bytes.subarray(pos, pos + 32))
        pos += 32
        if (await sha256Hex(payload) !== segDigestHex) {
            throw new Error(`Synchronization backup segment ${tag} digest check failed`)
        }
        if (tag === 'META') {
            headerObj = safeJsonParse(decoder.decode(payload))
        } else if (tag === 'PEND') {
            pendingBlobs.push(payload)
        } else if (tag === 'BLOK') {
            blockBlobs.push(payload)
        } else {
            throw new Error(`Unknown backup segment tag: ${tag}`)
        }
    }

    if (!sawDone || !headerObj || headerObj.format !== FORMAT_V2) {
        throw new Error('Invalid synchronization backup schema')
    }
    if (!Array.isArray(headerObj.pending) || !Array.isArray(headerObj.blocks) ||
        pendingBlobs.length !== headerObj.pending.length || blockBlobs.length !== headerObj.blocks.length) {
        throw new Error('Synchronization backup segment count mismatch')
    }

    const pending = headerObj.pending.map((row, idx) => ({ ...row, bytes: pendingBlobs[idx] }))
    const blocks = headerObj.blocks.map((row, idx) => {
        const clean = { ...row, bytes: blockBlobs[idx] }
        delete clean.publishedScopes
        return clean
    })
    return {
        ...headerObj,
        pending,
        blocks
    }
}

export async function decodeAuthoritySnapshot(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    if (!bytes.byteLength || bytes.byteLength > MAX_BYTES || !hasMagicV2(bytes)) {
        throw new Error('Invalid synchronization backup size or format')
    }
    const snapshot = await decodeV2BinarySnapshot(bytes)

    if (!snapshot?.library?.libraryId ||
        !['entities', 'dirty', 'pending', 'objects', 'blocks'].every(field => Array.isArray(snapshot[field]))) {
        throw new Error('Invalid synchronization backup schema')
    }

    const keys = new Set()
    for (const row of snapshot.entities) {
        if (canonicalEntityKey(row.key) !== row.key || getLaneForEntityKey(row.key) !== row.lane || keys.has(row.key)) {
            throw new Error('Invalid entity identity in synchronization backup')
        }
        keys.add(row.key)
        validateEntityState(row)
    }
    const events = checkedInkEvents((snapshot.events || []).map(row => row.event), Number.MAX_SAFE_INTEGER)
    if ((snapshot.events || []).some(row => row.key !== keyOfInkEvent(row.event))) throw new Error('Invalid ink event key in backup')
    const needed = needInkEvents(new Map(snapshot.entities.map(row => [row.key, row])), MAX_BYTES / 128)
    for (const ids of needed.values()) {
        if ([...ids].some(key => !events.has(key))) throw new Error('Ink event payload omitted from synchronization backup')
    }
    for (const row of snapshot.objects) {
        const pending = row.unresolvedInk
        if (pending && (!Array.isArray(pending.states) || [...pending.G, ...pending.I].some(key => !events.has(key)))) {
            throw new Error('Invalid unresolved ink pack in synchronization backup')
        }
    }
    for (const frozen of snapshot.pending) {
        await decodePack(frozen.bytes, {
            expectedSha256: frozen.sha256,
            fileNameHint: frozen.objectName,
            expectedLibraryId: snapshot.library.libraryId
        })
    }
    for (const block of snapshot.blocks) {
        delete block.publishedScopes
        if (!['book', 'points', 'text'].includes(block.kind) || block.bytes.length !== block.size ||
            await sha256Hex(block.bytes) !== block.digest) throw new Error('Invalid content block in synchronization backup')
    }
    const completeness = findMissingSnapshotBlocks(snapshot, { includeBookBlobs: false, maxInkRefs: MAX_BYTES / 128 })
    if (completeness.missingEvents.length || completeness.missingBlocks.length) {
        throw Object.assign(
            new Error(`Synchronization backup is missing ${completeness.missingBlocks.length} required content block(s)`),
            {
                code: 'SYNC_BACKUP_INCOMPLETE',
                missingBlocks: completeness.missingBlocks,
                missingEvents: completeness.missingEvents
            }
        )
    }
    return snapshot
}

export async function saveAuthoritySnapshot(repo, writeVerified, options = {}) {
    const snapshot = await repo.snapshotAuthority(options)
    if (!options.allowDiagnosticIncomplete) {
        const completeness = findMissingSnapshotBlocks(snapshot, { includeBookBlobs: Boolean(options.includeBookBlobs) })
        if (completeness.missingEvents.length || completeness.missingBlocks.length) {
            throw Object.assign(
                new Error(`Cannot export incomplete synchronization backup: missing ${completeness.missingBlocks.length} content block(s)`),
                {
                    code: 'SYNC_BACKUP_INCOMPLETE',
                    missingBlocks: completeness.missingBlocks,
                    missingEvents: completeness.missingEvents
                }
            )
        }
    }
    const { bytes, digest } = await encodeAuthoritySnapshot(snapshot)
    const receipt = await writeVerified(bytes, digest)
    if (!receipt?.name) throw new Error('Synchronization backup did not return a persistence receipt')
    return { snapshot, ...receipt }
}

export function nativeSnapshotWriter(bridge) {
    return async (bytes, digest) => {
        const receipt = await bridge.writeAppBackupSnapshot(bytes, digest)
        const saved = await bridge.readAppBackupSnapshot(receipt.name)
        if (!saved || await sha256Hex(new Uint8Array(saved)) !== digest) throw new Error('Saved synchronization backup failed verification')
        return receipt
    }
}

export async function buildAuthoritySnapshotInTx(tx, { includeBookBlobs = false, idbReq } = {}) {
    const read = name => idbReq(tx.objectStore(name).getAll())
    const [entities, dirty, pending, objects, meta, events, promotions] = await Promise.all([
        read('sync_entities'), read('sync_dirty'), read('sync_pending'), read('sync_objects'),
        read('sync_meta'), read('sync_events'),
        tx.objectStoreNames.contains('sync_event_promotions') ? read('sync_event_promotions') : Promise.resolve([])
    ])
    const { installActor, actorHighWater, pubSeqByLane, ...library } = meta.find(record => record.key === 'core_meta')
    const activeEpoch = library.epoch ?? 1
    if (activeEpoch !== 1) {
        throw Object.assign(new Error(`Unsupported legacy sync epoch: ${activeEpoch}`), {
            code: 'SYNC_UNSUPPORTED_EPOCH',
            epoch: activeEpoch
        })
    }
    const current = row => (row.epoch ?? 1) === activeEpoch && row.libraryId === library.libraryId && row.endpointGeneration === library.endpointGeneration
    const activeEntities = entities.filter(row => (row.epoch ?? 1) === activeEpoch)
    const activeObjects = objects.filter(current)
    const activeDirty = dirty.filter(current)
    const activePending = pending.filter(current)
    const activePromotions = (promotions || []).filter(row =>
        row && row.libraryId === library.libraryId && row.endpointGeneration === library.endpointGeneration
    )
    const promotedKeys = new Set(activePromotions.filter(row => row.available).map(row => {
        const parsed = safeJsonParse(row.id)
        return Array.isArray(parsed) && parsed.length >= 4 && typeof parsed[3] === 'string' ? parsed[3] : null
    }).filter(Boolean))
    const needed = new Set([...needInkEvents(new Map(activeEntities.map(row => [row.key, row])), Number.MAX_SAFE_INTEGER)
        .values()].flatMap(keys => [...keys]))
    for (const row of activeObjects) {
        if (!row.unresolvedInk) continue
        for (const key of [...row.unresolvedInk.G, ...row.unresolvedInk.I]) needed.add(key)
    }
    const selectedEvents = (events || []).filter(row => {
        if (!row?.key || !row?.event) return false
        return needed.has(row.key) || promotedKeys.has(row.key) ||
            (row.promotedEpoch === activeEpoch && row.promotedLibraryId === library.libraryId)
    })
    const selectedEventMap = new Map(selectedEvents.map(row => [row.key, row.event]))
    const { refs } = collectRequiredResourceRefs(activeEntities, selectedEventMap, { includeBookBlobs, extraEvents: selectedEventMap })
    const uniqueDigests = [...new Set(refs.map(r => r.digest))]
    const cbStore = tx.objectStore('content_blocks')
    const loadedBlocks = uniqueDigests.length
        ? (await Promise.all(uniqueDigests.map(d => idbReq(cbStore.get(d))))).filter(Boolean)
        : []
    const safeBlocks = (includeBookBlobs ? loadedBlocks : loadedBlocks.filter(block => block?.kind !== 'book'))
        .map(({ publishedScopes: _ps, ...clean }) => clean)
    return {
        library, entities: activeEntities, dirty: activeDirty, pending: activePending,
        objects: activeObjects, blocks: safeBlocks, events: selectedEvents, promotions: activePromotions
    }
}

export async function applyAuthorityRestoreInTx(tx, core, snapshot, {
    nextLibraryId, actor, pruneMissing = true, expectedSource = null, projectionWriter = null,
    assertScopeMatches, saveInkEvents, buildEntityRecord, writeActorHighWaterInTx
} = {}) {
    if (expectedSource) {
        assertScopeMatches(core, expectedSource)
        if (core.dataRevision !== expectedSource.dataRevision) throw new Error('Library changed during restore')
    }
    const meta = tx.objectStore('sync_meta')
    const entities = tx.objectStore('sync_entities')
    const dirty = tx.objectStore('sync_dirty')
    const content = tx.objectStore('content_blocks')
    const sourceLibraryId = snapshot?.library?.libraryId || 'restored_source'
    clearLibraryScopedStoresInTx(tx)

    delete core.pendingBinding
    delete core.baselinePending
    delete core.baselineCursor
    Object.assign(core, {
        libraryId: nextLibraryId, libraryUid: nextLibraryId, endpointGeneration: 'ep_local_0',
        bindingRevision: (core.bindingRevision || 1) + 1, epoch: 1, installActor: actor,
        actorHighWater: {}, pubSeqByLane: { hot: 0, main: 0, trans: 0, ink: 0 },
        quarantinedStreams: [], lastColdSyncAt: 0, depIndexReady: false, dirtyDepKeys: []
    })
    meta.delete('pending_settings_mirror')

    const liveSources = (snapshot.entities || []).filter(source => isEntityLive(source.kind, source))
    const liveStateMap = new Map(liveSources.map(source => [source.key, { V: source.V || [], P: source.P || [] }]))
    const neededEventKeys = new Set(
        [...needInkEvents(liveStateMap, Number.MAX_SAFE_INTEGER).values()].flatMap(keys => [...keys])
    )
    const snapshotEvents = (snapshot.events || []).filter(row => row?.key && row?.event && neededEventKeys.has(row.key))
    const events = checkedInkEvents(snapshotEvents.map(row => row.event), Number.MAX_SAFE_INTEGER)
    const { refs: neededRefs } = collectRequiredResourceRefs(liveSources, events, { includeBookBlobs: true })
    const neededDigests = new Set(neededRefs.map(r => r.digest))
    for (const block of snapshot.blocks || []) {
        if (block?.digest && neededDigests.has(block.digest)) {
            const { publishedScopes: _ps, ...clean } = block
            content.put(clean)
        }
    }
    if (events.size && await saveInkEvents(tx.objectStore('sync_events'), events, new Map(), 1, nextLibraryId)) {
        throw new Error('Synchronization backup contains a conflicting ink event')
    }
    for (const source of liveSources) {
        const state = {
            V: [[actor, source.P.length]],
            P: source.P.map((dot, index) => {
                if (source.kind === 'book' && dot[2] === 'asset') {
                    const parsedVal = safeJsonParse(dot[3])
                    if (parsedVal && typeof parsedVal === 'object') {
                        return [actor, index + 1, dot[2], canonicalJson({ ...parsedVal, libraryId: parsedVal.libraryId || sourceLibraryId })]
                    }
                }
                return [actor, index + 1, dot[2], dot[3]]
            })
        }
        const active = buildEntityRecord(source.key, state, 0, { epoch: 1, localEditRev: 1, originScope: 'local_only' })
        entities.put(active)
        const aMax = state.V.find(v => v[0] === actor)?.[1] || 0
        if (aMax > 0) await writeActorHighWaterInTx(tx, core, active.key, actor, aMax)
        dirty.put({
            key: canonicalJson([core.libraryId, core.endpointGeneration, active.key]),
            libraryId: core.libraryId, endpointGeneration: core.endpointGeneration, epoch: 1, bookGen: active.bookGen,
            entityKey: active.key, lane: active.lane, stateRev: active.stateRev, localEditRev: 1, updatedAt: Date.now()
        })
    }
    meta.put(core)
    if (projectionWriter) {
        await projectionWriter(tx, null, core, {
            pruneMissing: Boolean(pruneMissing),
            rebindLocalFiles: true,
            replaceLibrary: true
        })
    }
    return core
}
