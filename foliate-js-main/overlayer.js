import { createMarker, calibrateHighlightOpacity, markerContextFromAnnotation } from './marker.js'

const createSVGElement = tag =>
    document.createElementNS('http://www.w3.org/2000/svg', tag)

// Extract ONLY pure TextNode client rects, strictly discarding full-width block element (<p>, <div>, <h*>) rects
const getTextRects = (range, writingMode = 'horizontal') => {
    if (!range) return []
    try {
        const doc = range.startContainer?.ownerDocument || document
        const pageContainer = doc.getElementById('page-container')
        const cRect = pageContainer?.getBoundingClientRect ? pageContainer.getBoundingClientRect() : null
        const offsetX = cRect ? cRect.left : 0
        const offsetY = cRect ? cRect.top : 0

        const extractFromList = list => {
            const res = []
            for (const r of list) {
                if (r.width >= 2 && r.height >= 2) {
                    res.push({
                        left: r.left - offsetX,
                        top: r.top - offsetY,
                        right: r.right - offsetX,
                        bottom: r.bottom - offsetY,
                        width: r.width,
                        height: r.height
                    })
                }
            }
            return res
        }

        if (range.startContainer.nodeType === Node.TEXT_NODE && range.startContainer === range.endContainer) {
            return mergeLineRects(extractFromList(Array.from(range.getClientRects())), writingMode)
        }

        const commonAncestor = range.commonAncestorContainer
        const root = commonAncestor.nodeType === Node.TEXT_NODE ? commonAncestor.parentNode : commonAncestor
        const treeWalker = doc.createTreeWalker(
            root,
            NodeFilter.SHOW_TEXT,
            {
                acceptNode: node => {
                    if (!node.nodeValue || node.nodeValue.trim().length === 0) return NodeFilter.FILTER_SKIP
                    if (!range.intersectsNode(node)) return NodeFilter.FILTER_REJECT
                    return NodeFilter.FILTER_ACCEPT
                }
            }
        )

        const textRects = []
        let node = treeWalker.nextNode()
        while (node) {
            const nodeRange = doc.createRange()
            const start = (node === range.startContainer) ? range.startOffset : 0
            const end = (node === range.endContainer) ? range.endOffset : node.nodeValue.length
            if (start < end) {
                nodeRange.setStart(node, start)
                nodeRange.setEnd(node, end)
                textRects.push(...extractFromList(Array.from(nodeRange.getClientRects())))
            }
            node = treeWalker.nextNode()
        }

        if (textRects.length > 0) return mergeLineRects(textRects, writingMode)
        return mergeLineRects(extractFromList(Array.from(range.getClientRects())), writingMode)
    } catch (e) {
        console.warn('getTextRects error:', e)
        return []
    }
}

export const sortRectsGeometrically = (rects, writingMode = 'horizontal') => {
    if (!rects || rects.length <= 1) return rects ? [...rects] : []
    const isVertical = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
    const isRl = writingMode === 'vertical-rl'

    if (isVertical) {
        const byCol = [...rects].sort((a, b) => {
            const colA = isRl ? b.right : a.left
            const colB = isRl ? a.right : b.left
            return colA !== colB ? colA - colB : a.top - b.top
        })
        const cols = []
        for (const r of byCol) {
            let foundCol = null
            for (const col of cols) {
                const colMid = (col.left + col.right) * 0.5
                const rMid = (r.left + r.right) * 0.5
                const maxW = Math.max(col.width, r.width)
                if (Math.abs(colMid - rMid) < maxW * 0.55) {
                    foundCol = col
                    break
                }
            }
            if (foundCol) {
                foundCol.rects.push(r)
                foundCol.left = Math.min(foundCol.left, r.left)
                foundCol.right = Math.max(foundCol.right, r.right)
                foundCol.width = foundCol.right - foundCol.left
            } else {
                cols.push({
                    left: r.left,
                    right: r.right,
                    width: r.width,
                    rects: [r]
                })
            }
        }
        cols.sort((c1, c2) => isRl ? c2.right - c1.right : c1.left - c2.left)
        const sorted = []
        for (const col of cols) {
            col.rects.sort((a, b) => a.top - b.top)
            sorted.push(...col.rects)
        }
        return sorted
    }

    const byTop = [...rects].sort((a, b) => a.top !== b.top ? a.top - b.top : a.left - b.left)
    const lines = []
    for (const r of byTop) {
        let foundLine = null
        for (const line of lines) {
            const lineMid = (line.top + line.bottom) * 0.5
            const rMid = (r.top + r.bottom) * 0.5
            const maxH = Math.max(line.height, r.height)
            if (Math.abs(lineMid - rMid) < maxH * 0.55) {
                foundLine = line
                break
            }
        }
        if (foundLine) {
            foundLine.rects.push(r)
            foundLine.top = Math.min(foundLine.top, r.top)
            foundLine.bottom = Math.max(foundLine.bottom, r.bottom)
            foundLine.height = foundLine.bottom - foundLine.top
        } else {
            lines.push({
                top: r.top,
                bottom: r.bottom,
                height: r.height,
                rects: [r]
            })
        }
    }
    lines.sort((l1, l2) => l1.top - l2.top)
    const sorted = []
    for (const line of lines) {
        line.rects.sort((a, b) => a.left - b.left)
        sorted.push(...line.rects)
    }
    return sorted
}

const mergeLineRects = (rects, writingMode) => {
    if (!rects || rects.length <= 1) return rects || []
    const isVertical = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
    const sorted = sortRectsGeometrically(rects, writingMode)

    if (isVertical) {
        const merged = []
        let current = null
        for (const r of sorted) {
            if (!current) {
                current = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
                continue
            }
            const sameColumn = Math.abs(r.left - current.left) < Math.max(r.width, current.width) * 0.55
            const contiguous = r.top <= current.bottom + 6 && r.bottom >= current.top
            if (sameColumn && contiguous) {
                current.left = Math.min(current.left, r.left)
                current.right = Math.max(current.right, r.right)
                current.top = Math.min(current.top, r.top)
                current.bottom = Math.max(current.bottom, r.bottom)
                current.width = current.right - current.left
                current.height = current.bottom - current.top
            } else {
                merged.push(current)
                current = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
            }
        }
        if (current) merged.push(current)
        return merged
    }

    const merged = []
    let current = null
    for (const r of sorted) {
        if (!current) {
            current = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
            continue
        }

        const sameLine = Math.abs(r.top - current.top) < Math.max(r.height, current.height) * 0.55
        const contiguous = r.left <= current.right + 6 && r.right >= current.left

        if (sameLine && contiguous) {
            current.left = Math.min(current.left, r.left)
            current.right = Math.max(current.right, r.right)
            current.top = Math.min(current.top, r.top)
            current.bottom = Math.max(current.bottom, r.bottom)
            current.width = current.right - current.left
            current.height = current.bottom - current.top
        } else {
            merged.push(current)
            current = { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
        }
    }
    if (current) merged.push(current)
    return merged
}

export class Overlayer {
    #svg = createSVGElement('svg')
    #map = new Map()
    constructor() {
        Object.assign(this.#svg.style, {
            position: 'absolute', top: '0', left: '0',
            width: '100%', height: '100%',
            pointerEvents: 'none',
        })
    }
    get element() {
        return this.#svg
    }
    add(key, range, draw, options = {}, requireVisible = false) {
        if (typeof range === 'function') range = range(this.#svg.getRootNode())
        const rects = getTextRects(range, options?.writingMode)
        if (requireVisible && !rects.length) return false
        const opts = { ...options, rootSvg: this.#svg, annotationKey: key }
        const element = draw(rects, opts)
        if (!element?.nodeType) return false
        this.#svg.append(element)
        this.remove(key)
        this.#map.set(key, { range, draw, options: opts, element, rects })
        return true
    }
    remove(key) {
        if (!this.#map.has(key)) return
        const el = this.#map.get(key)?.element
        if (el && el.parentNode === this.#svg) {
            this.#svg.removeChild(el)
        }
        this.#map.delete(key)
    }
    clear() {
        for (const child of Array.from(this.#svg.children)) {
            if (child.tagName.toLowerCase() !== 'defs') {
                this.#svg.removeChild(child)
            }
        }
        this.#map.clear()
    }
    redraw() {
        for (const obj of this.#map.values()) {
            const { range, draw, options, element } = obj
            if (element && element.parentNode === this.#svg) {
                this.#svg.removeChild(element)
            }
            const r = typeof range === 'function' ? range(this.#svg.getRootNode()) : range
            const rects = getTextRects(r, options?.writingMode)
            const opts = { ...options, rootSvg: this.#svg }
            const el = draw(rects, opts)
            this.#svg.append(el)
            obj.element = el
            obj.rects = rects
            obj.options = opts
        }
    }
    hitTest(e) {
        const doc = this.#svg.ownerDocument || document
        const pageContainer = doc.getElementById('page-container')
        const cRect = pageContainer?.getBoundingClientRect ? pageContainer.getBoundingClientRect() : null
        const offsetX = cRect ? cRect.left : 0
        const offsetY = cRect ? cRect.top : 0
        const x = (e?.clientX ?? e?.x ?? 0) - offsetX
        const y = (e?.clientY ?? e?.y ?? 0) - offsetY
        const badgeEl = e?.target?.closest?.('.linden-note-badge')
        const badgeKey = badgeEl?.dataset?.annotationKey || null
        if (badgeKey && this.#map.has(badgeKey)) {
            return [badgeKey, this.#map.get(badgeKey).range, { hitBadge: true }]
        }
        const arr = Array.from(this.#map.entries())
        // loop in reverse to hit more recently added items first
        for (let i = arr.length - 1; i >= 0; i--) {
            const [key, obj] = arr[i]
            const badgeBox = obj.options?.badgeBox
            if (badgeBox && x >= badgeBox.left - 3 && x <= badgeBox.right + 3 && y >= badgeBox.top - 3 && y <= badgeBox.bottom + 3) {
                return [key, obj.range, { hitBadge: true }]
            }
            for (const { left, top, right, bottom } of obj.rects) {
                if (top - 3 <= y && left - 3 <= x && bottom + 3 >= y && right + 3 >= x) {
                    return [key, obj.range, { hitBadge: false }]
                }
            }
        }
        return []
    }
static underline(rects, options = {}) {
        const { color = '#2563eb', width: strokeWidth = 2.6, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr') {
            for (const { right, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', right - strokeWidth)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        } else {
            for (const { left, bottom, width } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', left)
                el.setAttribute('y', bottom - strokeWidth + 0.5)
                el.setAttribute('height', strokeWidth)
                el.setAttribute('width', width)
                el.setAttribute('rx', 1)
                g.append(el)
            }
        }
        return Overlayer.appendNoteBadgeIfNeeded(g, rects, options)
    }
    static appendNoteBadgeIfNeeded(g, rects, options = {}) {
        if (!options?.hasNote || !rects?.length) return g
        const sorted = sortRectsGeometrically(rects, options.writingMode)
        const last = sorted[sorted.length - 1]
        if (!last) return g
        const isVertical = options.writingMode === 'vertical-rl' || options.writingMode === 'vertical-lr'
        const badgeSize = 14
        const x = isVertical
            ? Math.max(2, last.left - badgeSize - 2)
            : Math.max(2, last.right + 2)
        const y = isVertical
            ? Math.max(2, last.bottom - badgeSize * 0.5)
            : Math.max(2, last.top - 4)

        options.badgeBox = { left: x, top: y, right: x + badgeSize, bottom: y + badgeSize }

        const badge = createSVGElement('g')
        badge.setAttribute('class', 'linden-note-badge')
        if (options.annotationKey) badge.dataset.annotationKey = String(options.annotationKey)
        badge.style.pointerEvents = 'auto'
        badge.style.cursor = 'pointer'
        badge.style.mixBlendMode = 'normal'

        if (options.notePreview) {
            const title = createSVGElement('title')
            title.textContent = String(options.notePreview)
            badge.append(title)
        }

        const pill = createSVGElement('rect')
        pill.setAttribute('x', x)
        pill.setAttribute('y', y)
        pill.setAttribute('width', badgeSize)
        pill.setAttribute('height', badgeSize)
        pill.setAttribute('rx', '4')
        pill.setAttribute('fill', options.isDark ? '#2a2824' : '#fdfbf7')
        pill.setAttribute('stroke', options.noteColor || '#c8921e')
        pill.setAttribute('stroke-width', '1.25')

        const line1 = createSVGElement('line')
        line1.setAttribute('x1', x + 3.5)
        line1.setAttribute('y1', y + 5.2)
        line1.setAttribute('x2', x + badgeSize - 3.5)
        line1.setAttribute('y2', y + 5.2)
        line1.setAttribute('stroke', options.noteColor || '#c8921e')
        line1.setAttribute('stroke-width', '1.3')
        line1.setAttribute('stroke-linecap', 'round')

        const line2 = createSVGElement('line')
        line2.setAttribute('x1', x + 3.5)
        line2.setAttribute('y1', y + 8.8)
        line2.setAttribute('x2', x + badgeSize - 5)
        line2.setAttribute('y2', y + 8.8)
        line2.setAttribute('stroke', options.noteColor || '#c8921e')
        line2.setAttribute('stroke-width', '1.3')
        line2.setAttribute('stroke-linecap', 'round')

        badge.append(pill, line1, line2)
        g.append(badge)
        return g
    }
    static dashed(rects, options = {}) {
        const { color = '#64748b', width: strokeWidth = 1.2, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        g.setAttribute('stroke-dasharray', '5,4')
        g.setAttribute('stroke-linecap', 'butt')
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr') {
            const lines = []
            for (const r of rects) {
                const right = r.right
                const top = r.top
                const bottom = r.bottom || (r.top + r.height)
                let merged = false
                for (const line of lines) {
                    if (Math.abs(line.right - right) < 3) {
                        if (top <= line.bottom + 4 && bottom >= line.top - 4) {
                            line.top = Math.min(line.top, top)
                            line.bottom = Math.max(line.bottom, bottom)
                            merged = true
                            break
                        }
                    }
                }
                if (!merged) {
                    lines.push({ right, top, bottom })
                }
            }
            for (const line of lines) {
                const xPos = writingMode === 'vertical-rl' ? line.right - 1.5 : line.right + 1.5
                const el = createSVGElement('line')
                el.setAttribute('x1', xPos)
                el.setAttribute('y1', line.top)
                el.setAttribute('x2', xPos)
                el.setAttribute('y2', line.bottom)
                g.append(el)
            }
        } else {
            const lines = []
            for (const r of rects) {
                const left = r.left
                const right = r.right || (r.left + r.width)
                const bottom = r.bottom
                let merged = false
                for (const line of lines) {
                    if (Math.abs(line.bottom - bottom) < 4) {
                        if (left <= line.right + 6 && right >= line.left - 6) {
                            line.left = Math.min(line.left, left)
                            line.right = Math.max(line.right, right)
                            merged = true
                            break
                        }
                    }
                }
                if (!merged) {
                    lines.push({ left, right, bottom })
                }
            }
            for (const line of lines) {
                const yPos = line.bottom + 1.2
                const el = createSVGElement('line')
                el.setAttribute('x1', line.left)
                el.setAttribute('y1', yPos)
                el.setAttribute('x2', line.right)
                el.setAttribute('y2', yPos)
                g.append(el)
            }
        }
        return Overlayer.appendNoteBadgeIfNeeded(g, rects, options)
    }
    static strikethrough(rects, options = {}) {
        const { color = '#ef4444', width: strokeWidth = 2.5, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', color)
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr') {
            for (const { right, left, top, height } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', (right + left) / 2)
                el.setAttribute('y', top)
                el.setAttribute('height', height)
                el.setAttribute('width', strokeWidth)
                g.append(el)
            }
        } else {
            for (const { left, top, bottom, width } of rects) {
                const el = createSVGElement('rect')
                el.setAttribute('x', left)
                el.setAttribute('y', (top + bottom) / 2)
                el.setAttribute('height', strokeWidth)
                el.setAttribute('width', width)
                g.append(el)
            }
        }
        return Overlayer.appendNoteBadgeIfNeeded(g, rects, options)
    }
    static squiggly(rects, options = {}) {
        const { color = '#f97316', width: strokeWidth = 2.0, writingMode } = options
        const g = createSVGElement('g')
        g.setAttribute('fill', 'none')
        g.setAttribute('stroke', color)
        g.setAttribute('stroke-width', strokeWidth)
        g.setAttribute('stroke-linecap', 'round')
        g.setAttribute('stroke-linejoin', 'round')
        const halfWave = Math.max(7.2, strokeWidth * 3.8)
        const ctrl = Math.max(3.2, Math.min(4.4, strokeWidth * 1.9))
        if (writingMode === 'vertical-rl' || writingMode === 'vertical-lr') {
            for (const { right, top, height } of rects) {
                if (!(height > 0.5)) continue
                const el = createSVGElement('path')
                const n = Math.max(2, Math.round(height / halfWave))
                const step = height / n
                const half = step / 2
                const qs = Array.from({ length: n }, (_, i) =>
                    `q${(i % 2 ? -ctrl : ctrl).toFixed(2)} ${half.toFixed(2)} 0 ${step.toFixed(2)}`
                ).join('')
                el.setAttribute('d', `M${right.toFixed(2)} ${top.toFixed(2)}${qs}`)
                g.append(el)
            }
        } else {
            for (const { left, bottom, width } of rects) {
                if (!(width > 0.5)) continue
                const el = createSVGElement('path')
                const n = Math.max(2, Math.round(width / halfWave))
                const step = width / n
                const half = step / 2
                const qs = Array.from({ length: n }, (_, i) =>
                    `q${half.toFixed(2)} ${(i % 2 ? ctrl : -ctrl).toFixed(2)} ${step.toFixed(2)} 0`
                ).join('')
                el.setAttribute('d', `M${left.toFixed(2)} ${bottom.toFixed(2)}${qs}`)
                g.append(el)
            }
        }
        return Overlayer.appendNoteBadgeIfNeeded(g, rects, options)
    }
    static highlight(rects, options = {}) {
        const { color = '#f43f5e', realisticPen = true, writingMode, isDark, theme = 'light' } = options
        const opacity = typeof options.opacity === 'number'
            ? calibrateHighlightOpacity(options.opacity, theme, isDark)
            : (options.opacity ?? 'var(--overlayer-highlight-opacity, .28)')
        const vertical = writingMode === 'vertical-rl' || writingMode === 'vertical-lr'
        const lines = sortRectsGeometrically(rects || [], writingMode)
        const g = createSVGElement('g')
        g.style.mixBlendMode = isDark ? 'screen' : 'multiply'
        for (const [index, rect] of lines.entries()) {
            const { left, top, right, bottom, width, height } = rect
            let stroke
            if (realisticPen) {
                const quad = vertical
                    ? [right, top, right, bottom, left, top, left, bottom]
                    : [left, top, right, top, left, bottom, right, bottom]
                const ctx = markerContextFromAnnotation(options, {
                    theme, isDark, isFirst: index === 0, isLast: index === lines.length - 1,
                })
                stroke = createMarker(quad, index, opacity, ctx)
            } else {
                stroke = createSVGElement('rect')
                stroke.style.opacity = opacity
                stroke.setAttribute('x', left)
                stroke.setAttribute('y', top)
                stroke.setAttribute('width', width)
                stroke.setAttribute('height', height)
                stroke.setAttribute('rx', 3.5)
            }
            stroke.setAttribute('fill', color)
            g.append(stroke)
        }
        return Overlayer.appendNoteBadgeIfNeeded(g, lines, options)
    }
    static outline(rects, options = {}) {
        return Overlayer.searchMatch(rects, options)
    }
    static searchMatch(rects, options = {}) {
        const { color = '#f59e0b', active = false } = options
        const g = createSVGElement('g')
        g.setAttribute('class', 'search-match-highlight')
        for (const { left, top, height, width } of rects) {
            // Luminous background highlight
            const bg = createSVGElement('rect')
            bg.setAttribute('x', left - 1)
            bg.setAttribute('y', top - 1)
            bg.setAttribute('height', height + 2)
            bg.setAttribute('width', width + 2)
            bg.setAttribute('rx', 2.5)
            bg.setAttribute('fill', active ? '#ff6d00' : '#facc15')
            bg.setAttribute('opacity', active ? '0.75' : '0.42')
            bg.style.mixBlendMode = 'multiply'
            g.append(bg)

            // Crisp highlight border
            const border = createSVGElement('rect')
            border.setAttribute('x', left - 1)
            border.setAttribute('y', top - 1)
            border.setAttribute('height', height + 2)
            border.setAttribute('width', width + 2)
            border.setAttribute('rx', 2.5)
            border.setAttribute('fill', 'none')
            border.setAttribute('stroke', active ? '#ea580c' : '#d97706')
            border.setAttribute('stroke-width', active ? '2.2' : '1.2')
            g.append(border)
        }
        return g
    }
    static copyImage([rect], options = {}) {
        const { src } = options
        const image = createSVGElement('image')
        const { left, top, height, width } = rect
        image.setAttribute('href', src)
        image.setAttribute('x', left)
        image.setAttribute('y', top)
        image.setAttribute('height', height)
        image.setAttribute('width', width)
        return image
    }
}
