// foliate-js-main/markdown.js — XSS-safe GFM Markdown to strict XHTML 1.1 renderer for Foliate reader

const escapeXML = str => (str != null ? String(str) : '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')

export const isMarkdownFile = (file, filename = '') => {
    const name = String(filename || file?.name || '').toLowerCase()
    const type = String(file?.type || '').toLowerCase()
    return type === 'text/markdown' || type === 'text/x-markdown' || /\.(?:md|markdown|mkd)$/i.test(name)
}

export const extractMarkdownFrontmatter = rawText => {
    const text = String(rawText || '')
    const match = text.match(/^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/)
    if (!match) return { meta: {}, body: text }
    const yamlBlock = match[1]
    const meta = {}
    for (const line of yamlBlock.split(/\r?\n/)) {
        const kv = line.match(/^\s*([a-zA-Z0-9_-]+)\s*:\s*(.+?)\s*$/)
        if (!kv) continue
        const key = kv[1].toLowerCase()
        let val = kv[2].trim()
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1).trim()
        }
        if ((key === 'title' || key === 'author') && val) {
            meta[key] = val
        }
    }
    return { meta, body: text.slice(match[0].length) }
}

const sanitizeLinkHref = rawUrl => {
    const url = String(rawUrl || '').trim()
    if (!url) return null
    if (url.startsWith('#')) return url
    if (/^(?:https?:|mailto:)/i.test(url)) return url
    return null
}

const sanitizeImageSrc = rawUrl => {
    const url = String(rawUrl || '').trim()
    if (!url) return null
    if (/^https?:\/\//i.test(url)) return url
    if (/^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(url)) return url
    return null
}

export const renderMarkdownInline = raw => {
    const source = String(raw ?? '')
    if (!source) return ''

    // 1. Stash inline code spans (`...` or ``...``) first so inner syntax is untouched
    const tokens = []
    const stash = html => {
        const key = `\uE000MD${tokens.length}\uE001`
        tokens.push(html)
        return key
    }

    let text = source.replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, code) => {
        const trimmed = (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim())
            ? code.slice(1, -1)
            : code
        return stash(`<code class="md-inline-code">${escapeXML(trimmed)}</code>`)
    })

    // 2. Escape remaining raw HTML completely
    text = escapeXML(text)

    // 3. Images ![alt](url) -> safe <img> or clean alt text fallback
    text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, alt, rawUrl) => {
        const unescapedUrl = rawUrl.replace(/&amp;/g, '&')
        const safeSrc = sanitizeImageSrc(unescapedUrl)
        if (!safeSrc) {
            return stash(`<span class="md-img-fallback">[${alt || 'image'}]</span>`)
        }
        return stash(`<img class="md-img" src="${escapeXML(safeSrc)}" alt="${alt}"/>`)
    })

    // 4. Links [label](url)
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+&quot;[^&]*&quot;)?\)/g, (_, label, rawUrl) => {
        const unescapedUrl = rawUrl.replace(/&amp;/g, '&')
        const safeHref = sanitizeLinkHref(unescapedUrl)
        const renderedLabel = formatEmphasis(label)
        if (!safeHref) return stash(renderedLabel)
        return stash(`<a class="md-link" href="${escapeXML(safeHref)}">${renderedLabel}</a>`)
    })

    // 5. Bare autolinks <https://...>
    text = text.replace(/&lt;(https?:\/\/[^&\s<>]+)&gt;/gi, (_, rawUrl) => {
        const safeHref = sanitizeLinkHref(rawUrl.replace(/&amp;/g, '&'))
        if (!safeHref) return `&lt;${rawUrl}&gt;`
        const esc = escapeXML(safeHref)
        return stash(`<a class="md-link" href="${esc}">${esc}</a>`)
    })

    // 6. Emphasis, strong, strikethrough, mark
    text = formatEmphasis(text)

    // 7. Restore stashed inline tokens
    return text.replace(/\uE000MD(\d+)\uE001/g, (_, idx) => tokens[Number(idx)] ?? '')
}

function formatEmphasis(escaped) {
    let out = escaped
    out = out.replace(/~~([^~]+?)~~/g, '<del>$1</del>')
    out = out.replace(/==([^=]+?)==/g, '<mark class="md-mark">$1</mark>')
    out = out.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
    out = out.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
    out = out.replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, '$1<strong>$2</strong>')
    out = out.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>')
    out = out.replace(/(^|[^\w])_([^_\n]+?)_(?=[^\w]|$)/g, '$1<em>$2</em>')
    return out
}

const isTableSeparatorRow = line => {
    const trimmed = (line || '').trim()
    if (!trimmed.includes('|') || !trimmed.includes('-')) return false
    const cells = splitTableRow(trimmed)
    return cells.length >= 1 && cells.every(c => /^:?-{3,}:?$/.test(c.trim()))
}

const splitTableRow = line => {
    let s = String(line || '').trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
    const cells = []
    let cur = ''
    for (let i = 0; i < s.length; i++) {
        if (s[i] === '\\' && s[i + 1] === '|') {
            cur += '|'
            i++
        } else if (s[i] === '|') {
            cells.push(cur.trim())
            cur = ''
        } else {
            cur += s[i]
        }
    }
    cells.push(cur.trim())
    return cells
}

const parseTableAlignments = sepLine => splitTableRow(sepLine).map(cell => {
    const t = cell.trim()
    if (t.startsWith(':') && t.endsWith(':')) return 'center'
    if (t.endsWith(':')) return 'right'
    if (t.startsWith(':')) return 'left'
    return ''
})

const isHorizontalRule = line => /^(?: {0,3})(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line || '')

const matchFenceStart = line => (line || '').match(/^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*).*$/)

const matchAtxHeading = line => (line || '').match(/^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/)

const matchSetextUnderline = line => {
    const m = (line || '').match(/^ {0,3}(=+|-+)[ \t]*$/)
    if (!m) return 0
    return m[1][0] === '=' ? 1 : 2
}

const matchListMarker = line => {
    const m = (line || '').match(/^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/)
    if (!m) return null
    const indent = m[1].length
    const ordered = /^\d/.test(m[2])
    const start = ordered ? parseInt(m[2], 10) : 1
    return { indent, ordered, start, content: m[3] }
}

const isBlockStart = (lines, idx) => {
    const line = lines[idx]
    if (line == null || !line.trim()) return true
    if (matchFenceStart(line)) return true
    if (matchAtxHeading(line)) return true
    if (isHorizontalRule(line)) return true
    if (/^ {0,3}>/.test(line)) return true
    if (matchListMarker(line)) return true
    if (line.includes('|') && idx + 1 < lines.length && isTableSeparatorRow(lines[idx + 1])) return true
    return false
}

const joinParagraphLines = (paraLines, language) => {
    let out = ''
    for (let i = 0; i < paraLines.length; i++) {
        const raw = paraLines[i]
        const hardBreak = /(?:  |\\)$/.test(raw)
        const clean = raw.replace(/(?:  |\\)$/, '').trim()
        if (!clean) continue
        if (!out) {
            out = renderMarkdownInline(clean)
        } else if (hardBreak) {
            out += '<br/>\n' + renderMarkdownInline(clean)
        } else {
            const prevRaw = paraLines[i - 1]?.replace(/(?:  |\\)$/, '').trim() || ''
            const prevChar = prevRaw.slice(-1)
            const nextChar = clean.charAt(0)
            const needsSpace = language === 'en'
                ? !/[-\u00ad]$/.test(prevChar)
                : /[a-zA-Z0-9,.:;!?)]/.test(prevChar) && /[a-zA-Z0-9(]/.test(nextChar)
            out += (needsSpace ? ' ' : '') + renderMarkdownInline(clean)
        }
    }
    return out
}

export const renderMarkdownBlocksToXHTML = (lines, { language = 'zh-CN', headingCollector = null, headingIdPrefix = 'md-h' } = {}) => {
    const out = []
    let i = 0
    let headingSeq = 0

    const pushHeading = (level, rawTitle) => {
        const lvl = Math.max(1, Math.min(6, level))
        const id = `${headingIdPrefix}-${headingSeq++}`
        const plainTitle = rawTitle
            .replace(/`([^`]+)`/g, '$1')
            .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
            .replace(/[*_~]+/g, '')
            .trim()
        if (headingCollector) {
            headingCollector.push({ level: lvl, title: plainTitle || rawTitle.trim(), id })
        }
        out.push(`<h${lvl} class="md-h md-h${lvl} no-indent" id="${id}">${renderMarkdownInline(rawTitle.trim())}</h${lvl}>`)
    }

    while (i < lines.length) {
        const line = lines[i]
        if (!line.trim()) {
            i++
            continue
        }

        // 1. Fenced code block
        const fence = matchFenceStart(line)
        if (fence) {
            const markerChar = fence[1][0]
            const markerLen = fence[1].length
            const lang = (fence[2] || '').replace(/[^a-zA-Z0-9_+-]/g, '')
            const codeLines = []
            i++
            while (i < lines.length) {
                const close = lines[i].match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)
                if (close && close[1][0] === markerChar && close[1].length >= markerLen) {
                    i++
                    break
                }
                codeLines.push(lines[i])
                i++
            }
            const langAttr = lang ? ` class="md-code language-${escapeXML(lang)}" data-lang="${escapeXML(lang)}"` : ' class="md-code"'
            out.push(`<pre class="md-pre no-indent"><code${langAttr}>${escapeXML(codeLines.join('\n'))}</code></pre>`)
            continue
        }

        // 2. ATX Heading
        const atx = matchAtxHeading(line)
        if (atx) {
            pushHeading(atx[1].length, atx[2])
            i++
            continue
        }

        // 3. Horizontal rule
        if (isHorizontalRule(line)) {
            out.push('<hr class="md-hr"/>')
            i++
            continue
        }

        // 4. Blockquote (supports nested quotes)
        if (/^ {0,3}>/.test(line)) {
            const quoteLines = []
            while (i < lines.length && (/^ {0,3}>/.test(lines[i]) || (lines[i].trim() && quoteLines.length > 0 && !isBlockStart(lines, i)))) {
                quoteLines.push(lines[i].replace(/^ {0,3}> ?/, ''))
                i++
            }
            const inner = renderMarkdownBlocksToXHTML(quoteLines, { language })
            out.push(`<blockquote class="md-blockquote no-indent">\n${inner}\n</blockquote>`)
            continue
        }

        // 5. GFM Table
        if (line.includes('|') && i + 1 < lines.length && isTableSeparatorRow(lines[i + 1])) {
            const headers = splitTableRow(line)
            const aligns = parseTableAlignments(lines[i + 1])
            i += 2
            const bodyRows = []
            while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !matchFenceStart(lines[i]) && !matchAtxHeading(lines[i])) {
                bodyRows.push(splitTableRow(lines[i]))
                i++
            }
            const colCount = Math.max(headers.length, aligns.length)
            const alignAttr = idx => (aligns[idx] ? ` style="text-align:${aligns[idx]};"` : '')
            const thead = '<thead><tr>' + Array.from({ length: colCount }, (_, idx) =>
                `<th${alignAttr(idx)}>${renderMarkdownInline(headers[idx] || '')}</th>`
            ).join('') + '</tr></thead>'
            const tbody = bodyRows.length
                ? '<tbody>' + bodyRows.map(row =>
                    '<tr>' + Array.from({ length: colCount }, (_, idx) =>
                        `<td${alignAttr(idx)}>${renderMarkdownInline(row[idx] || '')}</td>`
                    ).join('') + '</tr>'
                ).join('') + '</tbody>'
                : ''
            out.push(`<div class="md-table-wrap no-indent"><table class="md-table">${thead}${tbody}</table></div>`)
            continue
        }

        // 6. Ordered / Unordered / Task List (with nested indentation support)
        const listStart = matchListMarker(line)
        if (listStart) {
            const renderList = (baseIndent, ordered) => {
                const tag = ordered ? 'ol' : 'ul'
                const items = []
                let listStartNum = null
                while (i < lines.length) {
                    const cur = lines[i]
                    if (!cur.trim()) {
                        // Look ahead to see if another list item at same/deeper indent continues
                        let look = i + 1
                        while (look < lines.length && !lines[look].trim()) look++
                        const nextMarker = look < lines.length ? matchListMarker(lines[look]) : null
                        if (nextMarker && nextMarker.indent >= baseIndent && (nextMarker.indent > baseIndent || nextMarker.ordered === ordered)) {
                            i = look
                            continue
                        }
                        break
                    }
                    const m = matchListMarker(cur)
                    if (!m || m.indent < baseIndent) break
                    if (m.indent === baseIndent && m.ordered !== ordered) break
                    if (m.indent > baseIndent) {
                        // Nested sub-list attached to previous <li>
                        const subHtml = renderList(m.indent, m.ordered)
                        if (items.length > 0) {
                            items[items.length - 1] = items[items.length - 1].replace(/<\/li>$/, `\n${subHtml}\n</li>`)
                        } else {
                            items.push(`<li class="md-li">${subHtml}</li>`)
                        }
                        continue
                    }
                    if (ordered && listStartNum === null) listStartNum = m.start
                    const itemLines = [m.content]
                    i++
                    while (i < lines.length) {
                        const cont = lines[i]
                        if (!cont.trim()) break
                        const nextM = matchListMarker(cont)
                        if (nextM) break
                        if (matchFenceStart(cont) || matchAtxHeading(cont) || isHorizontalRule(cont) || /^ {0,3}>/.test(cont)) break
                        itemLines.push(cont.trim())
                        i++
                    }
                    let textContent = itemLines.join(' ').trim()
                    const taskMatch = !ordered && textContent.match(/^\[([ xX])\]\s+([\s\S]*)$/)
                    if (taskMatch) {
                        const checked = taskMatch[1].toLowerCase() === 'x'
                        const box = checked
                            ? '<span class="md-task-box is-checked" aria-hidden="true">&#9745;</span>'
                            : '<span class="md-task-box" aria-hidden="true">&#9744;</span>'
                        items.push(`<li class="md-li md-task-item${checked ? ' is-checked' : ''}">${box}<span class="md-task-text">${renderMarkdownInline(taskMatch[2])}</span></li>`)
                    } else {
                        items.push(`<li class="md-li">${renderMarkdownInline(textContent)}</li>`)
                    }
                }
                const startAttr = (ordered && listStartNum != null && listStartNum !== 1) ? ` start="${listStartNum}"` : ''
                return `<${tag} class="md-list md-${tag} no-indent"${startAttr}>\n${items.join('\n')}\n</${tag}>`
            }
            out.push(renderList(listStart.indent, listStart.ordered))
            continue
        }

        // 7. Setext heading (Line followed by === or ---)
        if (i + 1 < lines.length) {
            const setextLevel = matchSetextUnderline(lines[i + 1])
            if (setextLevel > 0) {
                pushHeading(setextLevel, line.trim())
                i += 2
                continue
            }
        }

        // 8. Paragraph
        const paraLines = []
        while (i < lines.length && lines[i].trim()) {
            if (paraLines.length > 0 && isBlockStart(lines, i)) break
            if (paraLines.length > 0 && i + 1 < lines.length && matchSetextUnderline(lines[i + 1]) > 0) break
            paraLines.push(lines[i])
            i++
        }
        if (paraLines.length > 0) {
            out.push(`<p class="md-p no-indent">${joinParagraphLines(paraLines, language)}</p>`)
        }
    }

    return out.join('\n')
}

export const splitMarkdownIntoSections = (bodyText, fallbackTitle) => {
    const lines = String(bodyText || '').split(/\r\n?|\n/)
    const headings = []
    let fence = null

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const f = matchFenceStart(line)
        if (f) {
            if (!fence) fence = f[1]
            else if (f[1][0] === fence[0] && f[1].length >= fence.length && !f[2]?.trim()) fence = null
            continue
        }
        if (fence) continue

        const atx = matchAtxHeading(line)
        if (atx) {
            headings.push({ lineIndex: i, endIndex: i + 1, level: atx[1].length, rawTitle: atx[2].trim() })
            continue
        }
        if (line.trim() && i + 1 < lines.length) {
            const setext = matchSetextUnderline(lines[i + 1])
            if (setext > 0 && !matchListMarker(line) && !/^ {0,3}>/.test(line) && !isHorizontalRule(line)) {
                headings.push({ lineIndex: i, endIndex: i + 2, level: setext, rawTitle: line.trim() })
                i++
            }
        }
    }

    const h1s = headings.filter(h => h.level === 1)
    const h12s = headings.filter(h => h.level <= 2)
    const splitPoints = h1s.length >= 2 ? h1s : (h12s.length >= 2 ? h12s : [])

    const cleanHeadingTitle = raw => raw
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_~]+/g, '')
        .trim()

    const sections = []

    if (splitPoints.length === 0) {
        const firstH1 = h1s[0]
        const secTitle = firstH1 ? cleanHeadingTitle(firstH1.rawTitle) : fallbackTitle
        sections.push({
            title: secTitle || fallbackTitle,
            headingLevel: 0,
            isHeaderExplicit: false,
            lines
        })
        return sections
    }

    // Intro before first split heading (if non-empty)
    const firstSplit = splitPoints[0]
    const preambleLines = lines.slice(0, firstSplit.lineIndex)
    if (preambleLines.some(l => l.trim())) {
        const preambleH1 = headings.find(h => h.lineIndex < firstSplit.lineIndex && h.level === 1)
        sections.push({
            title: (preambleH1 ? cleanHeadingTitle(preambleH1.rawTitle) : fallbackTitle) || fallbackTitle,
            headingLevel: 0,
            isHeaderExplicit: false,
            lines: preambleLines
        })
    }

    for (let idx = 0; idx < splitPoints.length; idx++) {
        const cur = splitPoints[idx]
        const next = splitPoints[idx + 1]
        const sliceEnd = next ? next.lineIndex : lines.length
        sections.push({
            title: cleanHeadingTitle(cur.rawTitle) || fallbackTitle,
            rawTitle: cur.rawTitle,
            headingLevel: cur.level,
            isHeaderExplicit: true,
            lines: lines.slice(cur.endIndex, sliceEnd)
        })
    }

    return sections
}

export const buildMarkdownSectionXHTML = ({ sectionTitle, rawTitle, headingLevel, isHeaderExplicit, contentHtml, language }) => {
    const hTag = headingLevel === 2 ? 'h2' : 'h1'
    const headerHtml = isHeaderExplicit
        ? `<${hTag} class="md-h md-section-title md-h${headingLevel || 1} no-indent" id="heading">${renderMarkdownInline(rawTitle || sectionTitle)}</${hTag}>`
        : '<div id="heading"></div>'

    return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="${escapeXML(language || 'zh-CN')}" xml:lang="${escapeXML(language || 'zh-CN')}">
<head>
  <meta charset="utf-8"/>
  <title>${escapeXML(sectionTitle || 'Markdown')}</title>
  <style type="text/css">
    body.markdown-doc {
      font-family: inherit;
      line-height: inherit;
      color: inherit;
      background-color: transparent;
      margin: 0;
      padding: 0 1rem;
      word-wrap: break-word;
      overflow-wrap: break-word;
    }
    .md-p {
      text-indent: 0 !important;
      margin: 0.78em 0;
      line-height: inherit;
    }
    .md-h {
      text-indent: 0 !important;
      font-weight: 600;
      line-height: 1.35;
      margin: 1.35em 0 0.55em 0;
      break-after: avoid;
      page-break-after: avoid;
    }
    .md-section-title {
      margin-top: 0.6em;
    }
    .md-h1 {
      font-size: 1.6em;
      padding-bottom: 0.3em;
      border-bottom: 1px solid rgba(128, 128, 128, 0.22);
    }
    .md-h2 {
      font-size: 1.32em;
      padding-bottom: 0.2em;
      border-bottom: 1px solid rgba(128, 128, 128, 0.14);
    }
    .md-h3 { font-size: 1.15em; }
    .md-h4 { font-size: 1.04em; }
    .md-h5, .md-h6 { font-size: 0.96em; opacity: 0.85; }
    .md-blockquote {
      margin: 1em 0;
      padding: 0.25em 0 0.25em 1em;
      border-left: 3px solid rgba(218, 119, 86, 0.55);
      opacity: 0.9;
      text-indent: 0 !important;
    }
    .md-blockquote .md-p:first-child { margin-top: 0.15em; }
    .md-blockquote .md-p:last-child { margin-bottom: 0.15em; }
    .md-inline-code {
      font-family: "JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace;
      font-size: 0.88em;
      padding: 0.12em 0.36em;
      border-radius: 4px;
      background: rgba(128, 128, 128, 0.12);
    }
    .md-pre {
      margin: 1em 0;
      padding: 0.85em 1em;
      border-radius: 7px;
      border: 1px solid rgba(128, 128, 128, 0.18);
      background: rgba(128, 128, 128, 0.08);
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.55;
      text-indent: 0 !important;
    }
    .md-code {
      font-family: "JetBrains Mono", "Cascadia Code", Consolas, "Courier New", monospace;
      font-size: 0.86em;
    }
    .md-list {
      margin: 0.7em 0;
      padding-left: 1.65em;
      text-indent: 0 !important;
    }
    .md-li {
      margin: 0.35em 0;
      text-indent: 0 !important;
    }
    .md-task-item {
      list-style: none;
      margin-left: -1.35em;
    }
    .md-task-box {
      display: inline-block;
      margin-right: 0.45em;
      opacity: 0.65;
    }
    .md-task-box.is-checked {
      color: #da7756;
      opacity: 1;
    }
    .md-hr {
      border: none;
      border-top: 1px solid rgba(128, 128, 128, 0.28);
      margin: 1.6em 0;
    }
    .md-table-wrap {
      margin: 1em 0;
      overflow-x: auto;
    }
    .md-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.92em;
      line-height: 1.5;
    }
    .md-table th, .md-table td {
      padding: 0.48em 0.72em;
      border: 1px solid rgba(128, 128, 128, 0.24);
      text-align: left;
      vertical-align: top;
    }
    .md-table th {
      font-weight: 600;
      background: rgba(128, 128, 128, 0.09);
    }
    .md-link {
      color: #b34d2b;
      text-decoration: underline;
      text-underline-offset: 2px;
      text-decoration-color: rgba(179, 77, 43, 0.45);
    }
    .md-mark {
      background: rgba(212, 166, 68, 0.28);
      color: inherit;
      padding: 0 0.16em;
      border-radius: 2px;
    }
    .md-img {
      display: block;
      max-width: 100%;
      height: auto;
      margin: 0.9em auto;
      border-radius: 4px;
    }
    .md-img-fallback {
      opacity: 0.7;
      font-style: italic;
    }
  </style>
</head>
<body class="markdown-doc">
  <div class="chapter-content markdown-content">
    ${headerHtml}
    ${contentHtml}
  </div>
</body>
</html>`
}
