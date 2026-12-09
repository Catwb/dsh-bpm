/**
 * 楠岃瘉銆屼腑娈垫嫙鍚?+ 澶栨帹銆嶈兘鍚︿慨姝ｈ竟鐣屾晥搴斻€? *
 * 鑻ヤ竴棣栨瓕鎸夋媿鏁板潎鍖€鍔犻€燂紙姣忓浐瀹氭媿鏁?+1 BPM锛夛紝鍒?db/dk = const锛? * 鑰?dk/dt 鈭?b锛屼簬鏄?db/dt 鈭?b锛岃В涓?b(t) = b0 路 e^(rt) 鈥斺€?鏃堕棿杞翠笂鏄? * 鎸囨暟鏇茬嚎锛屽 ln(BPM) 鎷熷悎鍗充负鐩寸嚎銆? *
 * 鍏抽敭涓嶅湪妯″瀷锛堟垜浠凡缁忓湪 log 绌洪棿鎷熷悎锛夛紝鑰屽湪**鎷熷悎鍖洪棿**锛? * 棣栧熬绐楀彛鍙楄竟鐣屾晥搴旀薄鏌擄紝鐢ㄥ畠瀹氭埅璺濅細鎶婅捣鐐归《楂樸€? */
import fs from 'node:fs'
import { decodeAudio } from '../lib/decode.js'
import {
  toMono, analyzeFull, detrend, tempoCurve, harmonizeCurve, alignCurveToRamp,
} from '../lib/dsp.js'

const file = process.argv[2] || 'D:\\涓嬭浇\\Compressed\\BPBE1.ogg'
const audio = await decodeAudio(new Uint8Array(fs.readFileSync(file)), file)
const mono = toMono(audio)
const a = analyzeFull(mono, audio.sampleRate, 256)
const hopHz = a.hopHz
const dur = mono.length / audio.sampleRate

// 涓?0.4.0 涓€鑷达細涓 + 6 绉掔獥锛屽苟鍋氬叏灞€鍊嶉瀵归綈锛坅nalyze.js 閲岄偅涓€姝ワ級
const env = detrend(a.midEnv, hopHz)
const coarse = tempoCurve(env, hopHz, { winSec: 6, stepSec: 1, minBpm: 60, maxBpm: 320 })
const harmonized = harmonizeCurve(coarse)
const aligned = alignCurveToRamp(harmonized)
const curve = aligned !== null && aligned.applied ? aligned.curve : harmonized
if (aligned !== null) {
  console.log('鍏ㄥ眬瀵归綈: applied=' + aligned.applied + '  R虏 ' + aligned.before.r2.toFixed(4) + ' -> ' + aligned.after.r2.toFixed(4))
}
const pts = curve.filter((p) => p.bpm > 0 && Number.isFinite(p.bpm))

function fitOn(list) {
  if (list.length < 4) return null
  const xs = list.map((p) => p.t)
  const ys = list.map((p) => Math.log(p.bpm))
  const n = xs.length
  let sx = 0, sy = 0
  for (let i = 0; i < n; i++) { sx += xs[i]; sy += ys[i] }
  const mx = sx / n, my = sy / n
  let sxy = 0, sxx = 0
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx
    sxy += dx * (ys[i] - my)
    sxx += dx * dx
  }
  const slope = sxx > 0 ? sxy / sxx : 0
  const icpt = my - slope * mx
  let res = 0, tot = 0
  for (let i = 0; i < n; i++) {
    res += (ys[i] - (icpt + slope * xs[i])) ** 2
    tot += (ys[i] - my) ** 2
  }
  return { slope, icpt, r2: tot > 0 ? 1 - res / tot : 0 }
}

const f0 = pts[0].t
const f1 = pts[pts.length - 1].t
console.log('鏇茬嚎鐐?' + pts.length + '  瑕嗙洊 ' + f0.toFixed(1) + '-' + f1.toFixed(1) + 's  鏁存洸 ' + dur.toFixed(1) + 's')
console.log('')
console.log('  鎷熷悎鍖洪棿          鏂滅巼(ln)   R虏       璧风偣BPM   缁堢偣BPM')
console.log('  鐪熷€?             -          -        101       300')

for (const trimPct of [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3]) {
  const trim = Math.floor(pts.length * trimPct)
  const list = trim > 0 ? pts.slice(trim, pts.length - trim) : pts
  const fit = fitOn(list)
  if (fit === null) continue
  const b0 = Math.exp(fit.icpt + fit.slope * f0)
  const b1 = Math.exp(fit.icpt + fit.slope * f1)
  console.log('  瑁佹帀棣栧熬 ' + String(Math.round(trimPct * 100)).padStart(2) + '%  '
    + fit.slope.toFixed(5).padStart(9) + '  ' + fit.r2.toFixed(5) + '  '
    + b0.toFixed(1).padStart(8) + '  ' + b1.toFixed(1).padStart(8))
}

// 澶栨帹鍒伴涓彂澹扮偣涓庢洸灏?console.log('')
const trim = Math.floor(pts.length * 0.15)
const fit = fitOn(pts.slice(trim, pts.length - trim))
if (fit !== null) {
  for (const [label, t] of [['棣栦釜鍙戝０鐐?1.05s', 1.05], ['缁撳熬 133.7s', 133.7], ['鏇插熬 136.8s', 136.8]]) {
    console.log('  澶栨帹 ' + label + ':  ' + Math.exp(fit.icpt + fit.slope * t).toFixed(2) + ' BPM')
  }
  console.log('  鎶樼畻澧為€? ' + (fit.slope * 60).toFixed(4) + ' /鍒嗭紙涔樻€э級')
}
