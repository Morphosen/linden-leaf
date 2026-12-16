// js/sync-v3/projector.js
// Materializes EP-SCK+ Sync v3 entities into local IndexedDB projection stores
// using a persistent dependency graph (sync_dep_edges) and orphan store (sync_orphan_items).

import { buildPdfDrawingKey } from '../reading-data.js'
import { canonicalJson, indexValidatedFields, parseEntityKey } from './kernel.js'
import { classifyBookAvailability, collectAssetReferences, hydrateInkStroke, hydrateNoteState } from './assets.js'
import { encodeInkBranch, needInkEvents } from './ink.js'
import {
    isEntityTombstoned,
    makePdfDrawingKey,
    projectEntityMap,
    projectPdfDrawingBranches,
    sanitizeSettingsForSync,
    sameProgressDocument,
    selectMatchingProgress
} from './domain.js'
import { idbReq, readInkEvents } from './repository.js'
import { clearScopeStoresInTx, drainDepDirtyInTx, enqueueSnapshotCleanupInTx, getLocallyHiddenBookIdsInTx, recordPendingSettingsMirrorInTx } from './local-state.js'

const DEP_INDEX_VERSION = 3

const drawingMetaFromVersion = versionKey => {
    if (typeof versionKey === 'string' && versionKey.startsWith('dh:')) {
        return { isDhKey: true, vMeta: { documentHash: versionKey.slice(3) } }
    }
    const isRev = Boolean(versionKey && versionKey !== 'default')
    return { isDhKey: false, vMeta: isRev ? { blobRevision: versionKey } : {} }
}

export function pdfInkProjectionRecord(meta, projection, core, pageKey) {
    const { bookId, pageIndex, ...identity } = meta
    const id = buildPdfDrawingKey(bookId, pageIndex, identity)
    const inkObservation = {
        entityKey: pageKey,
        libraryId: core?.libraryId || 'linden',
        epoch: core?.epoch || 1,
        sourceDrawingId: id,
        observedDotsByField: { branch: projection.observed }
    }
    const record = {
        id,
        bookId,
        pageIndex,
        ...identity,
        strokes: projection.strokes,
        cleared: Boolean(projection.cleared),
        updatedAt: Date.now(),
        inkObservation
    }
    if (projection.order) {
        inkObservation.branch = encodeInkBranch(projection.order.map(key => JSON.parse(key).slice(1)))
    } else {
        record.syncStrokes = projection.rawStrokes || projection.strokes
        inkObservation.syncStrokes = record.syncStrokes
    }
    return record
}

const LOCAL_BOOK_FIELDS = [
    'coverBlob',
    'blob',
    'nativePath',
    'filePath',
    'nativeSnapshotPath',
    'nativeSnapshotRevision',
    'nativeSnapshotOrigin',
    'nativeSnapshotSize',
    'nativeSnapshotOnly',
    'directReadOnly',
    'sourceDescriptor',
    'isRecentOnly',
    'lastOpenedAt'
]

const DETACHED_FILE_PREFIX = 'detached:'

function bookFileVersion(rec) {
    return {
        documentHash: rec?.sourceDescriptor?.documentHash || rec?.documentHash || null,
        blobRevision: rec?.sourceDescriptor?.revision || rec?.blobRevision || null
    }
}

function bookFileMatchesVersion(fileRec, targetMeta) {
    if (!fileRec || !targetMeta) return false
    const fv = bookFileVersion(fileRec)
    const targetHash = targetMeta.documentHash || null
    const targetRev = targetMeta.blobRevision || null
    if (targetHash) return Boolean(fv.documentHash && fv.documentHash === targetHash)
    if (targetRev && targetRev !== 'default' && targetRev !== 'v_native') {
        if (!fv.blobRevision || fv.blobRevision !== targetRev) return false
        if (targetMeta.revisionOrigin || fileRec.revisionOrigin) {
            return Boolean(targetMeta.revisionOrigin && fileRec.revisionOrigin && targetMeta.revisionOrigin === fileRec.revisionOrigin)
        }
        return true
    }
    return false
}

function makeDetachedFileKey(bookId, fileRec, seq = 0) {
    const fv = bookFileVersion(fileRec)
    const ver = fv.documentHash || fv.blobRevision || `${Date.now()}_${seq}`
    return `${DETACHED_FILE_PREFIX}${bookId}:${ver}`
}

async function rebindLocalBookFilesInTx(fileStore, ftStore, remoteBooks) {
    const allFiles = await idbReq(fileStore.getAll()) || []
    const activeById = new Map()
    const detachedByHash = new Map()
    const registerDetached = row => {
        const hash = bookFileVersion(row).documentHash
        if (!hash) return
        if (!detachedByHash.has(hash)) detachedByHash.set(hash, [])
        detachedByHash.get(hash).push(row)
    }
    for (const row of allFiles) {
        if (!row?.id) continue
        const idStr = String(row.id)
        if (idStr.startsWith(DETACHED_FILE_PREFIX)) {
            registerDetached(row)
        } else {
            activeById.set(idStr, row)
        }
    }

    const activeBookIds = new Set(remoteBooks.map(b => String(b.id)))
    const detachedMismatchedIds = new Set()
    const reattachedFiles = new Map()
    let seq = 0

    // Detach active files whose book is no longer in the restored/replaced library
    for (const [idStr, activeFile] of [...activeById.entries()]) {
        if (activeBookIds.has(idStr)) continue
        const detId = makeDetachedFileKey(idStr, activeFile, ++seq)
        const detachedRow = { ...activeFile, id: detId, detachedForBookId: idStr, detachedAt: Date.now() }
        fileStore.put(detachedRow)
        fileStore.delete(activeFile.id)
        if (ftStore) ftStore.delete(activeFile.id)
        activeById.delete(idStr)
        registerDetached(detachedRow)
    }

    // Rebind active files strictly by version match for every book in target library
    for (const remoteBook of remoteBooks) {
        const idStr = String(remoteBook.id)
        const activeFile = activeById.get(idStr)
        if (activeFile && !bookFileMatchesVersion(activeFile, remoteBook)) {
            const detId = makeDetachedFileKey(idStr, activeFile, ++seq)
            const detachedRow = { ...activeFile, id: detId, detachedForBookId: idStr, detachedAt: Date.now() }
            fileStore.put(detachedRow)
            fileStore.delete(activeFile.id)
            if (ftStore) ftStore.delete(activeFile.id)
            activeById.delete(idStr)
            detachedMismatchedIds.add(idStr)
            registerDetached(detachedRow)
        }
        if (!activeById.has(idStr) && remoteBook.documentHash) {
            const candidates = detachedByHash.get(remoteBook.documentHash) || []
            const chosen = candidates.find(c => c.detachedForBookId === idStr) || candidates[0] || null
            if (chosen) {
                const { detachedForBookId: _forId, detachedAt: _at, ...rest } = chosen
                const attached = { ...rest, id: remoteBook.id }
                fileStore.put(attached)
                if (chosen.detachedForBookId === idStr) fileStore.delete(chosen.id)
                activeById.set(idStr, attached)
                reattachedFiles.set(idStr, attached)
                detachedMismatchedIds.delete(idStr)
            }
        }
    }

    return {
        localFileIds: new Set(activeById.keys()),
        detachedMismatchedIds,
        reattachedFiles
    }
}

export function readLocalBookState(existing, { binaryOnly = false } = {}) {
    if (!existing || typeof existing !== 'object') return {}
    const local = {}
    for (const field of LOCAL_BOOK_FIELDS) {
        if (binaryOnly && field === 'lastOpenedAt') continue
        if (existing[field] !== undefined) local[field] = existing[field]
    }
    if (existing.size !== undefined) local.size = existing.size
    if (existing.fileSize !== undefined) local.fileSize = existing.fileSize
    if (existing.pageCount !== undefined) local.pageCount = existing.pageCount
    if (binaryOnly) return local
    if (existing.addedAt !== undefined) local.addedAt = existing.addedAt
    if (existing.totalReadingSeconds !== undefined) local.totalReadingSeconds = existing.totalReadingSeconds
    if (existing.lastReadAt !== undefined) local.lastReadAt = existing.lastReadAt
    if (existing.updatedAt !== undefined) local.updatedAt = existing.updatedAt
    if (existing.title !== undefined) local.title = existing.title
    if (existing.author !== undefined) local.author = existing.author
    if (existing.progressEntries !== undefined) local.progressEntries = existing.progressEntries
    return local
}

export function projectBookMetadata(remoteBook, localState = {}, {
    docIdentity = {},
    progress = null,
    progressEntries = [],
    hasLocal = false,
    libraryId = null,
    now = Date.now()
} = {}) {
    const merged = {
        ...remoteBook,
        ...docIdentity,
        title: remoteBook.customTitle || remoteBook.title || localState?.title || '',
        author: remoteBook.customAuthor || remoteBook.author || localState?.author || '',
        addedAt: remoteBook.addedAt ?? localState?.addedAt ?? 0,
        ...(remoteBook.size !== undefined ? { size: remoteBook.size } : (localState?.size !== undefined ? { size: localState.size } : {})),
        ...(remoteBook.fileSize !== undefined ? { fileSize: remoteBook.fileSize } : (localState?.fileSize !== undefined ? { fileSize: localState.fileSize } : {})),
        ...(remoteBook.pageCount !== undefined ? { pageCount: remoteBook.pageCount } : (localState?.pageCount !== undefined ? { pageCount: localState.pageCount } : {})),
        hasLocalFile: Boolean(hasLocal),
        totalReadingSeconds: Math.max(localState?.totalReadingSeconds || 0, remoteBook.totalReadingSeconds || 0),
        progressEntries,
        lastReadAt: Math.max(localState?.lastReadAt || 0, progress?.updatedAt || 0),
        updatedAt: Math.max(localState?.updatedAt || 0, now)
    }
    for (const field of LOCAL_BOOK_FIELDS) {
        if (localState?.[field] !== undefined) merged[field] = localState[field]
    }
    if (progress) merged.progress = progress
    else delete merged.progress
    merged.availabilityState = classifyBookAvailability(merged, {
        hasLocalFile: Boolean(hasLocal),
        libraryId: libraryId || null
    })
    merged.isCloudOnly = merged.availabilityState !== 'local'
    return merged
}

export function extractEntityDeps(row, inkEvents = null) {
    if (!row?.key) return []
    const parsed = parseEntityKey(row.key)
    const kind = parsed.kind
    const genId = parsed.generationId
    const deps = []
    const add = (depKey, role) => {
        if (depKey) deps.push({ depKey, role })
    }

    if (kind === 'book') {
        add(`book:${genId}`, 'provides')
    } else if (kind === 'progress') {
        add(`book:${genId}`, 'peer')
    } else if (kind === 'tag_def') {
        add(`tag:${genId}`, 'provides')
    } else if (kind === 'book_tag') {
        add(`book:${genId}`, 'peer')
        if (parsed.subkey) add(`tag:${parsed.subkey}`, 'peer')
    } else if (kind === 'custom_list') {
        add(`list:${genId}`, 'provides')
    } else if (kind === 'list_member') {
        add(`list:${genId}`, 'peer')
        if (parsed.subkey) add(`book:${parsed.subkey}`, 'peer')
    } else if (kind === 'pdf_drawing') {
        const state = { V: row.V || [], P: row.P || [] }
        add(`book:${genId}`, 'requires')
        const pageNeeded = needInkEvents(new Map([[row.key, state]]), Number.MAX_SAFE_INTEGER).get(row.key)
        let pageInk = null
        if (inkEvents && pageNeeded?.size) {
            pageInk = new Map()
            for (const evKey of pageNeeded) {
                const ev = inkEvents.get(evKey)
                if (ev) pageInk.set(evKey, ev)
            }
        }
        for (const ref of collectAssetReferences(new Map([[row.key, state]]), pageInk ? { I: pageInk } : null)) {
            add(`block:${ref.digest}`, 'requires')
        }
    } else if (kind === 'highlight' || kind === 'bookmark' || kind === 'portal' || kind === 'chapter_translation') {
        const state = { V: row.V || [], P: row.P || [] }
        const fields = indexValidatedFields(state)
        if (kind === 'highlight') {
            const seenBookIds = new Set()
            for (const c of fields.get('bookRef') || []) if (c.value?.bookGen) seenBookIds.add(String(c.value.bookGen))
            for (const c of fields.get('anchor') || []) if (c.value?.bookId) seenBookIds.add(String(c.value.bookId))
            for (const bid of seenBookIds) add(`book:${bid}`, 'requires')
            for (const ref of collectAssetReferences(new Map([[row.key, state]]))) add(`block:${ref.digest}`, 'requires')
        } else if (kind === 'bookmark') {
            const seenBookIds = new Set()
            for (const c of fields.get('bookRef') || []) if (c.value?.bookGen) seenBookIds.add(String(c.value.bookGen))
            for (const bid of seenBookIds) add(`book:${bid}`, 'requires')
        } else if (kind === 'portal') {
            const seenBookIds = new Set()
            for (const c of fields.get('endpoints') || []) {
                if (c.value?.sourceBookId) seenBookIds.add(String(c.value.sourceBookId))
                if (c.value?.targetBookId) seenBookIds.add(String(c.value.targetBookId))
            }
            for (const bid of seenBookIds) add(`book:${bid}`, 'requires')
        } else {
            const vmList = fields.get('variantMeta') || []
            const vKey = parsed.version || vmList[0]?.value?.variantKey || 'default'
            add(`trans_group:${genId}::${vKey}`, 'peer')
            const chKeys = new Set()
            for (const c of vmList) {
                const chKey = c.value?.chapterSourceKey || c.value?.chapterKey || vKey
                if (chKey) chKeys.add(String(chKey))
            }
            if (chKeys.size === 0) chKeys.add(String(vKey))
            for (const chKey of chKeys) add(`trans_chapter:${genId}::${chKey}`, 'peer')
        }
    } else {
        add(`self:${row.key}`, 'peer')
    }

    const dedup = new Map()
    for (const d of deps) {
        dedup.set(`${d.depKey}\u0000${d.role}`, d)
    }
    return [...dedup.values()]
}

async function resolveAffectedClosure(tx, activeEpoch, seedKeys, downloadedDigests, { updatedRows = null, bookTransitions = null } = {}) {
    const depStore = tx.objectStore('sync_dep_edges')
    const entStore = tx.objectStore('sync_entities')
    const byEntity = depStore.index('byEntity')
    const byDep = depStore.index('byDep')
    const getByDep = async dk => (await idbReq(byDep.getAll(dk)) || []).filter(e => (e.epoch ?? 1) === activeEpoch)
    const getByEnt = async ek => (await idbReq(byEntity.getAll(ek)) || []).filter(e => (e.epoch ?? 1) === activeEpoch)

    const affectedEntityKeys = new Set(seedKeys)
    const writableEntityKeys = new Set(seedKeys)
    const requiresFanoutDeps = new Set()
    const bookPeerQueue = new Set()
    const listPeerQueue = new Set()
    const transPeerQueue = new Set()
    const readOnlyProvidesQueue = new Set()

    for (const digest of downloadedDigests) {
        requiresFanoutDeps.add(`block:${digest}`)
    }

    for (const ek of seedKeys) {
        const oldEdges = await getByEnt(ek)
        const memRow = updatedRows?.get(ek)
        const curRow = (memRow && memRow.key) ? memRow : await idbReq(entStore.get(ek))
        let rowInk = null
        if (curRow && (curRow.epoch ?? 1) === activeEpoch && curRow.kind === 'pdf_drawing' && tx.objectStoreNames.contains('sync_events')) {
            const needed = needInkEvents(new Map([[curRow.key, curRow]]), Number.MAX_SAFE_INTEGER).get(curRow.key)
            if (needed?.size) rowInk = await readInkEvents(tx.objectStore('sync_events'), needed)
        }
        const newEdges = (curRow && (curRow.epoch ?? 1) === activeEpoch) ? extractEntityDeps(curRow, rowInk) : []
        const newIdSet = new Set(newEdges.map(ne => `${ek}\u0000${ne.depKey}\u0000${ne.role}`))
        const oldIdSet = new Set(oldEdges.map(oe => oe.id))
        for (const oe of oldEdges) {
            if (!newIdSet.has(oe.id)) depStore.delete(oe.id)
        }
        for (const ne of newEdges) {
            const id = `${ek}\u0000${ne.depKey}\u0000${ne.role}`
            if (!oldIdSet.has(id)) {
                depStore.put({ id, entityKey: ek, depKey: ne.depKey, role: ne.role, epoch: activeEpoch })
            }
        }

        const kind = parseEntityKey(ek).kind
        const allEdges = [...oldEdges, ...newEdges]
        if (kind === 'book') {
            const trans = bookTransitions?.get(ek)
            const needsChildren = !trans || trans.presenceChanged || trans.docHashChanged
            for (const e of allEdges) {
                if (e.depKey.startsWith('book:')) {
                    if (needsChildren) requiresFanoutDeps.add(e.depKey)
                    bookPeerQueue.add(e.depKey)
                }
            }
        } else if (kind === 'progress' || kind === 'book_tag') {
            for (const e of allEdges) {
                if (e.depKey.startsWith('book:')) bookPeerQueue.add(e.depKey)
            }
        } else if (kind === 'tag_def') {
            for (const e of allEdges) {
                if (!e.depKey.startsWith('tag:')) continue
                for (const edge of await getByDep(e.depKey)) {
                    if (edge.role !== 'peer') continue
                    for (const ne of await getByEnt(edge.entityKey)) {
                        if (ne.depKey.startsWith('book:')) bookPeerQueue.add(ne.depKey)
                    }
                }
            }
        } else if (kind === 'custom_list') {
            for (const e of allEdges) {
                if (!e.depKey.startsWith('list:')) continue
                listPeerQueue.add(e.depKey)
                for (const edge of await getByDep(e.depKey)) {
                    if (edge.role !== 'peer') continue
                    for (const ne of await getByEnt(edge.entityKey)) {
                        if (ne.depKey.startsWith('book:')) bookPeerQueue.add(ne.depKey)
                    }
                }
            }
        } else if (kind === 'list_member') {
            for (const e of allEdges) {
                if (e.depKey.startsWith('list:')) listPeerQueue.add(e.depKey)
                else if (e.depKey.startsWith('book:')) bookPeerQueue.add(e.depKey)
            }
        } else if (kind === 'highlight' || kind === 'bookmark' || kind === 'portal' || kind === 'pdf_drawing') {
            for (const e of allEdges) {
                if (e.depKey.startsWith('book:')) readOnlyProvidesQueue.add(e.depKey)
            }
        } else if (kind === 'chapter_translation') {
            for (const e of allEdges) {
                if (e.depKey.startsWith('trans_group:') || e.depKey.startsWith('trans_chapter:')) {
                    transPeerQueue.add(e.depKey)
                }
            }
        }
    }

    for (const dk of requiresFanoutDeps) {
        for (const edge of await getByDep(dk)) {
            if (edge.role !== 'requires') continue
            affectedEntityKeys.add(edge.entityKey)
            writableEntityKeys.add(edge.entityKey)
            for (const ne of await getByEnt(edge.entityKey)) {
                if (ne.depKey.startsWith('book:')) readOnlyProvidesQueue.add(ne.depKey)
            }
        }
    }

    for (const dk of bookPeerQueue) {
        for (const edge of await getByDep(dk)) {
            if (edge.role === 'provides') {
                affectedEntityKeys.add(edge.entityKey)
                writableEntityKeys.add(edge.entityKey)
            } else if (edge.role === 'peer') {
                affectedEntityKeys.add(edge.entityKey)
                writableEntityKeys.add(edge.entityKey)
                for (const ne of await getByEnt(edge.entityKey)) {
                    if (ne.depKey.startsWith('tag:')) {
                        readOnlyProvidesQueue.add(ne.depKey)
                    } else if (ne.depKey.startsWith('list:')) {
                        readOnlyProvidesQueue.add(ne.depKey)
                        if (requiresFanoutDeps.has(dk)) listPeerQueue.add(ne.depKey)
                    }
                }
            }
        }
    }

    for (const dk of listPeerQueue) {
        for (const edge of await getByDep(dk)) {
            if (edge.role === 'provides' || edge.role === 'peer') {
                affectedEntityKeys.add(edge.entityKey)
                writableEntityKeys.add(edge.entityKey)
                if (edge.role === 'peer') {
                    for (const ne of await getByEnt(edge.entityKey)) {
                        if (ne.depKey.startsWith('book:')) readOnlyProvidesQueue.add(ne.depKey)
                    }
                }
            }
        }
    }

    const transDone = new Set()
    const transList = [...transPeerQueue]
    while (transList.length > 0) {
        const dk = transList.shift()
        if (transDone.has(dk)) continue
        transDone.add(dk)
        for (const edge of await getByDep(dk)) {
            affectedEntityKeys.add(edge.entityKey)
            writableEntityKeys.add(edge.entityKey)
            for (const ne of await getByEnt(edge.entityKey)) {
                if ((ne.depKey.startsWith('trans_group:') || ne.depKey.startsWith('trans_chapter:')) && !transDone.has(ne.depKey)) {
                    transList.push(ne.depKey)
                }
            }
        }
    }

    for (const dk of readOnlyProvidesQueue) {
        for (const edge of await getByDep(dk)) {
            if (edge.role === 'provides') {
                affectedEntityKeys.add(edge.entityKey)
            }
        }
    }

    return { affectedEntityKeys, writableEntityKeys }
}

async function syncDepEdgesFull(tx, activeEpoch, allEntRows, inkEvents) {
    if (!tx.objectStoreNames.contains('sync_dep_edges')) return
    const depStore = tx.objectStore('sync_dep_edges')
    depStore.clear()
    for (const row of allEntRows) {
        if (!row?.key) continue
        const edges = extractEntityDeps(row, row.kind === 'pdf_drawing' ? inkEvents : null)
        for (const edge of edges) {
            depStore.put({
                id: `${row.key}\u0000${edge.depKey}\u0000${edge.role}`,
                entityKey: row.key,
                depKey: edge.depKey,
                role: edge.role,
                epoch: activeEpoch
            })
        }
    }
}

async function persistOrphans(tx, isFullRebuild, proj, targetBookIds, retiredHighlights, retiredBookmarks, drawingBranches, writableEntityKeys = null) {
    if (!tx.objectStoreNames.contains('sync_orphan_items')) {
        if (tx.objectStoreNames.contains('settings')) {
            tx.objectStore('settings').put({
                key: 'syncV3OrphanRecovery',
                value: { books: proj.retiredBooksMeta, ...proj.orphanRecovery }
            })
        }
        return
    }
    const orphanStore = tx.objectStore('sync_orphan_items')
    if (isFullRebuild) {
        const existing = await idbReq(orphanStore.getAll()) || []
        for (const row of existing) {
            if (row?.id && !String(row.kind || '').startsWith('recoverable_')) orphanStore.delete(row.id)
        }
    } else {
        for (const bid of targetBookIds) {
            if (!writableEntityKeys || writableEntityKeys.has(canonicalJson(['book', bid]))) {
                orphanStore.delete(`orphan_book:${bid}`)
            }
        }
        for (const hl of proj.highlights) orphanStore.delete(`orphan_hl:${hl.id}`)
        for (const hid of retiredHighlights) orphanStore.delete(`orphan_hl:${hid}`)
        for (const bm of proj.bookmarks) orphanStore.delete(`orphan_bm:${bm.id}`)
        for (const bmid of retiredBookmarks) orphanStore.delete(`orphan_bm:${bmid}`)
        for (const d of proj.pdfDrawings) {
            const { vMeta } = drawingMetaFromVersion(d.versionKey)
            orphanStore.delete(`orphan_pdf:${d.bookId}::${d.versionKey || 'default'}::${d.pageIndex}`)
            orphanStore.delete(`orphan_pdf:${buildPdfDrawingKey(d.bookId, d.pageIndex, vMeta)}`)
        }
        for (const [k] of drawingBranches.entries()) {
            const p = parseEntityKey(k)
            const vKey = p.version || 'default'
            const { vMeta } = drawingMetaFromVersion(vKey)
            orphanStore.delete(`orphan_pdf:${p.generationId}::${vKey}::${Number(p.subkey) || 0}`)
            orphanStore.delete(`orphan_pdf:${buildPdfDrawingKey(p.generationId, Number(p.subkey) || 0, vMeta)}`)
        }
    }

    for (const b of proj.retiredBooksMeta || []) {
        orphanStore.put({ id: `orphan_book:${b.id}`, kind: 'orphan_book', bookId: b.id, data: b })
    }
    for (const hl of proj.orphanRecovery?.highlights || []) {
        orphanStore.put({ id: `orphan_hl:${hl.id}`, kind: 'orphan_hl', bookId: hl.bookId || null, data: hl })
    }
    for (const bm of proj.orphanRecovery?.bookmarks || []) {
        orphanStore.put({ id: `orphan_bm:${bm.id}`, kind: 'orphan_bm', bookId: bm.bookId || null, data: bm })
    }
    for (const pdf of proj.orphanRecovery?.pdfDrawings || []) {
        const keyId = pdf.orphanId || `${pdf.bookId || ''}::${pdf.versionKey || 'default'}::${pdf.pageIndex ?? 0}`
        orphanStore.put({ id: `orphan_pdf:${keyId}`, kind: 'orphan_pdf', bookId: pdf.bookId || null, data: pdf })
    }

    if (isFullRebuild && tx.objectStoreNames.contains('settings')) {
        tx.objectStore('settings').put({
            key: 'syncV3OrphanRecovery',
            value: { books: proj.retiredBooksMeta, ...proj.orphanRecovery }
        })
    }
}

export async function applyV3ProjectionsInTx(tx, _updatedEntities = null, _coreMeta = null, options = {}) {
    if (!tx || !tx.objectStoreNames?.contains?.('sync_entities')) return null

    const entStore = tx.objectStore('sync_entities')
    const metaStore = tx.objectStoreNames.contains('sync_meta') ? tx.objectStore('sync_meta') : null
    const liveCore = metaStore ? (await idbReq(metaStore.get('core_meta'))) || _coreMeta : _coreMeta
    const activeEpoch = liveCore?.epoch ?? 1
    const drainedDirtyKeys = await drainDepDirtyInTx(tx)

    const seedKeys = new Set([
        ...(Array.isArray(options?.updatedKeys) ? options.updatedKeys : []),
        ...(Array.isArray(liveCore?.dirtyDepKeys) ? liveCore.dirtyDepKeys : []),
        ...drainedDirtyKeys
    ])
    const downloadedDigests = Array.isArray(options?.downloadedDigests) ? options.downloadedDigests : []
    const canIncremental = Boolean(
        !options?.pruneMissing &&
        tx.objectStoreNames.contains('sync_dep_edges') &&
        liveCore?.depIndexReady === DEP_INDEX_VERSION
    )
    const isFullRebuild = !canIncremental

    if (options?.metrics && typeof options.metrics === 'object') {
        if (isFullRebuild) options.metrics.sourceFullScans = (options.metrics.sourceFullScans || 0) + 1
        else options.metrics.incrementalRuns = (options.metrics.incrementalRuns || 0) + 1
    }

    const updatedRows = options?.updatedRows instanceof Map ? options.updatedRows : null
    let targetEntRows
    let writableEntityKeys = null
    if (isFullRebuild) {
        clearScopeStoresInTx(tx)
        targetEntRows = (await idbReq(entStore.getAll()) || []).filter(row => (row.epoch ?? 1) === activeEpoch)
    } else {
        const closure = await resolveAffectedClosure(tx, activeEpoch, seedKeys, downloadedDigests, {
            updatedRows,
            bookTransitions: options?.bookTransitions || null
        })
        writableEntityKeys = closure.writableEntityKeys
        const sortedKeys = [...closure.affectedEntityKeys].sort()
        const fetched = await Promise.all(sortedKeys.map(k => {
            const r = updatedRows?.get(k)
            return (r && r.key) ? Promise.resolve(r) : idbReq(entStore.get(k))
        }))
        targetEntRows = fetched.filter(row => row && (row.epoch ?? 1) === activeEpoch)
    }

    const stateMap = new Map()
    const retiredHighlights = new Set()
    const retiredBookmarks = new Set()
    const retiredPortals = new Set()
    const retiredLists = new Set()
    const missingResources = []
    const unresolvedHighlightIds = new Set()
    const unresolvedDrawingIds = new Set()
    const blocks = new Map()
    const drawingBranches = new Map()

    const inkStates = new Map(targetEntRows.filter(row => row.kind === 'pdf_drawing').map(row => [row.key, row]))
    const inkIds = [...needInkEvents(inkStates, Number.MAX_SAFE_INTEGER).values()].flatMap(keys => [...keys])
    const inkEvents = inkIds.length && tx.objectStoreNames.contains('sync_events')
        ? await readInkEvents(tx.objectStore('sync_events'), inkIds)
        : new Map()

    if (tx.objectStoreNames.contains('content_blocks')) {
        const content = tx.objectStore('content_blocks')
        const withResources = new Map(targetEntRows.filter(row => ['pdf_drawing', 'highlight'].includes(row.kind)).map(row => [row.key, row]))
        for (const ref of collectAssetReferences(withResources, { I: inkEvents })) {
            const block = await idbReq(content.get(ref.digest))
            if (block) blocks.set(ref.digest, block)
        }
    }

    if (isFullRebuild) {
        await syncDepEdgesFull(tx, activeEpoch, targetEntRows, inkEvents)
    }
    if (metaStore && liveCore && (isFullRebuild || (liveCore.dirtyDepKeys && liveCore.dirtyDepKeys.length > 0))) {
        metaStore.put({ ...liveCore, depIndexReady: DEP_INDEX_VERSION, dirtyDepKeys: [] })
    }

    for (const row of targetEntRows) {
        if (!row?.key) continue
        let state = { V: row.V, P: row.P }
        if (row.kind === 'pdf_drawing') {
            const drawing = projectPdfDrawingBranches(row.P.filter(d => d[2] === 'branch').map(d => ({
                actor: d[0], seq: d[1], valueCanon: d[3], value: JSON.parse(d[3])
            })), {
                pageKey: row.key,
                events: inkEvents,
                resolveStroke: stroke => hydrateInkStroke(stroke, blocks)
            })
            drawingBranches.set(row.key, drawing)
            if (drawing.unresolved) state = null
        }
        if (row.kind === 'highlight') state = hydrateNoteState(state, blocks)
        if (!state) {
            missingResources.push(row.key)
            const unresolvedParsed = parseEntityKey(row.key)
            if (unresolvedParsed.kind === 'highlight') {
                unresolvedHighlightIds.add(unresolvedParsed.generationId)
            } else if (unresolvedParsed.kind === 'pdf_drawing') {
                const versionKey = unresolvedParsed.version || 'default'
                const pageIndex = Number(unresolvedParsed.subkey) || 0
                const { vMeta } = drawingMetaFromVersion(versionKey)
                unresolvedDrawingIds.add(buildPdfDrawingKey(unresolvedParsed.generationId, pageIndex, vMeta))
                unresolvedDrawingIds.add(`${unresolvedParsed.generationId}_page_${pageIndex}`)
                unresolvedDrawingIds.add(`${unresolvedParsed.generationId}::${versionKey}::${pageIndex}`)
            }
            continue
        }
        stateMap.set(row.key, state)
        const parsed = parseEntityKey(row.key)
        if (isEntityTombstoned(state)) {
            if (parsed.kind === 'highlight') retiredHighlights.add(parsed.generationId)
            else if (parsed.kind === 'bookmark') retiredBookmarks.add(parsed.generationId)
            else if (parsed.kind === 'portal') retiredPortals.add(parsed.generationId)
            else if (parsed.kind === 'custom_list') retiredLists.add(parsed.generationId)
        }
    }

    const proj = projectEntityMap(stateMap, {
        requireSurvivingParent: options.requireSurvivingParent !== false,
        pdfInkProjections: drawingBranches
    })
    proj.unresolved.push(...missingResources.map(entityKey => ({ entityKey, reason: 'missing-content-block' })))
    const unresolvedKeys = new Set(proj.unresolved.map(item => item.entityKey).filter(Boolean))
    for (const row of targetEntRows) {
        const unresolved = unresolvedKeys.has(row.key)
        if (Boolean(row.unresolved) !== unresolved) entStore.put({ ...row, unresolved })
    }

    const bookDocHashById = new Map()
    const bookBlobRevById = new Map()
    const targetBookIds = new Set([...proj.booksMeta.map(b => b.id), ...(proj.retiredBookIds || []), ...(options?.explicitlyRetiredBookIds || [])])
    for (const row of targetEntRows) {
        if (row.kind === 'book' || row.kind === 'progress' || row.kind === 'pdf_drawing') targetBookIds.add(row.bookGen)
    }

    if (tx.objectStoreNames.contains('books')) {
        const hiddenBookIds = await getLocallyHiddenBookIdsInTx(tx)
        const bookStore = tx.objectStore('books')
        const existingBooks = isFullRebuild
            ? (await idbReq(bookStore.getAll()) || [])
            : (await Promise.all([...targetBookIds].map(id => idbReq(bookStore.get(id))))).filter(Boolean)
        const existingById = new Map(existingBooks.filter(b => b?.id).map(b => [b.id, b]))
        for (const [id, b] of existingById.entries()) {
            if (b?.documentHash) bookDocHashById.set(id, b.documentHash)
            if (b?.blobRevision) bookBlobRevById.set(id, b.blobRevision)
        }

        const fileStore = tx.objectStoreNames.contains('book_files') ? tx.objectStore('book_files') : null
        const ftStore = tx.objectStoreNames.contains('fulltext_index') ? tx.objectStore('fulltext_index') : null
        let localFileIds = new Set()
        let detachedMismatchedIds = new Set()
        let reattachedFiles = new Map()
        if (fileStore) {
            if (options?.rebindLocalFiles || options?.replaceLibrary) {
                const rebound = await rebindLocalBookFilesInTx(fileStore, ftStore, proj.booksMeta)
                localFileIds = rebound.localFileIds
                detachedMismatchedIds = rebound.detachedMismatchedIds
                reattachedFiles = rebound.reattachedFiles
            } else if (isFullRebuild) {
                const keys = typeof fileStore.getAllKeys === 'function'
                    ? await idbReq(fileStore.getAllKeys())
                    : (await idbReq(fileStore.getAll()) || []).map(f => f?.id).filter(Boolean)
                for (const k of keys || []) {
                    const ks = String(k)
                    if (!ks.startsWith(DETACHED_FILE_PREFIX)) localFileIds.add(ks)
                }
            } else {
                const checkIds = proj.booksMeta.map(book => book.id)
                const fileChecks = typeof fileStore.getKey === 'function'
                    ? await Promise.all(checkIds.map(async id => [id, (await idbReq(fileStore.getKey(id))) != null]))
                    : await Promise.all(checkIds.map(async id => [id, Boolean(await idbReq(fileStore.get(id)))]))
                for (const [id, has] of fileChecks) if (has) localFileIds.add(String(id))
            }
        }

        const isLibraryReplace = Boolean(options?.replaceLibrary)
        const sessionReadingSecsByBook = new Map()
        const sessionListeningSecsByBook = new Map()
        if (isLibraryReplace) {
            for (const s of proj.readingSessions || []) {
                if (!s?.bookId) continue
                const dur = Number(s.activeDurationSeconds ?? s.durationSeconds) || 0
                if (dur <= 0) continue
                const targetMap = (s.isListening || s.kind === 'listen') ? sessionListeningSecsByBook : sessionReadingSecsByBook
                targetMap.set(s.bookId, (targetMap.get(s.bookId) || 0) + dur)
            }
        }

        for (const remoteBook of proj.booksMeta) {
            const idStr = String(remoteBook.id)
            const existing = existingById.get(remoteBook.id)
            const reattached = reattachedFiles.get(idStr) || null
            const fileBound = localFileIds.has(idStr)
            const versionMismatchOnRebind = Boolean(
                (options?.rebindLocalFiles || isLibraryReplace) && (
                    detachedMismatchedIds.has(idStr) ||
                    (existing?.documentHash && remoteBook.documentHash && existing.documentHash !== remoteBook.documentHash) ||
                    (!fileBound && !(remoteBook.documentHash || remoteBook.blobRevision))
                )
            )
            const hasLocal = fileBound || (!versionMismatchOnRebind && !isLibraryReplace && Boolean(existing?.blob?.size))
            const remoteHasVersion = Boolean(remoteBook.documentHash || remoteBook.blobRevision)
            let versionSource = reattached
                ? reattached
                : ((versionMismatchOnRebind || (isLibraryReplace && !fileBound))
                    ? remoteBook
                    : (hasLocal || !remoteHasVersion ? (existing || remoteBook) : remoteBook))
            if (!reattached && fileBound && !existing?.sourceDescriptor && !existing?.documentHash && !existing?.blobRevision) {
                versionSource = (await idbReq(fileStore.get(remoteBook.id))) || versionSource
            }
            const localDescriptor = hasLocal ? versionSource.sourceDescriptor : null
            const docIdentity = {
                documentHash: localDescriptor?.documentHash || versionSource.documentHash || null,
                blobRevision: localDescriptor?.revision || versionSource.blobRevision || null,
                revisionOrigin: versionSource.revisionOrigin || null
            }
            bookDocHashById.set(remoteBook.id, docIdentity.documentHash)
            bookBlobRevById.set(remoteBook.id, docIdentity.blobRevision)
            if (writableEntityKeys && existing && !writableEntityKeys.has(canonicalJson(['book', remoteBook.id]))) continue
            if (hiddenBookIds.has(idStr)) {
                if (existing) bookStore.delete(remoteBook.id)
                continue
            }

            const progressEntries = isLibraryReplace
                ? (remoteBook.progressEntries || [])
                : (remoteBook.progressEntries || existing?.progressEntries || [])
            const versioned = Boolean(docIdentity.documentHash || docIdentity.blobRevision)
            const matchedProgress = selectMatchingProgress(versioned ? progressEntries.filter(entry =>
                entry.contentVersion !== 'default' || entry.position?.documentHash || entry.position?.blobRevision
            ) : progressEntries, docIdentity)
            const previous = isLibraryReplace ? null : existing?.progress
            const previousMatches = previous && sameProgressDocument({
                documentHash: previous.documentHash || existing.documentHash || null,
                blobRevision: previous.blobRevision || existing.blobRevision || null
            }, docIdentity)
            const localProgress = previousMatches ? previous : null
            const progress = localProgress && (!matchedProgress || (localProgress.updatedAt || 0) > (matchedProgress.updatedAt || 0))
                ? localProgress : matchedProgress

            const localState = versionMismatchOnRebind
                ? {}
                : (isLibraryReplace
                    ? (hasLocal ? { ...readLocalBookState(existing, { binaryOnly: true }), ...readLocalBookState(reattached, { binaryOnly: true }) } : {})
                    : (reattached ? { ...readLocalBookState(existing), ...readLocalBookState(reattached) } : readLocalBookState(existing)))
            const remoteForMerge = isLibraryReplace
                ? {
                    ...remoteBook,
                    totalReadingSeconds: Math.max(remoteBook.totalReadingSeconds || 0, sessionReadingSecsByBook.get(remoteBook.id) || 0),
                    ...(sessionListeningSecsByBook.has(remoteBook.id)
                        ? { totalListeningSeconds: Math.max(remoteBook.totalListeningSeconds || 0, sessionListeningSecsByBook.get(remoteBook.id) || 0) }
                        : {})
                }
                : remoteBook
            const merged = projectBookMetadata(remoteForMerge, localState, {
                docIdentity,
                progress,
                progressEntries,
                hasLocal,
                libraryId: liveCore?.libraryId || null
            })
            bookStore.put(merged)
        }

        const explicitRetireSet = new Set(options?.explicitlyRetiredBookIds || [])
        const activeBookIds = new Set(proj.booksMeta.map(b => b.id))
        const toRetire = new Set(proj.retiredBookIds || [])
        for (const id of explicitRetireSet) {
            if (id != null && !activeBookIds.has(id)) toRetire.add(id)
        }
        if (options.pruneMissing) {
            for (const existing of existingBooks) {
                if (existing?.id != null && !activeBookIds.has(existing.id)) toRetire.add(existing.id)
            }
        }
        for (const retiredId of toRetire) {
            if (writableEntityKeys && !writableEntityKeys.has(canonicalJson(['book', retiredId]))) continue
            const existingBook = existingById.get(retiredId)
            const canReclaimBinary = explicitRetireSet.has(retiredId)
            if (canReclaimBinary) {
                let snapPath = existingBook?.nativeSnapshotPath || null
                if (fileStore) {
                    const fileRec = await idbReq(fileStore.get(retiredId))
                    if (!snapPath && fileRec?.nativeSnapshotPath) snapPath = fileRec.nativeSnapshotPath
                    fileStore.delete(retiredId)
                }
                if (ftStore) ftStore.delete(retiredId)
                if (snapPath) enqueueSnapshotCleanupInTx(tx, snapPath, { reason: 'remote-retired', bookId: retiredId })
            }
            bookStore.delete(retiredId)
        }
    }

    const syncSimpleStore = async (storeName, items, retiredIds, keepIds = null) => {
        if (!tx.objectStoreNames.contains(storeName)) return
        const store = tx.objectStore(storeName)
        const activeIds = new Set()
        for (const item of items) {
            const clean = { ...item }
            delete clean._entityKey
            if (clean.id != null) activeIds.add(clean.id)
            store.put(clean)
        }
        for (const id of retiredIds) store.delete(id)
        if (options.pruneMissing) {
            const existingRows = await idbReq(store.getAll()) || []
            for (const row of existingRows) {
                if (row?.id != null && !activeIds.has(row.id) && !keepIds?.has(row.id)) store.delete(row.id)
            }
        }
    }

    for (const id of proj.retiredHighlightIds || []) retiredHighlights.add(id)
    for (const id of proj.retiredBookmarkIds || []) retiredBookmarks.add(id)
    for (const id of proj.retiredPortalIds || []) retiredPortals.add(id)
    for (const id of proj.retiredListIds || []) retiredLists.add(id)

    for (const hl of proj.orphanRecovery?.highlights || []) {
        if (!unresolvedHighlightIds.has(hl.id)) retiredHighlights.add(hl.id)
    }
    for (const bm of proj.orphanRecovery?.bookmarks || []) retiredBookmarks.add(bm.id)
    for (const u of proj.unresolved || []) {
        if (u.kind === 'portal' && u.id) retiredPortals.add(u.id)
    }

    await syncSimpleStore('highlights', proj.highlights, retiredHighlights, unresolvedHighlightIds)
    await syncSimpleStore('bookmarks', proj.bookmarks, retiredBookmarks)
    await syncSimpleStore('portals', proj.portals, retiredPortals)
    const writableLists = writableEntityKeys
        ? proj.customLists.filter(l => writableEntityKeys.has(canonicalJson(['custom_list', l.id])))
        : proj.customLists
    const writableRetiredLists = writableEntityKeys
        ? new Set([...retiredLists].filter(id => writableEntityKeys.has(canonicalJson(['custom_list', id]))))
        : retiredLists
    await syncSimpleStore('custom_lists', writableLists, writableRetiredLists)

    const isLibraryReplace = Boolean(options?.replaceLibrary)
    if (isLibraryReplace && tx.objectStoreNames.contains('deleted_records')) {
        tx.objectStore('deleted_records').clear()
    }
    if (tx.objectStoreNames.contains('reading_sessions')) {
        const sessStore = tx.objectStore('reading_sessions')
        if (isLibraryReplace) sessStore.clear()
        for (const s of proj.readingSessions) sessStore.put(s)
    }

    if (tx.objectStoreNames.contains('pdf_drawings')) {
        const drawStore = tx.objectStore('pdf_drawings')
        const activeDrawingIds = new Set()
        const hashForRevision = (bookId, version) => {
            const revision = bookBlobRevById.get(bookId) || 'default'
            return version === revision ? bookDocHashById.get(bookId) || null : null
        }
        for (const d of proj.pdfDrawings) {
            const { isDhKey, vMeta } = drawingMetaFromVersion(d.versionKey)
            const fallbackId = buildPdfDrawingKey(d.bookId, d.pageIndex, vMeta)
            const key = canonicalJson(makePdfDrawingKey(d.bookId, d.versionKey, d.pageIndex))
            const bookDocHash = hashForRevision(d.bookId, d.versionKey)
            const previous = isLibraryReplace
                ? null
                : ((bookDocHash ? await idbReq(drawStore.get(buildPdfDrawingKey(d.bookId, d.pageIndex, { ...vMeta, documentHash: bookDocHash }))) : null)
                    || await idbReq(drawStore.get(fallbackId)))
            const resolvedDocHash = isDhKey
                ? d.versionKey.slice(3)
                : (bookDocHash || previous?.documentHash || null)
            const record = pdfInkProjectionRecord({
                bookId: d.bookId, pageIndex: d.pageIndex, ...vMeta, documentHash: resolvedDocHash
            }, drawingBranches.get(key), liveCore, key)
            activeDrawingIds.add(record.id)
            drawStore.put(record)
        }
        for (const u of proj.unresolved || []) {
            if (u?.kind === 'pdf_drawing' && u.entityKey) {
                const up = parseEntityKey(u.entityKey)
                const vKey = up.version || 'default'
                const { isDhKey, vMeta } = drawingMetaFromVersion(vKey)
                const pageIndex = Number(up.subkey) || 0
                if (!isDhKey) {
                    const dh = hashForRevision(up.generationId, vKey)
                    if (dh) unresolvedDrawingIds.add(buildPdfDrawingKey(up.generationId, pageIndex, { ...vMeta, documentHash: dh }))
                }
            }
        }
        for (const orphanPdf of proj.orphanRecovery?.pdfDrawings || []) {
            const { vMeta } = drawingMetaFromVersion(orphanPdf.versionKey)
            const versionedId = orphanPdf.bookId != null && orphanPdf.pageIndex != null
                ? buildPdfDrawingKey(orphanPdf.bookId, orphanPdf.pageIndex, vMeta)
                : null
            const bookDh = hashForRevision(orphanPdf.bookId, orphanPdf.versionKey)
            const dhId = orphanPdf.bookId != null && orphanPdf.pageIndex != null && bookDh
                ? buildPdfDrawingKey(orphanPdf.bookId, orphanPdf.pageIndex, { ...vMeta, documentHash: bookDh })
                : null
            for (const delId of new Set([dhId, versionedId, orphanPdf.id].filter(Boolean))) {
                if (!unresolvedDrawingIds.has(delId)) drawStore.delete(delId)
            }
        }
        if (options.pruneMissing && (isLibraryReplace || liveCore?.selectiveSync?.ink !== false)) {
            const existingDrawings = await idbReq(drawStore.getAll()) || []
            for (const row of existingDrawings) {
                if (row?.id != null && !activeDrawingIds.has(row.id) && !unresolvedDrawingIds.has(row.id)) {
                    drawStore.delete(row.id)
                }
            }
        }
    }

    if (tx.objectStoreNames.contains('chapter_translations')) {
        const ctStore = tx.objectStore('chapter_translations')
        const byTargetId = new Map()
        for (const ct of proj.chapterTranslations) {
            const targetId = `${ct.bookId}::${ct.chapterKey}`
            if (!byTargetId.has(targetId)) byTargetId.set(targetId, [])
            byTargetId.get(targetId).push(ct)
        }
        const activeTranslationIds = new Set()
        for (const [targetId, candidates] of byTargetId.entries()) {
            const winner = candidates.sort((a, b) =>
                ((b.updatedAt || 0) - (a.updatedAt || 0)) ||
                (a.variantKey < b.variantKey ? -1 : a.variantKey > b.variantKey ? 1 : 0)
            )[0]
            const existing = isLibraryReplace ? null : await idbReq(ctStore.get(targetId))
            const nextRecord = (!existing || existing?.variantKey === winner.variantKey)
                ? { ...existing, ...winner, id: targetId, updatedAt: Math.max(winner.updatedAt || 0, existing?.updatedAt || 0, Date.now()) }
                : { ...winner, id: targetId, updatedAt: winner.updatedAt || Date.now() }
            activeTranslationIds.add(targetId)
            ctStore.put(nextRecord)
        }

        const retiredTransList = proj.retiredTranslations || []
        if ((options.pruneMissing || retiredTransList.length > 0) && (isLibraryReplace || liveCore?.selectiveSync?.trans !== false)) {
            if (options.pruneMissing) {
                const existingTranslations = await idbReq(ctStore.getAll()) || []
                for (const row of existingTranslations) {
                    if (row?.id != null && !activeTranslationIds.has(row.id)) ctStore.delete(row.id)
                }
            } else {
                const hasBookIdx = ctStore.indexNames.contains('bookId')
                const checkedBooks = new Set()
                for (const ret of retiredTransList) {
                    if (!ret?.bookId || checkedBooks.has(ret.bookId)) continue
                    checkedBooks.add(ret.bookId)
                    const bookRows = hasBookIdx
                        ? (await idbReq(ctStore.index('bookId').getAll(ret.bookId)) || [])
                        : (await idbReq(ctStore.getAll()) || []).filter(r => r?.bookId === ret.bookId)
                    for (const row of bookRows) {
                        if (row?.id == null || activeTranslationIds.has(row.id)) continue
                        if (retiredTransList.some(r => r.bookId === row.bookId && (r.variantKey === row.variantKey || r.id === row.id))) {
                            ctStore.delete(row.id)
                        }
                    }
                }
            }
        }
    }

    await persistOrphans(tx, isFullRebuild, proj, targetBookIds, retiredHighlights, retiredBookmarks, drawingBranches, writableEntityKeys)

    if (tx.objectStoreNames.contains('settings') && proj.settings && Object.keys(proj.settings).length > 0) {
        const setStore = tx.objectStore('settings')
        const recA = await idbReq(setStore.get('readerSettings'))
        const recB = recA || await idbReq(setStore.get('reader_settings'))
        const targetKey = recB?.key || 'readerSettings'
        const existingVal = (recB?.value && typeof recB.value === 'object') ? recB.value : {}
        setStore.put({ key: targetKey, value: { ...existingVal, ...sanitizeSettingsForSync(proj.settings) } })
    }

    await recordPendingSettingsMirrorInTx(tx, proj, isFullRebuild, liveCore, {
        resetMissing: Boolean(options?.replaceLibrary || options?.rebindLocalFiles)
    })
    return {
        ...proj,
        scope: isFullRebuild ? 'full' : 'delta',
        touchedEntityKeys: writableEntityKeys ? [...writableEntityKeys] : targetEntRows.map(r => r.key).filter(Boolean),
        explicitlyRetiredBookIds: Array.isArray(options?.explicitlyRetiredBookIds) ? options.explicitlyRetiredBookIds : []
    }
}
