/**
 * txt-purifier.js
 * Clean offline TXT/Novel text purification: strips piracy site banners/watermarks,
 * collapses excessive blank lines, and runs bounded safe custom replacement rules.
 */

export const DEFAULT_TXT_AD_PATTERNS = Object.freeze([
    // Match standalone URL/domain banner lines without deleting technical prose containing domains (e.g. github.com)
    /^\s*[【\[（(《]*\s*(?:https?:\/\/|www\.|m\.)[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/\S*)?\s*[】\]）)》!！。]*\s*$/i,
    /^\s*[【\[（(《]*\s*[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:cc|la|xyz|tw|vip)(?:\/\S*)?\s*[】\]）)》!！。]*\s*$/i,
    /(?:网址|域名|官网|最新章节|首发|手机版阅读|WAP版?|请记住|小说网|请用浏览器).{0,24}(?:https?:\/\/)?(?:www\.|m\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+/i,
    /记住本站网址|天才一秒记住|笔趣阁|新笔趣阁|顶点小说|飘天文学|八一中文网|手机版阅读网址|最快更新.*最新章节/,
    /^\s*[（(【\[]?\s*(?:本章未完|未完待续|请点击下一页继续阅读|求收藏|求推荐票?|求月票|求订阅|求打赏|第\s*\d+\s*\/\s*\d+\s*页)(?:[，,、；;！!\s]*(?:本章未完|未完待续|请点击下一页继续阅读|求收藏|求推荐票?|求月票|求订阅|求打赏))*\s*[）)】\]]?\s*$/,
])

const CHAPTER_SAFEGUARD_RE = /^\s*(?:第\s*[零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟0-9]+\s*[章回节卷集部篇幕话折]|Chapter\s+[0-9IVXLCDM]+)/i

/**
 * Checks whether a user regex pattern avoids nested-quantifier, alternation-in-loop,
 * and backreference ReDoS hazards.
 */
export function isSafeCustomRegex(pattern) {
    const s = String(pattern || '')
    if (!s || s.length > 200) return false
    // Backreferences can cause exponential backtracking even without nested quantifiers
    if (/\\(?:[1-9]|k<)/.test(s)) return false

    const stack = [{ hasQuantifier: false, hasAlternation: false }]
    let inCharClass = false
    for (let i = 0; i < s.length; i++) {
        const ch = s[i]
        if (ch === '\\') {
            i++
            continue
        }
        if (inCharClass) {
            if (ch === ']') inCharClass = false
            continue
        }
        if (ch === '[') {
            inCharClass = true
            continue
        }
        if (ch === '(') {
            stack.push({ hasQuantifier: false, hasAlternation: false })
            continue
        }
        if (ch === ')') {
            if (stack.length <= 1) return false
            const group = stack.pop()
            let nextIdx = i + 1
            let isQuantified = false
            let isRepeating = false
            const q = s[nextIdx]
            if (q === '*' || q === '+') {
                isQuantified = true
                isRepeating = true
                nextIdx++
                if (s[nextIdx] === '?' || s[nextIdx] === '+') nextIdx++
            } else if (q === '?') {
                isQuantified = true
                nextIdx++
                if (s[nextIdx] === '?' || s[nextIdx] === '+') nextIdx++
            } else if (q === '{') {
                const closeIdx = s.indexOf('}', nextIdx + 1)
                if (closeIdx > nextIdx + 1) {
                    const quantBody = s.slice(nextIdx + 1, closeIdx)
                    if (/^\d+(?:,\d*)?$|^,\d+$/.test(quantBody)) {
                        isQuantified = true
                        const commaIdx = quantBody.indexOf(',')
                        if (commaIdx === -1) {
                            isRepeating = Number(quantBody) > 1
                        } else {
                            const upper = quantBody.slice(commaIdx + 1)
                            isRepeating = upper === '' || Number(upper) > 1
                        }
                        nextIdx = closeIdx + 1
                        if (s[nextIdx] === '?' || s[nextIdx] === '+') nextIdx++
                    }
                }
            }
            if (isQuantified && group.hasQuantifier) return false
            if (isRepeating && group.hasAlternation) return false
            if (isQuantified) stack[stack.length - 1].hasQuantifier = true
            i = nextIdx - 1
            continue
        }
        if (ch === '|') {
            stack[stack.length - 1].hasAlternation = true
            continue
        }
        if (ch === '*' || ch === '+') {
            stack[stack.length - 1].hasQuantifier = true
        } else if (ch === '{') {
            const closeIdx = s.indexOf('}', i + 1)
            if (closeIdx > i + 1 && /^\d+(?:,\d*)?$|^,\d+$/.test(s.slice(i + 1, closeIdx))) {
                stack[stack.length - 1].hasQuantifier = true
            }
        }
    }
    if (inCharClass || stack.length !== 1) return false

    try {
        // eslint-disable-next-line no-new
        new RegExp(s)
        return true
    } catch (_) {
        return false
    }
}

export function parseCustomPurifyRules(rawText = '') {
    const lines = String(rawText || '').split(/\r?\n/)
    const rules = []
    for (const raw of lines) {
        const line = raw.trim()
        if (!line || line.startsWith('//') || line.startsWith('#')) continue
        const sepIdx = line.indexOf('=>')
        const pattern = (sepIdx >= 0 ? line.slice(0, sepIdx) : line).trim()
        const replace = sepIdx >= 0 ? line.slice(sepIdx + 2) : ''
        if (!pattern || pattern.length > 200) continue
        if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 1) {
            const last = pattern.lastIndexOf('/')
            const body = pattern.slice(1, last)
            const flags = pattern.slice(last + 1).replace(/[^gimsuy]/g, '')
            if (!isSafeCustomRegex(body)) continue
            const finalFlags = flags.includes('g') ? flags : `${flags}g`
            const multiline = body.includes('\\n') || body.includes('\\r') || flags.includes('s')
            rules.push({ regex: new RegExp(body, finalFlags), replace, isRegex: true, multiline })
        } else {
            const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            rules.push({ regex: new RegExp(escaped, 'g'), replace, isRegex: false, multiline: false })
        }
        if (rules.length >= 30) break
    }
    return rules
}

/**
 * Purify TXT chapter text synchronously in bounded O(N) time.
 * @param {string} text
 * @param {{ enabled?: boolean, stripAds?: boolean, collapseBlankLines?: boolean, customRulesText?: string }} [config]
 * @returns {string}
 */
export function purifyTxtContent(text, config = {}) {
    const src = String(text || '')
    if (!config || config.enabled === false) return src

    const stripAds = config.stripAds !== false
    const collapseBlankLines = config.collapseBlankLines !== false
    const customRules = config.customRulesText ? parseCustomPurifyRules(config.customRulesText) : []

    let lines = src.replace(/\r\n?/g, '\n').split('\n')

    if (stripAds) {
        lines = lines.filter(line => {
            const trimmed = line.trim()
            if (!trimmed) return true
            if (CHAPTER_SAFEGUARD_RE.test(trimmed)) return true
            if (trimmed.length > 180) return true // Avoid filtering long narrative prose paragraphs
            return !DEFAULT_TXT_AD_PATTERNS.some(re => re.test(trimmed))
        })
    }

    for (const rule of customRules) {
        const replace = text => rule.isRegex ? text.replace(rule.regex, rule.replace) : text.replace(rule.regex, () => rule.replace)
        if (rule.multiline) {
            const joined = replace(lines.join('\n'))
            lines = joined.split('\n')
        } else {
            lines = lines.map(line => (line.length > 4096 ? line : replace(line)))
        }
    }

    let out = lines.join('\n')

    if (collapseBlankLines) {
        out = out
            .replace(/[ \t]+$/gm, '')
            .replace(/\n{3,}/g, '\n\n')
            .trim()
    }

    return out
}
