import test from 'node:test'
import assert from 'node:assert/strict'
import { tapDirection, trackSelectionEdge, releaseSelectionEdge, trackPdfEdge,
    prepareBodyType, waitForBodyType } from '../js/reading-interaction.js'
import { prepareSheet, beginPreview, endPreview, updateSheet } from '../js/curl-session.js'

import { PageTurnController } from '../js/page-turn-controller.js'

test('a failed serif snapshot uses live pages without switching mid-drag', () => {
    const ctrl = Object.create(PageTurnController.prototype)
    ctrl.mode = 'cover'
    ctrl.adapter = { needsLiveText: () => true }
    assert.equal(ctrl.getEffectiveMode(), 'slide')
    assert.equal(ctrl.getEffectiveMode(true), 'cover')
    ctrl.touchStart = { liveText: false }
    assert.equal(ctrl.getEffectiveMode(), 'cover')
    ctrl.touchStart = { liveText: true }
    ctrl.adapter.needsLiveText = () => false
    assert.equal(ctrl.getEffectiveMode(), 'slide')
    ctrl.touchStart = null
    assert.equal(ctrl.getEffectiveMode(), 'cover')
})

test('thumb zones leave the centre and landscape bottom available to tools', () => {
    assert.equal(tapDirection(10, 240, 390, 844), 'prev')
    assert.equal(tapDirection(260, 240, 390, 844), null)
    assert.equal(tapDirection(260, 800, 390, 844), 'next')
    assert.equal(tapDirection(260, 360, 844, 390), null)
    assert.equal(tapDirection(-1, 120, 390, 844), null)
})

test('only body fonts participate in the bounded wait', async () => {
    const families = []
    const doc = { fonts: { load: spec => families.push(spec) } }
    await prepareBodyType({ font: 'serif', preserveOriginalStyles: true }, doc)
    assert.equal(families.length, 0)
    await prepareBodyType({ font: 'serif' }, doc)
    assert.deepEqual(families, ['400 18px "Noto Serif SC"', '400 18px "Lora"'])
    await waitForBodyType(new Promise(() => {}), 5)
})

test('absolute drag is independent of intermediate projected points', () => {
    const renderer = { renderPose: pose => pose }
    for (const dir of ['next', 'prev']) {
        const prevUnroll = dir === 'prev'
        const sign = prevUnroll ? 1 : -1
        const curl = { W: 390, H: 844, dir, prevUnroll, startY: 720,
            c: { x: 390, y: 720 }, baseD: { x: prevUnroll ? -390 : 390, y: 720 } }
        updateSheet(renderer, curl, sign * 40, 2)
        const first = structuredClone(curl.pose)
        updateSheet(renderer, curl, sign * 340, -620)
        updateSheet(renderer, curl, sign * 40, 2)
        assert.deepEqual(curl.pose, first)
    }
})

test('cold preview cancels or commits once, warm turn leaves source in place', () => {
    const offsets = []
    const pager = {
        getSlideDragContext: () => ({ canVisualRightInSection: true, canVisualLeftInSection: true }),
        beginSlideDrag: () => ({ stride: 390 }),
        setSlideDragOffset: x => offsets.push(x),
        endSlideDrag: ({ commitVisualDir }) => offsets.push(commitVisualDir),
    }
    const shots = { current: { canvas: {} }, prev: { canvas: {} } }
    const adapter = { view: { renderer: pager }, getCurlSnapshot: key => shots[key] }
    for (const commit of [false, true]) {
        const curl = { ...prepareSheet(adapter, 'next'), dir: 'next' }
        assert.ok(beginPreview(curl))
        endPreview(curl, commit)
        endPreview(curl, commit)
    }
    assert.deepEqual(offsets, [-390, 0, -390, 1])
    assert.equal(prepareSheet(adapter, 'prev').currentSnap, shots.prev)
    shots.next = { canvas: {} }
    assert.equal(prepareSheet(adapter, 'next').pager, null)
    pager.getSlideDragContext = () => null
    delete shots.next
    assert.equal(prepareSheet(adapter, 'next'), null)
})

test('edge selection needs a sustained corner hold and a live chapter', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const rect = () => ({ left: 0, top: 0, width: 390, height: 844 })
    const doc = { defaultView: { frameElement: { getBoundingClientRect: rect } } }
    let turns = 0
    const renderer = {
        page: 1, getContents: () => [{ doc }], getBoundingClientRect: rect,
        getSlideDragContext: () => ({ page: 1, isRtl: false, canVisualRightInSection: true }),
        commitRenderedPage: dir => { turns += dir; return true },
    }
    globalThis.app = { foliateView: { renderer } }
    t.after(() => { delete globalThis.app })
    const drag = { role: 'end', active: true, pages: 0, touch: true }
    let resumed = false
    const move = x => trackSelectionEdge(drag, doc, x, 820, () => { resumed = true })
    move(370)
    t.mock.timers.tick(590)
    move(160)
    t.mock.timers.tick(100)
    assert.equal(turns, 0)
    move(380)
    t.mock.timers.tick(600)
    await Promise.resolve()
    assert.ok(resumed)
    move(380)
    releaseSelectionEdge(drag)
    t.mock.timers.tick(1000)
    assert.equal(turns, 1)
})

import { createSettlePlan, evaluateSettlePose, geometry as curlGeometry, meshes as curlMeshes, smoothstep } from '../js/curl-geometry.js'
import { markerLayers, calibrateHighlightOpacity, markerContextFromAnnotation } from '../foliate-js-main/marker.js'

test('PDF edge scrolling stops on release before the next hit test', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const port = { scrollTop: 0, getBoundingClientRect: () => ({ top: 0, bottom: 800, height: 800 }) }
    globalThis.requestAnimationFrame = fn => fn()
    t.after(() => { delete globalThis.requestAnimationFrame })
    let active = true
    let hits = 0
    trackPdfEdge(port, {}, 790, () => active, () => ++hits)
    t.mock.timers.tick(600)
    active = false
    await Promise.resolve()
    assert.equal(port.scrollTop, 44)
    assert.equal(hits, 0)
})

test('curl settle straightens diagonal release to zero residual paper and zero exit shadow', () => {
    const W = 390, H = 844
    const cases = [
        { dir: 'next', prevUnroll: false, c: { x: W, y: 720 }, d: { x: 110, y: 260 }, commit: true },
        { dir: 'next', prevUnroll: false, c: { x: W, y: 140 }, d: { x: 80, y: 610 }, commit: true },
        { dir: 'next', prevUnroll: false, c: { x: W, y: 422 }, d: { x: 180, y: 422 }, commit: true },
        { dir: 'prev', prevUnroll: true, c: { x: W, y: 700 }, d: { x: 120, y: 240 }, commit: true },
        { dir: 'prev', prevUnroll: true, c: { x: W, y: 700 }, d: { x: -240, y: 310 }, commit: false },
        { dir: 'next', prevUnroll: false, c: { x: W, y: 700 }, d: { x: 260, y: 250 }, commit: false },
    ]
    for (const sample of cases) {
        const plan = createSettlePlan(sample, { vx: sample.commit ? -0.9 : 0.6, vy: -0.4 }, sample.commit, W, H)
        const finalPose = evaluateSettlePose(plan, 1)
        assert.equal(finalPose.d.y, sample.c.y)
        const g = curlGeometry(finalPose, W, H)
        const m = curlMeshes(g, 16)
        const expectsGone = (sample.dir === 'next' && sample.commit) || (sample.prevUnroll && !sample.commit)
        if (expectsGone) {
            assert.equal(m.flat.length, 0)
            let remain = 0
            for (let i = 0; i < m.bend.length; i += 8) {
                if (m.bend[i] > remain) remain = m.bend[i]
            }
            assert.ok(remain <= 1e-4, `expected zero remaining sheet, got ${remain}`)
            assert.ok(smoothstep(0, Math.max(12, W * 0.12), remain) <= 1e-4)
        } else {
            assert.equal(g.flat, true)
        }
    }
})

test('marker strokes vary stably by annotation seed, limit pooling to true ends, and calibrate dark contrast', () => {
    const quad = [40, 100, 280, 100, 40, 124, 280, 124]
    const signatures = new Set()
    let pooledCount = 0
    for (let i = 0; i < 12; i++) {
        const ctx = markerContextFromAnnotation({ id: `hl-sample-${i}`, text: '月光落在纸上。' }, { theme: 'sepia', isDark: false, isFirst: true, isLast: true })
        const a = markerLayers(quad, 0, ctx)
        const b = markerLayers(quad, 0, ctx)
        assert.deepEqual(a, b)
        signatures.add(a[0].path)
        if (a.length > 3) pooledCount++
    }
    assert.ok(signatures.size >= 8, '12 single-line annotations should not share identical outlines')
    assert.ok(pooledCount > 0 && pooledCount < 12, 'end-stroke pooling should be varied, not uniform')

    // Middle lines never draw end-stroke pooling; dark mode reduces pooling density; theme opacity calibrates cleanly.
    const mid = markerLayers(quad, 0, markerContextFromAnnotation({ id: 'hl-sample-2', text: '月光落在纸上。' }, { theme: 'light', isDark: false, isFirst: true, isLast: false }))
    assert.equal(mid.length, 3)
    const darkOp = calibrateHighlightOpacity(0.35, 'dark', true)
    const lightOp = calibrateHighlightOpacity(0.35, 'light', false)
    const sepiaOp = calibrateHighlightOpacity(0.35, 'sepia', false)
    assert.ok(darkOp < lightOp && lightOp < sepiaOp)
})

test('rapid taps remain enabled during programmatic settling while post-drag ghost taps stay blocked', () => {
    const ctrl = new PageTurnController({
        container: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 390, height: 844 }) },
        mode: 'cover',
    })
    ctrl.state = 'settling'
    ctrl._settlingFromTouch = false
    assert.equal(ctrl.shouldSuppressTap(), true)
    assert.equal(ctrl.shouldSuppressTap({ allowRapidTap: true }), false)
    ctrl._settlingFromTouch = true
    assert.equal(ctrl.shouldSuppressTap({ allowRapidTap: true }), true)
    ctrl.destroy()
})
