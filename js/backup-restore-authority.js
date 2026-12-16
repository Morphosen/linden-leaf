import { t } from './i18n.js'
import { contentIdentityRelation, identityHashes } from './document-identity.js'
import { SYNC_STORAGE_KEYS } from './sync-config-contract.js'
import { canonicalJson, fieldValues } from './sync-v3/kernel.js'
import { normalizeTombstoneTypeCanonical, runIdbTx } from './sync-v3/repository.js'
import {
    buildSettingsPatch,
    makeBookKey, makeBookmarkKey, makeCustomListKey, makeHighlightKey, makeListMemberKey,
    makePdfDrawingKey, makePortalKey, makeProgressKey, makeReadingPresetKey, makeSessionKey, makeSettingsKey,
    resolvePdfDrawingVersionKey,
} from './sync-v3/domain.js'

const idbRequest = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Restore read failed'))
})

export const computeRecordRevision = (rec) => {
    if (!rec || typeof rec !== 'object') return String(rec)
    const summary = {}
    for (const k of Object.keys(rec).sort()) {
        if (k === '_preserveUpdatedAt') continue
        const v = rec[k]
        if (typeof Blob !== 'undefined' && v instanceof Blob) {
            summary[k] = `[blob:${v.size || 0}:${v.type || ''}]`
        } else if (typeof ArrayBuffer !== 'undefined' && (v instanceof ArrayBuffer || ArrayBuffer.isView(v))) {
            summary[k] = `[binary:${v.byteLength || 0}]`
        } else {
            summary[k] = v
        }
    }
    try {
        return JSON.stringify(summary)
    } catch (_) {
        return String(rec.updatedAt || rec.createdAt || rec.deletedAt || '')
    }
}

export const RESTORE_TOMBSTONE_STORES = Object.freeze({
    book: 'books',
    highlight: 'highlights',
    bookmark: 'bookmarks',
    reading_session: 'reading_sessions',
    chapter_translation: 'chapter_translations',
    pdf_drawing: 'pdf_drawings',
    custom_list: 'custom_lists',
    portal: 'portals'
})
export const RESTORE_STORES = [...Object.values(RESTORE_TOMBSTONE_STORES), 'book_files', 'settings', 'deleted_records']
export const restoreRecordTime = record => record?.updatedAt || record?.addedAt || record?.createdAt
    || record?.startTime || record?.modified_time || 0

export function matchesRestoreBook(tombstone, book) {
    if (tombstone?.type !== 'book' || !book?.id) return false
    const id = String(tombstone.id || '')
    const stableKey = String(tombstone.stableKey || '')
    const documentHash = tombstone.documentHash || (id.startsWith('docHash:') && id.slice(8))
        || (stableKey.startsWith('hash:') && stableKey.slice(5)) || null
    const identity = { ...tombstone, documentHash }
    const relation = contentIdentityRelation(identity, book)
    if (relation !== 'unknown' || identityHashes(identity).length) return relation === 'same'
    if ((tombstone.format && book.format && tombstone.format !== book.format)
        || (tombstone.size && book.size && tombstone.size !== book.size)) return false
    return id === String(book.id) || stableKey === `id:${book.id}` || (book.stableKey && id === `key:${book.stableKey}`)
}

const RESTORE_SYNC_FIELDS = Object.freeze({
    highlights: 'highlights',
    bookmarks: 'bookmarks',
    reading_sessions: 'readingSessions',
    chapter_translations: 'chapterTranslations',
    pdf_drawings: 'pdfDrawings',
    custom_lists: 'customLists',
    portals: 'portals'
})

const RESTORE_REMOVE_ENTITY = Object.freeze({
    books: makeBookKey,
    highlights: makeHighlightKey,
    bookmarks: makeBookmarkKey,
    reading_sessions: makeSessionKey,
    custom_lists: makeCustomListKey,
    portals: makePortalKey
})

export const coalesceRestoreEntries = entries => {
    const byKey = new Map()
    for (const entry of entries) {
        if (!entry?.store) continue
        const id = canonicalJson([entry.store, entry.key])
        const first = byKey.get(id)
        byKey.set(id, first ? { ...entry, beforeImage: first.beforeImage, hadBefore: first.hadBefore } : entry)
    }
    return [...byKey.values()]
}

const restoreSyncEntries = journal => coalesceRestoreEntries(journal.entries || []).filter(({ store, key }) =>
    store === 'books' || store === 'deleted_records' || (store === 'settings' && key === 'readerSettings')
    || Object.hasOwn(RESTORE_SYNC_FIELDS, store))

async function readRestoreSyncRows(tx, entries) {
    return await Promise.all(entries.map(async entry => {
        const row = await idbRequest(tx.objectStore(entry.store).get(entry.key))
        const changed = entry.afterAction === 'delete' ? row != null
            : row == null || computeRecordRevision(row) !== entry.afterRevision
        if (changed) throw new Error(t('backupError.concurrentChange'))
        return row
    }))
}

const isBookAliasTombstone = id => typeof id === 'string' && (id.startsWith('key:') || id.startsWith('docHash:'))

const parsePdfDrawingDescriptor = (id, original) => {
    const documentHash = original?.documentHash || null
    const blobRevision = original?.blobRevision || null
    const versionKeyFallback = original?.versionKey || null
    if (original?.bookId && original.pageIndex != null) {
        const verKey = resolvePdfDrawingVersionKey({ documentHash, blobRevision }) !== 'default'
            ? resolvePdfDrawingVersionKey({ documentHash, blobRevision })
            : (versionKeyFallback || 'default')
        return { bookId: original.bookId, documentHash, blobRevision, versionKey: verKey, pageIndex: original.pageIndex }
    }
    const raw = typeof id === 'string' ? id : ''
    const pageMatch = raw.match(/^(.+)_(?:page|drawing)_(\d+)$/)
    if (!pageMatch) return null
    const pageIndex = Number(pageMatch[2])
    let prefix = pageMatch[1]
    let parsedDh = documentHash
    let parsedRev = blobRevision
    const dhMatch = prefix.match(/^(.+)_dh_(.+)$/)
    if (dhMatch) {
        prefix = dhMatch[1]
        if (!parsedDh) parsedDh = dhMatch[2]
    } else {
        const revMatch = prefix.match(/^(.+)_orig_(.+?)_rev_(.+)$/) || prefix.match(/^(.+)_rev_(.+)$/)
        if (revMatch) {
            prefix = revMatch[1]
            if (!parsedRev) parsedRev = revMatch[revMatch.length - 1]
        }
    }
    if (!prefix) return null
    const resolved = resolvePdfDrawingVersionKey({ documentHash: parsedDh, blobRevision: parsedRev })
    const versionKey = resolved !== 'default' ? resolved : (versionKeyFallback || 'default')
    return { bookId: prefix, documentHash: parsedDh, blobRevision: parsedRev, versionKey, pageIndex }
}

const restoreEntityRemoval = (entityKey, keep = []) => ({
    entityKey,
    tombstone: true,
    patch: state => ({
        patch: Object.fromEntries([...new Set(['presence', ...state.P.map(dot => dot[2])])]
            .filter(field => !keep.includes(field)).map(field => [field, ['remove']]))
    })
})

async function prepareRestoreSyncChanges(tx, journal, entries, rows, { buildBookCrdtOperations, buildTranslationParagraphOps }) {
    const payload = {}
    const operations = []
    const guards = []
    const hasSyncEntities = tx.objectStoreNames.contains('sync_entities')
    const coreMeta = tx.objectStoreNames.contains('sync_meta')
        ? await idbRequest(tx.objectStore('sync_meta').get('core_meta'))
        : null
    const epoch = coreMeta?.epoch ?? 1
    const getEntitiesForBookGen = async (kind, bookGen) => {
        if (!hasSyncEntities || !bookGen) return []
        const entStore = tx.objectStore('sync_entities')
        const raw = entStore.indexNames.contains('bookGen')
            ? await idbRequest(entStore.index('bookGen').getAll(String(bookGen)))
            : await idbRequest(entStore.getAll())
        return (raw || []).filter(rec => rec && rec.kind === kind && (rec.epoch ?? 1) === epoch && rec.bookGen === String(bookGen))
    }
    const remove = async (store, id, original) => {
        if (store === 'books' && (!id || isBookAliasTombstone(String(id)))) return
        if (Object.hasOwn(RESTORE_REMOVE_ENTITY, store)) {
            operations.push(restoreEntityRemoval(RESTORE_REMOVE_ENTITY[store](id), store === 'books' ? ['coreMeta'] : []))
        }
        if (store === 'pdf_drawings') {
            const desc = parsePdfDrawingDescriptor(id, original)
            if (desc?.bookId && desc.pageIndex != null) {
                operations.push({
                    entityKey: makePdfDrawingKey(desc.bookId, desc.versionKey, desc.pageIndex),
                    patch: { branch: ['put', { strokes: [], cleared: true }] }
                })
                const matches = (await getEntitiesForBookGen('pdf_drawing', desc.bookId))
                    .filter(rec => rec.tuple[3] === String(desc.pageIndex) && rec.tuple[2] === desc.versionKey)
                for (const rec of matches) {
                    operations.push({ entityKey: rec.tuple, patch: { branch: ['put', { strokes: [], cleared: true }] } })
                }
            }
        }
        if (store === 'chapter_translations') {
            if (original?.bookId && Array.isArray(original.paragraphs)) {
                operations.push(...buildTranslationParagraphOps(original, true))
            } else {
                const raw = typeof id === 'string' ? id : ''
                const sep = raw.indexOf('::')
                const bookId = original?.bookId || (sep > 0 ? raw.slice(0, sep) : '')
                const chapterKey = original?.chapterKey || (sep > 0 ? raw.slice(sep + 2) : '')
                const matches = (await getEntitiesForBookGen('chapter_translation', bookId)).filter(rec => {
                    if (original?.variantKey && rec.tuple[2] === original.variantKey) return true
                    if (!chapterKey) return true
                    const meta = fieldValues(rec, 'variantMeta')[0]?.value
                    return meta?.chapterSourceKey === chapterKey || rec.tuple[2] === chapterKey
                })
                for (const rec of matches) {
                    operations.push({
                        entityKey: rec.tuple,
                        patch: { variantMeta: ['remove', null], human: ['remove', null], machine: ['remove', null] }
                    })
                }
            }
        }
        if (store === 'custom_lists') {
            const memberBookIds = new Set(original?.bookIds || [])
            for (const rec of await getEntitiesForBookGen('list_member', id)) {
                if (rec.tuple[3]) memberBookIds.add(rec.tuple[3])
            }
            for (const bookId of memberBookIds) operations.push(restoreEntityRemoval(makeListMemberKey(id, bookId)))
        }
    }
    for (const [index, entry] of entries.entries()) {
        const { store, key, beforeImage } = entry
        const row = rows[index]
        if (row == null) await remove(store, key, beforeImage)
        else if (store === 'deleted_records') {
            const type = normalizeTombstoneTypeCanonical(row.type || row.recordType)
            if (!Object.hasOwn(RESTORE_TOMBSTONE_STORES, type) || !row.id) continue
            const affectedStore = RESTORE_TOMBSTONE_STORES[type]
            if (affectedStore === 'books' && isBookAliasTombstone(String(row.id))) continue
            if (!tx.objectStoreNames.contains(affectedStore)) continue
            const current = await idbRequest(tx.objectStore(affectedStore).get(row.id))
            if (current == null) {
                guards.push({ store: affectedStore, key: row.id, afterAction: 'delete' })
                await remove(affectedStore, row.id, row)
            }
        } else if (store === 'settings') payload.settings = row.value
        else if (store === 'books') {
            if (computeRecordRevision(beforeImage) === entry.afterRevision) continue
            operations.push(...buildBookCrdtOperations(key, row, beforeImage))
            if (row.progress && computeRecordRevision(row.progress) !== computeRecordRevision(beforeImage?.progress)) {
                operations.push({
                    entityKey: makeProgressKey(key, row.progress.blobRevision || row.blobRevision || 'default'),
                    patch: { position: ['put', row.progress] }
                })
            }
        } else {
            const field = RESTORE_SYNC_FIELDS[store]
            if (computeRecordRevision(beforeImage) === entry.afterRevision) continue
            const records = payload[field] ??= []
            records.push(row)
            if (store === 'custom_lists') {
                for (const bookId of beforeImage?.bookIds || []) {
                    if (!row.bookIds?.includes(bookId)) operations.push(restoreEntityRemoval(makeListMemberKey(key, bookId)))
                }
            }
        }
    }
    const preferences = new Map((journal.localStorageEntries || []).map(entry => [entry.key, entry]))
    const advanced = preferences.get(SYNC_STORAGE_KEYS.advancedConfig)
    if (advanced?.afterValue != null) payload.advancedSettings = JSON.parse(advanced.afterValue)
    const presets = preferences.get(SYNC_STORAGE_KEYS.readingPresets)
    if (presets?.afterValue != null) {
        payload.readingPresets = JSON.parse(presets.afterValue).filter(preset => preset?.id)
        const currentIds = new Set(payload.readingPresets.map(preset => preset.id))
        let previous = []
        try { previous = JSON.parse(presets.beforeValue) || [] } catch (_) {}
        for (const preset of Array.isArray(previous) ? previous : []) {
            if (preset?.id && !currentIds.has(preset.id)) operations.push(restoreEntityRemoval(makeReadingPresetKey(preset.id)))
        }
    }
    const shelf = {}
    const userName = preferences.get(SYNC_STORAGE_KEYS.userName)
    const palette = preferences.get(SYNC_STORAGE_KEYS.customPalette)
    if (userName?.afterValue != null) shelf.userName = userName.afterValue
    if (palette?.afterValue != null) shelf.customPalette = JSON.parse(palette.afterValue)
    if (Object.keys(shelf).length) operations.push({
        entityKey: makeSettingsKey('shelf'),
        patch: state => {
            const patch = buildSettingsPatch(state, shelf)
            return patch ? { patch } : null
        }
    })
    payload.bookSettingsOverrides = Object.fromEntries([...preferences].flatMap(([key, entry]) =>
        key.startsWith(SYNC_STORAGE_KEYS.bookSettingsPrefix) && entry.afterValue != null
            ? [[key.slice(SYNC_STORAGE_KEYS.bookSettingsPrefix.length), JSON.parse(entry.afterValue)]] : []))
    return { payload, operations, guards }
}

// Publish only the accepted restore changes. Keep the durable journal until
// the same transaction has written the corresponding v3 authority and dirty rows.
export async function commitRestoreAuthority(database, journalKey, repo, builders) {
    const readStores = [...RESTORE_STORES, 'sync_entities', 'sync_meta'].filter(name => database.objectStoreNames.contains(name))
    const { entries, changes, removedSnapshots } = await runIdbTx(database, readStores, 'readonly', async tx => {
        const journal = (await idbRequest(tx.objectStore('settings').get(journalKey)))?.value
        if (!journal) throw new Error(t('backupError.commitFailed'))
        const entries = restoreSyncEntries(journal)
        const rows = await readRestoreSyncRows(tx, entries)
        const removedSnapshots = new Set(coalesceRestoreEntries(journal.entries || []).flatMap(entry =>
            entry.store === 'book_files' && entry.afterAction === 'delete' && entry.beforeImage?.nativeSnapshotPath
                ? [entry.beforeImage.nativeSnapshotPath] : []))
        return { entries, removedSnapshots, changes: await prepareRestoreSyncChanges(tx, journal, entries, rows, builders) }
    })
    // Hashing note and ink blocks must run outside IndexedDB's transaction lifetime.
    const { operations, blocks } = await builders.prepareLegacySyncOperations(changes.payload, { includeShelf: false })
    const mutations = new Map([...changes.operations, ...operations].map(op => [canonicalJson(op.entityKey), op]))
    const stores = [...RESTORE_STORES, 'content_blocks', 'sync_entities', 'sync_dirty', 'sync_meta']
    await runIdbTx(database, stores, 'readwrite', async tx => {
        await readRestoreSyncRows(tx, [...entries, ...changes.guards])
        for (const block of blocks) tx.objectStore('content_blocks').put(block)
        const committed = await repo.enqueueMutationInTx(tx, [...mutations.values()])
        if ((changes.payload.pdfDrawings || []).length > 0 && tx.objectStoreNames.contains('pdf_drawings')) {
            const drawStore = tx.objectStore('pdf_drawings')
            const mutatedByKey = new Map((committed?.results || []).map(item => [item.entityKey, item]))
            for (const drawing of changes.payload.pdfDrawings) {
                const pageKey = canonicalJson(makePdfDrawingKey(drawing.bookId, resolvePdfDrawingVersionKey(drawing), drawing.pageIndex))
                const preparedStrokes = mutations.get(pageKey)?.patch?.branch?.[1]?.strokes ?? drawing.strokes ?? []
                const mutated = mutatedByKey.get(pageKey)
                const nextDrawing = { ...drawing, syncStrokes: preparedStrokes }
                if (mutated && committed?.core) {
                    nextDrawing.inkObservation = {
                        entityKey: pageKey,
                        libraryId: committed.core.libraryId,
                        epoch: committed.core.epoch,
                        sourceDrawingId: drawing.id,
                        observedDotsByField: { branch: mutated.newDots },
                        syncStrokes: preparedStrokes
                    }
                } else {
                    delete nextDrawing.inkObservation
                }
                drawStore.put(nextDrawing)
            }
        }
        tx.objectStore('settings').delete(journalKey)
    })
    return removedSnapshots
}
