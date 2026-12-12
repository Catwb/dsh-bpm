/**
 * 高速曲引擎：恒定高速曲的 BPM 与 offset。
 *
 * 为什么单独一套，而不是给常规引擎改参数：
 *
 *   常规曲用自相关，lag 是整数。2024 BPM 在常规的 5.8 ms hop 下只占 5 个
 *   lag，峰全挤在一起，什么都分不开。这里把 hop 压到 0.73 ms，2024 落在
 *   lag 41，相邻 lag 才有区分度。代价几乎为零：实测帧数翻四倍，谱通量
 *   耗时不变（272 vs 323 ms / 60 秒），瓶颈不在 FFT。
 *
 * ## 层歧义：这里是「给候选」，不是「猜一个」
 *
 * 音频测出的是脉冲频率，谱面写的是作者设的 BPM，两者不必然相等。2021 那首
 * 恰好每拍一敲，测出 2021.02；换成三连音的编曲，同样的谱面会测出 3031 或
 * 1515。这不是算法不够好，是问题本身没有唯一解。
 *
 * 试过六种自动选层的判据，全部失败，记在这里免得重走：
 *
 *   - 平均相位向量长度 |mean(exp(i·2π·t/p))|：2021/2024 选对，2022/2023
 *     跳到 2 倍（4043/4045）
 *   - 相位直方图众数占比：2023 被判成一半
 *   - 覆盖率（有峰的拍 / 总拍数）：四首全判成 1/4 速（488/509/504/326）
 *   - 拍数≈峰数：前提是每拍恰好一峰，而峰检测做不到（4817 拍只检出 3731–4111）
 *   - 自相关主峰：lag 82（一半）比正确的 lag 41 分还高
 *   - 调制谱权重排序：2022 那首正确层只排第 3
 *
 * 所以本模块输出一张候选表，每层附调制权重、相位集中度、offset，由调用方
 * 决定用哪个。有谱面时应当用谱面对齐（chart.js 的 compareWithChart），
 * 那才是唯一可靠的依据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio, extensionOf, SUPPORTED_EXTENSIONS } from './decode.js'
import { toMono, makeFFT } from './dsp.js'

// ---------- 滤波 ----------

function lowpass(sr, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * q)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 - cos0) / 2) / a0,
    b1: (1 - cos0) / a0,
    b2: ((1 - cos0) / 2) / a0,
    a1: (-2 * cos0) / a0,
    a2: (1 - alpha) / a0,
  }
}

function highpass(sr, fc, q = Math.SQRT1_2) {
  const w0 = (2 * Math.PI * fc) / sr
  const alpha = Math.sin(w0) / (2 * q)
  const cos0 = Math.cos(w0)
  const a0 = 1 + alpha
  return {
    b0: ((1 + cos0) / 2) / a0,
    b1: (-(1 + cos0)) / a0,
    b2: ((1 + cos0) / 2) / a0,
    a1: (-2 * cos0) / a0,
    a2: (1 - alpha) / a0,
  }
}

function applyBiquad(input, c) {
  const out = new Float64Array(input.length)
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0
  for (let i = 0; i < input.length; i++) {
    const x0 = input[i]
    const y0 = c.b0 * x0 + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2
    out[i] = y0
    x2 = x1; x1 = x0
    y2 = y1; y1 = y0
  }
  return out
}

/** 正反向各滤一次，相位抵消，避免滤波本身移动瞬态 */
function filtfilt(input, coeffs) {
  const forward = applyBiquad(input, coeffs)
  const reversed = new Float64Array(forward.length)
  for (let i = 0; i < forward.length; i++) reversed[i] = forward[forward.length - 1 - i]
  const backward = applyBiquad(reversed, coeffs)
  const out = new Float64Array(input.length)
  for (let i = 0; i < out.length; i++) out[i] = backward[backward.length - 1 - i]
  return out
}

// ---------- 包络与峰 ----------

function rmsEnvelope(samples, frameSize, hopSize) {
  const count = Math.max(0, Math.floor((samples.length - frameSize) / hopSize) + 1)
  const out = new Float64Array(count)
  for (let i = 0; i < count; i++) {
    const start = i * hopSize
    let sum = 0
    for (let j = 0; j < frameSize; j++) {
      const v = samples[start + j]
      sum += v * v
    }
    out[i] = Math.sqrt(sum / frameSize)
  }
  return out
}

function pickPeaks(env, envHz, { floorRatio = 0.3, minGapSec = 0.008 } = {}) {
  const sorted = Array.from(env).sort((a, b) => a - b)
  const p95 = sorted[Math.floor(sorted.length * 0.95)]
  const threshold = p95 * floorRatio
  const minGap = Math.max(1, Math.round(minGapSec * envHz))
  const peaks = []
  for (let i = 1; i < env.length - 1; i++) {
    if (env[i] < threshold) continue
    if (env[i] < env[i - 1] || env[i] < env[i + 1]) continue
    if (peaks.length > 0 && i - peaks[peaks.length - 1] < minGap) {
      if (env[i] > env[peaks[peaks.length - 1]]) peaks[peaks.length - 1] = i
      continue
    }
    peaks.push(i)
  }
  return peaks.map((i) => i / envHz)
}

// ---------- 相位 ----------

function phaseStats(peakTimes, period, bins = 360) {
  let re = 0, im = 0
  const hist = new Float64Array(bins)
  for (const t of peakTimes) {
    let frac = (t / period) % 1
    if (frac < 0) frac += 1
    const angle = 2 * Math.PI * frac
    re += Math.cos(angle)
    im += Math.sin(angle)
    let b = Math.floor(frac * bins)
    if (b >= bins) b = bins - 1
    hist[b] += 1
  }
  const n = peakTimes.length || 1
  const vectorR = Math.hypot(re / n, im / n)

  let bestBin = 0
  let bestVal = -1
  for (let b = 0; b < bins; b++) {
    const v = hist[(b - 1 + bins) % bins] * 0.5 + hist[b] + hist[(b + 1) % bins] * 0.5
    if (v > bestVal) { bestVal = v; bestBin = b }
  }
  const prev = hist[(bestBin - 1 + bins) % bins]
  const cur = hist[bestBin]
  const next = hist[(bestBin + 1) % bins]
  const denom = prev - 2 * cur + next
  const delta = Math.abs(denom) > 1e-12 ? (0.5 * (prev - next)) / denom : 0
  const offsetSec = ((bestBin + delta) / bins) * period

  let near = 0
  for (let d = -2; d <= 2; d++) near += hist[(bestBin + d + bins) % bins]

  return { vectorR, offsetSec, histogramShare: near / n }
}

function refine(peakTimes, period0, { spanRatio = 0.03, steps = 241 } = {}) {
  let best = { period: period0, vectorR: -1, offsetSec: 0, histogramShare: 0 }
  const lo = Math.log(period0 * (1 - spanRatio))
  const hi = Math.log(period0 * (1 + spanRatio))
  for (let i = 0; i <= steps; i++) {
    const period = Math.exp(lo + ((hi - lo) * i) / steps)
    const s = phaseStats(peakTimes, period)
    if (s.vectorR > best.vectorR) {
      best = { period, vectorR: s.vectorR, offsetSec: s.offsetSec, histogramShare: s.histogramShare }
    }
  }
  return best
}

// ---------- 调制谱 ----------

export function modulationPeaks(seg, envHz, { loHz = 1.5, hiHz = 70, top = 8 } = {}) {
  const win = seg.length
  if (win < 512) return []
  let nfft = 2048
  while (nfft < win) nfft *= 2
  const fft = makeFFT(nfft)
  const bins = nfft / 2 + 1
  const mag = new Float64Array(bins)
  const buf = new Float64Array(nfft)
  let mean = 0
  for (let i = 0; i < win; i++) mean += seg[i]
  mean /= win
  for (let i = 0; i < win; i++) {
    buf[i] = (seg[i] - mean) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / win))
  }
  fft(buf, mag)

  const loBin = Math.max(1, Math.floor((loHz * nfft) / envHz))
  const hiBin = Math.min(bins - 2, Math.ceil((hiHz * nfft) / envHz))
  const peaks = []
  for (let b = loBin; b <= hiBin; b++) {
    if (mag[b] < mag[b - 1] || mag[b] < mag[b + 1]) continue
    const denom = mag[b - 1] - 2 * mag[b] + mag[b + 1]
    const delta = Math.abs(denom) > 1e-12 ? (0.5 * (mag[b - 1] - mag[b + 1])) / denom : 0
    const hz = ((b + delta) * envHz) / nfft
    peaks.push({ bpm: hz * 60, weight: mag[b] })
  }
  peaks.sort((a, b) => b.weight - a.weight)
  return peaks.slice(0, top)
}

// ---------- 主流程 ----------

const round = (v, digits = 2) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const f = 10 ** digits
  const r = Math.round(v * f) / f
  return Object.is(r, -0) ? 0 : r
}

/**
 * 分析一首高速曲。
 *
 * @param {string} inputPath
 * @param {object} opts
 * @param {number} opts.windowSec  调制谱窗口，默认 8
 * @param {number} opts.stepSec    滑窗步进（只用于曲线），默认 1
 * @param {number} opts.minBpm     候选下限，默认 600
 * @param {number} opts.maxBpm     候选上限，默认 4500
 */
export async function analyzeHighBpm(inputPath, opts = {}) {
  const started = Date.now()
  const windowSec = opts.windowSec ?? 8
  const stepSec = opts.stepSec ?? 1
  const minBpm = opts.minBpm ?? 600
  const maxBpm = opts.maxBpm ?? 4500
  const maxSeconds = opts.maxSeconds ?? 1200

  const ext = extensionOf(inputPath)
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new Error('unsupported audio format: ' + ext + ' (supported: ' + SUPPORTED_EXTENSIONS.join(' / ') + ')')
  }

  const bytes = new Uint8Array(fs.readFileSync(inputPath))
  const decodeMs = Date.now() - started
  const audio = await decodeAudio(bytes, path.basename(inputPath))
  const mono = toMono(audio)
  const sr = audio.sampleRate
  const totalSec = Math.min(mono.length / sr, maxSeconds)
  const limit = Math.min(mono.length, Math.round(totalSec * sr))
  const samples = limit < mono.length ? mono.subarray(0, limit) : mono

  // 40–9000 Hz 全频。
  //
  // 试过改成中频 180–4000（对齐 analyzeFull 的 midEnv 与 DESIGN §10.17），
  // 结果一半好一半坏，已回退：
  //
  //   Seedbean 1380  不在候选 → 第 12 名（误差 0.005%）     ✓
  //   2021           第 1     → 不在候选                    ✗
  //   2022           第 1     → 第 3                        ✗
  //   2024           第 3     → 第 6                        ✗
  //
  // 中频剔掉 hi-hat 的同时，也剔掉了 2021 那类曲子的主要拍源——对它们来说
  // hi-hat 就是拍子。这是半个改动：dsh-timing 是双频带各自出候选再取共识，
  // 并且配合分段（它 81 段里 1380 来自 mid、690 来自 high）。要动就得一起动，
  // 单独换频带只会拆东墙补西墙。
  const filtered = filtfilt(filtfilt(samples, highpass(sr, 40)), lowpass(sr, 9000))

  const FRAME = Math.max(32, Math.round(0.0029 * sr))
  const HOP = Math.max(8, Math.round(0.000726 * sr))
  const env = rmsEnvelope(filtered, FRAME, HOP)
  const envHz = sr / HOP
  const durationSec = samples.length / sr
  const peaks = pickPeaks(env, envHz)

  const winSamples = Math.round(windowSec * envHz)
  const spectrum = env.length >= winSamples
    ? modulationPeaks(env.subarray(0, winSamples), envHz, { loHz: minBpm / 60, hiHz: maxBpm / 60 })
    : modulationPeaks(env, envHz, { loHz: minBpm / 60, hiHz: maxBpm / 60 })

  // 每个调制峰及其整数倍关系都列成候选，交给调用方挑
  const candidates = []
  const seen = new Set()
  for (const peak of spectrum) {
    for (const mult of [0.5, 2 / 3, 1, 1.5, 2]) {
      const bpm0 = peak.bpm * mult
      if (bpm0 < minBpm || bpm0 > maxBpm) continue
      const key = Math.round(bpm0 / 5)
      if (seen.has(key)) continue
      seen.add(key)
      const best = refine(peaks, 60 / bpm0)
      const bpm = 60 / best.period
      if (bpm < minBpm || bpm > maxBpm) continue
      candidates.push({
        bpm: round(bpm, 2),
        relationToPeak: mult === 1 ? 'main' : String(mult),
        peakBpm: round(peak.bpm, 1),
        modulationWeight: round(peak.weight, 2),
        phaseConcentration: round(best.vectorR, 3),
        offsetMs: round(best.offsetSec * 1000, 1),
      })
    }
  }
  candidates.sort((a, b) => (b.phaseConcentration ?? 0) - (a.phaseConcentration ?? 0))
  const top = candidates[0] ?? null

  // 按绝对量级分档：1.25 倍一档，每档列最强的两个。
  //
  // 为什么需要它：Seedbean 那首真值是 1380，它确实在候选里（1380.12，误差
  // 0.009%），但排在第十三位；而按「相对主候选的整数倍」分组时，主候选是
  // 2464，1380/2464 = 0.56，不属于 ×1/2、×2/3、×1 任何一档，等于被整条藏掉。
  //
  // 档宽和每档数量都是试出来的：1.5 倍、每档 1 个时，1380 仍被同档更强的
  // 992 挤掉，照样看不到。1.25 倍 + 每档 2 个，1380 才露出来。
  //
  // 它是候选表的第二层：整数倍关系回答「同一脉冲还有哪些读法」，量级分档
  // 回答「还有没有别的速度区间」。
  const byScale = []
  const ascending = [...candidates].sort((a, b) => a.bpm - b.bpm)
  for (const c of ascending) {
    const last = byScale[byScale.length - 1]
    if (last === undefined || c.bpm >= last.topBpm) {
      byScale.push({ bottomBpm: c.bpm, topBpm: c.bpm * 1.25, all: [c] })
    } else {
      last.all.push(c)
    }
  }
  const candidatesByScale = []
  for (const bucket of byScale) {
    const ordered = bucket.all.slice().sort(
      (x, y) => (y.phaseConcentration ?? 0) - (x.phaseConcentration ?? 0),
    )
    for (const c of ordered.slice(0, 2)) {
      candidatesByScale.push({
        bpm: c.bpm,
        offsetMs: c.offsetMs,
        phaseConcentration: c.phaseConcentration,
        rangeLowBpm: round(bucket.bottomBpm, 1),
        rangeHighBpm: round(bucket.topBpm, 1),
      })
    }
  }

  // 逐窗 BPM 曲线：只给读数，不参与判定
  const curve = []
  const stepSamples = Math.max(1, Math.round(stepSec * envHz))
  if (env.length >= winSamples) {
    for (let start = 0; start + winSamples <= env.length; start += stepSamples) {
      const seg = env.subarray(start, start + winSamples)
      const local = modulationPeaks(seg, envHz, { loHz: minBpm / 60, hiHz: maxBpm / 60, top: 1 })
      if (local.length === 0) continue
      curve.push({
        t: round((start + winSamples / 2) / envHz, 2),
        bpm: round(local[0].bpm, 1),
        score: round(local[0].weight, 2),
      })
    }
  }

  // 恒定判定：不做。
  //
  // 试过七种判据，全部被层跳污染，记录在此免得重走：
  //
  //   - 逐窗 BPM 的 p90/p10 跨度：四首全判成可变（跨度 4.0–5.4）
  //   - 命中率（窗口 top1 落在主候选 ±5% 的比例）：0.05–0.33，恒定曲也判可变
  //   - 前后半段 top1 之比：2021/2022 都是 1.999、2023 是 4.0，恒定的曲子
  //     前后半段锁在不同层，比值照样是整数倍
  //   - 另外四种在调制谱权重、相位覆盖率、拍数匹配、自相关上也试过，见文件头
  //
  // 共同根因：整首算一次得到的「主候选」和逐窗/分段算得到的最强峰，经常不是
  // 同一层。只要判据里出现「在某段上取最强峰」，就会把层跳读成速度变化。
  //
  // 所以只报告「有没有测到」和候选表本身。变速要靠分段，而分段需要先解决
  // 每段内部的层歧义——那件事按当前证据没有纯音频解。
  const verdict = candidates.length === 0 ? 'uncertain' : 'measured'

  return {
    ok: top !== null,
    file: {
      name: path.basename(inputPath),
      path: path.resolve(inputPath),
      bytes: bytes.length,
      format: ext,
    },
    audio: {
      sampleRate: sr,
      channels: audio.channelData.length,
      durationSec: round(durationSec, 1),
      truncated: limit < mono.length,
    },
    engine: {
      kind: 'high-bpm',
      envelopeHopMs: round((HOP / sr) * 1000, 3),
      frameMs: round((FRAME / sr) * 1000, 3),
      bandHz: [40, 9000],
      windowSec,
      peakCount: peaks.length,
      peakDensityPerSec: durationSec > 0 ? round(peaks.length / durationSec, 1) : null,
    },
    tempo: {
      verdict,
      bpm: top === null ? null : top.bpm,
      offsetMs: top === null ? null : top.offsetMs,
      candidates,
      candidatesByScale,
      note: verdict === 'uncertain'
        ? '没有找到可用的调制峰，无法给出速度。'
        : '音频测出的是脉冲频率，谱面 BPM 由作者设定，两者可能相差整数倍。'
          + '请对照候选表选择用哪一层，本工具不替你猜。'
          + '变速曲需要分段，本引擎只给整曲的候选。',
    },
    chartReady: top === null
      ? null
      : {
          mode: 'single-tempo',
          bpm: top.bpm,
          offsetMs: top.offsetMs,
          doubledBpm: round(top.bpm * 2, 2),
          halvedBpm: round(top.bpm / 2, 2),
          note: '高速曲：把 BPM 与 offset 填进谱面。候选表列出同一脉冲的其它整数倍读法。',
        },
    series: { curve },
    timings: { decodeMs, totalMs: Date.now() - started },
  }
}
