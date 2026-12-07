/* Redesigned Mobile Home View: cohesive Continue Reading + Today's Goal & Summary cards. */
import * as db from './db.js'
import { t, isEnglish } from './i18n.js'
import { escapeHTML } from './ui-format.js'

function label(zh, en) {
    return isEnglish() ? en : zh
}

function formatCompactTotal(totalSecs) {
    const mins = Math.max(0, Math.floor(totalSecs / 60))
    if (mins < 60) return isEnglish() ? `${mins}m` : `${mins}分`
    const hours = totalSecs / 3600
    if (hours >= 10) return `${hours.toFixed(1).replace(/\.0$/, '')}h`
    const h = Math.floor(mins / 60)
    const m = mins % 60
    if (m === 0) return isEnglish() ? `${h}h` : `${h}小时`
    return isEnglish() ? `${h}h ${m}m` : `${h}小时${m}分`
}

function resolveBookSubtitle(book) {
    const author = String(book?.author || '').trim() || t('book.unknownAuthor')
    const chapter = String(
        book?.progress?.chapterTitle ||
        book?.progress?.label ||
        book?.lastChapterTitle ||
        ''
    ).trim()
    if (chapter && chapter.length <= 36 && chapter !== book?.title) {
        return `${author} · ${chapter}`
    }
    return author
}

export async function renderMobileHomeTab(shell, helpers) {
    const {
        renderBookCoverHTML,
        resolveReadingState,
        getBookFraction,
        resolveGreetingDisplayName,
        formatGreetingText
    } = helpers
    const container = document.getElementById('mobile-home-cards-container')
    if (!container) return

    const userName = resolveGreetingDisplayName()
    const greeting = document.getElementById('mobile-home-greeting')
    if (greeting) greeting.textContent = formatGreetingText(userName)

    const renderGeneration = shell.homeGeneration = (shell.homeGeneration || 0) + 1
    try {
        const books = await db.getAllBooks()
        if (shell.homeGeneration !== renderGeneration) return
        if (!books || books.length === 0) {
            container.innerHTML = `
                <div class="home-empty-container">
                    <div class="home-empty-icon">
                        <svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>
                    </div>
                    <h3 class="home-empty-title">${escapeHTML(t('mobile.home.emptyTitle'))}</h3>
                    <p class="home-empty-desc">${escapeHTML(t('mobile.home.emptyDesc'))}</p>
                    <button class="home-empty-btn" id="btn-home-empty-import" type="button">
                        <span>${escapeHTML(t('mobile.shelf.importBook'))}</span>
                    </button>
                </div>
            `
            container.querySelector('#btn-home-empty-import')?.addEventListener('click', () => {
                document.getElementById('btn-mobile-import-book')?.click()
            })
            return
        }

        let analytics = null
        try {
            analytics = await db.getReadingStats()
        } catch (_) {}
        if (shell.homeGeneration !== renderGeneration) return

        const totalSecs = analytics?.totalSeconds ?? books.reduce((acc, b) => acc + (b.totalReadingSeconds || 0), 0)
        const totalBooksCount = books.length
        const streakDays = Math.max(0, Number(analytics?.streakDays) || 0)

        const sortedByRead = [...books].sort((a, b) => {
            const aTime = Math.max(...[a.lastReadAt, a.lastOpenedAt, a.progress?.updatedAt].map(v => new Date(v || 0).getTime() || 0))
            const bTime = Math.max(...[b.lastReadAt, b.lastOpenedAt, b.progress?.updatedAt].map(v => new Date(v || 0).getTime() || 0))
            return bTime - aTime
        })
        const currentBook = sortedByRead.find(b => resolveReadingState(b) === 'reading') || sortedByRead[0]
        const fraction = getBookFraction(currentBook)
        const pct = Number.isFinite(fraction) ? Math.round(fraction * 100) : 0
        const pctDisplay = Number.isFinite(fraction)
            ? ((fraction * 100).toFixed(1).replace(/\.0$/, '') + '%')
            : '0%'

        const storedDailyGoal = parseInt(localStorage.getItem('linden_daily_goal_minutes') || '0', 10)
        const settingsDailyGoal = Number(window.app?.settings?.readingGoalToday)
        const targetMins = Math.max(1, Number.isFinite(settingsDailyGoal) && settingsDailyGoal > 0 ? settingsDailyGoal : (storedDailyGoal > 0 ? storedDailyGoal : 45))

        const todaySecs = Math.max(0, Number(analytics?.todaySeconds) || 0)
        const todayMins = Math.floor(todaySecs / 60)
        const todayTimeStr = todayMins >= 60
            ? t('time.hoursMinutes', { hours: Math.floor(todayMins / 60), mins: todayMins % 60 })
            : t('time.minutes', { count: todayMins })
        const targetTimeStr = targetMins >= 60 && targetMins % 60 === 0
            ? t('time.hours', { hours: Math.floor(targetMins / 60) })
            : (targetMins >= 60
                ? t('time.hoursMinutes', { hours: Math.floor(targetMins / 60), mins: targetMins % 60 })
                : t('time.minutes', { count: targetMins }))

        const timePct = Math.min(100, Math.round((todayMins / targetMins) * 100))
        const encouragement = timePct >= 100
            ? t('mobile.home.goalDone')
            : todaySecs > 0
                ? t('mobile.home.goalInProgress', { time: todayTimeStr })
                : t('mobile.home.goalStart')

        const otherBooks = sortedByRead.filter(b => b.id !== currentBook.id)
        const recentQuickBooks = otherBooks.slice(0, 4)
        const recentStripHTML = recentQuickBooks.length > 0 ? `
            <div class="home-recent-strip" id="home-recent-strip">
                ${recentQuickBooks.map(b => {
                    const bf = getBookFraction(b)
                    const bpct = Number.isFinite(bf) ? `${Math.round(bf * 100)}%` : '0%'
                    return `
                        <button type="button" class="home-rec-item home-recent-chip" data-rec-id="${escapeHTML(String(b.id))}">
                            <span class="home-recent-thumb">${renderBookCoverHTML(b, 'rec-cover-inner', true)}</span>
                            <span class="home-recent-meta">
                                <span class="home-recent-name">${escapeHTML(b.title || t('book.untitled'))}</span>
                                <span class="home-recent-pct">${escapeHTML(bpct)}</span>
                            </span>
                        </button>
                    `
                }).join('')}
            </div>
        ` : ''

        const recList = otherBooks.length > 4 ? otherBooks.slice(4) : []
        const start = recList.length > 0 ? ((shell.recommendationOffset || 0) % recList.length) : 0
        const recommendations = recList.length > 0
            ? [...recList.slice(start), ...recList.slice(0, start)].slice(0, 10)
            : []
        const recsCardHTML = recommendations.length > 0 ? `
            <div class="home-card home-recs-card" id="home-recs-card">
                <div class="home-recs-header">
                    <span class="home-recs-title" id="btn-home-recs-title">
                        ${escapeHTML(t('mobile.home.featuredBooks'))}
                        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
                    </span>
                    <button type="button" class="home-recs-refresh-btn" id="btn-recs-refresh" title="${escapeHTML(t('mobile.home.refreshRecsTitle'))}">
                        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.19"/></svg>
                    </button>
                </div>
                <div class="home-recs-gallery" id="home-recs-gallery">
                    ${recommendations.map(b => `
                        <div class="home-rec-item" data-rec-id="${escapeHTML(String(b.id))}">
                            <div class="home-rec-cover">${renderBookCoverHTML(b, 'rec-cover-inner', true)}</div>
                            <span class="home-rec-title" title="${escapeHTML(b.title || t('book.untitled'))}">${escapeHTML(b.title || t('book.untitled'))}</span>
                        </div>
                    `).join('')}
                </div>
            </div>
        ` : ''

        const ringRadius = 24
        const ringCirc = 2 * Math.PI * ringRadius
        const ringOffset = ringCirc * (1 - timePct / 100)
        const allBooksText = label(`全部书籍 (${totalBooksCount})`, `All (${totalBooksCount})`)

        if (shell.homeGeneration !== renderGeneration) return
        container.innerHTML = `
            <div class="home-card home-hero-card home-hero-v2" id="home-hero-card" data-book-id="${escapeHTML(String(currentBook.id || ''))}">
                <div class="home-hero-header">
                    <span class="home-hero-label" id="btn-home-hero-reading-link">${escapeHTML(t('mobile.home.currentlyReading'))}</span>
                    <button type="button" class="home-hero-all-link" id="btn-home-all-books">${escapeHTML(allBooksText)} ›</button>
                </div>
                <div class="home-hero-body" id="btn-home-hero-open">
                    <div class="home-hero-book-3d reading-book-cover-3d">
                        ${renderBookCoverHTML(currentBook, 'stage-main-cover-inner')}
                    </div>
                    <div class="home-hero-info">
                        <h2 class="home-hero-book-title hero-book-title reading-stage-book-title">${escapeHTML(currentBook.title || t('book.untitled'))}</h2>
                        <p class="home-hero-book-author reading-stage-book-author">${escapeHTML(resolveBookSubtitle(currentBook))}</p>
                        <div class="home-hero-progress-track reading-stage-progress-track">
                            <div class="home-hero-progress-fill reading-stage-progress-bar" style="width: ${pct}%;"></div>
                        </div>
                        <div class="home-hero-cta-row">
                            <span class="home-hero-progress-pct hero-progress-text">${escapeHTML(label(`已读 ${pctDisplay}`, `${pctDisplay} read`))}</span>
                            <button type="button" class="home-hero-pill-btn" id="btn-home-continue-reading">${escapeHTML(t('mobile.home.continueReading'))}</button>
                        </div>
                    </div>
                </div>
                ${recentStripHTML}
            </div>

            <div class="home-card home-goals-card home-goals-v2" id="home-goals-card">
                <div class="home-goals-header">
                    <span class="home-goals-title">${escapeHTML(t('mobile.home.todayGoalTitle'))}</span>
                    <button type="button" class="home-goals-action-btn" id="btn-goal-edit" title="${escapeHTML(t('mobile.home.editGoalTitle'))}">
                        <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
                    </button>
                </div>
                <div class="home-goal-ring-row">
                    <div class="home-goal-ring-wrap" aria-hidden="true">
                        <svg class="home-goal-ring-svg" viewBox="0 0 58 58" width="58" height="58">
                            <circle class="home-goal-ring-track" cx="29" cy="29" r="${ringRadius}"/>
                            <circle class="home-goal-ring-fill" cx="29" cy="29" r="${ringRadius}" stroke-dasharray="${ringCirc.toFixed(2)}" stroke-dashoffset="${ringOffset.toFixed(2)}"/>
                        </svg>
                        <span class="home-goal-ring-pct">${timePct}%</span>
                    </div>
                    <div class="home-goal-ring-info">
                        <div class="home-goal-ring-headline"><strong>${escapeHTML(label(`今日 ${todayTimeStr}`, `Today ${todayTimeStr}`))}</strong><span class="home-goal-ring-target"> / ${escapeHTML(targetTimeStr)}</span></div>
                        <p class="home-goals-encouragement">${escapeHTML(encouragement)}</p>
                    </div>
                </div>
                <button type="button" class="home-summary-strip" id="home-card-cumulative">
                    <span class="home-summary-col">
                        <span class="home-summary-val">${streakDays}<span class="home-summary-unit">${escapeHTML(label('天', 'd'))}</span></span>
                        <span class="home-summary-key">${escapeHTML(label('连续阅读', 'Streak'))}</span>
                    </span>
                    <span class="home-summary-col">
                        <span class="home-summary-val">${escapeHTML(formatCompactTotal(totalSecs))}</span>
                        <span class="home-summary-key">${escapeHTML(label('累计时长', 'Total'))}</span>
                    </span>
                    <span class="home-summary-col">
                        <span class="home-summary-val">${totalBooksCount}<span class="home-summary-unit">${escapeHTML(label('本', ''))}</span></span>
                        <span class="home-summary-key">${escapeHTML(label('全部藏书', 'Library'))}</span>
                    </span>
                </button>
            </div>

            ${recsCardHTML}
        `

        container.querySelector('#home-card-cumulative')?.addEventListener('click', () => {
            shell.openStatsSubview()
        })
        container.querySelector('#btn-home-hero-reading-link')?.addEventListener('click', (e) => {
            e.stopPropagation()
            shell.shelfFilter = 'reading'
            shell.switchTab('shelf')
        })
        container.querySelector('#btn-home-all-books')?.addEventListener('click', (e) => {
            e.stopPropagation()
            shell.shelfFilter = 'all'
            shell.switchTab('shelf')
        })

        const heroCardEl = container.querySelector('#home-hero-card')
        container.querySelector('#btn-home-continue-reading')?.addEventListener('click', (e) => {
            e.stopPropagation()
            shell._openBookFromHome(currentBook.id, heroCardEl, currentBook)
        })
        heroCardEl?.addEventListener('click', (e) => {
            if (e.target?.closest?.('#btn-home-hero-reading-link, #btn-home-all-books, .home-rec-item')) return
            shell._openBookFromHome(currentBook.id, e.currentTarget, currentBook)
        })

        container.querySelector('#btn-goal-edit')?.addEventListener('click', (e) => {
            e.stopPropagation()
            shell.openGoalEditSheet()
        })
        container.querySelector('#btn-home-recs-title')?.addEventListener('click', () => {
            shell.switchTab('shelf')
        })
        container.querySelector('#btn-recs-refresh')?.addEventListener('click', (e) => {
            e.stopPropagation()
            shell.recommendationOffset = start + Math.min(3, recList.length)
            shell.renderHomeTab()
        })

        const bookLookup = new Map(books.map(b => [String(b.id), b]))
        container.querySelectorAll('.home-rec-item').forEach(item => {
            item.addEventListener('click', (e) => {
                e.stopPropagation()
                const bId = item.dataset.recId
                if (bId) shell._openBookFromHome(bId, item, bookLookup.get(String(bId)) || null)
            })
        })
    } catch (err) {
        console.error('[MobileShell] Failed to render Home tab:', err)
    }
}
