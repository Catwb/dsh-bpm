#!/usr/bin/env node
/**
 * Read an ADOFAI chart and reconstruct its BPM timeline.
 *
 * Ground truth for variable-tempo validation. Two things make this non-obvious:
 *   1. SetSpeed has two modes: 'Bpm' sets the tempo outright, 'Multiplier'
 *      scales whatever was in force. Handling only one of them gives nonsense.
 *   2. Events sit on `floor` indices, not seconds. To get a time axis we walk
 *      every tile and accumulate 60/bpm, assuming 1 tile = 1 beat. The summed
 *      duration must land near the real audio length, otherwise the assumption
 *      is wrong for this chart — that check is the whole safety net.
 *
 * Usage:
 *   node tools/read-chart.mjs <searchRoot> [dirMatch]
 */
import fs from 'node:fs';
import path from 'node:path';

const root = process.argv[2] ?? 'D:\\steam';
const want = (process.argv[3] ?? 'PLUM_MEGAMIX').toLowerCase();

function findCharts(dir, depth = 0) {
  const out = [];
  if (depth > 8) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name.toLowerCase().startsWith('.')) continue;
      out.push(...findCharts(full, depth + 1));
    } else if (e.isFile() && e.name.toLowerCase().endsWith('.adofai')) {
      const lower = full.toLowerCase();
      if (!want || lower.includes(want)) out.push(full);
    }
  }
  return out;
}

const charts = findCharts(root).sort((a, b) => {
  const an = path.basename(a).toLowerCase();
  const bn = path.basename(b).toLowerCase();
  // prefer the live chart over its backup
  if (an.startsWith('level') && !bn.startsWith('level')) return -1;
  if (bn.startsWith('level') && !an.startsWith('level')) return 1;
  return fs.statSync(b).size - fs.statSync(a).size;
});
if (!charts.length) {
  console.error('no matching .adofai under ' + root);
  process.exit(1);
}
const chartPath = charts[0];
// ADOFAI writes UTF-8 with a BOM *and* emits trailing commas, so JSON.parse
// rejects it on both counts. Neither is valid JSON; both are normal for charts.
const raw = fs.readFileSync(chartPath, 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/,\s*([}\]])/g, '$1');
const doc = JSON.parse(raw);

const bpm0 = doc.settings?.bpm ?? doc.bpm;
const offsetMs = doc.settings?.offset ?? doc.offset ?? 0;
const events = doc.events ?? doc.actions ?? [];

const speedEvents = events.filter((e) => e && e.eventType === 'SetSpeed' && e.active !== false);

// highest floor touched
let maxFloor = 0;
for (const e of events) {
  const f = Number(e?.floor);
  if (Number.isFinite(f) && f > maxFloor) maxFloor = f;
}
for (const k of ['pathData', 'angleData']) {
  if (Array.isArray(doc[k])) maxFloor = Math.max(maxFloor, doc[k].length - 1);
}

// events keyed by floor
const byFloor = new Map();
for (const e of speedEvents) {
  const f = Number(e.floor);
  if (!byFloor.has(f)) byFloor.set(f, []);
  byFloor.get(f).push(e);
}

let bpm = bpm0;
let t = offsetMs / 1000;
const timeline = [];
const segments = [];
let segStart = { t: offsetMs / 1000, floor: 0, bpm };

for (let floor = 0; floor <= maxFloor; floor++) {
  const here = byFloor.get(floor);
  if (here) {
    for (const ev of here) {
      const before = bpm;
      if (ev.speedType === 'Bpm') bpm = Number(ev.beatsPerMinute);
      else if (ev.speedType === 'Multiplier') bpm = before * Number(ev.bpmMultiplier);
      if (bpm !== before) {
        segments.push({ ...segStart, endT: t, endFloor: floor });
        segStart = { t, floor, bpm };
      }
    }
  }
  timeline.push({ floor, t, bpm });
  t += 60 / bpm;
}
segments.push({ ...segStart, endT: t, endFloor: maxFloor });

const speedList = speedEvents.map((e) => ({
  floor: e.floor,
  type: e.speedType,
  bpm: e.beatsPerMinute,
  mult: e.bpmMultiplier,
}));

const totalSec = t;

// Only sustained regions are musical tempo. The other several hundred
// SetSpeed entries are per-tile easing (26.667 BPM = 160/6 etc) and would
// otherwise swamp the comparison.
const stable = segments
  .filter((s) => s.endT - s.t >= 3)
  .map((s) => ({
    startSec: Math.round(s.t * 10) / 10,
    endSec: Math.round(s.endT * 10) / 10,
    bpm: Math.round(s.bpm * 100) / 100,
    floor: s.floor,
  }));

console.log(JSON.stringify({
  chart: path.basename(chartPath),
  chartBytes: raw.length,
  globalBpm: bpm0,
  offsetMs,
  maxFloor,
  speedEventCount: speedEvents.length,
  rawSegmentCount: segments.length,
  stableSegmentCount: stable.length,
  computedDurationSec: Math.round(totalSec * 100) / 100,
  durationNote: 'assumes 1 tile = 1 beat; compare against the audio length',
  stableSegments: stable,
}, null, 2));

// also write a compact CSV next to nothing sensitive
const outCsv = path.join(process.cwd(), 'out', 'chart-bpm-truth.csv');
try {
  fs.mkdirSync(path.dirname(outCsv), { recursive: true });
  const lines = ['floor,time_sec,bpm'];
  for (const p of timeline) lines.push(`${p.floor},${p.t.toFixed(4)},${p.bpm}`);
  fs.writeFileSync(outCsv, lines.join('\n') + '\n', 'utf8');
  console.log(`\ntimeline -> ${outCsv}  (${timeline.length} tiles)`);
} catch (e) {
  console.log(`\n(could not write timeline csv: ${e.message})`);
}
