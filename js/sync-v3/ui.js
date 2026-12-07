import * as db from '../db.js'
import { platformBridge } from '../platformBridge.js'
import { getLocale, t } from '../i18n.js'
import { getV3SyncEngine } from '../syncEngine.js'
import { acquireSyncLock } from './locks.js'
import { parseEntityKey } from './kernel.js'
import { sha256Hex } from './codec.js'
import { decodeAuthoritySnapshot, encodeAuthoritySnapshot, nativeSnapshotWriter, recoverNewEpoch, rotateEpoch } from './migration.js'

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

function formatCandidateDetail(kind, field, value) {
    if (typeof value === 'string') return value
    if (value && typeof value === 'object') {
        if (kind === 'chapter_translation') {
            const text = value.translation || value.text || value.content
            if (typeof text === 'string' && text.trim()) return text
        }
        if (kind === 'pdf_drawing') {
            if (value.cleared) return t('syncV3.conflictCleared')
            const count = Array.isArray(value.strokes) ? value.strokes.length
                : Array.isArray(value.events) ? value.events.length
                : Number.isFinite(value.strokeCount) ? value.strokeCount : null
            if (count != null) return t('syncV3.conflictStrokes', { count })
        }
        if (kind === 'highlight' && field === 'anchor') {
            const parts = []
            if (value.chapterTitle) parts.push(String(value.chapterTitle))
            if (Number.isFinite(value.pageIndex)) parts.push(t('syncV3.conflictPage', { page: value.pageIndex + 1 }))
            if (value.text) parts.push(`“${truncateSnippet(value.text, 240)}”`)
            if (parts.length) return parts.join('\n')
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

    bind(events) {
        const find = id => document.getElementById('sync-v3-' + id)
        const checkbox = id => /** @type {HTMLInputElement} */ (find(id))
        const run = async task => {
            try { await task() } catch (error) {
                if (error.name !== 'AbortError') this.dialogs.showToast(t('syncCtrl.syncFailedToast', { error: error.message }), 'error')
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
        if (cleanup) events.on(cleanup, 'change', () => run(() => this.repo.setSyncOptions({ autoCleanup: cleanup.checked })))
        const actor = /** @type {HTMLSelectElement} */ (find('actor'))
        if (actor) events.on(actor, 'change', () => run(() => this.repo.setActorMode(actor.value)))
        const actions = {
            export: () => this.exportBackup(),
            list: () => this.restoreSaved(),
            diagnostics: () => this.exportDiagnostics(),
            conflicts: () => this.resolveConflict(),
            rotate: () => this.rotate()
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

    async refresh(providerType) {
        const seq = (this._refreshSeq = (this._refreshSeq || 0) + 1)
        const find = id => document.getElementById('sync-v3-' + id)
        const checkbox = id => /** @type {HTMLInputElement} */ (find(id))
        const cleanup = checkbox('cleanup')
        if (cleanup) {
            cleanup.disabled = providerType === 'local_folder'
            if (cleanup.disabled) cleanup.checked = false
        }
        if (find('list')) find('list').hidden = !platformBridge.isTauri
        if (typeof indexedDB === 'undefined') return
        const core = await this.repo.ensureMeta()
        if (seq !== this._refreshSeq) return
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
        this.controller.app.appearance?.desktopSettingsPage?.refreshSyncDashboard?.()
    }

    async exportBackup() {
        const { bytes, digest } = await encodeAuthoritySnapshot(await this.repo.snapshotAuthority())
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
            this.dialogs.showToast(t('syncCtrl.syncFailedToast', { error: error?.message || String(error) }), 'error')
        } finally {
            this._restoringSnapshot = false
        }
    }

    async restore(bytes, name) {
        const snapshot = await decodeAuthoritySnapshot(bytes)
        if (!await this.dialogs.showConfirmDialog(t('syncV3.restore'), t('syncV3.restorePrompt', { name }))) return
        const current = await this.repo.ensureMeta()
        const locked = await acquireSyncLock(current.libraryId, () => this.repo.restoreAuthority(snapshot, {
            projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx,
            allowOlder: snapshot.library.epoch < current.epoch
        }))
        if (!locked.acquired) throw new Error(t('syncV3.busy'))
        await this.controller.app.bookshelf.refreshBookshelf()
        this.dialogs.showToast(t('syncV3.restored'), 'success')
    }

    async exportDiagnostics() {
        const { library, entities, dirty, pending, objects, blocks } = await this.repo.snapshotAuthority()
        const { libraryId, epoch, endpointGeneration, quarantinedStreams } = library
        const summary = {
            libraryId, epoch, endpointGeneration, quarantinedStreams, appliedObjects: objects,
            count: { entities: entities.length, dirty: dirty.length, pending: pending.length, blocks: blocks.length }
        }
        download('linden-sync-diagnostics.json', JSON.stringify(summary, null, 2), 'application/json')
    }

    async resolveConflict() {
        const projection = await this.repo.projectAll(db.V3_PROJECTION_STORES, db.applyV3ProjectionsInTx)
        const conflicts = projection.conflicts.filter(item => ['highlight', 'chapter_translation', 'pdf_drawing'].includes(item.kind))
        if (!conflicts.length) return this.dialogs.showToast(t('syncV3.noConflicts'), 'info')

        const bookTitles = new Map()
        for (const book of projection.booksMeta || []) {
            if (book?.id && book?.title) bookTitles.set(book.id, book.title)
        }
        try {
            const localBooks = await db.getAllBooks()
            for (const book of localBooks || []) {
                if (book?.id && book?.title && !bookTitles.has(book.id)) bookTitles.set(book.id, book.title)
            }
        } catch (error) {
            console.debug('[SyncV3] Could not load book titles for conflict list:', error)
        }

        const highlightById = new Map()
        for (const hl of projection.highlights || []) {
            if (hl?.id) highlightById.set(hl.id, hl)
        }

        const describeConflict = item => {
            const kindLabel = t('syncV3.kind.' + item.kind)
            const bookTitle = (item.bookId && bookTitles.get(item.bookId)) || t('book.untitled')
            const parts = [kindLabel, bookTitle]
            if (item.kind === 'pdf_drawing' && Number.isFinite(item.pageIndex)) {
                parts.push(t('syncV3.conflictPage', { page: item.pageIndex + 1 }))
            } else if (item.kind === 'chapter_translation' && item.paragraphId) {
                parts.push(t('syncV3.conflictParagraph', { id: item.paragraphId }))
            }
            const hl = item.annotationId ? highlightById.get(item.annotationId) : null
            const metaParts = [t('syncV3.conflictCount', { count: item.candidates?.length || 2 })]
            if (hl?.text) metaParts.push(`“${truncateSnippet(hl.text, 72)}”`)
            const preview = (item.candidates || [])
                .slice(0, 2)
                .map((cand, idx) => `${t('syncV3.candidateLabel', { count: idx + 1 })}: ${truncateSnippet(formatCandidateDetail(item.kind, item.field, cand?.value), 96)}`)
                .join('\n')
            return {
                title: parts.join(' · '),
                meta: metaParts.join(' · '),
                detail: preview,
                actionLabel: t('syncV3.reviewItem'),
                value: item
            }
        }

        const conflict = conflicts.length === 1
            ? conflicts[0]
            : await choose(t('syncV3.conflicts'), conflicts.map(describeConflict), t('syncV3.conflictChooseDesc'))
        if (!conflict) return

        const parsed = parseEntityKey(conflict.entityKey)
        const fields = conflict.kind === 'chapter_translation' ? ['human', 'machine'] : [conflict.field || 'branch']
        const token = conflict.kind === 'highlight'
            ? await db.openHighlightEditorToken(parsed.generationId, fields)
            : await this.repo.openEditor(conflict.entityKey, fields)
        if (!token) throw new Error(t('syncV3.noConflicts'))
        const field = fields.find(name => token.baselineValues[name]?.length > 1)
        if (!field) return this.dialogs.showToast(t('syncV3.noConflicts'), 'info')
        const candidates = token.baselineValues[field]
        const context = describeConflict(conflict)
        const candidateDesc = [context.title, context.meta, t('syncV3.candidateChooseDesc')].filter(Boolean).join(' — ')
        const chosen = await choose(t('syncV3.conflicts'), candidates.map((candidate, index) => ({
            title: t('syncV3.candidateLabel', { count: index + 1 }),
            actionLabel: t('syncV3.useCandidate', { count: index + 1 }),
            detail: formatCandidateDetail(conflict.kind, field, candidate.value),
            value: candidate
        })), candidateDesc)
        if (!chosen) return
        const patch = { [field]: ['put', chosen.value] }
        if (conflict.kind === 'highlight' && field === 'note') {
            await db.commitHighlightEditorToken(token, patch, { recordPatch: { note: chosen.value } })
        } else {
            await this.repo.commitEditor(token, patch, {
                extraStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
            })
        }
        await this.controller.app.bookshelf.refreshBookshelf()
        this.dialogs.showToast(t('syncV3.resolved'), 'success')
    }

    async rotate() {
        const config = this.controller.syncConfig
        if (!config?.enabled) throw new Error(t('syncCtrl.needProviderConfig'))
        const confirmed = await this.dialogs.showConfirmDialog(t('syncV3.rotate'), t('syncV3.rotatePrompt'))
        if (!confirmed || !(await this.controller.prepareFirstSync(config, { isManual: true })).shouldProceed) return
        const writer = await verifiedWriter()
        const engine = await getV3SyncEngine(config)
        const result = await rotateEpoch(this.repo, options => engine.sync(options), writer)
        this.dialogs.showToast(t(result.sealed ? 'syncV3.epochReady' : 'syncV3.epochPending', { epoch: result.epoch }), 'info')
    }

    async recover(epoch) {
        if (!await this.dialogs.showConfirmDialog(t('syncV3.recover'), t('syncV3.recoverPrompt', { epoch }))) return
        const writer = await verifiedWriter()
        const engine = await getV3SyncEngine(this.controller.syncConfig)
        const result = await recoverNewEpoch(this.repo, epoch, options => engine.sync(options), writer, {
            projectionStores: db.V3_PROJECTION_STORES, projectionWriter: db.applyV3ProjectionsInTx
        })
        this.dialogs.showToast(t(result.restored ? 'syncV3.restored' : 'syncV3.backupSaved', { name: result.backupName }), 'info')
        await this.controller.app.bookshelf.refreshBookshelf()
    }
}
