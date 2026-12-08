#!/usr/bin/env node
/**
 * Smoke test for the plugin's analysis path, without a Harness.
 *
 * The development tools under `tools/` call `dsp.js` directly; this one goes
 * through the same entry point the `bpm_analyze` tool uses, so a regression in
 * `lib/analyze.js` or `lib/report.js` shows up here instead of in a live session.
 *
 * Usage:
 *   node tools/smoke.mjs <audio.ogg|wav> [--out report.html]
 */

import fs from 'node:fs'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'
import { renderReport } from '../lib/report.js'
import { readChart, describeRelation, compareWithChart } from '../lib/chart.js'
import { buildReportText, buildToolResult } from '../index.js'

/**
 * Walk a value the way a lossless-JSON check does.
 *
 * DSH rejects a tool result whose JSON round trip is not identical, and `-0`
 * breaks exactly that: `JSON.stringify(-0)` is `"0"`, so the value comes back
 * changed and the whole call fails with `value is not lossless JSON`. That
 * defect was invisible to every ground check that did not run this comparison.
 */
function losslessProblems(value, path = '$', out = []) {
  const round = JSON.parse(JSON.stringify(value === undefined ? null : value))
  const walk = (original, restored, at) => {
    if (typeof original === 'number') {
      if (!Number.isFinite(original)) out.push(at + ' is not finite (' + original + ')')
      else if (Object.is(original, -0) && !Object.is(restored, -0)) out.push(at + ' is -0, JSON gives 0')
      else if (original !== restored) out.push(at + ' changed: ' + original + ' -> ' + restored)
      return
    }
    if (original === null || typeof original !== 'object') return
    for (const key of Object.keys(original)) walk(original[key], restored === null ? undefined : restored[key], at + '.' + key)
  }
  walk(value, round, path)
  return out
}

const argv = process.argv.slice(2)
let audio = null
let out = null
let chart = null
let wantText = false
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--out') out = argv[++i]
  else if (argv[i] === '--chart') chart = argv[++i]
  else if (argv[i] === '--text') wantText = true
  else audio = argv[i]
}
if (audio === null) {
  console.error('usage: node tools/smoke.mjs <audio.ogg|wav> [--chart level.adofai] [--out report.html] [--text]')
  process.exit(2)
}

const result = await analyzeTrack({ path: audio })

// The chart is read only to check a finished answer, and it is read before the
// page is rendered so the report can show the comparison too.
let chartCheck = null
if (chart !== null) {
  try {
    const parsed = readChart(chart)
    const suggested = result.chartReady !== null && result.chartReady !== undefined
      && typeof result.chartReady.bpm === 'number'
      ? result.chartReady.bpm
      : result.tempo.mainBpm
    const relation = parsed.bpm === null ? null : describeRelation(suggested, parsed.bpm)
    // Same function the tool uses; see lib/chart.js.
    chartCheck = compareWithChart(result, parsed, relation)
  } catch (error) {
    chartCheck = { path: chart, error: String(error.message !== undefined ? error.message : error) }
  }
}

const target = out !== null ? out : path.join(path.dirname(audio), path.basename(audio, path.extname(audio)) + '-bpm-smoke.html')
const html = renderReport(result, { generatedAt: new Date().toISOString(), chartCheck })
fs.writeFileSync(target, html, 'utf8')

// Structural checks: a blank page or a broken payload has shipped here before.
const problems = []
if (!html.includes('<!DOCTYPE html>')) problems.push('no doctype')
if (!html.includes('id="payload"')) problems.push('no payload block')
if (!html.includes('id="chart"')) problems.push('no chart svg')
if (!html.includes('</html>')) problems.push('truncated document')
const payloadMatch = /<script id="payload" type="application\/json">([\s\S]*?)<\/script>/.exec(html)
if (payloadMatch === null) {
  problems.push('payload block could not be extracted')
} else {
  try {
    const parsed = JSON.parse(payloadMatch[1])
    if (!Array.isArray(parsed.series.curve)) problems.push('payload has no curve series')
    if (!Array.isArray(parsed.series.wave.values)) problems.push('payload has no wave series')
  } catch (error) {
    problems.push('payload is not valid JSON: ' + String(error.message !== undefined ? error.message : error))
  }
}

const summary = {
  file: result.file.name,
  durationSec: result.audio.durationSec,
  verdict: result.tempo.verdict,
  readings: result.tempo.readings.map((reading) => reading.bpm),
  segments: result.tempo.segments.map((segment) => ({
    span: segment.startSec + '-' + segment.endSec,
    bpm: segment.equivalentBpm,
    doubled: segment.doubledBpm,
    label: segment.label,
  })),
  candidates: result.candidates.slice(0, 3).map((candidate) => candidate.bpm),
  phaseSec: result.phase !== null && result.phase.phaseSec !== undefined ? result.phase.phaseSec : null,
  phaseScope: result.phase !== null && result.phase.scope !== undefined ? result.phase.scope : null,
  confidence: result.confidence,
  chartReady: result.chartReady,
  alignment: result.phase !== null && result.phase.alignment !== undefined ? result.phase.alignment : null,
  hitP85: result.phase !== null && result.phase.hitQuality !== undefined && result.phase.hitQuality.allBands !== null
    ? result.phase.hitQuality.allBands.p85Ms
    : null,
  timings: result.timings,
  html: { path: target, bytes: Buffer.byteLength(html, 'utf8') },
  problems,
}

// Cross-check against the chart, which is an independent source and never
// reached the measurement.
if (chartCheck !== null) summary.chart = chartCheck

// The tool result must survive a JSON round trip unchanged, or DSH refuses the
// whole call. Checked here because it only shows up through the tool channel.
const toolResult = buildToolResult(result, chartCheck, {
  path: target,
  bytes: Buffer.byteLength(html, 'utf8'),
  error: null,
})
const jsonProblems = losslessProblems(toolResult)
if (jsonProblems.length > 0) {
  problems.push('tool result is not lossless JSON: ' + jsonProblems.join('; '))
}

if (wantText) {
  console.log('================ 工具会返回的文本 ================')
  console.log('')
  console.log(buildReportText(result, target, chartCheck, null))
  console.log('')
  console.log('================ 结构化摘要 ================')
}
console.log(JSON.stringify(summary, null, 2))
process.exit(problems.length === 0 ? 0 : 1)
