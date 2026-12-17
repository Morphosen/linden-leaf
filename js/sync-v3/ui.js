import * as db from '../db.js'
import { platformBridge } from '../platformBridge.js'
import { getLocale, t } from '../i18n.js'
import { applySyncSettingsMirror, executeSyncLifecycle, getV3SyncEngine, syncEndpointIdentity } from '../syncEngine.js'
import { acquireSyncLock } from './locks.js'
import { fieldValues, parseEntityKey } from './kernel.js'
import { buildSettingsPatch } from './domain.js'
import { queryActiveConflicts } from './conflicts.js'
import { sha256Hex } from './codec.js'
import { findMissingSnapshotBlocks } from './assets.js'
import { decodeAuthoritySnapshot, encodeAuthoritySnapshot, nativeSnapshotWriter } from './migration.js'
import { dismissFailedBookUpload, getBookUploadSummary, retryFailedBookUpload } from './upload-queue.js'

const BACKUP_NAME_RE = /^linden-(\d{24})-([a-f0-9]{64})\.llbackup$/i

function download(name, body, type) {
    const url = URL.createObjectURL(new Blob([body], { type }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function formatByteSize(bytes) {
    const n = Number(bytes)
    if (!Number.isFinite(n) || n < 0) return ''
    if (n < 1024) return `${n} B`
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
    return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

function formatBackupRow(entry) {
    const name = String(entry?.name || '')
    const match = BACKUP_NAME_RE.exec(name)
    const sizeText = formatByteSize(entry?.size)
    if (match) {
        try {
            const ms = Number(BigInt(match[1]) / 1000000n)
            const date = new Date(ms)
            if (!Number.isNaN(date.getTime())) {
                const timeLabel = date.toLocaleString(getLocale(), {
                    year: 'numeric', month: '2-digit', day: '2-digit',
                    hour: '2-digit', minute: '2-digit', second: '2-digit'
                })
                const hashShort = match[2].slice(0, 8)
                return {
                    title: timeLabel,
                    meta: sizeText
                        ? t('syncV3.backupSubtitle', { size: sizeText, hash: hashShort })
                        : `SHA ${hashShort}`,
                    tooltip: name,
                    actionLabel: t('syncV3.restore'),
                    value: name
                }
            }
        } catch (error) {
            console.debug('[SyncV3] Could not parse backup timestamp:', error)
        }
    }
    return {
        title: name,
        meta: sizeText,
        tooltip: name,
        actionLabel: t('syncV3.restore'),
        value: name
    }
}

function truncateSnippet(text, maxLen = 140) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim()
    if (!normalized) return ''
    return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized
}

export function renderRemoteLibraryChooser(request, onSelect) {
    if (!request) return null
    const { libraries, ticket } = request
    const section = document.createElement('section')
    section.id = 'sync-library-choice'
    section.className = 'setting-section dset-remote-library-chooser'
    const title = document.createElement('h2')
    title.className = 'setting-title'
    title.textContent = t('syncV3.chooseRemoteLibraryTitle')
    const desc = document.createElement('p')
    desc.className = 'setting-desc'
    desc.textContent = (request.empty ? t('syncV3.joinExplanation') : t('syncV3.chooseRemoteLibraryDesc')) + ' · ' + ticket.libraryId
    section.append(title, desc)
    for (const lib of libraries) {
        const row = document.createElement('div')
        row.className = 'dset-preset-row dset-conflict-row'
        const main = document.createElement('div')
        main.className = 'dset-preset-main'
        const nameEl = document.createElement('span')
        nameEl.className = 'dset-preset-name'
        nameEl.textContent = String(lib.libraryUid || lib.libraryId || '')
        main.appendChild(nameEl)
        const actions = document.createElement('div')
        actions.className = 'dset-inline-actions'
        if (lib.libraryId === ticket.libraryId || request.empty) {
            const btn = document.createElement('button')
            btn.type = 'button'
            btn.className = 'btn-secondary-action dset-choose-remote-lib'
            btn.textContent = lib.libraryId === ticket.libraryId ? t('syncV3.reconnectLibrary') : t('syncV3.joinLibrary')
            btn.addEventListener('click', () => onSelect(lib.libraryId, request, request.empty ? 'replace_library' : 'foreign_merge'))
            actions.appendChild(btn)
        } else {
            const switchBtn = document.createElement('button')
            switchBtn.type = 'button'
            switchBtn.className = 'btn-primary-action dset-switch-remote-lib'
            switchBtn.textContent = t('syncV3.switchReplaceLibrary')
            switchBtn.addEventListener('click', () => onSelect(lib.libraryId, request, 'replace_library'))
            const mergeBtn = document.createElement('button')
            mergeBtn.type = 'button'
            mergeBtn.className = 'btn-secondary-action dset-choose-remote-lib'
            mergeBtn.textContent = t('syncV3.useRemoteLibrary')
            mergeBtn.addEventListener('click', () => onSelect(lib.libraryId, request, 'foreign_merge'))
            actions.append(switchBtn, mergeBtn)
        }
        row.append(main, actions)
        section.appendChild(row)
    }
    const createBtn = document.createElement('button')
    createBtn.type = 'button'
    createBtn.className = 'btn-primary-action dset-create-remote-lib'
    createBtn.textContent = t('syncV3.createNewRemoteLibrary')
    createBtn.addEventListener('click', () => onSelect('__new__', request))
    const foot = document.createElement('div')
    foot.className = 'dset-inline-actions'
    if (!libraries.some(lib => lib.libraryId === ticket.libraryId)) foot.appendChild(createBtn)
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'btn-secondary-action'
    cancel.textContent = t('common.cancel')
    cancel.addEventListener('click', () => onSelect(null, request))
    foot.appendChild(cancel)
    section.appendChild(foot)
    return section
}

const PALETTE_LABELS = {
    bgPrimary: 'colorBgMain', bgSecondary: 'colorBgCard', bgSidebar: 'colorBgSidebar',
    textMain: 'colorTextMain', textSecondary: 'colorTextMuted', borderColor: 'colorBorder',
    accent: 'colorAccent', readerBg: 'colorPaperBg', readerText: 'colorPaperText',
    selectionBg: 'colorSelectionBg'
}

function describeSettingsCandidate(item, value) {
    const palettes = item.candidates.map(candidate => candidate.preview?.customPalette)
        .filter(palette => palette?._active === true)
    return Object.entries(value || {}).flatMap(([key, setting]) => {
        if (key === 'customPalette') {
            if (setting?._active !== true) return [t('settings.resetColorsBtn')]
            const colors = Object.entries(PALETTE_LABELS)
                .filter(([color]) => palettes.some(palette => typeof palette[color] === 'string') &&
                    (palettes.length === 1 || palettes.some(palette => palette[color] !== setting[color])))
                .map(([color, label]) => t('settings.' + label) + ' · ' + (setting[color] || t('common.reset')))
            return colors.length ? colors : [t('settings.customColorsTitle')]
        }
        if (key === 'userName') {
            return [t('settings.readerNameTitle') + ' · ' + (setting || t('common.clear'))]
        }
        const messageKey = 'settings.' + key
        const translated = t(messageKey)
        const label = translated === messageKey ? key : translated
        return [label + ' · ' + (typeof setting === 'object' ? JSON.stringify(setting) : String(setting))]
    }).join('\n')
}

export function describeConflictCandidate(item, field, candidate) {
    const { kind } = item
    const value = candidate.preview ?? candidate.value
    if (kind === 'settings') return describeSettingsCandidate(item, value)
    if (kind === 'book' && field === 'rating' && Number.isFinite(Number(value))) return `${Number(value)} ★`
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
        if (kind === 'chapter_translation') {
            const text = value.translation || value.text || value.content
            if (typeof text === 'string' && text.trim()) return text
        }
        if (kind === 'pdf_drawing') {
            const pagePrefix = Number.isFinite(value.pageIndex)
                ? `${t('syncV3.conflictPage', { page: value.pageIndex + 1 })} · `
                : (Number.isFinite(item.pageIndex) ? `${t('syncV3.conflictPage', { page: item.pageIndex + 1 })} · ` : '')
            if (value.cleared) return pagePrefix + t('syncV3.conflictCleared')
            const count = Array.isArray(value.strokes) ? value.strokes.length
                : Array.isArray(value.events) ? value.events.length
                : Number.isFinite(value.strokeCount) ? value.strokeCount
                : (Array.isArray(value.order) ? value.order.length : null)
            if (count != null) return pagePrefix + t('syncV3.conflictStrokes', { count })
        }
        if (kind === 'book') {
            if (field === 'rating' && Number.isFinite(Number(value))) return `${Number(value)} ★`
        }
        if (kind === 'highlight' && field === 'anchor') {
            const parts = []
            if (value.chapterTitle) parts.push(String(value.chapterTitle))
            if (Number.isFinite(value.pageIndex)) parts.push(t('syncV3.conflictPage', { page: value.pageIndex + 1 }))
            if (value.text) parts.push(`“${truncateSnippet(value.text, 240)}”`)
            if (parts.length) return parts.join('\n')
        }
        if (kind === 'book_asset') {
            const parts = []
            if (Number.isFinite(value.size)) parts.push(formatByteSize(value.size))
            if (Array.isArray(value.chunks)) parts.push(`${value.chunks.length} chunks`)
            if (value.type || value.format) parts.push(String(value.type || value.format))
            const shortHash = String(value.hash || value.chunks?.[0]?.$ll3Block || '').slice(0, 8)
            if (shortHash) parts.push(shortHash)
            if (parts.length) return parts.join(' · ')
        }
        return JSON.stringify(value, null, 2)
    }
    return String(value ?? '')
}

function choose(title, rows, description = '') {
    return new Promise(resolve => {
        const dialog = document.createElement('dialog')
        dialog.className = 'sync-v3-dialog'
        const headingId = `sync-v3-dialog-title-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        dialog.setAttribute('aria-labelledby', headingId)

        const header = document.createElement('header')
        header.className = 'sync-v3-dialog-header'
        const heading = document.createElement('h2')
        heading.id = headingId
        heading.className = 'sync-v3-dialog-title'
        heading.textContent = title
        const closeIcon = document.createElement('button')
        closeIcon.type = 'button'
        closeIcon.className = 'footnote-popup-close'
        closeIcon.setAttribute('aria-label', t('syncV3.close'))
        closeIcon.textContent = '×'
        closeIcon.addEventListener('click', () => dialog.close())
        header.append(heading, closeIcon)

        const body = document.createElement('div')
        body.className = 'sync-v3-dialog-body'
        if (description) {
            const paragraph = document.createElement('p')
            paragraph.className = 'sync-v3-dialog-desc'
            paragraph.textContent = description
            body.append(paragraph)
        }

        const listEl = document.createElement('div')
        listEl.className = 'sync-v3-choice-list'
        let picked = null
        for (const row of rows) {
            const card = document.createElement('div')
            card.className = 'sync-v3-choice-card'
            if (row.tooltip) card.title = row.tooltip

            const head = document.createElement('div')
            head.className = 'sync-v3-choice-head'

            const info = document.createElement('div')
            info.className = 'sync-v3-choice-info'
            const titleEl = document.createElement('div')
            titleEl.className = 'sync-v3-choice-title'
            titleEl.textContent = row.title
            info.append(titleEl)
            if (row.meta) {
                const metaEl = document.createElement('div')
                metaEl.className = 'sync-v3-choice-meta'
                metaEl.textContent = row.meta
                info.append(metaEl)
            }

            const button = document.createElement('button')
            button.type = 'button'
            button.className = 'btn-secondary-action sync-v3-choice-btn'
            button.textContent = row.actionLabel || row.title
            button.addEventListener('click', () => { picked = row.value; dialog.close() })

            head.append(info, button)
            card.append(head)

            if (row.detail) {
                const detail = document.createElement('div')
                detail.className = 'sync-v3-choice-preview'
                detail.textContent = row.detail
                card.append(detail)
            }
            listEl.append(card)
        }
        body.append(listEl)

        const footer = document.createElement('footer')
        footer.className = 'sync-v3-dialog-footer'
        const cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'btn-secondary-action'
        cancel.textContent = t('syncV3.close')
        cancel.addEventListener('click', () => dialog.close())
        footer.append(cancel)

        dialog.append(header, body, footer)
        dialog.tabIndex = -1
        dialog.addEventListener('click', event => {
            if (event.target === dialog) dialog.close()
        })
        dialog.addEventListener('close', () => { dialog.remove(); resolve(picked) }, { once: true })
        document.body.append(dialog)
        dialog.showModal()
        dialog.focus({ preventScroll: true })
    })
}

async function verifiedWriter() {
    if (platformBridge.isTauri) return nativeSnapshotWriter(platformBridge)
    if (!globalThis.showSaveFilePicker) throw new Error(t('syncV3.needVerifiedBackup'))
    const handle = await globalThis.showSaveFilePicker({
        suggestedName: 'linden-sync-recovery.llbackup',
        types: [{ description: 'Linden Leaf', accept: { 'application/octet-stream': ['.llbackup'] } }]
    })
    return async (bytes, digest) => {
        const stream = await handle.createWritable()
        await stream.write(bytes)
        await stream.close()
        if (await sha256Hex(new Uint8Array(await (await handle.getFile()).arrayBuffer())) !== digest) {
            throw new Error(t('syncCtrl.backupWriteFailed'))
        }
        return { name: handle.name, size: bytes.byteLength }
    }
}

export class SyncV3Controls {
    constructor(controller) {
        this.controller = controller
        this.repo = db.getSyncRepository()
        this.dialogs = controller.app.dialogs
    }

    showLibraryOptions(request) {
        const host = document.getElementById('sync-library-options')
        const select = document.getElementById('sync-v3-choose-library')
        if (!host || !select) return
        select.hidden = Boolean(request)
        host.replaceChildren()
        if (request) {
            const chooser = renderRemoteLibraryChooser(request, async (id, current, mode) => {
                if (current.busy) return
                for (const button of chooser.querySelectorAll('button')) button.disabled = true
                chooser.setAttribute('aria-busy', 'true')
                await this.controller.selectPendingRemoteLibrary(id, current, mode)
            })
            host.appendChild(chooser)
            host.scrollIntoView({ block: 'nearest' })
            chooser.querySelector('button')?.focus()
        } else {
            select.focus()
        }
    }

    bind(events) {
        const find = id => document.getElementById('sync-v3-' + id)
        const checkbox = id => /** @type {HTMLInputElement} */ (find(id))
        const formatError = error => error?.code === 'SYNC_BACKUP_INCOMPLETE'
            ? t('syncV3.backupIncomplete', { count: (error.missingBlocks?.length || 0) + (error.missingEvents?.length || 0) || 1 })
            : (error?.message || String(error))
        const run = async task => {
            try { await task() } catch (error) {
                if (error.name !== 'AbortError') this.dialogs.showToast(t('syncCtrl.syncFailedToast', { error: formatError(error) }), 'error')
            }
        }
        for (const lane of ['trans', 'ink']) {
            const input = checkbox(lane)
            if (input) events.on(input, 'change', () => run(async () => {
                await this.repo.setSyncOptions({ selectiveSync: { [lane]: input.checked } })
                this.controller.app.appearance?.desktopSettingsPage?.refreshSyncDashboard?.()
            }))
        }
        const cleanup = checkbox('cleanup')
        if (cleanup) events.on(cleanup, 'change', () => {
            this.showMaintenance()
            run(() => this.repo.setSyncOptions({ autoCleanup: cleanup.checked }))
        })
        const actor = /** @type {HTMLSelectElement} */ (find('actor'))
        if (actor) events.on(actor, 'change', () => run(() => this.repo.setActorMode(actor.value)))
        const actions = {
            'choose-library': () => this.controller.triggerManualSync({ chooseLibrary: true }),
            export: () => this.exportBackup(),
            list: () => this.restoreSaved(),
            diagnostics: () => this.exportDiagnostics(),
            conflicts: () => this.resolveConflict()
        }
        for (const [id, handler] of Object.entries(actions)) {
            const button = find(id)
            if (button) events.on(button, 'click', () => run(handler))
        }
        const file = checkbox('restore')
        const restoreBtn = find('restore-btn')
        if (restoreBtn && file) {
            events.on(restoreBtn, 'click', () => file.click())
        }
        if (file) events.on(file, 'change', () => run(async () => {
            const selected = file.files?.[0]
            file.value = ''
            if (selected) await this.restore(new Uint8Array(await selected.arrayBuffer()), selected.name)
        }))
    }

    showInterruptedBinding(core) {
        const host = document.getElementById('sync-library-options')
        if (!host || this.controller.pendingRemoteLibraries) return
        host.replaceChildren()
        if (!core.pendingBinding) return

        const note = document.createElement('p')
        note.className = 'setting-desc'
        note.textContent = t('syncV3.pendingConnection')
        const cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'btn-secondary-action'
        cancel.textContent = t('common.cancel')
        cancel.addEventListener('click', async () => {
            cancel.disabled = true
            try {
                // Another window may already have started a newer connection.
                await this.repo.cancelBinding(core.bindingRevision)
                this.showInterruptedBinding(await this.repo.ensureMeta())
            } catch (error) {
                cancel.disabled = false
                this.controller.app.dialogs.showToast(error.message, 'error')
            }
        })
        host.append(note, cancel)
    }

    recordMaintenance(result, endpoint) {
        this.maintenanceEndpoint = endpoint
        this.lastMaintenance = {
            bindingRevision: result.bindingRevision,
            compacted: result.compacted || 0,
            removed: result.removed || 0,
            attempts: result.cleanupAttempts || 0,
            rejected: result.cleanupRejected || 0,
            cleanupLimited: Boolean(result.cleanupLimited),
            deferred: Boolean(result.maintenanceDeferred),
            errors: result.maintenanceErrors || []
        }
        this.showMaintenance()
    }

    showMaintenance(hideOnly = false) {
        if (typeof document === 'undefined') return
        const cleanup = /** @type {HTMLInputElement} */ (document.getElementById('sync-v3-cleanup'))
        const row = cleanup?.closest?.('label')
        if (!row) return
        const saved = this.controller.syncConfig || {}
        const savedPreset = saved.serverType || (
            saved.providerType === 'local_folder' || saved.providerType === 'onedrive' || saved.providerType === 'google_drive'
                ? saved.providerType
                : 'jianguoyun'
        )
        const preview = this.previewProvider || document.querySelector?.('.btn-sync-preset.active')?.dataset?.preset || null
        const visible = cleanup.checked && !cleanup.disabled && this.lastMaintenance?.cleanupLimited &&
            (!preview || preview === savedPreset) &&
            this.maintenanceEndpoint === syncEndpointIdentity(saved)
        const previous = document.getElementById('sync-v3-maintenance-note')
        if (!visible) {
            previous?.remove()
            return
        }
        if (hideOnly) return
        const note = previous || document.createElement('p')
        note.id = 'sync-v3-maintenance-note'
        note.className = 'sync-v3-field-help setting-desc'
        note.dataset.i18n = 'syncV3.cleanupLimited'
        note.textContent = t('syncV3.cleanupLimited')
        if (!previous) row.after(note)
    }

    async refresh(providerType) {
        const seq = (this._refreshSeq = (this._refreshSeq || 0) + 1)
        if (providerType) this.previewProvider = providerType
        const find = id => document.getElementById('sync-v3-' + id)
        const checkbox = id => /** @type {HTMLInputElement} */ (find(id))
        const cleanup = checkbox('cleanup')
        if (cleanup) {
            cleanup.disabled = providerType === 'local_folder'
            if (cleanup.disabled) cleanup.checked = false
        }
        if (find('list')) find('list').hidden = !platformBridge.isTauri
        if (typeof indexedDB === 'undefined') {
            this.showMaintenance()
            return
        }
        this.showMaintenance(true)
        const core = await this.repo.ensureMeta()
        if (seq !== this._refreshSeq) return
        this.showInterruptedBinding(core)
        for (const lane of ['trans', 'ink']) {
            const input = checkbox(lane)
            if (input) input.checked = core.selectiveSync?.[lane] !== false
        }
        if (cleanup) {
            cleanup.disabled = providerType === 'local_folder'
            cleanup.checked = !cleanup.disabled && core.autoCleanup !== false
        }
        const actor = /** @type {HTMLSelectElement} */ (find('actor'))
        if (actor) actor.value = core.actorMode || 'normal'
        if (this.lastMaintenance?.bindingRevision !== (core.bindingRevision || 1)) this.lastMaintenance = null
        this.showMaintenance()
        this.controller.app.appearance?.desktopSettingsPage?.refreshSyncDashboard?.()
    }

    async exportBackup() {
        const snapshot = await this.repo.snapshotAuthority()
        const completeness = findMissingSnapshotBlocks(snapshot, { includeBookBlobs: false })
        if (completeness.missingEvents.length || completeness.missingBlocks.length) {
            throw Object.assign(new Error(t('syncV3.backupIncomplete', { count: completeness.missingBlocks.length + completeness.missingEvents.length })), {
                code: 'SYNC_BACKUP_INCOMPLETE'
            })
        }
        const { bytes, digest } = await encodeAuthoritySnapshot(snapshot)
        if (platformBridge.isTauri) {
            const saved = await nativeSnapshotWriter(platformBridge)(bytes, digest)
            this.dialogs.showToast(t('syncV3.backupSaved', { name: saved.name }), 'success')
        } else {
            download('linden-sync-backup.llbackup', bytes, 'application/octet-stream')
        }
    }

    async restoreSaved() {
        const list = await platformBridge.listAppBackups()
        if (!list.length) return this.dialogs.showToast(t('syncV3.noBackups'), 'info')
        const name = await choose(t('syncV3.localBackups'), list.map(formatBackupRow))
        if (name) await this.restoreNamedSnapshot(name)
    }

    async restoreNamedSnapshot(name) {
        if (this._restoringSnapshot) return
        this._restoringSnapshot = true
        try {
            await this.restore(await platformBridge.readAppBackupSnapshot(name), name)
        } catch (error) {
            const msg = error?.code === 'SYNC_BACKUP_INCOMPLETE'
                ? t('syncV3.backupIncomplete', { count: (error.missingBlocks?.length || 0) + (error.missingEvents?.length || 0) || 1 })
                : (error?.message || String(error))
            this.dialogs.showToast(t('syncCtrl.syncFailedToast', { error: msg }), 'error')
        } finally {
            this._restoringSnapshot = false
        }
    }

    async restore(bytes, name) {
        const current = await this.repo.ensureMeta()
        const snapshot = await decodeAuthoritySnapshot(bytes)
        if (!await this.dialogs.showConfirmDialog(t('syncV3.restore'), t('syncV3.restorePrompt', { name }))) return
        const locked = await acquireSyncLock(current.libraryId, () => this.repo.restoreAuthority(snapshot, {
            expectedSource: current,
            projectionStores: db.V3_PROJECTION_STORES,
            projectionWriter: db.applyV3ProjectionsInTx
        }))
        if (!locked.acquired) throw new Error(t('syncV3.busy'))
        this.controller.app?.abortReaderForLibraryReplace?.({ broadcast: true })
        await applySyncSettingsMirror(await db.openDB())
        await this.controller.app.bookshelf.refreshBookshelf()
        this.dialogs.showToast(t('syncV3.restored'), 'success')
    }

    async exportDiagnostics() {
        const { library, entities, dirty, pending, objects, blocks } = await this.repo.snapshotAuthority()
        const { libraryId, libraryUid, endpointGeneration, bindingRevision, quarantinedStreams } = library
        const summary = {
            libraryId, libraryUid, endpointGeneration, bindingRevision: bindingRevision || 1,
            quarantinedStreams, appliedObjects: objects,
            maintenance: this.lastMaintenance?.bindingRevision === (bindingRevision || 1) ? this.lastMaintenance : null,
            count: { entities: entities.length, dirty: dirty.length, pending: pending.length, blocks: blocks.length }
        }
        download('linden-sync-diagnostics.json', JSON.stringify(summary, null, 2), 'application/json')
    }

    describeRecoveryItem(item, bookTitles = null) {
        const parsed = parseEntityKey(item.entityKey)
        const entityKind = item.entityKind || parsed.kind
        const kindKey = 'syncV3.kind.' + entityKind
        const translatedKind = t(kindKey)
        const kindLabel = translatedKind === kindKey ? '' : translatedKind
        const coreMeta = fieldValues(item.state, 'coreMeta')[0]?.value
        const anchor = fieldValues(item.state, 'anchor')[0]?.value
        const dataVal = fieldValues(item.state, 'data')[0]?.value
        const bookTitle = (item.bookId && bookTitles?.get?.(item.bookId)) || null
        let rawTitle = coreMeta?.title || coreMeta?.name || anchor?.text || anchor?.label || anchor?.chapterTitle || dataVal?.name || bookTitle
        if (entityKind === 'settings') {
            rawTitle = t('syncV3.kind.settings')
        } else if (entityKind === 'pdf_drawing') {
            const rawPage = parsed.subkey
            const pageNum = rawPage !== null && rawPage !== '' ? Number(rawPage) : NaN
            const pageText = Number.isFinite(pageNum) ? t('syncV3.conflictPage', { page: pageNum + 1 }) : ''
            rawTitle = [bookTitle || t('book.untitled'), pageText].filter(Boolean).join(' · ')
        } else if (!rawTitle) {
            rawTitle = kindLabel || item.bookId || parsed.generationId
        }
        const prefix = !item.live ? t('common.delete') : (kindLabel && rawTitle !== kindLabel ? kindLabel : '')
        const title = prefix ? prefix + ' · ' + truncateSnippet(rawTitle, 72) : truncateSnippet(rawTitle, 72)

        const note = fieldValues(item.state, 'note')[0]?.value
        let detail = typeof note === 'string' ? truncateSnippet(note, 240) : ''
        if (!detail && entityKind === 'settings' && item.live) {
            const merged = { ...(dataVal && typeof dataVal === 'object' ? dataVal : {}) }
            for (const dot of item.state?.P || []) {
                if (dot[2] && dot[2] !== 'data') {
                    try { merged[dot[2]] = JSON.parse(dot[3]) } catch (err) {
                        console.debug('[SyncV3] Skipping unreadable recovery field:', dot[2], err?.message || err)
                    }
                }
            }
            detail = describeSettingsCandidate({ candidates: [{ preview: merged }] }, merged)
        } else if (!detail && entityKind === 'chapter_translation' && item.live) {
            const tr = fieldValues(item.state, 'human')[0]?.value || fieldValues(item.state, 'machine')[0]?.value
            const text = tr?.translation || tr?.text || tr?.content
            if (typeof text === 'string') detail = truncateSnippet(text, 240)
        }
        const isDestructiveBookDelete = Boolean(!item.live && entityKind === 'book')
        return {
            title,
            meta: [bookTitle || kindLabel || entityKind, item.backupName].filter(Boolean).join(' · '),
            detail,
            isDestructiveBookDelete
        }
    }

    async applyRecoveryItem(item) {
        const res = await db.applySyncRecoveryItem(item)
        await applySyncSettingsMirror(await db.openDB())
        await this.controller.app.bookshelf.refreshBookshelf()
        this.dialogs.showToast(t(res?.orphaned ? 'syncV3.recoveryOrphaned' : 'syncV3.resolved'), res?.orphaned ? 'info' : 'success')
        return res
    }

    async dismissRecoveryItem(item) {
        await db.dismissSyncRecoveryItem(item)
        this.dialogs.showToast(t('syncV3.dismissedRecovery'), 'info')
        return { dismissed: true }
    }

    async reviewRecoveryItem(item, bookTitles = null) {
        const details = this.describeRecoveryItem(item, bookTitles)
        const rows = [
            {
                title: details.title,
                detail: details.isDestructiveBookDelete
                    ? [details.detail, t('syncV3.deleteBookRecoveryWarn')].filter(Boolean).join('\n')
                    : details.detail,
                actionLabel: t(details.isDestructiveBookDelete ? 'syncV3.confirmDeleteBookRecovery' : 'syncV3.applyRecovery'),
                value: 'apply'
            },
            {
                title: t('syncV3.dismissRecovery'),
                actionLabel: t('syncV3.dismissRecovery'),
                value: 'dismiss'
            }
        ]
        const action = await choose(t('syncV3.recover'), rows, details.meta)
        if (action === 'apply') await this.applyRecoveryItem(item)
        else if (action === 'dismiss') await this.dismissRecoveryItem(item)
    }

    async conflictCandidates(item) {
        if (item.kind === 'settings') return { field: item.field || 'data', candidates: item.candidates }
        const { generationId } = parseEntityKey(item.entityKey)
        const fields = item.kind === 'chapter_translation' ? ['human', 'machine']
            : (item.kind === 'book_asset' ? ['asset']
                : (item.kind === 'book' ? [item.field || 'customTitle'] : [item.field || 'branch']))
        const token = item.kind === 'highlight'
            ? await db.openHighlightEditorToken(generationId, fields)
            : await this.repo.openEditor(item.entityKey, fields)
        const field = fields.find(name => token?.baselineValues[name]?.length > 1)
        if (!field) return null
        const previewByDot = new Map((item.candidates || []).map(c => [`${c.actor}:${c.seq}`, c.preview]))
        const candidates = token.baselineValues[field].map(cand => {
            const preview = previewByDot.get(`${cand.actor}:${cand.seq}`)
            return preview ? { ...cand, preview } : cand
        })
        return { token, field, candidates }
    }

    async applyConflictCandidate(item, context, candidate) {
        const { token, field } = context
        const projection = { extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx, expectedScope: item.scope }
        if (item.kind === 'settings') {
            await this.repo.mutate([{
                entityKey: item.entityKey,
                patch: (state, row) => {
                    if (!row || row.stateRev !== item.stateRev) throw new Error(t('syncEngine.error.conflictOrStorage'))
                    return { patch: buildSettingsPatch(state, candidate.value, { resolveLegacy: field === 'data', resolveConflicts: true }) }
                }
            }], projection)
            await applySyncSettingsMirror(await db.openDB())
        } else {
            const patch = { [field]: ['put', candidate.value] }
            if (item.kind === 'highlight' && field === 'note') {
                await db.commitHighlightEditorToken(token, patch, { recordPatch: { note: candidate.value }, expectedScope: item.scope })
            } else {
                await this.repo.commitEditor(token, patch, projection)
            }
        }
        await this.controller.app.bookshelf.refreshBookshelf()
        this.dialogs.showToast(t('syncV3.resolved'), 'success')
    }

    async resolveConflict() {
        const [result, recovery] = await Promise.all([queryActiveConflicts(this.repo), db.getSyncOrphanRecovery()])
        const { conflicts, bookTitles, highlightById } = result
        const recovered = recovery.recoverable || []
        if (!conflicts.length && !recovered.length) return this.dialogs.showToast(t('syncV3.noConflicts'), 'info')

        const describeConflict = item => {
            const parts = [t('syncV3.kind.' + item.kind)]
            if (item.kind !== 'settings') parts.push(bookTitles.get(item.bookId) || t('book.untitled'))
            if (item.kind === 'pdf_drawing' && Number.isFinite(item.pageIndex)) {
                parts.push(t('syncV3.conflictPage', { page: item.pageIndex + 1 }))
            } else if (item.kind === 'chapter_translation' && item.paragraphId) {
                parts.push(t('syncV3.conflictParagraph', { id: item.paragraphId }))
            }
            const hl = item.annotationId ? highlightById.get(item.annotationId) : null
            const count = t('syncV3.conflictCount', { count: item.candidates?.length || 2 })
            const preview = (item.candidates || []).slice(0, 2)
                .map(candidate => truncateSnippet(describeConflictCandidate(item, item.field, candidate), 96))
                .join('\n')
            return {
                title: parts.join(' · '),
                meta: hl?.text ? count + ' · “' + truncateSnippet(hl.text, 72) + '”' : count,
                detail: preview,
                actionLabel: t('syncV3.reviewItem'),
                value: item
            }
        }

        const rows = [...conflicts.map(describeConflict), ...recovered.map(item => ({
            ...this.describeRecoveryItem(item, bookTitles), actionLabel: t('syncV3.reviewItem'), value: item
        }))]
        const item = rows.length === 1 ? rows[0].value : await choose(t('syncV3.conflicts'), rows, t('syncV3.conflictChooseDesc'))
        if (!item) return
        if (item.kind.startsWith('recoverable_')) return await this.reviewRecoveryItem(item, bookTitles)
        const context = await this.conflictCandidates(item)
        if (!context) return this.dialogs.showToast(t('syncV3.noConflicts'), 'info')
        const chosen = await choose(t('syncV3.conflicts'), context.candidates.map((candidate, index) => ({
            title: t('syncV3.candidateLabel', { count: index + 1 }),
            actionLabel: t('syncV3.useCandidate', { count: index + 1 }),
            detail: describeConflictCandidate(item, context.field, candidate),
            value: candidate
        })), describeConflict(item).title + ' — ' + t('syncV3.candidateChooseDesc'))
        if (chosen) await this.applyConflictCandidate(item, context, chosen)
    }
}

export async function renderFailedBookUploadsSection(body, beforeEl, { repo, syncController, bindAction }) {
    if (!repo || typeof indexedDB === 'undefined') return
    const database = await db.openDB()
    const core = await repo.ensureMeta()
    const summary = await getBookUploadSummary(database, core)
    if (!summary.failedJobs.length) return
    const section = document.createElement('div')
    section.className = 'setting-section dset-sync-failed-uploads'
    const heading = document.createElement('h2')
    heading.className = 'setting-title'
    heading.textContent = t('syncV3.failedUploads', { count: summary.failedJobs.length })
    section.appendChild(heading)
    for (const job of summary.failedJobs) {
        const book = await db.getBook(job.bookId).catch(() => null)
        const rowEl = document.createElement('article')
        rowEl.className = 'dset-preset-row dset-conflict-row'
        const meta = document.createElement('div')
        meta.className = 'dset-preset-meta'
        const titleEl = document.createElement('div')
        titleEl.className = 'dset-conflict-title'
        titleEl.textContent = book?.title || job.bookId
        const errEl = document.createElement('div')
        errEl.className = 'dset-preset-status-line'
        errEl.textContent = job.lastError || t('syncV3.pendingSync')
        meta.append(titleEl, errEl)
        const actions = document.createElement('div')
        actions.className = 'dset-recovery-actions'
        const retryBtn = document.createElement('button')
        retryBtn.type = 'button'
        retryBtn.className = 'btn-secondary-action'
        retryBtn.textContent = t('syncV3.retryUpload')
        const dismissBtn = document.createElement('button')
        dismissBtn.type = 'button'
        dismissBtn.className = 'btn-secondary-action'
        dismissBtn.textContent = t('syncV3.dismissUpload')
        bindAction(retryBtn, async () => {
            await retryFailedBookUpload(database, core, job.id)
            if (syncController?.triggerManualSync) await syncController.triggerManualSync()
        })
        bindAction(dismissBtn, async () => {
            await dismissFailedBookUpload(database, core, job.id)
        })
        actions.append(retryBtn, dismissBtn)
        rowEl.append(meta, actions)
        section.appendChild(rowEl)
    }
    if (beforeEl && beforeEl.parentNode === body) body.insertBefore(section, beforeEl)
    else body.appendChild(section)
}
