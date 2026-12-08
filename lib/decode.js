/**
 * Audio bytes -> decoded PCM, for one file at a time.
 *
 * This is the ONLY module that depends on a decoder package, and the only place
 * in the plugin where the zero-dependency rule is deliberately broken (see
 * DESIGN.md §2.2): writing an ogg decoder by hand is not a reasonable price.
 *
 * Everything decoded here comes back as plain `{ sampleRate, channelData }` so
 * `dsp.js` never learns where the samples came from.
 *
 * Formats:
 *   .ogg / .oga  @wasm-audio-decoders/ogg-vorbis
 *   .wav         parsed in place (PCM 8/16/24/32-bit, IEEE float 32/64)
 *   others       refused with an explicit message, never a silent empty result
 *
 * .mp3 is deliberately absent. `mpg123-decoder` wraps LGPL-2.1 code, so shipping
 * it would carry that licence into every downstream distribution. A self-written
 * Layer III decoder is the planned path (DESIGN.md §7, P2) because a decoder that
 * is subtly wrong still sounds correct while its spectrum — and therefore every
 * BPM number built on it — is quietly skewed.
 */

/** Extensions this module claims to handle. */
export const SUPPORTED_EXTENSIONS = ['.ogg', '.oga', '.wav']

/** Refusal text for a format the plugin does not decode. */
const UNSUPPORTED_HINT =
  'this plugin decodes .ogg and .wav only. For an .mp3, convert it to .wav first — that is lossless, '
  + 'while converting to .ogg would add a second lossy pass and lose more high end. '
  + 'A Layer III decoder is not shipped: the available packages carry copyleft into the bundle, and a '
  + 'hand-written one fails in the worst possible way, sounding correct while its spectrum is skewed.'

/** Human-readable list of supported extensions, for error messages. */
export const SUPPORTED_LABEL = SUPPORTED_EXTENSIONS.join(' / ')

/** Lowercased extension including the dot, or '' when absent. */
export function extensionOf(name) {
  const raw = String(name === undefined || name === null ? '' : name)
  // Strip a query string ONLY for something that looks like a URL. A local file
  // name may legally contain '#' or '?', and truncating there produced a bogus
  // extension: `... #MVS&Hertz&All_hitsound.wav` parsed as `.wav` only by luck,
  // while a name with a dot before the '#' parsed as `.0~...`.
  const looksLikeUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
  const clean = looksLikeUrl ? raw.split(/[?#]/)[0] : raw
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = slash >= 0 ? clean.slice(slash + 1) : clean
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot).toLowerCase()
}

/**
 * Decode one Ogg Vorbis stream.
 *
 * The decoder is imported lazily so a profile missing the package can still load
 * the plugin and report a precise failure instead of failing to activate.
 */
async function decodeOgg(bytes) {
  let OggVorbisDecoder
  try {
    ({ OggVorbisDecoder } = await import('@wasm-audio-decoders/ogg-vorbis'))
  } catch (error) {
    const detail = error !== null && error !== undefined && error.message !== undefined ? error.message : String(error)
    throw new Error('ogg decoder unavailable (' + detail + '). Reinstall the plugin so its dependencies are restored.')
  }
  const decoder = new OggVorbisDecoder()
  try {
    await decoder.ready
    const audio = await decoder.decodeFile(new Uint8Array(bytes))
    if (audio === null || typeof audio !== 'object' || !Array.isArray(audio.channelData)) {
      throw new Error('the ogg decoder returned no channel data')
    }
    return { sampleRate: audio.sampleRate, channelData: audio.channelData }
  } finally {
    try {
      decoder.free()
    } catch {
      // Releasing a decoder that failed mid-stream is best effort.
    }
  }
}

/** Read one ASCII chunk id at `offset`. */
function chunkId(bytes, offset) {
  return String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3])
}

/** Little-endian unsigned 32-bit read. */
function u32le(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0
}

/** Little-endian unsigned 16-bit read. */
function u16le(bytes, offset) {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

/**
 * Parse a RIFF/WAVE file into float channel data.
 *
 * Written out rather than delegated: a WAV header is a few dozen lines of
 * arithmetic, and the alternative is another dependency in a plugin whose whole
 * premise is that it needs almost nothing.
 */
function decodeWav(bytes) {
  if (bytes.length < 12 || chunkId(bytes, 0) !== 'RIFF' || chunkId(bytes, 8) !== 'WAVE') {
    throw new Error('not a RIFF/WAVE file (bad header)')
  }
  let format = null
  let dataStart = -1
  let dataLength = 0
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = chunkId(bytes, offset)
    const size = u32le(bytes, offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      format = {
        codec: u16le(bytes, body),
        channels: u16le(bytes, body + 2),
        sampleRate: u32le(bytes, body + 4),
        bitsPerSample: u16le(bytes, body + 14),
      }
    } else if (id === 'data') {
      dataStart = body
      // Streaming writers leave the size at 0 or 0xFFFFFFFF; trust the file end.
      dataLength = size === 0 || size === 0xffffffff ? bytes.length - body : Math.min(size, bytes.length - body)
    }
    offset = body + size + (size % 2)
  }
  if (format === null) throw new Error('WAVE file has no fmt chunk')
  if (dataStart < 0 || dataLength <= 0) throw new Error('WAVE file has no audio data chunk')
  const { codec, channels, bitsPerSample } = format
  if (!(channels > 0)) throw new Error('WAVE file declares no channels')
  if (!(format.sampleRate > 0)) throw new Error('WAVE file declares no sample rate')
  const bytesPerSample = Math.max(1, Math.floor(bitsPerSample / 8))
  const frameBytes = bytesPerSample * channels
  const frames = Math.floor(dataLength / frameBytes)
  if (frames === 0) throw new Error('WAVE data chunk holds no complete sample frame')
  const channelData = []
  for (let c = 0; c < channels; c++) channelData.push(new Float32Array(frames))

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let f = 0; f < frames; f++) {
    const base = dataStart + f * frameBytes
    for (let c = 0; c < channels; c++) {
      const at = base + c * bytesPerSample
      let value
      if (codec === 3 && bitsPerSample === 32) {
        value = view.getFloat32(at, true)
      } else if (codec === 3 && bitsPerSample === 64) {
        value = view.getFloat64(at, true)
      } else if (bitsPerSample === 8) {
        // 8-bit WAV is unsigned, centred on 128.
        value = (bytes[at] - 128) / 128
      } else if (bitsPerSample === 16) {
        value = view.getInt16(at, true) / 32768
      } else if (bitsPerSample === 24) {
        const raw = bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)
        value = (raw & 0x800000 ? raw - 0x1000000 : raw) / 8388608
      } else if (bitsPerSample === 32) {
        value = view.getInt32(at, true) / 2147483648
      } else {
        throw new Error('unsupported WAVE bit depth: ' + String(bitsPerSample))
      }
      channelData[c][f] = value
    }
  }
  return { sampleRate: format.sampleRate, channelData }
}

/**
 * Decode audio bytes, choosing the path by file name.
 *
 * @param {Uint8Array} bytes - raw file content.
 * @param {string} name - file name or path, used only for its extension.
 * @returns {Promise<{sampleRate:number, channelData:Float32Array[]}>}
 */
export async function decodeAudio(bytes, name) {
  const ext = extensionOf(name)
  if (!(bytes instanceof Uint8Array)) throw new Error('decodeAudio expects a Uint8Array of file bytes')
  if (bytes.length < 4) throw new Error('file is empty or truncated: ' + String(name))
  if (ext === '.ogg' || ext === '.oga') return decodeOgg(bytes)
  if (ext === '.wav') return decodeWav(bytes)
  throw new Error(
    ext === ''
      ? 'file has no extension, so its format is unknown — ' + UNSUPPORTED_HINT
      : 'cannot decode ' + ext + ' — ' + UNSUPPORTED_HINT,
  )
}
