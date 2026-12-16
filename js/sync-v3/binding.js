// js/sync-v3/binding.js
// Explicit single-DB library binding coordinator and immutable sync session guard.

import { acquireSyncLock } from './locks.js'
import { parseLibraryIdentityDoc, writeRemoteLibraryIdentity } from './endpoint.js'


export function createScopeChangedError(message = 'Synchronization scope or binding changed') {
    return Object.assign(new Error(message), { code: 'SYNC_SCOPE_CHANGED' })
}

export class BindingCoordinator {
    constructor() {
        this._activeSessions = new Set()
    }

    registerSession(abortController) {
        this._activeSessions.add(abortController)
        return () => this._activeSessions.delete(abortController)
    }

    abortActiveSessions(reason = 'binding_changed') {
        for (const ac of [...this._activeSessions]) {
            try {
                ac.abort(reason)
            } catch (err) {
                console.warn('[binding] Could not abort session:', err?.message || err)
            }
        }
        this._activeSessions.clear()
    }
}

export const bindingCoordinator = new BindingCoordinator()

export function isActiveBinding(core, expected = null) {
    if (!core) return false
    if (!expected) return true
    if (expected.libraryId && core.libraryId !== expected.libraryId) return false
    if (expected.libraryUid && core.libraryUid !== expected.libraryUid) return false
    if (expected.endpointGeneration && core.endpointGeneration !== expected.endpointGeneration) return false
    if (expected.bindingRevision != null && (core.bindingRevision || 1) !== expected.bindingRevision) return false
    return true
}

export function matchesActiveScope(core, scope) {
    return Boolean(core && !core.pendingBinding && scope?.libraryId && scope.endpointGeneration &&
        core.bindingRevision === scope.bindingRevision &&
        (scope.epoch == null || core.epoch === scope.epoch) && isActiveBinding(core, scope))
}

export function assertActiveBinding(core, expected = null, message = 'Synchronization scope or binding changed') {
    if (!isActiveBinding(core, expected)) {
        throw createScopeChangedError(message)
    }
}

export async function discoverRemoteLibraries({ storeFactory, preferredLibraryId }) {
    const store = storeFactory(preferredLibraryId)
    const rows = await store.listLibraries()
    const libraries = new Map()
    const invalidDirectories = []
    for (const row of rows || []) {
        if (row?.invalid || !row?.hasIdentityFile) {
            invalidDirectories.push({
                libraryId: row?.libraryId || null,
                reason: row?.reason || 'missing_identity'
            })
            continue
        }
        const doc = parseLibraryIdentityDoc(row)
        if (!doc || doc.libraryUid !== doc.libraryId) {
            invalidDirectories.push({
                libraryId: row?.libraryId || null,
                reason: 'invalid_identity'
            })
            continue
        }
        libraries.set(doc.libraryId, doc)
    }
    return {
        libraries: [...libraries.values()],
        invalidDirectories,
        hasInvalidDirectories: invalidDirectories.length > 0,
        ambiguous: libraries.size > 1
    }
}

async function verifyTarget(store, libraryId, create) {
    const read = async () => {
        const raw = await store.readLibraryIdentity()
        if (raw == null) return false
        const doc = parseLibraryIdentityDoc(raw)
        if (doc?.libraryId !== libraryId || doc.libraryUid !== libraryId) {
            throw createScopeChangedError('Unexpected library identity')
        }
        return true
    }
    if (await read()) return
    if (!create) throw createScopeChangedError('Selected library is no longer available')
    await writeRemoteLibraryIdentity({ store, doc: { libraryId, libraryUid: libraryId } })
    if (!await read()) throw new Error('Remote identity not yet visible')
}

export async function activateLibraryBinding({
    repo, storeFactory, endpointGeneration, selectedLibraryUid = null,
    mode = 'foreign_merge',
    ticket = null, prepareImport = null, stageRemoteLibrary = null, coordinator = bindingCoordinator
}) {
    const before = ticket || await repo.beginBinding(endpointGeneration, await repo.ensureMeta())
    if (!ticket) coordinator.abortActiveSessions('binding_change')
    try {
        if (!selectedLibraryUid) {
            const discovery = await discoverRemoteLibraries({ storeFactory, preferredLibraryId: before.libraryId })
            const live = await repo.ensureMeta()
            if (!live.pendingBinding || live.bindingRevision !== before.bindingRevision) throw createScopeChangedError()
            return { ...discovery, switched: false, needsLibraryChoice: true, ticket: before }
        }
        const create = selectedLibraryUid === '__new__'
        const libraryId = create ? before.libraryId : selectedLibraryUid
        const foreign = libraryId !== before.libraryId
        const foreignMode = mode === 'replace_library' ? 'replace_library' : 'foreign_merge'
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(libraryId)) throw createScopeChangedError()
        if (foreign && typeof prepareImport !== 'function') throw createScopeChangedError('Explicit import required')
        await repo.selectBindingTarget(before, endpointGeneration, libraryId, foreign ? (foreignMode === 'replace_library' ? 'replace' : 'import') : 'connect')
        if (foreign) await prepareImport()
        const lock = await acquireSyncLock(before.libraryId, async () => {
            const live = await repo.ensureMeta()
            if (!live.pendingBinding || live.bindingRevision !== before.bindingRevision ||
                live.pendingBinding.endpointGeneration !== endpointGeneration) throw createScopeChangedError()
            const store = storeFactory(libraryId)
            await verifyTarget(store, libraryId, create)
            if (foreign) {
                if (live.pendingBinding.sourceChanged || !stageRemoteLibrary) throw createScopeChangedError()
                const staged = await stageRemoteLibrary(store, endpointGeneration)
                await verifyTarget(store, libraryId, false)
                return repo.switchEndpoint(endpointGeneration, {
                    staged,
                    mode: foreignMode, ticket: before,
                    targetLibraryId: libraryId, targetLibraryUid: libraryId
                })
            }
            return repo.commitConnection(before, { libraryId, libraryUid: libraryId, endpointGeneration })
        }, { ifAvailable: false })
        if (!lock.acquired) throw createScopeChangedError('Binding is busy')
        return lock.value
    } catch (error) {
        await repo.cancelBinding(before.bindingRevision)
        throw error
    }
}

export async function openSyncSession({
    repo,
    expectedBinding = null,
    provider = null,
    store = null,
    coordinator = bindingCoordinator
} = {}) {
    if (!repo) throw new Error('repo is required for openSyncSession')
    const core = await repo.ensureMeta()
    if (core.pendingBinding) throw createScopeChangedError()
    assertActiveBinding(core, expectedBinding, 'Cannot open sync session: active binding mismatch')

    const abortController = new AbortController()
    const unregister = coordinator.registerSession(abortController)
    const pinned = Object.freeze({
        libraryId: core.libraryId,
        libraryUid: core.libraryUid || null,
        endpointGeneration: core.endpointGeneration,
        bindingRevision: core.bindingRevision || 1,
        epoch: core.epoch || 1
    })

    return {
        ...pinned,
        provider,
        store,
        signal: abortController.signal,
        assertActive(meta = null) {
            if (abortController.signal.aborted) {
                throw createScopeChangedError('Sync session aborted due to binding switch')
            }
            if (meta) assertActiveBinding(meta, pinned)
        },
        close() {
            unregister()
        }
    }
}
