import { contentIdentityRelation, identityHashes, identityAliases } from './document-identity.js'
import { MAX_AUTO_SYNC_BYTES, ALLOWED_BOOK_FORMATS, sanitizeSyncFormat, sanitizeCloudFileName, isAutoDownloadEligible, isAutoUploadEligible, buildBookSyncMeta } from './book-metadata.js'
export { MAX_AUTO_SYNC_BYTES, ALLOWED_BOOK_FORMATS, sanitizeSyncFormat, sanitizeCloudFileName, isAutoDownloadEligible, isAutoUploadEligible, buildBookSyncMeta } from './book-metadata.js'
import { reconcileBookSyncMeta, mergeDrawingStrokes, mergeSyncData } from './sync-model.js'
export { reconcileBookSyncMeta, mergeDrawingStrokes, mergeSyncData } from './sync-model.js'
import { computeActiveSessionSeconds, getSessionDur, mergeSessionIntervals, calculateIntervalUnionSeconds } from './reading-data.js'
// js/syncEngine.js - Multi-device WebDAV & Nutstore Sync and Conflict Resolution Engine
import * as db from './db.js'
import { SYNC_STORAGE_KEYS, stripSensitiveConfigFields } from './sync-config-contract.js'
import { getLocale, t } from './i18n.js'
import { platformBridge } from './platformBridge.js'
import { SyncV3Engine } from './sync-v3/engine.js'
import { prepareBookAsset, prepareBookAssetToRepo } from './sync-v3/assets.js'
import {
    assertBookUploadTarget, enqueueBookUpload, getBookUploadSummary, matchesActiveScope, processBookUploadQueue
} from './sync-v3/upload-queue.js'
import { createSyncScheduler } from './sync-v3/scheduler.js'
import { sha256Hex } from './sync-v3/codec.js'
import { acquireSyncLock } from './sync-v3/locks.js'
import { isEmptyReplica, stageRemoteLibrary } from './sync-v3/library-import.js'
import { generateCsprngId128 } from './sync-v3/repository.js'
import { clearPendingSettingsMirrorInDb, processSnapshotCleanupQueue, readPendingSettingsMirrorWithScopeInDb } from './sync-v3/local-state.js'
import {
    computeCredentialFingerprint,
    computeEndpointIdentity,
    normalizeProviderType,
} from './sync-v3/endpoint.js'
import {
    activateLibraryBinding,
    createScopeChangedError,
    isActiveBinding,
    openSyncSession
} from './sync-v3/binding.js'

// Persistence and transport for multi-device sync. Pure merge rules live in sync-model.js.
export const exportSyncPayload = async (options = {}) => {
    const allBooks = await db.getAllBooks()
    const allLists = await db.getAllCustomLists()
    const allHighlights = await db.getAllHighlights()
    const allBookmarks = await db.getAllBookmarks()
    const allSessions = await db.getAllReadingSessions()
    const deletedRecords = await db.getAllDeletedRecords()
    const allPdfDrawings = (typeof db.getAllPdfDrawings === 'function') ? (await db.getAllPdfDrawings()) : []
    const allPortals = (typeof db.getAllPortals === 'function') ? (await db.getAllPortals()) : []
    const settings = (await db.getSetting('readerSettings')) || (await db.getSetting('reader_settings')) || {}

    // Enrich reading sessions with bookTitle and bookAuthor if missing from book records
    const bookMapById = new Map(allBooks.map(b => [b.id, b]))
    const enrichedSessions = allSessions.map(s => {
        if (!s) return s
        const b = s.bookId ? bookMapById.get(s.bookId) : null
        return {
            ...s,
            bookTitle: s.bookTitle || b?.customTitle || b?.title || '',
            bookAuthor: s.bookAuthor || b?.customAuthor || b?.author || ''
        }
    })

    const booksMeta = allBooks.map(buildBookSyncMeta)

    // Reading presets
    let readingPresets = []
    try {
        const rawPresets = typeof localStorage !== 'undefined' ? localStorage.getItem(SYNC_STORAGE_KEYS.readingPresets) : null
        if (rawPresets) readingPresets = JSON.parse(rawPresets) || []
    } catch (err) {
        console.warn('[syncEngine] readingPresets export parse failed:', err)
    }

    // Custom semantic palette
    let customPalette = null
    try {
        const rawPalette = typeof localStorage !== 'undefined' ? localStorage.getItem(SYNC_STORAGE_KEYS.customPalette) : null
        if (rawPalette) customPalette = JSON.parse(rawPalette)
    } catch (err) {
        console.warn('[syncEngine] customPalette export parse failed:', err)
    }

    // User name
    let userName = ''
    try {
        userName = (typeof localStorage !== 'undefined' ? (localStorage.getItem(SYNC_STORAGE_KEYS.userName) || '') : '').trim()
    } catch (err) {
        console.warn('[syncEngine] userName export read failed:', err)
    }

    // Single book setting overrides
    const bookSettingsOverrides = {}
    try {
        if (typeof localStorage !== 'undefined') {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i)
                if (k && k.startsWith(SYNC_STORAGE_KEYS.bookSettingsPrefix)) {
                    const bId = k.replace(SYNC_STORAGE_KEYS.bookSettingsPrefix, '')
                    try {
                        bookSettingsOverrides[bId] = JSON.parse(localStorage.getItem(k))
                    } catch (err) {
                        console.warn(`[syncEngine] bookSettings override parse failed (${bId}):`, err)
                    }
                }
            }
        }
    } catch (err) {
        console.warn('[syncEngine] bookSettings overrides scan failed:', err)
    }

    // Safe advanced settings (without sensitive keys)
    let advancedSettings = {}
    try {
        const rawAdv = typeof localStorage !== 'undefined'
            ? (localStorage.getItem(SYNC_STORAGE_KEYS.advancedConfig) || localStorage.getItem(SYNC_STORAGE_KEYS.legacyAdvancedConfig))
            : null
        if (rawAdv) {
            const parsed = JSON.parse(rawAdv)
            if (parsed && typeof parsed === 'object') {
                advancedSettings = stripSensitiveConfigFields(parsed)
            }
        }
    } catch (err) {
        console.warn('[syncEngine] advancedSettings export parse failed:', err)
    }

    let chapterTranslations = []
    const syncChapterTrans = (typeof localStorage !== 'undefined' ? localStorage.getItem('linden_sync_chapter_translations') : 'false') === 'true'
    if ((syncChapterTrans || options.includeAllTranslations) && typeof db.getAllChapterTranslations === 'function') {
        chapterTranslations = await db.getAllChapterTranslations()
    }

    let lastSyncedAt = Number(options?.lastSyncedAt || 0) || 0
    if (!lastSyncedAt && typeof localStorage !== 'undefined') {
        try {
            lastSyncedAt = Number(localStorage.getItem('linden_sync_last_at') || 0) || 0
        } catch (_) {}
    }

    return {
        version: 2,
        clientId: (typeof localStorage !== 'undefined' ? localStorage.getItem('linden_sync_client_id') : '') || `client_${Math.random().toString(36).slice(2, 10)}`,
        deviceName: (typeof navigator !== 'undefined' && navigator.userAgent && navigator.userAgent.includes('Windows')) ? 'Windows PC' : t('syncEngine.defaultDeviceName'),
        updatedAt: Date.now(),
        ...(lastSyncedAt > 0 ? { lastSyncedAt } : {}),
        settings,
        readingPresets,
        customPalette,
        userName,
        bookSettingsOverrides,
        advancedSettings,
        customLists: allLists,
        booksMeta,
        highlights: allHighlights,
        bookmarks: allBookmarks,
        readingSessions: enrichedSessions,
        pdfDrawings: allPdfDrawings,
        portals: allPortals,
        chapterTranslations,
        deletedRecords: deletedRecords || []
    }
}

/**
 * 2. Deterministic LWW Merge Algorithm
 */

/**
 * 3. Apply Merged Payload back into Local IndexedDB
 */
export const applyMergedPayload = async (mergedPayload, customDb = null) => {
    const activeDb = customDb || (typeof globalThis.db !== 'undefined' && globalThis.db ? globalThis.db : db)
    const allLocalBooks = await activeDb.getAllBooks()
    const allDeleted = (typeof activeDb.getAllDeletedRecords === 'function' ? await activeDb.getAllDeletedRecords() : []) || []

    // A. Apply Deletion Tombstones (with protection for re-imported / surviving books)
    const normSyncTombType = t => String(t || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
    const survivingBookIds = new Set((mergedPayload.booksMeta || []).map(b => b.id))
    const survivingHashes = new Set((mergedPayload.booksMeta || []).filter(b => b.documentHash).map(b => b.documentHash))
    const deletedBookIds = []
    const protectedTypedKeys = new Set()
    if (Array.isArray(mergedPayload.deletedRecords)) {
        for (const tomb of mergedPayload.deletedRecords) {
            if (tomb && tomb.id) {
                const delTime = tomb.deletedAt || Date.now()
                if (tomb.type === 'book' || tomb.type === 'books') {
                    // Match candidates: exact id, exact documentHash, or legacy (no hash on either side AND format + size match)
                    const candidateBooks = allLocalBooks.filter(b => {
                        if (b.id === tomb.id) return true
                        if (contentIdentityRelation(tomb, b) === 'same') return true
                        if (!tomb.documentHash && !b.documentHash && tomb.stableKey && b.stableKey === tomb.stableKey) {
                            const cleanTombFmt = sanitizeSyncFormat(tomb.format)
                            const cleanBFmt = sanitizeSyncFormat(b.format)
                            if (cleanTombFmt && cleanBFmt && cleanTombFmt !== cleanBFmt) return false
                            if (tomb.size && b.size && tomb.size !== b.size) return false
                            return true
                        }
                        return false
                    })

                    for (const localBook of candidateBooks) {
                        // Never delete if this local book survived in mergedPayload
                        if (survivingBookIds.has(localBook.id)) continue
                        if (localBook.documentHash && survivingHashes.has(localBook.documentHash)) continue
                        if ((localBook.updatedAt || localBook.addedAt || 0) > delTime) continue

                        await activeDb.deleteBook(localBook.id, false, delTime)
                        deletedBookIds.push(localBook.id)
                    }
                } else if (tomb.type === 'highlight' || tomb.type === 'highlights') {
                    const deleted = await activeDb.deleteHighlight(tomb.id, false, delTime)
                    if (deleted === false) protectedTypedKeys.add(`highlight:${tomb.id}`)
                } else if (tomb.type === 'bookmark' || tomb.type === 'bookmarks') {
                    const deleted = await activeDb.deleteBookmark(tomb.id, false, delTime)
                    if (deleted === false) protectedTypedKeys.add(`bookmark:${tomb.id}`)
                } else if (tomb.type === 'custom_list') {
                    const deleted = await activeDb.deleteCustomList(tomb.id, false, delTime)
                    if (deleted === false) protectedTypedKeys.add(`customlist:${tomb.id}`)
                } else if (tomb.type === 'portal' || tomb.type === 'portals') {
                    if (typeof activeDb.deletePortal === 'function') {
                        const deleted = await activeDb.deletePortal(tomb.id, false, delTime)
                        if (deleted === false) protectedTypedKeys.add(`portal:${tomb.id}`)
                    }
                } else if (tomb.type === 'pdfDrawing' || tomb.type === 'pdf_drawings') {
                    const parts = tomb.id.split('_page_')
                    const localDrawing = parts.length === 2 && typeof activeDb.getPdfPageDrawing === 'function' ? await activeDb.getPdfPageDrawing(parts[0], parseInt(parts[1], 10)) : null
                    if (!localDrawing || delTime >= (localDrawing.updatedAt || 0)) {
                        if (typeof activeDb.clearPdfDrawingById === 'function') await activeDb.clearPdfDrawingById(tomb.id)
                    } else {
                        protectedTypedKeys.add(`pdfdrawing:${tomb.id}`)
                    }
                } else if (tomb.type === 'chapter_translation' || tomb.type === 'chapter_translations' || tomb.type === 'chapterTranslation') {
                    const parts = tomb.id.split('::')
                    if (parts.length === 2) {
                        const localCt = typeof activeDb.getChapterTranslation === 'function' ? await activeDb.getChapterTranslation(parts[0], parts[1]) : null
                        if (localCt && delTime >= (localCt.updatedAt || 0)) {
                            if (typeof activeDb.deleteChapterTranslation === 'function') await activeDb.deleteChapterTranslation(parts[0], parts[1])
                        } else if (localCt) {
                            protectedTypedKeys.add(`chaptertranslation:${tomb.id}`)
                        }
                    }
                }
            }
        }
    }

    if (typeof activeDb.applySyncedTombstonesBatch === 'function' && Array.isArray(mergedPayload.deletedRecords) && mergedPayload.deletedRecords.length > 0) {
        const survivingTypedKeys = new Set(protectedTypedKeys)
        for (const b of mergedPayload.booksMeta || []) if (b?.id) survivingTypedKeys.add(`book:${b.id}`)
        for (const h of mergedPayload.highlights || []) if (h?.id) survivingTypedKeys.add(`highlight:${h.id}`)
        for (const bm of mergedPayload.bookmarks || []) if (bm?.id) survivingTypedKeys.add(`bookmark:${bm.id}`)
        for (const cl of mergedPayload.customLists || []) if (cl?.id) survivingTypedKeys.add(`customlist:${cl.id}`)
        for (const d of mergedPayload.pdfDrawings || []) if (d?.id) survivingTypedKeys.add(`pdfdrawing:${d.id}`)
        for (const ct of mergedPayload.chapterTranslations || []) if (ct?.id) survivingTypedKeys.add(`chaptertranslation:${ct.id}`)
        for (const p of mergedPayload.portals || []) if (p?.id) survivingTypedKeys.add(`portal:${p.id}`)
        for (const rs of mergedPayload.readingSessions || []) if (rs?.id) survivingTypedKeys.add(`readingsession:${rs.id}`)
        await activeDb.applySyncedTombstonesBatch(mergedPayload.deletedRecords, { survivingTypedKeys })
    }

    // B. Apply custom lists
    if (Array.isArray(mergedPayload.customLists)) {
        for (const list of mergedPayload.customLists) {
            if (typeof activeDb.applySyncedCustomList === 'function') {
                await activeDb.applySyncedCustomList(list)
            } else if (typeof activeDb.saveCustomList === 'function') {
                await activeDb.saveCustomList(list)
            }
        }
    }

    // C. Apply books progress, reading times, favorite & lists (with BookId Remapping for multi-device sync)
    const bookIdRemap = new Map()
    const pendingAutoDownloads = []
    if (Array.isArray(mergedPayload.booksMeta)) {
        const localClientId = (typeof localStorage !== 'undefined' ? localStorage.getItem('linden_sync_client_id') : '') || ''
        const incomingClientId = mergedPayload.clientId || ''

        // Pre-build indexes for fast candidate lookup and strict content identity verification
        const localBooksById = new Map()
        const localBooksByHash = new Map()
        const localBooksByWeakKey = new Map()
        for (const b of allLocalBooks || []) {
            if (b.id) localBooksById.set(b.id, b)
            for (const hash of identityHashes(b)) localBooksByHash.set(hash, b)
            const wk = b.stableKey || (b.title && b.size > 0 ? `${b.title}_${b.size}` : null)
            if (wk) {
                if (!localBooksByWeakKey.has(wk)) localBooksByWeakKey.set(wk, [])
                localBooksByWeakKey.get(wk).push(b)
            }
        }

        for (const meta of mergedPayload.booksMeta) {
            if (!meta || !meta.id) continue
            // Re-check tombstones with fresh DB query to avoid race with concurrent local delete
            const tombstone = allDeleted.find(t => {
                if (!t) return false
                const tType = normSyncTombType(t.type || t.recordType)
                if (tType && tType !== 'book' && tType !== 'books') return false
                if (t.id === meta.id) return true
                if (contentIdentityRelation(t, meta) === 'same') return true
                if (!t.documentHash && !meta.documentHash && meta.stableKey && t.stableKey === meta.stableKey) {
                    const cleanTombFmt = sanitizeSyncFormat(t.format)
                    const cleanMetaFmt = sanitizeSyncFormat(meta.format)
                    if (cleanTombFmt && cleanMetaFmt && cleanTombFmt !== cleanMetaFmt) return false
                    if (t.size && meta.size && t.size !== meta.size) return false
                    return true
                }
                return false
            })
            if (tombstone && (tombstone.deletedAt || 0) >= (meta.updatedAt || meta.addedAt || 0)) {
                continue
            }

            // Fresh read directly from DB rather than stale snapshot to avoid clobbering concurrent user edits
            let localBook = (typeof activeDb.getBook === 'function' ? await activeDb.getBook(meta.id) : null) || localBooksById.get(meta.id)
            if (!localBook && meta.documentHash) {
                localBook = localBooksByHash.get(meta.documentHash)
            }
            if (!localBook) {
                const wk = meta.stableKey || (meta.title && meta.size > 0 ? `${meta.title}_${meta.size}` : null)
                const candidates = wk ? (localBooksByWeakKey.get(wk) || []) : []
                for (const cand of candidates) {
                    if (meta.documentHash && cand.documentHash) {
                        if (contentIdentityRelation(meta, cand) === 'same') {
                            localBook = cand
                            break
                        }
                        continue
                    }
                    const cleanMetaFmt = sanitizeSyncFormat(meta.format)
                    const cleanCandFmt = sanitizeSyncFormat(cand.format)
                    if (cleanMetaFmt && cleanCandFmt && cleanMetaFmt !== cleanCandFmt) continue
                    if (meta.size && cand.size && meta.size !== cand.size) continue
                    if (meta.title && cand.title && meta.title === cand.title) {
                        localBook = cand
                        break
                    }
                }
            }

            if (localBook) {
                // Re-read candidate from DB before commit to prevent clobbering concurrent modifications
                const fresh = typeof activeDb.getBook === 'function' ? await activeDb.getBook(localBook.id) : null
                if (fresh) localBook = fresh
            }

            if (localBook && localBook.id !== meta.id) {
                bookIdRemap.set(meta.id, localBook.id)
            }
            if (localBook) {
                let changed = false
                const aliases = identityAliases(localBook.documentHash, localBook, meta)
                if (aliases.length !== (localBook.documentHashAliases || []).length) { localBook.documentHashAliases = aliases; changed = true }
                const reconciled = reconcileBookSyncMeta(localBook, meta, localClientId, incomingClientId)

                if (JSON.stringify(localBook.tags || []) !== JSON.stringify(reconciled.tags || []) || (reconciled.tagsUpdatedAt || 0) > (localBook.tagsUpdatedAt || 0)) {
                    localBook.tags = reconciled.tags
                    localBook.tagsUpdatedAt = reconciled.tagsUpdatedAt
                    changed = true
                }
                if (localBook.readingStatus !== reconciled.readingStatus || localBook.completedAt !== reconciled.completedAt || (reconciled.statusUpdatedAt || 0) > (localBook.statusUpdatedAt || 0)) {
                    localBook.readingStatus = reconciled.readingStatus
                    localBook.statusUpdatedAt = reconciled.statusUpdatedAt
                    localBook.completedAt = reconciled.completedAt
                    changed = true
                }
                if (JSON.stringify(localBook.customListIds || []) !== JSON.stringify(reconciled.customListIds || []) || (reconciled.listsUpdatedAt || 0) > (localBook.listsUpdatedAt || 0)) {
                    localBook.customListIds = reconciled.customListIds
                    localBook.listsUpdatedAt = reconciled.listsUpdatedAt
                    changed = true
                }
                if (localBook.isFavorite !== reconciled.isFavorite || (reconciled.favoriteUpdatedAt || 0) > (localBook.favoriteUpdatedAt || 0)) {
                    localBook.isFavorite = reconciled.isFavorite
                    localBook.favoriteUpdatedAt = reconciled.favoriteUpdatedAt
                    changed = true
                }
                if (localBook.rating !== reconciled.rating || (reconciled.ratingUpdatedAt || 0) > (localBook.ratingUpdatedAt || 0)) {
                    localBook.rating = reconciled.rating
                    localBook.ratingUpdatedAt = reconciled.ratingUpdatedAt
                    changed = true
                }
                const progressChanged = JSON.stringify(localBook.progress || null) !== JSON.stringify(reconciled.progress || null)
                const lastReadChanged = (reconciled.lastReadAt || 0) !== (localBook.lastReadAt || 0)
                if (progressChanged || lastReadChanged || (reconciled.progress && !localBook.progress)) {
                    localBook.progress = reconciled.progress
                    localBook.lastReadAt = reconciled.lastReadAt
                    changed = true
                }
                if (reconciled.totalReadingSeconds > (localBook.totalReadingSeconds || 0)) {
                    localBook.totalReadingSeconds = reconciled.totalReadingSeconds
                    changed = true
                }
                if (reconciled.totalListeningSeconds > (localBook.totalListeningSeconds || 0)) {
                    localBook.totalListeningSeconds = reconciled.totalListeningSeconds
                    changed = true
                }
                if (reconciled.cloudBackup && (!localBook.cloudBackup || (reconciled.cloudBackup.uploadedAt || 0) >= (localBook.cloudBackup?.uploadedAt || 0))) {
                    localBook.cloudBackup = reconciled.cloudBackup
                    changed = true
                }
                if (reconciled.customTitle !== undefined && reconciled.customTitle !== localBook.customTitle) {
                    localBook.customTitle = reconciled.customTitle
                    changed = true
                }
                if (reconciled.customAuthor !== undefined && reconciled.customAuthor !== localBook.customAuthor) {
                    localBook.customAuthor = reconciled.customAuthor
                    changed = true
                }
                if (Boolean(localBook.isArchived) !== Boolean(reconciled.isArchived) || (reconciled.archivedUpdatedAt || 0) > (localBook.archivedUpdatedAt || 0)) {
                    localBook.isArchived = Boolean(reconciled.isArchived)
                    localBook.archivedAt = reconciled.archivedAt ?? null
                    localBook.archivedUpdatedAt = reconciled.archivedUpdatedAt || 0
                    changed = true
                }
                if (changed) {
                    // Check if book was deleted right before saving
                    const liveCheck = typeof activeDb.getBook === 'function' ? await activeDb.getBook(localBook.id) : null
                    if (liveCheck) {
                        // Preserve any higher timestamps that occurred locally between read and write
                        if ((liveCheck.tagsUpdatedAt || 0) > (localBook.tagsUpdatedAt || 0)) {
                            localBook.tags = liveCheck.tags
                            localBook.tagsUpdatedAt = liveCheck.tagsUpdatedAt
                        }
                        localBook.updatedAt = meta.updatedAt || localBook.updatedAt || Date.now()
                        localBook._preserveUpdatedAt = true
                        if (typeof activeDb.saveBook === 'function') await activeDb.saveBook(localBook)
                    }
                }
                if (localBook.isCloudOnly && isAutoDownloadEligible(meta)) {
                    localBook.cloudBackupState = 'pending_auto_download'
                    if (typeof activeDb.saveBook === 'function') await activeDb.saveBook(localBook)
                    pendingAutoDownloads.push(localBook)
                }
            } else if (meta.cloudBackup && meta.cloudBackup.hasBackup) {
                // Book exists in cloud but not locally: create cloud-only placeholder
                const isAutoEligible = isAutoDownloadEligible(meta)
                const cloudBookRecord = {
                    ...meta,
                    format: sanitizeSyncFormat(meta.format),
                    isCloudOnly: true,
                    hasLocalFile: false,
                    tags: Array.isArray(meta.tags) ? meta.tags : [],
                    tagsUpdatedAt: meta.tagsUpdatedAt || 0,
                    readingStatus: meta.readingStatus || 'unread',
                    statusUpdatedAt: meta.statusUpdatedAt || 0,
                    completedAt: meta.completedAt || null,
                    rating: meta.rating !== undefined ? meta.rating : null,
                    ratingUpdatedAt: meta.ratingUpdatedAt || 0,
                    documentHash: meta.documentHash || null,
                    documentHashAliases: meta.documentHashAliases || [],
                    blobRevision: meta.blobRevision || null,
                    revisionOrigin: meta.revisionOrigin || null,
                    cropSettings: meta.cropSettings || null,
                    customTitle: meta.customTitle || null,
                    customAuthor: meta.customAuthor || null,
                    cloudBackup: meta.cloudBackup,
                    cloudBackupState: isAutoEligible ? 'pending_auto_download' : 'cloud_only',
                    addedAt: meta.addedAt || Date.now(),
                    updatedAt: meta.updatedAt || Date.now(),
                    _preserveUpdatedAt: true
                }
                if (typeof activeDb.saveBook === 'function') await activeDb.saveBook(cloudBookRecord)
                if (isAutoEligible) {
                    pendingAutoDownloads.push(cloudBookRecord)
                }
            }
        }
    }

    // D. Apply Highlights in a single batched transaction (with BookId Remapping and Local Tombstone / Edit Protection)
    if (Array.isArray(mergedPayload.highlights)) {
        const preparedHighlights = []
        for (const hl of mergedPayload.highlights) {
            if (!hl) continue
            if (hl.bookId && bookIdRemap.has(hl.bookId)) {
                hl.bookId = bookIdRemap.get(hl.bookId)
            }
            if (hl.bookId && deletedBookIds.includes(hl.bookId)) {
                continue
            }
            preparedHighlights.push(hl)
        }
        if (typeof activeDb.applySyncedHighlightsBatch === 'function') {
            await activeDb.applySyncedHighlightsBatch(preparedHighlights)
        } else {
            for (const hl of preparedHighlights) {
                if (typeof activeDb.applySyncedHighlight === 'function') await activeDb.applySyncedHighlight(hl)
                else if (typeof activeDb.saveHighlight === 'function') await activeDb.saveHighlight(hl)
            }
        }
    }

    // E. Apply Bookmarks in a single batched transaction (with BookId Remapping and Local Tombstone Protection)
    if (Array.isArray(mergedPayload.bookmarks)) {
        const preparedBookmarks = []
        for (const bm of mergedPayload.bookmarks) {
            if (!bm) continue
            if (bm.bookId && bookIdRemap.has(bm.bookId)) {
                bm.bookId = bookIdRemap.get(bm.bookId)
            }
            if (bm.bookId && deletedBookIds.includes(bm.bookId)) {
                continue
            }
            preparedBookmarks.push(bm)
        }
        if (typeof activeDb.applySyncedBookmarksBatch === 'function') {
            await activeDb.applySyncedBookmarksBatch(preparedBookmarks)
        } else {
            for (const bm of preparedBookmarks) {
                if (typeof activeDb.applySyncedBookmark === 'function') await activeDb.applySyncedBookmark(bm)
                else if (typeof activeDb.saveBookmark === 'function') await activeDb.saveBookmark(bm)
            }
        }
    }

    // F. Apply Reading Sessions in a single batched transaction (with BookId Remapping)
    if (Array.isArray(mergedPayload.readingSessions)) {
        const preparedSessions = []
        for (const sess of mergedPayload.readingSessions) {
            if (!sess) continue
            if (sess.bookId && bookIdRemap.has(sess.bookId)) {
                sess.bookId = bookIdRemap.get(sess.bookId)
            }
            preparedSessions.push(sess)
        }
        if (typeof activeDb.saveReadingSessionsBatch === 'function') {
            await activeDb.saveReadingSessionsBatch(preparedSessions)
        } else {
            for (const sess of preparedSessions) {
                if (typeof activeDb.saveReadingSession === 'function') await activeDb.saveReadingSession(sess, false)
            }
        }
    }

    // G. Apply Settings
    if (mergedPayload.settings && typeof mergedPayload.settings === 'object' && Object.keys(mergedPayload.settings).length > 0) {
        const localSettings = (typeof activeDb.getSetting === 'function' ? await activeDb.getSetting('readerSettings') : null) || {}
        const mergedSettings = { ...localSettings, ...mergedPayload.settings }
        if (typeof activeDb.setSetting === 'function') await activeDb.setSetting('readerSettings', mergedSettings)
    }

    // G2. Apply Reading Presets
    if (Array.isArray(mergedPayload.readingPresets) && typeof localStorage !== 'undefined') {
        try {
            localStorage.setItem(SYNC_STORAGE_KEYS.readingPresets, JSON.stringify(mergedPayload.readingPresets))
            if (typeof window !== 'undefined' && window.readingPresetsManager?.load) {
                window.readingPresetsManager.load()
            }
        } catch (err) {
            console.warn('[syncEngine] failed to apply readingPresets:', err)
        }
    }

    // G3. Apply Custom Semantic Palette
    if (mergedPayload.customPalette && typeof localStorage !== 'undefined') {
        try {
            localStorage.setItem(SYNC_STORAGE_KEYS.customPalette, JSON.stringify(mergedPayload.customPalette))
            if (typeof window !== 'undefined' && window.themeCustomizer?.load) {
                window.themeCustomizer.load()
            }
        } catch (err) {
            console.warn('[syncEngine] failed to apply customPalette:', err)
        }
    }

    // G4. Apply User Name
    if (mergedPayload.userName && typeof localStorage !== 'undefined') {
        try {
            localStorage.setItem(SYNC_STORAGE_KEYS.userName, mergedPayload.userName)
        } catch (err) {
            console.warn('[syncEngine] failed to apply userName:', err)
        }
    }

    // G5. Apply Book Settings Overrides
    if (mergedPayload.bookSettingsOverrides && typeof localStorage !== 'undefined') {
        try {
            for (const [bId, ov] of Object.entries(mergedPayload.bookSettingsOverrides)) {
                if (bId && ov && typeof ov === 'object') {
                    localStorage.setItem(`${SYNC_STORAGE_KEYS.bookSettingsPrefix}${bId}`, JSON.stringify(ov))
                }
            }
        } catch (err) {
            console.warn('[syncEngine] failed to apply bookSettingsOverrides:', err)
        }
    }

    // G6. Apply Safe Advanced Settings (strip sensitive keys and non-loopback offline endpoints from remote payload)
    if (mergedPayload.advancedSettings && typeof localStorage !== 'undefined') {
        try {
            const rawCur = localStorage.getItem(SYNC_STORAGE_KEYS.advancedConfig) || localStorage.getItem(SYNC_STORAGE_KEYS.legacyAdvancedConfig)
            const curAdv = rawCur ? JSON.parse(rawCur) : {}
            const safeIncoming = stripSensitiveConfigFields(mergedPayload.advancedSettings)
            const mergedAdv = { ...curAdv, ...safeIncoming }
            localStorage.setItem(SYNC_STORAGE_KEYS.advancedConfig, JSON.stringify(mergedAdv))
            if (typeof window !== 'undefined') {
                window.app?.advancedSettings?.load?.()
                window.app?.advancedSettings?.applyAllSettings?.()
            }
        } catch (err) {
            console.warn('[syncEngine] failed to apply advancedSettings:', err)
        }
    }

    // H. Apply PDF Drawings (with BookId Remapping and Local Tombstone / Edit Protection)
    if (Array.isArray(mergedPayload.pdfDrawings) && mergedPayload.pdfDrawings.length > 0) {
        const getDbPromise = typeof activeDb.openDB === 'function' ? activeDb.openDB() : (typeof db.openDB === 'function' ? db.openDB() : null)
        const dbInstance = getDbPromise ? await getDbPromise : null
        if (dbInstance && dbInstance.objectStoreNames && dbInstance.objectStoreNames.contains('pdf_drawings')) {
            const hasDeleted = dbInstance.objectStoreNames.contains('deleted_records')
            const storeNames = hasDeleted ? ['pdf_drawings', 'deleted_records'] : ['pdf_drawings']
            const tx = dbInstance.transaction(storeNames, 'readwrite')
            const store = tx.objectStore('pdf_drawings')
            const delStore = hasDeleted ? tx.objectStore('deleted_records') : null

            mergedPayload.pdfDrawings.forEach(d => {
                if (!d) return
                let targetBookId = d.bookId
                if (d.bookId && bookIdRemap.has(d.bookId)) {
                    targetBookId = bookIdRemap.get(d.bookId)
                }
                d.bookId = targetBookId
                d.id = (activeDb.remapPdfDrawingId || db.remapPdfDrawingId) ? (activeDb.remapPdfDrawingId || db.remapPdfDrawingId)(d, targetBookId) : d.id
                if (d.bookId && deletedBookIds.includes(d.bookId)) {
                    return
                }
                const incomingTime = d.updatedAt || 0
                if (delStore) {
                    const tombReq = delStore.get(d.id)
                    tombReq.onsuccess = () => {
                        const tomb = tombReq.result
                        if (tomb && (tomb.deletedAt || 0) >= incomingTime) {
                            return
                        }
                        const exReq = store.get(d.id)
                        exReq.onsuccess = () => {
                            const ex = exReq.result
                            if (ex && (ex.updatedAt || 0) > incomingTime) {
                                return
                            }
                            store.put(d)
                        }
                    }
                } else {
                    const exReq = store.get(d.id)
                    exReq.onsuccess = () => {
                        const ex = exReq.result
                        if (ex && (ex.updatedAt || 0) > incomingTime) {
                            return
                        }
                        store.put(d)
                    }
                }
            })
            await new Promise((res, rej) => {
                tx.oncomplete = () => res()
                tx.onerror = () => rej(tx.error || new Error('Failed to save pdf drawings transaction'))
                tx.onabort = () => rej(tx.error || new Error('PDF drawings transaction aborted'))
            })
        }
    }

    // I. Apply Chapter Translations (with BookId Remapping)
    const syncChapterTrans = (typeof localStorage !== 'undefined' ? localStorage.getItem('linden_sync_chapter_translations') : 'false') === 'true'
    if (syncChapterTrans && Array.isArray(mergedPayload.chapterTranslations) && mergedPayload.chapterTranslations.length > 0 && typeof activeDb.saveChapterTranslation === 'function') {
        for (const ct of mergedPayload.chapterTranslations) {
            const chapKey = ct.chapterKey || ct.chapterSourceKey
            if (!ct || !ct.bookId || !chapKey) continue
            let targetBookId = ct.bookId
            if (bookIdRemap.has(targetBookId)) {
                targetBookId = bookIdRemap.get(targetBookId)
            }
            if (deletedBookIds.includes(targetBookId)) continue
            const record = { ...ct, bookId: targetBookId, chapterKey: chapKey, id: `${targetBookId}::${chapKey}` }
            const localCt = typeof activeDb.getChapterTranslation === 'function' ? await activeDb.getChapterTranslation(targetBookId, chapKey) : null
            if (!localCt || (record.updatedAt || 0) >= (localCt.updatedAt || 0)) {
                await activeDb.saveChapterTranslation(record)
            }
        }
    }

    // J. Apply Reader Portals (with BookId Remapping and Local Tombstone / Edit Protection)
    if (Array.isArray(mergedPayload.portals) && mergedPayload.portals.length > 0) {
        const localPortals = (typeof activeDb.getAllPortals === 'function') ? (await activeDb.getAllPortals()) : []
        const localPortalMap = new Map((localPortals || []).map(p => [p.id, p]))
        const preparedPortals = []
        for (const p of mergedPayload.portals) {
            if (!p || !p.id) continue
            const targetSourceBookId = (p.sourceBookId && bookIdRemap.has(p.sourceBookId)) ? bookIdRemap.get(p.sourceBookId) : p.sourceBookId
            const targetTargetBookId = (p.targetBookId && bookIdRemap.has(p.targetBookId)) ? bookIdRemap.get(p.targetBookId) : p.targetBookId
            if ((targetSourceBookId && deletedBookIds.includes(targetSourceBookId)) || (targetTargetBookId && deletedBookIds.includes(targetTargetBookId))) {
                continue
            }
            const incomingTime = p.updatedAt || p.createdAt || 0
            const localTomb = allDeleted.find(t => {
                if (!t || t.id !== p.id) return false
                const tType = normSyncTombType(t.type || t.recordType)
                return !tType || tType === 'portal' || tType === 'portals'
            })
            if (localTomb && (localTomb.deletedAt || 0) >= incomingTime) continue
            const existing = localPortalMap.get(p.id)
            if (existing && (existing.updatedAt || existing.createdAt || 0) > incomingTime) continue
            preparedPortals.push({
                ...p,
                sourceBookId: targetSourceBookId,
                targetBookId: targetTargetBookId
            })
        }
        if (preparedPortals.length > 0) {
            if (typeof activeDb.savePortalsBatch === 'function') {
                await activeDb.savePortalsBatch(preparedPortals)
            } else if (typeof activeDb.savePortal === 'function') {
                for (const p of preparedPortals) await activeDb.savePortal(p)
            }
        }
    }

    return { success: true, pendingAutoDownloads: pendingAutoDownloads || [], deletedBookIds: deletedBookIds || [] }
}

/**
 * 4. Master Full Sync Lifecycle Executor with Mutex and ETag Optimistic Concurrency
 */
export const MAX_SYNC_PAYLOAD_BYTES = 50 * 1024 * 1024

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isValidRecordId = (v) => typeof v === 'string' && v.trim().length > 0 && v.length <= 512
const isOptionalFiniteNumber = (v) => v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v))

const validateStrokeCoordinates = (strokes) => {
    if (strokes === undefined || strokes === null) return true
    if (!Array.isArray(strokes)) return false
    for (const s of strokes) {
        if (!isPlainObject(s)) return false
        if (s.points !== undefined) {
            if (!Array.isArray(s.points)) return false
            for (const pt of s.points) {
                if (Array.isArray(pt)) {
                    if (pt.length < 2 || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return false
                } else if (isPlainObject(pt)) {
                    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return false
                } else {
                    return false
                }
            }
        }
    }
    return true
}

export function validateSyncPayload(data) {
    if (!isPlainObject(data)) {
        throw new Error(t('syncEngine.error.invalidFormat'))
    }
    const version = data.schemaVersion ?? data.version
    if (typeof version !== 'number' || !Number.isInteger(version)) {
        throw new Error(t('syncEngine.error.missingVersion'))
    }
    if (version > 4) {
        throw new Error(t('syncEngine.error.unsupportedVersion', { version }))
    }
    const coreCollectionKeys = ['booksMeta', 'highlights', 'bookmarks', 'readingSessions', 'customLists', 'deletedRecords', 'pdfDrawings']
    const optionalCollectionKeys = ['chapterTranslations', 'readingPresets', 'portals']
    const allCollectionKeys = [...coreCollectionKeys, ...optionalCollectionKeys]
    if (version < 1 || !coreCollectionKeys.some(k => Object.prototype.hasOwnProperty.call(data, k))) {
        throw new Error(t('syncEngine.error.invalidSchema'))
    }
    for (const key of allCollectionKeys) {
        if (!Object.prototype.hasOwnProperty.call(data, key)) continue
        const arr = data[key]
        if (!Array.isArray(arr)) {
            throw new Error(t('syncEngine.error.invalidSchema'))
        }
        for (const item of arr) {
            if (!isPlainObject(item)) {
                throw new Error(t('syncEngine.error.invalidSchema'))
            }
            if (key === 'deletedRecords') {
                if (!isValidRecordId(item.id || item.recordId)) {
                    throw new Error(t('syncEngine.error.invalidSchema'))
                }
                if (!isOptionalFiniteNumber(item.deletedAt)) {
                    throw new Error(t('syncEngine.error.invalidSchema'))
                }
            } else {
                if (item.id !== undefined && !isValidRecordId(item.id)) {
                    throw new Error(t('syncEngine.error.invalidSchema'))
                }
                if (!isOptionalFiniteNumber(item.updatedAt) || !isOptionalFiniteNumber(item.createdAt) || !isOptionalFiniteNumber(item.lastReadAt)) {
                    throw new Error(t('syncEngine.error.invalidSchema'))
                }
            }
            if (key === 'booksMeta' && item.progress !== undefined && item.progress !== null) {
                if (!isPlainObject(item.progress)) {
                    throw new Error(t('syncEngine.error.invalidSchema'))
                }
                if (item.progress.fraction !== undefined && item.progress.fraction !== null) {
                    const frac = item.progress.fraction
                    if (typeof frac !== 'number' || !Number.isFinite(frac) || frac < 0 || frac > 1.0001) {
                        throw new Error(t('syncEngine.error.invalidSchema'))
                    }
                }
            }
            if (key === 'pdfDrawings' && !validateStrokeCoordinates(item.strokes)) {
                throw new Error(t('syncEngine.error.invalidSchema'))
            }
        }
    }
    return true
}

export function parseAndValidateSyncPayload(
    rawOrData,
    {
        maxBytes = MAX_SYNC_PAYLOAD_BYTES,
        emptyErrorKey = 'syncEngine.error.corruptEmpty',
        parseErrorKey = 'syncEngine.error.corruptJson',
        includeParseDetail = true,
    } = {}
) {
    let parsed = rawOrData
    if (typeof rawOrData === 'string') {
        if (rawOrData.length > maxBytes ||
            (rawOrData.length * 3 > maxBytes && new TextEncoder().encode(rawOrData).byteLength > maxBytes)) {
            throw new Error(t('syncEngine.error.invalidSchema'))
        }
        const trimmed = rawOrData.trim()
        if (!trimmed) {
            throw new Error(t(emptyErrorKey))
        }
        try {
            parsed = JSON.parse(trimmed)
        } catch (e) {
            throw new Error(includeParseDetail ? t(parseErrorKey, { detail: e.message }) : t(parseErrorKey))
        }
    } else if (rawOrData && typeof rawOrData === 'object') {
        const serialized = JSON.stringify(rawOrData)
        if (typeof serialized === 'string' && serialized.length * 3 > maxBytes) {
            if (serialized.length > maxBytes || new TextEncoder().encode(serialized).byteLength > maxBytes) {
                throw new Error(t('syncEngine.error.invalidSchema'))
            }
        }
    }
    validateSyncPayload(parsed)
    return parsed
}

export async function activeEndpointMatches(endpointIdentity) {
    const core = await db.getSyncRepository().ensureMeta()
    const endpoint = 'ep_' + await sha256Hex(new TextEncoder().encode(endpointIdentity))
    return !core.pendingBinding && core.endpointGeneration === endpoint
}

export function syncEndpointIdentity(config = {}) {
    return computeEndpointIdentity(config)
}

let activeV3 = null
const syncScheduler = createSyncScheduler({ acquireLock: acquireSyncLock })

export function resetActiveV3SyncEngine(reason = 'reset') {
    if (activeV3?.abortController) {
        try { activeV3.abortController.abort(new Error(`Sync engine reset: ${reason}`)) } catch (err) {
            console.debug('[Sync] Abort on engine reset ignored:', err?.message || err)
        }
    }
    if (activeV3?.engine?.cache) {
        activeV3.engine.cache.clear()
    }
    activeV3 = null
}

export async function bindSyncEndpoint(config, {
    provider = null,
    endpointIdentity = null,
    selectedLibraryUid = null,
    mode = 'foreign_merge',
    ticket = null,
    prepareImport = null
} = {}) {
    const { getStorageProvider, getSyncObjectStore } = await import('./storage-providers.js')
    const cfg = config || {}
    const normType = normalizeProviderType(cfg.providerType || cfg.serverType)
    const cloud = provider || getStorageProvider(normType, cfg)
    const effectiveConfig = {
        ...cfg,
        providerType: normType,
        ...(cloud?.accountId ? { accountId: cloud.accountId } : {})
    }
    const rawIdentity = syncEndpointIdentity(effectiveConfig)
    if (endpointIdentity && endpointIdentity !== rawIdentity) throw createScopeChangedError()
    const endpoint = 'ep_' + await sha256Hex(new TextEncoder().encode(rawIdentity))
    const repo = db.getSyncRepository()
    const storeFactory = libId => getSyncObjectStore(effectiveConfig, { provider: cloud, libraryId: libId })

    const empty = !selectedLibraryUid && await isEmptyReplica(await db.openDB())
    const activated = await activateLibraryBinding({
        repo,
        storeFactory,
        endpointGeneration: endpoint,
        selectedLibraryUid,
        mode,
        ticket,
        prepareImport,
        stageRemoteLibrary: (store, endpoint) => stageRemoteLibrary(store, endpoint, db)
    })
    if (activated.switched && (activated.mode === 'foreign_merge' || activated.mode === 'replace_library')) {
        await applySyncSettingsMirror(await db.openDB())
        db.invalidateReadingStatsCache()
    }
    resetActiveV3SyncEngine('binding_change')
    return {
        ...activated,
        empty,
        endpointIdentity: rawIdentity,
        endpointGeneration: endpoint
    }
}

export async function getV3SyncEngine(config, {
    provider = null,
    endpointIdentity = null,
    abortSignal = null
} = {}) {
    const { getStorageProvider, getSyncObjectStore } = await import('./storage-providers.js')
    const cfg = config || {}
    const normType = normalizeProviderType(cfg.providerType || cfg.serverType)
    const cloud = provider || getStorageProvider(normType, cfg)
    const effectiveConfig = {
        ...cfg,
        providerType: normType,
        ...(cloud?.accountId ? { accountId: cloud.accountId } : {})
    }
    const rawIdentity = syncEndpointIdentity(effectiveConfig)
    if (endpointIdentity && endpointIdentity !== rawIdentity) throw createScopeChangedError()
    const repo = db.getSyncRepository()
    const active = await repo.ensureMeta()
    const endpoint = 'ep_' + await sha256Hex(new TextEncoder().encode(rawIdentity))
    const credFp = computeCredentialFingerprint(effectiveConfig, cloud)
    const activeBindingRev = active.bindingRevision || 1

    const needsEndpointSwitch = active.endpointGeneration !== endpoint
    if (needsEndpointSwitch || active.pendingBinding) {
        throw createScopeChangedError('Synchronization endpoint changed before queued run started')
    }

    if (!needsEndpointSwitch && !abortSignal && activeV3?.endpoint === endpoint && activeV3?.credFp === credFp &&
        activeV3?.libraryId === active.libraryId && activeV3?.bindingRevision === activeBindingRev &&
        (!provider || activeV3.provider === cloud)) {
        return activeV3.engine
    }

    if (!abortSignal) resetActiveV3SyncEngine('credential_change')

    const updatedMeta = await repo.ensureMeta()
    if (updatedMeta.pendingBinding || !isActiveBinding(updatedMeta, active)) {
        throw createScopeChangedError('Synchronization endpoint changed during setup')
    }
    const targetLibraryId = updatedMeta.libraryId
    const targetBindingRev = updatedMeta.bindingRevision || 1
    const store = getSyncObjectStore(effectiveConfig, { provider: cloud, libraryId: targetLibraryId })
    const engine = new SyncV3Engine({
        repo,
        store,
        endpointGeneration: endpoint,
        bindingRevision: targetBindingRev,
        abortSignal,
        projectionStores: db.V3_PROJECTION_STORES,
        projectionWriter: db.applyV3ProjectionsInTx,
        nativeCodec: platformBridge.isTauri ? platformBridge.transformSyncPack.bind(platformBridge) : null,
        mobile: platformBridge.isAndroid || /Android|iPhone|iPad/i.test(globalThis.navigator?.userAgent || '')
    })
    if (!abortSignal) {
        activeV3 = { endpoint, credFp, libraryId: targetLibraryId, bindingRevision: targetBindingRev, provider: cloud, store, engine }
    }
    return engine
}

async function readActiveEngineScope(engine, expected = null) {
    const core = await engine.repo.ensureMeta()
    if (core.libraryId !== engine.store.libraryId || core.endpointGeneration !== engine.endpointGeneration ||
        (engine.bindingRevision != null && (core.bindingRevision || 1) !== engine.bindingRevision) ||
        (expected && !matchesActiveScope(core, expected))) {
        throw createScopeChangedError('Synchronization endpoint or epoch changed')
    }
    return core
}

export const uploadBookAssetResumable = async (config, bookId, blob, expected = null, { provider = null, onProgress = null } = {}) => {
    const engine = await getV3SyncEngine(config, { provider })
    const core = await readActiveEngineScope(engine)
    const store = engine.store
    const book = await db.getBook(bookId)
    assertBookUploadTarget(book, null, expected)
    const { manifest } = await prepareBookAssetToRepo(blob, engine.repo)
    const database = await db.openDB()
    await enqueueBookUpload(database, core, { bookId, manifest, expected: expected || book })
    const queueRes = await syncScheduler.drainUploads(`${core.libraryId}::${core.endpointGeneration}`, async lock => {
        return await processBookUploadQueue(database, engine.repo, store, core, {
            signal: lock.signal,
            assertHeld: lock.assertHeld,
            onProgress,
            commitBookAsset: db.setSyncBookAsset
        })
    }, { rescan: true })
    if (queueRes.paused || queueRes.remaining > 0 || queueRes.busy || queueRes.failed > 0 || (queueRes.failedCount || 0) > 0) {
        return {
            success: !(queueRes.failed > 0),
            paused: Boolean(queueRes.paused || queueRes.remaining > 0 || queueRes.busy),
            deferred: queueRes.remaining,
            pendingBookUploads: queueRes.remaining,
            failedBookUploads: queueRes.failedCount || 0,
            failedBookUploadJobs: queueRes.failedJobs || []
        }
    }
    return await executeSyncLifecycle(config, { force: true, onProgress, upload: { engine, core } })
}

export async function applySyncSettingsMirror(database) {
    if (typeof localStorage !== 'undefined') {
        await acquireSyncLock('settings_mirror', async () => {
            for (let pass = 0; pass < 4; pass++) {
                const { core: mirrorCore, mirror } = await readPendingSettingsMirrorWithScopeInDb(database)
                if (!mirror) break
                const scopeMismatch = Boolean(
                    (mirror.libraryId && mirrorCore?.libraryId && mirror.libraryId !== mirrorCore.libraryId) ||
                    (mirror.endpointGeneration && mirrorCore?.endpointGeneration && mirror.endpointGeneration !== mirrorCore.endpointGeneration)
                )
                if (scopeMismatch) {
                    await clearPendingSettingsMirrorInDb(database, mirror.version)
                    continue
                }
                const hasWork = Boolean(
                    mirror.scope === 'full' ||
                    mirror.settingsEntries?.length ||
                    mirror.readingPresets?.length ||
                    mirror.retiredReadingPresetIds?.length ||
                    Object.keys(mirror.bookSettingsOverrides || {}).length
                )
                if (!hasWork) {
                    if (await clearPendingSettingsMirrorInDb(database, mirror.version)) break
                    continue
                }
                if (globalThis.window) globalThis.window.__lindenApplyingSyncMirror = true
                let touchedPalette = mirror.scope === 'full'
                try {
                    const seenScopes = new Set()
                    let sawUserName = false
                    let sawPalette = false
                    for (const entry of mirror.settingsEntries || []) {
                        if (entry?.scope) seenScopes.add(entry.scope)
                        if (entry.scope === 'advanced') {
                            const current = mirror.scope === 'full' && mirror.resetMissing
                                ? {}
                                : JSON.parse(localStorage.getItem(SYNC_STORAGE_KEYS.advancedConfig) || '{}')
                            localStorage.setItem(SYNC_STORAGE_KEYS.advancedConfig, JSON.stringify({ ...current, ...entry.data }))
                            globalThis.window?.advancedSettings?.load?.()
                        } else if (entry.scope === 'shelf') {
                            if (Object.hasOwn(entry.data, 'userName')) {
                                sawUserName = true
                                if (typeof entry.data.userName === 'string' && entry.data.userName.length > 0) {
                                    localStorage.setItem(SYNC_STORAGE_KEYS.userName, entry.data.userName)
                                } else {
                                    localStorage.removeItem(SYNC_STORAGE_KEYS.userName)
                                }
                            }
                            if (Object.hasOwn(entry.data, 'customPalette')) {
                                sawPalette = true
                                if (entry.data.customPalette === null) {
                                    localStorage.removeItem(SYNC_STORAGE_KEYS.customPalette)
                                } else if (entry.data.customPalette) {
                                    localStorage.setItem(SYNC_STORAGE_KEYS.customPalette, JSON.stringify(entry.data.customPalette))
                                }
                                touchedPalette = true
                            }
                        }
                    }
                    if (mirror.scope === 'full' && mirror.resetMissing) {
                        if (!sawUserName) localStorage.removeItem(SYNC_STORAGE_KEYS.userName)
                        if (!sawPalette) {
                            localStorage.removeItem(SYNC_STORAGE_KEYS.customPalette)
                            touchedPalette = true
                        }
                        if (!seenScopes.has('advanced')) {
                            localStorage.removeItem(SYNC_STORAGE_KEYS.advancedConfig)
                            globalThis.window?.advancedSettings?.load?.()
                        }
                        const keepOverrideKeys = new Set(
                            Object.keys(mirror.bookSettingsOverrides || {}).map(bid => SYNC_STORAGE_KEYS.bookSettingsPrefix + bid)
                        )
                        for (let idx = localStorage.length - 1; idx >= 0; idx--) {
                            const k = localStorage.key(idx)
                            if (k && k.startsWith(SYNC_STORAGE_KEYS.bookSettingsPrefix) && !keepOverrideKeys.has(k)) {
                                localStorage.removeItem(k)
                            }
                        }
                    }
                    if (touchedPalette) {
                        const { themeCustomizer } = await import('./theme-customizer.js')
                        themeCustomizer?.load?.()
                    }
                    const retiredPresetSet = new Set(mirror.retiredReadingPresetIds || [])
                    if (mirror.scope === 'full') {
                        const nextPresets = (mirror.readingPresets || []).filter(p => p && !retiredPresetSet.has(p.id))
                        localStorage.setItem(SYNC_STORAGE_KEYS.readingPresets, JSON.stringify(nextPresets))
                    } else {
                        let existingPresets = []
                        try {
                            existingPresets = JSON.parse(localStorage.getItem(SYNC_STORAGE_KEYS.readingPresets) || '[]')
                        } catch (parseErr) {
                            console.warn('[Sync] Resetting invalid cached presets:', parseErr?.message || parseErr)
                        }
                        if (!Array.isArray(existingPresets)) existingPresets = []
                        const byId = new Map(existingPresets.filter(p => p && p.id != null).map(p => [p.id, p]))
                        for (const p of mirror.readingPresets || []) {
                            if (p && p.id != null) byId.set(p.id, p)
                        }
                        for (const rid of retiredPresetSet) byId.delete(rid)
                        localStorage.setItem(SYNC_STORAGE_KEYS.readingPresets, JSON.stringify([...byId.values()]))
                    }
                    for (const [bookId, preferences] of Object.entries(mirror.bookSettingsOverrides || {})) {
                        const key = SYNC_STORAGE_KEYS.bookSettingsPrefix + bookId
                        if (preferences === null) localStorage.removeItem(key)
                        else localStorage.setItem(key, JSON.stringify(preferences))
                    }
                    const { readingPresetsManager } = await import('./reading-presets.js')
                    readingPresetsManager.load()
                    if (await clearPendingSettingsMirrorInDb(database, mirror.version)) break
                } catch (error) {
                    console.warn('[Sync] Could not refresh the local settings mirror', error)
                    break
                } finally {
                    if (globalThis.window) globalThis.window.__lindenApplyingSyncMirror = false
                }
            }
        }, { ifAvailable: false })
    }
}

export const executeSyncLifecycle = async (config, {
    onProgress = () => {}, provider = null, hotOnly = false, bookGen = null, force = false, upload = null,
} = {}) => {
    const initialEngine = upload?.engine || await getV3SyncEngine(config, {
        provider
    })
    const initialCore = await readActiveEngineScope(initialEngine, upload?.core)
    const scopeKey = `${initialCore.libraryId}::${initialCore.endpointGeneration}::${initialCore.bindingRevision || 1}`
    const constraintKey = upload?.core
        ? `binding:${upload.core.bindingRevision || 1}:epoch:${upload.core.epoch}`
        : `binding:${initialCore.bindingRevision || 1}`
    return await syncScheduler.scheduleSync(scopeKey, async runOpts => {
        const stepProgress = typeof runOpts.onProgress === 'function' ? runOpts.onProgress : onProgress
        stepProgress(t('syncEngine.progress.exporting'), 'export')
        const expectedScope = upload?.core || {
            libraryId: initialCore.libraryId,
            libraryUid: initialCore.libraryUid || null,
            endpointGeneration: initialCore.endpointGeneration,
            bindingRevision: initialCore.bindingRevision || 1
        }
        const liveCore = await db.getSyncRepository().ensureMeta()
        if (!matchesActiveScope(liveCore, expectedScope)) {
            throw createScopeChangedError('Synchronization endpoint or epoch changed')
        }
        const rawEngine = upload?.engine || await getV3SyncEngine(config, { provider: runOpts.provider ?? provider })
        const curCore = await readActiveEngineScope(rawEngine, expectedScope)
        const session = await openSyncSession({
            repo: rawEngine.repo,
            expectedBinding: expectedScope,
            provider: rawEngine.store?.provider || provider,
            store: rawEngine.store
        })
        const curEngine = upload?.engine
            ? rawEngine
            : new SyncV3Engine({
                repo: rawEngine.repo,
                store: rawEngine.store,
                initialize: rawEngine.initialize,
                endpointGeneration: rawEngine.endpointGeneration,
                bindingRevision: session.bindingRevision,
                abortSignal: session.signal,
                projectionStores: rawEngine.projectionStores,
                projectionWriter: rawEngine.projectionWriter,
                nativeCodec: rawEngine.nativeCodec,
                mobile: rawEngine.mobile
            })
        try {
            const uploadLockKey = `${curCore.libraryId}::${curCore.endpointGeneration}`
            const database = await db.openDB()
            const drainQueueNow = async () => {
                try {
                    return await syncScheduler.drainUploads(uploadLockKey, async lock => {
                        return await processBookUploadQueue(database, curEngine.repo, curEngine.store, curCore, {
                            signal: lock.signal,
                            assertHeld: lock.assertHeld,
                            commitBookAsset: db.setSyncBookAsset
                        })
                    })
                } catch (err) {
                    if (err?.code === 'SYNC_SCOPE_CHANGED') throw err
                    console.warn('[Sync] Deferred resumable book upload queue:', err?.message || err)
                    return { remaining: 1, completed: 0, failed: 1, failedCount: 0, failedJobs: [] }
                }
            }
            let uploadQueueRes = { remaining: 0, completed: 0, failed: 0, failedCount: 0, failedJobs: [] }
            if (!runOpts.hotOnly) {
                uploadQueueRes = await drainQueueNow()
            }
            let result = await curEngine.sync({ hotOnly: runOpts.hotOnly, bookGen: runOpts.bookGen, force: runOpts.force })
            if (!result.success) return result
            const uploadSummary = (runOpts.hotOnly && !result.cold)
                ? { activeCount: 0, failedCount: 0, failedJobs: [] }
                : await getBookUploadSummary(database, curCore)
            const extraPartialReasons = [...(result.partialReasons || [])]
            if (result.cold && uploadSummary.activeCount > 0 && !extraPartialReasons.includes('book_upload_pending')) {
                extraPartialReasons.push('book_upload_pending')
            }
            if (result.cold && (uploadSummary.failedCount > 0 || uploadQueueRes.failed > 0) && !extraPartialReasons.includes('book_upload_failed')) {
                extraPartialReasons.push('book_upload_failed')
            }
            if (result.cold && (uploadSummary.activeCount > 0 || uploadSummary.failedCount > 0 || uploadQueueRes.failed > 0)) {
                result = { ...result, complete: false, status: 'partial', partialReasons: extraPartialReasons }
            }
            if (result.cold && db.reclaimUnusedBookSnapshot) {
                await processSnapshotCleanupQueue(database, db.reclaimUnusedBookSnapshot)
            }
            session.assertActive(await rawEngine.repo.ensureMeta())
            const projection = result.projection
            if (result.appliedEntities) db.invalidateReadingStatsCache()
            await applySyncSettingsMirror(database)
            const books = new Map((projection?.booksMeta || []).map(book => [book.id, book]))
            const progressDivergences = (projection?.progressDivergences || []).flatMap(entry => {
                const [winner, alternate] = entry.candidates
                if (!alternate) return []
                return [{ ...entry, title: books.get(entry.bookId)?.title, winnerFraction: winner.value.fraction,
                    alternateFraction: alternate.value.fraction, alternateProgress: alternate.value,
                    alternatePositionDot: { actor: alternate.actor, seq: alternate.seq } }]
            })
            session.assertActive(await rawEngine.repo.ensureMeta())
            stepProgress(t('syncEngine.progress.done'), 'done')
            return {
                ...result,
                bindingRevision: session.bindingRevision,
                pendingBookUploads: uploadSummary.activeCount,
                failedBookUploads: uploadSummary.failedCount,
                failedBookUploadJobs: uploadSummary.failedJobs,
                stats: { appliedPacks: result.appliedPacks, published: result.published, removed: result.removed },
                deletedBookIds: projection?.retiredBookIds || [], progressDivergences, timestamp: Date.now()
            }
        } finally {
            session.close()
        }
    }, { onProgress, provider, hotOnly, bookGen, force, constraintKey })
}

/**
 * 5. Auto-Generate Comprehensive Human-Readable Markdown Reading & Sync Report
 * Covers: Client status, reading stats, daily book-by-book register, shelf items, and notes
 */
export const generateReadingSummaryMarkdown = (payload) => {
    if (!payload || typeof payload !== 'object') return ''
    const locale = getLocale()
    const syncTime = new Date(payload.updatedAt || Date.now()).toLocaleString(locale)
    const device = payload.deviceName || t('syncEngine.defaultDeviceName')
    const books = Array.isArray(payload.booksMeta) ? payload.booksMeta : []
    const sessions = Array.isArray(payload.readingSessions) ? payload.readingSessions : []
    const highlights = Array.isArray(payload.highlights) ? payload.highlights : []
    const customLists = Array.isArray(payload.customLists) ? payload.customLists : []

    // Sum durations canonically across activeIntervals union (S8 alignment with app stats),
    // falling back to activeDurationSeconds / durationSeconds when intervals are absent.
    const normalizeSessionForSummary = s => {
        if (!s || s.activeDurationSeconds === 0) return null
        const normIntervals = Array.isArray(s.activeIntervals) ? mergeSessionIntervals(s.activeIntervals) : []
        const dur = normIntervals.length > 0 ? calculateIntervalUnionSeconds(normIntervals) : getSessionDur(s)
        if (dur <= 0) return null
        return {
            ...s,
            activeIntervals: normIntervals,
            activeDurationSeconds: dur,
            durationSeconds: dur
        }
    }

    const bookReadSessions = new Map()
    const bookListenSessions = new Map()
    const allBookIdsInSessions = new Set()

    sessions.forEach(rawSess => {
        const s = normalizeSessionForSummary(rawSess)
        if (!s) return
        const bId = s.bookId || 'unknown'
        allBookIdsInSessions.add(bId)
        const targetMap = (s.isListening || s.kind === 'listen') ? bookListenSessions : bookReadSessions
        if (!targetMap.has(bId)) targetMap.set(bId, [])
        targetMap.get(bId).push(s)
    })

    const bookSessionReadingMap = new Map()
    for (const [bId, list] of bookReadSessions.entries()) {
        bookSessionReadingMap.set(bId, computeActiveSessionSeconds(list))
    }
    const bookSessionListenMap = new Map()
    for (const [bId, list] of bookListenSessions.entries()) {
        bookSessionListenMap.set(bId, computeActiveSessionSeconds(list))
    }

    const accountedBookIds = new Set()
    let totalSecs = 0
    let totalListenSecs = 0

    books.forEach(b => {
        if (!b) return
        const bId = b.id || b.stableKey
        if (bId) accountedBookIds.add(bId)
        const sessRead = bId ? (bookSessionReadingMap.get(bId) || 0) : 0
        const sessListen = bId ? (bookSessionListenMap.get(bId) || 0) : 0
        totalSecs += Math.max(b.totalReadingSeconds || 0, sessRead)
        totalListenSecs += Math.max(b.totalListeningSeconds || 0, sessListen)
    })

    for (const bId of allBookIdsInSessions) {
        if (!accountedBookIds.has(bId)) {
            totalSecs += (bookSessionReadingMap.get(bId) || 0)
            totalListenSecs += (bookSessionListenMap.get(bId) || 0)
        }
    }

    const totalHours = (totalSecs / 3600).toFixed(1)
    const totalListenHours = (totalListenSecs / 3600).toFixed(1)
    const finishedBooks = books.filter(b => b.readingStatus === 'finished')
    const readingBooks = books.filter(b => b.readingStatus === 'reading')

    let md = t('syncEngine.report.title')
    md += t('syncEngine.report.generatedBy')
    md += t('syncEngine.report.metaLine', { syncTime, device, version: payload.version || 2 })

    md += t('syncEngine.report.overviewHeading')
    md += t('syncEngine.report.overviewBooks', { total: books.length, finished: finishedBooks.length, reading: readingBooks.length })
    md += t('syncEngine.report.overviewReadingTime', { hours: totalHours, minutes: Math.round(totalSecs / 60) })
    if (totalListenSecs > 0) {
        md += t('syncEngine.report.overviewListenTime', { hours: totalListenHours, minutes: Math.round(totalListenSecs / 60) })
    }
    md += t('syncEngine.report.overviewNotes', { count: highlights.length })
    md += t('syncEngine.report.overviewSessions', { count: sessions.length })

    // Daily Reading Book-by-Book Register
    md += t('syncEngine.report.dailyHeading')
    md += t('syncEngine.report.dailyDesc')
    md += t('syncEngine.report.dailyTableHeader')

    const dateMap = new Map()
    sessions.forEach(s => {
        if (!s) return
        const d = s.date || (s.startTime ? new Date(s.startTime).toISOString().slice(0, 10) : t('syncEngine.report.unknownDate'))
        if (!dateMap.has(d)) dateMap.set(d, [])
        dateMap.get(d).push(s)
    })

    const sortedDates = Array.from(dateMap.keys()).sort((a, b) => b.localeCompare(a))
    if (sortedDates.length === 0) {
        md += t('syncEngine.report.dailyEmptyRow')
    } else {
        const listSep = t('syncEngine.report.listSep')
        sortedDates.slice(0, 60).forEach(d => {
            const daySess = dateMap.get(d).map(normalizeSessionForSummary).filter(Boolean)
            if (daySess.length === 0) return
            const bookSessMap = new Map()
            const bookAuthorMap = new Map()
            daySess.forEach(s => {
                const title = s.bookTitle || t('syncEngine.report.unknownTitle')
                const author = s.bookAuthor || ''
                if (!bookSessMap.has(title)) bookSessMap.set(title, [])
                bookSessMap.get(title).push(s)
                if (author) bookAuthorMap.set(title, author)
            })
            const dayTotalSecs = computeActiveSessionSeconds(daySess)
            const bookTitles = Array.from(bookSessMap.entries()).map(([bookName, sessList]) => {
                const sec = computeActiveSessionSeconds(sessList)
                const mins = Math.round(sec / 60)
                const durStr = mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60}m` : `${mins}m`
                return `${t('syncEngine.report.quotedTitle', { title: bookName })}(${durStr})`
            }).join(listSep)
            const authors = Array.from(new Set(Array.from(bookAuthorMap.values()).filter(Boolean))).join(listSep) || '-'
            const totalMins = Math.round(dayTotalSecs / 60)
            const dayDurStr = totalMins >= 60 ? t('syncEngine.report.durationHoursMins', { hours: Math.floor(totalMins / 60), mins: totalMins % 60 }) : t('syncEngine.report.durationMins', { mins: totalMins })
            md += `| ${d} | ${bookTitles} | ${authors} | ${dayDurStr} | ${t('syncEngine.report.sessionCount', { count: daySess.length })} |\n`
        })
        if (sortedDates.length > 60) {
            md += t('syncEngine.report.truncatedDates', { count: sortedDates.length - 60 })
        }
    }
    md += `\n`

    // Bookshelf
    md += t('syncEngine.report.shelfHeading')
    md += t('syncEngine.report.shelfTableHeader')
    const statusLabels = {
        unread: t('status.unread'),
        want_to_read: t('status.wantToRead'),
        reading: t('status.reading'),
        on_hold: t('status.onHold'),
        finished: t('status.finished')
    }
    books.forEach(b => {
        const title = b.customTitle || b.title || t('syncEngine.report.unknownTitle')
        const author = b.customAuthor || b.author || '-'
        const fmt = (b.format || 'doc').toUpperCase()
        const st = statusLabels[b.readingStatus] || t('status.unread')
        const rating = b.rating != null ? `${b.rating} ★` : '-'
        const tags = Array.isArray(b.tags) && b.tags.length ? b.tags.join(', ') : '-'
        const dur = Math.round((b.totalReadingSeconds || 0) / 60)
        const durStr = dur >= 60 ? `${Math.floor(dur / 60)}h${dur % 60}m` : `${dur}m`
        const frac = Math.round(((b.progress?.fraction || 0) * 100))
        md += `| ${t('syncEngine.report.catalogTitle', { title })} | ${author} | ${fmt} | ${st} | ${rating} | ${tags} | ${durStr} | ${frac}% |\n`
    })
    md += `\n`

    // Custom Lists
    if (customLists.length > 0) {
        md += t('syncEngine.report.listsHeading')
        customLists.forEach(l => {
            const bCount = Array.isArray(l.bookIds) ? l.bookIds.length : 0
            md += t('syncEngine.report.listItem', { name: l.name || t('syncEngine.report.unnamedList'), count: bCount })
        })
        md += `\n`
    }

    // Highlights excerpt
    if (highlights.length > 0) {
        md += t('syncEngine.report.highlightsHeading')
        const sortedHl = [...highlights].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 20)
        sortedHl.forEach(h => {
            const bTitle = h.bookTitle ? t('syncEngine.report.quotedTitle', { title: h.bookTitle }) : ''
            const chap = h.chapterTitle ? ` · ${h.chapterTitle}` : ''
            const date = h.createdAt ? new Date(h.createdAt).toLocaleDateString(locale) : ''
            md += `> ${h.text || ''}\n\n`
            if (h.note) {
                md += t('syncEngine.report.noteLabel', { note: h.note })
            }
            md += t('syncEngine.report.sourceLine', { source: `${bTitle}${chap}`, date })
        })
    }

    return md
}

if (typeof window !== 'undefined') {
    window.syncEngine = {
        exportSyncPayload,
        mergeSyncData,
        applyMergedPayload,
        uploadBookAssetResumable,
        executeSyncLifecycle,
        generateReadingSummaryMarkdown
    }
}
