import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')

const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i++) {
        await Promise.resolve()
    }
}

// =========================================================================
// G1: Markdown Sidecar '$' Replacement Safety
// =========================================================================
test('G1: mergeMarkdownSidecar preserves literal $&, $\', $`, $$, $1 patterns in notes', async () => {
    const { mergeMarkdownSidecar } = await import('../js/markdown-sidecar.js')
    const book = { id: 'b1', title: 'Dollar Patterns Guide', author: 'Tester' }
    const trickyNote = "Cost is $& and $' and $` and $$ and $100."
    const trickyText = "Quote with $& and $$ and $2 literal tokens."

    const initial = mergeMarkdownSidecar('', book, [
        { id: 'h1', bookId: 'b1', text: trickyText, note: trickyNote, createdAt: 1000, updatedAt: 1000 }
    ])
    assert.ok(initial.content.includes(trickyNote), 'initial sidecar output must keep literal $ sequences intact')
    assert.ok(initial.content.includes(trickyText), 'initial sidecar quote must keep literal $ sequences intact')

    const updatedNote = "Updated $& $' $` $$ $9 note"
    const updated = mergeMarkdownSidecar(initial.content, book, [
        { id: 'h1', bookId: 'b1', text: trickyText, note: updatedNote, createdAt: 1000, updatedAt: 2000 }
    ])
    assert.ok(updated.content.includes(updatedNote), 're-merging updated note must keep literal $ sequences intact')
    assert.ok(updated.content.includes(trickyText), 'existing quote must stay uncorrupted')
})

// =========================================================================
// G2: TXT Purifier False Positives, Literal '$', and ReDoS Resistance
// =========================================================================
test('G2: txt-purifier spares normal technical URLs while stripping novel ads', async () => {
    const { purifyTxtContent } = await import('../js/txt-purifier.js')
    const input = [
        'Chapter 1 Overview',
        'See docs at https://github.com/rust-lang/rust for examples.',
        'Reference: https://en.wikipedia.org/wiki/Markdown',
        '请记住本书首发域名：www.biquge.com',
        '手机版阅读 http://m.example.top',
        'End of section.'
    ].join('\n')

    const cleaned = purifyTxtContent(input, { enabled: true, stripAds: true, collapseBlankLines: true })
    assert.ok(cleaned.includes('https://github.com/rust-lang/rust'), 'technical GitHub URL in prose must not be stripped')
    assert.ok(cleaned.includes('https://en.wikipedia.org/wiki/Markdown'), 'Wikipedia reference URL must not be stripped')
    assert.ok(!cleaned.includes('biquge.com'), 'Chinese novel domain ad line must be stripped')
    assert.ok(!cleaned.includes('m.example.top'), 'Chinese mobile novel ad line must be stripped')
})

test('G2: txt-purifier treats plain rule replacement $ literally and rejects ReDoS patterns', async () => {
    const { isSafeCustomRegex, purifyTxtContent } = await import('../js/txt-purifier.js')
    assert.equal(isSafeCustomRegex('^(a+)+$'), false)
    assert.equal(isSafeCustomRegex('(a|aa)+'), false)
    assert.equal(isSafeCustomRegex('([a-zA-Z]+)*$'), false)
    assert.equal(isSafeCustomRegex('(\\w+)\\1'), false)
    assert.equal(isSafeCustomRegex('^第[0-9]+章$'), true)

    const out = purifyTxtContent('TOKEN here and evil aaaaaaaaaaaaaaaaaaaaaaaaa!', {
        enabled: true,
        stripAds: false,
        customRulesText: [
            'TOKEN => $& $$ $1',
            '/^(a+)+$/ => should-be-rejected'
        ].join('\n')
    })
    assert.ok(out.includes('$& $$ $1 here'), 'plain text rule must emit literal $ tokens')
    assert.ok(!out.includes('should-be-rejected'), 'unsafe nested-quantifier custom regex must be ignored')
})

// =========================================================================
// G6: Dictionary HTML Entity Decoding Without Double-Decode
// =========================================================================
test('G6: cleanDictionaryHtml decodes entities cleanly without double-unescaping', async () => {
    const { cleanDictionaryHtml } = await import('../js/custom-dict-importer.js')
    const cleaned = cleanDictionaryHtml('<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp;lt;b&amp;gt; &mdash; &#x2014; &#128;</p>')
    assert.ok(cleaned.includes('<script>alert("x")</script>'), 'standard entities must decode cleanly')
    assert.ok(cleaned.includes('&lt;b&gt;'), 'escaped &amp;lt; must decode once to &lt;, never double-unescape')
    assert.ok(cleaned.includes('—'), 'named and numeric mdash entities must decode')
    assert.ok(cleaned.includes('€'), 'Windows-1252 C1 &#128; codepoint must map to €')
})

// =========================================================================
// G3 & G4 Security Contracts (Source Verification)
// =========================================================================
test('G3 & G4: fs_register_sidecar_dir removed, autosync does not trust localStorage dir, OCR assets pinned by commit & sha256', () => {
    const libRs = fs.readFileSync(path.join(rootDir, 'src-tauri/src/lib.rs'), 'utf8')
    const fsRs = fs.readFileSync(path.join(rootDir, 'src-tauri/src/commands/fs.rs'), 'utf8')
    const bridgeJs = fs.readFileSync(path.join(rootDir, 'js/platformBridge.js'), 'utf8')
    const drawerJs = fs.readFileSync(path.join(rootDir, 'js/annotations-drawer-controller.js'), 'utf8')
    const ocrRs = fs.readFileSync(path.join(rootDir, 'src-tauri/src/commands/ocr_models.rs'), 'utf8')

    assert.equal(libRs.includes('fs_register_sidecar_dir'), false, 'lib.rs must not expose fs_register_sidecar_dir')
    assert.equal(fsRs.includes('pub fn fs_register_sidecar_dir'), false, 'fs.rs must remove fs_register_sidecar_dir')
    assert.equal(bridgeJs.includes('fs_register_sidecar_dir'), false, 'platformBridge.js must not invoke fs_register_sidecar_dir')
    assert.ok(libRs.includes('fs_get_sidecar_dir') && libRs.includes('fs_clear_sidecar_dir'), 'lib.rs must expose safe sidecar getters/clear')

    const schedStart = drawerJs.indexOf('scheduleMarkdownSidecarSync(')
    const schedSlice = drawerJs.slice(schedStart, schedStart + 500)
    assert.equal(schedSlice.includes("localStorage.getItem('linden_markdown_sidecar_dir')"), false, 'autosync gate must rely on Rust sidecar config instead of stale localStorage')

    const ocrProductionCode = ocrRs.split('#[cfg(test)]')[0]
    assert.equal(ocrProductionCode.includes('/resolve/main/'), false, 'ocr_models.rs must pin exact HuggingFace commit SHAs rather than mutable /resolve/main/')
    assert.ok(ocrRs.includes('expected_sha256:'), 'ocr_models.rs must declare expected_sha256 on assets')
    assert.ok(ocrRs.includes('onnxruntime-web@1.31.1/'), 'ocr_models.rs must pin onnxruntime-web version')
})

// =========================================================================
// S1: 3-Way Tie-Break Associativity (A+B)+C === A+(B+C)
// =========================================================================
test('S1: equal-timestamp 3-way merge is associative across permutations', async () => {
    const { mergeSyncData } = await import('../js/sync-model.js')
    const now = 1_700_000_000_000
    const ts = now - 10_000

    const makeDevice = (clientId, suffix) => ({
        version: 2,
        clientId,
        updatedAt: ts,
        booksMeta: [{ id: 'b1', title: `Title-${suffix}`, format: 'epub', documentHash: 'hash1', addedAt: ts, updatedAt: ts }],
        highlights: [{ id: 'h1', bookId: 'b1', text: 'quote', note: `note-${suffix}`, createdAt: ts, updatedAt: ts }],
        bookmarks: [{ id: 'bm1', bookId: 'b1', label: `bm-${suffix}`, createdAt: ts }],
        customLists: [{ id: 'cl1', name: `list-${suffix}`, bookIds: ['b1'], createdAt: ts, updatedAt: ts }],
        readingPresets: [{ id: 'pr1', name: `preset-${suffix}`, fontSize: 16, updatedAt: ts }],
        portals: [{ id: 'p1', sourceBookId: 'b1', targetBookId: 'b1', label: `portal-${suffix}`, updatedAt: ts }],
        settings: { theme: suffix, updatedAt: ts },
        customPalette: { primary: suffix, updatedAt: ts },
        chapterTranslations: [{
            id: 'b1::ch1',
            bookId: 'b1',
            sourceHash: 's1',
            parserVersion: 1,
            targetLanguage: 'zh',
            promptVersion: 1,
            status: 'completed',
            totalParagraphs: 1,
            updatedAt: ts,
            paragraphs: [{ id: 'p1', status: 'completed', translation: `tr-${suffix}` }]
        }],
        deletedRecords: []
    })

    const A = makeDevice('dev_alpha', 'A')
    const B = makeDevice('dev_beta', 'B')
    const C = makeDevice('dev_gamma', 'C')

    const opts = { localClientId: 'merger_local', nowMs: now }
    const ab_c = mergeSyncData(mergeSyncData(A, B, opts).merged, C, opts).merged
    const a_bc = mergeSyncData(A, mergeSyncData(B, C, opts).merged, opts).merged
    const ca_b = mergeSyncData(mergeSyncData(C, A, opts).merged, B, opts).merged

    assert.equal(ab_c.highlights[0].note, a_bc.highlights[0].note)
    assert.equal(ab_c.highlights[0].note, ca_b.highlights[0].note)
    assert.equal(ab_c.bookmarks[0].label, a_bc.bookmarks[0].label)
    assert.equal(ab_c.customLists[0].name, a_bc.customLists[0].name)
    assert.equal(ab_c.readingPresets[0].name, a_bc.readingPresets[0].name)
    assert.equal(ab_c.portals[0].label, a_bc.portals[0].label)
    assert.equal(ab_c.settings.theme, a_bc.settings.theme)
    assert.equal(ab_c.customPalette.primary, a_bc.customPalette.primary)
    assert.equal(ab_c.chapterTranslations[0].paragraphs[0].translation, a_bc.chapterTranslations[0].paragraphs[0].translation)
    assert.deepEqual(ab_c, a_bc)
    assert.deepEqual(ab_c, ca_b)
})

// =========================================================================
// S3: Commutative & Associative advancedSettings, bookSettingsOverrides, Unknown Fields
// =========================================================================
test('S3: advancedSettings, bookSettingsOverrides, and unknown top-level fields merge commutatively and associatively', async () => {
    const { mergeSyncData } = await import('../js/sync-model.js')
    const now = 1_700_000_000_000

    const makePayload = (clientId, adv, ov, customTop) => ({
        version: 2,
        clientId,
        booksMeta: [{ id: 'b1', title: 'Book', format: 'epub', documentHash: 'doc1', updatedAt: now - 5000 }],
        highlights: [],
        bookmarks: [],
        readingSessions: [],
        deletedRecords: [],
        advancedSettings: adv,
        bookSettingsOverrides: { b1: ov },
        ...customTop
    })

    const P1 = makePayload('dev1', { aiModel: 'gpt-4o', only1: true, updatedAt: now - 2000 }, { fontSize: 18, only1: 'x', updatedAt: now - 2000 }, { futureExt: { k1: 'a', shared: 'v1', updatedAt: now - 2000 }, localOnlyField: 11 })
    const P2 = makePayload('dev2', { aiModel: 'claude', only2: true, updatedAt: now - 1000 }, { fontSize: 22, only2: 'y', updatedAt: now - 1000 }, { futureExt: { k2: 'b', shared: 'v2', updatedAt: now - 1000 }, remoteOnlyField: 22 })
    const P3 = makePayload('dev3', { aiModel: 'gemini', only3: true, updatedAt: now - 1500 }, { fontSize: 20, only3: 'z', updatedAt: now - 1500 }, { futureExt: { k3: 'c', shared: 'v3', updatedAt: now - 1500 } })

    const opts = { localClientId: 'merger', nowMs: now }
    const m12 = mergeSyncData(P1, P2, opts).merged
    const m21 = mergeSyncData(P2, P1, opts).merged
    assert.deepEqual(m12.advancedSettings, m21.advancedSettings, 'advancedSettings must be commutative')
    assert.deepEqual(m12.bookSettingsOverrides, m21.bookSettingsOverrides, 'bookSettingsOverrides must be commutative')
    assert.equal(m12.advancedSettings.aiModel, 'claude')
    assert.equal(m12.advancedSettings.only1, true)
    assert.equal(m12.advancedSettings.only2, true)
    assert.equal(m12.bookSettingsOverrides.b1.fontSize, 22)
    assert.equal(m12.localOnlyField, 11)
    assert.equal(m12.remoteOnlyField, 22)
    assert.deepEqual(m12.futureExt, m21.futureExt)

    const m12_3 = mergeSyncData(m12, P3, opts).merged
    const m1_23 = mergeSyncData(P1, mergeSyncData(P2, P3, opts).merged, opts).merged
    assert.deepEqual(m12_3.advancedSettings, m1_23.advancedSettings)
    assert.deepEqual(m12_3.bookSettingsOverrides, m1_23.bookSettingsOverrides)
    assert.deepEqual(m12_3.futureExt, m1_23.futureExt)
})

// =========================================================================
// S4: >60-Day Tombstone Anti-Resurrection & Surviving Book Child Preservation
// =========================================================================
test('S4: >60-day tombstones still block resurrection while warning staleDeviceWarning', async () => {
    const { mergeSyncData, TOMBSTONE_TTL_MS } = await import('../js/sync-model.js')
    const now = 1_700_000_000_000
    const oldDeletedAt = now - TOMBSTONE_TTL_MS - 30 * 86400_000 // 90 days ago
    const evenOlderEditAt = oldDeletedAt - 5 * 86400_000

    const local = {
        clientId: 'dev_a',
        lastSyncedAt: now - 1000,
        booksMeta: [],
        highlights: [],
        bookmarks: [],
        deletedRecords: [{ id: 'b_old', type: 'book', deletedAt: oldDeletedAt }]
    }
    const staleOfflineDevice = {
        clientId: 'dev_stale',
        lastSyncedAt: oldDeletedAt - 1000,
        booksMeta: [{ id: 'b_old', title: 'Ghost Book', format: 'epub', addedAt: evenOlderEditAt, updatedAt: evenOlderEditAt }],
        highlights: [{ id: 'h_old', bookId: 'b_old', text: 'ghost', createdAt: evenOlderEditAt, updatedAt: evenOlderEditAt }],
        bookmarks: [],
        deletedRecords: []
    }

    const res = mergeSyncData(local, staleOfflineDevice, { localClientId: 'dev_a', nowMs: now })
    assert.equal(res.merged.booksMeta.length, 0, '90-day-old tombstone must still suppress ghost book resurrection')
    assert.equal(res.merged.highlights.length, 0)
    assert.equal(res.merged.deletedRecords.some(t => t.id === 'b_old' && t.deletedAt === oldDeletedAt), true, '90-day tombstone must be retained')
    assert.equal(res.stats.staleDeviceWarning, true, 'advisory staleDeviceWarning must still trigger')
})

test('S4: surviving re-imported book preserves its child notes/bookmarks/drawings/translations/portals', async () => {
    const { mergeSyncData } = await import('../js/sync-model.js')
    const now = 1_700_000_000_000

    const local = {
        clientId: 'dev_a',
        booksMeta: [{ id: 'b1', title: 'Surviving Book', format: 'pdf', documentHash: 'h_surv', updatedAt: now - 1000 }],
        highlights: [{ id: 'hl1', bookId: 'b1', text: 'important', createdAt: now - 500, updatedAt: now - 500 }],
        bookmarks: [{ id: 'bm1', bookId: 'b1', page: 5, createdAt: now - 500 }],
        pdfDrawings: [{ id: 'b1_page_1', bookId: 'b1', page: 1, updatedAt: now - 500, strokes: [{ id: 's1', updatedAt: now - 500 }] }],
        chapterTranslations: [{ id: 'b1::c1', bookId: 'b1', sourceHash: 's', parserVersion: 1, targetLanguage: 'zh', promptVersion: 1, status: 'completed', updatedAt: now - 500, paragraphs: [{ id: '1', status: 'completed', translation: '译' }] }],
        portals: [{ id: 'p1', sourceBookId: 'b1', targetBookId: 'b1', createdAt: now - 500, updatedAt: now - 500 }],
        deletedRecords: []
    }
    const remote = {
        clientId: 'dev_b',
        booksMeta: [],
        highlights: [],
        bookmarks: [],
        deletedRecords: [{ id: 'b1', type: 'book', deletedAt: now - 5000 }]
    }

    const res = mergeSyncData(local, remote, { localClientId: 'dev_a', nowMs: now })
    assert.equal(res.merged.booksMeta.length, 1, 'book re-saved after deletion must survive')
    assert.equal(res.merged.highlights.length, 1, 'surviving book highlights must NOT be wiped out')
    assert.equal(res.merged.bookmarks.length, 1, 'surviving book bookmarks must NOT be wiped out')
    assert.equal(res.merged.pdfDrawings.length, 1, 'surviving book pdfDrawings must NOT be wiped out')
    assert.equal(res.merged.chapterTranslations.length, 1, 'surviving book translations must NOT be wiped out')
    assert.equal(res.merged.portals.length, 1, 'surviving book portals must NOT be wiped out')
})

// =========================================================================
// N2: Cross-Type Tombstone Collision Prevention
// =========================================================================
test('N2: tombstone for bookmark/chapter_translation/portal with same ID does not delete unrelated types', async () => {
    const { mergeSyncData } = await import('../js/sync-model.js')
    const now = 1_700_000_000_000

    const local = {
        clientId: 'dev_a',
        booksMeta: [{ id: 'shared-id', title: 'Book', format: 'epub', updatedAt: now - 10_000 }],
        highlights: [{ id: 'shared-id', bookId: 'shared-id', text: 'keep me', createdAt: now - 10_000, updatedAt: now - 10_000 }],
        chapterTranslations: [{ id: 'shared-id', bookId: 'shared-id', sourceHash: 's', parserVersion: 1, targetLanguage: 'zh', promptVersion: 1, status: 'completed', updatedAt: now - 10_000, paragraphs: [{ id: '1', status: 'completed', translation: '保留' }] }],
        portals: [{ id: 'shared-id', sourceBookId: 'shared-id', targetBookId: 'shared-id', createdAt: now - 10_000, updatedAt: now - 10_000 }],
        deletedRecords: []
    }
    const remote = {
        clientId: 'dev_b',
        deletedRecords: [{ id: 'shared-id', type: 'bookmark', deletedAt: now - 100 }]
    }

    const res = mergeSyncData(local, remote, { localClientId: 'dev_a', nowMs: now })
    assert.equal(res.merged.booksMeta.length, 1)
    assert.equal(res.merged.highlights.length, 1, 'bookmark tombstone must not suppress highlight with same id')
    assert.equal(res.merged.chapterTranslations.length, 1, 'bookmark tombstone must not suppress chapterTranslation with same id')
    assert.equal(res.merged.portals.length, 1, 'bookmark tombstone must not suppress portal with same id')
})

// =========================================================================
// N5: WebDavStorageProvider Routes by fileName Instead of Overwriting Sync State
// =========================================================================
test('N5: WebDavStorageProvider routes markdown mirror and sync json separately without clobbering', async () => {
    const prevWindow = globalThis.window
    try {
        const { WebDavStorageProvider } = await import(`../js/storage-providers.js?t=${Date.now()}`)
        const calls = []
        globalThis.window = {
            platformBridge: {
                isTauri: true,
                async fetchRemoteSyncState(cfg) {
                    calls.push({ fn: 'fetchRemoteSyncState', cfg })
                    return { exists: true, data: { version: 2 }, etag: 'e1' }
                },
                async saveRemoteSyncState(cfg, data, etag) {
                    calls.push({ fn: 'saveRemoteSyncState', data, etag })
                    return { success: true, etag: 'e2' }
                },
                async webdavReadTextFile(cfg, fileName) {
                    calls.push({ fn: 'webdavReadTextFile', fileName })
                    return { exists: true, content: '# Markdown', etag: 'md1' }
                },
                async webdavWriteTextFile(cfg, fileName, content, opts) {
                    calls.push({ fn: 'webdavWriteTextFile', fileName, content, opts })
                    return { success: true, etag: 'md2' }
                }
            }
        }

        const dav = new WebDavStorageProvider({ serverUrl: 'https://dav.example.com/dav/', username: 'u', password: 'p' })

        await dav.writeFile('LindenLeaf_Reading_Notes_and_Stats.md', '# Summary', { contentType: 'text/markdown; charset=utf-8' })
        await dav.readFile('LindenLeaf_Reading_Notes_and_Stats.md')
        await dav.writeFile('linden_sync_data.json', JSON.stringify({ version: 2 }), { ifMatch: 'e1' })
        await dav.readFile('linden_sync_data.json')

        assert.deepEqual(calls.map(c => c.fn), [
            'webdavWriteTextFile',
            'webdavReadTextFile',
            'saveRemoteSyncState',
            'fetchRemoteSyncState'
        ])
        assert.equal(calls[0].fileName, 'LindenLeaf_Reading_Notes_and_Stats.md')
        assert.equal(calls[0].content, '# Summary')
        assert.equal(calls[2].fn, 'saveRemoteSyncState')
        assert.deepEqual(calls[2].data, { version: 2 })

        // Fail closed when partial bridge lacks webdavWriteTextFile
        globalThis.window.platformBridge = {
            isTauri: true,
            async saveRemoteSyncState() {
                throw new Error('BUG: saveRemoteSyncState must not be called for markdown file!')
            },
            async fetchRemoteSyncState() {
                throw new Error('BUG: fetchRemoteSyncState must not be called for markdown file!')
            }
        }
        await assert.rejects(() => dav.writeFile('LindenLeaf_Reading_Notes_and_Stats.md', '# Notes'), /without webdavWriteTextFile/)
        await assert.rejects(() => dav.readFile('LindenLeaf_Reading_Notes_and_Stats.md'), /without webdavReadTextFile/)
    } finally {
        if (prevWindow === undefined) delete globalThis.window
        else globalThis.window = prevWindow
    }
})

// =========================================================================
// N1, N3, N4: db.js Transaction Commit Ordering, Error Rejection & Tombstone Persistence
// =========================================================================
function createControlledMockIndexedDB() {
    const stores = new Map([
        ['highlights', new Map()],
        ['bookmarks', new Map()],
        ['custom_lists', new Map()],
        ['deleted_records', new Map()],
        ['reading_sessions', new Map()],
        ['books', new Map()],
        ['settings', new Map()]
    ])
    let pendingTx = null
    let failDeletedRead = false

    const makeTx = (storeNames) => {
        const staged = new Map()
        for (const s of storeNames) {
            staged.set(s, new Map(stores.get(s) || []))
        }
        const tx = {
            objectStoreNames: { contains: name => stores.has(name) },
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            _commit() {
                for (const [s, map] of staged.entries()) {
                    stores.set(s, map)
                }
                tx.oncomplete?.()
            },
            _abort(err = new Error('Simulated tx abort')) {
                tx.error = err
                tx.onabort?.()
            },
            objectStore(name) {
                const map = staged.get(name)
                return {
                    get(id) {
                        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
                        queueMicrotask(() => {
                            if (name === 'deleted_records' && failDeletedRead) {
                                req.error = new Error('Simulated IDB read error')
                                req.onerror?.()
                                return
                            }
                            req.result = map?.get(id)
                            req.onsuccess?.()
                        })
                        return req
                    },
                    getAll() {
                        const req = { result: undefined, error: null, onsuccess: null, onerror: null }
                        queueMicrotask(() => {
                            if (name === 'deleted_records' && failDeletedRead) {
                                req.error = new Error('Simulated IDB getAll error')
                                req.onerror?.()
                                return
                            }
                            req.result = Array.from(map?.values() || [])
                            req.onsuccess?.()
                        })
                        return req
                    },
                    put(val) {
                        map?.set(val.id, structuredClone(val))
                        return { onsuccess: null, onerror: null }
                    },
                    delete(id) {
                        map?.delete(id)
                        return { onsuccess: null, onerror: null }
                    }
                }
            }
        }
        pendingTx = tx
        return tx
    }

    const dbObj = {
        objectStoreNames: { contains: name => stores.has(name) },
        transaction(names) {
            const arr = Array.isArray(names) ? names : [names]
            return makeTx(arr)
        },
        close() {}
    }

    const indexedDBMock = {
        open() {
            const req = { result: dbObj, onupgradeneeded: null, onblocked: null, onsuccess: null, onerror: null }
            queueMicrotask(() => req.onsuccess?.({ target: req }))
            return req
        }
    }

    return {
        stores,
        indexedDBMock,
        getPendingTx: () => pendingTx,
        setFailDeletedRead: v => { failDeletedRead = v }
    }
}

test('N3 & N4: db.js mutations wait strictly for tx.oncomplete (reject on abort) and getAllDeletedRecords rejects on DB error', async () => {
    const prevIdb = globalThis.indexedDB
    const mock = createControlledMockIndexedDB()
    globalThis.indexedDB = mock.indexedDBMock

    try {
        const dbMod = await import(`../js/db.js?phase0=${Date.now()}`)

        const waitForPendingSettlement = async (fnPromise) => {
            let settled = false
            fnPromise.then(() => { settled = true }, () => { settled = true })
            await flushMicrotasks(12)
            assert.equal(settled, false, 'Promise must NOT resolve on request.onsuccess before tx.oncomplete')
            return settled
        }

        // 1. applySyncedHighlight resolves only on tx.oncomplete
        const pHl = dbMod.applySyncedHighlight({ id: 'h1', bookId: 'b1', text: 'abc', updatedAt: 100 })
        await waitForPendingSettlement(pHl)
        mock.getPendingTx()._commit()
        assert.equal(await pHl, true)
        assert.equal(mock.stores.get('highlights').get('h1')?.text, 'abc')

        // 2. Aborted transaction must reject and not commit
        const pHlAbort = dbMod.applySyncedHighlight({ id: 'h2', bookId: 'b1', text: 'aborted', updatedAt: 100 })
        await waitForPendingSettlement(pHlAbort)
        mock.getPendingTx()._abort(new Error('Disk full'))
        await assert.rejects(pHlAbort, /Disk full|Transaction aborted/)
        assert.equal(mock.stores.get('highlights').has('h2'), false)

        // 3. deleteHighlight / applySyncedBookmark / deleteBookmark / applySyncedCustomList wait for tx.oncomplete
        const pDelHl = dbMod.deleteHighlight('h1', true, 200)
        await waitForPendingSettlement(pDelHl)
        mock.getPendingTx()._commit()
        assert.equal(await pDelHl, true)
        assert.equal(mock.stores.get('deleted_records').get('h1')?.type, 'highlight')

        const pBm = dbMod.applySyncedBookmark({ id: 'bm1', bookId: 'b1', createdAt: 150 })
        await waitForPendingSettlement(pBm)
        mock.getPendingTx()._commit()
        assert.equal(await pBm, true)

        const pDelBm = dbMod.deleteBookmark('bm1', true, 250)
        await waitForPendingSettlement(pDelBm)
        mock.getPendingTx()._commit()
        assert.equal(await pDelBm, true)

        const pCl = dbMod.applySyncedCustomList({ id: 'cl1', name: 'Favorites', updatedAt: 300 })
        await waitForPendingSettlement(pCl)
        mock.getPendingTx()._commit()
        assert.equal(await pCl, true)

        // 4. Cross-type tombstone check inside applySyncedHighlight
        const hlColliding = dbMod.applySyncedHighlight({ id: 'bm1', bookId: 'b1', text: 'same id as deleted bookmark', updatedAt: 100 })
        await flushMicrotasks(12)
        mock.getPendingTx()._commit()
        assert.equal(await hlColliding, true, 'bookmark tombstone bm1 must not block highlight bm1 in applySyncedHighlight')

        // 5. N4: getAllDeletedRecords rejects on IDB error rather than silently returning []
        mock.setFailDeletedRead(true)
        await assert.rejects(dbMod.getAllDeletedRecords(), /Simulated IDB getAll error/)
        mock.setFailDeletedRead(false)

        // 6. N1: applySyncedTombstonesBatch persists non-surviving remote tombstones and respects survivingTypedKeys
        const pBatch = dbMod.applySyncedTombstonesBatch(
            [
                { id: 'remote_dead_hl', type: 'highlight', deletedAt: 900 },
                { id: 'surviving_hl', type: 'highlight', deletedAt: 400 }
            ],
            { survivingTypedKeys: new Set(['highlight:surviving_hl']) }
        )
        await flushMicrotasks(12)
        mock.getPendingTx()._commit()
        const written = await pBatch
        assert.equal(written, 1)
        assert.equal(mock.stores.get('deleted_records').get('remote_dead_hl')?.deletedAt, 900)
        assert.equal(mock.stores.get('deleted_records').has('surviving_hl'), false)
    } finally {
        if (prevIdb === undefined) delete globalThis.indexedDB
        else globalThis.indexedDB = prevIdb
    }
})

test('N1: applyMergedPayload persists remote tombstones via applySyncedTombstonesBatch while protecting surviving items', async () => {
    const { applyMergedPayload } = await import('../js/syncEngine.js')
    const persistedCalls = []
    const deletedHighlights = []

    const mockDb = {
        async getAllBooks() { return [{ id: 'b1', title: 'Book 1', format: 'epub', updatedAt: 100 }] },
        async getAllDeletedRecords() { return [] },
        async getAllBooksMeta() { return [{ id: 'b1', title: 'Book 1', format: 'epub', updatedAt: 100 }] },
        async getAllHighlights() { return [{ id: 'h_local_newer', bookId: 'b1', text: 'keep', updatedAt: 500 }] },
        async getAllBookmarks() { return [] },
        async getAllCustomLists() { return [] },
        async getAllReadingSessions() { return [] },
        async getAllChapterTranslations() { return [] },
        async getAllPortals() { return [] },
        async getSetting() { return null },
        async saveBookMeta() {},
        async deleteHighlight(id, recTomb, delTime) {
            deletedHighlights.push({ id, recTomb, delTime })
            return id !== 'h_local_newer'
        },
        async deleteBookmark() { return true },
        async deleteCustomList() { return true },
        async applySyncedHighlightsBatch() {},
        async applySyncedTombstonesBatch(tombstones, options) {
            persistedCalls.push({ tombstones, survivingTypedKeys: options.survivingTypedKeys })
            return tombstones.length
        }
    }

    await applyMergedPayload({
        booksMeta: [{ id: 'b1', title: 'Book 1', format: 'epub', updatedAt: 100 }],
        highlights: [],
        bookmarks: [],
        readingSessions: [],
        customLists: [],
        deletedRecords: [
            { id: 'h_remote_only', type: 'highlight', deletedAt: 300 },
            { id: 'h_local_newer', type: 'highlight', deletedAt: 200 }
        ]
    }, mockDb)

    assert.equal(deletedHighlights.length, 2)
    assert.equal(persistedCalls.length, 1, 'applyMergedPayload must call applySyncedTombstonesBatch')
    assert.equal(persistedCalls[0].survivingTypedKeys.has('highlight:h_local_newer'), true, 'locally protected item must remain in survivingTypedKeys')
    assert.equal(persistedCalls[0].survivingTypedKeys.has('highlight:h_remote_only'), false)
})
