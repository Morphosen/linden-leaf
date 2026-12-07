import { getFeed, REL } from '../foliate-js-main/opds.js'
import { platformBridge } from './platformBridge.js'
import { escapeHTML, formatLanguageMap, sanitizeSafeHttpUrl, sanitizeSafeImageUrl } from './ui-format.js'
import { t } from './i18n.js'

const formats = new Map([
    ['application/epub+zip', 'epub'], ['application/pdf', 'pdf'],
    ['application/x-mobipocket-ebook', 'mobi'], ['application/vnd.amazon.ebook', 'azw'],
    ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
    ['application/vnd.comicbook+zip', 'cbz'], ['application/x-cbz', 'cbz']
])
const supported = new Set([...formats.values(), 'azw3'])
const list = value => Array.isArray(value) ? value : []
const rels = link => [link?.rel || []].flat()
const label = value => {
    const text = formatLanguageMap(value)
    return typeof text === 'string' ? text.trim().slice(0, 350) : ''
}

export function opdsHttpsUrl(raw, base) {
    if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || /[\u0000-\u001F\u007F]/.test(raw)) return ''
    try {
        const url = new URL(raw, base)
        if (url.protocol !== 'https:' || url.username || url.password) return ''
        url.hash = ''
        return sanitizeSafeHttpUrl(url.href)
    } catch (error) {
        if (error instanceof TypeError) return ''
        throw error
    }
}

function acquisition(link, base) {
    const linkRels = rels(link)
    const isFull = linkRels.some(rel => rel === REL.ACQ || rel === `${REL.ACQ}/open-access`)
    const isSample = !isFull && linkRels.some(rel => rel === `${REL.ACQ}/sample` || rel === 'preview')
    if (!isFull && !isSample) return null
    const url = opdsHttpsUrl(link.href, base)
    if (!url) return null
    const mime = (typeof link.type === 'string' ? link.type : '').split(';')[0].trim().toLowerCase()
    const ext = new URL(url).pathname.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase()
    const extension = formats.get(mime) || ((!mime || mime === 'application/octet-stream') && supported.has(ext) ? ext : null)
    return extension ? { url, extension, mime: mime || 'application/octet-stream', sample: isSample } : null
}

export function parseOpdsFeed(content, responseUrl, Parser = globalThis.DOMParser) {
    if (typeof content !== 'string' || !content.trim()) throw new Error('Invalid OPDS feed')
    const base = opdsHttpsUrl(responseUrl)
    if (!base) throw new Error('Invalid OPDS response URL')
    let feed
    if (content.trimStart().startsWith('{')) {
        feed = JSON.parse(content)
    } else {
        if (/<!DOCTYPE/i.test(content)) throw new Error('OPDS document types are unsupported')
        const doc = new Parser().parseFromString(content, 'application/xml')
        if (doc.documentElement.localName !== 'feed' || doc.querySelector('parsererror')) throw new Error('Invalid OPDS Atom feed')
        const xml = 'http://www.w3.org/XML/1998/namespace'
        for (const link of doc.getElementsByTagNameNS('*', 'link')) {
            const ancestors = []
            for (let node = link; node?.getAttributeNS; node = node.parentElement) {
                const value = node.getAttributeNS(xml, 'base')
                if (value) ancestors.push(value)
            }
            const parent = ancestors.reverse().reduce((url, part) => url && opdsHttpsUrl(part, url), base)
            link.setAttribute('href', parent ? opdsHttpsUrl(link.getAttribute('href'), parent) : '')
        }
        feed = getFeed(doc)
    }
    if (!feed || !['navigation', 'publications', 'groups', 'links'].some(key => Array.isArray(feed[key]))) throw new Error('Invalid OPDS catalog')
    const navigation = new Map()
    const publications = []
    const addLink = link => {
        const url = opdsHttpsUrl(link?.href, base)
        if (url && url !== base) navigation.set(url, { url, title: label(link.title) || url, next: rels(link).includes('next') })
    }
    for (const group of [feed, ...list(feed.groups).slice(0, 32)]) {
        for (const link of list(group?.links)) {
            if (rels(link).some(rel => ['next', 'previous', 'prev', 'start', 'up'].includes(rel))) addLink(link)
        }
        for (const item of [...list(group?.navigation), ...list(group?.publications)].slice(0, 200)) {
            if (!item?.metadata) { addLink(item); continue }
            if (publications.length >= 120) continue
            const meta = item.metadata
            const author = [meta.author || []].flat().map(person => label(person?.name || person)).filter(Boolean).join(', ')
            const images = list(item.images).map(image => opdsHttpsUrl(image?.href, base)).filter(Boolean)
            const downloads = list(item.links)
                .map(link => acquisition(link, base))
                .filter(Boolean)
                .sort((a, b) => Number(a.sample) - Number(b.sample))
            publications.push({ title: label(meta.title), author, cover: sanitizeSafeImageUrl(images[0]), downloads })
        }
    }
    return { title: label(feed.metadata?.title), url: base, navigation: [...navigation.values()].slice(0, 120), publications }
}

export function opdsFilename(title, extension) {
    const name = String(title || 'Book').replace(/[<>:"/\\|?*\u0000-\u001F\u007F]/g, '_').slice(0, 120).trim().replace(/[. ]+$/, '')
    return `${name || 'Book'}.${extension}`
}

export class OpdsBrowser {
    constructor(app, dialog = document.getElementById('opds-dialog'), bridge = platformBridge) {
        this.app = app
        this.dialog = dialog
        this.bridge = bridge
        this.form = dialog.querySelector('.opds-form')
        this.addressField = dialog.querySelector('.opds-address-field')
        this.address = dialog.querySelector('.opds-address')
        this.addressError = dialog.querySelector('#opds-address-error')
        this.addressErrorText = this.addressError?.querySelector('.opds-address-error-text')
        this.back = dialog.querySelector('.opds-back')
        this.status = dialog.querySelector('.opds-status')
        this.results = dialog.querySelector('.opds-results')
        this.history = []
        this.coverUrls = new Set()
        this.generation = 0
        this.sessionId = 0
        this.importSeq = 0
        this.address?.addEventListener('input', () => this.clearAddressError())
        this.form.addEventListener('submit', event => {
            event.preventDefault()
            void this.load(this.address.value)
        })
        this.back.addEventListener('click', () => {
            if (this.history.length) void this.load(this.history.at(-1), true)
        })
        dialog.addEventListener('close', () => {
            this.sessionId++
            this.generation++
            this.importSeq++
            this.clearAddressError()
            this.releaseCovers()
            this.results.replaceChildren()
            this.current = null
            this.history.length = 0
            this.back.disabled = true
        })
    }

    setAddressError(message) {
        this.addressField?.classList.add('is-error')
        this.address?.setAttribute('aria-invalid', 'true')
        if (this.addressErrorText) this.addressErrorText.textContent = message
        else if (this.addressError) this.addressError.textContent = message
        if (this.addressError) this.addressError.hidden = false
        if (this.status && !this.current) this.status.textContent = ''
        this.address?.focus()
    }

    clearAddressError() {
        this.addressField?.classList.remove('is-error')
        this.address?.removeAttribute('aria-invalid')
        if (this.addressError) this.addressError.hidden = true
        if (this.addressErrorText) this.addressErrorText.textContent = ''
    }

    open() {
        this.clearAddressError()
        this.form.hidden = !this.bridge.isTauri
        this.status.textContent = t(this.bridge.isTauri ? 'opds.addressHelp' : 'opds.nativeRequired')
        if (!this.dialog.open) this.dialog.showModal()
    }

    releaseCovers() {
        for (const url of this.coverUrls) URL.revokeObjectURL(url)
        this.coverUrls.clear()
    }

    async load(value, backwards = false) {
        if (!this.bridge.isTauri) return
        const generation = ++this.generation
        const url = opdsHttpsUrl(value)
        if (!url) {
            this.status.textContent = ''
            this.setAddressError(t('opds.badAddress'))
            return
        }
        this.clearAddressError()
        this.status.textContent = t('opds.loading')
        try {
            const response = await this.bridge.opdsFetchFeed(url)
            if (generation !== this.generation) return
            const catalog = parseOpdsFeed(response.content, response.url)
            if (backwards) this.history.pop()
            else if (this.current && this.current !== catalog.url) this.history.push(this.current)
            this.current = catalog.url
            this.address.value = catalog.url
            this.back.disabled = this.history.length === 0
            this.render(catalog, generation)
            this.status.textContent = catalog.publications.length || catalog.navigation.length ? '' : t('opds.empty')
        } catch (error) {
            if (generation !== this.generation) return
            console.warn('[OPDS] Catalog fetch failed:', error)
            this.status.textContent = t('opds.loadError')
        }
    }

    render(catalog, generation) {
        this.releaseCovers()
        this.results.innerHTML = `${catalog.title ? `<h3>${escapeHTML(catalog.title)}</h3>` : ''}
            <nav class="opds-navigation">${catalog.navigation.map((link, i) => `<button type="button" class="btn-secondary-action" data-opds-link="${i}">${escapeHTML(link.next ? t('opds.next') : link.title)}</button>`).join('')}</nav>
            <ul class="opds-books">${catalog.publications.map((book, i) => `<li>
                ${book.cover ? `<img data-opds-cover="${i}" alt="" hidden>` : ''}
                <div><strong>${escapeHTML(book.title || t('book.untitled'))}</strong>
                ${book.author ? `<p>${escapeHTML(book.author)}</p>` : ''}
                ${book.downloads.length
                    ? `<div class="opds-downloads">${book.downloads.map((format, f) => `<button type="button" class="btn-secondary-action${format.sample ? ' opds-sample-btn' : ''}" data-opds-book="${i}" data-opds-format="${f}">${escapeHTML(t(format.sample ? 'opds.importSample' : 'opds.importFormat', { format: format.extension.toUpperCase() }))}</button>`).join('')}</div>`
                    : `<p class="opds-unavailable">${escapeHTML(t('opds.unavailable'))}</p>`}</div>
            </li>`).join('')}</ul>`
        this.results.scrollTop = 0
        for (const button of this.results.querySelectorAll('[data-opds-link]')) {
            button.onclick = () => void this.load(catalog.navigation[Number(button.dataset.opdsLink)].url)
        }
        for (const button of this.results.querySelectorAll('[data-opds-book]')) {
            const book = catalog.publications[Number(button.dataset.opdsBook)]
            button.onclick = () => void this.download(book, book.downloads[Number(button.dataset.opdsFormat)], button)
        }
        const covers = [...this.results.querySelectorAll('[data-opds-cover]')].slice(0, 12)
        void this.loadCovers(covers, catalog, generation)
    }

    async loadCovers(covers, catalog, generation) {
        for (const img of covers) {
            if (generation !== this.generation) return
            try {
                const bytes = await this.bridge.opdsFetchCover(catalog.publications[Number(img.dataset.opdsCover)].cover)
                if (generation !== this.generation) return
                if (!bytes?.byteLength) continue
                const url = URL.createObjectURL(new Blob([bytes]))
                this.coverUrls.add(url)
                img.src = sanitizeSafeImageUrl(url)
                img.hidden = false
            } catch (error) {
                console.debug('[OPDS] Cover unavailable:', error)
            }
        }
    }

    async download(book, format, button) {
        if (button.disabled) return
        const sessionId = this.sessionId
        const importSeq = ++this.importSeq
        button.disabled = true
        this.status.textContent = t('opds.importing')
        try {
            const bytes = await this.bridge.opdsDownloadBook(format.url, format.extension)
            if (!bytes?.byteLength) throw new Error('Empty OPDS book')
            const baseTitle = format.sample ? `${book.title || t('book.untitled')} (${t('opds.sampleSuffix')})` : book.title
            const file = new File([bytes], opdsFilename(baseTitle, format.extension), { type: format.mime })
            const jobs = await this.app.importFilesAndWait([file])
            if (sessionId === this.sessionId && importSeq === this.importSeq) {
                this.status.textContent = t(jobs.some(job => job.status === 'succeeded') ? 'opds.imported' : 'opds.importFailed')
            }
        } catch (error) {
            console.warn('[OPDS] Book import failed:', error)
            if (sessionId === this.sessionId && importSeq === this.importSeq) {
                this.status.textContent = t('opds.importFailed')
            }
        } finally {
            button.disabled = false
        }
    }
}
