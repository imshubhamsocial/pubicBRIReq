#!/usr/bin/env python3
"""Mirror-vs-vendor analysis for the captured EffeTune goldens.

Re-renders every golden case through the js/audio-engine.js WebAudio mirror branch
(buildDspBranch) in headless Chromium, then in numpy finds the best
alignment lag and the null residual against tests/effetune-golden.json.
Tells us which mirror formulas are exactly the upstream spec (and therefore
what the Rust core must implement).

Self-contained: spawns its own static server on 8147.
"""
import base64, json, os, subprocess, sys, time
import numpy as np
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8147
URL = f"http://127.0.0.1:{PORT}/index.html"
GOLDEN = os.path.join(ROOT, "tests", "effetune-golden.json")
BRIR_GLOB_DIR = os.path.join(ROOT, "test_suite")

# Golden case id -> mirror preset stage(s) (app preset pipeline format).
CASES = {
    "vol_m60": [{"name": "Volume", "parameters": {"vl": -60}}],
    "vol_m12": [{"name": "Volume", "parameters": {"vl": -12}}],
    "vol_0": [{"name": "Volume", "parameters": {"vl": 0}}],
    "vol_p6": [{"name": "Volume", "parameters": {"vl": 6}}],
    "vol_p24": [{"name": "Volume", "parameters": {"vl": 24}}],
    "vol_left_m6": [{"name": "Volume", "channel": "L", "parameters": {"vl": -6}}],
    "vol_right_p6": [{"name": "Volume", "channel": "R", "parameters": {"vl": 6}}],
    "bal_m1": [{"name": "Stereo Balance", "parameters": {"bl": -1}}],
    "bal_m05": [{"name": "Stereo Balance", "parameters": {"bl": -0.5}}],
    "bal_p03": [{"name": "Stereo Balance", "parameters": {"bl": 0.3}}],
    "bal_p1": [{"name": "Stereo Balance", "parameters": {"bl": 1}}],
    "blend_m100": [{"name": "Stereo Blend", "parameters": {"stereo": -1}}],
    "blend_0": [{"name": "Stereo Blend", "parameters": {"stereo": 0}}],
    "blend_50": [{"name": "Stereo Blend", "parameters": {"stereo": 0.5}}],
    "blend_100": [{"name": "Stereo Blend", "parameters": {"stereo": 1}}],
    "blend_150": [{"name": "Stereo Blend", "parameters": {"stereo": 1.5}}],
    "blend_200": [{"name": "Stereo Blend", "parameters": {"stereo": 2}}],
    "tilt_s0_f1k": [{"name": "Tilt EQ", "parameters": {"f0": 1000, "sl": 0}}],
    "tilt_s6_f1k": [{"name": "Tilt EQ", "parameters": {"f0": 1000, "sl": 6}}],
    "tilt_m6_f1k": [{"name": "Tilt EQ", "parameters": {"f0": 1000, "sl": -6}}],
    "tilt_s12_f1k": [{"name": "Tilt EQ", "parameters": {"f0": 1000, "sl": 12}}],
    "tilt_s6_f100": [{"name": "Tilt EQ", "parameters": {"f0": 100, "sl": 6}}],
    "tilt_s6_f10k": [{"name": "Tilt EQ", "parameters": {"f0": 10000, "sl": 6}}],
    "xf_default": [{"name": "Crossfeed Filter", "parameters": {"lv": -7.8, "dl": 0.3, "lf": 634}}],
    "xf_lv0": [{"name": "Crossfeed Filter", "parameters": {"lv": 0, "dl": 0.3, "lf": 634}}],
    "xf_lvm60": [{"name": "Crossfeed Filter", "parameters": {"lv": -60, "dl": 0.3, "lf": 634}}],
    "xf_dl0": [{"name": "Crossfeed Filter", "parameters": {"lv": -7.8, "dl": 0, "lf": 634}}],
    "xf_dl1": [{"name": "Crossfeed Filter", "parameters": {"lv": -7.8, "dl": 1, "lf": 634}}],
    "xf_lf100": [{"name": "Crossfeed Filter", "parameters": {"lv": -7.8, "dl": 0.3, "lf": 100}}],
    "xf_lf20000": [{"name": "Crossfeed Filter", "parameters": {"lv": -7.8, "dl": 0.3, "lf": 20000}}],
    "ir_lt0": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 0, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 0}}],
    "ir_lt128": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 128, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 0}}],
    "ir_lt256": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 256, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 0}}],
    "ir_lt512": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 512, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 0}}],
    "ir_lt1024": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 1024, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 0}}],
    "ir_wetm15_dry0": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 1024, "cr": "full", "dw": -15, "de": True, "dl": 0, "pd": 0}}],
    "ir_wetm96": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 1024, "cr": "full", "dw": -96, "de": False, "dl": 0, "pd": 0}}],
    "ir_pd10": [{"name": "IR Reverb", "parameters": {"cm": "automatic", "lt": 1024, "cr": "full", "dw": 0, "de": False, "dl": 0, "pd": 10}}],
}

MIRROR_JS = r"""
async (cases) => {
  const fs = 48000, IMPULSE_AT = 2048, LEN = 40000;
  const b64 = (f32) => {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let bin = "";
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(bin);
  };
  const brirBuffers = await prepareBrirConvolverBuffers(fs, null);
  const out = {};
  for (const [id, stages] of Object.entries(cases)) {
    const isIr = stages.some((s) => s.name === "IR Reverb");
    const ctx = new OfflineAudioContext(2, LEN, fs);
    const preset = { name: "probe", pipeline: stages.map((s) => ({ enabled: true, ...s })) };
    const branch = buildDspBranch(ctx, isIr ? brirBuffers : null, preset, 0, { skipApo: true });
    const buf = ctx.createBuffer(2, LEN, fs);
    for (let ch = 0; ch < 2; ch++) buf.getChannelData(ch)[IMPULSE_AT] = 1.0;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(branch.input);
    branch.output.gain.value = 1.0;
    branch.output.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    out[id] = [b64(rendered.getChannelData(0)), b64(rendered.getChannelData(1))];
  }
  return out;
}
"""

LOAD_BRIR_JS = r"""
async (brirName) => {
  const resp = await fetch(encodeURI('test_suite/' + brirName));
  const buf = await resp.arrayBuffer();
  await handleBrirFiles([new File([buf], brirName, { type: 'audio/wav' })]);
  return state.brirLoaded;
}
"""


def b64_f32(s):
    return np.frombuffer(base64.b64decode(s), dtype="<f4").astype(np.float64)


def best_lag(ref, got, max_lag=4096):
    """Lag L maximizing correlation: got[n + L] ~ ref[n]."""
    n = len(ref) + max_lag
    a = np.zeros(n)
    b = np.zeros(n)
    a[:len(ref)] = ref
    b[:min(len(got), n)] = got[:min(len(got), n)]
    corr = np.fft.irfft(np.fft.rfft(a, n) * np.conj(np.fft.rfft(b, n)), n)
    lags = np.arange(n)
    lags[lags > n // 2] -= n
    mask = np.abs(lags) <= max_lag
    idx = np.argmax(corr[mask])
    return int(lags[mask][idx])


def compare(ref, got, lag):
    """Golden ref[n] should equal the undelayed mirror got[n - lag]."""
    n = len(ref)
    seg = np.concatenate([np.zeros(lag), got[:max(0, n - lag)]]) if lag > 0 else got[:n]
    if len(seg) < n:
        seg = np.concatenate([seg, np.zeros(n - len(seg))])
    d = ref - seg
    rms = np.sqrt(np.mean(d * d))
    brms = np.sqrt(np.mean(ref * ref))
    rel = 20 * np.log10(rms / brms) if rms > 0 and brms > 0 else (-np.inf if rms == 0 else 0.0)
    return rel, np.max(np.abs(d))


def main():
    with open(GOLDEN) as f:
        gold = json.load(f)

    wavs = sorted(f for f in os.listdir(BRIR_GLOB_DIR) if f.endswith(".wav") and f.startswith("BRIR"))
    brir_name = wavs[0]

    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    errors = []
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            page = browser.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.evaluate(LOAD_BRIR_JS, brir_name)
            page.wait_for_timeout(1000)
            res = page.evaluate(MIRROR_JS, CASES)
            browser.close()
    finally:
        server.terminate()

    if errors:
        print("pageerrors:", errors[:3])
        return 1
    npass = 0
    for cid, chans in res.items():
        g = gold["cases"][cid]
        ref = b64_f32(g["ch"][0])
        ref1 = b64_f32(g["ch"][1])
        got = b64_f32(chans[0])
        got1 = b64_f32(chans[1])
        lag = best_lag(ref, got)
        lag1 = best_lag(ref1, got1)
        rel, mx = compare(ref, got, lag)
        rel1, mx1 = compare(ref1, got1, lag1)
        rel = max(rel, rel1)
        mx = max(mx, mx1)
        ok = rel <= -80.0 and lag == g["latency"] and lag1 == g["latency"]
        npass += ok
        print(f"{cid:22s} {'PASS' if ok else 'FAIL'} rel={rel:8.2f} dB maxAbs={mx:.3e} "
              f"lag={lag}/{lag1} reported={g['latency']}")
    print(f"{npass}/{len(res)} pass")
    return 0 if npass == len(res) else 1


if __name__ == "__main__":
    sys.exit(main())
