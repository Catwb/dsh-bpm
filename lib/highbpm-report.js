/**
 * Standalone HTML report for the HIGH-BPM engine (`bpm_analyze_highbpm`).
 *
 * Self-contained: inline CSS only, no external font/script/image. It answers
 * the two things a chart author needs from this engine: which BPM layers exist
 * and which stretch of the track is confirmed steady. When a leading unsteady
 * stretch is present, its coarse BPM range is drawn as a range bar so the gap is
 * visible on the page instead of only hidden in `chartReady.note`.
 */

function esc(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]))
}

function clock(seconds) {
  const total = Number(seconds)
  if (!Number.isFinite(total) || total < 0) return '—'
  const rounded = Math.round(total)
  const m = Math.floor(rounded / 60)
  return m + ':' + String(rounded - m * 60).padStart(2, '0')
}

function fmt(value, digits = 2) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return '—'
  return Number(n.toFixed(digits)).toString()
}

function pct(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value) * 100) + '%' : '—'
}

/**
 * @param {object} result - full value returned by analyzeHighBpm() (series optional)
 * @param {{generatedAt?: string}} meta
 * @returns {string} complete HTML document
 */
export function renderHighBpmReport(result, meta = {}) {
  const file = result.file || {}
  const audio = result.audio || {}
  const tempo = result.tempo || {}
  const engine = result.engine || {}
  const ready = result.chartReady || null
  const timings = result.timings || {}
  const candidates = Array.isArray(tempo.candidates) ? tempo.candidates : []
  const byScale = Array.isArray(tempo.candidatesByScale) ? tempo.candidatesByScale : []
  const sections = Array.isArray(tempo.sections) ? tempo.sections : []
  const leadIn = tempo.leadInRange || null
  const scoped = ready !== null && sections.length === 1 && sections[0].pulseFamilyMatch === true
  const steady = scoped ? sections[0] : null
  const isMulti = ready !== null && ready.mode === 'multi-tempo' && sections.length > 1
  const generatedAt = String(meta.generatedAt || new Date().toISOString()).replace('T', ' ').slice(0, 19) + ' UTC'

  // ---- hero -------------------------------------------------------------
  let heroValue = '—'
  let heroLabel = ''
  let heroUnit = ''
  let heroDetail = ''
  if (result.ok !== true || ready === null) {
    heroValue = '未测出'
    heroLabel = '速度'
    heroDetail = tempo.note || '没有找到可用的调制峰'
  } else if (isMulti) {
    heroValue = String(sections.length)
    heroLabel = '结构段'
    heroUnit = '段'
    heroDetail = '每段速率只对该段有效'
  } else if (scoped) {
    heroValue = fmt(ready.bpm)
    heroLabel = '稳态段 BPM'
    heroUnit = 'BPM'
    heroDetail = 'offset ' + (ready.offsetMs === null || ready.offsetMs === undefined ? '—' : ready.offsetMs + ' ms')
      + ' · ' + clock(steady.startSec) + '–' + clock(steady.endSec)
  } else if (ready !== null) {
    heroValue = fmt(ready.bpm)
    heroLabel = '整曲主读数'
    heroUnit = 'BPM'
    heroDetail = 'offset ' + (ready.offsetMs === null || ready.offsetMs === undefined ? '—' : ready.offsetMs + ' ms')
  }

  const warning = scoped
    ? '<div class="banner"><strong>整曲不能按单一速度处理。</strong> 可确认的连续稳态段只有 <strong>'
      + clock(steady.startSec) + '–' + clock(steady.endSec) + '</strong>（覆盖 ' + pct(tempo.sectionCoverage) + '）。'
      + '开头约 ' + Math.round(steady.startSec) + ' 秒未被稳态段覆盖，可能含变速；<strong>BPM 与 offset 只对该稳态段有效</strong>，'
      + '不能从 0 秒起按这个速度铺满全曲。</div>'
    : ''

  const rangeCard = leadIn !== null && scoped
    ? '<section class="range-card" id="bpm-range">'
      + '<div class="eyebrow">开头未确认段 · BPM 区间（粗测）</div>'
      + '<div class="range-row">'
      + '<div class="range-end"><div class="range-num">约 ' + esc(leadIn.bpmLow) + '</div><div class="range-cap">下限 · ' + clock(leadIn.observedFromSec) + ' 起可测</div></div>'
      + '<div class="range-mid"><div class="range-bar"></div><div class="range-arrow">加速 →</div></div>'
      + '<div class="range-end right"><div class="range-num">' + esc(leadIn.bpmHigh) + '</div><div class="range-cap">上限 = 稳态段速率</div></div>'
      + '</div>'
      + '<p class="range-note">短时 onset 包络自相关（1.5 秒窗，强弱阈值 0.4）给出的<strong>大致区间</strong>，不是逐档测量；'
      + 'onset 周期对倍频层不敏感，区间端点只用于说明「这一段在加速、跨了多大范围」，不要当作每个时刻的 BPM。</p>'
      + '</section>'
    : ''

  // ---- KPI cards --------------------------------------------------------
  let cards = ''
  if (steady !== null) {
    cards = '<div class="cards">'
      + '<div class="card primary"><div class="k">稳态段 BPM</div><div class="v">' + esc(fmt(steady.bpm)) + '</div><div class="d">' + clock(steady.startSec) + '–' + clock(steady.endSec) + '</div></div>'
      + '<div class="card"><div class="k">offset（稳态段）</div><div class="v">' + esc(steady.offsetMs === null || steady.offsetMs === undefined ? '—' : steady.offsetMs + ' ms') + '</div><div class="d">该段自己的相位；不能套到 0 秒</div></div>'
      + '<div class="card"><div class="k">段覆盖</div><div class="v">' + esc(pct(tempo.sectionCoverage)) + '</div><div class="d">' + esc(fmt(steady.durationSec, 1)) + ' 秒 / ' + esc(fmt(audio.durationSec, 1)) + ' 秒</div></div>'
      + '<div class="card"><div class="k">窗口命中率</div><div class="v">' + esc(pct(steady.hitRate)) + '</div><div class="d">有候选的窗口落在同脉冲族内的比例</div></div>'
      + '</div>'
  } else if (ready !== null) {
    cards = '<div class="cards">'
      + '<div class="card primary"><div class="k">主读数 BPM</div><div class="v">' + esc(fmt(ready.bpm)) + '</div><div class="d">高速引擎整曲候选第一层</div></div>'
      + '<div class="card"><div class="k">offset</div><div class="v">' + esc(ready.offsetMs === null || ready.offsetMs === undefined ? '—' : ready.offsetMs + ' ms') + '</div><div class="d">与主读数同层</div></div>'
      + '<div class="card"><div class="k">整曲时长</div><div class="v">' + esc(clock(audio.durationSec)) + '</div><div class="d">' + esc(file.format || '') + ' · ' + esc(audio.sampleRate) + ' Hz</div></div>'
      + '<div class="card"><div class="k">分段覆盖</div><div class="v">' + esc(pct(tempo.sectionCoverage)) + '</div><div class="d">低于 60% 不退单值，只列候选</div></div>'
      + '</div>'
  }

  // ---- sections table ---------------------------------------------------
  let sectionsHtml = ''
  if (sections.length > 0) {
    const rows = sections.map((s) => {
      const cands = Array.isArray(s.candidates) && s.candidates.length > 0
        ? s.candidates.slice(0, 5).map((c) => esc(c.bpm) + ' <span class="muted">(' + esc(c.hitRate) + ')</span>').join('　')
        : '—'
      const hit = s.hitRate === undefined || s.hitRate === null ? '—' : pct(s.hitRate)
      return '<tr><td>' + esc(clock(s.startSec)) + ' – ' + esc(clock(s.endSec)) + '</td>'
        + '<td class="num"><strong>' + esc(fmt(s.bpm)) + '</strong></td>'
        + '<td class="num">' + esc(s.offsetMs === null || s.offsetMs === undefined ? '—' : s.offsetMs + ' ms') + '</td>'
        + '<td class="num">' + esc(fmt(s.durationSec, 1)) + ' s</td>'
        + '<td class="num">' + esc(hit) + '</td>'
        + '<td>' + cands + '</td></tr>'
    }).join('')
    sectionsHtml = '<section class="block"><h2>稳态段</h2>'
      + '<div class="table-wrap"><table><thead><tr><th>时段</th><th class="num">主层 BPM</th><th class="num">offset</th><th class="num">时长</th><th class="num">窗口命中率</th><th>该段候选层（命中率）</th></tr></thead>'
      + '<tbody>' + rows + '</tbody></table></div>'
      + '<p class="footnote">段边界按分析窗口中心计，精度受窗口宽度约束。主层只是证据最强的一层，不一定等于谱面 BPM。</p></section>'
  }

  // ---- candidate tables -------------------------------------------------
  let byScaleHtml = ''
  if (byScale.length > 0) {
    byScaleHtml = '<div class="table-wrap"><table><thead><tr><th>区间 BPM</th><th class="num">候选 BPM</th><th class="num">offset</th><th class="num">相位集中度</th></tr></thead><tbody>'
      + byScale.map((c) => '<tr><td>' + esc(c.rangeLowBpm) + '–' + esc(c.rangeHighBpm) + '</td><td class="num">' + esc(c.bpm) + '</td><td class="num">' + esc(c.offsetMs) + ' ms</td><td class="num">' + esc(c.phaseConcentration) + '</td></tr>').join('')
      + '</tbody></table></div>'
  }

  let relationsHtml = ''
  if (!isMulti && ready !== null && typeof ready.bpm === 'number') {
    const relations = [
      [1, '×1（主读数）'], [2, '×2'], [0.5, '×1/2'], [1.5, '×3/2'],
      [2 / 3, '×2/3'], [4 / 3, '×4/3'], [0.75, '×3/4'], [3, '×3'],
    ]
    const rows = []
    for (const [ratio, label] of relations) {
      const target = ready.bpm * ratio
      let best = null
      for (const c of candidates) {
        if (Math.abs(c.bpm / target - 1) > 0.02) continue
        if (best === null || c.phaseConcentration > best.phaseConcentration) best = c
      }
      if (best === null) continue
      rows.push('<tr' + (ratio === 1 ? ' class="hl"' : '') + '><td>' + esc(label) + '</td><td class="num">' + esc(best.bpm) + '</td><td class="num">' + esc(best.offsetMs) + ' ms</td><td class="num">' + esc(best.phaseConcentration) + '</td></tr>')
    }
    if (rows.length > 0) {
      relationsHtml = '<div class="table-wrap"><table><thead><tr><th>关系</th><th class="num">BPM</th><th class="num">offset</th><th class="num">相位集中度</th></tr></thead><tbody>'
        + rows.join('') + '</tbody></table></div>'
    }
  }

  const candidateIntro = '<section class="block"><h2>候选层</h2>'
    + '<p class="footnote">音频测出的是脉冲频率，谱面 BPM 由作者设定，两者可能相差整数倍。相位集中度衡量这一层对得多齐，<strong>不代表哪一层是对的</strong>；请对照谱面选层。</p>'
    + (byScale.length > 0 ? '<h3>按速度区间（每档证据最强的两层）</h3>' + byScaleHtml : '')
    + (relationsHtml !== '' ? '<h3>相对主读数的整数倍</h3>' + relationsHtml : '')
    + '</section>'

  const details = '<section class="block"><h2>引擎信息</h2><div class="kv">'
    + '<div><span>引擎</span><b>high-bpm（0.726 ms 包络 + 调制谱）</b></div>'
    + '<div><span>包络 hop / 帧长</span><b>' + esc(engine.envelopeHopMs) + ' ms / ' + esc(engine.frameMs) + ' ms</b></div>'
    + '<div><span>带通</span><b>' + esc((engine.bandHz || []).join('–')) + ' Hz</b></div>'
    + '<div><span>窗口 / 步进</span><b>' + esc(engine.windowSec) + ' s / 1 s</b></div>'
    + '<div><span>检出峰</span><b>' + esc(engine.peakCount) + ' 个（' + esc(engine.peakDensityPerSec) + ' 个/秒）</b></div>'
    + '<div><span>音频</span><b>' + esc(audio.sampleRate) + ' Hz · ' + esc(audio.channels) + ' 声道 · ' + esc(fmt(audio.durationSec, 1)) + ' s</b></div>'
    + '<div><span>耗时</span><b>解码 ' + esc(timings.decodeMs) + ' ms · 总计 ' + esc(timings.totalMs) + ' ms</b></div>'
    + '</div></section>'

  const note = typeof tempo.note === 'string' && tempo.note !== ''
    ? '<p class="note">' + esc(tempo.note) + '</p>'
    : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>高速速度分析报告 — ${esc(file.name)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f5f9fb; --surface: #ffffff; --subtle: #eef3f5; --fg: #363e40; --fg2: #46585f;
    --muted: #566d7a; --line: #d6dfe3; --line-strong: #b8c5cc; --accent: #715400;
    --accent-bg: #fff5d6; --gold: #ffca34; --navy: #12141f; --danger: #a43d48;
    --mono: ui-monospace, "Cascadia Code", "SFMono-Regular", Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f111a; --surface: #171a26; --subtle: #1d2230; --fg: #edf2f4; --fg2: #cbd6da;
      --muted: #a2b3bd; --line: #343b4a; --line-strong: #4c5665; --accent: #ffca34;
      --accent-bg: #342f1c; --gold: #ffca34; --navy: #ffca34; --danger: #ffa3ab;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.65 var(--sans); -webkit-font-smoothing: antialiased; }
  main { max-width: 1040px; margin: 0 auto; padding: 28px 28px 56px; }
  .masthead { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding-bottom: 14px; border-bottom: 1px solid var(--line); }
  .brand { font: 700 12px/1 var(--mono); letter-spacing: .08em; color: var(--navy); }
  .brand span { color: var(--muted); font-weight: 500; margin-left: 8px; }
  .stamp { font: 12px/1 var(--mono); color: var(--muted); }
  h1 { margin: 22px 0 4px; font-size: clamp(22px, 3.4vw, 34px); line-height: 1.2; letter-spacing: -.02em; overflow-wrap: anywhere; }
  .meta { margin: 0 0 18px; color: var(--muted); font-size: 13px; }
  .hero { background: var(--surface); border: 1px solid var(--line); border-radius: 16px; padding: 24px 28px; box-shadow: 0 8px 28px rgba(18,20,31,.045); margin-bottom: 14px; }
  .hero-label { font: 700 11px/1 var(--mono); letter-spacing: .12em; color: var(--muted); text-transform: uppercase; }
  .hero-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; margin-top: 6px; }
  .hero-value { font: 800 clamp(46px, 8vw, 74px)/1 var(--mono); letter-spacing: -.04em; color: var(--navy); }
  .hero-unit { font: 700 15px/1 var(--mono); color: var(--muted); letter-spacing: .05em; }
  .hero-detail { margin-top: 8px; color: var(--fg2); font-size: 14px; }
  .banner { margin: 12px 0; padding: 13px 18px; border-left: 4px solid var(--gold); border-radius: 0 10px 10px 0; background: var(--accent-bg); color: var(--fg); font-size: 14px; }
  .range-card { margin: 14px 0; padding: 20px 24px 18px; border: 1px solid var(--line-strong); border-radius: 16px; background: var(--surface); }
  .eyebrow { font: 700 11px/1 var(--mono); letter-spacing: .1em; color: var(--muted); text-transform: uppercase; }
  .range-row { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: 18px; margin: 14px 0 8px; }
  .range-num { font: 800 clamp(28px, 4.6vw, 42px)/1 var(--mono); letter-spacing: -.03em; color: var(--navy); white-space: nowrap; }
  .range-cap { margin-top: 6px; font-size: 12px; color: var(--muted); }
  .range-end.right { text-align: right; }
  .range-end.right .range-cap { text-align: right; }
  .range-mid { position: relative; min-width: 60px; }
  .range-bar { height: 10px; border-radius: 999px; background: linear-gradient(90deg, var(--muted), var(--gold)); opacity: .85; }
  .range-arrow { margin-top: 8px; text-align: center; font: 700 11px/1 var(--mono); letter-spacing: .08em; color: var(--muted); }
  .range-note { margin: 10px 0 0; font-size: 12.5px; line-height: 1.7; color: var(--fg2); }
  .cards { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; margin: 14px 0; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 13px 15px; }
  .card.primary { border-color: var(--line-strong); background: var(--accent-bg); }
  .card .k { font-size: 11px; color: var(--muted); letter-spacing: .04em; }
  .card .v { margin: 4px 0 2px; font: 700 20px/1.25 var(--mono); color: var(--fg); overflow-wrap: anywhere; }
  .card .d { font-size: 11px; color: var(--muted); line-height: 1.5; }
  .block { background: var(--surface); border: 1px solid var(--line); border-radius: 14px; padding: 18px 22px; margin: 14px 0; }
  h2 { margin: 0 0 10px; font-size: 16px; letter-spacing: .01em; }
  h3 { margin: 16px 0 8px; font-size: 12.5px; font-weight: 700; color: var(--muted); letter-spacing: .03em; }
  .table-wrap { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th { text-align: left; font-weight: 600; color: var(--muted); padding: 6px 9px; border-bottom: 1px solid var(--line-strong); white-space: nowrap; }
  td { padding: 6px 9px; border-bottom: 1px solid var(--line); vertical-align: top; }
  tr:last-child td { border-bottom: 0; }
  tr.hl td { background: var(--accent-bg); font-weight: 700; }
  .num { text-align: right; font-family: var(--mono); white-space: nowrap; }
  td.num { text-align: right; }
  .muted { color: var(--muted); }
  .footnote { margin: 8px 0 0; font-size: 12px; color: var(--muted); line-height: 1.7; }
  .kv { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px 24px; font-size: 12.5px; }
  .kv div { display: flex; justify-content: space-between; gap: 10px; padding: 5px 0; border-bottom: 1px dashed var(--line); }
  .kv span { color: var(--muted); }
  .kv b { font-weight: 600; text-align: right; }
  .note { margin: 14px 2px 0; font-size: 12px; line-height: 1.7; color: var(--muted); border-left: 2px solid var(--line-strong); padding-left: 12px; }
  @media (max-width: 720px) {
    main { padding: 20px 16px 40px; }
    .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .range-row { gap: 10px; }
    .kv { grid-template-columns: 1fr; }
  }
</style>
</head>
<body>
<main>
  <header class="masthead">
    <div class="brand">DSH-BPM<span>高速引擎报告 · HIGH-BPM ENGINE</span></div>
    <div class="stamp">${esc(generatedAt)}</div>
  </header>
  <h1>${esc(file.name)}</h1>
  <p class="meta">时长 ${esc(clock(audio.durationSec))}（${esc(fmt(audio.durationSec, 1))} s） · ${esc(file.format || '')} · ${esc(audio.sampleRate)} Hz · ${esc(audio.channels)} 声道${audio.truncated ? ' · ⚠ 已截断' : ''}</p>

  <section class="hero">
    <div class="hero-label">${esc(heroLabel)}</div>
    <div class="hero-row"><span class="hero-value">${esc(heroValue)}</span><span class="hero-unit">${esc(heroUnit)}</span></div>
    <div class="hero-detail">${esc(heroDetail)}</div>
  </section>
  ${warning}
  ${rangeCard}
  ${cards}
  ${sectionsHtml}
  ${candidateIntro}
  ${details}
  ${note}
</main>
</body>
</html>
`
}
