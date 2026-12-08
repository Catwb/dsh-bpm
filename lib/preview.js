/**
 * Standalone HTML preview for the beat grid (DEVELOPMENT ONLY).
 *
 * Not the shipped surface: the plugin renders inside a React slot. What lives
 * here is the drawing recipe the panel will reuse:
 *   - waveform via SVG (vector, crisp at any zoom)
 *   - spectrogram via canvas (a 5-min track is ~900k cells; SVG would choke)
 *   - grid via SVG on top
 *
 * Three panels, following the layout people expect from DJ software:
 *   overview (whole track) -> main window -> close-up (a few seconds).
 */

/**
 * @param {object} d
 * @param {string} d.title
 * @param {number} d.bpm
 * @param {number} d.phaseSec
 * @param {number} d.durationSec
 * @param {number} d.envHz
 * @param {number[]} d.env
 * @param {number[]} d.wave
 * @param {number} d.specHz
 * @param {number} d.bands
 * @param {string} d.specB64
 */
export function renderPreview(d) {
  return `<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>Beat grid — ${escapeHtml(d.title)}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin:0; background:#0b0d12; color:#e6e8ee; font:13px/1.5 ui-sans-serif,system-ui,"Segoe UI",sans-serif; }
  header { padding:14px 20px 4px; }
  h1 { font-size:15px; margin:0 0 3px; font-weight:600; }
  .meta { color:#8b93a7; font-size:12px; }
  .meta b { color:#c9d1e3; font-weight:600; }
  .controls { padding:10px 20px 8px; display:flex; gap:18px; align-items:center; flex-wrap:wrap; }
  .controls label { color:#8b93a7; font-size:12px; display:flex; gap:6px; align-items:center; white-space:nowrap; }
  input[type=range] { width:200px; accent-color:#f59e0b; }
  .panel { margin:0 20px 10px; }
  .cap { display:flex; justify-content:space-between; color:#6b7280; font-size:11px; padding:0 2px 3px; }
  .cap em { color:#9ca3af; font-style:normal; }
  .stage { position:relative; }
  .stage canvas { position:absolute; left:0; top:0; width:100%; height:100%; display:block; image-rendering:pixelated; }
  .stage svg { position:absolute; left:0; top:0; width:100%; height:100%; display:block; }
  .stage svg.grid { pointer-events:none; }
  .axis { display:block; width:100%; height:20px; margin-top:1px; }
  .legend { display:flex; gap:16px; padding:2px 20px 6px; color:#6b7280; font-size:11px; }
  .sw { display:inline-block; width:10px; height:3px; border-radius:1px; margin-right:5px; vertical-align:middle; }
  .hint { padding:4px 20px 26px; color:#6b7280; font-size:12px; max-width:900px; }
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(d.title)}</h1>
  <div class="meta">beat grid · BPM <b>${d.bpm}</b> · 相位 <b>${(d.phaseSec * 1000).toFixed(1)} ms</b> · 时长 <b>${d.durationSec.toFixed(1)} s</b> · 4/4</div>
</header>
<div class="controls">
  <label>起点 <input id="start" type="range" min="0" max="${Math.max(0, d.durationSec - 2).toFixed(1)}" step="0.05" value="0"></label>
  <label>主窗口 <input id="win" type="range" min="4" max="60" step="1" value="32"> <span id="winv">32</span>s</label>
  <label><input id="half" type="checkbox"> 半速网格</label>
  <label><input id="specOn" type="checkbox" checked> 频谱</label>
</div>

<div class="panel">
  <div class="cap"><span>全曲总览</span><em id="cap1"></em></div>
  <div class="stage" style="height:110px"><svg id="p1" viewBox="0 0 1600 110" preserveAspectRatio="none"></svg><svg id="g1" class="grid" viewBox="0 0 1600 110" preserveAspectRatio="none"></svg></div>
  <svg id="t1" class="axis" viewBox="0 0 1600 20" preserveAspectRatio="none"></svg>
</div>

<div class="panel">
  <div class="cap"><span>主视图：每拍一条线</span><em id="cap2"></em></div>
  <div class="stage" style="height:240px">
    <canvas id="spec" width="1600" height="240"></canvas>
    <svg id="p2" viewBox="0 0 1600 240" preserveAspectRatio="none"></svg>
    <svg id="g2" class="grid" viewBox="0 0 1600 240" preserveAspectRatio="none"></svg>
  </div>
  <svg id="t2" class="axis" viewBox="0 0 1600 20" preserveAspectRatio="none"></svg>
</div>

<div class="panel">
  <div class="cap"><span>特写：看清底鼓起音</span><em id="cap3"></em></div>
  <div class="stage" style="height:150px"><svg id="p3" viewBox="0 0 1600 150" preserveAspectRatio="none"></svg><svg id="g3" class="grid" viewBox="0 0 1600 150" preserveAspectRatio="none"></svg></div>
  <svg id="t3" class="axis" viewBox="0 0 1600 20" preserveAspectRatio="none"></svg>
</div>

<div class="legend">
  <span><i class="sw" style="background:#f59e0b"></i>每拍</span>
  <span><i class="sw" style="background:#fde68a;height:4px"></i>小节第 1 拍（downbeat）</span>
  <span><i class="sw" style="background:#60a5fa"></i>波形</span>
</div>
<div class="hint">开发期预览。看三件事：① 橙色线是否落在鼓点起步的瞬间；② 频谱里低频（贴底）亮块与网格是否同步——若网格压中频而低频错开，说明这首的节奏载体不是底鼓；③ 勾上「半速网格」，线距是否更接近实际打谱手感。</div>

<script id="payload" type="application/json">${JSON.stringify(d)}</script>
<script>
(function () {
  const D = JSON.parse(document.getElementById('payload').textContent);
  const NS = 'http://www.w3.org/2000/svg';
  const W = 1600;
  const cvs = document.getElementById('spec');
  const ctx = cvs.getContext('2d');

  const bin = atob(D.specB64);
  const spec = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) spec[i] = bin.charCodeAt(i);

  const RAMP = [
    [11, 13, 18], [19, 44, 70], [40, 78, 122], [86, 76, 150],
    [176, 82, 96], [217, 119, 6], [245, 158, 11], [253, 230, 138],
  ];
  function colorAt(v) {
    const t = (v / 255) * (RAMP.length - 1);
    const i = Math.min(RAMP.length - 2, Math.floor(t));
    const f = t - i, a = RAMP[i], b = RAMP[i + 1];
    return [
      Math.round(a[0] + (b[0] - a[0]) * f),
      Math.round(a[1] + (b[1] - a[1]) * f),
      Math.round(a[2] + (b[2] - a[2]) * f),
    ];
  }

  function mk(tag, attrs) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  }

  // ---- waveform as a filled symmetric shape ----
  function drawWave(svg, h, from, to) {
    svg.innerHTML = '';
    const mid = h / 2;
    const hh = mid * 0.9;
    const span = to - from;
    const n = Math.max(1, Math.round(span * D.envHz));
    let mxAll = 0;
    const cols = [];
    for (let x = 0; x < W; x++) {
      const t0 = from + (x / W) * span;
      const t1 = from + ((x + 1) / W) * span;
      const i0 = Math.max(0, Math.floor(t0 * D.envHz));
      const i1 = Math.min(D.wave.length, Math.ceil(t1 * D.envHz));
      let mx = 0;
      for (let i = i0; i < i1; i++) if (D.wave[i] > mx) mx = D.wave[i];
      cols.push(mx);
    }
    for (const v of cols) if (v > mxAll) mxAll = v;
    if (mxAll < 1e-6) mxAll = 1;
    let up = '', dn = '';
    for (let x = 0; x < W; x++) {
      const v = cols[x] / mxAll;
      up += (x === 0 ? 'M' : 'L') + x + ' ' + (mid - v * hh).toFixed(1) + ' ';
    }
    for (let x = W - 1; x >= 0; x--) {
      const v = cols[x] / mxAll;
      dn += 'L' + x + ' ' + (mid + v * hh).toFixed(1) + ' ';
    }
    svg.appendChild(mk('path', { d: up + dn + 'Z', fill: '#3b82f6', opacity: 0.5 }));
  }

  // ---- grid ----
  function drawGrid(svg, h, from, to, bpm, opts) {
    svg.innerHTML = '';
    const period = 60 / bpm;
    const span = to - from;
    const showBeats = opts && opts.showBeats !== false;
    let k = Math.floor((from - D.phaseSec) / period);
    let t = D.phaseSec + k * period;
    while (t < from) { k++; t = D.phaseSec + k * period; }
    for (; t < to; k++, t = D.phaseSec + k * period) {
      const px = ((t - from) / span) * W;
      if (px < -2 || px > W + 2) continue;
      const bar = k % 4 === 0;
      if (!bar && !showBeats) continue;
      svg.appendChild(mk('line', {
        x1: px.toFixed(1), x2: px.toFixed(1), y1: 0, y2: h,
        stroke: bar ? '#fde68a' : '#f59e0b',
        'stroke-width': bar ? 2 : 1,
        'stroke-opacity': bar ? 0.95 : 0.5,
      }));
      if (bar && opts && opts.labels && px > 12 && px < W - 24) {
        const tx = mk('text', { x: (px + 3).toFixed(1), y: 12, fill: '#fde68a', 'font-size': 11, opacity: 0.9 });
        tx.textContent = String(k / 4 + 1);
        svg.appendChild(tx);
      }
    }
  }

  // ---- time axis (mm:ss ticks along the bottom) ----
  function pickStep(span) {
    const cands = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
    for (const c of cands) if (span / c <= 10) return c;
    return 600;
  }

  function fmtShort(t) {
    const m = Math.floor(t / 60);
    const s = Math.round(t - m * 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  function drawAxis(svg, from, to) {
    svg.innerHTML = '';
    const span = to - from;
    if (!(span > 0)) return;
    svg.appendChild(mk('line', { x1: 0, x2: W, y1: 0.5, y2: 0.5, stroke: '#1f2937', 'stroke-width': 1 }));
    const step = pickStep(span);
    let t = Math.ceil(from / step) * step;
    for (; t < to; t += step) {
      const px = ((t - from) / span) * W;
      if (px < 0 || px > W - 34) continue;
      svg.appendChild(mk('line', { x1: px.toFixed(1), x2: px.toFixed(1), y1: 0, y2: 5, stroke: '#6b7280', 'stroke-width': 1 }));
      const tx = mk('text', { x: (px + 3).toFixed(1), y: 15, fill: '#9ca3af', 'font-size': 11 });
      tx.textContent = fmtShort(t);
      svg.appendChild(tx);
    }
  }

  // ---- spectrogram (main panel only) ----
  function drawSpec(from, to, specOn) {
    const w = cvs.width, h = cvs.height;
    if (!specOn) { ctx.clearRect(0, 0, w, h); return; }
    const img = ctx.createImageData(w, h);
    const px = img.data;
    const f0 = from * D.specHz, fSpan = (to - from) * D.specHz;
    for (let x = 0; x < w; x++) {
      const fi = Math.floor(f0 + (x / w) * fSpan);
      const base = fi * D.bands;
      for (let y = 0; y < h; y++) {
        const b = Math.floor((1 - y / h) * D.bands);
        const idx = base + b;
        const v = (fi >= 0 && idx >= 0 && idx < spec.length) ? spec[idx] : 0;
        const c = colorAt(v);
        const p = ((h - 1 - y) * w + x) * 4;
        px[p] = c[0]; px[p + 1] = c[1]; px[p + 2] = c[2]; px[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  function fmt(t) {
    const m = Math.floor(t / 60), s = t - m * 60;
    return m + ':' + (s < 10 ? '0' : '') + s.toFixed(2);
  }

  function render() {
    const start = parseFloat(document.getElementById('start').value);
    const win = parseFloat(document.getElementById('win').value);
    const bpm = document.getElementById('half').checked ? D.bpm / 2 : D.bpm;
    const specOn = document.getElementById('specOn').checked;

    const mainFrom = start;
    const mainTo = Math.min(D.durationSec, start + win);
    const zoomW = Math.min(8, win);
    const zoomFrom = Math.max(0, start + (win - zoomW) / 2);
    const zoomTo = Math.min(D.durationSec, zoomFrom + zoomW);

    drawWave(document.getElementById('p1'), 110, 0, D.durationSec);
    drawGrid(document.getElementById('g1'), 110, 0, D.durationSec, bpm, { showBeats: false });
    drawAxis(document.getElementById('t1'), 0, D.durationSec);

    drawSpec(mainFrom, mainTo, specOn);
    drawWave(document.getElementById('p2'), 240, mainFrom, mainTo);
    drawGrid(document.getElementById('g2'), 240, mainFrom, mainTo, bpm, { labels: true });
    drawAxis(document.getElementById('t2'), mainFrom, mainTo);

    drawWave(document.getElementById('p3'), 150, zoomFrom, zoomTo);
    drawGrid(document.getElementById('g3'), 150, zoomFrom, zoomTo, bpm, { labels: true });
    drawAxis(document.getElementById('t3'), zoomFrom, zoomTo);

    document.getElementById('cap1').textContent = '0:00 – ' + fmt(D.durationSec);
    document.getElementById('cap2').textContent = fmt(mainFrom) + ' – ' + fmt(mainTo) + ' · ' + bpm.toFixed(2) + ' BPM';
    document.getElementById('cap3').textContent = fmt(zoomFrom) + ' – ' + fmt(zoomTo) + ' · 每拍 ' + (60 / bpm).toFixed(3) + ' s';
    document.getElementById('winv').textContent = String(win);
  }

  for (const id of ['start', 'win', 'half', 'specOn']) {
    document.getElementById(id).addEventListener('input', render);
  }
  render();
})();
</script>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
