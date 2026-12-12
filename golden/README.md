# ASH-Toolset golden fixtures

True-stereo 4ch BRIRs generated with upstream ASH-Toolset
(`generate_integrated_brir`, then true-stereo export scaling
`reduction_gain/max_amp`), pinned to upstream commit
`8e36665b24880e4abd73f6dd924f1d839a2aab0e` (metadata v4.2.2), 24-bit PCM.
Configs, crop lengths, `max_amp`, scale, peaks and file hashes
(whole-file SHA-256) are in `expectations.json`.

- G1–G5, G7–G12: spatial_res 0/1/2 as noted, repoNPY SADIE-KU-100
  (library mode). G7 (Medium) and G8 (High) are byte-identical for this
  config: DF process grids coincide and the Res-1 post grid already
  contains the global peak.
- G6: AS-006 Simple-mode config. **Corrected 2026-12-13**: the original
  G6 file did not match its documented config (browser and a fresh
  upstream regeneration agree with each other exactly, and differ from
  the old G6); the file and expectations entry were regenerated.
- G10 (Parametric EQ calibration): browser fit differs from upstream —
  scipy L-BFGS-B stops at its 15000-evaluation cap (residual cost ≈550)
  while the browser Levenberg–Marquardt fit reaches ≈340 on the identical
  target curve. Final BRIRs differ by ≤2.2 dB in the worst ⅙-octave band
  (rel. RMS −18 dB). This is the one known parametric-mode deviation;
  matching upstream would require porting scipy's L-BFGS-B iterate-for-
  iterate, including its under-converged stopping point.

Re-verified 2026-12-13 in headless Chromium (Playwright) against these
fixtures: G1–G5, G6 (regenerated), G7, G8, G9 (48 kHz export), G11
(speaker az/el/gain), G12 (5-sector space) all match to ≤1 PCM24 LSB
(max abs diff 1.19e-7, rel. RMS −89…−112 dB). G1u (browser SOFA build of
SADIE-KU-100, 48 kHz source resampled) matches to max abs diff 1.6e-5
(rel. RMS −93 dB) — audibly identical, not bit-exact; residual is in the
48→44.1 kHz HRIR resampling path.

Dataset provenance matters: the `repoNPY` fixtures use the precompiled
dataset shipped in the ASH-Toolset repo (older workflow build). A fresh
upstream GUI install rebuilds HRIR datasets from SOFA (no metadata JSON in
the repo), producing the `freshSOFAbuild` variant — measurably different
HRIRs (G1 vs G1u direct-sound correlation ≈0.18 ipsilateral). The browser
targets the fresh-GUI semantics: it builds from SOFA when fetchable
(directly or via a user-configured CORS proxy — sofacoustics.org sends no
CORS headers) and falls back to the repo NPY only as a labelled deviation,
except for the 7 `gdrive_url_high` listeners where upstream also always
uses the precompiled NPY.

To regenerate or extend: clone ASH-Toolset at the pinned commit, run
`generate_integrated_brir` with a full `brir_meta_dict` (see
`ash_toolset/callbacks.py:get_brir_dict` defaults in
`constants.py:DEFAULTS`) and the desired `spatial_res`, extract the
speaker elev/az channels, scale by
`db2mag((10-direct_gain_db)*-0.5)/max_amp` (times per-speaker gains),
resample with `hf.resample_signal` if export_fs ≠ 44100, write 24-bit WAV.
Compare browser output via Playwright: set the config in the UI, run
`synthesizeAsh4chBrir()`, read `state.brirRawChannels`.
