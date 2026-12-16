// js/sync-v3/domain.js
// EP-SCK+ 4+1 lane registry, 12 business entity schemas, structured key builders,
// and deterministic business projection + conflict convergence rules.
// Zero DOM, IndexedDB, Tauri, or network dependencies.

import { stripSensitiveConfigFields } from '../sync-config-contract.js'
import {
    KernelValidationError,
    canonicalEntityKey,
    canonicalJson,
    fieldValues,
    indexValidatedFields,
    parseEntityKey,
    safeJsonParse,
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
export const ENTITY_KEY_BUILDERS = Object.freeze({
    progress: makeProgressKey, book: makeBookKey, tagDef: makeTagDefKey, bookTag: makeBookTagKey,
    customList: makeCustomListKey, listMember: makeListMemberKey, highlight: makeHighlightKey,
    bookmark: makeBookmarkKey, portal: makePortalKey, session: makeSessionKey, settings: makeSettingsKey,
    readingPreset: makeReadingPresetKey, bookSettings: makeBookSettingsKey,
    translation: makeTranslationKey, pdfDrawing: makePdfDrawingKey
})
export const resolvePdfDrawingVersionKey = (versionMeta = {}) =>
    versionMeta?.documentHash ? ('dh:' + versionMeta.documentHash) : (versionMeta?.blobRevision || 'default')

export const PRESENCE_GOVERNED_KINDS = Object.freeze(new Set([
    'book', 'tag_def', 'book_tag', 'custom_list', 'list_member',
    'highlight', 'bookmark', 'portal', 'reading_preset'
]))

export function isEntityLive(kind, state) {
    const P = Array.isArray(state?.P) ? state.P : null
    if (!P || P.length === 0) return false
    if (PRESENCE_GOVERNED_KINDS.has(kind)) {
        return P.some(d => d[2] === 'presence' && d[3] === 'true')
    }
    return true
}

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

function resolveSingleField(stateOrIndex, field) {
    const vals = stateOrIndex instanceof Map
        ? (stateOrIndex.get(field) || [])
        : fieldValues(stateOrIndex, field)
    if (vals.length === 0) return { present: false, value: undefined, candidates: [] }
    const winner = pickDeterministicCandidate(vals)
    const seen = new Set()
    const distinct = []
    for (const entry of [winner, ...vals]) {
        const key = entry.valueCanon ?? canonicalJson(entry.value)
        if (seen.has(key)) continue
        seen.add(key)
        distinct.push(entry)
    }
    return {
        present: true,
        value: winner.value,
        candidates: distinct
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

function readSettingsFields(fields) {
    const splitEntries = []
    const splitConflicts = []
    for (const field of fields.keys()) {
        if (field === 'data') continue
        const resolved = resolveSingleField(fields, field)
        const cleanValue = sanitizeSettingsForSync(resolved.value)
        splitEntries.push([field, cleanValue])
        const distinct = new Map()
        for (const cand of resolved.candidates) {
            const val = sanitizeSettingsForSync(cand.value)
            distinct.set(canonicalJson(val), val)
        }
        if (distinct.size > 1) splitConflicts.push({ field, values: [...distinct.values()] })
    }
    const split = sanitizeSettingsForSync(Object.fromEntries(splitEntries))
    return { split, splitConflicts }
}

export function buildSettingsPatch(prevState, incomingValue, { resolveConflicts = false } = {}) {
    const clean = sanitizeSettingsForSync(incomingValue)
    const fields = prevState?.P?.length ? indexValidatedFields(prevState) : new Map()
    if (!clean || typeof clean !== 'object' || Array.isArray(clean)) return null

    const { split } = readSettingsFields(fields)
    const patch = {}
    if (fields.has('data')) patch.data = ['remove']
    for (const [key, value] of Object.entries(clean)) {
        const hasFieldConflict = resolveConflicts && resolveSingleField(fields, key).candidates.length > 1
        if (hasFieldConflict || !Object.hasOwn(split, key) || canonicalJson(split[key]) !== canonicalJson(value)) {
            patch[key] = ['put', value]
        }
    }
    return Object.keys(patch).length ? patch : null
}

export function buildRecoveryPatch(kind, current, saved, live) {
    if (!live) {
        const fields = [...new Set(current.P.map(dot => dot[2]))]
        const remove = kind === 'book' ? fields.filter(field => field === 'presence') : fields
        return remove.length ? Object.fromEntries(remove.map(field => [field, ['remove']])) : null
    }
    const fields = indexValidatedFields(saved)
    if (kind === 'settings') {
        const { split } = readSettingsFields(fields)
        return buildSettingsPatch(current, split, { resolveConflicts: true })
    }
    const patch = Object.fromEntries([...fields.keys()].map(field => [field, ['put', resolveSingleField(fields, field).value]]))
    return Object.keys(patch).length ? patch : null
}

export function sameProgressDocument(left, right) {
    if (left.documentHash && right.documentHash) return left.documentHash === right.documentHash
    if (left.blobRevision || right.blobRevision) return left.blobRevision === right.blobRevision
    return !left.documentHash && !right.documentHash
}

export function selectMatchingProgress(entries, snapshot = null, mode = null) {
    if (!Array.isArray(entries) || entries.length === 0) return null
    const targetMode = mode || snapshot?.mode || null
    const modeMatches = targetMode
        ? entries.filter(e => e.mode === targetMode)
        : entries.filter(e => e.mode === 'read')
    const docHash = snapshot?.documentHash || null
    const blobRev = snapshot?.blobRevision || null
    const pool = (modeMatches.length ? modeMatches : entries).filter(entry => {
        if (!docHash) return true
        const entryHash = entry.position?.documentHash ||
            (typeof entry.contentVersion === 'string' && entry.contentVersion.startsWith('dh:') ? entry.contentVersion.slice(3) : null)
        return !entryHash || entryHash === docHash
    })

    if (docHash) {
        const byHash = pool.find(e => e.contentVersion === `dh:${docHash}` || e.position?.documentHash === docHash)
        if (byHash) return byHash.position
    }
    if (blobRev) {
        const byRev = pool.find(e => e.contentVersion === blobRev || e.position?.blobRevision === blobRev)
        if (byRev) return byRev.position
    }
    const fallbackDefault = pool.find(e =>
        e.contentVersion === 'default' &&
        (!docHash || !e.position?.documentHash || e.position.documentHash === docHash) &&
        (!blobRev || !e.position?.blobRevision || e.position.blobRevision === blobRev)
    )
    if (fallbackDefault) return fallbackDefault.position
    if (docHash || blobRev) return null
    return pool[0]?.position || null
}

export function projectEntityMap(stateMap, options = {}) {
    const entries = stateMap instanceof Map
        ? Array.from(stateMap.entries())
        : Object.entries(stateMap || {})

    const booksMap = new Map()
    const retiredBooks = new Set()
    const retiredBooksMeta = new Map()
    const progressByBook = new Map()
    const progressEntriesByBook = new Map()
    const tagDefs = new Map()
    const retiredTags = new Set()
    const bookTagEdges = []
    const customListsMap = new Map()
    const retiredLists = new Set()
    const listMemberEdges = []
    const retiredHighlights = new Set()
    const retiredBookmarks = new Set()
    const retiredPortals = new Set()
    const rawHighlights = []
    const rawBookmarks = []
    const rawPortals = []
    const rawPdfDrawings = []
    const readingSessions = []
    const settingsEntries = []
    const readingPresets = []
    const retiredReadingPresets = new Set()
    const bookSettingsOverrides = {}
    const chapterTranslationsMap = new Map()
    const tombstonedTranslationGroups = new Map()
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
        const fields = indexValidatedFields(state)
        const parsed = parseEntityKey(rawKey)
        const kind = parsed.kind
        const genId = parsed.generationId

        if (kind === 'book') {
            const presence = resolveSingleField(fields, 'presence')
            const coreMeta = resolveSingleField(fields, 'coreMeta')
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
            const userConflictBookFields = new Set(['customTitle', 'customAuthor', 'rating'])
            for (const f of optFields) {
                const res = resolveSingleField(fields, f)
                if (res.present) {
                    book[f] = res.value
                    if (res.candidates.length > 1 && userConflictBookFields.has(f)) {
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
            const asset = resolveSingleField(fields, 'asset')
            if (asset.present) {
                book.syncAsset = asset.value
                if (asset.candidates.length > 1) {
                    conflicts.push({
                        id: `conflict:${parsed.key}:asset`,
                        entityKey: parsed.key,
                        kind: 'book_asset',
                        bookId: genId,
                        field: 'asset',
                        candidates: asset.candidates
                    })
                }
            }
            booksMap.set(genId, book)
        } else if (kind === 'progress') {
            const pos = resolveSingleField(fields, 'position')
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
            const entry = {
                entityKey: parsed.key,
                contentVersion: parsed.version || 'default',
                mode: parsed.subkey || 'read',
                position: pos.value,
                updatedAt: Number(pos.value.updatedAt) || 0,
                fraction: Number(pos.value.fraction) || 0
            }
            let list = progressEntriesByBook.get(genId)
            if (!list) {
                list = []
                progressEntriesByBook.set(genId, list)
            }
            list.push(entry)
        } else if (kind === 'tag_def') {
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredTags.add(genId)
                continue
            }
            const nameRes = resolveSingleField(fields, 'name')
            const colorRes = resolveSingleField(fields, 'color')
            const createdRes = resolveSingleField(fields, 'createdAt')
            tagDefs.set(genId, {
                id: genId,
                name: nameRes.present ? nameRes.value : genId,
                color: colorRes.present ? colorRes.value : null,
                createdAt: createdRes.present ? createdRes.value : 0
            })
        } else if (kind === 'book_tag') {
            const presence = resolveSingleField(fields, 'presence')
            if (presence.present && presence.value === true && parsed.subkey) {
                bookTagEdges.push({ bookGen: genId, tagGen: parsed.subkey, entityKey: parsed.key })
            }
        } else if (kind === 'custom_list') {
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredLists.add(genId)
                continue
            }
            const nameRes = resolveSingleField(fields, 'name')
            const descRes = resolveSingleField(fields, 'description')
            const createdRes = resolveSingleField(fields, 'createdAt')
            customListsMap.set(genId, {
                id: genId,
                name: nameRes.present ? nameRes.value : '',
                description: descRes.present ? descRes.value : '',
                createdAt: createdRes.present ? createdRes.value : 0,
                bookIds: []
            })
        } else if (kind === 'list_member') {
            const presence = resolveSingleField(fields, 'presence')
            if (presence.present && presence.value === true && parsed.subkey) {
                const orderRes = resolveSingleField(fields, 'order')
                listMemberEdges.push({
                    listGen: genId,
                    bookGen: parsed.subkey,
                    order: orderRes.present ? Number(orderRes.value) || 0 : 0,
                    entityKey: parsed.key
                })
            }
        } else if (kind === 'highlight') {
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredHighlights.add(genId)
                // Concurrent note edits on a deleted highlight remain recoverable
                const noteVals = fields.get('note') || []
                const anchorVals = fields.get('anchor') || []
                if (noteVals.length > 0 || anchorVals.length > 0) {
                    const bookRef = resolveSingleField(fields, 'bookRef')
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
            const bookRef = resolveSingleField(fields, 'bookRef')
            const anchor = resolveSingleField(fields, 'anchor')
            const note = resolveSingleField(fields, 'note')
            const style = resolveSingleField(fields, 'style')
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
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredBookmarks.add(genId)
                continue
            }
            const bookRef = resolveSingleField(fields, 'bookRef')
            const anchor = resolveSingleField(fields, 'anchor')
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
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredPortals.add(genId)
                continue
            }
            const ep = resolveSingleField(fields, 'endpoints')
            if (!ep.present || typeof ep.value !== 'object') continue
            rawPortals.push({
                id: genId,
                ...ep.value,
                _entityKey: parsed.key
            })
        } else if (kind === 'reading_session') {
            const seg = resolveSingleField(fields, 'segment')
            if (seg.present && seg.value && typeof seg.value === 'object') {
                readingSessions.push({ id: genId, ...seg.value })
            }
        } else if (kind === 'settings') {
            const { split, splitConflicts } = readSettingsFields(fields)
            if (Object.keys(split).length) settingsEntries.push({ scope: genId, data: split })
            for (const { field, values } of splitConflicts) {
                conflicts.push({
                    id: 'conflict:' + parsed.key + ':' + field,
                    kind,
                    entityKey: parsed.key,
                    field,
                    candidates: values.map(value => ({ value: { [field]: value }, preview: { [field]: value } }))
                })
            }
        } else if (kind === 'reading_preset') {
            const presence = resolveSingleField(fields, 'presence')
            if (!presence.present || presence.value !== true) {
                retiredReadingPresets.add(genId)
                continue
            }
            const data = resolveSingleField(fields, 'data')
            if (data.present && data.value && typeof data.value === 'object') {
                readingPresets.push({ id: genId, ...data.value })
            }
        } else if (kind === 'book_settings') {
            const data = resolveSingleField(fields, 'data')
            if (data.present && (data.value === null || typeof data.value === 'object')) {
                bookSettingsOverrides[genId] = sanitizeSettingsForSync(data.value)
            }
        } else if (kind === 'chapter_translation') {
            const variantMeta = resolveSingleField(fields, 'variantMeta')
            const human = resolveSingleField(fields, 'human')
            const machine = resolveSingleField(fields, 'machine')
            if (!variantMeta.present && !human.present && !machine.present) {
                if (state.V.length > 0) {
                    const vKey = parsed.version || 'default'
                    const gKey = `${genId}::${vKey}`
                    tombstonedTranslationGroups.set(gKey, { id: gKey, bookId: genId, variantKey: vKey })
                }
                continue
            }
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
                    updatedAt: Number(vm.updatedAt) || 0,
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
                const pUpdated = typeof chosen.value === 'object' ? (Number(chosen.value.updatedAt) || 0) : 0
                if (pUpdated > chap.updatedAt) chap.updatedAt = pUpdated
                chap.paragraphs.push({
                    id: parsed.subkey,
                    sourceOrigin: human.present ? 'human' : 'machine',
                    ...(typeof chosen.value === 'object' ? chosen.value : { translation: chosen.value })
                })
            }
        } else if (kind === 'pdf_drawing') {
            const branchVals = fields.get('branch') || []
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
            rawPdfDrawings.push({
                id: `${genId}_page_${pageIndex}`,
                orphanId: `${genId}::${versionKey}::${pageIndex}`,
                bookId: genId,
                pageIndex,
                versionKey,
                strokes: proj.strokes,
                cleared: proj.cleared
            })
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

    const listIdsByBook = new Map()
    const membersByList = new Map()
    for (const edge of listMemberEdges) {
        if (retiredLists.has(edge.listGen) || !customListsMap.has(edge.listGen)) continue
        if (retiredBooks.has(edge.bookGen) || !booksMap.has(edge.bookGen)) continue
        let bLists = listIdsByBook.get(edge.bookGen)
        if (!bLists) {
            bLists = new Set()
            listIdsByBook.set(edge.bookGen, bLists)
        }
        bLists.add(edge.listGen)
        let lEdges = membersByList.get(edge.listGen)
        if (!lEdges) {
            lEdges = []
            membersByList.set(edge.listGen, lEdges)
        }
        lEdges.push(edge)
    }

    for (const [bookGen, pList] of progressEntriesByBook.entries()) {
        pList.sort((a, b) =>
            (b.updatedAt - a.updatedAt) ||
            (b.fraction - a.fraction) ||
            (a.entityKey < b.entityKey ? -1 : a.entityKey > b.entityKey ? 1 : 0)
        )
        progressByBook.set(bookGen, pList[0].position)
    }

    for (const [bookGen, book] of booksMap.entries()) {
        if (progressEntriesByBook.has(bookGen)) {
            book.progressEntries = progressEntriesByBook.get(bookGen)
        }
        if (progressByBook.has(bookGen)) {
            book.progress = progressByBook.get(bookGen)
        }
        const tagSet = tagsByBook.get(bookGen)
        book.tags = tagSet ? Array.from(tagSet).sort() : (Array.isArray(book.tags) ? book.tags : [])
        const bLists = listIdsByBook.get(bookGen)
        book.customListIds = bLists ? Array.from(bLists).sort() : []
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

    for (const d of rawPdfDrawings) {
        if (retiredBooks.has(d.bookId) || (!booksMap.has(d.bookId) && options.requireSurvivingParent !== false)) {
            orphanRecovery.pdfDrawings.push(d)
        } else {
            pdfDrawings.push(d)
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

    const retiredTranslations = [...tombstonedTranslationGroups.values()]
        .filter(t => !chapterTranslationsMap.has(t.id))

    return {
        booksMeta: Array.from(booksMap.values()),
        retiredBookIds: Array.from(retiredBooks),
        retiredBooksMeta: Array.from(retiredBooksMeta.values()),
        retiredHighlightIds: Array.from(retiredHighlights),
        retiredBookmarkIds: Array.from(retiredBookmarks),
        retiredPortalIds: Array.from(retiredPortals),
        retiredListIds: Array.from(retiredLists),
        retiredTagIds: Array.from(retiredTags),
        retiredTranslations,
        tagDefs: Array.from(tagDefs.values()),
        customLists: Array.from(customListsMap.values()),
        highlights,
        bookmarks,
        portals,
        readingSessions,
        settings: settingsEntries.find(e => e.scope === 'global')?.data || {},
        settingsEntries,
        readingPresets,
        retiredReadingPresetIds: Array.from(retiredReadingPresets),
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

export function extractPrecondition(source = null) {
    if (!source || typeof source !== 'object') return null
    const pre = {}
    if (source.expectedStateRev !== undefined) pre.expectedStateRev = source.expectedStateRev
    if (source.expectedDocumentHash !== undefined) pre.expectedDocumentHash = source.expectedDocumentHash
    if (source.expectedBlobRevision !== undefined) pre.expectedBlobRevision = source.expectedBlobRevision
    if (source.expectedBinding !== undefined) pre.expectedBinding = source.expectedBinding
    return Object.keys(pre).length ? pre : null
}
