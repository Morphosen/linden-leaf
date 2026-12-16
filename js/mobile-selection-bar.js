import { isEnglish } from './i18n.js'

export function isMobilePopupViewport() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false
    return window.innerWidth <= 768 || document.documentElement.classList.contains('is-mobile-viewport')
}

export function readSafeInsetsPx() {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
        return { top: 0, bottom: 0, left: 0, right: 0 }
    }
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;top:var(--safe-top,0px);bottom:var(--safe-bottom,0px);left:var(--safe-left,0px);right:var(--safe-right,0px);'
    const host = document.body || document.documentElement
    host.appendChild(probe)
    const cs = getComputedStyle(probe)
    const parsePx = (v) => {
        const n = parseFloat(v)
        return Number.isFinite(n) && n > 0 ? n : 0
    }
    const insets = {
        top: parsePx(cs.top),
        bottom: parsePx(cs.bottom),
        left: parsePx(cs.left),
        right: parsePx(cs.right),
    }
    probe.remove()
    return insets
}

export function positionFloatingPopup(popup, rect, options = {}) {
    if (!popup || !rect || typeof window === 'undefined') return
    const isMobile = isMobilePopupViewport()
    const insets = isMobile ? readSafeInsetsPx() : { top: 0, bottom: 0, left: 0, right: 0 }
    const sideMargin = Math.max(isMobile ? 10 : 12, insets.left + 8, insets.right + 8)
    const topBound = Math.max(10, insets.top + 8)
    const bottomBound = Math.max(10, insets.bottom + 12)
    const aboveGap = options.aboveGap ?? (isMobile ? 14 : 10)
    const belowGap = options.belowGap ?? (isMobile ? 36 : 12)

    // Reset horizontal anchor before measuring so prior right-edge left never compresses width
    popup.style.left = '0px'
    popup.style.right = 'auto'
    popup.style.display = options.display || 'flex'
    popup.scrollLeft = 0

    const popupWidth = popup.offsetWidth || options.fallbackWidth || 280
    const popupHeight = popup.offsetHeight || options.fallbackHeight || 48

    let top = rect.top - popupHeight - aboveGap
    let placedBelow = false
    if (top < topBound) {
        top = rect.top + rect.height + belowGap
        placedBelow = true
    }
    const maxTop = Math.max(topBound, window.innerHeight - popupHeight - bottomBound)
    top = Math.max(topBound, Math.min(maxTop, top))

    const centerX = rect.left + (rect.width / 2)
    let left = centerX - (popupWidth / 2)
    const maxLeft = Math.max(sideMargin, window.innerWidth - popupWidth - sideMargin)
    left = Math.max(sideMargin, Math.min(maxLeft, left))

    popup.style.top = `${Math.round(top)}px`
    popup.style.left = `${Math.round(left)}px`
    popup.dataset.placement = placedBelow ? 'bottom' : 'top'
    const arrowX = Math.max(20, Math.min(popupWidth - 20, Math.round(centerX - left)))
    popup.style.setProperty('--popup-arrow-x', `${arrowX}px`)
}

function getMobileLabels() {
    if (isEnglish()) {
        return {
            copy: 'Copy',
            highlight: 'Mark',
            note: 'Note',
            dict: 'Dict',
            ai: 'AI',
            share: 'Quote',
            search: 'Web',
            translate: 'Trans',
            del: 'Delete',
            snap: 'Snap',
            more: 'More',
            back: 'Back',
        }
    }
    return {
        copy: '复制',
        highlight: '划线',
        note: '写想法',
        dict: '查词',
        ai: '问AI',
        share: '书摘',
        search: '搜索',
        translate: '译本段',
        del: '删划线',
        snap: '扩句',
        more: '更多',
        back: '返回',
    }
}

function attachMobileLabel(btn, key, page = '0') {
    if (!btn) return
    btn.dataset.mobilePage = page
    btn.dataset.mobileLabelKey = key
    let span = btn.querySelector('.popup-mobile-label')
    if (!span) {
        span = document.createElement('span')
        span.className = 'popup-mobile-label'
        btn.appendChild(span)
    }
    span.textContent = getMobileLabels()[key] || ''
}

export function resetMobilePopupPage(popup, rect = null) {
    if (!popup) return
    popup.dataset.mobilePage = '0'
    if (rect) popup._mobileLastRect = rect
    syncMobileSelectionPopupLabels()
}

export function syncMobileSelectionPopupLabels() {
    if (typeof document === 'undefined') return
    const labels = getMobileLabels()
    document.querySelectorAll('.popup-mobile-label').forEach((span) => {
        const key = span.parentElement?.dataset?.mobileLabelKey
        if (key && labels[key]) span.textContent = labels[key]
    })
}

export function enhanceMobileSelectionPopups(controller) {
    if (typeof document === 'undefined') return
    const selPopup = controller?.dom?.selectionPopup
    const hlPopup = controller?.dom?.highlightActionPopup

    if (selPopup && !selPopup.dataset.mobileEnhanced) {
        selPopup.dataset.mobileEnhanced = '1'
        selPopup.dataset.mobilePage = '0'

        const btnCopy = selPopup.querySelector('#popup-copy')
        const btnNote = selPopup.querySelector('#popup-note')
        const btnDict = selPopup.querySelector('#popup-dict')
        const btnAi = selPopup.querySelector('#popup-ai')
        const btnShare = selPopup.querySelector('#popup-share')
        const btnSearch = selPopup.querySelector('#popup-search')
        const btnTrans = selPopup.querySelector('#popup-translate-para')

        attachMobileLabel(btnCopy, 'copy', '0')
        attachMobileLabel(btnNote, 'note', '0')
        attachMobileLabel(btnDict, 'dict', '0')
        attachMobileLabel(btnAi, 'ai', '0')
        attachMobileLabel(btnShare, 'share', '1')
        attachMobileLabel(btnSearch, 'search', '1')
        if (btnTrans) btnTrans.dataset.mobilePage = '1'

        // Mobile-only quick highlight action (WeRead-style: clean 1-tap Mark on first selection)
        const btnMark = document.createElement('button')
        btnMark.type = 'button'
        btnMark.id = 'popup-mobile-highlight'
        btnMark.className = 'btn-tool mobile-only-popup-btn'
        btnMark.dataset.mobilePage = '0'
        btnMark.dataset.mobileLabelKey = 'highlight'
        btnMark.innerHTML = `<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 20h14"/><path d="M8 16l4-11 4 11"/><path d="M9.5 12.5h5"/></svg><span class="popup-mobile-label">${getMobileLabels().highlight}</span>`
        btnMark.addEventListener('click', () => {
            controller.createHighlight(controller.activePenColor, controller.activePenStyle || 'highlight')
        })
        if (btnCopy) btnCopy.after(btnMark)
        else selPopup.appendChild(btnMark)

        // Explicit > / < pager toggle so zero tools are hidden behind an invisible scroll
        const btnPager = document.createElement('button')
        btnPager.type = 'button'
        btnPager.id = 'popup-mobile-more'
        btnPager.className = 'btn-tool mobile-only-popup-btn popup-mobile-pager-btn'
        btnPager.setAttribute('aria-label', 'More actions')
        btnPager.innerHTML = '<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>'
        btnPager.addEventListener('click', (e) => {
            e.stopPropagation()
            const nextPage = selPopup.dataset.mobilePage === '1' ? '0' : '1'
            selPopup.dataset.mobilePage = nextPage
            if (selPopup._mobileLastRect) {
                positionFloatingPopup(selPopup, selPopup._mobileLastRect)
            }
        })
        selPopup.appendChild(btnPager)
    }

    if (hlPopup && !hlPopup.dataset.mobileEnhanced) {
        hlPopup.dataset.mobileEnhanced = '1'
        hlPopup.dataset.mobilePage = '0'

        const actionsRow = document.createElement('div')
        actionsRow.className = 'hl-popup-actions-row'
        const stylesRow = document.createElement('div')
        stylesRow.className = 'hl-popup-styles-row'
        const colorsPill = document.createElement('div')
        colorsPill.className = 'hl-popup-colors-pill'

        const stylesGroup = hlPopup.querySelector('#hl-action-styles')
        const dots = [...hlPopup.querySelectorAll('.color-dot')]
        const dividers = [...hlPopup.querySelectorAll('.popup-divider')]
        const btnSnap = hlPopup.querySelector('#hl-action-snap')
        const btnNote = hlPopup.querySelector('#hl-action-note')
        const btnPortal = hlPopup.querySelector('#hl-action-portal')
        const btnCopy = hlPopup.querySelector('#hl-action-copy')
        const btnAi = hlPopup.querySelector('#hl-action-ai')
        const btnShare = hlPopup.querySelector('#hl-action-share')
        const btnDel = hlPopup.querySelector('#hl-action-del')

        attachMobileLabel(btnCopy, 'copy', '0')
        attachMobileLabel(btnDel, 'del', '0')
        attachMobileLabel(btnNote, 'note', '0')
        attachMobileLabel(btnAi, 'ai', '0')
        if (btnSnap) {
            btnSnap.dataset.mobilePage = '0'
        }
        attachMobileLabel(btnShare, 'share', '1')
        if (btnPortal) btnPortal.dataset.mobileDesktopOnly = '1'

        const btnHlPager = document.createElement('button')
        btnHlPager.type = 'button'
        btnHlPager.id = 'hl-mobile-more'
        btnHlPager.className = 'btn-tool mobile-only-popup-btn popup-mobile-pager-btn'
        btnHlPager.setAttribute('aria-label', 'More actions')
        btnHlPager.innerHTML = '<svg class="icon icon-sm" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>'
        btnHlPager.addEventListener('click', (e) => {
            e.stopPropagation()
            const nextPage = hlPopup.dataset.mobilePage === '1' ? '0' : '1'
            hlPopup.dataset.mobilePage = nextPage
            if (hlPopup._mobileLastRect) {
                positionFloatingPopup(hlPopup, hlPopup._mobileLastRect)
            }
        })

        // Keep desktop DOM order intact via display:contents while giving mobile clean 2-tier WeRead layout
        if (stylesGroup) stylesRow.appendChild(stylesGroup)
        if (dividers[0]) stylesRow.appendChild(dividers[0])
        for (const d of dots) colorsPill.appendChild(d)
        stylesRow.appendChild(colorsPill)
        if (dividers[1]) stylesRow.appendChild(dividers[1])

        for (const btn of [btnSnap, btnNote, btnPortal, btnCopy, btnAi, btnShare, btnDel, btnHlPager]) {
            if (btn) actionsRow.appendChild(btn)
        }
        hlPopup.replaceChildren(stylesRow, actionsRow)
    }
}
