#!/usr/bin/env node
/**
 * Variable-tempo probe.
 *
 * The whole point of this tool is to answer one question before anything else:
 * on a track that does NOT change tempo, does the sliding window invent
 * segments? A false positive here is worse than a miss — it teaches people to
 * distrust the readout.
 *
 * Usage:
 *   node tools/tempocurve.mjs <audio.ogg> [--win 12] [--step 2] [--tol 0.035] [--ascii]
 */
import fs from 'node:fs';
import path from 'node:path';
import { OggVorbisDecoder } from '@wasm-audio-decoders/ogg-vorbis';
import { toMono, analyzeFull, detrend, tempoCurve, analyzeTempo, downsamplePeak } from '../lib/dsp.js';
import { renderTempoPreview } from '../lib/tempo-preview.js';

const HOP = 256;

function parseArgs(argv) {
  const out = { audio: null, win: 12, step: 2, tol: 0.035, ascii: false, html: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--win') out.win = Number(argv[++i]);
    else if (a === '--step') out.step = Number(argv[++i]);
    else if (a === '--tol') out.tol = Number(argv[++i]);
    else if (a === '--ascii') out.ascii = true;
    else if (a === '--html') out.html = argv[++i];
    else out.audio = a;
  }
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

const args = parseArgs(process.argv);
if (!args.audio) {
  console.error('usage: node tools/tempocurve.mjs <audio.ogg> [--win 12] [--step 2] [--tol 0.035] [--ascii] [--html out.html]');
  process.exit(2);
}
// Hard boundary: tempo DETECTION reads audio only. A chart may be used later
// to check the answer, but it must never enter the measurement — otherwise the
// result just echoes whatever the chart already says and proves nothing.
if (/\.adofai$/i.test(args.audio)) {
  console.error('refusing a .adofai argument: this tool measures audio, not charts.');
  process.exit(2);
}

const audio = await decodeFile(args.audio);
const mono = toMono(audio);
const durationSec = audio.samplesDecoded / audio.sampleRate;
const { env, wave, hopHz } = analyzeFull(mono, audio.sampleRate, HOP);
const det = detrend(env, hopHz);

const curve = tempoCurve(det, hopHz, { winSec: args.win, stepSec: args.step });
const tempo = analyzeTempo(curve, { tolerance: args.tol });

const bpmVals = curve.filter((p) => p.bpm != null).map((p) => p.bpm);
const sorted = [...bpmVals].sort((a, b) => a - b);
const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : null;

// Octave jitter: how often a window reports a tempo outside the folded band.
// High values mean the same music is being read at 2x or 1/2x window to window.
const outside = bpmVals.filter((b) => b < 80 || b >= 170).length;
const octaveJitter = bpmVals.length ? Math.round((outside / bpmVals.length) * 100) / 100 : null;

console.log(JSON.stringify({
  file: path.basename(args.audio),
  durationSec: Math.round(durationSec * 10) / 10,
  settings: { win: args.win, step: args.step, tolerance: args.tol },
  windows: curve.length,
  bpmMedianRaw: median == null ? null : Math.round(median * 100) / 100,
  octaveJitter,
  verdict: tempo.verdict,
  mainBpm: tempo.mainBpm,
  mainCoverage: tempo.mainCoverage,
  segments: tempo.segments,
  droppedFragments: tempo.droppedFragments,
  note:
    tempo.verdict === 'constant'
      ? 'single tempo — no change invented'
      : tempo.verdict === 'harmonic-variant'
        ? 'same tempo; a sustained 3:2 or 2:1 reading appears (feel, not speed)'
        : tempo.verdict === 'changes'
          ? 'at least one sustained region at a genuinely different tempo'
          : 'not enough signal to decide',
}, null, 2));

if (args.ascii && bpmVals.length) {
  console.log('');
  const folded = curve.filter((p) => p.folded != null).map((p) => p.folded);
  const fs = [...folded].sort((a, b) => a - b);
  const lo = Math.floor(fs[0] / 5) * 5;
  const hi = Math.ceil(fs[fs.length - 1] / 5) * 5;
  const H = 14;
  const W = Math.min(curve.length, 100);
  const grid = Array.from({ length: H }, () => new Array(W).fill(' '));
  for (let x = 0; x < W; x++) {
    const p = curve[Math.floor((x / W) * curve.length)];
    if (!p || p.folded == null) continue;
    const y = Math.round((1 - (p.folded - lo) / Math.max(1, hi - lo)) * (H - 1));
    grid[y][x] = p.score > 0.5 ? '#' : '+';
  }
  console.log(`BPM ${hi} ┐  (folded)`);
  for (const row of grid) console.log('     │' + row.join(''));
  console.log(`BPM ${lo} ┘  ${curve.length} windows / ${Math.round(durationSec)}s`);
}

if (args.html) {
  const envFactor = 4;
  const disp = downsamplePeak(wave, envFactor);
  const r2 = (v) => (v == null ? null : Math.round(v * 100) / 100);
  // A triplet/octave segment is the SAME tempo with a different feel, so its
  // equivalent tempo is the main one. An 'other' segment is a genuinely
  // different speed and MUST keep its own reading — folding it into the main
  // tempo would erase the very change we are trying to show.
  const segments = tempo.segments.map((s) => ({
    ...s,
    equivalentBpm: s.label === 'triplet' || s.label === 'octave' ? tempo.mainBpm : s.bpm,
  }));
  const html = renderTempoPreview({
    title: path.basename(args.audio),
    durationSec: Math.round(durationSec * 10) / 10,
    envHz: hopHz / envFactor,
    wave: Array.from(disp, (v) => Math.round(v * 1000) / 1000),
    curve: curve.map((p) => ({ t: r2(p.t), folded: r2(p.folded), bpm: r2(p.bpm), score: p.score })),
    segments,
    mainBpm: tempo.mainBpm,
    verdict: tempo.verdict,
  });
  fs.writeFileSync(args.html, html, 'utf8');
  console.log(`html  -> ${path.resolve(args.html)}  (${(html.length / 1e3).toFixed(0)} KB)`);
}
