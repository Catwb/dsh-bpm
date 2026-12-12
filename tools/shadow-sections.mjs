/**
 * 新旧分段器影子对比。
 *
 * 拿同一份 series.curve 喂给两套算法，并列打印结果。生产代码一行不动——
 * lib/dsp.js 里的 detectSections 照常跑，这里只是把新算法的答案摆在旁边。
 *
 * 合成样本有真值，所以这一轮不只是「不倒退」验证，是能证明「更准」的：
 * 尤其是 S8，那是一条旧算法会整条漏掉的慢渐变。
 *
 *   node tools/shadow-sections.mjs
 *   DSH_BPM_SAMPLES=... node tools/shadow-sections.mjs     # 加上真实曲目
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { analyzeTrack } from '../lib/analyze.js'
import { detectSections } from '../lib/dsp.js'
import { detectSectionsBIC, calibratePenalty } from './sections-bic.mjs'
import { detectSectionsTStat } from './sections-tstat.mjs'

const SR = 44100

// ---------- WAV 合成 ----------

function click(samples, atSec, amp) {
  const n = Math.floor(0.045 * SR)
  const start = Math.round(atSec * SR)
  for (let i = 0; i < n; i++) {
    const idx = start + i
    if (idx < 0 || idx >= samples.length) break
    const t = i / SR
    const env = Math.exp(-t * 55)
    const tone = Math.sin(2 * Math.PI * 150 * t) * 0.72 + Math.sin(2 * Math.PI * 900 * t) * 0.28
    samples[idx] += env * tone * amp
  }
}

/**
 * 按「节拍描述」生成：每个元素 {bpm, durSec}，bpm 可以是数字（恒速）
 * 也可以是 {from, to}（这段内线性渐变）。
 */
function synthesize(profile, { noiseDb = null } = {}) {
  const total = profile.reduce((a, p) => a + p.durSec, 0)
  const samples = new Float32Array(Math.ceil(SR * (total + 2)))
  let cursor = 1.0

  for (const part of profile) {
    const until = cursor + part.durSec
    if (typeof part.bpm === 'number') {
      // 恒速段按整小节推进，跟真实曲目的重拍一致
      const beatSec = 60 / part.bpm
      let t = cursor
      while (t < until - 1e-6) {
        const inBar = Math.round((t - cursor) / beatSec) % 4
        click(samples, t, inBar === 0 ? 0.95 : 0.62)
        t += beatSec
      }
    } else {
      // 渐变段按拍推进，BPM 随时间连续变化
      const { from, to } = part.bpm
      let t = cursor
      const span = Math.max(1e-6, until - cursor)
      while (t < until - 1e-6) {
        const progress = (t - cursor) / span
        click(samples, t, 0.7)
        t += 60 / (from + (to - from) * progress)
      }
    }
    cursor = until
  }

  if (noiseDb !== null) {
    const amp = Math.pow(10, noiseDb / 20)
    for (let i = 0; i < samples.length; i++) {
      samples[i] += (Math.random() * 2 - 1) * amp
    }
  }
  return samples
}

function writeWav(file, samples) {
  const dataSize = samples.length * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(SR, 24)
  buf.writeUInt32LE(SR * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i]
    if (v > 1) v = 1
    else if (v < -1) v = -1
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  fs.writeFileSync(file, buf)
}

// ---------- 样本清单 ----------

const cases = [
  {
    name: 'S1 steady-140',
    want: 1,
    truth: 'steady 140 全程',
    profile: [{ bpm: 140, durSec: 60 }],
  },
  {
    name: 'S2 ramp-140-220',
    want: 1,
    truth: 'ramp 140→220 全程',
    profile: [{ bpm: { from: 140, to: 220 }, durSec: 60 }],
  },
  {
    name: 'S3 steady40 + ramp',
    want: 2,
    truth: 'steady 140 (0-40) / ramp 140→220 (40-)',
    profile: [{ bpm: 140, durSec: 40 }, { bpm: { from: 140, to: 220 }, durSec: 50 }],
  },
  {
    name: 'S4 steady20 + ramp',
    want: 2,
    truth: 'steady 140 (0-20) / ramp 140→220 (20-)',
    profile: [{ bpm: 140, durSec: 20 }, { bpm: { from: 140, to: 220 }, durSec: 50 }],
  },
  {
    name: 'S5 ramp + steady',
    want: 2,
    truth: 'ramp 140→200 (0-40) / steady 200 (40-)',
    profile: [{ bpm: { from: 140, to: 200 }, durSec: 40 }, { bpm: 200, durSec: 40 }],
  },
  {
    name: 'S6 三段',
    want: 3,
    truth: 'steady 140 / ramp 140→200 / steady 200',
    profile: [
      { bpm: 140, durSec: 25 },
      { bpm: { from: 140, to: 200 }, durSec: 25 },
      { bpm: 200, durSec: 25 },
    ],
  },
  {
    name: 'S7 S3 + 噪声',
    want: 2,
    truth: '同 S3，叠 -25 dB 白噪',
    profile: [{ bpm: 140, durSec: 40 }, { bpm: { from: 140, to: 220 }, durSec: 50 }],
    noiseDb: -25,
  },
  {
    name: 'S8 慢渐变',
    want: 1,
    truth: 'ramp 120→160，200 秒',
    profile: [{ bpm: { from: 120, to: 160 }, durSec: 200 }],
    slow: true,
  },
]

// ---------- 运行 ----------

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shadow-'))
const rows = []

function summarizeSections(result) {
  if (result === null) return '（拒答）'
  if (result.sections.length === 0) return '（无段）'
  return result.sections.map((s) => {
    if (s.kind === 'steady') return '定 ' + s.bpm + ' [' + s.startSec + '-' + s.endSec + ']'
    return '变 ' + s.startBpm + '→' + s.endBpm + ' [' + s.startSec + '-' + s.endSec + ']'
  }).join(' | ')
}

async function runCase(item) {
  const file = path.join(tmpDir, item.name.replace(/[^\w-]/g, '_') + '.wav')
  writeWav(file, synthesize(item.profile, { noiseDb: item.noiseDb ?? null }))

  let result
  try {
    result = await analyzeTrack({ path: file })
  } catch (error) {
    rows.push({ name: item.name, truth: item.truth, error: error && error.message })
    return
  }

  // 两者喂同一份曲线，对比才公平
  const curve = (result.series && result.series.curve ? result.series.curve : [])
    .filter((p) => p.bpm > 0 && p.t != null)

  const oldProfile = detectSections(curve)
  const tProfile = detectSectionsTStat(curve)
  // BIC 那套已经证明 τ 无解，这里给一个合理量级（1.2×点数）看看它的最好表现
  const bicProfile = detectSectionsBIC(curve, { penalty: Math.round(curve.length * 1.2), minPoints: 4 })

  const countOf = (p) => (p === null ? null : p.sections.length)
  const want = item.want ?? null
  const verdictOf = (p) => {
    if (want === null) return ' '
    return countOf(p) === want ? '✓' : '✗'
  }

  rows.push({
    name: item.name,
    truth: item.truth,
    want,
    verdict: result.tempo.verdict,
    windows: curve.length,
    old: summarizeSections(oldProfile),
    oldMark: verdictOf(oldProfile),
    bic: summarizeSections(bicProfile),
    bicMark: verdictOf(bicProfile),
    tstat: summarizeSections(tProfile),
    tstatMark: verdictOf(tProfile),
    sigma: bicProfile ? bicProfile.sigma : null,
    slow: item.slow === true,
  })
}

console.log('')
console.log('合成样本（真值已知）')
for (const item of cases) await runCase(item)

// 用 S3 的曲线定标 τ
let calib = null
{
  const file = path.join(tmpDir, 'S3_steady40___ramp.wav')
  if (fs.existsSync(file)) {
    const result = await analyzeTrack({ path: file })
    const curve = result.series.curve.filter((p) => p.bpm > 0 && p.t != null)
    calib = calibratePenalty(curve, { trials: 80 })
  }
}

// 真实曲目
const samplesRoot = process.env.DSH_BPM_SAMPLES || ''
const realFiles = samplesRoot !== '' && fs.existsSync(samplesRoot)
  ? [
      'Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg',
      'SuggestedCopy7 - Cheerio!.ogg',
      'Compressed/BPBE1.ogg',
    ].filter((f) => fs.existsSync(path.join(samplesRoot, f)))
  : []

if (realFiles.length > 0) {
  console.log('')
  console.log('真实曲目')
  for (const f of realFiles) {
    let result
    try {
      result = await analyzeTrack({ path: path.join(samplesRoot, f) })
    } catch (error) {
      rows.push({ name: f, truth: '-', error: error && error.message })
      continue
    }
    const curve = result.series.curve.filter((p) => p.bpm > 0 && p.t != null)
    const oldProfile = detectSections(curve)
    const tProfile = detectSectionsTStat(curve)
    const bicProfile = detectSectionsBIC(curve, { penalty: Math.round(curve.length * 1.2), minPoints: 4 })
    rows.push({
      name: path.basename(f).slice(0, 34),
      truth: '已知力度：' + result.tempo.verdict,
      want: null,
      verdict: result.tempo.verdict,
      windows: curve.length,
      old: summarizeSections(oldProfile),
      oldMark: ' ',
      bic: summarizeSections(bicProfile),
      bicMark: ' ',
      tstat: summarizeSections(tProfile),
      tstatMark: ' ',
      sigma: bicProfile ? bicProfile.sigma : null,
    })
  }
}

// ---------- 打印 ----------

console.log('')
let lastGroup = null
for (const row of rows) {
  const group = row.want === null ? 'real' : (row.slow ? 'slow' : 'synth')
  if (group !== lastGroup) {
    if (group === 'real') { console.log(''); console.log('真实曲目（没有真值，只看有没有倒退）') }
    lastGroup = group
  }
  console.log('')
  console.log((row.slow ? '>>> ' : '    ') + row.name + (row.want === null ? '' : '   真值段数 ' + row.want))
  console.log('      描述    ' + row.truth)
  if (row.error) {
    console.log('      错误    ' + row.error)
    continue
  }
  console.log('      生产    ' + row.verdict + '（' + row.windows + ' 窗口，σ=' + (row.sigma === null ? '-' : row.sigma.toFixed(4)) + '）')
  console.log('      旧 ' + row.oldMark + '    ' + row.old)
  console.log('      BIC' + row.bicMark + '    ' + row.bic)
  console.log('      t  ' + row.tstatMark + '    ' + row.tstat)
}

const scored = rows.filter((r) => r.want !== null && !r.error)
if (scored.length > 0) {
  const count = (key) => scored.filter((r) => r[key] === '✓').length
  console.log('')
  console.log('段数正确 ' + scored.length + ' 首里：旧 ' + count('oldMark') + ' / BIC ' + count('bicMark') + ' / t ' + count('tstatMark'))
}

console.log('')
if (calib !== null) {
  console.log('τ 定标（S3 曲线，80 次置换重排，95 分位）')
  console.log('  建议 τ = ' + calib.penalty + '（τ=0 时噪声数据平均切出 ' + calib.falseSegmentsAtZero + ' 段）')
} else {
  console.log('τ 定标：跳过（S3 未生成）')
}

try {
  fs.rmSync(tmpDir, { recursive: true, force: true })
} catch {
  // 临时目录清不掉不影响结论
}
console.log('')
