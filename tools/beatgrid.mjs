#!/usr/bin/env node
/**
 * Beat-grid probe.
 *
 * Stage 1 (always): print numeric facts 鈥?BPM, phase, and how much more
 * onset energy lands on the grid than off it. Numbers first; a grid that
 * merely looks tidy is worthless.
 *
 * Stage 2 (--html <path>): write a standalone preview page. This is a
 * DEVELOPMENT preview only. The shipped plugin renders SVG inside a React
 * slot; users must never be asked to open a generated file.
 *
 * Usage:
 *   node tools/beatgrid.mjs <audio.ogg> [chart.adofai] [--bpm N] [--html out.html]
 */
import fs from 'node:fs';
import path from 'node:path';
import { OggVorbisDecoder } from '@wasm-audio-decoders/ogg-vorbis';
import {
  toMono,
  analyzeFull,
  detrend,
  autocorr,
  collectPeaks,
  scoreAtBpm,
  estimatePhase,
  alignmentScore,
  beatTimes,
  downsamplePeak,
  beatDeviation,
} from '../lib/dsp.js';
import { renderPreview } from '../lib/preview.js';

const HOP = 256;

function parseArgs(argv) {
  const out = { audio: null, chart: null, bpm: null, html: null, ascii: false, from: 0, span: 8, csv: null, click: null, clickSec: 32, floor: null };
  const rest = [];
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--bpm') out.bpm = Number(argv[++i]);
    else if (a === '--html') out.html = argv[++i];
    else if (a === '--ascii') out.ascii = true;
    else if (a === '--from') out.from = Number(argv[++i]);
    else if (a === '--span') out.span = Number(argv[++i]);
    else if (a === '--csv') out.csv = argv[++i];
    else if (a === '--click') out.click = argv[++i];
    else if (a === '--click-sec') out.clickSec = Number(argv[++i]);
    else if (a === '--floor') out.floor = Number(argv[++i]);
    else rest.push(a);
  }
  out.audio = rest[0] ?? null;
  out.chart = rest[1] ?? null;
  return out;
}

async function decodeFile(file) {
  const buf = fs.readFileSync(file);
  const dec = new OggVorbisDecoder();
  await dec.ready;
  const audio = await dec.decodeFile(new Uint8Array(buf));
  dec.free();
  return audio;
}

function readChartOffset(file) {
  if (!file || !fs.existsSync(file)) return null;
  const txt = fs.readFileSync(file, 'utf8');
  const bpm = /"bpm"\s*:\s*([0-9.]+)/.exec(txt);
  const off = /"offset"\s*:\s*([0-9.]+)/.exec(txt);
  return { bpm: bpm ? Number(bpm[1]) : null, offsetMs: off ? Number(off[1]) : null };
}

const args = parseArgs(process.argv);
if (!args.audio) {
  console.error('usage: node tools/beatgrid.mjs <audio.ogg> [chart.adofai] [--bpm N] [--html out.html]');
  process.exit(2);
}

const audio = await decodeFile(args.audio);
const mono = toMono(audio);
const durationSec = audio.samplesDecoded / audio.sampleRate;
const tAna = Date.now();
const analysis = analyzeFull(mono, audio.sampleRate, HOP);
const analyzeMs = Date.now() - tAna;
const { env, hopHz } = analysis;
const det = detrend(env, hopHz);

// pick the BPM to test: explicit > chart > autocorrelation winner
const chart = readChartOffset(args.chart);
let bpm = args.bpm;
let bpmSource = 'explicit';
if (bpm == null && chart?.bpm) { bpm = chart.bpm; bpmSource = 'chart'; }
if (bpm == null) {
  const acData = autocorr(det, hopHz);
  const peaks = collectPeaks(acData, hopHz, 0.1);
  bpm = peaks.length ? Math.round(peaks[0].bpm * 100) / 100 : null;
  bpmSource = 'autocorrelation';
}
if (bpm == null) { console.error('could not determine a BPM'); process.exit(1); }

// Keep 0.12. Lowering to 0.05 lifts "hit rate" from 0.42 to 0.69 but widens
// p85 from 11.8 to 31.1 ms — the extra hits come from weak, drifting peaks.
// Hit rate alone is a misleading metric; always read it together with p85.
const floor = args.floor ?? 0.12;
const phaseEst = estimatePhase(det, hopHz, bpm);
const periodSec = 60 / bpm;
let phaseSec = phaseEst.phaseSec;

// One refinement pass: the median offset between grid beats and the nearest
// real onset is a systematic bias, not noise. Folding it back into the phase
// is free accuracy — same information, better used.
const devRaw = beatDeviation(det, hopHz, bpm, phaseSec, { windowSec: 0.12, floor });
const snapMs = devRaw && devRaw.hits >= 20 && Math.abs(devRaw.medianMs) > 1 ? devRaw.medianMs : 0;
phaseSec += snapMs / 1000;

const phaseFr = phaseSec * hopHz;
const align = alignmentScore(det, hopHz, bpm, phaseFr);

// Off-beat check: if the half-period-shifted grid scores nearly as high,
// we may have locked onto hi-hats instead of kicks. A high ratio alone
// only proves periodicity, not that we picked the right phase.
const periodFrames = (60 * hopHz) / bpm;
const alignOff = alignmentScore(det, hopHz, bpm, phaseFr + periodFrames / 2);
const offBeatRatio = align.ratio > 0 ? alignOff.ratio / align.ratio : null;

// Which band does the grid actually sit on? A kick lives below ~180 Hz, a
// hi-hat above ~4 kHz. A grid that locks the high band is probably riding
// off-beats even though its overall ratio looks healthy.
const bandProbe = (bandEnv) => {
  const d = detrend(bandEnv, hopHz);
  // window:2 — neighbour averaging. Single-frame sampling made the band
  // comparison hypersensitive to sub-frame phase shifts.
  const a = alignmentScore(d, hopHz, bpm, phaseFr, { window: 2 });
  return Math.round(a.ratio * 100) / 100;
};
const bandAlignment = {
  low_kick: bandProbe(analysis.lowEnv),
  mid_snare: bandProbe(analysis.midEnv),
  high_hat: bandProbe(analysis.highEnv),
};

// Millisecond deviation: for each beat, how far is the nearest real onset?
// Reported for the full-band envelope and for the low band (kick) separately,
// because a track can be perfectly on-beat yet not on the kick.
const detLow = detrend(analysis.lowEnv, hopHz);
const deviation = {
  before: devRaw,
  allBands: beatDeviation(det, hopHz, bpm, phaseSec, { windowSec: 0.12, floor }),
  lowBand: beatDeviation(detLow, hopHz, bpm, phaseSec, { windowSec: 0.12, floor }),
};

// how does the phase compare with the chart author's own offset?
let chartPhaseDelta = null;
if (chart?.offsetMs != null) {
  const chartPhaseSec = (chart.offsetMs / 1000) % periodSec;
  let d = phaseSec - chartPhaseSec;
  while (d > periodSec / 2) d -= periodSec;
  while (d < -periodSec / 2) d += periodSec;
  chartPhaseDelta = {
    chartOffsetMs: chart.offsetMs,
    chartPhaseSec: Math.round(chartPhaseSec * 1000) / 1000,
    deltaMs: Math.round(d * 1000),
  };
}

const r = (v, n = 2) => (v == null ? null : Math.round(v * 10 ** n) / 10 ** n);
const beats = beatTimes(bpm, phaseSec, 0, Math.min(durationSec, 12));

const report = {
  file: path.basename(args.audio),
  audio: { sampleRate: audio.sampleRate, durationSec: r(durationSec), decodeErrors: audio.errors.length },
  bpm: { value: r(bpm), source: bpmSource, chartBpm: chart?.bpm ?? null },
  phase: {
    primary: {
      seconds: r(phaseSec, 4),
      offsetMs: r(phaseSec * 1000, 1),
      ratio: r(align.ratio, 2),
    },
    alternate: {
      seconds: r((phaseSec + periodSec / 2) % periodSec, 4),
      offsetMs: r(((phaseSec + periodSec / 2) % periodSec) * 1000, 1),
      ratio: r(alignOff.ratio, 2),
    },
    periodSec: r(periodSec, 4),
    beatsDetected: phaseEst.beats,
    snappedMs: r(snapMs, 1),
    note: 'half-time BPM has two legal grids; choose by bar accent, not by energy alone',
  },
  alignment: {
    onGrid: r(align.gridMean, 4),
    everywhere: r(align.allMean, 4),
    ratio: r(align.ratio, 2),
    offBeatRatio: r(alignOff.ratio, 2),
    offBeatConfidence: r(offBeatRatio, 2),
    verdict:
      align.ratio >= 1.8 && offBeatRatio != null && offBeatRatio < 0.8
        ? 'locked'
        : align.ratio >= 1.8
          ? 'periodic-but-phase-ambiguous'
          : align.ratio >= 1.35
            ? 'fair'
            : 'weak',
  },
  chartPhaseDelta,
  bandAlignment,
  deviation,
  timing: { analyzeMs },
  firstBeats: beats.map((b) => ({ n: b.index, t: r(b.t, 3) })),
};

console.log(JSON.stringify(report, null, 2));

if (args.ascii) {
  console.log('');
  console.log(asciiGrid(det, hopHz, bpm, phaseSec, args.from, args.span, 100));
}

/**
 * Terminal rendering so the grid can be eyeballed without a browser.
 * Envelope on one line, grid on the next: the grid only earns trust if its
 * marks sit under the envelope peaks.
 */
function asciiGrid(env, hopHz, bpm, phaseSec, startSec, spanSec, width) {
  const RAMP = ' .:-=+*#@';
  const start = Math.max(0, startSec);
  const end = start + spanSec;
  const i0 = Math.max(0, Math.floor(start * hopHz));
  const i1 = Math.min(env.length, Math.ceil(end * hopHz));

  const bins = new Array(width).fill(0);
  for (let i = i0; i < i1; i++) {
    const t = i / hopHz;
    const b = Math.min(width - 1, Math.floor(((t - start) / spanSec) * width));
    if (env[i] > bins[b]) bins[b] = env[i];
  }
  let mx = 0.0001;
  for (const v of bins) if (v > mx) mx = v;
  const envLine = bins
    .map((v) => RAMP[Math.max(0, Math.min(RAMP.length - 1, Math.round((v / mx) * (RAMP.length - 1))))])
    .join('');

  const gridLine = new Array(width).fill(' ');
  const period = 60 / bpm;
  let k = Math.floor((start - phaseSec) / period);
  let t = phaseSec + k * period;
  while (t < start) { k++; t = phaseSec + k * period; }
  for (; t < end; k++, t = phaseSec + k * period) {
    const pos = Math.round(((t - start) / spanSec) * width);
    if (pos >= 0 && pos < width) gridLine[pos] = k % 4 === 0 ? '#' : '|';
  }

  const ruler = new Array(width).fill(' ');
  const put = (sec, label) => {
    const pos = Math.round(((sec - start) / spanSec) * width);
    for (let i = 0; i < label.length; i++) {
      const p = pos + i;
      if (p >= 0 && p < width) ruler[p] = label[i];
    }
  };
  put(start, `${start.toFixed(1)}s`);
  put(end - 4, `${end.toFixed(1)}s`);

  return [ruler.join(''), envLine, gridLine.join(''), `grid: ${bpm} BPM, phase ${(phaseSec * 1000).toFixed(0)}ms, # = bar (every 4 beats)`].join('\n');
}

// ---------- development preview ----------
if (args.html) {
  const envFactor = 4;
  const disp = downsamplePeak(det, envFactor);
  const envHz = hopHz / envFactor;

  // Spectrogram for display: peak-hold in time, base64 to keep the page small.
  const bands = analysis.bands;
  const specFactor = 8;
  const specFrames = Math.max(1, Math.floor(analysis.frames / specFactor));
  const specOut = new Uint8Array(specFrames * bands);
  for (let i = 0; i < specFrames; i++) {
    for (let b = 0; b < bands; b++) {
      let mx = 0;
      for (let j = 0; j < specFactor; j++) {
        const idx = (i * specFactor + j) * bands + b;
        if (idx < analysis.spec.length && analysis.spec[idx] > mx) mx = analysis.spec[idx];
      }
      specOut[i * bands + b] = mx;
    }
  }
  const specB64 = Buffer.from(specOut).toString('base64');

  const data = {
    title: path.basename(args.audio),
    bpm: r(bpm),
    phaseSec: phaseSec,
    durationSec: r(durationSec),
    envHz,
    env: Array.from(disp, (v) => Math.round(v * 100) / 100),
    wave: Array.from(downsamplePeak(analysis.wave, envFactor), (v) => Math.round(v * 1000) / 1000),
    specHz: hopHz / specFactor,
    bands,
    specB64,
  };
  const html = renderPreview(data);
  fs.writeFileSync(args.html, html, 'utf8');
  console.log(`\npreview -> ${path.resolve(args.html)}  (development preview only, ${(html.length / 1e6).toFixed(2)} MB)`);
}

// ---------- beat table (CSV) ----------
function formatTimecode(t) {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, '0')}`;
}

function buildCsv(bpmValue, phaseSec, totalSec, beatsPerBar = 4) {
  const period = 60 / bpmValue;
  const rows = ['beat,time_sec,timecode,bar,beat_in_bar,bpm'];
  let n = 0;
  for (let t = phaseSec; t < totalSec; t += period, n++) {
    const bar = Math.floor(n / beatsPerBar) + 1;
    const bib = (n % beatsPerBar) + 1;
    rows.push(`${n},${t.toFixed(3)},${formatTimecode(t)},${bar},${bib},${Math.round(bpmValue * 100) / 100}`);
  }
  return rows.join('\n') + '\n';
}

// ---------- click track (WAV) ----------
function buildClickWav(mono, sampleRate, bpmValue, phaseSec, clickSec, beatsPerBar = 4) {
  const n = Math.min(mono.length, Math.max(1, Math.floor(clickSec * sampleRate)));
  const mix = new Float32Array(n);
  for (let i = 0; i < n; i++) mix[i] = mono[i] * 0.82;

  const period = 60 / bpmValue;
  const clickSamples = Math.max(1, Math.floor(0.04 * sampleRate));
  const decay = sampleRate * 0.01;
  let k = 0;
  for (let t = phaseSec; t < clickSec; t += period, k++) {
    const start = Math.round(t * sampleRate);
    const strong = k % beatsPerBar === 0;
    const freq = strong ? 1600 : 1000;
    const amp = strong ? 0.95 : 0.5;
    for (let j = 0; j < clickSamples; j++) {
      const idx = start + j;
      if (idx < 0 || idx >= n) continue;
      const e = Math.exp(-j / decay);
      mix[idx] += amp * e * Math.sin((2 * Math.PI * freq * j) / sampleRate);
    }
  }

  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, mix[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  return buf;
}

if (args.csv) {
  const csv = buildCsv(bpm, phaseSec, durationSec);
  fs.writeFileSync(args.csv, csv, 'utf8');
  console.log(`csv   -> ${path.resolve(args.csv)}  (${csv.split('\n').length - 2} beats)`);
}

if (args.click) {
  const wav = buildClickWav(mono, audio.sampleRate, bpm, phaseSec, args.clickSec || 32);
  fs.writeFileSync(args.click, wav);
  console.log(`click -> ${path.resolve(args.click)}  (${(wav.length / 1e6).toFixed(2)} MB, first ${args.clickSec || 32}s + click)`);
}

