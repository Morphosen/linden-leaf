import { computeContentHash, contentIdentityRelation, identityHashes, identityAliases } from './document-identity.js'
export { computeContentHash } from './document-identity.js'
import { normalizeTimestampMs, mergeSessionIntervals, calculateIntervalUnionSeconds, buildPdfDrawingKey, remapPdfDrawingId, getSessionDur, computeActiveSessionSeconds } from './reading-data.js'
export { normalizeTimestampMs, mergeSessionIntervals, calculateIntervalUnionSeconds, buildPdfDrawingKey, remapPdfDrawingId, getSessionDur, computeActiveSessionSeconds } from './reading-data.js'
// db.js - IndexedDB storage wrapper & EP-SCK+ Façade for Universal E-Book Reader
import { buildTranslationRevisionArchive, checkTranslationCompatibility } from './translation-job-core.js'
import { resolveReadingState } from './book-metadata.js'
import { withReadableBookTitle } from './book-title.js'
import { getLocale, isEnglish, t } from './i18n.js'
import { RESTORE_STORES, RESTORE_TOMBSTONE_STORES, coalesceRestoreEntries, commitRestoreAuthority, computeRecordRevision, matchesRestoreBook, restoreRecordTime } from './backup-restore-authority.js'
import {
    SyncRepository,
    normalizeTombstoneTypeCanonical,
    readInkEvents,
    recordEpoch,
    runIdbTx,
    upgradeDbToV18
} from './sync-v3/repository.js'
import {
    collectPendingProgressBackupRecords,
    deletePendingProgressBackupStorageKey,
    enqueueSnapshotCleanupInTx,
    getCachedActiveLibraryId,
    getLocallyHiddenBookIdsInTx,
    hideBookLocallyInDb,
    processSnapshotCleanupQueue,
    removePendingProgressBackupRecord,
    setCachedActiveLibraryId,
    unhideBookLocallyInTx,
    writePendingProgressBackupRecord
} from './sync-v3/local-state.js'
export const getActiveSyncLibraryId = getCachedActiveLibraryId
import { isActiveBinding } from './sync-v3/binding.js'
import { isHighlightForRecentOnlyBook, saveLocalRecentPdfDrawing, syncPromotedBookChildren } from './sync-v3/recent-isolation.js'
import { canonicalJson, fieldValues, parseEntityKey } from './sync-v3/kernel.js'
import { classifyBookAvailability, collectAssetReferences, hydrateInkStroke, hydrateNoteState, noteBlockReference, prepareDrawingStrokes, prepareNoteContent, readNoteContent } from './sync-v3/assets.js'
import { sha256Hex } from './sync-v3/codec.js'
import { assertBookUploadTarget, cancelDeletedBookUpload } from './sync-v3/upload-queue.js'
import { applyV3ProjectionsInTx, pdfInkProjectionRecord } from './sync-v3/projector.js'
export { applyV3ProjectionsInTx }
import { encodeInkBranch, isInkBranch, iterateInkBranch, makeInkEvent, needInkEvents } from './sync-v3/ink.js'
import {
    buildRecoveryPatch,
    buildSettingsPatch,
    isEntityLive,
    isEntityTombstoned,
    makeBookKey,
    makeBookTagKey,
    makeBookmarkKey,
    makeBookSettingsKey,
    makeCustomListKey,
    makeHighlightKey,
    makeListMemberKey,
    makePdfDrawingKey,
    makePortalKey,
    makeProgressKey,
    makeReadingPresetKey,
    makeSessionKey,
    makeSettingsKey,
    makeTagDefKey,
    makeTranslationKey,
    projectEntityMap,
    projectPdfDrawingBranches,
    resolvePdfDrawingVersionKey,
    sanitizeSettingsForSync
} from './sync-v3/domain.js'

import { extractPrecondition } from './sync-v3/domain.js'

const DB_NAME = 'UniversalReaderDB'
const DB_VERSION = 18

const delStoreKey = (delStore, type, id) => {
    const cleanId = String(id)
    if (delStore && Array.isArray(delStore.keyPath)) {
        return [normalizeTombstoneTypeCanonical(type), cleanId]
    }
    return cleanId
}

const putTombstoneRecord = (delStore, record) => {
    if (!delStore || !record || record.id == null) return
    const type = normalizeTombstoneTypeCanonical(record.type || record.recordType)
    delStore.put({ ...record, id: String(record.id), type })
}

const withSyncStores = (db, storeNames) => {
    if (!db?.objectStoreNames?.contains?.('sync_entities')) return storeNames
    const out = [...storeNames]
    for (const s of ['sync_entities', 'sync_dirty', 'sync_meta', 'sync_actor_hw', 'sync_dep_dirty']) {
        if (db.objectStoreNames.contains(s) && !out.includes(s)) out.push(s)
    }
    return out
}

const buildCoreBookMeta = (book = {}) => ({
    title: book.title || '',
    author: book.author || '',
    format: book.format || '',
    size: book.size || 0,
    filename: book.filename || '',
    documentHash: book.documentHash || null,
    documentHashAliases: Array.isArray(book.documentHashAliases) ? book.documentHashAliases : [],
    blobRevision: book.blobRevision || null,
    revisionOrigin: book.revisionOrigin || null,
    addedAt: book.addedAt || 0,
    stableKey: book.stableKey || null,
    textFingerprint: book.textFingerprint || null,
    txtLayoutVersion: book.txtLayoutVersion ?? null,
    language: book.language || null
})

const BOOK_CRDT_OPT_FIELDS = [
    'customTitle', 'customAuthor', 'isFavorite', 'isArchived',
    'archivedAt', 'readingStatus', 'completedAt', 'rating',
    'cloudBackup', 'cropSettings'
]

const buildBookCrdtOperations = (bookId, incomingMeta, prevBook = null, options = {}) => {
    const ops = []
    const patch = {}
    const isFullCreate = incomingMeta.title != null && !prevBook
    if (isFullCreate) {
        patch.presence = ['put', true]
        patch.coreMeta = ['put', buildCoreBookMeta(incomingMeta)]
    } else if (
        incomingMeta.title !== undefined ||
        incomingMeta.author !== undefined ||
        incomingMeta.documentHash !== undefined ||
        incomingMeta.blobRevision !== undefined ||
        incomingMeta.language !== undefined ||
        incomingMeta.textFingerprint !== undefined
    ) {
        patch.presence = ['put', true]
        patch.coreMeta = ['put', buildCoreBookMeta({ ...(prevBook || {}), ...incomingMeta })]
    }
    for (const f of BOOK_CRDT_OPT_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(incomingMeta, f)) {
            patch[f] = ['put', incomingMeta[f]]
        }
    }
    if (Object.keys(patch).length > 0) {
        ops.push({
            entityKey: makeBookKey(bookId),
            patch,
            seenByField: options?.editorToken?.observedDotsByField ?? null,
            onMutated: options?.onBookMutated || null
        })
    }
    if (Array.isArray(incomingMeta.tags)) {
        const prevTags = new Set(Array.isArray(prevBook?.tags) ? prevBook.tags : [])
        const nextTags = new Set(incomingMeta.tags.filter(Boolean))
        for (const tag of nextTags) {
            if (!prevTags.has(tag)) {
                ops.push({
                    entityKey: makeTagDefKey(tag),
                    patch: { presence: ['put', true], name: ['put', tag] }
                })
                ops.push({
                    entityKey: makeBookTagKey(bookId, tag),
                    patch: { presence: ['put', true] }
                })
            }
        }
        for (const tag of prevTags) {
            if (!nextTags.has(tag)) {
                ops.push({
                    entityKey: makeBookTagKey(bookId, tag),
                    patch: { presence: ['remove', null] }
                })
            }
        }
    }
    if (Array.isArray(incomingMeta.customListIds)) {
        const prevLists = new Set(Array.isArray(prevBook?.customListIds) ? prevBook.customListIds : [])
        const nextLists = new Set(incomingMeta.customListIds.filter(Boolean))
        for (const lid of nextLists) {
            if (!prevLists.has(lid)) {
                ops.push({
                    entityKey: makeListMemberKey(lid, bookId),
                    patch: { presence: ['put', true] }
                })
            }
        }
        for (const lid of prevLists) {
            if (!nextLists.has(lid)) {
                ops.push({
                    entityKey: makeListMemberKey(lid, bookId),
                    patch: { presence: ['remove', null] }
                })
            }
        }
    }
    return ops
}

const buildHighlightCrdtOps = (hl, options = {}) => {
    const patch = {
        presence: ['put', true],
        bookRef: ['put', {
            bookGen: hl.bookId || '',
            blobRevision: hl.blobRevision || null,
            revisionOrigin: hl.revisionOrigin || null,
            documentHash: hl.documentHash || null
        }],
        anchor: ['put', {
            cfi: hl.cfi || null,
            text: hl.text || '',
            formatType: hl.formatType || null,
            pageIndex: hl.pageIndex ?? null,
            pdfTarget: hl.pdfTarget || null,
            chapterTitle: hl.chapterTitle || '',
            createdAt: hl.createdAt || 0
        }],
        note: ['put', options.noteValue ?? (hl.note || '')],
        style: ['put', {
            color: hl.color || '#facc15',
            style: hl.style || 'highlight'
        }]
    }
    return [{
        entityKey: makeHighlightKey(hl.id),
        patch,
        token: options?.editorToken,
        seenByField: options?.editorToken?.observedDotsByField ?? null,
        onMutated: options?.onMutated || null
    }]
}

let dbInstance = null
let _openPromise = null
const defaultSyncRepo = new SyncRepository({ openDbFn: () => openDB() })

// Helper: Normalize any timestamp format (epoch ms number, Date object, ISO string) to numerical epoch ms (LL-29)

// Helper: Format Date to local 'YYYY-MM-DD'
export const toLocalDateKey = (dateInput = new Date()) => {
    const d = dateInput instanceof Date ? dateInput : new Date(dateInput)
    if (isNaN(d.getTime())) return new Date().toISOString().slice(0, 10)
    const year = d.getFullYear()
    const month = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${year}-${month}-${day}`
}

export const openDB = () => {
    if (dbInstance) return Promise.resolve(dbInstance)
    if (_openPromise) return _openPromise
    if (typeof indexedDB === 'undefined') {
        return Promise.reject(new Error('IndexedDB is not available in current environment'))
    }
    _openPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION)
        
        req.onupgradeneeded = e => {
            const db = e.target.result
            
            // Store for Books (Metadata only)
            if (!db.objectStoreNames.contains('books')) {
                const bookStore = db.createObjectStore('books', { keyPath: 'id' })
                bookStore.createIndex('addedAt', 'addedAt', { unique: false })
                bookStore.createIndex('lastReadAt', 'lastReadAt', { unique: false })
            }

            // Store for Book Binary Files (Separated from metadata to prevent OOM)
            if (!db.objectStoreNames.contains('book_files')) {
                db.createObjectStore('book_files', { keyPath: 'id' })
            }

            // Store for Bookmarks
            if (!db.objectStoreNames.contains('bookmarks')) {
                const bmStore = db.createObjectStore('bookmarks', { keyPath: 'id' })
                bmStore.createIndex('bookId', 'bookId', { unique: false })
            }

            // Store for Highlights & Notes
            if (!db.objectStoreNames.contains('highlights')) {
                const hlStore = db.createObjectStore('highlights', { keyPath: 'id' })
                hlStore.createIndex('bookId', 'bookId', { unique: false })
            }

            // Store for App Settings & State
            if (!db.objectStoreNames.contains('settings')) {
                db.createObjectStore('settings', { keyPath: 'key' })
            }

            // Store for Reading Sessions
            if (!db.objectStoreNames.contains('reading_sessions')) {
                const sessionStore = db.createObjectStore('reading_sessions', { keyPath: 'id' })
                sessionStore.createIndex('bookId', 'bookId', { unique: false })
                sessionStore.createIndex('date', 'date', { unique: false })
                sessionStore.createIndex('startTime', 'startTime', { unique: false })
            }

            // Store for Custom Reading Lists
            if (!db.objectStoreNames.contains('custom_lists')) {
                const listStore = db.createObjectStore('custom_lists', { keyPath: 'id' })
                listStore.createIndex('createdAt', 'createdAt', { unique: false })
            }

            // Store for Deletion Tombstones & Sync v3 stores (upgraded through v18)
            upgradeDbToV18(db, e.target.transaction, e.oldVersion || 0)

            // Store for PDF Page Drawings & Marker Annotations
            if (!db.objectStoreNames.contains('pdf_drawings')) {
                const drawStore = db.createObjectStore('pdf_drawings', { keyPath: 'id' })
                drawStore.createIndex('bookId', 'bookId', { unique: false })
            }

            const drawings = e.target.transaction.objectStore('pdf_drawings')
            if (!drawings.indexNames.contains('contentPage')) {
                drawings.createIndex('contentPage', ['documentHash', 'pageIndex'], { unique: false })
            }

            // Store for Local Cross-Book Full-Text Search Indexes
            if (!db.objectStoreNames.contains('fulltext_index')) {
                const ftStore = db.createObjectStore('fulltext_index', { keyPath: 'bookId' })
                ftStore.createIndex('indexedAt', 'indexedAt', { unique: false })
                ftStore.createIndex('extractorVersion', 'extractorVersion', { unique: false })
            }

            // Store for AI Conversations
            if (!db.objectStoreNames.contains('ai_conversations')) {
                const convStore = db.createObjectStore('ai_conversations', { keyPath: 'id' })
                convStore.createIndex('bookId', 'bookId', { unique: false })
                convStore.createIndex('createdAt', 'createdAt', { unique: false })
                convStore.createIndex('updatedAt', 'updatedAt', { unique: false })
            }

            // Store for AI Messages
            if (!db.objectStoreNames.contains('ai_messages')) {
                const msgStore = db.createObjectStore('ai_messages', { keyPath: 'id' })
                msgStore.createIndex('conversationId', 'conversationId', { unique: false })
                msgStore.createIndex('createdAt', 'createdAt', { unique: false })
            }

            // Store for Chapter Bilingual Translations & Paragraph Cache (v10)
            if (!db.objectStoreNames.contains('chapter_translations')) {
                const transStore = db.createObjectStore('chapter_translations', { keyPath: 'id' })
                transStore.createIndex('bookId', 'bookId', { unique: false })
                transStore.createIndex('chapterKey', 'chapterKey', { unique: false })
                transStore.createIndex('bookChapter', ['bookId', 'chapterKey'], { unique: false })
                transStore.createIndex('updatedAt', 'updatedAt', { unique: false })
            }

            // Store for Persistent Bidirectional Reader Portals (v12)
            if (!db.objectStoreNames.contains('portals')) {
                const portalStore = db.createObjectStore('portals', { keyPath: 'id' })
                portalStore.createIndex('sourceBookId', 'sourceBookId', { unique: false })
                portalStore.createIndex('targetBookId', 'targetBookId', { unique: false })
                portalStore.createIndex('createdAt', 'createdAt', { unique: false })
            }

            // Move v4's embedded files and v7's local paths in one pass. A
            // pre-v4 book can have both fields, so two cursor updates can
            // overwrite each other or replace an existing book_files record.
            if (e.oldVersion > 0 && e.oldVersion < 7) {
                const tx = e.target.transaction
                const bookStore = tx.objectStore('books')
                const fileStore = tx.objectStore('book_files')
                const moveEmbeddedBlob = e.oldVersion < 4
                const cursorReq = bookStore.openCursor()
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result
                    if (!cursor) return
                    const book = cursor.value
                    const blob = moveEmbeddedBlob ? book.blob : null
                    const nativePath = book.nativePath
                    if (!blob && !nativePath) {
                        cursor.continue()
                        return
                    }

                    const fileReq = fileStore.get(book.id)
                    fileReq.onsuccess = () => {
                        const localFile = fileReq.result || { id: book.id }
                        if (blob) {
                            localFile.blob ??= blob
                            delete book.blob
                        }
                        if (nativePath) {
                            localFile.nativePath ??= nativePath
                            delete book.nativePath
                        }
                        fileStore.put(localFile)
                        cursor.update(book)
                        cursor.continue()
                    }
                }
            }
        }

        req.onblocked = () => {
            console.warn('IndexedDB upgrade blocked by another open tab or instance.')
        }

        req.onsuccess = e => {
            dbInstance = e.target.result
            _openPromise = null
            dbInstance.onversionchange = () => {
                dbInstance.close()
                dbInstance = null
                _openPromise = null
                console.warn('IndexedDB version changed; connection closed.')
            }
            resolve(dbInstance)
        }

        req.onerror = e => {
            _openPromise = null
            console.error('IndexedDB open error:', e)
            reject(req.error || e)
        }
    })
    return _openPromise
}

// Content Identity & Revision Management
let _cachedRevisionOrigin = null

export const getRevisionOrigin = async () => {
    if (_cachedRevisionOrigin) return _cachedRevisionOrigin
    try {
        const saved = await getSetting('device_revision_origin')
        if (saved && typeof saved === 'string') {
            _cachedRevisionOrigin = saved
            return saved
        }
        const generated = `orig_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
        await setSetting('device_revision_origin', generated)
        _cachedRevisionOrigin = generated
        return generated
    } catch (e) {
        if (!_cachedRevisionOrigin) {
            _cachedRevisionOrigin = `orig_mem_${Date.now().toString(36)}`
        }
        return _cachedRevisionOrigin
    }
}

export const generateRevision = () => {
    return `rev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

export const isContentIdentityMatching = (item, currentSnapshot, options = {}) => {
    if (!item || !currentSnapshot) return { matches: false, status: 'unconfirmed', pendingConfirmation: true }

    const allowCrossBook = Boolean(options.allowCrossBook || currentSnapshot.allowCrossBook)

    // Different bookId -> if not allowCrossBook, never matches
    if (!allowCrossBook && item.bookId && currentSnapshot.bookId && item.bookId !== currentSnapshot.bookId) {
        return { matches: false, status: 'different_book', pendingConfirmation: false }
    }

    const itemOrigin = item.revisionOrigin || null
    const itemRev = item.blobRevision || null
    const itemHash = item.documentHash || null

    const currentOrigin = currentSnapshot.revisionOrigin || null
    const currentRev = currentSnapshot.blobRevision || null
    const currentHash = currentSnapshot.documentHash || null

    const relation = contentIdentityRelation(item, currentSnapshot)
    if (relation === 'same') return { matches: true, status: 'matched_by_hash', pendingConfirmation: false }
    if (relation === 'different') return { matches: false, status: 'hash_conflict', pendingConfirmation: false }
    // Retain old same-book annotations while their sampled identity is migrated.
    if (!allowCrossBook && itemHash && identityHashes(currentSnapshot).includes(itemHash)) {
        return { matches: true, status: 'matched_legacy_same_book', pendingConfirmation: false }
    }

    // 2. Same origin (or both un-origined) and same revision
    const originsCompatible = (!itemOrigin && !currentOrigin) || (itemOrigin && currentOrigin && itemOrigin === currentOrigin)
    if (originsCompatible) {
        if (itemRev && currentRev) {
            if (itemRev === currentRev) {
                // If one has a hash and the other has a conflicting hash, reject!
                if (relation === 'different') {
                    return { matches: false, status: 'hash_conflict', pendingConfirmation: false }
                }
                return { matches: true, status: 'matched_by_revision', pendingConfirmation: false }
            } else {
                return { matches: false, status: 'revision_mismatch', pendingConfirmation: false }
            }
        } else if (!itemRev && !currentRev && !itemHash && !currentHash) {
            return { matches: true, status: 'matched_unversioned', pendingConfirmation: false }
        }
    }

    // 3. Unconfirmed cases (different origin without matching hash, or legacy without revision/hash)
    const isLegacy = !itemRev && !itemHash
    return {
        matches: false,
        status: isLegacy ? 'legacy_unconfirmed' : 'unconfirmed',
        pendingConfirmation: true
    }
}

// Books CRUD
const EPUB_RANGE_BYTES = 2 * 1024 * 1024
export const LARGE_PDF_SNAPSHOT_THRESHOLD = 25 * 1024 * 1024 // 25 MB

export function createLazySnapshotBlob(filePath, size, type = 'application/pdf', byteOffset = 0, byteLength = null) {
    const totalSize = (byteLength !== null && byteLength !== undefined) ? byteLength : size
    const dummy = new Blob([], { type })
    async function readBytes() {
        const isSlice = byteOffset !== 0 || byteLength !== null
        if (isSlice && platformBridge.isTauri && /\.epub$/i.test(filePath)) {
            if (!totalSize) return new ArrayBuffer(0)
            const read = async (offset, length) => {
                const bytes = await platformBridge.readFileBuffer(filePath, { offset, length })
                if (!(bytes instanceof ArrayBuffer) || bytes.byteLength !== length) {
                    throw new Error('Could not read the requested EPUB range')
                }
                return bytes
            }
            if (totalSize <= EPUB_RANGE_BYTES) return read(byteOffset, totalSize)
            const bytes = new Uint8Array(totalSize)
            for (let start = 0; start < totalSize; start += EPUB_RANGE_BYTES) {
                const part = await read(byteOffset + start, Math.min(EPUB_RANGE_BYTES, totalSize - start))
                bytes.set(new Uint8Array(part), start)
            }
            return bytes.buffer
        }
        const buf = await platformBridge.readFileBuffer(filePath)
        if (!buf) throw new Error(`Failed to read native snapshot at: ${filePath}`)
        const bytes = buf instanceof ArrayBuffer ? buf : buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        return isSlice ? bytes.slice(byteOffset, byteOffset + totalSize) : bytes
    }
    const lazyObj = {
        isLazySnapshot: true,
        nativeSnapshotOnly: true,
        nativeSnapshotPath: filePath,
        size: totalSize,
        type,
        byteOffset,
        byteLength: totalSize,
        async materialize() {
            return new Blob([await readBytes()], { type })
        },
        arrayBuffer: readBytes,
        async text() {
            const buf = await this.arrayBuffer()
            return new TextDecoder().decode(buf)
        },
        async bytes() {
            const buf = await this.arrayBuffer()
            return new Uint8Array(buf)
        },
        slice(start = 0, end = totalSize, contentType = type) {
            const s = Math.min(totalSize, Math.max(0, start < 0 ? totalSize + start : start))
            const e = Math.min(totalSize, Math.max(0, end < 0 ? totalSize + end : end))
            const newLength = Math.max(0, e - s)
            return createLazySnapshotBlob(filePath, size, contentType, byteOffset + s, newLength)
        }
    }

    return new Proxy(dummy, {
        get(target, prop) {
            if (prop in lazyObj) {
                const val = lazyObj[prop]
                return typeof val === 'function' ? val.bind(lazyObj) : val
            }
            if (prop === Symbol.toStringTag) return 'Blob'
            const val = Reflect.get(target, prop)
            return typeof val === 'function' ? val.bind(target) : val
        }
    })
}

export async function observeBookRemoval(id) {
    await defaultSyncRepo.ensureMeta()
    const db = await openDB()
    return runIdbTx(db, ['sync_meta', 'sync_entities', 'books', 'book_files'], 'readonly', async tx => {
        const [core, entity, book, file] = await Promise.all([
            idbReqAsync(tx.objectStore('sync_meta').get('core_meta')),
            idbReqAsync(tx.objectStore('sync_entities').get(canonicalJson(makeBookKey(id)))),
            idbReqAsync(tx.objectStore('books').get(id)),
            idbReqAsync(tx.objectStore('book_files').get(id))
        ])
        const { libraryId, endpointGeneration, bindingRevision } = core
        return {
            expectedBinding: { libraryId, endpointGeneration, bindingRevision },
            expectedStateRev: entity?.stateRev ?? null,
            expectedDocumentHash: file?.documentHash ?? book?.documentHash ?? null,
            expectedBlobRevision: file?.blobRevision ?? book?.blobRevision ?? null
        }
    })
}

async function assertEntityPreconditionInTx(tx, { entityKey = null, bookId = null, precondition = null } = {}) {
    if (!precondition) return
    const names = tx.objectStoreNames
    const keyStr = entityKey ? (typeof entityKey === 'string' ? entityKey : canonicalJson(entityKey)) : null
    const needCore = precondition.expectedBinding !== undefined && names.contains('sync_meta')
    const needEnt = precondition.expectedStateRev !== undefined && keyStr && names.contains('sync_entities')
    const needBook = (precondition.expectedDocumentHash !== undefined || precondition.expectedBlobRevision !== undefined) && bookId && names.contains('books')
    const needFile = (precondition.expectedDocumentHash !== undefined || precondition.expectedBlobRevision !== undefined) && bookId && names.contains('book_files')
    const [core, ent, book, file] = await Promise.all([
        needCore ? idbReqAsync(tx.objectStore('sync_meta').get('core_meta')) : null,
        needEnt ? idbReqAsync(tx.objectStore('sync_entities').get(keyStr)) : null,
        needBook ? idbReqAsync(tx.objectStore('books').get(bookId)) : null,
        needFile ? idbReqAsync(tx.objectStore('book_files').get(bookId)) : null
    ])
    const fail = msg => Object.assign(new Error(msg), { code: 'PRECONDITION_FAILED' })
    if (precondition.expectedBinding !== undefined && (core?.pendingBinding || !isActiveBinding(core, precondition.expectedBinding))) {
        throw fail('Precondition failed: active binding changed')
    }
    if (precondition.expectedStateRev !== undefined && (ent?.stateRev ?? null) !== precondition.expectedStateRev) throw fail('Precondition failed: entity revision changed')
    if (precondition.expectedDocumentHash !== undefined && (file?.documentHash ?? book?.documentHash ?? null) !== precondition.expectedDocumentHash) {
        throw fail('Precondition failed: document hash changed')
    }
    if (precondition.expectedBlobRevision !== undefined && (file?.blobRevision ?? book?.blobRevision ?? null) !== precondition.expectedBlobRevision) {
        throw fail('Precondition failed: blob revision changed')
    }
}

export async function reclaimUnusedBookSnapshot(db, path) {
    const bridge = globalThis.platformBridge
    if (!path || !bridge?.reclaimSnapshot) return { status: 'not_found' }
    try {
        const shared = await new Promise((resolve, reject) => {
            const req = db.transaction('book_files', 'readonly').objectStore('book_files').getAll()
            req.onsuccess = () => resolve(req.result.some(file => file.nativeSnapshotPath === path))
            req.onerror = () => reject(req.error)
        })
        if (shared) return { status: 'in_use' }
        const res = await bridge.reclaimSnapshot(path)
        if (res && typeof res === 'object' && res.status) return res
        if (res === false) return { status: 'error', error: 'Native snapshot reclaim returned false' }
        return { status: 'removed' }
    } catch (error) {
        console.warn('[db] Could not reclaim an unused book snapshot:', error)
        return { status: 'error', error: error?.message || String(error) }
    }
}

export const saveBook = async (bookData, { bindNativeSnapshot = false, editorToken = null } = {}) => {
    const db = await openDB()
    const origin = await getRevisionOrigin()
    const { blob, ...meta } = bookData
    const nativePath = bookData.nativePath
    const nativeSnapshotPath = (blob || bindNativeSnapshot) ? bookData.nativeSnapshotPath : null

    return new Promise((resolve, reject) => {
        try {
            const baseStores = (blob || nativePath || nativeSnapshotPath) ? ['books', 'book_files'] : ['books']
            if (db.objectStoreNames.contains('deleted_records')) baseStores.push('deleted_records')
            if (db.objectStoreNames.contains('local_book_visibility')) baseStores.push('local_book_visibility')
            const storeNames = withSyncStores(db, baseStores)
            const tx = db.transaction(storeNames, 'readwrite')
            if (meta.id) unhideBookLocallyInTx(tx, meta.id)
            const bookStore = tx.objectStore('books')
            let latestBookMutated = null
            const onBookMutated = info => { latestBookMutated = info }
            let promotedFromRecent = false
            let promotedBookSnapshot = null

            const explicitBlobRevision = meta.blobRevision || null
            const generatedBlobRevision = (blob || nativeSnapshotPath) ? (explicitBlobRevision || generateRevision()) : explicitBlobRevision
            if (generatedBlobRevision) {
                meta.blobRevision = generatedBlobRevision
            }

            if (meta.title != null) {
                if (blob || nativePath || nativeSnapshotPath) {
                    meta.isCloudOnly = false
                    meta.hasLocalFile = true
                }
                if (meta.totalReadingSeconds == null) meta.totalReadingSeconds = 0
                if (!meta.addedAt) meta.addedAt = Date.now()
                if (meta.lastReadAt === undefined || meta.lastReadAt === null) meta.lastReadAt = 0
                if (meta.lastOpenedAt === undefined || meta.lastOpenedAt === null) meta.lastOpenedAt = 0
                if (!meta._preserveUpdatedAt || !meta.updatedAt) {
                    meta.updatedAt = Date.now()
                }
                delete meta._preserveUpdatedAt
                if (meta.id) {
                    if (storeNames.includes('sync_entities') && typeof bookStore.get === 'function') {
                        const prevReq = bookStore.get(meta.id)
                        prevReq.onsuccess = () => {
                            const prevBook = prevReq.result || null
                            const wasRecentOnly = Boolean(prevBook?.isRecentOnly)
                            const effectiveRecentOnly = meta.isRecentOnly !== undefined ? Boolean(meta.isRecentOnly) : wasRecentOnly
                            if (!effectiveRecentOnly) {
                                defaultSyncRepo.enqueueMutationInTx(tx, buildBookCrdtOperations(
                                    meta.id,
                                    meta,
                                    wasRecentOnly ? null : prevBook,
                                    { editorToken, onBookMutated }
                                ))
                                if (wasRecentOnly) {
                                    promotedFromRecent = true
                                    promotedBookSnapshot = { ...meta, isRecentOnly: false }
                                }
                            }
                        }
                        bookStore.put(meta)
                    } else {
                        bookStore.put(meta)
                        if (!meta.isRecentOnly) {
                            defaultSyncRepo.enqueueMutationInTx(tx, buildBookCrdtOperations(meta.id, meta, null, { editorToken, onBookMutated }))
                        }
                    }
                } else {
                    bookStore.put(meta)
                }
            } else if (meta.id) {
                // Partial metadata update or only file blob update
                const getReq = bookStore.get(meta.id)
                getReq.onsuccess = () => {
                    const existing = getReq.result
                    if (existing) {
                        const prevBook = { ...existing }
                        const wasRecentOnly = Boolean(prevBook.isRecentOnly)
                        Object.assign(existing, meta)
                        if (blob || nativePath || nativeSnapshotPath) {
                            existing.isCloudOnly = false
                            existing.hasLocalFile = true
                        }
                        existing.updatedAt = meta._preserveUpdatedAt ? (meta.updatedAt || Date.now()) : Date.now()
                        delete existing._preserveUpdatedAt
                        bookStore.put(existing)
                        if (!existing.isRecentOnly) {
                            defaultSyncRepo.enqueueMutationInTx(tx, buildBookCrdtOperations(
                                meta.id,
                                wasRecentOnly ? existing : meta,
                                wasRecentOnly ? null : prevBook,
                                { editorToken, onBookMutated }
                            ))
                            if (wasRecentOnly) {
                                promotedFromRecent = true
                                promotedBookSnapshot = { ...existing, isRecentOnly: false }
                            }
                        }
                    }
                }
            }

            let previousSnapshotPath = null
            if ((blob || nativePath || nativeSnapshotPath) && meta.id) {
                const fileStore = tx.objectStore('book_files')
                const fileReq = fileStore.get(meta.id)
                fileReq.onsuccess = () => {
                    const local = fileReq.result || { id: meta.id }
                    const suppliedSnapshot = nativeSnapshotPath || blob?.nativeSnapshotPath || null
                    const suppliedSnapshotPath = typeof suppliedSnapshot === 'object' ? suppliedSnapshot?.path : suppliedSnapshot
                    const isLazy = blob && (blob.isLazySnapshot || blob.nativeSnapshotOnly || typeof blob.materialize === 'function')
                    // A cache inherited from the old record cannot represent newly supplied bytes.
                    const effectiveSnapshotPath = (suppliedSnapshotPath &&
                        (suppliedSnapshotPath !== local.nativeSnapshotPath || isLazy)) ? suppliedSnapshotPath : null
                    const isTauri = typeof platformBridge !== 'undefined' && platformBridge.isTauri
                    const format = (meta.format || '').toLowerCase()
                    const isLargeNativePdf = isTauri &&
                        (format === 'pdf' || (blob?.type && blob.type.includes('pdf'))) &&
                        effectiveSnapshotPath &&
                        ((blob?.size > LARGE_PDF_SNAPSHOT_THRESHOLD) || !blob)

                    if (blob) {
                        previousSnapshotPath = local.nativeSnapshotPath !== effectiveSnapshotPath ? local.nativeSnapshotPath : null
                        local.blobRevision = explicitBlobRevision || generatedBlobRevision || generateRevision()
                        local.revisionOrigin = origin
                        local.documentHash = meta.documentHash !== undefined ? meta.documentHash : null
                        local.nativeSnapshotPath = effectiveSnapshotPath
                        local.nativeSnapshotRevision = effectiveSnapshotPath ? local.blobRevision : null
                        local.nativeSnapshotOrigin = effectiveSnapshotPath ? origin : null
                        local.nativeSnapshotSize = effectiveSnapshotPath ? (blob.size || blob.byteLength || 0) : null

                        if (isLargeNativePdf || isLazy) {
                            local.blob = null
                            local.nativeSnapshotOnly = true
                        } else {
                            local.blob = blob
                            local.nativeSnapshotOnly = false
                        }
                    } else if (effectiveSnapshotPath) {
                        previousSnapshotPath = local.nativeSnapshotPath !== effectiveSnapshotPath ? local.nativeSnapshotPath : null
                        if (!local.blob) {
                            local.blobRevision = explicitBlobRevision || generatedBlobRevision || local.blobRevision || generateRevision()
                            local.revisionOrigin = local.revisionOrigin || origin
                            local.documentHash = meta.documentHash !== undefined ? meta.documentHash : (local.documentHash || null)
                        }
                        local.nativeSnapshotPath = effectiveSnapshotPath
                        local.nativeSnapshotRevision = local.blobRevision
                        local.nativeSnapshotOrigin = local.revisionOrigin
                        local.nativeSnapshotSize = local.blob?.size || meta.size || meta.fileSize || local.nativeSnapshotSize || 0
                        local.nativeSnapshotOnly = !local.blob
                    } else if (nativePath && !local.blob && !local.nativeSnapshotPath) {
                        local.blobRevision = explicitBlobRevision || local.blobRevision || generateRevision()
                        local.revisionOrigin = local.revisionOrigin || origin
                        local.documentHash = meta.documentHash !== undefined ? meta.documentHash : (local.documentHash || null)
                        local.nativeSnapshotSize = meta.size || meta.fileSize || local.nativeSnapshotSize || 0
                        local.nativeSnapshotOnly = true
                        local.blob = null
                    }
                    if (nativePath !== undefined) local.nativePath = nativePath
                    const effectiveSize = local.blob?.size || local.nativeSnapshotSize || meta.size || meta.fileSize || 0
                    const kind = local.nativeSnapshotPath ? 'native-snapshot'
                        : local.blob ? 'embedded-blob' : local.nativePath ? 'linked-file' : 'unknown'
                    local.sourceDescriptor = {
                        kind,
                        path: local.nativeSnapshotPath || (local.blob ? null : local.nativePath) || null,
                        size: effectiveSize,
                        revision: local.blobRevision,
                        documentHash: local.documentHash || null
                    }
                    local.updatedAt = Date.now()
                    fileStore.put(local)
                    const metadata = bookStore.get(meta.id)
                    metadata.onsuccess = () => {
                        if (!metadata.result) return
                        bookStore.put({ ...metadata.result,
                            blobRevision: local.blobRevision, revisionOrigin: local.revisionOrigin,
                            nativeSnapshotPath: local.nativeSnapshotPath, nativeSnapshotRevision: local.nativeSnapshotRevision,
                            nativeSnapshotOrigin: local.nativeSnapshotOrigin, nativeSnapshotSize: local.nativeSnapshotSize,
                            nativeSnapshotOnly: local.nativeSnapshotOnly, sourceDescriptor: local.sourceDescriptor,
                            documentHash: local.documentHash || metadata.result.documentHash || null })
                    }
                }
            }
            // Item 2: Do NOT purge tombstones from deleted_records in saveBook
            tx.oncomplete = async () => {
                if (editorToken && latestBookMutated) {
                    const nextObs = { ...(editorToken.observedDotsByField || {}) }
                    for (const f of Object.keys(meta)) {
                        if (!BOOK_CRDT_OPT_FIELDS.includes(f)) continue
                        nextObs[f] = (latestBookMutated.state?.P || [])
                            .filter(r => r[2] === f)
                            .map(r => [r[0], r[1]])
                    }
                    editorToken.observedDotsByField = nextObs
                    editorToken.stateRev = latestBookMutated.stateRev
                }
                if (promotedFromRecent && promotedBookSnapshot) {
                    try { await syncPromotedBookChildren(db, promotedBookSnapshot, { prepareLegacySyncOperations, makeProgressKey, defaultSyncRepo }) }
                    catch (err) { console.warn('[db.saveBook] Failed to sync promoted recent book children:', err?.message || err) }
                }
                void reclaimUnusedBookSnapshot(db, previousSnapshotPath)
                invalidateReadingStatsCache()
                resolve(meta.id)
            }
            tx.onerror = () => reject(tx.error || new Error('Failed to save book'))
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted'))
        } catch (err) {
            reject(err)
        }
    })
}

function readBookFileRecords(db, id) {
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(['book_files', 'books'], 'readonly')
            const fileStore = tx.objectStore('book_files')
            const bookStore = tx.objectStore('books')

            let fileRecord = null
            let bookRecord = null

            const fReq = fileStore.get(id)
            const bReq = bookStore.get(id)

            fReq.onsuccess = () => { fileRecord = fReq.result || null }
            bReq.onsuccess = () => { bookRecord = bReq.result || null }

            tx.oncomplete = () => resolve({ fileRecord, bookRecord })
            tx.onerror = () => reject(tx.error || new Error(`Failed to read book file records ${id}`))
            tx.onabort = () => reject(tx.error || new Error(`Transaction aborted for records ${id}`))
        } catch (err) {
            reject(err)
        }
    })
}

function bookFilePath(record) {
    return record?.nativeSnapshotPath || record?.nativePath || record?.sourceDescriptor?.path
}

function fileMatchesBookVersion(bookRecord, fileRecord) {
    if (!fileRecord) return false
    const bookHash = bookRecord?.documentHash || null
    const fileHash = fileRecord?.sourceDescriptor?.documentHash || fileRecord?.documentHash || null
    if (bookHash && fileHash && bookHash !== fileHash) return false
    const bookRev = bookRecord?.blobRevision || null
    const fileRev = fileRecord?.sourceDescriptor?.revision || fileRecord?.blobRevision || null
    if (bookRev && fileRev && bookRev !== fileRev) return false
    if (bookRecord?.revisionOrigin && fileRecord?.revisionOrigin && bookRecord.revisionOrigin !== fileRecord.revisionOrigin) return false
    return true
}

export const getBookFileBlob = async id => {
    if (!id) return null
    const db = await openDB()
    let records
    try { records = await readBookFileRecords(db, id) } catch { return null }
    const { fileRecord, bookRecord } = records
    if (fileRecord && !fileMatchesBookVersion(bookRecord, fileRecord)) {
        console.warn('[db.getBookFileBlob] Refusing mismatched local file version for book:', id)
        return null
    }
    if (fileRecord?.blob instanceof Blob) return fileRecord.blob

    const path = bookFilePath(fileRecord)
    const bridge = globalThis.platformBridge
    if (path && bridge?.readFileBuffer) {
        try {
            const bytes = await bridge.readFileBuffer(path)
            if (bytes?.byteLength) {
                const ext = path.split('.').pop()?.toLowerCase()
                const type = ext === 'pdf' ? 'application/pdf' : ext === 'epub' ? 'application/epub+zip' :
                    ext === 'md' || ext === 'markdown' ? 'text/markdown' :
                    ext === 'txt' ? 'text/plain' : 'application/octet-stream'
                return new Blob([bytes], { type })
            }
        } catch (error) {
            console.warn('[db.getBookFileBlob] Native read failed:', error)
        }
    }
    return bookRecord?.blob || null
}
export const getBookFile = getBookFileBlob

export const getBookNativePath = async id => {
    if (!id) return null
    const db = await openDB()
    try {
        const { fileRecord, bookRecord } = await readBookFileRecords(db, id)
        return fileMatchesBookVersion(bookRecord, fileRecord) ? (fileRecord?.nativePath || null) : null
    } catch {
        return null
    }
}

export function isValidRating(rating) {
    if (rating === null) return true
    if (typeof rating !== 'number' || isNaN(rating)) return false
    if (rating < 0.5 || rating > 5.0) return false
    return Math.round(rating * 2) === rating * 2
}

export const saveBookRating = async (id, rating, options = {}) => {
    if (!id || !isValidRating(rating)) return false
    await saveBook({
        id,
        rating,
        ratingUpdatedAt: Date.now()
    }, options)
    return true
}

// Bind a native cache to the exact version read by the caller. This changes only
// local cache metadata; progress, annotations and the content identity stay intact.
export const bindSavedPdfNativeSnapshot = async (snapshot, descriptor) => {
    if (!snapshot?.bookId || !snapshot.blobRevision || !descriptor?.path || descriptor.size !== snapshot.blob?.size) return false
    const database = await openDB()
    return new Promise((resolve, reject) => {
        const tx = database.transaction(['book_files', 'books'], 'readwrite')
        const files = tx.objectStore('book_files'), books = tx.objectStore('books')
        let file, book, pending = 2, bound = false
        const apply = () => {
            if (--pending) return
            if (!file?.blob || !book || file.blobRevision !== snapshot.blobRevision ||
                (file.revisionOrigin || snapshot.revisionOrigin) !== snapshot.revisionOrigin || file.blob.size !== snapshot.blob.size) return
            const fields = {
                nativeSnapshotPath: descriptor.path,
                nativeSnapshotRevision: snapshot.blobRevision,
                nativeSnapshotOrigin: snapshot.revisionOrigin,
                nativeSnapshotSize: descriptor.size,
                documentHash: file.documentHash || book.documentHash || descriptor.documentHash || null,
                documentHashAliases: identityAliases(file.documentHash || book.documentHash || descriptor.documentHash, file, book, descriptor)
            }
            files.put({ ...file, ...fields })
            books.put({ ...book, ...fields })
            bound = true
        }
        const fr = files.get(snapshot.bookId), br = books.get(snapshot.bookId)
        fr.onsuccess = () => { file = fr.result; apply() }
        br.onsuccess = () => { book = br.result; apply() }
        tx.oncomplete = () => {
            if (bound && file.nativeSnapshotPath !== descriptor.path) {
                void reclaimUnusedBookSnapshot(database, file.nativeSnapshotPath)
            }
            resolve(bound)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed binding saved PDF snapshot'))
        tx.onabort = () => reject(tx.error || new Error('Saved PDF snapshot transaction aborted'))
    })
}

export const hasBookFileBlob = async id => {
    if (!id) return false
    const db = await openDB()
    try {
        const { fileRecord, bookRecord } = await readBookFileRecords(db, id)
        const matched = fileMatchesBookVersion(bookRecord, fileRecord) ? fileRecord : null
        if (matched?.blob?.size || (!fileRecord && bookRecord?.blob?.size)) return true
        const bridge = globalThis.platformBridge
        if (matched?.nativeSnapshotPath && bridge?.isTauri && bridge.validateNativeSnapshot) {
            return await bridge.validateNativeSnapshot(matched.nativeSnapshotPath, matched.nativeSnapshotSize || 0)
        }
        return Boolean(bookFilePath(matched))
    } catch {
        return false
    }
}

export const saveBookFileBlob = async (id, blob) => {
    if (!id || !blob) return false
    const digest = await computeContentHash(blob)
    const database = await openDB()
    const origin = await getRevisionOrigin(), revision = generateRevision()
    return new Promise((resolve, reject) => {
        const tx = database.transaction(['books', 'book_files'], 'readwrite')
        const books = tx.objectStore('books'), files = tx.objectStore('book_files')
        let book, file, pending = 2, saved = false, error = null
        const bind = () => {
            if (--pending || !book) return
            if (contentIdentityRelation(book, { documentHash: digest }) === 'different') {
                error = new Error(t('db.error.downloadMismatch'))
                tx.abort()
                return
            }
            const primary = book.documentHash || digest
            const identity = { documentHash: primary, documentHashAliases: identityAliases(primary, book, { documentHash: digest }) }
            const fields = { ...identity, blobRevision: revision, revisionOrigin: origin,
                sourceDescriptor: { kind: 'embedded-blob', size: blob.size, revision, documentHash: primary },
                nativeSnapshotPath: null, nativeSnapshotRevision: null, nativeSnapshotOrigin: null, nativeSnapshotSize: null,
                nativeSnapshotOnly: false }
            files.put({ ...file, id, ...fields, blob, updatedAt: Date.now() })
            books.put({ ...book, ...fields, size: blob.size, isCloudOnly: false, hasLocalFile: true })
            saved = true
        }
        const br = books.get(id), fr = files.get(id)
        br.onsuccess = () => { book = br.result; bind() }
        fr.onsuccess = () => { file = fr.result || {}; bind() }
        tx.oncomplete = () => {
            if (saved) void reclaimUnusedBookSnapshot(database, file?.nativeSnapshotPath)
            resolve(saved)
        }
        tx.onerror = () => reject(error || tx.error || new Error('Failed saving book blob'))
        tx.onabort = () => reject(error || tx.error || new Error('Transaction aborted'))
    })
}

export const getBookFileSnapshot = async id => {
    if (!id) return null
    const db = await openDB()
    const origin = await getRevisionOrigin()

    const { fileRecord, bookRecord } = await readBookFileRecords(db, id)
    if (fileRecord && !fileMatchesBookVersion(bookRecord, fileRecord)) {
        console.warn('[db.getBookFileSnapshot] Refusing mismatched local file version for book:', id)
        return null
    }

    // If valid fileRecord with blob and existing blobRevision, return frozen snapshot immediately!
    if (fileRecord && fileRecord.blob && fileRecord.blobRevision) {
        return Object.freeze({
            bookId: id,
            blob: fileRecord.blob,
            blobRevision: fileRecord.blobRevision,
            revisionOrigin: fileRecord.revisionOrigin || origin,
            documentHash: fileRecord.documentHash || null,
            documentHashAliases: bookRecord?.documentHashAliases || fileRecord.documentHashAliases || [],
            nativePath: fileRecord.nativePath || null,
            nativeSnapshotPath: fileRecord.nativeSnapshotPath || null,
            nativeSnapshotRevision: fileRecord.nativeSnapshotRevision || null,
            nativeSnapshotOrigin: fileRecord.nativeSnapshotOrigin || null,
            nativeSnapshotSize: fileRecord.nativeSnapshotSize ?? null,
            nativeSnapshotOnly: false,
            format: bookRecord?.format || null,
            title: bookRecord?.title || '',
            author: bookRecord?.author || '',
            progress: bookRecord?.progress || null
        })
    }

    // Check if large native PDF with nativeSnapshotOnly, OR linked file with nativePath / nativeSnapshotPath
    const effectiveFilePath = bookFilePath(fileRecord)
    if (fileRecord && (fileRecord.nativeSnapshotOnly || (!fileRecord.blob && effectiveFilePath))) {
        const snapshotSize = fileRecord.nativeSnapshotSize || fileRecord.sourceDescriptor?.size || bookRecord?.size || 0
        const format = (bookRecord?.format || fileRecord.format || 'pdf').toLowerCase()
        const mimeType = format === 'pdf' ? 'application/pdf' : (format === 'md' ? 'text/markdown' : (format === 'txt' ? 'text/plain' : (format === 'epub' ? 'application/epub+zip' : 'application/octet-stream')))
        const virtualBlob = createLazySnapshotBlob(effectiveFilePath, snapshotSize, mimeType)
        return Object.freeze({
            bookId: id,
            blob: virtualBlob,
            blobRevision: fileRecord.blobRevision || 'v_native',
            revisionOrigin: fileRecord.revisionOrigin || origin,
            documentHash: fileRecord.documentHash || null,
            documentHashAliases: bookRecord?.documentHashAliases || fileRecord.documentHashAliases || [],
            nativePath: fileRecord.nativePath || null,
            nativeSnapshotPath: fileRecord.nativeSnapshotPath || null,
            nativeSnapshotRevision: fileRecord.nativeSnapshotRevision || fileRecord.blobRevision || 'v_native',
            nativeSnapshotOrigin: fileRecord.nativeSnapshotOrigin || origin,
            nativeSnapshotSize: snapshotSize,
            nativeSnapshotOnly: true,
            sourceDescriptor: fileRecord.sourceDescriptor || {
                kind: fileRecord.nativeSnapshotPath ? 'native-snapshot' : 'linked-file',
                path: effectiveFilePath,
                size: snapshotSize,
                revision: fileRecord.blobRevision || 'v_native',
                documentHash: fileRecord.documentHash || null
            },
            format: bookRecord?.format || format || 'pdf',
            title: bookRecord?.title || '',
            author: bookRecord?.author || '',
            progress: bookRecord?.progress || null
        })
    }

    // 2. Legacy record backfill: Only when blob exists but lacks blobRevision (or blob is in legacy books table)
    // Execute a readwrite transaction to persist the revision and reread within the same transaction.
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction(['book_files', 'books'], 'readwrite')
            const fileStore = tx.objectStore('book_files')
            const bookStore = tx.objectStore('books')

            let persistedFile = null
            let persistedBook = null

            const fReq = fileStore.get(id)
            const bReq = bookStore.get(id)

            fReq.onsuccess = () => {
                let fRec = fReq.result || null
                bReq.onsuccess = () => {
                    let bRec = bReq.result || null

                    // If blob is in legacy books table
                    if ((!fRec || !fRec.blob) && bRec && bRec.blob) {
                        const newRev = generateRevision()
                        fRec = {
                            id,
                            blob: bRec.blob,
                            blobRevision: newRev,
                            revisionOrigin: origin,
                            documentHash: null,
                            nativePath: bRec.nativePath || null,
                            updatedAt: Date.now()
                        }
                        fileStore.put(fRec)
                        if (bRec.progress && !bRec.progress.blobRevision) {
                            bRec.progress.blobRevision = newRev
                            bRec.progress.revisionOrigin = origin
                        }
                        bRec.blobRevision = newRev
                        bRec.revisionOrigin = origin
                        bRec.documentHash = null
                        delete bRec.blob
                        bookStore.put(bRec)
                        persistedFile = fRec
                        persistedBook = bRec
                        return
                    }

                    if (fRec && fRec.blob) {
                        if (!fRec.blobRevision) {
                            fRec.blobRevision = generateRevision()
                            fRec.revisionOrigin = fRec.revisionOrigin || origin
                            fRec.documentHash = fRec.documentHash || null
                            fRec.updatedAt = Date.now()
                            fileStore.put(fRec)
                        }
                        if (bRec) {
                            if (!bRec.blobRevision) {
                                bRec.blobRevision = fRec.blobRevision
                                bRec.revisionOrigin = fRec.revisionOrigin
                                bRec.documentHash = fRec.documentHash
                            }
                            if (bRec.progress && !bRec.progress.blobRevision) {
                                bRec.progress.blobRevision = fRec.blobRevision
                                bRec.progress.revisionOrigin = fRec.revisionOrigin
                            }
                            bookStore.put(bRec)
                        }
                        persistedFile = fRec
                        persistedBook = bRec
                    }
                }
            }

            tx.oncomplete = () => {
                if (!persistedFile || !persistedFile.blob) {
                    return resolve(null)
                }
                resolve(Object.freeze({
                    bookId: id,
                    blob: persistedFile.blob,
                    blobRevision: persistedFile.blobRevision,
                    revisionOrigin: persistedFile.revisionOrigin || origin,
                    documentHash: persistedFile.documentHash || null,
                    nativePath: persistedFile.nativePath || null,
                    nativeSnapshotPath: persistedFile.nativeSnapshotPath || null,
                    nativeSnapshotRevision: persistedFile.nativeSnapshotRevision || null,
                    nativeSnapshotOrigin: persistedFile.nativeSnapshotOrigin || null,
                    nativeSnapshotSize: persistedFile.nativeSnapshotSize ?? null,
                    format: persistedBook?.format || null,
                    title: persistedBook?.title || '',
                    author: persistedBook?.author || '',
                    progress: persistedBook?.progress || null
                }))
            }

            tx.onerror = () => reject(tx.error || new Error(`Failed to backfill legacy book file snapshot ${id}`))
            tx.onabort = () => reject(tx.error || new Error(`Transaction aborted for legacy snapshot backfill ${id}`))
        } catch (err) {
            reject(err)
        }
    })
}

export const getBook = async id => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction('books', 'readonly')
            const store = tx.objectStore('books')
            const req = store.get(id)
            req.onsuccess = () => resolve(withReadableBookTitle(req.result || null))
            req.onerror = () => reject(req.error || new Error(`Failed to get book ${id}`))
        } catch (err) {
            reject(err)
        }
    })
}

export const getAllBooks = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            const tx = db.transaction('books', 'readonly')
            const store = tx.objectStore('books')
            const req = store.getAll()
            req.onsuccess = () => {
                const list = (req.result || []).map(withReadableBookTitle)
                list.sort((a, b) => {
                    const aRead = a.lastReadAt || 0
                    const bRead = b.lastReadAt || 0
                    if (bRead !== aRead) return bRead - aRead
                    return (b.addedAt || 0) - (a.addedAt || 0)
                })
                resolve(list)
            }
            req.onerror = () => reject(req.error || new Error('Failed to get all books'))
        } catch (err) {
            reject(err)
        }
    })
}

// Map of bookId -> Promise chain to serialize progress updates per book
const _progressQueues = new Map()

export const updateBookProgress = async (id, progressData, options = {}) => {
    if (!id) return null
    const prevQueue = _progressQueues.get(id) || Promise.resolve()
    const nextQueue = prevQueue.then(async () => {
        const db = await openDB()
        return new Promise((resolve, reject) => {
            const storeNames = withSyncStores(db, ['books'])
            const tx = db.transaction(storeNames, 'readwrite')
            const store = tx.objectStore('books')
            const progressToken = options?.progressToken?.token ?? options?.progressToken ?? null
            const expectedLibraryId = options?.expectedLibraryId || null
            let mutatedProgress, mutationError, skippedResult, committedLibraryId = null
            let bookLoaded = false, coreLoaded = !tx.objectStoreNames.contains('sync_meta')
            let bookResult = null, coreResult = null
            const applyWithCore = () => {
                const book = bookResult
                if (!book) { skippedResult = null; return }
                committedLibraryId = coreResult?.libraryId || null
                if (expectedLibraryId && committedLibraryId && committedLibraryId !== expectedLibraryId) {
                    skippedResult = false
                    return
                }
                const docHash = progressData?.documentHash || (!progressData?.blobRevision ? book.documentHash : null) || null
                const contentVer = docHash
                    ? ('dh:' + docHash)
                    : (progressData?.blobRevision || book.blobRevision || 'default')
                const mode = options?.mode || progressData?.mode || 'read'
                const progKey = progressToken?.entityKey || makeProgressKey(id, contentVer, mode)
                const canonProgKey = canonicalJson(progKey)
                const prevEntries = Array.isArray(book.progressEntries) ? book.progressEntries : []
                const matchingPrev = prevEntries.find(e => e.entityKey === canonProgKey)
                    || ((book.progress && ((docHash && book.progress.documentHash === docHash) ||
                        (!docHash && !book.progress.documentHash && (book.progress.blobRevision || 'default') === contentVer)))
                        ? { position: book.progress } : null)
                if (matchingPrev?.position?.updatedAt && progressData?.updatedAt &&
                    matchingPrev.position.updatedAt > progressData.updatedAt) {
                    skippedResult = false
                    return
                }
                if (!book.progress || (progressData?.updatedAt || 0) >= (book.progress.updatedAt || 0)) {
                    book.progress = progressData
                }
                book.lastReadAt = Math.max(book.lastReadAt || 0, progressData.updatedAt || Date.now())
                book.updatedAt = Date.now()
                const nextEntry = {
                    entityKey: canonProgKey, contentVersion: contentVer, mode, position: progressData,
                    updatedAt: Number(progressData?.updatedAt) || Date.now(), fraction: Number(progressData?.fraction) || 0
                }
                book.progressEntries = [nextEntry, ...prevEntries.filter(e => e.entityKey !== canonProgKey)]
                store.put(book)
                if (!book.isRecentOnly) {
                    defaultSyncRepo.enqueueMutationInTx(tx, [{
                        entityKey: progKey,
                        patch: { position: ['put', progressData] },
                        token: progressToken,
                        seenByField: progressToken?.observedDotsByField ?? null,
                        onMutated: info => { mutatedProgress = info }
                    }])?.catch(error => { mutationError = error })
                }
            }
            const maybeApply = () => { if (bookLoaded && coreLoaded) applyWithCore() }
            const getReq = store.get(id)
            getReq.onsuccess = () => { bookResult = getReq.result; bookLoaded = true; maybeApply() }
            if (!coreLoaded) {
                const metaReq = tx.objectStore('sync_meta').get('core_meta')
                metaReq.onsuccess = () => { coreResult = metaReq.result; coreLoaded = true; maybeApply() }
            }
            tx.oncomplete = () => {
                if (skippedResult !== undefined) return resolve(skippedResult)
                if (committedLibraryId) setCachedActiveLibraryId(committedLibraryId)
                if (progressToken && mutatedProgress) {
                    progressToken.observedDotsByField = { position: mutatedProgress.newDots }
                    progressToken.stateRev = mutatedProgress.stateRev
                }
                clearPendingProgressBackup(id, progressData?.updatedAt, progressData?._backupId, committedLibraryId)
                try {
                    if (typeof BroadcastChannel !== 'undefined') {
                        const bc = new BroadcastChannel('linden-sync-bus')
                        bc.postMessage({ type: 'BOOK_PROGRESS_UPDATED', bookId: id, timestamp: Date.now() })
                        bc.close()
                    }
                } catch (err) {
                    console.debug('[db.updateBookProgress] BroadcastChannel notify skipped:', err?.message || err)
                }
                resolve(true)
            }
            tx.onerror = () => reject(tx.error || new Error('Failed to update progress'))
            tx.onabort = () => reject(mutationError || tx.error || new Error('Transaction aborted updating progress'))
        })
    })

    _progressQueues.set(id, nextQueue.catch(() => {}))
    return nextQueue
}

export const recordBookOpened = async (id, openedAt = Date.now()) => {
    if (!id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(withSyncStores(db, ['books']), 'readwrite')
        const store = tx.objectStore('books')
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const book = getReq.result
            if (!book) return resolve(null)
            book.lastOpenedAt = Math.max(book.lastOpenedAt || 0, openedAt)
            if (book.readingStatus === 'unread' || book.readingStatus === 'want_to_read') {
                book.readingStatus = 'reading'
                book.updatedAt = Math.max(book.updatedAt || 0, openedAt)
                if (!book.isRecentOnly) {
                    defaultSyncRepo.enqueueMutationInTx(tx, [{
                        entityKey: makeBookKey(id),
                        patch: { readingStatus: ['put', 'reading'] }
                    }])
                }
            }
            store.put(book)
        }
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => reject(tx.error || new Error('Failed to record book opened'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted recording book opened'))
    })
}

// Progress crash recovery backup (scoped by active libraryId)
export const backupPendingProgress = (bookId, progress, options = {}) =>
    writePendingProgressBackupRecord(bookId, progress, options?.libraryId || progress?.libraryId || null)

export const clearPendingProgressBackup = (bookId, updatedAt = null, backupId = null, libraryId = null) =>
    removePendingProgressBackupRecord(bookId, updatedAt, backupId, libraryId)

let _progressRecoveryPromise = null

export const recoverPendingProgressBackup = () => {
    if (_progressRecoveryPromise) return _progressRecoveryPromise
    _progressRecoveryPromise = (async () => {
        const result = { recovered: [], filtered: [], failed: [], deferred: [] }
        if (typeof localStorage === 'undefined') return result
        try {
            const activeLibraryId = (await defaultSyncRepo.ensureMeta())?.libraryId || null
            const backupsToRecover = collectPendingProgressBackupRecords()
            for (const data of backupsToRecover) {
                if (!data || !data.bookId || !data.progress) {
                    deletePendingProgressBackupStorageKey(data?._storageKey, data?._legacyOnly)
                    result.filtered.push({ bookId: data?.bookId, reason: 'malformed_data' })
                    continue
                }
                const { bookId, progress, backupId, libraryId } = data
                if (!libraryId) {
                    deletePendingProgressBackupStorageKey(data._storageKey, data._legacyOnly)
                    result.filtered.push({ bookId, backupId, reason: 'missing_library_origin' })
                    continue
                }
                if (activeLibraryId && libraryId !== activeLibraryId) {
                    result.filtered.push({ bookId, backupId, libraryId, reason: 'library_mismatch' })
                    continue
                }
                try {
                    const book = await getBook(bookId)
                    if (!book) {
                        clearPendingProgressBackup(bookId, null, backupId, libraryId)
                        result.filtered.push({ bookId, backupId, reason: 'book_deleted' })
                        continue
                    }
                    const snapshot = await getBookFileSnapshot(bookId)
                    if (snapshot) {
                        if (progress.blobRevision) {
                            const matchRes = isContentIdentityMatching(progress, snapshot)
                            if (!matchRes.matches) {
                                clearPendingProgressBackup(bookId, null, backupId, libraryId)
                                result.filtered.push({ bookId, backupId, reason: 'content_mismatch' })
                                continue
                            }
                        } else if (progress.documentHash && snapshot.documentHash && progress.documentHash !== snapshot.documentHash) {
                            clearPendingProgressBackup(bookId, null, backupId, libraryId)
                            result.filtered.push({ bookId, backupId, reason: 'hash_conflict' })
                            continue
                        } else if (book.progress?.blobRevision && book.progress.blobRevision !== snapshot.blobRevision) {
                            clearPendingProgressBackup(bookId, null, backupId, libraryId)
                            result.filtered.push({ bookId, backupId, reason: 'unconfirmed_legacy_revision' })
                            continue
                        }
                    }
                    if (book.progress?.updatedAt && progress.updatedAt && book.progress.updatedAt > progress.updatedAt) {
                        clearPendingProgressBackup(bookId, null, backupId, libraryId)
                        result.filtered.push({ bookId, backupId, reason: 'obsolete_progress' })
                        continue
                    }
                    const updated = await updateBookProgress(bookId, progress, { expectedLibraryId: libraryId })
                    if (updated !== false && updated !== null) {
                        clearPendingProgressBackup(bookId, progress.updatedAt, backupId, libraryId)
                        result.recovered.push({ bookId, backupId, progress })
                    } else {
                        result.filtered.push({ bookId, backupId, reason: 'update_skipped' })
                    }
                } catch (itemErr) {
                    console.warn(`[DB] Failed to recover progress backup for book ${bookId}:`, itemErr)
                    result.failed.push({ bookId, backupId, error: itemErr, data })
                }
            }
        } catch (e) {
            console.warn('[DB] Failed to recover pending progress backup:', e)
        }
        return result
    })().finally(() => {
        _progressRecoveryPromise = null
    })
    return _progressRecoveryPromise
}

export const updateBookMetadata = async (id, { title, author }, options = {}) => {
    if (!id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = ['books']
        if (title != null && db.objectStoreNames.contains('ai_conversations')) {
            baseStores.push('ai_conversations')
        }
        const stores = withSyncStores(db, baseStores)
        const tx = db.transaction(stores, 'readwrite')
        const store = tx.objectStore('books')
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const book = getReq.result
            if (!book) return resolve(null)
            const prevBook = { ...book }
            const trimmedTitle = title != null ? title.trim() : null
            const trimmedAuthor = author != null ? author.trim() : null
            if (trimmedTitle != null) {
                book.title = trimmedTitle
                book.customTitle = trimmedTitle
            }
            if (trimmedAuthor != null) {
                book.author = trimmedAuthor
                book.customAuthor = trimmedAuthor
            }
            book.updatedAt = Date.now()
            store.put(book)

            const patch = {}
            if (trimmedTitle != null) patch.customTitle = ['put', trimmedTitle]
            if (trimmedAuthor != null) patch.customAuthor = ['put', trimmedAuthor]
            if (Object.keys(patch).length > 0) {
                defaultSyncRepo.enqueueMutationInTx(tx, [{
                    entityKey: makeBookKey(id),
                    patch,
                    seenByField: options?.editorToken?.observedDotsByField ?? null
                }])
            }

            if (trimmedTitle != null && stores.includes('ai_conversations')) {
                try {
                    const convStore = tx.objectStore('ai_conversations')
                    const idx = convStore.index('bookId')
                    const req = idx.getAll(id)
                    req.onsuccess = () => {
                        for (const conv of (req.result || [])) {
                            if (conv.bookTitle !== trimmedTitle) {
                                convStore.put({ ...conv, bookTitle: trimmedTitle })
                            }
                        }
                    }
                } catch {}
            }
        }
        tx.oncomplete = () => {
            invalidateReadingStatsCache()
            resolve(true)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to update book metadata'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted updating book metadata'))
    })
}

export const toggleBookFavorite = async (id, options = {}) => {
    if (!id) return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(withSyncStores(db, ['books']), 'readwrite')
        const store = tx.objectStore('books')
        const getReq = store.get(id)
        let isFav = false
        getReq.onsuccess = () => {
            const book = getReq.result
            if (!book) return
            book.isFavorite = !book.isFavorite
            book.favoriteUpdatedAt = Date.now()
            book.updatedAt = Date.now()
            isFav = book.isFavorite
            store.put(book)
            defaultSyncRepo.enqueueMutationInTx(tx, [{
                entityKey: makeBookKey(id),
                patch: { isFavorite: ['put', isFav] },
                seenByField: options?.editorToken?.observedDotsByField ?? null
            }])
        }
        tx.oncomplete = () => resolve(isFav)
        tx.onerror = () => reject(tx.error || new Error('Failed to toggle book favorite'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'))
    })
}

export const relinkBookFile = async (bookId, fileData = {}) => {
    if (!bookId) return false
    const db = await openDB()
    const origin = await getRevisionOrigin()
    const { blob = null, nativePath = null, nativeSnapshotPath = null, documentHash = null } = fileData

    const newRevision = blob ? generateRevision() : null
    return new Promise((resolve, reject) => {
        const storeNames = ['books', 'book_files'].filter(s => db.objectStoreNames.contains(s))
        const tx = db.transaction(storeNames, 'readwrite')
        const bookStore = tx.objectStore('books')
        const fileStore = db.objectStoreNames.contains('book_files') ? tx.objectStore('book_files') : null
        let supersededSnapshot = null
        let book = null

        const bookReq = bookStore.get(bookId)
        bookReq.onsuccess = () => {
            book = bookReq.result
            if (book) {
                if (blob) {
                    book.isCloudOnly = false
                    book.hasLocalFile = true
                    book.size = blob.size
                    book.blobRevision = newRevision
                    book.revisionOrigin = origin
                    book.documentHash = documentHash || null
                    delete book.blob
                    if (book.progress && typeof book.progress === 'object') book.progress = { ...book.progress, blobRevision: newRevision, revisionOrigin: origin, documentHash: documentHash || null }
                }
                if (nativePath !== undefined && nativePath !== null) {
                    book.nativePath = nativePath
                    book.filePath = nativePath
                }
                book.updatedAt = Date.now()
                bookStore.put(book)
            } else {
                tx.abort()
            }
        }

        if (fileStore) {
            const fileReq = fileStore.get(bookId)
            fileReq.onsuccess = () => {
                const local = fileReq.result || { id: bookId }
                if (blob) {
                    const isTauri = typeof platformBridge !== 'undefined' && platformBridge.isTauri
                    const effectiveSnapshotPath = nativeSnapshotPath || null
                    supersededSnapshot = local.nativeSnapshotPath !== effectiveSnapshotPath ? local.nativeSnapshotPath : null
                    const format = (book?.format || '').toLowerCase()
                    const isLargeNativePdf = isTauri &&
                        (format === 'pdf' || (blob.type && blob.type.includes('pdf'))) &&
                        effectiveSnapshotPath &&
                        blob.size > LARGE_PDF_SNAPSHOT_THRESHOLD

                    local.blobRevision = newRevision
                    local.revisionOrigin = origin
                    local.documentHash = documentHash || null
                    local.nativeSnapshotPath = effectiveSnapshotPath
                    local.nativeSnapshotRevision = effectiveSnapshotPath ? local.blobRevision : null
                    local.nativeSnapshotOrigin = effectiveSnapshotPath ? origin : null
                    local.nativeSnapshotSize = effectiveSnapshotPath ? blob.size : null
                    local.sourceDescriptor = {
                        kind: effectiveSnapshotPath ? 'native-snapshot' : 'embedded-blob',
                        path: effectiveSnapshotPath, size: blob.size, revision: newRevision, documentHash
                    }

                    if (isLargeNativePdf) {
                        local.blob = null
                        local.nativeSnapshotOnly = true
                    } else {
                        local.blob = blob
                        local.nativeSnapshotOnly = false
                    }
                } else if (documentHash) {
                    local.documentHash = documentHash
                }
                if (nativePath !== undefined && nativePath !== null) {
                    local.nativePath = nativePath
                }
                local.updatedAt = Date.now()
                fileStore.put(local)
            }
        }

        tx.oncomplete = () => {
            void reclaimUnusedBookSnapshot(db, supersededSnapshot)
            resolve(true)
        }
        tx.onerror = () => reject(tx.error || new Error(`Failed to relink file for book ${bookId}`))
        tx.onabort = () => reject(tx.error || new Error(`Transaction aborted relinking book ${bookId}`))
    })
}

export const getBookKnowledgeSummary = async (id) => {
    if (!id) return { highlights: 0, bookmarks: 0, pdfDrawings: 0, total: 0 }
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            const candidateStores = ['highlights', 'bookmarks', 'pdf_drawings']
            const storeNames = candidateStores.filter(name => db.objectStoreNames.contains(name))
            if (storeNames.length === 0) {
                resolve({ highlights: 0, bookmarks: 0, pdfDrawings: 0, total: 0 })
                return
            }
            const tx = db.transaction(storeNames, 'readonly')
            const counts = { highlights: 0, bookmarks: 0, pdfDrawings: 0 }
            const countIndex = (storeName, key) => {
                if (!storeNames.includes(storeName)) return
                try {
                    const store = tx.objectStore(storeName)
                    const req = store.index('bookId').count(id)
                    req.onsuccess = () => { counts[key] = Number(req.result) || 0 }
                } catch (_) {
                    counts[key] = 0
                }
            }
            countIndex('highlights', 'highlights')
            countIndex('bookmarks', 'bookmarks')
            countIndex('pdf_drawings', 'pdfDrawings')
            tx.oncomplete = () => resolve({
                ...counts,
                total: counts.highlights + counts.bookmarks + counts.pdfDrawings
            })
            tx.onerror = () => reject(tx.error || new Error(`Failed to summarize knowledge for book ${id}`))
            tx.onabort = () => reject(tx.error || new Error(`Transaction aborted summarizing knowledge for book ${id}`))
        } catch (err) {
            reject(err)
        }
    })
}

export const removeBookLocalFile = async (id, nowMsOrOptions = Date.now(), maybeOptions = {}) => {
    if (!id) return false
    const isOpts = typeof nowMsOrOptions === 'object' && nowMsOrOptions !== null
    const nowMs = isOpts ? (nowMsOrOptions.nowMs ?? Date.now()) : nowMsOrOptions
    const options = isOpts ? nowMsOrOptions : (maybeOptions || {})
    const precondition = extractPrecondition(options)
    const db = await openDB()
    if (!db.objectStoreNames.contains('books')) return false
    const extra = db.objectStoreNames.contains('sync_cleanup_queue') ? ['sync_cleanup_queue'] : []
    const stores = ['sync_entities', ...extra, ...V3_PROJECTION_STORES].filter(name => db.objectStoreNames.contains(name))
    const { removed, snapshotPath } = await runIdbTx(db, stores, 'readwrite', async tx => {
        if (precondition) {
            await assertEntityPreconditionInTx(tx, { entityKey: makeBookKey(id), bookId: id, precondition })
        }
        const books = tx.objectStore('books')
        const files = tx.objectStoreNames.contains('book_files') ? tx.objectStore('book_files') : null
        const [book, file] = await Promise.all([idbReqAsync(books.get(id)), files ? idbReqAsync(files.get(id)) : null])
        const snapshotPath = file?.nativeSnapshotPath || book?.nativeSnapshotPath || null
        files?.delete(id)
        if (tx.objectStoreNames.contains('fulltext_index')) tx.objectStore('fulltext_index').delete(id)
        if (!book) return { removed: false, snapshotPath }

        const core = tx.objectStoreNames.contains('sync_meta')
            ? await idbReqAsync(tx.objectStore('sync_meta').get('core_meta')) : null
        const next = {
            ...book,
            hasLocalFile: false,
            blob: null,
            nativePath: null,
            nativeSnapshotPath: null,
            nativeSnapshotRevision: null,
            nativeSnapshotOrigin: null,
            nativeSnapshotSize: null,
            nativeSnapshotOnly: false,
            sourceDescriptor: null,
            fileRemovedAt: nowMs,
            updatedAt: nowMs
        }
        next.availabilityState = classifyBookAvailability(next, { libraryId: core?.libraryId })
        next.isCloudOnly = next.availabilityState !== 'local'
        books.put(next)
        if (snapshotPath) enqueueSnapshotCleanupInTx(tx, snapshotPath, { reason: 'local-file-removed', bookId: id })

        if (core && tx.objectStoreNames.contains('sync_entities')) {
            const entityKey = canonicalJson(makeBookKey(id))
            const authority = await idbReqAsync(tx.objectStore('sync_entities').get(entityKey))
            if (recordEpoch(authority) === core.epoch && authority && isEntityLive('book', authority)) {
                await applyV3ProjectionsInTx(tx, null, core, { updatedKeys: [entityKey] })
            }
        }
        return { removed: true, snapshotPath }
    })
    if (snapshotPath) {
        if (db.objectStoreNames.contains('sync_cleanup_queue')) {
            await processSnapshotCleanupQueue(db, reclaimUnusedBookSnapshot)
        } else {
            await reclaimUnusedBookSnapshot(db, snapshotPath)
        }
    }
    return removed
}

export const archiveBook = async (id, archived = true, nowMs = Date.now(), options = {}) => {
    if (!id) return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            if (!db.objectStoreNames.contains('books')) {
                resolve(false)
                return
            }
            const tx = db.transaction(withSyncStores(db, ['books']), 'readwrite')
            const bookStore = tx.objectStore('books')
            let updated = false
            const bookReq = bookStore.get(id)
            bookReq.onsuccess = () => {
                const book = bookReq.result
                if (!book) return
                updated = true
                const isArchived = !!archived
                const archivedAt = isArchived ? nowMs : null
                bookStore.put({
                    ...book,
                    isArchived,
                    archivedAt,
                    archivedUpdatedAt: nowMs,
                    updatedAt: nowMs
                })
                defaultSyncRepo.enqueueMutationInTx(tx, [{
                    entityKey: makeBookKey(id),
                    patch: { isArchived: ['put', isArchived], archivedAt: ['put', archivedAt] },
                    seenByField: options?.editorToken?.observedDotsByField ?? null
                }])
            }
            tx.oncomplete = () => resolve(updated)
            tx.onerror = () => reject(tx.error || new Error(`Failed to archive book ${id}`))
            tx.onabort = () => reject(tx.error || new Error(`Transaction aborted archiving book ${id}`))
        } catch (err) {
            reject(err)
        }
    })
}

export const hideBookLocally = async (id, hiddenAt = Date.now()) => {
    if (!id) return false
    const db = await openDB()
    return await hideBookLocallyInDb(db, id, { hiddenAt, reclaimFn: reclaimUnusedBookSnapshot })
}

export const deleteBook = async (id, recordTombstone = true, tombstoneTime = Date.now(), options = {}) => {
    if (!id) return false
    const recOpts = typeof recordTombstone === 'object' && recordTombstone !== null ? recordTombstone : null
    const opts = recOpts ? { ...recOpts, ...(options || {}) } : (options || {})
    const shouldRecordTombstone = recOpts ? (recOpts.recordTombstone !== false) : Boolean(recordTombstone)
    const effectiveTime = recOpts ? (recOpts.tombstoneTime ?? Date.now()) : tombstoneTime
    const precondition = extractPrecondition(opts)
    const preserveAnnotations = Boolean(opts?.preserveAnnotations)
    const broadcastDelete = Boolean(shouldRecordTombstone && opts?.broadcastDelete !== false)
    const db = await openDB()
    const allPossibleStores = ['books', 'book_files', 'bookmarks', 'highlights', 'deleted_records', 'pdf_drawings', 'fulltext_index', 'local_book_visibility', 'sync_cleanup_queue', 'sync_upload_queue']
    const storeNames = withSyncStores(db, allPossibleStores.filter(name => db.objectStoreNames.contains(name)))
    let oldSnapshotPath = null
    await runIdbTx(db, storeNames, 'readwrite', async tx => {
        if (precondition) {
            await assertEntityPreconditionInTx(tx, { entityKey: makeBookKey(id), bookId: id, precondition })
        }
        if (!broadcastDelete && opts?.hideLocally && storeNames.includes('local_book_visibility')) {
            tx.objectStore('local_book_visibility').put({ bookId: String(id), hidden: true, hiddenAt: effectiveTime })
        }
        const bookStore = tx.objectStore('books')
        const fileStore = storeNames.includes('book_files') ? tx.objectStore('book_files') : null
        const [book, fileRec] = await Promise.all([
            idbReqAsync(bookStore.get(id)),
            fileStore ? idbReqAsync(fileStore.get(id)) : null
        ])
        const stableKey = book?.stableKey || null
        const documentHash = book?.documentHash || null
        const format = book?.format || null
        const size = book?.size || 0
        oldSnapshotPath = fileRec?.nativeSnapshotPath || book?.nativeSnapshotPath || null
        await cancelDeletedBookUpload(tx, id)
        bookStore.delete(id)
        if (fileStore) fileStore.delete(id)
        if (oldSnapshotPath) enqueueSnapshotCleanupInTx(tx, oldSnapshotPath, { reason: 'book-deleted', bookId: id })
        const shouldBroadcast = broadcastDelete && !book?.isRecentOnly
        if (shouldBroadcast && storeNames.includes('deleted_records')) {
            putTombstoneRecord(tx.objectStore('deleted_records'), {
                id,
                stableKey,
                documentHash,
                documentHashAliases: book?.documentHashAliases || [],
                format,
                size,
                type: 'book',
                deletedAt: effectiveTime
            })
        }
        if (shouldBroadcast) {
            defaultSyncRepo.enqueueMutationInTx(tx, [{
                entityKey: makeBookKey(id),
                patch: { presence: ['remove', null] }
            }])
        }
        if (storeNames.includes('fulltext_index')) {
            tx.objectStore('fulltext_index').delete(id)
        }

        if (!preserveAnnotations) {
            const typeMap = { bookmarks: 'bookmark', highlights: 'highlight', books: 'book', pdf_drawings: 'pdf_drawing' }
            for (const storeName of ['bookmarks', 'highlights', 'pdf_drawings']) {
                if (!storeNames.includes(storeName)) continue
                const store = tx.objectStore(storeName)
                let records = []
                try {
                    records = await idbReqAsync(store.index('bookId').getAll(id)) || []
                } catch (e) {
                    console.warn(`[deleteBook] Clean ${storeName} error:`, e)
                    continue
                }
                const recType = typeMap[storeName] || storeName
                const childOps = []
                for (const rec of records) {
                    const key = rec?.id
                    if (!key) continue
                    store.delete(key)
                    if (shouldBroadcast && storeNames.includes('deleted_records')) {
                        putTombstoneRecord(tx.objectStore('deleted_records'), { id: key, type: recType, deletedAt: effectiveTime })
                    }
                    if (shouldBroadcast) {
                        if (storeName === 'highlights') {
                            childOps.push({ entityKey: makeHighlightKey(key), patch: { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null], style: ['remove', null], note: ['remove', null] } })
                        } else if (storeName === 'bookmarks') {
                            childOps.push({ entityKey: makeBookmarkKey(key), patch: { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null] } })
                        } else if (storeName === 'pdf_drawings') {
                            const verKey = resolvePdfDrawingVersionKey(rec)
                            childOps.push({ entityKey: makePdfDrawingKey(id, verKey, rec.pageIndex ?? 0), patch: { branch: ['put', { strokes: [], cleared: true }] } })
                        }
                    }
                }
                if (shouldBroadcast && childOps.length > 0) {
                    defaultSyncRepo.enqueueMutationInTx(tx, childOps)
                }
            }
        }
    })
    if (oldSnapshotPath) {
        if (db.objectStoreNames.contains('sync_cleanup_queue')) {
            await processSnapshotCleanupQueue(db, reclaimUnusedBookSnapshot)
        } else {
            await reclaimUnusedBookSnapshot(db, oldSnapshotPath)
        }
    }
    invalidateReadingStatsCache()
    return true
}

// Highlights & Notes
export const saveHighlight = async (highlight, options = {}) => {
    if (!highlight || !highlight.id) return null
    const note = await prepareNoteContent(highlight.note)
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records') ? ['highlights', 'deleted_records'] : ['highlights']
        if (db.objectStoreNames.contains('books')) baseStores.push('books')
        if (note.block && db.objectStoreNames.contains('content_blocks')) baseStores.push('content_blocks')
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('highlights')
        let latestMutated = null
        store.put(highlight)
        if (storeNames.includes('content_blocks')) tx.objectStore('content_blocks').put(note.block)
        if (storeNames.includes('deleted_records')) {
            const delStore = tx.objectStore('deleted_records')
            delStore.delete(delStoreKey(delStore, 'highlight', highlight.id))
        }
        const enqueue = () => defaultSyncRepo.enqueueMutationInTx(tx, buildHighlightCrdtOps(highlight, {
            noteValue: note.value,
            editorToken: options?.editorToken,
            onMutated: info => { latestMutated = info }
        }))
        if (highlight.bookId && storeNames.includes('books')) {
            const bReq = tx.objectStore('books').get(highlight.bookId)
            bReq.onsuccess = () => { if (!bReq.result?.isRecentOnly) enqueue() }
            bReq.onerror = () => enqueue()
        } else {
            enqueue()
        }
        tx.oncomplete = () => {
            if (options?.editorToken && latestMutated) {
                const nextObs = { ...(options.editorToken.observedDotsByField || {}) }
                for (const f of ['presence', 'bookRef', 'anchor', 'note', 'style']) {
                    nextObs[f] = (latestMutated.state?.P || [])
                        .filter(r => r[2] === f && latestMutated.newDots.some(dot => dot[0] === r[0] && dot[1] === r[1]))
                        .map(r => [r[0], r[1]])
                }
                options.editorToken.observedDotsByField = nextObs
                options.editorToken.stateRev = latestMutated.stateRev
            }
            invalidateReadingStatsCache()
            resolve(highlight.id)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to save highlight'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving highlight'))
    })
}

export const saveHighlightsBatch = async (highlights = []) => {
    const valid = (highlights || []).filter(h => h && h.id)
    if (valid.length === 0) return []
    const prepared = await Promise.all(valid.map(async highlight => ({ highlight, ...await prepareNoteContent(highlight.note) })))
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const baseStores = hasDeleted ? ['highlights', 'deleted_records'] : ['highlights']
        if (db.objectStoreNames.contains('content_blocks')) baseStores.push('content_blocks')
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('highlights')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null
        const ops = []
        for (const { highlight: hl, value, block } of prepared) {
            if (block && storeNames.includes('content_blocks')) tx.objectStore('content_blocks').put(block)
            store.put(hl)
            if (delStore) delStore.delete(delStoreKey(delStore, 'highlight', hl.id))
            ops.push(...buildHighlightCrdtOps(hl, { noteValue: value }))
        }
        defaultSyncRepo.enqueueMutationInTx(tx, ops)
        tx.oncomplete = () => {
            invalidateReadingStatsCache()
            resolve(valid.map(h => h.id))
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to save highlights batch'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving highlights batch'))
    })
}

const normalizeSyncTombstoneType = type => String(type || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
const isMatchingTombstoneType = (tombType, expectedNormType) => {
    if (!tombType) return true
    return normalizeSyncTombstoneType(tombType) === expectedNormType
}

export const applySyncedHighlight = async highlight => {
    if (!highlight || !highlight.id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = hasDeleted ? ['highlights', 'deleted_records'] : ['highlights']
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('highlights')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null

        const incomingTime = highlight.updatedAt || highlight.createdAt || 0
        let outcome = null
        let didMutate = false

        const checkExistingAndPut = () => {
            const exReq = store.get(highlight.id)
            exReq.onsuccess = () => {
                const ex = exReq.result
                const exTime = ex ? (ex.updatedAt || ex.createdAt || 0) : 0
                if (ex && exTime > incomingTime) {
                    outcome = false
                    return
                }
                store.put(highlight)
                outcome = true
                didMutate = true
            }
            exReq.onerror = () => reject(exReq.error || new Error('Failed to get highlight'))
        }

        if (delStore) {
            const tombReq = delStore.get(delStoreKey(delStore, 'highlight', highlight.id))
            tombReq.onsuccess = () => {
                const tomb = tombReq.result
                if (tomb && isMatchingTombstoneType(tomb.type, 'highlight') && (tomb.deletedAt || 0) >= incomingTime) {
                    outcome = false
                    return
                }
                checkExistingAndPut()
            }
            tombReq.onerror = () => reject(tombReq.error || new Error('Failed to check deleted_records'))
        } else {
            checkExistingAndPut()
        }

        tx.oncomplete = () => {
            if (didMutate) invalidateReadingStatsCache()
            resolve(outcome)
        }
        tx.onerror = () => reject(tx.error || new Error('Transaction error saving synced highlight'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving synced highlight'))
    })
}

export const applySyncedHighlightsBatch = async (highlights = []) => {
    const valid = (highlights || []).filter(h => h && h.id)
    if (valid.length === 0) return 0
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = hasDeleted ? ['highlights', 'deleted_records'] : ['highlights']
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('highlights')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null
        let applied = 0

        for (const highlight of valid) {
            const incomingTime = highlight.updatedAt || highlight.createdAt || 0
            const checkExistingAndPut = () => {
                const exReq = store.get(highlight.id)
                exReq.onsuccess = () => {
                    const ex = exReq.result
                    const exTime = ex ? (ex.updatedAt || ex.createdAt || 0) : 0
                    if (ex && exTime > incomingTime) return
                    store.put(highlight)
                    applied++
                }
            }
            if (delStore) {
                const tombReq = delStore.get(delStoreKey(delStore, 'highlight', highlight.id))
                tombReq.onsuccess = () => {
                    const tomb = tombReq.result
                    if (tomb && isMatchingTombstoneType(tomb.type, 'highlight') && (tomb.deletedAt || 0) >= incomingTime) return
                    checkExistingAndPut()
                }
            } else {
                checkExistingAndPut()
            }
        }

        tx.oncomplete = () => resolve(applied)
        tx.onerror = () => reject(tx.error || new Error('Batch transaction error saving synced highlights'))
        tx.onabort = () => reject(tx.error || new Error('Batch transaction aborted saving synced highlights'))
    })
}

export const getHighlightsByBook = async bookId => {
    if (!bookId) return []
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('highlights', 'readonly')
        const index = tx.objectStore('highlights').index('bookId')
        const req = index.getAll(bookId)
        req.onsuccess = () => resolve(req.result || [])
        req.onerror = () => reject(req.error || new Error('Failed to get highlights'))
    })
}

export const getAllHighlights = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('highlights', 'readonly')
        const store = tx.objectStore('highlights')
        const req = store.getAll()
        req.onsuccess = () => resolve(req.result || [])
        req.onerror = () => reject(req.error || new Error('Failed to get all highlights'))
    })
}

export const countHighlights = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('highlights', 'readonly')
        const store = tx.objectStore('highlights')
        const req = store.count()
        req.onsuccess = () => resolve(Number(req.result) || 0)
        req.onerror = () => reject(req.error || new Error('Failed to count highlights'))
    })
}

export const deleteHighlight = async (id, recordTombstone = true, tombstoneTime = Date.now(), options = {}) => {
    if (!id) return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records') ? ['highlights', 'deleted_records'] : ['highlights']
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('highlights')
        let outcome = false
        let didMutate = false
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const existing = getReq.result
            if (existing) {
                const exTime = existing.updatedAt || existing.createdAt || 0
                if (tombstoneTime && exTime > tombstoneTime) {
                    // Local highlight has been updated after the deletion tombstone. Protect it!
                    outcome = false
                    return
                }
            }
            store.delete(id)
            if (recordTombstone && storeNames.includes('deleted_records')) {
                putTombstoneRecord(tx.objectStore('deleted_records'), { id, type: 'highlight', deletedAt: tombstoneTime })
            }
            defaultSyncRepo.enqueueMutationInTx(tx, [{
                entityKey: makeHighlightKey(id),
                patch: { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null], style: ['remove', null], note: ['remove', null] },
                seenByField: options?.editorToken?.observedDotsByField ?? null
            }])
            outcome = true
            didMutate = true
        }
        getReq.onerror = () => reject(getReq.error || new Error('Failed to get highlight before deleting'))
        tx.oncomplete = () => {
            if (didMutate) invalidateReadingStatsCache()
            resolve(outcome)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to delete highlight'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted deleting highlight'))
    })
}

// Bookmarks
export const saveBookmark = async bookmark => {
    if (!bookmark || !bookmark.id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records') ? ['bookmarks', 'deleted_records'] : ['bookmarks']
        if (db.objectStoreNames.contains('books')) baseStores.push('books')
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('bookmarks')
        store.put(bookmark)
        if (storeNames.includes('deleted_records')) {
            const delStore = tx.objectStore('deleted_records')
            delStore.delete(delStoreKey(delStore, 'bookmark', bookmark.id))
        }
        const enqueue = () => defaultSyncRepo.enqueueMutationInTx(tx, [{
            entityKey: makeBookmarkKey(bookmark.id),
            patch: {
                presence: ['put', true],
                bookRef: ['put', {
                    bookGen: bookmark.bookId || '',
                    blobRevision: bookmark.blobRevision || null,
                    revisionOrigin: bookmark.revisionOrigin || null,
                    documentHash: bookmark.documentHash || null
                }],
                anchor: ['put', {
                    cfi: bookmark.cfi || null,
                    page: bookmark.page ?? null,
                    label: bookmark.label || '',
                    chapterTitle: bookmark.chapterTitle || '',
                    createdAt: bookmark.createdAt || 0
                }]
            }
        }])
        if (bookmark.bookId && storeNames.includes('books')) {
            const bReq = tx.objectStore('books').get(bookmark.bookId)
            bReq.onsuccess = () => { if (!bReq.result?.isRecentOnly) enqueue() }
            bReq.onerror = () => enqueue()
        } else {
            enqueue()
        }
        tx.oncomplete = () => {
            invalidateReadingStatsCache()
            resolve(bookmark.id)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to save bookmark'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving bookmark'))
    })
}

export const applySyncedBookmark = async bookmark => {
    if (!bookmark || !bookmark.id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = hasDeleted ? ['bookmarks', 'deleted_records'] : ['bookmarks']
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('bookmarks')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null

        const incomingTime = bookmark.updatedAt || bookmark.createdAt || 0
        let outcome = null
        let didMutate = false

        const checkExistingAndPut = () => {
            const exReq = store.get(bookmark.id)
            exReq.onsuccess = () => {
                const ex = exReq.result
                const exTime = ex ? (ex.updatedAt || ex.createdAt || 0) : 0
                if (ex && exTime > incomingTime) {
                    outcome = false
                    return
                }
                store.put(bookmark)
                outcome = true
                didMutate = true
            }
            exReq.onerror = () => reject(exReq.error || new Error('Failed to get bookmark'))
        }

        if (delStore) {
            const tombReq = delStore.get(delStoreKey(delStore, 'bookmark', bookmark.id))
            tombReq.onsuccess = () => {
                const tomb = tombReq.result
                if (tomb && isMatchingTombstoneType(tomb.type, 'bookmark') && (tomb.deletedAt || 0) >= incomingTime) {
                    outcome = false
                    return
                }
                checkExistingAndPut()
            }
            tombReq.onerror = () => reject(tombReq.error || new Error('Failed to check deleted_records'))
        } else {
            checkExistingAndPut()
        }

        tx.oncomplete = () => {
            if (didMutate) invalidateReadingStatsCache()
            resolve(outcome)
        }
        tx.onerror = () => reject(tx.error || new Error('Transaction error saving synced bookmark'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving synced bookmark'))
    })
}

export const applySyncedBookmarksBatch = async (bookmarks = []) => {
    const valid = (bookmarks || []).filter(b => b && b.id)
    if (valid.length === 0) return 0
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = hasDeleted ? ['bookmarks', 'deleted_records'] : ['bookmarks']
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('bookmarks')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null
        let applied = 0

        for (const bookmark of valid) {
            const incomingTime = bookmark.updatedAt || bookmark.createdAt || 0
            const checkExistingAndPut = () => {
                const exReq = store.get(bookmark.id)
                exReq.onsuccess = () => {
                    const ex = exReq.result
                    const exTime = ex ? (ex.updatedAt || ex.createdAt || 0) : 0
                    if (ex && exTime > incomingTime) return
                    store.put(bookmark)
                    applied++
                }
            }
            if (delStore) {
                const tombReq = delStore.get(delStoreKey(delStore, 'bookmark', bookmark.id))
                tombReq.onsuccess = () => {
                    const tomb = tombReq.result
                    if (tomb && isMatchingTombstoneType(tomb.type, 'bookmark') && (tomb.deletedAt || 0) >= incomingTime) return
                    checkExistingAndPut()
                }
            } else {
                checkExistingAndPut()
            }
        }

        tx.oncomplete = () => resolve(applied)
        tx.onerror = () => reject(tx.error || new Error('Batch transaction error saving synced bookmarks'))
        tx.onabort = () => reject(tx.error || new Error('Batch transaction aborted saving synced bookmarks'))
    })
}

export const getAllBookmarks = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('bookmarks', 'readonly')
        const store = tx.objectStore('bookmarks')
        const req = store.getAll()
        req.onsuccess = () => resolve(req.result || [])
        req.onerror = () => reject(req.error || new Error('Failed to get all bookmarks'))
    })
}

export const deleteBookmark = async (id, recordTombstone = true, tombstoneTime = Date.now()) => {
    if (!id) return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records') ? ['bookmarks', 'deleted_records'] : ['bookmarks']
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('bookmarks')
        let outcome = false
        let didMutate = false
        const getReq = store.get(id)
        getReq.onsuccess = () => {
            const existing = getReq.result
            if (existing) {
                const exTime = existing.updatedAt || existing.createdAt || 0
                if (tombstoneTime && exTime > tombstoneTime) {
                    // Local bookmark has been updated after the deletion tombstone. Protect it!
                    outcome = false
                    return
                }
            }
            store.delete(id)
            if (recordTombstone && storeNames.includes('deleted_records')) {
                putTombstoneRecord(tx.objectStore('deleted_records'), { id, type: 'bookmark', deletedAt: tombstoneTime })
            }
            defaultSyncRepo.enqueueMutationInTx(tx, [{
                entityKey: makeBookmarkKey(id),
                patch: { presence: ['remove', null], bookRef: ['remove', null], anchor: ['remove', null] }
            }])
            outcome = true
            didMutate = true
        }
        getReq.onerror = () => reject(getReq.error || new Error('Failed to get bookmark before deleting'))
        tx.oncomplete = () => {
            if (didMutate) invalidateReadingStatsCache()
            resolve(outcome)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to delete bookmark'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted deleting bookmark'))
    })
}

// Settings
export const getSetting = async (key, defaultValue = null) => {
    try {
        const db = await openDB()
        return new Promise(resolve => {
            try {
                const tx = db.transaction('settings', 'readonly')
                const req = tx.objectStore('settings').get(key)
                req.onsuccess = () => resolve(req.result ? req.result.value : defaultValue)
                req.onerror = () => resolve(defaultValue)
            } catch (err) {
                resolve(defaultValue)
            }
        })
    } catch (e) {
        return defaultValue
    }
}

export const setSetting = async (key, value) => {
    try {
        const db = await openDB()
        return new Promise((resolve, reject) => {
            try {
                const tx = db.transaction(withSyncStores(db, ['settings']), 'readwrite')
                tx.objectStore('settings').put({ key, value })
                if (key === 'readerSettings' || key === 'reader_settings') {
                    defaultSyncRepo.enqueueMutationInTx(tx, [{
                        entityKey: makeSettingsKey('global'),
                        patch: prevState => {
                            const patch = buildSettingsPatch(prevState, value)
                            return patch ? { patch } : null
                        }
                    }])
                }
                tx.oncomplete = () => resolve(true)
                tx.onerror = () => reject(tx.error || new Error('Failed to save setting'))
            } catch (err) {
                reject(err)
            }
        })
    } catch (e) {
        return false
    }
}

export const clearSettingsByPrefix = async (prefix) => {
    if (!prefix) return 0
    try {
        const db = await openDB()
        return new Promise((resolve) => {
            try {
                const tx = db.transaction('settings', 'readwrite')
                const store = tx.objectStore('settings')
                const req = store.getAllKeys()
                let deleted = 0
                req.onsuccess = () => {
                    const keys = Array.isArray(req.result) ? req.result : []
                    for (const k of keys) {
                        if (typeof k === 'string' && k.startsWith(prefix)) {
                            store.delete(k)
                            deleted++
                        }
                    }
                }
                tx.oncomplete = () => resolve(deleted)
                tx.onerror = () => resolve(deleted)
            } catch (_) {
                resolve(0)
            }
        })
    } catch (_) {
        return 0
    }
}

// ==========================================
// ==========================================
// Reading Sessions & Reading Analytics
// ==========================================

export const recordReadingSession = async (session, updateBookTotal = true, { finalizeSync = true, expectedLibraryId = null } = {}) => {
    if (!session || !session.id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = updateBookTotal ? ['reading_sessions', 'books'] : ['reading_sessions']
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const sessStore = tx.objectStore('reading_sessions')
        const bookStore = updateBookTotal ? tx.objectStore('books') : null
        let skipped = false, committedLibraryId = null
        let sessLoaded = false, coreLoaded = !tx.objectStoreNames.contains('sync_meta')
        let existing = null, core = null

        const applySession = () => {
            committedLibraryId = core?.libraryId || null
            if (expectedLibraryId && committedLibraryId && committedLibraryId !== expectedLibraryId) {
                skipped = true
                return
            }
            const prevDuration = (existing && existing.durationSeconds) ? existing.durationSeconds : 0
            const incomingDuration = session.durationSeconds || 0
            const effectiveDuration = Math.max(prevDuration, incomingDuration)

            const mergedIntervals = mergeSessionIntervals(existing?.activeIntervals, session?.activeIntervals)
            const intervalSecs = calculateIntervalUnionSeconds(mergedIntervals)

            const prevActive = getSessionDur(existing)
            const incomingActive = getSessionDur(session)
            const effectiveActive = Math.max(prevActive, incomingActive, intervalSecs)
            const delta = Math.max(0, effectiveDuration - prevDuration)

            const mergedSession = {
                ...existing,
                ...session,
                durationSeconds: effectiveDuration,
                activeDurationSeconds: effectiveActive,
                activeIntervals: mergedIntervals.length > 0 ? mergedIntervals : (existing?.activeIntervals || session?.activeIntervals || []),
                startTime: existing?.startTime ? Math.min(existing.startTime, session.startTime || existing.startTime) : session.startTime,
                endTime: Math.max(existing?.endTime || 0, session.endTime || 0) || Date.now(),
            }
            sessStore.put(mergedSession)
            if (finalizeSync) defaultSyncRepo.enqueueMutationInTx(tx, [{
                entityKey: makeSessionKey(mergedSession.id),
                patch: { segment: ['put', mergedSession] }
            }])

            // Increment book totalReadingSeconds only in normal reading, and totalListeningSeconds for listening
            if (updateBookTotal && session.bookId && delta > 0 && bookStore) {
                const getBookReq = bookStore.get(session.bookId)
                getBookReq.onsuccess = () => {
                    const book = getBookReq.result
                    if (book) {
                        const isListen = Boolean(session.isListening || session.kind === 'listen')
                        if (isListen) {
                            book.totalListeningSeconds = (book.totalListeningSeconds || 0) + delta
                        } else {
                            book.totalReadingSeconds = (book.totalReadingSeconds || 0) + delta
                        }
                        book.lastReadAt = Math.max(book.lastReadAt || 0, Number(session.endTime) || Date.now())
                        bookStore.put(book)
                    }
                }
            }
        }
        const maybeApply = () => { if (sessLoaded && coreLoaded) applySession() }
        const getSessReq = sessStore.get(session.id)
        getSessReq.onsuccess = () => { existing = getSessReq.result; sessLoaded = true; maybeApply() }
        if (!coreLoaded) {
            const metaReq = tx.objectStore('sync_meta').get('core_meta')
            metaReq.onsuccess = () => { core = metaReq.result; coreLoaded = true; maybeApply() }
        }

        tx.oncomplete = () => {
            if (skipped) return resolve(null)
            if (committedLibraryId) setCachedActiveLibraryId(committedLibraryId)
            invalidateReadingStatsCache()
            resolve(session.id)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to record session'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted'))
    })
}

export const saveReadingSession = recordReadingSession

export const saveReadingSessionsBatch = async (sessions = []) => {
    const valid = (sessions || []).filter(s => s && (s.id || s.bookId)).map(s => {
        if (!s.id) {
            return {
                ...s,
                id: `${s.bookId}_${s.startTime || Date.now()}_${Math.random().toString(36).slice(2, 7)}`
            }
        }
        return s
    })
    if (valid.length === 0) return 0
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction(withSyncStores(db, ['reading_sessions']), 'readwrite')
        const sessStore = tx.objectStore('reading_sessions')
        for (const session of valid) {
            const getReq = sessStore.get(session.id)
            getReq.onsuccess = () => {
                const existing = getReq.result
                let finalSess = session
                if (existing) {
                    const prevDuration = existing.durationSeconds || 0
                    const incomingDuration = session.durationSeconds || 0
                    const effectiveDuration = Math.max(prevDuration, incomingDuration)

                    const mergedIntervals = mergeSessionIntervals(existing.activeIntervals, session.activeIntervals)
                    const intervalSecs = calculateIntervalUnionSeconds(mergedIntervals)

                    const prevActive = getSessionDur(existing)
                    const incomingActive = getSessionDur(session)
                    const effectiveActive = Math.max(prevActive, incomingActive, intervalSecs)

                    finalSess = {
                        ...existing,
                        ...session,
                        durationSeconds: effectiveDuration,
                        activeDurationSeconds: effectiveActive,
                        activeIntervals: mergedIntervals.length > 0 ? mergedIntervals : (existing.activeIntervals || session.activeIntervals || []),
                        startTime: existing.startTime ? Math.min(existing.startTime, session.startTime || existing.startTime) : session.startTime,
                        endTime: Math.max(existing.endTime || 0, session.endTime || 0) || Date.now(),
                    }
                    sessStore.put(finalSess)
                } else {
                    sessStore.put(finalSess)
                }
                defaultSyncRepo.enqueueMutationInTx(tx, [{
                    entityKey: makeSessionKey(finalSess.id),
                    patch: { segment: ['put', finalSess] }
                }])
            }
        }
        tx.oncomplete = () => {
            invalidateReadingStatsCache()
            resolve(valid.length)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed batch saving reading sessions'))
        tx.onabort = () => reject(tx.error || new Error('Batch reading sessions transaction aborted'))
    })
}

export const getAllReadingSessions = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('reading_sessions', 'readonly')
        const store = tx.objectStore('reading_sessions')
        const req = store.getAll()
        req.onsuccess = () => {
            const list = req.result || []
            list.sort((a, b) => normalizeTimestampMs(b.startTime) - normalizeTimestampMs(a.startTime))
            resolve(list)
        }
        req.onerror = () => reject(req.error || new Error('Failed to get sessions'))
    })
}


let cachedReadingStats = null

export const invalidateReadingStatsCache = () => {
    cachedReadingStats = null
}

export const getReadingStatsSnapshot = () => {
    if (!cachedReadingStats) {
        const pending = loadReadingStatsSnapshot()
        cachedReadingStats = pending
        pending.catch(() => {
            if (cachedReadingStats === pending) cachedReadingStats = null
        })
    }
    return cachedReadingStats
}

async function loadReadingStatsSnapshot() {
    const [allSessions, books, highlights] = await Promise.all([
        getAllReadingSessions(), getAllBooks(), getAllHighlights()
    ])
    const sessions = allSessions.filter(session => getSessionDur(session) > 0)
    const bookMap = new Map(books.map(book => [book.id, book]))
    const bookTitles = new Map(books.map(book => [book.id, book.title]))

    const now = new Date()
    let totalSeconds = 0
    const dailyMap = {} // 'YYYY-MM-DD' -> seconds
    const monthlyMap = {} // 'YYYY-MM' -> seconds
    const yearlyMap = {} // 'YYYY' -> seconds
    const activeDates = new Set()
    let earliestTime = now.getTime()

    const dayGroupMap = new Map()
    for (const sess of sessions) {
        const d = sess.date || toLocalDateKey(sess.startTime || now)
        if (!dayGroupMap.has(d)) dayGroupMap.set(d, [])
        dayGroupMap.get(d).push(sess)

        const sStart = normalizeTimestampMs(sess.startTime)
        if (sStart && sStart < earliestTime) {
            earliestTime = sStart
        }
    }

    for (const [d, daySessions] of dayGroupMap.entries()) {
        const dur = computeActiveSessionSeconds(daySessions)
        totalSeconds += dur
        dailyMap[d] = dur
        const ym = d.slice(0, 7)
        monthlyMap[ym] = (monthlyMap[ym] || 0) + dur
        const y = d.slice(0, 4)
        yearlyMap[y] = (yearlyMap[y] || 0) + dur
    }

    // Active reading days: any natural day with total reading time in dailyMap >= 60 seconds
    for (const [d, daySecs] of Object.entries(dailyMap)) {
        if (daySecs >= 60) {
            activeDates.add(d)
        }
    }

    let unallocatedHistoricalSeconds = 0
    for (const b of books) {
        if (b.totalReadingSeconds && b.totalReadingSeconds > 0) {
            const bTime = b.lastReadAt || b.addedAt || now.getTime()
            if (bTime < earliestTime) earliestTime = bTime
        }
    }
    let totalBookFallback = 0
    for (const b of books) {
        if (b.totalReadingSeconds && b.totalReadingSeconds > 0) {
            totalBookFallback += b.totalReadingSeconds
        }
    }
    if (totalBookFallback > totalSeconds) {
        unallocatedHistoricalSeconds = totalBookFallback - totalSeconds
    }

    const allSessionBookMap = new Map()
    const allBookSessions = new Map()
    for (const sess of sessions) {
        if (sess.bookId) {
            if (!allBookSessions.has(sess.bookId)) allBookSessions.set(sess.bookId, [])
            allBookSessions.get(sess.bookId).push(sess)
        }
    }
    for (const [bId, bSessList] of allBookSessions.entries()) {
        allSessionBookMap.set(bId, computeActiveSessionSeconds(bSessList))
    }

    return {
        sessions, books, highlights, bookMap, bookTitles, totalSeconds, dailyMap, monthlyMap, yearlyMap,
        activeDates, earliestTime, unallocatedHistoricalSeconds, allSessionBookMap, allBookSessions
    }
}

// Calculate Reading Full Statistics (Supports Week, Month, Year, Total views)
export const getReadingStats = async (viewMode = 'month', targetYear = new Date().getFullYear(), targetMonth = new Date().getMonth() + 1, weekOffset = 0) => {
    const {
        sessions, books, highlights, bookMap, bookTitles, totalSeconds, dailyMap, monthlyMap, yearlyMap,
        activeDates, earliestTime, unallocatedHistoricalSeconds, allSessionBookMap, allBookSessions
    } = await getReadingStatsSnapshot()
    const now = new Date()
    const todayStr = toLocalDateKey(now)
    const finalTotalSeconds = totalSeconds + unallocatedHistoricalSeconds

    // Calculate true consecutive reading streak days
    let streakDays = 0
    const todayKey = todayStr
    const yesterdayDate = new Date(now)
    yesterdayDate.setDate(yesterdayDate.getDate() - 1)
    const yesterdayKey = toLocalDateKey(yesterdayDate)

    let curCheck = new Date(now)
    if (activeDates.has(todayKey)) {
        streakDays = 1
        curCheck.setDate(curCheck.getDate() - 1)
    } else if (activeDates.has(yesterdayKey)) {
        curCheck = yesterdayDate
    }

    if (activeDates.has(todayKey) || activeDates.has(yesterdayKey)) {
        while (true) {
            const k = toLocalDateKey(curCheck)
            if (activeDates.has(k)) {
                if (k !== todayKey) streakDays++
                curCheck.setDate(curCheck.getDate() - 1)
            } else {
                break
            }
        }
    }

    // 1. Overall Stats
    const todaySeconds = dailyMap[todayStr] || 0
    const finishedCount = books.filter(b => resolveReadingState(b) === 'finished').length
    const companionDays = Math.max(1, Math.floor((now.getTime() - earliestTime) / (86400 * 1000)) + 1)

    // 2. View Specific Distribution Charts
    let chartData = []
    let viewTotalSeconds = 0
    let peakInfo = { label: '', timeStr: '', seconds: 0 }
    let viewReadDays = 0
    let weekDateRangeStr = ''
    let monday = null
    let sunday = null

    if (viewMode === 'week') {
        // Calculate Monday through Sunday for (current week + weekOffset)
        const baseDate = new Date(now)
        baseDate.setDate(baseDate.getDate() + (weekOffset * 7))
        const curDay = baseDate.getDay() || 7 // 1 (Mon) to 7 (Sun)
        monday = new Date(baseDate)
        monday.setDate(baseDate.getDate() - curDay + 1)
        monday.setHours(0, 0, 0, 0)
        sunday = new Date(monday)
        sunday.setDate(monday.getDate() + 6)
        sunday.setHours(23, 59, 59, 999)

        const en = isEnglish()
        const fmtPeakTime = (mins) => mins >= 60
            ? t('db.stats.peakHourMin', { hours: Math.floor(mins / 60), mins: mins % 60 })
            : t('db.stats.peakMin', { mins })
        const enMonthDayFmt = en ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }) : null
        const enMonthDayYearFmt = en ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null

        if (monday.getFullYear() !== sunday.getFullYear()) {
            weekDateRangeStr = en
                ? `${enMonthDayYearFmt.format(monday)} – ${enMonthDayYearFmt.format(sunday)}`
                : `${monday.getFullYear()}年${monday.getMonth() + 1}月${monday.getDate()}日 - ${sunday.getFullYear()}年${sunday.getMonth() + 1}月${sunday.getDate()}日`
        } else if (monday.getFullYear() !== now.getFullYear()) {
            weekDateRangeStr = en
                ? `${enMonthDayFmt.format(monday)} – ${enMonthDayYearFmt.format(sunday)}`
                : `${monday.getFullYear()}年${monday.getMonth() + 1}月${monday.getDate()}日 - ${sunday.getMonth() + 1}月${sunday.getDate()}日`
        } else {
            weekDateRangeStr = en
                ? `${enMonthDayFmt.format(monday)} – ${enMonthDayFmt.format(sunday)}`
                : `${monday.getMonth() + 1}月${monday.getDate()}日 - ${sunday.getMonth() + 1}月${sunday.getDate()}日`
        }
        const weekLabels = en ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

        for (let i = 0; i < 7; i++) {
            const d = new Date(monday)
            d.setDate(monday.getDate() + i)
            const dateStr = toLocalDateKey(d)
            const secs = dailyMap[dateStr] || 0
            viewTotalSeconds += secs
            if (secs >= 60) viewReadDays++
            const mins = Math.floor(secs / 60)
            if (secs > peakInfo.seconds) {
                peakInfo = { label: t('db.stats.peakDayOfWeek', { label: weekLabels[i] }), timeStr: fmtPeakTime(mins), seconds: secs }
            }
            chartData.push({
                label: weekLabels[i],
                subLabel: `${d.getMonth() + 1}/${d.getDate()}`,
                fullDate: en ? `${weekLabels[i]}, ${enMonthDayFmt.format(d)}` : `${d.getMonth() + 1}月${d.getDate()}日 (${weekLabels[i]})`,
                seconds: secs,
                minutes: mins,
                isCurrent: dateStr === todayStr,
                isFuture: dateStr > todayStr
            })
        }
    } else if (viewMode === 'month') {
        const en = isEnglish()
        const fmtPeakTime = (mins) => mins >= 60
            ? t('db.stats.peakHourMin', { hours: Math.floor(mins / 60), mins: mins % 60 })
            : t('db.stats.peakMin', { mins })
        const enMonthDayFmt = en ? new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }) : null
        // 1 to N days of target month in LOCAL time
        const daysInMonth = new Date(targetYear, targetMonth, 0).getDate()
        const curMonthStr = `${targetYear}-${String(targetMonth).padStart(2, '0')}`

        for (let day = 1; day <= daysInMonth; day++) {
            const dateStr = `${curMonthStr}-${String(day).padStart(2, '0')}`
            const secs = dailyMap[dateStr] || 0
            viewTotalSeconds += secs
            if (secs >= 60) viewReadDays++
            const mins = Math.floor(secs / 60)
            if (secs > peakInfo.seconds) {
                peakInfo = { label: t('db.stats.peakDayOfMonth', { day }), timeStr: fmtPeakTime(mins), seconds: secs }
            }
            chartData.push({
                label: `${day}`,
                fullDate: en ? enMonthDayFmt.format(new Date(targetYear, targetMonth - 1, day)) : `${targetMonth}月${day}日`,
                seconds: secs,
                minutes: mins,
                isCurrent: dateStr === todayStr && targetYear === now.getFullYear() && targetMonth === (now.getMonth() + 1),
                isKeyTick: day === 1 || day === 5 || day === 10 || day === 15 || day === 20 || day === 25 || day === daysInMonth
            })
        }
    } else if (viewMode === 'year') {
        const en = isEnglish()
        const fmtPeakTime = (mins) => mins >= 60
            ? t('db.stats.peakHourMin', { hours: Math.floor(mins / 60), mins: mins % 60 })
            : t('db.stats.peakMin', { mins })
        const enMonthFmt = en ? new Intl.DateTimeFormat('en-US', { month: 'short' }) : null
        const enMonthYearFmt = en ? new Intl.DateTimeFormat('en-US', { month: 'short', year: 'numeric' }) : null
        // Count active days in this year
        const yearPrefix = `${targetYear}-`
        for (const [d, s] of Object.entries(dailyMap)) {
            if (d.startsWith(yearPrefix) && s >= 60) {
                viewReadDays++
            }
        }
        // 1 to 12 months of target year
        for (let m = 1; m <= 12; m++) {
            const ym = `${targetYear}-${String(m).padStart(2, '0')}`
            const secs = monthlyMap[ym] || 0
            viewTotalSeconds += secs
            const mins = Math.floor(secs / 60)
            const monthLabel = en ? enMonthFmt.format(new Date(targetYear, m - 1, 1)) : `${m}月`
            if (secs > peakInfo.seconds) {
                peakInfo = { label: t('db.stats.peakMonth', { label: monthLabel }), timeStr: fmtPeakTime(mins), seconds: secs }
            }
            chartData.push({
                label: monthLabel,
                fullDate: en ? enMonthYearFmt.format(new Date(targetYear, m - 1, 1)) : `${targetYear}年${m}月`,
                seconds: secs,
                minutes: mins,
                isCurrent: m === (now.getMonth() + 1) && targetYear === now.getFullYear()
            })
        }
    } else if (viewMode === 'total') {
        const en = isEnglish()
        const fmtPeakTime = (mins) => mins >= 60
            ? t('db.stats.peakHourMin', { hours: Math.floor(mins / 60), mins: mins % 60 })
            : t('db.stats.peakMin', { mins })
        viewReadDays = activeDates.size
        // Multi-year distribution
        const startY = Math.min(new Date(earliestTime).getFullYear(), now.getFullYear() - 3)
        const endY = now.getFullYear()
        for (let y = startY; y <= endY; y++) {
            const secs = yearlyMap[String(y)] || 0
            viewTotalSeconds += secs
            const mins = Math.floor(secs / 60)
            if (secs > peakInfo.seconds) {
                peakInfo = { label: t('db.stats.peakYear', { year: y }), timeStr: fmtPeakTime(mins), seconds: secs }
            }
            chartData.push({
                year: y,
                label: en ? `${y}` : `${y}年`,
                fullDate: en ? `${y}` : `${y}年`,
                seconds: secs,
                minutes: mins,
                isCurrent: y === endY
            })
        }
        if (finalTotalSeconds > viewTotalSeconds) {
            const diff = finalTotalSeconds - viewTotalSeconds
            const curYearItem = chartData.find(c => c.isCurrent) || chartData[chartData.length - 1]
            if (curYearItem) {
                curYearItem.seconds += diff
                curYearItem.minutes = Math.floor(curYearItem.seconds / 60)
            }
            viewTotalSeconds = finalTotalSeconds
        }
    }

    // Filter sessions belonging to the current viewMode period
    const mondayKey = viewMode === 'week' ? toLocalDateKey(monday) : null
    const sundayKey = viewMode === 'week' ? toLocalDateKey(sunday) : null
    const monthPrefix = `${targetYear}-${String(targetMonth).padStart(2, '0')}`
    const yearPrefix = `${targetYear}-`
    const isSessInPeriod = (s) => {
        if (!s) return false
        const d = s.date || toLocalDateKey(s.startTime || now)
        if (viewMode === 'week') {
            return d >= mondayKey && d <= sundayKey
        }
        if (viewMode === 'month') {
            return d.startsWith(monthPrefix)
        }
        if (viewMode === 'year') {
            return d.startsWith(yearPrefix)
        }
        return true // 'total'
    }

    const periodSessions = sessions.filter(isSessInPeriod)
    const periodBookDurationMap = new Map()
    const periodBookSessions = new Map()
    periodSessions.forEach(s => {
        if (s.bookId) {
            if (!periodBookSessions.has(s.bookId)) periodBookSessions.set(s.bookId, [])
            periodBookSessions.get(s.bookId).push(s)
        }
    })
    for (const [bId, bSessList] of periodBookSessions.entries()) {
        periodBookDurationMap.set(bId, computeActiveSessionSeconds(bSessList))
    }

    const localBookMap = new Map(books.map(b => [b.id, b]))
    const enrichedBooks = books.map(b => {
        const sessTotal = allSessionBookMap.get(b.id) || 0
        return {
            ...b,
            totalReadingSeconds: Math.max(b.totalReadingSeconds || 0, sessTotal)
        }
    })

    // Collect all bookIds that appear in sessions but are not in local books
    // (e.g. read on another device and synced via WebDAV, or locally deleted book)
    for (const [bId, bSessList] of allBookSessions.entries()) {
        if (!localBookMap.has(bId)) {
            const sorted = [...bSessList].sort((a, b) => {
                const ta = normalizeTimestampMs(a.endTime || a.startTime || 0)
                const tb = normalizeTimestampMs(b.endTime || b.startTime || 0)
                return tb - ta
            })
            const latestSession = sorted[0] || {}
            const sessTotal = allSessionBookMap.get(bId) || 0
            enrichedBooks.push({
                id: bId,
                title: latestSession.bookTitle || t('db.stats.syncedOrArchivedBook'),
                author: latestSession.bookAuthor || t('book.unknownAuthor'),
                cover: null,
                format: 'epub',
                totalReadingSeconds: sessTotal,
                isCloudOrArchived: true,
                progress: { fraction: latestSession.endProgress || 0 }
            })
        }
    }

    const topBooks = [...enrichedBooks].sort((a, b) => (b.totalReadingSeconds || 0) - (a.totalReadingSeconds || 0))

    const isCurrentPeriod = (viewMode === 'month' && targetYear === now.getFullYear() && targetMonth === (now.getMonth() + 1))
        || (viewMode === 'week' && weekOffset === 0)
        || (viewMode === 'year' && targetYear === now.getFullYear())
        || (viewMode === 'total')

    let periodBooks = []
    if (viewMode === 'total') {
        // In 'total' view, reflect all books that have either session duration or totalReadingSeconds
        periodBooks = enrichedBooks
            .map(b => {
                const sessDur = periodBookDurationMap.get(b.id) || 0
                const bookDur = b.totalReadingSeconds || 0
                const dur = Math.max(sessDur, bookDur)
                return {
                    ...b,
                    periodReadingSeconds: dur,
                    totalReadingSeconds: dur
                }
            })
            .filter(b => b.periodReadingSeconds > 0)
            .sort((a, b) => b.periodReadingSeconds - a.periodReadingSeconds)

        // Reconcile total view with periodBooks sum
        const periodBooksSum = periodBooks.reduce((sum, b) => sum + (b.periodReadingSeconds || 0), 0)
        if (periodBooksSum > viewTotalSeconds) {
            const diff = periodBooksSum - viewTotalSeconds
            const curItem = chartData.find(c => c.isCurrent) || chartData[chartData.length - 1]
            if (curItem) {
                curItem.seconds += diff
                curItem.minutes = Math.round(curItem.seconds / 60)
            }
            viewTotalSeconds = periodBooksSum
        }
    } else if (periodBookDurationMap.size > 0) {
        // For specific periods (week, month, year), period duration comes strictly from period sessions
        periodBooks = enrichedBooks
            .filter(b => periodBookDurationMap.has(b.id))
            .map(b => {
                const sessDur = periodBookDurationMap.get(b.id) || 0
                const bookDur = b.totalReadingSeconds || 0
                return {
                    ...b,
                    periodReadingSeconds: sessDur,
                    totalReadingSeconds: Math.max(bookDur, sessDur)
                }
            })
            .sort((a, b) => b.periodReadingSeconds - a.periodReadingSeconds)
    }

    const isCompletedInPeriod = (b) => {
        if (!b) return false
        const isFinished = resolveReadingState(b) === 'finished'
        if (!isFinished) return false
        if (viewMode === 'total') return true
        const finishTime = b.completedAt || b.lastReadAt || b.updatedAt
        if (finishTime) {
            const d = toLocalDateKey(finishTime)
            if (viewMode === 'week') {
                return d >= mondayKey && d <= sundayKey
            }
            if (viewMode === 'month') {
                return d.startsWith(monthPrefix)
            }
            if (viewMode === 'year') {
                return d.startsWith(yearPrefix)
            }
            return true
        }
        return false
    }
    const periodFinishedBooks = books.filter(isCompletedInPeriod)

    // Compute finished books in current calendar year (for annual reading goal ring)
    const curYearPrefix = `${now.getFullYear()}-`
    const currentYearFinishedBooks = books.filter(b => {
        if (!b) return false
        if (resolveReadingState(b) !== 'finished') return false
        const finishTime = b.completedAt || b.lastReadAt || b.updatedAt
        return finishTime ? toLocalDateKey(finishTime).startsWith(curYearPrefix) : false
    })
    const currentYearFinishedCount = currentYearFinishedBooks.length

    // Compute finished books in targetYear (if viewing historical year)
    const targetYearPrefix = `${targetYear}-`
    const targetYearFinishedBooks = books.filter(b => {
        if (!b) return false
        if (resolveReadingState(b) !== 'finished') return false
        const finishTime = b.completedAt || b.lastReadAt || b.updatedAt
        return finishTime ? toLocalDateKey(finishTime).startsWith(targetYearPrefix) : false
    })
    const yearFinishedCount = targetYearFinishedBooks.length

    // Active reading duration in current calendar month & year
    const curMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const currentMonthSeconds = monthlyMap[curMonthKey] || 0
    const currentYearSeconds = yearlyMap[String(now.getFullYear())] || 0

    const periodHighlights = highlights.filter(h => {
        if (!h) return false
        const hTime = h.createdAt || h.updatedAt || 0
        const d = toLocalDateKey(hTime)
        if (viewMode === 'week') {
            const mondayKey = toLocalDateKey(monday)
            const sundayKey = toLocalDateKey(sunday)
            return d >= mondayKey && d <= sundayKey
        }
        if (viewMode === 'month') {
            const ym = `${targetYear}-${String(targetMonth).padStart(2, '0')}`
            return d.startsWith(ym)
        }
        if (viewMode === 'year') {
            return d.startsWith(`${targetYear}-`)
        }
        return true
    })

    const totalRoundedMins = Math.round(viewTotalSeconds / 60)

    return {
        viewMode,
        targetYear,
        targetMonth,
        weekOffset,
        weekDateRangeStr,
        todaySeconds,
        todayMinutes: Math.round(todaySeconds / 60),
        viewTotalSeconds,
        viewHours: Math.floor(totalRoundedMins / 60),
        viewMins: totalRoundedMins % 60,
        viewReadDays,
        totalSeconds: finalTotalSeconds,
        totalHours: parseFloat((finalTotalSeconds / 3600).toFixed(1)),
        unallocatedHistoricalSeconds,
        streakDays,
        activeDaysCount: activeDates.size,
        companionDays,
        earliestDateStr: new Date(earliestTime).toLocaleDateString(getLocale()),
        finishedCount,
        currentYearFinishedCount,
        yearFinishedCount,
        currentMonthSeconds,
        targetMonthSeconds: monthlyMap[monthPrefix] || 0,
        currentYearSeconds,
        targetYearSeconds: yearlyMap[String(targetYear)] || 0,
        totalBooksCount: books.length,
        totalHighlightsCount: highlights.length,
        periodBooks,
        periodBooksCount: periodBooks.length,
        periodFinishedBooks,
        periodFinishedCount: periodFinishedBooks.length,
        periodHighlights: periodHighlights.map(note => {
            const book = bookMap.get(note.bookId)
            return {
                ...note,
                bookTitle: book?.title || bookTitles.get(note.bookId) || note.bookTitle || t('db.stats.removedBook'),
                bookFilename: book?.filename || note.bookFilename || ''
            }
        }),
        periodHighlightsCount: periodHighlights.length,
        chartData,
        peakInfo: peakInfo.seconds > 0 ? peakInfo : null,
        topBooks: topBooks.slice(0, 10),
        recentSessions: sessions.slice(0, 15).map(session => {
            const book = bookMap.get(session.bookId)
            return {
                ...session,
                bookTitle: book?.title || bookTitles.get(session.bookId) || session.bookTitle || t('db.stats.removedBook'),
                bookFilename: book?.filename || session.bookFilename || '',
                coverBlob: book?.coverBlob || null,
                coverRevision: book?.coverRevision ?? book?.coverBlob?._revision ?? 0,
                format: session.format || book?.format || '',
                date: session.date || toLocalDateKey(session.startTime)
            }
        })
    }
}

// ==========================================================
// Custom Reading Lists CRUD
// ==========================================================

export const saveCustomList = async listData => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records') ? ['custom_lists', 'deleted_records'] : ['custom_lists']
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('custom_lists')
        if (!listData.id) {
            listData.id = `list_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
        }
        if (!listData.createdAt) listData.createdAt = Date.now()
        listData.updatedAt = Date.now()
        const existingReq = store.get(listData.id)
        existingReq.onsuccess = () => {
            const prevList = existingReq.result
            store.put(listData)
            if (storeNames.includes('deleted_records')) {
                const delStore = tx.objectStore('deleted_records')
                delStore.delete(delStoreKey(delStore, 'custom_list', listData.id))
            }
            const ops = [{
                entityKey: makeCustomListKey(listData.id),
                patch: {
                    presence: ['put', true],
                    name: ['put', listData.name || ''],
                    description: ['put', listData.description || ''],
                    createdAt: ['put', listData.createdAt || 0]
                }
            }]
            if (Array.isArray(listData.bookIds)) {
                const prevBooks = new Set(Array.isArray(prevList?.bookIds) ? prevList.bookIds : [])
                const nextBooks = new Set(listData.bookIds.filter(Boolean))
                listData.bookIds.forEach((bId, idx) => {
                    if (!bId) return
                    ops.push({
                        entityKey: makeListMemberKey(listData.id, bId),
                        patch: { presence: ['put', true], order: ['put', idx] }
                    })
                })
                for (const bId of prevBooks) {
                    if (!nextBooks.has(bId)) {
                        ops.push({
                            entityKey: makeListMemberKey(listData.id, bId),
                            patch: { presence: ['remove', null], order: ['remove', null] }
                        })
                    }
                }
            }
            defaultSyncRepo.enqueueMutationInTx(tx, ops)
        }
        tx.oncomplete = () => resolve(listData)
        tx.onerror = () => reject(tx.error || new Error('Failed to save custom list'))
    })
}

export const applySyncedCustomList = async listData => {
    if (!listData || !listData.id) return null
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = hasDeleted ? ['custom_lists', 'deleted_records'] : ['custom_lists']
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('custom_lists')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null

        const incomingTime = listData.updatedAt || listData.createdAt || 0
        let outcome = null

        const checkExistingAndPut = () => {
            const exReq = store.get(listData.id)
            exReq.onsuccess = () => {
                const ex = exReq.result
                const exTime = ex ? (ex.updatedAt || ex.createdAt || 0) : 0
                if (ex && exTime > incomingTime) {
                    outcome = false
                    return
                }
                store.put(listData)
                outcome = true
            }
            exReq.onerror = () => reject(exReq.error || new Error('Failed to get custom list'))
        }

        if (delStore) {
            const tombReq = delStore.get(delStoreKey(delStore, 'custom_list', listData.id))
            tombReq.onsuccess = () => {
                const tomb = tombReq.result
                if (tomb && isMatchingTombstoneType(tomb.type, 'customlist') && (tomb.deletedAt || 0) >= incomingTime) {
                    outcome = false
                    return
                }
                checkExistingAndPut()
            }
            tombReq.onerror = () => reject(tombReq.error || new Error('Failed to check deleted_records'))
        } else {
            checkExistingAndPut()
        }

        tx.oncomplete = () => resolve(outcome)
        tx.onerror = () => reject(tx.error || new Error('Transaction error saving synced custom list'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving synced custom list'))
    })
}

export const getAllCustomLists = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('custom_lists', 'readonly')
        const store = tx.objectStore('custom_lists')
        const req = store.getAll()
        req.onsuccess = () => {
            const list = req.result || []
            list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
            resolve(list)
        }
        req.onerror = () => reject(req.error || new Error('Failed to get custom lists'))
    })
}

export const deleteCustomList = async (id, recordTombstone = true, tombstoneTime = Date.now()) => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const baseStores = db.objectStoreNames.contains('deleted_records')
            ? ['books', 'custom_lists', 'deleted_records']
            : ['books', 'custom_lists']
        const storeNames = withSyncStores(db, baseStores)
        const tx = db.transaction(storeNames, 'readwrite')
        const bookStore = tx.objectStore('books')
        const listStore = tx.objectStore('custom_lists')
        const oldListReq = listStore.get(id)
        oldListReq.onsuccess = () => {
            const prevList = oldListReq.result
            listStore.delete(id)
            if (recordTombstone && storeNames.includes('deleted_records')) {
                putTombstoneRecord(tx.objectStore('deleted_records'), { id, type: 'custom_list', deletedAt: tombstoneTime })
            }
            const ops = [{
                entityKey: makeCustomListKey(id),
                patch: { presence: ['remove', null], name: ['remove', null], description: ['remove', null], createdAt: ['remove', null] }
            }]
            for (const bId of (prevList?.bookIds || [])) {
                if (bId) {
                    ops.push({
                        entityKey: makeListMemberKey(id, bId),
                        patch: { presence: ['remove', null], order: ['remove', null] }
                    })
                }
            }
            defaultSyncRepo.enqueueMutationInTx(tx, ops)
        }
        
        const req = bookStore.openCursor()
        req.onsuccess = e => {
            const cursor = e.target.result
            if (cursor) {
                const book = cursor.value
                if (book.customListIds && book.customListIds.includes(id)) {
                    book.customListIds = book.customListIds.filter(lid => lid !== id)
                    book.listsUpdatedAt = Date.now()
                    cursor.update(book)
                }
                cursor.continue()
            }
        }
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => reject(tx.error || new Error(`Failed to delete list ${id}`))
    })
}

// ==========================================================
// Tombstone & Cloud Deletion Records
// ==========================================================

export const getAllDeletedRecords = async () => {
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            if (!db.objectStoreNames.contains('deleted_records')) return resolve([])
            const tx = db.transaction('deleted_records', 'readonly')
            const req = tx.objectStore('deleted_records').getAll()
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => reject(req.error || new Error('Failed to read deleted_records'))
            tx.onerror = () => reject(tx.error || new Error('Transaction error reading deleted_records'))
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted reading deleted_records'))
        } catch (e) {
            reject(e)
        }
    })
}

export const applySyncedTombstonesBatch = async (tombstones = [], options = {}) => {
    const list = Array.isArray(tombstones) ? tombstones : []
    if (list.length === 0) return 0
    const survivingTypedKeys = options?.survivingTypedKeys instanceof Set ? options.survivingTypedKeys : null
    const db = await openDB()
    if (!db.objectStoreNames.contains('deleted_records')) return 0

    const deduped = new Map()
    for (const raw of list) {
        const id = String(raw?.id || raw?.recordId || '').trim()
        const rawType = String(raw?.type || raw?.recordType || '').trim()
        const type = normalizeTombstoneTypeCanonical(rawType)
        const deletedAt = Number(raw?.deletedAt) || 0
        if (!id || !rawType || deletedAt <= 0) continue
        if (survivingTypedKeys && survivingTypedKeys.has(`${normalizeSyncTombstoneType(type)}:${id}`)) continue
        const mapKey = `${type}:${id}`
        const prev = deduped.get(mapKey)
        if (!prev || deletedAt > prev.deletedAt) {
            deduped.set(mapKey, { ...raw, id, type, deletedAt })
        }
    }
    if (deduped.size === 0) return 0

    return new Promise((resolve, reject) => {
        const tx = db.transaction('deleted_records', 'readwrite')
        const store = tx.objectStore('deleted_records')
        let written = 0
        for (const tomb of deduped.values()) {
            const req = store.get(delStoreKey(store, tomb.type, tomb.id))
            req.onsuccess = () => {
                const existing = req.result
                if (!existing || (Number(existing.deletedAt) || 0) < tomb.deletedAt) {
                    putTombstoneRecord(store, tomb)
                    written += 1
                }
            }
            req.onerror = () => reject(req.error || new Error('Failed to inspect existing tombstone'))
        }
        tx.oncomplete = () => resolve(written)
        tx.onerror = () => reject(tx.error || new Error('Transaction error persisting synced tombstones'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted persisting synced tombstones'))
    })
}

export const setBookLists = async (bookId, listIds) => {
    if (!bookId) return false
    const book = await getBook(bookId)
    if (!book) return false
    const cleanListIds = Array.isArray(listIds) ? listIds : []
    await saveBook({
        id: bookId,
        customListIds: cleanListIds,
        listsUpdatedAt: Date.now()
    })
    return true
}

// ==========================================================
// PDF Freehand Drawing & Annotations CRUD
// ==========================================================

export const savePdfPageDrawing = async (bookId, pageIndex, strokes, versionMeta = {}) => {
    if (!bookId || pageIndex == null) return false
    await commitPdfInk(bookId, pageIndex, strokes, versionMeta, { reset: true })
    return true
}

export const getPdfPageDrawing = async (bookId, pageIndex, versionMeta = {}) => {
    if (!bookId || pageIndex == null) return null
    const db = await openDB()
    return readPdfDrawing(db.transaction('pdf_drawings', 'readonly'), bookId, pageIndex, versionMeta)
}

function readPdfDrawing(tx, bookId, pageIndex, versionMeta) {
    const { blobRevision = null, revisionOrigin = null, documentHash = null } = versionMeta
    return new Promise((resolve, reject) => {
        const store = tx.objectStore('pdf_drawings')

        const verifyAndResolve = (record, allowCross = false) => {
            if (!record) return null
            const match = isContentIdentityMatching(record, { bookId, blobRevision, revisionOrigin, documentHash }, { allowCrossBook: allowCross })
            return match.matches ? record : null
        }

        const candidates = []
        if (documentHash) {
            candidates.push(`${bookId}_dh_${documentHash}_page_${pageIndex}`)
        }
        if (blobRevision) {
            if (revisionOrigin) {
                candidates.push(`${bookId}_orig_${revisionOrigin}_rev_${blobRevision}_page_${pageIndex}`)
            }
            candidates.push(`${bookId}_rev_${blobRevision}_page_${pageIndex}`)
        }
        candidates.push(`${bookId}_page_${pageIndex}`)
        candidates.push(`${bookId}_drawing_${pageIndex}`)

        const checkCrossDeviceHashFallback = () => {
            if (!store.indexNames?.contains('contentPage')) return resolve(null)
            const hashes = identityHashes(versionMeta)
            const nextHash = () => {
                if (!hashes.length) return resolve(null)
                const request = store.index('contentPage').getAll([hashes.shift(), pageIndex])
                request.onsuccess = () => {
                    const match = request.result.map(record => verifyAndResolve(record, true)).find(Boolean)
                    if (match) resolve(match)
                    else nextHash()
                }
                request.onerror = () => reject(request.error)
            }
            nextHash()
        }

        const checkNextCandidate = () => {
            if (candidates.length === 0) return checkCrossDeviceHashFallback()
            const candidateKey = candidates.shift()
            const req = store.get(candidateKey)
            req.onsuccess = () => {
                const record = req.result
                if (record) {
                    const verified = verifyAndResolve(record)
                    if (verified) {
                        return resolve(verified)
                    }
                    const match = isContentIdentityMatching(record, { bookId, blobRevision, revisionOrigin, documentHash })
                    if (match.status === 'hash_conflict') {
                        return resolve(null)
                    }
                }
                checkNextCandidate()
            }
            req.onerror = () => checkNextCandidate()
        }

        checkNextCandidate()
    })
}

export const clearPdfPageDrawing = async (bookId, pageIndex, recordTombstone = true, tombstoneTime = Date.now(), versionMeta = {}, observation = null) => {
    if (!bookId || pageIndex == null) return false
    const result = await commitPdfInk(bookId, pageIndex, [], versionMeta, { reset: true, recordTombstone, tombstoneTime, observation })
    return observation ? result : true
}

export const clearPdfDrawingById = async (drawingId, recordTombstone = false, tombstoneTime = Date.now()) => {
    if (!drawingId) return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        const storeNames = recordTombstone && db.objectStoreNames.contains('deleted_records')
            ? ['pdf_drawings', 'deleted_records']
            : ['pdf_drawings']
        const tx = db.transaction(storeNames, 'readwrite')
        tx.objectStore('pdf_drawings').delete(drawingId)
        if (recordTombstone && storeNames.includes('deleted_records')) {
            putTombstoneRecord(tx.objectStore('deleted_records'), {
                id: drawingId,
                type: 'pdf_drawing',
                deletedAt: tombstoneTime
            })
        }
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => reject(tx.error || new Error(`Failed to clear PDF drawing ${drawingId}`))
        tx.onabort = () => reject(tx.error || new Error(`Transaction aborted clearing drawing ${drawingId}`))
    })
}

export const getAllPdfDrawings = async () => {
    const db = await openDB()
    if (!db.objectStoreNames.contains('pdf_drawings')) return []
    return new Promise((resolve, reject) => {
        const tx = db.transaction('pdf_drawings', 'readonly')
        const store = tx.objectStore('pdf_drawings')
        const req = store.getAll()
        req.onsuccess = () => resolve((req.result || []).filter(row => !row.cleared || row.strokes?.length))
        req.onerror = () => reject(req.error || new Error('Failed to get all PDF drawings'))
    })
}

// ==========================================
// Cross-Book Full-Text Search Index Storage
// ==========================================
export const saveBookSearchIndex = async (bookId, indexRecord) => {
    if (!bookId || !indexRecord || typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve, reject) => {
        try {
            if (!db.objectStoreNames.contains('fulltext_index')) return resolve(false)
            const tx = db.transaction('fulltext_index', 'readwrite')
            const store = tx.objectStore('fulltext_index')
            store.put({
                ...indexRecord,
                bookId,
                updatedAt: Date.now()
            })
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => reject(tx.error || new Error(`Failed to save search index for ${bookId}`))
            tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving search index'))
        } catch (e) {
            resolve(false)
        }
    })
}

export const getBookSearchIndex = async (bookId) => {
    if (!bookId || typeof indexedDB === 'undefined') return null
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('fulltext_index')) return resolve(null)
            const tx = db.transaction('fulltext_index', 'readonly')
            const store = tx.objectStore('fulltext_index')
            const req = store.get(bookId)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => resolve(null)
        } catch (e) {
            resolve(null)
        }
    })
}

export const deleteBookSearchIndex = async (bookId) => {
    if (!bookId || typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('fulltext_index')) return resolve(false)
            const tx = db.transaction('fulltext_index', 'readwrite')
            const store = tx.objectStore('fulltext_index')
            store.delete(bookId)
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const getBookSearchIndexIds = async () => {
    if (typeof indexedDB === 'undefined') return []
    const db = await openDB()
    if (!db.objectStoreNames.contains('fulltext_index')) return []
    return new Promise(resolve => {
        const request = db.transaction('fulltext_index', 'readonly').objectStore('fulltext_index').getAllKeys()
        request.onsuccess = () => resolve(request.result || [])
        request.onerror = () => resolve([])
    })
}

export const getAllBookSearchIndexes = async () => {
    if (typeof indexedDB === 'undefined') return []
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('fulltext_index')) return resolve([])
            const tx = db.transaction('fulltext_index', 'readonly')
            const store = tx.objectStore('fulltext_index')
            const req = store.getAll()
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => resolve([])
        } catch (e) {
            resolve([])
        }
    })
}

// ============================================================================
// AI Reading History Persistence (IndexedDB)
// ============================================================================

export const saveAiConversation = async (conv) => {
    if (!conv || !conv.id || typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_conversations')) return resolve(false)
            const tx = db.transaction('ai_conversations', 'readwrite')
            const store = tx.objectStore('ai_conversations')
            const record = {
                ...conv,
                updatedAt: conv.updatedAt || Date.now()
            }
            store.put(record)
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const getAiConversation = async (id) => {
    if (!id || typeof indexedDB === 'undefined') return null
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_conversations')) return resolve(null)
            const tx = db.transaction('ai_conversations', 'readonly')
            const store = tx.objectStore('ai_conversations')
            const req = store.get(id)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => resolve(null)
        } catch (e) {
            resolve(null)
        }
    })
}

export const getAiConversationsByBook = async (bookId) => {
    if (typeof indexedDB === 'undefined') return []
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_conversations')) return resolve([])
            const tx = db.transaction('ai_conversations', 'readonly')
            const store = tx.objectStore('ai_conversations')
            if (bookId) {
                const idx = store.index('bookId')
                const req = idx.getAll(bookId)
                req.onsuccess = () => {
                    const list = req.result || []
                    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
                    resolve(list)
                }
                req.onerror = () => resolve([])
            } else {
                const req = store.getAll()
                req.onsuccess = () => {
                    const list = req.result || []
                    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
                    resolve(list)
                }
                req.onerror = () => resolve([])
            }
        } catch (e) {
            resolve([])
        }
    })
}

export const getAllAiConversations = async () => {
    return getAiConversationsByBook(null)
}

export const deleteAiConversation = async (id) => {
    if (!id || typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            const stores = []
            if (db.objectStoreNames.contains('ai_conversations')) stores.push('ai_conversations')
            if (db.objectStoreNames.contains('ai_messages')) stores.push('ai_messages')
            if (stores.length === 0) return resolve(false)

            const tx = db.transaction(stores, 'readwrite')
            if (db.objectStoreNames.contains('ai_conversations')) {
                tx.objectStore('ai_conversations').delete(id)
            }
            if (db.objectStoreNames.contains('ai_messages')) {
                const msgStore = tx.objectStore('ai_messages')
                const idx = msgStore.index('conversationId')
                const req = idx.openKeyCursor(IDBKeyRange.only(id))
                req.onsuccess = (e) => {
                    const cursor = e.target.result
                    if (cursor) {
                        msgStore.delete(cursor.primaryKey)
                        cursor.continue()
                    }
                }
            }
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const saveAiMessage = async (msg) => {
    if (!msg || !msg.id || typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_messages')) return resolve(false)
            const tx = db.transaction('ai_messages', 'readwrite')
            const store = tx.objectStore('ai_messages')
            store.put(msg)
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const getAiMessages = async (conversationId) => {
    if (!conversationId || typeof indexedDB === 'undefined') return []
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_messages')) return resolve([])
            const tx = db.transaction('ai_messages', 'readonly')
            const store = tx.objectStore('ai_messages')
            const idx = store.index('conversationId')
            const req = idx.getAll(conversationId)
            req.onsuccess = () => {
                const list = req.result || []
                list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
                resolve(list)
            }
            req.onerror = () => resolve([])
        } catch (e) {
            resolve([])
        }
    })
}

export const clearAllAiHistory = async () => {
    if (typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            const stores = []
            if (db.objectStoreNames.contains('ai_conversations')) stores.push('ai_conversations')
            if (db.objectStoreNames.contains('ai_messages')) stores.push('ai_messages')
            if (stores.length === 0) return resolve(true)
            const tx = db.transaction(stores, 'readwrite')
            stores.forEach(s => tx.objectStore(s).clear())
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const recoverInterruptedAiMessages = async (maxAgeMs = 120000) => {
    if (typeof indexedDB === 'undefined') return 0
    const db = await openDB()
    const now = Date.now()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('ai_messages')) return resolve(0)
            const tx = db.transaction('ai_messages', 'readwrite')
            const store = tx.objectStore('ai_messages')
            const req = store.openCursor()
            let recovered = 0
            req.onsuccess = (e) => {
                const cursor = e.target.result
                if (cursor) {
                    const val = cursor.value
                    if (val && (val.status === 'streaming' || val.status === 'queued')) {
                        const lastActivity = Math.max(val.updatedAt || 0, val.createdAt || 0, val.timestamp || 0)
                        if (now - lastActivity >= maxAgeMs) {
                            val.status = 'interrupted'
                            val.updatedAt = now
                            cursor.update(val)
                            recovered++
                        }
                    }
                    cursor.continue()
                } else {
                    resolve(recovered)
                }
            }
            req.onerror = () => resolve(0)
        } catch (e) {
            resolve(0)
        }
    })
}

// ==========================================
// Chapter Bilingual Translation Storage (v10)
// ==========================================
const buildTranslationParagraphOps = (item, isRemove = false) => {
    if (!item?.bookId || !Array.isArray(item.paragraphs)) return []
    const variantKey = item.variantKey || canonicalJson([
        item.documentHash || item.contentHash || item.blobRevision || item.contentVersion || null,
        item.chapterSourceKey || item.chapterKey || 'chapter', item.sourceHash || null, item.parserVersion || 1,
        item.targetLanguage || 'zh', item.promptVersion || 1, item.modelPolicy || item.model || null
    ])
    const variantMeta = {
        variantKey,
        chapterSourceKey: item.chapterKey || variantKey,
        contentHash: item.contentHash || item.documentHash || '',
        sourceHash: item.sourceHash || null,
        parserVersion: item.parserVersion || 1,
        targetLanguage: item.targetLanguage || 'zh',
        promptVersion: item.promptVersion || 1,
        modelPolicy: item.modelPolicy || item.model || null,
        totalParagraphs: item.totalParagraphs || item.paragraphs.length,
        updatedAt: item.updatedAt || Date.now()
    }
    const ops = []
    for (const p of item.paragraphs) {
        if (!p || p.id == null) continue
        const entityKey = makeTranslationKey(item.bookId, variantKey, String(p.id))
        if (isRemove) {
            ops.push({
                entityKey,
                patch: { variantMeta: ['remove', null], human: ['remove', null], machine: ['remove', null] }
            })
        } else {
            const isHuman = p.sourceOrigin === 'human'
            ops.push({
                entityKey,
                patch: {
                    variantMeta: ['put', variantMeta],
                    [isHuman ? 'human' : 'machine']: ['put', {
                        translation: p.translation || '',
                        sourceText: p.sourceText || p.text || '',
                        sourceHash: p.sourceHash || '',
                        status: p.status || 'completed',
                        model: p.model || null,
                        updatedAt: p.updatedAt || item.updatedAt || 0
                    }]
                }
            })
        }
    }
    return ops
}

let _cachedChapterTransStats = null
export const saveChapterTranslation = async (record) => {
    _cachedChapterTransStats = null
    if (typeof indexedDB === 'undefined' || !record?.id) return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve(false)
            const baseStores = ['chapter_translations']
            if (db.objectStoreNames.contains('deleted_records')) baseStores.push('deleted_records')
            const stores = withSyncStores(db, baseStores)
            const tx = db.transaction(stores, 'readwrite')
            const store = tx.objectStore('chapter_translations')
            const delStore = stores.includes('deleted_records') ? tx.objectStore('deleted_records') : null

            const doSave = () => {
                const archive = (typeof buildTranslationRevisionArchive === 'function')
                    ? buildTranslationRevisionArchive(record)
                    : record
                const saved = {
                    ...archive,
                    updatedAt: archive.updatedAt || Date.now()
                }
                store.put(saved)
                const ops = buildTranslationParagraphOps(saved, false)
                if (ops.length > 0) defaultSyncRepo.enqueueMutationInTx(tx, ops)
            }

            if (delStore) {
                const getTomb = delStore.get(delStoreKey(delStore, 'chapter_translation', record.id))
                getTomb.onsuccess = () => {
                    const tomb = getTomb.result
                    if (tomb && isMatchingTombstoneType(tomb.type, 'chaptertranslation') && (tomb.deletedAt || 0) >= (record.updatedAt || 0)) {
                        // Deleted by tombstone, do not resurrect
                        try { tx.abort() } catch (_) {}
                        return resolve(false)
                    }
                    if (tomb) {
                        delStore.delete(delStoreKey(delStore, 'chapter_translation', record.id))
                    }
                    doSave()
                }
                getTomb.onerror = () => doSave()
            } else {
                doSave()
            }

            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
            tx.onabort = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const getChapterTranslation = async (bookId, chapterKey) => {
    if (typeof indexedDB === 'undefined' || !bookId || chapterKey == null) return null
    const db = await openDB()
    const id = `${bookId}::${chapterKey}`
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve(null)
            const tx = db.transaction('chapter_translations', 'readonly')
            const store = tx.objectStore('chapter_translations')
            const req = store.get(id)
            req.onsuccess = () => resolve(req.result || null)
            req.onerror = () => resolve(null)
        } catch (e) {
            resolve(null)
        }
    })
}

export const deleteChapterTranslation = async (bookId, chapterKey) => {
    _cachedChapterTransStats = null
    if (typeof indexedDB === 'undefined' || !bookId || chapterKey == null) return false
    const db = await openDB()
    const id = `${bookId}::${chapterKey}`
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve(false)
            const baseStores = ['chapter_translations']
            if (db.objectStoreNames.contains('deleted_records')) baseStores.push('deleted_records')
            const stores = withSyncStores(db, baseStores)
            const tx = db.transaction(stores, 'readwrite')
            const store = tx.objectStore('chapter_translations')
            const delStore = stores.includes('deleted_records') ? tx.objectStore('deleted_records') : null
            const enqueueDelete = (existingItem) => {
                store.delete(id)
                if (delStore) {
                    putTombstoneRecord(delStore, {
                        id,
                        type: 'chapter_translation',
                        deletedAt: Date.now()
                    })
                }
                const ops = existingItem ? buildTranslationParagraphOps(existingItem, true) : []
                if (ops.length > 0) defaultSyncRepo.enqueueMutationInTx(tx, ops)
            }
            if (stores.includes('sync_entities') && typeof store.get === 'function') {
                const req = store.get(id)
                req.onsuccess = () => enqueueDelete(req.result)
                req.onerror = () => enqueueDelete(null)
            } else {
                enqueueDelete(null)
            }
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const listChapterTranslationsForBook = async (bookId) => {
    if (typeof indexedDB === 'undefined' || !bookId) return []
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve([])
            const tx = db.transaction('chapter_translations', 'readonly')
            const store = tx.objectStore('chapter_translations')
            const index = store.index('bookId')
            const req = index.getAll(bookId)
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => resolve([])
        } catch (e) {
            resolve([])
        }
    })
}

export const getAllChapterTranslations = async () => {
    if (typeof indexedDB === 'undefined') return []
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve([])
            const tx = db.transaction('chapter_translations', 'readonly')
            const store = tx.objectStore('chapter_translations')
            const req = store.getAll()
            req.onsuccess = () => resolve(req.result || [])
            req.onerror = () => resolve([])
        } catch (e) {
            resolve([])
        }
    })
}

export { buildTranslationRevisionArchive, checkTranslationCompatibility }

export const clearAllChapterTranslations = async (bookId = null) => {
    _cachedChapterTransStats = null
    if (typeof indexedDB === 'undefined') return false
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve(true)
            const baseStores = ['chapter_translations']
            if (db.objectStoreNames.contains('deleted_records')) baseStores.push('deleted_records')
            const stores = withSyncStores(db, baseStores)
            const tx = db.transaction(stores, 'readwrite')
            const ctStore = tx.objectStore('chapter_translations')
            const delStore = stores.includes('deleted_records') ? tx.objectStore('deleted_records') : null
            const needsSync = stores.includes('sync_entities')

            if (bookId) {
                const index = ctStore.index('bookId')
                const req = index.getAll(bookId)
                req.onsuccess = () => {
                    const list = req.result || []
                    const now = Date.now()
                    const ops = []
                    list.forEach(item => {
                        if (item?.id) {
                            ctStore.delete(item.id)
                            if (delStore) {
                                putTombstoneRecord(delStore, { id: item.id, type: 'chapter_translation', deletedAt: now })
                            }
                            if (needsSync) ops.push(...buildTranslationParagraphOps(item, true))
                        }
                    })
                    if (ops.length > 0) defaultSyncRepo.enqueueMutationInTx(tx, ops)
                }
            } else {
                if (delStore || needsSync) {
                    const req = ctStore.getAll()
                    req.onsuccess = () => {
                        const list = req.result || []
                        const now = Date.now()
                        const ops = []
                        list.forEach(item => {
                            if (item?.id) {
                                if (delStore) {
                                    putTombstoneRecord(delStore, { id: item.id, type: 'chapter_translation', deletedAt: now })
                                }
                                if (needsSync) ops.push(...buildTranslationParagraphOps(item, true))
                            }
                        })
                        if (ops.length > 0) defaultSyncRepo.enqueueMutationInTx(tx, ops)
                        ctStore.clear()
                    }
                } else {
                    ctStore.clear()
                }
            }
            tx.oncomplete = () => resolve(true)
            tx.onerror = () => resolve(false)
        } catch (e) {
            resolve(false)
        }
    })
}

export const getChapterTranslationsStats = async () => {
    if (_cachedChapterTransStats && (Date.now() - _cachedChapterTransStats.timestamp < 60000)) {
        return { count: _cachedChapterTransStats.count, estimatedBytes: _cachedChapterTransStats.estimatedBytes }
    }
    if (typeof indexedDB === 'undefined') return { count: 0, estimatedBytes: 0 }
    const db = await openDB()
    return new Promise((resolve) => {
        try {
            if (!db.objectStoreNames.contains('chapter_translations')) return resolve({ count: 0, estimatedBytes: 0 })
            const tx = db.transaction('chapter_translations', 'readonly')
            const store = tx.objectStore('chapter_translations')
            const req = store.openCursor()
            let count = 0
            let estimatedBytes = 0
            req.onsuccess = (e) => {
                const cursor = e.target.result
                if (cursor) {
                    count++
                    const val = cursor.value
                    if (val) {
                        const textLen = (val.translatedText ? val.translatedText.length : 0) + (val.originalText ? val.originalText.length : 0)
                        const paraEst = Array.isArray(val.paragraphs) ? val.paragraphs.length * 150 : 0
                        estimatedBytes += (textLen * 2) + paraEst + 256
                    }
                    cursor.continue()
                } else {
                    _cachedChapterTransStats = { count, estimatedBytes, timestamp: Date.now() }
                    resolve({ count, estimatedBytes })
                }
            }
            req.onerror = () => resolve({ count: 0, estimatedBytes: 0 })
        } catch (e) {
            resolve({ count: 0, estimatedBytes: 0 })
        }
    })
}

/**
 * R09: Normalize navigation target into typed location object
 * @param {*} target
 * @returns {object|null}
 */
export function normalizeNavigationTarget(target) {
    if (target == null) return null
    if (typeof target === 'number') {
        const pageIndex = Math.max(0, Math.floor(target))
        return {
            type: 'pdf',
            page: pageIndex + 1,
            pageIndex: pageIndex,
            yRatio: 0
        }
    }
    if (typeof target === 'string') {
        if (/^\d+$/.test(target.trim())) {
            const pageNum = Math.max(1, parseInt(target.trim(), 10))
            return {
                type: 'pdf',
                page: pageNum,
                pageIndex: pageNum - 1,
                yRatio: 0
            }
        }
        return {
            type: 'epub',
            cfi: target
        }
    }
    if (typeof target === 'object') {
        const res = { ...target }
        if (res.cfi) {
            res.type = 'epub'
            return res
        }
        if (res.charOffset !== undefined) {
            res.type = res.type || 'txt'
            return res
        }
        if (res.page !== undefined || res.pageIndex !== undefined) {
            res.type = 'pdf'
            if (res.page !== undefined && res.pageIndex === undefined) {
                res.page = Math.max(1, Math.floor(res.page))
                res.pageIndex = res.page - 1
            } else if (res.pageIndex !== undefined && res.page === undefined) {
                res.pageIndex = Math.max(0, Math.floor(res.pageIndex))
                res.page = res.pageIndex + 1
            } else if (res.page !== undefined && res.pageIndex !== undefined) {
                res.page = Math.max(1, Math.floor(res.page))
                res.pageIndex = Math.max(0, Math.floor(res.pageIndex))
            }
            if (res.yRatio !== undefined && typeof res.yRatio === 'number') {
                res.yRatio = Math.max(0, Math.min(1, res.yRatio))
            } else {
                res.yRatio = 0
            }
            return res
        }
        return res
    }
    return null
}

export const createFullBackup = async (options = {}) => {
    const { createFullDataBackup } = await import('./backup-service.js')
    let config = {}
    try { config = JSON.parse(globalThis.localStorage?.getItem('linden_advanced_settings_config') || '{}') } catch {}
    return createFullDataBackup({ ...options, config })
}

const RESTORE_JOURNAL_PREFIX = '__restore_journal_'
const RESTORE_LOCALSTORAGE_JOURNAL_KEY = '__linden_pending_restore_journal'
const _activeRestoreLockReleasers = new Map()

export const acquireRestoreOperationLock = async (operationId) => {
    if (!operationId) return
    if (_activeRestoreLockReleasers.has(operationId)) return
    if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
        const acquired = await new Promise((resolveGranted) => {
            let releaseGlobal = null
            const holdGlobal = new Promise((r) => { releaseGlobal = r })
            navigator.locks.request(
                'linden_restore_database_mutex',
                { mode: 'exclusive' },
                async () => {
                    let releaseOp = null
                    const holdOp = new Promise((r) => { releaseOp = r })
                    navigator.locks.request(
                        `linden_restore_op_${operationId}`,
                        { mode: 'exclusive' },
                        async () => {
                            _activeRestoreLockReleasers.set(operationId, () => {
                                _activeRestoreLockReleasers.delete(operationId)
                                if (releaseOp) releaseOp()
                                if (releaseGlobal) releaseGlobal()
                            })
                            resolveGranted(true)
                            await holdOp
                        }
                    ).catch(() => {
                        if (releaseGlobal) releaseGlobal()
                        resolveGranted(false)
                    })
                    await holdGlobal
                }
            ).catch(() => {
                resolveGranted(false)
            })
        })
        if (!acquired) throw new Error(t('db.error.restoreLockFailed'))
    } else if (typeof window !== 'undefined') {
        throw new Error(t('db.error.restoreNoLockSupport'))
    } else {
        // Non-browser / Node test context: process-isolated
        _activeRestoreLockReleasers.set(operationId, () => {
            _activeRestoreLockReleasers.delete(operationId)
        })
    }
}

export const releaseRestoreOperationLock = async (operationId) => {
    if (!operationId) return
    const releaser = _activeRestoreLockReleasers.get(operationId)
    if (typeof releaser === 'function') {
        _activeRestoreLockReleasers.delete(operationId)
        try { releaser() } catch (_) {}
    }
}


/**
 * Atomic Single-Transaction Restore Plan Executor (Item 2 / Group 1)
 * Enforces tombstones from both deleted_records store and incoming plan inside the
 * single readwrite transaction, and records a per-key before-image/revision journal
 * for selective post-commit rollback and startup crash recovery.
 *
 * @param {object} plan
 * @param {IDBDatabase} [customDb]
 * @returns {Promise<{ success: boolean, stats: object, operationId: string, journal: object }>}
 */
export const applyRestorePlan = async (plan, customDb = null) => {
    if (!plan || typeof plan !== 'object') {
        throw new Error(t('db.error.invalidRestorePlan'))
    }
    const db = customDb || await openDB()
    const targetStores = RESTORE_STORES.filter(s => db.objectStoreNames.contains(s))

    const operationId = plan.operationId || `restore_op_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    if (plan.persistJournal !== false) {
        await acquireRestoreOperationLock(operationId)
    }

    return new Promise((resolve, reject) => {
        let tx = null
        const rejectAndRelease = (err) => {
            releaseRestoreOperationLock(operationId)
            reject(err)
        }
        try {
            tx = db.transaction(targetStores, 'readwrite')

            const stats = {
                books: 0,
                highlights: 0,
                bookmarks: 0,
                sessions: 0,
                translations: 0,
                drawings: 0,
                lists: 0,
                portals: 0,
                settings: 0,
                deletedRecords: 0
            }

            const journalEntries = []
            const journal = {
                operationId,
                createdAt: Date.now(),
                status: 'committed_pending_finalize',
                entries: journalEntries,
                localStorageEntries: Array.isArray(plan.localStorageEntries) ? plan.localStorageEntries : []
            }

            let aborted = false
            const fail = (err) => {
                if (!aborted) {
                    aborted = true
                    try { tx.abort() } catch (_) {}
                    rejectAndRelease(err)
                }
            }

            const isValidIdbKey = (k) => (typeof k === 'string' && k.length > 0) || (typeof k === 'number' && !Number.isNaN(k))
            const abortWithDataError = () => {
                const err = new DOMException("Evaluating the object store's key path yielded a value that is not a valid key.", "DataError")
                fail(err)
                return false
            }

            let pendingAsyncOps = 0
            const flushJournalToSettingsStore = () => {
                if (aborted) return
                if (plan.persistJournal !== false && tx.objectStoreNames.contains('settings')) {
                    const setStore = tx.objectStore('settings')
                    if (setStore && typeof setStore.put === 'function') {
                        try {
                            setStore.put({
                                key: `${RESTORE_JOURNAL_PREFIX}${operationId}`,
                                value: journal,
                                updatedAt: Date.now()
                            })
                        } catch (error) { fail(error) }
                    }
                }
            }

            const beginAsyncOp = () => { pendingAsyncOps++ }
            const endAsyncOp = () => {
                pendingAsyncOps = Math.max(0, pendingAsyncOps - 1)
                if (pendingAsyncOps === 0) {
                    flushJournalToSettingsStore()
                }
            }

            const removeOlderRecord = (store, id, deletedAt, matches = () => true) => {
                if (typeof store.get !== 'function' || typeof store.delete !== 'function') return
                beginAsyncOp()
                const req = store.get(id)
                req.onsuccess = () => {
                    const record = req.result
                    if (!aborted && record && restoreRecordTime(record) <= deletedAt && matches(record)) {
                        journalEntries.push({ store: store.name, key: id, hadBefore: true, beforeImage: record, afterAction: 'delete' })
                        store.delete(id)
                        if (store.name === 'books' && tx.objectStoreNames.contains('book_files')) {
                            removeOlderRecord(tx.objectStore('book_files'), id, deletedAt,
                                file => contentIdentityRelation(file, record) !== 'different')
                        }
                    }
                    endAsyncOp()
                }
                req.onerror = () => {
                    fail(req.error || new Error(`Failed to get from ${store.name}`))
                    endAsyncOp()
                }
            }

            const executeWritesWithTombstones = (existingDeletedInTx, existingBooks = []) => {
                if (aborted) return

                const incomingDeleted = new Map()
                const requestedDeletes = plan.deletedRecordsToPut || plan.deletedRecords
                for (const row of (Array.isArray(requestedDeletes) ? requestedDeletes : [])) {
                    if (!row) continue
                    if (!isValidIdbKey(row.id)) return abortWithDataError()
                    const type = normalizeTombstoneTypeCanonical(row.type || row.recordType)
                    const key = canonicalJson([type, String(row.id)])
                    if (!incomingDeleted.has(key) || (incomingDeleted.get(key).deletedAt || 0) <= (row.deletedAt || 0)) {
                        incomingDeleted.set(key, { ...row, type })
                    }
                }
                const deletedList = [...incomingDeleted.values()]
                const combinedTombstones = [
                    ...(Array.isArray(existingDeletedInTx) ? existingDeletedInTx : []),
                    ...deletedList
                ].filter(Boolean).map(row => ({ ...row, type: normalizeTombstoneTypeCanonical(row.type || row.recordType) }))

                const bookTombstones = combinedTombstones.filter(row => row.type === 'book')
                const bookTombstone = book => bookTombstones.reduce((latest, row) =>
                    matchesRestoreBook(row, book) && (row.deletedAt || 0) > (latest?.deletedAt || 0) ? row : latest, null)
                const allBooks = new Map([...existingBooks, ...(plan.booksToPut || [])].filter(book => book?.id)
                    .map(book => [book.id, book]))
                const survivingBooks = new Set((plan.booksToPut || []).filter(book => {
                    const tombstone = bookTombstone(book)
                    return book?.id && (!tombstone || tombstone.deletedAt < restoreRecordTime(book))
                }).map(book => book.id))
                const getBookIdTombstoneDeletedAt = (bookId, item) => {
                    if (!bookId) return 0
                    const book = identityHashes(item).length ? { ...item, id: bookId } : allBooks.get(bookId)
                    if (book) return bookTombstone(book)?.deletedAt || 0
                    return bookTombstones.reduce((latest, row) => row.id === bookId || row.stableKey === `id:${bookId}`
                        ? Math.max(latest, row.deletedAt || 0) : latest, 0)
                }

                const getItemTombstoneDeletedAt = (type, item) => {
                    if (!item) return 0
                    let maxDel = 0
                    for (const dr of combinedTombstones) {
                        if (dr.type === type && dr.id === item.id) {
                            const delAt = dr.deletedAt || 0
                            if (delAt > maxDel) maxDel = delAt
                        }
                    }
                    if (item.bookId) {
                        const bookDel = getBookIdTombstoneDeletedAt(item.bookId, item)
                        if (bookDel > maxDel) maxDel = bookDel
                    }
                    return maxDel
                }

                const putWithLWW = (store, item, id, statKey, mergeFn = null, tombstoneDeletedAt = 0, matches) => {
                    const inTime = restoreRecordTime(item)
                    if (tombstoneDeletedAt > 0 && tombstoneDeletedAt >= inTime) {
                        removeOlderRecord(store, id, tombstoneDeletedAt, matches)
                        return
                    }

                    if (typeof store.get !== 'function') {
                        journalEntries.push({
                            store: store.name || statKey,
                            key: id,
                            hadBefore: false,
                            beforeImage: null,
                            afterAction: 'put',
                            afterRevision: computeRecordRevision(item)
                        })
                        const putReq = store.put(item)
                        if (putReq && typeof putReq === 'object' && 'onsuccess' in putReq) {
                            putReq.onsuccess = () => {
                                if (!aborted && statKey) stats[statKey] = (stats[statKey] || 0) + 1
                            }
                            putReq.onerror = () => fail(putReq.error || new Error(`Failed to put in ${store.name}`))
                        } else {
                            if (!aborted && statKey) stats[statKey] = (stats[statKey] || 0) + 1
                        }
                        return
                    }

                    beginAsyncOp()
                    const getReq = store.get(id)
                    getReq.onsuccess = () => {
                        if (aborted) {
                            endAsyncOp()
                            return
                        }
                        const existing = getReq.result
                        const exTime = restoreRecordTime(existing)
                        if (existing && exTime > inTime) {
                            // Existing record is newer (e.g. concurrent edit)! Do not overwrite with older backup edit.
                            endAsyncOp()
                            return
                        }
                        const toPut = (existing && mergeFn) ? mergeFn(existing, item) : item
                        journalEntries.push({
                            store: store.name,
                            key: id,
                            hadBefore: existing !== undefined && existing !== null,
                            beforeImage: existing !== undefined && existing !== null ? existing : null,
                            afterAction: 'put',
                            afterRevision: computeRecordRevision(toPut)
                        })
                        const putReq = store.put(toPut)
                        if (putReq && typeof putReq === 'object' && 'onsuccess' in putReq) {
                            putReq.onsuccess = () => {
                                if (!aborted && statKey) stats[statKey] = (stats[statKey] || 0) + 1
                                endAsyncOp()
                            }
                            putReq.onerror = () => {
                                endAsyncOp()
                                fail(putReq.error || new Error(`Failed to put in ${store.name}`))
                            }
                        } else {
                            if (!aborted && statKey) stats[statKey] = (stats[statKey] || 0) + 1
                            endAsyncOp()
                        }
                    }
                    getReq.onerror = () => {
                        endAsyncOp()
                        fail(getReq.error || new Error(`Failed to get from ${store.name}`))
                    }
                }

                const mergeBook = (existing, b) => {
                    let progress = existing.progress
                    const existingProgTime = existing.progress?.updatedAt || 0
                    const incomingProgTime = b.progress?.updatedAt || 0
                    if (incomingProgTime > existingProgTime) {
                        progress = b.progress
                    } else if (existingProgTime === 0 && incomingProgTime === 0) {
                        const exFrac = existing.progress?.fraction || 0
                        const inFrac = b.progress?.fraction || 0
                        progress = inFrac > exFrac ? b.progress : existing.progress
                    }

                    const totalReadingSeconds = Math.max(
                        existing.totalReadingSeconds || 0,
                        b.totalReadingSeconds || 0
                    )

                    const incomingIsNewer = (b.updatedAt || 0) >= (existing.updatedAt || 0)

                    return {
                        ...b,
                        ...existing,
                        title: incomingIsNewer ? (b.title || existing.title) : (existing.title || b.title),
                        author: incomingIsNewer ? (b.author || existing.author) : (existing.author || b.author),
                        progress: progress || existing.progress || b.progress,
                        totalReadingSeconds,
                        updatedAt: Math.max(existing.updatedAt || 0, b.updatedAt || 0),
                        hasLocalFile: existing.hasLocalFile !== undefined ? existing.hasLocalFile : b.hasLocalFile,
                        isCloudOnly: existing.hasLocalFile ? false : (existing.isCloudOnly !== undefined ? existing.isCloudOnly : b.isCloudOnly),
                        nativeSnapshotPath: existing.nativeSnapshotPath || b.nativeSnapshotPath,
                        blobRevision: existing.blobRevision || b.blobRevision,
                        documentHash: existing.documentHash || b.documentHash,
                        coverBlob: existing.coverBlob || b.coverBlob
                    }
                }

                // 1. Books
                if (Array.isArray(plan.booksToPut) && tx.objectStoreNames.contains('books')) {
                    const bookStore = tx.objectStore('books')
                    for (const b of plan.booksToPut) {
                        if (b) {
                            if (!isValidIdbKey(b.id)) return abortWithDataError()
                            const tombstone = bookTombstone(b)
                            putWithLWW(bookStore, b, b.id, 'books', mergeBook, tombstone?.deletedAt,
                                record => matchesRestoreBook(tombstone, record))
                        }
                    }
                }

                // 1b. Book Files
                if (Array.isArray(plan.bookFilesToPut) && tx.objectStoreNames.contains('book_files')) {
                    const fileStore = tx.objectStore('book_files')
                    for (const f of plan.bookFilesToPut) {
                        if (f) {
                            if (!isValidIdbKey(f.id)) return abortWithDataError()
                            const tombDelAt = getBookIdTombstoneDeletedAt(f.id, f)
                            const fTime = f.updatedAt || 0
                            if (tombDelAt > 0 && tombDelAt >= fTime) continue
                            if (typeof fileStore.get === 'function') {
                                beginAsyncOp()
                                const gReq = fileStore.get(f.id)
                                gReq.onsuccess = () => {
                                    if (!aborted) {
                                        const existing = gReq.result
                                        journalEntries.push({
                                            store: 'book_files',
                                            key: f.id,
                                            hadBefore: existing !== undefined && existing !== null,
                                            beforeImage: existing !== undefined && existing !== null ? existing : null,
                                            afterAction: 'put',
                                            afterRevision: computeRecordRevision(f)
                                        })
                                        fileStore.put(f)
                                        stats.bookFiles = (stats.bookFiles || 0) + 1
                                    }
                                    endAsyncOp()
                                }
                                gReq.onerror = () => {
                                    endAsyncOp()
                                    fail(gReq.error)
                                }
                            } else {
                                fileStore.put(f)
                                stats.bookFiles = (stats.bookFiles || 0) + 1
                            }
                        }
                    }
                }

                // 2. Highlights
                if (Array.isArray(plan.highlightsToPut) && tx.objectStoreNames.contains('highlights')) {
                    const hlStore = tx.objectStore('highlights')
                    for (const h of plan.highlightsToPut) {
                        if (h) {
                            if (!isValidIdbKey(h.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('highlight', h)
                            putWithLWW(hlStore, h, h.id, 'highlights', null, tombDelAt)
                        }
                    }
                }

                // 3. Bookmarks
                if (Array.isArray(plan.bookmarksToPut) && tx.objectStoreNames.contains('bookmarks')) {
                    const bmStore = tx.objectStore('bookmarks')
                    for (const bm of plan.bookmarksToPut) {
                        if (bm) {
                            if (!isValidIdbKey(bm.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('bookmark', bm)
                            putWithLWW(bmStore, bm, bm.id, 'bookmarks', null, tombDelAt)
                        }
                    }
                }

                // 4. Reading Sessions
                if (Array.isArray(plan.sessionsToPut) && tx.objectStoreNames.contains('reading_sessions')) {
                    const sessStore = tx.objectStore('reading_sessions')
                    for (const s of plan.sessionsToPut) {
                        if (s) {
                            if (!isValidIdbKey(s.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('reading_session', s)
                            putWithLWW(sessStore, s, s.id, 'sessions', null, tombDelAt)
                        }
                    }
                }

                // 5. Chapter Translations
                if (Array.isArray(plan.translationsToPut) && tx.objectStoreNames.contains('chapter_translations')) {
                    const trStore = tx.objectStore('chapter_translations')
                    for (const ct of plan.translationsToPut) {
                        if (ct) {
                            if (!isValidIdbKey(ct.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('chapter_translation', ct)
                            putWithLWW(trStore, ct, ct.id, 'translations', null, tombDelAt)
                        }
                    }
                }

                // 6. PDF Drawings
                if (Array.isArray(plan.drawingsToPut) && tx.objectStoreNames.contains('pdf_drawings')) {
                    const drawStore = tx.objectStore('pdf_drawings')
                    for (const d of plan.drawingsToPut) {
                        if (d) {
                            if (!isValidIdbKey(d.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('pdf_drawing', d)
                            putWithLWW(drawStore, d, d.id, 'drawings', null, tombDelAt)
                        }
                    }
                }

                // 7. Custom Lists
                if (Array.isArray(plan.listsToPut) && tx.objectStoreNames.contains('custom_lists')) {
                    const listStore = tx.objectStore('custom_lists')
                    for (const l of plan.listsToPut) {
                        if (l) {
                            if (!isValidIdbKey(l.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('custom_list', l)
                            putWithLWW(listStore, l, l.id, 'lists', null, tombDelAt)
                        }
                    }
                }

                // 7b. Portals
                if (Array.isArray(plan.portalsToPut) && tx.objectStoreNames.contains('portals')) {
                    const portalStore = tx.objectStore('portals')
                    for (const p of plan.portalsToPut) {
                        if (p) {
                            if (!isValidIdbKey(p.id)) return abortWithDataError()
                            const tombDelAt = getItemTombstoneDeletedAt('portal', p)
                            putWithLWW(portalStore, p, p.id, 'portals', null, tombDelAt)
                        }
                    }
                }

                // 8. Settings
                if (Array.isArray(plan.settingsToPut) && tx.objectStoreNames.contains('settings')) {
                    const setStore = tx.objectStore('settings')
                    for (const st of plan.settingsToPut) {
                        if (st) {
                            if (!isValidIdbKey(st.key)) return abortWithDataError()
                            if (typeof setStore.get === 'function') {
                                beginAsyncOp()
                                const gReq = setStore.get(st.key)
                                gReq.onsuccess = () => {
                                    if (!aborted) {
                                        const existing = gReq.result
                                        journalEntries.push({
                                            store: 'settings',
                                            key: st.key,
                                            hadBefore: existing !== undefined && existing !== null,
                                            beforeImage: existing !== undefined && existing !== null ? existing : null,
                                            afterAction: 'put',
                                            afterRevision: computeRecordRevision(st)
                                        })
                                        setStore.put(st)
                                        stats.settings++
                                    }
                                    endAsyncOp()
                                }
                                gReq.onerror = () => {
                                    endAsyncOp()
                                    fail(gReq.error)
                                }
                            } else {
                                setStore.put(st)
                                stats.settings++
                            }
                        }
                    }
                }

                // 9. Deleted Records (tombstones)
                if (tx.objectStoreNames.contains('deleted_records')) {
                    const delStore = tx.objectStore('deleted_records')
                    for (const dr of deletedList) {
                        if (dr) {
                            if (!isValidIdbKey(dr.id)) return abortWithDataError()
                            const targetStoreName = Object.hasOwn(RESTORE_TOMBSTONE_STORES, dr.type) ? RESTORE_TOMBSTONE_STORES[dr.type] : null
                            if (targetStoreName && tx.objectStoreNames.contains(targetStoreName)) {
                                const tStore = tx.objectStore(targetStoreName)
                                if (dr.type === 'book') {
                                    const targets = new Set([dr.id, ...existingBooks.filter(b => matchesRestoreBook(dr, b)).map(b => b.id)])
                                    for (const id of targets) {
                                        if (!survivingBooks.has(id)) removeOlderRecord(tStore, id, dr.deletedAt || 0,
                                            record => matchesRestoreBook(dr, record))
                                    }
                                } else {
                                    removeOlderRecord(tStore, dr.id, dr.deletedAt || 0)
                                }
                            }
                            if (typeof delStore.get !== 'function') {
                                const putReq = delStore.put(Array.isArray(delStore.keyPath) ? { ...dr, id: String(dr.id), type: normalizeTombstoneTypeCanonical(dr.type || dr.recordType) } : dr)
                                if (putReq && typeof putReq === 'object' && 'onsuccess' in putReq) {
                                    putReq.onsuccess = () => {
                                        if (!aborted) stats.deletedRecords = (stats.deletedRecords || 0) + 1
                                    }
                                    putReq.onerror = () => fail(putReq.error)
                                } else {
                                    if (!aborted) stats.deletedRecords = (stats.deletedRecords || 0) + 1
                                }
                                continue
                            }
                            beginAsyncOp()
                            const tombTypeNorm = normalizeTombstoneTypeCanonical(dr.type || dr.recordType)
                            const drNorm = { ...dr, id: String(dr.id), type: tombTypeNorm }
                            const tombKey = delStoreKey(delStore, tombTypeNorm, drNorm.id)
                            const getReq = delStore.get(tombKey)
                            getReq.onsuccess = () => {
                                if (aborted) {
                                    endAsyncOp()
                                    return
                                }
                                const existing = getReq.result
                                const exTime = existing?.deletedAt || 0
                                const inTime = drNorm.deletedAt || 0
                                if (existing && exTime > inTime) {
                                    endAsyncOp()
                                    return
                                }
                                journalEntries.push({
                                    store: 'deleted_records',
                                    key: tombKey,
                                    hadBefore: existing !== undefined && existing !== null,
                                    beforeImage: existing !== undefined && existing !== null ? existing : null,
                                    afterAction: 'put',
                                    afterRevision: computeRecordRevision(drNorm)
                                })
                                const putReq = delStore.put(drNorm)
                                if (putReq && typeof putReq === 'object' && 'onsuccess' in putReq) {
                                    putReq.onsuccess = () => {
                                        if (!aborted) stats.deletedRecords = (stats.deletedRecords || 0) + 1
                                        endAsyncOp()
                                    }
                                    putReq.onerror = () => {
                                        endAsyncOp()
                                        fail(putReq.error)
                                    }
                                } else {
                                    if (!aborted) stats.deletedRecords = (stats.deletedRecords || 0) + 1
                                    endAsyncOp()
                                }
                            }
                            getReq.onerror = () => {
                                endAsyncOp()
                                fail(getReq.error)
                            }
                        }
                    }
                }

                if (pendingAsyncOps === 0) {
                    flushJournalToSettingsStore()
                }
            }

            const withBooks = deleted => {
                const books = tx.objectStoreNames.contains('books') ? tx.objectStore('books') : null
                if (typeof books?.getAll !== 'function') return executeWritesWithTombstones(deleted)
                const req = books.getAll()
                req.onsuccess = () => executeWritesWithTombstones(deleted, req.result || [])
                req.onerror = () => fail(req.error)
            }
            if (tx.objectStoreNames.contains('deleted_records')) {
                const delStore = tx.objectStore('deleted_records')
                if (delStore && typeof delStore.getAll === 'function') {
                    const allDelReq = delStore.getAll()
                    allDelReq.onsuccess = () => {
                        if (aborted) return
                        withBooks(allDelReq.result || [])
                    }
                    allDelReq.onerror = () => fail(allDelReq.error || new Error('Failed to read deleted_records in transaction'))
                } else {
                    withBooks([])
                }
            } else {
                withBooks([])
            }

            tx.oncomplete = () => {
                invalidateReadingStatsCache()
                resolve({ success: true, stats, operationId, journal })
            }

            tx.onerror = () => {
                fail(tx.error || new Error(t('db.error.restoreTxFailed')))
            }

            tx.onabort = () => {
                fail(tx.error || new Error(t('db.error.restoreTxAborted')))
            }
        } catch (err) {
            if (tx) {
                try { tx.abort() } catch (_) {}
            }
            rejectAndRelease(err)
        }
    })
}

/**
 * Mark a restore operation journal as committed and clean up durable recovery entries.
 * Never swallows durable cleanup failure, and always releases the cross-window lock in finally.
 */
export const commitRestoreOperation = async (operationId, customDb = null, { retainLock = false } = {}) => {
    if (!operationId) return false
    try {
        const db = customDb || await openDB()
        if (!db || !db.objectStoreNames || !db.objectStoreNames.contains('settings')) return true
        const key = `${RESTORE_JOURNAL_PREFIX}${operationId}`
        if (db.objectStoreNames.contains('sync_entities') && db.objectStoreNames.contains('content_blocks')) {
            const removedSnapshots = await commitRestoreAuthority(db, key, defaultSyncRepo, {
                buildBookCrdtOperations, buildTranslationParagraphOps, prepareLegacySyncOperations
            })
            for (const path of removedSnapshots) void reclaimUnusedBookSnapshot(db, path)
            return true
        }
        await new Promise((resolve, reject) => {
            try {
                const tx = db.transaction(['settings'], 'readwrite')
                const req = tx.objectStore('settings').delete(key)
                if (req && typeof req === 'object') {
                    req.onerror = () => reject(req.error || new Error('Failed to delete restore journal entry'))
                }
                tx.oncomplete = () => resolve(true)
                tx.onerror = () => reject(tx.error || new Error('Failed to commit restore operation journal'))
                tx.onabort = () => reject(tx.error || new Error('Restore operation journal commit aborted'))
            } catch (err) {
                reject(err)
            }
        })
        return true
    } finally {
        try { globalThis.localStorage?.removeItem(RESTORE_LOCALSTORAGE_JOURNAL_KEY) } catch (_) {}
        if (!retainLock) await releaseRestoreOperationLock(operationId)
    }
}

/**
 * Roll back ONLY the records touched by a specific restore operation whose current
 * revision in IndexedDB still matches the restore operation's afterRevision.
 * Never overwrites concurrent/subsequent user edits and never creates tombstones.
 */
export const rollbackRestoreOperation = async (operationId, fallbackJournal = null, customDb = null, { retainLock = false } = {}) => {
    try {
        const db = customDb || await openDB()
        const targetStores = RESTORE_STORES.filter(s => db.objectStoreNames?.contains(s))

        let journal = fallbackJournal
        if (!journal && operationId && targetStores.includes('settings')) {
            journal = await new Promise((resolve) => {
                try {
                    const rtx = db.transaction(['settings'], 'readonly')
                    const req = rtx.objectStore('settings').get(`${RESTORE_JOURNAL_PREFIX}${operationId}`)
                    req.onsuccess = () => resolve(req.result?.value || null)
                    req.onerror = () => resolve(null)
                } catch (_) {
                    resolve(null)
                }
            })
        }

        if (!journal || !Array.isArray(journal.entries)) {
            return { rolledBack: 0, skippedConcurrent: 0 }
        }

        let rolledBack = 0
        let skippedConcurrent = 0

        if (targetStores.length > 0) {
            await new Promise((resolve, reject) => {
                try {
                    const tx = db.transaction(targetStores, 'readwrite')
                    for (const entry of coalesceRestoreEntries(journal.entries)) {
                        if (!entry || !entry.store || !tx.objectStoreNames.contains(entry.store)) continue
                        const st = tx.objectStore(entry.store)
                        if (typeof st.get !== 'function') continue
                        const getReq = st.get(entry.key)
                        getReq.onsuccess = () => {
                            const current = getReq.result
                            if (entry.afterAction === 'put') {
                                if (current === undefined || current === null) {
                                    skippedConcurrent++
                                    return
                                }
                                const currentRev = computeRecordRevision(current)
                                if (entry.afterRevision && currentRev !== entry.afterRevision) {
                                    // Record was modified after the restore committed; preserve the newer user edit!
                                    skippedConcurrent++
                                    return
                                }
                                if (entry.hadBefore && entry.beforeImage !== null && entry.beforeImage !== undefined) {
                                    st.put(entry.beforeImage)
                                    rolledBack++
                                } else {
                                    st.delete(entry.key)
                                    rolledBack++
                                }
                            } else if (entry.afterAction === 'delete') {
                                if ((current === undefined || current === null) && entry.hadBefore && entry.beforeImage) {
                                    st.put(entry.beforeImage)
                                    rolledBack++
                                }
                            }
                        }
                    }
                    if (operationId && tx.objectStoreNames.contains('settings')) {
                        try {
                            tx.objectStore('settings').delete(`${RESTORE_JOURNAL_PREFIX}${operationId}`)
                        } catch (_) {}
                    }
                    tx.oncomplete = () => {
                        invalidateReadingStatsCache()
                        resolve()
                    }
                    tx.onerror = () => reject(tx.error || new Error('rollbackRestoreOperation failed'))
                    tx.onabort = () => reject(tx.error || new Error('rollbackRestoreOperation aborted'))
                } catch (e) {
                    reject(e)
                }
            })
        }

        if (Array.isArray(journal.localStorageEntries) && typeof localStorage !== 'undefined') {
            for (const lsEntry of journal.localStorageEntries) {
                if (!lsEntry || !lsEntry.key) continue
                try {
                    const currentVal = localStorage.getItem(lsEntry.key)
                    if (lsEntry.afterValue !== undefined && currentVal !== lsEntry.afterValue) {
                        // Key was modified after this restore operation applied; preserve newer settings!
                        skippedConcurrent++
                        continue
                    }
                    if (lsEntry.hadBefore && lsEntry.beforeValue !== null && lsEntry.beforeValue !== undefined) {
                        localStorage.setItem(lsEntry.key, lsEntry.beforeValue)
                        rolledBack++
                    } else {
                        localStorage.removeItem(lsEntry.key)
                        rolledBack++
                    }
                } catch (_) {}
            }
            try {
                localStorage.removeItem(RESTORE_LOCALSTORAGE_JOURNAL_KEY)
            } catch (_) {}
        }

        return { rolledBack, skippedConcurrent }
    } finally {
        if (!retainLock) await releaseRestoreOperationLock(operationId)
    }
}

/**
 * Startup takeover barrier: inspects any unfinished restore journals in IndexedDB / localStorage
 * and cleanly rolls them back before bookshelf or sync runs, ONLY if the exclusive lock for
 * that operationId is not currently held by an alive window.
 */
export const recoverPendingRestoreOperations = async (customDb = null) => {
    const db = customDb || await openDB()
    const readPending = async () => {
        const pending = []
        if (db.objectStoreNames?.contains('settings')) {
            const items = await new Promise((resolve, reject) => {
                try {
                    const tx = db.transaction(['settings'], 'readonly')
                    const req = tx.objectStore('settings').getAll()
                    req.onsuccess = () => resolve(req.result || [])
                    req.onerror = () => reject(req.error || new Error(t('db.error.restoreJournalRead')))
                } catch (err) { reject(err) }
            })
            for (const item of items) if (item && typeof item.key === 'string' && item.key.startsWith(RESTORE_JOURNAL_PREFIX) && item.value) pending.push(item.value)
        }
        if (pending.length === 0 && typeof localStorage !== 'undefined') {
            const raw = localStorage.getItem(RESTORE_LOCALSTORAGE_JOURNAL_KEY)
            if (raw) {
                let parsed
                try { parsed = JSON.parse(raw) } catch (_) { throw new Error(t('db.error.restoreJournalCorrupt')) }
                if (parsed?.operationId) pending.push(parsed)
            }
        }
        return pending
    }
    if (typeof navigator === 'undefined' || !navigator.locks?.request) {
        if ((await readPending()).length) throw new Error(t('db.error.restoreJournalNoLock'))
        return 0
    }
    return await navigator.locks.request('linden_restore_database_mutex', { mode: 'exclusive', ifAvailable: true }, async globalLock => {
        if (!globalLock) return 0
        const pending = await readPending()
        let count = 0
        for (const journal of pending) {
            if (!journal?.operationId || _activeRestoreLockReleasers.has(journal.operationId)) continue
            const recovered = await navigator.locks.request(`linden_restore_op_${journal.operationId}`, { mode: 'exclusive', ifAvailable: true }, async lock => {
                if (!lock) return false
                await rollbackRestoreOperation(journal.operationId, journal, db)
                return true
            })
            if (recovered) count++
        }
        return count
    })
}

// Persistent Bidirectional Reader Portals (v12)
export const savePortal = async (portal) => {
    if (!portal || !portal.id) return null
    const db = await openDB()
    if (!db.objectStoreNames?.contains('portals')) return null
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = withSyncStores(db, hasDeleted ? ['portals', 'deleted_records'] : ['portals'])
        const tx = db.transaction(storeNames, 'readwrite')
        const record = { ...portal, updatedAt: portal.updatedAt || Date.now() }
        tx.objectStore('portals').put(record)
        if (hasDeleted) {
            const delStore = tx.objectStore('deleted_records')
            delStore.delete(delStoreKey(delStore, 'portal', portal.id))
        }
        defaultSyncRepo.enqueueMutationInTx(tx, [{
            entityKey: makePortalKey(record.id),
            patch: { presence: ['put', true], endpoints: ['put', record] }
        }])
        tx.oncomplete = () => resolve(record.id)
        tx.onerror = () => reject(tx.error || new Error('Failed to save portal'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving portal'))
    })
}

export const savePortalsBatch = async (portals = []) => {
    const valid = (portals || []).filter(p => p && p.id)
    if (valid.length === 0) return 0
    const db = await openDB()
    if (!db.objectStoreNames?.contains('portals')) return 0
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = withSyncStores(db, hasDeleted ? ['portals', 'deleted_records'] : ['portals'])
        const tx = db.transaction(storeNames, 'readwrite')
        const store = tx.objectStore('portals')
        const delStore = hasDeleted ? tx.objectStore('deleted_records') : null
        const ops = []
        for (const portal of valid) {
            store.put(portal)
            if (delStore) delStore.delete(delStoreKey(delStore, 'portal', portal.id))
            ops.push({ entityKey: makePortalKey(portal.id), patch: { presence: ['put', true], endpoints: ['put', portal] } })
        }
        defaultSyncRepo.enqueueMutationInTx(tx, ops)
        tx.oncomplete = () => resolve(valid.length)
        tx.onerror = () => reject(tx.error || new Error('Failed to save portals batch'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted saving portals batch'))
    })
}

export const getPortalsByBook = async (bookId) => {
    if (!bookId) return []
    const db = await openDB()
    if (!db.objectStoreNames?.contains('portals')) return []
    return new Promise((resolve, reject) => {
        const tx = db.transaction('portals', 'readonly')
        const req = tx.objectStore('portals').getAll()
        req.onsuccess = () => {
            const targetId = String(bookId)
            const list = (req.result || []).filter(p =>
                p && (String(p.sourceBookId) === targetId || String(p.targetBookId) === targetId)
            )
            list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
            resolve(list)
        }
        req.onerror = () => reject(req.error || new Error('Failed to get portals for book'))
    })
}

export const getAllPortals = async () => {
    const db = await openDB()
    if (!db.objectStoreNames?.contains('portals')) return []
    return new Promise((resolve, reject) => {
        const tx = db.transaction('portals', 'readonly')
        const req = tx.objectStore('portals').getAll()
        req.onsuccess = () => resolve(req.result || [])
        req.onerror = () => reject(req.error || new Error('Failed to get all portals'))
    })
}

export const deletePortal = async (id, recordTombstone = true, tombstoneTime = Date.now()) => {
    if (!id) return false
    const db = await openDB()
    if (!db.objectStoreNames?.contains('portals')) return false
    return new Promise((resolve, reject) => {
        const hasDeleted = db.objectStoreNames.contains('deleted_records')
        const storeNames = withSyncStores(db, hasDeleted ? ['portals', 'deleted_records'] : ['portals'])
        const tx = db.transaction(storeNames, 'readwrite')
        tx.objectStore('portals').delete(id)
        if (recordTombstone && hasDeleted) {
            putTombstoneRecord(tx.objectStore('deleted_records'), { id, type: 'portal', deletedAt: tombstoneTime })
        }
        defaultSyncRepo.enqueueMutationInTx(tx, [{
            entityKey: makePortalKey(id),
            patch: { presence: ['remove', null], endpoints: ['remove', null] }
        }])
        tx.oncomplete = () => resolve(true)
        tx.onerror = () => reject(tx.error || new Error('Failed to delete portal'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted deleting portal'))
    })
}

// Re-associate orphaned highlights, bookmarks, PDF ink drawings, portals, hash aliases, and progress
// from an older book record (sourceBookId) onto the active book record (targetBookId).
export const relinkBookAnnotations = async (targetBookId, sourceBookId, options = {}) => {
    const tgtId = String(targetBookId || '')
    const srcId = String(sourceBookId || '')
    if (!tgtId || !srcId || tgtId === srcId) {
        return {
            targetBookId: tgtId,
            sourceBookId: srcId,
            migratedHighlights: 0,
            migratedBookmarks: 0,
            migratedDrawings: 0,
            migratedPortals: 0,
            adoptedProgress: false,
            mergedAliases: 0
        }
    }

    const db = await openDB()
    const recovery = await getSyncOrphanRecovery()
    const orphanDrawings = await Promise.all(recovery.pdfDrawings.filter(row => row.bookId === srcId && !row.cleared)
        .map(async row => ({ ...row, prepared: await prepareDrawingStrokes(row.strokes) })))
    const candidateStores = ['books', 'highlights', 'bookmarks', 'pdf_drawings', 'portals', 'content_blocks']
        .filter(name => db.objectStoreNames.contains(name))

    return new Promise((resolve, reject) => {
        const tx = db.transaction(withSyncStores(db, candidateStores), 'readwrite')
        const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
        const stats = {
            targetBookId: tgtId,
            sourceBookId: srcId,
            migratedHighlights: 0,
            migratedBookmarks: 0,
            migratedDrawings: 0,
            migratedPortals: 0,
            adoptedProgress: false,
            mergedAliases: 0
        }

        const booksStore = tx.objectStore('books')
        const tgtBookReq = booksStore.get(tgtId)
        const srcBookReq = booksStore.get(srcId)

        let targetBook = null
        let sourceBook = null
        let booksLoaded = 0

        const runMigrations = () => {
            if (!targetBook) {
                return
            }

            if (sourceBook) {
                const aliasSet = new Set([
                    ...(Array.isArray(targetBook.documentHashAliases) ? targetBook.documentHashAliases : []),
                    ...(Array.isArray(sourceBook.documentHashAliases) ? sourceBook.documentHashAliases : []),
                    ...(sourceBook.documentHash ? [sourceBook.documentHash] : [])
                ].filter(Boolean))
                if (targetBook.documentHash) aliasSet.delete(targetBook.documentHash)
                const mergedAliases = Array.from(aliasSet)
                const prevAliases = Array.isArray(targetBook.documentHashAliases) ? targetBook.documentHashAliases : []
                stats.mergedAliases = Math.max(0, mergedAliases.length - prevAliases.length)
                targetBook.documentHashAliases = mergedAliases

                const tgtPct = Number(targetBook.progress?.percentage || targetBook.progress?.fraction * 100 || 0)
                const srcPct = Number(sourceBook.progress?.percentage || sourceBook.progress?.fraction * 100 || 0)
                if (options?.adoptProgress !== false && sourceBook.progress && (!targetBook.progress || tgtPct < srcPct)) {
                    targetBook.progress = { ...sourceBook.progress, updatedAt: Math.max(nowMs, sourceBook.progress.updatedAt || 0) }
                    if ((!targetBook.lastReadAt || (sourceBook.lastReadAt || 0) > targetBook.lastReadAt)) {
                        targetBook.lastReadAt = sourceBook.lastReadAt || nowMs
                    }
                    stats.adoptedProgress = true
                }
                if (!targetBook.textFingerprint && sourceBook.textFingerprint) {
                    targetBook.textFingerprint = sourceBook.textFingerprint
                }
                targetBook.updatedAt = Math.max(nowMs, targetBook.updatedAt || 0)
                booksStore.put(targetBook)
                if (!targetBook.isRecentOnly) {
                    defaultSyncRepo.enqueueMutationInTx(tx, buildBookCrdtOperations(tgtId, { title: targetBook.title, ...targetBook }, targetBook))
                }
            }

            if (db.objectStoreNames.contains('highlights')) {
                const hlStore = tx.objectStore('highlights')
                const req = hlStore.indexNames.contains('bookId') ? hlStore.index('bookId').getAll(srcId) : hlStore.getAll()
                req.onsuccess = () => {
                    const rows = new Map((req.result || []).map(row => [row.id, row]))
                    for (const row of recovery.highlights) if (row.bookId === srcId && !rows.has(row.id)) rows.set(row.id, row)
                    for (const hl of rows.values()) {
                        if (!hl || String(hl.bookId) !== srcId) continue
                        const linked = { ...hl, bookId: tgtId, updatedAt: Math.max(nowMs, hl.updatedAt || 0) }
                        delete linked._entityKey
                        hlStore.put(linked)
                        const [create] = buildHighlightCrdtOps(linked)
                        defaultSyncRepo.enqueueMutationInTx(tx, [{
                            entityKey: create.entityKey,
                            patch: (state, existing) => ({
                                patch: existing ? { presence: create.patch.presence, bookRef: create.patch.bookRef } : create.patch
                            })
                        }])
                        stats.migratedHighlights++
                    }
                }
            }

            if (db.objectStoreNames.contains('bookmarks')) {
                const bmStore = tx.objectStore('bookmarks')
                const req = bmStore.indexNames.contains('bookId') ? bmStore.index('bookId').getAll(srcId) : bmStore.getAll()
                req.onsuccess = () => {
                    const rows = new Map((req.result || []).map(row => [row.id, row]))
                    for (const row of recovery.bookmarks) if (row.bookId === srcId && !rows.has(row.id)) rows.set(row.id, row)
                    for (const bm of rows.values()) {
                        if (!bm || String(bm.bookId) !== srcId) continue
                        const linked = { ...bm, bookId: tgtId, updatedAt: Math.max(nowMs, bm.updatedAt || 0) }
                        delete linked._entityKey
                        bmStore.put(linked)
                        defaultSyncRepo.enqueueMutationInTx(tx, [{
                            entityKey: makeBookmarkKey(linked.id),
                            patch: { presence: ['put', true], anchor: ['put', linked],
                                bookRef: ['put', { bookGen: tgtId, blobRevision: linked.blobRevision || null,
                                    revisionOrigin: linked.revisionOrigin || null, documentHash: linked.documentHash || null }] }
                        }])
                        stats.migratedBookmarks++
                    }
                }
            }

            if (db.objectStoreNames.contains('pdf_drawings')) {
                const drawStore = tx.objectStore('pdf_drawings')
                const existingPages = new Set()
                const loadDrawings = () => {
                    const srcReq = drawStore.indexNames.contains('bookId') ? drawStore.index('bookId').getAll(srcId) : drawStore.getAll()
                    srcReq.onsuccess = () => {
                        const rows = new Map((srcReq.result || []).map(row => [row.pageIndex, row]))
                        for (const row of orphanDrawings) if (!rows.has(row.pageIndex)) rows.set(row.pageIndex, row)
                        for (const dr of rows.values()) {
                            if (!dr || String(dr.bookId) !== srcId) continue
                            if (!options?.overwriteDrawings && existingPages.has(dr.pageIndex)) continue
                            const version = targetBook.blobRevision || dr.blobRevision || dr.versionKey || 'default'
                            const versionMeta = { blobRevision: version === 'default' ? null : version,
                                revisionOrigin: targetBook.revisionOrigin || null, documentHash: targetBook.documentHash || null }
                            const { prepared, ...original } = dr
                            const synced = prepared?.strokes || dr.syncStrokes || dr.strokes
                            if (prepared && candidateStores.includes('content_blocks')) {
                                for (const block of prepared.blocks) tx.objectStore('content_blocks').put(block)
                            }
                            drawStore.put({
                                ...original,
                                id: buildPdfDrawingKey(tgtId, dr.pageIndex, versionMeta),
                                bookId: tgtId,
                                ...versionMeta,
                                syncStrokes: synced,
                                updatedAt: Math.max(nowMs, dr.updatedAt || 0)
                            })
                            defaultSyncRepo.enqueueMutationInTx(tx, [{
                                entityKey: makePdfDrawingKey(tgtId, resolvePdfDrawingVersionKey(versionMeta), dr.pageIndex),
                                patch: { branch: ['put', { strokes: synced || [], cleared: false }] }
                            }])
                            stats.migratedDrawings++
                        }
                    }
                }
                if (drawStore.indexNames.contains('bookId')) {
                    const tgtDrawReq = drawStore.index('bookId').getAll(tgtId)
                    tgtDrawReq.onsuccess = () => {
                        for (const d of (tgtDrawReq.result || [])) {
                            if (d && Array.isArray(d.strokes) && d.strokes.length > 0) {
                                existingPages.add(d.pageIndex)
                            }
                        }
                        loadDrawings()
                    }
                } else {
                    loadDrawings()
                }
            }

            if (db.objectStoreNames.contains('portals')) {
                const portalStore = tx.objectStore('portals')
                const pReq = portalStore.getAll()
                pReq.onsuccess = () => {
                    for (const p of (pReq.result || [])) {
                        if (!p) continue
                        const matchSrc = String(p.sourceBookId) === srcId
                        const matchTgt = String(p.targetBookId) === srcId
                        if (!matchSrc && !matchTgt) continue
                        portalStore.put({
                            ...p,
                            sourceBookId: matchSrc ? tgtId : p.sourceBookId,
                            targetBookId: matchTgt ? tgtId : p.targetBookId,
                            updatedAt: Math.max(nowMs, p.updatedAt || 0)
                        })
                        stats.migratedPortals++
                    }
                }
            }
        }

        const onBookLoaded = () => {
            booksLoaded++
            if (booksLoaded === 2) runMigrations()
        }
        tgtBookReq.onsuccess = () => { targetBook = tgtBookReq.result || null; onBookLoaded() }
        srcBookReq.onsuccess = () => { sourceBook = srcBookReq.result || null; onBookLoaded() }

        tx.oncomplete = () => {
            invalidateReadingStatsCache()
            resolve(stats)
        }
        tx.onerror = () => reject(tx.error || new Error('Failed to relink book annotations'))
        tx.onabort = () => reject(tx.error || new Error('Transaction aborted relinking book annotations'))
    })
}

// ==========================================================
// EP-SCK+ Sync v3 Façade Helpers (Editor Tokens, Progress Tokens,
// Transactional Ink Append, and Derived Store Projection)
// ==========================================================

const idbReqAsync = (req) => new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error || new Error('IDB request failed'))
})

export const getSyncRepository = () => defaultSyncRepo

export const createSyncRepository = (options = {}) =>
    new SyncRepository({ openDbFn: () => openDB(), ...options })

export const openBookEditorToken = async (bookId, fields = null) => {
    if (!bookId) return null
    try {
        return await defaultSyncRepo.openEditor(makeBookKey(bookId), fields)
    } catch (_) {
        return null
    }
}

export const commitBookEditorToken = async (token, patch, options = {}) => {
    if (!token) throw new Error('Book editor token required')
    const parsed = parseEntityKey(token.entityKey)
    const extraStores = ['books']
    return await defaultSyncRepo.commitEditor(token, patch, {
        ...options,
        extraStores,
        projectionWriter: async (tx, results) => {
            if (!tx.objectStoreNames.contains('books') || !results?.length) return
            const store = tx.objectStore('books')
            const existing = await idbReqAsync(store.get(parsed.generationId))
            if (!existing) return
            const updated = { ...existing, updatedAt: Date.now() }
            const patchObj = patch instanceof Map ? Object.fromEntries(patch) : (patch || {})
            for (const [k, spec] of Object.entries(patchObj)) {
                if (Array.isArray(spec) && spec[0] === 'put') {
                    updated[k] = spec[1]
                }
            }
            store.put(updated)
        }
    })
}

export const openHighlightEditorToken = async (highlightId, fields = null) => {
    if (!highlightId) return null
    try {
        if (await isHighlightForRecentOnlyBook(await openDB(), highlightId)) return null
        const token = await defaultSyncRepo.openEditor(makeHighlightKey(highlightId), fields)
        const candidates = token?.baselineValues.note
        if (!candidates?.length) return token
        const refs = candidates.map(candidate => noteBlockReference(candidate.value)).filter(Boolean)
        if (!refs.length) return token
        const blocks = await defaultSyncRepo.getContentBlocks(refs.map(ref => ref.digest))
        token.baselineValues.note = candidates
            .map(candidate => ({ ...candidate, value: readNoteContent(candidate.value, blocks) }))
            .filter(candidate => candidate.value !== null)
        token.observedDotsByField.note = token.baselineValues.note.map(candidate => [candidate.actor, candidate.seq])
        return token
    } catch (error) {
        console.warn('[Sync] Could not open highlight editor', error)
        return null
    }
}

export const commitHighlightEditorToken = async (token, patch, options = {}) => {
    if (!token) throw new Error('Highlight editor token required')
    const parsed = parseEntityKey(token.entityKey)
    const specs = patch instanceof Map ? Object.fromEntries(patch) : { ...patch }
    const note = specs.note?.[0] === 'put' && typeof specs.note[1] === 'string' ? await prepareNoteContent(specs.note[1]) : null
    if (note) specs.note = ['put', note.value]
    return await defaultSyncRepo.commitEditor(token, specs, {
        ...options,
        extraStores: ['highlights', 'content_blocks'],
        projectionWriter: async (tx, results) => {
            if (!tx.objectStoreNames.contains('highlights') || !results?.length) return
            const store = tx.objectStore('highlights')
            const existing = await idbReqAsync(store.get(parsed.generationId))
            if (note?.block) tx.objectStore('content_blocks').put(note.block)
            if (!existing) return
            const recordPatch = options.recordPatch || {}
            store.put({
                ...existing,
                ...recordPatch,
                updatedAt: recordPatch.updatedAt || Date.now()
            })
        }
    })
}

export const beginReadingProgressToken = async (bookId, versionMeta = {}, mode = 'read') => {
    if (!bookId) return null
    try {
        const docHash = versionMeta?.documentHash || null
        const contentVersion = docHash
            ? ('dh:' + docHash)
            : (versionMeta?.blobRevision || versionMeta?.contentVersion || 'default')
        return await defaultSyncRepo.beginReading(bookId, contentVersion, mode)
    } catch (_) {
        return null
    }
}

export const acceptRemoteProgressToken = async (sessionOrToken, remotePositionEntry) => {
    return await defaultSyncRepo.acceptRemoteProgress(sessionOrToken, remotePositionEntry)
}

export const appendPdfDrawingStroke = async (bookId, pageIndex, stroke, versionMeta = {}, observation = null) => {
    return appendPdfDrawingStrokes(bookId, pageIndex, stroke ? [stroke] : [], versionMeta, observation)
}

export const appendPdfDrawingStrokes = async (bookId, pageIndex, strokes, versionMeta = {}, observation = null) => {
    if (!bookId || pageIndex == null || !strokes.length) return { saved: false, strokes: [] }
    return commitPdfInk(bookId, pageIndex, strokes, versionMeta || {}, { observation })
}

export async function observePdfPageDrawing(bookId, pageIndex, versionMeta = {}) {
    const db = await openDB()
    const canonicalVer = resolvePdfDrawingVersionKey(versionMeta)
    const pageKey = canonicalJson(makePdfDrawingKey(bookId, canonicalVer, pageIndex))
    const legacyKey = versionMeta?.documentHash && versionMeta?.blobRevision
        ? canonicalJson(makePdfDrawingKey(bookId, versionMeta.blobRevision, pageIndex))
        : null
    const stores = ['pdf_drawings', 'sync_entities', 'sync_meta'].filter(name => db.objectStoreNames.contains(name))
    const tx = db.transaction(stores, 'readonly')
    const [record, entity, legacyEntity, core] = await Promise.all([
        readPdfDrawing(tx, bookId, pageIndex, versionMeta),
        stores.includes('sync_entities') && idbReqAsync(tx.objectStore('sync_entities').get(pageKey)),
        legacyKey && stores.includes('sync_entities') ? idbReqAsync(tx.objectStore('sync_entities').get(legacyKey)) : Promise.resolve(null),
        stores.includes('sync_meta') && idbReqAsync(tx.objectStore('sync_meta').get('core_meta'))
    ])
    const activeEntity = entity?.P?.length ? entity : legacyEntity
    const identity = { entityKey: pageKey, libraryId: core?.libraryId || 'linden', epoch: core?.epoch || 1 }
    const saved = record?.inkObservation
    if (saved?.entityKey === pageKey && saved.libraryId === identity.libraryId && saved.epoch === identity.epoch) {
        return { record, observation: saved }
    }
    const syncStrokes = record?.syncStrokes || record?.strokes || []
    const legacy = record?.bookId === bookId || !record ? fieldValues(activeEntity?.P && (activeEntity.epoch ?? 1) === identity.epoch
        ? activeEntity : { V: [], P: [] }, 'branch').filter(branch => !isInkBranch(branch.value)) : []
    const projection = projectPdfDrawingBranches(legacy)
    // A v13 projection has no token. Verify the on-screen value before
    // adopting legacy dots. Newer or off-screen branches remain unobserved.
    const matches = canonicalJson(syncStrokes) === canonicalJson(projection.strokes)
    return { record, observation: { ...identity, sourceDrawingId: record?.bookId === bookId ? record.id : null,
        observedDotsByField: { branch: matches ? projection.observed : [] }, syncStrokes } }
}

async function migrateVisibleInk(pageKey, strokes, basis) {
    const occurrences = new Map()
    const encoder = new TextEncoder()
    const firstDot = basis.observedDotsByField.branch[0] || ['legacy-local', 0]
    return await Promise.all(strokes.filter(stroke => stroke?.points).map(async (stroke, index) => {
        const identity = stroke.id ? ['stroke', stroke.id] : ['branch', firstDot, index]
        const seed = canonicalJson([pageKey, 'legacy-ink', identity])
        const seq = (occurrences.get(seed) || 0) + 1
        occurrences.set(seed, seq)
        const writer = (await sha256Hex(encoder.encode(seed))).slice(0, 32)
        return makeInkEvent(pageKey, [writer, seq], stroke)
    }))
}

async function projectInkStateInTx(tx, pageKey, state) {
    const states = new Map([[pageKey, state]])
    const needed = needInkEvents(states).get(pageKey) || []
    const events = await readInkEvents(tx.objectStore('sync_events'), needed)
    const refs = collectAssetReferences(states, { I: events })
    const blocks = new Map()
    const content = tx.objectStore('content_blocks')
    for (const { digest } of refs) {
        const block = await idbReqAsync(content.get(digest))
        if (block) blocks.set(digest, block)
    }
    return projectPdfDrawingBranches(fieldValues(state, 'branch'), {
        pageKey, events, resolveStroke: stroke => hydrateInkStroke(stroke, blocks)
    })
}

async function commitPdfInk(bookId, pageIndex, strokes, versionMeta, options) {
    const { blobRevision = null, revisionOrigin = null, documentHash = null } = versionMeta
    if ((await getBook(bookId).catch(() => null))?.isRecentOnly) {
        return saveLocalRecentPdfDrawing(await openDB(), { bookId, pageIndex, strokes, versionMeta, resolvePdfDrawingVersionKey, runIdbTx })
    }
    const pageKey = canonicalJson(makePdfDrawingKey(bookId, resolvePdfDrawingVersionKey(versionMeta), pageIndex))
    const observation = options.observation || (await observePdfPageDrawing(bookId, pageIndex, versionMeta)).observation
    const existingIds = !options.reset && observation.branch ? [...iterateInkBranch(observation.branch)] : []
    const legacy = await prepareDrawingStrokes(!options.reset && !observation.branch ? observation.syncStrokes : [])
    const prepared = await prepareDrawingStrokes(strokes)
    const events = await migrateVisibleInk(pageKey, legacy.strokes, observation)
    if (options.reset) events.push(defaultSyncRepo.createInkEvent(pageKey, null))
    for (const stroke of prepared.strokes) events.push(defaultSyncRepo.createInkEvent(pageKey, stroke))
    const branch = encodeInkBranch([...existingIds, ...events.map(event => event.eventId)])
    const patch = { branch: ['put', branch] }
    let result
    await defaultSyncRepo.mutate([{ entityKey: pageKey, patch, seenByField: observation.observedDotsByField }], {
        token: observation, inkEvents: events, extraStores: ['pdf_drawings', 'deleted_records', 'content_blocks'],
        projectionWriter: async (tx, [updated], core) => {
            const content = tx.objectStore('content_blocks')
            for (const block of [...prepared.blocks, ...legacy.blocks]) content.put(block)
            let projection = await projectInkStateInTx(tx, pageKey, updated.state)
            if (projection.unresolved) {
                const [[actor, seq]] = updated.newDots
                projection = await projectInkStateInTx(tx, pageKey, { ...updated.state,
                    P: updated.state.P.filter(dot => dot[0] === actor && dot[1] === seq) })
            }
            if (projection.unresolved) throw new Error('PDF drawing events are missing from the local edit')
            const record = pdfInkProjectionRecord({ bookId, pageIndex, blobRevision, revisionOrigin, documentHash }, projection, core, pageKey)
            const drawStore = tx.objectStore('pdf_drawings')
            const delStore = tx.objectStore('deleted_records')
            drawStore.put(record)
            if (projection.cleared) {
                const previousId = observation.sourceDrawingId
                if (previousId && previousId !== record.id) drawStore.delete(previousId)
                if (options.recordTombstone) {
                    for (const id of new Set([record.id, previousId].filter(Boolean))) {
                        putTombstoneRecord(delStore, { id, type: 'pdf_drawing', deletedAt: options.tombstoneTime })
                    }
                }
            } else delStore.delete(delStoreKey(delStore, 'pdf_drawing', record.id))
            result = { saved: true, strokes: record.strokes, observation: record.inkObservation,
                ownObservation: { ...record.inkObservation, branch, observedDotsByField: { branch: updated.newDots } } }
        }
    })
    return result
}

export const V3_PROJECTION_STORES = Object.freeze([
    'books', 'book_files', 'fulltext_index', 'highlights', 'bookmarks', 'custom_lists', 'pdf_drawings', 'chapter_translations',
    'portals', 'reading_sessions', 'deleted_records', 'settings', 'content_blocks', 'sync_events', 'local_book_visibility',
    'sync_cleanup_queue', 'sync_dep_edges', 'sync_dep_dirty', 'sync_orphan_items', 'sync_meta'
])

export const getSyncOrphanRecovery = async () => {
    const recovery = { books: [], highlights: [], bookmarks: [], pdfDrawings: [], recoverable: [] }
    try {
        const database = await openDB()
        if (!database.objectStoreNames.contains('sync_orphan_items')) {
            return { ...recovery, ...await getSetting('syncV3OrphanRecovery', null) }
        }
        const tx = database.transaction(['sync_orphan_items', 'sync_meta'], 'readonly')
        const meta = tx.objectStore('sync_meta')
        const [rows, core] = await Promise.all([
            idbReqAsync(tx.objectStore('sync_orphan_items').getAll()),
            idbReqAsync(meta.get('core_meta'))
        ])
        const scope = core && {
            libraryId: core.libraryId,
            endpointGeneration: core.endpointGeneration,
            bindingRevision: core.bindingRevision || 1,
            epoch: core.epoch
        }
        for (const row of rows) {
            if (row.kind === 'orphan_book' && row.data) recovery.books.push(row.data)
            else if (row.kind === 'orphan_hl' && row.data) recovery.highlights.push(row.data)
            else if (row.kind === 'orphan_bm' && row.data) recovery.bookmarks.push(row.data)
            else if (row.kind === 'orphan_pdf' && row.data) recovery.pdfDrawings.push(row.data)
            else if (core && row.kind?.startsWith('recoverable_') && (row.targetEpoch ?? 1) <= (core.epoch ?? 1)) {
                if (row.libraryId && row.libraryId !== core.libraryId) continue
                if (row.endpointGeneration && row.endpointGeneration !== core.endpointGeneration) continue
                recovery.recoverable.push({ ...row, scope })
            }
        }
        return recovery
    } catch (error) {
        console.warn('[db] getSyncOrphanRecovery direct store read failed:', error?.message || error)
        return { ...recovery, ...await getSetting('syncV3OrphanRecovery', null) }
    }
}

export async function applySyncRecoveryItem(item, options = {}) {
    const database = await openDB()
    const precondition = extractPrecondition({ ...(item?.precondition || {}), ...(options || {}) })
    let shouldDrainCleanup = false
    const outcome = await runIdbTx(database, withSyncStores(database, V3_PROJECTION_STORES), 'readwrite', async tx => {
        const recovery = tx.objectStore('sync_orphan_items')
        const saved = await idbReqAsync(recovery.get(item.id))
        if (!item.scope || !saved || saved.updatedAt !== item.updatedAt || saved.entityKey !== item.entityKey) {
            throw Object.assign(new Error(t('syncEngine.error.conflictOrStorage')), { code: 'PRECONDITION_FAILED' })
        }
        await assertEntityPreconditionInTx(tx, {
            entityKey: saved.entityKey,
            bookId: saved.bookId || null,
            precondition: { ...(precondition || {}), expectedBinding: options?.expectedBinding || item.scope }
        })
        const explicitBookDelete = !saved.live && saved.entityKind === 'book' && Boolean(saved.bookId)
        let projected = false
        await defaultSyncRepo._mutateInTx(tx, [{
            entityKey: saved.entityKey,
            patch: current => ({ patch: buildRecoveryPatch(saved.entityKind, current, saved.state, saved.live) })
        }], {
            expectedScope: item.scope,
            projectionWriter: async (tx, results, core, writerOpts) => {
                if (!results.length && !explicitBookDelete) return
                projected = true
                const retired = explicitBookDelete ? [saved.bookId] : []
                await applyV3ProjectionsInTx(tx, results.length ? results : null, core, {
                    ...writerOpts,
                    updatedKeys: [saved.entityKey],
                    explicitlyRetiredBookIds: retired
                })
            }
        })
        if (explicitBookDelete && !projected) {
            const core = await idbReqAsync(tx.objectStore('sync_meta').get('core_meta'))
            await applyV3ProjectionsInTx(tx, null, core, {
                updatedKeys: [saved.entityKey],
                explicitlyRetiredBookIds: [saved.bookId]
            })
        }
        if (explicitBookDelete) shouldDrainCleanup = true
        recovery.delete(item.id)
        let orphaned = false
        if (saved.live && saved.bookId && saved.entityKind !== 'book' && tx.objectStoreNames.contains('books')) {
            orphaned = (await idbReqAsync(tx.objectStore('books').getKey(saved.bookId))) == null
        }
        return { applied: true, orphaned }
    })
    if (shouldDrainCleanup) {
        await processSnapshotCleanupQueue(database, reclaimUnusedBookSnapshot)
    }
    return outcome
}

export async function dismissSyncRecoveryItem(item, options = {}) {
    const database = await openDB()
    const precondition = extractPrecondition({ ...(item?.precondition || {}), ...(options || {}) })
    await runIdbTx(database, ['sync_orphan_items', 'sync_meta', 'sync_entities', 'books', 'book_files'].filter(s => database.objectStoreNames.contains(s)), 'readwrite', async tx => {
        const core = await idbReqAsync(tx.objectStore('sync_meta').get('core_meta'))
        if (!item?.scope || core?.pendingBinding || !isActiveBinding(core, item.scope)) {
            throw Object.assign(new Error(t('syncEngine.error.conflictOrStorage')), { code: 'PRECONDITION_FAILED' })
        }
        const recovery = tx.objectStore('sync_orphan_items')
        const saved = await idbReqAsync(recovery.get(item.id))
        if (!saved || saved.updatedAt !== item.updatedAt || saved.entityKey !== item.entityKey) {
            throw Object.assign(new Error(t('syncEngine.error.conflictOrStorage')), { code: 'PRECONDITION_FAILED' })
        }
        if (precondition) {
            await assertEntityPreconditionInTx(tx, {
                entityKey: saved.entityKey,
                bookId: saved.bookId || null,
                precondition: { ...precondition, expectedBinding: options?.expectedBinding || item.scope }
            })
        }
        recovery.delete(item.id)
    })
    return { dismissed: true }
}

export async function setSyncPreferenceScope(scope, value) {
    if (typeof indexedDB === 'undefined') return
    await defaultSyncRepo.mutate([{
        entityKey: makeSettingsKey(scope),
        patch: prevState => {
            const patch = buildSettingsPatch(prevState, value)
            return patch ? { patch } : null
        }
    }])
}

export async function syncShelfPreferencesFromStorage(field = 'all') {
    if (typeof indexedDB === 'undefined' || typeof localStorage === 'undefined') return
    if (typeof window !== 'undefined' && window.__lindenApplyingSyncMirror) return
    const readPalette = () => {
        const rawPalette = localStorage.getItem('linden_custom_semantic_palette_v1')
        if (!rawPalette) return null
        try { return JSON.parse(rawPalette) } catch (err) {
            console.warn('[db] Ignoring invalid custom palette in localStorage:', err?.message || err)
            return null
        }
    }
    const incoming = {}
    if (field === 'all' || field === 'userName') incoming.userName = localStorage.getItem('linden_user_name') ?? ''
    if (field === 'all' || field === 'customPalette') incoming.customPalette = readPalette()
    if (Object.keys(incoming).length > 0) {
        await defaultSyncRepo.mutate([{
            entityKey: makeSettingsKey('shelf'),
            patch: prevState => { const patch = buildSettingsPatch(prevState, incoming); return patch ? { patch } : null }
        }])
    }
}

export async function setSyncBookSettings(bookId, value) {
    if (typeof indexedDB === 'undefined') return
    const patch = { data: ['put', sanitizeSettingsForSync(value)] }
    await defaultSyncRepo.mutate([{ entityKey: makeBookSettingsKey(bookId), patch }])
}

export async function setSyncReadingPresets(before, after) {
    if (typeof indexedDB === 'undefined') return
    const oldById = new Map(before.map(preset => [preset.id, JSON.stringify(preset)]))
    const nextIds = new Set(after.map(preset => preset.id))
    const operations = before.filter(preset => !nextIds.has(preset.id)).map(preset => ({
        entityKey: makeReadingPresetKey(preset.id), patch: { presence: ['remove'], data: ['remove'] }
    }))
    for (const preset of after) {
        if (oldById.get(preset.id) === JSON.stringify(preset)) continue
        operations.push({ entityKey: makeReadingPresetKey(preset.id), patch: {
            presence: ['put', true], data: ['put', sanitizeSettingsForSync(preset)]
        } })
    }
    if (operations.length) await defaultSyncRepo.mutate(operations)
}

export const prepareLegacySyncOperations = async (payload = {}, { includeShelf = true } = {}) => {
    const operations = []
    const blocks = new Map()
    const add = (entityKey, patch) => operations.push({ entityKey, patch })
    const live = { presence: ['put', true] }
    const recentBookIds = new Set((payload.booksMeta || []).filter(b => b?.isRecentOnly && b?.id).map(b => String(b.id)))
    for (const book of payload.booksMeta || []) {
        if (book?.isRecentOnly) continue
        const meta = { ...book, title: book.title || book.filename || '' }
        operations.push(...buildBookCrdtOperations(book.id, meta))
        if (book.progress) {
            add(makeProgressKey(book.id, book.progress.blobRevision || book.blobRevision || 'default'), {
                position: ['put', book.progress]
            })
        }
    }
    for (const highlight of payload.highlights || []) {
        if (highlight?.bookId && recentBookIds.has(String(highlight.bookId))) continue
        const note = await prepareNoteContent(highlight.note)
        if (note.block) blocks.set(note.block.digest, note.block)
        operations.push(...buildHighlightCrdtOps(highlight, { noteValue: note.value }))
    }
    for (const bookmark of payload.bookmarks || []) {
        if (bookmark?.bookId && recentBookIds.has(String(bookmark.bookId))) continue
        add(makeBookmarkKey(bookmark.id), {
            ...live,
            bookRef: ['put', { bookGen: bookmark.bookId || '', blobRevision: bookmark.blobRevision || null,
                revisionOrigin: bookmark.revisionOrigin || null, documentHash: bookmark.documentHash || null }],
            anchor: ['put', bookmark]
        })
    }
    for (const list of payload.customLists || []) {
        add(makeCustomListKey(list.id), { ...live, name: ['put', list.name || ''],
            description: ['put', list.description || ''], createdAt: ['put', list.createdAt || 0] })
        for (const [index, bookId] of (list.bookIds || []).entries()) {
            add(makeListMemberKey(list.id, bookId), { ...live, order: ['put', index] })
        }
    }
    for (const portal of payload.portals || []) add(makePortalKey(portal.id), { ...live, endpoints: ['put', portal] })
    for (const session of payload.readingSessions || []) add(makeSessionKey(session.id), { segment: ['put', session] })
    for (const translation of payload.chapterTranslations || []) operations.push(...buildTranslationParagraphOps(translation))
    for (const drawing of payload.pdfDrawings || []) {
        if (drawing?.bookId && recentBookIds.has(String(drawing.bookId))) continue
        const prepared = await prepareDrawingStrokes(drawing.strokes)
        for (const block of prepared.blocks) blocks.set(block.digest, block)
        add(makePdfDrawingKey(drawing.bookId, resolvePdfDrawingVersionKey(drawing), drawing.pageIndex), {
            branch: ['put', { strokes: prepared.strokes, cleared: !prepared.strokes.length }]
        })
    }
    const shelf = {}
    if (includeShelf && typeof payload.userName === 'string' && payload.userName.trim()) shelf.userName = payload.userName
    if (includeShelf && payload.customPalette && typeof payload.customPalette === 'object' && !Array.isArray(payload.customPalette)) {
        shelf.customPalette = payload.customPalette
    }
    for (const [scope, data] of [['global', payload.settings], ['advanced', payload.advancedSettings], ['shelf', shelf]]) {
        if (data && Object.keys(data).length) {
            add(makeSettingsKey(scope), prevState => {
                const patch = buildSettingsPatch(prevState, data)
                return patch ? { patch } : null
            })
        }
    }
    for (const preset of payload.readingPresets || []) {
        add(makeReadingPresetKey(preset.id), { ...live, data: ['put', sanitizeSettingsForSync(preset)] })
    }
    for (const [bookId, data] of Object.entries(payload.bookSettingsOverrides || {})) {
        add(makeBookSettingsKey(bookId), { data: ['put', sanitizeSettingsForSync(data)] })
    }
    const tombstoneBuilders = { book: makeBookKey, highlight: makeHighlightKey, bookmark: makeBookmarkKey,
        portal: makePortalKey, custom_list: makeCustomListKey, reading_session: makeSessionKey }
    for (const tombstone of payload.deletedRecords || []) {
        const build = tombstoneBuilders[normalizeTombstoneTypeCanonical(tombstone.type || tombstone.recordType)]
        if (build && tombstone.id != null) {
            operations.push({ entityKey: build(tombstone.id), tombstone: true, patch: { presence: ['remove'] } })
        }
    }
    const unique = new Map()
    for (const operation of operations) unique.set(canonicalJson(operation.entityKey), operation)
    return { operations: [...unique.values()], blocks: [...blocks.values()] }
}

export const setSyncBookAsset = async (bookId, manifest, blocks = [], expected = null, commitCtx = null) => {
    const existingBook = await getBook(bookId)
    assertBookUploadTarget(existingBook, null, expected)
    const extraStores = ['books', 'content_blocks', ...(commitCtx?.uploadJobId ? ['sync_upload_queue'] : [])]
    const seenByField = Array.isArray(commitCtx?.observedAssetDots) ? { asset: commitCtx.observedAssetDots } : null
    const scopeManifest = core => (manifest && typeof manifest === 'object' && core?.libraryId && !manifest.libraryId)
        ? { ...manifest, libraryId: core.libraryId } : manifest
    const res = await defaultSyncRepo.mutate([{
        entityKey: makeBookKey(bookId),
        ...(seenByField ? { seenByField } : {}),
        patch: (state, existing, core) => {
            assertBookUploadTarget(existingBook, existing ? state : null, expected)
            const patch = { asset: ['put', scopeManifest(core)] }
            if (!existing) Object.assign(patch, { presence: ['put', true], coreMeta: ['put', buildCoreBookMeta(existingBook)] })
            return { patch }
        }
    }], {
        expectedScope: commitCtx?.scope || null,
        extraStores,
        projectionWriter: async (tx, _results, core) => {
            if (commitCtx?.uploadJobId && tx.objectStoreNames.contains('sync_upload_queue')) {
                const qStore = tx.objectStore('sync_upload_queue')
                const curJob = await idbReqAsync(qStore.get(commitCtx.uploadJobId))
                if (!curJob || (curJob.jobVersion ?? null) !== (commitCtx.uploadJobVersion ?? null) ||
                    curJob.libraryId !== core.libraryId || curJob.endpointGeneration !== core.endpointGeneration ||
                    (curJob.epoch != null && curJob.epoch !== core.epoch)) {
                    throw Object.assign(new Error('Upload job was superseded'), { code: 'UPLOAD_SUPERSEDED' })
                }
                qStore.delete(commitCtx.uploadJobId)
            }
            const books = tx.objectStore('books')
            const book = await idbReqAsync(books.get(bookId))
            assertBookUploadTarget(book, null, expected)
            for (const block of blocks || []) tx.objectStore('content_blocks').put(block)
            const nextBook = { ...book, syncAsset: scopeManifest(core) }
            nextBook.availabilityState = classifyBookAvailability(nextBook, { hasLocalFile: Boolean(nextBook.hasLocalFile), libraryId: core?.libraryId || null })
            nextBook.isCloudOnly = nextBook.availabilityState !== 'local'
            books.put(nextBook)
        }
    })
    return { ...res, queueCleared: Boolean(commitCtx?.uploadJobId) }
}
