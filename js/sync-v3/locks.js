// IndexedDB arbitrates fallback leases atomically. BroadcastChannel wakes
// waiters when another window releases the lock.

const databases = new WeakMap()
const localLocks = new Map()
const storeName = 'leases'

function openLeaseDatabase(indexedDB) {
    if (!databases.has(indexedDB)) {
        const opened = new Promise((resolve, reject) => {
            const request = indexedDB.open('LindenLeafSyncLocks', 1)
            request.onupgradeneeded = () => request.result.createObjectStore(storeName, { keyPath: 'name' })
            request.onerror = () => reject(request.error)
            request.onsuccess = () => resolve(request.result)
        })
        databases.set(indexedDB, opened)
        opened.catch(() => databases.delete(indexedDB))
    }
    return databases.get(indexedDB)
}

function changeLease(db, name, owner, ttl, action) {
    return new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite')
        const store = tx.objectStore(storeName)
        const request = store.get(name)
        let changed = false
        request.onsuccess = () => {
            const current = request.result
            const now = Date.now()
            if (action === 'release') {
                if (current?.owner !== owner) return
                store.delete(name)
            } else {
                const active = current?.expiresAt > now
                if (action === 'claim' ? active : !active || current.owner !== owner) return
                store.put({ name, owner, expiresAt: now + ttl })
            }
            changed = true
        }
        tx.onabort = () => reject(tx.error || new Error('Sync lease transaction aborted'))
        tx.oncomplete = () => resolve(changed)
    })
}

function waitForLease(channel, delay) {
    return new Promise(resolve => {
        const done = () => {
            clearTimeout(timer)
            channel?.removeEventListener('message', done)
            resolve()
        }
        const timer = setTimeout(done, delay)
        channel?.addEventListener('message', done, { once: true })
    })
}

async function withLocalLock(name, fn, ifAvailable) {
    while (localLocks.has(name)) {
        if (ifAvailable) return { acquired: false, reason: 'busy_local' }
        await localLocks.get(name)
    }
    /** @type {(() => void) | undefined} */
    let release
    localLocks.set(name, new Promise(resolve => { release = () => resolve(undefined) }))
    try {
        return { acquired: true, value: await fn({ assertHeld: async () => {} }) }
    } finally {
        localLocks.delete(name)
        release?.()
    }
}

export async function acquireSyncLock(libraryId, fn, options = {}) {
    const lockName = `linden_ll3_sync_${String(libraryId || 'default')}`
    const ifAvailable = options.ifAvailable !== false
    const locks = options.navigatorLocks === undefined ? globalThis.navigator?.locks : options.navigatorLocks
    if (locks?.request) {
        return await locks.request(lockName, { mode: 'exclusive', ifAvailable }, async lock => {
            if (!lock) return { acquired: false, reason: 'busy' }
            return { acquired: true, value: await fn({ assertHeld: async () => {} }) }
        })
    }

    const indexedDB = options.indexedDB === undefined ? globalThis.indexedDB : options.indexedDB
    if (!indexedDB) return await withLocalLock(lockName, fn, ifAvailable)

    const db = await openLeaseDatabase(indexedDB)
    const owner = options.ownerId || Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-')
    const ttl = Math.max(3000, Number(options.leaseTtlMs) || 45000)
    const Broadcast = options.BroadcastChannel === undefined ? globalThis.BroadcastChannel : options.BroadcastChannel
    let channel
    try {
        if (Broadcast) channel = new Broadcast(lockName)
    } catch (error) {
        console.warn('[Sync] BroadcastChannel unavailable; waiting by lease polling', error)
    }

    let claimed = false
    let renewal
    const lease = new AbortController()
    const assertHeld = async () => {
        lease.signal.throwIfAborted()
        try {
            if (!await changeLease(db, lockName, owner, ttl, 'renew')) throw new Error('Sync lease expired')
        } catch (error) {
            lease.abort(error)
            throw error
        }
    }
    try {
        do {
            claimed = await changeLease(db, lockName, owner, ttl, 'claim')
            if (!claimed && ifAvailable) return { acquired: false, reason: 'busy_lease' }
            if (!claimed) await waitForLease(channel, ttl / 3)
        } while (!claimed)

        renewal = setInterval(() => {
            assertHeld().catch(() => clearInterval(renewal))
        }, ttl / 3)
        const value = await fn({ signal: lease.signal, assertHeld })
        lease.signal.throwIfAborted()
        return { acquired: true, value }
    } finally {
        clearInterval(renewal)
        try {
            if (claimed && await changeLease(db, lockName, owner, ttl, 'release')) channel?.postMessage('released')
        } finally {
            channel?.close()
        }
    }
}
