// js/sync-v3/recent-isolation.js
// Keeps external direct-opened (isRecentOnly) documents strictly local until promoted to shelf,
// and promotes their local annotations/progress/drawings into Sync v4 on shelf promotion.

export async function isHighlightForRecentOnlyBook(db, highlightId) {
    if (!db || !highlightId || !db.objectStoreNames.contains('highlights') || !db.objectStoreNames.contains('books')) {
        return false
    }
    return new Promise(resolve => {
        try {
            const tx = db.transaction(['highlights', 'books'], 'readonly')
            const hReq = tx.objectStore('highlights').get(highlightId)
            hReq.onsuccess = () => {
                const bookId = hReq.result?.bookId
                if (!bookId) return resolve(false)
                const bReq = tx.objectStore('books').get(bookId)
                bReq.onsuccess = () => resolve(Boolean(bReq.result?.isRecentOnly))
                bReq.onerror = () => resolve(false)
            }
            hReq.onerror = () => resolve(false)
        } catch {
            resolve(false)
        }
    })
}

export async function saveLocalRecentPdfDrawing(db, { bookId, pageIndex, strokes, versionMeta, resolvePdfDrawingVersionKey, runIdbTx }) {
    const { blobRevision = null, revisionOrigin = null, documentHash = null } = versionMeta || {}
    const verKey = resolvePdfDrawingVersionKey(versionMeta || {})
    const id = documentHash
        ? `${bookId}_dh_${documentHash}_page_${pageIndex}`
        : (blobRevision
            ? (revisionOrigin ? `${bookId}_orig_${revisionOrigin}_rev_${blobRevision}_page_${pageIndex}` : `${bookId}_rev_${blobRevision}_page_${pageIndex}`)
            : `${bookId}_page_${pageIndex}`)
    const list = Array.isArray(strokes) ? strokes : []
    const record = {
        id,
        bookId,
        pageIndex,
        blobRevision,
        revisionOrigin,
        documentHash,
        versionKey: verKey,
        strokes: list,
        cleared: list.length === 0,
        updatedAt: Date.now()
    }
    await runIdbTx(db, ['pdf_drawings'], 'readwrite', async tx => {
        tx.objectStore('pdf_drawings').put(record)
    })
    return { saved: true, strokes: record.strokes, observation: null, ownObservation: null }
}

export async function syncPromotedBookChildren(db, book, { prepareLegacySyncOperations, makeProgressKey, defaultSyncRepo }) {
    if (!db || !book?.id || book.isRecentOnly) return
    const bookId = book.id
    const stores = ['highlights', 'bookmarks', 'pdf_drawings'].filter(s => db.objectStoreNames.contains(s))
    const readByBook = (tx, storeName) => new Promise(resolve => {
        try {
            const store = tx.objectStore(storeName)
            const req = store.indexNames.contains('bookId') ? store.index('bookId').getAll(bookId) : store.getAll()
            req.onsuccess = () => resolve((req.result || []).filter(r => r && String(r.bookId) === String(bookId)))
            req.onerror = () => resolve([])
        } catch {
            resolve([])
        }
    })
    let highlights = [], bookmarks = [], pdfDrawings = []
    if (stores.length) {
        const tx = db.transaction(stores, 'readonly')
        ;[highlights, bookmarks, pdfDrawings] = await Promise.all([
            stores.includes('highlights') ? readByBook(tx, 'highlights') : [],
            stores.includes('bookmarks') ? readByBook(tx, 'bookmarks') : [],
            stores.includes('pdf_drawings') ? readByBook(tx, 'pdf_drawings') : []
        ])
    }
    const { operations, blocks } = await prepareLegacySyncOperations({
        booksMeta: [],
        highlights,
        bookmarks,
        pdfDrawings
    }, { includeShelf: false })
    if (book.progress && (book.progress.updatedAt || book.progress.fraction || book.progress.page || book.progress.cfi)) {
        const docHash = book.progress.documentHash || book.documentHash || null
        const contentVer = docHash ? `dh:${docHash}` : (book.progress.blobRevision || book.blobRevision || 'default')
        operations.push({
            entityKey: makeProgressKey(bookId, contentVer, book.progress.mode || 'read'),
            patch: { position: ['put', book.progress] }
        })
    }
    if (!operations.length) return
    await defaultSyncRepo.mutate(operations, {
        extraStores: blocks?.length && db.objectStoreNames.contains('content_blocks') ? ['content_blocks'] : [],
        projectionWriter: blocks?.length && db.objectStoreNames.contains('content_blocks')
            ? async tx => {
                const content = tx.objectStore('content_blocks')
                for (const block of blocks) content.put(block)
            }
            : null
    })
}
