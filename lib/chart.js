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
 * Parse one ADOFAI level file.
 *
 * @param {string} filePath - absolute path to a `.adofai` file.
 * @returns {{bpm:number|null, offsetMs:number|null, path:string, bytes:number, note:string|null}}
 */
export function readChart(filePath) {
  let raw
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    throw new Error('cannot read chart ' + filePath + ': ' + String(error && error.message !== undefined ? error.message : error))
  }

  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    // Older charts sometimes carry a trailing comma or a comment; the two fields
    // are flat scalars at the top level, so a targeted match is enough here.
    const bpmMatch = /"bpm"\s*:\s*(-?[0-9.]+)/.exec(raw)
    const offsetMatch = /"offset"\s*:\s*(-?[0-9.]+)/.exec(raw)
    if (bpmMatch === null && offsetMatch === null) {
      throw new Error('chart is not valid JSON and no top-level "bpm"/"offset" could be read: ' + filePath)
    }
    return {
      bpm: bpmMatch === null ? null : Number(bpmMatch[1]),
      offsetMs: offsetMatch === null ? null : Number(offsetMatch[1]),
      path: filePath,
      bytes: Buffer.byteLength(raw, 'utf8'),
      note: '文件不是严格合法的 JSON，已按字段名模式读出 bpm 与 offset',
    }
  }

  const bpm = typeof doc.bpm === 'number' && Number.isFinite(doc.bpm) ? doc.bpm : null
  const offset = typeof doc.offset === 'number' && Number.isFinite(doc.offset) ? doc.offset : null
  return {
    bpm,
    offsetMs: offset,
    path: filePath,
    bytes: Buffer.byteLength(raw, 'utf8'),
    note: null,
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
