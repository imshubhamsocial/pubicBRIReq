# MyBRIR

**B&K 5128 / 4ch BRIR / EffeTune DSP Analyzer** — link previews use
`media/social-card.png` (Open Graph / Twitter card meta in `index.html`).

A dependency-free browser app (no build step) that combines three things on one
page:

1. **Analyzer/playback** — compensated IEM frequency response + EffeTune
   preset / Equalizer APO overlay + 4-channel true-stereo BRIR, shown on one
   graph and played back through a WebAudio DSP chain that follows EffeTune
   kernel semantics.
2. **ASH binaural studio** — synthesizes 4ch BRIRs in the browser following
   the upstream ASH-Toolset `generate_integrated_brir` pipeline (room model,
   listener HRTF set, room target, LF extension), using data fetched from
   `ShanonPearce/ASH-Toolset` on GitHub.
3. **MUSHRA studio** — ITU-R BS.1534-style blind test: shuffled preset
   variations (plus hidden reference and anchor), BS.1770 loudness-matched,
   rated 0–100 per stimulus.

The UI design (dark/light/auto theming, wallpapers, VT323 tab font) is adapted
from [palipeli/pubicStaticBlog](https://github.com/palipeli/pubicStaticBlog).

## Quick start

No build or install step. Serve the folder over HTTP (opening via `file://`
will not work for the auto-loaded template track) and open it in a modern
browser with WebAudio:

```sh
python3 -m http.server 8123
# then visit http://127.0.0.1:8123/index.html
```

Notes:

- Tailwind is loaded from a CDN (`cdn.tailwindcss.com`), and ASH catalog/data
  (SOFA HRIRs, room/EQ FIR datasets) is fetched at runtime from the pinned
  upstream commit `8e36665…` on `raw.githubusercontent.com/ShanonPearce/ASH-Toolset/`,
  so first use needs internet access (datasets are then cached in
  IndexedDB). If catalog sync fails, a built-in snapshot
  (`js/16a-ash-catalog.js`, ASH-Toolset v4.2.2: 199 spaces, 56 dummy heads,
  1115 human listeners) is used instead.
- On load, `test_suite/20 - 看花.flac` is fetched and added as the default
  playback track — press play without uploading anything. Use **Upload
  Tracks** to add your own files.

## Features

### Analyze tab

- Graph of final L/R response with overlays: net DSP+BRIR, pre-APO chain,
  compensated IEM base, individual 4ch BRIR paths, selected speaker target,
  and a live playback FFT. Zoom/pan/EQ-draw on the canvas; Y-span presets and
  smoothing/calibration live in the **Display** popover.
- Speaker targets (default: **Olive et al. — All Listeners (11)**): Olive
  trained/untrained, **Raw — No Tilt (flat)**, simple −1 dB/oct tilt, Floyd
  Toole, Harman, and Toole Fig. 13(a). The selected target is drawn dashed
  with a shaded **±2.5 dB bounds** band (toggle: “±2.5 dB Bounds” button).
- Four input slots: (1) compensated IEM FR file, (2) `.effetune_preset`,
  (3) 4ch BRIR `.wav`, (4) Equalizer APO `.txt` overlay — each removable
  independently.
- 15-band PEQ workbench (EffeTune sections + APO overlay tabs), pipeline
  utilities (Volume, Tilt, Crossfeed, Stereo Blend, Balance) in the
  **Effetune** popover, **SUM Config** (BRIR channel-sum mode) popover, and
  Auto EQ (“streamline main corrections to bounds”) that steers broad tonal
  balance to the selected target while preserving narrow/high-frequency detail.
- Export from the tab bar: EffeTune preset, APO `.txt`, synthesized **Export
  IR** (4ch WAV), graph PNG, and CSV.

### Binaural studio (sidebar on the Analyze tab)

- Acoustic space dropdown labelled ID-first (e.g. `AS-043 — Listening Room,
  3W (RT60 ~0.38s)`), listener type/dataset/subject from the ASH catalog or a
  user-supplied `.sofa`, room target (Flat by default — local preference;
  upstream defaults to ASH Target;
  Flat/Harman/HATS/Toole/rtings variants plus local B&K 1974 and −1 dB/oct
  tilt and user `.npy` FIRs), driver-to-ear interaction, loudness
  compensation, LF-extension response (incl. user `.npy`), and per-speaker
  FL/FR azimuth/elevation/gain export configuration. Defaults follow
  upstream ASH-Toolset (`direct_gain` +3.0 dB, default
  listener MMHR B&K 4128C, first space AS-001, 24-bit export), except the
  export sample rate defaults to 48 kHz, the room target to Flat, and the
  spatial resolution to High (local preferences): generation
  runs natively at 44.1 kHz and the Sample Rate select is the export rate
  (final resample only). Spaces with `f_crossover = 0` (including Car
  Interior AS-202 and Anechoic AS-148) disable LF-extension integration in
  Auto mode, matching upstream. All ASH datasets are fetched from the
  pinned upstream commit `8e36665…` (v4.2.2) and cached in IndexedDB.
  Synthesis is verified sample-exact (≤1 PCM24 LSB) against upstream
  fixtures in `golden/` across spatial resolutions, spaces, speaker
  configs and export rates (see `golden/README.md`); the canonical target
  is fresh-GUI semantics (SOFA-built HRIRs, with the precompiled repo
  dataset only for upstream's `gdrive_url_high` listeners or as a labelled
  fallback). Because sofacoustics.org sends no CORS headers, most hosted
  SOFAs need a CORS proxy (Advanced Settings → SOFA CORS Proxy, template
  with `{url}`) or a local `.sofa` upload; generation fails closed with an
  explicit message when a required dataset cannot be fetched. Known
  deviation: Parametric EQ calibration uses a Levenberg–Marquardt fit
  (upstream's scipy L-BFGS-B stops under-converged at its evaluation cap;
  results differ by ≤2.2 dB worst-band — see `golden/README.md`).
- **Generate IR** synthesizes and loads the 4ch BRIR; **Sync ASH Catalog**
  refreshes the space/listener catalog from GitHub; **Export IR** writes the
  4ch WAV.
- **Advanced Settings** panel (below the graph): the exact ASH-Toolset
  configuration — spatial resolution (Low/Medium/High), FIR lengths,
  symmetry/polarity, diffuse-field calibration (incl. CTF retain modes for
  SOFA-built listeners and the Parametric EQ mode), suppression,
  calibration method/factor/smoothing/cutoffs, tail crop, max output
  length, zero-phase options, CORS proxy, and user `.npy` uploads.

### MUSHRA tab

- **Generate & Shuffle Variations** renders the preset variants, hidden
  reference, and anchor, loudness-matches them (ITU-R BS.1770), and presents
  blind stimuli A–L. Each stimulus is **rating-only**: listen, then set its
  0–100 score slider.
- **Reveal & Analyze** ranks stimuli by score, flags the highest rated (one
  click applies it to the main analyzer), and checks anchor/reference sanity.

### Appearance

- Single theme button cycles **Auto → Light → Dark**; choice persists in the
  `theme_preference` cookie (365 days), Auto follows the OS colour scheme
  live. Wallpapers: `media/bg-dark.webp` / `media/bg-light.webp`.

## Reference files (`test_suite/`)

| File | Purpose |
|---|---|
| `BRIR_AS-043 3.0dB 6FAF36FC-… Flat HpC-OE LC-None LFR-I-105Hz.wav` | Reference 4ch BRIR (AS-043 space, +3.0 dB direct gain, Flat room target, OE driver-ear, no loudness comp, LFR-I @105 Hz) used to validate synthesis/playback chains. |
| `RED Olive et al.effetune_preset` | Reference EffeTune preset (Volume −5 dB → IR Reverb → Main/Channel PEQs → Stereo Balance +0.08). |
| `Truthear Zero_ RED Target - Headphones.com IEM DF.txt` | Example compensated-IEM DF measurement (480 points) for slot 1. |
| `20 - 看花.flac` | Default playback template track (auto-loaded on startup). |

## Project layout

```
index.html          All markup + CSS (theme tokens, panels) + script load order
js/                 Classic scripts sharing one global scope (see AGENTS.md)
  01-targets-and-state.js        Speaker targets, TARGET_BOUNDS_DB, app state
  02-dsp-utilities.js            Toasts, RBJ biquad/DSP helpers
  03-brir-fft-and-parsers.js     4ch BRIR WAV parser, FFT, EffeTune prepareIr port, BRIR spectra/telemetry compute
  04-calculation-engine.js       Smoothing + full analyzer chain, target RMSE
  05-pipeline-rendering.js       Slot UI sync, pipeline/utility rendering
  06-peq-workbench.js            15-band PEQ & APO workbench
  07-graph-rendering.js          Canvas graph (curves, target, ±2.5 dB bounds band)
  08-ui-wiring.js                File inputs, drag-and-drop, paste modal, clear-all
  09-main-corrections.js         Auto EQ / main-corrections solving
  10-graph-interaction.js        Zoom/pan/hover HUD, legend toggles, smoothing controls
  11-export-handlers.js          Preset / APO / PNG / CSV exporters
  12-audio-engine.js             WebAudio playback: EffeTune chain + BRIR convolver
  13-audio-controls.js           Transport, track list (incl. template auto-load)
  14-mushra-loudness-and-generation.js  MUSHRA stimulus generation + BS.1770 matching
  15-mushra-audition.js          MUSHRA rating deck/reveal; target-select + bounds handlers
  16-ash-toolset.js              ASH catalog fetch, SOFA parser, EQ/LF dataset fetchers
  16a-ash-catalog.js             Built-in ASH catalog snapshot (generated; see header)
  17-ash-synthesis.js            ASH 4ch BRIR synthesis (upstream order) + WAV export
  22-ash-worker.js               ASH synthesis worker (imports the page kernels; not a page script)
  23-ash-worker-pool.js          ASH worker pool/session; main-thread fallback is the original path
  18-ui-tabs.js                  Tab panels, popovers, node relocations (presentation only)
  19-theme.js                    Dark/light/auto theme (cookie, system listener)
fonts/vt323.woff2                Tab font
media/bg-dark.webp, bg-light.webp  Theme wallpapers
golden/                          Upstream ASH-Toolset golden BRIRs + expectations.json
test_suite/                      Reference fixtures (above)
```

## Compatibility notes

- Requires WebAudio; use headphones for meaningful playback/MUSHRA results.
- Number fields display decimal separators according to OS/browser locale
  (e.g. `0,5` in some locales) while stored values always use `.` — this is
  normal browser behaviour.

## License

MyBRIR is free software: you can redistribute it and/or modify it under the
terms of the GNU Affero General Public License as published by the Free
Software Foundation, version 3 of the License (AGPL-3.0). See
[`LICENSE`](LICENSE) for the full text. Third-party components and datasets
credited in the page footer retain their own licenses.
