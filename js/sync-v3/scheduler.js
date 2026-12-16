// js/sync-v3/scheduler.js
// Single-flight coalesced sync scheduler and locked upload queue drain helper.

import { acquireSyncLock } from './locks.js'

export function createSyncScheduler({ acquireLock = acquireSyncLock } = {}) {
    const activeSyncs = new Map()
    const activeDrains = new Map()

    function enqueueRun(entry, taskFn, options) {
        return new Promise((resolve, reject) => {
            const waiter = { resolve, reject }
            const hotOnly = Boolean(options?.hotOnly)
            const force = Boolean(options?.force)
            const bookGen = hotOnly ? (options?.bookGen || null) : null
            const constraintKey = options?.constraintKey ? String(options.constraintKey) : 'default'
            const q = entry.queue

            if (!hotOnly) {
                const matching = q.filter(item => item.constraintKey === constraintKey)
                const kept = q.filter(item => item.constraintKey !== constraintKey)
                const subsumedWaiters = matching.flatMap(item => item.waiters)
                const mergedForce = force || matching.some(item => item.force)
                q.length = 0
                q.push(...kept, {
                    hotOnly: false,
                    force: mergedForce,
                    bookGen: null,
                    constraintKey,
                    taskFn,
                    options: { ...options, hotOnly: false, force: mergedForce, bookGen: null, constraintKey },
                    waiters: [...subsumedWaiters, waiter]
                })
                return
            }

            const coldItem = q.find(item => !item.hotOnly && item.constraintKey === constraintKey)
            if (coldItem) {
                coldItem.force = coldItem.force || force
                coldItem.options = { ...coldItem.options, force: coldItem.force }
                coldItem.waiters.push(waiter)
                return
            }

            const sameTarget = q.find(item => item.hotOnly && item.bookGen === bookGen && item.constraintKey === constraintKey)
            if (sameTarget) {
                sameTarget.force = sameTarget.force || force
                sameTarget.taskFn = taskFn
                sameTarget.options = { ...options, force: sameTarget.force, constraintKey }
                sameTarget.waiters.push(waiter)
                return
            }

            q.push({
                hotOnly: true,
                force,
                bookGen,
                constraintKey,
                taskFn,
                options: { ...options, constraintKey },
                waiters: [waiter]
            })
        })
    }

    function startSyncPump(key, entry) {
        if (entry.running) return
        entry.running = true
        void (async () => {
            try {
                while (entry.queue.length > 0) {
                    const next = entry.queue.shift()
                    try {
                        const result = await next.taskFn(next.options)
                        for (const w of next.waiters) w.resolve(result)
                    } catch (err) {
                        for (const w of next.waiters) w.reject(err)
                    }
                }
            } finally {
                entry.running = false
                if (entry.queue.length === 0) activeSyncs.delete(key)
                else startSyncPump(key, entry)
            }
        })()
    }

    function scheduleSync(scopeKey, taskFn, options = {}) {
        const key = String(scopeKey || 'linden')
        let entry = activeSyncs.get(key)
        if (!entry) {
            entry = { running: false, queue: [] }
            activeSyncs.set(key, entry)
        }
        const promise = enqueueRun(entry, taskFn, options)
        startSyncPump(key, entry)
        return promise
    }

    function startDrainPump(key, entry) {
        if (entry.running) return
        entry.running = true
        void (async () => {
            try {
                while (entry.current) {
                    const batch = entry.current
                    entry.current = null
                    entry.activeWaiters = batch.waiters
                    try {
                        const locked = await acquireLock(key, async lock => await batch.taskFn(lock))
                        const result = locked.acquired
                            ? locked.value
                            : { completed: 0, paused: 0, failed: 0, deferred: 0, remaining: 0, busy: true }
                        entry.activeWaiters = null
                        for (const w of batch.waiters) w.resolve(result)
                    } catch (err) {
                        entry.activeWaiters = null
                        for (const w of batch.waiters) w.reject(err)
                    }
                    if (entry.next) {
                        entry.current = entry.next
                        entry.next = null
                    }
                }
            } finally {
                entry.running = false
                if (!entry.current && !entry.next) activeDrains.delete(key)
                else {
                    if (!entry.current && entry.next) {
                        entry.current = entry.next
                        entry.next = null
                    }
                    startDrainPump(key, entry)
                }
            }
        })()
    }

    function drainUploads(scopeKey, taskFn, { rescan = false } = {}) {
        const key = `${String(scopeKey || 'linden')}:upload`
        let entry = activeDrains.get(key)
        if (!entry) {
            entry = { running: false, current: null, next: null, activeWaiters: null }
            activeDrains.set(key, entry)
        }
        return new Promise((resolve, reject) => {
            const waiter = { resolve, reject }
            if (!entry.running && !entry.current) {
                entry.current = { taskFn, waiters: [waiter] }
                entry.activeWaiters = entry.current.waiters
                startDrainPump(key, entry)
                return
            }
            if (rescan) {
                if (!entry.next) entry.next = { taskFn, waiters: [waiter] }
                else {
                    entry.next.taskFn = taskFn
                    entry.next.waiters.push(waiter)
                }
                return
            }
            if (entry.current) {
                entry.current.waiters.push(waiter)
            } else if (entry.activeWaiters) {
                entry.activeWaiters.push(waiter)
            } else {
                entry.current = { taskFn, waiters: [waiter] }
                entry.activeWaiters = entry.current.waiters
                startDrainPump(key, entry)
            }
        })
    }

    return { scheduleSync, drainUploads }
}
