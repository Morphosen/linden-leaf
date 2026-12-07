/* Desktop anchored popovers, docked Reader OCR right sidebar, and WYSIWYG topbar customizer. */
import { t, isEnglish, onLocaleChange } from './i18n.js'
import { escapeHTML } from './ui-format.js'
import {
    MAX_ENABLED_PRESETS,
    getAiPresets,
    setPresetEnabled,
    replaceEnabledPreset
} from './ai-presets.js'
import {
    READER_TOOLBAR_ITEMS,
    READER_TOOLBAR_PRESETS,
    getDefaultReaderToolbarVisibility,
    normalizeReaderToolbarVisibility
} from './reader-toolbar-config.js'

const TOOLBAR_ORDER_STORAGE_KEY = 'linden_desktop_toolbar_order'

/** Returns true only when running on desktop/wide viewport (keeps mobile & Android 100% untouched). */
export function isDesktopFeatureEligible() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false
    if (window.innerWidth < 768) return false
    if (document.documentElement.classList.contains('is-mobile-viewport')) return false
    if (window.mobileShell?.isMobileViewport?.()) return false
    return true
}

/** Borrow a live DOM element with a comment anchor so it can be restored cleanly without breaking listeners. */
export function borrowDomNode(borrowedList, node, host, { forceDisplay, label = 'dpop' } = {}) {
    if (!node || !host) return false
    if (borrowedList.some(b => b.node === node)) return false
    const anchor = document.createComment(`${label}:${node.id || 'node'}`)
    node.before(anchor)
    const prevDisplay = node.style.display
    if (forceDisplay !== undefined) node.style.display = forceDisplay
    borrowedList.push({ node, anchor, prevDisplay, modifiedDisplay: forceDisplay !== undefined })
    host.appendChild(node)
    return true
}

/** Restore borrowed DOM elements in LIFO order back to their original parent positions. */
export function restoreBorrowedNodes(borrowedList) {
    for (let i = borrowedList.length - 1; i >= 0; i--) {
        const { node, anchor, prevDisplay, modifiedDisplay } = borrowedList[i]
        if (modifiedDisplay) node.style.display = prevDisplay
        if (anchor.parentNode) anchor.replaceWith(node)
    }
    borrowedList.length = 0
}

function loadSavedToolbarOrder() {
    try {
        const raw = localStorage.getItem(TOOLBAR_ORDER_STORAGE_KEY)
        const parsed = raw ? JSON.parse(raw) : null
        return Array.isArray(parsed) ? parsed : []
    } catch {
        return []
    }
}

function saveToolbarOrder(orderKeys) {
    try {
        if (!Array.isArray(orderKeys) || !orderKeys.length) {
            localStorage.removeItem(TOOLBAR_ORDER_STORAGE_KEY)
        } else {
            localStorage.setItem(TOOLBAR_ORDER_STORAGE_KEY, JSON.stringify(orderKeys))
        }
    } catch (_) {}
}

export class DesktopPopovers {
    constructor(app) {
        this.app = app
        this.activeKind = null
        this.popoverEl = null
        this.anchorEl = null
        this.borrowedPopover = []
        this.ocrSidebarEl = null
        this.ocrOpen = false
        this.borrowedOcr = []
        this.toolbarShelfEl = null
        this.toolbarEditing = false
        this._pendingAiReplace = null
        this._dragKey = null
        this._globalBound = false
        this._hooksInstalled = false
        this._syncHooksInstalled = false
        this._viewportObserver = null
        this._aiSidebarObserver = null
        this._localeUnsub = null
    }

    _label(zh, en) {
        return isEnglish() ? en : zh
    }

    _enforceViewportEligibility() {
        if (isDesktopFeatureEligible()) return true
        if (this.popoverEl) {
            if (this.activeKind === 'batch-tags') {
                this.app.bookshelf?.closeBatchTagsModal?.()
            } else if (this.activeKind === 'chapter-trans') {
                this.app.chapterTranslationManager?.closeConfirmModal?.()
            } else {
                this.closePopover()
            }
        }
        if (this.toolbarEditing) this.closeToolbarEditor()
        if (this.ocrOpen) {
            this.closePdfOcrSidebar()
            this.app.pdfTools?.closePdfOcrModal?.()
        }
        return false
    }

    _installAiSidebarHooks(aiSidebar) {
        if (!aiSidebar || aiSidebar._dpopAiHooked) return
        aiSidebar._dpopAiHooked = true
        if (typeof aiSidebar.openSidebar === 'function') {
            const origOpen = aiSidebar.openSidebar.bind(aiSidebar)
            aiSidebar.openSidebar = (...args) => {
                if (this.ocrOpen) this.app.pdfTools?.closePdfOcrModal?.()
                return origOpen(...args)
            }
        }
        if (typeof aiSidebar.openWithSelection === 'function') {
            const origOpenSel = aiSidebar.openWithSelection.bind(aiSidebar)
            aiSidebar.openWithSelection = (...args) => {
                if (this.ocrOpen) this.app.pdfTools?.closePdfOcrModal?.()
                return origOpenSel(...args)
            }
        }
    }

    _refreshLocale() {
        if (this.ocrSidebarEl) {
            const titleEl = this.ocrSidebarEl.querySelector('.dpop-ocr-title')
            if (titleEl) titleEl.textContent = this._label('OCR 文本提取', 'PDF Text OCR')
            const settingsBtn = this.ocrSidebarEl.querySelector('#dpop-ocr-open-settings')
            if (settingsBtn) settingsBtn.textContent = this._label('模型设置 ›', 'Models ›')
            const closeBtn = this.ocrSidebarEl.querySelector('#dpop-ocr-close-btn')
            if (closeBtn) closeBtn.setAttribute('aria-label', t('common.close'))
            const noteEl = this.ocrSidebarEl.querySelector('.dpop-ocr-note')
            if (noteEl) noteEl.textContent = t('modal.ocrPrivacyNote')
            this.ocrSidebarEl.querySelectorAll('[data-dpop-i18n]').forEach((lbl) => {
                if (lbl.dataset.dpopI18n) lbl.textContent = t(lbl.dataset.dpopI18n)
            })
        }
        if (this.toolbarShelfEl) {
            const hintEl = this.toolbarShelfEl.querySelector('.dpop-toolbar-shelf-hint')
            if (hintEl) {
                hintEl.textContent = this._label(
                    '正在编辑顶栏 · 直接点击按钮或下方标签切换收纳，拖动右侧图标可调整顺序',
                    'Editing toolbar · Click buttons or chips below to show/hide, drag right-side icons to reorder'
                )
            }
            const toSettingsBtn = this.toolbarShelfEl.querySelector('#dpop-toolbar-to-settings')
            if (toSettingsBtn) toSettingsBtn.textContent = this._label('在设置中管理 ›', 'All in Settings ›')
            const resetBtn = this.toolbarShelfEl.querySelector('#dpop-toolbar-reset')
            if (resetBtn) resetBtn.textContent = t('settings.readerToolbarReset')
            const doneBtn = this.toolbarShelfEl.querySelector('#dpop-toolbar-done')
            if (doneBtn) doneBtn.textContent = t('common.done')
            this._syncToolbarShelfChips()
        }
        if (this.popoverEl && this.activeKind === 'ai-presets') {
            const titleEl = this.popoverEl.querySelector('.dpop-title')
            if (titleEl) titleEl.textContent = this._label('快捷指令开关', 'Quick Prompts')
            const manageBtn = this.popoverEl.querySelector('#dpop-btn-manage-prompts-full')
            if (manageBtn) manageBtn.textContent = this._label('在设置中编辑提示词 ›', 'Edit in Settings ›')
            const doneBtn = this.popoverEl.querySelector('#dpop-btn-presets-done')
            if (doneBtn) doneBtn.textContent = t('common.done')
            this._renderAiPresetsPopoverBody()
        }
    }

    install() {
        if (typeof document === 'undefined' || !this.app) return
        this._bindGlobalDismiss()
        this._installControllerHooks()
        this._applySavedRightToolbarOrder()
    }

    _bindGlobalDismiss() {
        if (this._globalBound) return
        this._globalBound = true

        window.addEventListener('pointerdown', (e) => {
            if (!this.popoverEl) return
            const target = e.target
            if (this.popoverEl.contains(target)) return
            if (this.anchorEl && this.anchorEl.contains(target)) return
            this.closePopover()
        }, true)

        window.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return
            if (this.popoverEl) {
                e.preventDefault()
                e.stopPropagation()
                if (this._pendingAiReplace) {
                    this._pendingAiReplace = null
                    this._renderAiPresetsPopoverBody()
                    return
                }
                this.closePopover()
                return
            }
            if (this.toolbarEditing) {
                e.preventDefault()
                e.stopPropagation()
                this.closeToolbarEditor()
                return
            }
            if (this.ocrOpen) {
                e.preventDefault()
                e.stopPropagation()
                this.app.pdfTools?.closePdfOcrModal?.()
            }
        }, true)

        window.addEventListener('resize', () => {
            if (!this._enforceViewportEligibility()) return
            if (this.popoverEl && this.anchorEl) this._positionPopover()
        })

        if (typeof MutationObserver !== 'undefined') {
            this._viewportObserver = new MutationObserver(() => this._enforceViewportEligibility())
            this._viewportObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
        }

        this._localeUnsub = onLocaleChange?.(() => this._refreshLocale())

        // Keep right-docked Reader side panels mutually exclusive (AI Assistant <-> PDF OCR)
        document.getElementById('btn-toggle-ai-sidebar')?.addEventListener('click', () => {
            if (this.ocrOpen) this.app.pdfTools?.closePdfOcrModal?.()
        }, true)

        // Ensure "Restore Defaults" inside Settings -> Reader Toolbar also clears custom desktop order
        document.getElementById('btn-reset-reader-toolbar')?.addEventListener('click', () => {
            saveToolbarOrder([])
        }, true)

        // Close active reader popovers, OCR sidebar & topbar editor when exiting book
        document.getElementById('btn-back-to-shelf')?.addEventListener('click', () => {
            this.closePopover()
            this.closeToolbarEditor()
            if (this.ocrOpen) this.app.pdfTools?.closePdfOcrModal?.()
        }, true)

        // Intercept "Manage Quick Presets" gear in Reader AI sidebar -> quick popover first
        document.getElementById('btn-ai-manage-presets')?.addEventListener('click', (e) => {
            if (!isDesktopFeatureEligible()) return
            e.preventDefault()
            e.stopImmediatePropagation()
            if (this.activeKind === 'ai-presets') {
                this.closePopover()
            } else {
                this.openAiPresetsPopover(e.currentTarget)
            }
        }, true)

        // Right-click #reader-top-bar -> enter WYSIWYG editing directly on desktop
        document.getElementById('reader-top-bar')?.addEventListener('contextmenu', (e) => {
            if (!isDesktopFeatureEligible() || !this.app?.currentBookId) return
            e.preventDefault()
            if (this.toolbarEditing) this.closeToolbarEditor()
            else this.openToolbarEditor()
        })

        // While editing topbar, clicking any configurable button toggles visibility instead of launching tool
        document.getElementById('reader-top-bar')?.addEventListener('click', (e) => {
            if (!this.toolbarEditing || !isDesktopFeatureEligible()) return
            const btn = e.target.closest?.('.btn-tool[data-dpop-toolbar-key]')
            if (!btn) return
            e.preventDefault()
            e.stopImmediatePropagation()
            const key = btn.dataset.dpopToolbarKey
            if (key) this._toggleToolbarItem(key)
        }, true)
    }

    _installControllerHooks() {
        const app = this.app
        if (!this._hooksInstalled) {
            this._hooksInstalled = true

            // 1. Bookshelf Batch Tags Modal -> Anchored Popover above #batch-actions-bar
            if (app.bookshelf && typeof app.bookshelf.openBatchTagsModal === 'function') {
                const shelf = app.bookshelf
                const origOpenBatch = shelf.openBatchTagsModal.bind(shelf)
                const origCloseBatch = shelf.closeBatchTagsModal.bind(shelf)
                shelf.openBatchTagsModal = () => {
                    if (!isDesktopFeatureEligible()) return origOpenBatch()
                    const refreshMode = this.activeKind === 'batch-tags'
                    if (refreshMode) this.closePopover()
                    origOpenBatch()
                    const modal = shelf.dom?.modalBatchTags || document.getElementById('modal-batch-tags')
                    if (!modal || (!modal.classList.contains('show') && modal.style.display !== 'flex')) return
                    modal.classList.remove('show')
                    modal.style.display = 'none'
                    this.openBatchTagsPopover(shelf)
                }
                shelf.closeBatchTagsModal = () => {
                    if (this.activeKind === 'batch-tags') {
                        this.closePopover()
                        return
                    }
                    origCloseBatch()
                }
            }

            // 2. Reader PDF OCR Modal -> Docked Side-by-Side Right Panel
            if (app.pdfTools && typeof app.pdfTools.handlePdfOcrExtract === 'function') {
                const pdfTools = app.pdfTools
                const origOpenOcr = pdfTools.handlePdfOcrExtract.bind(pdfTools)
                const origCloseOcr = pdfTools.closePdfOcrModal.bind(pdfTools)
                pdfTools.handlePdfOcrExtract = () => {
                    if (!isDesktopFeatureEligible()) return origOpenOcr()
                    if (this.ocrOpen) {
                        this.closePdfOcrSidebar()
                    }
                    if (app.aiSidebar?.isOpen) {
                        app.aiSidebar.closeSidebar?.()
                    }
                    origOpenOcr()
                    const modal = pdfTools.dom?.modalPdfOcr || document.getElementById('modal-pdf-ocr')
                    if (modal) {
                        modal.classList.remove('show')
                        modal.style.display = 'none'
                    }
                    this.openPdfOcrSidebar(pdfTools)
                }
                pdfTools.closePdfOcrModal = () => {
                    this.closePdfOcrSidebar()
                    origCloseOcr()
                }
            }

            // 3. Reader Toolbar customization entry -> WYSIWYG topbar editor when reading
            if (app.appearance && typeof app.appearance.openToolbarCustomizationInSettings === 'function') {
                const appearance = app.appearance
                const origToolbarCust = appearance.openToolbarCustomizationInSettings.bind(appearance)
                const origApplyToolbar = appearance.applyReaderToolbarCustomization.bind(appearance)
                appearance.applyReaderToolbarCustomization = (...args) => {
                    const res = origApplyToolbar(...args)
                    this._applySavedRightToolbarOrder()
                    if (this.toolbarEditing) this._syncToolbarShelfChips()
                    return res
                }
                appearance.openToolbarCustomizationInSettings = () => {
                    if (!isDesktopFeatureEligible()) return origToolbarCust()
                    if (this.app.currentBookId && !this.app.appearance?.desktopSettingsPage?.isOpen) {
                        if (this.toolbarEditing) this.closeToolbarEditor()
                        else this.openToolbarEditor()
                        return
                    }
                    this.app.appearance.openDesktopSettingsPage('toolbar', { fromReader: Boolean(this.app.currentBookId) })
                }
            }

            // 4. WebDAV Sync Modal -> First-Level Settings › Sync & Backup
            if (app.sync && typeof app.sync.openWebdavSyncModal === 'function') {
                const syncCtrl = app.sync
                const origOpenSync = syncCtrl.openWebdavSyncModal.bind(syncCtrl)
                const origCloseSync = syncCtrl.closeWebdavSyncModal.bind(syncCtrl)
                syncCtrl.openWebdavSyncModal = () => {
                    if (!isDesktopFeatureEligible()) return origOpenSync()
                    syncCtrl.renderSyncUI?.()
                    app.appearance?.openDesktopSettingsPage?.('sync', {
                        subTab: 'connection',
                        fromReader: Boolean(app.currentBookId)
                    })
                }
                syncCtrl.closeWebdavSyncModal = () => {
                    const settingsPage = app.appearance?.desktopSettingsPage
                    if (settingsPage?.isOpen && settingsPage.activePage === 'sync') {
                        settingsPage.refreshSyncDashboard?.()
                        return
                    }
                    origCloseSync()
                }
            }

            if (typeof app.closeReader === 'function') {
                const origCloseReader = app.closeReader.bind(app)
                app.closeReader = (...args) => {
                    this.closePopover()
                    this.closeToolbarEditor()
                    if (this.ocrOpen) this.closePdfOcrSidebar()
                    return origCloseReader(...args)
                }
            }

            if (typeof app.openBook === 'function') {
                const origOpenBook = app.openBook.bind(app)
                app.openBook = (...args) => {
                    this.closePopover()
                    this.closeToolbarEditor()
                    if (this.ocrOpen) this.closePdfOcrSidebar()
                    return origOpenBook(...args)
                }
            }

            this._installAiSidebarHooks(app.aiSidebar)
            if (typeof MutationObserver !== 'undefined') {
                const readerView = document.getElementById('reader-view')
                if (readerView && !this._aiSidebarObserver) {
                    this._aiSidebarObserver = new MutationObserver(() => {
                        if (readerView.classList.contains('ai-sidebar-open')) {
                            this._installAiSidebarHooks(this.app?.aiSidebar)
                            if (this.ocrOpen) this.app.pdfTools?.closePdfOcrModal?.()
                        }
                    })
                    this._aiSidebarObserver.observe(readerView, { attributes: true, attributeFilter: ['class'] })
                }
            }
        }
    }

    /* ======================================================================
       Anchored Popover Frame & Viewport Clamping
       ====================================================================== */
    _positionPopover() {
        if (!this.popoverEl) return
        const card = this.popoverEl
        const preferred = card.dataset.preferredPlacement || 'bottom'
        const gap = 10
        const vw = window.innerWidth
        const vh = window.innerHeight
        const rect = this.anchorEl?.isConnected
            ? this.anchorEl.getBoundingClientRect()
            : null

        if (!rect || (rect.width === 0 && rect.height === 0)) {
            card.style.left = `${Math.max(12, Math.round((vw - card.offsetWidth) / 2))}px`
            card.style.top = '58px'
            card.dataset.placement = 'bottom'
            card.style.setProperty('--dpop-arrow-x', '50%')
            return
        }

        const cw = card.offsetWidth || 332
        const ch = card.offsetHeight || 220
        const fitsBelow = rect.bottom + gap + ch <= vh - 12
        const fitsAbove = rect.top - gap - ch >= 12
        let placement = preferred
        if (preferred === 'bottom' && !fitsBelow && fitsAbove) placement = 'top'
        if (preferred === 'top' && !fitsAbove && fitsBelow) placement = 'bottom'

        const top = placement === 'top'
            ? Math.max(12, rect.top - gap - ch)
            : Math.min(vh - ch - 12, rect.bottom + gap)

        const centerX = rect.left + rect.width / 2
        const left = Math.max(12, Math.min(centerX - cw / 2, vw - cw - 12))

        card.dataset.placement = placement
        card.style.left = `${Math.round(left)}px`
        card.style.top = `${Math.round(top)}px`
        card.style.setProperty('--dpop-arrow-x', `${Math.round(centerX - left)}px`)
    }

    _openPopover(kind, anchorEl, { preferred = 'bottom', className = '', build } = {}) {
        this.closePopover()
        this.activeKind = kind
        this.anchorEl = anchorEl

        const card = document.createElement('section')
        card.id = `dpop-${kind}`
        card.className = `dpop-card ${className}`.trim()
        card.dataset.preferredPlacement = preferred
        card.setAttribute('role', 'dialog')
        card.setAttribute('aria-modal', 'false')

        this.popoverEl = card
        build?.(card)
        document.body.appendChild(card)
        this._positionPopover()
        requestAnimationFrame(() => this._positionPopover())
    }

    closePopover() {
        restoreBorrowedNodes(this.borrowedPopover)
        if (this.popoverEl) {
            this.popoverEl.remove()
            this.popoverEl = null
        }
        this.activeKind = null
        this.anchorEl = null
        this._pendingAiReplace = null
    }

    /* ======================================================================
       1. Reader: Chapter Bilingual Translation Anchored Popover
       ====================================================================== */
    openChapterTransPopover() {
        if (!isDesktopFeatureEligible()) return false
        const btn = document.getElementById('btn-chapter-translate')
        const overflowBtn = document.getElementById('btn-reader-toolbar-overflow')
        const anchor = (btn && !btn.classList.contains('ll-toolbar-hidden') && btn.offsetParent !== null)
            ? btn
            : ((overflowBtn && overflowBtn.offsetParent !== null) ? overflowBtn : null)

        const titleEl = document.getElementById('chapter-trans-confirm-title')
        const countEl = document.getElementById('chapter-trans-confirm-count')
        const tokensEl = document.getElementById('chapter-trans-confirm-tokens')
        const configNoteEl = document.getElementById('chapter-trans-config-note')
        const retryCheckbox = document.getElementById('chapter-trans-retry-unavailable')
        const retryLabel = retryCheckbox?.closest('label')
        const restartBtn = document.getElementById('btn-chapter-trans-restart')
        const startBtn = document.getElementById('btn-confirm-chapter-trans-start')
        const cancelBtn = document.getElementById('btn-cancel-chapter-trans')

        this._openPopover('chapter-trans', anchor, {
            preferred: 'bottom',
            className: 'dpop-card--chapter-trans',
            build: (card) => {
                card.innerHTML = `
                    <header class="dpop-header">
                        <div class="dpop-title-wrap">
                            <h2 class="dpop-title">${escapeHTML(t('chapterTrans.modalTitle'))}</h2>
                            <div class="dpop-sub" id="dpop-ct-chap"></div>
                        </div>
                        <button type="button" class="dpop-close" aria-label="${escapeHTML(t('common.close'))}">×</button>
                    </header>
                    <div class="dpop-scale-row" id="dpop-ct-scale"></div>
                    <p class="dpop-summary">${escapeHTML(this._label(
                        '使用已配 AI 接口逐段生成双语对照，正文旁实时显现。',
                        'Translates chapter paragraphs into inline bilingual reading using your configured AI.'
                    ))}</p>
                    <details class="dpop-details">
                        <summary>${escapeHTML(this._label('说明与重译选项', 'Details & retry options'))}</summary>
                        <div class="dpop-details-body" id="dpop-ct-details"></div>
                    </details>
                    <footer class="dpop-footer" id="dpop-ct-footer"></footer>
                `
                card.querySelector('.dpop-close').addEventListener('click', () => {
                    this.app.chapterTranslationManager?.closeConfirmModal?.()
                })

                const chapHost = card.querySelector('#dpop-ct-chap')
                borrowDomNode(this.borrowedPopover, titleEl, chapHost, { label: 'ct' })

                const scaleHost = card.querySelector('#dpop-ct-scale')
                borrowDomNode(this.borrowedPopover, countEl, scaleHost, { label: 'ct' })
                const dot = document.createElement('span')
                dot.textContent = '·'
                scaleHost.appendChild(dot)
                borrowDomNode(this.borrowedPopover, tokensEl, scaleHost, { label: 'ct' })

                const detailsHost = card.querySelector('#dpop-ct-details')
                if (configNoteEl) borrowDomNode(this.borrowedPopover, configNoteEl, detailsHost, { label: 'ct' })
                if (retryLabel) {
                    retryLabel.classList.add('dpop-retry-label')
                    borrowDomNode(this.borrowedPopover, retryLabel, detailsHost, { label: 'ct' })
                }
                const persistNote = document.createElement('p')
                persistNote.textContent = t('chapterTrans.persistenceNote')
                detailsHost.appendChild(persistNote)

                const footerHost = card.querySelector('#dpop-ct-footer')
                if (cancelBtn) borrowDomNode(this.borrowedPopover, cancelBtn, footerHost, { label: 'ct' })
                if (restartBtn) borrowDomNode(this.borrowedPopover, restartBtn, footerHost, { label: 'ct' })
                if (startBtn) borrowDomNode(this.borrowedPopover, startBtn, footerHost, { label: 'ct' })
            }
        })
        return true
    }

    closeChapterTransPopover() {
        if (this.activeKind !== 'chapter-trans') return false
        this.closePopover()
        return true
    }

    /* ======================================================================
       2. Reader AI Sidebar: Quick Prompts Popover Switcher
       ====================================================================== */
    openAiPresetsPopover(anchorEl) {
        if (!isDesktopFeatureEligible()) return
        this._pendingAiReplace = null
        this._openPopover('ai-presets', anchorEl, {
            preferred: 'top',
            className: 'dpop-card--ai-presets',
            build: (card) => {
                card.innerHTML = `
                    <header class="dpop-header">
                        <div class="dpop-title-wrap">
                            <h2 class="dpop-title">${escapeHTML(this._label('快捷指令开关', 'Quick Prompts'))}</h2>
                            <div class="dpop-sub" id="dpop-presets-quota"></div>
                        </div>
                        <button type="button" class="dpop-close" aria-label="${escapeHTML(t('common.close'))}">×</button>
                    </header>
                    <div id="dpop-presets-replace-host"></div>
                    <div class="dpop-preset-list" id="dpop-presets-list"></div>
                    <footer class="dpop-footer dpop-footer-between">
                        <button type="button" class="dpop-link-btn" id="dpop-btn-manage-prompts-full">${escapeHTML(this._label('在设置中编辑提示词 ›', 'Edit in Settings ›'))}</button>
                        <button type="button" class="btn-secondary-action" id="dpop-btn-presets-done">${escapeHTML(t('common.done'))}</button>
                    </footer>
                `
                card.querySelector('.dpop-close').addEventListener('click', () => this.closePopover())
                card.querySelector('#dpop-btn-presets-done').addEventListener('click', () => this.closePopover())
                card.querySelector('#dpop-btn-manage-prompts-full').addEventListener('click', () => {
                    this.closePopover()
                    this.app.appearance?.openDesktopSettingsPage?.('ai', {
                        subTab: 'presets',
                        fromReader: Boolean(this.app.currentBookId)
                    })
                })
                this._renderAiPresetsPopoverBody()
            }
        })
    }

    _renderAiPresetsPopoverBody() {
        const card = this.popoverEl
        if (!card || this.activeKind !== 'ai-presets') return
        const all = getAiPresets()
        const enabled = all.filter(p => p.enabled)

        const quotaEl = card.querySelector('#dpop-presets-quota')
        if (quotaEl) {
            quotaEl.textContent = this._label(
                `侧栏快捷栏已启用 ${enabled.length} / ${MAX_ENABLED_PRESETS}`,
                `${enabled.length} / ${MAX_ENABLED_PRESETS} active in sidebar`
            )
        }

        const replaceHost = card.querySelector('#dpop-presets-replace-host')
        replaceHost.replaceChildren()
        if (this._pendingAiReplace) {
            const note = document.createElement('div')
            note.className = 'dpop-replace-note'
            note.innerHTML = `
                <span>${escapeHTML(this._label(`已满 4 条，点一条替换「${this._pendingAiReplace.name}」`, `Pick a slot below for "${this._pendingAiReplace.name}"`))}</span>
                <button type="button" class="dpop-link-btn">${escapeHTML(t('common.cancel'))}</button>
            `
            note.querySelector('button').addEventListener('click', () => {
                this._pendingAiReplace = null
                this._renderAiPresetsPopoverBody()
            })
            replaceHost.appendChild(note)
        }

        const listEl = card.querySelector('#dpop-presets-list')
        listEl.replaceChildren()
        for (const preset of all) {
            const row = document.createElement('div')
            row.className = 'dpop-preset-item'
            const isCandidate = Boolean(this._pendingAiReplace && preset.enabled)
            row.innerHTML = `
                <div class="dpop-preset-info">
                    <span class="dpop-preset-name">${escapeHTML(preset.name)}</span>
                    <span class="dpop-preset-preview">${escapeHTML(preset.prompt)}</span>
                </div>
                ${isCandidate
                    ? `<button type="button" class="btn-secondary-action dpop-replace-slot-btn">${escapeHTML(this._label('替换', 'Replace'))}</button>`
                    : `<label class="toggle-switch"><input type="checkbox" ${preset.enabled ? 'checked' : ''} /><span class="toggle-slider"></span></label>`
                }
            `
            if (isCandidate) {
                row.querySelector('.dpop-replace-slot-btn')?.addEventListener('click', () => {
                    const target = this._pendingAiReplace
                    replaceEnabledPreset(preset.id, target.id)
                    this._pendingAiReplace = null
                    this.app.aiSidebar?.renderQuickPresets?.()
                    this.app.dialogs?.showToast?.(t('aiSidebar.toastPresetReplaced', { name: target.name }), 'success')
                    this._renderAiPresetsPopoverBody()
                })
            } else {
                const chk = row.querySelector('input[type="checkbox"]')
                chk?.addEventListener('change', () => {
                    if (chk.checked) {
                        const res = setPresetEnabled(preset.id, true)
                        if (!res.success && res.reason === 'MAX_LIMIT_REACHED') {
                            chk.checked = false
                            this._pendingAiReplace = preset
                            this._renderAiPresetsPopoverBody()
                            return
                        }
                    } else {
                        setPresetEnabled(preset.id, false)
                    }
                    this.app.aiSidebar?.renderQuickPresets?.()
                    this._renderAiPresetsPopoverBody()
                })
            }
            listEl.appendChild(row)
        }
        this._positionPopover()
    }

    /* ======================================================================
       3. Bookshelf Multi-Select: Anchored Batch Tag Popover
       ====================================================================== */
    openBatchTagsPopover(shelfCtrl) {
        if (!isDesktopFeatureEligible()) return
        const anchor = document.getElementById('btn-batch-tags')
        const promptEl = document.getElementById('batch-tags-prompt')
        const inputEl = document.getElementById('input-batch-tag')
        const addBtn = document.getElementById('btn-batch-add-tag-action')
        const existingSection = document.getElementById('batch-existing-tags-section')

        this._openPopover('batch-tags', anchor, {
            preferred: 'top',
            className: 'dpop-card--batch-tags',
            build: (card) => {
                card.innerHTML = `
                    <header class="dpop-header">
                        <div class="dpop-title-wrap">
                            <h2 class="dpop-title">${escapeHTML(t('modal.batchTagTitle'))}</h2>
                            <div class="dpop-sub" id="dpop-batch-sub"></div>
                        </div>
                        <button type="button" class="dpop-close" aria-label="${escapeHTML(t('common.close'))}">×</button>
                    </header>
                    <div class="dpop-batch-input-row" id="dpop-batch-input-host"></div>
                    <div class="dpop-batch-tags-wrap" id="dpop-batch-tags-host"></div>
                    <footer class="dpop-footer">
                        <button type="button" class="btn-primary-action" id="dpop-batch-done-btn">${escapeHTML(t('common.done'))}</button>
                    </footer>
                `
                card.querySelector('.dpop-close').addEventListener('click', () => shelfCtrl.closeBatchTagsModal())
                card.querySelector('#dpop-batch-done-btn').addEventListener('click', () => shelfCtrl.closeBatchTagsModal())
                borrowDomNode(this.borrowedPopover, promptEl, card.querySelector('#dpop-batch-sub'), { label: 'bt' })
                const inputHost = card.querySelector('#dpop-batch-input-host')
                borrowDomNode(this.borrowedPopover, inputEl, inputHost, { label: 'bt' })
                borrowDomNode(this.borrowedPopover, addBtn, inputHost, { label: 'bt' })
                borrowDomNode(this.borrowedPopover, existingSection, card.querySelector('#dpop-batch-tags-host'), { label: 'bt' })
            }
        })
        inputEl?.focus()
    }

    /* ======================================================================
       4. Reader Docked Side Panel: PDF OCR Text Extraction
       ====================================================================== */
    _ensureOcrSidebarShell() {
        if (this.ocrSidebarEl) return this.ocrSidebarEl
        const readerView = document.getElementById('reader-view')
        if (!readerView) return null
        const aside = document.createElement('aside')
        aside.id = 'dpop-ocr-sidebar'
        aside.className = 'dpop-ocr-sidebar desktop-only'
        aside.hidden = true
        aside.setAttribute('aria-label', t('modal.ocrTitle'))
        aside.innerHTML = `
            <header class="dpop-ocr-header">
                <div class="dpop-ocr-title-group">
                    <h2 class="dpop-ocr-title">${escapeHTML(this._label('OCR 文本提取', 'PDF Text OCR'))}</h2>
                    <span id="dpop-ocr-badge-host"></span>
                </div>
                <div class="dpop-ocr-header-actions">
                    <button type="button" class="dpop-link-btn" id="dpop-ocr-open-settings">${escapeHTML(this._label('模型设置 ›', 'Models ›'))}</button>
                    <button type="button" class="dpop-close" id="dpop-ocr-close-btn" aria-label="${escapeHTML(t('common.close'))}">×</button>
                </div>
            </header>
            <div class="dpop-ocr-body">
                <div class="dpop-ocr-controls" id="dpop-ocr-controls-host"></div>
                <div class="dpop-ocr-status-line" id="dpop-ocr-status-host"></div>
                <div class="dpop-ocr-result-wrap" id="dpop-ocr-result-host"></div>
                <p class="dpop-ocr-note">${escapeHTML(t('modal.ocrPrivacyNote'))}</p>
            </div>
            <footer class="dpop-ocr-footer">
                <span id="dpop-ocr-count-host"></span>
                <div class="dpop-ocr-footer-btns" id="dpop-ocr-footer-btns"></div>
            </footer>
        `
        aside.querySelector('#dpop-ocr-close-btn').addEventListener('click', () => {
            this.app.pdfTools?.closePdfOcrModal?.()
        })
        aside.querySelector('#dpop-ocr-open-settings').addEventListener('click', () => {
            this.app.appearance?.openDesktopSettingsPage?.('ocr', { fromReader: true })
        })
        readerView.appendChild(aside)
        this.ocrSidebarEl = aside
        return aside
    }

    openPdfOcrSidebar(pdfTools) {
        if (!isDesktopFeatureEligible()) return
        this._installAiSidebarHooks(this.app?.aiSidebar)
        this.closePdfOcrSidebar()
        const aside = this._ensureOcrSidebarShell()
        const readerView = document.getElementById('reader-view')
        if (!aside || !readerView) return

        this.ocrOpen = true
        aside.hidden = false
        readerView.classList.add('dpop-ocr-open')

        const badge = pdfTools.dom?.pdfOcrEngineBadge || document.getElementById('pdf-ocr-engine-badge')
        const pageRange = pdfTools.dom?.pdfOcrPageRange || document.getElementById('pdf-ocr-page-range')
        const modeSel = pdfTools.dom?.pdfOcrMode || document.getElementById('pdf-ocr-mode')
        const dirSel = pdfTools.dom?.pdfOcrDirection || document.getElementById('pdf-ocr-direction')
        const startBtn = pdfTools.dom?.btnStartPdfOcr || document.getElementById('btn-start-pdf-ocr')
        const statusEl = document.getElementById('pdf-ocr-status')
        const resultEl = pdfTools.dom?.pdfOcrResultText || document.getElementById('pdf-ocr-result-text')
        const charCount = pdfTools.dom?.pdfOcrCharCount || document.getElementById('pdf-ocr-char-count')
        const copyBtn = pdfTools.dom?.btnCopyPdfOcr || document.getElementById('btn-copy-pdf-ocr')

        borrowDomNode(this.borrowedOcr, badge, aside.querySelector('#dpop-ocr-badge-host'), { label: 'ocr' })

        const ctrlHost = aside.querySelector('#dpop-ocr-controls-host')
        ctrlHost.replaceChildren()
        const makeRow = (labelKey, inputNode) => {
            if (!inputNode) return
            const row = document.createElement('div')
            row.className = 'dpop-ocr-ctrl-row'
            const lbl = document.createElement('label')
            lbl.dataset.dpopI18n = labelKey
            lbl.textContent = t(labelKey)
            if (inputNode.id) lbl.htmlFor = inputNode.id
            row.append(lbl)
            borrowDomNode(this.borrowedOcr, inputNode, row, { label: 'ocr' })
            ctrlHost.appendChild(row)
        }
        makeRow('modal.ocrPagesLabel', pageRange)
        makeRow('modal.ocrModeLabel', modeSel)
        makeRow('modal.ocrDirectionLabel', dirSel)

        const runRow = document.createElement('div')
        runRow.className = 'dpop-ocr-run-row'
        borrowDomNode(this.borrowedOcr, startBtn, runRow, { label: 'ocr' })
        ctrlHost.appendChild(runRow)

        borrowDomNode(this.borrowedOcr, statusEl, aside.querySelector('#dpop-ocr-status-host'), { label: 'ocr' })
        borrowDomNode(this.borrowedOcr, resultEl, aside.querySelector('#dpop-ocr-result-host'), { label: 'ocr' })
        borrowDomNode(this.borrowedOcr, charCount, aside.querySelector('#dpop-ocr-count-host'), { label: 'ocr' })
        borrowDomNode(this.borrowedOcr, copyBtn, aside.querySelector('#dpop-ocr-footer-btns'), { label: 'ocr' })
    }

    closePdfOcrSidebar() {
        restoreBorrowedNodes(this.borrowedOcr)
        this.ocrOpen = false
        if (this.ocrSidebarEl) {
            this.ocrSidebarEl.hidden = true
        }
        document.getElementById('reader-view')?.classList.remove('dpop-ocr-open')
    }

    /* ======================================================================
       5. Reader Topbar WYSIWYG Customization & Drag Ordering
       ====================================================================== */
    _applySavedRightToolbarOrder() {
        const rightGroup = document.querySelector('#reader-top-bar .reader-top-right')
        if (!rightGroup) return
        const order = loadSavedToolbarOrder()
        READER_TOOLBAR_ITEMS.forEach((item, idx) => {
            for (const id of item.ids) {
                const el = document.getElementById(id)
                if (!el) continue
                el.dataset.dpopToolbarKey = item.key
                if (item.group === 'right') {
                    const pos = order.indexOf(item.key)
                    el.style.order = pos >= 0 ? String(pos) : String(idx + 50)
                }
            }
        })
        const overflowWrap = document.getElementById('reader-toolbar-overflow-wrap')
        if (overflowWrap) overflowWrap.style.order = '999'
    }

    openToolbarEditor() {
        if (!isDesktopFeatureEligible()) return
        const topbar = document.getElementById('reader-top-bar')
        if (!topbar) return
        this.toolbarEditing = true
        topbar.classList.add('dpop-topbar-editing')

        if (!this.toolbarShelfEl) {
            const shelf = document.createElement('div')
            shelf.id = 'dpop-toolbar-shelf'
            shelf.className = 'dpop-toolbar-shelf desktop-only'
            shelf.hidden = true
            shelf.innerHTML = `
                <div class="dpop-toolbar-shelf-top">
                    <span class="dpop-toolbar-shelf-hint">${escapeHTML(this._label(
                        '正在编辑顶栏 · 直接点击按钮或下方标签切换收纳，拖动右侧图标可调整顺序',
                        'Editing toolbar · Click buttons or chips below to show/hide, drag right-side icons to reorder'
                    ))}</span>
                    <div class="dpop-toolbar-shelf-actions">
                        <div class="dpop-toolbar-presets" id="dpop-toolbar-presets"></div>
                        <button type="button" class="dpop-link-btn" id="dpop-toolbar-to-settings">${escapeHTML(this._label('在设置中管理 ›', 'All in Settings ›'))}</button>
                        <button type="button" class="btn-secondary-action" id="dpop-toolbar-reset">${escapeHTML(t('settings.readerToolbarReset'))}</button>
                        <button type="button" class="btn-primary-action" id="dpop-toolbar-done">${escapeHTML(t('common.done'))}</button>
                    </div>
                </div>
                <div class="dpop-toolbar-chips" id="dpop-toolbar-chips"></div>
            `
            shelf.querySelector('#dpop-toolbar-done').addEventListener('click', () => this.closeToolbarEditor())
            shelf.querySelector('#dpop-toolbar-reset').addEventListener('click', async () => {
                saveToolbarOrder([])
                this.app.setSetting('readerToolbarVisibility', { ...getDefaultReaderToolbarVisibility() })
                await this.app.saveSettings()
                this.app.appearance?.applyReaderToolbarCustomization?.()
                this._syncToolbarShelfChips()
            })
            shelf.querySelector('#dpop-toolbar-to-settings').addEventListener('click', () => {
                this.closeToolbarEditor()
                this.app.appearance?.openDesktopSettingsPage?.('toolbar', { fromReader: true })
            })
            document.getElementById('reader-view')?.appendChild(shelf)
            this.toolbarShelfEl = shelf
        }

        // Enable drag reordering directly on #reader-top-bar right-group buttons
        for (const item of READER_TOOLBAR_ITEMS) {
            if (item.group !== 'right') continue
            for (const id of item.ids) {
                const el = document.getElementById(id)
                if (!el) continue
                el.draggable = true
                if (!el.dataset.dpopDragBound) {
                    el.dataset.dpopDragBound = '1'
                    el.addEventListener('dragstart', () => {
                        if (!this.toolbarEditing) return
                        this._dragKey = item.key
                        el.classList.add('is-dragging')
                    })
                    el.addEventListener('dragend', () => {
                        el.classList.remove('is-dragging')
                        this._dragKey = null
                    })
                    el.addEventListener('dragover', (e) => {
                        if (!this.toolbarEditing || !this._dragKey || this._dragKey === item.key) return
                        e.preventDefault()
                    })
                    el.addEventListener('drop', (e) => {
                        if (!this.toolbarEditing || !this._dragKey || this._dragKey === item.key) return
                        e.preventDefault()
                        this._swapToolbarOrder(this._dragKey, item.key)
                    })
                }
            }
        }

        this.toolbarShelfEl.hidden = false
        this._applySavedRightToolbarOrder()
        this._syncToolbarShelfChips()
    }

    closeToolbarEditor() {
        this.toolbarEditing = false
        document.getElementById('reader-top-bar')?.classList.remove('dpop-topbar-editing')
        for (const item of READER_TOOLBAR_ITEMS) {
            for (const id of item.ids) {
                const el = document.getElementById(id)
                if (el) el.draggable = false
            }
        }
        if (this.toolbarShelfEl) this.toolbarShelfEl.hidden = true
    }

    _swapToolbarOrder(fromKey, toKey) {
        const rightKeys = READER_TOOLBAR_ITEMS.filter(i => i.group === 'right').map(i => i.key)
        const saved = loadSavedToolbarOrder().filter(k => rightKeys.includes(k))
        const full = [...saved, ...rightKeys.filter(k => !saved.includes(k))]
        const fromIdx = full.indexOf(fromKey)
        const toIdx = full.indexOf(toKey)
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return
        full.splice(toIdx, 0, full.splice(fromIdx, 1)[0])
        saveToolbarOrder(full)
        this._applySavedRightToolbarOrder()
    }

    async _toggleToolbarItem(key) {
        const vis = normalizeReaderToolbarVisibility(this.app.settings?.readerToolbarVisibility)
        vis[key] = vis[key] === false
        this.app.setSetting('readerToolbarVisibility', vis)
        await this.app.saveSettings()
        this.app.appearance?.applyReaderToolbarCustomization?.()
        this._syncToolbarShelfChips()
    }

    _syncToolbarShelfChips() {
        const shelf = this.toolbarShelfEl
        if (!shelf) return
        const vis = normalizeReaderToolbarVisibility(this.app.settings?.readerToolbarVisibility)

        const presetsHost = shelf.querySelector('#dpop-toolbar-presets')
        if (presetsHost) {
            presetsHost.replaceChildren()
            for (const preset of Object.values(READER_TOOLBAR_PRESETS)) {
                const active = Object.keys(preset.visibility).every(k => Boolean(vis[k] !== false) === Boolean(preset.visibility[k]))
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.className = `reader-toolbar-preset-btn${active ? ' active' : ''}`
                btn.textContent = t(preset.i18nKey) || preset.fallbackLabel
                btn.addEventListener('click', async () => {
                    this.app.setSetting('readerToolbarVisibility', normalizeReaderToolbarVisibility({ ...preset.visibility }))
                    await this.app.saveSettings()
                    this.app.appearance?.applyReaderToolbarCustomization?.()
                    this._syncToolbarShelfChips()
                })
                presetsHost.appendChild(btn)
            }
        }

        const chipsHost = shelf.querySelector('#dpop-toolbar-chips')
        if (!chipsHost) return
        chipsHost.replaceChildren()
        for (const item of READER_TOOLBAR_ITEMS) {
            const pinned = vis[item.key] !== false
            const chip = document.createElement('button')
            chip.type = 'button'
            chip.className = `dpop-toolbar-chip${pinned ? ' is-pinned' : ''}`
            chip.innerHTML = `<span>${pinned ? '✓' : '＋'}</span><span>${escapeHTML(t(item.i18nKey) || item.fallbackLabel)}</span>`
            chip.addEventListener('click', () => this._toggleToolbarItem(item.key))
            chipsHost.appendChild(chip)
        }
    }
}
