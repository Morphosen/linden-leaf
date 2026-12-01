import { acquireSyncLock } from './locks.js'
import { decodePack, sha256Hex } from './codec.js'
import { canonicalEntityKey, safeJsonParse, validateEntityState } from './kernel.js'
import { getLaneForEntityKey } from './domain.js'
import { checkedInkEvents, keyOfInkEvent, needInkEvents } from './ink.js'

const format = 'linden-ep-sck-backup-v1'
const MAX_BYTES = 128 * 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function base64(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    const chunks = []
    for (let offset = 0; offset < bytes.length; offset += 16384) {
        chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 16384)))
    }
    return btoa(chunks.join(''))
}

const fromBase64 = value => Uint8Array.from(atob(value), c => c.charCodeAt(0))

export async function encodeAuthoritySnapshot(snapshot) {
    const encodeRows = rows => rows.map(({ bytes, ...row }) => ({ ...row, bytesBase64: base64(bytes) }))
    const data = JSON.stringify({
        ...snapshot, pending: encodeRows(snapshot.pending), blocks: encodeRows(snapshot.blocks)
    })
    const digest = await sha256Hex(encoder.encode(data))
    const bytes = encoder.encode(JSON.stringify({ format, digest, data }))
    if (bytes.byteLength > MAX_BYTES) throw new Error('Synchronization backup exceeds its file size limit')
    return { bytes, digest: await sha256Hex(bytes) }
}

export async function decodeAuthoritySnapshot(input) {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    if (!bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error('Invalid synchronization backup size')
    const envelope = safeJsonParse(decoder.decode(bytes))
    if (envelope?.format !== format || typeof envelope.data !== 'string' ||
        envelope.digest !== await sha256Hex(encoder.encode(envelope.data))) throw new Error('Synchronization backup digest check failed')
    const snapshot = safeJsonParse(envelope.data)
    if (!snapshot?.library?.libraryId || !Number.isSafeInteger(snapshot.library.epoch) || snapshot.library.epoch < 1 ||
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
        frozen.bytes = fromBase64(frozen.bytesBase64)
        delete frozen.bytesBase64
        await decodePack(frozen.bytes, {
            expectedSha256: frozen.sha256, fileNameHint: frozen.objectName,
            expectedLibraryId: snapshot.library.libraryId, expectedEpoch: snapshot.library.epoch
        })
    }
    for (const block of snapshot.blocks) {
        block.bytes = fromBase64(block.bytesBase64)
        delete block.bytesBase64
        delete block.publishedScopes
        if (!['book', 'points', 'text'].includes(block.kind) || block.bytes.length !== block.size ||
            await sha256Hex(block.bytes) !== block.digest) throw new Error('Invalid content block in synchronization backup')
    }
    return snapshot
}

export async function migrateLegacyData(repo, localPayload, remotePayload, makeOperations) {
    const first = await repo.ensureMeta()
    if (!first.migratedFromV2) {
        const local = await makeOperations(await localPayload())
        await repo.importOperationsOnce(local.operations, 'migratedFromV2', local.blocks)
    }
    if (!first.importedRemoteV2 && remotePayload) {
        const remote = await remotePayload()
        const input = remote ? await makeOperations(remote) : { operations: [], blocks: [] }
        await repo.importOperationsOnce(input.operations, 'importedRemoteV2', input.blocks)
    }
}

export async function saveAuthoritySnapshot(repo, writeVerified) {
    const snapshot = await repo.snapshotAuthority()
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

export async function rotateEpoch(repo, sync, writeVerified) {
    const flushed = await sync({ force: true })
    if (!flushed?.success || flushed.deferred || flushed.corrupt?.length || flushed.equivocations?.length) {
        throw new Error('Complete a verified synchronization before rotating its epoch')
    }
    const previous = await repo.ensureMeta()
    const result = await acquireSyncLock(previous.libraryId, async ({ assertHeld }) => {
        const backup = await saveAuthoritySnapshot(repo, writeVerified)
        await assertHeld()
        const next = await repo.advanceEpoch(previous.epoch + 1, backup.snapshot, {
            initialize: true, backupName: backup.name
        })
        return { epoch: next.epoch, backupName: backup.name }
    })
    if (!result.acquired) throw new Error('Synchronization is active in another window')
    const sealed = await sync({ force: true })
    return { ...result.value, sealed: Boolean(sealed?.success && sealed.epochSealed) }
}

export async function recoverNewEpoch(repo, remoteEpoch, sync, writeVerified, projectionOptions) {
    const previous = await repo.ensureMeta()
    const result = await acquireSyncLock(previous.libraryId, async ({ assertHeld }) => {
        const backup = await saveAuthoritySnapshot(repo, writeVerified)
        await assertHeld()
        await repo.advanceEpoch(remoteEpoch, backup.snapshot, { backupName: backup.name })
        return backup
    })
    if (!result.acquired) throw new Error('Synchronization is active in another window')
    const received = await sync({ force: true })
    if (!received?.success || received.deferred) return { backupName: result.value.name, restored: false }
    await repo.restoreAuthority(result.value.snapshot, {
        ...projectionOptions, allowOlder: true, pruneMissing: !(received.corrupt?.length)
    })
    return { backupName: result.value.name, restored: true }
}
