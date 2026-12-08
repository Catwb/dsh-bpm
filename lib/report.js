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

/** Seconds as m:ss. */
function clock(seconds) {
  const total = Number(seconds)
  if (!Number.isFinite(total) || total < 0) return '—'
  const minutes = Math.floor(total / 60)
  const rest = Math.round(total - minutes * 60)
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

/** Badge text and tone for one verdict. */
function verdictBadge(verdict) {
  switch (verdict) {
    case 'constant': return { text: '匀速', tone: 'ok' }
    case 'harmonic-variant': return { text: '同速 · 拍感变体', tone: 'warn' }
    case 'changes': return { text: '检测到变速', tone: 'danger' }
    default: return { text: '存疑', tone: 'muted' }
  }
}

/** Chinese label for one segment class. */
function segmentLabel(label) {
  switch (label) {
    case 'main': return '同速'
    case 'triplet': return '三连音拍感'
    case 'octave': return '倍频读法'
    case 'other': return '变速'
    default: return String(label)
  }
}

/**
 * Render the report.
 *
 * @param {object} result - the value returned by `analyzeTrack()`.
 * @param {{generatedAt?: string}} meta
 * @returns {string} a complete HTML document.
 */
export function renderReport(result, meta = {}) {
  const badge = verdictBadge(result.tempo.verdict)
  const readings = Array.isArray(result.tempo.readings) ? result.tempo.readings : []
  const segments = Array.isArray(result.tempo.segments) ? result.tempo.segments : []
  const candidates = Array.isArray(result.candidates) ? result.candidates : []
  const phase = result.phase
  const confidence = result.confidence
  const chartReady = result.chartReady
  const chartCheck = meta.chartCheck !== undefined && meta.chartCheck !== null ? meta.chartCheck : null

  const confidenceLine = confidence === undefined || confidence === null
    ? ''
    : '<div class="conf conf-' + esc(confidence.level) + '">'
      + '<b>置信度 ' + esc(confidence.level === 'high' ? '高' : confidence.level === 'medium' ? '中' : '低') + '</b>'
      + (Array.isArray(confidence.reasons) && confidence.reasons.length > 0
        ? '<span>' + esc(confidence.reasons.join('；')) + '</span>'
        : '')
      + '</div>'

  // The reason this tool exists: two numbers a chart file can hold, before any
  // chart is drawn. Everything else on the page supports or qualifies them.
  let readyBlock = ''
  if (chartReady !== null && chartReady !== undefined) {
    if (chartReady.mode === 'single-tempo') {
      const folded = chartReady.suggestion
      const options = Array.isArray(chartReady.tempoOptions) ? chartReady.tempoOptions : []
      const optionRows = options.map((option) => '<tr>'
        + '<td class="num"><b>' + esc(option.bpm) + '</b></td>'
        + '<td>' + esc(option.relation === 'main' ? '主读数' : option.relation) + '</td>'
        + '<td class="num">' + esc(option.tileSec) + ' s</td>'
        + '<td class="num"><b>' + esc(option.offsetMs === null || option.offsetMs === undefined
          ? '—'
          : option.offsetMs + ' ms') + '</b></td>'
        + '<td class="num">' + esc(option.onsetDeviationMs === null || option.onsetDeviationMs === undefined
          ? '—'
          : option.onsetDeviationMs + ' ms') + '</td>'
        + '<td class="num">' + esc(option.score === null || option.score === undefined ? '—' : option.score) + '</td>'
        + '<td class="num">' + esc(option.alignmentRatio === null || option.alignmentRatio === undefined
          ? '—'
          : option.alignmentRatio) + '</td>'
        + '</tr>').join('')
      readyBlock = '<h2>开始画谱</h2><div class="card"><div class="grid">'
        + cell('最贴合音频的 BPM', folded === null || folded === undefined ? '—' : folded.value,
          folded !== null && folded !== undefined && folded.delta !== 0
            ? '实测 ' + chartReady.bpm + '，差 ' + folded.delta
            : null)
        + cell('offset', chartReady.offsetMs === null || chartReady.offsetMs === undefined
          ? '—'
          : chartReady.offsetMs + ' ms',
          '第一拍在音频里的位置')
        + cell('第一个音', chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined
          ? '—'
          : chartReady.firstSoundMs + ' ms',
          '波形第一个高峰')
        + '</div>'
        + (options.length > 0
          ? '<table class="tbl"><thead><tr><th class="num">填这个 BPM</th><th>关系</th>'
            + '<th class="num">每格</th><th class="num">offset</th><th class="num">首个音偏差</th>'
            + '<th class="num">自相关</th><th class="num">网格对齐</th></tr></thead><tbody>'
            + optionRows + '</tbody></table>'
          : '')
        + '<p class="hint">上表每一行都是<b>同一条脉冲</b>，区别只在格子粗细（一格 = 60 / BPM 秒）。'
        + '<b>每行 offset 只配该行的 BPM</b>——换 BPM 就得换 offset。粗体是推荐层。'
        + '自相关＝这层节奏在音频里的强度，网格对齐＝拍点压得有多准；两列都低就是音乐不支持的网格。</p>'
        + '<p class="hint"><b>offset 和第一个音是两回事</b>：offset 是网格起点，可能落在前奏静音里；'
        + '第一个音是耳朵听到的起点。「首个音偏差」接近 0 说明这层拍点正好压在音乐起点上。'
        + '精确到毫秒看「偏差 p85」——那才是这层网格实际能贴多准。</p></div>'
    } else {
      const rows = (Array.isArray(chartReady.segments) ? chartReady.segments : []).map((segment) => '<tr>'
        + '<td class="num">' + esc(clock(segment.startSec)) + '</td>'
        + '<td class="num"><b>' + esc(suggestionValue(segment.suggestionDoubled, segment.doubledBpm)) + '</b></td>'
        + '<td class="num muted">' + esc(suggestionValue(segment.suggestion, segment.bpm)) + '</td>'
        + '</tr>').join('')
      readyBlock = '<h2>开始画谱</h2><div class="card"><div class="grid">'
        + cell('offset', chartReady.offsetMs === null || chartReady.offsetMs === undefined
          ? '—'
          : chartReady.offsetMs + ' ms',
          '首段第一拍的位置')
        + cell('第一个音', chartReady.firstSoundMs === null || chartReady.firstSoundMs === undefined
          ? '—'
          : chartReady.firstSoundMs + ' ms',
          '波形第一个高峰')
        + '</div>'
        + '<table class="tbl"><thead><tr><th>从这一刻起</th><th class="num">BPM（×2 读法）</th>'
        + '<th class="num">折叠读法</th></tr></thead><tbody>' + rows + '</tbody></table>'
        + '<p class="hint">' + esc(chartReady.note)
        + '表里是取整后的建议值，后面括号里的是实测。段边界就是谱面里插变速事件的时间点——先填 offset，再逐段设速。</p></div>'
    }
  }

  let chartBlock = ''
  if (chartCheck !== null) {
    if (chartCheck.error !== undefined) {
      chartBlock = '<h2>事后核对（已有谱面时）</h2><div class="card"><p class="warn">谱面没有读到：'
        + esc(chartCheck.error) + '</p></div>'
    } else {
      const rows = []
      rows.push('<tr><td>谱面 BPM</td><td class="num"><b>'
        + esc(chartCheck.bpm === null || chartCheck.bpm === undefined ? '未读到' : chartCheck.bpm) + '</b></td></tr>')
      rows.push('<tr><td>谱面 offset</td><td class="num">'
        + esc(chartCheck.offsetMs === null || chartCheck.offsetMs === undefined ? '未读到' : chartCheck.offsetMs + ' ms')
        + '</td></tr>')
      if (chartCheck.relation !== null && chartCheck.relation !== undefined && chartCheck.relation.text !== undefined) {
        rows.push('<tr><td>与算法读数的关系</td><td>' + esc(chartCheck.relation.text)
          + ' <span class="muted">（比值 ' + esc(chartCheck.relation.ratio) + '）</span></td></tr>')
      }
      if (chartCheck.phase !== null && chartCheck.phase !== undefined && chartCheck.phase.deltaMs !== undefined) {
        rows.push('<tr><td>相位差</td><td class="num"><b>' + esc(chartCheck.phase.deltaMs) + ' ms</b></td></tr>')
        if (typeof chartCheck.phase.note === 'string') {
          rows.push('<tr><td>比较基准</td><td>' + esc(chartCheck.phase.note) + '</td></tr>')
        }
      }
      if (chartCheck.phaseSkipped !== null && chartCheck.phaseSkipped !== undefined) {
        rows.push('<tr><td>相位核对</td><td>' + esc(chartCheck.phaseSkipped) + '</td></tr>')
      }
      chartBlock = '<h2>事后核对（已有谱面时）</h2><div class="card"><table class="tbl"><tbody>' + rows.join('') + '</tbody></table>'
        + '<p class="hint">这一节是<b>可选的</b>：只有当你手上已经有一份谱面时才用得上，用来看看测量与谱师的选择差多少。'
        + '画谱之前没有谱面可核对，上面「开始画谱」那两三个数就是结论。'
        + '谱面是独立来源，只用于核对，不参与任何运算——它一旦进入计算，结果就只是在复述谱面。'
        + '相位差已按一拍周期折叠：半速网格下天然有两支网格，差半个周期不算测错，只是从小节哪一拍开始数的区别。</p>'
        + (chartCheck.note !== null && chartCheck.note !== undefined
          ? '<p class="hint">' + esc(chartCheck.note) + '</p>'
          : '')
        + '</div>'
    }
  }

  // The payload is the single source the page script reads. Escaping "</" keeps
  // a "</script>" inside any string from ending the block early.
  const payload = JSON.stringify(result).replace(/</g, '\\u003c')

  const readingRows = readings.map((reading) => {
    const name = reading.label === 'doubled' ? '倍速读法 ×2' : reading.label === 'halved' ? '半速读法 ÷2' : '主读数'
    return '<tr><td>' + esc(name) + '</td><td class="num"><b>' + esc(reading.bpm) + '</b></td><td class="muted">'
      + esc(reading.note) + '</td></tr>'
  }).join('')

  const segmentRows = segments.map((segment) => '<tr>'
    + '<td class="num">' + esc(clock(segment.startSec)) + ' – ' + esc(clock(segment.endSec)) + '</td>'
    + '<td class="num">' + esc(segment.durationSec) + 's</td>'
    + '<td class="num"><b>' + esc(segment.equivalentBpm) + '</b></td>'
    + '<td class="num muted">' + esc(segment.doubledBpm === undefined ? '—' : segment.doubledBpm) + '</td>'
    + '<td>' + esc(segmentLabel(segment.label))
    + (segment.bpm !== segment.equivalentBpm ? ' <span class="muted">（实测 ' + esc(segment.bpm) + '）</span>' : '')
    + '</td></tr>').join('')

  const candidateRows = candidates.map((candidate) => '<tr><td class="num"><b>' + esc(candidate.bpm)
    + '</b></td><td class="num">' + esc(candidate.foldedBpm) + '</td><td class="num">' + esc(candidate.score)
    + '</td></tr>').join('')

  // Phase diagnostics: four numbers that mean something, and the per-band split
  // folded into one line. The long explanations live in docs/DETAIL.md.
  const phaseBlock = phase !== null && phase !== undefined && phase.phaseSec !== undefined
    ? '<div class="grid">'
      + cell('第一拍位置', phase.phaseSec + ' s')
      + cell('网格对齐比', phase.alignment && phase.alignment.ratio !== null ? phase.alignment.ratio : '—')
      + cell('命中率', phase.hitQuality && phase.hitQuality.allBands
        ? (phase.hitQuality.allBands.hitRate === null ? '—' : Math.round(phase.hitQuality.allBands.hitRate * 100) + '%')
        : '—')
      + cell('偏差 p85', phase.hitQuality && phase.hitQuality.allBands && phase.hitQuality.allBands.p85Ms !== null
        ? phase.hitQuality.allBands.p85Ms + ' ms' : '—')
      + '</div>'
      + (phase.bandAlignment
        ? '<p class="hint">节奏载体：低频 ' + esc(phase.bandAlignment.lowKick)
          + ' · 中频 ' + esc(phase.bandAlignment.midSnare)
          + ' · 高频 ' + esc(phase.bandAlignment.highHat)
          + '　最亮的那一段就是这张网格压住的东西。</p>'
        : '')
      + '<p class="hint">命中率要和 p85 一起读：单看命中率会自己骗自己。对齐比只证明「有规律」，不证明「锁对了位置」。</p>'
      + (phase.note ? '<p class="hint">' + esc(phase.note) + '</p>' : '')
    : '<p class="hint">' + esc(phase && phase.note ? phase.note : '本次没有测量相位。') + '</p>'

  const truncationNote = result.audio.truncated
    ? '<p class="warn">只分析了前 ' + esc(clock(result.audio.analyzedSec)) + '，全曲长 ' + esc(clock(result.audio.durationSec)) + '。'
    + '超过分析上限的部分没有参与测量。</p>'
    : ''

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BPM 报告 — ${esc(result.file.name)}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #fbfbfd; --surface: #ffffff; --fg: #1c2029; --muted: #6b7280; --line: #e4e7ec;
    --accent: #2563eb; --ok: #047857; --warn: #b45309; --danger: #b91c1c; --wave: #93c5fd;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1116; --surface: #171a21; --fg: #e6e8ee; --muted: #8b93a7; --line: #262b36;
      --accent: #60a5fa; --ok: #34d399; --warn: #fbbf24; --danger: #f87171; --wave: #1e3a8a;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg);
    font: 14px/1.6 ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; }
  main { max-width: 1080px; margin: 0 auto; padding: 28px 22px 60px; }
  h1 { font-size: 20px; margin: 0 0 6px; font-weight: 650; word-break: break-all; }
  h2 { font-size: 14px; margin: 30px 0 10px; font-weight: 650; color: var(--fg); }
  .sub { color: var(--muted); font-size: 12.5px; }
  .badge { display: inline-block; padding: 2px 9px; border-radius: 999px; font-size: 12px;
    font-weight: 650; vertical-align: 2px; margin-left: 8px; }
  .badge.ok { background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); }
  .badge.warn { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
  .badge.danger { background: color-mix(in srgb, var(--danger) 16%, transparent); color: var(--danger); }
  .badge.muted { background: color-mix(in srgb, var(--muted) 18%, transparent); color: var(--muted); }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 16px 18px; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px 18px; }
  .cell { border-left: 2px solid var(--line); padding-left: 10px; }
  .cell .k { color: var(--muted); font-size: 11.5px; letter-spacing: .02em; }
  .cell .v { font-size: 16px; font-weight: 650; font-variant-numeric: tabular-nums; }
  table.tbl { width: 100%; border-collapse: collapse; font-size: 13px; margin: 8px 0 4px; }
  table.tbl th { text-align: left; color: var(--muted); font-weight: 600; font-size: 11.5px;
    padding: 5px 10px 5px 0; border-bottom: 1px solid var(--line); }
  table.tbl td { padding: 5px 10px 5px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
  table.tbl tr:last-child td { border-bottom: none; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .muted { color: var(--muted); }
  .hint { color: var(--muted); font-size: 12.5px; margin: 8px 0 0; }
  .warn { border-left: 3px solid var(--warn); background: color-mix(in srgb, var(--warn) 8%, transparent);
    padding: 8px 12px; border-radius: 0 8px 8px 0; font-size: 13px; margin: 12px 0 0; }
  .conf { display: flex; flex-wrap: wrap; gap: 10px; align-items: baseline; margin: 14px 0 0;
    padding: 9px 12px; border-radius: 0 8px 8px 0; border-left: 3px solid var(--muted);
    background: color-mix(in srgb, var(--muted) 8%, transparent); font-size: 13px; }
  .conf span { color: var(--muted); font-size: 12.5px; }
  .conf-high { border-left-color: var(--ok); background: color-mix(in srgb, var(--ok) 8%, transparent); }
  .conf-medium { border-left-color: var(--warn); background: color-mix(in srgb, var(--warn) 8%, transparent); }
  .conf-low { border-left-color: var(--danger); background: color-mix(in srgb, var(--danger) 8%, transparent); }
  .controls { display: flex; flex-wrap: wrap; gap: 18px; align-items: center; margin: 14px 0 6px;
    font-size: 12.5px; color: var(--muted); }
  .controls label { display: inline-flex; gap: 6px; align-items: center; }
  input[type=range] { width: 200px; accent-color: var(--accent); }
  .chartwrap { position: relative; height: 360px; }
  .chartwrap svg { position: absolute; inset: 0; width: 100%; height: 100%; display: block; }
  .axiswrap { height: 22px; margin-top: 2px; }
  .axiswrap svg { width: 100%; height: 22px; display: block; }
  footer { margin-top: 34px; padding-top: 14px; border-top: 1px solid var(--line);
    color: var(--muted); font-size: 12px; }
  code { font-family: ui-monospace, Consolas, monospace; font-size: 12px;
    background: color-mix(in srgb, var(--muted) 14%, transparent); padding: 1px 5px; border-radius: 4px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>${esc(result.file.name)}<span class="badge ${badge.tone}">${esc(badge.text)}</span></h1>
    <div class="sub">
      ${esc(result.tempo.note)}
      · 时长 ${esc(clock(result.audio.durationSec))}
      · ${esc(result.audio.sampleRate)} Hz / ${esc(result.audio.channels)} ch
      · ${esc(result.file.format)}
      · ${esc(result.tempo.windows)} 个分析窗口
      · 耗时 ${esc(result.timings.totalMs)} ms
    </div>
  </header>

  ${confidenceLine}
  ${truncationNote}

  ${readyBlock}

  <h2>BPM 曲线</h2>
  <div class="controls">
    <label>起点 <input id="start" type="range" min="0" step="1"></label>
    <label>窗口 <input id="win" type="range" min="10" max="180" step="5" value="60"> <span id="winv">60</span>s</label>
    <label><input id="raw" type="checkbox"> 显示滑窗原始读数</label>
    <label><input id="x2" type="checkbox"> ×2 显示</label>
  </div>
  <div class="card">
    <div class="chartwrap"><svg id="chart" viewBox="0 0 1600 360" preserveAspectRatio="none"></svg></div>
    <div class="axiswrap"><svg id="axis" viewBox="0 0 1600 22" preserveAspectRatio="none"></svg></div>
    <div class="score" id="readout"></div>
    <p class="hint">粗线是分段结果，画成<b>阶梯</b>：速度是阶跃，不是斜坡。跨在变速点上的滑窗必然读出前后混合值，
      那条淡色细线是测量过程，不是结论。匀速曲的粗线应该是一条完全水平的直线。</p>
  </div>

  <h2>分段</h2>
  <div class="card">
    ${segments.length > 0
      ? '<table class="tbl"><thead><tr><th>区间</th><th class="num">时长</th><th class="num">折叠 BPM</th>'
        + '<th class="num">×2 读法</th><th>分类</th></tr></thead><tbody>'
        + segmentRows + '</tbody></table>'
        + '<p class="hint">只有持续 ≥15 秒且 ≥4 个窗口的段才计入；短于这个长度的会被丢弃，宁可漏报也不乱报。'
        + '三连音与倍频段折算成主速度显示——它们是同速的不同拍感，不是变速。'
        + '「折叠 BPM」是算法在 80–170 区间内的读数，「×2 读法」是同一段脉冲的倍速值；'
        + '听感和谱面通常用后者，两者指的是同一个速度，只是数小节时从哪一拍开始数的差别。</p>'
      : '<p class="hint">没有检测到任何持续速度段。</p>'}
  </div>

  <h2>相位</h2>
  <div class="card">
    ${phaseBlock}
  </div>

  ${chartBlock}

  <footer>
    生成于 ${esc(meta.generatedAt || new Date().toISOString())}
    · 分析与结论只来自解码后的音频样本。
    ADOFAI 谱面若参与，只用于事后核对相位，绝不进入运算——否则结果只是在复述谱面。
    <br>
    参数：窗 ${esc(result.settings.windowSec)} s · 步长 ${esc(result.settings.stepSec)} s · 容差 ${esc(result.settings.tolerance)}
    · hop ${esc(result.audio.hop)} · 自相关区间 ${esc(result.settings.minBpm)}–${esc(result.settings.maxBpm)} BPM
    · 解码 ${esc(result.timings.decodeMs)} ms / 频谱 ${esc(result.timings.analyzeMs)} ms / 曲线 ${esc(result.timings.curveMs)} ms
    <br>
    已知限制：短于 15 秒的变速会被丢弃；渐变变速（accelerando / ritardando）不适用；
    八度折叠会抹平真正的 2:1 变速；低频带的相位精度受窗长限制，比全频带差一个量级。
  </footer>
</main>

<script id="payload" type="application/json">${payload}</script>
<script>
(function () {
  var D = JSON.parse(document.getElementById('payload').textContent);
  var NS = 'http://www.w3.org/2000/svg';
  var W = 1600, H = 360;
  var BPM_TOP = 8, BPM_H = 214;
  var WAVE_TOP = 232, WAVE_H = 118;
  var chart = document.getElementById('chart');
  var axisSvg = document.getElementById('axis');

  function mk(tag, attrs) {
    var element = document.createElementNS(NS, tag);
    for (var key in attrs) element.setAttribute(key, attrs[key]);
    return element;
  }
  function clock(t) {
    var m = Math.floor(t / 60), s = Math.round(t - m * 60);
    return m + ':' + String(s).padStart(2, '0');
  }
  function pickStep(span) {
    var steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    for (var i = 0; i < steps.length; i++) if (span / steps[i] <= 10) return steps[i];
    return 1200;
  }

  var startInput = document.getElementById('start');
  startInput.max = String(Math.max(0, D.audio.durationSec - 5).toFixed(1));

  function render() {
    var start = parseFloat(startInput.value) || 0;
    var win = parseFloat(document.getElementById('win').value) || 60;
    var showRaw = document.getElementById('raw').checked;
    var scale = document.getElementById('x2').checked ? 2 : 1;
    var end = Math.min(D.audio.durationSec, start + win);
    var span = Math.max(0.5, end - start);
    chart.innerHTML = '';

    function x(t) { return ((t - start) / span) * W; }

    // ---- segment bands behind the curve ----
    D.tempo.segments.forEach(function (segment) {
      var x0 = Math.max(0, x(segment.startSec));
      var x1 = Math.min(W, x(segment.endSec));
      if (x1 <= x0) return;
      var tone = segment.label === 'main' ? 'var(--muted)' : (segment.label === 'other' ? 'var(--danger)' : 'var(--warn)');
      chart.appendChild(mk('rect', {
        x: x0, y: BPM_TOP, width: x1 - x0, height: BPM_H,
        fill: tone, opacity: segment.label === 'main' ? 0.06 : 0.1,
      }));
    });

    // ---- BPM scale ----
    var values = D.tempo.segments.map(function (segment) {
      return (segment.equivalentBpm || segment.bpm) * scale;
    }).filter(function (v) { return isFinite(v) && v > 0; });
    var lo = values.length ? Math.min.apply(null, values) : 80 * scale;
    var hi = values.length ? Math.max.apply(null, values) : 180 * scale;
    var pad = Math.max(6 * scale, (hi - lo) * 0.25);
    lo = Math.max(0, lo - pad); hi = hi + pad;
    if (hi - lo < 12 * scale) { hi += 6 * scale; lo = Math.max(0, lo - 6 * scale); }
    function yb(bpm) { return BPM_TOP + BPM_H - ((bpm - lo) / (hi - lo)) * (BPM_H - 10) - 5; }

    var tickSpan = hi - lo;
    var tick = tickSpan > 200 ? 50 : tickSpan > 80 ? 20 : 10;
    tick = tick * scale;
    for (var b = Math.ceil(lo / tick) * tick; b <= hi; b += tick) {
      var ty = yb(b);
      chart.appendChild(mk('line', { x1: 0, x2: W, y1: ty, y2: ty, stroke: 'var(--line)', 'stroke-width': 1 }));
      var label = mk('text', { x: 4, y: ty - 4, fill: 'var(--muted)', 'font-size': 12 });
      label.textContent = Math.round(b);
      chart.appendChild(label);
    }

    // ---- raw sliding-window readings (measurement, not the finding) ----
    if (showRaw) {
      var rawPath = '', pen = false;
      D.series.curve.forEach(function (point) {
        if (point.t < start || point.t > end) return;
        var value = point.folded;
        if (value === null || value === undefined) { pen = false; return; }
        rawPath += (pen ? 'L' : 'M') + x(point.t).toFixed(1) + ' ' + yb(value * scale).toFixed(1) + ' ';
        pen = true;
      });
      chart.appendChild(mk('path', {
        d: rawPath, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 1, opacity: 0.32,
      }));
    }

    // ---- step line from the segments ----
    var stepPath = '', prevY = null;
    D.tempo.segments.forEach(function (segment) {
      var value = (segment.equivalentBpm || segment.bpm) * scale;
      var y = yb(value);
      var x0 = Math.max(0, x(segment.startSec));
      var x1 = Math.min(W, x(segment.endSec));
      if (x1 < 0 || x0 > W) return;
      if (prevY === null) stepPath += 'M' + x0.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      else stepPath += 'L' + x0.toFixed(1) + ' ' + prevY.toFixed(1) + ' L' + x0.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      stepPath += 'L' + x1.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      prevY = y;
    });
    if (stepPath !== '') {
      chart.appendChild(mk('path', {
        d: stepPath, fill: 'none', stroke: 'var(--accent)', 'stroke-width': 2.5, 'stroke-linejoin': 'miter',
      }));
    }

    // ---- waveform on the same time axis ----
    var midY = WAVE_TOP + WAVE_H / 2;
    var halfHeight = (WAVE_H / 2) * 0.92;
    var wave = D.series.wave;
    var columns = [];
    for (var px = 0; px < W; px++) {
      var t0 = start + (px / W) * span;
      var t1 = start + ((px + 1) / W) * span;
      var i0 = Math.max(0, Math.floor(t0 * wave.hz));
      var i1 = Math.min(wave.values.length, Math.ceil(t1 * wave.hz));
      var peak = 0;
      for (var i = i0; i < i1; i++) if (wave.values[i] > peak) peak = wave.values[i];
      columns.push(peak);
    }
    var maxPeak = 1e-6;
    for (var c = 0; c < columns.length; c++) if (columns[c] > maxPeak) maxPeak = columns[c];
    var up = '', down = '';
    for (var p = 0; p < W; p++) {
      var v = columns[p] / maxPeak;
      up += (p === 0 ? 'M' : 'L') + p + ' ' + (midY - v * halfHeight).toFixed(1) + ' ';
    }
    for (var q = W - 1; q >= 0; q--) {
      var w = columns[q] / maxPeak;
      down += 'L' + q + ' ' + (midY + w * halfHeight).toFixed(1) + ' ';
    }
    chart.appendChild(mk('path', { d: up + down + 'Z', fill: 'var(--wave)', opacity: 0.9 }));
    chart.appendChild(mk('line', {
      x1: 0, x2: W, y1: WAVE_TOP - 1, y2: WAVE_TOP - 1, stroke: 'var(--line)', 'stroke-width': 1,
    }));

    // ---- time axis ----
    axisSvg.innerHTML = '';
    var stepSeconds = pickStep(span);
    for (var t = Math.ceil(start / stepSeconds) * stepSeconds; t < end; t += stepSeconds) {
      var px2 = x(t);
      if (px2 < 0 || px2 > W - 40) continue;
      axisSvg.appendChild(mk('line', { x1: px2, x2: px2, y1: 0, y2: 5, stroke: 'var(--muted)', 'stroke-width': 1 }));
      var text = mk('text', { x: px2 + 3, y: 16, fill: 'var(--muted)', 'font-size': 12 });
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
    var readout = '当前窗口 ' + clock(start) + ' – ' + clock(end);
    if (inWindow.length > 0) {
      var sorted = inWindow.slice().sort(function (a, b) { return a - b; });
      var median = sorted[Math.floor(sorted.length / 2)];
      var sum = 0;
      inWindow.forEach(function (value) { sum += (value - median) * (value - median); });
      var sd = Math.sqrt(sum / inWindow.length);
      readout += ' · 中位 <b>' + median.toFixed(2) + '</b> · 标准差 <b>' + sd.toFixed(2) + '</b> BPM';
    }
    document.getElementById('readout').innerHTML = readout;
    document.getElementById('winv').textContent = String(win);
  }

  ['start', 'win', 'raw', 'x2'].forEach(function (id) {
    document.getElementById(id).addEventListener('input', render);
  });
  render();
})();
</script>
</body>
</html>`
}

/** The rounded suggestion, falling back to the measured value. */
function suggestionValue(suggestion, measured) {
  if (suggestion !== null && suggestion !== undefined && typeof suggestion.value === 'number') return suggestion.value
  return measured === null || measured === undefined ? '—' : measured
}

/** One key/value cell, with an optional muted sub-line. */
function cell(key, value, sub) {
  return '<div class="cell"><div class="k">' + esc(key) + '</div><div class="v">' + esc(value) + '</div>'
    + (sub === null || sub === undefined ? '' : '<div class="k">' + esc(sub) + '</div>')
    + '</div>'
}
