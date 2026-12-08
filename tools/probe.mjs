#!/usr/bin/env node
/**
 * BPM probe: decode an ogg/vorbis file, extract an onset envelope,
 * and estimate tempo by autocorrelation with parabolic peak refinement.
 *
 * Doctrine: never emit a single confident number when the signal is
 * octave-ambiguous. Report the candidate family and, when a chart is
 * supplied, score the chart's own BPM candidates directly.
 *
 * Usage: node tools/probe.mjs <audio.ogg> [chart.adofai]
 */
import fs from 'node:fs';
import path from 'node:path';
import { OggVorbisDecoder } from '@wasm-audio-decoders/ogg-vorbis';

const FRAME = 1024;
const HOP = Number(process.env.BPM_HOP || 256); // envelope rate = sampleRate / HOP
const MIN_BPM = 60;
const MAX_BPM = 200;
const PEAK_FLOOR = 0.10;

// ---------- FFT (iterative radix-2) ----------
function makeFFT(n) {
  const levels = Math.round(Math.log2(n));
  const cosT = new Float64Array(n / 2);
  const sinT = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cosT[i] = Math.cos((2 * Math.PI * i) / n);
    sinT[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let x = i, r = 0;
    for (let j = 0; j < levels; j++) { r = (r << 1) | (x & 1); x >>= 1; }
    rev[i] = r;
  }
  const re = new Float64Array(n);
  const im = new Float64Array(n);

  return function fft(input, outMag) {
    for (let i = 0; i < n; i++) { re[i] = input[rev[i]]; im[i] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0; j < half; j++) {
          const k = j * step, c = cosT[k], s = sinT[k];
          const a = i + j, b = a + half;
          const tre = re[b] * c + im[b] * s;
          const tim = -re[b] * s + im[b] * c;
          re[b] = re[a] - tre; im[b] = im[a] - tim;
          re[a] += tre; im[a] += tim;
        }
      }
    }
    for (let i = 0; i < outMag.length; i++) outMag[i] = Math.hypot(re[i], im[i]);
  };
}

async function decodeFile(file) {
  const buf = fs.readFileSync(file);
  const dec = new OggVorbisDecoder();
  await dec.ready;
  const audio = await dec.decodeFile(new Uint8Array(buf));
  dec.free();
  return audio;
}

function toMono(audio) {
  const n = audio.channelData[0].length;
  if (audio.channelData.length === 1) return audio.channelData[0];
  const out = new Float32Array(n);
  const L = audio.channelData[0], R = audio.channelData[1];
  for (let i = 0; i < n; i++) out[i] = (L[i] + R[i]) * 0.5;
  return out;
}

// ---------- onset envelope via spectral flux ----------
function onsetEnvelope(samples, sampleRate) {
  const fft = makeFFT(FRAME);
  const bins = FRAME / 2 + 1;
  const mag = new Float64Array(bins);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));

  const hopHz = sampleRate / HOP;
  const binHz = sampleRate / FRAME;
  const lowBin = Math.min(bins - 1, Math.round(180 / binHz));   // kick / bass
  const midBin = Math.min(bins - 1, Math.round(4000 / binHz));  // snare / body

  const frames = Math.max(0, Math.floor((samples.length - FRAME) / HOP));
  const env = new Float32Array(frames);
  const prev = new Float64Array(bins);
  const frame = new Float64Array(FRAME);

  for (let f = 0; f < frames; f++) {
    const off = f * HOP;
    for (let i = 0; i < FRAME; i++) frame[i] = samples[off + i] * win[i];
    fft(frame, mag);
    let flux = 0;
    for (let k = 1; k <= midBin && k < bins; k++) {
      const d = mag[k] - prev[k];
      if (d > 0) flux += d * (k <= lowBin ? 2.0 : 1.0);
    }
    env[f] = flux;
    for (let k = 0; k < bins; k++) prev[k] = mag[k];
  }
  return { env, hopHz };
}

function detrend(env, hopHz) {
  const win = Math.max(3, Math.round(hopHz * 0.4));
  const out = new Float32Array(env.length);
  let sum = 0;
  for (let i = 0; i < env.length; i++) {
    sum += env[i];
    if (i >= win) sum -= env[i - win];
    const mean = sum / Math.min(i + 1, win);
    const v = env[i] - mean;
    out[i] = v > 0 ? v : 0;
  }
  let s2 = 0;
  for (let i = 0; i < out.length; i++) s2 += out[i] * out[i];
  const std = Math.sqrt(s2 / Math.max(1, out.length)) || 1;
  for (let i = 0; i < out.length; i++) out[i] /= std;
  return out;
}

// ---------- autocorrelation, including bins just outside the lag range ----------
function autocorr(env, hopHz) {
  const minLag = Math.max(2, Math.floor((60 * hopHz) / MAX_BPM));
  const maxLag = Math.min(env.length - 3, Math.ceil((60 * hopHz) / MIN_BPM));
  const lo = Math.max(1, minLag - 2);
  const hi = Math.min(env.length - 2, maxLag + 2);
  const ac = new Float64Array(hi + 2);
  for (let lag = lo; lag <= hi; lag++) {
    let s = 0;
    const n = env.length - lag;
    for (let i = 0; i < n; i++) s += env[i] * env[i + lag];
    ac[lag] = s / n;
  }
  let mx = 0;
  for (let lag = minLag; lag <= maxLag; lag++) if (ac[lag] > mx) mx = ac[lag];
  if (mx > 0) for (let lag = lo; lag <= hi; lag++) ac[lag] /= mx;
  return { ac, minLag, maxLag, lo, hi };
}

// ---------- parabolic interpolation around a peak ----------
function refinePeak(ac, lag) {
  const y0 = ac[lag - 1], y1 = ac[lag], y2 = ac[lag + 1];
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) < 1e-12) return lag;
  const delta = (0.5 * (y0 - y2)) / denom;
  if (Math.abs(delta) > 0.5) return lag;
  return lag + delta;
}

const lagToBpm = (lag, hopHz) => (60 * hopHz) / lag;

function collectPeaks({ ac, minLag, maxLag }, hopHz) {
  const peaks = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (ac[lag] >= ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > PEAK_FLOOR) {
      const refined = refinePeak(ac, lag);
      peaks.push({ lag, refined, bpm: lagToBpm(refined, hopHz), score: ac[lag] });
    }
  }
  peaks.sort((a, b) => b.score - a.score);
  return peaks;
}

/** Score an arbitrary BPM against the autocorrelation curve (with interpolation). */
function scoreAtBpm(acData, hopHz, bpm) {
  const { ac, lo, hi } = acData;
  const lag = (60 * hopHz) / bpm;
  if (lag < lo || lag > hi) return null;
  const i = Math.floor(lag);
  const frac = lag - i;
  const j = Math.min(hi, i + 1);
  return ac[i] * (1 - frac) + ac[j] * frac;
}

function describeCandidate(p, acData, hopHz) {
  const r = (v) => (v === null ? null : Math.round(v * 100) / 100);
  return {
    bpm: r(p.bpm),
    score: Math.round(p.score * 1000) / 1000,
    half: r(scoreAtBpm(acData, hopHz, p.bpm * 2)),
    double: r(scoreAtBpm(acData, hopHz, p.bpm / 2)),
  };
}

/** Compare the chart's BPM against its own half/double readings. */
function chartVerdict(chart, acData, hopHz) {
  if (!chart || !chart.bpm) return null;
  const at = scoreAtBpm(acData, hopHz, chart.bpm);
  const half = scoreAtBpm(acData, hopHz, chart.bpm / 2);
  const dbl = scoreAtBpm(acData, hopHz, chart.bpm * 2);
  const r = (v) => (v === null ? null : Math.round(v * 1000) / 1000);
  let verdict = 'inconclusive';
  if (at !== null) {
    const best = Math.max(at, half ?? 0, dbl ?? 0);
    if (best === at && at > 0.35) verdict = 'chart-bpm-supported';
    else if (dbl !== null && dbl === best && dbl > at + 0.15) verdict = 'chart-looks-half-time';
    else if (half !== null && half === best && half > at + 0.15) verdict = 'chart-looks-double-time';
  }
  return {
    chartBpm: chart.bpm,
    scoreAtChart: r(at),
    scoreAtHalf: r(half),
    scoreAtDouble: r(dbl),
    verdict,
  };
}

function readChart(file) {
  if (!file || !fs.existsSync(file)) return null;
  const txt = fs.readFileSync(file, 'utf8');
  const bpm = /"bpm"\s*:\s*([0-9.]+)/.exec(txt);
  const off = /"offset"\s*:\s*([0-9.]+)/.exec(txt);
  return { bpm: bpm ? Number(bpm[1]) : null, offset: off ? Number(off[1]) : null };
}

// ---------- main ----------
const audioPath = process.argv[2];
if (!audioPath) {
  console.error('usage: node tools/probe.mjs <audio.ogg> [chart.adofai]');
  process.exit(2);
}
const chartPath = process.argv[3];

const tDec = Date.now();
const audio = await decodeFile(audioPath);
const decodeMs = Date.now() - tDec;

const mono = toMono(audio);
const duration = audio.samplesDecoded / audio.sampleRate;

const tAna = Date.now();
const { env, hopHz } = onsetEnvelope(mono, audio.sampleRate);
const det = detrend(env, hopHz);
const acData = autocorr(det, hopHz);
const peaks = collectPeaks(acData, hopHz);
const analMs = Date.now() - tAna;

const chart = readChart(chartPath);
const r2 = (v) => Math.round(v * 100) / 100;

const report = {
  file: path.basename(audioPath),
  audio: {
    sampleRate: audio.sampleRate,
    channels: audio.channelData.length,
    durationSec: r2(duration),
    decodeErrors: audio.errors.length,
  },
  timing: { decodeMs, analyzeMs: analMs },
  envelope: { frames: env.length, hopHz: r2(hopHz) },
  chart,
  chartCheck: chartVerdict(chart, acData, hopHz),
  candidates: peaks.slice(0, 6).map((p) => describeCandidate(p, acData, hopHz)),
};

console.log(JSON.stringify(report, null, 2));
