// A felt chisel nib in line-local coordinates. Map the same strokes onto
// typeset lines, vertical text and skewed PDF quads (TL, TR, BL, BR).
// Geometry is deterministic from annotation seed + line index so zoom,
// rotation, page-turn snapshots, and PDF export render identically.

export function hashMarkerSeed(input) {
    if (typeof input === 'number' && Number.isFinite(input)) {
        let x = (input | 0) ^ 0x9e3779b9
        x = Math.imul(x ^ (x >>> 16), 0x85ebca6b)
        x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35)
        return (x ^ (x >>> 16)) >>> 0
    }
    const str = String(input ?? '')
    if (!str) return 0
    let h = 2166136261 >>> 0
    for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i)
        h = Math.imul(h, 16777619)
    }
    h ^= h >>> 13
    h = Math.imul(h, 0x5bd1e995)
    return (h ^ (h >>> 15)) >>> 0
}

function seedUnit(hash, salt) {
    let x = (hash ^ Math.imul(salt | 0, 0x9e3779b1)) >>> 0
    x = Math.imul(x ^ (x >>> 16), 0x85ebca6b)
    x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35)
    return ((x ^ (x >>> 16)) >>> 0) / 4294967296
}

export function calibrateHighlightOpacity(baseOpacity, theme = 'light', isDark = false) {
    const base = Number.isFinite(Number(baseOpacity)) ? Number(baseOpacity) : 0.35
    const key = String(theme || '').toLowerCase()
    let factor = 1
    if (isDark || key === 'dark' || key === 'black' || key === 'night') factor = 0.78
    else if (key === 'eink') factor = 0.72
    else if (key === 'green') factor = 0.85
    else if (key === 'sepia' || key === 'warm' || key === 'paper') factor = 1.05
    return Math.max(0.12, Math.min(0.72, Math.round(base * factor * 1000) / 1000))
}

export function markerContextFromAnnotation(hl, { theme = 'light', isDark = false, isFirst = true, isLast = true } = {}) {
    const text = typeof hl?.text === 'string' ? hl.text.trim() : ''
    return {
        seed: hl?.id || hl?.annotationId || hl?.value || null,
        isFirst: Boolean(isFirst),
        isLast: Boolean(isLast),
        hasNote: Boolean(hl?.hasNote || (typeof hl?.note === 'string' && hl.note.trim())),
        endsWithPunct: /[。，、；：！？）》」』”’.,;:!?)\]]$/.test(text),
        sentenceEnd: /[。！？!?]$/.test(text),
        isDark: Boolean(isDark),
        isEink: String(theme || '').toLowerCase() === 'eink' && !isDark,
    }
}

export function pickMarkerEndStyle(seedHash, { isLast = true, shortRun = false, sentenceEnd = false } = {}) {
    if (!isLast) return 'clean'
    const u = seedUnit(seedHash, 17)
    if (shortRun) return u < 0.80 ? 'clean' : 'bevel'
    if (sentenceEnd) {
        if (u < 0.45) return 'clean'
        if (u < 0.80) return 'bevel'
        return 'pool'
    }
    if (u < 0.60) return 'clean'
    if (u < 0.88) return 'bevel'
    return 'pool'
}

export function markerLayers(quad, line = 0, ctx = null) {
    const [ax, ay, bx, by, cx, cy, dx, dy] = quad
    const length = Math.hypot(bx - ax, by - ay)
    const height = Math.hypot(cx - ax, cy - ay)
    if (!(length > 0 && height > 0)) return []

    const hasSeed = ctx && ctx.seed != null && ctx.seed !== ''
    const baseHash = hasSeed ? hashMarkerSeed(ctx.seed) : hashMarkerSeed(line + 1)
    const linePhase = (hasSeed ? seedUnit(baseHash, 3) * 6.283 : 0) + line * 2.4
    const isLast = ctx?.isLast !== false
    const isFirst = ctx?.isFirst !== false
    const isDark = Boolean(ctx?.isDark)
    const isEink = Boolean(ctx?.isEink)
    const shortRun = length < height * 1.6
    const clampOuter = Boolean(ctx?.hasNote || ctx?.endsWithPunct || shortRun)

    const nib = Math.min(height / length, 1)
    const tilt = (.103 + .024 * Math.sin(linePhase)) * nib
    const bow = .022 * Math.cos(linePhase + .4)
    const pressure = .52 + .12 * Math.sin(linePhase + .8)
    const endStyle = isEink ? 'clean' : pickMarkerEndStyle(baseHash, {
        isLast,
        shortRun,
        sentenceEnd: Boolean(ctx?.sentenceEnd),
    })

    // Keep right outer reach strictly bounded (0 extra overhang when a note badge,
    // trailing punctuation, or short run is adjacent so we never collide).
    const rightScale = clampOuter ? 0 : (endStyle === 'clean' ? 0.5 : 1)
    const point = (u, v) => {
        const leftShift = isFirst ? tilt * 0.5 : tilt * 0.25
        const rightShift = isLast ? tilt * 0.5 * rightScale : tilt * 0.25
        u = u * (1 + leftShift + rightShift) - leftShift
        const x = (1 - v) * (ax + u * (bx - ax)) + v * (cx + u * (dx - cx))
        const y = (1 - v) * (ay + u * (by - ay)) + v * (cy + u * (dy - cy))
        return x.toFixed(3) + ' ' + y.toFixed(3)
    }

    // A slightly wetter landing, light hand drift, then the nib lifts
    // off the lower edge first. All end details scale down on short runs.
    const start = tilt + .056 * nib
    const end = 1 - tilt - .044 * nib
    const top = 'M' + point(start, .046) +
        ' Q' + point(.25, .038 + bow) + ' ' + point(.52, .047 + bow / 2) +
        ' Q' + point(.8, .048 - bow) + ' ' + point(1 - .04 * nib, .037)
    const right = ' Q' + point(1, .04) + ' ' + point(1, .108) +
        ' L' + point(1 - tilt, .89) +
        ' Q' + point(1 - tilt, .945) + ' ' + point(end, .95)
    const bottom = ' Q' + point(.74, .94 + bow) + ' ' + point(.5, .945 - bow / 3) +
        ' Q' + point(.28, .94 - bow) + ' ' + point(.07 * nib, .963)
    const left = ' Q' + point(0, .966) + ' ' + point(0, .86) +
        ' L' + point(tilt, .13) +
        ' Q' + point(tilt, .046) + ' ' + point(start, .046)
    const body = top + right + bottom + left + ' Z'

    if (isEink || height < 10) {
        return [{ path: body, density: .94 }]
    }

    // Small pools along the contact edges. Reuse the outline exactly
    // so the extra pigment cannot extend into the adjacent line.
    const edges = top +
        ' Q' + point(.68, .091 - bow) + ' ' + point(.44, .076 + bow) +
        ' L' + point(start, .125) + ' L' + point(.092 * nib, .91) +
        ' Q' + point(.54, .852 - bow) + ' ' + point(end, .91) +
        ' L' + point(end, .95) + bottom + left + ' Z'

    // Thin, tapered fibre tracks without a raster noise mask or SVG filter.
    const tracks = [
        [.18, .06, .78, .023],
        [pressure, .12, .96, .047],
        [.803, .17, .88, .017],
    ].map(([v, from, to, weight]) => {
        const a = Math.max(start, from), b = Math.min(end, to)
        if (b <= a) return ''
        return 'M' + point(a, v) + ' Q' + point(.56, v + bow - weight) + ' ' + point(b, v - .012) +
            ' Q' + point(.46, v + bow + weight) + ' ' + point(a, v) + ' Z'
    }).filter(Boolean).join(' ')

    const layers = [
        { path: body, density: .91 },
        { path: edges, density: isDark ? .14 : .22 },
    ]
    if (tracks) layers.push({ path: tracks, density: isDark ? .09 : .14 })

    // Subtle inner-edge ink pooling at the true end of an annotation.
    // Stays inside the outer chisel contour; reduced in dark mode to avoid screen glow.
    if (isLast && endStyle === 'bevel') {
        const band = Math.min(0.18, (0.17 + 0.08 * seedUnit(baseHash, 29)) * nib)
        const innerTop = Math.max(start, 1 - band - 0.04 * nib)
        const innerBot = Math.max(start, end - band * 0.85)
        const bevelPool = 'M' + point(innerTop, .045) +
            ' L' + point(1 - .04 * nib, .037) +
            right +
            ' L' + point(innerBot, .948) +
            ' Q' + point(innerTop + band * 0.12, .52) + ' ' + point(innerTop, .045) + ' Z'
        layers.push({ path: bevelPool, density: isDark ? .08 : .18 })
    } else if (isLast && endStyle === 'pool') {
        const tailSpan = Math.min(0.24, (0.28 + 0.08 * seedUnit(baseHash, 41)) * nib)
        const poolStart = Math.max(start, end - tailSpan)
        const riseV = 0.24 + 0.08 * seedUnit(baseHash, 53)
        const rightAtRise = 1 - tilt * riseV
        const crescent = 'M' + point(poolStart, .945) +
            ' Q' + point((poolStart + end) * 0.52, .815) + ' ' + point(rightAtRise - 0.09 * nib, .64) +
            ' Q' + point(rightAtRise - 0.03 * nib, .42) + ' ' + point(rightAtRise, riseV) +
            ' L' + point(1 - tilt, .89) +
            ' Q' + point(1 - tilt, .945) + ' ' + point(end, .95) +
            ' Q' + point((poolStart + end) * 0.5, .946) + ' ' + point(poolStart, .945) + ' Z'
        layers.push({ path: crescent, density: isDark ? .09 : .22 })
    }

    return layers
}

export function createMarker(quad, line = 0, opacity = 1, ctx = null) {
    const ns = 'http://www.w3.org/2000/svg'
    const group = document.createElementNS(ns, 'g')
    for (const { path, density } of markerLayers(quad, line, ctx)) {
        const stroke = document.createElementNS(ns, 'path')
        stroke.setAttribute('d', path)
        stroke.style.opacity = typeof opacity === 'number'
            ? density * opacity : 'calc(' + opacity + ' * ' + density + ')'
        group.append(stroke)
    }
    return group
}

export function paintMarker(ctx, quad, line = 0, opts = null) {
    ctx.save()
    const alpha = ctx.globalAlpha
    for (const { path, density } of markerLayers(quad, line, opts)) {
        ctx.globalAlpha = alpha * density
        ctx.fill(new Path2D(path))
    }
    ctx.restore()
}
