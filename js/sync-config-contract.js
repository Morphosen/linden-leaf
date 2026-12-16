/**
 * sync-config-contract.js
 * Shared config field security & storage key contract for Cloud Sync and Backup/Restore.
 * Prevents drift between syncEngine.js and backup-service.js on excluded credential keys.
 */

export const SYNC_SENSITIVE_CONFIG_KEYS = Object.freeze([
    'ttsApiKey',
    'apiKey',
    'secret',
    'password',
    'token',
    'auth',
    'privateKey',
    'dictStoragePath',
    'customDirectory',
    'ttsOfflineEndpoint',
])

const SENSITIVE_KEY_SET_LOWER = new Set(SYNC_SENSITIVE_CONFIG_KEYS.map(k => k.toLowerCase()))

export const SYNC_STORAGE_KEYS = Object.freeze({
    readingPresets: 'linden_reading_presets_v1',
    customPalette: 'linden_custom_semantic_palette_v1',
    userName: 'linden_user_name',
    bookSettingsPrefix: 'linden_book_settings_',
    advancedConfig: 'linden_advanced_settings_config',
    legacyAdvancedConfig: 'linden_advanced_settings',
})

export function getSyncStatusSummary(config = {}) {
    const { lastSyncStatus, lastSyncTime, lastCompleteSyncAt, lastAttemptAt } = config
    const completeAt = lastCompleteSyncAt || (lastSyncStatus === 'success' ? lastSyncTime : null)
    const attemptAt = lastAttemptAt || lastSyncTime || null
    let state = config.syncState
    if (!state) {
        if (lastSyncStatus === 'error') state = 'error'
        else if (lastSyncStatus === 'pending' || lastSyncStatus === 'partial') state = 'partial'
        else if (completeAt) state = 'synced'
    }
    return { state, completeAt, attemptAt }
}

export function computeSyncOutcomePatch(currentConfig, result, {
    endpointIdentity = null,
    summaryStr = '',
    partialFallback = '',
    now = Date.now(),
    isError = false,
    errorMessage = ''
} = {}) {
    if (isError) {
        return {
            syncState: 'error',
            lastAttemptAt: now,
            lastSyncStatus: 'error',
            lastSyncSummary: errorMessage
        }
    }
    if (result && result.cold === false) {
        return {
            lastAttemptAt: now,
            ...(summaryStr ? { lastSyncSummary: summaryStr } : {})
        }
    }
    const isPartial = Boolean(
        !result ||
        result.complete === false ||
        result.status === 'partial' ||
        result.deferred ||
        (result.remainingDirty || 0) > 0 ||
        (result.remainingPending || 0) > 0 ||
        (result.missingAssets || 0) > 0 ||
        (result.deferredInk || 0) > 0 ||
        (result.pendingBookUploads || 0) > 0 ||
        (result.failedBookUploads || 0) > 0 ||
        (result.activeQuarantinedStreams?.length || 0) > 0
    )
    if (isPartial) {
        const resolvedSummary = summaryStr || partialFallback
        return {
            syncState: 'partial',
            lastAttemptAt: now,
            lastSyncStatus: 'partial',
            lastSyncSummary: resolvedSummary
        }
    }
    const resolvedEndpoint = endpointIdentity || currentConfig?.lastSyncedEndpoint || null
    return {
        syncState: 'synced',
        lastAttemptAt: now,
        lastCompleteSyncAt: now,
        lastSyncTime: now,
        lastSyncedEndpoint: resolvedEndpoint,
        lastSyncStatus: 'success',
        lastSyncSummary: summaryStr
    }
}

/**
 * Return a shallow clone of config/settings with all secret/local-only keys removed.
 */
export function stripSensitiveConfigFields(rawConfig) {
    if (!rawConfig || typeof rawConfig !== 'object') return {}
    const out = {}
    for (const [k, v] of Object.entries(rawConfig)) {
        if (!SENSITIVE_KEY_SET_LOWER.has(k.toLowerCase())) {
            out[k] = v
        }
    }
    return out
}
