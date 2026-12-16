import { t } from './i18n.js'

let _backdrop = null
let _sheet = null
let _titleEl = null
let _listEl = null
let _activeSelect = null
let _installed = false

function isMobileSelectEnv() {
    if (typeof document === 'undefined') return false
    return document.documentElement.classList.contains('is-mobile-viewport')
}

function resolveSelectLabel(select) {
    if (!select) return ''
    const aria = select.getAttribute('aria-label')
    if (aria && aria.trim()) return aria.trim()
    if (select.id) {
        const explicit = document.querySelector(`label[for="${CSS.escape(select.id)}"]`)
        if (explicit?.textContent?.trim()) return explicit.textContent.trim()
    }
    const row = select.closest('.control-row, .form-group, .modal-field, .ocr-option-row')
    const labelEl = row?.querySelector('.control-label, label:not(.toggle-switch)')
    if (labelEl?.textContent?.trim()) return labelEl.textContent.trim()
    const title = select.getAttribute('title')
    if (title && title.trim()) return title.trim()
    return t('mobile.common.select') || '选择'
}

function ensureSheetDom() {
    if (_backdrop && _sheet && _backdrop.isConnected && _sheet.isConnected) return
    _backdrop = document.createElement('div')
    _backdrop.id = 'mobile-select-sheet-backdrop'
    _backdrop.className = 'mobile-select-sheet-backdrop'
    _backdrop.hidden = true

    _sheet = document.createElement('div')
    _sheet.id = 'mobile-select-sheet'
    _sheet.className = 'mobile-select-sheet'
    _sheet.setAttribute('role', 'dialog')
    _sheet.setAttribute('aria-modal', 'true')
    _sheet.hidden = true
    _sheet.innerHTML = `
        <div class="mobile-sheet-handle"></div>
        <div class="mobile-select-sheet-header">
            <h3 class="mobile-select-sheet-title"></h3>
            <button type="button" class="mobile-select-sheet-close" aria-label="Close">✕</button>
        </div>
        <div class="mobile-select-sheet-list" role="listbox"></div>
    `
    _titleEl = _sheet.querySelector('.mobile-select-sheet-title')
    _listEl = _sheet.querySelector('.mobile-select-sheet-list')

    _backdrop.addEventListener('click', () => closeMobileSelectSheet())
    _sheet.querySelector('.mobile-select-sheet-close').addEventListener('click', () => closeMobileSelectSheet())
    _sheet.addEventListener('click', (e) => e.stopPropagation())

    document.body.appendChild(_backdrop)
    document.body.appendChild(_sheet)
}

export function isMobileSelectSheetOpen() {
    return Boolean(_sheet && !_sheet.hidden)
}

export function closeMobileSelectSheet() {
    if (!_sheet || _sheet.hidden) return false
    _sheet.classList.remove('open')
    _backdrop.classList.remove('open')
    _sheet.hidden = true
    _backdrop.hidden = true
    _activeSelect = null
    return true
}

export function openMobileSelectSheet(select) {
    if (!select || select.disabled || select.multiple) return false
    ensureSheetDom()
    _activeSelect = select
    _titleEl.textContent = resolveSelectLabel(select)
    _listEl.replaceChildren()

    const appendOption = (opt) => {
        if (opt.hidden) return
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'mobile-select-option'
        const isSelected = opt.value === select.value && opt.selected
        btn.classList.toggle('active', isSelected)
        btn.disabled = opt.matches(':disabled')
        btn.setAttribute('role', 'option')
        btn.setAttribute('aria-selected', String(isSelected))

        const label = document.createElement('span')
        label.className = 'mobile-select-option-label'
        label.textContent = (opt.textContent || opt.label || opt.value || '').trim()
        btn.appendChild(label)

        const check = document.createElement('span')
        check.className = 'mobile-select-option-check'
        check.setAttribute('aria-hidden', 'true')
        check.textContent = isSelected ? '✓' : ''
        btn.appendChild(check)

        btn.addEventListener('click', () => {
            if (opt.matches(':disabled')) return
            const prev = select.value
            select.value = opt.value
            closeMobileSelectSheet()
            if (select.value !== prev) {
                select.dispatchEvent(new Event('input', { bubbles: true }))
                select.dispatchEvent(new Event('change', { bubbles: true }))
            }
        })
        _listEl.appendChild(btn)
    }

    for (const child of Array.from(select.children)) {
        if (child.tagName === 'OPTGROUP') {
            if (child.hidden) continue
            const groupHeading = document.createElement('div')
            groupHeading.className = 'mobile-select-optgroup'
            groupHeading.textContent = child.label || ''
            _listEl.appendChild(groupHeading)
            for (const opt of Array.from(child.children)) {
                if (opt.tagName === 'OPTION') appendOption(opt)
            }
        } else if (child.tagName === 'OPTION') {
            appendOption(child)
        }
    }

    _backdrop.hidden = false
    _sheet.hidden = false
    requestAnimationFrame(() => {
        _backdrop?.classList.add('open')
        _sheet?.classList.add('open')
        const activeBtn = _listEl?.querySelector('.mobile-select-option.active')
        activeBtn?.scrollIntoView?.({ block: 'nearest' })
    })
    return true
}

export function installMobileSelectSheetInterceptor() {
    if (_installed || typeof document === 'undefined') return
    _installed = true

    const intercept = (e) => {
        if (!isMobileSelectEnv()) return
        const select = e.target?.closest?.('select')
        if (!select || select.disabled || select.multiple || select.dataset.nativeSelect === 'true') return
        if (e.type === 'pointerdown' && e.button && e.button !== 0) return
        if (e.pointerType === 'touch') return
        e.preventDefault()
        e.stopPropagation()
        try { select.blur() } catch {}
        if (!isMobileSelectSheetOpen() || _activeSelect !== select) {
            openMobileSelectSheet(select)
        }
    }

    document.addEventListener('pointerdown', intercept, true)
    document.addEventListener('mousedown', (e) => {
        if (!isMobileSelectEnv()) return
        const select = e.target?.closest?.('select')
        if (!select || select.disabled || select.multiple || select.dataset.nativeSelect === 'true') return
        e.preventDefault()
    }, true)
    document.addEventListener('click', (e) => {
        if (!isMobileSelectEnv()) return
        const select = e.target?.closest?.('select')
        if (!select || select.disabled || select.multiple || select.dataset.nativeSelect === 'true') return
        e.preventDefault()
        e.stopPropagation()
        if (!isMobileSelectSheetOpen()) openMobileSelectSheet(select)
    }, true)
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isMobileSelectSheetOpen()) {
            e.preventDefault()
            e.stopPropagation()
            closeMobileSelectSheet()
        }
    }, true)
}
