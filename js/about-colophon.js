/* Shared Editorial Colophon ledger for Desktop and Mobile About pages. */
import { t, isEnglish, getLocale } from './i18n.js'
import { escapeHTML } from './ui-format.js'
import { platformBridge } from './platformBridge.js'
import { updater } from './updater.js'

const SUPPORTED_FORMATS = ['EPUB', 'PDF', 'TXT', 'DOCX', 'MD', 'MOBI', 'AZW3', 'FB2', 'CBZ']

function label(zh, en) {
    return isEnglish() ? en : zh
}

function getRuntimeLabel() {
    if (platformBridge.isAndroid) {
        return label('Android 原生应用（离线可用）', 'Android native app (offline-ready)')
    }
    if (platformBridge.isTauri) {
        const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '') : ''
        const os = /Mac/i.test(ua) ? 'macOS' : (/Linux/i.test(ua) ? 'Linux' : 'Windows')
        return label(`${os} 原生桌面端（离线可用）`, `${os} native desktop (offline-ready)`)
    }
    return label('浏览器运行模式（离线可用）', 'Browser runtime (offline-ready)')
}

function formatEngineText(nativePdf) {
    if (platformBridge.isAndroid) {
        return nativePdf
            ? label('MuPDF 原生渲染 · Foliate.js 排版', 'MuPDF native renderer · Foliate.js')
            : label('PDF.js 渲染 · Foliate.js 排版', 'PDF.js renderer · Foliate.js')
    }
    return nativePdf
        ? label('MuPDF 原生渲染 · Foliate.js 排版 · 离线 OCR', 'MuPDF native · Foliate.js · Offline OCR')
        : label('PDF.js 渲染 · Foliate.js 排版 · 离线 OCR', 'PDF.js · Foliate.js · Offline OCR')
}

async function copyDiagnostics(version, engineText, onCopied) {
    const theme = document.documentElement.getAttribute('data-theme') || 'light'
    const locale = getLocale()
    const vp = `${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio || 1}x`
    const payload = [
        `Linden Leaf ${version}`,
        `Runtime: ${getRuntimeLabel()}`,
        `Engine: ${engineText}`,
        `Locale: ${locale} | Theme: ${theme} | Viewport: ${vp}`,
        `Platform: ${platformBridge.isAndroid ? 'android' : (platformBridge.isTauri ? 'desktop-tauri' : 'web')}`
    ].join('\n')

    let copied = false
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(payload)
            copied = true
        }
    } catch (_) {
        copied = false
    }
    if (!copied) {
        try {
            const ta = document.createElement('textarea')
            ta.value = payload
            ta.setAttribute('readonly', '')
            ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;left:-9999px;'
            document.body.appendChild(ta)
            ta.select()
            copied = document.execCommand('copy')
            ta.remove()
        } catch (_) {
            copied = false
        }
    }
    onCopied?.(copied)
}

export function renderAboutColophon(host, { app = null, isMobile = false } = {}) {
    if (!host) return null
    const currentVer = `v${updater.currentVersion || '1.0.0'}`
    const info = updater.latestRelease
    let root = host.querySelector('.about-colophon-root')
    if (!root) {
        root = document.createElement('div')
        root.className = `about-colophon-root${isMobile ? ' is-mobile' : ''}`
        host.appendChild(root)
    }

    const formatsHtml = SUPPORTED_FORMATS
        .map(fmt => `<span class="about-colophon-fmt">${fmt}</span>`)
        .join('')

    let releaseHtml = `<p class="about-colophon-prose">${escapeHTML(label(
        `当前已安装 ${currentVer}。点击上方「检查更新」可获取最新发行说明并直达下载页。`,
        `Installed ${currentVer}. Click "Check for Updates" above to fetch the latest release notes.`
    ))}</p>`
    if (info) {
        const notes = String(info.releaseNotes || t('updater.defaultNotes'))
            .replace(/#{1,6}\s*/g, '')
            .replace(/\*\*(.*?)\*\*/g, '$1')
        const heading = info.hasUpdate
            ? label(`发现新版本 ${info.latestVersion}`, `Update available: ${info.latestVersion}`)
            : label(`当前版本说明（${currentVer}）`, `Current release (${currentVer})`)
        releaseHtml = `
            <div class="about-colophon-release-head">
                <span class="about-colophon-release-title">${escapeHTML(heading)}</span>
                ${info.publishedAt ? `<span class="about-colophon-release-date">${escapeHTML(info.publishedAt)}</span>` : ''}
            </div>
            <div class="about-colophon-prose">${escapeHTML(notes).replace(/\n/g, '<br>')}</div>
            ${info.hasUpdate && info.downloadUrl
                ? `<div class="about-colophon-release-actions"><button type="button" class="btn-primary-action about-colophon-download-btn">${escapeHTML(t('modal.downloadBtn'))}</button></div>`
                : ''}
        `
    }

    const initialEngine = formatEngineText(false)
    root.innerHTML = `
        <div class="about-colophon-list">
            <div class="about-colophon-row">
                <div class="about-colophon-label">${escapeHTML(label('版本与环境', 'Version & Runtime'))}</div>
                <div class="about-colophon-val about-colophon-val-row">
                    <span>${escapeHTML(currentVer)} · ${escapeHTML(getRuntimeLabel())}</span>
                    <button type="button" class="about-colophon-copy-btn">${escapeHTML(label('复制诊断信息', 'Copy Diagnostics'))}</button>
                </div>
            </div>
            <div class="about-colophon-row">
                <div class="about-colophon-label">${escapeHTML(label('核心引擎', 'Core Engine'))}</div>
                <div class="about-colophon-val about-colophon-engine-val">${escapeHTML(initialEngine)}</div>
            </div>
            <div class="about-colophon-row">
                <div class="about-colophon-label">${escapeHTML(label('支持格式', 'Formats'))}</div>
                <div class="about-colophon-val"><div class="about-colophon-formats">${formatsHtml}</div></div>
            </div>
            <div class="about-colophon-row">
                <div class="about-colophon-label">${escapeHTML(label('数据与协议', 'Privacy & License'))}</div>
                <div class="about-colophon-val about-colophon-muted">${escapeHTML(label(
                    '书库、划线与批注默认存储于本机，遵循 GPL-3.0-or-later 开源发布。',
                    'Library, highlights, and notes stay on your device by default. Open-sourced under GPL-3.0-or-later.'
                ))}</div>
            </div>
            <div class="about-colophon-row">
                <div class="about-colophon-label">${escapeHTML(label('版本动态', 'Release Notes'))}</div>
                <div class="about-colophon-val">${releaseHtml}</div>
            </div>
        </div>
        <div class="about-colophon-signature">Linden Leaf — Crafted for quiet reading.</div>
    `

    const engineEl = root.querySelector('.about-colophon-engine-val')
    const copyBtn = root.querySelector('.about-colophon-copy-btn')
    let resolvedEngineText = initialEngine

    void platformBridge.isNativePdfAvailable().then(available => {
        if (!root.isConnected || !engineEl) return
        resolvedEngineText = formatEngineText(Boolean(available))
        engineEl.textContent = resolvedEngineText
    }).catch(() => {})

    copyBtn?.addEventListener('click', () => {
        void copyDiagnostics(currentVer, resolvedEngineText, (ok) => {
            const toast = app?.showToast || app?.dialogs?.showToast || window.app?.showToast
            if (ok) {
                if (typeof toast === 'function') {
                    toast.call(app || window.app, label('已复制诊断信息', 'Diagnostic info copied'), 'success')
                }
                const prev = copyBtn.textContent
                copyBtn.textContent = label('已复制', 'Copied')
                setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = prev }, 1600)
            }
        })
    })

    root.querySelector('.about-colophon-download-btn')?.addEventListener('click', () => {
        if (info?.downloadUrl) platformBridge.openExternal(info.downloadUrl)
    })

    return root
}
