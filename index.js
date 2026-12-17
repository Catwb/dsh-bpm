/**
 * Host half of the BPM inspector.
 *
 * One operation, one implementation (DESIGN.md §5.1): `runAnalysis()` below does
 * the work, the `bpm_analyze` tool calls it, and `lib/analyze.js` holds the only
 * analysis path. There is no Client half on purpose — the requested result is a
 * BPM report plus a rendered HTML file, not an in-app panel, so no slot, theme
 * token, or lazy-factory constraint applies.
 *
 * The plugin never writes anything except the HTML report the caller asked for.
 * It reads an audio file, measures it, and reports. Charts are read only to
 * check a finished answer (DESIGN.md §5.4).
 */

import fs from 'node:fs'
import path from 'node:path'
import { analyzeTrack, DEFAULT_OPTIONS, resolveInputPath } from './lib/analyze.js'
import { analyzeHighBpm } from './lib/highbpm.js'
import { probeTempo } from './lib/probe.js'
import { renderReport } from './lib/report.js'
import { renderHighBpmReport } from './lib/highbpm-report.js'
import { readChart, describeRelation, compareWithChart, referenceBpmFor } from './lib/chart.js'
import { SUPPORTED_LABEL } from './lib/decode.js'

/** Loader row name. */
export const name = 'dsh-bpm'

/** The tool registry is the only hard dependency; without it there is no feature. */
export const inject = ['tools']

/** Read the row config defensively: no schema package, no surprises. */
function normalizeConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const number = (key, fallback, min, max) => {
    const value = source[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
    if (value < min || value > max) return fallback
    return value
  }
  return {
    windowSec: number('windowSec', DEFAULT_OPTIONS.windowSec, 2, 120),
    stepSec: number('stepSec', DEFAULT_OPTIONS.stepSec, 0.25, 30),
    tolerance: number('tolerance', DEFAULT_OPTIONS.tolerance, 0.001, 0.2),
    maxSeconds: number('maxSeconds', DEFAULT_OPTIONS.maxSeconds, 10, 21600),
    phase: source.phase !== false,
  }
}

/**
 * Drop null/undefined fields and normalise values JSON cannot round-trip.
 *
 * Two hazards live here, both found the hard way:
 *
 * 1. `-0`. `Math.round(-0.2)` is `-0`, and `JSON.stringify(-0)` is `"0"`, so a
 *    lossless-JSON check (Object.is after a round trip) rejects the ENTIRE tool
 *    result. A track whose median onset deviation rounded to `-0` made every
 *    call to this tool fail with `value is not lossless JSON`.
 * 2. Non-finite numbers. `NaN` and `Infinity` become `null` through JSON, which
 *    is also a lossy round trip.
 *
 * Both are normalised at this single exit point rather than at each source.
 */
function compact(value) {
  if (Array.isArray(value)) return value.map(compact)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (child === null || child === undefined) continue
      out[key] = compact(child)
    }
    return out
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    if (Object.is(value, -0)) return 0
  }
  return value
}

/**
 * The exact object `bpm_analyze` returns.
 *
 * Exported so `tools/smoke.mjs` can run the same construction through a
 * lossless-JSON check — the `-0` defect only appeared through the real tool
 * channel, and a ground check that skips this step would have missed it again.
 */
export function buildToolResult(analysis, chartCheck, report) {
  return compact({
    ok: true,
    file: analysis.file,
    audio: analysis.audio,
    settings: analysis.settings,
    tempo: analysis.tempo,
    candidates: analysis.candidates,
    phase: analysis.phase,
    chartReady: analysis.chartReady,
    confidence: analysis.confidence,
    chartCheck,
    timings: analysis.timings,
    report: report.path === null ? {} : { path: report.path, bytes: report.bytes },
    reportError: report.error,
  })
}

/** Seconds as m:ss. */
function clock(seconds) {
  const total = Number(seconds)
  if (!Number.isFinite(total) || total < 0) return '—'
  const minutes = Math.floor(total / 60)
  const rest = Math.round(total - minutes * 60)
  return minutes + ':' + String(rest).padStart(2, '0')
}

/**
 * Turn one analysis result into the text a caller reads.
 *
 * Exported so `tools/smoke.mjs` can print exactly what the tool would return
 * without starting a session — the prose is part of the deliverable, and it
 * should be reviewable on the ground rather than only through a live agent.
 *
 * @param {object} analysis - the value from `analyzeTrack()`, or the tool result.
 * @param {string|null} reportPath
 * @param {object|null} chartCheck
 * @param {string|null} reportError
 */
/**
 * 高速曲结果的文本形式。
 *
 * 与常规曲最大的不同：这里给的是**候选表**，不是唯一答案。
 * 音频测出的脉冲频率与谱面设定的 BPM 可以相差整数倍，而纯音频无法判定
 * 作者想要哪一层（见 lib/highbpm.js 文件头）。所以主行给排第一的候选，
 * 紧接着把其它层全列出来，并说明需要对照谱面选。
 */
/**
 * 前置探针的文本形式。
 *
 * 只回答「该用哪个工具」，所以正文极短：一句建议、一句依据、一句免责。
 * 不列候选、不给 BPM——中频主峰常常是真值的整数倍，列出来只会让人误当答案。
 */
export function buildProbeText(result) {
  const lines = []
  lines.push('## ' + result.file.name)
  lines.push('')

  if (result.advice.tool === null) {
    lines.push('**无法判断**：' + result.advice.reason)
    return lines.join('\n')
  }

  const label = result.advice.tool === 'bpm_analyze_highbpm'
    ? 'bpm_analyze_highbpm（高速引擎，0.73 ms 包络 + 调制谱）'
    : 'bpm_analyze（常规引擎，完整报告 + HTML）'
  lines.push('**建议用 ' + label + '**')
  lines.push('')
  lines.push('- 依据：' + result.advice.reason)
  lines.push('- 中频主峰 ' + result.probe.midTopBpm + ' BPM（判据阈值 ' + result.probe.thresholdBpm + ' BPM）'
    + (result.advice.confidence === 'borderline' ? '，**接近阈值，判断不把握**' : ''))
  lines.push('- 时长 ' + result.audio.durationSec + ' 秒，探针耗时 ' + result.timings.totalMs + ' ms')
  lines.push('')
  lines.push('> ' + result.advice.caveat)
  return lines.join('\n')
}

export function buildHighBpmText(result) {
  const lines = []
  lines.push('## ' + result.file.name)

  if (result.ok !== true || result.chartReady === null || result.chartReady === undefined) {
    lines.push('')
    lines.push('**未能测出速度**：' + (result.tempo !== null && result.tempo !== undefined ? result.tempo.note : ''))
    return lines.join('\n')
  }

  const ready = result.chartReady
  const secs = Array.isArray(result.tempo.sections) ? result.tempo.sections : []
  const isMulti = ready.mode === 'multi-tempo' && secs.length > 1
  const scopedSteady = !isMulti && secs.length === 1 && secs[0].pulseFamilyMatch === true ? secs[0] : null

  lines.push('')
  if (isMulti) {
    // 多段时没有「整曲 BPM」，硬填一个都是误导。主行只报结构。
    const covered = secs.reduce((a, s) => a + s.durationSec, 0)
    lines.push('**多段变速：' + secs.length + ' 段，覆盖 '
      + Math.round((covered / result.audio.durationSec) * 100) + '%**')
    lines.push('')
    lines.push('- 每段的速度只对那一段有效；本工具不把多段合成为一个整曲 BPM')
  } else if (scopedSteady !== null) {
    lines.push('**稳态段 BPM ' + ready.bpm + '　offset ' + ready.offsetMs + ' ms**（'
      + clock(scopedSteady.startSec) + '–' + clock(scopedSteady.endSec) + '）')
    lines.push('')
    lines.push('- 倍速读法：×2 = ' + ready.doubledBpm + '，÷2 = ' + ready.halvedBpm)
  } else {
    lines.push('**BPM ' + ready.bpm + '　offset ' + ready.offsetMs + ' ms**')
    lines.push('')
    lines.push('- 倍速读法：×2 = ' + ready.doubledBpm + '，÷2 = ' + ready.halvedBpm)
  }
  if (scopedSteady !== null) {
    lines.push('')
    lines.push('> ⚠ **整曲不能按单一速度处理**：可确认的连续稳态段只有 **' + clock(scopedSteady.startSec)
      + '–' + clock(scopedSteady.endSec) + '**（覆盖 ' + Math.round((result.tempo.sectionCoverage || 0) * 100) + '%）。')
    lines.push('> 开头约 ' + Math.round(scopedSteady.startSec) + ' 秒未被稳态段覆盖，可能含变速；'
      + '**BPM 与 offset 只对该稳态段有效**，不能从 0 秒起按这个速度铺满全曲。')
    const leadIn = result.tempo.leadInRange
    if (leadIn !== null && leadIn !== undefined && typeof leadIn.bpmLow === 'number') {
      lines.push('> **开头 BPM 区间（粗测）**：约 ' + leadIn.bpmLow + ' → ' + leadIn.bpmHigh
        + ' BPM —— 来自短时 onset 包络，只给区间、不是逐档速度。')
    }
    lines.push('')
  }
  lines.push('- 分析参数：包络 hop ' + result.engine.envelopeHopMs + ' ms，帧 ' + result.engine.frameMs
    + ' ms，带通 ' + result.engine.bandHz[0] + '–' + result.engine.bandHz[1] + ' Hz')
  lines.push('- 检出峰 ' + result.engine.peakCount + ' 个（' + result.engine.peakDensityPerSec + ' 个/秒），时长 '
    + result.audio.durationSec + ' 秒')

  lines.push('')
  lines.push('### 候选层')
  lines.push('')
  lines.push('相位集中度 = 峰值落在最优相位 ±1% 内的比例，随机分布时约 0.03。'
    + '它衡量这一层对得多齐，**不代表哪一层是对的**。')

  // 分段：段边界可信，段内是哪一层不可信。
  //
  // 实测每段的主值常常是半速层（2023 报 992、2024 报 1012，都是真值的一半），
  // 而正确层就躺在该段自己的候选里。所以这里必须把候选层一起列出来，
  // 否则读者会以为主值就是答案。
  const sections = secs
  if (sections.length > 1) {
    const mmss = (v) => {
      const total = Math.round(v)
      return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
    }
    lines.push('')
    lines.push('### 分段（' + sections.length + ' 段，覆盖 '
      + Math.round((result.tempo.sectionCoverage ?? 0) * 100) + '%）')
    lines.push('')
    lines.push('段边界来自连续稳定跟踪，可信；**主值只是能量最强的那一层，不一定等于谱面 BPM**——'
      + '对照候选层挑。标注「同脉冲」的相邻段，差异可能只是拍层切换。')
    lines.push('')
    lines.push('| 起 | 止 | 时长 | 主值 | offset | 该段的候选层 |')
    lines.push('|---|---|---|---|---|---|')
    for (const s of sections.slice(0, 12)) {
      const cands = Array.isArray(s.candidates) && s.candidates.length > 0
        ? s.candidates.slice(0, 4).map((c) => c.bpm + '(' + c.hitRate + ')').join('　')
        : '—'
      lines.push('| ' + mmss(s.startSec) + ' | ' + mmss(s.endSec) + ' | ' + s.durationSec + 's | '
        + s.bpm + (s.samePulseAsPrev === true ? ' ⇄' : '') + ' | '
        + (s.offsetMs === null || s.offsetMs === undefined ? '—' : s.offsetMs + ' ms') + ' | ' + cands + ' |')
    }
    if (sections.length > 12) {
      lines.push('')
      lines.push('（另有 ' + (sections.length - 12) + ' 段未列出，见结构化输出）')
    }
  }

  // 第一层：按绝对速度区间分档。
  //
  // 避免整段速度范围被藏掉：Seedbean 那首真值 1380 排第十三位，主候选是 2464，
  // 而 1380/2464 = 0.56 不属于任何整数倍档，光看第二张表会以为它不存在。
  const byScale = Array.isArray(result.tempo.candidatesByScale) ? result.tempo.candidatesByScale : []
  if (byScale.length > 0) {
    lines.push('')
    lines.push('**按速度区间**（每档列证据最强的两层）')
    lines.push('')
    lines.push('| 区间 BPM | 候选 | offset | 相位集中度 |')
    lines.push('|---|---|---|---|')
    for (const c of byScale) {
      lines.push('| ' + c.rangeLowBpm + '–' + c.rangeHighBpm + ' | ' + c.bpm
        + ' | ' + c.offsetMs + ' ms | ' + c.phaseConcentration + ' |')
    }
  }

  // 第二层：相对主候选的整数倍关系
  lines.push('')
  lines.push('**相对主读数的整数倍**')
  lines.push('')
  lines.push('| 关系 | BPM | offset | 相位集中度 |')
  lines.push('|---|---|---|---|')

  // 按整数倍关系分组，每档取相位集中度最高的那个。
  //
  // 不能直接列原始候选：整首算出来的调制峰有 8 个，每个再展开 5 个倍率，
  // 三十层里混着 2271、3245、2910 这种既非整数比也非音乐关系的值，读者
  // 无从判断。分组之后每行都是「主读数的几分之几」，才用得上。
  const relations = [
    [1, '×1（主读数）'],
    [2, '×2'],
    [0.5, '×1/2'],
    [1.5, '×3/2'],
    [2 / 3, '×2/3'],
    [4 / 3, '×4/3'],
    [0.75, '×3/4'],
    [3, '×3'],
  ]
  const primary = ready.bpm
  // 多段时没有「主读数」，整数倍关系表失去基准，直接跳过
  if (!isMulti) for (const [ratio, label] of relations) {
    const target = primary * ratio
    let best = null
    for (const c of result.tempo.candidates) {
      if (Math.abs(c.bpm / target - 1) > 0.02) continue
      if (best === null || c.phaseConcentration > best.phaseConcentration) best = c
    }
    if (best === null) continue
    lines.push('| ' + label + ' | ' + best.bpm + ' | ' + best.offsetMs + ' ms | ' + best.phaseConcentration + ' |')
  }

  lines.push('')
  lines.push('> ' + result.tempo.note)

  const timings = result.timings
  if (timings !== null && timings !== undefined) {
    lines.push('')
    lines.push('耗时 ' + timings.totalMs + ' ms（解码 ' + timings.decodeMs + ' ms）')
  }
  const report = result.report
  if (report !== null && report !== undefined && typeof report.path === 'string') {
    lines.push('')
    lines.push('HTML 报告：`' + report.path + '`')
  } else if (typeof result.reportError === 'string' && result.reportError !== '') {
    lines.push('')
    lines.push('HTML 报告没有写成：' + result.reportError)
  }
  return lines.join('\n')
}

export function buildReportText(analysis, reportPath, chartCheck, reportError) {
  const lines = []
  const tempo = analysis.tempo
  const verdict =
    tempo.verdict === 'constant' ? '同速'
      : tempo.verdict === 'harmonic-variant' ? '同速（有拍感变体）'
        : tempo.verdict === 'changes' ? '变速'
          : tempo.verdict === 'continuous-change' ? '渐变（无单一速度）'
            : tempo.verdict === 'mixed' ? '复合（恒速 + 变速）'
              : '存疑'

  lines.push('## ' + analysis.file.name)

  // One headline with the numbers a chart is built from, then one line of
  // judgement. Everything else on the page supports those two.
  const ready = analysis.chartReady
  const formatBpm = (suggestion, fallback) =>
    suggestion !== null && suggestion !== undefined && suggestion.value !== undefined ? suggestion.value : fallback

  let headlineBpm = '—'
  if (ready !== null && ready !== undefined) {
    if (ready.mode === 'single-tempo') {
      headlineBpm = formatBpm(ready.suggestion, ready.bpm)
    } else if (ready.mode === 'continuous-tempo') {
      const drift = ready.drift
      headlineBpm = drift !== null && drift !== undefined
        ? drift.startBpm + ' → ' + drift.endBpm
        : '—'
    } else if (ready.mode === 'mixed-tempo') {
      if (typeof ready.bpm === 'number' && ready.bpm > 0) {
        // 稳态段占优：主稳态的 BPM 可以直接当头条。
        headlineBpm = formatBpm(ready.suggestion, ready.bpm)
      } else {
        // A compound track has no single headline number; show the first section,
        // which is what a chart starts on, and let the table carry the rest.
        const first = Array.isArray(ready.sections) && ready.sections.length > 0 ? ready.sections[0] : null
        headlineBpm = first === null
          ? '—'
          : (first.kind === 'steady' ? first.bpm : first.startBpm + ' → ' + first.endBpm)
      }
    } else {
      // Variable tempo has no "best aligned layer" to pick, so the headline uses
      // the doubled reading — the value the music is actually played at (a track
      // that reads 80 folded is a 160 track, not an 80 track).
      const bpms = (Array.isArray(ready.segments) ? ready.segments : [])
        .map((segment) => formatBpm(segment.suggestionDoubled, segment.doubledBpm))
      headlineBpm = bpms.length === 0 ? '—' : bpms[0] + ' → ' + bpms[bpms.length - 1]
    }
  }
  const offsetText = ready !== null && ready !== undefined && ready.offsetMs !== null && ready.offsetMs !== undefined
    ? ready.offsetMs + ' ms'
    : '—'
  const firstSoundText = ready !== null && ready !== undefined
    && ready.firstSoundMs !== null && ready.firstSoundMs !== undefined
    ? ready.firstSoundMs + ' ms'
    : '—'
  // A gradual change has no offset to give: an offset describes where the grid
  // starts, and there is no single grid. The absolute BPM is withheld for the
  // same reason — see the note below — so the headline states what IS reliable:
  // direction, rate, and where the audio starts.
  // When the audio outran the analysis resolution there is no usable number, and
  // printing one next to a warning that says "the BPM above is not usable" is a
  // contradiction. The headline states the refusal instead.
  const unresolved = analysis.resolution !== null && analysis.resolution !== undefined
  if (unresolved) {
    lines.push('**速度不可判定** · 首个音 ' + firstSoundText)
  } else if (ready !== null && ready !== undefined && ready.mode === 'continuous-tempo' && ready.drift) {
    const drift = ready.drift
    const rate = drift.changePerMin === null || drift.changePerMin === undefined
      ? null
      : (drift.changePerMin >= 0 ? '+' : '') + drift.changePerMin + ' BPM/分'
    const direction = drift.direction === 'ritardando' ? '持续减速' : '持续加速'
    lines.push('**' + direction + '**'
      + (rate !== null ? ' · 约 ' + rate : '')
      + ' · 首个音 ' + firstSoundText)
  } else {
    lines.push('**' + headlineBpm + '** · offset **' + offsetText + '** · 第一个音 ' + firstSoundText)
  }

  const judgement = ['判定：' + verdict]
  if (analysis.confidence !== undefined && analysis.confidence !== null) {
    const level = analysis.confidence.level === 'high' ? '高'
      : analysis.confidence.level === 'medium' ? '中' : '低'
    judgement.push('置信度 **' + level + '**')
  }
  const phaseInfo = analysis.phase
  const hitAll = phaseInfo !== null && phaseInfo !== undefined && phaseInfo.hitQuality !== undefined
    ? phaseInfo.hitQuality.allBands
    : null
  if (hitAll !== null && hitAll !== undefined && hitAll.p85Ms !== null) judgement.push('p85 ' + hitAll.p85Ms + ' ms')
  judgement.push(clock(analysis.audio.durationSec) + ' / ' + analysis.file.format)
  if (analysis.audio.truncated) judgement.push('只分析了前 ' + clock(analysis.audio.analyzedSec))
  lines.push(judgement.join(' · '))

  // An unmeasurable answer must say so rather than print its least-bad guess.
  // The verdict above stays (it reflects what the measurement saw), but the
  // reader is told plainly that the number is not usable and what to use instead.
  const resolution = analysis.resolution
  if (unresolved) {
    lines.push('')
    lines.push('⚠ **击打密度超出可靠测量范围**')
    lines.push('检出 ' + resolution.onsetPerSec + ' 个/秒的击打（常见曲目为 2–6），'
      + '最佳网格对齐比仅 ' + resolution.bestAlignment + '（正常应 ≥ 5）。'
      + '每拍时长已接近分析窗口的时间分辨率，任何网格都无法稳定对齐，因此不给出可用数值。')
    if (Array.isArray(resolution.alternatives) && resolution.alternatives.length > 0) {
      lines.push('建议按检测到的主脉冲制谱：**' + resolution.alternatives[0] + ' BPM**'
        + (resolution.alternatives.length > 1
          ? '，或使用其 1/2（' + resolution.alternatives[1] + '）、1/4（' + resolution.alternatives[2] + '）读法'
          : ''))
    }
  }

  // The layer table is the one place a chart author chooses a grid, so it stays —
  // but only when there is an actual choice to make.
  if (ready !== null && ready !== undefined && ready.mode === 'single-tempo') {
    const options = Array.isArray(ready.tempoOptions) ? ready.tempoOptions : []
    if (options.length > 1) {
      lines.push('')
      lines.push('| BPM | 关系 | offset | 首个音偏差 | 对齐 |')
      lines.push('|---|---|---|---|---|')
      for (const option of options) {
        const isRecommended = Math.abs(option.bpm - ready.bpm) < 0.01
        const offsetCell = option.offsetMs === null || option.offsetMs === undefined ? '—' : option.offsetMs
        const onsetCell = option.onsetDeviationMs === null || option.onsetDeviationMs === undefined
          ? '—'
          : option.onsetDeviationMs
        const alignCell = option.alignmentRatio === null || option.alignmentRatio === undefined
          ? '—'
          : option.alignmentRatio
        lines.push('| ' + (isRecommended ? '**' + option.bpm + '**' : option.bpm)
          + ' | ' + (option.relation === 'main' ? '主读数' : option.relation)
          + ' | ' + offsetCell + ' | ' + onsetCell + ' | ' + alignCell + ' |')
      }
      lines.push('')
      lines.push('每行的 offset 只配该行的 BPM；粗体是推荐层（拍点对齐最好）。')
    }
  }

  if (ready !== null && ready !== undefined
    && ready.doubleTimeHint !== null && ready.doubleTimeHint !== undefined) {
    lines.push('')
    lines.push('- ' + ready.doubleTimeHint.note)
  }
  const kickGuard = ready !== null && ready !== undefined ? ready.kickGuard : null
  if (kickGuard !== null && kickGuard !== undefined && kickGuard.switched === true) {
    lines.push('')
    lines.push('- 拍层校正（低频底鼓周期）：' + kickGuard.fromBpm + ' BPM（' + kickGuard.relation
      + '）对齐略优，但底鼓 1 拍自相关在 ' + kickGuard.partnerBpm + ' BPM 上为 ' + kickGuard.partnerKick.ac1
      + '（对方 ' + kickGuard.fromKick.ac1 + '），1/2/4 拍均值 ' + kickGuard.partnerKick.mean + ' vs '
      + kickGuard.fromKick.mean + '；改推 ' + kickGuard.partnerBpm + ' BPM。')
  }

  // A steady track does not need a six-row table whose every row carries the same
  // number: that is noise shaped like evidence. It collapses to one line.
  if (ready !== null && ready !== undefined && ready.mode === 'mixed-tempo') {
    const sections = Array.isArray(ready.sections) ? ready.sections : []
    if (sections.length > 0) {
      lines.push('')
      lines.push('| 时段 | 类型 | BPM |')
      lines.push('|---|---|---|')
      for (const section of sections) {
        const span = clock(section.startSec) + ' – ' + clock(section.endSec)
        if (section.kind === 'steady') {
          lines.push('| ' + span + ' | 恒速 | **' + section.bpm + '** |')
        } else {
          const rate = section.ratePerMin === null || section.ratePerMin === undefined
            ? ''
            : '（约 ' + (section.ratePerMin >= 0 ? '+' : '') + section.ratePerMin + ' BPM/分）'
          lines.push('| ' + span + ' | '
            + (section.direction === 'ritardando' ? '渐慢' : '渐快') + ' | '
            + section.startBpm + ' → ' + section.endBpm + rate + ' |')
        }
      }
      lines.push('')
      if (typeof ready.bpm === 'number' && ready.bpm > 0) {
        lines.push(ready.note)
      } else {
        lines.push('每段的速度只对该段有效，跨段平均会得到一个两段都不成立的值；'
          + '渐变段内仍需按时间点逐步设速。')
      }

      // The ramp inside a compound track needs the same timetable a whole-track
      // ramp gets; a boundary followed by "144 → 212" leaves the middle blank.
      const ramps = sections.filter((section) => section.kind === 'ramp'
        && Array.isArray(section.readings) && section.readings.length > 2)
      for (const ramp of ramps) {
        lines.push('')
        lines.push(clock(ramp.startSec) + ' 起的渐变段分点取值（按拟合结果求值，非逐点实测）：')
        lines.push('')
        lines.push('| 时刻 | BPM |')
        lines.push('|---|---|')
        for (const row of ramp.readings) {
          lines.push('| ' + clock(row.atSec) + ' | ' + row.bpm + ' |')
        }
      }
    }
  } else if (ready !== null && ready !== undefined && ready.mode === 'continuous-tempo') {
    const drift = ready.drift
    lines.push('')
    lines.push('整曲速度持续变化，不存在可直接填入谱面的单一 BPM。')
    lines.push('曲线的绝对刻度取决于拍感层选取：同一条节奏脉冲既可读作 79 BPM，也可读作 158 BPM，'
      + '两者在听感与节奏结构上无从区分，仅凭音频无法判定哪个是谱面使用的刻度。'
      + '因此本报告仅给出变化趋势与速率，具体刻度须结合听感校准。')
    if (drift !== null && drift !== undefined && drift.fitR2 !== undefined) {
      lines.push('（直线拟合 R² ' + drift.fitR2 + '，用于判定连续渐变与阶跃变速，不用于标定绝对速度）')
    }
    // The two ends answer different questions, so both are printed. The measured
    // one is where the audio still supported a reading; the tail one is where
    // the ramp mathematically lands. Showing only the tail invites writing beats
    // into silence; showing only the measured one looks like the ramp is cut off.
    if (drift !== null && drift !== undefined
      && drift.endBpm !== null && drift.endBpm !== undefined
      && drift.endBpmAtTail !== null && drift.endBpmAtTail !== undefined
      && drift.endMeasuredAtSec !== null && drift.endMeasuredAtSec !== undefined) {
      lines.push('')
      lines.push('末段实测 **' + drift.endBpm + ' BPM**（' + clock(drift.endMeasuredAtSec) + '）'
        + ' · 外推至曲尾 **' + drift.endBpmAtTail + ' BPM**（' + clock(drift.tailSec) + '，'
        + '该区间可能已无有效击打，仅供估算）')
    }
    const readings = drift !== null && drift !== undefined && Array.isArray(drift.readings)
      ? drift.readings
      : []
    if (readings.length > 2) {
      lines.push('')
      lines.push('沿趋势线的分点取值（按拟合结果求值，非逐点实测）：')
      lines.push('')
      lines.push('| 时刻 | BPM |')
      lines.push('|---|---|')
      for (const row of readings) {
        lines.push('| ' + clock(row.atSec) + ' | ' + row.bpm + ' |')
      }
    }
  } else if (ready !== null && ready !== undefined && ready.mode === 'multi-tempo') {
    const variableSegments = Array.isArray(ready.segments) ? ready.segments : []
    if (variableSegments.length > 0) {
      // Collapse runs of equal tempo. A sliding window splits one steady stretch
      // into several segments; listing each one buries the only thing that
      // matters here — where the tempo actually changed.
      const changes = []
      for (const segment of variableSegments) {
        const value = formatBpm(segment.suggestionDoubled, segment.doubledBpm)
        const last = changes[changes.length - 1]
        if (last !== undefined && String(last.value) === String(value)) continue
        changes.push({ startSec: segment.startSec, value })
      }
      lines.push('')
      lines.push('| 从这一刻起 | BPM |')
      lines.push('|---|---|')
      for (const change of changes) {
        lines.push('| ' + clock(change.startSec) + ' | **' + change.value + '** |')
      }
      lines.push('')
      lines.push('变速点就是谱面里插变速事件的位置。')
    }
  } else if (tempo.segments.length > 0) {
    // Express the segment values on the RECOMMENDED reading, not the folded one,
    // or the summary contradicts the headline: "175" above and "87.6" below.
    const scale = ready !== null && ready !== undefined && ready.mode === 'single-tempo'
      && tempo.mainBpm > 0 ? ready.bpm / tempo.mainBpm : 1
    const readings = tempo.segments.map((segment) => Math.round(segment.equivalentBpm * scale * 100) / 100)
    const lowest = Math.min(...readings)
    const highest = Math.max(...readings)
    const triplets = tempo.segments.filter((segment) => segment.label === 'triplet').length
    const otherCount = tempo.segments.filter((segment) => segment.label === 'other').length
    let summary = '分段 ' + tempo.segments.length + ' 段'
    if (highest - lowest < 1 && otherCount === 0) {
      summary += '，全曲一致在 ' + Math.round(highest * 10) / 10
      if (triplets > 0) summary += '（含 ' + triplets + ' 段三连音拍感）'
    } else {
      summary += '：' + tempo.segments
        .map((segment, index) => clock(segment.startSec) + ' 起 ' + readings[index]).join(' · ')
    }
    lines.push('')
    lines.push(summary)
  }

  if (chartCheck !== null && chartCheck !== undefined) {
    lines.push('')
    let checkLine = '事后核对（可选）：谱面 ' + (chartCheck.bpm === null ? '未读到' : chartCheck.bpm) + ' BPM'
      + ' / offset ' + (chartCheck.offsetMs === null ? '未读到' : chartCheck.offsetMs + ' ms')
    if (chartCheck.phase !== undefined && chartCheck.phase.deltaMs !== undefined) {
      checkLine += ' · 相位差 **' + chartCheck.phase.deltaMs + ' ms**'
    }
    lines.push(checkLine)
    if (chartCheck.relation !== null && chartCheck.relation !== undefined
      && chartCheck.relation.kind !== 'same' && chartCheck.relation.kind !== 'octave') {
      lines.push('读数关系：' + chartCheck.relation.text)
    } else if ((chartCheck.relation === null || chartCheck.relation === undefined)
      && ready !== null && ready !== undefined && ready.mode === 'continuous-tempo') {
      // Silence here would read as "the comparison found nothing wrong". It did
      // not run at all: a gradual curve has no determinable absolute scale, so
      // there is no measured value to hold against the chart's.
      lines.push('读数关系：渐变曲的绝对刻度不可判定，不与谱面做单点比对；变化趋势与速率见上。')
    }
    if (chartCheck.phaseSkipped !== undefined) lines.push('相位未核对：' + chartCheck.phaseSkipped)
  }

  lines.push('')
  if (reportPath !== null) lines.push('HTML 报告：`' + reportPath + '`')
  else lines.push('HTML 报告没有写成：' + (reportError === null ? '未知原因' : reportError))

  return lines.join('\n')
}

/**
 * One analysis run: measure, render, optionally check a chart.
 *
 * @param {object} input - `{ path, out, chart, windowSec, stepSec, tolerance, maxSeconds, phase }`.
 * @param {{cwd?: string}} context
 */
async function runAnalysis(input, context) {
  const baseDir = typeof context.cwd === 'string' && context.cwd !== '' ? context.cwd : process.cwd()
  const audioPath = resolveInputPath(input.path, baseDir)

  // Only pass what the caller actually set. Sending `{ windowSec: undefined }`
  // overrides the library default with undefined, which disabled the adaptive
  // window pass without any error: `undefined / 2` is NaN, the finer curve came
  // back empty, and the comparison quietly kept the coarse one.
  const options = {}
  for (const key of ['windowSec', 'stepSec', 'tolerance', 'maxSeconds', 'phase']) {
    if (input[key] !== undefined) options[key] = input[key]
  }

  const analysis = await analyzeTrack({ path: audioPath }, options)

  // ---- chart check (verification only) ----------------------------------
  let chartCheck = null
  if (typeof input.chart === 'string' && input.chart.trim() !== '') {
    const chartPath = resolveInputPath(input.chart, baseDir)
    try {
      const chart = readChart(chartPath)
      // Compare against the measured STARTING tempo, not a whole-file summary.
      // A chart states where the song begins; mainBpm is the median of the whole
      // curve. On a track that climbs from 101 to 300 those differ, and using the
      // median declared a correct 101.56 reading "unrelated" to a chart that
      // opens at 101. referenceBpmFor() lives in chart.js so the tool and
      // tools/smoke.mjs cannot drift into disagreeing answers.
      const reference = referenceBpmFor(analysis)
      const suggested = reference !== null && reference !== undefined ? reference.bpm : null
      const relation = chart.bpm === null || suggested === null || suggested === undefined
        ? null
        : describeRelation(suggested, chart.bpm)
      // The comparison lives in chart.js so this tool and tools/smoke.mjs cannot
      // drift into disagreeing answers.
      chartCheck = compareWithChart(analysis, chart, relation)
    } catch (error) {
      chartCheck = { path: chartPath, error: String(error && error.message !== undefined ? error.message : error) }
    }
  }

  // ---- HTML report ------------------------------------------------------
  let reportPath = null
  let reportError = null
  let reportBytes = null
  try {
    const defaultName = path.basename(analysis.file.name, path.extname(analysis.file.name)) + '-bpm.html'
    const target = typeof input.out === 'string' && input.out.trim() !== ''
      ? resolveInputPath(input.out, baseDir)
      : path.resolve(baseDir, defaultName)
    const html = renderReport(analysis, { generatedAt: new Date().toISOString(), chartCheck })
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, html, 'utf8')
    reportPath = target
    reportBytes = Buffer.byteLength(html, 'utf8')
  } catch (error) {
    // A read-only session directory must not cost the caller the measurement
    // itself: the numbers are the deliverable, the file is the convenience.
    reportError = String(error && error.message !== undefined ? error.message : error)
  }

  return { analysis, chartCheck, reportPath, reportBytes, reportError }
}

/** Register the tool. */
export function apply(ctx, config) {
  const defaults = normalizeConfig(config)
  const tools = ctx.tools
  if (tools === undefined || typeof tools.register !== 'function') {
    console.error('dsh-bpm: the tools service is unavailable; bpm_analyze was not registered')
    return
  }

  ctx.effect(() => tools.register({
    name: 'bpm_analyze',
    description:
      'Measure the tempo of one local audio file and write a standalone HTML report next to it. '
      + 'Run this BEFORE drawing a chart: the answer you actually need is the BPM and the first-beat offset to type '
      + 'into the chart file, which this tool returns as a ready-to-use block. Decodes the audio, computes a '
      + 'spectral-flux onset envelope, autocorrelation with parabolic peak refinement, a sliding-window tempo curve, '
      + 'and segment classification. Reports whether the tempo is constant, a harmonic (3:2 / 2:1) variant of one '
      + 'tempo, or genuinely changes, with the segments and their boundaries. Supports ' + SUPPORTED_LABEL + '. '
      + 'Always reports '
      + 'BOTH octave readings, because a pulse and its double score almost identically and the math cannot choose. '
      + 'An optional ADOFAI chart may be supplied to cross-check phase AFTER the fact; it never enters the measurement, '
      + 'and it is not needed to start a chart. For a track faster than roughly 600 BPM use bpm_analyze_highbpm '
      + 'instead: there a beat is shorter than this tool analysis frame, so its pulse cannot be resolved.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Audio file path, absolute or relative to the session working directory. ' + SUPPORTED_LABEL + ' only.',
        },
        out: {
          type: 'string',
          description: 'HTML report path, absolute or relative to the session working directory. '
            + 'Defaults to `<track name>-bpm.html` in the session working directory.',
        },
        chart: {
          type: 'string',
          description: 'Optional chart used ONLY to cross-check the measured phase against the chart offset. '
            + 'Accepts an ADOFAI `.adofai` level or a Phigros `.json` chart — the format is detected from the '
            + 'content, not the extension. Its BPM never reaches the measurement.',
        },
        windowSec: {
          type: 'number',
          description: 'Sliding window length for the tempo curve, seconds. Default ' + defaults.windowSec + '.',
        },
        stepSec: {
          type: 'number',
          description: 'Sliding window step, seconds. Default ' + defaults.stepSec + '. Smaller steps locate a boundary '
            + 'more precisely at proportionally more compute.',
        },
        tolerance: {
          type: 'number',
          description: 'Relative tolerance that decides `same tempo`. Default ' + defaults.tolerance + '.',
        },
        maxSeconds: {
          type: 'number',
          description: 'Analysis ceiling in seconds; longer files are truncated and the truncation is reported. Default '
            + defaults.maxSeconds + '.',
        },
        phase: {
          type: 'boolean',
          description: 'Measure phase, grid alignment and hit quality. Default true; disable to save two extra passes.',
        },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        required: ['ok', 'file', 'audio', 'tempo', 'report'],
        properties: {
          ok: { type: 'boolean' },
          file: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'integer' },
              format: { type: 'string' },
            },
          },
          audio: {
            type: 'object',
            properties: {
              sampleRate: { type: 'integer' },
              channels: { type: 'integer' },
              durationSec: { type: 'number' },
              analyzedSec: { type: 'number' },
              truncated: { type: 'boolean' },
              hop: { type: 'integer' },
              frames: { type: 'integer' },
            },
          },
          tempo: {
            type: 'object',
            properties: {
              verdict: { type: 'string' },
              mainBpm: { type: 'number' },
              medianFoldedBpm: { type: 'number' },
              octaveJitter: { type: 'number' },
              windows: { type: 'integer' },
              droppedFragments: { type: 'integer' },
              note: { type: 'string' },
              readings: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    bpm: { type: 'number' },
                    note: { type: 'string' },
                  },
                },
              },
              segments: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string' },
                    startSec: { type: 'number' },
                    endSec: { type: 'number' },
                    durationSec: { type: 'number' },
                    bpm: { type: 'number' },
                    equivalentBpm: { type: 'number' },
                  },
                },
              },
            },
          },
          candidates: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                bpm: { type: 'number' },
                foldedBpm: { type: 'number' },
                score: { type: 'number' },
              },
            },
          },
          phase: { type: 'object' },
          chartReady: {
            type: 'object',
            properties: {
              mode: { type: 'string' },
              bpm: { type: 'number' },
              doubledBpm: { type: 'number' },
              offsetMs: { type: 'integer' },
              note: { type: 'string' },
              suggestion: { type: 'object' },
              suggestionDoubled: { type: 'object' },
              segments: { type: 'array', items: { type: 'object' } },
              doubleTimeHint: {
                type: 'object',
                properties: {
                  bpm: { type: 'number' },
                  candidateBpm: { type: 'number' },
                  candidateScore: { type: 'number' },
                  mainCandidateScore: { type: 'number' },
                  range: { type: 'array', items: { type: 'number' } },
                  alreadyRecommended: { type: 'boolean' },
                  note: { type: 'string' },
                },
              },
              kickGuard: {
                type: 'object',
                properties: {
                  relation: { type: 'string' },
                  fromBpm: { type: 'number' },
                  partnerBpm: { type: 'number' },
                  partnerRelation: { type: 'string' },
                  fromKick: { type: 'object' },
                  partnerKick: { type: 'object' },
                  switched: { type: 'boolean' },
                },
              },
            },
          },
          confidence: {
            type: 'object',
            properties: {
              level: { type: 'string' },
              score: { type: 'integer' },
              reasons: { type: 'array', items: { type: 'string' } },
            },
          },
          chartCheck: { type: 'object' },
          timings: {
            type: 'object',
            properties: {
              decodeMs: { type: 'integer' },
              analyzeMs: { type: 'integer' },
              curveMs: { type: 'integer' },
              totalMs: { type: 'integer' },
            },
          },
          report: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
          reportError: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: buildReportText(
          value,
          value.report !== undefined && value.report !== null && typeof value.report.path === 'string'
            ? value.report.path
            : null,
          value.chartCheck !== undefined ? value.chartCheck : null,
          typeof value.reportError === 'string' ? value.reportError : null,
        ),
      }],
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const sessionPath = exec !== undefined && exec !== null && exec.agent !== undefined && exec.agent !== null
        && exec.agent.session !== undefined && exec.agent.session !== null
        && exec.agent.session.header !== undefined && exec.agent.session.header !== null
        ? exec.agent.session.header.cwd
        : undefined

      const { analysis, chartCheck, reportPath, reportBytes, reportError } = await runAnalysis(input, { cwd: sessionPath })

      // The series (curve points and waveform samples) exists only for the HTML
      // page; sending it through the tool result would spend tokens on data the
      // model cannot use.
      return buildToolResult(analysis, chartCheck, { path: reportPath, bytes: reportBytes, error: reportError })
    },
  }), 'dsh-bpm: bpm_analyze tool')

  ctx.effect(() => tools.register({
    name: 'bpm_analyze_highbpm',
    description:
      'Measure the tempo of one HIGH-BPM audio file (roughly 600–4500 BPM, where the main tool cannot resolve '
      + 'the pulse because a beat is shorter than its analysis frame). Uses a much finer envelope (0.73 ms hop) '
      + 'and modulation-spectrum estimation instead of autocorrelation. Returns a RANKED CANDIDATE TABLE rather '
      + 'than one answer: the audio pulse and the BPM written in a chart can differ by an integer factor '
      + '(x2, x3/2, /2) and nothing in the audio decides which one the chart author meant — pick the layer that '
      + 'matches your chart, or supply a chart to the regular tool to cross-check. Also reports continuous '
      + 'steady stretches as tempo.sections: a steady track comes back with one section (or none, when no layer '
      + 'dominates), a compound track with several, and each section carries its own offset and candidate layers. '
      + 'It does not judge whether a section is internally ramping. Writes a standalone HTML report (default '
      + '`<track name>-highbpm.html`) showing the steady sections, the candidate layers, and — when a leading '
      + 'unsteady stretch is found — its coarse BPM range.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Audio file path, absolute or relative to the session working directory. ' + SUPPORTED_LABEL + ' only.',
        },
        out: {
          type: 'string',
          description: 'HTML report path, absolute or relative to the session working directory. '
            + 'Defaults to `<track name>-highbpm.html` in the session working directory.',
        },
        windowSec: {
          type: 'number',
          description: 'Modulation-spectrum window, seconds. Default 8. Shorter windows follow fast changes but '
            + 'resolve low tempos worse; at 8 s a 600 BPM pulse gets about eight cycles.',
        },
        minBpm: { type: 'number', description: 'Lower bound of the candidate search. Default 600.' },
        maxBpm: { type: 'number', description: 'Upper bound of the candidate search. Default 4500.' },
        maxSeconds: { type: 'number', description: 'Analysis ceiling in seconds. Default 1200.' },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        required: ['ok', 'file', 'audio', 'tempo'],
        properties: {
          ok: { type: 'boolean' },
          file: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'integer' },
              format: { type: 'string' },
            },
          },
          audio: {
            type: 'object',
            properties: {
              sampleRate: { type: 'integer' },
              channels: { type: 'integer' },
              durationSec: { type: 'number' },
              truncated: { type: 'boolean' },
            },
          },
          engine: {
            type: 'object',
            properties: {
              kind: { type: 'string' },
              envelopeHopMs: { type: 'number' },
              frameMs: { type: 'number' },
              bandHz: { type: 'array', items: { type: 'number' } },
              windowSec: { type: 'number' },
              peakCount: { type: 'integer' },
              peakDensityPerSec: { type: 'number' },
            },
          },
          tempo: {
            type: 'object',
            properties: {
              verdict: { type: 'string' },
              bpm: { type: 'number' },
              offsetMs: { type: 'number' },
              sections: { type: 'array', items: { type: 'object' } },
              sectionCoverage: { type: 'number' },
              leadInRange: {
                type: 'object',
                properties: {
                  bpmLow: { type: 'number' },
                  bpmHigh: { type: 'number' },
                  observedFromSec: { type: 'number' },
                  evidenceCount: { type: 'integer' },
                  fromSec: { type: 'number' },
                  toSec: { type: 'number' },
                  trend: {
                    type: 'object',
                    properties: {
                      earlyMedian: { type: 'number' },
                      lateMedian: { type: 'number' },
                    },
                  },
                },
              },
              candidates: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    bpm: { type: 'number' },
                    relationToPeak: { type: 'string' },
                    peakBpm: { type: 'number' },
                    modulationWeight: { type: 'number' },
                    phaseConcentration: { type: 'number' },
                    offsetMs: { type: 'number' },
                  },
                },
              },
              note: { type: 'string' },
            },
          },
          chartReady: {
            type: 'object',
            properties: {
              mode: { type: 'string' },
              bpm: { type: 'number' },
              offsetMs: { type: 'number' },
              doubledBpm: { type: 'number' },
              halvedBpm: { type: 'number' },
              note: { type: 'string' },
            },
          },
          timings: {
            type: 'object',
            properties: {
              decodeMs: { type: 'integer' },
              totalMs: { type: 'integer' },
            },
          },
          report: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              bytes: { type: 'integer' },
            },
          },
          reportError: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: buildHighBpmText(value) }],
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const sessionPath = exec !== undefined && exec !== null && exec.agent !== undefined && exec.agent !== null
        && exec.agent.session !== undefined && exec.agent.session !== null
        && exec.agent.session.header !== undefined && exec.agent.session.header !== null
        ? exec.agent.session.header.cwd
        : undefined

      const inputPath = resolveInputPath(input.path, sessionPath)
      const result = await analyzeHighBpm(inputPath, {
        windowSec: typeof input.windowSec === 'number' ? input.windowSec : undefined,
        minBpm: typeof input.minBpm === 'number' ? input.minBpm : undefined,
        maxBpm: typeof input.maxBpm === 'number' ? input.maxBpm : undefined,
        maxSeconds: typeof input.maxSeconds === 'number' ? input.maxSeconds : undefined,
      })

      // HTML 报告与常规引擎同一套约定：默认写在会话目录、out 可指定路径；
      // 写失败不能丢掉测量结果，错误写进 reportError。
      let reportPath = null
      let reportBytes = null
      let reportError = null
      try {
        const baseDir = typeof sessionPath === 'string' && sessionPath !== '' ? sessionPath : process.cwd()
        const defaultName = path.basename(result.file.name, path.extname(result.file.name)) + '-highbpm.html'
        const target = typeof input.out === 'string' && input.out.trim() !== ''
          ? resolveInputPath(input.out, baseDir)
          : path.resolve(baseDir, defaultName)
        const html = renderHighBpmReport(result, { generatedAt: new Date().toISOString() })
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, html, 'utf8')
        reportPath = target
        reportBytes = Buffer.byteLength(html, 'utf8')
      } catch (error) {
        reportError = String(error && error.message !== undefined ? error.message : error)
      }

      // 曲线只对绘图有用，模型读它没有意义，省掉这些 token
      const { series, ...rest } = result
      return {
        ...rest,
        report: reportPath === null ? {} : { path: reportPath, bytes: reportBytes },
        ...(reportError !== null ? { reportError } : {}),
      }
    },
  }), 'dsh-bpm: bpm_analyze_highbpm tool')

  ctx.effect(() => tools.register({
    name: 'bpm_probe',
    description:
      'Decide which tempo tool fits one audio file, in a few seconds, without producing a chart value. '
      + 'Runs a 180–4000 Hz mid-band modulation spectrum over the whole track and reads the strongest peak: '
      + 'below 800 BPM it advises bpm_analyze, at or above it advises bpm_analyze_highbpm. Use this FIRST when '
      + 'you do not already know whether a track is a high-BPM track — a filename like Hello (BPM) 2024 is a '
      + 'hint, but many high-BPM tracks carry no hint at all and the regular tool will still return a confident '
      + 'wrong answer. Returns only a recommendation and its basis: no BPM, no offset, no report. The mid-band '
      + 'peak is often an integer multiple of the real tempo, so it must not be read as a BPM.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Audio file path, absolute or relative to the session working directory. ' + SUPPORTED_LABEL + ' only.',
        },
        maxSeconds: {
          type: 'number',
          description: 'Analysis ceiling in seconds. Default 1200. Truncation is reported and makes the advice '
            + 'less reliable, so only lower this for a file you know is short.',
        },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        required: ['ok', 'file', 'audio', 'probe', 'advice'],
        properties: {
          ok: { type: 'boolean' },
          file: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              path: { type: 'string' },
              bytes: { type: 'integer' },
              format: { type: 'string' },
            },
          },
          audio: {
            type: 'object',
            properties: {
              sampleRate: { type: 'integer' },
              channels: { type: 'integer' },
              durationSec: { type: 'number' },
              truncated: { type: 'boolean' },
            },
          },
          probe: {
            type: 'object',
            properties: {
              signal: { type: 'string' },
              envelopeHopMs: { type: 'number' },
              midTopBpm: { type: 'number' },
              midCandidates: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    bpm: { type: 'number' },
                    weight: { type: 'number' },
                  },
                },
              },
              thresholdBpm: { type: 'number' },
              borderlineRange: { type: 'array', items: { type: 'number' } },
              analysedMs: { type: 'integer' },
            },
          },
          advice: {
            type: 'object',
            properties: {
              tool: { type: 'string' },
              confidence: { type: 'string' },
              reason: { type: 'string' },
              caveat: { type: 'string' },
            },
          },
          timings: {
            type: 'object',
            properties: {
              totalMs: { type: 'integer' },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: buildProbeText(value) }],
    },
    async execute(args, exec) {
      const input = args !== null && typeof args === 'object' ? args : {}
      const sessionPath = exec !== undefined && exec !== null && exec.agent !== undefined && exec.agent !== null
        && exec.agent.session !== undefined && exec.agent.session !== null
        && exec.agent.session.header !== undefined && exec.agent.session.header !== null
        ? exec.agent.session.header.cwd
        : undefined

      const inputPath = resolveInputPath(input.path, sessionPath)
      return probeTempo(inputPath, {
        maxSeconds: typeof input.maxSeconds === 'number' ? input.maxSeconds : undefined,
      })
    },
  }), 'dsh-bpm: bpm_probe tool')

  console.log('dsh-bpm: bpm_analyze registered (supported: ' + SUPPORTED_LABEL + ')')
  console.log('dsh-bpm: bpm_analyze_highbpm registered')
  console.log('dsh-bpm: bpm_probe registered')
}
