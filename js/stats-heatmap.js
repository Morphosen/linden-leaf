// js/stats-heatmap.js - Clean Reading Statistics Bar Chart & Calendar Heatmap
// Features: trackless independent bars, honest 0-duration, non-ambiguous time labels,
// touch/focus accessible tooltips, and local-date aggregated reading heatmap.

import * as db from './db.js'
import { t, isEnglish, getLocale } from './i18n.js'
import { getReadingChartScale } from './stats-chart-scale.js'
import { getSessionDur, computeActiveSessionSeconds } from './reading-data.js'
import { escapeHTML } from './ui-format.js'

const heatmapRenders = new WeakMap()
const monthCalRenders = new WeakMap()
const allYearsRenders = new WeakMap()

const EN_SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const ZH_WEEKDAYS_SHORT = ['一', '二', '三', '四', '五', '六', '日']
const EN_WEEKDAYS_SHORT = ['M', 'T', 'W', 'T', 'F', 'S', 'S']

/** Map daily reading minutes to intensity level 0..4 anchored to daily reading goal (default 45m). */
export function getReadingIntensityLevel(minutes, dailyGoalMinutes = 45) {
    const mins = Math.max(0, Number(minutes) || 0)
    if (mins <= 0) return 0
    const goal = Math.max(15, Number(dailyGoalMinutes) || 45)
    if (mins < goal * 0.5) return 1
    if (mins < goal) return 2
    if (mins < goal * 1.8) return 3
    return 4
}

function formatCompactDuration(totalMinutes) {
    const mins = Math.max(0, Math.round(totalMinutes || 0))
    if (mins <= 0) return ''
    if (mins < 60) return isEnglish() ? `${mins}m` : `${mins}分`
    const hours = Math.floor(mins / 60)
    const remMins = mins % 60
    if (remMins === 0) return isEnglish() ? `${hours}h` : `${hours}时`
    return isEnglish() ? `${hours}h ${remMins}m` : `${hours}时${remMins}分`
}

function formatLocalDateStr(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * Format minutes into clean, unambiguous duration string (e.g., 90m -> '1h 30m', not '2h')
 * @param {number} totalMinutes
 * @returns {string}
 */
export function formatMinutesClean(totalMinutes) {
    const mins = Math.max(0, Math.round(totalMinutes || 0))
    if (mins === 0) return t('time.minutes', { count: 0 })
    if (mins < 60) return t('time.minutes', { count: mins })
    const hours = Math.floor(mins / 60)
    const remMins = mins % 60
    if (remMins === 0) return t('time.hours', { hours })
    return t('time.hoursMinutes', { hours, mins: remMins })
}

/**
 * Format axis scale value (e.g. 90m -> '1.5h' or '90m')
 * @param {number} minutes
 * @returns {string}
 */
export function formatAxisLabel(minutes, unit = minutes >= 60 ? 'hours' : 'minutes') {
    if (unit === 'hours') return t('time.hours', { hours: Number((minutes / 60).toFixed(2)) })
    return t('time.minutes', { count: Math.round(minutes) })
}

/**
 * Render clean, trackless bar chart (used for 7-day Week view and compact series).
 * Future dates are rendered as subtle unreached slots and never drawn as 0.
 * @param {HTMLElement} container
 * @param {Array<{ label: string, subLabel?: string, minutes: number, fullDate?: string, isCurrent?: boolean, isFuture?: boolean }>} data
 * @param {object} [options]
 */
export function renderCleanBarChart(container, data, options = {}) {
    if (options.isCurrent?.() === false) return
    if (!container) return
    container.innerHTML = ''
    const isCompact = Array.isArray(data) && data.length > 0 && data.length <= 12
    container.classList.toggle('is-compact-cols', isCompact)

    if (!data || data.length === 0) {
        container.innerHTML = `<div class="stats-empty-notice">${escapeHTML(t('statsHeatmap.empty'))}</div>`
        return
    }

    const { maxMinutes: maxMins } = getReadingChartScale(data)
    let peakIndex = -1
    let peakMins = 0
    data.forEach((item, idx) => {
        if (item.isFuture) return
        const v = Number(item.minutes)
        if (Number.isFinite(v) && v > peakMins) {
            peakMins = v
            peakIndex = idx
        }
    })

    data.forEach((item, idx) => {
        const col = document.createElement('div')
        const isFuture = Boolean(item.isFuture)
        const isPeak = idx === peakIndex && peakMins > 0
        col.className = `chart-clean-col${item.isCurrent ? ' is-current' : ''}${isPeak ? ' is-peak' : ''}${isFuture ? ' is-future' : ''}`
        if (!isFuture) {
            col.setAttribute('tabindex', '0')
            col.setAttribute('role', 'button')
            col.setAttribute('aria-pressed', 'false')
        }

        const value = Number(item.minutes)
        const mins = isFuture ? 0 : (Number.isFinite(value) ? Math.max(0, value) : 0)
        const isZero = mins === 0
        const heightPct = isZero || !maxMins ? 0 : Math.max(3, Math.round((mins / maxMins) * 100))

        const durationStr = formatMinutesClean(mins)
        const dateStr = item.fullDate || item.label
        const tooltipLabel = isFuture
            ? `${dateStr} · ${isEnglish() ? 'Upcoming' : '未到'}`
            : `${dateStr} · ${durationStr}`
        const compactVal = isCompact && !isZero && !isFuture ? formatCompactDuration(mins) : ''
        const valueHtml = compactVal
            ? `<div class="chart-bar-value${item.isCurrent ? ' today' : ''}" style="bottom: calc(${heightPct}% + 6px);">${escapeHTML(compactVal)}</div>`
            : ''
        const subLabelHtml = item.subLabel
            ? `<div class="chart-day-sublabel${isFuture ? ' is-future' : ''}">${escapeHTML(item.subLabel)}</div>`
            : ''

        col.innerHTML = `
            <div class="chart-tooltip" role="tooltip">${escapeHTML(tooltipLabel)}</div>
            <div class="chart-bar-area">
                ${valueHtml}
                <div class="chart-clean-bar ${item.isCurrent ? 'today' : ''} ${isZero ? 'zero' : ''} ${isFuture ? 'is-future' : ''}"
                     style="height: ${heightPct}%;"
                     aria-label="${escapeHTML(isFuture ? tooltipLabel : t('statsHeatmap.barAria', { date: dateStr, duration: durationStr }))}"></div>
            </div>
            <div class="chart-day-label ${item.isCurrent ? 'today' : ''} ${isFuture ? 'is-future' : ''}">${escapeHTML(item.label)}</div>
            ${subLabelHtml}
        `

        if (!isFuture) {
            const toggleBar = (e) => {
                container.querySelectorAll('.chart-clean-col.active').forEach(el => {
                    if (el !== col) {
                        el.classList.remove('active')
                        el.setAttribute('aria-pressed', 'false')
                    }
                })
                const nowActive = col.classList.toggle('active')
                col.setAttribute('aria-pressed', nowActive ? 'true' : 'false')
                e.stopPropagation()
            }
            col.addEventListener('click', toggleBar)
            col.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ' || e.code === 'Space') {
                    e.preventDefault()
                    toggleBar(e)
                }
            })
        }

        container.appendChild(col)
    })

    // Auto-scroll to current day only when horizontal scrolling is actually needed (>12 columns)
    container.scrollLeft = 0
    const currentDayCol = container.querySelector('.chart-clean-col .chart-clean-bar.today')?.closest('.chart-clean-col')
    if (data.length > 12 && currentDayCol && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
            if (container.scrollWidth > container.clientWidth) {
                const targetScroll = currentDayCol.offsetLeft - (container.clientWidth / 2) + (currentDayCol.clientWidth / 2)
                container.scrollTo({ left: Math.max(0, targetScroll), behavior: 'smooth' })
            }
        })
    }
}

/**
 * Safely extract duration in seconds from any reading session record format.
 * Prioritizes explicit activeDurationSeconds (including zero), then durationSeconds,
 * with backward-compatible fallback to readingSeconds or seconds.
 * @param {object} session
 * @returns {number}
 */
export function getSessionDurationSeconds(session) {
    return getSessionDur(session)
}

/**
 * Safely extract local calendar date string 'YYYY-MM-DD' from session
 * @param {object} session
 * @returns {string}
 */
export function getSessionDateKey(session) {
    if (session?.date && typeof session.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(session.date)) {
        return session.date
    }
    const ts = session?.startTime || session?.timestamp || session?.endTime || 0
    if (ts) {
        if (typeof db.toLocalDateKey === 'function') {
            return db.toLocalDateKey(ts)
        }
        const d = new Date(ts)
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    return ''
}

/**
 * Aggregate sessions into unified calendar day metrics.
 * Supports cross-midnight slices without double-filtering 60s per slice.
 * An active reading day is defined by daily aggregated total >= 60 seconds (consistent with db.js and tracker).
 * @param {Array<object>} sessions
 * @param {object} [options]
 * @param {string} [options.bookId] Filter by book ID
 * @param {number} [options.targetYear] Filter by target year for color scaling
 * @returns {{
 *   dayMap: Map<string, { seconds: number, minutes: number, bookIds: Set<string>, sessionCount: number }>,
 *   maxMinutes: number,
 *   totalSeconds: number,
 *   activeDaysCount: number,
 *   peakDay: string | null,
 *   peakMinutes: number,
 *   todayStr: string
 * }}
 */
export function aggregateSessions(sessions = [], options = {}) {
    const { bookId = null, targetYear = null } = options
    const dayMap = new Map() // 'YYYY-MM-DD' -> { seconds, minutes, bookIds, sessionCount }
    const daySessions = new Map()
    let totalSeconds = 0

    const now = new Date()
    const todayStr = typeof db.toLocalDateKey === 'function'
        ? db.toLocalDateKey(now)
        : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`

    for (const session of sessions) {
        if (!session) continue
        if (bookId && session.bookId !== bookId) continue

        const secs = getSessionDurationSeconds(session)
        if (secs <= 0) continue

        const dateStr = getSessionDateKey(session)
        if (!dateStr) continue

        // If target year is specified, only include dates in target year to avoid
        // older active years distorting the current year's heatmap color scale
        if (targetYear != null) {
            const yearOfDate = parseInt(dateStr.slice(0, 4), 10)
            if (yearOfDate !== targetYear) continue
        }

        if (!daySessions.has(dateStr)) daySessions.set(dateStr, [])
        daySessions.get(dateStr).push(session)

        if (!dayMap.has(dateStr)) {
            dayMap.set(dateStr, { seconds: 0, minutes: 0, bookIds: new Set(), sessionCount: 0, bookDurationMap: new Map(), bookMetaMap: new Map() })
        }
        const item = dayMap.get(dateStr)
        if (!item.bookDurationMap) item.bookDurationMap = new Map()
        if (!item.bookMetaMap) item.bookMetaMap = new Map()
        item.sessionCount++
        if (session.bookId) {
            item.bookIds.add(session.bookId)
            item.bookDurationMap.set(session.bookId, 0)
            if (!item.bookMetaMap.has(session.bookId) || session.bookTitle) {
                const prev = item.bookMetaMap.get(session.bookId) || {}
                item.bookMetaMap.set(session.bookId, {
                    title: session.bookTitle || prev.title || '',
                    author: session.bookAuthor || prev.author || ''
                })
            }
        }
    }

    let maxMinutes = 0
    let peakDay = null
    let peakMinutes = 0
    let activeDaysCount = 0

    for (const [dateStr, item] of dayMap.entries()) {
        const rows = daySessions.get(dateStr)
        item.seconds = computeActiveSessionSeconds(rows)
        totalSeconds += item.seconds
        for (const id of item.bookIds) {
            item.bookDurationMap.set(id, computeActiveSessionSeconds(rows.filter(session => session.bookId === id)))
        }
        item.minutes = Math.round(item.seconds / 60)
        // Natural reading day: daily aggregated duration >= 60 seconds
        if (item.seconds >= 60) {
            activeDaysCount++
        }
        if (item.minutes > maxMinutes) {
            maxMinutes = item.minutes
        }
        if (item.minutes > peakMinutes) {
            peakMinutes = item.minutes
            peakDay = dateStr
        }
    }

    return {
        dayMap,
        maxMinutes,
        totalSeconds,
        activeDaysCount,
        peakDay,
        peakMinutes,
        todayStr
    }
}

/**
 * Fetch and aggregate sessions into local calendar day metrics
 * @param {number} [targetYear] Target year (defaults to current year)
 * @returns {Promise<{ dayMap: Map<string, { seconds: number, minutes: number, bookIds: Set<string> }>, maxMinutes: number, todayStr: string, activeDaysCount: number }>}
 */
export async function aggregateLocalHeatmapData(targetYear = new Date().getFullYear()) {
    const { sessions } = await db.getReadingStatsSnapshot()
    return aggregateSessions(sessions, { targetYear })
}

function buildDayPayload(dateStr, info, bookTitleMap) {
    const mins = info?.minutes || 0
    const bookList = []
    if (info && info.bookDurationMap) {
        for (const [bId, bSecs] of info.bookDurationMap.entries()) {
            const meta = info.bookMetaMap?.get(bId)
            bookList.push({
                bookId: bId,
                title: bookTitleMap.get(bId) || meta?.title || t('statsHeatmap.readBookFallback'),
                author: meta?.author || '',
                seconds: bSecs,
                minutes: Math.round(bSecs / 60)
            })
        }
        bookList.sort((a, b) => b.seconds - a.seconds)
    }
    return {
        dateStr,
        minutes: mins,
        seconds: info?.seconds || 0,
        books: bookList,
        bookNames: bookList.map(b => b.title)
    }
}

function buildGoalLegendTitle(goalMinutes) {
    const goal = Math.max(15, Number(goalMinutes) || 45)
    return isEnglish()
        ? `Full ink = daily goal (${goal} min)`
        : `满墨参考每日目标（${goal} 分钟）`
}

function buildLegendElement(goalMinutes) {
    const legend = document.createElement('div')
    legend.className = 'heatmap-legend'
    const goalTitle = buildGoalLegendTitle(goalMinutes)
    legend.title = goalTitle
    const moreText = isEnglish() ? 'More' : '多'
    legend.innerHTML = `
        <span class="legend-text">${escapeHTML(t('statsHeatmap.legendLess'))}</span>
        <span class="heatmap-cell level-0"></span>
        <span class="heatmap-cell level-1"></span>
        <span class="heatmap-cell level-2"></span>
        <span class="heatmap-cell level-3"></span>
        <span class="heatmap-cell level-4"></span>
        <span class="legend-text">${escapeHTML(moreText)}</span>
    `
    return legend
}

/**
 * Render Editorial Monthly Calendar (for Month view):
 * Lora date numerals, goal-anchored moss washes on read days, terracotta ring on today,
 * muted future dates, click any past/today cell to expand day book breakdown.
 */
export async function renderMonthlyCalendar(container, targetYear, targetMonth, options = {}) {
    if (!container) return { getDayPayload: () => null }
    const render = monthCalRenders.get(container) || {}
    const token = {}
    render.token = token
    monthCalRenders.set(container, render)

    const { sessions, bookTitles } = await db.getReadingStatsSnapshot()
    if (render.token !== token || options.isCurrent?.() === false) return

    const year = Number(targetYear) || new Date().getFullYear()
    const month = Math.max(1, Math.min(12, Number(targetMonth) || (new Date().getMonth() + 1)))
    const goalMinutes = Math.max(15, Number(options.dailyGoalMinutes) || 45)
    const onDayClick = typeof options.onDayClick === 'function' ? options.onDayClick : null
    const { dayMap, todayStr } = aggregateSessions(sessions, { targetYear: year })

    container.innerHTML = ''
    const wrap = document.createElement('div')
    wrap.className = 'stats-month-cal'

    const weekdaysRow = document.createElement('div')
    weekdaysRow.className = 'stats-month-cal-weekdays'
    const weekdays = isEnglish() ? EN_WEEKDAYS_SHORT : ZH_WEEKDAYS_SHORT
    weekdays.forEach(w => {
        const cell = document.createElement('span')
        cell.className = 'stats-month-cal-weekday'
        cell.textContent = w
        weekdaysRow.appendChild(cell)
    })
    wrap.appendChild(weekdaysRow)

    const grid = document.createElement('div')
    grid.className = 'stats-month-cal-grid'

    const mIdx = month - 1
    const daysInMonth = new Date(year, month, 0).getDate()
    const firstDayOfWeek = new Date(year, mIdx, 1).getDay()
    const leadPad = (firstDayOfWeek + 6) % 7
    for (let p = 0; p < leadPad; p++) {
        const spacer = document.createElement('span')
        spacer.className = 'stats-month-cal-spacer'
        spacer.setAttribute('aria-hidden', 'true')
        grid.appendChild(spacer)
    }

    for (let d = 1; d <= daysInMonth; d++) {
        const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`
        const isFuture = dateStr > todayStr
        const isToday = dateStr === todayStr
        const info = dayMap.get(dateStr)
        const mins = isFuture ? 0 : (info?.minutes || 0)
        const level = isFuture ? 0 : getReadingIntensityLevel(mins, goalMinutes)

        const cell = document.createElement('button')
        cell.type = 'button'
        cell.className = `stats-month-cal-cell level-${level}${isToday ? ' is-today' : ''}${isFuture ? ' is-future' : ''}${mins > 0 ? ' has-reading' : ''}`
        cell.dataset.date = dateStr

        const numSpan = document.createElement('span')
        numSpan.className = 'stats-month-cal-num'
        numSpan.textContent = String(d)
        cell.appendChild(numSpan)

        if (isFuture) {
            cell.disabled = true
            cell.tabIndex = -1
            cell.setAttribute('aria-label', `${dateStr} ${isEnglish() ? 'Upcoming' : '未到'}`)
        } else {
            const durationStr = formatMinutesClean(mins)
            const bookNames = info ? Array.from(info.bookIds).map(id => {
                const meta = info.bookMetaMap?.get(id)
                return bookTitles.get(id) || meta?.title || t('statsHeatmap.readBookFallback')
            }).filter(Boolean).join(isEnglish() ? ', ' : '、') : ''
            const booksSuffix = bookNames ? t('statsHeatmap.booksSuffix', { books: bookNames }) : ''
            const tipText = mins > 0
                ? t('statsHeatmap.dayTipRead', { date: dateStr, duration: durationStr, booksSuffix })
                : t('statsHeatmap.dayTipUnread', { date: dateStr })
            const shortDate = isEnglish() ? `${EN_SHORT_MONTHS[mIdx]} ${d}` : `${month}月${d}日`
            const compactTip = mins > 0
                ? `${shortDate} · ${durationStr}`
                : `${shortDate} · ${isEnglish() ? 'No reading' : '未阅读'}`

            cell.setAttribute('aria-label', tipText)
            cell.title = tipText

            const tipEl = document.createElement('span')
            tipEl.className = 'stats-month-cal-tip'
            tipEl.setAttribute('role', 'tooltip')
            tipEl.textContent = compactTip
            cell.appendChild(tipEl)

            cell.addEventListener('click', () => {
                grid.querySelectorAll('.stats-month-cal-cell.active').forEach(el => el.classList.remove('active'))
                cell.classList.add('active')
                onDayClick?.(dateStr, buildDayPayload(dateStr, info, bookTitles))
            })
        }

        grid.appendChild(cell)
    }

    wrap.appendChild(grid)
    wrap.appendChild(buildLegendElement(goalMinutes))
    container.appendChild(wrap)

    return {
        getDayPayload: (dateStr) => buildDayPayload(dateStr, dayMap.get(dateStr), bookTitles)
    }
}

/**
 * Render Calendar Heatmap for reading activity (Year view — 12 frameless mini calendars).
 * @param {HTMLElement} container
 * @param {number} [targetYear]
 * @param {function(string, object): void} [onDayClick] Callback when clicking a day
 * @param {object} [options] Optional { dailyGoalMinutes, onMonthClick }
 */
export async function renderCalendarHeatmap(container, targetYear = new Date().getFullYear(), onDayClick, options = {}) {
    if (!container) return { getDayPayload: () => null }
    const render = heatmapRenders.get(container) || {}
    const token = {}
    render.token = token
    heatmapRenders.set(container, render)

    const { sessions, bookTitles } = await db.getReadingStatsSnapshot()
    if (render.token !== token || options.isCurrent?.() === false) return
    const today = db.toLocalDateKey(new Date())
    const locale = getLocale()
    const goalMinutes = Math.max(15, Number(options?.dailyGoalMinutes) || 45)
    const onMonthClick = typeof options?.onMonthClick === 'function' ? options.onMonthClick : null
    render.onDayClick = onDayClick
    render.onMonthClick = onMonthClick
    if (
        render.bookTitles === bookTitles
        && render.year === targetYear
        && render.locale === locale
        && render.today === today
        && render.goalMinutes === goalMinutes
        && render.hasMonthClick === Boolean(onMonthClick)
    ) {
        return render.result
    }

    const { dayMap, todayStr } = aggregateSessions(sessions, { targetYear })
    const bookTitleMap = bookTitles

    container.innerHTML = ''
    const wrapper = document.createElement('div')
    wrapper.className = 'heatmap-wrapper'

    const grid = document.createElement('div')
    grid.className = 'heatmap-grid'

    for (let m = 0; m < 12; m++) {
        const monthBox = document.createElement('div')
        monthBox.className = 'heatmap-month'

        const daysInMonth = new Date(targetYear, m + 1, 0).getDate()
        let monthSecs = 0
        for (let d = 1; d <= daysInMonth; d++) {
            const key = `${targetYear}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
            monthSecs += dayMap.get(key)?.seconds || 0
        }
        const monthTotalStr = formatCompactDuration(Math.round(monthSecs / 60))

        const monthLabel = document.createElement('div')
        monthLabel.className = `heatmap-month-label${onMonthClick ? ' is-clickable' : ''}`
        const nameText = isEnglish() ? EN_SHORT_MONTHS[m] : `${m + 1}月`
        if (onMonthClick) {
            monthLabel.setAttribute('role', 'button')
            monthLabel.tabIndex = 0
            monthLabel.title = isEnglish() ? `Open ${nameText} ${targetYear}` : `查看 ${targetYear}年${m + 1}月`
            const triggerMonth = () => render.onMonthClick?.(targetYear, m + 1)
            monthLabel.addEventListener('click', triggerMonth)
            monthLabel.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    triggerMonth()
                }
            })
        }
        const nameSpan = document.createElement('span')
        nameSpan.className = 'heatmap-month-name'
        nameSpan.textContent = nameText
        monthLabel.appendChild(nameSpan)
        if (monthTotalStr) {
            const totalSpan = document.createElement('span')
            totalSpan.className = 'heatmap-month-total'
            totalSpan.textContent = monthTotalStr
            monthLabel.appendChild(totalSpan)
        }
        monthBox.appendChild(monthLabel)

        const daysGrid = document.createElement('div')
        daysGrid.className = 'heatmap-days-grid'

        const firstDayOfWeek = new Date(targetYear, m, 1).getDay() // 0 = Sun
        const leadPad = (firstDayOfWeek + 6) % 7
        for (let p = 0; p < leadPad; p++) {
            const emptyCell = document.createElement('div')
            emptyCell.className = 'heatmap-cell empty'
            daysGrid.appendChild(emptyCell)
        }

        for (let d = 1; d <= daysInMonth; d++) {
            const dateStr = `${targetYear}-${String(m + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
            const isFuture = dateStr > todayStr
            const cell = document.createElement('div')
            cell.className = 'heatmap-cell'
            cell.dataset.date = dateStr

            if (isFuture) {
                cell.classList.add('future')
            } else {
                if (dateStr === todayStr) {
                    cell.classList.add('today')
                }
                const info = dayMap.get(dateStr)
                const mins = info?.minutes || 0
                const level = getReadingIntensityLevel(mins, goalMinutes)

                cell.classList.add(`level-${level}`)
                const durationStr = formatMinutesClean(mins)
                const bookNames = info ? Array.from(info.bookIds).map(id => {
                    const meta = info.bookMetaMap?.get(id)
                    return bookTitleMap.get(id) || meta?.title || t('statsHeatmap.readBookFallback')
                }).filter(Boolean).join(isEnglish() ? ', ' : '、') : ''
                const booksSuffix = bookNames ? t('statsHeatmap.booksSuffix', { books: bookNames }) : ''
                const tipText = mins > 0
                    ? t('statsHeatmap.dayTipRead', { date: dateStr, duration: durationStr, booksSuffix })
                    : t('statsHeatmap.dayTipUnread', { date: dateStr })
                cell.title = tipText

                const handleCellClick = () => {
                    const allActive = container.querySelectorAll('.heatmap-cell.active')
                    allActive.forEach(c => c.classList.remove('active'))
                    cell.classList.add('active')
                    render.onDayClick?.(dateStr, buildDayPayload(dateStr, info, bookTitleMap))
                }

                cell.tabIndex = 0
                cell.setAttribute('role', 'button')
                cell.setAttribute('aria-label', tipText)
                cell.addEventListener('click', handleCellClick)
                cell.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        handleCellClick()
                    }
                })
            }

            daysGrid.appendChild(cell)
        }

        monthBox.appendChild(daysGrid)
        grid.appendChild(monthBox)
    }

    wrapper.appendChild(grid)
    wrapper.appendChild(buildLegendElement(goalMinutes))
    container.appendChild(wrapper)

    const result = {
        getDayPayload: (dateStr) => buildDayPayload(dateStr, dayMap.get(dateStr), bookTitleMap)
    }
    Object.assign(render, {
        bookTitles,
        year: targetYear,
        locale,
        today,
        goalMinutes,
        hasMonthClick: Boolean(onMonthClick),
        result
    })
    return result
}

/**
 * Render All-Years Reading Catalog (for Total view):
 * One crisp horizontal 52-week heatmap strip per year + calibrated annual total on the right.
 * Clicking any year row drills into that year's Annual Calendar view.
 */
export async function renderAllYearsTimeline(container, yearEntries = [], options = {}) {
    if (!container) return
    const render = allYearsRenders.get(container) || {}
    const token = {}
    render.token = token
    allYearsRenders.set(container, render)

    const { sessions } = await db.getReadingStatsSnapshot()
    if (render.token !== token || options.isCurrent?.() === false) return

    const goalMinutes = Math.max(15, Number(options.dailyGoalMinutes) || 45)
    const onYearClick = typeof options.onYearClick === 'function' ? options.onYearClick : null
    const { dayMap, todayStr } = aggregateSessions(sessions)

    const nowYear = new Date().getFullYear()
    const entryMap = new Map()
    for (const entry of (Array.isArray(yearEntries) ? yearEntries : [])) {
        const yr = Number(entry?.year) || Number.parseInt(entry?.label, 10)
        if (!Number.isFinite(yr)) continue
        entryMap.set(yr, Math.max(0, Number(entry?.seconds) || ((Number(entry?.minutes) || 0) * 60)))
    }
    const knownYears = new Set(entryMap.keys())
    for (const [dateStr, info] of dayMap.entries()) {
        const yr = Number.parseInt(dateStr.slice(0, 4), 10)
        if (Number.isFinite(yr) && !knownYears.has(yr)) {
            entryMap.set(yr, (entryMap.get(yr) || 0) + (info?.seconds || 0))
        }
    }
    if (!entryMap.has(nowYear)) entryMap.set(nowYear, 0)

    const allKnownYears = Array.from(entryMap.keys()).sort((a, b) => a - b)
    const activeYears = allKnownYears.filter(yr => (entryMap.get(yr) || 0) > 0)
    const minVisibleYear = activeYears.length > 0 ? Math.min(activeYears[0], nowYear) : nowYear
    const maxVisibleYear = Math.max(nowYear, ...allKnownYears)
    const displayYears = []
    for (let yr = maxVisibleYear; yr >= minVisibleYear; yr--) {
        displayYears.push(yr)
    }

    container.innerHTML = ''
    const catalog = document.createElement('div')
    catalog.className = 'stats-years-catalog'

    // Subtle quarter orientation guide over the 52-week ribbon
    const guide = document.createElement('div')
    guide.className = 'stats-years-guide'
    const qLabels = isEnglish() ? ['Jan', 'Apr', 'Jul', 'Oct'] : ['1月', '4月', '7月', '10月']
    guide.innerHTML = `
        <span class="stats-years-guide-spacer"></span>
        <div class="stats-years-guide-axis">
            ${qLabels.map(lbl => `<span>${escapeHTML(lbl)}</span>`).join('')}
        </div>
        <span class="stats-years-guide-spacer"></span>
    `
    catalog.appendChild(guide)

    const list = document.createElement('div')
    list.className = 'stats-years-list'

    for (const year of displayYears) {
        const row = document.createElement('button')
        row.type = 'button'
        row.className = `stats-year-strip-row${year === nowYear ? ' is-current' : ''}`
        row.dataset.year = String(year)

        const yearLabel = document.createElement('span')
        yearLabel.className = 'stats-year-strip-year'
        yearLabel.textContent = String(year)

        const ribbon = document.createElement('div')
        ribbon.className = 'stats-year-strip-ribbon'

        const jan1 = new Date(year, 0, 1)
        const dec31 = new Date(year, 11, 31)
        const weeklyAnchor = goalMinutes * 3.5

        for (let w = 0; w < 52; w++) {
            const start = new Date(jan1)
            start.setDate(jan1.getDate() + w * 7)
            const end = new Date(start)
            if (w === 51) {
                end.setTime(dec31.getTime())
            } else {
                end.setDate(start.getDate() + 6)
                if (end > dec31) end.setTime(dec31.getTime())
            }

            const startStr = formatLocalDateStr(start)
            const isFuture = startStr > todayStr
            let weekSecs = 0
            let weekDays = 0
            if (!isFuture) {
                const cursor = new Date(start)
                while (cursor <= end) {
                    const key = formatLocalDateStr(cursor)
                    if (key <= todayStr) {
                        const dayInfo = dayMap.get(key)
                        if (dayInfo?.seconds) {
                            weekSecs += dayInfo.seconds
                            if (dayInfo.seconds >= 60) weekDays += 1
                        }
                    }
                    cursor.setDate(cursor.getDate() + 1)
                }
            }

            const weekMins = Math.round(weekSecs / 60)
            const level = isFuture ? 0 : getReadingIntensityLevel(weekMins, weeklyAnchor)

            const seg = document.createElement('span')
            seg.className = `stats-year-week-seg level-${level}${isFuture ? ' is-future' : ''}`
            const startFmt = isEnglish()
                ? `${EN_SHORT_MONTHS[start.getMonth()]} ${start.getDate()}`
                : `${start.getMonth() + 1}月${start.getDate()}日`
            const endFmt = isEnglish()
                ? `${EN_SHORT_MONTHS[end.getMonth()]} ${end.getDate()}`
                : `${end.getMonth() + 1}月${end.getDate()}日`
            seg.title = isFuture
                ? `${year} · ${startFmt}–${endFmt} · ${isEnglish() ? 'Upcoming' : '未到'}`
                : weekMins > 0
                    ? `${year} · ${startFmt}–${endFmt} · ${formatMinutesClean(weekMins)}${weekDays > 0 ? (isEnglish() ? ` (${weekDays}d)` : ` · ${weekDays}天`) : ''}`
                    : `${year} · ${startFmt}–${endFmt} · ${isEnglish() ? 'No reading' : '未阅读'}`
            ribbon.appendChild(seg)
        }

        const totalSecs = entryMap.get(year) || 0
        const totalMins = Math.round(totalSecs / 60)
        const totalEl = document.createElement('span')
        totalEl.className = 'stats-year-strip-total'
        totalEl.innerHTML = `<span>${escapeHTML(totalMins > 0 ? formatMinutesClean(totalMins) : (isEnglish() ? '0m' : '0 分钟'))}</span><span class="stats-year-strip-chevron" aria-hidden="true">›</span>`

        row.appendChild(yearLabel)
        row.appendChild(ribbon)
        row.appendChild(totalEl)
        row.setAttribute('aria-label', isEnglish() ? `Open ${year} reading calendar` : `查看 ${year}年 阅读日历`)
        row.addEventListener('click', () => onYearClick?.(year))
        list.appendChild(row)
    }

    catalog.appendChild(list)
    catalog.appendChild(buildLegendElement(goalMinutes))
    container.appendChild(catalog)
}
