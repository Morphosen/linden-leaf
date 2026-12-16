// js/sync-v3/schema.js
// IndexedDB schema definitions & upgrades (v13 -> v15) and tombstone canonicalization for EP-SCK+ Sync v3.

export const V3_STORE_NAMES = Object.freeze([
    'sync_entities',
    'sync_dirty',
    'sync_pending',
    'sync_objects',
    'sync_meta',
    'content_blocks',
    'sync_events',
    'sync_event_promotions'
])

export const CANONICAL_TOMB_TYPES = Object.freeze({
    book: 'book', books: 'book',
    highlight: 'highlight', highlights: 'highlight',
    bookmark: 'bookmark', bookmarks: 'bookmark',
    customlist: 'custom_list', custom_list: 'custom_list', customlists: 'custom_list', list: 'custom_list', lists: 'custom_list',
    pdfdrawing: 'pdf_drawing', pdf_drawing: 'pdf_drawing', pdfdrawings: 'pdf_drawing', drawing: 'pdf_drawing', drawings: 'pdf_drawing',
    chaptertranslation: 'chapter_translation', chapter_translation: 'chapter_translation', chaptertranslations: 'chapter_translation', translation: 'chapter_translation', translations: 'chapter_translation',
    portal: 'portal', portals: 'portal',
    readingsession: 'reading_session', reading_session: 'reading_session', readingsessions: 'reading_session', session: 'reading_session', sessions: 'reading_session'
})

export function normalizeTombstoneTypeCanonical(type) {
    const clean = String(type || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '')
    return Object.hasOwn(CANONICAL_TOMB_TYPES, clean) ? CANONICAL_TOMB_TYPES[clean]
        : (String(type || 'unknown').trim().toLowerCase() || 'unknown')
}

export function upgradeDbToV13(db, upgradeTx, oldVersion) {
    if (!db.objectStoreNames.contains('deleted_records')) {
        const delStore = db.createObjectStore('deleted_records', { keyPath: ['type', 'id'] })
        delStore.createIndex('type', 'type', { unique: false })
        delStore.createIndex('id', 'id', { unique: false })
        delStore.createIndex('deletedAt', 'deletedAt', { unique: false })
    } else if (oldVersion > 0 && oldVersion < 13 && upgradeTx) {
        const existingStore = upgradeTx.objectStore('deleted_records')
        if (!Array.isArray(existingStore.keyPath)) {
            const getAllReq = existingStore.getAll()
            getAllReq.onsuccess = () => {
                const rows = Array.isArray(getAllReq.result) ? getAllReq.result : []
                db.deleteObjectStore('deleted_records')
                const delStore = db.createObjectStore('deleted_records', { keyPath: ['type', 'id'] })
                delStore.createIndex('type', 'type', { unique: false })
                delStore.createIndex('id', 'id', { unique: false })
                delStore.createIndex('deletedAt', 'deletedAt', { unique: false })
                for (const row of rows) {
                    if (row && row.id != null) {
                        delStore.put({
                            ...row,
                            id: String(row.id),
                            type: normalizeTombstoneTypeCanonical(row.type || row.recordType)
                        })
                    }
                }
            }
        }
    }

    if (!db.objectStoreNames.contains('sync_entities')) {
        const entStore = db.createObjectStore('sync_entities', { keyPath: 'key' })
        entStore.createIndex('lane', 'lane', { unique: false })
        entStore.createIndex('kind', 'kind', { unique: false })
        entStore.createIndex('bookGen', 'bookGen', { unique: false })
        entStore.createIndex('stateRev', 'stateRev', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_dirty')) {
        const dirtyStore = db.createObjectStore('sync_dirty', { keyPath: 'key' })
        dirtyStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        dirtyStore.createIndex('lane', 'lane', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_pending')) {
        const pendingStore = db.createObjectStore('sync_pending', { keyPath: 'id' })
        pendingStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        pendingStore.createIndex('status', 'status', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_objects')) {
        const objStore = db.createObjectStore('sync_objects', { keyPath: 'id' })
        objStore.createIndex('byLibraryEndpoint', ['libraryId', 'endpointGeneration'], { unique: false })
        objStore.createIndex('lane', 'lane', { unique: false })
    }

    if (!db.objectStoreNames.contains('sync_meta')) {
        db.createObjectStore('sync_meta', { keyPath: 'key' })
    }

    if (!db.objectStoreNames.contains('content_blocks')) {
        db.createObjectStore('content_blocks', { keyPath: 'digest' })
    }
}

export function upgradeDbToV14(db, upgradeTx, oldVersion) {
    upgradeDbToV13(db, upgradeTx, oldVersion)
    if (!db.objectStoreNames.contains('sync_events')) {
        const events = db.createObjectStore('sync_events', { keyPath: 'key' })
        events.createIndex('byPromotedPage', ['promotedEpoch', 'event.pageKey'])
    }
    if (!db.objectStoreNames.contains('sync_event_promotions')) {
        const promotions = db.createObjectStore('sync_event_promotions', { keyPath: 'id' })
        promotions.createIndex('byEndpoint', ['libraryId', 'endpointGeneration'])
    }
}

export function upgradeDbToV15(db, upgradeTx, oldVersion) {
    upgradeDbToV14(db, upgradeTx, oldVersion)
    if (!db.objectStoreNames.contains('local_book_visibility')) {
        db.createObjectStore('local_book_visibility', { keyPath: 'bookId' })
    }
    if (!db.objectStoreNames.contains('sync_recovery_state')) {
        db.createObjectStore('sync_recovery_state', { keyPath: 'key' })
    }
    if (!db.objectStoreNames.contains('sync_cleanup_queue')) {
        db.createObjectStore('sync_cleanup_queue', { keyPath: 'id' })
    }
    if (!db.objectStoreNames.contains('sync_dep_edges')) {
        const depStore = db.createObjectStore('sync_dep_edges', { keyPath: 'id' })
        depStore.createIndex('byDep', 'depKey', { unique: false })
        depStore.createIndex('byEntity', 'entityKey', { unique: false })
    }
    if (!db.objectStoreNames.contains('sync_orphan_items')) {
        const orphanStore = db.createObjectStore('sync_orphan_items', { keyPath: 'id' })
        orphanStore.createIndex('byKind', 'kind', { unique: false })
    }
    if (!db.objectStoreNames.contains('sync_actor_hw')) {
        const hwStore = db.createObjectStore('sync_actor_hw', { keyPath: 'id' })
        hwStore.createIndex('byActor', 'actor', { unique: false })
    }
    if (!db.objectStoreNames.contains('sync_upload_queue')) {
        const upStore = db.createObjectStore('sync_upload_queue', { keyPath: 'id' })
        upStore.createIndex('byNextAttempt', 'nextAttemptAt', { unique: false })
    }
}

export function upgradeDbToV16(db, upgradeTx, oldVersion) {
    upgradeDbToV15(db, upgradeTx, oldVersion)
    if (upgradeTx && db.objectStoreNames.contains('sync_dirty')) {
        const dirtyStore = upgradeTx.objectStore('sync_dirty')
        if (!dirtyStore.indexNames.contains('byScopeLane')) {
            dirtyStore.createIndex('byScopeLane', ['libraryId', 'endpointGeneration', 'epoch', 'lane'], { unique: false })
        }
        if (!dirtyStore.indexNames.contains('byScopeLaneBook')) {
            dirtyStore.createIndex('byScopeLaneBook', ['libraryId', 'endpointGeneration', 'epoch', 'lane', 'bookGen'], { unique: false })
        }
        if (oldVersion > 0 && oldVersion < 16) {
            const req = dirtyStore.getAll()
            req.onsuccess = () => {
                for (const row of req.result || []) {
                    if (!row || (row.bookGen != null && row.epoch != null)) continue
                    let bookGen = row.bookGen ?? ''
                    if (!bookGen && row.entityKey) {
                        try {
                            const tuple = JSON.parse(row.entityKey)
                            if (Array.isArray(tuple) && tuple.length > 1) bookGen = String(tuple[1] || '')
                        } catch (err) {
                            console.warn('[sync-v3/schema] Failed parsing entityKey during v16 dirty backfill:', err?.message || err)
                        }
                    }
                    dirtyStore.put({ ...row, epoch: row.epoch ?? 1, bookGen })
                }
            }
        }
    }
    if (upgradeTx && db.objectStoreNames.contains('sync_objects')) {
        const objStore = upgradeTx.objectStore('sync_objects')
        if (!objStore.indexNames.contains('byScopeLane')) {
            objStore.createIndex('byScopeLane', ['libraryId', 'endpointGeneration', 'epoch', 'lane'], { unique: false })
        }
    }
    if (upgradeTx && db.objectStoreNames.contains('content_blocks')) {
        const cbStore = upgradeTx.objectStore('content_blocks')
        if (!cbStore.indexNames.contains('byKind')) {
            cbStore.createIndex('byKind', 'kind', { unique: false })
        }
    }
    if (!db.objectStoreNames.contains('sync_dep_dirty')) {
        db.createObjectStore('sync_dep_dirty', { keyPath: 'key' })
    }
    if (!db.objectStoreNames.contains('sync_block_receipts')) {
        const recStore = db.createObjectStore('sync_block_receipts', { keyPath: 'id' })
        recStore.createIndex('byScope', 'scopeKey', { unique: false })
    }
    if (!db.objectStoreNames.contains('sync_recovery_blobs')) {
        const blobStore = db.createObjectStore('sync_recovery_blobs', { keyPath: 'id' })
        blobStore.createIndex('byRecovery', 'recoveryKey', { unique: false })
    }
}

export function upgradeDbToV17(db, upgradeTx, oldVersion) {
    upgradeDbToV16(db, upgradeTx, oldVersion)
    if (upgradeTx && db.objectStoreNames.contains('sync_pending')) {
        const pendingStore = upgradeTx.objectStore('sync_pending')
        if (!pendingStore.indexNames.contains('byScopeLane')) {
            pendingStore.createIndex('byScopeLane', ['libraryId', 'endpointGeneration', 'epoch', 'lane'], { unique: false })
        }
        if (!pendingStore.indexNames.contains('byScopeLaneStatus')) {
            pendingStore.createIndex('byScopeLaneStatus', ['libraryId', 'endpointGeneration', 'epoch', 'lane', 'status'], { unique: false })
        }
        if (oldVersion > 0 && oldVersion < 17) {
            const req = pendingStore.getAll()
            req.onsuccess = () => {
                for (const row of req.result || []) {
                    if (!row || (row.epoch != null && row.status != null)) continue
                    pendingStore.put({ ...row, epoch: row.epoch ?? 1, status: row.status || 'FROZEN' })
                }
            }
        }
    }
}

export function upgradeDbToV18(db, upgradeTx, oldVersion) {
    upgradeDbToV17(db, upgradeTx, oldVersion)
    if (upgradeTx && db.objectStoreNames.contains('sync_upload_queue')) {
        const queueStore = upgradeTx.objectStore('sync_upload_queue')
        if (!queueStore.indexNames.contains('byScope')) {
            queueStore.createIndex('byScope', ['libraryId', 'endpointGeneration'], { unique: false })
        }
        if (!queueStore.indexNames.contains('byScopeNextAttempt')) {
            queueStore.createIndex('byScopeNextAttempt', ['libraryId', 'endpointGeneration', 'nextAttemptAt'], { unique: false })
        }
    }
}
