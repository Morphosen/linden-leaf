// js/sync-v3/conflicts.js
// Read-only active CRDT conflict query that operates independently of depIndexReady
// and never runs projections or mutates IndexedDB state.

import { makeBookKey, projectEntityMap, projectPdfDrawingBranches } from './domain.js'
import { canonicalJson, parseEntityKey } from './kernel.js'
import { needInkEvents } from './ink.js'
import { collectAssetReferences, hydrateInkStroke, hydrateNoteState } from './assets.js'
import { idbReq, readInkEvents, recordEpoch, runIdbTx } from './repository.js'

const CONFLICT_KINDS = new Set(['highlight', 'chapter_translation', 'pdf_drawing', 'settings', 'book_asset', 'book'])

export function hasDuplicateFieldDots(dots) {
    if (!Array.isArray(dots) || dots.length < 2) return false
    const seen = new Set()
    for (let i = 0; i < dots.length; i++) {
        const field = dots[i]?.[2]
        if (!field) continue
        if (seen.has(field)) return true
        seen.add(field)
    }
    return false
}

export async function queryActiveConflicts(repo, { kinds = CONFLICT_KINDS } = {}) {
    if (!repo) return { conflicts: [], bookTitles: new Map(), highlightById: new Map() }
    const db = await repo._openDb()
    if (!db?.objectStoreNames?.contains?.('sync_entities')) {
        return { conflicts: [], bookTitles: new Map(), highlightById: new Map() }
    }
    const storeNames = ['sync_entities', 'sync_meta', 'books', 'sync_events', 'content_blocks']
        .filter(n => db.objectStoreNames.contains(n))

    return await runIdbTx(db, storeNames, 'readonly', async tx => {
        const core = tx.objectStoreNames.contains('sync_meta')
            ? await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            : null
        const activeEpoch = core?.epoch ?? 1
        const allEntities = await idbReq(tx.objectStore('sync_entities').getAll()) || []

        const candidates = allEntities.filter(row => {
            if (!row?.key || recordEpoch(row) !== activeEpoch) return false
            if (row.kind === 'book') {
                return (!kinds || kinds.has('book_asset') || kinds.has('book')) && hasDuplicateFieldDots(row.P)
            }
            if (kinds && !kinds.has(row.kind)) return false
            return row.kind === 'settings'
                ? (hasDuplicateFieldDots(row.P) || row.P?.some(dot => dot[2] === 'data'))
                : hasDuplicateFieldDots(row.P)
        })

        if (candidates.length === 0) {
            return { conflicts: [], bookTitles: new Map(), highlightById: new Map() }
        }

        const inkStates = new Map(candidates.filter(r => r.kind === 'pdf_drawing').map(r => [r.key, r]))
        const inkIds = [...needInkEvents(inkStates, Number.MAX_SAFE_INTEGER).values()].flatMap(keys => [...keys])
        const inkEvents = inkIds.length && tx.objectStoreNames.contains('sync_events')
            ? await readInkEvents(tx.objectStore('sync_events'), inkIds)
            : new Map()

        const blocks = new Map()
        if (tx.objectStoreNames.contains('content_blocks')) {
            const cStore = tx.objectStore('content_blocks')
            const withRes = new Map(candidates.filter(r => r.kind === 'pdf_drawing' || r.kind === 'highlight').map(r => [r.key, r]))
            const refs = collectAssetReferences(withRes, { I: inkEvents })
            const uniqueDigests = [...new Set(refs.map(r => r.digest))]
            const loaded = await Promise.all(uniqueDigests.map(d => idbReq(cStore.get(d))))
            for (const b of loaded) if (b?.digest) blocks.set(b.digest, b)
        }

        const candMap = new Map()
        const drawingBranches = new Map()
        for (const row of candidates) {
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
                if (drawing.unresolved) continue
            }
            if (row.kind === 'highlight') state = hydrateNoteState(state, blocks)
            if (state) candMap.set(row.key, state)
        }

        const proj = projectEntityMap(candMap, {
            requireSurvivingParent: false,
            pdfInkProjections: drawingBranches
        })
        const stateRevByKey = new Map(candidates.map(row => [row.key, row.stateRev]))
        const scope = core && {
            libraryId: core.libraryId,
            endpointGeneration: core.endpointGeneration,
            bindingRevision: core.bindingRevision || 1,
            epoch: core.epoch
        }
        const conflicts = (proj.conflicts || [])
            .filter(item => !kinds || kinds.has(item.kind))
            .map(item => {
                let candidates = item.candidates
                if (item.kind === 'pdf_drawing' && Array.isArray(item.candidates)) {
                    candidates = item.candidates.map(cand => {
                        const branchProj = projectPdfDrawingBranches([cand], {
                            pageKey: item.entityKey,
                            events: inkEvents,
                            resolveStroke: stroke => hydrateInkStroke(stroke, blocks)
                        })
                        return {
                            ...cand,
                            preview: {
                                pageIndex: item.pageIndex,
                                cleared: Boolean(branchProj.cleared),
                                strokeCount: Array.isArray(branchProj.strokes) ? branchProj.strokes.length : 0
                            }
                        }
                    })
                }
                return { ...item, candidates, scope, stateRev: stateRevByKey.get(item.entityKey) }
            })

        const bookTitles = new Map()
        const highlightById = new Map()
        for (const hl of proj.highlights || []) {
            if (hl?.id) highlightById.set(hl.id, hl)
        }
        if (conflicts.length > 0 && tx.objectStoreNames.contains('books')) {
            const bStore = tx.objectStore('books')
            const bookIds = [...new Set(conflicts.map(c => c.bookId).filter(Boolean))]
            const books = await Promise.all(bookIds.map(id => idbReq(bStore.get(id))))
            for (const b of books) {
                if (b?.id && b?.title) bookTitles.set(b.id, b.title)
            }
        }
        return { conflicts, bookTitles, highlightById }
    })
}

export async function queryFinalSyncOutcome(repo, {
    touchedEntityKeys = [],
    retiredBookIds = [],
    fullScope = false
} = {}) {
    const empty = {
        booksMeta: [],
        retiredBookIds: [],
        progressDivergences: [],
        conflicts: [],
        settingsEntries: [],
        readingPresets: [],
        retiredReadingPresetIds: [],
        bookSettingsOverrides: {},
        unresolved: [],
        touchedEntityKeys: []
    }
    if (!repo || typeof repo._openDb !== 'function') return empty
    const keySet = new Set((touchedEntityKeys || []).filter(Boolean))
    const retiredCandidates = new Set((retiredBookIds || []).filter(Boolean))
    if (!fullScope && keySet.size === 0 && retiredCandidates.size === 0) return empty

    const db = await repo._openDb()
    if (!db?.objectStoreNames?.contains?.('sync_entities')) return empty
    const storeNames = ['sync_entities', 'sync_meta', 'books', 'sync_events', 'content_blocks']
        .filter(n => db.objectStoreNames.contains(n))

    return await runIdbTx(db, storeNames, 'readonly', async tx => {
        const core = tx.objectStoreNames.contains('sync_meta')
            ? await idbReq(tx.objectStore('sync_meta').get('core_meta'))
            : null
        const activeEpoch = core?.epoch ?? 1
        const entStore = tx.objectStore('sync_entities')

        for (const bid of retiredCandidates) keySet.add(canonicalJson(makeBookKey(bid)))
        for (const k of [...keySet]) {
            try {
                const p = parseEntityKey(k)
                if (['progress', 'highlight', 'bookmark', 'pdf_drawing'].includes(p.kind) && p.generationId) {
                    keySet.add(canonicalJson(makeBookKey(p.generationId)))
                }
            } catch (err) {
                console.debug('[conflicts] Ignoring non-canonical touched key:', err?.message || err)
            }
        }

        const rawRows = fullScope
            ? (await idbReq(entStore.getAll()) || [])
            : (await Promise.all([...keySet].map(k => idbReq(entStore.get(k))))).filter(Boolean)
        const targetRows = rawRows.filter(row => row?.key && recordEpoch(row) === activeEpoch)

        const inkStates = new Map(targetRows.filter(r => r.kind === 'pdf_drawing').map(r => [r.key, r]))
        const inkIds = [...needInkEvents(inkStates, Number.MAX_SAFE_INTEGER).values()].flatMap(keys => [...keys])
        const inkEvents = inkIds.length && tx.objectStoreNames.contains('sync_events')
            ? await readInkEvents(tx.objectStore('sync_events'), inkIds)
            : new Map()

        const blocks = new Map()
        if (tx.objectStoreNames.contains('content_blocks')) {
            const cStore = tx.objectStore('content_blocks')
            const withRes = new Map(targetRows.filter(r => r.kind === 'pdf_drawing' || r.kind === 'highlight').map(r => [r.key, r]))
            const uniqueDigests = [...new Set(collectAssetReferences(withRes, { I: inkEvents }).map(r => r.digest))]
            const loaded = await Promise.all(uniqueDigests.map(d => idbReq(cStore.get(d))))
            for (const b of loaded) if (b?.digest) blocks.set(b.digest, b)
        }

        const stateMap = new Map()
        const drawingBranches = new Map()
        const unresolved = []
        for (const row of targetRows) {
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
                if (drawing.unresolved) {
                    unresolved.push({ entityKey: row.key, reason: 'missing-ink-event' })
                    continue
                }
            }
            if (row.kind === 'highlight') state = hydrateNoteState(state, blocks)
            if (!state) {
                unresolved.push({ entityKey: row.key, reason: 'missing-content-block' })
                continue
            }
            if (row.unresolved) unresolved.push({ entityKey: row.key, reason: 'unresolved-entity' })
            stateMap.set(row.key, state)
        }

        const proj = projectEntityMap(stateMap, {
            requireSurvivingParent: false,
            pdfInkProjections: drawingBranches
        })
        const booksById = new Map((proj.booksMeta || []).map(b => [b.id, b]))
        if (tx.objectStoreNames.contains('books')) {
            const bStore = tx.objectStore('books')
            const needBookIds = [...new Set((proj.progressDivergences || []).map(d => d.bookId).filter(id => id && !booksById.has(id)))]
            const storedBooks = await Promise.all(needBookIds.map(id => idbReq(bStore.get(id))))
            for (const b of storedBooks) if (b?.id) booksById.set(b.id, b)
        }

        const liveBookIds = new Set(booksById.keys())
        const finalRetiredBooks = new Set((proj.retiredBookIds || []).filter(id => !liveBookIds.has(id)))
        for (const id of retiredCandidates) if (!liveBookIds.has(id)) finalRetiredBooks.add(id)

        const unresolvedMap = new Map()
        for (const u of [...(proj.unresolved || []), ...unresolved]) {
            const uk = u?.entityKey || JSON.stringify(u)
            if (!unresolvedMap.has(uk)) unresolvedMap.set(uk, u)
        }

        return {
            booksMeta: [...booksById.values()],
            retiredBookIds: [...finalRetiredBooks],
            progressDivergences: proj.progressDivergences || [],
            conflicts: proj.conflicts || [],
            settingsEntries: proj.settingsEntries,
            readingPresets: proj.readingPresets,
            retiredReadingPresetIds: proj.retiredReadingPresetIds,
            bookSettingsOverrides: proj.bookSettingsOverrides,
            unresolved: [...unresolvedMap.values()],
            touchedEntityKeys: targetRows.map(r => r.key)
        }
    })
}
