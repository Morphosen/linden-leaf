/* Desktop first-level Settings workspace using non-destructive DOM borrowing (mirrors mobile-settings.js). */
import { t, isEnglish, onLocaleChange, getLocale } from './i18n.js'
import { escapeHTML } from './ui-format.js'
import { getSyncStatusSummary } from './sync-config-contract.js'
import { ensureAdvancedSettingsLoaded } from './app-modules.js'
import * as db from './db.js'
import { platformBridge } from './platformBridge.js'
import { updater } from './updater.js'
import { renderAboutColophon } from './about-colophon.js'
import { getAiAuditLog, clearAiAuditLog } from './reading-ai-assistant.js'
import { queryActiveConflicts } from './sync-v3/conflicts.js'
import { describeConflictCandidate, renderFailedBookUploadsSection } from './sync-v3/ui.js'
import {
    isDesktopFeatureEligible,
    borrowDomNode,
    restoreBorrowedNodes
} from './desktop-popovers.js'
import {
    MAX_ENABLED_PRESETS,
    getAiPresets,
    setPresetEnabled,
    replaceEnabledPreset,
    updatePreset,
    createCustomPreset,
    deletePreset,
    resetBuiltinPreset
} from './ai-presets.js'

const NAV_GROUPS = [
    {
        id: 'reading',
        labelZh: '阅读',
        labelEn: 'Reading',
        items: [
            { id: 'reading', zh: '阅读与排版', en: 'Reading & Typography', descZh: '主题纸色、字体排版、出版商样式与 TXT 目录规则。', descEn: 'Paper themes, fonts, typography, publisher styles, and TXT chapter rules.' },
            { id: 'toolbar', zh: '阅读顶栏', en: 'Reader Toolbar', descZh: '控制阅读器顶部栏自动隐藏及按钮的显隐收纳。', descEn: 'Configure auto-hide and which controls stay visible on the reader top bar.' }
        ]
    },
    {
        id: 'assistant',
        labelZh: '助手',
        labelEn: 'Assistant',
        items: [
            { id: 'tts', zh: '语音朗读', en: 'Read Aloud', descZh: '朗读引擎、音色语速与后台连播行为。', descEn: 'Speech engine, voice selection, speed, and continuous playback.' },
            { id: 'ai', zh: 'AI 助手', en: 'AI Assistant', descZh: '管理模型连接、阅读快捷指令与章节翻译参数。', descEn: 'Configure AI models, quick reading prompts, and chapter translation.' },
            { id: 'companion', zh: '浏览器伴读', en: 'Browser Companion', descZh: '把阅读器里的引文直接送进浏览器的 AI 输入框。', descEn: 'Send selected quotes from your book directly into your browser AI tab.' },
            { id: 'ocr', zh: '离线 OCR', en: 'Offline OCR', descZh: '管理扫描版 PDF 的本地识别引擎与离线模型文件。', descEn: 'Manage local recognition engines and offline OCR model files for scanned PDFs.' },
            { id: 'dictionary', zh: '词典与查词', en: 'Dictionary & Search', descZh: '离线词典开关、自定义词库与划词外部搜索引擎。', descEn: 'Offline dictionary, custom lexicons, and external web search engines.' }
        ]
    },
    {
        id: 'system',
        labelZh: '数据与通用',
        labelEn: 'Data & System',
        items: [
            { id: 'sync', zh: '云同步与备份', en: 'Sync & Backup', descZh: '配置 WebDAV / 云盘多端同步、本地备份与数据重置。', descEn: 'Configure WebDAV cloud sync, local reading backups, and data reset.' },
            { id: 'storage', zh: '存储与交互', en: 'Storage & Interaction', descZh: 'PDF 渲染内存、翻页交互与批注笔触偏好。', descEn: 'PDF decoding cache, reading gestures, and annotation stroke preferences.' },
            { id: 'general', zh: '界面与个人', en: 'General & Profile', descZh: '界面语言、读者署名与阅读目标量化开关。', descEn: 'Interface language, reader signature, and optional reading goals.' },
            { id: 'about', zh: '关于', en: 'About', descZh: '当前版本信息、离线能力与更新日志。', descEn: 'Version details, offline capabilities, and release notes.' }
        ]
    }
]

const PAGE_SECTIONS = {
    reading: [
        'book-override-section',
        'reading-presets-section',
        'pdf-paper-settings-section',
        'pdf-crop-settings-section',
        'theme-settings-section',
        'font-settings-section',
        'typography-settings-section',
        'publisher-styles-settings-section',
        'adv-group-typography',
        'adv-group-fonts',
        'adv-group-palette',
        'adv-group-txt-rules'
    ],
    toolbar: ['reader-toolbar-settings-section'],
    tts: ['adv-group-tts'],
    ocr: ['adv-group-ocr'],
    dictionary: ['dict-settings-section', 'adv-group-dictionary', 'search-settings-section'],
    sync: ['sync-settings-section', 'data-backup-settings-section', 'adv-group-backup', 'mobile-backup-hint', 'mobile-advanced-reset'],
    storage: ['pdf-store-settings-section', 'adv-group-interaction', 'adv-group-strokes'],
    general: ['language-settings-section', 'user-profile-settings-section', 'goals-settings-section'],
    about: ['about-settings-section']
}

const ADVANCED_PAGES = new Set(['reading', 'tts', 'ai', 'ocr', 'dictionary', 'sync', 'storage'])

const PAGE_META_MAP = new Map()
for (const group of NAV_GROUPS) {
    for (const item of group.items) PAGE_META_MAP.set(item.id, item)
}

const ICONS = {
    back: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg>',
    reading: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/></svg>',
    toolbar: '<svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="9" y1="9" x2="9" y2="20"/></svg>',
    tts: '<svg class="icon icon-sm" viewBox="0 0 24 24"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
    ai: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>',
    companion: '<svg class="icon icon-sm" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>',
    ocr: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M4 7V4h3"/><path d="M20 7V4h-3"/><path d="M4 17v3h3"/><path d="M20 17v3h-3"/><line x1="7" y1="12" x2="17" y2="12"/></svg>',
    dictionary: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    sync: '<svg class="icon icon-sm" viewBox="0 0 24 24"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/></svg>',
    storage: '<svg class="icon icon-sm" viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/><path d="M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>',
    general: '<svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="3" y1="12" x2="21" y2="12"/><path d="M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18Z"/></svg>',
    about: '<svg class="icon icon-sm" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
    copy: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    trash: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
    reset: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>'
}

export function isDesktopSettingsEligible() {
    return isDesktopFeatureEligible()
}

export class DesktopSettingsPage {
    constructor(app) {
        this.app = app
        this.isOpen = false
        this.fromReader = false
        this.activePage = 'reading'
        this.aiSubTab = 'connection'   // 'connection' | 'presets' | 'advanced' | 'audit'
        this.syncSubTab = 'connection' // 'connection' | 'conflicts' | 'backup'
        this.presetsFilter = 'all'     // 'all' | 'enabled'
        this.presetsComposerOpen = false
        this._pendingReplacePreset = null
        this._companionHasOnReady = false
        this.borrowed = []
        this.root = null
        this.navHost = null
        this.mainHost = null
        this._openSeq = 0
        this._boundGlobal = false
        this._unsubLocale = null
        this._viewportObserver = null
    }

    _label(zh, en) {
        return isEnglish() ? en : zh
    }

    _ensureShell() {
        if (this.root) return
        const root = document.createElement('section')
        root.id = 'desktop-settings-workspace'
        root.className = 'dset-workspace'
        root.setAttribute('role', 'dialog')
        root.setAttribute('aria-modal', 'true')
        root.setAttribute('aria-label', this._label('偏好设置', 'Settings'))
        root.hidden = true
        root.innerHTML = `
            <aside class="dset-sidebar" aria-label="Settings Navigation">
                <div class="dset-sidebar-top">
                    <button type="button" class="dset-back-btn" id="btn-dset-back">
                        ${ICONS.back}
                        <span id="dset-back-label"></span>
                    </button>
                </div>
                <nav class="dset-nav" id="dset-nav-list"></nav>
            </aside>
            <main class="dset-main" id="dset-main-scroll">
                <div class="dset-main-inner" id="dset-main-inner"></div>
            </main>
        `
        const appContainer = document.getElementById('app-container') || document.body
        appContainer.appendChild(root)
        this.root = root
        this.navHost = root.querySelector('#dset-nav-list')
        this.mainHost = root.querySelector('#dset-main-inner')
        this.scrollHost = root.querySelector('#dset-main-scroll')
        this.backLabelEl = root.querySelector('#dset-back-label')

        this.backButton = root.querySelector('#btn-dset-back')
        this.backButton.addEventListener('click', () => this._dismiss())

        if (!this._boundGlobal) {
            this._boundGlobal = true
            this._onKeyDown = (e) => {
                if (!this.isOpen || this.root.hidden || e.defaultPrevented) return
                if (document.querySelector?.('dialog[open]')) return
                const visibleModal = [...document.querySelectorAll('.global-modal-backdrop')]
                    .some(el => el.classList.contains('show') || el.style.display === 'flex')
                if (visibleModal) return
                if (e.key === 'Tab') {
                    const items = [...root.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex="0"]')]
                        .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length)
                    const at = items.indexOf(document.activeElement)
                    if (items.length && (at === -1 || (e.shiftKey ? at === 0 : at === items.length - 1))) {
                        e.preventDefault()
                        const target = e.shiftKey ? items.at(-1) : items[0]
                        target.focus()
                    }
                    return
                }
                if (e.key !== 'Escape') return
                e.preventDefault()
                e.stopPropagation()
                if (this._pendingReplacePreset) {
                    this._pendingReplacePreset = null
                    this._renderAiPresetsView()
                    return
                }
                const focusedCancel = document.activeElement
                    ?.closest?.('.dset-recovery-confirm, .dset-inline-confirm')
                    ?.querySelector?.('.dset-recovery-cancel, .dset-inline-cancel')
                if (focusedCancel) {
                    focusedCancel.click()
                    return
                }
                const activeRecoveryCancel = root.querySelector('.dset-recovery-confirm .dset-recovery-cancel, .dset-inline-confirm .dset-inline-cancel')
                if (activeRecoveryCancel) {
                    activeRecoveryCancel.click()
                    return
                }
                this._dismiss()
            }
            window.addEventListener('keydown', this._onKeyDown, true)
            this._unsubLocale = onLocaleChange?.(() => {
                if (this.isOpen) this._refreshLocaleInPlace()
            })
            this._syncViewportEligibility = () => {
                if (this.isOpen && !isDesktopSettingsEligible()) {
                    this.close({ restoreFocus: false })
                }
            }
            window.addEventListener('resize', this._syncViewportEligibility)
            if (typeof MutationObserver !== 'undefined') {
                this._viewportObserver = new MutationObserver(this._syncViewportEligibility)
                this._viewportObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
            }

            // Route "View Audit Log" inside AI Translation & Limits straight to inline Request Audit tab
            document.getElementById('btn-open-audit-from-settings')?.addEventListener('click', (e) => {
                if (!this.isOpen) return
                e.preventDefault()
                e.stopImmediatePropagation()
                this.aiSubTab = 'audit'
                this.activePage = 'ai'
                this.render()
            }, true)

            // When user clicks "Check Updates" from inside Settings -> About, render release notes inline too
            document.getElementById('btn-check-updates')?.addEventListener('click', async (e) => {
                if (!this.isOpen || this.activePage !== 'about') return
                e.preventDefault()
                e.stopImmediatePropagation()
                const btn = e.currentTarget
                const labelEl = document.getElementById('btn-check-updates-text')
                btn.disabled = true
                if (labelEl) labelEl.textContent = t('updater.checking')
                try {
                    const res = await updater.checkForUpdates()
                    if (res.success && !res.hasUpdate) {
                        this.app?.dialogs?.showToast?.(t('updater.upToDate', { version: res.currentVersion }), 'success')
                    } else if (!res.success) {
                        this.app?.dialogs?.showToast?.(res.error || t('updater.checkFailed'), 'warning')
                    }
                    if (this.isOpen && this.activePage === 'about') {
                        this._renderAboutReleaseSection()
                    }
                } catch (err) {
                    this.app?.dialogs?.showToast?.(t('updater.checkError', { message: err?.message || err }), 'warning')
                } finally {
                    btn.disabled = false
                    if (labelEl) labelEl.textContent = t('settings.checkUpdatesBtn')
                }
            }, true)
        }
    }

    _borrow(node, host, { forceDisplay } = {}) {
        return borrowDomNode(this.borrowed, node, host, { forceDisplay, label: 'dset' })
    }

    restoreBorrowed() {
        restoreBorrowedNodes(this.borrowed)
    }

    async open(pageId = 'reading', options = {}) {
        if (!isDesktopSettingsEligible()) return false
        this._ensureShell()

        const seq = ++this._openSeq
        const targetPage = PAGE_META_MAP.has(pageId) ? pageId : 'reading'
        const fromReader = options.fromReader !== undefined
            ? Boolean(options.fromReader)
            : Boolean(this.app?.currentBookId)

        if (!this.isOpen) {
            this.fromReader = fromReader
            this.previousFocus = document.activeElement
            if (this.app?.annotations?.activeDrawer) {
                this.app.annotations.closeDrawer()
            }
            this.inertRegions = [...document.querySelectorAll('#bookshelf-view, #reader-view, #sidebar-drawer')]
                .filter(region => !region.inert)
            for (const region of this.inertRegions) region.inert = true
        } else if (options.fromReader !== undefined) {
            this.fromReader = fromReader
        }

        if (targetPage === 'ai' && options.subTab) {
            this.aiSubTab = options.subTab
        } else if (targetPage === 'sync' && options.subTab) {
            this.syncSubTab = options.subTab
        }
        this._companionHasOnReady = Boolean(options.hasOnReady)
        this.activePage = targetPage
        this._pendingReplacePreset = null
        this.presetsComposerOpen = false

        this.isOpen = true
        this.root.hidden = false
        this.root.inert = false
        if (!this.root.contains(document.activeElement)) this.backButton.focus({ preventScroll: true })
        this.root.classList.toggle('is-reader-overlay', this.fromReader)
        document.body.classList.add('desktop-settings-open')
        document.body.classList.toggle('desktop-settings-from-reader', this.fromReader)

        if (ADVANCED_PAGES.has(targetPage)) {
            await ensureAdvancedSettingsLoaded(this.app).catch(() => null)
            if (seq !== this._openSeq || !this.isOpen) return true
        }

        await this.render()
        return true
    }

    async switchPage(pageId, options = {}) {
        if (!PAGE_META_MAP.has(pageId)) return
        const seq = ++this._openSeq
        this.activePage = pageId
        if (pageId === 'ai' && options.subTab) {
            this.aiSubTab = options.subTab
        } else if (pageId === 'sync' && options.subTab) {
            this.syncSubTab = options.subTab
        }
        this._pendingReplacePreset = null
        this.presetsComposerOpen = false
        if (pageId !== 'companion') this._companionHasOnReady = false

        if (ADVANCED_PAGES.has(pageId)) {
            await ensureAdvancedSettingsLoaded(this.app).catch(() => null)
            if (seq !== this._openSeq || !this.isOpen) return
        }
        await this.render()
    }

    async _dismiss() {
        if (!this.isOpen || this.root.hidden) return
        const seq = ++this._openSeq
        this.root.inert = true
        this.root.hidden = true
        const fade = this.root.getAnimations().find(animation => animation.transitionProperty === 'opacity')
        if (fade) await fade.finished.catch(() => {})
        if (seq === this._openSeq) this.close()
    }

    close({ restoreFocus = true } = {}) {
        if (!this.isOpen) return
        this._openSeq++
        this.restoreBorrowed()
        this.isOpen = false
        this._pendingReplacePreset = null
        this._companionHasOnReady = false
        if (this.app?.appearance) {
            this.app.appearance.companionWizardShown = false
            this.app.appearance.companionWizardOnReady = null
        }
        if (this.mainHost) this.mainHost.replaceChildren()
        if (this.root) {
            this.root.inert = true
            this.root.hidden = true
            this.root.classList.remove('is-reader-overlay')
        }
        document.body.classList.remove('desktop-settings-open', 'desktop-settings-from-reader')
        for (const region of this.inertRegions || []) region.inert = false
        this.inertRegions = []
        if (restoreFocus) {
            const fallback = document.getElementById(this.fromReader ? 'btn-toggle-settings' : 'btn-sidebar-settings')
            const target = this.previousFocus?.getClientRects().length ? this.previousFocus : fallback
            target?.focus({ preventScroll: true })
        }
        this.previousFocus = null
        this.app?.aiSidebar?.renderQuickPresets?.()
    }

    _renderSidebar() {
        if (!this.navHost) return
        if (this.backLabelEl) {
            this.backLabelEl.textContent = this.fromReader
                ? this._label('返回阅读', 'Back to Book')
                : this._label('返回书库', 'Back to Library')
        }

        const enabledPresetCount = getAiPresets().filter(p => p.enabled).length
        const companionConnected = Boolean(
            document.getElementById('companion-bridge-status-badge')?.classList.contains('is-ok')
            || document.getElementById('wizard-bridge-status-text')?.classList.contains('is-ok')
        )

        const focusedPage = this.navHost.contains(document.activeElement) ? document.activeElement.dataset.settingsPage : null
        this.navHost.replaceChildren()
        for (const group of NAV_GROUPS) {
            const groupEl = document.createElement('div')
            groupEl.className = 'dset-nav-group'
            const titleEl = document.createElement('div')
            titleEl.className = 'dset-nav-group-title'
            titleEl.textContent = this._label(group.labelZh, group.labelEn)
            groupEl.appendChild(titleEl)

            for (const item of group.items) {
                const btn = document.createElement('button')
                btn.type = 'button'
                btn.className = `dset-nav-item${this.activePage === item.id ? ' active' : ''}`
                btn.dataset.settingsPage = item.id
                let badgeHtml = ''
                if (item.id === 'ai') {
                    badgeHtml = `<span class="dset-nav-badge">${enabledPresetCount}</span>`
                } else if (item.id === 'companion') {
                    badgeHtml = `<span class="dset-nav-dot${companionConnected ? ' is-connected' : ''}" aria-hidden="true"></span>`
                }
                btn.innerHTML = `${ICONS[item.id] || ''}<span>${escapeHTML(this._label(item.zh, item.en))}</span>${badgeHtml}`
                btn.addEventListener('click', () => this.switchPage(item.id))
                groupEl.appendChild(btn)
            }
            this.navHost.appendChild(groupEl)
        }
        if (focusedPage) this.navHost.querySelector(`[data-settings-page="${focusedPage}"]`)?.focus({ preventScroll: true })
    }

    _refreshLocaleInPlace() {
        if (!this.isOpen || this.root?.hidden || !this.mainHost) return
        const meta = PAGE_META_MAP.get(this.activePage) || PAGE_META_MAP.get('reading')
        if (meta.id === 'ai' || meta.id === 'companion' || meta.id === 'sync') {
            this.render()
            return
        }
        this._renderSidebar()
        const h1 = this.mainHost.querySelector('.dset-page-title')
        const desc = this.mainHost.querySelector('.dset-page-desc')
        if (h1) h1.textContent = this._label(meta.zh, meta.en)
        if (desc) desc.textContent = this._label(meta.descZh, meta.descEn)
        if (meta.id === 'toolbar') {
            this.app?.appearance?.renderReaderToolbarSettingsUI?.()
        } else if (meta.id === 'storage') {
            this._renderStorageDashboard()
        } else if (meta.id === 'about') {
            this._renderAboutReleaseSection()
        }
    }

    async render() {
        if (!this.isOpen || this.root.hidden || !this.mainHost) return
        if (!isDesktopSettingsEligible()) {
            this.close({ restoreFocus: false })
            return
        }
        const focusedControl = this.mainHost.contains(document.activeElement) ? document.activeElement : null
        this.restoreBorrowed()
        this.mainHost.replaceChildren()
        this._renderSidebar()

        const meta = PAGE_META_MAP.get(this.activePage) || PAGE_META_MAP.get('reading')
        this.mainHost.dataset.activePage = meta.id

        // Sync underlying control states before borrowing live sections
        this.app?.annotations?.updateSettingsPanelAvailability?.()
        this.app?.appearance?.updateSettingsUI?.()
        this.app?.advancedSettings?.renderUIState?.()

        if (meta.id === 'ai') {
            this._renderAiPage(meta)
        } else if (meta.id === 'companion') {
            this._renderCompanionPage(meta)
        } else if (meta.id === 'sync') {
            this._renderSyncPage(meta)
        } else {
            this._renderStandardPage(meta)
        }
        if (this.mainHost.contains(focusedControl)) focusedControl.focus({ preventScroll: true })

        if (meta.id === 'toolbar') {
            this.app?.appearance?.renderReaderToolbarSettingsUI?.()
        } else if (meta.id === 'ocr') {
            await this.app?.advancedSettings?.updateOcrModelsStatus?.()
            if (this.isOpen && this.activePage === 'ocr') this._enhanceOcrModelDetails()
        } else if (meta.id === 'dictionary') {
            this.app?.advancedSettings?.updateDictResourceStatus?.()
        } else if (meta.id === 'storage') {
            this._renderStorageDashboard()
        } else if (meta.id === 'about') {
            this._renderAboutReleaseSection()
        }

        if (this.scrollHost) this.scrollHost.scrollTop = 0
    }

    _buildPageHeader(meta, { statusText = '', statusOk = false, actionEl = null, hasSubtabs = false } = {}) {
        const header = document.createElement('header')
        header.className = `dset-page-header${hasSubtabs ? ' has-subtabs' : ''}`

        const topRow = document.createElement('div')
        topRow.className = 'dset-page-title-row'

        const titleWrap = document.createElement('div')
        titleWrap.className = 'dset-page-title-wrap'

        const h1 = document.createElement('h1')
        h1.className = 'dset-page-title'
        h1.textContent = this._label(meta.zh, meta.en)
        titleWrap.appendChild(h1)

        if (statusText) {
            const statusSpan = document.createElement('span')
            statusSpan.className = `dset-page-status${statusOk ? ' is-ok' : ''}`
            statusSpan.id = 'dset-page-status-badge'
            statusSpan.textContent = statusText
            titleWrap.appendChild(statusSpan)
        }

        topRow.appendChild(titleWrap)
        if (actionEl) {
            const actionWrap = document.createElement('div')
            actionWrap.className = 'dset-page-header-action'
            actionWrap.appendChild(actionEl)
            topRow.appendChild(actionWrap)
        }

        const desc = document.createElement('p')
        desc.className = 'dset-page-desc'
        desc.textContent = this._label(meta.descZh, meta.descEn)

        header.append(topRow, desc)
        return header
    }

    _renderStandardPage(meta) {
        this.mainHost.appendChild(this._buildPageHeader(meta))
        const body = document.createElement('div')
        body.className = `dset-page-body dset-page-${meta.id}`

        const ids = PAGE_SECTIONS[meta.id] || []
        for (const id of ids) {
            const node = document.getElementById(id)
            if (!node) continue
            if (id === 'book-override-section' && !this.app?.currentBookId) continue
            this._borrow(node, body)
        }

        if (meta.id === 'reading') {
            const btnTestTxt = document.getElementById('btn-test-txt-rules')
            const btnApplyTxt = document.getElementById('btn-apply-txt-rules')
            const noBook = !this.app?.currentBookId
            if (btnTestTxt) btnTestTxt.disabled = noBook
            if (btnApplyTxt) btnApplyTxt.disabled = noBook
        }

        this.mainHost.appendChild(body)
    }

    _buildSubtabsBar(tabs, activeId, datasetKey, onPick) {
        const tabBar = document.createElement('div')
        tabBar.className = 'dset-subtabs-bar'
        tabBar.setAttribute('role', 'tablist')
        for (const tab of tabs) {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = `dset-subtab-btn${activeId === tab.id ? ' active' : ''}`
            btn.dataset[datasetKey] = tab.id
            btn.setAttribute('role', 'tab')
            btn.setAttribute('aria-selected', String(activeId === tab.id))
            btn.textContent = this._label(tab.zh, tab.en)
            btn.addEventListener('click', () => {
                if (activeId !== tab.id) onPick(tab.id)
            })
            tabBar.appendChild(btn)
        }
        return tabBar
    }

    _renderAiPage(meta) {
        const enabledCount = getAiPresets().filter(p => p.enabled).length
        const statusText = this.aiSubTab === 'presets'
            ? this._label(`已启用 ${enabledCount} / ${MAX_ENABLED_PRESETS}`, `${enabledCount} / ${MAX_ENABLED_PRESETS} enabled`)
            : ''
        this.mainHost.appendChild(this._buildPageHeader(meta, { statusText, hasSubtabs: true }))

        const tabs = [
            { id: 'connection', zh: '模型与连接', en: 'Models & Mode' },
            { id: 'presets', zh: '快捷指令', en: 'Quick Prompts' },
            { id: 'advanced', zh: '翻译与参数', en: 'Translation & Limits' },
            { id: 'audit', zh: '请求审计', en: 'Usage & Audit' }
        ]
        this.mainHost.appendChild(this._buildSubtabsBar(tabs, this.aiSubTab, 'aiSubtab', (nextTab) => {
            this.aiSubTab = nextTab
            this._pendingReplacePreset = null
            this.presetsComposerOpen = false
            this.render()
        }))

        const body = document.createElement('div')
        body.className = `dset-page-body dset-page-ai dset-ai-tab-${this.aiSubTab}`
        this.mainHost.appendChild(body)

        if (this.aiSubTab === 'connection') {
            const aiSection = document.getElementById('ai-settings-section')
            if (aiSection) this._borrow(aiSection, body)
        } else if (this.aiSubTab === 'advanced') {
            const advAi = document.getElementById('adv-group-ai')
            const advTrans = document.getElementById('adv-group-translation')
            if (advAi) this._borrow(advAi, body)
            if (advTrans) this._borrow(advTrans, body)
        } else if (this.aiSubTab === 'audit') {
            this._renderAiAuditView(body)
        } else {
            this._presetsHost = body
            this._renderAiPresetsView()
        }
    }

    _renderAiPresetsView() {
        const host = this._presetsHost
        if (!host) return
        host.replaceChildren()

        const all = getAiPresets()
        const enabledList = all.filter(p => p.enabled)
        const enabledOrderMap = new Map(enabledList.map((p, idx) => [p.id, idx + 1]))
        const statusBadge = document.getElementById('dset-page-status-badge')
        if (statusBadge) {
            statusBadge.textContent = this._label(
                `已启用 ${enabledList.length} / ${MAX_ENABLED_PRESETS}`,
                `${enabledList.length} / ${MAX_ENABLED_PRESETS} enabled`
            )
        }
        this._renderSidebar()

        // Single utility row matching Notes page
        const toolbar = document.createElement('div')
        toolbar.className = 'dset-presets-toolbar'

        const filterGroup = document.createElement('div')
        filterGroup.className = 'dset-segmented dset-segmented--compact'
        for (const opt of [
            { id: 'all', zh: `全部 (${all.length})`, en: `All (${all.length})` },
            { id: 'enabled', zh: `已启用 (${enabledList.length})`, en: `Enabled (${enabledList.length})` }
        ]) {
            const b = document.createElement('button')
            b.type = 'button'
            b.className = `dset-seg-btn${this.presetsFilter === opt.id ? ' active' : ''}`
            b.textContent = this._label(opt.zh, opt.en)
            b.addEventListener('click', () => {
                this.presetsFilter = opt.id
                this._renderAiPresetsView()
            })
            filterGroup.appendChild(b)
        }

        const addBtn = document.createElement('button')
        addBtn.type = 'button'
        addBtn.className = 'dset-inline-add-btn'
        addBtn.textContent = this.presetsComposerOpen
            ? this._label('收起新建', 'Close')
            : this._label('+ 新建指令', '+ New Prompt')
        addBtn.addEventListener('click', () => {
            this.presetsComposerOpen = !this.presetsComposerOpen
            this._renderAiPresetsView()
            if (this.presetsComposerOpen) {
                host.querySelector('.dset-composer-name')?.focus()
            }
        })

        toolbar.append(filterGroup, addBtn)
        host.appendChild(toolbar)

        // In-place 5th-preset replacement banner (replaces nested #modal-ai-replace-preset popup!)
        if (this._pendingReplacePreset) {
            const target = this._pendingReplacePreset
            const banner = document.createElement('div')
            banner.className = 'dset-replace-banner'
            banner.setAttribute('role', 'status')
            banner.innerHTML = `
                <span class="dset-replace-banner-text">${escapeHTML(this._label(
                    `已满 ${MAX_ENABLED_PRESETS} 条，点下方任意一条已启用指令来替换为「${target.name}」`,
                    `All ${MAX_ENABLED_PRESETS} slots are active — pick an enabled prompt below to replace with "${target.name}"`
                ))}</span>
                <button type="button" class="dset-ghost-btn">${escapeHTML(t('common.cancel'))}</button>
            `
            banner.querySelector('button').addEventListener('click', () => {
                this._pendingReplacePreset = null
                this._renderAiPresetsView()
            })
            host.appendChild(banner)
        }

        // Inline collapsible new-preset composer (no modal)
        if (this.presetsComposerOpen) {
            const maxNameLen = isEnglish() ? 24 : 12
            const form = document.createElement('form')
            form.className = 'dset-preset-composer'
            form.innerHTML = `
                <div class="dset-preset-composer-left">
                    <input type="text" class="dset-composer-name" maxlength="${maxNameLen}" placeholder="${escapeHTML(t('modal.presetMgrNamePlaceholder'))}" />
                </div>
                <div class="dset-preset-composer-right">
                    <textarea class="dset-composer-prompt" rows="2" placeholder="${escapeHTML(t('modal.presetMgrPromptPlaceholder'))}"></textarea>
                    <div class="dset-preset-composer-actions">
                        <button type="button" class="dset-ghost-btn dset-composer-cancel">${escapeHTML(t('common.cancel'))}</button>
                        <button type="submit" class="btn-primary-action dset-composer-submit">${escapeHTML(t('modal.presetMgrAddBtn'))}</button>
                    </div>
                </div>
            `
            form.querySelector('.dset-composer-cancel').addEventListener('click', () => {
                this.presetsComposerOpen = false
                this._renderAiPresetsView()
            })
            form.addEventListener('submit', (e) => {
                e.preventDefault()
                const name = form.querySelector('.dset-composer-name').value.trim()
                const prompt = form.querySelector('.dset-composer-prompt').value.trim()
                const res = createCustomPreset({ name, prompt })
                if (res.success) {
                    this.presetsComposerOpen = false
                    this.app?.dialogs?.showToast?.(res.message, 'success')
                    this.app?.aiSidebar?.renderQuickPresets?.()
                    this._renderAiPresetsView()
                } else {
                    this.app?.dialogs?.showToast?.(res.message || t('aiSidebar.toastCreatePresetFailed'), 'warning')
                }
            })
            host.appendChild(form)
        }

        // Template A Two-Column Editorial List (exact visual grammar of "划线与笔记")
        const list = document.createElement('div')
        list.className = 'dset-preset-list'
        const items = this.presetsFilter === 'enabled' ? enabledList : all
        const maxNameLen = isEnglish() ? 24 : 12

        for (const preset of items) {
            const slotNum = enabledOrderMap.get(preset.id)
            const isReplaceCandidate = Boolean(this._pendingReplacePreset && preset.enabled)
            const row = document.createElement('article')
            row.className = `dset-preset-row${preset.enabled ? ' is-enabled' : ''}${isReplaceCandidate ? ' is-replace-candidate' : ''}`

            const statusCopy = preset.enabled
                ? this._label(`已启用 · 第 ${slotNum} 位`, `Active · Slot ${slotNum}`)
                : this._label('未启用', 'Inactive')

            row.innerHTML = `
                <div class="dset-preset-meta">
                    <input type="text" class="dset-preset-name-input" value="${escapeHTML(preset.name)}" maxlength="${maxNameLen}" aria-label="${escapeHTML(preset.name)}" />
                    <div class="dset-preset-status-line">
                        <span class="dset-preset-status-text">${escapeHTML(statusCopy)}</span>
                        ${preset.builtIn ? `<span class="dset-preset-builtin">${escapeHTML(t('aiSidebar.builtInBadge'))}</span>` : ''}
                    </div>
                </div>
                <div class="dset-preset-body">
                    <textarea class="dset-preset-prompt-input" rows="2" aria-label="${escapeHTML(preset.name)} prompt">${escapeHTML(preset.prompt)}</textarea>
                    <div class="dset-preset-actions">
                        ${isReplaceCandidate
                            ? `<button type="button" class="dset-replace-pick-btn">${escapeHTML(this._label('替换此条', 'Replace'))}</button>`
                            : `
                                <button type="button" class="dset-icon-btn dset-btn-copy" title="${escapeHTML(this._label('复制指令', 'Copy prompt'))}">${ICONS.copy}</button>
                                ${preset.builtIn
                                    ? `<button type="button" class="dset-icon-btn dset-btn-reset" title="${escapeHTML(t('aiSidebar.restoreDefaultBtn'))}">${ICONS.reset}</button>`
                                    : `<button type="button" class="dset-icon-btn dset-icon-btn--danger dset-btn-delete" title="${escapeHTML(t('common.delete'))}">${ICONS.trash}</button>`
                                }
                                <label class="toggle-switch dset-preset-toggle" title="${escapeHTML(t('aiSidebar.toggleEnableTitle'))}">
                                    <input type="checkbox" class="dset-chk-preset-enable" ${preset.enabled ? 'checked' : ''} />
                                    <span class="toggle-slider"></span>
                                </label>
                            `
                        }
                    </div>
                </div>
            `

            const nameInput = row.querySelector('.dset-preset-name-input')
            nameInput?.addEventListener('change', () => {
                const next = nameInput.value.trim()
                if (next) {
                    updatePreset(preset.id, { name: next })
                    this.app?.aiSidebar?.renderQuickPresets?.()
                } else {
                    nameInput.value = preset.name
                }
            })

            const promptInput = row.querySelector('.dset-preset-prompt-input')
            const autoGrow = () => {
                if (!promptInput) return
                promptInput.style.height = 'auto'
                promptInput.style.height = `${Math.max(44, promptInput.scrollHeight)}px`
            }
            promptInput?.addEventListener('input', autoGrow)
            promptInput?.addEventListener('change', () => {
                const next = promptInput.value.trim()
                if (next) {
                    updatePreset(preset.id, { prompt: next })
                    this.app?.aiSidebar?.renderQuickPresets?.()
                } else {
                    promptInput.value = preset.prompt
                }
            })

            if (isReplaceCandidate) {
                const doReplace = () => {
                    const target = this._pendingReplacePreset
                    replaceEnabledPreset(preset.id, target.id)
                    this._pendingReplacePreset = null
                    this.app?.aiSidebar?.renderQuickPresets?.()
                    this.app?.dialogs?.showToast?.(t('aiSidebar.toastPresetReplaced', { name: target.name }), 'success')
                    this._renderAiPresetsView()
                }
                row.querySelector('.dset-replace-pick-btn')?.addEventListener('click', (e) => {
                    e.stopPropagation()
                    doReplace()
                })
                row.addEventListener('click', (e) => {
                    if (e.target.closest('input, textarea')) return
                    doReplace()
                })
            } else {
                const chk = row.querySelector('.dset-chk-preset-enable')
                chk?.addEventListener('change', () => {
                    if (chk.checked) {
                        const res = setPresetEnabled(preset.id, true)
                        if (!res.success && res.reason === 'MAX_LIMIT_REACHED') {
                            chk.checked = false
                            this._pendingReplacePreset = preset
                            this.presetsFilter = 'all'
                            this._renderAiPresetsView()
                        } else {
                            this.app?.aiSidebar?.renderQuickPresets?.()
                            this._renderAiPresetsView()
                        }
                    } else {
                        setPresetEnabled(preset.id, false)
                        this.app?.aiSidebar?.renderQuickPresets?.()
                        this._renderAiPresetsView()
                    }
                })

                row.querySelector('.dset-btn-copy')?.addEventListener('click', async () => {
                    try {
                        await navigator.clipboard?.writeText?.(promptInput?.value || preset.prompt)
                        this.app?.dialogs?.showToast?.(this._label('已复制指令内容', 'Prompt copied'), 'success')
                    } catch {
                        this.app?.dialogs?.showToast?.(this._label('复制失败', 'Copy failed'), 'warning')
                    }
                })

                row.querySelector('.dset-btn-reset')?.addEventListener('click', () => {
                    resetBuiltinPreset(preset.id)
                    this.app?.aiSidebar?.renderQuickPresets?.()
                    this._renderAiPresetsView()
                })

                row.querySelector('.dset-btn-delete')?.addEventListener('click', () => {
                    deletePreset(preset.id)
                    this.app?.aiSidebar?.renderQuickPresets?.()
                    this._renderAiPresetsView()
                })
            }

            list.appendChild(row)
            requestAnimationFrame(autoGrow)
        }

        host.appendChild(list)
    }

    _renderCompanionPage(meta) {
        const badgeEl = document.getElementById('companion-bridge-status-badge')
        const isConnected = Boolean(badgeEl?.classList.contains('is-ok'))
        const statusText = isConnected
            ? this._label('已连接', 'Connected')
            : this._label('未连接', 'Not connected')

        const openDirBtn = document.getElementById('btn-companion-open-ext-dir')
        const launchNowBtn = document.getElementById('btn-companion-launch-now')
        const headerAction = document.createElement('div')
        headerAction.className = 'dset-companion-header-actions'
        if (launchNowBtn) this._borrow(launchNowBtn, headerAction)

        this.mainHost.appendChild(this._buildPageHeader(meta, {
            statusText,
            statusOk: isConnected,
            actionEl: headerAction
        }))

        const body = document.createElement('div')
        body.className = 'dset-page-body dset-page-companion'

        // Two-column editorial step rows (mirroring "划线与笔记": left narrow step | vertical status line | right wide actions)
        const stepsList = document.createElement('div')
        stepsList.className = 'dset-steps-list'

        // Step 1: Load Extension
        const step1 = document.createElement('div')
        step1.className = `dset-step-row${isConnected ? ' is-done' : ' is-active'}`
        step1.innerHTML = `
            <div class="dset-step-meta">
                <div class="dset-step-heading"><span class="dset-step-num">${this._label('一', '01')}</span><span>${escapeHTML(this._label('加载扩展', 'Load Extension'))}</span></div>
                <div class="dset-step-sub">Edge / Chrome</div>
            </div>
            <div class="dset-step-content">
                <p class="dset-step-desc">${escapeHTML(t('companion.wizardStep1Desc'))}</p>
                <div class="dset-step-actions" id="dset-comp-step1-actions"></div>
            </div>
        `
        const step1Actions = step1.querySelector('#dset-comp-step1-actions')
        if (openDirBtn) this._borrow(openDirBtn, step1Actions)
        this._borrow(document.getElementById('btn-copy-edge-ext-url'), step1Actions)
        this._borrow(document.getElementById('btn-copy-chrome-ext-url'), step1Actions)
        stepsList.appendChild(step1)

        // Step 2: Register & Connect
        const step2 = document.createElement('div')
        step2.className = `dset-step-row${isConnected ? ' is-done' : ' is-active'}`
        step2.innerHTML = `
            <div class="dset-step-meta">
                <div class="dset-step-heading"><span class="dset-step-num">${this._label('二', '02')}</span><span>${escapeHTML(this._label('注册连接', 'Register & Connect'))}</span></div>
                <div class="dset-step-sub">${escapeHTML(this._label('当前系统账户', 'Current user only'))}</div>
            </div>
            <div class="dset-step-content">
                <div class="dset-step-status-row" id="dset-comp-step2-status"></div>
                <p class="dset-step-desc">${escapeHTML(t('companion.wizardStep2Desc'))}</p>
                <div class="dset-step-input-row" id="dset-comp-step2-inputs"></div>
            </div>
        `
        const step2Status = step2.querySelector('#dset-comp-step2-status')
        this._borrow(document.getElementById('wizard-bridge-status-text'), step2Status)
        this._borrow(document.getElementById('btn-wizard-retest-bridge'), step2Status)
        const step2Inputs = step2.querySelector('#dset-comp-step2-inputs')
        this._borrow(document.getElementById('setting-companion-ext-id'), step2Inputs)
        this._borrow(document.getElementById('btn-companion-install-host'), step2Inputs)
        if (this._companionHasOnReady) {
            this._borrow(document.getElementById('btn-wizard-done'), step2Inputs)
        }
        stepsList.appendChild(step2)

        // Step 3: Companion Preferences (Target site, auto-dock, snap, zoom)
        const step3 = document.createElement('div')
        step3.className = 'dset-step-row'
        step3.innerHTML = `
            <div class="dset-step-meta">
                <div class="dset-step-heading"><span class="dset-step-num">${this._label('三', '03')}</span><span>${escapeHTML(this._label('伴读偏好', 'Preferences'))}</span></div>
                <div class="dset-step-sub">${escapeHTML(this._label('网站、并排与缩放', 'Target, dock & zoom'))}</div>
            </div>
            <div class="dset-step-content" id="dset-comp-step3-prefs"></div>
        `
        const step3Prefs = step3.querySelector('#dset-comp-step3-prefs')
        this._borrow(document.getElementById('ai-external-wrap'), step3Prefs)
        stepsList.appendChild(step3)

        body.appendChild(stepsList)

        // Quiet hairline footer with danger ghost action
        const footer = document.createElement('div')
        footer.className = 'dset-page-footer-bar'
        this._borrow(document.getElementById('btn-companion-uninstall-host'), footer)
        body.appendChild(footer)

        this.mainHost.appendChild(body)

        this.app?.appearance?.refreshCompanionBridgeStatusUI?.().catch(() => {})
    }

    refreshCompanionStatus(connected) {
        this.navHost?.querySelector('.dset-nav-dot')?.classList.toggle('is-connected', connected)
        if (!this.isOpen || this.activePage !== 'companion') return
        const badge = this.mainHost.querySelector('#dset-page-status-badge')
        if (badge) {
            badge.textContent = connected ? this._label('已连接', 'Connected') : this._label('未连接', 'Not connected')
            badge.classList.toggle('is-ok', connected)
        }
        const setupSteps = Array.from(this.mainHost.querySelectorAll('.dset-step-row')).slice(0, 2)
        for (const step of setupSteps) {
            step.classList.toggle('is-done', connected)
            step.classList.toggle('is-active', !connected)
        }
    }

    /** Ensure a quiet "全部设置 ›" footer button exists inside the Reader narrow settings drawer. */
    ensureReaderDrawerFooter() {
        const panel = document.getElementById('panel-settings')
        if (!panel || !isDesktopSettingsEligible()) return
        let footer = document.getElementById('dset-reader-drawer-footer')
        if (!footer) {
            footer = document.createElement('div')
            footer.id = 'dset-reader-drawer-footer'
            footer.className = 'dset-reader-drawer-footer desktop-only'
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.id = 'btn-drawer-open-full-settings'
            btn.className = 'dset-reader-drawer-link'
            btn.addEventListener('click', () => this.open('reading', { fromReader: true }))
            footer.appendChild(btn)
            panel.appendChild(footer)
        }
        const btn = footer.querySelector('#btn-drawer-open-full-settings')
        if (btn) {
            btn.textContent = this._label('全部设置 ›', 'All Settings ›')
        }
    }

    /* ======================================================================
       Template B Dashboards & Inline Subviews: Sync, Storage, Audit, OCR, About
       ====================================================================== */
    _renderMetricStrip(metrics) {
        const strip = document.createElement('div')
        strip.className = 'dset-metric-strip'
        strip.innerHTML = metrics.map(m => `
            <div class="dset-metric-cell">
                <div class="dset-metric-label">${escapeHTML(m.label)}</div>
                <div class="dset-metric-value${m.tone ? ` is-${m.tone}` : ''}">${escapeHTML(m.value)}</div>
            </div>
        `).join('')
        return strip
    }

    _resolveSyncProviderLabel(cfg) {
        if (!cfg) return '--'
        if (cfg.serverType === 'jianguoyun') return this._label('坚果云', 'Nutstore')
        if (cfg.providerType === 'onedrive' || cfg.serverType === 'onedrive') return 'OneDrive'
        if (cfg.providerType === 'google_drive' || cfg.serverType === 'google_drive') return 'Google Drive'
        if (cfg.providerType === 'local_folder' || cfg.serverType === 'local_folder') return this._label('本地目录', 'Local Folder')
        if (cfg.serverType === 'custom' || cfg.providerType === 'webdav') return 'WebDAV'
        return '--'
    }

    _getSyncDashboardStatus(config) {
        const configured = Boolean(config.enabled && (config.username || config.folderPath || config.hasOAuthToken || config.clientId))
        const { state, completeAt } = getSyncStatusSummary(config)
        const healthy = configured && state === 'synced' && Boolean(completeAt)
        const labels = { syncing: 'syncCtrl.syncingTitle', partial: 'syncCtrl.statusPartial', error: 'syncCtrl.statusError' }
        const value = !configured ? this._label('未启用', 'Off')
            : healthy ? t('syncCtrl.statusHealthy')
                : Object.hasOwn(labels, state) ? t(labels[state]) : this._label('已启用', 'Enabled')
        return { configured, healthy, value, completeAt }
    }

    refreshSyncDashboard() {
        const host = document.getElementById('dset-sync-dashboard-host')
        if (!host) return
        const cfg = this.app?.sync?.syncConfig || {}
        const { configured, healthy, value: statusValue, completeAt } = this._getSyncDashboardStatus(cfg)
        const lastTime = completeAt
            ? new Date(completeAt).toLocaleDateString(getLocale(), { month: '2-digit', day: '2-digit' }) + ' '
                + new Date(completeAt).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })
            : this._label('尚未同步', 'Never')
        const transOn = document.getElementById('sync-v3-trans')?.checked !== false
        const inkOn = document.getElementById('sync-v3-ink')?.checked !== false
        const selective = [transOn ? this._label('译文', 'Trans') : '', inkOn ? this._label('笔迹', 'Ink') : '']
            .filter(Boolean).join(' · ') || this._label('仅进度/笔记', 'Core only')

        host.replaceChildren(this._renderMetricStrip([
            { label: this._label('同步状态', 'Sync Status'), value: statusValue, tone: healthy ? 'ok' : '' },
            { label: this._label('目标服务', 'Provider'), value: this._resolveSyncProviderLabel(cfg) },
            { label: this._label('上次完整同步', 'Last full sync'), value: lastTime },
            { label: this._label('同步通道', 'Lanes'), value: selective }
        ]))

        const badge = document.getElementById('dset-page-status-badge')
        if (badge) {
            badge.textContent = configured ? `${this._resolveSyncProviderLabel(cfg)} · ${statusValue}` : this._label('未配置', 'Not configured')
            badge.classList.toggle('is-ok', healthy)
        }
    }

    _renderSyncPage(meta) {
        const cfg = this.app?.sync?.syncConfig || {}
        const { configured, healthy, value } = this._getSyncDashboardStatus(cfg)
        const statusText = configured ? `${this._resolveSyncProviderLabel(cfg)} · ${value}` : this._label('未配置', 'Not configured')
        this.mainHost.appendChild(this._buildPageHeader(meta, { statusText, statusOk: healthy, hasSubtabs: true }))

        const tabs = [
            { id: 'connection', zh: '连接与状态', en: 'Connection & Status' },
            { id: 'conflicts', zh: '冲突与恢复', en: 'Conflicts & Recovery' },
            { id: 'backup', zh: '本地备份', en: 'Local Backups' }
        ]
        this.mainHost.appendChild(this._buildSubtabsBar(tabs, this.syncSubTab, 'syncSubtab', (nextTab) => {
            this.syncSubTab = nextTab
            this.render()
        }))

        const body = document.createElement('div')
        body.className = `dset-page-body dset-page-sync dset-sync-tab-${this.syncSubTab}`
        this.mainHost.appendChild(body)

        if (this.syncSubTab === 'connection') {
            const dashHost = document.createElement('div')
            dashHost.id = 'dset-sync-dashboard-host'
            body.appendChild(dashHost)
            this.refreshSyncDashboard()

            const modal = document.getElementById('modal-webdav-sync')
            const configSection = document.createElement('section')
            configSection.className = 'setting-section dset-sync-config-section'
            if (modal) {
                this._borrow(modal.querySelector('.sync-preset-bar'), configSection, { forceDisplay: 'flex' })
                this._borrow(document.getElementById('sync-fields-webdav'), configSection)
                this._borrow(document.getElementById('sync-fields-oauth'), configSection)
                this._borrow(document.getElementById('sync-fields-local'), configSection)
                this._borrow(modal.querySelector('.sync-v3-check-list'), configSection, { forceDisplay: 'flex' })
                this._borrow(modal.querySelector('.sync-v3-field-group'), configSection)
                this._borrow(document.getElementById('sync-status-card'), configSection)

                const actionRow = document.createElement('div')
                actionRow.className = 'dset-sync-action-row'
                this._borrow(document.getElementById('btn-sync-test-conn'), actionRow)
                this._borrow(document.getElementById('btn-sync-trigger-now'), actionRow)
                const spacer = document.createElement('span')
                spacer.className = 'dset-sync-spacer'
                actionRow.appendChild(spacer)
                this._borrow(document.getElementById('btn-sync-disable'), actionRow)
                this._borrow(document.getElementById('btn-sync-save-enable'), actionRow)
                configSection.appendChild(actionRow)
            }
            body.appendChild(configSection)
            this._borrow(document.getElementById('sync-library-panel'), body)
            this.app?.sync?.refreshSyncStatusUI?.()
        } else if (this.syncSubTab === 'conflicts') {
            this._renderSyncConflictsView(body)
        } else {
            this._renderSyncBackupsTab(body)
        }
    }

    async _renderSyncConflictsView(body) {
        const header = document.createElement('div')
        header.className = 'setting-section'
        header.innerHTML = `<h2 class="setting-title">${escapeHTML(this._label('多端写入冲突', 'Sync Conflicts'))}</h2><p class="setting-desc">${escapeHTML(t('syncV3.conflictChooseDesc'))}</p>`
        const listHost = document.createElement('div')
        listHost.className = 'dset-conflicts-host'
        listHost.innerHTML = `<p class="dset-muted-line">${escapeHTML(t('common.loading'))}</p>`
        header.appendChild(listHost)
        body.appendChild(header)

        // Borrow maintenance diagnostics controls below hairline
        const maintSection = document.createElement('div')
        maintSection.className = 'setting-section dset-sync-maint'
        maintSection.innerHTML = `<h2 class="setting-title">${escapeHTML(this._label('诊断与工具', 'Diagnostics & Tools'))}</h2>`
        const row = document.createElement('div')
        row.className = 'dset-inline-actions'
        this._borrow(document.getElementById('sync-v3-diagnostics'), row)
        maintSection.appendChild(row)
        body.appendChild(maintSection)

        const v3Ctrl = this.app?.sync?.syncV3Controls
        if (!v3Ctrl?.repo || typeof indexedDB === 'undefined') {
            listHost.innerHTML = `<p class="dset-empty-clean">${escapeHTML(t('syncV3.noConflicts'))}</p>`
            return
        }
        try {
            const [res, recovery] = await Promise.all([queryActiveConflicts(v3Ctrl.repo), db.getSyncOrphanRecovery()])
            if (!listHost.isConnected || !this.isOpen || this.activePage !== 'sync' || this.syncSubTab !== 'conflicts') return

            listHost.replaceChildren()
            for (const item of res.conflicts) {
                const context = await v3Ctrl.conflictCandidates(item)
                if (!listHost.isConnected) return
                if (!context) continue
                const title = item.kind === 'settings' ? t('syncV3.kind.settings')
                    : t(`syncV3.kind.${item.kind}`) + ' · ' + (res.bookTitles.get(item.bookId) || t('book.untitled'))

                const rowEl = document.createElement('article')
                rowEl.className = 'dset-preset-row dset-conflict-row'
                rowEl.innerHTML = `
                    <div class="dset-preset-meta">
                        <div class="dset-conflict-title">${escapeHTML(title)}</div>
                        <div class="dset-preset-status-line">${escapeHTML(t('syncV3.conflictCount', { count: context.candidates.length }))}</div>
                    </div>
                    <div class="dset-conflict-body"></div>
                `
                const cBody = rowEl.querySelector('.dset-conflict-body')
                context.candidates.forEach((cand, idx) => {
                    const card = document.createElement('div')
                    card.className = 'dset-conflict-candidate'
                    const detail = describeConflictCandidate(item, context.field, cand)
                    card.innerHTML = `
                        <div class="dset-conflict-snippet">${escapeHTML(detail.slice(0, 220)).replaceAll('\n', '<br>')}</div>
                        <button type="button" class="btn-secondary-action dset-conflict-pick">${escapeHTML(t('syncV3.useCandidate', { count: idx + 1 }))}</button>
                    `
                    this._bindSyncReviewAction(card.querySelector('button'), () => v3Ctrl.applyConflictCandidate(item, context, cand))
                    cBody.appendChild(card)
                })
                listHost.appendChild(rowEl)
            }

            if (recovery.recoverable?.length) {
                const missingBookIds = [...new Set(recovery.recoverable.map(item => item.bookId).filter(id => id && !res.bookTitles.has(id)))]
                if (missingBookIds.length && typeof db.getBook === 'function') {
                    const loadedBooks = await Promise.all(missingBookIds.map(id => db.getBook(id).catch(() => null)))
                    for (const b of loadedBooks) if (b?.id && b?.title) res.bookTitles.set(b.id, b.title)
                }
                if (!listHost.isConnected) return
                const section = document.createElement('section')
                section.className = 'setting-section dset-recovery-section'
                section.innerHTML = `<h2 class="setting-title">${escapeHTML(t('syncV3.recoveryItems', { count: recovery.recoverable.length }))}</h2><p class="setting-desc">${escapeHTML(t('syncV3.recoverySectionDesc'))}</p>`
                for (const item of recovery.recoverable) {
                    const details = v3Ctrl.describeRecoveryItem(item, res.bookTitles)
                    const rowEl = document.createElement('article')
                    rowEl.className = 'dset-preset-row dset-conflict-row dset-recovery-row'
                    rowEl.innerHTML = `
                        <div class="dset-preset-meta">
                            <div class="dset-conflict-title">${escapeHTML(details.title)}</div>
                            <div class="dset-preset-status-line">${escapeHTML(details.meta)}</div>
                        </div>
                        <div class="dset-recovery-body">
                            <div class="dset-recovery-card">
                                ${details.detail ? `<div class="dset-conflict-snippet">${escapeHTML(details.detail).replaceAll('\n', '<br>')}</div>` : ''}
                                <div class="dset-recovery-actions">
                                    <button type="button" class="btn-secondary-action dset-recovery-apply">${escapeHTML(t('syncV3.applyRecovery'))}</button>
                                    <button type="button" class="btn-secondary-action dset-recovery-dismiss">${escapeHTML(t('syncV3.dismissRecovery'))}</button>
                                </div>
                            </div>
                        </div>
                    `
                    const cardEl = rowEl.querySelector('.dset-recovery-card')
                    const actionsEl = rowEl.querySelector('.dset-recovery-actions')
                    const applyBtn = rowEl.querySelector('.dset-recovery-apply')
                    const dismissBtn = rowEl.querySelector('.dset-recovery-dismiss')
                    if (details.isDestructiveBookDelete) {
                        applyBtn.addEventListener('click', () => {
                            if (cardEl.querySelector('.dset-recovery-confirm')) return
                            actionsEl.hidden = true
                            const confirmWrap = document.createElement('div')
                            confirmWrap.className = 'dset-recovery-confirm'
                            confirmWrap.innerHTML = `
                                <p class="dset-recovery-confirm-note">${escapeHTML(t('syncV3.deleteBookRecoveryWarn'))}</p>
                                <div class="dset-recovery-actions">
                                    <button type="button" class="btn-secondary-action btn-danger dset-recovery-confirm-apply">${escapeHTML(t('syncV3.confirmDeleteBookRecovery'))}</button>
                                    <button type="button" class="btn-secondary-action dset-recovery-cancel">${escapeHTML(t('common.cancel'))}</button>
                                </div>
                            `
                            this._bindSyncReviewAction(confirmWrap.querySelector('.dset-recovery-confirm-apply'), () => v3Ctrl.applyRecoveryItem(item))
                            confirmWrap.querySelector('.dset-recovery-cancel').addEventListener('click', () => {
                                confirmWrap.remove()
                                actionsEl.hidden = false
                                applyBtn.focus()
                            })
                            cardEl.appendChild(confirmWrap)
                            confirmWrap.querySelector('.dset-recovery-cancel')?.focus()
                        })
                    } else {
                        this._bindSyncReviewAction(applyBtn, () => v3Ctrl.applyRecoveryItem(item))
                    }
                    this._bindSyncReviewAction(dismissBtn, () => v3Ctrl.dismissRecoveryItem(item))
                    section.appendChild(rowEl)
                }
                if (recovery.recoverable.some(item => item.backupName)) {
                    const footer = document.createElement('div')
                    footer.className = 'dset-recovery-footer'
                    const backupLink = document.createElement('button')
                    backupLink.type = 'button'
                    backupLink.className = 'dset-recovery-backup-link'
                    backupLink.textContent = t('syncV3.openBackupsTab')
                    backupLink.addEventListener('click', () => { this.syncSubTab = 'backup'; this.render() })
                    footer.appendChild(backupLink)
                    section.appendChild(footer)
                }
                body.insertBefore(section, maintSection)
            }
            await renderFailedBookUploadsSection(body, maintSection, {
                repo: v3Ctrl.repo,
                syncController: this.app?.sync,
                bindAction: (btn, fn) => this._bindSyncReviewAction(btn, fn)
            })
            if (listHost.childElementCount === 0) {
                listHost.innerHTML = `<p class="dset-empty-clean">${escapeHTML(t('syncV3.noConflicts'))}</p>`
            }
        } catch (err) {
            listHost.innerHTML = `<p class="dset-muted-line">${escapeHTML(err?.message || t('syncV3.noConflicts'))}</p>`
        }
    }

    _bindSyncReviewAction(button, action) {
        button.addEventListener('click', async () => {
            button.disabled = true
            try {
                await action()
                if (this.isOpen && this.activePage === 'sync' && this.syncSubTab === 'conflicts') this.render()
            } catch (error) {
                this.app?.dialogs?.showToast?.(t('syncCtrl.syncFailedToast', { error: error.message }), 'error')
            } finally {
                button.disabled = false
            }
        })
    }

    async _renderSyncBackupsTab(body) {
        const snapSection = document.createElement('div')
        snapSection.className = 'setting-section'
        snapSection.innerHTML = `<h2 class="setting-title">${escapeHTML(t('syncV3.groupBackup'))}</h2>`
        const snapActions = document.createElement('div')
        snapActions.className = 'dset-inline-actions'
        this._borrow(document.getElementById('sync-v3-export'), snapActions)
        this._borrow(document.getElementById('sync-v3-restore-btn'), snapActions)
        snapSection.appendChild(snapActions)
        body.appendChild(snapSection)
        for (const id of ['data-backup-settings-section', 'adv-group-backup', 'mobile-advanced-reset']) {
            this._borrow(document.getElementById(id), body)
        }

        if (platformBridge.isTauri && typeof platformBridge.listAppBackups === 'function') {
            const list = await platformBridge.listAppBackups().catch(() => [])
            if (Array.isArray(list) && list.length > 0 && this.isOpen && this.mainHost.contains(body)) {
                const listEl = document.createElement('div')
                listEl.className = 'dset-backup-list'
                for (const entry of list.slice(0, 12)) {
                    const row = document.createElement('div')
                    row.className = 'dset-backup-row'
                    const sizeStr = Number.isFinite(entry.size) ? `${(entry.size / 1024).toFixed(1)} KB` : ''
                    row.innerHTML = `
                        <div class="dset-backup-meta">
                            <span class="dset-backup-name">${escapeHTML(entry.name || '')}</span>
                            <span class="dset-backup-size">${escapeHTML(sizeStr)}</span>
                        </div>
                        <button type="button" class="btn-secondary-action dset-backup-restore">${escapeHTML(t('syncV3.restore'))}</button>
                    `
                    row.querySelector('.dset-backup-restore').addEventListener('click', async event => {
                        const button = event.currentTarget
                        button.disabled = true
                        try {
                            await this.app?.sync?.syncV3Controls?.restoreNamedSnapshot(entry.name)
                        } finally {
                            button.disabled = false
                        }
                    })
                    listEl.appendChild(row)
                }
                snapSection.appendChild(listEl)
            }
        }
    }

    async _renderStorageDashboard() {
        const host = this.mainHost?.querySelector('.dset-page-storage')
        if (!host) return
        const holder = document.createElement('section')
        holder.className = 'setting-section dset-storage-dash'
        host.prepend(holder)

        const pdfMb = document.getElementById('setting-pdf-store-mb')?.value || '256'
        let booksCount = '--'
        let notesCount = '--'
        let estUsage = '--'
        try {
            const [books, highlights, est] = await Promise.all([
                db.getAllBooks?.().catch(() => []),
                db.getAllHighlights?.().catch(() => []),
                navigator.storage?.estimate?.().catch(() => null)
            ])
            booksCount = String(Array.isArray(books) ? books.length : 0)
            notesCount = String(Array.isArray(highlights) ? highlights.length : 0)
            if (est && Number.isFinite(est.usage)) {
                estUsage = `${(est.usage / (1024 * 1024)).toFixed(1)} MB`
            }
        } catch (_) {}

        if (!this.isOpen || this.activePage !== 'storage') return
        holder.replaceChildren(this._renderMetricStrip([
            { label: this._label('本地藏书', 'Library Books'), value: `${booksCount} ${this._label('本', '')}`.trim() },
            { label: this._label('划线与笔记', 'Highlights & Notes'), value: `${notesCount} ${this._label('条', '')}`.trim() },
            { label: this._label('浏览器存储估算', 'Web Storage Used'), value: estUsage },
            { label: this._label('PDF 解码池上限', 'MuPDF Cache Cap'), value: `${pdfMb} MB` }
        ]))
    }

    async _renderAiAuditView(body) {
        const entries = await getAiAuditLog(100).catch(() => [])
        if (!this.isOpen || this.activePage !== 'ai' || this.aiSubTab !== 'audit') return

        const okCount = entries.filter(e => e.status === 'completed').length
        const tokensSum = entries.reduce((sum, e) => sum + (Number.isFinite(e.totalTokens) ? e.totalTokens : 0), 0)
        const avgMs = entries.length
            ? Math.round(entries.reduce((sum, e) => sum + (Number(e.durationMs) || 0), 0) / entries.length)
            : 0

        body.appendChild(this._renderMetricStrip([
            { label: this._label('最近请求', 'Recent Calls'), value: String(entries.length) },
            { label: this._label('成功完成', 'Completed'), value: String(okCount), tone: okCount ? 'ok' : '' },
            { label: this._label('已知词元', 'Tokens Logged'), value: tokensSum.toLocaleString() },
            { label: this._label('平均延迟', 'Avg Latency'), value: `${avgMs} ms` }
        ]))

        const toolbar = document.createElement('div')
        toolbar.className = 'dset-audit-toolbar'
        toolbar.innerHTML = `
            <span class="dset-audit-privacy">${escapeHTML(t('aiAudit.privacyNotice'))}</span>
            <button type="button" class="btn-secondary-action dset-audit-clear-btn">${escapeHTML(t('aiAudit.clearBtn'))}</button>
        `
        toolbar.querySelector('.dset-audit-clear-btn').addEventListener('click', async () => {
            await clearAiAuditLog()
            this.app?.dialogs?.showToast?.(t('aiSidebar.toastAuditCleared'), 'info')
            this.render()
        })
        body.appendChild(toolbar)

        if (!entries.length) {
            const empty = document.createElement('p')
            empty.className = 'dset-empty-clean'
            empty.textContent = t('aiSidebar.auditEmpty')
            body.appendChild(empty)
            return
        }

        const statusLabels = {
            completed: t('aiSidebar.auditStatusCompleted'),
            partial: t('aiSidebar.auditStatusPartial'),
            cancelled: t('aiSidebar.auditStatusCancelled'),
            failed: t('aiSidebar.auditStatusFailed'),
            cooldown_blocked: t('aiSidebar.auditStatusCooldown'),
            concurrency_blocked: t('aiSidebar.auditStatusConcurrency')
        }
        const wrap = document.createElement('div')
        wrap.className = 'dset-audit-table-wrap'
        const rows = entries.map(e => {
            const time = (e.timestamp || '').replace('T', ' ').replace('Z', '')
            const label = statusLabels[e.status] || e.status || '-'
            const tone = e.status === 'completed' ? 'is-ok' : ((e.status === 'cancelled' || e.status === 'cooldown_blocked' || e.status === 'concurrency_blocked') ? 'is-warn' : 'is-err')
            const tok = Number.isFinite(e.totalTokens) ? String(e.totalTokens) : '--'
            return `<tr>
                <td>${escapeHTML(time)}</td>
                <td>${escapeHTML(e.model || '-')}</td>
                <td>${escapeHTML(e.endpointHost || '-')}</td>
                <td><span class="audit-status-pill ${tone}">${escapeHTML(label)}</span></td>
                <td class="is-num">${escapeHTML(tok)}</td>
                <td class="is-num">${escapeHTML(String(e.durationMs ?? 0))} ms</td>
            </tr>`
        }).join('')
        wrap.innerHTML = `
            <table class="dset-audit-table">
                <thead><tr>
                    <th>${escapeHTML(t('aiSidebar.auditColTime'))}</th>
                    <th>${escapeHTML(t('aiSidebar.auditColModel'))}</th>
                    <th>${escapeHTML(t('aiSidebar.auditColHost'))}</th>
                    <th>${escapeHTML(t('aiSidebar.auditColStatus'))}</th>
                    <th class="is-num">${escapeHTML(t('aiSidebar.auditColTokens'))}</th>
                    <th class="is-num">${escapeHTML(t('aiSidebar.auditColLatency'))}</th>
                </tr></thead>
                <tbody>${rows}</tbody>
            </table>
        `
        body.appendChild(wrap)
    }

    _enhanceOcrModelDetails() {
        const cards = this.mainHost?.querySelectorAll('#ocr-model-cards .ocr-model-card') || []
        const specs = [
            {
                id: 'ppocrv6-small',
                files: 'ch_PP-OCRv4/v6_det.onnx · rec.onnx · ppocr_keys_v1.txt · yml',
                hintZh: '推荐桌面日常使用，支持中文简体、繁体、竖排古籍、英文与日文混排。',
                hintEn: 'Recommended for desktop: Simplified/Traditional Chinese, vertical text, English, and Japanese.'
            },
            {
                id: 'ppocrv6-tiny',
                files: 'tiny_det.onnx · tiny_rec.onnx · ppocr_keys_v1.txt',
                hintZh: '体积极小，初始化快，适合纯现代横排中文与英文印刷书籍。',
                hintEn: 'Compact model for fast inference on modern horizontal Chinese & English print.'
            }
        ]
        cards.forEach((card, idx) => {
            const descEl = card.querySelector('.ocr-model-desc')
            if (!descEl || card.querySelector('.dset-ocr-details')) return
            const btn = card.querySelector('[data-model-id]')
            const spec = specs.find(s => s.id === btn?.dataset.modelId) || specs[idx] || specs[0]
            const det = document.createElement('details')
            det.className = 'dset-ocr-details'
            det.innerHTML = `
                <summary>${escapeHTML(this._label('模型详情与离线文件说明', 'Model specs & local files'))}</summary>
                <div class="dset-ocr-details-body">
                    <p>${escapeHTML(this._label(spec.hintZh, spec.hintEn))}</p>
                    <code>${escapeHTML(spec.files)}</code>
                </div>
            `
            descEl.appendChild(det)
        })
    }

    _renderAboutReleaseSection() {
        const host = this.mainHost?.querySelector('.dset-page-about')
        if (!host) return
        renderAboutColophon(host, { app: this.app, isMobile: false })
    }
}
