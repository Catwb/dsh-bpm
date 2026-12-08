/**
 * Tempo-oriented preview: waveform + BPM curve, nothing else.
 *
 * The grid/spectrogram view answers "is the grid aligned?" — a debugging
 * question. This view answers "does the tempo change?" — the actual question.
 * Same time axis for both, because the whole point is spotting WHERE the
 * waveform's character shifts relative to WHERE the BPM line moves.
 *
 * DEVELOPMENT PREVIEW ONLY. The shipped plugin renders this inside a slot.
 */

/**
 * @param {object} d
 * @param {string} d.title
 * @param {number} d.durationSec
 * @param {number} d.envHz
 * @param {number[]} d.wave
 * @param {Array<{t:number, folded:number|null, bpm:number|null, score:number}>} d.curve
 * @param {Array<{startSec:number,endSec:number,bpm:number,label:string}>} d.segments
 * @param {number} d.mainBpm
 * @param {string} d.verdict
 */
export function renderTempoPreview(d) {
  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Tempo — ${esc(d.title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; background:#0b0d12; color:#e6e8ee; font:13px/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif; }
  header { padding:15px 22px 6px; }
  h1 { font-size:15px; margin:0 0 4px; font-weight:600; }
  .meta { color:#8b93a7; font-size:12px; }
  .meta b { color:#c9d1e3; font-weight:600; }
  .tag { display:inline-block; padding:1px 7px; border-radius:999px; font-size:11px; font-weight:600; margin-left:6px; }
  .tag.constant  { background:#134e3a; color:#6ee7b7; }
  .tag.harmonic  { background:#4a3a12; color:#fcd34d; }
  .tag.changes   { background:#4c1d1d; color:#fca5a5; }
  .tag.uncertain { background:#334155; color:#94a3b8; }
  .controls { padding:8px 22px 4px; display:flex; gap:16px; align-items:center; flex-wrap:wrap; }
  .controls label { color:#8b93a7; font-size:12px; display:flex; gap:6px; align-items:center; }
  input[type=range] { width:220px; accent-color:#38bdf8; }
  .stage { position:relative; margin:4px 22px 0; height:340px; }
  .stage svg { position:absolute; left:0; top:0; width:100%; height:100%; display:block; }
  .axis { display:block; width:calc(100% - 44px); height:22px; margin:2px 22px 0; }
  .readout { padding:10px 22px 4px; font-size:12px; color:#94a3b8; }
  .readout b { color:#c9d1e3; }
  .segs { padding:0 22px 24px; font-size:12px; color:#94a3b8; }
  .segs table { border-collapse:collapse; margin-top:6px; }
  .segs td, .segs th { padding:3px 14px 3px 0; text-align:left; font-weight:400; }
  .segs th { color:#6b7280; font-size:11px; font-weight:600; }
  .hint { padding:0 22px 22px; color:#6b7280; font-size:12px; max-width:880px; }
</style>
</head>
<body>
<header>
  <h1>${esc(d.title)}<span class="tag ${d.verdict}">${verdictLabel(d.verdict)}</span></h1>
  <div class="meta">主 BPM <b>${d.mainBpm ?? '—'}</b> · 时长 <b>${fmt(d.durationSec)}</b> · ${d.curve.length} 个分析窗口</div>
</header>
<div class="controls">
  <label>起点 <input id="start" type="range" min="0" max="${Math.max(0, d.durationSec - 5).toFixed(1)}" step="0.1" value="0"></label>
  <label>窗口 <input id="win" type="range" min="10" max="120" step="5" value="60"> <span id="winv">60</span>s</label>
  <label><input id="raw" type="checkbox"> 显示未折叠原始值</label>
  <label><input id="x2" type="checkbox" checked> BPM ×2（对齐谱面基准）</label>
</div>
<div class="stage">
  <svg id="chart" viewBox="0 0 1600 340" preserveAspectRatio="none"></svg>
</div>
<svg id="axis" class="axis" viewBox="0 0 1600 22" preserveAspectRatio="none"></svg>
<div class="readout" id="readout"></div>
<div class="segs" id="segs"></div>
<div class="hint">上半是 BPM 曲线，下半是波形，同一条时间轴。匀速曲的曲线应该是一条<b>平的直线</b>；线起跳的地方才是变速点。若线在某处成阶梯、而波形同时换段，那基本就是真的变速。</div>

<script id="payload" type="application/json">${JSON.stringify(d)}</script>
<script>
(function () {
  const D = JSON.parse(document.getElementById('payload').textContent);
  const NS = 'http://www.w3.org/2000/svg';
  const W = 1600, H = 340;
  const BPM_TOP = 0, BPM_H = 200;     // BPM chart occupies the top 200px
  const WAVE_TOP = 210, WAVE_H = 120; // waveform the bottom
  const chart = document.getElementById('chart');
  const axisSvg = document.getElementById('axis');

  function mk(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }
  function fmt(t) {
    const m = Math.floor(t / 60), s = Math.round(t - m * 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function pickStep(span) {
    for (const c of [1, 2, 5, 10, 15, 30, 60, 120, 300]) if (span / c <= 10) return c;
    return 600;
  }

  function render() {
    const start = parseFloat(document.getElementById('start').value);
    const win = parseFloat(document.getElementById('win').value);
    const showRaw = document.getElementById('raw').checked;
    const scale = document.getElementById('x2').checked ? 2 : 1;
    const end = Math.min(D.durationSec, start + win);
    const span = end - start;
    chart.innerHTML = '';

    const x = (t) => ((t - start) / span) * W;

    // ---- segment bands (behind everything) ----
    for (const s of D.segments) {
      const x0 = Math.max(0, x(s.startSec));
      const x1 = Math.min(W, x(s.endSec));
      if (x1 <= x0) continue;
      chart.appendChild(mk('rect', {
        x: x0, y: BPM_TOP, width: x1 - x0, height: BPM_H,
        fill: s.label === 'main' ? '#1e293b' : s.label === 'other' ? '#4c1d1d' : '#4a3a12',
        opacity: 0.5,
      }));
    }

    // ---- BPM axis ----
    const vals = D.curve.filter((p) => p.folded != null).map((p) => p.folded * scale);
    let lo = 70 * scale, hi = 180 * scale;
    if (vals.length) {
      lo = Math.floor(Math.min(...vals) / (10 * scale)) * (10 * scale) - 10 * scale;
      hi = Math.ceil(Math.max(...vals) / (10 * scale)) * (10 * scale) + 10 * scale;
    }
    if (hi - lo < 20 * scale) { const mid = (hi + lo) / 2; lo = mid - 10 * scale; hi = mid + 10 * scale; }
    const yb = (bpm) => BPM_TOP + BPM_H - ((bpm - lo) / (hi - lo)) * (BPM_H - 8) - 4;

    const tick = 20 * scale;
    for (let b = Math.ceil(lo / tick) * tick; b <= hi; b += tick) {
      const y = yb(b);
      chart.appendChild(mk('line', { x1: 0, x2: W, y1: y, y2: y, stroke: '#1f2937', 'stroke-width': 1 }));
      const tx = mk('text', { x: 4, y: y - 3, fill: '#6b7280', 'font-size': 11 });
      tx.textContent = b;
      chart.appendChild(tx);
    }

    // ---- BPM curve ----
    const pts = D.curve.filter((p) => p.t >= start && p.t <= end);

    // raw sliding-window read, faint: shows the measurement, not the truth
    let raw = '';
    let pen = false;
    for (const p of pts) {
      const v = showRaw ? p.bpm : p.folded;
      if (v == null) { pen = false; continue; }
      raw += (pen ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + yb(v * scale).toFixed(1) + ' ';
      pen = true;
    }
    chart.appendChild(mk('path', { d: raw, fill: 'none', stroke: '#38bdf8', 'stroke-width': 1, opacity: 0.28 }));

    // step line from segments — tempo is a STEP, not a ramp.
    // A sliding window across a boundary always reads a blend; the segment
    // result is the honest one.
    let stepPath = '';
    let prevY = null;
    for (const s of D.segments) {
      // Use the equivalent tempo, not the raw reading: a triplet segment is
      // the same speed in a different feel, and drawing its raw value would
      // put a hill in the line that the music never had.
      const eff = (s.equivalentBpm ?? s.bpm) * scale;
      const y = yb(eff);
      const x0 = x(s.startSec);
      const x1 = x(s.endSec);
      if (x1 < 0 || x0 > W) continue;
      if (prevY == null) stepPath += 'M' + x0.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      else stepPath += 'L' + x0.toFixed(1) + ' ' + prevY.toFixed(1) + ' L' + x0.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      stepPath += 'L' + x1.toFixed(1) + ' ' + y.toFixed(1) + ' ';
      prevY = y;
    }
    chart.appendChild(mk('path', { d: stepPath, fill: 'none', stroke: '#38bdf8', 'stroke-width': 2.5, 'stroke-linejoin': 'miter' }));

    // ---- waveform ----
    const midY = WAVE_TOP + WAVE_H / 2;
    const hh = (WAVE_H / 2) * 0.9;
    const cols = [];
    for (let px = 0; px < W; px++) {
      const t0 = start + (px / W) * span;
      const t1 = start + ((px + 1) / W) * span;
      const i0 = Math.max(0, Math.floor(t0 * D.envHz));
      const i1 = Math.min(D.wave.length, Math.ceil(t1 * D.envHz));
      let mx = 0;
      for (let i = i0; i < i1; i++) if (D.wave[i] > mx) mx = D.wave[i];
      cols.push(mx);
    }
    let mxAll = 1e-6;
    for (const v of cols) if (v > mxAll) mxAll = v;
    let up = '', dn = '';
    for (let px = 0; px < W; px++) {
      const v = cols[px] / mxAll;
      up += (px === 0 ? 'M' : 'L') + px + ' ' + (midY - v * hh).toFixed(1) + ' ';
    }
    for (let px = W - 1; px >= 0; px--) {
      const v = cols[px] / mxAll;
      dn += 'L' + px + ' ' + (midY + v * hh).toFixed(1) + ' ';
    }
    chart.appendChild(mk('path', { d: up + dn + 'Z', fill: '#3b82f6', opacity: 0.45 }));
    chart.appendChild(mk('line', { x1: 0, x2: W, y1: WAVE_TOP - 1, y2: WAVE_TOP - 1, stroke: '#1f2937', 'stroke-width': 1 }));

    // ---- axis ----
    axisSvg.innerHTML = '';
    const step = pickStep(span);
    for (let t = Math.ceil(start / step) * step; t < end; t += step) {
      const px = x(t);
      if (px < 0 || px > W - 34) continue;
      axisSvg.appendChild(mk('line', { x1: px.toFixed(1), x2: px.toFixed(1), y1: 0, y2: 5, stroke: '#6b7280', 'stroke-width': 1 }));
      const tx = mk('text', { x: (px + 3).toFixed(1), y: 16, fill: '#9ca3af', 'font-size': 11 });
      tx.textContent = fmt(t);
      axisSvg.appendChild(tx);
    }

    // ---- readout ----
    const inWin = pts.filter((p) => p.folded != null).map((p) => p.folded * scale);
    let txt = '当前窗口：' + fmt(start) + ' – ' + fmt(end);
    if (inWin.length) {
      const s = [...inWin].sort((a, b) => a - b);
      const med = s[Math.floor(s.length / 2)];
      const sd = Math.sqrt(inWin.reduce((a, v) => a + (v - med) ** 2, 0) / inWin.length);
      txt += ' · 中位 <b>' + med.toFixed(2) + '</b> · 标准差 <b>' + sd.toFixed(2) + '</b> BPM';
    }
    document.getElementById('readout').innerHTML = txt;
    document.getElementById('winv').textContent = String(win);

    // ---- segment table (follows the scale toggle) ----
    const rows = D.segments.map((s) => {
      const eff = Math.round((s.equivalentBpm ?? s.bpm) * scale * 100) / 100;
      const raw = Math.round(s.bpm * scale * 100) / 100;
      const lab =
        s.label === 'main' ? '同速'
          : s.label === 'triplet' ? '三连音拍感'
            : s.label === 'octave' ? '倍频读法'
              : '变速';
      return '<tr><td>' + fmt(s.startSec) + ' – ' + fmt(s.endSec) + '</td><td><b>' + eff +
        '</b></td><td>' + lab + (raw !== eff ? '（原始实测 ' + raw + '）' : '') + '</td></tr>';
    }).join('');
    document.getElementById('segs').innerHTML =
      D.segments.length
        ? '<div>检测到的段（≥15 秒且 ≥4 个窗口才计入）：</div><table><tr><th>区间</th><th>BPM</th><th>分类</th></tr>' + rows + '</table>'
        : '<div>没有检测到任何持续速度段。</div>';
  }

  for (const id of ['start', 'win', 'raw', 'x2']) {
    document.getElementById(id).addEventListener('input', render);
  }
  render();
})();
</script>
</body>
</html>`;
}

function verdictLabel(v) {
  return {
    constant: '匀速',
    'harmonic-variant': '同速·拍感变体',
    changes: '检测到变速',
    uncertain: '存疑',
  }[v] || v;
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmt(t) {
  const m = Math.floor(t / 60);
  const s = Math.round(t - m * 60);
  return m + ':' + String(s).padStart(2, '0');
}
