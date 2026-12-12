# ASH-Toolset golden fixtures

True-stereo 4ch BRIRs generated with upstream ASH-Toolset
(`generate_integrated_brir`, spatial_res 0, then true-stereo export scaling
`reduction_gain/max_amp`), pinned to upstream commit
`8e36665b24880e4abd73f6dd924f1d839a2aab0e` (metadata v4.2.2), 44.1 kHz,
24-bit PCM. Configs, crop lengths, `max_amp`, scale, peaks and file hashes
are in `expectations.json`.

The browser synthesis (`js/16-ash-toolset.js`, `js/17-ash-synthesis.js`) was
verified sample-exact against these (max abs diff ≤ 3e-8, i.e. float32 LSB)
for G1–G6 when the same HRIR dataset is used, and against
`G1u_AS043_freshSOFAbuild` (browser user-SOFA build of SADIE-KU-100,
max abs diff 1.6e-5) for the raw-SOFA workflow path.

Dataset provenance matters: the `repoNPY` fixtures use the precompiled
dataset shipped in the ASH-Toolset repo (older workflow build). A fresh
upstream GUI install rebuilds HRIR datasets from SOFA (no metadata JSON in
the repo), producing the `freshSOFAbuild` variant — measurably different
HRIRs. The browser builds from SOFA when a SOFA URL is fetchable (and for
user-uploaded SOFA), and falls back to the repo NPY otherwise
(sofacoustics.org sends no CORS headers, so most hosted SOFAs fall back
in-browser; that fallback is a documented deviation).

To regenerate or extend: clone ASH-Toolset at the pinned commit, run
`generate_integrated_brir` with a full `brir_meta_dict` (see
`ash_toolset/callbacks.py:get_brir_dict` defaults in
`constants.py:DEFAULTS`), extract elev 0 / az 30°+330° channels, scale by
`db2mag((10-direct_gain_db)*-0.5)/max_amp`, write 24-bit WAV at 44100 Hz.
Compare browser output via Playwright: set the config in the UI, run
`synthesizeAsh4chBrir()`, read `state.brirRawChannels`.
