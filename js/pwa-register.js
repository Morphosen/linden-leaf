export async function registerOfflineShell(browser = window) {
    const { navigator, location } = browser
    if (browser.__TAURI__ || browser.__TAURI_INTERNALS__ || browser.__LINDEN_LEAF_HYDRATED_NATIVE__ ||
        !browser.isSecureContext || !/^https?:$/.test(location.protocol) || !navigator.serviceWorker) return null
    await navigator.serviceWorker.register(new URL('../sw.js', import.meta.url), { updateViaCache: 'none' })
    const registration = await navigator.serviceWorker.ready
    const urls = browser.performance.getEntriesByType('resource').map(entry => entry.name)
    registration.active?.postMessage({ type: 'linden-shell-resources', urls })
    return registration
}

if (typeof window !== 'undefined') {
    const register = () => registerOfflineShell().catch(error => console.warn('[Offline] Web shell registration failed:', error))
    if (document.readyState === 'complete') void register()
    else window.addEventListener('load', register, { once: true })
}
