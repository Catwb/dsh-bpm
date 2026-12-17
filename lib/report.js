/**
 * Standalone HTML report for one analysed track.
 *
 * Self-contained by design: no external stylesheet, script, font, or image, so
 * the file a user is handed still works after it leaves this machine. The whole
 * result travels inside a JSON payload block and the drawing happens in-page.
 *
 * Two things the page must never do:
 *   - present one octave reading as the answer (DESIGN.md §4.3: 1.000 vs 0.992
 *     means the math genuinely cannot choose)
 *   - present the sliding-window readings as the tempo curve, when a window
 *     straddling a boundary always reads a blend (DESIGN.md §4.8, trap 1).
 *     The step line is the finding; the raw readings are faint context.
 */

/** Escape one value for HTML text and attribute contexts. */
function esc(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[character]))
}

/** Seconds as m:ss, avoiding 0:60 rollover. */
function clock(seconds) {
  const total = Number(seconds)
  if (!Number.isFinite(total) || total < 0) return '—'
  const rounded = Math.round(total)
  const minutes = Math.floor(rounded / 60)
  const rest = rounded - minutes * 60
  return minutes + ':' + String(rest).padStart(2, '0')
}

/** Human byte size. */
function bytes(value) {
  if (!Number.isFinite(value) || value <= 0) return '—'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = value
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return (unit === 0 ? String(Math.round(size)) : size.toFixed(1)) + ' ' + units[unit]
}

/** Format an integer with thousands separators. */
function intFmt(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return Math.round(n).toLocaleString('en-US')
}

/** Format a number with fixed decimals, or em-dash when absent. */
function fixed(value, digits) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  return n.toFixed(digits)
}

/** Signed millisecond string, e.g. `+337 ms`, `-13 ms`, `0 ms`. */
function signedMs(value) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  return (n > 0 ? '+' : '') + n + ' ms'
}

/** Format an ISO-8601 timestamp into a concise UTC display string. */
function formatUtc(iso) {
  const text = String(iso || '')
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})/.exec(text)
  if (match !== null) return match[1] + ' ' + match[2] + ' UTC'
  return text || '—'
}

/** Badge text and tone for one verdict. */
function verdictBadge(verdict) {
  switch (verdict) {
    case 'constant': return { text: '匀速', tone: 'ok' }
    case 'harmonic-variant': return { text: '同速（有拍感变体）', tone: 'warn' }
    case 'changes': return { text: '检测到变速', tone: 'danger' }
    case 'continuous-change': return { text: '持续渐变', tone: 'warn' }
    case 'mixed': return { text: '复合曲', tone: 'warn' }
    default: return { text: '存疑', tone: 'muted' }
  }
}

/** Formal summary sentence for one verdict. */
function verdictSummary(tempo) {
  if (tempo.downgraded) {
    return tempo.note || '未检测到满足最短持续时间阈值的有效速度段，无法判定为匀速。'
  }
  switch (tempo.verdict) {
    case 'constant':
      return '整曲保持单一稳定速度，未检测到有效变速分段。'
    case 'harmonic-variant':
      return '主速度保持稳定，局部段落存在持续的 3:2 或 2:1 拍感分组变化；此类变化属于拍感变体，而非真实变速。'
    case 'changes':
      return '检测到至少一个持续处于不同速度的有效分段，曲目存在真实变速。'
    case 'continuous-change': {
      const drift = tempo.drift
      if (drift === null || drift === undefined) {
        return '速度曲线呈持续单调漂移，属于连续渐变而非阶跃变速；不存在可填入谱面的单一 BPM。'
      }
      const direction = drift.direction === 'ritardando' ? '减速' : '加速'
      const rate = drift.changePerMin === null || drift.changePerMin === undefined
        ? ''
        : '，平均每分钟变化 ' + (drift.changePerMin >= 0 ? '+' : '') + drift.changePerMin + ' BPM'
      return '整曲速度持续' + direction + '，在约 ' + drift.spanSec + ' 秒内单调漂移' + rate
        + '，并非分段阶跃。该类曲目不存在可填入谱面的单一 BPM，需要按时间点逐步设速，'
        + '或离散为足够密的变速段来逼近。'
    }
    default:
      return tempo.note || '音频周期信号不足，当前结果存疑，不作确定性速度判定。'
  }
}

/** Chinese label and tone for one segment class. */
function segmentMeta(label) {
  switch (label) {
    case 'main': return { text: '同速', tone: 'ok' }
    case 'triplet': return { text: '三连音拍感', tone: 'warn' }
    case 'octave': return { text: '倍频读法', tone: 'warn' }
    case 'other': return { text: '变速', tone: 'danger' }
    default: return { text: String(label), tone: 'muted' }
  }
}

/** Chinese label and tone class for confidence level. */
function confidenceMeta(level) {
  if (level === 'high') return { text: '高', tone: 'high' }
  if (level === 'medium') return { text: '中', tone: 'medium' }
  return { text: '低', tone: 'low' }
}

/** One KPI card with optional primary accent styling. */
function kpiCard(key, value, detail, primary = false) {
  return '<div class="kpi' + (primary ? ' kpi-primary' : '') + '">'
    + '<div class="k">' + esc(key) + '</div>'
    + '<div class="v">' + esc(value) + '</div>'
    + (detail !== null && detail !== undefined && detail !== ''
      ? '<div class="d">' + esc(detail) + '</div>'
      : '')
    + '</div>'
}

/** Sample table for a ramp: one row per point, for placing speed events. */
function readingsTable(rows, caption) {
  if (!Array.isArray(rows) || rows.length < 3) return ''
  const body = rows.map((row) =>
    '<tr><td class="num" style="text-align:left">' + esc(clock(row.atSec)) + '</td>'
    + '<td class="num"><strong>' + esc(row.bpm) + '</strong></td></tr>').join('')
  return '<div class="card-subhead"><span>' + esc(caption) + '</span>'
    + '<span class="muted">按拟合结果求值，非逐点实测</span></div>'
    + '<div class="table-wrap"><table class="tbl"><thead><tr>'
    + '<th>时刻</th><th class="num">BPM</th>'
    + '</tr></thead><tbody>' + body + '</tbody></table></div>'
}

/** The rounded suggestion, falling back to the measured value. */
function suggestionValue(suggestion, measured) {
  if (suggestion !== null && suggestion !== undefined && typeof suggestion.value === 'number') return suggestion.value
  return measured === null || measured === undefined ? '—' : measured
}

/** 常用倍频提示：仅当 analyze.js 判定存在强倍频峰时输出。 */
function doubleHintBlock(hint) {
  if (hint === null || hint === undefined) return ''
  const text = typeof hint.note === 'string' ? hint.note.replace(/^常用倍频：/, '') : ''
  if (text === '') return ''
  return '<div class="notes"><ul><li><strong>常用倍频提示</strong>：' + esc(text) + '</li></ul></div>'
}

/** 底鼓周期守卫改推拍层时，说明改推的原因（只有 switched === true 才显示）。 */
function kickGuardBlock(guard) {
  if (guard === null || guard === undefined || guard.switched !== true) return ''
  return '<div class="notes"><ul><li><strong>拍层校正（低频底鼓周期）</strong>：'
    + esc(guard.fromBpm) + ' BPM（' + esc(guard.relation) + '）的对齐比只略高，但低频底鼓的 1 拍自相关在 '
    + esc(guard.partnerBpm) + ' BPM 上为 ' + esc(guard.partnerKick && guard.partnerKick.ac1)
    + '（' + esc(guard.fromBpm) + ' 为 ' + esc(guard.fromKick && guard.fromKick.ac1) + '），1/2/4 拍均值 '
    + esc(guard.partnerKick && guard.partnerKick.mean) + ' vs ' + esc(guard.fromKick && guard.fromKick.mean)
    + '；改推 ' + esc(guard.partnerBpm) + ' BPM。</li></ul></div>'
}

/** Render one frequency band alignment bar card. */
function bandCard(label, score, maxScore, dominant) {
  const numeric = typeof score === 'number' && Number.isFinite(score) ? score : null
  const pct = numeric !== null && maxScore > 0 ? Math.max(0, Math.min(100, (numeric / maxScore) * 100)) : 0
  return '<div class="band-card' + (dominant ? ' is-dominant' : '') + '">'
    + '<div class="band-head">'
    + '<span>' + esc(label) + (dominant ? ' <span class="rec-tag">主导载体</span>' : '') + '</span>'
    + '<span class="band-score">' + esc(numeric === null ? '—' : numeric.toFixed(2)) + '</span>'
    + '</div>'
    + '<div class="bar-track"><div class="bar-fill" style="width: ' + pct.toFixed(1) + '%"></div></div>'
    + '</div>'
}

/**
 * Render the report.
 *
 * @param {object} result - the value returned by `analyzeTrack()`.
 * @param {{generatedAt?: string, chartCheck?: object|null}} meta
 * @returns {string} a complete HTML document.
 */
export function renderReport(result, meta = {}) {
  const generatedAt = meta.generatedAt || new Date().toISOString()
  const badge = verdictBadge(result.tempo.verdict)
  const segments = Array.isArray(result.tempo.segments) ? result.tempo.segments : []
  const phase = result.phase
  const confidence = result.confidence
  const chartReady = result.chartReady
  const chartCheck = meta.chartCheck !== undefined && meta.chartCheck !== null ? meta.chartCheck : null

  // ---- Hero: the one answer this report exists to give ----
  // Everything else on the page supports this line, so it goes first and it goes
  // large. Which number that is depends on what the track turned out to be: a
  // steady song has a BPM, a ramp has a rate, a compound song has sections, and
  // an unmeasurable one has a refusal.
  let heroValue = '—'
  let heroUnit = ''
  let heroDetail = null
  let heroTone = 'accent'
  if (result.resolution !== null && result.resolution !== undefined) {
    heroValue = '不可判定'
    heroUnit = ''
    heroDetail = '击打密度超出可靠测量范围'
    heroTone = 'danger'
  } else if (chartReady !== null && chartReady !== undefined && chartReady.mode === 'single-tempo') {
    heroValue = String(suggestionValue(chartReady.suggestion, chartReady.bpm))
    heroUnit = 'BPM'
    heroDetail = chartReady.offsetMs !== null && chartReady.offsetMs !== undefined
      ? 'offset ' + chartReady.offsetMs + ' ms'
      : null
  } else if (chartReady !== null && chartReady !== undefined && chartReady.mode === 'continuous-tempo') {
    const drift = chartReady.drift
    if (drift !== null && drift !== undefined && drift.changePerMin !== null && drift.changePerMin !== undefined) {
      heroValue = (drift.changePerMin >= 0 ? '+' : '') + drift.changePerMin
      heroUnit = 'BPM/分'
      heroDetail = drift.direction === 'ritardando' ? '整曲持续减速' : '整曲持续加速'
    } else {
      heroValue = '渐变'
      heroUnit = ''
    }
  } else if (chartReady !== null && chartReady !== undefined && chartReady.mode === 'mixed-tempo') {
    if (typeof chartReady.bpm === 'number' && chartReady.bpm > 0) {
      // 稳态段占优：主稳态的 BPM 与 offset 直接可用，和单速曲一样放在最前面。
      heroValue = String(suggestionValue(chartReady.suggestion, chartReady.bpm))
      heroUnit = 'BPM'
      heroDetail = '主稳态 · offset '
        + (chartReady.offsetMs === null || chartReady.offsetMs === undefined ? '—' : chartReady.offsetMs + ' ms')
    } else {
      const count = Array.isArray(chartReady.sections) ? chartReady.sections.length : 0
      heroValue = String(count)
      heroUnit = '个结构段'
      heroDetail = '恒速段与变速段分别给出'
    }
  } else if (chartReady !== null && chartReady !== undefined && chartReady.mode === 'multi-tempo') {
    const count = Array.isArray(chartReady.segments) ? chartReady.segments.length : 0
    heroValue = count > 0 ? String(count) : '—'
    heroUnit = count > 0 ? '个变速段' : ''
  }

  // Supporting chips sit beside the headline instead of occupying their own rows.
  const heroChips = []
  heroChips.push({ text: badge.text, tone: badge.tone })
  if (confidence !== undefined && confidence !== null) {
    const cm = confidenceMeta(confidence.level)
    heroChips.push({ text: '置信度 ' + cm.text, tone: cm.tone })
  }
  const heroHit = phase !== null && phase !== undefined && phase.hitQuality !== undefined
    ? phase.hitQuality.allBands
    : null
  if (heroHit !== null && heroHit !== undefined && heroHit.p85Ms !== null && heroHit.p85Ms !== undefined) {
    heroChips.push({ text: 'p85 ' + heroHit.p85Ms + ' ms', tone: 'muted' })
  }

  // ---- Confidence banner ----
  let confidenceLine = ''
  if (confidence !== undefined && confidence !== null) {
    const cm = confidenceMeta(confidence.level)
    const reasons = Array.isArray(confidence.reasons) && confidence.reasons.length > 0
      ? '<ul class="conf-reasons">'
        + confidence.reasons.map((reason) => '<li>' + esc(reason) + '</li>').join('')
        + '</ul>'
      : ''
    // Collapsed by default: the reasons are what you read when you doubt the
    // number, not what you need in order to use it.
    confidenceLine = '<details class="conf-details conf-' + esc(cm.tone) + '">'
      + '<summary>为什么是这个结论<span class="conf-level conf-' + esc(cm.tone) + '">'
      + esc(cm.text) + '</span></summary>'
      + (reasons !== '' ? reasons : '<p class="conf-empty">未记录判定依据</p>')
      + '</details>'
  }

  // ---- Truncation warning ----
  const truncationNote = result.audio.truncated
    ? '<div class="warn-banner"><strong>分析时长截断提示：</strong>本次仅分析前 '
      + esc(clock(result.audio.analyzedSec)) + '（音频全长 ' + esc(clock(result.audio.durationSec))
      + '），超出上限的部分未参与测速与相位计算。</div>'
    : ''

  // ---- Assemble visible sections so numbering and TOC always stay in sync ----
  const sections = []

  // Section: Chart-ready parameters
  if (chartReady !== null && chartReady !== undefined) {
    if (chartReady.mode === 'single-tempo') {
      const folded = chartReady.suggestion
      const options = Array.isArray(chartReady.tempoOptions) ? chartReady.tempoOptions : []
      const recommendedOption = options.find((opt) =>
        typeof chartReady.bpm === 'number' && typeof opt.bpm === 'number' && Math.abs(opt.bpm - chartReady.bpm) < 0.01)
      let bpmDetail = '网格对齐表现最优'
      if (folded !== null && folded !== undefined && folded.delta !== 0) {
        bpmDetail = '实测 ' + chartReady.bpm + '（取整差 ' + (folded.delta > 0 ? '+' : '') + folded.delta + '）'
      } else if (recommendedOption !== undefined) {
        const rel = recommendedOption.relation === 'main' ? '主读数' : recommendedOption.relation + ' 拍感层'
        bpmDetail = rel + ' · 网格对齐表现最优'
      }

      const optionRows = options.map((option) => {
        const isRecommended = typeof chartReady.bpm === 'number' && typeof option.bpm === 'number'
          && Math.abs(option.bpm - chartReady.bpm) < 0.01
        return '<tr' + (isRecommended ? ' class="is-recommended"' : '') + '>'
          + '<td class="num">' + esc(option.bpm) + (isRecommended ? '<span class="rec-tag">推荐</span>' : '') + '</td>'
          + '<td>' + esc(option.relation === 'main' ? '主读数' : option.relation) + '</td>'
          + '<td class="num">' + esc(option.tileSec === null || option.tileSec === undefined ? '—' : fixed(option.tileSec, 3) + ' s') + '</td>'
          + '<td class="num">' + esc(option.offsetMs === null || option.offsetMs === undefined ? '—' : option.offsetMs + ' ms') + '</td>'
          + '<td class="num">' + esc(signedMs(option.onsetDeviationMs)) + '</td>'
          + '<td class="num">' + esc(fixed(option.score, 3)) + '</td>'
          + '<td class="num">' + esc(fixed(option.alignmentRatio, 2)) + '</td>'
          + '<td class="num">' + esc(option.p85Ms === null || option.p85Ms === undefined ? '—' : option.p85Ms + ' ms') + '</td>'
          + '</tr>'
      }).join('')

      const readyBody = '<div class="kpi-grid">'
        + kpiCard('推荐 BPM', folded === null || folded === undefined ? (chartReady.bpm ?? '—') : folded.value, bpmDetail, true)
        + kpiCard(
          '推荐偏移（offset）',
          chartReady.offsetMs === null || chartReady.offsetMs === undefined ? '—' : chartReady.offsetMs + ' ms',
          '首拍在音频时间轴中的起始位置',
        )
        + kpiCard(
          '首个显著起音',
          chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined ? '—' : chartReady.firstSoundMs + ' ms',
          '音频波形首个显著峰值位置',
        )
        + '</div>'
        + (options.length > 0
          ? '<div class="card-subhead"><span>多拍感层对照表</span><span class="muted">单格时长 = 60 / BPM 秒</span></div>'
            + '<div class="table-wrap"><table class="tbl"><thead><tr>'
            + '<th class="num">候选 BPM</th><th>倍比关系</th><th class="num">单格时长</th>'
            + '<th class="num">对应 offset</th><th class="num">首个音偏差</th>'
            + '<th class="num">自相关强度</th><th class="num">网格对齐比</th><th class="num">命中偏差 p85</th>'
            + '</tr></thead><tbody>' + optionRows + '</tbody></table></div>'
          : '')
        + '<div class="notes"><ul>'
        + '<li><strong>同脉冲多网格原则</strong>：上表各行对应同一底层节奏脉冲，区别仅在于时间网格的划分粒度。'
        + '<strong>每行的 <code>offset</code> 均基于该行网格独立测算</strong>，切换 BPM 时须同步采用对应行的 <code>offset</code>。</li>'
        + '<li><strong>指标判读</strong>：自相关强度反映该拍感层在音频中的周期显著性；网格对齐比与偏差 <code>p85</code> 衡量拍点锁定精度。'
        + '若两项指标同时偏低，说明音频节奏不支持该网格划分。</li>'
        + '<li><strong>offset 与起音的区别</strong>：<code>offset</code> 为逻辑网格起点，可能位于前奏静音区；'
        + '「首个显著起音」表示音频首次发声的位置。「首个音偏差」越接近 <code>0 ms</code>，说明拍点越贴合音乐起点。</li>'
        + '</ul></div>'
        + doubleHintBlock(chartReady.doubleTimeHint)
        + kickGuardBlock(chartReady.kickGuard)

      sections.push({
        id: 'sec-chart-ready',
        title: '制谱核心参数',
        sub: '可直接用于谱面初始化的推荐参数与多拍感层对照',
        body: readyBody,
      })
    } else if (chartReady.mode === 'continuous-tempo') {
      // The absolute BPM scale is deliberately withheld. Autocorrelation cannot
      // separate a pulse from its double: the same rhythm reads as 79 or as 158,
      // and both describe the audio equally well. The curve therefore has a
      // reliable SHAPE and an arbitrary SCALE, and printing "78.75 → 324.3" as
      // though it were a measurement invites someone to type it into a chart and
      // get a tempo the song never plays. Direction, rate and duration are the
      // facts; the scale is not one of them.
      const drift = chartReady.drift
      const hasDrift = drift !== null && drift !== undefined
      const rate = hasDrift && drift.changePerMin !== null && drift.changePerMin !== undefined
        ? (drift.changePerMin >= 0 ? '+' : '') + drift.changePerMin + ' BPM/分'
        : '—'
      const direction = hasDrift ? (drift.direction === 'ritardando' ? '持续减速' : '持续加速') : '—'
      const span = hasDrift && drift.spanSec !== undefined ? drift.spanSec + ' s' : '—'
      const tailCard = hasDrift && drift.endBpmAtTail !== null && drift.endBpmAtTail !== undefined
        ? kpiCard(
          '曲尾外推',
          drift.endBpmAtTail + ' BPM',
          '按拟合趋势外推至 ' + clock(drift.tailSec) + '；末段实测为 ' + drift.endBpm
            + ' BPM（' + clock(drift.endMeasuredAtSec) + '），该区间可能已无有效击打',
        )
        : ''
      const readyBody = '<div class="kpi-grid">'
        + kpiCard('变化趋势', direction, '整条速度曲线的漂移方向', true)
        + kpiCard('变化速率', rate, '线性拟合斜率，表示每分钟的速度变化量')
        + kpiCard('持续时长', span, '速度持续变化的有效区间长度')
        + (tailCard !== '' ? tailCard : kpiCard(
          '首个显著起音',
          chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined ? '—' : chartReady.firstSoundMs + ' ms',
          '音频波形首个显著峰值位置',
        ))
        + '</div>'
        + readingsTable(hasDrift ? drift.readings : null, '沿趋势线的分点取值')
        + '<div class="notes"><p>'
        + esc(chartReady.note || '整曲速度持续变化，不存在可填入谱面的单一 BPM。')
        + '</p><p>'
        + '<strong>关于绝对速度</strong>：曲线的绝对刻度取决于拍感层选取。同一条节奏脉冲'
        + '既可读作 79 BPM，也可读作 158 BPM，两者在听感与节奏结构上无从区分，'
        + '仅凭音频无法判定谱面使用的是哪一层。因此此处仅给出趋势、速率与时长，'
        + '具体刻度须结合听感校准后确定。'
        + '</p><p>'
        + '<strong>末段实测与曲尾外推</strong>：前者是音频仍能支撑读数的最后一个位置，'
        + '后者是趋势线延伸到文件末尾的结果。两者不同是因为结尾常有一段只剩混响、'
        + '已无有效击打的区域——在那里按外推值铺拍，会得到一段没有声音支撑的谱面。'
        + '</p></div>'

      sections.push({
        id: 'sec-chart-ready',
        title: '制谱核心参数',
        sub: '渐变曲：变化趋势、速率与持续时长',
        body: readyBody,
      })
    } else if (chartReady.mode === 'mixed-tempo') {
      // A compound track gets one row per structural section. There is no single
      // offset to report — the grid restarts at each boundary — so the table
      // carries the whole answer and the KPI cards count the sections.
      const mixedSections = Array.isArray(chartReady.sections) ? chartReady.sections : []
      const steadyCount = mixedSections.filter((s) => s.kind === 'steady').length
      const rampCount = mixedSections.filter((s) => s.kind === 'ramp').length
      const mixedRows = mixedSections.map((section) => {
        const span = clock(section.startSec) + ' – ' + clock(section.endSec)
        if (section.kind === 'steady') {
          const spread = section.spread !== undefined ? Math.round((section.spread - 1) * 100) : 0
          return '<tr><td class="num" style="text-align:left">' + esc(span) + '</td>'
            + '<td>恒速</td>'
            + '<td class="num"><strong>' + esc(section.bpm) + '</strong>'
            + (spread > 0 ? ' <span class="muted">（区间波动 ' + spread + '%）</span>' : '')
            + '</td></tr>'
        }
        const rate = section.ratePerMin === null || section.ratePerMin === undefined
          ? ''
          : ' <span class="muted">（约 ' + (section.ratePerMin >= 0 ? '+' : '') + esc(section.ratePerMin) + ' BPM/分）</span>'
        return '<tr><td class="num" style="text-align:left">' + esc(span) + '</td>'
          + '<td>' + (section.direction === 'ritardando' ? '渐慢' : '渐快') + '</td>'
          + '<td class="num">' + esc(section.startBpm) + ' → <strong>' + esc(section.endBpm) + '</strong>' + rate + '</td></tr>'
      }).join('')

      const mixedBody = '<div class="kpi-grid">'
        + kpiCard('结构段数', String(mixedSections.length), '恒速 ' + steadyCount + ' 段 · 渐变 ' + rampCount + ' 段', true)
        + kpiCard(
          '首个显著起音',
          chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined ? '—' : chartReady.firstSoundMs + ' ms',
          '音频波形首个显著峰值位置',
        )
        + '</div>'
        + (mixedSections.length > 0
          ? '<div class="card-subhead"><span>分段速度表</span><span class="muted">每段读数只对该段有效</span></div>'
            + '<div class="table-wrap"><table class="tbl"><thead><tr>'
            + '<th>时段</th><th>类型</th><th class="num">BPM</th>'
            + '</tr></thead><tbody>' + mixedRows + '</tbody></table></div>'
          : '')
        + mixedSections
          .filter((section) => section.kind === 'ramp' && Array.isArray(section.readings))
          .map((section) => readingsTable(section.readings, clock(section.startSec) + ' 起的渐变段'))
          .join('')
        + '<div class="notes"><p>'
        + esc(chartReady.note || '复合曲：既有恒速段又有变速段。')
        + '</p><p>'
        + '<strong>关于跨段平均</strong>：整曲中位数或单一拟合会把恒速段与加速段搅在一起，'
        + '得到一个两段都不成立的值。因此这里按段给出读数，段边界即谱面切换速度的位置；'
        + '渐变段内部仍需按时间点逐步设速。'
        + '</p></div>'
        + doubleHintBlock(chartReady.doubleTimeHint)

      sections.push({
        id: 'sec-chart-ready',
        title: '制谱核心参数',
        sub: '复合曲：恒速段与变速段分别给出',
        body: mixedBody,
      })
    } else {
      const multiSegments = Array.isArray(chartReady.segments) ? chartReady.segments : []
      const rows = multiSegments.map((segment) => {
        const valDoubled = suggestionValue(segment.suggestionDoubled, segment.doubledBpm)
        const valFolded = suggestionValue(segment.suggestion, segment.bpm)
        const doubledNote = segment.suggestionDoubled && segment.suggestionDoubled.delta !== 0
          ? ' <span class="muted">（实测 ' + esc(segment.doubledBpm) + '）</span>'
          : ''
        const foldedNote = segment.suggestion && segment.suggestion.delta !== 0
          ? ' <span class="muted">（实测 ' + esc(segment.bpm) + '）</span>'
          : ''
        return '<tr>'
          + '<td class="num" style="text-align:left">' + esc(clock(segment.startSec)) + '</td>'
          + '<td class="num"><strong>' + esc(valDoubled) + '</strong>' + doubledNote + '</td>'
          + '<td class="num muted">' + esc(valFolded) + foldedNote + '</td>'
          + '</tr>'
      }).join('')

      const readyBody = '<div class="kpi-grid">'
        + kpiCard(
          '首段偏移（offset）',
          chartReady.offsetMs === null || chartReady.offsetMs === undefined ? '—' : chartReady.offsetMs + ' ms',
          '首段第一拍在音频中的起始位置',
          true,
        )
        + kpiCard(
          '首个显著起音',
          chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined ? '—' : chartReady.firstSoundMs + ' ms',
          '音频波形首个显著峰值位置',
        )
        + '</div>'
        + (multiSegments.length > 0
          ? '<div class="card-subhead"><span>分段变速建议表</span><span class="muted">括号内为取整前实测值</span></div>'
            + '<div class="table-wrap"><table class="tbl"><thead><tr>'
            + '<th>起始时间</th><th class="num">推荐 BPM（×2 读数）</th><th class="num">折叠读数</th>'
            + '</tr></thead><tbody>' + rows + '</tbody></table></div>'
          : '')
        + '<div class="notes"><p>'
        + esc(chartReady.note || '变速曲：offset 取首段相位；速度在段边界处切换，谱面需要按时间点分段设速。')
        + ' 表中各起始时间即谱面插入变速事件的参考时间点，建议先设定首段 <code>offset</code>，再按分段逐段配置速度。</p></div>'

      sections.push({
        id: 'sec-chart-ready',
        title: '制谱核心参数',
        sub: '变速曲首段偏移与分段速度切换参考表',
        body: readyBody,
      })
    }
  }

  // Section: Tempo curve & waveform
  const curveBody = '<div class="toolbar">'
    + '<div class="toolbar-group">'
    + '<label>起始时间 <input id="start" type="range" min="0" step="1" value="0"> <span id="startv" class="val">0:00</span></label>'
    + '<label>视窗跨度 <input id="win" type="range" min="10" max="180" step="5" value="60"> <span id="winv" class="val">60 s</span></label>'
    + '</div>'
    + '<div class="toolbar-group">'
    + '<label><input id="raw" type="checkbox"> 显示滑窗原始读数</label>'
    + '<label><input id="x2" type="checkbox"> ×2 倍速视图</label>'
    + '<button id="btn-full" type="button" class="btn">全曲视图</button>'
    + '<button id="btn-reset" type="button" class="btn">重置</button>'
    + '</div>'
    + '</div>'
    + '<div class="chart-meta">'
    + '<div class="legend">'
    + '<span class="legend-item"><span class="swatch step"></span>分段速度结论（阶梯曲线）</span>'
    + '<span class="legend-item"><span class="swatch raw"></span>滑窗原始读数（测量过程）</span>'
    + '<span class="legend-item"><span class="swatch wave"></span>音频峰值包络</span>'
    + '</div>'
    + '<div class="readout" id="readout"></div>'
    + '</div>'
    + '<div class="chartwrap" id="chartwrap"><svg id="chart" viewBox="0 0 1000 360" role="img" aria-label="速度曲线与音频波形；可使用上方滑块调整时间和视窗"></svg></div>'
    + '<div class="axiswrap"><svg id="axis" viewBox="0 0 1000 24" aria-hidden="true"></svg></div>'
    + '<div class="notes"><p>实心粗线表示经分段归类后的速度结论，以<strong>阶梯形式</strong>呈现（对应阶跃式变速模型）。'
    + '跨越变速点或拍感切换点的滑窗必然测出混合过渡值，勾选显示的淡色折线仅用于辅助检视测量过程，不代表实际速度变化。'
    + '对于匀速曲目，分段阶梯线表现为水平直线。</p></div>'

  sections.push({
    id: 'sec-curve',
    title: '速度曲线与波形对照',
    sub: '同一时间轴下的分段速度阶梯曲线与音频峰值包络',
    body: curveBody,
  })

  // Section: Tempo segments
  const droppedText = typeof result.tempo.droppedFragments === 'number' && result.tempo.droppedFragments > 0
    ? '（本次过滤 ' + result.tempo.droppedFragments + ' 个短时片段）'
    : ''
  const segmentRows = segments.map((segment) => {
    const sm = segmentMeta(segment.label)
    const covText = typeof segment.coverage === 'number' && Number.isFinite(segment.coverage)
      ? Math.round(segment.coverage * 100) + '%'
      : '—'
    const rawNote = segment.bpm !== segment.equivalentBpm
      ? ' <span class="muted">（实测 ' + esc(segment.bpm) + '）</span>'
      : ''
    return '<tr>'
      + '<td class="num" style="text-align:left">' + esc(clock(segment.startSec)) + ' – ' + esc(clock(segment.endSec)) + '</td>'
      + '<td class="num">' + esc(segment.durationSec) + ' s</td>'
      + '<td class="num"><strong>' + esc(segment.equivalentBpm) + '</strong></td>'
      + '<td class="num">' + esc(segment.doubledBpm === undefined || segment.doubledBpm === null ? '—' : segment.doubledBpm) + '</td>'
      + '<td class="num">' + esc(covText) + '</td>'
      + '<td><span class="badge ' + esc(sm.tone) + ' plain">' + esc(sm.text) + '</span>' + rawNote + '</td>'
      + '</tr>'
  }).join('')

  const segmentsBody = segments.length > 0
    ? '<div class="table-wrap"><table class="tbl"><thead><tr>'
      + '<th>时间区间</th><th class="num">持续时长</th><th class="num">折叠 BPM</th>'
      + '<th class="num">×2 倍速读数</th><th class="num">全曲覆盖率</th><th>分段判定</th>'
      + '</tr></thead><tbody>' + segmentRows + '</tbody></table></div>'
      + '<div class="notes"><ul>'
      + '<li><strong>最小段长过滤</strong>：仅保留持续时长 <code>≥ 15 秒</code> 且覆盖 <code>≥ 4 个分析窗口</code> 的速度段'
      + esc(droppedText) + '，以降低瞬态节奏波动引发的误报。</li>'
      + '<li><strong>拍感折算与倍速说明</strong>：三连音与倍频拍感段已折算为等效主速度显示。'
      + '「折叠 BPM」为算法在 <code>80–170 BPM</code> 折叠区间内的基准读数，「×2 倍速读数」为其对应的倍速表达，二者指向同一底层速度。</li>'
      + '</ul></div>'
    : '<div class="notes"><p>未检测到任何满足最短持续时间阈值（<code>≥ 15 秒</code> 且 <code>≥ 4 个窗口</code>）的有效速度段。</p></div>'

  sections.push({
    id: 'sec-segments',
    title: '速度分段详情',
    sub: '满足最短持续时间阈值的有效速度段汇总',
    body: segmentsBody,
  })

  // Section: Phase & alignment diagnostics
  let phaseSub = '拍点相位、命中精度与频带载体评估'
  let phaseBody = ''
  if (phase !== null && phase !== undefined && phase.phaseSec !== undefined) {
    if (typeof phase.bpm === 'number') {
      phaseSub = '基于 ' + phase.bpm + ' BPM 推荐网格的拍点相位、命中精度与频带载体评估'
    }
    const allBands = phase.hitQuality && phase.hitQuality.allBands ? phase.hitQuality.allBands : null
    const align = phase.alignment || null
    const periodDetail = typeof phase.periodSec === 'number'
      ? '单拍周期 ' + phase.periodSec + ' s'
        + (typeof phase.snapMs === 'number' ? '（微调 ' + signedMs(phase.snapMs) + '）' : '')
      : ''
    const alignDetail = align && typeof align.offBeatRatio === 'number'
      ? '反拍对齐比 ' + align.offBeatRatio
        + (typeof align.relativeOffBeat === 'number' ? '（相对比 ' + align.relativeOffBeat + '）' : '')
      : ''
    const hitRateValue = allBands && typeof allBands.hitRate === 'number'
      ? (allBands.hitRate * 100).toFixed(1) + '%'
      : '—'
    const hitRateDetail = allBands && typeof allBands.hits === 'number' && typeof allBands.beats === 'number'
      ? '命中 ' + intFmt(allBands.hits) + ' / ' + intFmt(allBands.beats) + ' 拍'
      : ''
    const p85Value = allBands && typeof allBands.p85Ms === 'number' ? allBands.p85Ms + ' ms' : '—'
    const p85Detail = allBands && typeof allBands.within30Rate === 'number'
      ? '±30 ms 容差内占比 ' + (allBands.within30Rate * 100).toFixed(1) + '%'
      : ''

    let bandHtml = ''
    if (phase.bandAlignment) {
      const ba = phase.bandAlignment
      const scores = [ba.lowKick, ba.midSnare, ba.highHat].filter((v) => typeof v === 'number' && Number.isFinite(v))
      const maxBand = scores.length > 0 ? Math.max(...scores) : 0
      const isDom = (v) => maxBand > 0 && typeof v === 'number' && Math.abs(v - maxBand) < 1e-6
      bandHtml = '<div class="card-subhead">'
        + '<span>分频带节奏载体分布</span>'
        + '<span class="muted">数值越高表示该频段瞬态与当前网格越贴合</span>'
        + '</div>'
        + '<div class="bands">'
        + bandCard('低频段（底鼓）', ba.lowKick, maxBand, isDom(ba.lowKick))
        + bandCard('中频段（军鼓 / 主奏）', ba.midSnare, maxBand, isDom(ba.midSnare))
        + bandCard('高频段（踩镲 / 高频瞬态）', ba.highHat, maxBand, isDom(ba.highHat))
        + '</div>'
    }

    phaseBody = '<div class="kpi-grid">'
      + kpiCard('首拍相位位置', phase.phaseSec + ' s', periodDetail)
      + kpiCard('网格对齐比', align && align.ratio !== null && align.ratio !== undefined ? align.ratio : '—', alignDetail)
      + kpiCard('全频带命中率', hitRateValue, hitRateDetail)
      + kpiCard('命中偏差 p85', p85Value, p85Detail)
      + '</div>'
      + bandHtml
      + '<div class="notes"><ul>'
      + (phase.note ? '<li><strong>测量基准</strong>：' + esc(phase.note) + '</li>' : '')
      + '<li><strong>联合判读原则</strong>：命中率须与偏差 <code>p85</code> 一同评估，避免因放宽阈值造成虚假高命中率；'
      + '网格对齐比仅说明存在强周期规律，需结合反拍比与频带载体确认网格锁定位置。</li>'
      + '</ul></div>'
  } else {
    phaseBody = '<div class="notes"><p>'
      + esc(phase && phase.note ? phase.note : '本次分析未执行相位测量。')
      + '</p></div>'
  }

  sections.push({
    id: 'sec-phase',
    title: '相位与对齐诊断',
    sub: phaseSub,
    body: phaseBody,
  })

  // Section: Optional post-hoc chart verification
  if (chartCheck !== null) {
    let chartBody = ''
    if (chartCheck.error !== undefined) {
      chartBody = '<div class="warn-banner"><strong>谱面读取失败：</strong>' + esc(chartCheck.error) + '</div>'
    } else {
      const rows = []
      rows.push('<tr><td>谱面声明 BPM</td><td class="num" style="text-align:left"><strong>'
        + esc(chartCheck.bpm === null || chartCheck.bpm === undefined ? '未读到' : chartCheck.bpm) + '</strong></td></tr>')
      rows.push('<tr><td>谱面设定 offset</td><td class="num" style="text-align:left">'
        + esc(chartCheck.offsetMs === null || chartCheck.offsetMs === undefined ? '未读到' : chartCheck.offsetMs + ' ms')
        + '</td></tr>')
      if (chartCheck.relation !== null && chartCheck.relation !== undefined && chartCheck.relation.text !== undefined) {
        rows.push('<tr><td>与算法推荐读数关系</td><td>' + esc(chartCheck.relation.text)
          + ' <span class="muted">（比值 ' + esc(chartCheck.relation.ratio) + '）</span></td></tr>')
      }
      if (chartCheck.phase !== null && chartCheck.phase !== undefined && chartCheck.phase.deltaMs !== undefined) {
        rows.push('<tr><td>单拍折算相位差</td><td class="num" style="text-align:left"><strong>'
          + esc(chartCheck.phase.deltaMs) + ' ms</strong></td></tr>')
        if (typeof chartCheck.phase.note === 'string') {
          rows.push('<tr><td>相位比较基准</td><td>' + esc(chartCheck.phase.note) + '</td></tr>')
        }
      }
      if (chartCheck.phaseSkipped !== null && chartCheck.phaseSkipped !== undefined) {
        rows.push('<tr><td>相位核对状态</td><td>' + esc(chartCheck.phaseSkipped) + '</td></tr>')
      }
      if (chartCheck.note !== null && chartCheck.note !== undefined) {
        rows.push('<tr><td>文件解析说明</td><td class="muted">' + esc(chartCheck.note) + '</td></tr>')
      }

      chartBody = '<div class="table-wrap"><table class="tbl kv-table"><tbody>' + rows.join('') + '</tbody></table></div>'
        + '<div class="notes"><p>本节为可选的事后核对模块，仅在提供已有谱面文件时生成，用于量化音频实测结果与谱面设定值之间的差异。'
        + '外部谱面数据严格作为独立参照，绝不参与任何测速或相位运算。相位差已按单拍周期折叠计算。</p></div>'
    }

    sections.push({
      id: 'sec-chart-check',
      title: '谱面事后核对（可选）',
      sub: '与外部已有 .adofai 谱面参数的独立比对结果',
      body: chartBody,
    })
  }

  // Build the navigation from the final reading order below.

  // Order by what the reader needs, not by the order the analysis produced them:
  // the plot shows the shape at a glance, the parameter tables are consulted
  // afterwards, and the diagnostics are for when something looks wrong.
  const SECTION_ORDER = ['sec-curve', 'sec-chart-ready', 'sec-segments', 'sec-phase', 'sec-chart-check']
  const rankOf = (id) => {
    const at = SECTION_ORDER.indexOf(id)
    return at === -1 ? SECTION_ORDER.length : at
  }
  const orderedSections = [...sections].sort((a, b) => rankOf(a.id) - rankOf(b.id))
  const tocHtml = '<nav aria-label="报告目录"><ul class="toc">'
    + orderedSections.map((sec) =>
      '<li><a href="#' + esc(sec.id) + '">' + esc(sec.title) + '</a></li>').join('')
    + '</ul></nav>'

  // No 01/02/03 markers: these sections are parallel categories, not a sequence,
  // and a number that carries no information is decoration.
  const sectionsHtml = orderedSections.map((sec) => {
    return '  <section id="' + esc(sec.id) + '">\n'
      + '    <div class="sec-head">\n'
      + '      <h2>' + esc(sec.title) + '</h2>\n'
      + '      <span class="sec-sub">' + esc(sec.sub) + '</span>\n'
      + '    </div>\n'
      + '    <div class="card">\n'
      + '      ' + sec.body + '\n'
      + '    </div>\n'
      + '  </section>'
  }).join('\n\n')

  const formatUpper = String(result.file.format || '—').toUpperCase()
  const formatLine = result.file.bytes > 0 ? formatUpper + ' · ' + bytes(result.file.bytes) : formatUpper

  // The payload is the single source the page script reads. Escaping "<" keeps
  // a "</script>" inside any string from ending the block early.
  const payload = JSON.stringify(result).replace(/</g, '\\u003c')

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<!-- frontend-atlas: DATA-16 CLR-04 TYPO-10 TYPO-08 MOTION-09 -->
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#12141f">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='12' fill='%2312141f'/%3E%3Cpath d='M12 34h8l4-14 8 28 6-22 4 8h10' fill='none' stroke='%23ffca34' stroke-width='5' stroke-linejoin='round' stroke-linecap='round'/%3E%3C/svg%3E">
<title>音频节拍与速度分析报告 — ${esc(result.file.name)}</title>
<style>
  :root {
    color-scheme: light dark;

    /* Primitive palette: deep navy, golden yellow and cool neutral grays. */
    --p-navy: #12141f; --p-navy: oklch(0.185 0.025 282);
    --p-ink: #363e40; --p-ink: oklch(0.335 0.018 220);
    --p-paper: #f5f9fb; --p-paper: oklch(0.978 0.008 220);
    --p-surface: #ffffff; --p-surface: oklch(1 0 0);
    --p-subtle: #eef3f5; --p-subtle: oklch(0.956 0.009 215);
    --p-muted: #566d7a; --p-muted: oklch(0.49 0.035 225);
    --p-line: #d6dfe3; --p-line: oklch(0.885 0.015 215);
    --p-line-strong: #b8c5cc; --p-line-strong: oklch(0.79 0.025 215);
    --p-gold: #ffca34; --p-gold: oklch(0.85 0.17 92);
    --p-gold-deep: #715400; --p-gold-deep: oklch(0.46 0.105 91);
    --p-gold-soft: #fff5d6; --p-gold-soft: oklch(0.965 0.045 96);
    --p-ok: #146c57; --p-ok: oklch(0.47 0.085 169);
    --p-ok-soft: #e5f5ef; --p-ok-soft: oklch(0.95 0.035 166);
    --p-danger: #a43d48; --p-danger: oklch(0.49 0.135 15);
    --p-danger-soft: #fbecee; --p-danger-soft: oklch(0.95 0.025 10);
    --p-wave: #a9bdc9; --p-wave: oklch(0.75 0.035 220);

    /* Semantic tokens. */
    --bg: var(--p-paper);
    --surface: var(--p-surface);
    --surface-subtle: var(--p-subtle);
    --fg: var(--p-ink);
    --fg-secondary: #46585f;
    --muted: var(--p-muted);
    --line: var(--p-line);
    --line-strong: var(--p-line-strong);
    --accent: var(--p-gold-deep);
    --accent-bright: var(--p-gold);
    --accent-soft: var(--p-gold-soft);
    --ok: var(--p-ok);
    --ok-soft: var(--p-ok-soft);
    --warn: var(--p-gold-deep);
    --warn-soft: var(--p-gold-soft);
    --danger: var(--p-danger);
    --danger-soft: var(--p-danger-soft);
    --muted-soft: #e8edef;
    --wave: var(--p-wave);
    --series-main: var(--p-navy);
    --nav-active-bg: var(--p-navy);
    --nav-active-fg: #ffffff;
    --on-accent: var(--p-navy);
    --shadow: 0 8px 28px rgba(18, 20, 31, 0.045);
    --mono: ui-monospace, "Cascadia Code", "SFMono-Regular", "JetBrains Mono", Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI Variable", "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;

    /* Component tokens. */
    --hero-ink: var(--p-navy);
    --recommended-bg: var(--accent-soft);
    --control-active-bg: var(--accent-bright);
    --plot-label-halo: var(--surface);
  }

  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f111a;
      --surface: #171a26;
      --surface-subtle: #1d2230;
      --fg: #edf2f4;
      --fg-secondary: #cbd6da;
      --muted: #a2b3bd;
      --line: #343b4a;
      --line-strong: #4c5665;
      --accent: #ffca34;
      --accent-bright: #ffca34;
      --accent-soft: #342f1c;
      --ok: #70d8b8;
      --ok-soft: #19382f;
      --warn: #ffd76b;
      --warn-soft: #342f1c;
      --danger: #ffa3ab;
      --danger-soft: #3b2229;
      --muted-soft: #29303d;
      --wave: #698596;
      --series-main: #ffca34;
      --nav-active-bg: #ffca34;
      --nav-active-fg: #12141f;
      --on-accent: #12141f;
      --shadow: none;
      --hero-ink: #ffca34;
      --recommended-bg: #342f1c;
      --plot-label-halo: #171a26;
    }
  }

  * { box-sizing: border-box; }
  html { scroll-behavior: smooth; }
  body {
    min-width: 0;
    min-height: 100dvh;
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font: 16px/1.65 var(--sans);
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  ::selection { background: var(--accent-bright); color: var(--on-accent); }
  a, button, input, summary { -webkit-tap-highlight-color: transparent; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
  button, input { font: inherit; }

  main {
    width: 100%;
    max-width: 1180px;
    margin: 0 auto;
    padding: 28px 32px 64px;
  }

  /* ---- Report identity and conclusion ---- */
  .report-header { margin-bottom: 16px; }
  .masthead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 16px 24px;
    padding-bottom: 20px;
    border-bottom: 1px solid var(--line);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    color: var(--hero-ink);
    font-family: var(--mono);
    font-size: 13px;
    font-weight: 750;
    letter-spacing: 0.055em;
    white-space: nowrap;
  }
  .brand-mark {
    display: inline-block;
    flex: 0 0 auto;
    width: 11px;
    height: 11px;
    margin-right: 12px;
    background: var(--accent-bright);
    box-shadow: 16px 0 0 var(--hero-ink);
  }
  .brand-sub {
    margin-left: 4px;
    color: var(--muted);
    font-size: 10px;
    font-weight: 500;
    letter-spacing: 0.12em;
  }
  .masthead-side { display: flex; align-items: center; flex-wrap: wrap; gap: 12px 18px; }
  .generated { color: var(--muted); font: 11px/1.5 var(--mono); font-variant-numeric: tabular-nums; }
  .header-grid {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 292px;
    gap: 48px;
    padding: 32px 0 28px;
  }
  .header-main { min-width: 0; }
  .file-label, .facts-title {
    color: var(--muted);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }
  h1 {
    max-width: 34ch;
    margin: 7px 0 0;
    color: var(--fg);
    font-size: 25px;
    font-weight: 650;
    line-height: 1.35;
    letter-spacing: -0.018em;
    overflow-wrap: anywhere;
  }
  .hero {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 5px 14px;
    margin: 20px 0 0;
  }
  .hero-value {
    color: var(--hero-ink);
    font-family: var(--mono);
    font-size: 76px;
    font-weight: 650;
    font-variant-numeric: tabular-nums lining-nums;
    line-height: 0.98;
    letter-spacing: -0.065em;
  }
  .hero-danger .hero-value { color: var(--danger); font-size: 42px; letter-spacing: -0.035em; }
  .hero-unit { color: var(--muted); font: 700 16px/1.2 var(--mono); letter-spacing: 0.04em; }
  .hero-detail {
    margin-left: 2px;
    padding-left: 16px;
    border-left: 1px solid var(--line-strong);
    color: var(--fg-secondary);
    font: 14px/1.4 var(--mono);
    font-variant-numeric: tabular-nums;
  }
  .hero-chips { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 18px; }
  .verdict-desc { max-width: 70ch; margin: 14px 0 0; color: var(--fg-secondary); font-size: 15px; }

  .audio-facts {
    display: grid;
    align-content: start;
    gap: 0;
    padding-left: 28px;
    border-left: 1px solid var(--line);
  }
  .facts-title { margin-bottom: 10px; }
  .meta-item {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 16px;
    padding: 10px 0;
    border-bottom: 1px solid var(--line);
  }
  .meta-item:last-child { border-bottom: 0; }
  .meta-item .mk { color: var(--muted); font-size: 12px; white-space: nowrap; }
  .meta-item .mv {
    color: var(--fg);
    font-family: var(--mono);
    font-size: 12px;
    font-weight: 650;
    font-variant-numeric: tabular-nums lining-nums;
    text-align: right;
  }

  /* ---- Badges, confidence and warnings ---- */
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 650;
    line-height: 1.5;
    white-space: nowrap;
  }
  .badge::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: currentColor; }
  .badge.ok, .badge.high { background: var(--ok-soft); color: var(--ok); }
  .badge.warn, .badge.medium { background: var(--warn-soft); color: var(--warn); }
  .badge.danger, .badge.low { background: var(--danger-soft); color: var(--danger); }
  .badge.muted { background: var(--muted-soft); color: var(--muted); }
  .badge.plain::before { display: none; }

  .conf-details {
    margin-top: 12px;
    padding: 0 16px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--surface);
  }
  .conf-details > summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px 12px;
    min-height: 46px;
    padding: 10px 0;
    color: var(--fg-secondary);
    font-size: 14px;
    font-weight: 650;
    cursor: pointer;
    list-style: none;
  }
  .conf-details > summary::-webkit-details-marker { display: none; }
  .conf-details > summary::before {
    content: "";
    width: 7px;
    height: 7px;
    border-right: 1.5px solid var(--muted);
    border-bottom: 1.5px solid var(--muted);
    transform: rotate(-45deg);
    transition: transform 160ms ease-out;
  }
  .conf-details[open] > summary::before { transform: rotate(45deg); }
  .conf-details[open] > summary { border-bottom: 1px solid var(--line); }
  .conf-level { padding: 1px 8px; border-radius: 999px; font-size: 12px; }
  .conf-level.conf-high { background: var(--ok-soft); color: var(--ok); }
  .conf-level.conf-medium { background: var(--warn-soft); color: var(--warn); }
  .conf-level.conf-low { background: var(--danger-soft); color: var(--danger); }
  .conf-details .conf-reasons { margin: 0; padding: 12px 0 14px 18px; color: var(--fg-secondary); font-size: 14px; }
  .conf-details .conf-reasons li + li { margin-top: 5px; }
  .conf-empty { margin: 12px 0; color: var(--muted); font-size: 14px; }
  .warn-banner {
    margin-top: 12px;
    padding: 12px 16px;
    border: 1px solid var(--line-strong);
    border-radius: 10px;
    background: var(--warn-soft);
    color: var(--fg);
    font-size: 14px;
  }

  /* ---- Sticky section navigation ---- */
  .toc-shell {
    position: sticky;
    top: 0;
    z-index: 20;
    margin-top: 18px;
    padding: 9px 0;
    border-top: 1px solid var(--line);
    border-bottom: 1px solid var(--line);
    background: var(--bg);
  }
  .toc { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
  .toc a {
    display: inline-flex;
    align-items: center;
    min-height: 36px;
    padding: 6px 13px;
    border-radius: 999px;
    color: var(--fg-secondary);
    font-size: 13px;
    font-weight: 600;
    text-decoration: none;
    transition: color 160ms ease-out, background-color 160ms ease-out, transform 160ms ease-out;
  }
  .toc a:hover { background: var(--surface-subtle); color: var(--fg); }
  .toc a:active { transform: scale(0.97); }
  .toc a[aria-current="location"] { background: var(--nav-active-bg); color: var(--nav-active-fg); }

  /* ---- Sections ---- */
  section { margin-top: 34px; scroll-margin-top: 74px; }
  .sec-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 20px; margin-bottom: 12px; }
  h2 { margin: 0; color: var(--fg); font-size: 20px; font-weight: 700; line-height: 1.4; letter-spacing: -0.015em; }
  .sec-sub { margin-left: auto; color: var(--muted); font-size: 12px; text-align: right; }
  .card {
    padding: 24px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .card-subhead {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 6px 16px;
    margin: 24px 0 10px;
    color: var(--fg-secondary);
    font-size: 13px;
    font-weight: 700;
  }

  /* ---- KPI groups: one surface with divided cells, not nested cards ---- */
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
    gap: 1px;
    overflow: hidden;
    margin: 2px 0 4px;
    border: 1px solid var(--line);
    border-radius: 10px;
    background: var(--line);
  }
  .kpi { min-width: 0; padding: 17px 19px; background: var(--surface); }
  .kpi.kpi-primary { background: var(--recommended-bg); }
  .kpi .k { color: var(--muted); font-size: 12px; font-weight: 650; }
  .kpi .v {
    margin: 5px 0 4px;
    color: var(--fg);
    font-family: var(--mono);
    font-size: 27px;
    font-weight: 650;
    font-variant-numeric: tabular-nums lining-nums;
    line-height: 1.2;
    letter-spacing: -0.025em;
    overflow-wrap: anywhere;
  }
  .kpi.kpi-primary .v { color: var(--accent); }
  .kpi .d { color: var(--muted); font-size: 12px; line-height: 1.55; }

  /* ---- Data tables ---- */
  .table-wrap { overflow-x: auto; margin: 8px 0 0; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
  table.tbl { width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.55; }
  table.tbl th {
    padding: 10px 12px;
    border-bottom: 1px solid var(--line-strong);
    background: var(--surface-subtle);
    color: var(--muted);
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.025em;
    text-align: left;
    white-space: nowrap;
  }
  table.tbl td { padding: 11px 12px; border-bottom: 1px solid var(--line); vertical-align: middle; }
  table.tbl tbody tr:last-child td { border-bottom: 0; }
  table.tbl tbody tr { transition: background-color 140ms ease-out; }
  table.tbl tbody tr:hover { background: var(--surface-subtle); }
  table.tbl th.num, table.tbl td.num {
    font-family: var(--mono);
    font-variant-numeric: tabular-nums lining-nums;
    text-align: right;
    white-space: nowrap;
  }
  table.tbl tr.is-recommended, table.tbl tr.is-recommended:hover { background: var(--recommended-bg); }
  table.tbl tr.is-recommended td { font-weight: 650; }
  .rec-tag {
    display: inline-block;
    margin-left: 7px;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent-bright);
    color: var(--on-accent);
    font-family: var(--sans);
    font-size: 11px;
    font-weight: 750;
    vertical-align: 1px;
  }
  .kv-table td:first-child { width: 220px; color: var(--muted); font-family: var(--sans); font-weight: 400; }
  .muted { color: var(--muted); }

  /* ---- Explanatory notes ---- */
  .notes {
    max-width: 78ch;
    margin-top: 20px;
    padding: 16px 0 0;
    border-top: 1px solid var(--line);
    color: var(--fg-secondary);
    font-size: 13px;
    line-height: 1.75;
  }
  .notes ul { margin: 0; padding-left: 18px; }
  .notes li + li { margin-top: 7px; }
  .notes p { margin: 0; }
  .notes p + p { margin-top: 8px; }
  code { padding: 1px 5px; border-radius: 4px; background: var(--muted-soft); font: 0.9em/1.5 var(--mono); }

  /* ---- Chart controls ---- */
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px 24px;
    margin-bottom: 16px;
    padding-bottom: 18px;
    border-bottom: 1px solid var(--line);
    color: var(--fg-secondary);
    font-size: 13px;
  }
  .toolbar-group { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 18px; }
  .toolbar label { display: inline-flex; align-items: center; gap: 8px; min-height: 32px; white-space: nowrap; cursor: pointer; }
  .toolbar .val { min-width: 42px; color: var(--fg); font: 12px/1.4 var(--mono); font-variant-numeric: tabular-nums; }
  input[type="range"] {
    appearance: none;
    width: 150px;
    height: 28px;
    margin: 0;
    background: transparent;
    cursor: pointer;
  }
  input[type="range"]::-webkit-slider-runnable-track { height: 4px; border-radius: 999px; background: var(--line-strong); }
  input[type="range"]::-webkit-slider-thumb {
    appearance: none;
    width: 16px;
    height: 16px;
    margin-top: -6px;
    border: 2px solid var(--surface);
    border-radius: 50%;
    background: var(--accent-bright);
    box-shadow: 0 0 0 1px var(--accent);
  }
  input[type="range"]::-moz-range-track { height: 4px; border-radius: 999px; background: var(--line-strong); }
  input[type="range"]::-moz-range-thumb {
    width: 13px;
    height: 13px;
    border: 2px solid var(--surface);
    border-radius: 50%;
    background: var(--accent-bright);
    box-shadow: 0 0 0 1px var(--accent);
  }
  input[type="checkbox"] {
    appearance: none;
    display: inline-grid;
    place-content: center;
    width: 18px;
    height: 18px;
    margin: 0;
    border: 1.5px solid var(--line-strong);
    border-radius: 4px;
    background: var(--surface);
    cursor: pointer;
    transition: background-color 140ms ease-out, border-color 140ms ease-out;
  }
  input[type="checkbox"]::before {
    content: "";
    width: 8px;
    height: 4px;
    margin-top: -2px;
    border-left: 2px solid var(--on-accent);
    border-bottom: 2px solid var(--on-accent);
    transform: rotate(-45deg) scale(0);
    transition: transform 140ms ease-out;
  }
  input[type="checkbox"]:checked { border-color: var(--accent-bright); background: var(--control-active-bg); }
  input[type="checkbox"]:checked::before { transform: rotate(-45deg) scale(1); }
  .btn {
    appearance: none;
    min-height: 36px;
    padding: 6px 13px;
    border: 1px solid var(--line-strong);
    border-radius: 8px;
    background: var(--surface);
    color: var(--fg-secondary);
    font: 600 12px/1.4 var(--sans);
    cursor: pointer;
    transition: color 150ms ease-out, background-color 150ms ease-out, border-color 150ms ease-out, transform 150ms ease-out;
  }
  .btn:hover { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
  .btn:active { transform: scale(0.97); }
  .btn-primary { border-color: var(--nav-active-bg); background: var(--nav-active-bg); color: var(--nav-active-fg); }
  .btn-primary:hover { border-color: var(--accent-bright); background: var(--accent-bright); color: var(--on-accent); }

  .chart-meta { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 18px; margin-bottom: 12px; font-size: 12px; }
  .legend { display: flex; flex-wrap: wrap; gap: 8px 18px; color: var(--muted); }
  .legend-item { display: inline-flex; align-items: center; gap: 7px; }
  .swatch { display: inline-block; width: 16px; height: 3px; border-radius: 2px; }
  .swatch.step { background: var(--series-main); }
  .swatch.raw { height: 2px; background: var(--accent); opacity: 0.6; }
  .swatch.wave { height: 8px; background: var(--wave); }
  .readout {
    min-width: 230px;
    padding: 5px 10px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--surface-subtle);
    color: var(--fg-secondary);
    font: 11px/1.5 var(--mono);
    font-variant-numeric: tabular-nums;
  }
  #chart { touch-action: none; cursor: crosshair; }
  #chart text, #axis text {
    paint-order: stroke;
    stroke: var(--plot-label-halo);
    stroke-width: 3px;
    stroke-linejoin: round;
  }
  .chartwrap { position: relative; height: 360px; overflow: hidden; }
  .chartwrap svg { position: absolute; inset: 0; display: block; width: 100%; height: 100%; }
  .axiswrap { height: 24px; margin-top: 4px; }
  .axiswrap svg { display: block; width: 100%; height: 24px; }

  /* ---- Frequency bands ---- */
  .bands { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0 24px; margin-top: 12px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
  .band-card { min-width: 0; padding: 14px 0; background: transparent; }
  .band-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 9px; font-size: 12px; }
  .band-head > span:first-child { min-width: 0; }
  .band-score { color: var(--fg); font: 700 14px/1.4 var(--mono); font-variant-numeric: tabular-nums; }
  .bar-track { height: 5px; overflow: hidden; border-radius: 999px; background: var(--line); }
  .bar-fill { height: 100%; border-radius: 999px; background: var(--muted); }
  .band-card.is-dominant .bar-fill { background: var(--accent-bright); }
  .band-card.is-dominant .band-score { color: var(--accent); }

  /* ---- Methodology footer ---- */
  footer { margin-top: 48px; padding-top: 24px; border-top: 1px solid var(--line-strong); color: var(--muted); }
  .footer-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 24px 36px; }
  .footer-col h3 { margin: 0 0 8px; color: var(--fg-secondary); font-size: 12px; font-weight: 750; letter-spacing: 0.035em; }
  .footer-col p { margin: 0; font-size: 12px; line-height: 1.75; }
  .footer-signoff { display: flex; align-items: center; gap: 8px; margin-top: 28px; color: var(--muted); font: 10px/1.5 var(--mono); letter-spacing: 0.08em; }
  .footer-signoff .brand-mark { width: 7px; height: 7px; margin-right: 6px; box-shadow: 10px 0 0 var(--muted); }

  @media (max-width: 860px) {
    .header-grid { grid-template-columns: 1fr; gap: 28px; }
    .audio-facts { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 28px; padding: 20px 0 0; border-top: 1px solid var(--line); border-left: 0; }
    .facts-title { grid-column: 1 / -1; }
    .brand-sub { display: none; }
    .sec-sub { max-width: 52ch; }
  }

  @media (max-width: 640px) {
    main { padding: 18px 14px 44px; }
    .masthead { gap: 14px; padding-bottom: 16px; }
    .generated { width: 100%; }
    .masthead-side { gap: 8px; }
    .header-grid { padding: 24px 0 20px; }
    h1 { font-size: 21px; }
    .hero { margin-top: 18px; }
    .hero-value { font-size: 56px; }
    .hero-danger .hero-value { font-size: 34px; }
    .hero-detail { padding-left: 10px; font-size: 12px; }
    .verdict-desc { font-size: 14px; }
    .audio-facts { gap: 0 18px; }
    .meta-item { display: block; }
    .meta-item .mv { margin-top: 2px; text-align: left; }
    .toc-shell { margin-right: -14px; margin-left: -14px; padding: 8px 14px; }
    .toc-shell nav { overflow-x: auto; scrollbar-width: thin; }
    .toc { flex-wrap: nowrap; width: max-content; }
    .toc a { min-height: 44px; padding: 9px 14px; }
    section { margin-top: 28px; scroll-margin-top: 78px; }
    .sec-head { display: block; }
    .sec-sub { display: block; margin: 4px 0 0; text-align: left; }
    .card { padding: 16px; border-radius: 12px; }
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .kpi.kpi-primary { grid-column: 1 / -1; }
    .kpi { padding: 14px; }
    .kpi .v { font-size: 23px; }
    .table-wrap { margin-right: -16px; margin-left: -16px; padding: 0 16px; }
    table.tbl { font-size: 12px; }
    table.tbl th, table.tbl td { padding: 10px; }
    .kv-table td:first-child { width: auto; }
    .toolbar { align-items: stretch; gap: 12px; }
    .toolbar-group:first-child { display: grid; grid-template-columns: 1fr; width: 100%; gap: 6px; }
    .toolbar-group:last-child { width: 100%; gap: 8px 14px; }
    .toolbar label { min-height: 44px; }
    .toolbar-group:first-child label { display: grid; grid-template-columns: 1fr auto; gap: 2px 10px; white-space: normal; }
    .toolbar-group:first-child input[type="range"] { grid-column: 1 / -1; grid-row: 2; width: 100%; height: 32px; }
    .toolbar-group:first-child .val { grid-column: 2; grid-row: 1; text-align: right; }
    .btn { min-height: 44px; padding: 9px 14px; }
    .chart-meta { align-items: stretch; }
    .readout { width: 100%; min-width: 0; }
    .chartwrap { height: 320px; }
    .bands { grid-template-columns: 1fr; gap: 0; }
    .band-card + .band-card { border-top: 1px solid var(--line); }
    .footer-grid { grid-template-columns: 1fr; gap: 22px; }
  }

  @media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    *, *::before, *::after { transition-duration: 0.01ms !important; }
  }

  @media print {
    :root { --bg: #ffffff; --surface: #ffffff; --surface-subtle: #f5f9fb; --fg: #363e40; --fg-secondary: #46585f; --muted: #566d7a; }
    body { background: #ffffff; color: #363e40; font-size: 12px; }
    main { max-width: none; padding: 0; }
    .toc-shell, #btn-print, .toolbar { display: none; }
    .header-grid { grid-template-columns: minmax(0, 1fr) 260px; }
    .hero-value { font-size: 58px; }
    .card, .conf-details { box-shadow: none; }
    section { break-inside: avoid; }
    .chartwrap { height: 320px; }
    a { color: inherit; text-decoration: none; }
  }
</style>
</head>
<body>
<main>
  <header class="report-header">
    <div class="masthead">
      <div class="brand" aria-label="DSH BPM 音频速度分析">
        <span class="brand-mark" aria-hidden="true"></span>
        <span>DSH / BPM</span>
        <span class="brand-sub">AUDIO TEMPO ANALYSIS</span>
      </div>
      <div class="masthead-side">
        <span class="generated">${esc(formatUtc(generatedAt))}</span>
        <button id="btn-print" type="button" class="btn btn-primary">打印 / 保存 PDF</button>
      </div>
    </div>

    <div class="header-grid">
      <div class="header-main">
        <div class="file-label">分析文件</div>
        <h1>${esc(result.file.name)}</h1>
        <div class="hero hero-${esc(heroTone)}">
          <span class="hero-value">${esc(heroValue)}</span>${heroUnit !== '' ? `<span class="hero-unit">${esc(heroUnit)}</span>` : ''}${heroDetail !== null ? `<span class="hero-detail">${esc(heroDetail)}</span>` : ''}
        </div>
        <div class="hero-chips">
          ${heroChips.map((chip) => `<span class="badge ${esc(chip.tone)}${chip.tone === 'muted' ? ' plain' : ''}">${esc(chip.text)}</span>`).join('\n          ')}
        </div>
        <p class="verdict-desc">${esc(verdictSummary(result.tempo))}</p>
      </div>

      <aside class="audio-facts" aria-label="音频与分析概况">
        <div class="facts-title">音频与分析概况</div>
        <div class="meta-item"><div class="mk">音频时长</div><div class="mv">${esc(clock(result.audio.durationSec))}</div></div>
        <div class="meta-item"><div class="mk">采样规格</div><div class="mv">${esc(intFmt(result.audio.sampleRate))} Hz / ${esc(result.audio.channels)} ch</div></div>
        <div class="meta-item"><div class="mk">封装格式</div><div class="mv">${esc(formatLine)}</div></div>
        <div class="meta-item"><div class="mk">分析窗口</div><div class="mv">${esc(intFmt(result.tempo.windows))} 个</div></div>
        <div class="meta-item"><div class="mk">处理耗时</div><div class="mv">${esc(intFmt(result.timings.totalMs))} ms</div></div>
      </aside>
    </div>
    ${result.resolution !== null && result.resolution !== undefined
      ? `<div class="warn-banner"><strong>击打密度超出可靠测量范围：</strong>`
        + `检出 ${esc(result.resolution.onsetPerSec)} 个/秒的击打（常见曲目为 2–6），`
        + `最佳网格对齐比仅 ${esc(result.resolution.bestAlignment)}（正常应 ≥ 5）。`
        + `每拍时长已接近分析窗口的时间分辨率，任何网格都无法稳定对齐，上面的 BPM 不可用。`
        + (Array.isArray(result.resolution.alternatives) && result.resolution.alternatives.length > 0
          ? `建议按检测到的主脉冲制谱：<strong>${esc(result.resolution.alternatives[0])} BPM</strong>`
            + `（或 ${esc(result.resolution.alternatives.slice(1).join(' / '))}）。`
          : '')
        + `</div>`
      : ''}
  </header>

  ${confidenceLine}
  ${truncationNote}
  <div class="toc-shell">${tocHtml}</div>

${sectionsHtml}

  <footer>
    <div class="footer-grid">
      <div class="footer-col">
        <h3>数据独立性声明</h3>
        <p>报告生成于 <code>${esc(generatedAt)}</code>。全部测速与相位结论均仅源自解码后的音频样本；外部 ADOFAI 谱面若提供，仅用于事后核对，不进入任何运算流程。</p>
      </div>
      <div class="footer-col">
        <h3>算法参数与性能开销</h3>
        <p>窗长 <code>${esc(result.settings.windowSec)} s</code> · 步长 <code>${esc(result.settings.stepSec)} s</code> · 容差 <code>${esc(result.settings.tolerance)}</code> · Hop <code>${esc(result.audio.hop)}</code> · 自相关区间 <code>${esc(result.settings.minBpm)}–${esc(result.settings.maxBpm)} BPM</code>。<br>阶段耗时：解码 <code>${esc(intFmt(result.timings.decodeMs))} ms</code> / 频谱分析 <code>${esc(intFmt(result.timings.analyzeMs))} ms</code> / 曲线构建 <code>${esc(intFmt(result.timings.curveMs))} ms</code> / 总计 <code>${esc(intFmt(result.timings.totalMs))} ms</code>。</p>
      </div>
      <div class="footer-col">
        <h3>已知方法学限制</h3>
        <p>短于 15 秒的变速片段会被过滤；八度折叠会归并真实的 2:1 变速；低频带相位精度受 STFT 窗长限制，低于全频带。</p>
      </div>
    </div>
    <div class="footer-signoff"><span class="brand-mark" aria-hidden="true"></span>DSH / BPM · 离线自包含分析报告</div>
  </footer>
</main>

<script id="payload" type="application/json">${payload}</script>
<script>
(function () {
  var D = JSON.parse(document.getElementById('payload').textContent);
  var NS = 'http://www.w3.org/2000/svg';
  var H = 360;
  var BPM_TOP = 10, BPM_H = 212;
  var WAVE_TOP = 234, WAVE_H = 116;

  var chartWrap = document.getElementById('chartwrap');
  var chart = document.getElementById('chart');
  var axisSvg = document.getElementById('axis');
  var startInput = document.getElementById('start');
  var winInput = document.getElementById('win');
  var rawInput = document.getElementById('raw');
  var x2Input = document.getElementById('x2');
  var startLabel = document.getElementById('startv');
  var winLabel = document.getElementById('winv');
  var readoutEl = document.getElementById('readout');
  var btnFull = document.getElementById('btn-full');
  var btnReset = document.getElementById('btn-reset');

  var fullSpan = Math.max(10, Math.ceil(D.audio.durationSec || 60));
  winInput.max = String(Math.max(180, fullSpan));
  startInput.max = String(Math.max(0, (D.audio.durationSec || 0) - 5).toFixed(1));

  function mk(tag, attrs) {
    var element = document.createElementNS(NS, tag);
    for (var key in attrs) element.setAttribute(key, attrs[key]);
    return element;
  }

  function clock(t) {
    var sec = Math.max(0, Math.round(t));
    var m = Math.floor(sec / 60);
    var s = sec - m * 60;
    return m + ':' + String(s).padStart(2, '0');
  }

  function pickStep(span) {
    var steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    for (var i = 0; i < steps.length; i++) {
      if (span / steps[i] <= 10) return steps[i];
    }
    return 1200;
  }

  function render() {
    var W = Math.max(480, Math.round(chartWrap.clientWidth || 1000));
    chart.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    axisSvg.setAttribute('viewBox', '0 0 ' + W + ' 24');

    var start = parseFloat(startInput.value) || 0;
    var win = parseFloat(winInput.value) || 60;
    var showRaw = rawInput.checked;
    var scale = x2Input.checked ? 2 : 1;
    var end = Math.min(D.audio.durationSec, start + win);
    var span = Math.max(0.5, end - start);
    chart.innerHTML = '';

    function x(t) { return ((t - start) / span) * W; }

    // ---- segment bands behind the curve ----
    D.tempo.segments.forEach(function (segment) {
      var x0 = Math.max(0, x(segment.startSec));
      var x1 = Math.min(W, x(segment.endSec));
      if (x1 <= x0) return;
      var tone = segment.label === 'main'
        ? 'var(--accent)'
        : (segment.label === 'other' ? 'var(--danger)' : 'var(--warn)');
      chart.appendChild(mk('rect', {
        x: x0, y: BPM_TOP, width: x1 - x0, height: BPM_H,
        fill: tone, opacity: segment.label === 'main' ? 0.05 : 0.1,
      }));
    });

    // ---- BPM scale ----
    // The range must cover the CURVE, not only the segments. A continuous-change
    // track has no segments at all — there are no plateaus to list — so ranging
    // from the segments alone fell back to the default 80..180 and drew a 67..324
    // curve entirely outside the viewport: the chart looked like it had vanished.
    // Steady tracks hid this because their segments happened to bracket the curve.
    var values = D.tempo.segments.map(function (segment) {
      return (segment.equivalentBpm || segment.bpm) * scale;
    }).filter(function (v) { return isFinite(v) && v > 0; });
    D.series.curve.forEach(function (point) {
      if (point.t >= start && point.t <= end && isFinite(point.bpm) && point.bpm > 0) {
        values.push(point.bpm * scale);
      }
    });
    if (showRaw) {
      D.series.curve.forEach(function (point) {
        if (point.t >= start && point.t <= end && isFinite(point.folded)) {
          values.push(point.folded * scale);
        }
      });
    }
    var lo = values.length ? Math.min.apply(null, values) : 80 * scale;
    var hi = values.length ? Math.max.apply(null, values) : 180 * scale;
    var pad = Math.max(6 * scale, (hi - lo) * 0.22);
    lo = Math.max(0, lo - pad);
    hi = hi + pad;
    if (hi - lo < 12 * scale) {
      hi += 6 * scale;
      lo = Math.max(0, lo - 6 * scale);
    }
    function yb(bpm) {
      return BPM_TOP + BPM_H - ((bpm - lo) / (hi - lo)) * (BPM_H - 18) - 8;
    }

    var tickSpan = hi - lo;
    var tick = tickSpan > 200 ? 50 : tickSpan > 80 ? 20 : tickSpan > 35 ? 10 : 5;
    for (var b = Math.ceil(lo / tick) * tick; b <= hi; b += tick) {
      var ty = yb(b);
      chart.appendChild(mk('line', {
        x1: 0, x2: W, y1: ty, y2: ty,
        stroke: 'var(--line)', 'stroke-width': 1, 'stroke-dasharray': '3 3',
      }));
      var labelY = ty < BPM_TOP + 14 ? ty + 12 : ty - 4;
      var label = mk('text', {
        x: 8, y: labelY, fill: 'var(--muted)',
        'font-size': 11, 'font-family': 'var(--mono)',
      });
      label.textContent = Math.round(b) + ' BPM';
      chart.appendChild(label);
    }

    // ---- raw sliding-window readings (measurement process, not verdict) ----
    if (showRaw) {
      var rawPath = '', pen = false;
      D.series.curve.forEach(function (point) {
        if (point.t < start || point.t > end) return;
        var value = point.folded;
        if (value === null || value === undefined) { pen = false; return; }
        rawPath += (pen ? 'L' : 'M') + x(point.t).toFixed(1) + ' ' + yb(value * scale).toFixed(1) + ' ';
        pen = true;
      });
      if (rawPath !== '') {
        chart.appendChild(mk('path', {
          d: rawPath, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 1.25, opacity: 0.38,
        }));
      }
    }

    // ---- main line: the per-window readings ----
    // One source for both the drawing and the pointer readout, or they disagree:
    // the staircase used segments[].equivalentBpm (87.57 for Until Debut) while
    // the hover snapped to curve[].bpm (175 / 88), so with x2 on the marker sat
    // a full octave above the line it was supposed to be on.
    //
    // The per-window readings are the honest source anyway — they are what was
    // actually measured at each moment. Segments stay as background bands and as
    // the table, which is where an aggregate belongs.
    var mainSeries = [];
    D.series.curve.forEach(function (point) {
      if (point.t < start || point.t > end) return;
      var value = point.bpm;
      if (value === null || value === undefined || !isFinite(value)) return;
      mainSeries.push({ t: point.t, bpm: value });
    });

    var stepPath = '', pen = false;
    mainSeries.forEach(function (point) {
      stepPath += (pen ? 'L' : 'M') + x(point.t).toFixed(1) + ' ' + yb(point.bpm * scale).toFixed(1) + ' ';
      pen = true;
    });
    if (stepPath !== '') {
      chart.appendChild(mk('path', {
        d: stepPath, fill: 'none', stroke: 'var(--series-main)', 'stroke-width': 2.5, 'stroke-linejoin': 'miter',
      }));
    }

    // ---- waveform on the same time axis ----
    var midY = WAVE_TOP + WAVE_H / 2;
    var halfHeight = (WAVE_H / 2) * 0.88;
    var wave = D.series.wave;
    var columns = [];
    for (var px = 0; px < W; px++) {
      var t0 = start + (px / W) * span;
      var t1 = start + ((px + 1) / W) * span;
      var i0 = Math.max(0, Math.floor(t0 * wave.hz));
      var i1 = Math.min(wave.values.length, Math.ceil(t1 * wave.hz));
      var peak = 0;
      for (var i = i0; i < i1; i++) {
        if (wave.values[i] > peak) peak = wave.values[i];
      }
      columns.push(peak);
    }
    var maxPeak = 1e-6;
    for (var c = 0; c < columns.length; c++) {
      if (columns[c] > maxPeak) maxPeak = columns[c];
    }
    var up = '', down = '';
    for (var p = 0; p < W; p++) {
      var v = columns[p] / maxPeak;
      up += (p === 0 ? 'M' : 'L') + p + ' ' + (midY - v * halfHeight).toFixed(1) + ' ';
    }
    for (var q = W - 1; q >= 0; q--) {
      var w = columns[q] / maxPeak;
      down += 'L' + q + ' ' + (midY + w * halfHeight).toFixed(1) + ' ';
    }
    chart.appendChild(mk('line', {
      x1: 0, x2: W, y1: WAVE_TOP - 1, y2: WAVE_TOP - 1, stroke: 'var(--line)', 'stroke-width': 1,
    }));
    chart.appendChild(mk('path', { d: up + down + 'Z', fill: 'var(--wave)', opacity: 0.85 }));
    var waveTag = mk('text', {
      x: 8, y: WAVE_TOP + 14, fill: 'var(--muted)', 'font-size': 10.5,
    });
    waveTag.textContent = '波形包络';
    chart.appendChild(waveTag);

    // ---- time axis ----
    axisSvg.innerHTML = '';
    var stepSeconds = pickStep(span);
    for (var t = Math.ceil(start / stepSeconds) * stepSeconds; t <= end; t += stepSeconds) {
      var px2 = x(t);
      if (px2 < 0 || px2 > W - 34) continue;
      axisSvg.appendChild(mk('line', {
        x1: px2, x2: px2, y1: 0, y2: 5, stroke: 'var(--line-strong)', 'stroke-width': 1,
      }));
      var text = mk('text', {
        x: px2 + 3, y: 17, fill: 'var(--muted)',
        'font-size': 11, 'font-family': 'var(--mono)',
      });
      text.textContent = clock(t);
      axisSvg.appendChild(text);
    }

    // ---- window readout ----
    var inWindow = [];
    D.series.curve.forEach(function (point) {
      if (point.t >= start && point.t <= end && point.folded !== null && point.folded !== undefined) {
        inWindow.push(point.folded * scale);
      }
    });
    var readout = '视窗 ' + clock(start) + ' – ' + clock(end);
    if (inWindow.length > 0) {
      var sorted = inWindow.slice().sort(function (a, b) { return a - b; });
      var median = sorted[Math.floor(sorted.length / 2)];
      var sum = 0;
      inWindow.forEach(function (value) { sum += (value - median) * (value - median); });
      var sd = Math.sqrt(sum / inWindow.length);
      readout += ' · 中位数 ' + median.toFixed(2) + ' BPM · 标准差 ' + sd.toFixed(2) + ' BPM';
    }
    readoutEl.textContent = readout;
    startLabel.textContent = clock(start);
    winLabel.textContent = Math.round(win) + ' s';

    // ---- pointer readout -------------------------------------------------
    // Hovering or tapping the plot should answer "what is the value here?"
    // without the reader measuring pixels against gridlines. The crosshair
    // follows the pointer for the TIME, and snaps to the nearest curve sample
    // for the VALUE — the curve is what has a reading; an arbitrary y between
    // gridlines does not.
    var crosshair = mk('line', {
      x1: 0, x2: 0, y1: BPM_TOP, y2: BPM_TOP + BPM_H,
      stroke: 'var(--accent)', 'stroke-width': 1, 'stroke-dasharray': '4 3',
      opacity: 0, 'pointer-events': 'none',
    });
    var hoverDot = mk('circle', {
      r: 4, fill: 'var(--series-main)', stroke: 'var(--plot-label-halo)', 'stroke-width': 1.5,
      opacity: 0, 'pointer-events': 'none',
    });
    chart.appendChild(crosshair);
    chart.appendChild(hoverDot);

    function clearHover() {
      crosshair.setAttribute('opacity', '0');
      hoverDot.setAttribute('opacity', '0');
      readoutEl.textContent = readout;
    }

    function handlePointer(ev) {
      var rect = chart.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      var px = ((ev.clientX - rect.left) / rect.width) * W;
      if (px < 0 || px > W) { clearHover(); return; }
      var tAt = start + (px / W) * span;
      if (tAt < start || tAt > end) { clearHover(); return; }

      var nearest = null;
      var bestGap = Infinity;
      mainSeries.forEach(function (point) {
        var gap = Math.abs(point.t - tAt);
        if (gap < bestGap) { bestGap = gap; nearest = point; }
      });

      crosshair.setAttribute('x1', px);
      crosshair.setAttribute('x2', px);
      crosshair.setAttribute('opacity', '0.85');

      if (nearest !== null) {
        var value = nearest.bpm * scale;
        hoverDot.setAttribute('cx', x(nearest.t));
        hoverDot.setAttribute('cy', yb(value));
        hoverDot.setAttribute('opacity', '1');
        // State the sampling gap: a reading taken 2 s away is not the value at
        // the pointer, and saying so keeps the number honest.
        var gapText = bestGap >= 0.5 ? '（最近采样点 ' + clock(nearest.t) + '）' : '';
        readoutEl.textContent = clock(tAt) + ' · ' + value.toFixed(1) + ' BPM' + gapText;
      } else {
        hoverDot.setAttribute('opacity', '0');
        readoutEl.textContent = clock(tAt) + ' · 该处无读数';
      }
    }

    // Assignment, not addEventListener: render() runs on every control change,
    // and stacked listeners would fire once per past render.
    chart.onpointermove = handlePointer;
    chart.onpointerdown = handlePointer;
    chart.onpointerleave = clearHover;
    chart.onpointercancel = clearHover;
  }

  [startInput, winInput, rawInput, x2Input].forEach(function (el) {
    el.addEventListener('input', render);
  });
  btnFull.addEventListener('click', function () {
    startInput.value = '0';
    winInput.value = String(fullSpan);
    render();
  });
  btnReset.addEventListener('click', function () {
    startInput.value = '0';
    winInput.value = '60';
    rawInput.checked = false;
    x2Input.checked = false;
    render();
  });

  document.getElementById('btn-print').addEventListener('click', function () {
    window.print();
  });

  var tocLinks = Array.prototype.slice.call(document.querySelectorAll('.toc a'));
  function setCurrentSection(id) {
    tocLinks.forEach(function (link) {
      if (link.getAttribute('href') === '#' + id) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  }
  tocLinks.forEach(function (link) {
    link.addEventListener('click', function () {
      setCurrentSection(link.getAttribute('href').slice(1));
    });
  });
  var reportSections = Array.prototype.slice.call(document.querySelectorAll('section[id]'));
  function updateCurrentSection() {
    if (tocLinks.length === 0) return;
    var currentId = reportSections.length > 0 ? reportSections[0].id : '';
    reportSections.forEach(function (section) {
      if (section.getBoundingClientRect().top <= 180) currentId = section.id;
    });
    setCurrentSection(currentId);
  }
  window.addEventListener('scroll', updateCurrentSection, { passive: true });
  window.addEventListener('resize', updateCurrentSection);
  updateCurrentSection();

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(render).observe(chartWrap);
  } else {
    window.addEventListener('resize', render);
  }
  render();
})();
</script>
</body>
</html>`
}
