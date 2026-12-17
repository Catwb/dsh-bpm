/**
 * The single analysis entry point.
 *
 * Both callers — the agent tool and the HTML report — go through
 * `analyzeTrack()`. There is deliberately no second implementation: DESIGN.md
 * §5.1 records DSH's "one operation, two callers" rule, and the failure mode it
 * prevents (a UI path and a tool path drifting into disagreeing answers) is
 * exactly the kind of bug this plugin cannot afford.
 *
 * Hard boundary from DESIGN.md §5.4: a chart file may be read only to CHECK a
 * finished answer. No chart value is ever passed into the measurement. If a
 * chart's BPM reached `tempoCurve`, the result would merely echo the chart and
 * prove nothing.
 *
 * Pipeline (DESIGN.md §3.1), unchanged from the verified tools:
 *   decode -> mono -> STFT(hyp hop) -> spectral flux -> detrend
 *          -> autocorrelation over 60-200 BPM -> parabolic peak refinement
 *          -> candidate set (never a forced single answer)
 *          -> sliding-window tempo curve -> segment classification
 *          -> phase, alignment, per-band alignment, hit quality
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  toMono,
  analyzeFull,
  detrend,
  tempoCurve,
  harmonizeCurve,
  harmonizeToMainLayer,
  alignCurveToRamp,
  detectDrift,
  analyzeTempo,
  autocorr,
  collectPeaks,
  scoreAtBpm,
  estimatePhase,
  alignmentScore,
  kickPeriodicity,
  beatDeviation,
  onsetPeaks,
  downsamplePeak,
  DEFAULT_MIN_BPM,
  DEFAULT_MAX_BPM,
} from './dsp.js'
import { decodeAudio, SUPPORTED_LABEL, SUPPORTED_EXTENSIONS, extensionOf } from './decode.js'

/**
 * Hop is locked to 256, not tuned. DESIGN.md §3.2: at hop 512 the analysis runs
 * 2.7x faster but reads a 175 BPM track as 87.57 and calls the chart
 * `looks-double-time` — the integer lag grid simply misses the narrow peak.
 * Accuracy wins; this is not a knob.
 */
export const DEFAULT_HOP = 256

/** Values used when the caller says nothing. All of them are measured choices. */
export const DEFAULT_OPTIONS = {
  windowSec: 12,
  stepSec: 2,
  tolerance: 0.035,
  hop: DEFAULT_HOP,
  /** Analysis ceiling for one file; a 1-hour mix must not hang the tool. */
  maxSeconds: 1200,
  /** Phase and hit quality cost extra passes; they only mean something on a steady track. */
  phase: true,
  minBpm: DEFAULT_MIN_BPM,
  maxBpm: DEFAULT_MAX_BPM,
}

/** Round to `digits` decimals, keeping null intact. */
const round = (value, digits = 2) => {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** Resolve a user-supplied path against an explicit base directory. */
export function resolveInputPath(inputPath, baseDir) {
  const raw = String(inputPath === undefined || inputPath === null ? '' : inputPath).trim()
  if (raw === '') throw new Error('an audio file path is required')
  if (!baseDir) return path.resolve(raw)
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseDir, raw)
}

/**
 * The two legitimate readings of one folded tempo.
 *
 * DESIGN.md §4.3: autocorrelation scores a pulse and its double almost equally
 * (1.000 versus 0.992 on the verified sample), so the math cannot choose. The
 * report states both readings and never pretends one is "the" answer.
 */
function readingsFor(foldedBpm) {
  // The first entry is whatever grid was recommended, which is NOT necessarily
  // octave-folded any more — Until Debut recommends 175 while its folded median
  // is 87.5. Label it by what it is.
  const readings = [{ label: 'main', bpm: round(foldedBpm), note: '推荐网格使用的读数' }]
  if (foldedBpm > 0 && foldedBpm * 2 <= 240) {
    readings.push({ label: 'doubled', bpm: round(foldedBpm * 2), note: '2x reading of the same pulse' })
  }
  if (foldedBpm > 0 && foldedBpm / 2 >= 55) {
    readings.push({ label: 'halved', bpm: round(foldedBpm / 2), note: '1/2x reading of the same pulse' })
  }
  return readings
}

/**
 * 相位/命中质量专用的「打击乐优先」包络：中频带通量 + 0.5 × 高频带通量。
 *
 * 原来的相位测在全频带 `detrend(env)` 上，而 `env` 把 ≤180 Hz 的低频通量加权了
 * 两倍：底鼓/sub-bass 的衰减尾巴会把起音峰拉宽，p85 因此偏大。中频（180–4000 Hz）
 * 与高频（>4 kHz）的谱通量直接落在鼓点/踩镲的 attack 上；两带各自 z-score 后按
 * 1 : 0.5 合成，既保留拍点主体又让起音更锐。数据全部来自 analyzeFull 已算好的
 * `midEnv` / `highEnv`，不增加 STFT；tempo/选层仍用原来的 `det`，此处只换相位前端。
 *
 * 离线 A/B（12 首稳态可用曲，对照原全频带相位包络）：11/12 首 p85 下降，中位 −5.6 ms，
 * 平均 −7.2 ms；平均网格对齐比 5.63 → 8.18；offset 最大偏移 5.6 ms（仅出现在低置信曲）。
 * 高频单独使用会把网格挪到反拍（offset 偏移可达半拍），所以必须与中频一起用。
 */
function phaseEnvelope(analysis, hopHz) {
  if (analysis === null || analysis === undefined || !analysis.midEnv || !analysis.highEnv) return null
  const mid = detrend(analysis.midEnv, hopHz)
  const high = detrend(analysis.highEnv, hopHz)
  if (mid.length !== high.length) return mid
  const out = new Float32Array(mid.length)
  for (let i = 0; i < out.length; i++) out[i] = mid[i] + 0.5 * high[i]
  return out
}

/**
 * Phase, alignment and hit quality for one steady tempo.
 *
 * 相位搜索 / 偏差 / 对齐都在 phaseEnvelope() 的打击乐优先包络上测量（不再用全频带
 * `det`）；bandAlignment 仍逐带（window: 2）比较，低频带的底鼓命中另由 lowBand 给出。
 * 其余 refinement 与 neighbourhood-averaged band comparison 沿用已验证的链路。
 */
function measurePhase(analysis, det, hopHz, bpm, range, floor = 0.12) {
  /**
   * Restrict anything measured to the target time range.
   *
   * On a variable-tempo track a grid built for the 180 segment says nothing
   * about the 160 one, so measuring inside the segment is the only honest
   * option. The arrays were already detrended and normalised over the whole
   * track, and slicing keeps those values — re-detrending the slice would
   * divide by a different global standard deviation and change every ratio
   * away from the verified runs.
   */
  const cut = (array) => {
    if (array === null || array === undefined) return null
    if (range === null || range === undefined) return array
    const from = Math.max(0, Math.floor(range.startSec * hopHz))
    const to = Math.min(array.length, Math.ceil(range.endSec * hopHz))
    return array.subarray(from, to)
  }
  const offsetSec = range === null || range === undefined ? 0 : Math.max(0, Math.floor(range.startSec * hopHz)) / hopHz
  const detSlice = cut(phaseEnvelope(analysis, hopHz) || det)

  const phaseEst = estimatePhase(detSlice, hopHz, bpm)
  let phaseSec = phaseEst.phaseSec

  // The median grid-to-onset offset is a systematic bias, not noise; folding it
  // back is free accuracy. Guarded by DESIGN.md §4.7: a wide p85 means the
  // "hits" were weak drifting peaks, so the raw numbers are reported alongside.
  const devRaw = beatDeviation(detSlice, hopHz, bpm, phaseSec, { windowSec: 0.12, floor })
  const snapMs = devRaw !== null && devRaw.hits >= 20 && Math.abs(devRaw.medianMs) > 1 ? devRaw.medianMs : 0
  phaseSec += snapMs / 1000

  // Wrap into [0, period). A negative phase is legitimate here — the bias
  // correction above can push it below zero — but `alignmentScore` indexes the
  // envelope as Math.round(phase * hopHz), so a negative value reaches index -1,
  // reads `undefined`, and turns gridMean into NaN. The ratio then rounds to
  // null and the report claims "no phase metric available" about a grid that
  // measured 95% hit rate. Faint Memories hit exactly this.
  const periodSec = 60 / bpm
  phaseSec = ((phaseSec % periodSec) + periodSec) % periodSec

  // Everything below stays in slice-relative coordinates; the absolute offset is
  // added once, on the way out.
  const phaseFr = phaseSec * hopHz
  const align = alignmentScore(detSlice, hopHz, bpm, phaseFr)

  // A half-period shift scoring nearly as high means the grid may ride the
  // off-beats; ratio alone only proves periodicity, never which pulse was kept.
  const periodFrames = (60 * hopHz) / bpm
  const alignOff = alignmentScore(detSlice, hopHz, bpm, phaseFr + periodFrames / 2)

  const bandProbe = (bandEnv) => round(alignmentScore(cut(detrend(bandEnv, hopHz)), hopHz, bpm, phaseFr, { window: 2 }).ratio)

  const deviation = beatDeviation(detSlice, hopHz, bpm, phaseSec, { windowSec: 0.12, floor })
  const lowDeviation = beatDeviation(cut(detrend(analysis.lowEnv, hopHz)), hopHz, bpm, phaseSec, { windowSec: 0.12, floor })

  return {
    phaseSec: round(phaseSec + offsetSec, 3),
    periodSec: round(60 / bpm, 4),
    snapMs: round(snapMs, 1),
    alignment: {
      ratio: round(align.ratio),
      offBeatRatio: round(alignOff.ratio),
      relativeOffBeat: align.ratio > 0 ? round(alignOff.ratio / align.ratio) : null,
    },
    bandAlignment: {
      lowKick: bandProbe(analysis.lowEnv),
      midSnare: bandProbe(analysis.midEnv),
      highHat: bandProbe(analysis.highEnv),
    },
    hitQuality: {
      before: devRaw,
      allBands: deviation,
      lowBand: lowDeviation,
    },
  }
}

/**
 * Choose which tempo to measure phase at.
 *
 * On a steady track it is the main tempo. On a variable one, phase describes the
 * longest segment only if that segment is long enough to be a real section, and
 * the result is labelled with the segment it belongs to rather than pretending
 * to describe the whole file.
 */
function phaseTarget(tempo, primaryLayer) {
  if (tempo.verdict === 'continuous-change') {
    return {
      bpm: null,
      scope: null,
      range: null,
      note: '整曲持续变速，不存在能描述全曲的单一网格，因此不测量全局相位',
    }
  }
  if (tempo.verdict === 'mixed') {
    // 复合曲里稳态段占优时（mainBpm 有值），相位取主稳态段来测：它占了全曲
    // 一半以上，是制谱者真正要铺的那张网格；测完仍然是这一段内的相位。
    if (typeof tempo.mainBpm === 'number' && tempo.mainBpm > 0
      && tempo.dominantSteady !== null && tempo.dominantSteady !== undefined) {
      const range = { startSec: tempo.dominantSteady.startSec, endSec: tempo.dominantSteady.endSec }
      return {
        bpm: tempo.mainBpm,
        scope: 'dominant-steady',
        range,
        note: '稳态段占全曲 ' + Math.round(tempo.mainCoverage * 100) + '%，相位在最长稳态段（'
          + range.startSec + 's–' + range.endSec + 's）内按 ' + tempo.mainBpm + ' BPM 测得；'
          + '其他段（渐变或异速）的网格需另行按段处理',
      }
    }
    return {
      bpm: null,
      scope: null,
      range: null,
      note: '复合曲的稳态段占比不足，没有能代表整曲的主速度，因此不测量全局相位',
    }
  }
  if (tempo.verdict === 'constant' || tempo.verdict === 'harmonic-variant') {
    // The folded median is not automatically the grid the beats sit on. Until
    // Debut! folds to 87.54 but lands on 175; measuring phase on the folded value
    // gave p85 74.7 ms and ratio 1.5 where 175 gives 5.1 ms and 6.13.
    const bpm = primaryLayer !== null && primaryLayer !== undefined ? primaryLayer.bpm : tempo.mainBpm
    const differs = primaryLayer !== null && primaryLayer !== undefined
      && tempo.mainBpm > 0 && Math.abs(bpm - tempo.mainBpm) / tempo.mainBpm > 0.02
    return {
      bpm,
      scope: 'whole-track',
      range: null,
      note: differs
        ? '相位在 ' + bpm + ' BPM 的网格上测量——这一层的拍点对齐最好，折叠中位数是 ' + tempo.mainBpm + ' BPM'
        : null,
    }
  }
  const mains = tempo.segments
    .filter((segment) => segment.label === 'main')
    .sort((left, right) => right.durationSec - left.durationSec)
  const main = mains[0]
  if (main === undefined) {
    return { bpm: null, scope: null, range: null, note: '没有持续的同速段可用于测量相位' }
  }
  return {
    bpm: main.bpm,
    scope: 'longest-main-segment',
    range: { startSec: main.startSec, endSec: main.endSec },
    note: '相位在 ' + main.startSec + 's–' + main.endSec + 's（最长同速段）内测量；'
      + '为某一个速度铺的网格，说明不了其他速度的段落',
  }
}

/**
 * How much the numbers deserve to be believed.
 *
 * This exists because of a real failure: one verified track produced no
 * significant segment at all, yet still reported "constant 115.26" — while the
 * grid alignment ratio sat at 1.47 and the onset p85 at 81 ms. Those two numbers
 * say the grid does not actually sit on the beats, so a confident single answer
 * was the worst possible thing to print.
 *
 * The score is deliberately crude and explainable; every reason is reported, so a
 * reader can disagree with the verdict instead of trusting a colour.
 */
function assessConfidence(tempo, segments, phase, octaveJitter) {
  if (tempo.verdict === 'uncertain') {
    return { level: 'low', score: 0, reasons: ['信号不足以判定速度'] }
  }

  // A compound track is judged on whether its sections were actually found, not
  // on segment coverage — its sections are not "segments" in the classification
  // sense, and the usual rule would report "nothing supports the reading".
  if (tempo.verdict === 'mixed' && Array.isArray(tempo.sections) && tempo.sections.length > 0) {
    const steadySections = tempo.sections.filter((s) => s.kind === 'steady')
    const rampSections = tempo.sections.filter((s) => s.kind === 'ramp')
    const reasons = ['识别出 ' + tempo.sections.length + ' 个结构段：'
      + steadySections.length + ' 段恒速、' + rampSections.length + ' 段渐变']
    let score = 1
    for (const s of steadySections) {
      reasons.push('恒速段 ' + s.startSec + '–' + s.endSec + 's：' + s.bpm + ' BPM（区间内波动 '
        + Math.round((s.spread - 1) * 100) + '%）')
      score += 1
    }
    for (const s of rampSections) {
      reasons.push('渐变段 ' + s.startSec + '–' + s.endSec + 's：' + s.startBpm + ' → ' + s.endBpm
        + ' BPM，R² ' + s.fitR2)
      if (s.fitR2 >= 0.95) score += 1
    }
    reasons.push('段内读数只对该段有效；跨段平均会得到一个两段都不成立的值')
    return { level: score >= 4 ? 'high' : score >= 2 ? 'medium' : 'low', score, reasons }
  }

  // A ramp is judged on how well it fits a ramp, NOT on segment support: by
  // definition it has no segments, so the ordinary rule would report "nothing
  // backs the reading up" and score zero for the one case it detected correctly.
  // The confidence stated here is confidence that this IS a gradual change, not
  // confidence in any single BPM — there is none to be confident about.
  if (tempo.verdict === 'continuous-change') {
    const drift = tempo.drift
    const reasons = [
      '速度曲线单调漂移：' + (drift.direction === 'accelerando' ? '渐快' : '渐慢')
        + ' ' + drift.startBpm + ' → ' + drift.endBpm + ' BPM（' + drift.spanSec + ' 秒内）',
      '直线拟合 R² ' + drift.r2 + '：越高越像连续渐变，而不是阶跃变速',
      '渐变曲没有单一 BPM，因此不给出可直接填谱面的固定速度',
    ]
    if (drift.r2 >= 0.9) return { level: 'medium', score: 3, reasons }
    return { level: 'low', score: 1, reasons }
  }

  if (segments.length === 0) {
    return { level: 'low', score: 0, reasons: ['没有任何持续 ≥15 秒的速度段，主读数没有分段支撑'] }
  }

  let score = 0
  const reasons = []

  // Octave instability is checked first because it invalidates everything else:
  // a sliding window that reads 88 on one step and 176 on the next has not
  // measured two tempos, it has failed to decide between two readings of one.
  // Cheerio! was rated high confidence while 96% of its windows did exactly that.
  if (typeof octaveJitter === 'number' && octaveJitter > 0.5) {
    if (octaveJitter > 0.75) {
      reasons.push('八度抖动 ' + octaveJitter + '：绝大多数窗口在两种读法之间摇摆，读数本身不稳')
      return { level: 'low', score: 0, reasons }
    }
    reasons.push('八度抖动 ' + octaveJitter + '：部分窗口在两种读法间摆动')
    score -= 1
  }

  // A variable-tempo track must not be judged by global phase quality: a single
  // grid cannot describe two tempos, so a poor alignment ratio there says nothing
  // about whether the CHANGE was found. Judging it that way marked a flawless
  // 160-to-180 detection as low confidence.
  if (tempo.verdict === 'changes') {
    const otherSegments = segments.filter((segment) => segment.label === 'other')
    const otherSeconds = otherSegments.reduce((sum, segment) => sum + segment.durationSec, 0)
    const longest = Math.max(...segments.map((segment) => segment.durationSec))
    if (otherSegments.length >= 1) score += 2
    if (otherSeconds >= 30) score += 2
    else if (otherSeconds >= 15) score += 1
    if (longest >= 60) score += 2
    else if (longest >= 30) score += 1
    reasons.push('检出 ' + otherSegments.length + ' 段变速，合计 ' + Math.round(otherSeconds) + ' 秒')
    reasons.push('最长持续段 ' + Math.round(longest) + ' 秒')
    reasons.push('变速曲不适用全局相位指标，此判定只看分段支撑')
    return { level: score >= 5 ? 'high' : score >= 3 ? 'medium' : 'low', score, reasons }
  }

  const mainCoverage = segments
    .filter((segment) => segment.label === 'main')
    .reduce((sum, segment) => sum + segment.coverage, 0)
  if (mainCoverage >= 0.8) score += 2
  else if (mainCoverage >= 0.5) score += 1
  reasons.push('同速段覆盖全曲 ' + Math.round(mainCoverage * 100) + '%')

  const bands = phase !== null && phase !== undefined && phase.hitQuality !== undefined ? phase.hitQuality.allBands : null
  if (phase !== null && phase !== undefined && phase.alignment !== undefined && typeof phase.alignment.ratio === 'number') {
    const ratio = phase.alignment.ratio
    if (ratio >= 2.5) score += 2
    else if (ratio >= 1.8) score += 1
    reasons.push('网格对齐比 ' + ratio + '（只证明有规律，不证明锁对位置）')

    const p85 = bands !== null && bands !== undefined && typeof bands.p85Ms === 'number' ? bands.p85Ms : null
    if (p85 !== null) {
      if (p85 <= 15) score += 2
      else if (p85 <= 30) score += 1
      reasons.push('命中偏差 p85 ' + p85 + ' ms')
    }
  } else {
    reasons.push('没有可用的相位指标')
  }

  const level = score >= 5 ? 'high' : score >= 3 ? 'medium' : 'low'
  return { level, score, reasons }
}

/**
 * The nicest tempo within a small distance of a measurement.
 *
 * A chart holds a tempo and a first-beat offset, and a person typing one wants
 * 180 rather than 179.88. Suggesting the round number is useful; silently
 * reporting it would be dishonest, so the deviation travels with it.
 */
function nearestNice(bpm) {
  if (!(bpm > 0)) return null
  const integer = Math.round(bpm)
  if (Math.abs(bpm - integer) <= 0.35) return { value: integer, delta: round(bpm - integer, 2) }
  const half = Math.round(bpm * 2) / 2
  if (Math.abs(bpm - half) <= 0.2) return { value: half, delta: round(bpm - half, 2) }
  return { value: round(bpm), delta: 0 }
}

/**
 * Where the music actually starts.
 *
 * A grid offset and the first audible sound are two different things. The offset
 * is where the beat grid begins, and on a track with an intro it can sit in
 * silence: Clockhands' main-grid offset is 213 ms, while nothing is audible
 * until 1324 ms — ninety grid put two beats in the gap. A chart author needs
 * both numbers, so both are reported.
 *
 * Two consecutive frames must clear the threshold; a single frame can be a click
 * or a decoder artefact.
 */
function firstSound(wave, hopHz) {
  let peak = 0
  for (let i = 0; i < wave.length; i++) if (wave[i] > peak) peak = wave[i]
  if (!(peak > 0)) return null
  const threshold = Math.max(peak * 0.05, 0.005)
  for (let i = 0; i + 1 < wave.length; i++) {
    if (wave[i] >= threshold && wave[i + 1] >= threshold) return Math.round((i / hopHz) * 1000)
  }
  return null
}

/**
 * Refine one layer's tempo and phase together, and report the grid quality at
 * that refined point.
 *
 * This replaces a plain `estimatePhase` call for a reason that cost real time to
 * find: grid alignment is brutally sensitive to tempo error on a long track.
 * Until Debut! is 943 beats; a measured 175.08 against a true 175.00 drifts
 * 151 ms by the last beat — close to half a beat — so the grid is wrong for the
 * whole second half and the ratio collapses to 1.9. Refining the tempo to
 * 175.003 and the phase to 104.8 ms restores it to 8.4. Reporting the
 * un-refined number would have said "this grid is bad" about a grid the chart
 * author used successfully.
 *
 * Two passes: a coarse sweep over ±span, then the same resolution inside the
 * winner's step. ~150 ms per layer.
 */
function refineLayer(det, hopHz, nominal, bpmSteps = 10, phaseSteps = 36, span = 0.004) {
  const sweep = (center, halfSpan) => {
    let best = { bpm: center, phaseSec: 0, ratio: -1, beats: 0 }
    for (let b = -bpmSteps; b <= bpmSteps; b++) {
      const bpm = center * (1 + (b / bpmSteps) * halfSpan)
      const period = 60 / bpm
      for (let p = 0; p < phaseSteps; p++) {
        const phaseSec = (p / phaseSteps) * period
        const score = alignmentScore(det, hopHz, bpm, phaseSec * hopHz)
        if (score.ratio > best.ratio) best = { bpm, phaseSec, ratio: score.ratio, beats: score.beats }
      }
    }
    return best
  }
  const coarse = sweep(nominal, span)
  const fine = sweep(coarse.bpm, span / 10)
  const period = 60 / fine.bpm

  // One bias-correction pass, matching the main measurement's standard.
  const dev = beatDeviation(det, hopHz, fine.bpm, fine.phaseSec, { windowSec: 0.12, floor: 0.12 })
  const snapMs = dev !== null && dev.hits >= 20 && Math.abs(dev.medianMs) > 1 ? dev.medianMs : 0
  const phaseSec = fine.phaseSec + snapMs / 1000

  return {
    bpm: fine.bpm,
    phaseSec,
    offsetMs: Math.round((((phaseSec % period) + period) % period) * 1000),
    ratio: fine.ratio,
    p85Ms: dev !== null ? dev.p85Ms : null,
    beats: fine.beats,
  }
}

/**
 * The tempo layers a chart author can actually choose between.
 *
 * A chart's BPM is not a statement about how fast the music is — it is the knob
 * that sets the grid. `60 / bpm` seconds per tile decides whether a syncopated
 * figure lands on whole tiles or needs a fractional tempo. Clockhands is the
 * worked example: the pulse reads 90, the chart says 135, and 135 = 90 x 3/2
 * turns a 3-against-2 figure into integer tiles. All of 90 / 135 / 180 describe
 * the SAME pulse.
 *
 * The autocorrelation score at each layer is what makes the choice informable
 * instead of arbitrary: a layer scoring near the main one is genuinely present
 * in the audio, a weak one is a grid the music does not support. (On Clockhands
 * the 3:2 layer scores 0.855 against the main peak's 0.977 — which is exactly
 * why the chart could be written at 135, while 2:1 scored only 0.410.)
 */
function buildTempoOptions(acData, hopHz, mainBpm, det, firstSoundMs) {
  if (!(mainBpm > 0)) return []
  const layers = [
    // Slower readings exist too: a chart can be written on a coarser grid than
    // the measured pulse (Feint - Stray measures 115.26 against a chart 86.51,
    // which is 115.26 x 3/4). They are skipped when the grid would be coarser
    // than a second per tile, because nobody charts on that.
    { relation: '2:3', ratio: 2 / 3, note: '比读数更慢：3 格 = 2 个鼓点' },
    { relation: '3:4', ratio: 3 / 4, note: '比读数更慢：4 格 = 3 个鼓点' },
    { relation: 'main', ratio: 1, note: '主读数：鼓点基本一格一个，看着最干净' },
    { relation: '4:3', ratio: 4 / 3, note: '附点感：4 格 = 3 个鼓点' },
    { relation: '3:2', ratio: 1.5, note: '3 格 = 2 个鼓点，三连音、hemiola 能用整数格写' },
    { relation: '2:1', ratio: 2, note: '每个鼓点占 2 格：视觉更密，但踩的点没有变多' },
  ]
  const MIN_USEFUL_BPM = 70
  const out = []
  for (const layer of layers) {
    const nominal = mainBpm * layer.ratio
    if (!(nominal >= MIN_USEFUL_BPM && nominal <= 240)) continue
    const score = scoreAtBpm(acData, hopHz, nominal)
    let refined = null
    try {
      refined = refineLayer(det, hopHz, nominal)
    } catch {
      refined = null
    }

    // The refined tempo is the one worth reporting: on a long track the measured
    // value can sit 0.08 BPM off and still collapse the whole grid by the last
    // beat, so the layer's own best tempo is the honest number.
    const bpm = refined !== null ? refined.bpm : nominal

    // Does the first audible sound land on this grid's beats? On Clockhands the
    // 135 grid puts a beat 1 ms from it while the 90 grid misses by 222 ms —
    // which is a far more convincing argument than any score.
    let onsetDeviationMs = null
    if (refined !== null && firstSoundMs !== null && firstSoundMs !== undefined) {
      const periodSec = 60 / bpm
      let delta = (firstSoundMs - refined.offsetMs) / 1000
      while (delta > periodSec / 2) delta -= periodSec
      while (delta < -periodSec / 2) delta += periodSec
      onsetDeviationMs = Math.round(delta * 1000)
    }

    out.push({
      relation: layer.relation,
      bpm: round(bpm, 2),
      tileSec: round(60 / bpm, 3),
      score: score === null ? null : round(score, 3),
      offsetMs: refined === null ? null : refined.offsetMs,
      onsetDeviationMs,
      alignmentRatio: refined === null ? null : round(refined.ratio, 2),
      p85Ms: refined === null ? null : refined.p85Ms,
      note: layer.note,
    })
  }
  // Order by autocorrelation strength, strongest first.
  //
  // That column is the direct measure of how strongly this periodicity exists in
  // the audio, so it is the honest reading of "how much does this layer have to do
  // with what is actually playing". BPM order was a neutral default that buried
  // the answer: on Until Debut! the 175 layer (score 1.000) sat fourth of five.
  // Ties keep ascending BPM so the order stays stable.
  return out.sort((left, right) => {
    const leftScore = typeof left.score === 'number' ? left.score : -1
    const rightScore = typeof right.score === 'number' ? right.score : -1
    if (rightScore !== leftScore) return rightScore - leftScore
    return left.bpm - right.bpm
  })
}

/**
 * The layer whose grid the beats actually sit on.
 *
 * Chosen by grid alignment, not by autocorrelation strength and not by the folded
 * median. Those measure different things: autocorrelation says a period exists,
 * alignment says the beats land on whole ticks of that period. A chart is built
 * by placing tiles on ticks, so alignment is the deciding number.
 */
function pickPrimaryLayer(tempoOptions) {
  if (!Array.isArray(tempoOptions) || tempoOptions.length === 0) return null
  let best = null
  for (const option of tempoOptions) {
    if (option.offsetMs === null || option.offsetMs === undefined) continue
    if (typeof option.alignmentRatio !== 'number') continue
    if (best === null || option.alignmentRatio > best.alignmentRatio) best = option
  }
  return best
}

/**
 * 4:3 / 3:2 拍层的底鼓周期守卫。
 *
 * 推荐层如果落在「4:3 附点」或「3:2 三连音」候选上，且它相对低层伙伴的对齐
 * 比优势不到 20%（差距不大），再用低频底鼓自相关复核：只有伙伴的 1 拍自相关
 * 足够强（≥0.08）、至少是高拍层的 1.25 倍，且 1/2/4 拍均值至少高 15% 时，
 * 才改推伙伴。判据和阈值来自 dsh-timing 1.4.12 的 `_kick_autocorr_124` /
 * 4:3 dotted-eighth guard（实测把 Cheerio 从 170.66 拉回 128）。
 *
 * 只在「高拍层胜出且优势不大」时介入：领先明显（>20%）时仍信对齐比；主层
 * 不是 4:3 / 3:2 时直接返回 null，不动原有结果。没有底鼓证据（自相关过弱）
 * 也不改判。
 *
 * @returns {null | {layer:object, switched:boolean, from:object, partner:object, detail:object}}
 */
export function kickLayerGuard(primaryLayer, tempoOptions, analysis, hopHz) {
  if (primaryLayer === null || primaryLayer === undefined) return null
  const relation = primaryLayer.relation
  if (relation !== '4:3' && relation !== '3:2') return null
  if (!Array.isArray(tempoOptions)) return null
  if (analysis === null || analysis === undefined || !analysis.lowEnv || !(analysis.lowEnv.length > 0)) return null
  const factor = relation === '4:3' ? 0.75 : 2 / 3
  const targetBpm = primaryLayer.bpm * factor
  let partner = null
  for (const option of tempoOptions) {
    if (option === primaryLayer) continue
    if (typeof option.bpm !== 'number' || typeof option.alignmentRatio !== 'number') continue
    if (Math.abs(option.bpm / targetBpm - 1) > 0.03) continue
    if (partner === null || option.alignmentRatio > partner.alignmentRatio) partner = option
  }
  if (partner === null) return null
  if (!(primaryLayer.alignmentRatio <= partner.alignmentRatio * 1.2)) return null
  const hi = kickPeriodicity(analysis.lowEnv, hopHz, primaryLayer.bpm)
  const lo = kickPeriodicity(analysis.lowEnv, hopHz, partner.bpm)
  const switched = lo.ac1 >= 0.08 && lo.ac1 >= hi.ac1 * 1.25 && lo.mean >= hi.mean * 1.15
  return {
    layer: switched ? partner : primaryLayer,
    switched,
    from: primaryLayer,
    partner,
    detail: {
      relation,
      fromBpm: round(primaryLayer.bpm),
      partnerBpm: round(partner.bpm),
      partnerRelation: partner.relation,
      fromKick: { ac1: round(hi.ac1, 3), mean: round(hi.mean, 3) },
      partnerKick: { ac1: round(lo.ac1, 3), mean: round(lo.mean, 3) },
    },
  }
}

/**
 * Translate the measurement into the two numbers a chart file actually holds.
 *
 * This plugin exists to produce an accurate tempo BEFORE a chart is drawn, so
 * the deliverable is a BPM plus the millisecond position of the first beat. A
 * chart's own `bpm` can only ever be a later cross-check; making it the centre
 * of the report would answer a question the user is trying to create the answer
 * to. That is the whole reason `chart` stays optional and secondary.
 */
/**
 * Sample a ramp at a readable interval, for a chart author to place speed events.
 *
 * The values come from the fitted curve, not from independent measurements of
 * each moment — the report says so. Their job is to save the reader from
 * measuring a zoomed-out graph by eye, not to claim more precision than the fit
 * already has.
 */
function sampleRamp(startBpm, endBpm, startSec, endSec, maxRows = 16) {
  if (!(startBpm > 0) || !(endBpm > 0) || !(endSec > startSec)) return []
  const spanSec = endSec - startSec
  // Keep the table around a dozen rows whatever the duration: a five-minute
  // ramp at fixed ten-second spacing would be thirty rows of noise.
  const rawStep = spanSec / (maxRows - 1)
  const step = Math.max(5, Math.round(rawStep / 5) * 5)
  const ratio = endBpm / startBpm
  const rows = []
  for (let t = startSec; t < endSec - 1e-6; t += step) {
    const w = (t - startSec) / spanSec
    rows.push({
      atSec: Math.round(t * 10) / 10,
      bpm: round(startBpm * Math.pow(ratio, w), 1),
    })
  }
  rows.push({ atSec: Math.round(endSec * 10) / 10, bpm: round(endBpm, 1) })
  return rows
}

/**
 * 常用倍频提示：主读数的 2 倍落在电子/Hardcore 常用区间，且自相关候选里有强峰。
 *
 * 像 Sad Machine remix 这样，12 秒窗读出的主速度是 86.95 BPM（84–96 BPM 这一层
 * 在硬派电子里很常见），而实际制谱用的速度是它的 2 倍 174 BPM。只靠整数倍
 * 关系无法判定「作者要哪一层」，所以这里不改推荐、只做提示：只有当
 *   1. mainBpm × 2 落在 120–190 BPM 区间（派系常用制谱速度带）；
 *   2. 自相关候选里有一个与 ×2 相对误差 ≤2% 的峰，且它的强度 ≥ 主峰的一半
 * 才输出。
 *
 * @returns {object|null}
 */
function buildDoubleTimeHint(mainBpm, candidates, recommendedBpm) {
  if (!(mainBpm > 0) || !Array.isArray(candidates) || candidates.length === 0) return null
  const doubleBpm = mainBpm * 2
  if (doubleBpm < 120 || doubleBpm > 190) return null
  let match = null
  let mainScore = null
  for (const candidate of candidates) {
    if (typeof candidate.score === 'number' && (mainScore === null || candidate.score > mainScore)) {
      mainScore = candidate.score
    }
    if (typeof candidate.bpm !== 'number' || !(candidate.bpm > 0)) continue
    if (Math.abs(candidate.bpm - doubleBpm) / doubleBpm > 0.02) continue
    if (match === null || candidate.score > match.score) match = candidate
  }
  if (match === null) return null
  if (typeof match.score === 'number' && typeof mainScore === 'number' && mainScore > 0
    && match.score / mainScore < 0.5) return null
  const alreadyRecommended = typeof recommendedBpm === 'number' && recommendedBpm > 0
    && Math.abs(recommendedBpm - doubleBpm) / doubleBpm <= 0.02
  return {
    bpm: round(doubleBpm),
    candidateBpm: round(match.bpm),
    candidateScore: typeof match.score === 'number' ? round(match.score, 3) : null,
    mainCandidateScore: typeof mainScore === 'number' ? round(mainScore, 3) : null,
    range: [120, 190],
    alreadyRecommended,
    note: '常用倍频：主读数 ' + round(mainBpm) + ' BPM 的 ×2 = ' + round(doubleBpm)
      + ' BPM 落在电子/Hardcore 常用区间 120–190，自相关候选里有强峰 '
      + round(match.bpm) + '（score ' + match.score + '）'
      + (alreadyRecommended
        ? '；推荐层就是这一层。'
        : '；如果谱面按这个速度铺，可以考虑 ×2 层。'),
  }
}

function buildChartReady({ tempo, segments, phase, primaryLayer, tempoOptions, firstSoundMs, analysis, det, hopHz }) {
  const steady = tempo.verdict === 'constant' || tempo.verdict === 'harmonic-variant'
  const periodOf = (bpm) => (bpm > 0 ? 60 / bpm : 0)
  const foldIntoPeriod = (seconds, period) => {
    if (seconds === null || seconds === undefined || !(period > 0)) return null
    return Math.round((((seconds % period) + period) % period) * 1000)
  }

  if (steady) {
    // Recommend the grid the beats actually land on, not the folded median: on
    // Until Debut! the folded 87.54 has p85 74.7 ms while 175 has 5.1 ms, so
    // recommending 87.54 would hand the caller a grid the music does not sit on.
    const bpm = primaryLayer !== null && primaryLayer !== undefined ? primaryLayer.bpm : tempo.mainBpm
    if (!(bpm > 0)) return null
    const period = periodOf(bpm)
    const phaseSec = phase !== null && phase !== undefined && typeof phase.phaseSec === 'number' ? phase.phaseSec : null
    const offsetMs = phaseSec !== null
      ? foldIntoPeriod(phaseSec, period)
      : (primaryLayer !== null && primaryLayer !== undefined ? primaryLayer.offsetMs : null)
    return {
      mode: 'single-tempo',
      bpm: round(bpm),
      doubledBpm: round(bpm * 2),
      suggestion: nearestNice(bpm),
      suggestionDoubled: nearestNice(bpm * 2),
      offsetMs,
      firstSoundMs,
      tempoOptions,
      note: '匀速曲：把 BPM 与 offset 填进谱面，再按这个速度铺拍即可。',
    }
  }

  // A gradual change has no single BPM and no boundaries to place: the whole song
  // is one continuous ramp. What a chart can actually use is the ramp — where it
  // starts, where it ends, and how fast it moves — so that is what is returned.
  // Reporting "two segments at 200 and 241.5" would be worse than useless: a
  // chart written from that plays back at speeds the song never has.
  if (tempo.verdict === 'continuous-change') {
    const drift = tempo.drift
    const spanMin = drift.spanSec > 0 ? drift.spanSec / 60 : 0
    return {
      mode: 'continuous-tempo',
      bpm: null,
      offsetMs: null,
      firstSoundMs,
      drift: {
        direction: drift.direction,
        startBpm: drift.startBpm,
        endBpm: drift.endBpm,
        // Where `endBpm` was measured, and what the fit says at the end of the
        // file. Reported together on purpose: the first is where the audio still
        // supported a reading, the second is the mathematical end of the ramp,
        // and they differ whenever the tail runs out of audible hits.
        endMeasuredAtSec: drift.endMeasuredAtSec !== undefined ? drift.endMeasuredAtSec : null,
        endBpmAtTail: drift.endBpmAtTail !== undefined ? drift.endBpmAtTail : null,
        tailSec: drift.tailSec !== undefined ? drift.tailSec : null,
        spanSec: drift.spanSec,
        changePerMin: spanMin > 0 ? round((drift.endBpm - drift.startBpm) / spanMin, 1) : null,
        fitR2: drift.r2,
        // A ramp is written into a chart as a series of speed events, so the
        // usable output is a timetable, not just two endpoints.
        readings: sampleRamp(
          drift.startBpm,
          drift.endBpm,
          drift.startMeasuredAtSec !== undefined ? drift.startMeasuredAtSec : 0,
          drift.endMeasuredAtSec !== undefined ? drift.endMeasuredAtSec : drift.spanSec,
        ),
      },
      note: drift.direction === 'accelerando'
        ? '整曲持续加速（渐快），没有单一 BPM；谱面需要按时间点逐步设速，或改用变速段。'
        : '整曲持续减速（渐慢），没有单一 BPM；谱面需要按时间点逐步设速，或改用变速段。',
    }
  }

  // A compound track: part of it holds a tempo, part of it moves. Neither a
  // single BPM nor one ramp describes it, so the sections themselves are the
  // answer. Each keeps its own reading — averaging across the boundary would
  // produce a number that is correct in neither half.
  if (tempo.verdict === 'mixed' && Array.isArray(tempo.sections) && tempo.sections.length > 0) {
    // 稳态段占优（≥55%，彼此同速或 2 倍频）时 mainBpm 不为空：直接给主稳态段
    // 的 BPM 与它自己的相位/offset——那是制谱要铺的第一张网格，小段偏差交给
    // sections 列表。不占优的复合曲（比如一半恒速一半渐变）没有能代表整曲的
    // 主速度：bpm 保持 null，offset 仍取首段的相位。
    const dominant = typeof tempo.mainBpm === 'number' && tempo.mainBpm > 0
      && tempo.dominantSteady !== null && tempo.dominantSteady !== undefined
      ? tempo.dominantSteady
      : null
    let mixedOffsetMs = null
    let mixedBpm = null
    if (dominant !== null) {
      mixedBpm = round(tempo.mainBpm)
      const phaseSec = phase !== null && phase !== undefined && typeof phase.phaseSec === 'number'
        ? phase.phaseSec
        : null
      if (phaseSec !== null) {
        mixedOffsetMs = foldIntoPeriod(phaseSec, periodOf(mixedBpm))
      } else {
        try {
          const measured = measurePhase(analysis, det, hopHz, mixedBpm, {
            startSec: dominant.startSec,
            endSec: dominant.endSec,
          })
          mixedOffsetMs = foldIntoPeriod(measured.phaseSec, periodOf(mixedBpm))
        } catch {
          mixedOffsetMs = null
        }
      }
    } else {
      const firstSection = tempo.sections[0]
      if (firstSection.durationSec >= 15) {
        const phaseBpm = firstSection.kind === 'steady' ? firstSection.bpm : firstSection.startBpm
        if (phaseBpm > 0) {
          try {
            const measured = measurePhase(analysis, det, hopHz, phaseBpm, {
              startSec: firstSection.startSec,
              endSec: firstSection.endSec,
            })
            mixedOffsetMs = foldIntoPeriod(measured.phaseSec, periodOf(phaseBpm))
          } catch {
            mixedOffsetMs = null
          }
        }
      }
    }

    return {
      mode: 'mixed-tempo',
      bpm: mixedBpm,
      doubledBpm: mixedBpm === null ? null : round(mixedBpm * 2),
      suggestion: mixedBpm === null ? null : nearestNice(mixedBpm),
      suggestionDoubled: mixedBpm === null ? null : nearestNice(mixedBpm * 2),
      offsetMs: mixedOffsetMs,
      firstSoundMs,
      sections: tempo.sections.map((section) => section.kind === 'steady'
        ? {
            kind: 'steady',
            startSec: section.startSec,
            endSec: section.endSec,
            durationSec: section.durationSec,
            bpm: section.bpm,
            suggestion: nearestNice(section.bpm),
          }
        : {
            kind: 'ramp',
            startSec: section.startSec,
            endSec: section.endSec,
            durationSec: section.durationSec,
            startBpm: section.startBpm,
            endBpm: section.endBpm,
            ratePerMin: section.ratePerMin,
            direction: section.direction,
            fitR2: section.fitR2,
            // Same timetable as a whole-曲 ramp, scoped to this section.
            readings: sampleRamp(section.startBpm, section.endBpm, section.startSec, section.endSec),
          }),
      note: mixedBpm === null
        ? '复合曲：既有恒速段又有变速段。每段的速度只对那一段有效，'
          + '谱面需要按段切换；段内渐变部分无法用单一时速表达。'
        : '复合曲，但稳态段占全曲 ' + Math.round(tempo.mainCoverage * 100) + '%：主稳态 '
          + mixedBpm + ' BPM（offset ' + (mixedOffsetMs === null ? '—' : mixedOffsetMs + ' ms')
          + '）可直接用于制谱；其余渐变或异速段见 sections，按段处理。',
    }
  }

  // Variable tempo: the offset comes from the FIRST section, because that is
  // where a chart starts, and each boundary becomes a speed change in the chart.
  const ordered = [...segments].sort((left, right) => left.startSec - right.startSec)
  const first = ordered[0]
  let offsetMs = null
  if (first !== undefined && first.durationSec >= 15) {
    try {
      const measured = measurePhase(analysis, det, hopHz, first.bpm, { startSec: first.startSec, endSec: first.endSec })
      offsetMs = foldIntoPeriod(measured.phaseSec, periodOf(first.bpm))
    } catch {
      offsetMs = null
    }
  }
  return {
    mode: 'multi-tempo',
    offsetMs,
    firstSoundMs,
    segments: ordered.map((segment) => ({
      startSec: segment.startSec,
      endSec: segment.endSec,
      bpm: segment.equivalentBpm,
      doubledBpm: segment.doubledBpm,
      suggestion: nearestNice(segment.equivalentBpm),
      suggestionDoubled: nearestNice(segment.doubledBpm),
    })),
    note: '变速曲：offset 取首段相位；速度在段边界处切换，谱面需要按时间点分段设速。',
  }
}

/**
 * Turn the sliding window's fragment list into sections a chart can be written on.
 *
 * Two defects are fixed here, both visible to anyone reading the report:
 *
 * 1. **Same tempo, many rows.** A steady 180 BPM stretch gets split into `main`
 *    and `triplet` fragments as the window wobbles. Those are the same speed in a
 *    different feel, so they are one section. MM2 listed eight rows for one
 *    actual tempo change.
 * 2. **A hole at the boundary.** Windows straddling a change are unstable and get
 *    dropped, leaving 2 seconds of nothing between 148.19 and 150.20. Tempo is a
 *    step, not a pause: the change happened somewhere in that gap, so the two
 *    neighbours are stitched at its midpoint. (DESIGN.md §7 P0, item 2.)
 *
 * Gaps larger than `maxStitchSec` are left alone — those are dropped fragments,
 * not a boundary, and guessing across them would invent structure.
 */
function consolidateSegments(segments, maxStitchSec = 4) {
  if (!Array.isArray(segments) || segments.length === 0) return segments

  const merged = []
  for (const segment of segments) {
    const last = merged[merged.length - 1]
    const sameTempo = last !== undefined && Math.abs(last.equivalentBpm - segment.equivalentBpm) < 0.5
    if (sameTempo) {
      last.endSec = segment.endSec
      last.durationSec = Math.round((last.endSec - last.startSec) * 10) / 10
      last.samples += segment.samples
      last.coverage = Math.min(1, Math.round((last.coverage + segment.coverage) * 1000) / 1000)
      // Keep the plainest label, so a merged run reads as the tempo it is.
      if (segment.label === 'main') last.label = 'main'
      continue
    }
    merged.push({ ...segment })
  }

  for (let i = 1; i < merged.length; i++) {
    const previous = merged[i - 1]
    const current = merged[i]
    const gap = current.startSec - previous.endSec
    if (!(gap > 0) || gap > maxStitchSec) continue
    const boundary = Math.round(((previous.endSec + current.startSec) / 2) * 100) / 100
    previous.endSec = boundary
    previous.durationSec = Math.round((boundary - previous.startSec) * 10) / 10
    current.startSec = boundary
    current.durationSec = Math.round((current.endSec - boundary) * 10) / 10
  }

  return merged
}

/**
 * Analyse one audio track.
 *
 * @param {{path?: string, bytes?: Uint8Array, name?: string}} input
 *   Either a `path` readable by the Host process, or explicit `bytes` plus a
 *   `name` whose extension selects the decoder.
 * @param {object} options - see DEFAULT_OPTIONS.
 * @returns {Promise<object>} the full result consumed by the tool and the report.
 */
export async function analyzeTrack(input, options = {}) {
  const started = Date.now()
  // Spread alone is not enough: `{...DEFAULT_OPTIONS, ...{windowSec: undefined}}`
  // keeps the key and overwrites the default with undefined. The first measurement
  // survived that by accident (tempoCurve's own destructuring default catches
  // undefined), but every later use of `opts.windowSec` did not — the adaptive pass
  // computed `undefined / 2`, got NaN, produced an empty curve, lost the
  // comparison and silently never ran. The tool therefore always reported 12-second
  // window results while the library reported 6-second ones, for the same audio.
  const provided = {}
  if (options !== null && typeof options === 'object') {
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) provided[key] = value
    }
  }
  const opts = { ...DEFAULT_OPTIONS, ...provided }
  const source = input !== null && typeof input === 'object' ? input : {}

  // ---- read bytes -------------------------------------------------------
  let bytes = source.bytes
  let resolvedPath = null
  let name = typeof source.name === 'string' && source.name !== '' ? source.name : ''
  if (bytes === undefined) {
    if (typeof source.path !== 'string' || source.path.trim() === '') {
      throw new Error('analysis needs either a file path or explicit bytes')
    }
    resolvedPath = path.resolve(source.path)
    let stat
    try {
      stat = fs.statSync(resolvedPath)
    } catch (error) {
      throw new Error('cannot read ' + resolvedPath + ': ' + String(error && error.message !== undefined ? error.message : error))
    }
    if (!stat.isFile()) throw new Error('not a regular file: ' + resolvedPath)
    bytes = new Uint8Array(fs.readFileSync(resolvedPath))
    if (name === '') name = resolvedPath
  }
  if (name === '') throw new Error('the audio format is decided by the file extension, and no name was supplied')

  const ext = extensionOf(name)
  // One list, imported from decode.js: a second hardcoded copy here is how mp3
  // stayed refused after the decoder was wired up.
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new Error('cannot analyse ' + (ext === '' ? 'a file with no extension' : ext) + ' — supported: ' + SUPPORTED_LABEL)
  }

  // ---- decode -----------------------------------------------------------
  const decodeStart = Date.now()
  const audio = await decodeAudio(bytes, name)
  const decodeMs = Date.now() - decodeStart

  const sampleRate = audio.sampleRate
  const channels = audio.channelData.length
  const totalFrames = audio.channelData[0].length
  const durationSec = sampleRate > 0 ? totalFrames / sampleRate : 0
  if (!(durationSec > 1)) throw new Error('audio is shorter than one second; there is no tempo to measure')

  // A long mix is truncated rather than refused, and the truncation is stated:
  // a silent "analysed the first N minutes" would be a lie about coverage.
  const analyzeFrames = Math.min(totalFrames, Math.max(1, Math.round(opts.maxSeconds * sampleRate)))
  const truncated = analyzeFrames < totalFrames
  const analyzedSec = analyzeFrames / sampleRate

  const monoAll = toMono(audio)
  const mono = analyzeFrames < monoAll.length ? monoAll.subarray(0, analyzeFrames) : monoAll

  // ---- STFT, flux, curve ------------------------------------------------
  const analyzeStart = Date.now()
  const analysis = analyzeFull(mono, sampleRate, opts.hop)
  const { env, wave, hopHz, midEnv } = analysis
  const analyzeMs = Date.now() - analyzeStart
  // Phase and alignment are judged on the full spectrum, which is what a listener
  // hears as "the hit".
  const det = detrend(env, hopHz)
  // TEMPO, however, is read from the mid band. Measured across five tracks, the
  // mid band's best-grid alignment beat the full spectrum every single time
  // (Until Debut 5.21→6.53, Cheerio 5.03→7.35, arche 3.48→4.70, Airborne
  // 4.17→6.35), and BPM = BPM + 1 improved from 87→288 to 111→294 against a
  // true 101→300. Hi-hats and sixteenth-note rolls dominate the full spectrum
  // and swamp the beat: this track produced 15 onsets per second, so the
  // autocorrelation was mostly measuring percussion noise, not the pulse.
  const tempoSignal = midEnv !== undefined && midEnv !== null && midEnv.length === env.length
    ? detrend(midEnv, hopHz)
    : det

  const curveStart = Date.now()

  // Two corrections, in order, on every candidate curve:
  //   1. homogenise the octave layer locally (cheap, fixes scattered flips)
  //   2. re-pick layers globally so the curve lines up with one straight line,
  //      which is the only way to repair a whole stretch locked onto the wrong
  //      layer — a local median agrees with such an error by construction
  const prepareCurve = (raw) => {
    const harmonized = harmonizeCurve(raw)
    const aligned = alignCurveToRamp(harmonized)
    return {
      curve: aligned !== null && aligned.applied ? aligned.curve : harmonized,
      rampAligned: aligned !== null && aligned.applied,
      r2: aligned !== null ? aligned.after.r2 : detectDrift(harmonized).r2,
    }
  }

  const coarse = prepareCurve(tempoCurve(tempoSignal, hopHz, {
    winSec: opts.windowSec,
    stepSec: opts.stepSec,
    minBpm: opts.minBpm,
    maxBpm: opts.maxBpm,
  }))

  // A window covers a fixed span of time, but the tempo may not hold still that
  // long. At ~0.8 BPM/s a 12-second window already spans 10 BPM and averages the
  // drift into a flat reading; the same audio at 6 seconds shows the ramp
  // plainly. Rather than pick a window size by guess, measure at the requested
  // width and halve it when the coarse curve spans more than a quarter of its
  // own median tempo — that is the signature of drift being smeared, not of a
  // steady track. The extra pass costs about 17 ms.
  let curve = coarse.curve
  let rampAligned = coarse.rampAligned
  let effectiveWindowSec = opts.windowSec
  let effectiveStepSec = opts.stepSec
  let adaptiveWindow = false
  if (curveSpanRatio(coarse.curve) >= 0.25) {
    const fineWindowSec = Math.max(4, opts.windowSec / 2)
    const fineStepSec = Math.max(0.5, opts.stepSec / 2)
    const fine = prepareCurve(tempoCurve(tempoSignal, hopHz, {
      winSec: fineWindowSec,
      stepSec: fineStepSec,
      minBpm: opts.minBpm,
      maxBpm: opts.maxBpm,
    }))
    // Keep whichever pass actually fits a ramp better. A track that is merely
    // noisy never gets "improved" into a fake accelerando, because neither pass
    // will clear the alignment gate.
    const coarseDrift = detectDrift(coarse.curve)
    const fineDrift = detectDrift(fine.curve)
    const better = fine.rampAligned && (!coarse.rampAligned || fine.r2 > coarse.r2)
      || (!coarse.rampAligned && fineDrift.continuous
        && (!coarseDrift.continuous || fineDrift.r2 > coarseDrift.r2))
    if (better) {
      curve = fine.curve
      rampAligned = fine.rampAligned
      effectiveWindowSec = fineWindowSec
      effectiveStepSec = fineStepSec
      adaptiveWindow = true
    }
  }

  // ---- tempo candidates -------------------------------------------------
  // Computed BEFORE the segment classification, because the whole-track winner is
  // the better anchor for "what tempo is this". The global autocorrelation
  // describes a steady track well and a variable one poorly (it averages across
  // the change), so it is still labelled as a whole-file reading — but as an
  // anchor it beats the median of window readings, which octave folding can drag
  // onto a value nothing in the audio supports.
  const acData = autocorr(det, hopHz, opts.minBpm, opts.maxBpm)
  const peaks = collectPeaks(acData, hopHz, 0.1)

  // The whole-track winner is only a better anchor if the sliding window agrees
  // with it. On a track whose windows genuinely land on that tempo it beats the
  // median (Phigros: winner 110.24, median dragged to 117 by octave-folded
  // artefacts). On a track where the strongest period is a component the windows
  // never settle on, trusting it invents a tempo — Stray's winner folds to 138.5
  // while every window reads 115 or below, and the median was closer. So the
  // anchor must be represented in at least a fifth of the measured windows.
  const winnerFolded = peaks.length > 0 ? foldBpmLocal(peaks[0].bpm, 80, 170) : null
  const windowFolded = curve.filter((point) => point.folded !== null).map((point) => point.folded)
  const winnerCoverage = winnerFolded === null || windowFolded.length === 0
    ? 0
    : windowFolded.filter((value) => Math.abs(value - winnerFolded) / winnerFolded <= 0.05).length / windowFolded.length
  const anchorBpm = winnerCoverage >= 0.2 ? winnerFolded : null

  const tempo = analyzeTempo(curve, {
    tolerance: opts.tolerance,
    anchorBpm,
    tailSec: durationSec,
    windowSec: effectiveWindowSec,
  })
  const curveMs = Date.now() - curveStart

  const candidates = peaks.slice(0, 6).map((peak) => ({
    bpm: round(peak.bpm),
    foldedBpm: round(foldBpmLocal(peak.bpm, 80, 170)),
    score: round(peak.score, 3),
  }))

  // ---- segments ---------------------------------------------------------
  // A triplet or octave segment is the SAME speed with a different feel, so its
  // equivalent tempo is the main one. An 'other' segment is a genuinely
  // different speed and keeps its own reading — folding it would erase the very
  // change being reported (DESIGN.md §4.8, trap 3).
  const segments = consolidateSegments(tempo.segments.map((segment) => {
    const equivalent = segment.label === 'triplet' || segment.label === 'octave' ? tempo.mainBpm : segment.bpm
    return {
      label: segment.label,
      startSec: segment.startSec,
      endSec: segment.endSec,
      durationSec: segment.durationSec,
      bpm: segment.bpm,
      // The doubled reading sits beside the folded one because a listener and a
      // chart both describe an 80 BPM reading of this music as 160. It follows
      // the EQUIVALENT tempo, not the raw reading: a triplet segment is the main
      // speed in a different feel, so doubling its raw 120 would print a 240 that
      // corresponds to nothing anyone hears.
      doubledBpm: round(equivalent * 2),
      equivalentBpm: round(equivalent),
      samples: segment.samples,
      coverage: segment.coverage,
    }
  }))

  // ---- which grid do the beats actually sit on? -------------------------
  // Resolved before phase, because phase, offset and the recommendation must all
  // describe the SAME grid. Measuring phase on the folded median while
  // recommending another grid is how Until Debut! ended up with a 566 ms offset
  // and p85 74.7 ms against the verified 107.5 ms and 5.1 ms.
  const steadyTrack = tempo.verdict === 'constant' || tempo.verdict === 'harmonic-variant'
  const firstSoundMs = firstSound(wave, hopHz)
  const tempoOptions = steadyTrack ? buildTempoOptions(acData, hopHz, tempo.mainBpm, det, firstSoundMs) : []
  let primaryLayer = pickPrimaryLayer(tempoOptions)
  // 4:3 / 3:2 高拍层只以微弱优势胜出时，用低频底鼓周期复核；证据不足不改判。
  const kickGuard = steadyTrack ? kickLayerGuard(primaryLayer, tempoOptions, analysis, hopHz) : null
  if (kickGuard !== null && kickGuard.switched) primaryLayer = kickGuard.layer

  // ---- phase ------------------------------------------------------------
  const target = opts.phase === false
    ? { bpm: null, scope: null, range: null, note: '相位测量已关闭' }
    : phaseTarget(tempo, primaryLayer)
  let phase = null
  if (target.bpm !== null && target.bpm > 0) {
    try {
      phase = {
        scope: target.scope,
        note: target.note,
        bpm: round(target.bpm),
        ...measurePhase(analysis, det, hopHz, target.bpm, target.range),
      }
    } catch (error) {
      phase = { scope: target.scope, note: '相位测量失败：' + String(error && error.message !== undefined ? error.message : error) }
    }
  } else if (target.note !== null) {
    phase = { scope: null, note: target.note }
  }

  // ---- confidence -------------------------------------------------------
  // "Octave jitter" must mean the windows DISAGREE with each other, not "many
  // windows read outside the folded band". Those are different things: a track
  // that is genuinely 175 BPM reads 175 in every window, which is stable, yet
  // the old definition scored it as maximally jittery. What actually indicates
  // trouble is a window reading a pulse and the next reading its double — so the
  // metric now counts consecutive double/half jumps.
  const measuredWindows = curve.filter((point) => point.bpm !== null)
  let octaveFlips = 0
  let octavePairs = 0
  for (let i = 1; i < measuredWindows.length; i++) {
    const previous = measuredWindows[i - 1].bpm
    const current = measuredWindows[i].bpm
    if (!(previous > 0) || !(current > 0)) continue
    octavePairs++
    const ratio = current / previous
    if ((ratio >= 1.6 && ratio <= 2.4) || (ratio >= 0.42 && ratio <= 0.63)) octaveFlips++
  }
  const octaveJitter = octavePairs > 0 ? round(octaveFlips / octavePairs) : null

  // A "change" presupposes a tempo to change FROM. When every surviving segment
  // sits away from the main tempo — none of them on it — the main tempo was never
  // observed anywhere, and claiming a change reports a failed anchor rather than
  // a finding. Stray lands here: two `other` segments, no `main` segment.
  const hasMainSegment = segments.some((segment) => segment.label === 'main')
  const noAnchor = tempo.verdict === 'changes' && segments.length > 0 && !hasMainSegment

  // A track whose every run fell under the 15-second / 4-window filter cannot be
  // called steady: "constant" is a claim, and there is nothing left to support it.
  // The original classification is kept beside it instead of being hidden.
  const downgraded = (tempo.verdict === 'constant' && segments.length === 0) || noAnchor

  // ---- is the audio simply too dense to resolve? ------------------------
  // An answer that cannot be measured should say so, not print the least-bad
  // number. BPM 2024 has one beat every 29.6 ms, the same order as the STFT
  // frame (23.2 ms): every candidate grid misses, and the tool reported 84.5
  // BPM at low confidence — which reads as an answer rather than a refusal.
  //
  // Two signals together, because either alone misfires: a very low alignment
  // ratio says "no grid fits", and a high onset rate says "there is far more
  // hitting than beat". Steady tracks that merely have a weak grid do not have
  // the onset density; dense mixes that do resolve keep a usable alignment.
  const onsetPeaksList = onsetPeaks(det, hopHz, { floor: 0.1, minGapSec: 0.03 })
  const onsetPerSec = durationSec > 0 ? onsetPeaksList.length / durationSec : 0
  const bestAlignment = Math.max(
    phase !== null && phase !== undefined && phase.alignment !== undefined
      && typeof phase.alignment.ratio === 'number' ? phase.alignment.ratio : 0,
    ...tempoOptions.map((option) => (typeof option.alignmentRatio === 'number' ? option.alignmentRatio : 0)),
  )
  const resolutionLimited = onsetPerSec > 8 && bestAlignment > 0 && bestAlignment < 2.5

  // Offer the pulse that was actually detected, at diminishing octaves — a chart
  // author works at the level they can hear, and for such a track that is a
  // fraction of the nominal BPM, never the nominal BPM itself.
  let resolution = null
  if (resolutionLimited) {
    const pulse = candidates.length > 0 && typeof candidates[0].bpm === 'number'
      ? candidates[0].bpm
      : null
    resolution = {
      onsetPerSec: round(onsetPerSec, 1),
      bestAlignment: round(bestAlignment, 2),
      suggestedBpm: pulse === null ? null : round(pulse, 1),
      alternatives: pulse === null
        ? []
        : [pulse, pulse / 2, pulse / 4].map((value) => round(value, 1)),
      note: pulse === null
        ? '击打密度超出可测范围，且没有可用的主脉冲候选'
        : '击打密度超出可靠测量范围：每拍时长已接近分析窗口的时间分辨率，'
          + '任何网格都无法稳定对齐。建议按检测到的主脉冲制谱，而非标称 BPM。',
    }
  }

  // Confidence is derived after the downgrade, because a verdict that had to be
  // walked back cannot carry a confident label.
  const confidence = downgraded
    ? {
        level: 'low',
        score: 0,
        reasons: [noAnchor
          ? '所有段都判为与主速度不同，没有任何一段落在主速度上——主速度本身没有被观察到'
          : '没有任何段通过「≥15 秒且 ≥4 个窗口」的过滤，主读数没有分段支撑'],
      }
    : assessConfidence(tempo, segments, phase, octaveJitter)

  // ---- what the caller actually came for --------------------------------
  const chartReady = buildChartReady({
    tempo, segments, phase, primaryLayer, tempoOptions, firstSoundMs, analysis, det, hopHz,
  })
  if (chartReady !== null && chartReady !== undefined && kickGuard !== null) {
    chartReady.kickGuard = { ...kickGuard.detail, switched: kickGuard.switched }
  }
  // 常用倍频提示只挂在有可用 BPM 的结果上：主读数（slow layer）×2 若落在
  // 120–190 且自相关候选里有强峰，就把那一层标出来，供制谱者选择。
  if (chartReady !== null && chartReady !== undefined && tempo.mainBpm > 0
    && (chartReady.mode === 'single-tempo' || chartReady.mode === 'mixed-tempo')) {
    const doubleTimeHint = buildDoubleTimeHint(tempo.mainBpm, candidates, chartReady.bpm)
    if (doubleTimeHint !== null) chartReady.doubleTimeHint = doubleTimeHint
  }

  const steadyReadyBpm = steadyTrack
    ? (primaryLayer !== null && primaryLayer !== undefined ? primaryLayer.bpm : tempo.mainBpm)
    : null

  // ---- display payload --------------------------------------------------
  // Peak-hold downsample to a bounded point count: the report only draws a
  // waveform, so shipping every frame would bloat the page for nothing.
  const TARGET_WAVE_POINTS = 2400
  const waveFactor = Math.max(1, Math.ceil(wave.length / TARGET_WAVE_POINTS))
  const waveDisplay = downsamplePeak(wave, waveFactor)

  const foldedValues = curve.filter((point) => point.folded !== null).map((point) => point.folded)
  const sortedFolded = [...foldedValues].sort((a, b) => a - b)
  const medianFolded = sortedFolded.length > 0 ? sortedFolded[Math.floor(sortedFolded.length / 2)] : null

  return {
    file: {
      name: path.basename(name),
      path: resolvedPath,
      bytes: bytes.length,
      format: ext.replace('.', ''),
      supportedFormats: SUPPORTED_LABEL,
    },
    audio: {
      sampleRate,
      channels,
      durationSec: round(durationSec, 3),
      analyzedSec: round(analyzedSec, 3),
      truncated,
      hop: opts.hop,
      hopHz: round(hopHz, 3),
      frames: env.length,
    },
    settings: {
      // The window actually used, plus what the caller asked for: when the
      // adaptive pass kicks in these differ, and a report that showed only one of
      // them would misdescribe how the measurement was taken.
      windowSec: effectiveWindowSec,
      stepSec: effectiveStepSec,
      requestedWindowSec: opts.windowSec,
      adaptiveWindow,
      // True when the octave layer of whole stretches was re-picked so the curve
      // lines up with a ramp. Recorded because it changes what the curve means:
      // the displayed readings are the aligned ones, and `rawBpm` holds what each
      // window actually reported.
      rampAligned,
      tolerance: opts.tolerance,
      minBpm: opts.minBpm,
      maxBpm: opts.maxBpm,
    },
    tempo: {
      verdict: downgraded ? 'uncertain' : tempo.verdict,
      rawVerdict: tempo.verdict,
      downgraded,
      mainBpm: tempo.mainBpm,
      mainCoverage: tempo.mainCoverage,
      // Present only for a continuous change; null everywhere else, so a report
      // can branch on it without consulting the verdict string twice.
      drift: tempo.drift !== undefined && tempo.drift !== null && tempo.drift.continuous
        ? tempo.drift
        : null,
      // Octave jitter is the share of windows reading outside the folded band:
      // high values mean the same music is being read at 2x and 1/2x from one
      // window to the next, which is a measurement artefact, not a tempo change.
      octaveJitter,
      medianFoldedBpm: round(medianFolded),
      // Readings follow the SAME grid as the recommendation, so the two blocks
      // can never contradict each other.
      readings: steadyReadyBpm === null ? [] : readingsFor(steadyReadyBpm),
      segments,
      droppedFragments: tempo.droppedFragments,
      windows: curve.length,
      note: downgraded
        ? (noAnchor
          ? '所有段都判为与主速度不同，没有任何一段落在主速度上——主速度本身没有被观察到，不能据此声称变速'
          : '没有任何段通过「≥15 秒且 ≥4 个窗口」的过滤，因此不能断言为匀速')
        : noteForVerdict(tempo.verdict),
    },
    candidates,
    phase,
    confidence,
    chartReady,
    // Present only when the audio outran the analysis resolution; null otherwise,
    // so a report can branch on it without re-deriving the condition.
    resolution,
    series: {
      curve: (tempo.verdict === 'constant' || tempo.verdict === 'harmonic-variant'
        // A steady track has ONE tempo; showing three layers for it (175, 88 and
        // the 4:3 reading 117) describes the measurement, not the music. Snap the
        // display onto the main layer so the plot reads as one line. The untouched
        // per-window value stays in rawBpm for anyone checking the correction.
        ? harmonizeToMainLayer(curve, tempo.mainBpm)
        : curve).map((point) => ({
        t: round(point.t, 2),
        bpm: round(point.bpm),
        folded: round(point.folded),
        // What the window actually reported before octave harmonisation. Kept so
        // a reader can see where the correction did work, and so a disputed
        // reading can be checked rather than trusted.
        rawBpm: point.rawBpm !== undefined && point.rawBpm !== null ? round(point.rawBpm) : round(point.bpm),
        score: round(point.score, 3),
      })),
      wave: {
        hz: round(hopHz / waveFactor, 3),
        factor: waveFactor,
        values: Array.from(waveDisplay, (value) => round(value, 4)),
      },
    },
    timings: {
      decodeMs,
      analyzeMs,
      curveMs,
      totalMs: Date.now() - started,
    },
  }
}

/**
 * How wide the curve's middle 80% is, as a fraction of its own median.
 *
 * Percentiles rather than min/max: one stray window must not make a steady track
 * look like it is drifting. This only decides whether to re-measure, so it should
 * be hard to set off by noise and easy to set off by a real ramp.
 */
function curveSpanRatio(curve) {
  const values = curve.filter((point) => point.bpm !== null && point.bpm > 0).map((point) => point.bpm)
  if (values.length < 4) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const median = sorted[Math.floor(sorted.length / 2)]
  if (!(median > 0)) return 0
  const low = sorted[Math.floor(sorted.length * 0.1)]
  const high = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]
  return (high - low) / median
}

/** Octave folding, local copy so this module does not import more than it uses. */
function foldBpmLocal(bpm, lo, hi) {
  if (!(bpm > 0)) return bpm
  let value = bpm
  for (let i = 0; i < 8 && value < lo; i++) value *= 2
  for (let i = 0; i < 8 && value >= hi; i++) value /= 2
  return value
}

/** One line per verdict, taken from the verified meaning of each class. */
function noteForVerdict(verdict) {
  switch (verdict) {
    case 'constant':
      return '单一速度，没有凭空造出变速'
    case 'harmonic-variant':
      return '同一速度，存在持续的 3:2 或 2:1 拍感读法——变的是感觉，不是速度'
    case 'changes':
      return '至少一段持续处于真正不同的速度'
    case 'continuous-change':
      return '速度持续渐变，没有单一读数——分段会把渐变切成不存在的平台'
    case 'mixed':
      return '既有恒速段也有渐变段；每段的速度只对那一段有效'
    default:
      return '信号不足，不做判断'
  }
}
