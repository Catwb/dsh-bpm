#!/usr/bin/env node
/**
 * Run the analysis over a whole chart library and report only what a human
 * needs to look at.
 *
 * The point is NOT a nice table of every track — it is finding the tracks where
 * the measurement is untrustworthy. A batch that prints 40 rows of plausible
 * numbers hides the two that are wrong; this one ranks suspicion first.
 *
 * Usage:
 *   node tools/batch.mjs <directory> [--limit N] [--json out.json]
 */

import fs from 'node:fs'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'
import { SUPPORTED_EXTENSIONS } from '../lib/decode.js'
import { readChart, describeRelation } from '../lib/chart.js'

/** The chart that ships beside an audio file, if any. Never used for measuring. */
function findChart(audioPath) {
  let dir = path.dirname(audioPath)
  for (let depth = 0; depth < 2; depth++) {
    for (const name of ['level.adofai', 'backup.adofai']) {
      const candidate = path.join(dir, name)
      if (fs.existsSync(candidate)) return candidate
    }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

const argv = process.argv.slice(2)
let root = null
let limit = Infinity
let jsonOut = null
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--limit') limit = Number(argv[++i])
  else if (argv[i] === '--json') jsonOut = argv[++i]
  else root = argv[i]
}
if (root === null) {
  console.error('usage: node tools/batch.mjs <directory> [--limit N] [--json out.json]')
  process.exit(2)
}

/** Every supported audio file under `dir`, recursively. */
function collect(dir, out = []) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collect(full, out)
    else if (SUPPORTED_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) out.push(full)
  }
  return out
}

/** m:ss */
function clock(seconds) {
  const total = Number(seconds)
  if (!Number.isFinite(total) || total < 0) return '—'
  const minutes = Math.floor(total / 60)
  const rest = Math.round(total - minutes * 60)
  return minutes + ':' + String(rest).padStart(2, '0')
}

/** Fixed-width pad that counts CJK characters as two columns. */
function pad(text, width) {
  const value = String(text)
  let columns = 0
  for (const character of value) columns += /[\u3000-\u9fff\uff00-\uffef]/.test(character) ? 2 : 1
  return value + ' '.repeat(Math.max(0, width - columns))
}

const base = path.resolve(root)
const files = collect(base).slice(0, limit)
if (files.length === 0) {
  console.error('no ' + SUPPORTED_EXTENSIONS.join('/') + ' files under ' + base)
  process.exit(1)
}
console.log('扫描 ' + base + ' → ' + files.length + ' 首\n')

const rows = []
for (let i = 0; i < files.length; i++) {
  const file = files[i]
  const relative = path.relative(base, file)
  const started = Date.now()
  let row
  try {
    const result = await analyzeTrack({ path: file })
    const segments = result.tempo.segments
    const ready = result.chartReady !== undefined && result.chartReady !== null ? result.chartReady : null
    const readings = Array.isArray(result.tempo.readings) ? result.tempo.readings : []
    row = {
      relative,
      ok: true,
      durationSec: result.audio.durationSec,
      verdict: result.tempo.verdict,
      confidence: result.confidence !== undefined && result.confidence !== null ? result.confidence.level : null,
      reasons: result.confidence !== undefined && result.confidence !== null && Array.isArray(result.confidence.reasons)
        ? result.confidence.reasons
        : [],
      mainBpm: result.tempo.mainBpm,
      // The recommended grid, not the folded median: they differ whenever the
      // folded value is not the grid the beats land on.
      recommend: ready !== null ? ready.bpm : null,
      otherReading: readings.length > 1 ? readings[1].bpm : null,
      offsetMs: ready !== null ? ready.offsetMs : null,
      firstSoundMs: ready !== null ? ready.firstSoundMs : null,
      segments: segments.length,
      otherSegments: segments.filter((segment) => segment.label === 'other').length,
      octaveJitter: result.tempo.octaveJitter,
      p85: result.phase !== null && result.phase !== undefined && result.phase.hitQuality !== undefined
        && result.phase.hitQuality.allBands !== null
        ? result.phase.hitQuality.allBands.p85Ms
        : null,
      alignment: result.phase !== null && result.phase !== undefined && result.phase.alignment !== undefined
        ? result.phase.alignment.ratio
        : null,
      notes: result.tempo.note,
      ms: Date.now() - started,
    }

    // Cross-check against the chart that ships with the level. The chart is an
    // independent source: it never reached the measurement, which is exactly what
    // makes agreement meaningful. Only the RELATION is scored, because a chart
    // legitimately uses any member of the same pulse family.
    const chartPath = findChart(file)
    if (chartPath !== null) {
      try {
        const chart = readChart(chartPath)
        const relation = chart.bpm === null ? null : describeRelation(row.recommend === null ? row.mainBpm : row.recommend, chart.bpm)
        row.chartBpm = chart.bpm
        row.relation = relation === null ? null : relation.kind
        row.relationText = relation === null ? null : relation.text
      } catch (error) {
        row.chartBpm = null
        row.relation = 'unreadable'
      }
    }
  } catch (error) {
    row = {
      relative,
      ok: false,
      error: String(error && error.message !== undefined ? error.message : error),
      ms: Date.now() - started,
    }
  }
  rows.push(row)
  const mark = row.ok ? '' : '  ← 失败'
  process.stdout.write('[' + String(i + 1).padStart(2) + '/' + files.length + '] '
    + pad(relative.length > 46 ? relative.slice(0, 44) + '…' : relative, 48)
    + pad(row.ms + ' ms', 9) + mark + '\n')
}

// ---------------------------------------------------------------- report
console.log('\n' + '='.repeat(124))
console.log(pad('文件', 40) + pad('时长', 7) + pad('判定', 12) + pad('置信', 6)
  + pad('推荐', 9) + pad('谱面', 8) + pad('关系', 12) + pad('段', 4) + pad('p85', 8) + pad('对齐', 6))
console.log('-'.repeat(124))
for (const row of rows) {
  if (!row.ok) {
    console.log(pad(row.relative.slice(0, 38), 40) + '  ERROR: ' + row.error)
    continue
  }
  console.log(
    pad(row.relative.length > 38 ? '…' + row.relative.slice(-37) : row.relative, 40)
    + pad(clock(row.durationSec), 7)
    + pad(row.verdict, 12)
    + pad(row.confidence === null ? '—' : row.confidence, 6)
    + pad(row.recommend === null ? (row.mainBpm === null ? '—' : row.mainBpm) : row.recommend, 9)
    + pad(row.chartBpm === undefined ? '' : (row.chartBpm === null ? '—' : row.chartBpm), 8)
    + pad(row.relation === undefined ? '' : row.relation, 12)
    + pad(row.segments, 4)
    + pad(row.p85 === null ? '—' : row.p85 + ' ms', 8)
    + pad(row.alignment === null ? '—' : row.alignment, 6),
  )
}

// ------------------------------------------------------------- suspicion
const suspicious = rows.filter((row) => {
  if (!row.ok) return true
  if (row.verdict === 'uncertain') return true
  if (row.confidence === 'low') return true
  if (row.octaveJitter !== null && row.octaveJitter > 0.5) return true
  if (row.p85 !== null && row.p85 > 40) return true
  if (row.alignment !== null && row.alignment < 1.8) return true
  return false
})

console.log('\n' + '='.repeat(110))
if (suspicious.length === 0) {
  console.log('没有需要复核的曲目。')
} else {
  console.log('需要复核的 ' + suspicious.length + ' 首：\n')
  for (const row of suspicious) {
    const reasons = []
    if (!row.ok) reasons.push('分析失败')
    if (row.verdict === 'uncertain') reasons.push('判定 uncertain')
    if (row.confidence === 'low') {
      reasons.push('置信度 low' + (Array.isArray(row.reasons) && row.reasons.length > 0 ? '：' + row.reasons.join('；') : ''))
    }
    if (row.octaveJitter !== null && row.octaveJitter > 0.5) reasons.push('八度抖动 ' + row.octaveJitter)
    if (row.p85 !== null && row.p85 > 40) reasons.push('p85 ' + row.p85 + ' ms')
    if (row.alignment !== null && row.alignment < 1.8) reasons.push('对齐 ' + row.alignment)
    console.log('  ' + row.relative)
    console.log('    ' + reasons.join(' · '))
  }
}

// ------------------------------------------------------------ chart accuracy
const checked = rows.filter((row) => row.ok && typeof row.chartBpm === 'number')
if (checked.length > 0) {
  // A variable-tempo track has no single recommended BPM, so it cannot be
  // compared one-to-one; counting it as a miss would understate the result.
  const comparable = checked.filter((row) => row.relation !== null && row.relation !== undefined)
  const inFamily = comparable.filter((row) => row.relation === 'same' || row.relation === 'octave'
    || row.relation === 'ratio-3:2' || row.relation === 'ratio-4:3')
  const exact = comparable.filter((row) => row.relation === 'same')
  console.log('\n' + '='.repeat(110))
  console.log('与谱面对照：' + checked.length + ' 首有谱面 · ' + comparable.length + ' 首可逐首对照'
    + '（变速曲无单一推荐，不计入）')
  console.log('  ' + exact.length + ' 首同速 · ' + inFamily.length + ' 首落在同一脉冲家族 · '
    + (comparable.length - inFamily.length) + ' 首对不上')
  for (const row of comparable) {
    if (row.relation === 'unrelated' || row.relation === 'unreadable') {
      console.log('  对不上  ' + row.relative)
      console.log('          推荐 ' + (row.recommend === null ? row.mainBpm : row.recommend)
        + ' vs 谱面 ' + row.chartBpm + (row.relationText === null ? '' : '（' + row.relationText + '）'))
    }
  }
}

if (jsonOut !== null) {
  fs.writeFileSync(path.resolve(jsonOut), JSON.stringify(rows, null, 2), 'utf8')
  console.log('\nJSON -> ' + path.resolve(jsonOut))
}
