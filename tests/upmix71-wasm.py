#!/usr/bin/env python3
"""Virtual-7.1 upmix gates (experimental, js/28):
  1. WASM worklet stage vs WebAudio mirror stage offline-equivalence
     (RMS residual must be <= -80 dB rel, settled-parameter renders).
  2. UI smoke: enable with synthetic test HRTFs -> stage wired, BRIR bypass
     noted in summary, zero pageerrors; disable -> unwired.
Self-contained: spawns its own static server on 8138.
"""
import glob, math, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8138
URL = f"http://127.0.0.1:{PORT}/index.html"

RENDER_JS = r"""
async () => {
  const fs = 48000, len = fs, TAPS = 8192;
  // Synthetic BRIR-length IRs @48k: decaying noise + sparse peaks per path.
  const floats = new Float32Array(16 * TAPS);
  let seed0 = 13579;
  const rnd0 = () => { seed0 = (seed0 * 1103515245 + 12345) & 0x7fffffff; return seed0 / 0x40000000 - 1; };
  for (let p = 0; p < 16; p++) {
    const base = p * TAPS;
    for (let k = 0; k < TAPS; k++) floats[base + k] = rnd0() * Math.exp(-k / 1200) * 0.3;
    floats[base + ((p * 131) % 500)] += 0.7;
  }
  const params = window.__upmix71.computeParams(fs, TAPS);
  const mkSrc = (off) => {
    const buf = off.createBuffer(2, len, fs);
    let seed = 246813579;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x40000000 - 1; };
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 12000; i < len; i++) d[i] = rnd() * 0.3; // 250 ms settle headroom
    }
    const src = off.createBufferSource();
    src.buffer = buf;
    return src;
  };
  const offM = new OfflineAudioContext(2, len, fs);
  const stageM = window.__upmix71.buildMirrorStage(offM, window.__upmix71.buffersFromFloats(offM, floats, TAPS), params);
  const srcM = mkSrc(offM);
  srcM.connect(stageM.input);
  stageM.output.connect(offM.destination);
  srcM.start(0);
  const mirror = await offM.startRendering();

  let wasmErr = null, wasm = null;
  try {
    const offW = new OfflineAudioContext(2, len, fs);
    const stageW = await window.__upmix71.buildWasmStage(offW, floats, params);
    const srcW = mkSrc(offW);
    srcW.connect(stageW.input);
    stageW.output.connect(offW.destination);
    srcW.start(0);
    wasm = await offW.startRendering();
    stageW.dispose();
  } catch (e) { wasmErr = String(e && e.message || e); }

  const stats = (a, b) => {
    let maxAbs = 0, se = 0, sr = 0;
    const A = a.getChannelData(0), B = b.getChannelData(0);
    const A1 = a.getChannelData(1), B1 = b.getChannelData(1);
    for (let i = 12000; i < len; i++) {
      for (const [x, y] of [[A[i], B[i]], [A1[i], B1[i]]]) {
        maxAbs = Math.max(maxAbs, Math.abs(x - y));
        se += (x - y) ** 2; sr += y ** 2;
      }
    }
    return { maxAbs, relDb: 10 * Math.log10(Math.max(se, 1e-30) / Math.max(sr, 1e-30)) };
  };
  const conv = {};
  for (const a of [-180, -135, -90, -30, 0, 30, 90, 135, 180]) conv[a] = window.__upmix71.signedToAshAzimuth(a);
  return wasm ? { ...stats(mirror, wasm), wasmErr, conv, preampLin: params[32] } : { wasmErr, relDb: null, conv };
}
"""

LOCALIZE_JS = r"""
async () => {
  const fs = 48000, len = 24000, IMP = 12000, TAPS = 256;
  // Asymmetric synthetic HRIRs: ipsilateral ear earlier + louder per speaker.
  const spec = {
    FL: ["L", 10, 1.0, 30, 0.45], FR: ["R", 10, 1.0, 30, 0.45],
    SL: ["L", 8, 1.0, 34, 0.4], SR: ["R", 8, 1.0, 34, 0.4],
    RL: ["L", 12, 0.9, 36, 0.4], RR: ["R", 12, 0.9, 36, 0.4],
  };
  const order = ["FL", "FR", "C", "LFE", "SL", "SR", "RL", "RR"];
  const floats = new Float32Array(16 * TAPS);
  for (const [id, [ipsi, itap, ival, ctap, cval]] of Object.entries(spec)) {
    const s = order.indexOf(id);
    const iEar = ipsi === "L" ? 0 : 1;
    floats[(s * 2 + iEar) * TAPS + itap] = ival;
    floats[(s * 2 + 1 - iEar) * TAPS + ctap] = cval;
  }
  const savedMuted = {};
  for (const id of order) savedMuted[id] = state.upmix71.channels[id].muted;
  const results = {};
  try {
    for (const [id, [ipsi]] of Object.entries(spec)) {
      for (const oid of order) state.upmix71.channels[oid].muted = oid !== id;
      const params = window.__upmix71.computeParams(fs, TAPS);
      const off = new OfflineAudioContext(2, len, fs);
      const stage = window.__upmix71.buildMirrorStage(off, window.__upmix71.buffersFromFloats(off, floats, TAPS), params);
      const buf = off.createBuffer(2, len, fs);
      buf.getChannelData(ipsi === "L" ? 0 : 1)[IMP] = 1.0;
      const src = off.createBufferSource();
      src.buffer = buf;
      src.connect(stage.input);
      stage.output.connect(off.destination);
      src.start(0);
      const rendered = await off.startRendering();
      const meas = (ch) => {
        const d = rendered.getChannelData(ch);
        let pk = 0, pi = -1;
        for (let i = IMP; i < IMP + 160; i++) if (Math.abs(d[i]) > pk) { pk = Math.abs(d[i]); pi = i - IMP; }
        return { pk, pi };
      };
      const L = meas(0), R = meas(1);
      results[id] = ipsi === "L"
        ? { ipsiPk: L.pk, contraPk: R.pk, ipsiAt: L.pi, contraAt: R.pi }
        : { ipsiPk: R.pk, contraPk: L.pk, ipsiAt: R.pi, contraAt: L.pi };
    }
  } finally {
    for (const id of order) state.upmix71.channels[id].muted = savedMuted[id];
  }
  return results;
}
"""

UI_JS = r"""
async () => {
  const floats = new Float32Array(16 * 256);
  for (let s = 0; s < 8; s++) for (let e = 0; e < 2; e++) {
    const base = (s * 2 + e) * 256;
    floats[base + ((s * 7 + e * 3) % 40) + 8] = 0.7 - 0.08 * e - 0.02 * s;
  }
  window.__upmix71.setTestHrirs(floats);
  // Realtime-audio probe: deterministic sine into the DSP bus, RMS sampled at
  // the post-output analyser (catches wiring severances the flag checks miss).
  const probeRms = async (label) => {
    const ctx = audioEngine.ctx;
    await ctx.resume();
    const buf = ctx.createBuffer(2, ctx.sampleRate, ctx.sampleRate);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) d[i] = 0.5 * Math.sin(2 * Math.PI * 440 * i / ctx.sampleRate);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf; src.loop = true;
    src.connect(audioEngine.dspInputBus);
    src.start();
    await new Promise(r => setTimeout(r, 700));
    const ab = new Float32Array(audioEngine.analyserL.fftSize);
    audioEngine.analyserL.getFloatTimeDomainData(ab);
    let se = 0;
    for (const v of ab) se += v * v;
    src.stop();
    try { src.disconnect(); } catch (_) {}
    return { label, rms: Math.sqrt(se / ab.length) };
  };
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 2500));
  const on = {
    enabled: state.upmix71.enabled,
    info: window.__upmix71.stageInfo(),
    summary: document.getElementById("audioDspChainSummary")?.textContent || "",
    status: document.getElementById("upmix71StatusLine")?.textContent || "",
    rows: document.querySelectorAll("#upmix71ChannelRowsL tr, #upmix71ChannelRowsR tr").length,
  };
  const onProbe = await probeRms("on");
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 1200));
  const off = {
    enabled: state.upmix71.enabled,
    info: window.__upmix71.stageInfo(),
  };
  const offProbe = await probeRms("off");
  // Mirror backend through the same realtime wiring.
  window.__forceWebAudioEngine = true;
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 2500));
  const mirrorInfo = window.__upmix71.stageInfo();
  const mirrorProbe = await probeRms("mirror");
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 800));
  window.__forceWebAudioEngine = false;
  // Room-BRIR mode: 4096-tap synthetic set through the partitioned WASM engine.
  const BTAPS = 4096;
  const bfloats = new Float32Array(16 * BTAPS);
  let seedB = 97531;
  const rndB = () => { seedB = (seedB * 1103515245 + 12345) & 0x7fffffff; return seedB / 0x40000000 - 1; };
  for (let p = 0; p < 16; p++) {
    const base = p * BTAPS;
    for (let k = 0; k < BTAPS; k++) bfloats[base + k] = rndB() * Math.exp(-k / 900) * 0.3;
    bfloats[base + 40 + (p * 17) % 300] += 0.7;
  }
  window.__upmix71.setTestBrirSet(bfloats, 48000);
  const srcSel = document.getElementById("upmix71SourceSelect");
  srcSel.value = "brir";
  srcSel.dispatchEvent(new Event("change", { bubbles: true }));
  await new Promise(r => setTimeout(r, 400));
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 3000));
  const brirInfo = window.__upmix71.stageInfo();
  const brirProbe = await probeRms("brir");
  // DF graph: surround ON must fold the set aggregate into the final curves.
  const aggInfo = window.__upmix71.aggregateInfo();
  const dfCurveOn = !!state.computed.surroundDf?.avg;
  const dfLegendBtn = document.querySelector('[data-curve="surroundDf"]');
  dfLegendBtn?.click();
  const dfToggledOff = state.visibleCurves.surroundDf === false;
  dfLegendBtn?.click();
  const dfToggledBackOn = state.visibleCurves.surroundDf === true;
  const finalOn = Array.from(state.computed.finalL);
  const sumBadgeOn = document.getElementById("sumSurroundBadge")?.textContent;
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 1000));
  const finalOff = Array.from(state.computed.finalL);
  let dfMaxDiffDb = 0;
  for (let i = 0; i < finalOn.length; i++) dfMaxDiffDb = Math.max(dfMaxDiffDb, Math.abs(finalOn[i] - finalOff[i]));
  const dfGraph = { aggInfo, maxDiffDb: dfMaxDiffDb, sumBadgeOn, dfCurveOn, dfToggledOff, dfToggledBackOn, dfCurveOff: !!state.computed.surroundDf };
  // Prep gate: with nothing prepared, ON must fail fast with ZERO synthesis
  // or grid-build calls (toggling never triggers generation).
  window.__upmix71.setPrepBlocked(true);
  upmix71TestHrirs = null; upmix71GridCache = null; upmix71FloatCache = null; upmix71IrCache = null;
  upmix71BrirSetData = null; state.upmix71.source = "hrir"; state.upmix71.brirSetMeta = null;
  let synthCalls = 0, gridCalls = 0;
  const origSynth = synthesizeAsh4chBrir, origGrid = buildAshHrirGridDataset;
  synthesizeAsh4chBrir = async (...a) => { synthCalls++; return origSynth(...a); };
  buildAshHrirGridDataset = async (...a) => { gridCalls++; return origGrid(...a); };
  document.getElementById("upmix71EnableBtn").click();
  await new Promise(r => setTimeout(r, 1500));
  const gate = { enabled: state.upmix71.enabled, synthCalls, gridCalls };
  synthesizeAsh4chBrir = origSynth; buildAshHrirGridDataset = origGrid;
  window.__upmix71.setPrepBlocked(false);
  return { on, off, onProbe, offProbe, mirrorInfo, mirrorProbe, brirInfo, brirProbe, gate, dfGraph };
}
"""

def main():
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
            res = page.evaluate(RENDER_JS)
            print(f"wasm-vs-mirror: {res}")
            loc = page.evaluate(LOCALIZE_JS)
            print(f"localize: {loc}")
            ui = page.evaluate(UI_JS)
            print(f"ui: {ui}")
            page.evaluate("document.getElementById('upmix71Panel')?.scrollIntoView()")
            page.wait_for_timeout(600)
            page.screenshot(path="/private/var/folders/5z/k9jn1f8s7pqbb6tlrh8l1fv40000gn/T/opencode/upmix71-panel.png")
            browser.close()
    finally:
        server.terminate()

    fails = []
    if errors:
        fails.append(f"pageerrors: {errors[:3]}")
    if res.get("relDb") is None:
        fails.append(f"WASM stage unavailable: {res.get('wasmErr')}")
    elif res["relDb"] > -80:
        fails.append(f"WASM-vs-mirror residual {res['relDb']:.1f} dB > -80 dB gate")
    on = ui["on"]
    if not on["enabled"] or not on["info"] or not on["info"]["wired"]:
        fails.append(f"enable smoke failed: {on}")
    if on["rows"] != 8:
        fails.append(f"channel rows = {on['rows']}, expected 8")
    if ui["off"]["enabled"]:
        fails.append("disable smoke failed: still enabled")
    for key in ("onProbe", "offProbe", "mirrorProbe", "brirProbe"):
        if not (ui[key]["rms"] > 0.02):
            fails.append(f"realtime audio silent at {key}: rms={ui[key]['rms']}")
    if ui["mirrorInfo"]["backend"] != "mirror":
        fails.append(f"forced mirror backend not selected: {ui['mirrorInfo']}")
    if ui["brirInfo"]["backend"] != "wasm" or ui["brirInfo"]["taps"] != 4096:
        fails.append(f"BRIR mode backend/taps wrong: {ui['brirInfo']}")
    expect_conv = {-180: 180, -135: 135, -90: 90, -30: 30, 0: 0, 30: 330, 90: 270, 135: 225, 180: 180}
    for a, want in expect_conv.items():
        got = res.get("conv", {}).get(str(a))
        if got != want:
            fails.append(f"azimuth conversion {a}: got {got}, want {want}")
    dfg = ui.get("dfGraph", {})
    if not dfg.get("aggInfo", {}).get("available") or not (dfg.get("maxDiffDb", 0) > 1.0) or dfg.get("sumBadgeOn") != "ON" or not dfg.get("dfCurveOn") or dfg.get("dfCurveOff") or not dfg.get("dfToggledOff") or not dfg.get("dfToggledBackOn"):
        fails.append(f"surround DF graph not applied: {dfg}")
    gate = ui.get("gate", {})
    if gate.get("enabled") or gate.get("synthCalls") != 0 or gate.get("gridCalls") != 0:
        fails.append(f"prep gate failed (toggle triggered generation or enabled unprepared): {gate}")
    for spk, m in loc.items():
        if not (m["ipsiPk"] > m["contraPk"] * 1.3 and m["ipsiAt"] < m["contraAt"]):
            fails.append(f"localization {spk} mirrored/wrong: {m}")
    if fails:
        print("FAIL:", "; ".join(fails))
        return 1
    print("PASS")
    return 0

if __name__ == "__main__":
    sys.exit(main())
