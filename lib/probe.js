/**
 * 前置探针：只回答「该用哪个测速工具」，不做制谱。
 *
 * 两个主工具的参数差别很大：常规引擎的包络 hop 是 5.8 ms，一拍短于分析帧的
 * 曲子它根本分不开（2021 BPM 每拍 29.6 ms，只占 5 个 lag）；高速引擎的 hop
 * 是 0.73 ms，但反过来对常规曲没有优势。所以「先判断该用哪个」这件事本身就
 * 值得一个独立步骤。
 *
 * ## 判据：中频调制谱的第一名
 *
 * 用 analyzeFull 的 midEnv（180–4000 Hz 的谱通量），对它做调制谱，取最强峰
 * 的 BPM。实测八首：
 *
 *   Cheerio 128 → 512      Until Debut 175 → 700     BPM+1 101→300 → 708
 *   Seedbean 1380 → 992    2021 → 1010               2022 → 1011
 *   2024 → 2024            2023 → 2023
 *
 * 常规组最高 708，高速组最低 992，阈值取 800 两边都有余量。
 *
 * ## 为什么用中频而不是全频
 *
 * 全频调制谱被 hi-hat 主导：Until Debut 真值 175，全频候选前六名是 700–1751，
 * 一个 175 都没有。中频（180–4000 Hz）剔掉 4 kHz 以上的碎音和 180 Hz 以下的
 * 持续低频，才轮到拍子露出来。这是 DESIGN §10.17 那条结论的直接应用。
 *
 * ## 它不做什么
 *
 * 不返回精确 BPM、不参与制谱、不替用户选层。第一名往往就是真值的整数倍
 * （512 = 128×4，700 = 175×4，1010 = 2021÷2），所以这里的数字只能读量级，
 * 不能当答案。
 */
import fs from 'node:fs'
import path from 'node:path'
import { decodeAudio, extensionOf, SUPPORTED_EXTENSIONS } from './decode.js'
import { toMono, analyzeFull } from './dsp.js'
import { modulationPeaks } from './highbpm.js'

/** 中频主峰超过这个值就建议走高速引擎 */
const HIGH_BPM_THRESHOLD = 800

// 阈值两侧各留 100 BPM 的缓冲区。样本只覆盖了 128–300 和 992–2024 两段，
// 中间 300–1000 一首都没测过，而阈值正落在这片空白里——所以靠近阈值时
// 必须标注「不确定」，不能假装有把握。
const BORDERLINE_LOW = 700
const BORDERLINE_HIGH = 900

const HOP = 256

const round = (v, digits = 2) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const f = 10 ** digits
  const r = Math.round(v * f) / f
  return Object.is(r, -0) ? 0 : r
}

/**
 * @param {string} inputPath
 * @param {object} opts
 * @param {number} opts.maxSeconds 分析上限，默认 1200
 * @returns {Promise<object>}
 */
export async function probeTempo(inputPath, opts = {}) {
  const started = Date.now()
  const maxSeconds = opts.maxSeconds ?? 1200

  const ext = extensionOf(inputPath)
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    throw new Error('unsupported audio format: ' + ext + ' (supported: ' + SUPPORTED_EXTENSIONS.join(' / ') + ')')
  }

  const bytes = new Uint8Array(fs.readFileSync(inputPath))
  const audio = await decodeAudio(bytes, path.basename(inputPath))
  const mono = toMono(audio)
  const sr = audio.sampleRate
  const durationSec = mono.length / sr
  const limit = Math.min(mono.length, Math.round(maxSeconds * sr))
  const samples = limit < mono.length ? mono.subarray(0, limit) : mono

  const clock = Date.now()
  const full = analyzeFull(samples, sr, HOP)
  const envHz = sr / HOP
  // 1–70 Hz 覆盖 60–4200 BPM。下限给到 1 Hz 是因为中频主峰可能在 8.5 Hz
  // （512 BPM）这种位置，再低就漏了。
  const peaks = modulationPeaks(full.midEnv, envHz, { loHz: 1, hiHz: 70, top: 6 })
  const analysedMs = Date.now() - clock

  const top = peaks.length > 0 ? peaks[0] : null
  const topBpm = top === null ? null : top.bpm

  let tool = null
  let confidence = 'unknown'
  let reason = ''

  if (topBpm === null) {
    reason = '中频调制谱没有找到任何周期成分，无法判断。'
  } else if (topBpm >= BORDERLINE_HIGH) {
    tool = 'bpm_analyze_highbpm'
    confidence = 'clear'
    reason = '中频主峰 ' + round(topBpm, 0) + ' BPM，远高于常规引擎的可靠上限（约 320）。'
  } else if (topBpm < BORDERLINE_LOW) {
    tool = 'bpm_analyze'
    confidence = 'clear'
    reason = '中频主峰 ' + round(topBpm, 0) + ' BPM，落在常规引擎的处理范围内。'
  } else if (topBpm >= HIGH_BPM_THRESHOLD) {
    tool = 'bpm_analyze_highbpm'
    confidence = 'borderline'
    reason = '中频主峰 ' + round(topBpm, 0) + ' BPM，略高于阈值 ' + HIGH_BPM_THRESHOLD
      + '。建议先试高速引擎；若它给不出稳定候选，再用常规引擎。'
  } else {
    tool = 'bpm_analyze'
    confidence = 'borderline'
    reason = '中频主峰 ' + round(topBpm, 0) + ' BPM，略低于阈值 ' + HIGH_BPM_THRESHOLD
      + '。建议先试常规引擎；若置信度低或判定「速度不可判定」，改用高速引擎。'
  }

  return {
    ok: topBpm !== null,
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
    probe: {
      signal: 'mid-band spectral flux (180–4000 Hz)',
      envelopeHopMs: round((HOP / sr) * 1000, 2),
      midTopBpm: topBpm === null ? null : round(topBpm, 1),
      midCandidates: peaks.map((p) => ({ bpm: round(p.bpm, 1), weight: round(p.weight, 2) })),
      thresholdBpm: HIGH_BPM_THRESHOLD,
      borderlineRange: [BORDERLINE_LOW, BORDERLINE_HIGH],
      analysedMs,
    },
    advice: {
      tool,
      confidence,
      reason,
      // 名字里带「量级」两个字是刻意的：这个数字常常是真值的整数倍
      // （512 = 128×4、700 = 175×4、1010 = 2021÷2），不能当 BPM 用。
      caveat: '中频主峰只用于判断量级，常常是真值的整数倍或分数，不要当 BPM 使用。'
        + '它也不区分音乐速度与谱面 BPM——后者由作者设定，可能相差整数倍。',
    },
    timings: { totalMs: Date.now() - started },
  }
}
