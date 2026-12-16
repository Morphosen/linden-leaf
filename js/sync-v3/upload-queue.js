// js/sync-v3/upload-queue.js
// Persistent resumable chunk upload queue for large book assets (WebDAV / cloud stores).

import { canonicalJson, fieldValues } from './kernel.js'
import { assetScopeKey, uploadSingleAssetBlock } from './assets.js'
import { generateCsprngId128, idbReq, recordEpoch, runIdbTx } from './repository.js'
import { isEntityLive, makeBookKey } from './domain.js'
import { matchesActiveScope } from './binding.js'
import { ObjectStoreError, retryAfterMs } from './transport.js'

export const uploadJobId = (scope, bookId) =>
    canonicalJson([scope?.libraryId || 'linden', scope?.endpointGeneration || null, String(bookId)])

export async function cancelDeletedBookUpload(tx, bookId) {
    if (!tx.objectStoreNames.contains('sync_upload_queue')) return
    const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
    if (core) tx.objectStore('sync_upload_queue').delete(uploadJobId(core, bookId))
}

function runQueueTx(db, mode, fn, extraStores = []) {
    if (!db?.objectStoreNames?.contains?.('sync_upload_queue')) return Promise.resolve(null)
    return runIdbTx(db, ['sync_upload_queue', ...extraStores], mode,
        tx => fn(tx.objectStore('sync_upload_queue'), tx))
}

export class ObsoleteBookUpload extends Error {}

export function assertBookUploadTarget(book, authority, expected) {
    if (!book) throw new ObsoleteBookUpload('Cannot attach a synchronization asset to a missing book')
    if (authority && !isEntityLive('book', authority)) {
        throw new ObsoleteBookUpload('Cannot attach a synchronization asset to a retired book')
    }
    if (expected && ((book.blobRevision || null) !== (expected.blobRevision || null) ||
        (book.documentHash || null) !== (expected.documentHash || null))) {
        throw new ObsoleteBookUpload('This book changed while its backup was prepared')
    }
}

const uploadTargetStores = ['books', 'sync_entities']

async function assertBookUploadTargetInTx(tx, bookId, scope, expected) {
    const [book, authority] = await Promise.all([
        idbReq(tx.objectStore('books').get(bookId)),
        idbReq(tx.objectStore('sync_entities').get(canonicalJson(makeBookKey(bookId))))
    ])
    assertBookUploadTarget(book, recordEpoch(authority) === scope.epoch ? authority : null, expected)
}

const nextJobVersion = () => generateCsprngId128()

export async function enqueueBookUpload(db, scope, { bookId, manifest, expected = null, observedAssetDots = null, now = Date.now } = {}) {
    if (!db || !bookId || !manifest?.chunks?.length) return null
    const time = typeof now === 'function' ? now() : Date.now()
    const id = uploadJobId(scope, bookId)
    const expClean = expected ? {
        blobRevision: expected.blobRevision || null,
        documentHash: expected.documentHash || null
    } : null
    const chunkSig = canonicalJson(manifest.chunks)
    const job = {
        id,
        bookId: String(bookId),
        libraryId: scope?.libraryId || 'linden',
        endpointGeneration: scope?.endpointGeneration || null,
        epoch: scope?.epoch ?? null,
        manifest,
        expected: expClean,
        observedAssetDots: Array.isArray(observedAssetDots) ? observedAssetDots : null,
        uploadedDigests: [],
        reservedIdsByDigest: {},
        awaitingVerificationDigests: [],
        awaitingVerificationAttemptsByDigest: {},
        jobVersion: nextJobVersion(),
        attempts: 0,
        nextAttemptAt: time,
        status: 'queued',
        lastError: null,
        createdAt: time,
        updatedAt: time
    }
    const stores = ['sync_meta', ...(expected || !Array.isArray(observedAssetDots) ? uploadTargetStores : [])]
        .filter(name => db.objectStoreNames.contains(name))
    return await runQueueTx(db, 'readwrite', async (store, tx) => {
        if (stores.includes('sync_meta') && !matchesActiveScope(await idbReq(tx.objectStore('sync_meta').get('core_meta')), scope)) {
            throw Object.assign(new Error('Synchronization scope changed before upload was queued'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        let authorityAssetDots = job.observedAssetDots
        if (expected && stores.includes('books') && stores.includes('sync_entities')) {
            await assertBookUploadTargetInTx(tx, job.bookId, scope, expClean)
        }
        if (authorityAssetDots == null && stores.includes('sync_entities')) {
            const auth = await idbReq(tx.objectStore('sync_entities').get(canonicalJson(makeBookKey(job.bookId))))
            authorityAssetDots = (auth?.P || []).filter(d => d[2] === 'asset').map(d => [d[0], d[1]])
        }
        const existing = await idbReq(store.get(id))
        const sameManifest = Boolean(
            existing && (existing.epoch == null || existing.epoch === job.epoch) &&
            existing.manifest?.size === manifest.size &&
            canonicalJson(existing.manifest?.chunks || []) === chunkSig &&
            (existing.expected?.blobRevision || null) === (expClean?.blobRevision || null) &&
            (existing.expected?.documentHash || null) === (expClean?.documentHash || null)
        )
        const preserveSame = sameManifest && existing.status !== 'failed'
        const preservedDigests = preserveSame ? (existing.uploadedDigests || []) : []
        const preservedReserved = preserveSame && existing.reservedIdsByDigest ? existing.reservedIdsByDigest : {}
        const preservedAwait = preserveSame && existing.awaitingVerificationDigests ? existing.awaitingVerificationDigests : []
        const preservedPollCounts = preserveSame && existing.awaitingVerificationAttemptsByDigest ? existing.awaitingVerificationAttemptsByDigest : {}
        const merged = {
            ...job,
            observedAssetDots: preserveSame && Array.isArray(existing.observedAssetDots) ? existing.observedAssetDots : authorityAssetDots,
            jobVersion: (preserveSame && existing.jobVersion) ? existing.jobVersion : job.jobVersion,
            uploadedDigests: [...new Set(preservedDigests)],
            reservedIdsByDigest: { ...preservedReserved },
            awaitingVerificationDigests: [...new Set(preservedAwait)],
            awaitingVerificationAttemptsByDigest: { ...preservedPollCounts },
            createdAt: existing?.createdAt || time
        }
        store.put(merged)
        return merged
    }, stores)
}

// A job survives reconnects. Only the current session may advance or remove it.
async function updateClaimedJob(db, jobId, expectedVersion, scope, nextJob) {
    return runQueueTx(db, 'readwrite', async (store, tx) => {
        const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
        if (!matchesActiveScope(core, scope)) {
            throw Object.assign(new Error('Upload session expired'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        const current = await idbReq(store.get(jobId))
        if (!current || (current.jobVersion ?? null) !== expectedVersion) return false
        if (nextJob) store.put(nextJob)
        else store.delete(jobId)
        return true
    }, ['sync_meta'])
}

export async function getPendingBookUploads(db, scope = null) {
    const rows = (await runQueueTx(db, 'readonly', store => {
        if (scope?.libraryId && scope?.endpointGeneration && store.indexNames.contains('byScope')) {
            return idbReq(store.index('byScope').getAll([scope.libraryId, scope.endpointGeneration]))
        }
        return idbReq(store.getAll())
    })) || []
    if (!scope) return rows
    return rows.filter(r =>
        r &&
        (!scope.libraryId || r.libraryId === scope.libraryId) &&
        (!scope.endpointGeneration || r.endpointGeneration === scope.endpointGeneration)
    )
}

export async function getBookUploadSummary(db, scope) {
    const rows = await getPendingBookUploads(db, scope)
    const activeJobs = []
    const failedJobs = []
    for (const row of rows) {
        if (!row) continue
        if (row.status === 'failed') failedJobs.push(row)
        else activeJobs.push(row)
    }
    return {
        activeCount: activeJobs.length,
        failedCount: failedJobs.length,
        totalCount: rows.length,
        activeJobs,
        failedJobs
    }
}

export async function countBookUploads(db, scope, { includeFailed = false } = {}) {
    const summary = await getBookUploadSummary(db, scope)
    return includeFailed ? summary.totalCount : summary.activeCount
}

export async function retryFailedBookUpload(db, scope, jobIdOrBookId, { now = Date.now } = {}) {
    const time = typeof now === 'function' ? now() : Date.now()
    const targetId = String(jobIdOrBookId || '')
    const fallbackId = uploadJobId(scope, targetId)
    return await runQueueTx(db, 'readwrite', async (store, tx) => {
        const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
        if (!matchesActiveScope(core, scope)) {
            throw Object.assign(new Error('Upload session expired'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        const existing = await idbReq(store.get(targetId)) || await idbReq(store.get(fallbackId))
        if (!existing || existing.libraryId !== core.libraryId || existing.endpointGeneration !== core.endpointGeneration) return null
        const next = {
            ...existing,
            status: 'queued',
            attempts: 0,
            nextAttemptAt: time,
            lastError: null,
            jobVersion: nextJobVersion(),
            updatedAt: time
        }
        store.put(next)
        return next
    }, ['sync_meta'])
}

export async function dismissFailedBookUpload(db, scope, jobIdOrBookId) {
    const targetId = String(jobIdOrBookId || '')
    const fallbackId = uploadJobId(scope, targetId)
    return await runQueueTx(db, 'readwrite', async (store, tx) => {
        const core = await idbReq(tx.objectStore('sync_meta').get('core_meta'))
        if (!matchesActiveScope(core, scope)) {
            throw Object.assign(new Error('Upload session expired'), { code: 'SYNC_SCOPE_CHANGED' })
        }
        const existing = await idbReq(store.get(targetId)) || await idbReq(store.get(fallbackId))
        if (!existing || existing.libraryId !== core.libraryId || existing.endpointGeneration !== core.endpointGeneration) return false
        store.delete(existing.id)
        return true
    }, ['sync_meta'])
}

async function dueUploads(db, scope, now) {
    if (typeof IDBKeyRange === 'undefined') return getPendingBookUploads(db, scope)
    const prefix = [scope.libraryId, scope.endpointGeneration]
    const range = IDBKeyRange.bound([...prefix, 0], [...prefix, now])
    return await runQueueTx(db, 'readonly', store =>
        idbReq(store.index('byScopeNextAttempt').getAll(range))) || []
}

export function classifyUploadError(err) {
    const kind = err?.errorKind
    if (kind === 'rate_limit' || err?.status === 429) {
        return { retryable: true, status: 'paused', category: 'rate_limit' }
    }
    if (kind === 'quota') {
        return { retryable: true, status: 'paused', category: 'quota' }
    }
    if (kind === 'auth' || err?.status === 401 || (err?.status === 403 && kind !== 'rate_limit' && kind !== 'quota')) {
        return { retryable: true, status: 'auth_required', category: 'auth' }
    }
    if (err instanceof ObjectStoreError && (err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504 || (err.status === 0 && kind === 'transient'))) {
        return { retryable: true, status: 'paused', category: 'transient' }
    }
    if (err?.retryable === true || err?.isAwaitingVerification === true || err?.code === 'AWAITING_VERIFICATION' ||
        kind === 'transient' || [500, 502, 503, 504].includes(err?.status) ||
        err?.name === 'TypeError' || /network|fetch|timeout|budget|awaiting verification/i.test(err?.message || '')) {
        return { retryable: true, status: 'paused', category: 'transient' }
    }
    return { retryable: false, status: 'failed', category: 'permanent' }
}

export { matchesActiveScope }

export async function processBookUploadQueue(db, repo, store, scope, {
    now = Date.now,
    signal = undefined,
    assertHeld = null,
    onProgress = null,
    commitBookAsset = null,
    maxJobs = 4,
    maxChunksPerPass = Infinity
} = {}) {
    const pending = await dueUploads(db, scope, typeof now === "function" ? now() : now)
    if (!pending.length) {
        const summary = await getBookUploadSummary(db, scope)
        return {
            completed: 0, paused: 0, failed: 0, deferred: summary.activeCount,
            remaining: summary.activeCount, failedCount: summary.failedCount, failedJobs: summary.failedJobs
        }
    }

    const scopeKey = assetScopeKey(scope)
    const timeNow = () => (typeof now === 'function' ? now() : Date.now())
    let completed = 0
    let paused = 0
    let failed = 0
    let deferred = 0
    let handled = 0
    let chunksThisPass = 0

    for (const rawJob of pending) {
        if (handled >= maxJobs || chunksThisPass >= maxChunksPerPass) break
        if (typeof repo?.ensureMeta === 'function' && !matchesActiveScope(await repo.ensureMeta(), scope)) {
            deferred++
            break
        }
        if (rawJob.status === 'failed') {
            continue
        }
        if ((rawJob.nextAttemptAt || 0) > timeNow()) {
            deferred++
            continue
        }
        let claimedVersion = rawJob.jobVersion ?? null
        const canVerifyTarget = Boolean(commitBookAsset && uploadTargetStores.every(name => db.objectStoreNames.contains(name)))
        let authorityHasExactAsset = false
        if (canVerifyTarget) {
            try {
                authorityHasExactAsset = await runIdbTx(db, uploadTargetStores, 'readonly', async tx => {
                    const [book, authority] = await Promise.all([
                        idbReq(tx.objectStore('books').get(rawJob.bookId)),
                        idbReq(tx.objectStore('sync_entities').get(canonicalJson(makeBookKey(rawJob.bookId))))
                    ])
                    const activeAuthority = recordEpoch(authority) === scope.epoch ? authority : null
                    assertBookUploadTarget(book, activeAuthority, rawJob.expected)
                    return Boolean(
                        activeAuthority &&
                        fieldValues(activeAuthority, 'asset').some(entry => canonicalJson(entry.value) === canonicalJson(rawJob.manifest))
                    )
                })
            } catch (error) {
                if (!(error instanceof ObsoleteBookUpload)) throw error
                await updateClaimedJob(db, rawJob.id, claimedVersion, scope)
                continue
            }
        }
        if (rawJob.epoch != null && scope.epoch != null && rawJob.epoch !== scope.epoch) {
            if (rawJob.epoch > scope.epoch || !canVerifyTarget) {
                await updateClaimedJob(db, rawJob.id, claimedVersion, scope)
                continue
            }
            const reboundVersion = nextJobVersion()
            const reboundJob = { ...rawJob, epoch: scope.epoch, jobVersion: reboundVersion, updatedAt: timeNow() }
            if (!await updateClaimedJob(db, rawJob.id, claimedVersion, scope, reboundJob)) continue
            rawJob.epoch = scope.epoch
            rawJob.jobVersion = reboundVersion
            claimedVersion = reboundVersion
        }
        const chunks = Array.isArray(rawJob.manifest?.chunks) ? rawJob.manifest.chunks : []
        const refs = chunks.map(c => ({ digest: c.$ll3Block, size: c.size, kind: c.kind || 'book' }))
        const uniqueDigests = [...new Set(refs.map(r => r.digest).filter(Boolean))]
        const receiptSet = typeof repo.getPublishedBlockDigests === 'function'
            ? await repo.getPublishedBlockDigests(scopeKey, uniqueDigests)
            : new Set()
        if (authorityHasExactAsset && uniqueDigests.length > 0 && uniqueDigests.every(d => receiptSet.has(d))) {
            await updateClaimedJob(db, rawJob.id, claimedVersion, scope)
            continue
        }
        handled++
        let job = {
            ...rawJob,
            epoch: rawJob.epoch ?? scope.epoch ?? null,
            uploadedDigests: [...new Set(rawJob.uploadedDigests || [])],
            reservedIdsByDigest: { ...(rawJob.reservedIdsByDigest || {}) },
            awaitingVerificationDigests: [...new Set(rawJob.awaitingVerificationDigests || [])],
            awaitingVerificationAttemptsByDigest: { ...(rawJob.awaitingVerificationAttemptsByDigest || {}) }
        }
        const uploadedSet = new Set(job.uploadedDigests)
        const awaitingSet = new Set(job.awaitingVerificationDigests)
        const pollCounts = { ...job.awaitingVerificationAttemptsByDigest }
        for (const d of receiptSet || []) { uploadedSet.add(d); awaitingSet.delete(d); delete pollCounts[d] }
        let rateLimitedOrTransient = false
        let failedJob = false
        let superseded = false
        let scopeChanged = false

        for (let i = 0; i < refs.length; i++) {
            const ref = refs[i]
            if (uploadedSet.has(ref.digest)) continue
            if (chunksThisPass >= maxChunksPerPass) {
                deferred++
                rateLimitedOrTransient = true
                break
            }
            const loadedMap = await repo.getContentBlocks([ref.digest])
            const local = loadedMap.get(ref.digest)
            if (local?.publishedScopes?.includes(scopeKey)) {
                uploadedSet.add(ref.digest)
                awaitingSet.delete(ref.digest)
                delete pollCounts[ref.digest]
                continue
            }
            try {
                await uploadSingleAssetBlock(repo, store, scope, ref, local, {
                    signal,
                    assertHeld: async () => {
                        await assertHeld?.()
                        if (typeof repo.ensureMeta === 'function' && !matchesActiveScope(await repo.ensureMeta(), scope)) {
                            throw Object.assign(new Error('Synchronization scope changed before upload'), { code: 'SYNC_SCOPE_CHANGED' })
                        }
                    },
                    receiptChecked: true,
                    awaitingVerification: awaitingSet.has(ref.digest),
                    verificationAttempts: pollCounts[ref.digest] || 0,
                    reservedId: job.reservedIdsByDigest[ref.digest] || null,
                    onReservedId: async (digest, resId) => {
                        job = {
                            ...job,
                            reservedIdsByDigest: { ...job.reservedIdsByDigest, [digest]: resId },
                            updatedAt: timeNow()
                        }
                        if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) {
                            throw Object.assign(new Error('Upload job was superseded'), { code: 'UPLOAD_SUPERSEDED' })
                        }
                    }
                })
                if (typeof repo?.ensureMeta === 'function' && !matchesActiveScope(await repo.ensureMeta(), scope)) {
                    scopeChanged = true
                    deferred++
                    break
                }
                chunksThisPass++
                uploadedSet.add(ref.digest)
                awaitingSet.delete(ref.digest)
                delete pollCounts[ref.digest]
                job = {
                    ...job,
                    uploadedDigests: [...uploadedSet],
                    awaitingVerificationDigests: [...awaitingSet],
                    awaitingVerificationAttemptsByDigest: { ...pollCounts },
                    attempts: 0,
                    status: 'uploading',
                    lastError: null,
                    updatedAt: timeNow()
                }
                if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) { superseded = true; break }
                if (typeof onProgress === 'function') {
                    onProgress({ bookId: job.bookId, done: refs.filter(r => uploadedSet.has(r.digest)).length, total: refs.length })
                }
            } catch (err) {
                if (err?.code === 'UPLOAD_SUPERSEDED') {
                    superseded = true
                    break
                }
                if (err?.code === 'SYNC_SCOPE_CHANGED') {
                    scopeChanged = true
                    deferred++
                    break
                }
                const t = timeNow()
                const classified = classifyUploadError(err)
                if (classified.retryable) {
                    if (err?.isAwaitingVerification) {
                        awaitingSet.add(ref.digest)
                        pollCounts[ref.digest] = (pollCounts[ref.digest] || 0) + 1
                    }
                    const ra = retryAfterMs(err?.retryAfter, t)
                    const nextAttempts = (job.attempts || 0) + 1
                    const backoff = classified.category === 'auth'
                        ? 5_000
                        : (classified.category === 'quota'
                            ? 300_000
                            : (err?.isAwaitingVerification
                                ? Math.max(ra, Math.min(15_000, 2000 * nextAttempts))
                                : (err?.isLocalBudget
                                    ? Math.max(ra, Math.min(15_000, 3000 * nextAttempts))
                                    : Math.max(ra, Math.min(300_000, 5000 * (2 ** Math.min(6, nextAttempts)))))))
                    job = {
                        ...job,
                        uploadedDigests: [...uploadedSet],
                        awaitingVerificationDigests: [...awaitingSet],
                        awaitingVerificationAttemptsByDigest: { ...pollCounts },
                        status: classified.status,
                        attempts: nextAttempts,
                        nextAttemptAt: t + backoff,
                        lastError: err?.message || String(err),
                        updatedAt: t
                    }
                    if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) { superseded = true; break }
                    paused++
                    deferred++
                    rateLimitedOrTransient = true
                    break
                }
                job = {
                    ...job,
                    uploadedDigests: [...uploadedSet],
                    awaitingVerificationDigests: [...awaitingSet],
                    awaitingVerificationAttemptsByDigest: { ...pollCounts },
                    status: 'failed',
                    attempts: (job.attempts || 0) + 1,
                    nextAttemptAt: Number.MAX_SAFE_INTEGER,
                    lastError: err?.message || String(err),
                    updatedAt: t
                }
                if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) { superseded = true; break }
                failed++
                failedJob = true
                break
            }
        }

        if (scopeChanged) break
        if (superseded || failedJob) continue
        if (rateLimitedOrTransient) {
            if (job.status === 'paused' || job.status === 'auth_required') break
            continue
        }

        const allDone = refs.length > 0 && refs.every(r => uploadedSet.has(r.digest))
        if (allDone) {
            if (typeof repo?.ensureMeta === 'function' && !matchesActiveScope(await repo.ensureMeta(), scope)) {
                deferred++
                break
            }
            const latest = await runQueueTx(db, 'readonly', s => idbReq(s.get(job.id)))
            if (!latest || (latest.jobVersion ?? null) !== claimedVersion) continue
            try {
                let commitRes = null
                if (typeof commitBookAsset === 'function') {
                    commitRes = await commitBookAsset(job.bookId, job.manifest, [], job.expected, {
                        scope,
                        uploadJobId: job.id,
                        uploadJobVersion: claimedVersion,
                        observedAssetDots: job.observedAssetDots ?? null
                    })
                }
                if (!commitRes?.queueCleared) {
                    await updateClaimedJob(db, job.id, claimedVersion, scope)
                }
                completed++
            } catch (err) {
                if (err instanceof ObsoleteBookUpload) {
                    await updateClaimedJob(db, job.id, claimedVersion, scope)
                    continue
                }
                if (err?.code === 'UPLOAD_SUPERSEDED') continue
                if (err?.code === 'SYNC_SCOPE_CHANGED') {
                    deferred++
                    break
                }
                const t = timeNow()
                const classified = classifyUploadError(err)
                if (classified.retryable) {
                    const nextAttempts = (job.attempts || 0) + 1
                    job = {
                        ...job,
                        uploadedDigests: [...uploadedSet],
                        awaitingVerificationDigests: [...awaitingSet],
                        awaitingVerificationAttemptsByDigest: { ...pollCounts },
                        status: classified.status,
                        attempts: nextAttempts,
                        nextAttemptAt: t + (classified.category === 'auth' ? 5_000 : Math.min(300_000, 5000 * (2 ** Math.min(6, nextAttempts)))),
                        lastError: err?.message || String(err),
                        updatedAt: t
                    }
                    if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) continue
                    paused++
                    deferred++
                    break
                }
                job = {
                    ...job,
                    uploadedDigests: [...uploadedSet],
                    awaitingVerificationDigests: [...awaitingSet],
                    awaitingVerificationAttemptsByDigest: { ...pollCounts },
                    status: 'failed',
                    attempts: (job.attempts || 0) + 1,
                    nextAttemptAt: Number.MAX_SAFE_INTEGER,
                    lastError: err?.message || String(err),
                    updatedAt: t
                }
                if (!await updateClaimedJob(db, job.id, claimedVersion, scope, job)) continue
                failed++
            }
        }
    }

    const summary = await getBookUploadSummary(db, scope)
    return {
        completed, paused, failed, deferred,
        remaining: summary.activeCount,
        failedCount: summary.failedCount,
        failedJobs: summary.failedJobs
    }
}
