import * as db from '../db.js'
import { platformBridge } from '../platformBridge.js'
import { t } from '../i18n.js'
import { getV3SyncEngine } from '../syncEngine.js'
import { acquireSyncLock } from './locks.js'
import { parseEntityKey } from './kernel.js'
import { sha256Hex } from './codec.js'
import { decodeAuthoritySnapshot, encodeAuthoritySnapshot, nativeSnapshotWriter, recoverNewEpoch, rotateEpoch } from './migration.js'

function download(name, body, type) {
    const url = URL.createObjectURL(new Blob([body], { type }))
    const link = document.createElement('a')
    link.href = url
    link.download = name
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function choose(title, rows, description = '') {
    return new Promise(resolve => {
        const dialog = document.createElement('dialog')
        dialog.setAttribute('aria-label', title)
        dialog.style.cssText = 'max-width:min(42rem,90vw);max-height:80vh;padding:1.25rem'
        const heading = document.createElement('h2')
        heading.textContent = title
        dialog.append(heading)
        if (description) {
            const paragraph = document.createElement('p')
            paragraph.textContent = description
            dialog.append(paragraph)
        }
        let picked = null
        for (const row of rows) {
            const button = document.createElement('button')
            button.type = 'button'
            button.className = 'btn-secondary-action'
            button.textContent = row.title
            button.addEventListener('click', () => { picked = row.value; dialog.close() })
            dialog.append(button)
            if (row.detail) {
                const detail = document.createElement('pre')
                detail.style.cssText = 'white-space:pre-wrap;max-height:8rem;overflow:auto'
                detail.textContent = row.detail
                dialog.append(detail)
            }
        }
        const cancel = document.createElement('button')
        cancel.type = 'button'
        cancel.className = 'btn-secondary-action'
        cancel.textContent = t('syncV3.close')
        cancel.addEventListener('click', () => dialog.close())
        dialog.append(cancel)
        dialog.addEventListener('close', () => { dialog.remove(); resolve(picked) }, { once: true })
        document.body.append(dialog)
        dialog.showModal()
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
            if (input) events.on(input, 'change', () => run(() => this.repo.setSyncOptions({ selectiveSync: { [lane]: input.checked } })))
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
        if (file) events.on(file, 'change', () => run(async () => {
            const selected = file.files?.[0]
            file.value = ''
            if (selected) await this.restore(new Uint8Array(await selected.arrayBuffer()), selected.name)
        }))
    }

    async refresh(providerType) {
        if (typeof indexedDB === 'undefined') return
        const core = await this.repo.ensureMeta()
        const find = id => document.getElementById('sync-v3-' + id)
        const checkbox = id => /** @type {HTMLInputElement} */ (find(id))
        for (const lane of ['trans', 'ink']) {
            const input = checkbox(lane)
            if (input) input.checked = core.selectiveSync?.[lane] !== false
        }
        const cleanup = checkbox('cleanup')
        if (cleanup) {
            cleanup.disabled = providerType === 'local_folder'
            cleanup.checked = !cleanup.disabled && core.autoCleanup !== false
        }
        const actor = /** @type {HTMLSelectElement} */ (find('actor'))
        if (actor) actor.value = core.actorMode || 'normal'
        if (find('list')) find('list').hidden = !platformBridge.isTauri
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
        const name = await choose(t('syncV3.localBackups'), list.map(entry => ({ title: entry.name, value: entry.name })))
        if (name) await this.restore(await platformBridge.readAppBackupSnapshot(name), name)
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
        const conflict = await choose(t('syncV3.conflicts'), conflicts.map(item => ({
            title: t('syncV3.kind.' + item.kind) + ' · ' + (item.bookId || parseEntityKey(item.entityKey).generationId),
            value: item
        })))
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
        const chosen = await choose(t('syncV3.conflicts'), candidates.map((candidate, index) => ({
            title: t('syncV3.useCandidate', { count: index + 1 }),
            detail: typeof candidate.value === 'string' ? candidate.value : JSON.stringify(candidate.value, null, 2),
            value: candidate
        })))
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
