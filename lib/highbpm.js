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
import { estimateLeadInRange } from './leadin.js'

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

function pickPeaks(env, envHz, { floorRatio = 0.3, minGapSec = 0.008, timeOffsetSec = 0 } = {}) {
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
  // rmsEnvelope 的第 i 帧覆盖 [i·hop, i·hop + frame)，中心在 i·hop + frame/2。
  // 只写 i/envHz 会少掉半帧（约 1.45 ms），在 2024 BPM（一拍 29.6 ms）上是
  // 5% 的拍长——影响每一段的 offset。
  return peaks.map((i) => i / envHz + timeOffsetSec)
}

// ---------- 相位 ----------

// ---------- 相位向量用的 sin/cos 查表（65536 点）+ 线性插值 ----------
// 只服务 refine 搜索阶段的 vectorR 评分；offset 仍由胜出周期的精确 phaseStats 计算。
const TRIG_SIZE = 65536
let trigSin = null
let trigCos = null
function trigTables() {
  if (trigSin === null) {
    trigSin = new Float64Array(TRIG_SIZE + 1)
    trigCos = new Float64Array(TRIG_SIZE + 1)
    for (let i = 0; i <= TRIG_SIZE; i++) {
      const a = (2 * Math.PI * i) / TRIG_SIZE
      trigSin[i] = Math.sin(a)
      trigCos[i] = Math.cos(a)
    }
  }
  return { sin: trigSin, cos: trigCos }
}

/**
 * 精调（refine）搜索阶段只需要相位向量的长度 vectorR，不需要直方图，也不分配数组。
 * 胜出的周期再由 refine 调一次完整 phaseStats 取 offsetSec / histogramShare，
 * 所以 offset 的精度不受这里的近似影响。
 *
 * 1.7.8 的两处提速是逐位等价的：不建 360 桶直方图（单独约 1.05–1.07×）；用
 * `x - Math.floor(x)` 代替 `x % 1`（正数时截断即向下取整、减法精确）。两者叠加
 * 2022/2021/2024 三首 refine 合计 1.26–1.30×，vectorR 最大差 0。
 *
 * 1.7.9：每峰一次的 cos/sin（每次 refine 跑 241 步）换成 65536 点查表 + 线性插值。
 * 表步长 h = 2π/65536，插值截断误差 |e| ≤ h²/8 ≈ 1.15e-9，vectorR 是 n 个单位
 * 相量的平均，误差同量级，±n 次累加的舍入差在 1e-11 量级。实测 2021–2024 +
 * Seedbean 五首共 138 次 refine：胜出 period / offsetSec / histogramShare 全部严格
 * 相同，vectorR 最大绝对差 7.4e-11，整份 analyzeHighBpm 输出（除 timings）逐字符
 * 相同；refine 再快 3.86–4.06×，整进程端到端快 2.0–2.2×（Seedbean 18.2→8.7 s）。
 *
 * 注意：这是数值近似，不再是逐位等价。若两个周期的 vectorR 差距小到 1e-9 量级，
 * 胜出者可能换到相邻一步（period 步长约 0.02%，offset 变化为微秒级）。改表大小或
 * 插值方式时必须重跑上述五首对照。
 */
function phaseVector(peakTimes, period) {
  const { sin, cos } = trigTables()
  let re = 0, im = 0
  for (const t of peakTimes) {
    let frac = t / period
    frac = frac - Math.floor(frac)
    if (frac < 0) frac += 1
    // frac ∈ [0, 1)。frac 极接近 1 时 frac*65536 会舍入到 65536，钳一下避免越界。
    const u = frac * TRIG_SIZE
    let i = Math.floor(u)
    if (i >= TRIG_SIZE) i = TRIG_SIZE - 1
    const f = u - i
    re += cos[i] + (cos[i + 1] - cos[i]) * f
    im += sin[i] + (sin[i + 1] - sin[i]) * f
  }
  const n = peakTimes.length || 1
  return Math.hypot(re / n, im / n)
}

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
  // bestBin === 0 且抛物线 delta < 0 时相位会算成负数，回绕到周期末尾。
  let offsetSec = ((bestBin + delta) / bins) * period
  if (offsetSec < 0) offsetSec += period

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
    const r = phaseVector(peakTimes, period)
    if (r > best.vectorR) { best.period = period; best.vectorR = r }
  }
  if (best.vectorR === -1) return best
  // 只在胜出的周期上做一次完整统计（直方图 → offsetSec / histogramShare）
  const s = phaseStats(peakTimes, best.period)
  return { period: best.period, vectorR: best.vectorR, offsetSec: s.offsetSec, histogramShare: s.histogramShare }
}

// ---------- 调制谱 ----------

/**
 * 对一段包络做调制谱，返回前几个峰。
 *
 * `minSnr` 是峰高相对频带内中位数的倍数。没有这道门控时，纯噪声里的局部
 * 极大值也会被塞进候选——实测 2022 那首的 840.91 / 959.79 就是这么来的。
 *
 * 但**允许返回空数组**，不做「至少留一个」的保底：安静段或减速段本来就没有
 * 高速脉冲，强行保底等于把 4203.31 那种假峰放进种子集。全曲一个种子都没有时，
 * 由调用方退回整曲候选表。
 */
export function modulationPeaks(seg, envHz, { loHz = 1.5, hiHz = 70, top = 8, minSnr = 0 } = {}) {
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

  // 噪声底分频段算，不能用整条频带的中位数。
  //
  // 调制谱在高频自然滚降，整条频带的中位数会被拉低——结果 minSnr 对低频偏松、
  // 对 2000+ BPM 的高频偏严。Seedbean 的覆盖率从 96% 掉到 81%，有一部分就是
  // 高频段被过度过滤造成的。
  const BAND_COUNT = 4
  let floors = null
  if (minSnr > 0 && hiBin > loBin) {
    const span = hiBin - loBin + 1
    floors = new Float64Array(BAND_COUNT)
    for (let i = 0; i < BAND_COUNT; i++) {
      const a = loBin + Math.floor((span * i) / BAND_COUNT)
      const b = loBin + Math.floor((span * (i + 1)) / BAND_COUNT) - 1
      const arr = []
      for (let x = a; x <= b; x++) arr.push(mag[x])
      arr.sort((p, q) => p - q)
      floors[i] = arr.length > 0 ? arr[Math.floor(arr.length / 2)] : 0
    }
  }
  const floorAt = (b) => {
    if (floors === null) return 0
    const span = hiBin - loBin + 1
    const idx = Math.min(BAND_COUNT - 1, Math.floor(((b - loBin) / span) * BAND_COUNT))
    return floors[idx]
  }

  const peaks = []
  for (let b = loBin; b <= hiBin; b++) {
    if (mag[b] < mag[b - 1] || mag[b] < mag[b + 1]) continue
    const floor = floorAt(b)
    if (floor > 0 && mag[b] / floor < minSnr) continue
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
 * 段内的候选层：以该段的参考值为基准，检查它的简单整数倍各有几成窗口命中。
 *
 * 为什么每段都要带候选层而不是一个 bpm：**段边界可信，段内哪一层不可信**。
 * 实测 2023 的主段报 992（真值 2023 的一半）、2024 的主段报 1012（同样是
 * 一半）——半速层的能量起伏更强，纯音频分不出它和基频层哪个才是谱面 BPM。
 * 与其二选一猜，不如把两三层都列出来，由对照谱面的人来决定。
 */
function segmentCandidates(windows, a, b, refBpm, tolerance) {
  const RELATIONS = [1, 2, 0.5, 1.5, 2 / 3, 4 / 3, 0.75, 3]
  // 分母只数「有候选的窗口」：宽容跟踪的网格里空窗是未知，不是没命中。
  // 严格路径的 windows 全是非空窗，这个数就是 b - a + 1，行为不变。
  let informative = 0
  for (let i = a; i <= b; i++) if (windows[i].length > 0) informative++
  const out = []
  for (const relation of RELATIONS) {
    const target = refBpm * relation
    let hits = 0
    for (let i = a; i <= b; i++) {
      for (const c of windows[i]) {
        if (Math.abs(Math.log2(c.bpm / target)) <= tolerance) { hits++; break }
      }
    }
    const hitRate = informative > 0 ? hits / informative : 0
    // 主层本身总是列出：宽容路径里它的直接命中率可能略低于 0.5（层在 2× 与
    // 1× 之间换），但段就是以它命名的，不能出现在候选表里缺席。
    if (hitRate >= 0.5 || relation === 1) {
      out.push({ bpm: round(target, 2), relation: String(relation), hitRate: round(hitRate, 2) })
    }
  }
  out.sort((x, y) => y.hitRate - x.hitRate)
  return out
}

/**
 * 从滑窗候选里抽出「连续稳定拍层」的分段。
 *
 * ## 为什么不是逐窗取最强
 *
 * 逐窗 top1 会在 2024 / 1012 / 4048 之间乱跳，平滑之后仍是一条假变速曲线。
 * 这里改成「固定参考」：每一条路径锁死一个 BPM 值，只有候选落在它的 ±2%
 * 以内才算命中。跳层不会产生新路径，只会让路径中断。
 *
 * 实测依据（Seedbean，8 秒窗 / 1 秒步进 / 2% 容差）：1380 在 0:12–2:18
 * 连续命中 126 秒。而 4 秒窗 + 7% 容差时六层全部互相污染，什么也分不开。
 *
 * ## 2% 是什么、不是什么
 *
 * 它是「同层跟踪容差」——问的是「这个候选还属不属于这条轨迹」，不是
 * 「最小可检测变速量」。所以第一版不承诺识别小于 2% 的阶跃。
 *
 * 8 秒窗的频率分辨率是 7.5 BPM：对 1380 是 0.54%（够用），对 862 是 0.87%
 * （勉强），对 130 是 5.8%（不够）。低速段必须换长窗，那是第二期的事。
 *
 * @returns {Array<{bpm:number, startSec:number, endSec:number, durationSec:number, cycles:number}>}
 */
/**
 * 某一层在某个时间区间内的 offset。
 *
 * 段必须用自己的 offset：全曲 top 的 offset 属于另一层，把 1380 的 BPM 配上
 * 3472 的 offset，谱面会整体错位——而错位比 BPM 偏差明显得多。
 */
function segmentOffsetMs(peaks, startSec, endSec, bpm) {
  const inside = []
  for (const t of peaks) {
    if (t >= startSec && t <= endSec) inside.push(t)
  }
  if (inside.length < 8) return null
  const s = phaseStats(inside, 60 / bpm)
  return round(s.offsetSec * 1000, 1)
}

export function extractSections(windows, times, peaks, {
  tolerance = 0.03,
  minSec = 12,
  maxGapWindows = 2,
  minCycles = 24,
} = {}) {
  if (windows.length < 4 || times.length !== windows.length) return []
  const stepSec = times.length > 1 ? times[1] - times[0] : 1

  // 第一步：把全曲所有窗口的候选汇总去重，作为参考种子。
  //
  // 不能只用首窗。原先写的是 for (const start of windows[0])，等于只拿前 8 秒
  // 的候选去追全曲——开头只要有 8 秒钢琴前奏、慢速 intro 或铺底，后面高潮段
  // 的速度根本不在那个集合里，整段会被彻底漏掉。Seedbean 那首恰好首窗就有
  // 内容，所以没暴露；换一首带前奏的曲子就会。
  const raw = []
  const seenSeeds = new Set()
  const seeds = []
  for (const w of windows) {
    for (const c of w) {
      // 按 log2 量化到约 0.7% 一档去重，避免同一层被反复追踪
      const key = Math.round(Math.log2(c.bpm) * 100)
      if (seenSeeds.has(key)) continue
      seenSeeds.add(key)
      seeds.push(c.bpm)
    }
  }
  for (const ref of seeds) {
    const hits = []
    const weights = []
    for (const w of windows) {
      let best = null
      let bestDist = Infinity
      for (const c of w) {
        const d = Math.abs(Math.log2(c.bpm / ref))
        if (d < bestDist) { bestDist = d; best = c }
      }
      const hit = bestDist <= tolerance
      hits.push(hit)
      weights.push(hit && best !== null ? best.weight : 0)
    }

    // 连续区间：允许个别缺测窗（段边界附近窗内混着两种速度，两层都不命中）
    //
    // 权重必须按段累加，不能整条路径算一个平均：同一个频率可能副歌很强、
    // 尾奏只剩微弱残留，共用平均的话尾奏那段会蹭到副歌的高权重。
    let runStart = -1
    let gap = 0
    let runWeightSum = 0
    let runWeightCount = 0
    for (let i = 0; i < hits.length; i++) {
      if (hits[i]) {
        if (runStart < 0) {
          runStart = i
          runWeightSum = 0
          runWeightCount = 0
        }
        gap = 0
        runWeightSum += weights[i]
        runWeightCount++
      } else if (runStart >= 0) {
        gap++
        if (gap > maxGapWindows) {
          const endIdx = i - gap
          if (endIdx >= runStart) {
            raw.push({ ref, a: runStart, b: endIdx, avgWeight: runWeightCount > 0 ? runWeightSum / runWeightCount : 0 })
          }
          runStart = -1
          gap = 0
        }
      }
    }
    if (runStart >= 0) {
      const endIdx = hits.length - 1 - gap
      if (endIdx >= runStart) {
        raw.push({ ref, a: runStart, b: endIdx, avgWeight: runWeightCount > 0 ? runWeightSum / runWeightCount : 0 })
      }
    }
  }

  // 第二步：按秒数和周期数过滤
  const kept = []
  for (const r of raw) {
    const durSec = (r.b - r.a) * stepSec
    if (durSec < minSec) continue
    const cycles = (durSec * r.ref) / 60
    if (cycles < minCycles) continue
    kept.push({ ...r, durSec, cycles })
  }

  // 第三步：按长度降序贪心占位，时间不重叠。
  //
  // 2% 容差下同一个时刻可能有多层同时命中（1380 的 ±2% 是 ±27.6 BPM，
  // 而 1232 → 1380 只差 148 BPM，边界处会重叠）。取长者优先，短的丢掉，
  // 保证输出的段互不覆盖。
  // 按「时长 × 平均调制权重」排序，而不是只看时长。
  //
  // 只看时长的话，一个噪声频率只要在连续窗口里蹭到 top-20 之一并撑满 12 秒，
  // 就能抢占整段时间槽——2022 那首的 840.91 / 959.79 正是这么来的。乘上权重
  // 之后，靠噪声凑出来的长段排名会被压下去。
  kept.sort((x, y) => (y.durSec * y.avgWeight) - (x.durSec * x.avgWeight))
  const used = new Array(windows.length).fill(false)
  const sections = []
  for (const k of kept) {
    let free = true
    for (let i = k.a; i <= k.b; i++) {
      if (used[i]) { free = false; break }
    }
    if (!free) continue
    for (let i = k.a; i <= k.b; i++) used[i] = true
    sections.push({
      bpm: round(k.ref, 2),
      startSec: round(times[k.a], 1),
      endSec: round(times[k.b], 1),
      durationSec: round(k.durSec, 1),
      cycles: Math.round(k.cycles),
      candidates: segmentCandidates(windows, k.a, k.b, k.ref, tolerance),
      // 这一段自己那一层的 offset，不是全曲 top 的
      offsetMs: segmentOffsetMs(peaks, times[k.a], times[k.b], k.ref),
    })
  }

  sections.sort((a, b) => a.startSec - b.startSec)

  // 先合并同速的相邻段。
  //
  // 实测 2022 那首被切成三条 2005.46，中间只是有几十秒没达到连续门槛——
  // 那是同一段的缺口，不是三段。不合并的话它们会被当成三次变速，而且
  // 后面的「层歧义」标注还会给它们贴上「与上段同脉冲」这种莫名其妙的标签。
  //
  // 但必须限制时间间隔：如果两段同速、中间却夹了 45 秒慢速钢琴段（因低于
  // minBpm 没入围），硬连起来会编出一段「连续 2022 BPM」，那是假的。
  const MAX_MERGE_GAP_SEC = 15
  const merged = []
  for (const s of sections) {
    const prev = merged[merged.length - 1]
    const sameSpeed = prev !== undefined && Math.abs(Math.log2(s.bpm / prev.bpm)) <= 0.02
    const closeInTime = prev !== undefined && (s.startSec - prev.endSec) <= MAX_MERGE_GAP_SEC
    if (sameSpeed && closeInTime) {
      prev.endSec = s.endSec
      prev.durationSec = round(prev.endSec - prev.startSec, 1)
      prev.cycles += s.cycles
      continue
    }
    merged.push({ ...s })
  }

  // 合并后若是同一脉冲的不同拍层，标出来。
  //
  // 判据：前一段的候选层里存在一个接近后一段 bpm 的值。命中就说明两段的
  // 差异很可能只是「锁到了不同的整数倍层」，而不是真的变速。不合并——合并
  // 需要知道哪一层的才是谱面 BPM，而那是本工具没有的信息——只做标注。
  for (let i = 1; i < merged.length; i++) {
    const prev = merged[i - 1]
    const cur = merged[i]
    if (!Array.isArray(prev.candidates) || prev.candidates.length === 0) continue
    const related = prev.candidates.some(
      (c) => Math.abs(Math.log2(c.bpm / cur.bpm)) <= 0.05,
    )
    if (related) {
      cur.samePulseAsPrev = true
      cur.note = '与上一段的差异可能只是拍层切换（' + prev.bpm + ' ↔ ' + cur.bpm + '），不一定是真实变速'
    }
  }

  return merged
}

/**
 * 「同一脉冲族」的宽容跟踪：严格分段覆盖不足时的兜底。
 *
 * 严格路径要求窗口候选一直落在参考层 ±3% 以内、且连续 ≥12 秒。对带变速
 * 开头的高速曲（Camellia「Hello (BPM)」系列）这太脆：2022 开头 200 BPM
 * 逐级升到 2022 之后，同一段稳态在窗口里会在 2022 / 4043(×2) / 3033(×1.5) /
 * 1011(÷2) / 505(÷4)… 之间换层，中间还夹着几段安静过门（门控后没有候选）。
 * 严格路径因此断成碎片，覆盖率只有 23%，被整段丢弃——结果整首歌被当成
 * 单一速度 2021.95 报告，连「开头是变速」这件事都没留下。
 *
 * 这里换三个宽松但可解释的口径：
 *   - 命中：窗口候选与主层的任意简单整数/分数倍（PULSE_FAMILY）相差 ≤3%；
 *   - 空窗：门控后没有候选 = 未知，不算反证；但连续未知超过 20 秒就断开；
 *   - 反证：窗口有候选却都不在族内，连续超过 2 秒就断开（与严格分段一致）。
 *
 * 只有当最长的一条轨迹本身覆盖全曲 ≥60%、窗口命中率 ≥50% 时才接受。
 * 返回的段仍标出主层 BPM；它只声称「这些时间属于同一个脉冲族」，不声称
 * 整曲匀速——段外（开头/结尾）的未覆盖部分会由调用方单独说明。
 *
 * @returns {{a:number,b:number,spanSec:number,hits:number,hitDensity:number,avgWeight:number}|null}
 */
const PULSE_FAMILY = [1, 0.5, 2, 1.5, 2 / 3, 0.75, 4 / 3, 3, 0.25, 4, 1 / 3, 0.375, 8 / 3, 1 / 8, 8, 1 / 6, 6]

function isPulseFamily(bpm, refBpm, tolerance = 0.03) {
  for (const m of PULSE_FAMILY) {
    if (Math.abs(Math.log2(bpm / (refBpm * m))) <= tolerance) return true
  }
  return false
}

export function trackPulseFamily(windows, times, refBpm, {
  minCoverage = 0.6,
  maxMissWindows = 2,
  maxUnknownSec = 20,
  durationSec = 0,
} = {}) {
  if (!(refBpm > 0) || windows.length < 4 || windows.length !== times.length) return null
  let best = null
  let start = -1
  let miss = 0
  let hits = 0
  let weightSum = 0
  let lastHit = -1
  const close = () => {
    if (start < 0) return
    const spanSec = times[lastHit] - times[start]
    if (best === null || spanSec > best.spanSec) {
      best = { a: start, b: lastHit, spanSec, hits, avgWeight: hits > 0 ? weightSum / hits : 0 }
    }
    start = -1
    miss = 0
    hits = 0
    weightSum = 0
    lastHit = -1
  }
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]
    if (w.length === 0) {
      // 没有候选的窗是未知：不推进 miss，也不重置；但拖太长（过门/留白）就断开。
      if (start >= 0 && times[i] - times[lastHit] > maxUnknownSec) close()
      continue
    }
    let matchWeight = 0
    for (const c of w) {
      if (c.weight > matchWeight && isPulseFamily(c.bpm, refBpm)) matchWeight = c.weight
    }
    if (matchWeight > 0) {
      if (start < 0) { start = i; hits = 0; weightSum = 0 }
      miss = 0
      hits += 1
      weightSum += matchWeight
      lastHit = i
    } else if (start >= 0) {
      miss += 1
      if (miss > maxMissWindows) close()
    }
  }
  close()
  if (best === null) return null
  const total = durationSec > 0 ? durationSec : 0
  const coverage = total > 0 ? best.spanSec / total : 0
  const spanWindows = best.b - best.a + 1
  const hitDensity = spanWindows > 0 ? best.hits / spanWindows : 0
  if (coverage < minCoverage || hitDensity < 0.5) return null
  return { ...best, hitDensity }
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
  // 两个下限，用途不同：
  //
  //   minBpm（600）        —— 全曲候选表用。这是「这首速度是多少」的答案，
  //                           范围窄一点才不会让低频峰把 2021 那种层挤掉。
  //   TRACK_MIN_BPM（200） —— 分段跟踪用。高速曲经常夹常规段（2022 中间有
  //                           大量 252.75 BPM 的主歌与 Glitch 过渡），卡在 600
  //                           会把它们排除，空出的位置反而被噪声峰填满。
  const minBpm = opts.minBpm ?? 600
  // 用户手动传更小的 minBpm 时不能被写死的 200 卡住
  const TRACK_MIN_BPM = Math.min(minBpm, 200)
  const maxBpm = opts.maxBpm ?? 4500
  const maxSeconds = opts.maxSeconds ?? 1200

  const ext = extensionOf(inputPath)
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new Error('unsupported audio format: ' + ext + ' (supported: ' + SUPPORTED_EXTENSIONS.join(' / ') + ')')
  }

  const bytes = new Uint8Array(fs.readFileSync(inputPath))
  const audio = await decodeAudio(bytes, path.basename(inputPath))
  // 计时放在解码之后：原先写在 decodeAudio 前面，只测到 readFileSync。
  const decodeMs = Date.now() - started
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
  const peaks = pickPeaks(env, envHz, { timeOffsetSec: FRAME / 2 / sr })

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

  // 逐窗 BPM 曲线与分段共用一次滑窗：曲线取 top1，分段要 top20。
  const curve = []
  const segWindows = []
  const segTimes = []
  // 完整时间网格（每个 1 秒步进都有一格，门控后没有候选的窗记为空数组）。
  // 严格分段沿用只含非空窗的 segWindows；宽容兜底需要知道「哪些秒是空的」。
  const gridWindows = []
  const gridTimes = []
  const stepSamples = Math.max(1, Math.round(stepSec * envHz))
  if (env.length >= winSamples) {
    for (let start = 0; start + winSamples <= env.length; start += stepSamples) {
      const seg = env.subarray(start, start + winSamples)
      // 滑窗这里要门控：单窗的噪声峰正是假层的来源。全曲那次调用不门控，
      // 因为整首的谱更稳，且它是「测不出东西」时的兜底。
      // 下限用 TRACK_MIN_BPM 而不是 minBpm：分段要看得见夹在中间的常规段。
      const local = modulationPeaks(seg, envHz, {
        loHz: TRACK_MIN_BPM / 60,
        hiHz: maxBpm / 60,
        top: 20,
        minSnr: 5,
      })
      const centre = (start + winSamples / 2) / envHz
      gridWindows.push(local)
      gridTimes.push(centre)
      if (local.length === 0) continue
      curve.push({
        t: round(centre, 2),
        bpm: round(local[0].bpm, 1),
        score: round(local[0].weight, 2),
      })
      segWindows.push(local)
      segTimes.push(centre)
    }
  }
  const sections = extractSections(segWindows, segTimes, peaks)

  // 分段能不能信，取决于「有没有一个主导层」。
  //
  // 实测：Seedbean 的最长段覆盖 79%（严格分段 8 段，1380 那一层真的主导）；
  // 四首 Hello 的窗口顶层则大量在 2× / ÷2 / ÷4 层之间换，严格跟踪覆盖只有
  // 2021 44%、2022 23%、2023 27%、2024 7%——不能直接当分段用。覆盖率不足
  // 先不硬编时间线，下面先试宽容的同脉冲族兜底，再不行才退回候选表。
  const coveredSec = sections.reduce((a, s) => a + s.durationSec, 0)
  let coverage = durationSec > 0 ? coveredSec / durationSec : 0
  const MIN_COVERAGE = 0.6
  let usableSections = coverage >= MIN_COVERAGE ? sections : []
  let leadInRange = null

  // 严格分段没形成可信覆盖时，试一次「同脉冲族」的宽容跟踪。
  //
  // 实测 2022：开头（0–23s）从 200 BPM 逐级升到 2022，之后一直匀速；
  // 严格路径只覆盖 23%，整份结果退回 single-tempo 2021.95——把变速开头
  // 抹掉了。宽容跟踪沿主层 2021.95 的脉冲族找到 31–142s 一条连续段
  // （覆盖 74%，窗口命中率 71%），于是可以说清「只有这一段是稳态」。
  // 没有找到满足门槛的段（2023/2024 就找不到）时，保持原有的候选表兜底。
  if (usableSections.length === 0 && top !== null) {
    const relaxed = trackPulseFamily(gridWindows, gridTimes, top.bpm, { durationSec })
    if (relaxed !== null) {
      const startSec = gridTimes[relaxed.a]
      const endSec = gridTimes[relaxed.b]
      usableSections = [{
        bpm: round(top.bpm, 2),
        startSec: round(startSec, 1),
        endSec: round(endSec, 1),
        durationSec: round(relaxed.spanSec, 1),
        cycles: Math.round((relaxed.spanSec * top.bpm) / 60),
        candidates: segmentCandidates(gridWindows, relaxed.a, relaxed.b, top.bpm, 0.03),
        offsetMs: segmentOffsetMs(peaks, startSec, endSec, top.bpm),
        pulseFamilyMatch: true,
        hitRate: round(relaxed.hitDensity, 3),
      }]
      coverage = relaxed.spanSec / durationSec
      // 开头未被稳态覆盖的部分只给粗粒度区间：短时 onset 包络（1.5s 窗）
      // 的自相关显示速率在上升时，记录「可测得的较低速率 → 稳态速率」。
      // 返回 null 就不标，不猜。
      const coarse = estimateLeadInRange(samples, sr, { endSec: startSec, steadyBpm: top.bpm })
      if (coarse !== null) {
        leadInRange = { ...coarse, fromSec: 0, toSec: round(startSec, 1) }
      }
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
  const relaxedSection = usableSections.find((s) => s.pulseFamilyMatch === true) || null

  // 有连续段就按段报，没有就退回单值。
  //
  // 多段时 bpm 填 null：一首 6 段变速曲没有「单一 BPM」，填任何一个都是误导。
  // 这与常规引擎 multi-tempo 的处理一致。
  let chartReady = null
  if (top !== null) {
    if (usableSections.length > 1) {
      chartReady = {
        mode: 'multi-tempo',
        bpm: null,
        // 整曲没有单一 BPM，但「从第几毫秒开始」是有的——取第一段的 offset。
        // 制谱者拿到「140 恒定然后渐快」却不知道从哪开始，这块能补齐。
        offsetMs: usableSections[0].offsetMs ?? null,
        sections: usableSections.map((s) => ({
          startSec: s.startSec,
          endSec: s.endSec,
          durationSec: s.durationSec,
          // bpm 是这段证据最强的那一层，不一定等于谱面 BPM
          bpm: s.bpm,
          // 这一段自己的 offset，属于同一个层
          offsetMs: s.offsetMs,
          cycles: s.cycles,
          // 这一段自己的候选层。段边界可信，段内哪一层要靠对照谱面来定。
          candidates: s.candidates,
          samePulseAsPrev: s.samePulseAsPrev === true,
          note: s.note,
        })),
        note: '检测到多个连续稳定段。每段的速度只对那一段有效，谱面需要按段切换；'
          + '段内是否还含渐变，本版本不判断。',
      }
    } else {
      const steady = usableSections.length === 1 ? usableSections[0] : null
      const bpm = steady === null ? top.bpm : steady.bpm
      // offset 必须跟 bpm 同层。原先这里固定取 top.offsetMs，而 bpm 可能来自
      // 分段——1380 的 BPM 配上 3472 的 offset，谱面会整体错位。
      const offsetMs = steady !== null && steady.offsetMs !== null ? steady.offsetMs : top.offsetMs
      const familyTracked = steady !== null && steady.pulseFamilyMatch === true
      chartReady = {
        mode: 'single-tempo',
        bpm,
        offsetMs,
        doubledBpm: round(bpm * 2, 2),
        halvedBpm: round(bpm / 2, 2),
        note: familyTracked
          ? '高速曲：只在 ' + steady.startSec + '–' + steady.endSec + 's 的连续稳态段上确认了 BPM 与 offset（按窗口中心计，覆盖 '
            + Math.round(coverage * 100) + '%）。段外（尤其开头）没有确认稳态，可能含变速，不能从 0 秒起整曲套用。'
          : '高速曲：把 BPM 与 offset 填进谱面。候选表列出同一脉冲的其它整数倍读法。',
      }
    }
  }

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
      // 连续稳定段。恒定曲应当只有一段且覆盖大部分时长；多段曲才有多个。
      // 空数组表示「没能形成可信的分段」——逐窗候选里没有主导层（2023/2024
      // 就是这样），此时应当只读候选表，不要编时间线。带 pulseFamilyMatch
      // 的段来自宽容跟踪：只声称该区间属于同一脉冲族，不声称整曲匀速。
      sections: usableSections,
      sectionCoverage: round(coverage, 3),
      // 仅当上面命中同脉冲族兜底、且短时 onset 包络测出明显更低的速率时才有值：
      // 开头未确认段的 BPM 区间（粗测，不是逐档）。
      leadInRange,
      note: verdict === 'uncertain'
        ? '没有找到可用的调制峰，无法给出速度。'
        : '音频测出的是脉冲频率，谱面 BPM 由作者设定，两者可能相差整数倍。'
          + '请对照候选表选择用哪一层，本工具不替你猜。'
          + (relaxedSection !== null
            ? '本曲只有 ' + relaxedSection.startSec + '–' + relaxedSection.endSec + 's 被确认为连续稳态（覆盖 '
              + Math.round(coverage * 100) + '%）；其余时间尚未确认稳态，可能含变速，单值 BPM 与 offset 只在该段有效。'
            : '变速曲需要分段，本引擎只给整曲的候选。'),
    },
    chartReady,
    series: { curve },
    timings: { decodeMs, totalMs: Date.now() - started },
  }
}
