# MyBRIR

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <img src="https://img.shields.io/badge/version-1.0.0-blue.svg" alt="Version 1.0.0">
  <img src="https://img.shields.io/badge/build-none-brightgreen.svg" alt="No build step">
  <img src="https://img.shields.io/badge/DSP-EffeTune%20WASM%200.23.0-purple.svg" alt="EffeTune WASM DSP">
  <img src="https://img.shields.io/badge/data-ASH%20Toolset-orange.svg" alt="ASH-Toolset data">
</p>

<p align="center"><strong>Measure it. Synthesize it. Blind-test it.</strong><br>
One dependency-free browser page that calibrates your headphones against speaker targets, synthesizes 4ch binaural BRIRs from real room/HRTF data, and runs loudness-matched MUSHRA listening tests — all with a real-time EffeTune DSP chain (upstream WASM engine, verified WebAudio mirror fallback).</p>

<p align="center">
  <img src="media/readme/graph.png" alt="Analyzer graph: compensated headphone response, EffeTune preset chain and 4ch BRIR paths against the Olive speaker target with ±2.5 dB bounds band, live playback FFT at the bottom" width="100%">
</p>
<p align="center"><em>Live at <a href="https://dsp.kamikami.eu">dsp.kamikami.eu</a> — the analyzer above: headphones + preset + BRIR in one graph, target bounds band shaded, playback FFT running.</em></p>

<p align="center"><strong>1.0.0 — first stable release.</strong> The ASH binaural synthesizer now runs on a Rust/WASM core (<code>native/ash-core</code>): BRIR generation is ~2× faster than the previous JavaScript worker engine at identical output (golden fixtures verify ≤ −89 dB rel. RMS vs upstream), with parallel DF calibration, sharded SOFA uploads, and spectrum/parametric/LUFS/analyzer kernels in WASM. Playback remains the upstream EffeTune SIMD engine.</p>

## Quick start

No build step, no bundler, no install:

```sh
python3 -m http.server 8123
# open http://127.0.0.1:8123/index.html
```

Press play — the template track auto-loads. First visit needs internet (Tailwind CDN + ASH datasets, cached in IndexedDB; a built-in catalog snapshot covers offline/catalog failures).

---

## Analyze & calibrate

Everything on one graph: compensated headphone response, EffeTune preset / Equalizer APO overlay, and 4ch true-stereo BRIR paths — played back live through the DSP chain.

- **Speaker targets** — Olive et al. (default), Olive trained/untrained, Floyd Toole, Harman, Toole Fig. 13(a), Raw flat, −1 dB/oct tilt — drawn dashed with a shaded **±2.5 dB bounds band**
- **Draw your EQ** right on the canvas (drag · right-click dot = filter type · wheel = Q · right-drag = pan), or let **Auto EQ** steer broad tonal balance into the bounds while preserving narrow detail
- **15-band PEQ workbench** + pipeline utilities (Volume, Tilt, Crossfeed, Stereo Blend, Balance), SUM Config for BRIR channel summing
- Four independent slots: compensated headphone FR · `.effetune_preset` · 4ch BRIR `.wav` · Equalizer APO `.txt`
- **Upstream EffeTune WASM worklet engine** (pinned `@effetune/dsp@0.23.0`) does realtime playback and MUSHRA renders; any failure falls back to the bit-verified WebAudio mirror — residual gates in `tests/` prove the two agree to ≈ −127 dB
- Export: EffeTune preset, APO `.txt`, synthesized 4ch IR WAV, graph PNG, CSV

## ASH binaural studio

Synthesize your own 4ch BRIR in the browser, following upstream ASH-Toolset's `generate_integrated_brir` pipeline step for step.

<p align="center">
  <img src="media/readme/ash-studio.png" alt="ASH binaural studio: acoustic space and listener selection" width="440">
</p>

- **199 acoustic spaces** + dummy heads / human HRTF listeners from the ASH catalog — or your own `.sofa` / custom room
- Per-speaker azimuth/elevation/gain, direct-sound gain, room target, driver-to-ear interaction, LF extension
- **Generate IR** loads the result straight into the analyzer; **Export IR** writes 4ch WAV (24-bit / 32-bit float, up to 192 kHz)
- Verified against upstream fixtures in `golden/` (≤1 PCM24 LSB across spaces, resolutions and export rates)

## MUSHRA studio

ITU-R BS.1534-style blind testing, rendered and loudness-matched (BS.1770) in-page:

<p align="center">
  <img src="media/readme/mushra-deck.png" alt="Blind MUSHRA deck: twelve shuffled stimuli A–L with 0–100 rating sliders" width="100%">
</p>

<p align="center">
  <img src="media/readme/mushra-results.png" alt="MUSHRA reveal: ranked results with LUFS match gains, calibration and anchor checks, one-click apply of the highest rated" width="100%">
</p>

- Three test modes: **EQ variations**, **Room/Listener variations**, and the full **EQ × Room/Listener** factorial
- Hidden reference + ITU anchor in every deck; stimuli are shuffled, loudness-matched, rating-only (0–100)
- **Reveal & Analyze** ranks your scores, sanity-checks anchor/reference, and applies the winner to the analyzer in one click; export results as JSON

## Live tab

Route any app through the same DSP chain in real time (macOS: point the source app at **BlackHole 2ch**, pick it as input here, choose your DAC as output):

<p align="center">
  <img src="media/readme/live-tab.png" alt="Live tab: input routing, output device selection, WASM engine readout with latency, details and power settings" width="100%">
</p>

- Input/output device selection (Chromium `setSinkId`), gain, safety limiter, live meters
- Engine readout shows the active engine + total latency; **IR latency** override (0–1024 samples) with live `setParam` patching — preset tweaks no longer rebuild the graph
- **Unplug/replug self-healing:** verified sink-rebind/resume ladder recovers output automatically, plus a manual **Reset audio output** button if the OS stream wedges anyway
- Power options: meter fps, power saver, keep-awake, idle auto-suspend

---

## Reference files (`test_suite/`)

| File | Purpose |
|---|---|
| `BRIR_AS-043 … Flat….wav` | Reference 4ch BRIR (AS-043, +3.0 dB, Flat) validating synthesis/playback |
| `RED Olive et al.effetune_preset` | Reference EffeTune preset (Volume −5 dB → IR Reverb → PEQs → Balance) |
| `Truthear Zero_ RED Target - Headphones.com IEM DF.txt` | Example compensated DF measurement (480 pts) |
| `20 - 看花.flac` | Default playback template track (auto-loaded) |

<details>
<summary><strong>Project layout &amp; deeper notes</strong></summary>

```
index.html          All markup + CSS (theme tokens, panels) + script load order
js/                 Classic scripts sharing one global scope (see AGENTS.md)
  01-targets-and-state.js        Speaker targets, ±2.5 dB bounds, app state
  03-brir-fft-and-parsers.js     4ch BRIR WAV parser, FFT, EffeTune prepareIr port
  04-calculation-engine.js       Smoothing + full analyzer chain, target RMSE
  06-peq-workbench.js            15-band PEQ & APO workbench
  07-graph-rendering.js          Canvas graph (curves, target, bounds band)
  09-main-corrections.js         Auto EQ / main-corrections solving
  12-audio-engine.js             Playback graph, media/live input buses, mirror DSP
  14-mushra-loudness-and-generation.js  MUSHRA generation + BS.1770 matching
  15-mushra-audition.js          MUSHRA deck/reveal
  16-ash-toolset.js / 16a-ash-catalog.js  ASH fetchers + built-in catalog snapshot
  17-ash-synthesis.js            ASH 4ch BRIR synthesis (upstream order) + WAV export
  22-ash-worker.js / 23-ash-worker-pool.js  Worker synthesis (bit-identical, pooled)
  24-live-routing.js             Live input, output sink recovery, details/power
  27-effetune-worklet.js         Upstream WASM engine bridge (vendor/@effetune/dsp/)
  18-ui-tabs.js / 19-theme.js    Tabs/popovers · Dark/light/auto theme
tests/              equivalence, worklet-equivalence and live-regression gates
golden/             Upstream ASH golden BRIRs + expectations (see golden/README.md)
```

ASH details worth knowing: datasets are fetched from the pinned upstream commit
`8e36665…` (ASH-Toolset v4.2.2) and cached in IndexedDB; most hosted SOFAs need a
CORS proxy (Advanced Settings) or a local `.sofa` upload, and generation fails
closed with an explicit message if data can't be fetched. Defaults follow
upstream (direct gain +3.0 dB, ±30° ITU stereo) with local preferences for export
rate (48 kHz), room target (Flat) and spatial resolution (High). One documented
deviation: parametric-EQ calibration uses a Levenberg–Marquardt fit where
upstream's scipy run stops under-converged (≤2.2 dB worst-band — see
`golden/README.md`).

Compatibility: WebAudio required; use headphones for meaningful playback/MUSHRA
results. Number fields show OS-locale decimal separators while stored values
always use `.` — normal browser behaviour.

</details>

## Credits & License

ASH-Toolset synthesis follows upstream by Shanon Pearce; SOFA/HRTF data via
[sofacoustics.org](https://sofacoustics.org) and the ASH catalog labs; DSP
semantics from EffeTune; speaker targets after Olive, Toole/Floyd and Harman.
UI/theming adapted from [palipeli/pubicStaticBlog](https://github.com/palipeli/pubicStaticBlog).
Link-preview image: `media/social-card.png`.

MyBRIR is free software under the **GNU Affero General Public License v3.0** —
see [`LICENSE`](LICENSE). Third-party components retain their own licenses.
