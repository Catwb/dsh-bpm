# dsh-bpm

[简体中文](README.md) · **English**

A DeepSeek Harness plugin that measures audio tempo — built to give you the
**BPM and offset before you start drawing a chart.**

```
## Until Debut!.ogg
**175** · offset **103 ms** · 第一个音 93 ms
判定：同速 · 置信度 **高** · p85 5.1 ms · 5:23 / ogg

| BPM | relation | offset | first-sound delta | grid |
| 87.5   | main  | 442 | 337 | 6.17 |
| 116.66 | 4:3   | 443 | 164 | 6.80 |
| 131.25 | 3:2   | 214 | -121 | 2.96 |
| **175** | 2:1  | 106 | **-13** | **8.43** |
```

## Install

Plugins → Add plugin → pick this directory (or install `dsh-bpm` from npm).

## Usage

Hand an audio file to the agent and ask. Or call it directly:

```
bpm_analyze path="D:\Music\track.ogg"
```

Optional: `out` (report path), `chart` (`.adofai` or Phigros `.json`, cross-check
only), `windowSec`, `stepSec`, `maxSeconds`.

## What you get

- **BPM and offset**, ready to type into a chart
- Whether the tempo **changes, and where**, with segment boundaries
- Every **tempo layer** of the same pulse — each with its own separately measured
  offset and grid quality
- A **confidence level with reasons**: a poor reading says so instead of printing
  a confident number

BPM is not a statement about how fast the music is — it is the **grid knob**:
one tile = 60 / BPM seconds. Filling in 90, 135 or 180 describes the same pulse
with different tile spacing; each row in the table is one of those choices.

## Limits

- `.ogg` / `.wav` only. Convert mp3 to **wav** (lossless), not ogg (lossy again)
- A tempo change shorter than 15 seconds is dropped; gradual changes are not handled
- Octave folding hides a real 2:1 change (88 → 176 both read 88)

How to read the report: [`docs/DETAIL.md`](docs/DETAIL.md). Design decisions and
measured data: [`DESIGN.md`](DESIGN.md).

Want to see the real thing? [**Example report**](docs/example-report.html) —
open it in a browser, single file, no network.

## Licence

MIT.
