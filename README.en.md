# dsh-bpm

[简体中文](README.md) · **English**

A DeepSeek Harness plugin that measures the tempo of an audio file and writes a
standalone HTML report — built for one job: **getting an accurate BPM and offset
before you start drawing a chart.**

A single BPM number is not very useful on its own. The hard question is *did this
track change tempo, and where* — so the answer is a tempo curve and a segmented
reading, plus the two values a chart file actually holds: BPM and the
first-beat offset.

## What it does

- Decodes `.ogg` / `.oga` / `.wav` (wav is parsed by hand — RIFF, PCM 8/16/24/32-bit and float)
- Computes a spectral-flux onset envelope, autocorrelation with parabolic peak refinement, a sliding-window tempo curve, and segment classification
- Decides whether the tempo is `constant`, a harmonic (`3:2` / `2:1`) variant of one tempo, or genuinely `changes`, with the segments and their boundaries
- Reports a **confidence level with reasons** — a low-confidence reading says so instead of printing a confident number
- Renders a self-contained HTML report: step curve, waveform, segment table, phase diagnostics
- Optionally cross-checks an ADOFAI chart **after the fact**; the chart never enters the measurement

## Install

As a Harness bundle:

```
Plugins → Add plugin → install this directory (or the published package)
```

## Usage

Hand it an audio file and let the agent call `bpm_analyze`:

| parameter | required | meaning |
|---|---|---|
| `path` | yes | audio file, absolute or relative to the session working directory |
| `out` | no | HTML report path; defaults to `<track name>-bpm.html` in the working directory |
| `chart` | no | `.adofai` chart, **only** to cross-check the measured phase |
| `windowSec` | no | sliding window length, default 12 |
| `stepSec` | no | sliding window step, default 2 |
| `tolerance` | no | relative tolerance for "same tempo", default 0.035 |
| `maxSeconds` | no | analysis ceiling, default 1200; longer files are truncated and say so |
| `phase` | no | measure phase and hit quality, default on |

## Reading the report

The top block is the deliverable: a BPM, an offset, and the position of the first
audible sound. Below it, a **layer table** lists every tempo grid that fits the
same pulse:

```
| BPM | 关系 | offset | 首个音偏差 | 对齐 |
```

Each row has its own offset — grids of different spacing do not share a start
point, so an offset from one row must never be paired with another row's BPM.
The bold row is the recommendation, chosen because its beats land on the music
most precisely.

Two numbers need care:

- **`对齐` (grid alignment)** — how much more energy sits on this grid's beats than
  everywhere else. It only proves periodicity, never that the *right* pulse was
  locked.
- **`p85`** — the 85th percentile of beat-to-onset deviation. Read it together
  with hit rate: lowering the onset threshold raises hits and widens p85 at the
  same time, which looks like an improvement and is not.

## Limitations, stated plainly

- **`.ogg` / `.wav` only.** `.mp3` is refused with an explanation: the available
  decoders carry copyleft into the distributed bundle, and a hand-written Layer
  III decoder fails in the worst way — sounding correct while the spectrum skews.
  Convert to **wav** (lossless) instead of ogg (a second lossy pass).
- A tempo change shorter than 15 seconds is dropped. Missing a change is
  preferred over inventing one.
- Gradual tempo changes (accelerando / ritardando) are not handled.
- Octave folding hides a true 2:1 change: 88 → 176 both fold to 88.
- Low-frequency phase accuracy is limited by the FFT window (~23 ms), roughly six
  times worse than the full band.

## Development

```
npm run smoke -- <audio> [--chart level.adofai] [--out report.html] [--text]
npm run batch -- <directory> [--json out.json]
npm run check-schema
```

- `smoke` runs the same entry point the tool uses, renders the report, and checks
  that the tool result survives a lossless JSON round trip (a `-0` in one field
  used to make every call fail).
- `batch` walks a chart library, ranks what needs review instead of listing
  everything, and cross-checks any `level.adofai` it finds next to the audio.
- `check-schema` registers the tool against a fake context and rejects strings a
  strict provider would refuse — a bare double quote in a description fails the
  whole turn on some providers and passes silently on others.

`DESIGN.md` records what was measured, what was rejected, and why. It is a
working document, not marketing.

## Releasing

The **first** release has to be published by hand: npm creates a package on its
first publish, and trusted publishing can only be configured for a package that
already exists. After that, every release goes through CI with no credentials.

**1. First release, from a local checkout**

```bash
npm whoami                       # confirm you are logged in as the owner
npm login                        # if not
npm publish                      # creates the package; no --provenance here
```

> **Watch the registry.** This machine's npm is configured with
> `registry=https://registry.npmmirror.com`, a read-only mirror that rejects
> publishes. `publishConfig` in `package.json` pins publishing to
> `registry.npmjs.org`, so a plain `npm publish` goes to the right place — check
> with `npm publish --dry-run` (it prints `Publishing to …`) if unsure.

**2. After the package exists**, on npmjs.com → `dsh-bpm` → Settings → Trusted
Publisher, add:

- Repository: `Catwb/dsh-bpm`
- Workflow filename: `publish.yml`

**3. Every release after that**

```bash
npm version patch        # or minor / major, see the version rules below
git push --follow-tags   # the v* tag triggers .github/workflows/publish.yml
```

The workflow publishes with `--provenance` through OIDC. No token is stored in
the repository.

**Version rules** (from the project ledger): migration of stored data → minor or
major; tool parameters or config keys added/renamed/removed → minor; any
user-visible behaviour change → minor; bug fix, wording, styling → patch;
1.0.0 only once the tool parameters and report format are frozen.

## Before the first release

- **Package name**: `dsh-bpm`, unscoped. Checked free on the npm registry on
  2026-12-08 (`https://registry.npmjs.org/dsh-bpm` returned 404).
- **`private` must stay removed** — it is gone from `package.json`; putting it
  back makes `npm publish` refuse with an error.
- **Licence**: MIT (see `LICENSE`). The bundled ogg decoder is also MIT.
- **`files`** already excludes development scripts; re-check the packed file list
  with `npm pack --dry-run` before the first release.
- **Renaming an installed package requires a reinstall**: the profile records the
  dependency by package name, so changing `name` means removing and installing
  the bundle again, then restarting.

## Licence

MIT. See [LICENSE](LICENSE).
