# dsh-bpm

[简体中文](README.md) · **English**

An audio tempo and beat analysis plugin for DeepSeek Harness. It measures an audio track's **BPM**, **first-beat offset**, and **tempo structure** before you start charting, and generates a self-contained HTML report for offline inspection.

---

## Key Features

- **Chart-Ready Parameters**: Outputs the recommended BPM, first-beat `offset`, and first significant onset position directly for chart initialization.
- **Tempo-Change Detection & Segmentation**: Analyzes a sliding-window tempo curve to classify a track as constant tempo, harmonic feel variant, or genuine tempo change, along with segment ranges and boundary timestamps.
- **Multi-Layer Tempo Table**: Presents common harmonic grid layers of the same underlying pulse (`main`, `4:3`, `3:2`, `2:1`), each with its own independently measured `offset`, first-onset deviation, autocorrelation strength, grid alignment ratio, and hit deviation (`p85`).
- **Explainable Confidence Rating**: Combines main-tempo coverage, grid alignment ratio, and timing accuracy (`p85`) into a `high` / `medium` / `low` confidence assessment with explicit reasons — flagging uncertain signals instead of emitting false precision.
- **Standalone Offline HTML Report**: Writes a single self-contained HTML file with embedded JSON data and interactive SVG charts (stepped tempo curve synced with audio waveform, window zoom/pan, raw sliding-window overlay, and ×2 toggle) requiring no network access.
- **Optional Post-Hoc Chart Verification**: Accepts an existing `.adofai` chart to cross-check BPM relation and phase difference after analysis. Chart values never enter tempo or phase computation.
- **High-BPM Engine** (`bpm_analyze_highbpm`): for tracks around 600–4500 BPM, where a beat is shorter than the regular engine's analysis frame and autocorrelation cannot separate it. Uses a 0.73 ms envelope hop and modulation-spectrum estimation; a 148-second track takes about 4 seconds. It returns a **candidate layer table** rather than one answer and writes its own standalone HTML report (steady sections, candidate layers, and a coarse BPM range for a changing lead-in) — see "High-BPM tracks" below.

---

## Output Example

Calling `bpm_analyze` returns a structured summary and writes an interactive HTML report:

```markdown
## Assertive _ Kasane Teto - Until Debut! (feat_ Kasane Teto).ogg
**175** · offset **103 ms** · 第一个音 93 ms
判定：同速（有拍感变体） · 置信度 **高** · p85 5.1 ms · 5:23 / ogg

| BPM | 关系 | offset | 首个音偏差 | 对齐 |
|---|---|---|---|---|
| 87.5 | 主读数 | 442 | 337 | 6.17 |
| 116.66 | 4:3 | 443 | 164 | 6.80 |
| 131.25 | 3:2 | 214 | -121 | 2.96 |
| **175** | 2:1 | 106 | -13 | 8.43 |

每行的 offset 只配该行的 BPM；粗体是推荐层（拍点对齐最好）。
```

> To inspect a complete offline report, see [**`docs/index.html`**](docs/index.html) (single self-contained file; download and open locally in any browser).

---

## Requirements & Installation

- **Requirements**: Node.js `>= 20`, DeepSeek Harness
- **Installation**:
  1. **Via npm**: In DeepSeek Harness, open `Plugins → Add plugin` and install `dsh-bpm`.
  2. **From a local directory**: Clone or download this repository, then select the project root directory in `Plugins → Add plugin`.

---

## Usage

### 1. Natural-Language Invocation

Provide an audio file path or reference a workspace audio file in chat and ask the agent to analyze its tempo (e.g., *"Analyze the BPM and tempo changes of this track"*). The agent will invoke `bpm_analyze` automatically.

### 2. Direct Tool Call

```text
bpm_analyze path="D:\Music\track.ogg"
```

### 3. Parameters

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `path` | `string` | Yes | — | Audio file path (absolute or relative to the session working directory). Supports `.ogg` / `.oga` / `.wav` only. |
| `out` | `string` | No | `<track>-bpm.html` | Output path for the standalone HTML report, written to the session working directory by default. |
| `chart` | `string` | No | — | Optional chart path (ADOFAI `.adofai` or Phigros `.json`, detected by content) used strictly for post-hoc phase verification; never enters measurement. |
| `windowSec` | `number` | No | `12` | Sliding-window length for the tempo curve, in seconds. |
| `stepSec` | `number` | No | `2` | Sliding-window step size, in seconds. Smaller steps locate tempo boundaries more finely at higher compute cost. |
| `tolerance` | `number` | No | `0.035` | Relative tolerance threshold used to classify segments as the same tempo. |
| `maxSeconds` | `number` | No | `1200` | Maximum analysis duration in seconds; longer tracks are truncated and explicitly noted in the report. |
| `phase` | `boolean` | No | `true` | Whether to run phase estimation, grid alignment, and hit-quality evaluation. |

---

## Core Concept: BPM as a Timing Grid

In charting, BPM is a **grid-spacing parameter** (`tile duration = 60 / BPM` seconds) rather than a single absolute claim about perceived speed. The same audio pulse can be charted on a 90, 135, or 180 BPM grid without changing the audio itself — only the tile granularity and rhythmic grouping change.

Each row in the tempo-layer table represents one valid harmonic grid for the same pulse. **Every row's `offset` is measured independently for that specific grid**; switching BPM requires using the corresponding `offset` from that row.

---

## High-BPM tracks (roughly above 600 BPM)

The regular engine's envelope hop is 5.8 ms, while one beat at 2024 BPM lasts 29.6 ms — the frame cannot hold a beat and autocorrelation cannot separate it. Use `bpm_analyze_highbpm`: hop drops to 0.73 ms and tempo comes from the modulation spectrum.

It returns a **candidate layer table**, not a single answer:

```markdown
**BPM 2021.14　offset 13.4 ms**

| Relation | BPM | offset | Phase concentration |
|---|---|---|---|
| ×1 (main reading) | 2021.14 | 13.4 ms | 0.045 |
| ×1/2 | 1010.52 | 30.6 ms | 0.015 |
| ×3/4 | 1509.07 | 1.3 ms | 0.012 |
```

The reason: audio measures a **pulse frequency**, while a chart holds the **BPM its author chose**, and the two can differ by an integer factor. A chart written at 2021 whose drums are arranged in triplets reads as 3031. Both readings exist; neither is "more correct" — not until you check the chart.

Across four test tracks (2021–2024) the correct layer was measured to **0.000%–0.022%**, but the top candidate was sometimes the ×2 layer (2023 ranked 5th, 2024 3rd). That is layer ambiguity, not loss of precision.

**Steady sections, and a changing lead-in.** The engine reports continuous steady sections, each with its own offset and candidate layers. When a track starts with a changing tempo (2021/2022 rise from 200 BPM to the target speed), a same-pulse-family fallback finds the steady body that follows and notes that the region outside it — especially the lead-in — is not confirmed steady. The accelerating lead-in cannot be resolved step by step; the HTML report shows it as a **coarse BPM range** (about 200 → 2022 for 2022), not as per-step tempo.

---

## Known Limitations

- **Supported Formats**: Decodes `.ogg`, `.oga`, `.wav`, and `.mp3`. The mp3 path is lossy at the source, so transient detail is already reduced: measured on the same track, BPM and offset matched the lossless copy exactly while the hit-deviation p85 rose slightly (Cheerio!: 21.7 ms lossless, 22.1 ms mp3). Prefer `.wav` when you have it.
- **Minimum Segment Duration**: Only tempo segments lasting `≥ 15 seconds` and spanning `≥ 4 analysis windows` are retained; shorter fluctuations are filtered out to prevent false positives.
- **Gradual Tempo Changes**: *Accelerando* / *ritardando* are reported as a continuous drift with a start tempo, end tempo, and rate of change, but **no single usable BPM** — such a track has none. Detection relies on how well the curve fits a straight line (R²); step changes fit poorly and are not misreported as drifts.
- **Fast Drift**: The default 12-second window is coarse for drifts of roughly +1 BPM per second, so it is re-measured at 6 seconds when a sustained drift is detected, then robustly fitted (Theil-Sen) on the middle section and extrapolated to both ends. Known case `BPM = BPM + 1` (100 → 300) resolves to **100.5 → 297.2**, with a rate error of 0.1%. Extrapolated values still depend on which pulse layer is chosen; the absolute scale needs human calibration.
- **Very Fast Tempi (regular engine only)**: `bpm_analyze` cannot measure densities above roughly 400 BPM reliably. At `BPM 2024` one beat lasts 29.6 ms — the same order as the STFT frame (23.2 ms), so a frame barely contains one beat. Raising the search ceiling does not help: candidates stall near 252.8 / 126.5 BPM and every layer's alignment ratio sits at 1.1–1.8, against 5–9 for ordinary tracks.

  **This is not the plugin's ceiling.** Above 600 BPM use `bpm_analyze_highbpm` instead: it drops the envelope hop to 0.73 ms and estimates tempo from the modulation spectrum, which is what resolves pulses at that density. When unsure which to use, run `bpm_probe` first.
- **Fast Drift**: The default 12-second window is too coarse for drifts of roughly +1 BPM per second, which it averages away. Known case: `Trina Lydia - BPM = BPM + 1` (100 → 300 BPM) is still not reconstructed reliably; lower `windowSec` to inspect the detail.
- **Octave Folding**: Main-tempo classification applies octave folding, so a genuine `2:1` tempo change (e.g., 88 BPM → 176 BPM) collapses to the same folded reading. Scattered octave jumps between adjacent windows are now reconciled, but a *whole stretch* locked onto the wrong octave layer can still survive.

---

## Documentation

- [`docs/DETAIL.md`](docs/DETAIL.md) — Detailed guide to reading report metrics, selecting tempo layers, and understanding verdicts (Chinese)
- [`DESIGN.md`](DESIGN.md) — Architecture decisions, algorithm trade-offs, and empirical benchmark data (Chinese)
- [`docs/index.html`](docs/index.html) — Standalone offline HTML report example

---

## License

Released under the [MIT License](LICENSE).
