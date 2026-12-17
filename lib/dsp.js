/**
 * Shared DSP for BPM analysis.
 * No file I/O here on purpose: this module must run unchanged in the
 * Host and (conceptually) anywhere else.
 */

export const FRAME = 1024;
export const DEFAULT_MIN_BPM = 60;
// 320, not 200. A window can only find a pulse whose lag fits inside the
// autocorrelation range, so 200 was a hard ceiling on what the tool could ever
// report: BPM = BPM + 1 runs from 100 to 300, and every window in the last third
// of it was searching a range that excluded the true answer. It then settled on
// whatever surrogate happened to fit — the song read as 200 → 241 while really
// reaching 300. The cost is ~15% more autocorrelation lags.
export const DEFAULT_MAX_BPM = 320;

// ---------- FFT (iterative radix-2) ----------
export function makeFFT(n) {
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
    // Math.hypot 的溢出/下溢保护在这里用不上（幅值量级 1e-3–1e3），换成 sqrt 后
    // 结果逐位相同：Sad / Until Debut / Cheerio 三首实测 env、wave、分频带包络
    // maxDiff=0、spec 不同字节=0；analyzeFull 中位耗时降约 23%（1.30×）。
    for (let i = 0; i < outMag.length; i++) outMag[i] = Math.sqrt(re[i] * re[i] + im[i] * im[i]);
  };
}

// ---------- channel mixing ----------
export function toMono(audio) {
  const n = audio.channelData[0].length;
  if (audio.channelData.length === 1) return audio.channelData[0];
  const out = new Float32Array(n);
  const L = audio.channelData[0], R = audio.channelData[1];
  for (let i = 0; i < n; i++) out[i] = (L[i] + R[i]) * 0.5;
  return out;
}

// ---------- onset envelope via spectral flux ----------
export function onsetEnvelope(samples, sampleRate, hop) {
  const fft = makeFFT(FRAME);
  const bins = FRAME / 2 + 1;
  const mag = new Float64Array(bins);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));

  const hopHz = sampleRate / hop;
  const binHz = sampleRate / FRAME;
  const lowBin = Math.min(bins - 1, Math.round(180 / binHz));
  const midBin = Math.min(bins - 1, Math.round(4000 / binHz));

  const frames = Math.max(0, Math.floor((samples.length - FRAME) / hop));
  const env = new Float32Array(frames);
  const prev = new Float64Array(bins);
  const frame = new Float64Array(FRAME);

  for (let f = 0; f < frames; f++) {
    const off = f * hop;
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

// ---------- detrend: subtract a short local mean, keep positive transients ----------
export function detrend(env, hopHz) {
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

// ---------- autocorrelation ----------
export function autocorr(env, hopHz, minBpm = DEFAULT_MIN_BPM, maxBpm = DEFAULT_MAX_BPM) {
  const minLag = Math.max(2, Math.floor((60 * hopHz) / maxBpm));
  const maxLag = Math.min(env.length - 3, Math.ceil((60 * hopHz) / minBpm));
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

export function refinePeak(ac, lag) {
  const y0 = ac[lag - 1], y1 = ac[lag], y2 = ac[lag + 1];
  const denom = y0 - 2 * y1 + y2;
  if (Math.abs(denom) < 1e-12) return lag;
  const delta = (0.5 * (y0 - y2)) / denom;
  if (Math.abs(delta) > 0.5) return lag;
  return lag + delta;
}

export const lagToBpm = (lag, hopHz) => (60 * hopHz) / lag;

export function collectPeaks(acData, hopHz, floor = 0.1) {
  const { ac, minLag, maxLag } = acData;
  const peaks = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (ac[lag] >= ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > floor) {
      const refined = refinePeak(ac, lag);
      peaks.push({ lag, refined, bpm: lagToBpm(refined, hopHz), score: ac[lag] });
    }
  }
  peaks.sort((a, b) => b.score - a.score);
  return peaks;
}

/** Score an arbitrary BPM against the autocorrelation curve, with interpolation. */
export function scoreAtBpm(acData, hopHz, bpm) {
  const { ac, lo, hi } = acData;
  const lag = (60 * hopHz) / bpm;
  if (lag < lo || lag > hi) return null;
  const i = Math.floor(lag);
  const frac = lag - i;
  const j = Math.min(hi, i + 1);
  return ac[i] * (1 - frac) + ac[j] * frac;
}

// ---------- phase: where does the first beat sit? ----------
/**
 * Comb-filter sweep over one beat period. For each candidate phase we average
 * the envelope at every grid position; the best phase is the one whose grid
 * lands on the most energy. This is what turns "interval" into "grid".
 */
export function estimatePhase(env, hopHz, bpm, { window = 2 } = {}) {
  const periodFrames = (60 * hopHz) / bpm;
  if (!Number.isFinite(periodFrames) || periodFrames < 2) {
    return { phaseFr: 0, phaseSec: 0, score: 0, beats: 0 };
  }
  const steps = Math.max(8, Math.round(periodFrames * 2));
  let best = { phaseFr: 0, score: -Infinity, beats: 0 };

  for (let s = 0; s < steps; s++) {
    const phaseFr = (s / steps) * periodFrames;
    let sum = 0, n = 0;
    for (let k = 0; ; k++) {
      const idx = Math.round(phaseFr + k * periodFrames);
      if (idx >= env.length) break;
      let local = 0, c = 0;
      for (let d = -window; d <= window; d++) {
        const j = idx + d;
        if (j >= 0 && j < env.length) { local += env[j]; c++; }
      }
      sum += local / c;
      n++;
    }
    if (n > 0) {
      const score = sum / n;
      if (score > best.score) best = { phaseFr, score, beats: n };
    }
  }

  // parabolic refinement in phase space
  const refine = (fr) => {
    const at = (p) => {
      let sum = 0, n = 0;
      for (let k = 0; ; k++) {
        const idx = Math.round(p + k * periodFrames);
        if (idx >= env.length) break;
        let local = 0, c = 0;
        for (let d = -window; d <= window; d++) {
          const j = idx + d;
          if (j >= 0 && j < env.length) { local += env[j]; c++; }
        }
        sum += local / c;
        n++;
      }
      return n ? sum / n : 0;
    };
    const step = 1 / steps;
    const y0 = at(fr - step), y1 = at(fr), y2 = at(fr + step);
    const denom = y0 - 2 * y1 + y2;
    if (Math.abs(denom) < 1e-12) return fr;
    const d = (0.5 * (y0 - y2)) / denom;
    return Math.abs(d) > step ? fr : fr + d * step;
  };

  const phaseFr = refine(best.phaseFr);
  return {
    phaseFr,
    phaseSec: phaseFr / hopHz,
    score: best.score,
    beats: best.beats,
    periodSec: 60 / bpm,
  };
}

/** How much more onset energy sits on the grid versus everywhere else. */
export function alignmentScore(env, hopHz, bpm, phaseFr, { window = 0 } = {}) {
  const periodFrames = (60 * hopHz) / bpm;
  let gridSum = 0, gridN = 0;
  for (let k = 0; ; k++) {
    const idx = Math.round(phaseFr + k * periodFrames);
    if (idx >= env.length) break;
    if (window > 0) {
      // Neighbourhood average: a single-frame sample is hypersensitive to
      // sub-frame phase shifts, which makes band comparisons lie.
      let local = 0, c = 0;
      for (let d = -window; d <= window; d++) {
        const j = idx + d;
        if (j >= 0 && j < env.length) { local += env[j]; c++; }
      }
      gridSum += local / c;
    } else {
      gridSum += env[idx];
    }
    gridN++;
  }
  let allSum = 0;
  for (let i = 0; i < env.length; i++) allSum += env[i];
  const allMean = allSum / Math.max(1, env.length);
  const gridMean = gridN ? gridSum / gridN : 0;
  return {
    gridMean,
    allMean,
    ratio: allMean > 0 ? gridMean / allMean : 0,
    beats: gridN,
  };
}

/**
 * 低频带（底鼓 / 贝斯）在 1 拍、2 拍、4 拍延迟上的归一化自相关。
 *
 * 用途：给「4:3 附点 / 3:2 三连音」拍层做底鼓周期校验。全频带的对齐比只看
 * 拍点是否落在网格上，踩镲、切分合成器都能把 4:3 候选推高；低频底鼓的周期
 * 更接近「脚踩的拍子」。dsh-timing 1.4.12 用同型判据把 Cheerio 从 170.66
 * （128×4/3）纠回 128 BPM：4:3 的 1 拍自相关只有 0.24，而 128 的有 0.43。
 *
 * 注意：这里的自相关按全序列能量归一化，与 dsh-timing 的
 * `_kick_autocorr_124` 同口径；不是 `autocorr()` 那个按重叠长度归一化的
 * 节拍周期曲线。只作为选层的辅助证据，不单独决定 BPM。
 *
 * @param {Float32Array|Float64Array} lowEnv - 低频带（≤180 Hz）的谱通量包络
 * @param {number} hopHz - 包络采样率
 * @param {number} bpm - 候选拍层
 * @returns {{ac1:number,ac2:number,ac4:number,mean:number}}
 */
export function kickPeriodicity(lowEnv, hopHz, bpm) {
  const zero = { ac1: 0, ac2: 0, ac4: 0, mean: 0 };
  if (!lowEnv || !(lowEnv.length > 0) || !(hopHz > 0) || !(bpm > 0)) return zero;
  const n = lowEnv.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += lowEnv[i];
  mean /= n;
  const x = new Float64Array(n);
  let denom = 0;
  for (let i = 0; i < n; i++) {
    x[i] = lowEnv[i] - mean;
    denom += x[i] * x[i];
  }
  if (!(denom > 0)) return zero;
  const lag1 = Math.round((60 * hopHz) / bpm);
  if (lag1 <= 0 || lag1 >= n / 2) return zero;
  const peak = (target, tol) => {
    let best = -Infinity;
    for (let dl = -tol; dl <= tol; dl++) {
      const lag = target + dl;
      if (lag <= 0 || lag >= n) continue;
      let sum = 0;
      const limit = n - lag;
      for (let i = 0; i < limit; i++) sum += x[i] * x[i + lag];
      const value = sum / denom;
      if (value > best) best = value;
    }
    return Math.max(0, best);
  };
  const ac1 = peak(lag1, 1);
  const ac2 = lag1 * 2 < n ? peak(lag1 * 2, 2) : ac1;
  const ac4 = lag1 * 4 < n ? peak(lag1 * 4, 3) : ac2;
  return { ac1, ac2, ac4, mean: (ac1 + ac2 + ac4) / 3 };
}

/** Grid timestamps in seconds within [startSec, endSec). */
export function beatTimes(bpm, phaseSec, startSec, endSec) {
  const period = 60 / bpm;
  if (!(period > 0)) return [];
  const out = [];
  let k = Math.floor((startSec - phaseSec) / period);
  let t = phaseSec + k * period;
  while (t < startSec) { k++; t = phaseSec + k * period; }
  while (t < endSec) {
    out.push({ t, index: k });
    k++; t = phaseSec + k * period;
  }
  return out;
}

/** Peak-hold downsample of the envelope for display. */
export function downsamplePeak(env, factor) {
  const n = Math.ceil(env.length / factor);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let mx = 0;
    for (let j = i * factor; j < Math.min(env.length, (i + 1) * factor); j++) {
      if (env[j] > mx) mx = env[j];
    }
    out[i] = mx;
  }
  return out;
}

/**
 * One-pass analysis: spectral-flux onset envelope (tempo), log-band
 * spectrogram (display), and per-band flux (to see WHICH band the grid
 * actually lands on). Splitting low/mid/high is what tells a kick from a
 * hi-hat when a grid "looks right" but sounds wrong.
 */
export function analyzeFull(samples, sampleRate, hop, { bands = 64, minHz = 40, maxHz = 8000 } = {}) {
  const fft = makeFFT(FRAME);
  const bins = FRAME / 2 + 1;
  const mag = new Float64Array(bins);
  const win = new Float64Array(FRAME);
  for (let i = 0; i < FRAME; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1));

  const hopHz = sampleRate / hop;
  const binHz = sampleRate / FRAME;
  const lowBin = Math.min(bins - 1, Math.round(180 / binHz));
  const midBin = Math.min(bins - 1, Math.round(4000 / binHz));

  // log-spaced band edges, clamped and made strictly increasing
  const edges = new Int32Array(bands + 1);
  for (let i = 0; i <= bands; i++) {
    const f = minHz * Math.pow(maxHz / minHz, i / bands);
    edges[i] = Math.min(bins - 1, Math.max(1, Math.round(f / binHz)));
  }
  for (let i = 1; i <= bands; i++) if (edges[i] <= edges[i - 1]) edges[i] = edges[i - 1] + 1;

  const frames = Math.max(0, Math.floor((samples.length - FRAME) / hop));
  const env = new Float32Array(frames);
  const wave = new Float32Array(frames);
  const lowEnv = new Float32Array(frames);
  const midEnv = new Float32Array(frames);
  const highEnv = new Float32Array(frames);
  const specDb = new Float32Array(frames * bands);

  const prev = new Float64Array(bins);
  const frame = new Float64Array(FRAME);

  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    let pk = 0;
    for (let i = 0; i < FRAME; i++) {
      const v = samples[off + i];
      frame[i] = v * win[i];
      const a = v < 0 ? -v : v;
      if (a > pk) pk = a;
    }
    wave[f] = pk;
    fft(frame, mag);

    let flux = 0, lowFlux = 0, midFlux = 0, highFlux = 0;
    for (let k = 1; k < bins; k++) {
      const d = mag[k] - prev[k];
      if (d > 0) {
        if (k <= lowBin) { lowFlux += d; if (k <= midBin) flux += d * 2.0; }
        else if (k < midBin) { midFlux += d; flux += d; }
        else highFlux += d;
      }
    }
    env[f] = flux;
    lowEnv[f] = lowFlux;
    midEnv[f] = midFlux;
    highEnv[f] = highFlux;

    for (let b = 0; b < bands; b++) {
      let sum = 0, c = 0;
      for (let k = edges[b]; k < edges[b + 1] && k < bins; k++) { sum += mag[k]; c++; }
      const v = c ? sum / c : 0;
      specDb[f * bands + b] = 20 * Math.log10(v + 1e-9);
    }
    for (let k = 0; k < bins; k++) prev[k] = mag[k];
  }

  // normalize dB to 0..255 over the observed range
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < specDb.length; i++) {
    const v = specDb[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const range = (hi - lo) || 1;
  const spec = new Uint8Array(specDb.length);
  for (let i = 0; i < specDb.length; i++) {
    spec[i] = Math.max(0, Math.min(255, Math.round(((specDb[i] - lo) / range) * 255)));
  }

  return { env, wave, hopHz, frames, spec, bands, bandEdges: edges, binHz, lowEnv, midEnv, highEnv };
}

// ---------- onset peak picking ----------
/**
 * Local maxima of an onset envelope, thinned by a minimum gap.
 * Answers the question "is there actually a hit on every beat?".
 */
export function onsetPeaks(env, hopHz, { floor = 0.12, minGapSec = 0.04 } = {}) {
  let mx = 0;
  for (let i = 0; i < env.length; i++) if (env[i] > mx) mx = env[i];
  if (mx <= 0) return [];
  const thr = mx * floor;
  const minGap = Math.max(1, Math.round(minGapSec * hopHz));
  const peaks = [];
  for (let i = 1; i < env.length - 1; i++) {
    const v = env[i];
    if (v < thr) continue;
    if (v < env[i - 1] || v <= env[i + 1]) continue;
    const last = peaks.length ? peaks[peaks.length - 1] : null;
    if (last && i - last.idx < minGap) {
      if (v > last.v) { last.idx = i; last.t = i / hopHz; last.v = v; }
      continue;
    }
    peaks.push({ idx: i, t: i / hopHz, v });
  }
  return peaks;
}

// ---------- how far is each beat from the nearest hit? ----------
/**
 * For every grid beat, find the closest onset peak within +/- windowSec and
 * record the signed offset in milliseconds.
 *
 * This is the number a musician cares about ("off by 4 ms"), whereas the
 * autocorrelation ratio only says "there is periodicity here".
 */
export function beatDeviation(env, hopHz, bpm, phaseSec, {
  windowSec = 0.12,
  floor = 0.12,
  minGapSec = 0.04,
  maxSeconds = Infinity,
} = {}) {
  const peaks = onsetPeaks(env, hopHz, { floor, minGapSec });
  if (!peaks.length) return null;

  const period = 60 / bpm;
  const totalSec = Math.min(env.length / hopHz, maxSeconds);
  const devs = [];
  let beats = 0;
  let pi = 0;

  for (let n = 0; ; n++) {
    const t = phaseSec + n * period;
    if (t >= totalSec) break;
    if (t < 0) continue;
    beats++;

    while (pi + 1 < peaks.length && peaks[pi + 1].t <= t) pi++;
    let best = null, bestD = Infinity;
    for (let j = pi; j < peaks.length; j++) {
      const d = peaks[j].t - t;
      if (d > windowSec) break;
      if (Math.abs(d) < bestD) { bestD = Math.abs(d); best = peaks[j]; }
    }
    if (best && bestD <= windowSec) devs.push((best.t - t) * 1000);
  }

  if (!devs.length) {
    return { beats, hits: 0, hitRate: 0, medianMs: null, p85Ms: null, within30Rate: 0, peaksFound: peaks.length };
  }

  const sorted = [...devs].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const absSorted = devs.map(Math.abs).sort((a, b) => a - b);
  const p85 = absSorted[Math.min(absSorted.length - 1, Math.floor(absSorted.length * 0.85))];
  const within30 = absSorted.filter((v) => v <= 30).length;

  return {
    beats,
    hits: devs.length,
    hitRate: Math.round((devs.length / beats) * 1000) / 1000,
    medianMs: Math.round(median * 10) / 10,
    p85Ms: Math.round(p85 * 10) / 10,
    within30Rate: Math.round((within30 / devs.length) * 1000) / 1000,
    peaksFound: peaks.length,
  };
}

// ---------- variable tempo: sliding-window curve ----------
/**
 * Fold a tempo into [lo, hi) by halving/doubling. Octave jitter is the single
 * biggest source of false "tempo change" in a sliding window: consecutive
 * windows alternate between 88 and 176 for the same music.
 */
export function foldBpm(bpm, lo = 80, hi = 170) {
  if (!(bpm > 0)) return bpm;
  let v = bpm;
  for (let i = 0; i < 8 && v < lo; i++) v *= 2;
  for (let i = 0; i < 8 && v >= hi; i++) v /= 2;
  return v;
}

/** Median filter that skips nulls; keeps step edges better than a mean. */
export function medianFilter(values, k = 5) {
  const half = Math.floor(k / 2);
  const out = new Array(values.length).fill(null);
  for (let i = 0; i < values.length; i++) {
    const win = [];
    for (let j = i - half; j <= i + half; j++) {
      if (j >= 0 && j < values.length && values[j] != null) win.push(values[j]);
    }
    if (!win.length) continue;
    win.sort((a, b) => a - b);
    out[i] = win[Math.floor(win.length / 2)];
  }
  return out;
}

/**
 * Snap one reading onto the octave layer its neighbours agree on.
 *
 * Autocorrelation cannot tell a pulse from its double. A window that straddles a
 * slight tempo change has several near-equal peaks — the beat, the half-beat,
 * the double, and a 3:2 reading of it — and because each window is scored on its
 * own, the winner jumps between those layers from one window to the next. The
 * resulting curve is a sawtooth (110, 220, 110, 73, ...) that no segment
 * classifier can make sense of, even though the tempo never jumped at all.
 *
 * Only whole and simple-fraction relatives of the reading are considered, and
 * only when one lands strictly closer to the reference. A real tempo change is
 * left alone: its size has no reason to be exactly 2x or 1.5x.
 */
export function harmonizeBpm(value, reference) {
  if (!(value > 0) || !(reference > 0)) return value;
  const relatives = [
    value,
    value * 2,
    value / 2,
    value * 1.5,
    value / 1.5,
    (value * 4) / 3,
    (value * 3) / 4,
  ];
  let best = value;
  let bestDistance = Math.abs(Math.log2(value / reference));
  for (const candidate of relatives) {
    if (candidate < 40 || candidate > 320) continue;
    const distance = Math.abs(Math.log2(candidate / reference));
    if (distance < bestDistance - 1e-9) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

/**
 * Pull a whole curve onto one octave layer per neighbourhood.
 *
 * The reference is a MOVING median, not a global one: on a track that genuinely
 * accelerates, a global median belongs to no part of the song and would drag
 * every window toward a tempo that is only correct in the middle. Two passes are
 * enough — the first removes the outliers, which sharpens the median the second
 * one reads.
 *
 * The untouched reading is kept as `rawBpm` so a report can still show what the
 * measurement actually said before the correction.
 */
export function harmonizeCurve(curve, { passes = 2, width = 5, foldLo = 80, foldHi = 170 } = {}) {
  const original = curve.map((point) => (point.bpm !== null && point.bpm > 0 ? point.bpm : null));
  let current = original.slice();
  for (let pass = 0; pass < passes; pass++) {
    const references = medianFilter(current, width);
    const next = current.slice();
    for (let i = 0; i < current.length; i++) {
      if (current[i] === null || references[i] === null) continue;
      next[i] = harmonizeBpm(current[i], references[i]);
    }
    current = next;
  }
  return curve.map((point, i) => {
    if (current[i] === null) return point;
    return {
      ...point,
      bpm: current[i],
      folded: foldBpm(current[i], foldLo, foldHi),
      rawBpm: point.bpm,
    };
  });
}

/**
 * Pull every window onto the layer the main tempo lives on.
 *
 * `harmonizeCurve` compares each reading against a MOVING median, which cannot
 * rescue a stretch that is uniformly wrong: on Until Debut! eight consecutive
 * windows around 1:12 read 116.5 — which is 175 x 2/3, the 4:3 feel — so the
 * median of that neighbourhood was 116.5 too, and the reference agreed with the
 * error. The curve then displayed three layers (175, 88, 117) for a track that
 * has one tempo.
 *
 * Once the main tempo is known, that is a far better reference than any local
 * statistic: every window belongs to the same pulse, so each is snapped onto the
 * one layer that matches it. Only safe for steady tracks — on a ramping track the
 * "main" tempo is a whole-file average and would flatten the very change being
 * measured.
 */
export function harmonizeToMainLayer(curve, targetBpm, foldLo = 80, foldHi = 170) {
  if (!(targetBpm > 0)) return curve;
  return curve.map((point) => {
    if (point.bpm === null || point.bpm === undefined || !(point.bpm > 0)) return point;
    const corrected = harmonizeBpm(point.bpm, targetBpm);
    return { ...point, bpm: corrected, folded: foldBpm(corrected, foldLo, foldHi) };
  });
}

/**
 * Robust straight-line fit: Theil-Sen.
 *
 * Least squares is the wrong estimator here. A handful of frames jump to a 4:3 or
 * 2:1 harmonic — which is normal for autocorrelation, not a bug — and those few
 * outliers drag the intercept, which is exactly what the extrapolated START is
 * made of. Measured on BPM = BPM + 1 the OLS fit reported a start of 109 against
 * a true 101, and the residue could not be explained by the trim alone.
 *
 * Theil-Sen takes the MEDIAN of the slopes of all point pairs, so up to ~29% of
 * the data can be arbitrarily wrong without moving the answer. It costs O(n²),
 * and n here is the number of windows (a few hundred at most).
 *
 * @returns {{slope:number, intercept:number}|null}
 */
export function theilSenFit(points) {
  const n = points.length;
  if (n < 4) return null;
  const slopes = [];
  // Pair only across a minimum x gap: adjacent points differ in y by rounding
  // noise as much as by trend, and including them adds nothing but variance.
  const minGap = n > 40 ? 3 : 1;
  for (let i = 0; i < n; i++) {
    for (let j = i + minGap; j < n; j++) {
      const dx = points[j].t - points[i].t;
      if (dx <= 1e-6) continue;
      slopes.push((Math.log2(points[j].bpm) - Math.log2(points[i].bpm)) / dx);
    }
  }
  if (slopes.length === 0) return null;
  slopes.sort((a, b) => a - b);
  const slope = slopes[Math.floor(slopes.length / 2)];
  const intercepts = points.map((p) => Math.log2(p.bpm) - slope * p.t).sort((a, b) => a - b);
  const intercept = intercepts[Math.floor(intercepts.length / 2)];
  return { slope, intercept };
}

/**
 * Goodness of fit for a robust line, computed on the best-fitting 70% of points.
 *
 * A plain R² punishes outliers twice: they enlarge the residual sum and they do
 * not belong to the model being claimed. Trimming the worst 30% answers the
 * question actually being asked — "does the body of the curve follow this line" —
 * while the outliers' existence is already handled by using a robust estimator.
 */
export function robustR2(points, slope, intercept) {
  if (points.length < 4) return 0;
  const residuals = points.map((p) => {
    const predicted = intercept + slope * p.t;
    return (Math.log2(p.bpm) - predicted) ** 2;
  });
  const sorted = [...residuals].sort((a, b) => a - b);
  const keep = Math.max(1, Math.floor(sorted.length * 0.7));
  let residual = 0;
  for (let i = 0; i < keep; i++) residual += sorted[i];
  const mean = points.reduce((sum, p) => sum + Math.log2(p.bpm), 0) / points.length;
  let total = 0;
  for (const p of points) total += (Math.log2(p.bpm) - mean) ** 2;
  if (!(total > 0)) return 0;
  // Scale the trimmed residual up to the full sample so the ratio stays comparable.
  const scaled = residual * (points.length / keep);
  return 1 - scaled / total;
}

/**
 * Split a curve into steady stretches and ramps.
 *
 * `detectDrift` asks one question about the whole song, so a track that holds
 * 140 BPM for forty seconds and then climbs to 220 gets fitted as one ramp: the
 * plateau disappears into the average and the caller is told "continuously
 * accelerating" — true for the second half, false for the first.
 *
 * This walks the curve and classifies each neighbourhood by its LOCAL slope:
 * near zero means the tempo holds, clearly non-zero means it moves. Neighbours
 * of the same class are merged, and only sections long enough to matter are
 * kept. A section keeps its own reading, so nothing is averaged across a
 * boundary.
 *
 * @returns {{sections:Array, hasSteady:boolean, hasRamp:boolean}|null}
 */
export function detectSections(curve, { halfWindow = 4, steadySlope = 0.0018, minSec = 12, windowSec = 0 } = {}) {
  const pts = curve.filter((p) => p.bpm > 0 && p.t != null);
  if (pts.length < 12) return null;

  // Refuse to segment a curve that is still flipping octaves.
  //
  // Section detection reads LOCAL slope, so a single window jumping to double
  // speed looks exactly like the start of a ramp. On a steady track (Until
  // Debut!, 12-second window) that produced seven "sections" — three of them
  // ramps from 87.53 to 196.42 or back, none of which exist in the music.
  // When more than a seventh of the steps are octave-sized, the curve is not a
  // basis for structural claims and the caller keeps its old answer.
  let octaveSteps = 0;
  for (let i = 1; i < pts.length; i++) {
    const r = pts[i].bpm / pts[i - 1].bpm;
    if (Math.abs(r - 2) < 0.35 || Math.abs(r - 0.5) < 0.2) octaveSteps++;
  }
  const octaveJitter = octaveSteps / (pts.length - 1);
  if (octaveJitter > 0.14) return null;

  const slopeAt = (i) => {
    const lo = Math.max(0, i - halfWindow);
    const hi = Math.min(pts.length - 1, i + halfWindow);
    if (hi - lo < 3) return null;
    let sx = 0, sy = 0, n = 0;
    for (let j = lo; j <= hi; j++) { sx += pts[j].t; sy += Math.log2(pts[j].bpm); n++; }
    const mx = sx / n, my = sy / n;
    let sxy = 0, sxx = 0;
    for (let j = lo; j <= hi; j++) {
      const dx = pts[j].t - mx;
      sxy += dx * (Math.log2(pts[j].bpm) - my);
      sxx += dx * dx;
    }
    return sxx > 0 ? sxy / sxx : 0;
  };

  const kinds = [];
  for (let i = 0; i < pts.length; i++) {
    const s = slopeAt(i);
    if (s === null) { kinds.push(null); continue; }
    kinds.push(Math.abs(s) < steadySlope ? 'steady' : 'ramp');
  }

  // Merge consecutive points of the same class.
  const runs = [];
  let cur = null;
  for (let i = 0; i < pts.length; i++) {
    const kind = kinds[i];
    if (kind === null) continue;
    if (cur !== null && cur.kind === kind) {
      cur.end = i;
      cur.idx.push(i);
    } else {
      if (cur !== null) runs.push(cur);
      cur = { kind, start: i, end: i, idx: [i] };
    }
  }
  if (cur !== null) runs.push(cur);

  const sections = [];
  for (const run of runs) {
    const startSec = pts[run.start].t;
    const endSec = pts[run.end].t;
    const durationSec = endSec - startSec;
    // `t` is the window CENTRE, so the run's evidence reaches half a window past
    // both ends. Measuring the run by centre-to-centre distance undercounts it by
    // a full window: a steady stretch covered by 12-second windows has its centres
    // 10 seconds apart and looks 10 seconds long, while the music holds for 22.
    // That is enough for a real section to fail `minSec` and vanish — measured on
    // a 20-second plateau followed by a ramp, which lost its plateau entirely and
    // was reported as one continuous accelerando.
    //
    // Only half a window is credited. The outer windows carry a mix of both sides,
    // so crediting the full width would let a two-window fragment clear the gate.
    const coverageSec = durationSec + windowSec / 2;
    if (coverageSec < minSec) continue;

    const bpms = run.idx.map((i) => pts[i].bpm).sort((a, b) => a - b);
    const median = bpms[Math.floor(bpms.length / 2)];
    const spread = bpms[bpms.length - 1] / bpms[0];

    if (run.kind === 'steady') {
      sections.push({
        kind: 'steady',
        startSec: Math.round(startSec * 10) / 10,
        endSec: Math.round(endSec * 10) / 10,
        durationSec: Math.round(durationSec * 10) / 10,
        bpm: Math.round(median * 100) / 100,
        spread: Math.round(spread * 1000) / 1000,
      });
    } else {
      const subset = run.idx.map((i) => pts[i]);
      const fit = theilSenFit(subset);
      if (fit === null) continue;
      const first = subset[0].t;
      const last = subset[subset.length - 1].t;
      const startBpm = Math.pow(2, fit.intercept + fit.slope * first);
      const endBpm = Math.pow(2, fit.intercept + fit.slope * last);
      const ratio = endBpm / startBpm;
      const r2 = robustR2(subset, fit.slope, fit.intercept);

      // Three ways a "ramp" turns out not to be one, all observed on a steady
      // track (Until Debut!) that splits into six such runs:
      //   1. it barely moves      — 175.54 → 174.78 is 0.4%, that is wobble
      //   2. it doubles exactly   — 87.54 → 174.76 is an octave flip, not a ramp
      //   3. it does not fit      — R² 0.453 means nothing is following a line
      // Without these guards a perfectly steady song reports "steady then ramp"
      // and gets described as a compound track.
      if (Math.abs(ratio - 1) < 0.12) continue;
      if (Math.abs(ratio - 2) < 0.15 || Math.abs(ratio - 0.5) < 0.09) continue;
      if (r2 < 0.85) continue;

      // 4. It is stitched together from jumps rather than rising smoothly.
      //
      // This is the discriminator that actually separates the two cases. A real
      // ramp moves a little per window (140 → 220 over 50 s is ~2% per step). A
      // fake one is a plateau, then a sudden octave flip, then a plateau — the
      // endpoints differ by 1.5x or 2x, which looks like a ramp to a line fit,
      // but no single step may exceed a few percent.
      let maxStep = 1;
      for (let i = 1; i < subset.length; i++) {
        const step = subset[i].bpm / subset[i - 1].bpm;
        const jump = Math.max(step, 1 / step);
        if (jump > maxStep) maxStep = jump;
      }
      if (maxStep > 1.35) continue;

      sections.push({
        kind: 'ramp',
        startSec: Math.round(startSec * 10) / 10,
        endSec: Math.round(endSec * 10) / 10,
        durationSec: Math.round(durationSec * 10) / 10,
        startBpm: Math.round(startBpm * 100) / 100,
        endBpm: Math.round(endBpm * 100) / 100,
        ratePerMin: last > first
          ? Math.round(((endBpm - startBpm) / ((last - first) / 60)) * 10) / 10
          : null,
        fitR2: Math.round(r2 * 1000) / 1000,
        direction: endBpm >= startBpm ? 'accelerando' : 'ritardando',
      });
    }
  }

  // A ramp pair that merely looks like a ramp is folded back before anything
  // downstream sees it.
  const collapsed = collapseFalseRamps(sections, pts);
  const hasSteady = collapsed.some((s) => s.kind === 'steady');
  const hasRamp = collapsed.some((s) => s.kind === 'ramp');
  return { sections: collapsed, hasSteady, hasRamp };
}

/**
 * 把「滑窗抹出来的假渐变」折回稳态段。
 *
 * 12 秒窗碰上 2:3 三连音/切分律动时，窗心读数会被抹成对称的斜坡。实测
 * Sad Machine (Darren Styles & Gammer Remix)：1:20–1:56 读出 87 → 122 → 87，
 * 一升一降各自拟合出 R² 0.93 的直线；但中间的读数平台是 116.1，正好是
 * 主速度 86.94 的 4/3 倍——那是三连音律动被 12 秒窗抹成的假象，不是歌里
 * 真有的变速。真正的变速不会刚好回到原速，峰值也不会刚好落在 4/3 或 3/2。
 *
 * 判据只认成对出现的情形：
 *   1. 两段 ramp 相邻且方向相反（先升后降）；
 *   2. 前后各有一个稳态段，且两段同速（±3%）；
 *   3. 两段 ramp 区间内实测读数的上位平台（高于主速度 10% 的点取中位数）
 *      落在主速度的 4/3 或 3/2 倍附近（±6%）。
 * 满足时用一段主速度的稳态段取代这两段 ramp。
 *
 * @param {Array} sections - detectSections 已经验收过的段
 * @param {Array} pts - 同一曲线过滤后的原始点（带 t / bpm）
 * @returns {Array}
 */
export function collapseFalseRamps(sections, pts) {
  if (!Array.isArray(sections) || sections.length === 0) return sections;
  const sameSpeed = (a, b) => a > 0 && b > 0 && Math.abs(a - b) / ((a + b) / 2) <= 0.03;
  const out = [];
  let i = 0;
  while (i < sections.length) {
    const before = out.length > 0 ? out[out.length - 1] : null;
    const up = sections[i];
    const down = sections[i + 1];
    const after = sections[i + 2];
    if (before !== null && before.kind === 'steady'
      && up !== undefined && up.kind === 'ramp' && up.direction === 'accelerando'
      && down !== undefined && down.kind === 'ramp' && down.direction === 'ritardando'
      && after !== undefined && after.kind === 'steady'
      && sameSpeed(before.bpm, after.bpm)) {
      const main = (before.bpm + after.bpm) / 2;
      // The peak is taken from the READINGS inside the two ramp runs, not from
      // the fitted end points: the fit overshoots a step-shaped run (measured
      // 121.9 against an actual plateau of 116.1), and the truth about
      // "triplet feel" is the plateau the windows actually printed.
      const highs = [];
      for (const p of pts) {
        if (p.t >= up.startSec - 0.06 && p.t <= down.endSec + 0.06 && p.bpm > main * 1.1) highs.push(p.bpm);
      }
      highs.sort((a, b) => a - b);
      const peak = highs.length > 0 ? highs[Math.floor(highs.length / 2)] : null;
      let ratioHit = null;
      if (peak !== null && main > 0) {
        for (const r of [4 / 3, 3 / 2]) {
          if (Math.abs(peak / main - r) / r <= 0.06) { ratioHit = r; break; }
        }
      }
      if (ratioHit !== null) {
        out.push({
          kind: 'steady',
          startSec: up.startSec,
          endSec: down.endSec,
          durationSec: Math.round((down.endSec - up.startSec) * 10) / 10,
          bpm: Math.round(main * 100) / 100,
          // The raw readings inside this span swing between two layers; the
          // spread of the corrected reading is not meaningful, so it is left
          // as one rather than printing "36% wobble" on a steady section.
          spread: 1,
          mergedFromRamps: true,
          peakRatio: Math.round((peak / main) * 1000) / 1000,
        });
        i += 2;
        continue;
      }
    }
    out.push(up);
    i += 1;
  }
  return out;
}

/**
 * Is the tempo drifting continuously, or stepping between plateaus?
 *
 * The two look similar when you only eyeball the numbers, and they need opposite
 * answers: a step change has segments worth writing into a chart, a gradual
 * accelerando has no single BPM to give at all.
 *
 * The discriminator is the FIT, not the size of the change. A step change is
 * flat, then jumps, then flat again, so a straight line leaves large residuals
 * and R² stays low however far apart the plateaus are. A ramp is nearly a
 * straight line in log-tempo, so R² is high. Working in log space is what makes
 * "120 → 135" and "120 → 125" comparable: both are judged as proportions.
 */
export function detectDrift(points, { minR2 = 0.75, minSpanRatio = 0.12, tailSec = null } = {}) {
  // `bpm`, not `folded`: folding maps everything into [80, 170), so a track that
  // accelerates past 170 has its tail snapped back to half speed and the ramp
  // becomes a cliff (measured: 121→170 fitted at R² 0.35 instead of 1.0). The
  // curve has already been harmonised, so neighbouring windows agree on a layer
  // and the raw value is the honest one to fit.
  const pts = points.filter((p) => p.bpm != null && p.t != null);
  if (pts.length < 6) return { continuous: false, reason: 'too-few-windows' };

  // But `bpm` can lie in the opposite direction: a steady track whose windows
  // split across octave layers gives a STAIRCASE of raw values while the music
  // never changes. Measured on a synthetic steady 220 BPM track — the raw column
  // read 219.97 for sixteen windows, 146.65 for three, then 109.99 for eighteen,
  // and the fit called it 268 → 82 at R² 0.937.
  //
  // The discriminator is the folded column, and it has to be read with
  // PERCENTILES. Both 220 and 110 fold to the same place, so 34 of those 37
  // windows agree at 109.99 while the three that read 146.65 disagree; p10 and
  // p90 both land on 109.99. Max/min does NOT work here — those three windows
  // alone push the span to 1.33 and the check stops firing. That was measured,
  // not assumed: the first attempt used max/min and missed this exact track.
  //
  // A real ramp is untouched: BPM = BPM + 1 runs 101 → 300, so once folding
  // wraps it back down its p10/p90 span stays above 1.5. Checked before the fit
  // because R² alone cannot separate a staircase from a ramp.
  const foldedValues = [];
  for (const p of pts) {
    if (p.folded != null && p.folded > 0) foldedValues.push(p.folded);
  }
  if (foldedValues.length >= 8) {
    foldedValues.sort((a, b) => a - b);
    const p10 = foldedValues[Math.floor(foldedValues.length * 0.1)];
    const p90 = foldedValues[Math.floor(foldedValues.length * 0.9)];
    const spread = p90 / p10;
    if (spread < 1.02) {
      return {
        continuous: false,
        reason: 'folded-steady',
        foldedSpread: Math.round(spread * 1000) / 1000,
      };
    }
  }

  const n = pts.length;
  // Fit on the MIDDLE of the curve, then extrapolate to the ends.
  //
  // The first and last windows are contaminated: a sliding window near the start
  // has no history behind it, and one near the end has none ahead, so their
  // period estimates are pulled toward whatever partial content they contain.
  // Including them tilts the whole fit and pushes the extrapolated start high —
  // measured on BPM = BPM + 1, the start came out 111.9 when the true value is
  // 101. Dropping the outermost 15% from the FIT (not from the reported range)
  // gave 109.1, and the end improved from 293.6 to 299.6 against a true 300.
  const trim = n > 20 ? Math.floor(n * 0.15) : 0;
  const fitPoints = trim > 0 ? pts.slice(trim, n - trim) : pts;
  // Robust fit: least squares let a handful of harmonic-jumped frames drag the
  // intercept, and the intercept is what the extrapolated start is made of.
  const fit = theilSenFit(fitPoints);
  if (fit === null) return { continuous: false, reason: 'degenerate-span' };
  const slope = fit.slope;
  const intercept = fit.intercept;
  const r2 = robustR2(fitPoints, slope, intercept);
  const span = pts[n - 1].t - pts[0].t;
  const reported = pts[n - 1].t;
  const startBpmReported = Math.pow(2, intercept + slope * pts[0].t);
  const endBpmReported = Math.pow(2, intercept + slope * reported);
  const changeRatio = endBpmReported / startBpmReported;

  // Two different end values, deliberately not merged into one.
  //
  // `endBpm` is the fit evaluated at the last window that actually held audio —
  // a place where the curve still had evidence. `endBpmAtTail` extrapolates to
  // the end of the file, which may run past the last audible hit into silence.
  // A chart author needs the first; anyone asking "how fast does this finish"
  // wants the second. Printing only the extrapolated one invites writing beats
  // into a silent tail, and printing only the measured one looks like the ramp
  // never reaches its documented end.
  const endAtTail = tailSec !== null && tailSec > reported
    ? Math.pow(2, intercept + slope * tailSec)
    : null;

  const bigEnough = Math.abs(slope) * span >= Math.log2(1 + minSpanRatio);
  const fitsLine = r2 >= minR2;

  return {
    continuous: bigEnough && fitsLine,
    r2: Math.round(r2 * 1000) / 1000,
    slopePerSec: Math.round(slope * 1e5) / 1e5,
    startBpm: Math.round(startBpmReported * 100) / 100,
    endBpm: Math.round(endBpmReported * 100) / 100,
    // Where the fit was anchored at each end. A reading table samples between
    // these two moments; offering values outside them would extrapolate.
    startMeasuredAtSec: Math.round(pts[0].t * 10) / 10,
    endMeasuredAtSec: Math.round(reported * 10) / 10,
    endBpmAtTail: endAtTail === null ? null : Math.round(endAtTail * 100) / 100,
    tailSec: endAtTail === null ? null : Math.round(tailSec * 10) / 10,
    spanSec: Math.round(span * 10) / 10,
    changeRatio: Math.round(changeRatio * 1000) / 1000,
    direction: changeRatio >= 1 ? 'accelerando' : 'ritardando',
    reason: bigEnough ? (fitsLine ? 'drift' : 'step-change') : 'too-small',
  };
}

/**
 * Re-pick the octave layer of every window so the curve lines up with a ramp.
 *
 * The local-median pass in `harmonizeCurve` fixes scattered flips, but it cannot
 * fix a WHOLE STRETCH locked onto the wrong layer: if three consecutive windows
 * all read 65 when the answer is 130, the median of that neighbourhood is 65 and
 * the reference agrees with the error. BPM = BPM + 1 shows this plainly — every
 * section accelerates at the same rate, but the sections start at 79, 89, 158,
 * 179, so nothing connects.
 *
 * A "smoothest path" dynamic program is the obvious tool and the wrong one: the
 * smoothest curve of all is a constant, so it would flatten real tempo changes
 * into place. The target here is narrower — find the assignment of octave layers
 * that makes the curve closest to ONE STRAIGHT LINE in log-tempo. A gradual
 * accelerando is exactly such a line; a step change is not, and stays unfittable
 * however the layers are assigned.
 *
 * Only doubling and halving are offered as alternatives. Triplet and dotted
 * relatives are deliberately excluded: they would let the fit "explain" a real
 * 3:2 change as an artefact, which is the one thing this must not do.
 *
 * @returns {{curve:Array, applied:boolean, before:object, after:object}|null}
 */
export function alignCurveToRamp(curve, { passes = 6, minR2Gain = 0.12 } = {}) {
  const measured = curve.filter((p) => p.bpm != null && p.t != null);
  if (measured.length < 8) return null;

  const times = measured.map((p) => p.t);
  const original = measured.map((p) => p.bpm);

  const fit = (values) => {
    const logs = values.map((v) => Math.log2(v));
    const n = logs.length;
    let sumX = 0, sumY = 0;
    for (let i = 0; i < n; i++) { sumX += times[i]; sumY += logs[i]; }
    const meanX = sumX / n, meanY = sumY / n;
    let sxy = 0, sxx = 0;
    for (let i = 0; i < n; i++) {
      const dx = times[i] - meanX;
      sxy += dx * (logs[i] - meanY);
      sxx += dx * dx;
    }
    const slope = sxx > 0 ? sxy / sxx : 0;
    const intercept = meanY - slope * meanX;
    let residual = 0, total = 0;
    for (let i = 0; i < n; i++) {
      residual += (logs[i] - (intercept + slope * times[i])) ** 2;
      total += (logs[i] - meanY) ** 2;
    }
    return { slope, intercept, r2: total > 0 ? 1 - residual / total : 0 };
  };

  const before = fit(original);

  let values = original.slice();
  for (let pass = 0; pass < passes; pass++) {
    const { slope, intercept } = fit(values);
    let changed = false;
    const next = values.map((value, i) => {
      const target = Math.pow(2, slope * times[i] + intercept);
      let best = value;
      let bestDistance = Math.abs(Math.log2(value / target));
      for (const candidate of [value * 2, value / 2]) {
        if (candidate < 30 || candidate > 400) continue;
        const distance = Math.abs(Math.log2(candidate / target));
        if (distance < bestDistance - 1e-9) { bestDistance = distance; best = candidate; }
      }
      if (Math.abs(best - value) > 1e-6) changed = true;
      return best;
    });
    values = next;
    if (!changed) break;
  }

  const after = fit(values);
  // Only a genuine improvement counts. A step change cannot be fitted by a line
  // no matter how the layers are reassigned, so its R² stays low and it is left
  // exactly as measured.
  const applied = after.r2 >= before.r2 + minR2Gain && after.r2 >= 0.75;
  if (!applied) {
    return { curve, applied: false, before, after };
  }

  let index = 0;
  const aligned = curve.map((point) => {
    if (point.bpm == null) return point;
    const value = values[index++];
    return { ...point, bpm: value, folded: foldBpm(value, 80, 170) };
  });
  return { curve: aligned, applied: true, before, after };
}

/**
 * Tempo per window, for tracks that change speed partway through.
 *
 * A single global autocorrelation assumes one tempo for the whole file; on a
 * track that shifts from 120 to 140 BPM it returns a smeared average. This
 * walks a window and reports the local tempo plus its confidence instead.
 */
export function tempoCurve(env, hopHz, {
  winSec = 12,
  stepSec = 2,
  minBpm = DEFAULT_MIN_BPM,
  maxBpm = DEFAULT_MAX_BPM,
  floor = 0.1,
  foldLo = 80,
  foldHi = 170,
} = {}) {
  const frames = env.length;
  const win = Math.max(16, Math.round(winSec * hopHz));
  const step = Math.max(1, Math.round(stepSec * hopHz));
  if (frames < win) return [];

  const out = [];
  for (let start = 0; start + win <= frames; start += step) {
    const seg = env.subarray(start, start + win);
    const d = detrend(seg, hopHz);
    const ac = autocorr(d, hopHz, minBpm, maxBpm);
    const peaks = collectPeaks(ac, hopHz, floor);
    const centre = (start + win / 2) / hopHz;
    if (!peaks.length) {
      out.push({ t: centre, bpm: null, folded: null, score: 0 });
      continue;
    }
    const top = peaks[0];
    out.push({
      t: centre,
      bpm: top.bpm,
      folded: foldBpm(top.bpm, foldLo, foldHi),
      score: top.score,
    });
  }
  return out;
}

/**
 * Decide whether the tempo actually changes, and where.
 *
 * The hard part is not measuring tempo — it is REFUSING to invent changes.
 * Sequential merging proved too brittle: one anomalous window splits the
 * surrounding same-tempo region into two. So we anchor on the median tempo
 * and classify every window against it:
 *
 *   main     within tolerance of the median          -> same speed
 *   triplet  ~1.5x or 2/3x  (3:2) ambiguities        -> same speed, different feel
 *   octave   ~2x or 1/2x   (survives octave folding) -> same speed, other reading
 *   other    none of the above                       -> a real tempo change
 *
 * Only a sustained 'other' region means the song changes tempo.
 */
export function analyzeTempo(curve, {
  tolerance = 0.05,
  minSegSec = 15,
  minSegSamples = 4,
  anchorBpm = null,
  tailSec = null,
  windowSec = 0,
} = {}) {
  const pts = curve.filter((p) => p.folded != null);
  if (pts.length < 3) {
    return { verdict: 'uncertain', reason: 'too-few-windows', mainBpm: null, segments: [] };
  }

  // Decided BEFORE classification, because every rule below assumes each run
  // sits on a plateau. A ramp breaks that assumption by construction, so
  // classifying it first would split it into arbitrary "segments" that describe
  // no part of the recording — BPM = BPM + 1 came out as two plateaus at 200 and
  // 241.5, neither of which the song ever plays.
  // A song can hold a tempo and then start moving. Ask about sections BEFORE
  // asking about the whole, or the plateau is swallowed by the ramp: a track at
  // 140 for forty seconds then climbing to 220 was reported as "continuously
  // accelerating at +67/min", which is true of the second half and false of the
  // first. Only a genuine mix — at least one steady run AND one ramp, both long
  // enough to matter — takes this path; everything else keeps its old logic.
  const profile = detectSections(curve, { windowSec })
  if (profile !== null && profile.hasSteady && profile.hasRamp && profile.sections.length >= 2) {
    // A compound track whose steady sections still cover most of the song can
    // hand out a main BPM after all. 「整曲没有单一速度」是对的，但制谱的
    // 红线是「从哪儿起步、每拍多长」——只要稳态段加起来占全曲 55% 以上，
    // 且彼此同速或 2 倍频，主稳态段的读数就对整张谱的第一笔有效，中间
    // 那小段偏差交给 sections 列表处理。
    const steadySections = profile.sections.filter((s) => s.kind === 'steady')
    let mainBpm = null
    let mainCoverage = 0
    let dominantSteady = null
    if (steadySections.length > 0) {
      const totalSec = tailSec !== null && tailSec !== undefined && tailSec > 0
        ? tailSec
        : pts[pts.length - 1].t
      const steadyTotal = steadySections.reduce((sum, s) => sum + s.durationSec, 0)
      const share = totalSec > 0 ? steadyTotal / totalSec : 0
      const longest = [...steadySections].sort((a, b) => b.durationSec - a.durationSec)[0]
      // 同速 ±3%，2 倍频 ±3%（比值 2±0.06 或 0.5±0.015）。
      const compatible = steadySections.every((s) => {
        const r = s.bpm / longest.bpm
        return Math.abs(r - 1) <= 0.03 || Math.abs(r - 2) <= 0.06 || Math.abs(r - 0.5) <= 0.015
      })
      if (share >= 0.55 && compatible) {
        mainBpm = Math.round(longest.bpm * 100) / 100
        mainCoverage = Math.round(share * 1000) / 1000
        dominantSteady = { startSec: longest.startSec, endSec: longest.endSec, bpm: longest.bpm }
      }
    }
    return {
      verdict: 'mixed',
      mainBpm,
      mainCoverage,
      dominantSteady,
      segments: [],
      droppedFragments: 0,
      sections: profile.sections,
      drift: null,
    }
  }

  const drift = detectDrift(curve, { tailSec });
  if (drift.continuous) {
    return {
      verdict: 'continuous-change',
      mainBpm: null,
      mainCoverage: 0,
      segments: [],
      droppedFragments: 0,
      drift,
    };
  }

  const sorted = pts.map((p) => p.folded).sort((a, b) => a - b);
  const medianBpm = sorted[Math.floor(sorted.length / 2)];

  // The median of window readings is a poor anchor once octave folding has
  // produced derived values. A track whose real grid is 110 can have individual
  // windows reading 73.6 (folded to 147) and 63 (folded to 126); the median then
  // lands on 117, a tempo nothing in the recording supports, and every genuine
  // segment gets classified against that phantom. When the caller supplies the
  // whole-track autocorrelation winner, prefer it: that is the strongest period
  // in the audio, not an average of window artefacts.
  const mainBpm = anchorBpm !== null && anchorBpm !== undefined && anchorBpm > 0
    ? anchorBpm
    : medianBpm;

  const classify = (v) => {
    const r = v / mainBpm;
    if (Math.abs(r - 1) <= tolerance) return 'main';
    // Simple-integer readings of the same pulse: 2:1 (octave), 3:2 and 4:3
    // (triplet / dotted feel). These change how the part feels, not its speed.
    for (const q of [2, 0.5, 1.5, 2 / 3, 4 / 3, 3 / 4]) {
      if (Math.abs(r - q) / q <= 0.055) return q === 2 || q === 0.5 ? 'octave' : 'triplet';
    }
    return 'other';
  };

  const runs = [];
  let cur = { label: classify(pts[0].folded), startT: pts[0].t, endT: pts[0].t, vals: [pts[0].folded] };
  for (let i = 1; i < pts.length; i++) {
    const lab = classify(pts[i].folded);
    if (lab === cur.label) {
      cur.endT = pts[i].t;
      cur.vals.push(pts[i].folded);
    } else {
      runs.push(cur);
      cur = { label: lab, startT: pts[i].t, endT: pts[i].t, vals: [pts[i].folded] };
    }
  }
  runs.push(cur);

  const total = pts[pts.length - 1].t - pts[0].t;
  const segments = runs.map((r) => {
    const mean = r.vals.reduce((a, b) => a + b, 0) / r.vals.length;
    const dur = r.endT - r.startT;
    return {
      label: r.label,
      startSec: Math.round(r.startT * 100) / 100,
      endSec: Math.round(r.endT * 100) / 100,
      durationSec: Math.round(dur * 10) / 10,
      bpm: Math.round(mean * 100) / 100,
      samples: r.vals.length,
      coverage: total > 0 ? Math.round((dur / total) * 1000) / 1000 : 0,
    };
  });

  const significant = segments.filter((s) => s.durationSec >= minSegSec && s.samples >= minSegSamples);
  const hasOther = significant.some((s) => s.label === 'other');
  const hasHarmonic = significant.some((s) => s.label !== 'main' && s.label !== 'other');
  const mainCov = significant
    .filter((s) => s.label === 'main')
    .reduce((a, s) => a + s.coverage, 0);

  return {
    verdict: hasOther ? 'changes' : hasHarmonic ? 'harmonic-variant' : 'constant',
    mainBpm: Math.round(mainBpm * 100) / 100,
    mainCoverage: Math.round(mainCov * 1000) / 1000,
    segments: significant,
    droppedFragments: segments.length - significant.length,
  };
}
