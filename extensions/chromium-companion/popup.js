const statusPill = document.getElementById('ext-status-pill')
const btnReconnectNative = document.getElementById('btn-reconnect-native')
const extIdCode = document.getElementById('ext-id-code')
const btnCopyExtId = document.getElementById('btn-copy-ext-id')
const extNativeErr = document.getElementById('ext-native-err')
const btnBindCurrent = document.getElementById('btn-bind-current')
const extBoundUrl = document.getElementById('ext-bound-url')
const chkCompact = document.getElementById('chk-compact')
const selZoom = document.getElementById('sel-zoom')
const chkContextMenu = document.getElementById('chk-context-menu')
let customOrigin = ''
let refreshTimer

async function refresh() {
    clearTimeout(refreshTimer)
    const state = await chrome.runtime.sendMessage({ type: 'POPUP_GET_STATE' })
    extIdCode.textContent = state?.extensionId || chrome.runtime.id
    if (state?.nativeStatus === 'connected') {
        statusPill.textContent = '已连接'
        statusPill.className = 'll-ext-pill is-ok'
        extNativeErr.textContent = ''
    } else if (state?.nativeStatus === 'bridge_inactive') {
        statusPill.textContent = '等待阅读器'
        statusPill.className = 'll-ext-pill'
        extNativeErr.textContent = '请打开 Linden Leaf，再点「重连」。升级过安装目录时，请在阅读器重新注册。'
    } else if (state?.nativeStatus === 'connecting') {
        statusPill.textContent = '正在连接'
        statusPill.className = 'll-ext-pill'
        extNativeErr.textContent = ''
        refreshTimer = setTimeout(refresh, 400)
    } else {
        statusPill.textContent = '未连接'
        statusPill.className = 'll-ext-pill is-err'
        extNativeErr.textContent = ['在 Linden Leaf「连接浏览器伴读」中注册当前安装后点「重连」。', state?.lastNativeError]
            .filter(Boolean).join(' ')
    }
    const session = state?.session || {}
    extBoundUrl.textContent = session.expectedOrigin
        ? session.expectedOrigin
        : '尚未绑定（可点击右侧绑定当前伴读页）'
    chkCompact.checked = Boolean(session.compactMode)
    selZoom.value = String(session.zoomPercent || 100)
    chkContextMenu.checked = Boolean(session.allowContextMenu)
    customOrigin = session.providerId === 'custom' && /^https:\/\//.test(session.expectedOrigin || '')
        ? session.expectedOrigin : ''
}

btnReconnectNative?.addEventListener('click', async () => {
    btnReconnectNative.disabled = true
    btnReconnectNative.textContent = '连接中…'
    try {
        await chrome.runtime.sendMessage({ type: 'POPUP_CONNECT_NATIVE' })
        await refresh()
    } finally {
        btnReconnectNative.disabled = false
        btnReconnectNative.textContent = '重连'
    }
})

btnCopyExtId.addEventListener('click', async () => {
    try {
        await navigator.clipboard.writeText(chrome.runtime.id)
        btnCopyExtId.textContent = '已复制'
        setTimeout(() => { btnCopyExtId.textContent = '复制' }, 1500)
    } catch (_) {}
})

btnBindCurrent.addEventListener('click', async () => {
    if (customOrigin) {
        const allowed = await chrome.permissions.request({ origins: [`${customOrigin}/*`] }).catch(() => false)
        if (!allowed) {
            extBoundUrl.textContent = '需要授予扩展访问自定义站点的权限。'
            return
        }
    }
    const res = await chrome.runtime.sendMessage({ type: 'POPUP_BIND_ACTIVE_TAB' })
    if (res?.ok) await refresh()
    else extBoundUrl.textContent = '请先在当前标签页打开阅读器中选择的 AI 站点。'
})

chkCompact.addEventListener('change', async () => {
    await chrome.runtime.sendMessage({ type: 'POPUP_UPDATE_PREFS', compactMode: chkCompact.checked })
})

selZoom.addEventListener('change', async () => {
    await chrome.runtime.sendMessage({ type: 'POPUP_UPDATE_PREFS', zoomPercent: Number(selZoom.value) })
})

chkContextMenu.addEventListener('change', async () => {
    await chrome.runtime.sendMessage({ type: 'POPUP_UPDATE_PREFS', allowContextMenu: chkContextMenu.checked })
})

refresh()
