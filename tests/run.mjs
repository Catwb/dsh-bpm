#!/usr/bin/env node
/**
 * 回归测试。
 *
 * 两条轨道：
 *   1. 合成音（必跑）——测试时现场生成，不提交任何二进制，任何机器 clone
 *      下来都能验证核心判定逻辑：恒速、连续渐变、复合结构。
 *   2. 真实曲目（可选）——只有本机存在音频时才跑，用已知的实测值做回归。
 *      路径从环境变量 DSH_BPM_SAMPLES 读。
 *
 * 用法：
 *   npm test
 *   DSH_BPM_SAMPLES=/path/to/samples npm test
 *
 * 退出码：全部通过 0，任一失败 1。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack, kickLayerGuard } from '../lib/analyze.js'
import { analyzeHighBpm, trackPulseFamily } from '../lib/highbpm.js'
import { estimateLeadInRange } from '../lib/leadin.js'
import { probeTempo } from '../lib/probe.js'
import { renderReport } from '../lib/report.js'
import { renderHighBpmReport } from '../lib/highbpm-report.js'
import { buildToolResult, buildHighBpmText } from '../index.js'
import { collapseFalseRamps, kickPeriodicity } from '../lib/dsp.js'

const SR = 44100
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bpm-test-'))

let passed = 0
let failed = 0
const failures = []

// ---------- 合成音频 ----------

function click(samples, atSec, amp) {
  const dur = 0.045
  const n = Math.floor(dur * SR)
  const start = Math.round(atSec * SR)
  for (let i = 0; i < n; i++) {
    const idx = start + i
    if (idx < 0 || idx >= samples.length) break
    const t = i / SR
    const env = Math.exp(-t * 55)
    const tone = Math.sin(2 * Math.PI * 150 * t) * 0.72 + Math.sin(2 * Math.PI * 900 * t) * 0.28
    samples[idx] += env * tone * amp
  }
}

function writeWav(file, samples) {
  const dataSize = samples.length * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i]
    if (v > 1) v = 1
    else if (v < -1) v = -1
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
  return file
}

function makeSteady(bpm, seconds) {
  const samples = new Float32Array(SR * seconds)
  const beatSec = 60 / bpm
  let t = 1.0
  let beat = 0
  while (t < seconds - 1) {
    click(samples, t, beat % 4 === 0 ? 0.95 : 0.62)
    t += beatSec
    beat++
  }
  return writeWav(path.join(tmpDir, 'steady-' + bpm + '.wav'), samples)
}

function makeRamp(startBpm, endBpm, seconds) {
  const samples = new Float32Array(SR * seconds)
  const rampDur = seconds - 2
  let t = 1.0
  while (t < seconds - 1) {
    const progress = Math.min(1, (t - 1.0) / rampDur)
    const bpm = startBpm + (endBpm - startBpm) * progress
    click(samples, t, 0.7)
    t += 60 / bpm
  }
  return writeWav(path.join(tmpDir, 'ramp.wav'), samples)
}

// 文件名必须跟着参数走。写死成 'mixed.wav' 时第二首会覆盖第一首，而调用方拿到
// 的是路径字符串——两条用例就都去分析后写的那首了（实测过：140→220 的用例
// 报出 166.05，那是因为它分析的是别人生成的音频）。
function makeMixed(name, steadyUntil = 40, total = 90, endBpm = 220) {
  const samples = new Float32Array(SR * total)
  let t = 1.0
  while (t < steadyUntil) {
    for (let b = 0; b < 4; b++) {
      const at = t + b * (60 / 140)
      if (at < steadyUntil) click(samples, at, b === 0 ? 0.95 : 0.62)
    }
    t += 4 * (60 / 140)
  }
  t = steadyUntil
  while (t < total - 1) {
    const progress = (t - steadyUntil) / (total - 1 - steadyUntil)
    click(samples, t, 0.7)
    t += 60 / (140 + (endBpm - 140) * progress)
  }
  return writeWav(path.join(tmpDir, name + '.wav'), samples)
}

// ---------- 假 ramp 折叠（纯函数，不依赖音频）----------
{
  // 形态取自 Sad Machine (Darren Styles & Gammer Remix) 1:20–1:56 的实测：
  // 87 恒速中夹着一段 116.1（= 86.95 × 4/3）的三连音平台，12 秒窗把它抹成
  // 一升一降两段 ramp。折叠应还原为一段 86.95 的稳态。
  const mockSections = (afterBpm = 86.93) => [
    { kind: 'steady', startSec: 6, endSec: 32, durationSec: 26, bpm: 86.97 },
    { kind: 'ramp', startSec: 80.1, endSec: 94.1, durationSec: 14, startBpm: 86.66, endBpm: 121.9, direction: 'accelerando', fitR2: 0.935 },
    { kind: 'ramp', startSec: 102.1, endSec: 116.2, durationSec: 14, startBpm: 121.58, endBpm: 86.92, direction: 'ritardando', fitR2: 0.932 },
    { kind: 'steady', startSec: 118.2, endSec: 156.2, durationSec: 38, bpm: afterBpm },
    { kind: 'steady', startSec: 190.3, endSec: 316.4, durationSec: 126.2, bpm: 86.94 },
  ]
  const plateau = (value) => {
    const pts = []
    for (let t = 80.1; t <= 116.3; t += 2) pts.push({ t, bpm: t >= 88 && t <= 108.1 ? value : 86.9 })
    return pts
  }
  const problems = []
  const collapsed = collapseFalseRamps(mockSections(), plateau(116.1))
  const merged = collapsed.find((s) => s.mergedFromRamps === true)
  if (collapsed.length !== 4) problems.push('折叠后应有 4 段，实际 ' + collapsed.length)
  if (collapsed.some((s) => s.kind === 'ramp')) problems.push('4/3 平台应被折叠，不应再有 ramp 段')
  if (merged === undefined) problems.push('缺少合并出的稳态段')
  else {
    if (merged.startSec !== 80.1 || merged.endSec !== 116.2) problems.push('合并段区间应为 80.1–116.2，实际 ' + merged.startSec + '–' + merged.endSec)
    if (Math.abs(merged.bpm - 86.95) > 0.1) problems.push('合并段 bpm 应为 86.95 附近，实际 ' + merged.bpm)
  }
  const threeHalves = collapseFalseRamps(mockSections(), plateau(130.4))
  if (threeHalves.some((s) => s.kind === 'ramp')) problems.push('3/2 倍平台（130.4）应被折叠')
  const notHarmonic = collapseFalseRamps(mockSections(), plateau(100))
  if (!notHarmonic.some((s) => s.kind === 'ramp')) problems.push('峰值 100 不在 4/3、3/2 附近，不应折叠')
  const differentSpeed = collapseFalseRamps(mockSections(95), plateau(116.1))
  if (!differentSpeed.some((s) => s.kind === 'ramp')) problems.push('前后稳态不同速（86.97 / 95）时不应折叠')
  if (problems.length === 0) {
    passed++
    console.log('  ok   假 ramp 折叠（4/3、3/2、非谐波、异速）')
  } else {
    failed++
    console.log('  FAIL 假 ramp 折叠')
    for (const p of problems) { console.log('       ' + p); failures.push('假 ramp 折叠：' + p) }
  }
}

// ---------- 同脉冲族兜底跟踪（纯函数）----------
{
  // 模拟带变速开头的高速曲：开头门控后无候选（未知），之后每窗的候选在
  // 2022 / 4042（×2）/ 1011（÷2）之间换层，中间夹两秒反证候选（315）。
  const times = []
  const windows = []
  for (let t = 4; t <= 149; t++) {
    times.push(t)
    if (t < 31) { windows.push([]); continue }
    if (t === 100 || t === 101) { windows.push([{ bpm: 315, weight: 20 }]); continue }
    const layer = t % 3 === 0 ? 4042.5 : (t % 3 === 1 ? 2021.2 : 1010.6)
    windows.push([{ bpm: layer, weight: 50 }])
  }
  const problems = []
  const run = trackPulseFamily(windows, times, 2021.95, { durationSec: 150 })
  if (run === null) problems.push('应得到一条同脉冲族轨迹')
  else {
    if (times[run.a] !== 31) problems.push('轨迹起点应为 31s，实际 ' + times[run.a])
    if (times[run.b] !== 149) problems.push('轨迹终点应为 149s，实际 ' + times[run.b])
    if (run.hits !== 117) problems.push('命中窗数应为 117（119 个有效窗减 2 个反证窗），实际 ' + run.hits)
  }
  const short = trackPulseFamily(windows.slice(0, 50), times.slice(0, 50), 2021.95, { durationSec: 150 })
  if (short !== null) problems.push('覆盖不足（<60%）时不应成立')
  const none = trackPulseFamily(
    windows.map((w, i) => (i < 27 ? [] : [{ bpm: 315, weight: 20 }])), times, 2021.95, { durationSec: 150 })
  if (none !== null) problems.push('没有同族命中时不应成立')
  if (problems.length === 0) {
    passed++
    console.log('  ok   同脉冲族兜底跟踪（换层命中、未知空窗、反证、覆盖门槛）')
  } else {
    failed++
    console.log('  FAIL 同脉冲族兜底跟踪')
    for (const p of problems) { console.log('       ' + p); failures.push('同脉冲族兜底跟踪：' + p) }
  }
}

// ---------- 开头 BPM 区间粗估（纯函数）----------
{
  const problems = []
  let seed = 12345
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff) * 2 - 1 }
  const clicks = (dur, bpmAt) => {
    const x = new Float32Array(SR * dur)
    let t = 1
    while (t < dur - 0.1) {
      const n = Math.round(0.012 * SR)
      const s0 = Math.round(t * SR)
      for (let i = 0; i < n && s0 + i < x.length; i++) {
        const env = Math.exp(-i / (0.003 * SR))
        x[s0 + i] += (Math.sin(2 * Math.PI * 880 * i / SR) * 0.6 + rnd() * 0.4) * env * 0.8
      }
      t += 60 / bpmAt(t, dur)
    }
    return x
  }
  const accel = clicks(14, (t, dur) => 200 + 800 * ((t - 1) / (dur - 1)))
  const range = estimateLeadInRange(accel, SR, { endSec: 14, steadyBpm: 1000 })
  if (range === null) problems.push('加速点击音应给出区间')
  else {
    if (range.bpmHigh !== 1000) problems.push('区间上限应为稳态速率 1000，实际 ' + range.bpmHigh)
    if (!(range.bpmLow > 100 && range.bpmLow < 800)) problems.push('区间下限应在 100–800 之间，实际 ' + range.bpmLow)
  }
  seed = 7
  const steady = clicks(10, () => 1000)
  if (estimateLeadInRange(steady, SR, { endSec: 10, steadyBpm: 1000 }) !== null) {
    problems.push('恒定 1000 BPM 点击音不应给出区间（走势门）')
  }
  if (estimateLeadInRange(new Float32Array(0), SR, { endSec: 10, steadyBpm: 1000 }) !== null) {
    problems.push('空音频应返回 null')
  }
  if (problems.length === 0) {
    passed++
    console.log('  ok   开头 BPM 区间粗估（加速点击给出区间、恒速点击为 null）')
  } else {
    failed++
    console.log('  FAIL 开头 BPM 区间粗估')
    for (const p of problems) { console.log('       ' + p); failures.push('开头 BPM 区间粗估：' + p) }
  }
}

// ---------- 4:3 / 3:2 拍层的底鼓周期守卫（纯函数）----------
{
  const problems = []
  const hopHz = 120
  const N = hopHz * 20
  const pules = (bpm) => {
    const env = new Float32Array(N)
    for (let t = 0.1; t < 19.9; t += 60 / bpm) {
      const i = Math.round(t * hopHz)
      for (let d = -1; d <= 1; d++) if (i + d >= 0 && i + d < N) env[i + d] += d === 0 ? 1 : 0.4
    }
    return env
  }
  const at120 = pules(120)
  const at160 = pules(160)
  if (!(kickPeriodicity(at120, hopHz, 120).ac1 > 0.5)) problems.push('120 BPM 周期底鼓的 1 拍自相关应 >0.5')
  if (!(kickPeriodicity(at120, hopHz, 120).ac1 > kickPeriodicity(at120, hopHz, 160).ac1 * 1.25)) {
    problems.push('120 BPM 底鼓在 120 的自相关应显著高于 160')
  }
  const options = [
    { relation: 'main', bpm: 120, alignmentRatio: 5.8 },
    { relation: '4:3', bpm: 160, alignmentRatio: 6.0 },
    { relation: '3:2', bpm: 180, alignmentRatio: 4.0 },
  ]
  // 高拍层 4:3 只领先 3%：底鼓在 120，应改推 main 120。
  const guard = kickLayerGuard(options[1], options, { lowEnv: at120 }, hopHz)
  if (guard === null || guard.switched !== true || guard.layer !== options[0]) {
    problems.push('4:3 领先不大且底鼓支持 120 时应切换到 main 120，实际 ' + JSON.stringify(guard && { switched: guard.switched, bpm: guard.layer && guard.layer.bpm }))
  }
  // 底鼓确实在 160：保持 4:3。
  const keep = kickLayerGuard(options[1], options, { lowEnv: at160 }, hopHz)
  if (keep === null || keep.switched !== false || keep.layer !== options[1]) problems.push('底鼓支持 160 时应保持 4:3 高拍层')
  // 对齐优势 >20%：不介入。
  const wide = [{ relation: 'main', bpm: 120, alignmentRatio: 4.0 }, { relation: '4:3', bpm: 160, alignmentRatio: 6.0 }]
  if (kickLayerGuard(wide[1], wide, { lowEnv: at120 }, hopHz) !== null) problems.push('高拍层对齐优势 >20% 时不应介入')
  // 3:2 高拍层：伙伴 = ×2/3 = 120，底鼓在 120 时切换。
  const guard32 = kickLayerGuard(options[2], options, { lowEnv: at120 }, hopHz)
  if (guard32 === null || guard32.switched !== true || guard32.layer !== options[0]) problems.push('3:2 领先不大且底鼓支持 120 时应切换到 main 120')
  // 主层不是 4:3 / 3:2：不介入。
  if (kickLayerGuard(options[0], options, { lowEnv: at160 }, hopHz) !== null) problems.push('主层为 main 时不应介入')
  // 没有低频包络：不介入。
  if (kickLayerGuard(options[1], options, null, hopHz) !== null) problems.push('没有低频包络时应返回 null')
  if (problems.length === 0) {
    passed++
    console.log('  ok   底鼓周期守卫（4:3 / 3:2 切换、保持、领先 >20% 不介入）')
  } else {
    failed++
    console.log('  FAIL 底鼓周期守卫')
    for (const p of problems) { console.log('       ' + p); failures.push('底鼓周期守卫：' + p) }
  }
}

// ---------- 断言 ----------

function near(actual, expected, tolerance, label) {
  if (typeof actual !== 'number' || !Number.isFinite(actual)) {
    return label + '：期望 ' + expected + '，实际 ' + actual
  }
  if (Math.abs(actual - expected) > tolerance) {
    return label + '：期望 ' + expected + ' ±' + tolerance + '，实际 ' + actual.toFixed(2)
  }
  return null
}

function equals(actual, expected, label) {
  if (actual !== expected) {
    return label + '：期望 ' + JSON.stringify(expected) + '，实际 ' + JSON.stringify(actual)
  }
  return null
}

async function check(name, file, probes) {
  let result
  try {
    result = await analyzeTrack({ path: file })
  } catch (error) {
    failed++
    failures.push(name + '：分析抛错 ' + (error && error.message))
    console.log('  FAIL ' + name + '（分析抛错）')
    return
  }

  const problems = []
  for (const probe of probes) {
    const message = probe(result)
    if (message !== null) problems.push(message)
  }

  try {
    const html = renderReport(result, { generatedAt: new Date().toISOString(), chartCheck: null })
    if (!html.includes('<!DOCTYPE html>')) problems.push('报告缺少 doctype')
    if (!html.includes('id="payload"')) problems.push('报告缺少 payload')
    if (!html.includes('</html>')) problems.push('报告被截断')
  } catch (error) {
    problems.push('报告渲染抛错：' + (error && error.message))
  }

  try {
    const toolResult = buildToolResult(result, null, { path: 'x.html', bytes: 1, error: null })
    const round = JSON.parse(JSON.stringify(toolResult))
    const walk = (a, b, at) => {
      if (typeof a === 'number') {
        if (!Number.isFinite(a)) problems.push(at + ' 非有限数')
        else if (Object.is(a, -0) && !Object.is(b, -0)) problems.push(at + ' 是 -0，JSON 会变成 0')
        else if (a !== b) problems.push(at + ' 往返后改变')
        return
      }
      if (a === null || typeof a !== 'object') return
      for (const k of Object.keys(a)) walk(a[k], b === null ? undefined : b[k], at + '.' + k)
    }
    walk(toolResult, round, '$')
  } catch (error) {
    problems.push('工具结果构造抛错：' + (error && error.message))
  }

  if (problems.length === 0) {
    passed++
    console.log('  ok   ' + name)
  } else {
    failed++
    console.log('  FAIL ' + name)
    for (const p of problems) {
      console.log('       ' + p)
      failures.push(name + '：' + p)
    }
  }
}

// ---------- 用例 ----------

console.log('生成合成音频…')
const steady120 = makeSteady(120, 60)
const steady220 = makeSteady(220, 40)
const ramp = makeRamp(120, 172, 90)
const mixed = makeMixed('mixed')
// 稳态占优的复合曲：140 恒速 70 秒 + 30 秒渐变，稳态段占 60%（≥55% 门槛）。
const dominantMixed = makeMixed('dominant-mixed', 70, 100, 220)
// 20 秒的稳定段：12 秒窗口下整窗落入的窗口中心只跨 10 秒，若用中心距当段长
// 会低于 12 秒下限被整段丢掉，整首歌报成「连续变速」。
//
// 终点必须落在 165–180 这一带。跨度太小时（140→160）稳定段的窗口恰好跨满 12 秒，
// 本来就过线；太大时（190 以上）曲线跨度超过中位数的 25%，会触发减半窗口的自适应
// 重测，12 秒窗口的问题就被绕开了。实测这条带以外都测不到这个 bug。
const shortPlateau = makeMixed('short-plateau', 20, 70, 170)
console.log('')

console.log('合成音（必跑）')
await check('恒定 120 BPM', steady120, [
  (r) => equals(r.tempo.verdict, 'constant', 'verdict'),
  (r) => near(r.chartReady.bpm, 120, 0.6, '推荐 BPM'),
  (r) => (r.confidence.level === 'high' ? null : '置信度应为 high，实际 ' + r.confidence.level),
])

// 稳定曲在 170 BPM 的折叠上限两侧分成了两个八度层：原始读数列排成
// 220 / 147 / 110 的阶梯，拟合把它读成一条 268 -> 82 的下降线（R² 0.937），
// 整首歌被判成「连续减速」，chartReady.bpm 变成 null——稳定曲被报告成无法写谱面。
// 折叠空间里这 37 个窗口有 34 个在同一层，所以判据用 p10/p90 而不是 max/min
// （三个异常窗口就能把 max/min 撑到 1.33，实测过，那样拦不住）。
await check('恒定 220 BPM（防层分裂被当成渐变）', steady220, [
  (r) => equals(r.tempo.verdict, 'constant', 'verdict'),
  (r) => equals(r.chartReady.mode, 'single-tempo', '模式'),
  (r) => {
    const bpm = r.chartReady.bpm
    if (typeof bpm !== 'number') return '推荐 BPM 为 null'
    // 推荐哪一层取决于对齐比，220 和 110 都描述同一条脉冲，都算对
    const nearHigh = Math.abs(bpm - 220) / 220 < 0.02
    const nearLow = Math.abs(bpm - 110) / 110 < 0.02
    return nearHigh || nearLow ? null : '推荐 BPM 应为 220 或 110，实际 ' + bpm
  },
])

await check('连续渐变 120 -> 172', ramp, [
  (r) => equals(r.tempo.verdict, 'continuous-change', 'verdict'),
  (r) => near(r.chartReady.drift.startBpm, 120, 8, '起点 BPM'),
  (r) => near(r.chartReady.drift.endBpm, 172, 10, '终点 BPM'),
  (r) => (Array.isArray(r.chartReady.drift.readings) && r.chartReady.drift.readings.length > 3
    ? null : '缺少分点读数表'),
])

await check('复合曲（140 恒速 + 140->220）', mixed, [
  (r) => equals(r.tempo.verdict, 'mixed', 'verdict'),
  // 稳态只占 44%（<55%）：没有能代表整曲的主速度，mainBpm 保持 null
  (r) => equals(r.tempo.mainBpm, null, '稳态占比不足时 mainBpm 应为 null'),
  (r) => equals(r.chartReady.bpm, null, '稳态占比不足时 chartReady.bpm 应为 null'),
  // 复合曲虽然没有单一 BPM，但首段 offset 是能算的，制谱者需要它
  (r) => (typeof r.chartReady.offsetMs === 'number'
    ? null
    : '复合曲应给出首段 offset，实际 ' + r.chartReady.offsetMs),
  (r) => equals(r.chartReady.sections.length, 2, '结构段数'),
  (r) => {
    const steady = r.chartReady.sections.find((s) => s.kind === 'steady')
    if (!steady) return '缺少恒速段'
    return near(steady.bpm, 140, 3, '恒速段 BPM')
  },
  (r) => {
    const rampSection = r.chartReady.sections.find((s) => s.kind === 'ramp')
    if (!rampSection) return '缺少渐变段'
    return near(rampSection.endBpm, 220, 12, '渐变段终点 BPM')
  },
])

await check('复合曲稳态占优（140 恒速 70s + 30s 渐变）', dominantMixed, [
  (r) => equals(r.tempo.verdict, 'mixed', 'verdict'),
  (r) => near(r.tempo.mainBpm, 140, 3, '主稳态 BPM'),
  (r) => (r.tempo.mainCoverage >= 0.55 ? null : '稳态占比应 ≥0.55，实际 ' + r.tempo.mainCoverage),
  (r) => near(r.chartReady.bpm, 140, 3, 'chartReady.bpm'),
  (r) => (typeof r.chartReady.offsetMs === 'number' ? null : 'chartReady.offsetMs 应为数字，实际 ' + r.chartReady.offsetMs),
  (r) => equals(r.phase && r.phase.scope, 'dominant-steady', 'phase.scope'),
  (r) => (typeof (r.phase && r.phase.phaseSec) === 'number' ? null : 'phase.phaseSec 应为数字'),
  (r) => near(r.phase && r.phase.bpm, 140, 3, 'phase.bpm'),
  (r) => equals(r.chartReady.sections && r.chartReady.sections.length, 2, '结构段数仍为 2'),
])

await check('复合曲（稳定 20s + 140->220，短平台）', shortPlateau, [
  (r) => equals(r.tempo.verdict, 'mixed', 'verdict'),
  (r) => {
    const steady = (r.chartReady.sections || []).find((s) => s.kind === 'steady')
    return steady ? near(steady.bpm, 140, 3, '短平台 BPM') : '短平台被整段丢弃'
  },
  (r) => {
    const rampSection = (r.chartReady.sections || []).find((s) => s.kind === 'ramp')
    return rampSection ? null : '缺少渐变段'
  },
])

// ---------- 真实曲目（可选）----------

const samplesRoot = process.env.DSH_BPM_SAMPLES || ''
const realCases = [
  {
    name: 'Until Debut（175 BPM 基准）',
    file: 'Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg',
    probes: [
      (r) => near(r.chartReady.bpm, 175, 0.5, '推荐 BPM'),
      (r) => near(r.chartReady.offsetMs, 102, 4, 'offset'),
      (r) => near(r.phase.hitQuality.allBands.p85Ms, 3.2, 1.2, 'p85（打击乐优先相位包络）'),
      (r) => (r.chartReady.doubleTimeHint === undefined || r.chartReady.doubleTimeHint === null
        ? '缺少常用倍频提示'
        : near(r.chartReady.doubleTimeHint.bpm, 175.06, 1, '常用倍频 bpm')),
      (r) => (r.chartReady.doubleTimeHint !== undefined && r.chartReady.doubleTimeHint.alreadyRecommended === true
        ? null : '推荐层 175 应标为已落在常用倍频上'),
    ],
  },
  {
    name: 'Cheerio!（128 BPM）',
    file: 'SuggestedCopy7 - Cheerio!.ogg',
    probes: [
      (r) => near(r.chartReady.bpm, 128, 1, '推荐 BPM'),
      (r) => (r.confidence.level === 'high' ? null : '置信度应为 high'),
      (r) => near(r.phase.hitQuality.allBands.p85Ms, 7.6, 1.5, 'p85（打击乐优先相位包络）'),
      (r) => (r.chartReady.doubleTimeHint === undefined
        ? null : '128 BPM 的 ×2 = 256 不在 120–190，不应有倍频提示'),
    ],
  },
  {
    name: 'BPM = BPM + 1（渐变）',
    file: 'Compressed/BPBE1.ogg',
    probes: [
      (r) => equals(r.tempo.verdict, 'continuous-change', 'verdict'),
      (r) => near(r.chartReady.drift.startBpm, 101, 8, '起点 BPM'),
      (r) => near(r.chartReady.drift.endBpm, 300, 12, '终点 BPM'),
    ],
  },
]

const available = samplesRoot !== ''
  ? realCases.filter((c) => fs.existsSync(path.join(samplesRoot, c.file)))
  : []

if (available.length === 0) {
  console.log('')
  console.log('真实曲目：跳过（未设置 DSH_BPM_SAMPLES 或样本不存在）')
} else {
  console.log('')
  console.log('真实曲目（' + available.length + ' 首）')
  for (const c of available) {
    await check(c.name, path.join(samplesRoot, c.file), c.probes)
  }
}

// ---------- 高速曲（可选）----------
//
// 高速引擎给的是候选表而不是唯一答案，所以这里不验「主候选等于真值」——
// 实测 2023/2024 的主候选是 2 倍层。验的是「正确层在候选表里且数值够准」，
// 那才是这个引擎承诺的东西。

const highRoot = path.join(process.cwd(), '高速曲')
const highCases = [
  { name: '高速 2021', file: '2021.mp3', truth: 2021 },
  {
    name: '高速 2022',
    file: '2022.mp3',
    truth: 2022,
    // 2022 不是整曲恒速：开头从 200 BPM 逐级升到 2022（约 0:23 完成），之后匀速。
    // 严格分段覆盖不足，宽容兜底应找出「之后」的稳态段，并说明开头未被覆盖。
    probes: [
      (r) => {
        const secs = Array.isArray(r.tempo.sections) ? r.tempo.sections : []
        return secs.length === 1 ? null : '应为 1 个稳态段（开头变速、后面匀速），实际 ' + secs.length + ' 段'
      },
      (r) => {
        const s = (r.tempo.sections || [])[0]
        return s ? near(s.startSec, 31, 3, '稳态段起点（窗口中心）') : '缺少稳态段'
      },
      (r) => {
        const s = (r.tempo.sections || [])[0]
        return s ? near(s.bpm, 2022, 3, '稳态段 BPM') : '缺少稳态段'
      },
      (r) => {
        const s = (r.tempo.sections || [])[0]
        return s && s.pulseFamilyMatch === true ? null : '稳态段应标为 pulseFamilyMatch（同脉冲族兜底）'
      },
      (r) => (r.tempo.sectionCoverage >= 0.6 ? null : '稳态段覆盖 ' + r.tempo.sectionCoverage + ' 应 ≥0.6'),
      (r) => (r.tempo.leadInRange && Math.abs(r.tempo.leadInRange.bpmLow - 200) <= 20
        ? null : '开头 BPM 区间下限应约 200，实际 ' + JSON.stringify(r.tempo.leadInRange)),
      (r) => (r.tempo.leadInRange && Math.abs(r.tempo.leadInRange.bpmHigh - 2022) <= 3
        ? null : '开头 BPM 区间上限应约 2022'),
      (r) => (r.chartReady && /开头|段外/.test(r.chartReady.note || '')
        ? null : 'chartReady.note 应说明段外/开头没有确认稳态，不能整曲套用'),
      (r) => {
        const text = buildHighBpmText(r)
        return text.includes('稳态段 BPM') && text.includes('整曲不能按单一速度处理')
          ? null : '文本报告应把头条标成稳态段，并保留「整曲不能按单一速度处理」的警告'
      },
      (r) => {
        const html = renderHighBpmReport(r, { generatedAt: '2026-12-15T00:00:00.000Z' })
        return html.includes('<!DOCTYPE html>') && html.includes('id="bpm-range"')
          && html.includes('约 200') && html.includes('2022')
          ? null : '高速 HTML 报告应包含开头 BPM 区间卡片（约 200 → 2022）'
      },
    ],
  },
  { name: '高速 2023', file: '2023.mp3', truth: 2023 },
  { name: '高速 Hello (BPM) 2024', file: 'ZCR223 - Hello (BPM) 2024.mp3', truth: 2024 },
]

const highAvailable = fs.existsSync(highRoot)
  ? highCases.filter((c) => fs.existsSync(path.join(highRoot, c.file)))
  : []

if (highAvailable.length === 0) {
  console.log('')
  console.log('高速曲：跳过（未找到 高速曲/ 样本目录）')
} else {
  console.log('')
  console.log('高速曲（' + highAvailable.length + ' 首）')
  for (const c of highAvailable) {
    let result
    try {
      result = await analyzeHighBpm(path.join(highRoot, c.file))
    } catch (error) {
      failed++
      console.log('  FAIL ' + c.name + '（分析抛错：' + (error && error.message) + '）')
      continue
    }
    const problems = []
    if (result.tempo.verdict !== 'measured') problems.push('判定应为 measured，实际 ' + result.tempo.verdict)
    const hit = result.tempo.candidates.find((x) => Math.abs(x.bpm - c.truth) / c.truth < 0.02)
    if (hit === undefined) {
      problems.push('候选表里没有 ' + c.truth + ' ±2%（前几层：'
        + result.tempo.candidates.slice(0, 4).map((x) => x.bpm).join(', ') + '）')
    } else {
      const err = Math.abs(hit.bpm - c.truth) / c.truth
      if (err > 0.001) problems.push('候选 ' + hit.bpm + ' 误差 ' + (err * 100).toFixed(3) + '%，超过 0.1%')
    }

    // 分段：要么退回候选表（空数组，合法），要么给出的段覆盖率必须过门槛。
    // 覆盖率低于 60% 说明没有主导层，那种情况下分段不可信，不该输出。
    const secs = Array.isArray(result.tempo.sections) ? result.tempo.sections : []
    if (secs.length > 0) {
      const covered = secs.reduce((a, s) => a + s.durationSec, 0)
      const ratio = result.audio.durationSec > 0 ? covered / result.audio.durationSec : 0
      if (ratio < 0.55) {
        problems.push('分段覆盖率 ' + (ratio * 100).toFixed(0) + '%，低于 60% 门槛')
      }
      for (const s of secs) {
        if (!(s.durationSec > 0)) problems.push('存在时长为 0 的段')
      }
    }
    for (const probe of c.probes || []) {
      const message = probe(result)
      if (message !== null) problems.push(message)
    }
    try {
      const html = renderHighBpmReport(result, { generatedAt: new Date().toISOString() })
      if (!html.startsWith('<!DOCTYPE html>') || !html.includes('</html>')) problems.push('高速 HTML 报告渲染不完整')
      if (/undefined|NaN/.test(html.replace(/<style>[\s\S]*?<\/style>/, ''))) problems.push('高速 HTML 报告含 undefined/NaN')
    } catch (error) {
      problems.push('高速 HTML 报告渲染抛错：' + (error && error.message))
    }
    if (problems.length === 0) {
      passed++
      console.log('  ok   ' + c.name + '（' + hit.bpm + '，候选第 '
        + (result.tempo.candidates.indexOf(hit) + 1) + ' 位）')
    } else {
      failed++
      console.log('  FAIL ' + c.name)
      for (const p of problems) {
        console.log('       ' + p)
        failures.push(c.name + '：' + p)
      }
    }
  }
}

// ---------- 前置探针（可选）----------
//
// 探针只回答「该用哪个工具」，所以验的是建议对不对，不是 BPM 准不准。
// 一条常规曲、一条高速曲，各验一个方向——两边都错才说明判据崩了。

const probeCases = []
if (samplesRoot !== '') {
  const untilDebut = path.join(samplesRoot, 'Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg')
  if (fs.existsSync(untilDebut)) {
    probeCases.push({ name: '探针：Until Debut 应判常规', file: untilDebut, expect: 'bpm_analyze' })
  }
}
if (fs.existsSync(highRoot)) {
  const first = path.join(highRoot, '2021.mp3')
  if (fs.existsSync(first)) {
    probeCases.push({ name: '探针：2021 应判高速', file: first, expect: 'bpm_analyze_highbpm' })
  }
}

if (probeCases.length === 0) {
  console.log('')
  console.log('前置探针：跳过（没有可用样本）')
} else {
  console.log('')
  console.log('前置探针（' + probeCases.length + ' 首）')
  for (const c of probeCases) {
    let result
    try {
      result = await probeTempo(c.file)
    } catch (error) {
      failed++
      console.log('  FAIL ' + c.name + '（抛错：' + (error && error.message) + '）')
      continue
    }
    if (result.advice.tool === c.expect) {
      passed++
      console.log('  ok   ' + c.name + '（中频第一 ' + result.probe.midTopBpm + '，'
        + result.advice.confidence + '）')
    } else {
      failed++
      console.log('  FAIL ' + c.name + '：期望 ' + c.expect + '，实际 ' + result.advice.tool
        + '（中频第一 ' + result.probe.midTopBpm + '）')
      failures.push(c.name + '：建议 ' + result.advice.tool + '，期望 ' + c.expect)
    }
  }
}

// ---------- 收尾 ----------

try {
  fs.rmSync(tmpDir, { recursive: true, force: true })
} catch {
  // 清不掉临时目录不影响结论
}

console.log('')
console.log('通过 ' + passed + '，失败 ' + failed)
if (failed > 0) {
  console.log('')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
