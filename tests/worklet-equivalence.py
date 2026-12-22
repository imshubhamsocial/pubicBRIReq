#!/usr/bin/env python3
"""Worklet-engine equivalence harness.

Renders the factory preset + reference BRIR through both realtime engines
(js/audio-engine.js WebAudio mirror branch and the js/briq-worklet.js briq WASM worklet) in
OfflineAudioContexts and null-compares them (worklet output shifted by its
reported latency). PASS requires RMS residual <= --max-residual-db-rel
(default -80 dB) and max abs diff <= --max-abs-diff (default 1e-6).
Self-contained: spawns its own static server on 8145.
"""
import argparse, glob, json, math, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8145
URL = f"http://127.0.0.1:{PORT}/index.html"

RENDER_JS = r"""
async () => {
  const fs = 48000, len = fs;
  const mkSrc = (ctx) => {
    const srcBuf = ctx.createBuffer(2, len, fs);
    let seed = 1234567;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x40000000) - 1; };
    for (let c = 0; c < 2; c++) { const d = srcBuf.getChannelData(c); for (let i = 0; i < len; i++) d[i] = rnd() * 0.3; }
    const src = ctx.createBufferSource(); src.buffer = srcBuf; return src;
  };
  // A: WebAudio mirror branch (reference)
  const offA = new OfflineAudioContext(2, len, fs);
  const bufsA = await prepareBrirConvolverBuffers(fs, offA);
  const branchA = buildDspBranch(offA, bufsA, null, 0);
  const srcA = mkSrc(offA); srcA.connect(branchA.input); branchA.output.gain.value = 1.0; branchA.output.connect(offA.destination);
  srcA.start(0);
  const rendA = await offA.startRendering();
  const A = [rendA.getChannelData(0), rendA.getChannelData(1)];

  // B: upstream WASM worklet via the app integration (js/briq-worklet.js)
  const offB = new OfflineAudioContext(2, len, fs);
  const t0 = performance.now();
  const branchB = await tryBuildWorkletBranch(offB, null);
  const createMs = performance.now() - t0;
  if (!branchB) return { error: "worklet branch unavailable", engine: audioEngine.engineInfo };
  const srcB = mkSrc(offB); srcB.connect(branchB.input); branchB.output.gain.value = 1.0; branchB.output.connect(offB.destination);
  srcB.start(0);
  const t1 = performance.now();
  const rendB = await offB.startRendering();
  const renderMs = performance.now() - t1;
  const B = [rendB.getChannelData(0), rendB.getChannelData(1)];
  const lat = audioEngine.engineInfo?.latencySamples || 0;
  branchB.workletNode?.close();

  // C: same worklet engine in a 512-frame render quantum. Hosts may render
  // 128..512 frame quanta (Chrome picks by rate/latencyHint); the processor
  // must chunk them through the core without dropping frames.
  const offC = new OfflineAudioContext({ numberOfChannels: 2, length: len, sampleRate: fs, renderQuantumSize: 512 });
  const branchC = await tryBuildWorkletBranch(offC, null);
  if (!branchC) return { error: "worklet branch unavailable (q512)", engine: audioEngine.engineInfo };
  const latC = branchC.workletNode?.latencySamples || 0;
  const srcC = mkSrc(offC); srcC.connect(branchC.input); branchC.output.gain.value = 1.0; branchC.output.connect(offC.destination);
  srcC.start(0);
  const rendC = await offC.startRendering();
  branchC.workletNode?.close();
  const C = [rendC.getChannelData(0), rendC.getChannelData(1)];
  let mxC = 0, ssC = 0, bsC = 0;
  for (let i = 0; i < len; i++) {
    const j = i + latC;
    if (j >= len) continue;
    for (let c = 0; c < 2; c++) {
      const d = A[c][i] - C[c][j];
      mxC = Math.max(mxC, Math.abs(d)); ssC += d * d; bsC += A[c][i] * A[c][i];
    }
  }
  const rmsC = Math.sqrt(ssC / (2 * len)), brmsC = Math.sqrt(bsC / (2 * len));
  const quantum512 = { maxAbsDiff: mxC, relDb: rmsC > 0 ? 20 * Math.log10(rmsC / brmsC) : -Infinity, latencySamples: latC };

  let mx = 0, ss = 0, bs = 0, cnt = 0;
  for (let i = 0; i < len; i++) {
    const j = i + lat;
    if (j < 0 || j >= len) continue;
    cnt++;
    for (let c = 0; c < 2; c++) {
      const d = A[c][i] - B[c][j];
      mx = Math.max(mx, Math.abs(d)); ss += d * d; bs += A[c][i] * A[c][i];
    }
  }
  const rms = Math.sqrt(ss / (2 * cnt)), brms = Math.sqrt(bs / (2 * cnt));
  return {
    engine: audioEngine.engineInfo,
    latencySamples: lat,
    createMs, renderMs,
    maxAbsDiff: mx,
    rmsDiff: rms,
    baseRms: brms,
    relDb: rms > 0 ? 20 * Math.log10(rms / brms) : -Infinity,
    quantum512,
  };
}
"""

LOAD_JS = r"""
async (brirName) => {
  const resp = await fetch(encodeURI('test_suite/' + brirName));
  const buf = await resp.arrayBuffer();
  await handleBrirFiles([new File([buf], brirName, { type: 'audio/wav' })]);
  return state.brirLoaded;
}
"""

# MUSHRA stimulus render (js/mushra-loudness-and-generation.js renderPresetAndMeasureLufs, worklet path)
# vs the same render forced through the mirror branch: residual + LUFS drift.
MUSHRA_JS = r"""
async () => {
  const fs = 48000, len = fs;
  const mkBuf = () => {
    const o = new OfflineAudioContext(2, 1, fs);
    const b = o.createBuffer(2, len, fs);
    let seed = 777;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x40000000) - 1; };
    for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < len; i++) d[i] = rnd() * 0.3; }
    return b;
  };
  const srcBuf = mkBuf();
  const wk = await renderPresetAndMeasureLufs(srcBuf, state.preset, null);
  // mirror reference render (same method as RENDER_JS section A)
  const offA = new OfflineAudioContext(2, len, fs);
  const bufsA = await prepareBrirConvolverBuffers(fs, offA);
  const branchA = buildDspBranch(offA, bufsA, null, 0);
  const srcA = offA.createBufferSource(); srcA.buffer = srcBuf;
  srcA.connect(branchA.input); branchA.output.gain.value = 1.0; branchA.output.connect(offA.destination);
  srcA.start(0);
  const rendA = await offA.startRendering();
  const mirLufs = await computeIntegratedLufsInWorker([rendA.getChannelData(0), rendA.getChannelData(1)], rendA.sampleRate);
  let mx = 0, ss = 0, bs = 0;
  for (let i = 0; i < len; i++) for (let c = 0; c < 2; c++) {
    const a = rendA.getChannelData(c)[i], bq = wk.buffer.getChannelData(c)[i];
    const d = a - bq; mx = Math.max(mx, Math.abs(d)); ss += d * d; bs += a * a;
  }
  const rms = Math.sqrt(ss / (2 * len)), brms = Math.sqrt(bs / (2 * len));
  return {
    relDb: rms > 0 ? 20 * Math.log10(rms / brms) : -Infinity,
    maxAbsDiff: mx,
    wkLufs: wk.lufs, mirLufs,
    lufsDelta: wk.lufs - mirLufs,
    wkLen: wk.buffer.length, mirLen: rendA.length,
  };
}
"""

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-residual-db-rel", type=float, default=-80.0)
    ap.add_argument("--max-abs-diff", type=float, default=1e-6)
    args = ap.parse_args()

    wavs = glob.glob(os.path.join(ROOT, "test_suite", "*.wav"))
    if not wavs:
        print("FAIL: no reference BRIR in test_suite/"); return 1
    brir_name = os.path.basename(wavs[0])
    print(f"reference BRIR: {brir_name}")

    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    errors = []
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=[
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
            ])
            page = browser.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.evaluate("loadFactoryPreset()")
            page.wait_for_timeout(1200)
            ok = page.evaluate(LOAD_JS, brir_name)
            page.wait_for_timeout(1500)
            if not ok or not page.evaluate("state.brirLoaded"):
                print("FAIL: BRIR did not load"); return 1
            res = page.evaluate(RENDER_JS)
            mres = page.evaluate(MUSHRA_JS)
            browser.close()
    finally:
        server.terminate()

    if errors:
        print("pageerrors:", errors[:3]); return 1
    if res.get("error"):
        print(f"FAIL: {res['error']} engine={res.get('engine')}"); return 1

    print(f"engine: {json.dumps(res['engine'])}")
    print(f"latencySamples={res['latencySamples']} createMs={res['createMs']:.0f} renderMs={res['renderMs']:.0f}")
    print(f"maxAbsDiff={res['maxAbsDiff']:.3e} rmsDiff={res['rmsDiff']:.3e} baseRms={res['baseRms']:.4f}")
    print(f"residualRelDb={res['relDb']:.1f} dB (gate <= {args.max_residual_db_rel})")
    if res["relDb"] > args.max_residual_db_rel:
        print("FAIL: residual above gate"); return 1
    if res["maxAbsDiff"] > args.max_abs_diff:
        print("FAIL: max abs diff above gate"); return 1

    q = res.get("quantum512") or {}
    print(f"quantum512: relDb={q.get('relDb', 0):.1f} maxAbsDiff={q.get('maxAbsDiff', 0):.3e} lat={q.get('latencySamples')}")
    if not q or q["relDb"] > args.max_residual_db_rel or q["maxAbsDiff"] > args.max_abs_diff:
        print("FAIL: 512-frame quantum residual above gate"); return 1
    print(f"mushraRender: relDb={mres['relDb']:.1f} maxAbsDiff={mres['maxAbsDiff']:.3e} "
          f"lufsDelta={mres['lufsDelta']:.3f} (wk {mres['wkLufs']:.2f} vs mirror {mres['mirLufs']:.2f}) "
          f"lens wk={mres['wkLen']} mirror={mres['mirLen']}")
    if mres["wkLen"] != mres["mirLen"]:
        print("FAIL: mushra render length mismatch"); return 1
    if mres["relDb"] > args.max_residual_db_rel:
        print("FAIL: mushra residual above gate"); return 1
    if abs(mres["lufsDelta"]) > 0.1:
        print("FAIL: mushra LUFS drift above 0.1"); return 1
    print("PASS")
    return 0

if __name__ == "__main__":
    sys.exit(main())
