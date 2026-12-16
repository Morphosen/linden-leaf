import { resolveBookTitle } from './book-title.js'
import { escapeHTML, formatFileSize } from './ui-format.js'
import { getIntlLocale, t } from './i18n.js'

let activeTableMenu = null
let activeTableMenuCleanup = null

function closeActiveTableMenu({ restoreFocus = false } = {}) {
    if (activeTableMenuCleanup) {
        activeTableMenuCleanup()
        activeTableMenuCleanup = null
    }
    if (activeTableMenu) {
        const trigger = activeTableMenu._triggerEl
        activeTableMenu.remove()
        activeTableMenu = null
        if (trigger) {
            trigger.setAttribute('aria-expanded', 'false')
            if (restoreFocus) trigger.focus({ preventScroll: true })
        }
    }
}

function openTableRowMoreMenu(controller, book, triggerBtn) {
    if (activeTableMenu && activeTableMenu._triggerEl === triggerBtn) {
        closeActiveTableMenu({ restoreFocus: true })
        return
    }
    closeActiveTableMenu()

    const isCloud = !!book.isCloudOnly
    const hasBackup = !!(book.cloudBackup?.hasBackup)
    const cloudLabel = isCloud
        ? t('bookshelf.tableCloudPull')
        : (hasBackup ? t('bookshelf.tableCloudBackedUp') : t('bookshelf.tableCloudBackup'))

    const menu = document.createElement('div')
    menu.className = 'leaf-table-more-menu'
    menu.setAttribute('role', 'menu')
    menu._triggerEl = triggerBtn
    menu.innerHTML = `
        <button type="button" class="leaf-table-more-item" role="menuitem" data-row-action="cloud">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>
            <span>${escapeHTML(cloudLabel)}</span>
        </button>
        <button type="button" class="leaf-table-more-item" role="menuitem" data-row-action="lists">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>
            <span>${escapeHTML(t('bookshelf.tableListBtn'))}</span>
        </button>
        <div class="leaf-table-more-divider" role="separator"></div>
        <button type="button" class="leaf-table-more-item is-danger" role="menuitem" data-row-action="delete">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            <span>${escapeHTML(t('bookshelf.tableDeleteBtn'))}</span>
        </button>
    `

    document.body.appendChild(menu)
    const rect = triggerBtn.getBoundingClientRect()
    const menuW = menu.offsetWidth || 152
    const menuH = menu.offsetHeight || 116
    const left = Math.max(12, Math.min(rect.right - menuW, window.innerWidth - menuW - 12))
    const openAbove = rect.bottom + menuH + 8 > window.innerHeight
    const top = openAbove ? Math.max(12, rect.top - menuH - 6) : rect.bottom + 6
    menu.style.left = `${Math.round(left)}px`
    menu.style.top = `${Math.round(top)}px`

    triggerBtn.setAttribute('aria-expanded', 'true')
    activeTableMenu = menu

    menu.addEventListener('click', (e) => {
        const item = e.target?.closest?.('[data-row-action]')
        if (!item) return
        e.stopPropagation()
        const action = item.dataset.rowAction
        closeActiveTableMenu()
        if (action === 'cloud') {
            if (book.isCloudOnly) controller.app.sync.handleCloudBookClick(book)
            else controller.app.sync.handleUploadBookToCloud(book)
        } else if (action === 'lists') {
            controller.openManageBookListsModal(book.id)
        } else if (action === 'delete') {
            controller.handleDeleteBook(book)
        }
    })

    const onDocPointer = (e) => {
        if (!menu.contains(e.target) && !triggerBtn.contains(e.target)) closeActiveTableMenu()
    }
    const onDocKey = (e) => {
        if (e.key === 'Escape') {
            e.preventDefault()
            closeActiveTableMenu({ restoreFocus: true })
        }
    }
    const onScrollOrResize = () => closeActiveTableMenu()

    document.addEventListener('mousedown', onDocPointer, true)
    document.addEventListener('keydown', onDocKey, true)
    window.addEventListener('resize', onScrollOrResize)
    controller.dom?.booksWorkspace?.addEventListener('scroll', onScrollOrResize, { passive: true })

    activeTableMenuCleanup = () => {
        document.removeEventListener('mousedown', onDocPointer, true)
        document.removeEventListener('keydown', onDocKey, true)
        window.removeEventListener('resize', onScrollOrResize)
        controller.dom?.booksWorkspace?.removeEventListener('scroll', onScrollOrResize)
    }

    menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
}

function resolveEmptyTableContent(controller) {
    const activeShelfSearch = (controller.searchQuery && controller.searchQuery.trim()) ? controller.searchQuery.trim() : ''
    const isFavView = controller.shelfCategory === 'favorite'
    const isArchivedView = controller.shelfCategory === 'archived'
    const isCustomList = Boolean(controller.shelfCategory && controller.shelfCategory.startsWith('list_'))
    const isFinishedView = controller.shelfCategory === 'finished'
    const isOverview = controller.shelfCategory === 'overview'
    const hasOverviewFilters = isOverview && (
        controller.overviewSelectedTags?.size > 0
        || controller.overviewRatingFilter !== 'all'
        || Boolean(controller.overviewSearchQuery && controller.overviewSearchQuery.trim())
        || controller.overviewStatus !== 'all'
    )

    let iconSvg = '<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>'
    if (activeShelfSearch) {
        iconSvg = '<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>'
    } else if (isCustomList) {
        iconSvg = '<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>'
    } else if (isFavView) {
        iconSvg = '<svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>'
    }

    const title = activeShelfSearch
        ? t('bookshelf.emptySearchTitle', { query: activeShelfSearch })
        : (isFavView ? t('bookshelf.emptyShelf.favTitle')
        : (isArchivedView ? t('bookshelf.emptyArchivedTitle')
        : (isCustomList ? t('bookshelf.emptyShelf.listTitle')
        : (isFinishedView ? t('bookshelf.emptyShelf.finishedTitle')
        : (hasOverviewFilters ? t('bookshelf.emptyGrid.filteredTitle')
        : (isOverview ? t('bookshelf.emptyGrid.overviewTitle') : t('bookshelf.emptyShelf.allTitle')))))))

    const sub = activeShelfSearch
        ? t('bookshelf.emptySearchSub')
        : (isFavView ? t('bookshelf.emptyGrid.favSub')
        : (isArchivedView ? t('bookshelf.emptyArchivedSub')
        : (isCustomList ? t('bookshelf.emptyGrid.listSub')
        : (isFinishedView ? t('bookshelf.emptyShelf.finishedSub')
        : (hasOverviewFilters ? t('bookshelf.emptyGrid.filteredSub')
        : (isOverview ? t('bookshelf.emptyGrid.overviewSub') : t('bookshelf.emptyGrid.allSub')))))))

    let actionBtnHtml = ''
    if (activeShelfSearch) {
        actionBtnHtml = `<button type="button" id="btn-empty-table-search-fulltext" class="btn-secondary-action">${escapeHTML(t('bookshelf.emptySearchFullTextBtn', { query: activeShelfSearch }))}</button>`
    } else if (isCustomList) {
        actionBtnHtml = `<button type="button" id="btn-empty-table-add-list" class="leaf-empty-primary-cta"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg><span>${escapeHTML(t('bookshelf.emptyListAddBtn'))}</span></button>`
    } else if (hasOverviewFilters) {
        actionBtnHtml = `<button type="button" id="btn-table-empty-clear" class="btn-secondary-action">${escapeHTML(t('bookshelf.clearFilterConditionBtn'))}</button>`
    }

    return { activeShelfSearch, isCustomList, hasOverviewFilters, iconSvg, title, sub, actionBtnHtml }
}

export function renderBookshelfTable(controller, books, resolveProgressFraction) {
    closeActiveTableMenu()
    const tbody = controller.dom?.booksTableBody
    if (!tbody) return
    const tableEl = tbody.closest('.leaf-table-view')
    tbody.innerHTML = ''

    if (!books || books.length === 0) {
        tableEl?.classList.add('is-empty')
        const empty = resolveEmptyTableContent(controller)
        tbody.innerHTML = `<tr><td colspan="7" class="leaf-table-empty-cell"><div class="leaf-empty-state leaf-empty-state--compact"><div class="leaf-empty-state-icon">${empty.iconSvg}</div><h3 class="leaf-empty-state-title">${escapeHTML(empty.title)}</h3><p class="leaf-empty-state-sub">${escapeHTML(empty.sub)}</p>${empty.actionBtnHtml ? `<div class="leaf-empty-state-actions">${empty.actionBtnHtml}</div>` : ''}</div></td></tr>`
        if (empty.activeShelfSearch) {
            document.getElementById('btn-empty-table-search-fulltext')?.addEventListener('click', () => {
                controller.app?.search?.openCrossSearchModal?.(empty.activeShelfSearch)
            })
        } else if (empty.isCustomList) {
            document.getElementById('btn-empty-table-add-list')?.addEventListener('click', () => {
                controller.openBatchAddToListModal()
            })
        } else if (empty.hasOverviewFilters) {
            document.getElementById('btn-table-empty-clear')?.addEventListener('click', () => {
                controller.clearOverviewFilters()
            })
        }
        return
    }

    tableEl?.classList.remove('is-empty')
    const tableFragment = document.createDocumentFragment()

    books.forEach(book => {
        const row = document.createElement('tr')
        row.className = 'leaf-table-row'
        row.dataset.id = book.id
        if (controller.isBatchMode && controller.selectedBookIds.has(book.id)) {
            row.classList.add('selected')
            row.style.background = 'var(--accent-primary-subtle, rgba(218, 119, 86, 0.1))'
        }

        const fraction = resolveProgressFraction(book)
        const rawPct = fraction * 100
        const progressPct = rawPct % 1 === 0 ? rawPct.toFixed(0) : (rawPct < 1 ? rawPct.toFixed(1) : rawPct.toFixed(0))
        const sizeStr = formatFileSize(book.size)
        const dateStr = book.addedAt ? new Date(book.addedAt).toLocaleDateString(getIntlLocale()) : '-'
        const displayTitle = resolveBookTitle(book.title, book.filename)
        const displayAuthor = book.author || t('book.unknownAuthor')

        const isCloud = !!book.isCloudOnly
        const isCatalogOnly = isCloud && (book.availabilityState === 'catalog_only' || (!book.syncAsset?.chunks?.length && !book.cloudBackup?.hasBackup))
        const hasBackup = !!(book.cloudBackup?.hasBackup)
        const cloudBadge = isCloud
            ? `<span class="table-cloud-pill is-pending"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>${escapeHTML(isCatalogOnly ? t('bookshelf.cloudCatalogOnly') : t('bookshelf.cloudPendingPull'))}</span>`
            : (hasBackup ? `<span class="table-cloud-pill is-backed-up"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>${escapeHTML(t('bookshelf.tableCloudBackedUp'))}</span>` : '')
        const cloudBtnText = isCatalogOnly
            ? t('bookshelf.cloudCatalogOnly')
            : (isCloud ? t('bookshelf.tableCloudPull') : (hasBackup ? t('bookshelf.tableCloudBackedUp') : t('bookshelf.tableCloudBackup')))

        row.innerHTML = `
            <td class="leaf-table-cell leaf-table-col-fav">
                <button type="button" class="table-fav-btn ${book.isFavorite ? 'active' : ''}" title="${escapeHTML(book.isFavorite ? t('bookshelf.favRemoveTitle') : t('bookshelf.favAddTitle'))}" aria-label="${escapeHTML(book.isFavorite ? t('bookshelf.favRemoveTitle') : t('bookshelf.favAddTitle'))}"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 2.8 2.8 5.7 6.3.9-4.6 4.5 1.1 6.3-5.6-3-5.6 3 1.1-6.3L2.9 9.4l6.3-.9Z"/></svg></button>
            </td>
            <td class="leaf-table-cell leaf-table-col-title" title="${escapeHTML(displayTitle)}">${cloudBadge}${escapeHTML(displayTitle)}</td>
            <td class="leaf-table-cell leaf-table-col-author text-muted" title="${escapeHTML(displayAuthor)}">${escapeHTML(displayAuthor)}</td>
            <td class="leaf-table-cell leaf-table-col-format text-muted">${escapeHTML((book.format || 'epub').toUpperCase())} · ${escapeHTML(sizeStr)}</td>
            <td class="leaf-table-cell leaf-table-col-progress text-muted">${progressPct}%</td>
            <td class="leaf-table-cell leaf-table-col-date text-muted">${escapeHTML(dateStr)}</td>
            <td class="leaf-table-cell leaf-table-col-actions">
                <div class="leaf-table-actions-wrap">
                    <button type="button" class="table-row-action-btn table-cloud-btn${hasBackup ? ' is-backed-up' : ''}" title="${escapeHTML(t('bookshelf.tableCloudBtnTitle'))}"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg><span>${escapeHTML(cloudBtnText)}</span></button>
                    <button type="button" class="table-row-action-btn table-list-btn" title="${escapeHTML(t('bookshelf.tableListBtnTitle'))}"><svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg><span>${escapeHTML(t('bookshelf.tableListBtn'))}</span></button>
                    <button type="button" class="table-row-action-btn table-details-btn" title="${escapeHTML(t('bookshelf.tableDetailsBtnTitle'))}"><span>${escapeHTML(t('bookshelf.tableDetailsBtn'))}</span></button>
                    <button type="button" class="table-row-action-btn table-delete-btn" title="${escapeHTML(t('bookshelf.tableDeleteBtnTitle'))}"><span>${escapeHTML(t('bookshelf.tableDeleteBtn'))}</span></button>
                    <button type="button" class="table-row-action-btn table-more-btn" aria-haspopup="menu" aria-expanded="false" title="${escapeHTML(t('shelf.col.actions'))}" aria-label="${escapeHTML(t('shelf.col.actions'))}">···</button>
                </div>
            </td>
        `
        row.querySelector('.table-more-btn')?.addEventListener('click', (e) => {
            e.stopPropagation()
            openTableRowMoreMenu(controller, book, e.currentTarget)
        })
        tableFragment.appendChild(row)
    })

    tbody.appendChild(tableFragment)
}
