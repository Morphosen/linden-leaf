import { trackPdfEdge } from './reading-interaction.js'
// js/pdf-range-editor.js
// Interactive PDF saved-highlight start/end range dragging (MuPDF native + PDF.js DOM fallback)
// and unified smooth quadratic-Bezier squiggly underline geometry.

const clamp = (v, a, b) => Math.max(a, Math.min(b, v))

export const quadBounds = q => {
    const xs = [q[0], q[2], q[4], q[6]]
    const ys = [q[1], q[3], q[5], q[7]]
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function pointToSegmentDistanceSq(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1
    const lenSq = dx * dx + dy * dy
    if (lenSq === 0) return (px - x1) * (px - x1) + (py - y1) * (py - y1)
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq
    t = Math.max(0, Math.min(1, t))
    const nx = x1 + t * dx, ny = y1 + t * dy
    return (px - nx) * (px - nx) + (py - ny) * (py - ny)
}

export function quadArea(q) {
    if (!q || q.length < 8) return 0
    for (let i = 0; i < 8; i++) {
        if (!Number.isFinite(q[i])) return 0
    }
    const x0 = q[0], y0 = q[1], x1 = q[2], y1 = q[3], x2 = q[6], y2 = q[7], x3 = q[4], y3 = q[5]
    return 0.5 * Math.abs((x0 * y1 - y0 * x1) + (x1 * y2 - y1 * x2) + (x2 * y3 - y2 * x3) + (x3 * y0 - y3 * x0))
}

function isPointInQuad(px, py, q) {
    const x0 = q[0], y0 = q[1], x1 = q[2], y1 = q[3], x2 = q[6], y2 = q[7], x3 = q[4], y3 = q[5]
    const c0 = (x1 - x0) * (py - y0) - (y1 - y0) * (px - x0)
    const c1 = (x2 - x1) * (py - y1) - (y2 - y1) * (px - x1)
    const c2 = (x3 - x2) * (py - y2) - (y3 - y2) * (px - x2)
    const c3 = (x0 - x3) * (py - y3) - (y0 - y3) * (px - x3)
    const hasNeg = (c0 < -1e-5 || c1 < -1e-5 || c2 < -1e-5 || c3 < -1e-5)
    const hasPos = (c0 > 1e-5 || c1 > 1e-5 || c2 > 1e-5 || c3 > 1e-5)
    return !(hasNeg && hasPos)
}

export function pointToQuadDistanceSq(px, py, q) {
    if (isPointInQuad(px, py, q)) return 0
    const d0 = pointToSegmentDistanceSq(px, py, q[0], q[1], q[2], q[3])
    const d1 = pointToSegmentDistanceSq(px, py, q[2], q[3], q[6], q[7])
    const d2 = pointToSegmentDistanceSq(px, py, q[6], q[7], q[4], q[5])
    const d3 = pointToSegmentDistanceSq(px, py, q[4], q[5], q[0], q[1])
    return Math.min(d0, d1, d2, d3)
}

export function buildSquigglySvgPath(x1, y1, x2, y2, halfWave = 6.5, amplitude = 1.55) {
    const dx = x2 - x1
    const dy = y2 - y1
    const len = Math.hypot(dx, dy)
    if (!(len > 0.5)) return ''
    const ux = dx / len
    const uy = dy / len
    const nx = -uy
    const ny = ux
    const n = Math.max(2, Math.round(len / halfWave))
    const step = len / n
    const ctrlOffset = amplitude * 2
    let d = `M${x1.toFixed(2)} ${y1.toFixed(2)}`
    for (let i = 0; i < n; i++) {
        const s0 = i * step
        const sMid = s0 + step * 0.5
        const s1 = (i + 1) * step
        const sign = i % 2 === 0 ? -1 : 1
        const cx = x1 + ux * sMid + nx * (sign * ctrlOffset)
        const cy = y1 + uy * sMid + ny * (sign * ctrlOffset)
        const ex = x1 + ux * s1
        const ey = y1 + uy * s1
        d += ` Q${cx.toFixed(2)} ${cy.toFixed(2)} ${ex.toFixed(2)} ${ey.toFixed(2)}`
    }
    return d
}

export function strokeSquigglyCanvas(ctx, x1, y1, x2, y2, halfWave = 7.5, amplitude = 1.85) {
    const dx = x2 - x1
    const dy = y2 - y1
    const len = Math.hypot(dx, dy)
    if (!(len > 0.5)) return
    const ux = dx / len
    const uy = dy / len
    const nx = -uy
    const ny = ux
    const n = Math.max(2, Math.round(len / halfWave))
    const step = len / n
    const ctrlOffset = amplitude * 2
    ctx.beginPath()
    ctx.moveTo(x1, y1)
    for (let i = 0; i < n; i++) {
        const s0 = i * step
        const sMid = s0 + step * 0.5
        const s1 = (i + 1) * step
        const sign = i % 2 === 0 ? -1 : 1
        const cx = x1 + ux * sMid + nx * (sign * ctrlOffset)
        const cy = y1 + uy * sMid + ny * (sign * ctrlOffset)
        const ex = x1 + ux * s1
        const ey = y1 + uy * s1
        ctx.quadraticCurveTo(cx, cy, ex, ey)
    }
    ctx.stroke()
}

export function createSquigglySvgWave(x1, y1, x2, y2, strokeColor, halfWave = 6.5, amplitude = 1.55) {
    const d = buildSquigglySvgPath(x1, y1, x2, y2, halfWave, amplitude)
    if (!d) return null
    const wave = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    wave.setAttribute('d', d)
    wave.setAttribute('fill', 'none')
    wave.setAttribute('stroke', strokeColor)
    wave.setAttribute('stroke-width', '1.8')
    wave.setAttribute('stroke-linecap', 'round')
    wave.setAttribute('stroke-linejoin', 'round')
    wave.setAttribute('vector-effect', 'non-scaling-stroke')
    wave.style.pointerEvents = 'none'
    return wave
}

export function paintSquigglyCanvasLine(ctx, x1, y1, x2, y2, strokeColor, halfWave = 7.5, amplitude = 1.85) {
    ctx.globalCompositeOperation = 'source-over'
    ctx.strokeStyle = strokeColor
    ctx.lineWidth = 1.8
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.setLineDash([])
    strokeSquigglyCanvas(ctx, x1, y1, x2, y2, halfWave, amplitude)
}

export function setPdfRangeDragPopupVisibility(controller, dragging) {
    const popup = controller?.dom?.highlightActionPopup
    if (!popup) return
    popup.style.opacity = dragging ? '0' : ''
    popup.style.pointerEvents = dragging ? 'none' : ''
}

export const PDF_RANGE_EDITOR_CSS = `
.pdf-hl-range-handle{position:absolute;width:44px;height:44px;transform:translate(-50%,0);pointer-events:auto;touch-action:none;z-index:7;display:flex;align-items:flex-start;justify-content:center;cursor:ew-resize;user-select:none}
.pdf-hl-range-handle::before{content:"";position:absolute;top:-12px;left:50%;width:2px;height:14px;background:var(--accent-primary,#da7756);transform:translateX(-50%);border-radius:1px;opacity:.92}
.pdf-hl-range-handle::after{content:"";width:15px;height:15px;border-radius:0 50% 50% 50%;background:var(--accent-primary,#da7756);border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.28);transform:rotate(45deg);margin-top:4px;transition:transform .12s ease}
.pdf-hl-range-handle[data-hl-handle="start"]{transform:translate(-50%,-100%);align-items:flex-end}
.pdf-hl-range-handle[data-hl-handle="start"]::before{top:auto;bottom:-12px}
.pdf-hl-range-handle[data-hl-handle="start"]::after{border-radius:50% 50% 0 50%;transform:rotate(45deg);margin-top:0;margin-bottom:4px}
.pdf-hl-range-handle[data-hl-handle="start"][data-flipped="below"]{transform:translate(-50%,0);align-items:flex-start}
.pdf-hl-range-handle[data-hl-handle="start"][data-flipped="below"]::before{top:-12px;bottom:auto}
.pdf-hl-range-handle[data-hl-handle="start"][data-flipped="below"]::after{border-radius:0 50% 50% 50%;margin-bottom:0;margin-top:4px}
.pdf-hl-range-handle:hover::after,.pdf-hl-range-handle.is-dragging::after{transform:rotate(45deg) scale(1.14)}
.pdf-hl-range-handle.is-dragging{cursor:grabbing}
.pdf-native-selection-layer polygon.pdf-hl-range-preview{fill:rgba(218,119,86,.26);stroke:rgba(218,119,86,.65);stroke-width:0.8;vector-effect:non-scaling-stroke}
`

export class PdfRangeEditor {
    constructor(viewport) {
        this.vp = viewport
        this._editing = null
        this._epoch = 0
        this._cleanupDrag = null
    }

    renderForPage(page, layer) {
        const edit = this._editing
        if (!edit?.previewSegments?.length) return false
        const nonEmpty = edit.previewSegments.filter(seg => seg?.quads?.length)
        const firstSeg = nonEmpty[0]
        const lastSeg = nonEmpty[nonEmpty.length - 1]
        const pageSeg = nonEmpty.find(seg => seg.page === page)
        const hasStart = firstSeg?.page === page
        const hasEnd = lastSeg?.page === page
        if (!pageSeg && !hasStart && !hasEnd) {
            if (layer.firstChild) layer.replaceChildren()
            return true
        }
        const size = this.vp.pageSizes[page] || { width: 595, height: 842, x0: 0, y0: 0 }
        const x0 = size.x0 || 0, y0 = size.y0 || 0
        const pageW = Math.max(0.001, size.width), pageH = Math.max(0.001, size.height)
        const nodes = []
        if (edit.draggingHandle && pageSeg?.quads?.length) {
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
            svg.setAttribute('viewBox', `${x0} ${y0} ${size.width} ${size.height}`)
            for (const q of pageSeg.quads) {
                const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon')
                poly.setAttribute('class', 'pdf-hl-range-preview')
                poly.setAttribute('points', `${q[0]},${q[1]} ${q[2]},${q[3]} ${q[6]},${q[7]} ${q[4]},${q[5]}`)
                svg.append(poly)
            }
            nodes.push(svg)
        }
        const makeHandle = (role, px, py, flippedBelow = false) => {
            const handle = document.createElement('div')
            handle.className = 'pdf-hl-range-handle' + (edit.draggingHandle === role ? ' is-dragging' : '')
            handle.dataset.hlHandle = role
            if (flippedBelow) handle.dataset.flipped = 'below'
            handle.setAttribute('role', 'slider')
            handle.setAttribute('aria-label', role === 'start' ? 'Adjust highlight start' : 'Adjust highlight end')
            handle.style.left = `${clamp(((px - x0) / pageW) * 100, 0, 100)}%`
            handle.style.top = `${clamp(((py - y0) / pageH) * 100, 0, 100)}%`
            handle.addEventListener('pointerdown', ev => this._startHandleDrag(role, ev))
            return handle
        }
        if (hasStart) {
            const q = firstSeg.quads[0]
            const topY = q[1] ?? q[3] ?? 0
            const flipBelow = (topY - y0) < Math.min(26, pageH * 0.035)
            nodes.push(makeHandle('start', flipBelow ? (q[4] ?? q[0]) : (q[0] ?? q[4]), flipBelow ? (q[5] ?? q[3]) : topY, flipBelow))
        }
        if (hasEnd) {
            const q = lastSeg.quads[lastSeg.quads.length - 1]
            nodes.push(makeHandle('end', q[6] ?? q[2], q[7] ?? q[5]))
        }
        layer.replaceChildren(...nodes)
        return true
    }

    _extractDomPageGeometry(page) {
        if (typeof document === 'undefined' || typeof NodeFilter === 'undefined') return null
        const slot = this.vp.activeSlots.get(page)
        const textLayer = slot?.querySelector?.('.pdf-text-layer')
        if (!slot || !textLayer) return null
        const slotRect = slot.getBoundingClientRect()
        if (!(slotRect.width > 0 && slotRect.height > 0)) return null
        const hit = { page, slot, rect: slotRect }
        const chars = []
        const range = document.createRange()
        const walker = document.createTreeWalker(textLayer, NodeFilter.SHOW_TEXT)
        let lineIdx = 0
        let prevCy = null
        let prevH = 12
        let node
        while ((node = walker.nextNode())) {
            const str = node.nodeValue || ''
            if (!str.length) continue
            for (let i = 0; i < str.length; i++) {
                const ch = str[i]
                if (ch === '\r' || ch === '\n') continue
                try {
                    range.setStart(node, i)
                    range.setEnd(node, i + 1)
                } catch { continue }
                const r = range.getBoundingClientRect()
                if (!(r.width > 0.2 || r.height > 0.2)) continue
                const p0 = this.vp._clientToPage(hit, r.left, r.top)
                const p1 = this.vp._clientToPage(hit, r.right, r.bottom)
                const x0 = Math.min(p0[0], p1[0]), x1 = Math.max(p0[0], p1[0])
                const y0 = Math.min(p0[1], p1[1]), y1 = Math.max(p0[1], p1[1])
                const h = Math.max(2, y1 - y0)
                const cy = (y0 + y1) / 2
                if (prevCy !== null && Math.abs(cy - prevCy) > Math.max(4, prevH * 0.55)) lineIdx++
                prevCy = cy
                prevH = h
                chars.push({ index: chars.length, text: ch, quad: [x0, y0, x1, y0, x0, y1, x1, y1], line: lineIdx, size: h, bounds: [x0, y0, x1, y1] })
            }
        }
        if (!chars.length) return null
        const cellSize = 48
        const grid = new Map()
        for (const box of chars) {
            const b = box.bounds
            const gx0 = Math.floor(b[0] / cellSize), gx1 = Math.floor(b[2] / cellSize)
            const gy0 = Math.floor(b[1] / cellSize), gy1 = Math.floor(b[3] / cellSize)
            for (let y = gy0; y <= gy1; y++) for (let x = gx0; x <= gx1; x++) {
                const key = `${x}:${y}`
                if (!grid.has(key)) grid.set(key, [])
                grid.get(key).push(box.index)
            }
        }
        return { chars, grid, cellSize }
    }

    async _ensureGeometry(page) {
        if (this.vp.driver?.kind === 'mupdf') return await this.vp._ensureNativeGeometry(page)
        return this._extractDomPageGeometry(page)
    }

    _hitChar(geom, point, maxDist = 48) {
        if (!geom?.chars?.length) return null
        const { chars, grid, cellSize } = geom
        const scale = this.vp.scale
        const effMaxDist = (scale && scale > 0 && maxDist > 0) ? (maxDist / scale) : maxDist
        const [px, py] = point
        const x0 = Math.floor((px - effMaxDist) / cellSize), x1 = Math.floor((px + effMaxDist) / cellSize)
        const y0 = Math.floor((py - effMaxDist) / cellSize), y1 = Math.floor((py + effMaxDist) / cellSize)
        const seen = new Set()
        let best = null, dist = effMaxDist * effMaxDist
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const ids = grid.get(`${x}:${y}`)
                if (!ids) continue
                for (const id of ids) {
                    if (seen.has(id)) continue
                    seen.add(id)
                    const ch = chars[id]
                    const d = pointToQuadDistanceSq(px, py, ch.quad)
                    if (d === 0) return ch
                    if (d < dist || (!best && d === dist)) { dist = d; best = ch }
                }
            }
        }
        if (best) return best
        let fallback = null, fallbackDist = 140 * 140
        for (let i = 0; i < chars.length; i++) {
            const d = pointToQuadDistanceSq(px, py, chars[i].quad)
            if (d < fallbackDist) { fallbackDist = d; fallback = chars[i] }
        }
        return fallback
    }

    _getHighlightPageSegments(hl) {
        const target = hl?.pdfTarget
        if (!target) return []
        const rawSegments = Array.isArray(target.segments) && target.segments.length
            ? target.segments
            : (target.page != null ? [target] : [])
        const out = []
        for (const seg of rawSegments) {
            const page = Number(seg?.page)
            if (!Number.isInteger(page) || page < 0) continue
            let quads = Array.isArray(seg.quads) && seg.quads.length ? seg.quads : []
            if (!quads.length && Array.isArray(seg.rects) && seg.rects.length) {
                const size = this.vp.pageSizes[page] || { width: 595, height: 842, x0: 0, y0: 0 }
                const bx0 = size.x0 || 0, by0 = size.y0 || 0
                quads = seg.rects.map(([rx1, ry1, rx2, ry2]) => {
                    const x1 = bx0 + rx1 * size.width, y1 = by0 + ry1 * size.height
                    const x2 = bx0 + rx2 * size.width, y2 = by0 + ry2 * size.height
                    return [x1, y1, x2, y1, x1, y2, x2, y2]
                })
            }
            if (quads.length) out.push({ page, quads })
        }
        return out.sort((a, b) => a.page - b.page)
    }

    async _resolveCharRange(hl) {
        const segs = this._getHighlightPageSegments(hl)
        if (!segs.length) return null
        const firstSeg = segs[0]
        const lastSeg = segs[segs.length - 1]
        const geomFirst = await this._ensureGeometry(firstSeg.page).catch(() => null)
        const geomLast = firstSeg.page === lastSeg.page
            ? geomFirst
            : await this._ensureGeometry(lastSeg.page).catch(() => null)
        if (!geomFirst?.chars?.length || !geomLast?.chars?.length) return null

        const findInside = (geom, quads) => {
            const boxes = quads.map(q => quadBounds(q))
            let minIdx = Infinity, maxIdx = -1
            for (const ch of geom.chars) {
                const b = ch.bounds || quadBounds(ch.quad)
                const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2
                for (const qb of boxes) {
                    if (cx >= qb[0] - 2.5 && cx <= qb[2] + 2.5 && cy >= qb[1] - 2.5 && cy <= qb[3] + 2.5) {
                        if (ch.index < minIdx) minIdx = ch.index
                        if (ch.index > maxIdx) maxIdx = ch.index
                        break
                    }
                }
            }
            return maxIdx >= minIdx ? { minIdx, maxIdx } : null
        }

        const firstInside = findInside(geomFirst, firstSeg.quads)
        const lastInside = firstSeg.page === lastSeg.page ? firstInside : findInside(geomLast, lastSeg.quads)
        let startIndex = firstInside?.minIdx
        if (startIndex == null) {
            const q0 = firstSeg.quads[0]
            const hit = this._hitChar(geomFirst, [(q0[0] + q0[4]) / 2, (q0[1] + q0[5]) / 2], 64)
            if (!hit) return null
            startIndex = hit.index
        }
        let endIndex = lastInside?.maxIdx
        if (endIndex == null) {
            const ql = lastSeg.quads[lastSeg.quads.length - 1]
            const hit = this._hitChar(geomLast, [(ql[2] + ql[6]) / 2, (ql[3] + ql[7]) / 2], 64)
            if (!hit) return null
            endIndex = hit.index
        }
        if (firstSeg.page === lastSeg.page && endIndex < startIndex) {
            const tmp = startIndex; startIndex = endIndex; endIndex = tmp
        }
        return {
            start: { page: firstSeg.page, index: startIndex },
            end: { page: lastSeg.page, index: endIndex },
            previewSegments: segs
        }
    }

    async begin(hl) {
        if (this.vp._destroyed || !hl?.id || !hl?.pdfTarget || this.vp.interactionMode === 'draw') return false
        this._cleanupDrag?.()
        const epoch = ++this._epoch
        const resolved = await this._resolveCharRange(hl)
        if (this.vp._destroyed || epoch !== this._epoch || this.vp.interactionMode === 'draw') return false
        if (!resolved) {
            this._editing = null
            this.vp._redrawNativePreview()
            return false
        }
        this._editing = {
            id: hl.id,
            hl,
            start: resolved.start,
            end: resolved.end,
            previewSegments: resolved.previewSegments,
            draggingHandle: null,
            epoch
        }
        this.vp._redrawNativePreview()
        return true
    }

    refresh(updatedHl) {
        if (!updatedHl?.id || !this._editing || this._editing.id !== updatedHl.id) return
        this._editing.hl = updatedHl
        if (!this._editing.draggingHandle) {
            const segs = this._getHighlightPageSegments(updatedHl)
            if (segs.length) this._editing.previewSegments = segs
            this.vp._redrawNativePreview()
        }
    }

    end() {
        this._epoch++
        this._cleanupDrag?.()
        if (!this._editing) return
        this._editing = null
        if (!this.vp._destroyed) this.vp._redrawNativePreview()
    }

    async _buildEditedSegments(posA, posB) {
        const forward = posA.page < posB.page || (posA.page === posB.page && posA.index <= posB.index)
        const first = forward ? posA : posB
        const last = forward ? posB : posA
        const segments = []
        for (let page = first.page; page <= last.page; page++) {
            const geom = await this._ensureGeometry(page).catch(() => null)
            if (!geom?.chars?.length) continue
            const aIdx = clamp(page === first.page ? first.index : 0, 0, geom.chars.length - 1)
            const bIdx = clamp(page === last.page ? last.index : geom.chars.length - 1, 0, geom.chars.length - 1)
            const lo = Math.min(aIdx, bIdx), hi = Math.max(aIdx, bIdx)
            const slice = geom.chars.slice(lo, hi + 1)
            if (!slice.length) continue
            const quads = this.vp._buildLineBandQuads(slice)
            const size = this.vp.pageSizes[page] || { width: 595, height: 842, x0: 0, y0: 0 }
            const pageBounds = [size.x0 || 0, size.y0 || 0, (size.x0 || 0) + size.width, (size.y0 || 0) + size.height]
            const rects = quads.map(q => this.vp._quadToNormalizedRect(q, pageBounds))
            let text = ''
            if (this.vp.driver?.kind === 'mupdf' && typeof this.vp.driver.select === 'function') {
                const boundary = (ch, side) => {
                    const q = ch.quad
                    const lx = (q[0] + q[4]) / 2, ly = (q[1] + q[5]) / 2
                    const tx = (q[2] + q[6]) / 2, ty = (q[3] + q[7]) / 2
                    const frac = side === 'leading' ? 0.05 : 0.95
                    return [lx + frac * (tx - lx), ly + frac * (ty - ly)]
                }
                const selRes = await this.vp.driver.select(page, boundary(slice[0], 'leading'), boundary(slice[slice.length - 1], 'trailing'), 'char').catch(() => null)
                text = selRes?.text || ''
            }
            if (!text) {
                let buf = ''
                for (let i = 0; i < slice.length; i++) {
                    const ch = slice[i]
                    if (i > 0 && ch.line != null && slice[i - 1].line != null && ch.line !== slice[i - 1].line) {
                        const prevChar = buf.slice(-1)
                        const nextChar = (ch.text || '')[0] || ''
                        if (/[A-Za-z0-9,.;:!?)]/.test(prevChar) && /[A-Za-z0-9(]/.test(nextChar)) buf += ' '
                    }
                    buf += ch.text || ''
                }
                text = buf
            }
            segments.push({ page, text: text.trim(), quads, rects, pageBounds })
        }
        return { start: first, end: last, segments, text: segments.map(s => s.text).filter(Boolean).join('\n') }
    }

    _startHandleDrag(role, e) {
        const edit = this._editing
        if (!edit || this.vp._destroyed || this.vp.interactionMode === 'draw') return
        if (e.button != null && e.button !== 0) return
        e.preventDefault()
        e.stopPropagation()

        this._cleanupDrag?.()
        const pointerId = e.pointerId
        const dragEpoch = edit.epoch
        const fixed = role === 'start' ? { ...edit.end } : { ...edit.start }
        let currentMoving = role === 'start' ? { ...edit.start } : { ...edit.end }
        const edgeDrag = {}
        let latestMoveSeq = 0, appliedMoveSeq = 0
        let rafPending = false, moved = false, finished = false
        let pendingMovePromise = null

        edit.draggingHandle = role
        if (this.vp.scrollArea?.style) this.vp.scrollArea.style.touchAction = 'none'
        try { this.vp.scrollArea?.setPointerCapture?.(pointerId) } catch {}
        this.vp.options.onHighlightRangeDragState?.(true)
        this.vp._redrawNativePreview()

        const scheduleDraw = () => {
            if (rafPending || finished) return
            rafPending = true
            requestAnimationFrame(() => {
                rafPending = false
                if (!finished && this._editing === edit && edit.epoch === dragEpoch) this.vp._redrawNativePreview()
            })
        }

        const flippedBelow = e.currentTarget?.dataset?.flipped === 'below'
        const yOffset = role === 'start' ? (flippedBelow ? -16 : 18) : -18
        const applyPoint = async (clientX, rawClientY) => {
            const clientY = rawClientY + yOffset
            const seq = ++latestMoveSeq
            const hit = this.vp._slotForPoint(clientX, clientY)
            if (!hit) return
            const pagePoint = this.vp._clientToPage(hit, clientX, clientY)
            const geom = await this._ensureGeometry(hit.page).catch(() => null)
            if (finished || this._editing !== edit || edit.epoch !== dragEpoch || !geom?.chars?.length) return
            const ch = this._hitChar(geom, pagePoint, 56)
            if (!ch || seq < appliedMoveSeq) return
            appliedMoveSeq = seq
            const nextPos = { page: hit.page, index: ch.index }
            if (nextPos.page === currentMoving.page && nextPos.index === currentMoving.index) return
            currentMoving = nextPos
            moved = true

            const forward = fixed.page < currentMoving.page || (fixed.page === currentMoving.page && fixed.index <= currentMoving.index)
            const first = forward ? fixed : currentMoving
            const last = forward ? currentMoving : fixed
            const previewSegments = []
            for (let p = first.page; p <= last.page; p++) {
                const g = p === hit.page ? geom : await this._ensureGeometry(p).catch(() => null)
                if (!g?.chars?.length) continue
                const lo = clamp(p === first.page ? first.index : 0, 0, g.chars.length - 1)
                const hi = clamp(p === last.page ? last.index : g.chars.length - 1, 0, g.chars.length - 1)
                const slice = g.chars.slice(Math.min(lo, hi), Math.max(lo, hi) + 1)
                if (slice.length) previewSegments.push({ page: p, quads: this.vp._buildLineBandQuads(slice) })
            }
            if (finished || this._editing !== edit || edit.epoch !== dragEpoch) return
            edit.start = first
            edit.end = last
            if (previewSegments.length) edit.previewSegments = previewSegments
            scheduleDraw()
        }

        const cleanup = () => {
            clearTimeout(edgeDrag.edgeTimer)
            edgeDrag.edge = 0
            window.removeEventListener('pointermove', onPointerMove, true)
            window.removeEventListener('pointerup', onPointerUp, true)
            window.removeEventListener('pointercancel', onPointerCancel, true)
            try { this.vp.scrollArea?.releasePointerCapture?.(pointerId) } catch {}
            if (this.vp.scrollArea?.style?.touchAction === 'none') this.vp.scrollArea.style.touchAction = ''
            if (this._cleanupDrag === cleanup) this._cleanupDrag = null
        }

        const onPointerMove = ev => {
            if (ev.pointerId !== pointerId || finished) return
            if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) { onPointerUp(ev); return }
            if (ev.cancelable) ev.preventDefault()
            const update = () => applyPoint(ev.clientX, ev.clientY)
            if (ev.pointerType === 'touch') trackPdfEdge(this.vp.scrollArea, edgeDrag, ev.clientY,
                () => !finished && this._editing === edit && edit.epoch === dragEpoch, update)
            pendingMovePromise = update()
        }

        const onPointerCancel = ev => {
            if ((ev && ev.pointerId !== pointerId) || finished) return
            finished = true
            cleanup()
            if (this._editing === edit) {
                edit.draggingHandle = null
                const origSegs = this._getHighlightPageSegments(edit.hl)
                if (origSegs.length) edit.previewSegments = origSegs
                this.vp._redrawNativePreview()
            }
            this.vp.options.onHighlightRangeDragState?.(false)
        }

        const onPointerUp = async ev => {
            if (ev.pointerId !== pointerId || finished) return
            finished = true
            if (ev.cancelable) ev.preventDefault()
            ev.stopPropagation?.()
            cleanup()
            this.vp._suppressSelectionClick = true
            this.vp._ignoreClickUntil = performance.now() + 450

            if (pendingMovePromise) { try { await pendingMovePromise } catch {} }
            if (this._editing !== edit || edit.epoch !== dragEpoch || this.vp._destroyed) {
                this.vp.options.onHighlightRangeDragState?.(false)
                return
            }
            edit.draggingHandle = null

            if (!moved) {
                this.vp._redrawNativePreview()
                this.vp.options.onHighlightRangeDragState?.(false)
                return
            }

            const built = await this._buildEditedSegments(fixed, currentMoving).catch(err => {
                console.warn('[PDF] highlight range finalize failed:', err)
                return null
            })
            if (this._editing !== edit || edit.epoch !== dragEpoch || this.vp._destroyed) {
                this.vp.options.onHighlightRangeDragState?.(false)
                return
            }
            if (built?.segments?.length && built.text?.trim()) {
                edit.start = built.start
                edit.end = built.end
                edit.previewSegments = built.segments.map(s => ({ page: s.page, quads: s.quads }))
                const firstSeg = built.segments[0]
                const firstRect = firstSeg.rects[0] || [0, 0, 0, 0]
                const slot = this.vp.activeSlots.get(firstSeg.page)
                const layerRect = (slot?.querySelector?.('.pdf-native-selection-layer') || slot)?.getBoundingClientRect()
                const clientRect = layerRect ? {
                    left: layerRect.left + firstRect[0] * layerRect.width,
                    top: layerRect.top + firstRect[1] * layerRect.height,
                    width: Math.max(12, (firstRect[2] - firstRect[0]) * layerRect.width),
                    height: Math.max(12, (firstRect[3] - firstRect[1]) * layerRect.height)
                } : null
                this.vp._redrawNativePreview()
                this.vp.options.onHighlightRangeDragState?.(false)
                await this.vp.options.onHighlightRangeChange?.({
                    hl: edit.hl,
                    text: built.text,
                    segments: built.segments,
                    clientRect
                })
            } else {
                const origSegs = this._getHighlightPageSegments(edit.hl)
                if (origSegs.length) edit.previewSegments = origSegs
                this.vp._redrawNativePreview()
                this.vp.options.onHighlightRangeDragState?.(false)
            }
        }

        this._cleanupDrag = cleanup
        window.addEventListener('pointermove', onPointerMove, true)
        window.addEventListener('pointerup', onPointerUp, true)
        window.addEventListener('pointercancel', onPointerCancel, true)
    }
}

export async function commitPdfHighlightRangeEdit(controller, db, { hl, text, segments, clientRect } = {}, { skipUndo = false, editorToken = null } = {}) {
    const app = controller.app
    const viewport = app.pdfViewport
    const bookId = app.currentBookId
    const session = app._activeSession
    const stillReading = () => viewport === app.pdfViewport && bookId === app.currentBookId && (!session || session.isCurrent())
    if (!viewport || !hl?.id || !Array.isArray(segments) || !segments.length || !String(text || '').trim()) return false
    const current = await controller.findHighlightByCFI(hl.id)
    if (!current || current.bookId !== bookId || !stillReading()) return false

    const first = segments[0]
    const nextText = String(text).trim()
    const nextPdfTarget = {
        ...(current.pdfTarget || {}),
        page: first.page,
        rects: first.rects,
        quads: first.quads,
        pageBounds: first.pageBounds,
        segments,
        coordinateVersion: current.pdfTarget?.coordinateVersion || (app.pdfDriver?.kind === 'mupdf' ? 'mupdf-page-v1' : 'pdf-page-v1')
    }
    const patch = { text: nextText, pageIndex: first.page, pdfTarget: nextPdfTarget, updatedAt: Date.now() }
    const updated = { ...current, ...patch }
    const popup = controller.clickedHighlightInfo
    const token = editorToken || popup?.editorToken || (typeof db.openHighlightEditorToken === 'function' ? await db.openHighlightEditorToken(current.id, ['anchor']) : null)
    if (!stillReading()) return false

    if (token && typeof db.commitHighlightEditorToken === 'function') {
        const committed = await db.commitHighlightEditorToken(token, {
            anchor: ['put', {
                cfi: updated.cfi || null,
                text: nextText,
                formatType: updated.formatType || 'pdf',
                pageIndex: first.page,
                pdfTarget: nextPdfTarget,
                chapterTitle: updated.chapterTitle || '',
                createdAt: updated.createdAt || 0
            }]
        }, { recordPatch: patch })
        if (!committed?.results?.length) throw new Error('PDF highlight range update produced no commit')
    } else {
        await db.saveHighlight(updated)
    }
    if (!stillReading()) return false

    const allHls = await db.getHighlightsByBook(bookId)
    if (!stillReading()) return false
    viewport.setHighlights(allHls, app._currentSnapshot)
    viewport.refreshHighlightRangeEdit?.(updated)

    if (!skipUndo) controller._pushUndoEntry({ type: 'range-edit', before: current, after: updated })
    if (popup && controller.clickedHighlightInfo === popup && stillReading()) {
        const nextToken = typeof db.openHighlightEditorToken === 'function'
            ? await db.openHighlightEditorToken(updated.id).catch(() => null)
            : null
        if (controller.clickedHighlightInfo === popup && stillReading()) {
            controller.clickedHighlightInfo = {
                ...popup,
                value: updated.id,
                id: updated.id,
                hl: updated,
                rect: clientRect || popup.rect,
                editorToken: nextToken
            }
            if (clientRect) controller.showHighlightActionPopup(clientRect)
            controller._syncHighlightActionUi(updated)
        }
    }
    controller.loadNotesList()
    controller.scheduleMarkdownSidecarSync(current.bookId || bookId)
    return true
}
