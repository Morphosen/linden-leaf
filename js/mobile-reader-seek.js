import { t, isEnglish } from './i18n.js'
import { buildPdfTocIndex, pdfTocAtPage } from './pdf-toc.js'

const clamp = value => Math.max(0, Math.min(1, value))
const chapters = new WeakMap()

// Resolve table-of-contents links once. Dragging never opens another section.
function chapterAt(view, fraction) {
    if (!view?.book) return ''
    if (!chapters.has(view.book)) {
        const starts = view.getSectionFractions?.() || []
        const entries = []
        const visit = items => {
            for (const item of items || []) {
                try {
                    const index = view.book.resolveHref?.(item.href)?.index
                    if (starts[index] != null && item.label) entries.push([starts[index], item.label])
                } catch { /* Some publisher links point outside the book. */ }
                visit(item.subitems)
            }
        }
        visit(view.book.toc)
        chapters.set(view.book, entries.sort((a, b) => a[0] - b[0]))
    }
    let name = ''
    for (const [start, title] of chapters.get(view.book)) {
        if (start > fraction + Number.EPSILON) break
        name = title
    }
    return name
}

export function installReaderSeek(bar, pdfSlider) {
    if (!bar || !pdfSlider || bar.querySelector('.leaf-seek')) return
    const slider = document.createElement('input')
    slider.type = 'range'
    slider.className = 'leaf-seek'
    slider.min = 0
    slider.max = 100
    slider.step = 0.01
    slider.value = 0
    slider.setAttribute('aria-label', t('shelf.col.progress'))
    const hint = document.createElement('output')
    const back = document.createElement('button')
    back.type = 'button'
    hint.className = back.className = 'leaf-seek-hint'
    hint.hidden = back.hidden = true
    const originDot = document.createElement('span')
    originDot.className = 'leaf-seek-origin'
    originDot.setAttribute('aria-hidden', 'true')
    originDot.hidden = true
    bar.prepend(slider, originDot, hint, back)
    let timer
    let drag
    const source = () => window.app?.pdfViewport || window.app?.foliateView
    function remember() {
        const app = window.app
        const origin = app?.navHistory?.getCurrentLocation()
        const owner = source()
        if (!origin || !owner) return
        app.navHistory.pushLocation()
        clearTimeout(timer)
        back.textContent = isEnglish() ? '↶ Back to where I was' : '↶ 回到刚才的位置'
        back.hidden = false
        back.onclick = () => {
            back.hidden = true
            if (source() === owner) void app.navigateReaderToLocation(origin)
        }
        timer = setTimeout(() => { back.hidden = true }, 5500)
    }
    function finish(cancel) {
        if (!drag) return
        const old = drag
        drag = null
        hint.hidden = true
        originDot.hidden = true
        if (cancel || !old.moved || old.owner !== source()) {
            old.el.value = old.original
            return
        }
        if (old.original !== old.el.value) old.el.dispatchEvent(new Event('change', { bubbles: true }))
    }
    for (const el of [slider, pdfSlider]) {
        const pdf = el === pdfSlider
        el.addEventListener('pointerdown', e => {
            if (drag || !e.isPrimary || e.button !== 0 || !source()) return
            e.preventDefault()
            el.setPointerCapture(e.pointerId)
            back.hidden = true
            const pages = pdf ? Number(el.max) : window.app.currentLocation?.location?.total || 100
            const rect = el.getBoundingClientRect()
            const curNum = Number(el.value) || 0
            const origFrac = clamp(pdf
                ? (curNum - 1) / Math.max(1, pages - 1)
                : curNum / 100)
            const thumbX = rect.left + origFrac * Math.max(1, rect.width)
            const grabbedThumb = Math.abs(e.clientX - thumbX) <= 22
            drag = {
                el, pages, original: el.value, origFrac, owner: source(), id: e.pointerId,
                rect, startX: e.clientX, y: e.clientY, fine: false,
                moved: grabbedThumb, leftOrigin: false, fraction: origFrac,
                toc: pdf ? buildPdfTocIndex(window.app.currentPdfTOC || []) : null,
            }
            if (rect.width > 0) {
                const barRect = bar.getBoundingClientRect()
                const dotLeft = (rect.left - barRect.left) + origFrac * rect.width
                originDot.style.left = `${Math.round(dotLeft)}px`
                originDot.hidden = false
            }
            if (grabbedThumb) move(e)
        })
        function move(e) {
            if (drag?.el !== el || drag.id !== e.pointerId) return
            if (source() !== drag.owner) return finish(true)
            if (!drag.moved) {
                if (Math.abs(e.clientX - drag.startX) < 6) return
                drag.moved = true
            }
            const fine = drag.y - e.clientY > 42
            if (drag.fine !== fine) {
                drag.origin = drag.fraction
                drag.x = e.clientX
                drag.fine = fine
            }
            let f = clamp(fine
                ? drag.origin + (e.clientX - drag.x) / (12 * Math.max(1, drag.pages - 1))
                : (e.clientX - drag.rect.left) / Math.max(1, drag.rect.width))
            if (Math.abs(f - drag.origFrac) > 0.03) drag.leftOrigin = true
            let snappedOrigin = false
            if (drag.leftOrigin && !fine && Math.abs(f - drag.origFrac) <= 0.015) {
                f = drag.origFrac
                snappedOrigin = true
            }
            drag.fraction = f
            const page = 1 + Math.round(f * (drag.pages - 1))
            el.value = pdf ? page : 100 * f
            const name = pdf ? pdfTocAtPage(drag.toc, page - 1)?.title : chapterAt(drag.owner, f)
            const position = pdf ? page + ' / ' + drag.pages : (100 * f).toFixed(2) + '%'
            const originTag = snappedOrigin ? (isEnglish() ? 'Original spot' : '上次读到这里') : ''
            hint.textContent = [originTag || name, position, fine ? (isEnglish() ? 'Fine' : '精调') : (snappedOrigin ? '' : '↑')].filter(Boolean).join(' · ')
            hint.hidden = false
        }
        el.addEventListener('pointermove', move)
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
            el.addEventListener(type, e => {
                if (drag?.el === el && e.pointerId === drag.id) finish(type !== 'pointerup')
            })
        }
        el.addEventListener('change', () => {
            remember()
            if (!pdf) void window.app?.foliateView?.goToFraction(Number(el.value) / 100)
        })
    }
    return {
        refresh(pct) { if (!drag) slider.value = parseFloat(pct) || 0 },
        clear() { finish(true); originDot.hidden = true; back.hidden = true; back.onclick = null; clearTimeout(timer) },
    }
}
