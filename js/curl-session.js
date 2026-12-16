import { dragPose } from './curl-geometry.js'

// Single-sheet preview owns a provisional scroll offset. Navigation and
// progress are committed only once, via the normal paginator release path.
export function prepareSheet(adapter, dir) {
    const pager = adapter.view?.renderer
    const ctx = pager?.getSlideDragContext?.()
    const next = dir === 'next'
    const inChapter = next ? ctx?.canVisualRightInSection : ctx?.canVisualLeftInSection
    const live = Boolean(inChapter && pager.beginSlideDrag && pager.endSlideDrag && pager.setSlideDragOffset)
    const currentSnap = adapter.getCurlSnapshot?.(live && !next ? 'prev' : 'current')
    // Keep the flat text in the live document when the destination is warm.
    // A cold forward turn can reveal it by moving the pager under one sheet.
    const targetSnap = live && !next ? null : adapter.getCurlSnapshot?.(dir)
    if (!(currentSnap?.canvas || currentSnap?.bitmap)) return null
    if (targetSnap?.canvas || targetSnap?.bitmap) return { currentSnap, targetSnap, pager: null }
    return live ? { currentSnap, targetSnap: null, pager } : null
}

export function beginPreview(curl) {
    if (!curl.pager || curl.dir !== 'next') return true
    const session = curl.pager.beginSlideDrag()
    if (!session) return false
    curl.preview = true
    curl.pager.setSlideDragOffset(-session.stride)
    return true
}

export function endPreview(curl, commit = false) {
    if (!curl?.preview) return
    curl.preview = false
    return curl.pager.endSlideDrag({ commitVisualDir: commit ? 1 : 0 })
}

export function drawSheet(renderer, curl, pose) {
    const start = performance.now()
    const result = renderer.renderPose(pose, {
        themeParams: curl.themeParams, liveTarget: Boolean(curl.pager), liveSource: !curl.pager,
    })
    recordTurnCost('draw', start)
    return result
}

export function updateSheet(renderer, curl, dx, dy) {
    curl.pose = dragPose(curl, dx, dy)
    curl.geometry = drawSheet(renderer, curl, curl.pose)
    return Boolean(curl.geometry)
}

const samples = []
let enabled = false
export const turnDiagnostics = {
    enable(value = true) { enabled = value; samples.length = 0 },
    read() { return samples.slice() },
}
export function recordTurnCost(stage, start) {
    if (!enabled) return
    if (samples.length >= 240) samples.shift()
    samples.push({ stage, ms: Math.round((performance.now() - start) * 100) / 100 })
}
