/**
 * ADOFAI chart reading, for verification only.
 *
 * DESIGN.md §5.4 draws a hard line: the chart may check a finished measurement
 * and must never enter one. The reason is not purity — if a chart's BPM reached
 * the autocorrelation, the reported tempo would merely repeat the chart and
 * prove nothing. The MM2 variable-tempo result only counts as cross-validation
 * because 148 s came out of the waveform while "2:28" came from a human.
 *
 * So this module is deliberately read-only and deliberately narrow: it pulls the
 * chart's own `bpm` and `offset` and nothing else participates in the answer.
 *
 * Note on `SetSpeed`: ADOFAI charts carry hundreds of `speedType: "Bpm"` events
 * whose values are the SCROLL speed, not the music tempo (DESIGN.md §9, item 4).
 * Reading those as tempo is a mistake that has already been made twice here.
 */

import fs from 'node:fs'

/**
 * Read either supported chart format.
 *
 * ADOFAI (.adofai) and Phigros (.json) are both JSON, but they describe tempo
 * very differently: ADOFAI keeps one `bpm` and `offset` at the top level, Phigros
 * puts a `bpm` on EVERY judge line and measures `offset` in seconds. Detection is
 * by content rather than extension, because a Phigros chart is usually just
 * `Chart_*.json` and an ADOFAI file can be renamed.
 *
 * @param {string} filePath - absolute path to a `.adofai` or Phigros `.json`.
 * @returns {{format:string, bpm:number|null, offsetMs:number|null, path:string, bytes:number, note:string|null}}
 */
export function readChart(filePath) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new Error('cannot read chart ' + filePath + ': ' + String(error && error.message !== undefined ? error.message : error))
  }

  // A UTF-8 BOM is invisible in an editor and lethal to JSON.parse: the file then
  // falls through to the regex fallback, which can only recover top-level scalars
  // and silently loses the structure (a Phigros chart would not even be
  // recognised). Charts exported on Windows carry one often enough to matter.
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)

  let doc = null
  try {
    doc = JSON.parse(raw)
  } catch {
    // Older ADOFAI charts sometimes carry a trailing comma or a comment; the two
    // fields are flat scalars at the top level, so a targeted match is enough.
    const bpmMatch = /"bpm"\s*:\s*(-?[0-9.]+)/.exec(raw)
    const offsetMatch = /"offset"\s*:\s*(-?[0-9.]+)/.exec(raw)
    if (bpmMatch === null && offsetMatch === null) {
      throw new Error('chart is not valid JSON and no top-level "bpm"/"offset" could be read: ' + filePath)
    }
    return {
      format: 'adofai',
      bpm: bpmMatch === null ? null : Number(bpmMatch[1]),
      offsetMs: offsetMatch === null ? null : Number(offsetMatch[1]),
      path: filePath,
      bytes: Buffer.byteLength(raw, 'utf8'),
      note: '文件不是严格合法的 JSON，已按字段名模式读出 bpm 与 offset',
    }
  }

  if (Array.isArray(doc.judgeLineList)) return readPhigros(filePath, doc, raw)
  return readAdofai(filePath, doc, raw)
}

/**
 * `bpm` and `offset` from an ADOFAI level.
 *
 * Three places a tempo can live, in order of how much they deserve trust:
 *
 * 1. `SetText` with `tag: "bpm"` — the author's own displayed tempo. On a
 *    variable-tempo chart this is the only field that states the real value:
 *    BPM = BPM + 1 writes 101, 102, ... 300 into it.
 * 2. `SetSpeed.beatsPerMinute / bpmMultiplier` — the engine's internal figure.
 *    Its SCALE is not stable: the same chart uses 202 with multiplier 2 for 101,
 *    then 432 with multiplier 1 for the 108 that follows. Dividing is not a
 *    reliable reconstruction.
 * 3. `settings.bpm` (modern) or top-level `bpm` (legacy) — merely the starting
 *    value, superseded by the first speed event on almost every current chart.
 *
 * Before this, only (3) was read, so a chart that starts at 200 and immediately
 * jumps to 101 was compared at 200 — and the measurement, which had correctly
 * found 101, was reported as unrelated to it.
 */
function readAdofai(filePath, doc, raw) {
  const settings = doc.settings !== null && typeof doc.settings === 'object' ? doc.settings : {}
  const pick = (key) => {
    if (typeof doc[key] === 'number' && Number.isFinite(doc[key])) return doc[key]
    if (typeof settings[key] === 'number' && Number.isFinite(settings[key])) return settings[key]
    return null
  }
  const actions = Array.isArray(doc.actions) ? doc.actions : []

  const declared = []
  for (const action of actions) {
    if (action === null || typeof action !== 'object') continue
    if (action.eventType !== 'SetText' || action.tag !== 'bpm') continue
    const value = Number(action.decText)
    if (Number.isFinite(value) && value > 0) declared.push(value)
  }

  const offset = pick('offset')
  const base = {
    format: 'adofai',
    offsetMs: offset,
    offsetUnit: 'millisecond',
    path: filePath,
    bytes: Buffer.byteLength(raw, 'utf8'),
  }

  if (declared.length > 0) {
    const low = Math.min(...declared)
    const high = Math.max(...declared)
    return {
      ...base,
      bpm: declared[0],
      bpmRange: { min: low, max: high },
      bpmPoints: declared.length,
      note: declared.length > 1
        ? '谱面标注了 ' + declared.length + ' 个速度点，' + low + ' → ' + high + ' BPM；核对以首个速度点 ' + declared[0] + ' 为准'
        : null,
    }
  }

  // No declared tempo: fall back to the starting value.
  const bpm = pick('bpm')
  return {
    ...base,
    bpm,
    note: bpm === null && settings.bpm !== undefined
      ? 'settings.bpm 不是有效数字，未能读取谱面 BPM'
      : null,
  }
}

/**
 * A Phigros chart keeps a `bpm` on every judge line and an `offset` in SECONDS.
 *
 * Lines may disagree: some charts deliberately give different lines different
 * tempo, and averaging them would invent a tempo no one charted. The most common
 * value is taken as the chart's nominal tempo, and any disagreement is reported
 * instead of hidden.
 */
function readPhigros(filePath, doc, raw) {
  const lines = Array.isArray(doc.judgeLineList) ? doc.judgeLineList : []
  const counts = new Map()
  let noteCount = 0

  for (const line of lines) {
    if (line === null || typeof line !== 'object') continue
    noteCount += (Array.isArray(line.notesAbove) ? line.notesAbove.length : 0)
      + (Array.isArray(line.notesBelow) ? line.notesBelow.length : 0)
    const bpm = line.bpm
    if (typeof bpm === 'number' && Number.isFinite(bpm) && bpm > 0) {
      counts.set(bpm, (counts.get(bpm) || 0) + 1)
    }
  }

  const ranked = [...counts.entries()].sort((left, right) => right[1] - left[1])
  const offsetRaw = typeof doc.offset === 'number' && Number.isFinite(doc.offset) ? doc.offset : null

  return {
    format: 'phigros',
    bpm: ranked.length > 0 ? ranked[0][0] : null,
    bpmVariants: ranked.length > 1
      ? ranked.map(([bpm, judgeLines]) => ({ bpm, judgeLines }))
      : [],
    // Phigros measures offset in seconds; the rest of this module works in
    // milliseconds, so the conversion happens once, here.
    offsetMs: offsetRaw === null ? null : Math.round(offsetRaw * 1000),
    offsetRaw,
    offsetUnit: 'second',
    judgeLines: lines.length,
    notes: noteCount,
    path: filePath,
    bytes: Buffer.byteLength(raw, 'utf8'),
    note: ranked.length > 1
      ? '谱面有 ' + ranked.length + ' 种 BPM，按判定线数量取主值 ' + ranked[0][0]
      : null,
  }
}

/**
 * How the chart's own tempo relates to the measured one.
 *
 * Clockhands measured 89.99 while its chart says 135. Neither number is wrong:
 * 90 x 3/2 = 135, so both describe one pulse grouped differently — three beats
 * to the bar versus two. Reporting only a phase delta made a correct measurement
 * look like an error, so the relation is stated in words before any delta.
 *
 * @param {number} measuredBpm - the measurement's folded main tempo.
 * @param {number} chartBpm - the chart's `bpm` field.
 * @returns {{ratio:number, kind:string, text:string}|null}
 */
/**
 * Which measured value should be compared against a chart's tempo.
 *
 * A chart states where the song STARTS; `tempo.mainBpm` is a whole-file summary.
 * On a track that changes tempo those are different numbers, and comparing the
 * summary against the start reports a mismatch that does not exist: BPM = BPM + 1
 * starts at 101 and the algorithm read 101.56 there, but mainBpm is 121 (the
 * median of a curve that climbs), so the chart "did not match".
 *
 * Walk down from the most specific statement of the starting tempo.
 */
export function referenceBpmFor(analysis) {
  const ready = analysis !== null && analysis !== undefined ? analysis.chartReady : null
  if (ready !== null && ready !== undefined) {
    if (typeof ready.bpm === 'number' && ready.bpm > 0) return { bpm: ready.bpm, scope: 'chart-ready' }
    // A gradual track gets no reference at all. Its curve has a reliable shape and
    // an ARBITRARY scale: the same pulse reads as 79 or 158 and both fit the audio.
    // Comparing one of those against a chart's 101 produces "unrelated", which
    // looks like a finding about the music and is really a statement about which
    // octave layer the alignment happened to pick.
    if (ready.mode === 'continuous-tempo') return null
    const drift = ready.drift
    if (drift !== null && drift !== undefined && typeof drift.startBpm === 'number' && drift.startBpm > 0) {
      return { bpm: drift.startBpm, scope: 'drift-start' }
    }
    const segments = Array.isArray(ready.segments) ? ready.segments : []
    if (segments.length > 0 && typeof segments[0].bpm === 'number' && segments[0].bpm > 0) {
      return { bpm: segments[0].bpm, scope: 'first-segment' }
    }
  }
  const tempo = analysis !== null && analysis !== undefined ? analysis.tempo : null
  if (tempo !== null && tempo !== undefined && typeof tempo.mainBpm === 'number' && tempo.mainBpm > 0) {
    return { bpm: tempo.mainBpm, scope: 'main-bpm' }
  }
  return null
}

export function describeRelation(measuredBpm, chartBpm) {
  if (!(measuredBpm > 0) || !(chartBpm > 0)) return null
  const ratio = measuredBpm / chartBpm
  const near = (target) => Math.abs(ratio - target) / target <= 0.03
  const base = { ratio: Math.round(ratio * 1000) / 1000 }
  if (near(1)) return { ...base, kind: 'same', text: '与谱面同速' }
  if (near(2)) return { ...base, kind: 'octave', text: '算法读数是谱面的两倍（八度读法），指同一速度' }
  if (near(0.5)) return { ...base, kind: 'octave', text: '算法读数是谱面的一半（八度读法），指同一速度' }
  if (near(1.5) || near(2 / 3)) {
    return { ...base, kind: 'ratio-3:2', text: '与谱面成 3:2 关系：同一条脉冲，算法按两拍分组、谱面按三拍分组' }
  }
  if (near(4 / 3) || near(3 / 4)) {
    return { ...base, kind: 'ratio-4:3', text: '与谱面成 4:3 关系：同一条脉冲的附点/三连音分组差异' }
  }
  return { ...base, kind: 'unrelated', text: '与谱面读数没有简单整数比关系，需要人耳确认' }
}

/**
 * Build the whole cross-check block for one analysis and one chart.
 *
 * Lives here so the tool and `tools/smoke.mjs` cannot drift apart: a comparison
 * written twice is a comparison that will eventually disagree with itself.
 *
 * The interesting case is a chart whose tempo is a 3:2 or 4:3 reading of the
 * measured pulse. Its offset cannot be folded onto the MAIN grid, but the layer
 * table already measured the grid the chart probably used, so the comparison
 * happens there instead of being declared impossible.
 *
 * @param {object} analysis - the value from `analyzeTrack()`.
 * @param {object} chart - the value from `readChart()`.
 * @param {object|null} relation - the value from `describeRelation()`.
 */
export function compareWithChart(analysis, chart, relation) {
  const out = {
    path: chart.path,
    bpm: chart.bpm,
    offsetMs: chart.offsetMs,
    note: chart.note,
    relation,
  }
  const phase = analysis.phase
  if (chart.offsetMs === null || chart.offsetMs === undefined) return out
  if (!(phase !== null && phase !== undefined && phase.periodSec > 0)) return out

  const comparable = relation === null || relation === undefined
    || relation.kind === 'same' || relation.kind === 'octave'
  if (comparable) {
    out.phase = comparePhase(phase, chart.offsetMs)
    return out
  }

  const options = analysis.chartReady !== null && analysis.chartReady !== undefined
    && Array.isArray(analysis.chartReady.tempoOptions)
    ? analysis.chartReady.tempoOptions
    : []
  let best = null
  let bestGap = Infinity
  for (const option of options) {
    if (option.offsetMs === null || option.offsetMs === undefined) continue
    if (!(option.bpm > 0) || !(chart.bpm > 0)) continue
    const gap = Math.abs(option.bpm - chart.bpm) / chart.bpm
    if (gap <= 0.03 && gap < bestGap) {
      best = option
      bestGap = gap
    }
  }
  if (best !== null) {
    out.phase = {
      layerBpm: best.bpm,
      chartOffsetMs: chart.offsetMs,
      deltaMs: foldOffsetDelta(best.offsetMs, chart.offsetMs, 60 / best.bpm),
      note: '按与谱面最接近的 ' + best.bpm + ' BPM 网格比较（该层单独测出的 offset 为 ' + best.offsetMs + ' ms）',
    }
  } else {
    out.phaseSkipped = '读数与谱面是「' + relation.text + '」，且没有与谱面 BPM 接近的拍感层，'
      + 'offset 无法折算到同一网格，相位核对不适用。这不代表测错了，只代表两者数的不是同一拍。'
  }
  return out
}

/**
 * Difference between two offsets that already live on the same grid.
 *
 * Folding into one period is what makes a 14 ms and a −430 ms answer the same
 * fact; without it a phase that sits just before the wrap looks catastrophic.
 *
 * @param {number} measuredOffsetMs
 * @param {number} chartOffsetMs
 * @param {number} periodSec
 * @returns {number} signed milliseconds, within ±period/2
 */
export function foldOffsetDelta(measuredOffsetMs, chartOffsetMs, periodSec) {
  if (!(periodSec > 0)) return null
  let delta = (measuredOffsetMs - chartOffsetMs) / 1000
  while (delta > periodSec / 2) delta -= periodSec
  while (delta < -periodSec / 2) delta += periodSec
  return Math.round(delta * 1000)
}

/**
 * Compare a measured phase against the chart author's own offset.
 *
 * The delta is folded into one beat period: at half speed two grids exist and a
 * half-period difference means the two answers agree while counting from a
 * different bar position (DESIGN.md §4.4), which is not an error.
 *
 * @param {{phaseSec:number, periodSec:number}} measured
 * @param {number} chartOffsetMs
 * @returns {{chartOffsetMs:number, chartPhaseSec:number, deltaMs:number, phaseOnly:true}}
 */
export function comparePhase(measured, chartOffsetMs) {
  const period = measured.periodSec
  if (!(period > 0)) throw new Error('measured period is not positive; cannot fold the chart offset')
  const chartPhaseSec = (chartOffsetMs / 1000) % period
  let delta = measured.phaseSec - chartPhaseSec
  while (delta > period / 2) delta -= period
  while (delta < -period / 2) delta += period
  return {
    chartOffsetMs,
    chartPhaseSec: Math.round(chartPhaseSec * 1000) / 1000,
    deltaMs: Math.round(delta * 1000),
    phaseOnly: true,
  }
}
