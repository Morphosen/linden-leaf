// Coordinates are local to the visible reading area, including iframe offsets.
const OS_EDGE_GUARD_PX = 14
export function tapDirection(x, y, width, height) {
    if (x < 0 || y < 0 || x > width || y > height || !width || !height) return null
    const thumb = height > width && y > height - Math.min(80, height * 0.14)
    if (x < width * (thumb ? 0.5 : 0.25)) return 'prev'
    if (x > width * (thumb ? 0.5 : 0.75)) return 'next'
    return null
}

export function turnFromTap(app, point, doc) {
    const ctrl = app.pageTurnController
    if (!point || !ctrl || window.mobileShell?.readerToolsVisible || ctrl.isGestureBlocked()
        || ctrl.getEffectiveMode() === 'scroll' || ctrl.shouldSuppressTap({ allowRapidTap: true })) return false
    const bounds = ctrl.container?.getBoundingClientRect?.()
    if (!bounds) return false
    const frame = doc?.defaultView?.frameElement?.getBoundingClientRect()
    const viewportX = point.clientX + (frame?.left || 0)
    const winW = typeof window !== 'undefined' ? window.innerWidth : 0
    if (winW > 160 && (viewportX < OS_EDGE_GUARD_PX || viewportX > winW - OS_EDGE_GUARD_PX)) return false
    const x = viewportX - bounds.left
    const y = point.clientY + (frame?.top || 0) - bounds.top
    const dir = tapDirection(x, y, bounds.width, bounds.height)
    if (!dir) return false
    if (dir === 'prev') void ctrl.turnPrev()
    else void ctrl.turnNext()
    return true
}

// Only wait for the selected body face. Waiting for the whole book's font set
// would block opening on unrelated cover art, icon and publisher fonts.
export async function prepareBodyType(settings, doc = globalThis.document) {
    if (!doc?.fonts?.load || settings?.preserveOriginalStyles || settings?.font !== 'serif') return
    const weight = Number(settings.fontWeight) || 400
    try {
        await Promise.all([
            doc.fonts.load(weight + ' 18px "Noto Serif SC"', '正文序章'),
            doc.fonts.load(weight + ' 18px "Lora"', 'Chapter 1'),
        ])
    } catch (err) {
        console.warn('[Reader] Body font unavailable', err)
    }
}

export async function waitForBodyType(pending, timeout = 550) {
    let timer
    try {
        await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, timeout) })])
    } finally {
        clearTimeout(timer)
    }
}

// A selection owns the pointer until release. Never cross an iframe boundary
// with a DOM Range, and never queue a second turn while one is outstanding.
export function trackSelectionEdge(drag, doc, x, y, resume) {
    const renderer = globalThis.app?.foliateView?.renderer
    const ctx = renderer?.getSlideDragContext?.()
    const frame = doc.defaultView?.frameElement?.getBoundingClientRect()
    const bounds = renderer?.getBoundingClientRect?.()
    if (!ctx || !frame || !bounds || drag.turning || !drag.touch) return
    const localX = frame.left + x - bounds.left
    const localY = frame.top + y - bounds.top
    const end = drag.role === 'end'
    const dir = end !== ctx.isRtl ? 1 : -1
    const atEdge = end ? localY >= bounds.height - 40 : localY <= 40
    const inCorner = dir > 0 ? localX >= bounds.width * 0.75 : localX <= bounds.width * 0.25
    const canTurn = dir > 0 ? ctx.canVisualRightInSection : ctx.canVisualLeftInSection
    if (drag.edge !== dir || !atEdge || !inCorner || !canTurn) {
        clearTimeout(drag.timer)
        drag.edge = null
    }
    if (drag.edge || !canTurn || !atEdge || !inCorner || Math.abs(drag.pages) >= 4) return
    drag.edge = dir
    drag.timer = setTimeout(async () => {
        if (!drag.active || doc !== renderer.getContents?.()[0]?.doc || ctx.page !== renderer.page) return
        drag.turning = true
        try {
            if (!await renderer.commitRenderedPage(dir) || !drag.active) return
            drag.pages += dir
            const next = doc.defaultView.frameElement.getBoundingClientRect()
            const inset = Math.max(32, Math.min(60, bounds.width * 0.12))
            resume(bounds.left - next.left + (dir > 0 ? inset : bounds.width - inset),
                bounds.top - next.top + (end ? 46 : bounds.height - 46))
        } finally {
            drag.turning = false
            drag.edge = null
        }
    }, drag.pages === 0 ? 600 : 900)
}

export function releaseSelectionEdge(drag) {
    if (!drag) return
    drag.active = false
    clearTimeout(drag.timer)
}

// PDF pages share a continuous physical scrollport. Scroll under the held
// handle, then repeat the normal hit test against the newly visible text.
export function trackPdfEdge(port, drag, y, active, hitTest) {
    const bounds = port?.getBoundingClientRect?.()
    if (!bounds || !drag) return
    const direction = y < bounds.top + 32 ? -1 : y > bounds.bottom - 32 ? 1 : 0
    drag.hitTest = hitTest
    if (drag.edge === direction) return
    clearTimeout(drag.edgeTimer)
    drag.edge = direction
    if (!direction) return
    const step = async () => {
        if (!active() || drag.edge !== direction) return
        const before = port.scrollTop
        port.scrollTop += direction * Math.max(12, Math.round(bounds.height * 0.055))
        if (port.scrollTop === before) return
        await new Promise(resolve => requestAnimationFrame(resolve))
        if (!active() || drag.edge !== direction) return
        await drag.hitTest()
        if (active() && drag.edge === direction) drag.edgeTimer = setTimeout(step, 100)
    }
    drag.edgeTimer = setTimeout(step, 600)
}
