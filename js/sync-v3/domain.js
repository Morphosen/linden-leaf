// js/sync-v3/domain.js
// EP-SCK+ 4+1 lane registry, 12 business entity schemas, structured key builders,
// and deterministic business projection + conflict convergence rules.
// Zero DOM, IndexedDB, Tauri, or network dependencies.

import { stripSensitiveConfigFields } from '../sync-config-contract.js'
import {
    KernelValidationError,
    canonicalEntityKey,
    fieldValues,
    parseEntityKey,
    validateEntityState
} from './kernel.js'

export const LANES = Object.freeze({
    HOT: 'hot',
    MAIN: 'main',
    TRANS: 'trans',
    INK: 'ink',
    ASSETS: 'assets'
})

export const SYNC_LANES = Object.freeze([LANES.HOT, LANES.MAIN, LANES.TRANS, LANES.INK])
export const ASSET_INLINE_THRESHOLD_BYTES = 64 * 1024 // 64 KiB

export const ENTITY_LANE_MAP = Object.freeze({
    progress: LANES.HOT,
    book: LANES.MAIN,
    tag_def: LANES.MAIN,
    book_tag: LANES.MAIN,
    custom_list: LANES.MAIN,
    list_member: LANES.MAIN,
    highlight: LANES.MAIN,
    bookmark: LANES.MAIN,
    portal: LANES.MAIN,
    reading_session: LANES.MAIN,
    settings: LANES.MAIN,
    reading_preset: LANES.MAIN,
    book_settings: LANES.MAIN,
    chapter_translation: LANES.TRANS,
    pdf_drawing: LANES.INK
})

export function getLaneForKind(kind) {
    const lane = ENTITY_LANE_MAP[kind]
    if (!lane) {
        throw new KernelValidationError(`Unknown entity kind with no lane mapping: ${kind}`)
    }
    return lane
}

export function getLaneForEntityKey(tupleOrKey) {
    const parsed = parseEntityKey(tupleOrKey)
    return getLaneForKind(parsed.kind)
}

export function assertEntityInLane(tupleOrKey, expectedLane) {
    const actual = getLaneForEntityKey(tupleOrKey)
    if (actual !== expectedLane) {
        throw new KernelValidationError(
            `Cross-lane placement forbidden: entity belongs to "${actual}", not "${expectedLane}"`,
            { actual, expectedLane }
        )
    }
    return true
}

export const makeProgressKey = (bookGen, contentVersion = 'default', mode = 'read') =>
    ['progress', String(bookGen), String(contentVersion || 'default'), String(mode || 'read')]
export const makeBookKey = (bookGen) => ['book', String(bookGen)]
export const makeTagDefKey = (tagGen) => ['tag_def', String(tagGen)]
export const makeBookTagKey = (bookGen, tagGen) => ['book_tag', String(bookGen), null, String(tagGen)]
export const makeCustomListKey = (listGen) => ['custom_list', String(listGen)]
export const makeListMemberKey = (listGen, bookGen) => ['list_member', String(listGen), null, String(bookGen)]
export const makeHighlightKey = (annotationGen) => ['highlight', String(annotationGen)]
export const makeBookmarkKey = (bookmarkGen) => ['bookmark', String(bookmarkGen)]
export const makePortalKey = (portalGen) => ['portal', String(portalGen)]
export const makeSessionKey = (segmentId) => ['reading_session', String(segmentId)]
export const makeSettingsKey = (scope = 'global') => ['settings', String(scope)]
export const makeReadingPresetKey = (presetId) => ['reading_preset', String(presetId)]
export const makeBookSettingsKey = (bookGen) => ['book_settings', String(bookGen)]
export const makeTranslationKey = (bookGen, variantKey, paragraphId) =>
    ['chapter_translation', String(bookGen), String(variantKey), String(paragraphId)]
export const makePdfDrawingKey = (bookGen, versionKey = 'default', pageIndex = 0) =>
    ['pdf_drawing', String(bookGen), String(versionKey || 'default'), String(pageIndex)]

function pickDeterministicCandidate(candidates, tieField = null) {
    if (!candidates || candidates.length === 0) return null
    if (candidates.length === 1) return candidates[0]
    const sorted = [...candidates].sort((a, b) => {
        if (tieField && a.value && b.value) {
            const av = String(a.value[tieField] ?? '')
            const bv = String(b.value[tieField] ?? '')
            if (av !== bv) return av < bv ? -1 : 1
        }
        if (a.actor !== b.actor) return a.actor < b.actor ? -1 : 1
        if (a.seq !== b.seq) return a.seq - b.seq
        return a.valueCanon < b.valueCanon ? -1 : a.valueCanon > b.valueCanon ? 1 : 0
    })
    return sorted[0]
}

function resolveSingleField(state, field) {
    const vals = fieldValues(state, field)
    if (vals.length === 0) return { present: false, value: undefined, candidates: [] }
    const winner = pickDeterministicCandidate(vals)
    return {
        present: true,
        value: winner.value,
        candidates: vals
    }
}

export function isEntityTombstoned(state) {
    validateEntityState(state)
    return state.V.length > 0 && state.P.length === 0
}

/**
 * Pure PDF ink branch projection:
 * - Never synthesizes a new authoritative CRDT dot during join (keeps associativity).
 * - If all concurrent branches share a verifiable common prefix and only differ by
 *   pure `pen` / `marker` appends (no `eraser`, no `clear`), projects deterministic union.
 * - If any concurrent branch contains `eraser` or `cleared`, flags conflict for explicit UI choice.
 */
function projectLegacyDrawingBranches(branchCandidates) {
    if (!branchCandidates || branchCandidates.length === 0) {
        return { strokes: [], conflict: false, branches: [] }
    }
    if (branchCandidates.length === 1) {
        const only = branchCandidates[0].value || {}
        return {
            strokes: Array.isArray(only.strokes) ? only.strokes : [],
            cleared: Boolean(only.cleared),
            conflict: false,
            branches: branchCandidates
        }
    }

    const ordered = [...branchCandidates].sort((a, b) =>
        (a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : a.seq - b.seq)
    )
    const branches = ordered.map(c => ({
        actor: c.actor,
        seq: c.seq,
        strokes: Array.isArray(c.value?.strokes) ? c.value.strokes : [],
        cleared: Boolean(c.value?.cleared),
        commonBaseIds: Array.isArray(c.value?.commonBaseIds) ? c.value.commonBaseIds : null
    }))

    // Find longest common stroke ID prefix across all branches
    const minLen = Math.min(...branches.map(b => b.strokes.length))
    let prefixLen = 0
    while (prefixLen < minLen) {
        const id0 = branches[0].strokes[prefixLen]?.id
        if (!id0 || branches.some(b => b.strokes[prefixLen]?.id !== id0)) break
        prefixLen++
    }

    // Check if any branch is cleared or has non-pen/marker (eraser) strokes after the common prefix
    let unsafeConflict = false
    for (const b of branches) {
        if (b.cleared) {
            unsafeConflict = true
            break
        }
        for (let i = prefixLen; i < b.strokes.length; i++) {
            const tool = b.strokes[i]?.tool || 'pen'
            if (tool !== 'pen' && tool !== 'marker') {
                unsafeConflict = true
                break
            }
        }
        if (unsafeConflict) break
    }

    if (unsafeConflict) {
        return {
            strokes: branches[0].strokes,
            cleared: branches[0].cleared,
            conflict: true,
            conflictReason: 'concurrent_erase_or_clear',
            branches: ordered
        }
    }

    // Pure append union: common prefix + deterministic ordered appends deduplicated by stroke.id
    const prefix = branches[0].strokes.slice(0, prefixLen)
    const seenIds = new Set(prefix.map(s => s?.id).filter(Boolean))
    const appended = []
    for (const b of branches) {
        for (let i = prefixLen; i < b.strokes.length; i++) {
            const st = b.strokes[i]
            if (!st || (st.id && seenIds.has(st.id))) continue
            if (st.id) seenIds.add(st.id)
            appended.push(st)
        }
    }
    return {
        strokes: [...prefix, ...appended],
        cleared: false,
        conflict: false,
        branches: ordered
    }
}

export function projectPdfDrawingBranches(branchCandidates = [], {
    pageKey = null, events = new Map(), resolveStroke = stroke => stroke
} = {}) {
    const ordered = [...branchCandidates].sort((a, b) => a.actor < b.actor ? -1 : a.actor > b.actor ? 1 : a.seq - b.seq)
    const legacy = branch => Array.isArray(branch.value?.strokes) ? branch.value.strokes : []
    const checked = strokes => {
        const resolved = strokes.filter(Boolean).map(resolveStroke)
        return resolved.includes(null) ? null : resolved
    }
    if (ordered.every(branch => !isInkBranch(branch.value))) {
        const result = projectLegacyDrawingBranches(ordered)
        const strokes = checked(result.strokes)
        return { ...result, strokes, rawStrokes: result.strokes, unresolved: !strokes,
            observed: (result.conflict ? ordered.slice(0, 1) : ordered).map(({ actor, seq }) => [actor, seq]) }
    }

    const orders = ordered.map(branch => isInkBranch(branch.value)
        ? [...iterateInkBranch(branch.value)].map(([writer, seq]) => inkEventKey(pageKey, writer, seq)) : null)
    if (orders.some(order => order?.some(key => !events.has(key)))) return { unresolved: true, branches: ordered }
    const projected = orders.includes(null)
        ? { order: orders[0], conflictReason: 'concurrent_legacy_and_event' }
        : mergeInkOrders(orders, events)
    let raw = legacy(ordered[0])
    let cleared = Boolean(ordered[0].value?.cleared)
    if (projected.order) {
        raw = []
        cleared = false
        for (const key of projected.order) {
            const event = events.get(key)
            if (event.kind === 'clear') {
                raw.length = 0
                cleared = true
            } else raw.push(inkStroke(event))
        }
        cleared &&= raw.length === 0
    }
    const strokes = checked(raw)
    return { ...projected, strokes, rawStrokes: raw, cleared, unresolved: !strokes, branches: ordered,
        conflict: Boolean(projected.conflictReason),
        observed: (projected.conflictReason ? ordered.slice(0, 1) : ordered).map(({ actor, seq }) => [actor, seq]) }
}

export function sanitizeSettingsForSync(raw) {
    if (Array.isArray(raw)) return raw.map(value => sanitizeSettingsForSync(value))
    if (raw === null || typeof raw !== 'object') return raw
    return Object.fromEntries(Object.entries(stripSensitiveConfigFields(raw))
        .filter(([key]) => !/^(?:sync(?:config|user|pass(?:word)?|url|endpoint)|webdav(?:user|pass(?:word)?|url)|authorization|(?:access|refresh)token|clientsecret|__proto__|constructor|prototype)$/i.test(key))
        .map(([key, value]) => [key, sanitizeSettingsForSync(value)]))
}

export function projectEntityMap(stateMap, options = {}) {
    const entries = stateMap instanceof Map
        ? Array.from(stateMap.entries())
        : Object.entries(stateMap || {})

    const booksMap = new Map()
    const retiredBooks = new Set()
    const retiredBooksMeta = new Map()
    const progressByBook = new Map()
    const tagDefs = new Map()
    const retiredTags = new Set()
    const bookTagEdges = []
    const customListsMap = new Map()
    const retiredLists = new Set()
    const listMemberEdges = []
    const rawHighlights = []
    const rawBookmarks = []
    const rawPortals = []
    const readingSessions = []
    const settingsEntries = []
    const readingPresets = []
    const bookSettingsOverrides = {}
    const chapterTranslationsMap = new Map()
    const pdfDrawings = []

    const conflicts = []
    const progressDivergences = []
    const unresolved = []
    const orphanRecovery = {
        highlights: [],
        bookmarks: [],
        pdfDrawings: []
    }

    for (const [rawKey, state] of entries) {
        validateEntityState(state)
        const parsed = parseEntityKey(rawKey)
        const kind = parsed.kind
        const genId = parsed.generationId

        if (kind === 'book') {
            const presence = resolveSingleField(state, 'presence')
            const coreMeta = resolveSingleField(state, 'coreMeta')
            if (!presence.present || presence.value !== true) {
                retiredBooks.add(genId)
                if (coreMeta.value && typeof coreMeta.value === 'object') {
                    retiredBooksMeta.set(genId, { ...coreMeta.value, id: genId })
                }
                continue
            }
            const book = {
                ...(coreMeta.present && typeof coreMeta.value === 'object' ? coreMeta.value : {}),
                id: genId
            }
            const optFields = [
                'customTitle', 'customAuthor', 'isFavorite', 'isArchived',
                'archivedAt', 'readingStatus', 'completedAt', 'rating',
                'cloudBackup', 'coverMeta', 'cropSettings'
            ]
            for (const f of optFields) {
                const res = resolveSingleField(state, f)
                if (res.present) {
                    book[f] = res.value
                    if (res.candidates.length > 1) {
                        conflicts.push({
                            id: `conflict:${parsed.key}:${f}`,
                            entityKey: parsed.key,
                            kind: 'book',
                            bookId: genId,
                            field: f,
                            candidates: res.candidates
                        })
                    }
                }
            }
            const asset = resolveSingleField(state, 'asset')
            if (asset.present) book.syncAsset = asset.value
            booksMap.set(genId, book)
        } else if (kind === 'progress') {
            const pos = resolveSingleField(state, 'position')
            if (!pos.present || !pos.value || typeof pos.value !== 'object') continue
            if (pos.candidates.length > 1) {
                progressDivergences.push({
                    entityKey: parsed.key,
                    bookId: genId,
                    contentVersion: parsed.version,
                    mode: parsed.subkey,
                    candidates: pos.candidates
                })
            }
            const existing = progressByBook.get(genId)
            // Keep first deterministic position or highest updatedAt strictly as display hint if multiple versions exist
            if (!existing || (pos.value.updatedAt || 0) > (existing.updatedAt || 0)) {
                progressByBook.set(genId, pos.value)
            }
        } else if (kind === 'tag_def') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredTags.add(genId)
                continue
            }
            const nameRes = resolveSingleField(state, 'name')
            const colorRes = resolveSingleField(state, 'color')
            const createdRes = resolveSingleField(state, 'createdAt')
            tagDefs.set(genId, {
                id: genId,
                name: nameRes.present ? nameRes.value : genId,
                color: colorRes.present ? colorRes.value : null,
                createdAt: createdRes.present ? createdRes.value : 0
            })
        } else if (kind === 'book_tag') {
            const presence = resolveSingleField(state, 'presence')
            if (presence.present && presence.value === true && parsed.subkey) {
                bookTagEdges.push({ bookGen: genId, tagGen: parsed.subkey, entityKey: parsed.key })
            }
        } else if (kind === 'custom_list') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredLists.add(genId)
                continue
            }
            const nameRes = resolveSingleField(state, 'name')
            const descRes = resolveSingleField(state, 'description')
            const createdRes = resolveSingleField(state, 'createdAt')
            customListsMap.set(genId, {
                id: genId,
                name: nameRes.present ? nameRes.value : '',
                description: descRes.present ? descRes.value : '',
                createdAt: createdRes.present ? createdRes.value : 0,
                bookIds: []
            })
        } else if (kind === 'list_member') {
            const presence = resolveSingleField(state, 'presence')
            if (presence.present && presence.value === true && parsed.subkey) {
                const orderRes = resolveSingleField(state, 'order')
                listMemberEdges.push({
                    listGen: genId,
                    bookGen: parsed.subkey,
                    order: orderRes.present ? Number(orderRes.value) || 0 : 0,
                    entityKey: parsed.key
                })
            }
        } else if (kind === 'highlight') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) {
                // Concurrent note edits on a deleted highlight remain recoverable
                const noteVals = fieldValues(state, 'note')
                const anchorVals = fieldValues(state, 'anchor')
                if (noteVals.length > 0 || anchorVals.length > 0) {
                    const bookRef = resolveSingleField(state, 'bookRef')
                    orphanRecovery.highlights.push({
                        id: genId,
                        entityKey: parsed.key,
                        bookId: bookRef.value?.bookGen || null,
                        text: anchorVals[0]?.value?.text || '',
                        note: noteVals[0]?.value || '',
                        candidates: noteVals
                    })
                }
                continue
            }
            const bookRef = resolveSingleField(state, 'bookRef')
            const anchor = resolveSingleField(state, 'anchor')
            const note = resolveSingleField(state, 'note')
            const style = resolveSingleField(state, 'style')
            if (note.candidates.length > 1) {
                conflicts.push({
                    id: `conflict:${parsed.key}:note`,
                    entityKey: parsed.key,
                    kind: 'highlight',
                    annotationId: genId,
                    bookId: bookRef.value?.bookGen || null,
                    field: 'note',
                    candidates: note.candidates
                })
            }
            if (anchor.candidates.length > 1) {
                conflicts.push({
                    id: `conflict:${parsed.key}:anchor`,
                    entityKey: parsed.key,
                    kind: 'highlight',
                    annotationId: genId,
                    bookId: bookRef.value?.bookGen || null,
                    field: 'anchor',
                    candidates: anchor.candidates
                })
            }
            const anchorObj = (anchor.present && typeof anchor.value === 'object') ? anchor.value : {}
            const styleObj = (style.present && typeof style.value === 'object') ? style.value : {}
            const refObj = (bookRef.present && typeof bookRef.value === 'object') ? bookRef.value : {}
            rawHighlights.push({
                id: genId,
                bookId: refObj.bookGen || anchorObj.bookId || '',
                blobRevision: refObj.blobRevision || null,
                revisionOrigin: refObj.revisionOrigin || null,
                documentHash: refObj.documentHash || null,
                cfi: anchorObj.cfi || null,
                text: anchorObj.text || '',
                formatType: anchorObj.formatType || undefined,
                pageIndex: anchorObj.pageIndex ?? undefined,
                pdfTarget: anchorObj.pdfTarget || undefined,
                chapterTitle: anchorObj.chapterTitle || '',
                createdAt: anchorObj.createdAt || 0,
                note: note.present ? note.value : '',
                color: styleObj.color || '#facc15',
                style: styleObj.style || 'highlight',
                _entityKey: parsed.key
            })
        } else if (kind === 'bookmark') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) continue
            const bookRef = resolveSingleField(state, 'bookRef')
            const anchor = resolveSingleField(state, 'anchor')
            const refObj = (bookRef.present && typeof bookRef.value === 'object') ? bookRef.value : {}
            const anchorObj = (anchor.present && typeof anchor.value === 'object') ? anchor.value : {}
            rawBookmarks.push({
                id: genId,
                bookId: refObj.bookGen || '',
                blobRevision: refObj.blobRevision || null,
                revisionOrigin: refObj.revisionOrigin || null,
                documentHash: refObj.documentHash || null,
                ...anchorObj,
                _entityKey: parsed.key
            })
        } else if (kind === 'portal') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) continue
            const ep = resolveSingleField(state, 'endpoints')
            if (!ep.present || typeof ep.value !== 'object') continue
            rawPortals.push({
                id: genId,
                ...ep.value,
                _entityKey: parsed.key
            })
        } else if (kind === 'reading_session') {
            const seg = resolveSingleField(state, 'segment')
            if (seg.present && seg.value && typeof seg.value === 'object') {
                readingSessions.push({ id: genId, ...seg.value })
            }
        } else if (kind === 'settings') {
            const data = resolveSingleField(state, 'data')
            if (data.present && data.value && typeof data.value === 'object') {
                settingsEntries.push({ scope: genId, data: sanitizeSettingsForSync(data.value) })
            }
        } else if (kind === 'reading_preset') {
            const presence = resolveSingleField(state, 'presence')
            if (!presence.present || presence.value !== true) continue
            const data = resolveSingleField(state, 'data')
            if (data.present && data.value && typeof data.value === 'object') {
                readingPresets.push({ id: genId, ...data.value })
            }
        } else if (kind === 'book_settings') {
            const data = resolveSingleField(state, 'data')
            if (data.present && (data.value === null || typeof data.value === 'object')) {
                bookSettingsOverrides[genId] = sanitizeSettingsForSync(data.value)
            }
        } else if (kind === 'chapter_translation') {
            const variantMeta = resolveSingleField(state, 'variantMeta')
            const human = resolveSingleField(state, 'human')
            const machine = resolveSingleField(state, 'machine')
            if (!variantMeta.present && !human.present && !machine.present) continue
            const vm = (variantMeta.present && typeof variantMeta.value === 'object') ? variantMeta.value : {}
            const variantKey = parsed.version || vm.variantKey || 'default'
            const chapterGroupId = `${genId}::${variantKey}`
            if (!chapterTranslationsMap.has(chapterGroupId)) {
                chapterTranslationsMap.set(chapterGroupId, {
                    id: chapterGroupId,
                    bookId: genId,
                    variantKey,
                    chapterKey: vm.chapterSourceKey || vm.chapterKey || variantKey,
                    contentHash: vm.contentHash || '',
                    sourceHash: vm.sourceHash || null,
                    parserVersion: vm.parserVersion || 1,
                    targetLanguage: vm.targetLanguage || 'zh',
                    promptVersion: vm.promptVersion || 1,
                    modelPolicy: vm.modelPolicy || null,
                    totalParagraphs: vm.totalParagraphs || 0,
                    paragraphs: []
                })
            }
            const chap = chapterTranslationsMap.get(chapterGroupId)
            const chosen = human.present ? human : machine
            if (human.candidates.length > 1 || (!human.present && machine.candidates.length > 1)) {
                const cands = human.candidates.length > 1 ? human.candidates : machine.candidates
                conflicts.push({
                    id: `conflict:${parsed.key}:translation`,
                    entityKey: parsed.key,
                    kind: 'chapter_translation',
                    bookId: genId,
                    paragraphId: parsed.subkey,
                    candidates: cands
                })
            }
            if (chosen.present && chosen.value) {
                chap.paragraphs.push({
                    id: parsed.subkey,
                    sourceOrigin: human.present ? 'human' : 'machine',
                    ...(typeof chosen.value === 'object' ? chosen.value : { translation: chosen.value })
                })
            }
        } else if (kind === 'pdf_drawing') {
            const branchVals = fieldValues(state, 'branch')
            if (branchVals.length === 0) continue
            const proj = options.pdfInkProjections?.get(parsed.key) || projectPdfDrawingBranches(branchVals)
            if (proj.unresolved) {
                unresolved.push({ entityKey: parsed.key, reason: 'missing-ink-event' })
                continue
            }
            const versionKey = parsed.version || 'default'
            const pageIndex = Number(parsed.subkey) || 0
            if (proj.conflict) {
                conflicts.push({
                    id: `conflict:${parsed.key}:branch`,
                    entityKey: parsed.key,
                    kind: 'pdf_drawing',
                    bookId: genId,
                    pageIndex,
                    versionKey,
                    candidates: proj.branches
                })
            }
            if (retiredBooks.has(genId) || (!booksMap.has(genId) && options.requireSurvivingParent !== false)) {
                orphanRecovery.pdfDrawings.push({
                    id: `${genId}_page_${pageIndex}`,
                    bookId: genId,
                    pageIndex,
                    versionKey,
                    strokes: proj.strokes,
                    cleared: proj.cleared
                })
            } else {
                pdfDrawings.push({
                    id: `${genId}_page_${pageIndex}`,
                    bookId: genId,
                    pageIndex,
                    versionKey,
                    strokes: proj.strokes,
                    cleared: proj.cleared
                })
            }
        }
    }

    // Attach progress & OR-set tags onto surviving books
    const tagsByBook = new Map()
    for (const edge of bookTagEdges) {
        if (retiredBooks.has(edge.bookGen) || !booksMap.has(edge.bookGen)) continue
        if (retiredTags.has(edge.tagGen)) continue
        const tagDef = tagDefs.get(edge.tagGen)
        const tagName = tagDef ? tagDef.name : edge.tagGen
        if (!tagsByBook.has(edge.bookGen)) tagsByBook.set(edge.bookGen, new Set())
        tagsByBook.get(edge.bookGen).add(tagName)
    }

    for (const [bookGen, book] of booksMap.entries()) {
        if (progressByBook.has(bookGen)) {
            book.progress = progressByBook.get(bookGen)
        }
        const tagSet = tagsByBook.get(bookGen)
        book.tags = tagSet ? Array.from(tagSet).sort() : (Array.isArray(book.tags) ? book.tags : [])
        const listIds = []
        for (const edge of listMemberEdges) {
            if (edge.bookGen === bookGen && customListsMap.has(edge.listGen) && !retiredLists.has(edge.listGen)) {
                listIds.push(edge.listGen)
            }
        }
        book.customListIds = Array.from(new Set(listIds)).sort()
    }

    // Populate customLists bookIds sorted by edge order -> bookGen
    const membersByList = new Map()
    for (const edge of listMemberEdges) {
        if (retiredLists.has(edge.listGen) || !customListsMap.has(edge.listGen)) continue
        if (retiredBooks.has(edge.bookGen) || !booksMap.has(edge.bookGen)) continue
        if (!membersByList.has(edge.listGen)) membersByList.set(edge.listGen, [])
        membersByList.get(edge.listGen).push(edge)
    }
    for (const [listGen, listObj] of customListsMap.entries()) {
        const edges = (membersByList.get(listGen) || []).sort((a, b) =>
            (a.order - b.order) || (a.bookGen < b.bookGen ? -1 : a.bookGen > b.bookGen ? 1 : 0)
        )
        listObj.bookIds = edges.map(e => e.bookGen)
    }

    // Filter active highlights / bookmarks / portals against retired or missing parents
    const highlights = []
    for (const hl of rawHighlights) {
        if (retiredBooks.has(hl.bookId)) {
            orphanRecovery.highlights.push(hl)
        } else if (!booksMap.has(hl.bookId)) {
            unresolved.push({ kind: 'highlight', id: hl.id, missingParentBookGen: hl.bookId, entityKey: hl._entityKey })
            orphanRecovery.highlights.push(hl)
        } else {
            highlights.push(hl)
        }
    }

    const bookmarks = []
    for (const bm of rawBookmarks) {
        if (retiredBooks.has(bm.bookId)) {
            orphanRecovery.bookmarks.push(bm)
        } else if (!booksMap.has(bm.bookId)) {
            unresolved.push({ kind: 'bookmark', id: bm.id, missingParentBookGen: bm.bookId, entityKey: bm._entityKey })
            orphanRecovery.bookmarks.push(bm)
        } else {
            bookmarks.push(bm)
        }
    }

    const portals = []
    for (const p of rawPortals) {
        const srcOk = booksMap.has(p.sourceBookId) && !retiredBooks.has(p.sourceBookId)
        const tgtOk = booksMap.has(p.targetBookId) && !retiredBooks.has(p.targetBookId)
        if (!srcOk || !tgtOk) {
            unresolved.push({
                kind: 'portal',
                id: p.id,
                sourceBookId: p.sourceBookId,
                targetBookId: p.targetBookId,
                entityKey: p._entityKey
            })
        } else {
            portals.push(p)
        }
    }

    // Finalize chapter translation derived completion status
    const chapterTranslations = []
    for (const ct of chapterTranslationsMap.values()) {
        ct.paragraphs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        const completedCount = ct.paragraphs.filter(p => p.status === 'completed' || Boolean(p.translation)).length
        ct.status = ct.totalParagraphs > 0 && completedCount >= ct.totalParagraphs ? 'completed' : 'partial'
        chapterTranslations.push(ct)
    }

    return {
        booksMeta: Array.from(booksMap.values()),
        retiredBookIds: Array.from(retiredBooks),
        retiredBooksMeta: Array.from(retiredBooksMeta.values()),
        tagDefs: Array.from(tagDefs.values()),
        customLists: Array.from(customListsMap.values()),
        highlights,
        bookmarks,
        portals,
        readingSessions,
        settings: settingsEntries.find(e => e.scope === 'global')?.data || {},
        readingPresets,
        bookSettingsOverrides,
        chapterTranslations,
        pdfDrawings,
        conflicts,
        progressDivergences,
        unresolved,
        orphanRecovery
    }
}
import { inkEventKey, inkStroke, isInkBranch, iterateInkBranch, mergeInkOrders } from './ink.js'
