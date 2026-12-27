#!/usr/bin/env python3
"""Objective localization bench for Virtual Surround (js/briq-surround.js).

Generates (or falls back to a synthetic set), then renders each virtual
speaker solo (mono pink noise in) through the mirror stage and measures:
ITD (GCC-PHAT lag), ILD (full-band energy ratio), IACC (max normalized
cross-correlation in +-1 ms), direct-window energy ratio (measured window,
js/briq-surround.js measureDirectWindow), spectral centroid. Report + sanity gates only:
ipsi ear must dominate for lateral speakers, center must stay near 0 ILD in
the enhanced profile. Self-contained: spawns its own server on 8142.
"""
import os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8142
URL = f"http://127.0.0.1:{PORT}/index.html"

GEN_JS = r"""
async () => {
  const waitFor = async (fn, label, ms = 180000) => {
    const t = Date.now();
    while (Date.now() - t < ms) { try { if (fn()) return true; } catch (_) {} await new Promise(r => setTimeout(r, 1500)); }
    throw new Error("timeout: " + label);
  };
  try {
    if (typeof wantAshDatasets === "function") wantAshDatasets();
    await waitFor(() => ashState.loadedListenerSofa && ashState.loadedRoomIr, "load", 90000);
    await generateUpmix71BrirSet(() => {});
    const set = getUpmix71BrirSet();
    if (set) return { mode: "real", fs: set.fs, taps: set.taps, meta: state.upmix71.brirSetMeta };
  } catch (_) {}
  // Synthetic fallback: per-speaker asymmetric pairs (ipsi earlier/louder).
  const TAPS = 4096, floats = new Float32Array(16 * TAPS);
  let sd = 31337;
  const rnd = () => { sd = (sd * 1103515245 + 12345) & 0x7fffffff; return sd / 0x40000000 - 1; };
  const spec = { FL: [20, 1.0, 34, 0.45], FR: [20, 1.0, 34, 0.45], C: [24, 0.8, 24, 0.8], SL: [8, 1.0, 40, 0.4], SR: [8, 1.0, 40, 0.4], RL: [28, 0.9, 44, 0.4], RR: [28, 0.9, 44, 0.4] };
  const order = ["FL", "FR", "C", "LFE", "SL", "SR", "RL", "RR"];
  for (const [id, [it, iv, ct, cv]] of Object.entries(spec)) {
    const s = order.indexOf(id);
    const iEar = id.endsWith("R") && id !== "C" ? 1 : 0;
    for (let k = 0; k < TAPS; k++) {
      floats[(s * 2) * TAPS + k] = rnd() * Math.exp(-k / 600) * 0.1;
      floats[(s * 2 + 1) * TAPS + k] = rnd() * Math.exp(-k / 600) * 0.1;
    }
    floats[(s * 2 + iEar) * TAPS + it] += iv;
    floats[(s * 2 + 1 - iEar) * TAPS + ct] += cv;
    if (id === "C") { floats[(s * 2) * TAPS + 24] = 0.8; floats[(s * 2 + 1) * TAPS + 24] = 0.8; }
  }
  window.__upmix71.setTestBrirSet(floats, 48000);
  state.upmix71.source = "brir";
  return { mode: "synthetic", fs: 48000, taps: TAPS };
}
"""

BENCH_JS = r"""
async () => {
  const fs = 48000, len = 32768, segOff = 8192, segLen = 8192;
  const set = getUpmix71BrirSet();
  if (!set) return { error: "no set" };
  const cfg = state.upmix71;
  const saved = { muted: {}, profile: cfg.profile, sym: cfg.centerSymmetrize, fd: cfg.frontDirectDb, cd: cfg.centerDirectDb, mode: cfg.mode };
  for (const id of ["FL","FR","C","LFE","SL","SR","RL","RR"]) saved.muted[id] = cfg.channels[id].muted;
  cfg.mode = "upmix71"; cfg.profile = "enhanced"; cfg.centerSymmetrize = true; cfg.frontDirectDb = 0; cfg.centerDirectDb = 0; cfg.decorrelateTail = true; cfg.calibDelays = [0,0,0,0,0,0,0,0];
  const prepped = await prepUpmix71IrSet(set.floats, set.taps, set.fs, fs, "bench");
  // Independent pink per channel (mono would cancel Method-B difference
  // sides/rears by design).
  const mkPink = (seed0) => {
    const arr = new Float32Array(len);
    let sd = seed0, b0 = 0, b1 = 0, b2 = 0;
    for (let i = 0; i < len; i++) { sd = (sd * 1103515245 + 12345) & 0x7fffffff; const w = (sd / 0x40000000) - 1; b0 = 0.997 * b0 + 0.029 * w; b1 = 0.985 * b1 + 0.032 * w; b2 = 0.95 * b2 + 0.048 * w; arr[i] = (b0 + b1 + b2 + 0.05 * w) * 0.4; }
    return arr;
  };
  const pinkL = mkPink(2024), pinkR = mkPink(777001);
  const meas = (L, R) => {
    let eL = 0, eR = 0;
    for (let i = 0; i < len; i++) { eL += L[i] * L[i]; eR += R[i] * R[i]; }
    // IACC + lag (time-domain normalized cross-correlation, +-1 ms)
    let best = -2, bestLag = 0;
    const norm = Math.sqrt(Math.max(eL * eR, 1e-30));
    for (let lag = -48; lag <= 48; lag++) {
      let c = 0;
      for (let i = segOff; i < segOff + segLen; i++) {
        const j = i + lag;
        if (j >= 0 && j < len) c += L[i] * R[j];
      }
      const v = c / norm;
      if (v > best) { best = v; bestLag = lag; }
    }
    // GCC-PHAT via the page FFT
    const reL = new Float64Array(segLen), imL = new Float64Array(segLen), reR = new Float64Array(segLen), imR = new Float64Array(segLen);
    reL.set(L.subarray(segOff, segOff + segLen)); reR.set(R.subarray(segOff, segOff + segLen));
    computeRadix2FFT(reL, imL); computeRadix2FFT(reR, imR);
    const cre = new Float64Array(segLen), cim = new Float64Array(segLen);
    for (let i = 0; i < segLen; i++) {
      const ar = reL[i], ai = imL[i], br = reR[i], bi = imR[i];
      let xr = ar * br + ai * bi, xi = ai * br - ar * bi;
      const m = Math.hypot(xr, xi) || 1; xr /= m; xi /= m;
      cre[i] = xr; cim[i] = xi;
    }
    // IFFT via conjugate trick with the forward FFT
    for (let i = 0; i < segLen; i++) cim[i] = -cim[i];
    computeRadix2FFT(cre, cim);
    let gBest = -1, gLag = 0;
    for (let lag = -48; lag <= 48; lag++) {
      const idx = lag >= 0 ? lag : segLen + lag;
      const v = cre[idx] / segLen;
      if (v > gBest) { gBest = v; gLag = lag; }
    }
    return { ildDb: 10 * Math.log10(Math.max(eL, 1e-30) / Math.max(eR, 1e-30)), itdMs: gLag / fs * 1000, iacc: best, xcorrLag: bestLag };
  };
  const results = {};
  for (const id of ["FL", "FR", "C", "SL", "SR", "RL", "RR"]) {
    for (const oid of Object.keys(saved.muted)) cfg.channels[oid].muted = oid !== id;
    const params = window.__upmix71.computeParams(fs, prepped.taps);
    const off = new OfflineAudioContext(2, len, fs);
    const stage = window.__upmix71.buildMirrorStage(off, window.__upmix71.buffersFromFloats(off, prepped.floats, prepped.taps), params);
    const b = off.createBuffer(2, len, fs);
    b.getChannelData(0).set(pinkL); b.getChannelData(1).set(pinkR);
    const src = off.createBufferSource(); src.buffer = b;
    src.connect(stage.input); stage.output.connect(off.destination); src.start(0);
    const rendered = await off.startRendering();
    results[id] = meas(rendered.getChannelData(0), rendered.getChannelData(1));
  }
  for (const oid of Object.keys(saved.muted)) cfg.channels[oid].muted = saved.muted[oid];

  // --- Mono-center comparisons (effective summed IRs, level-independent ratios) ---
  cfg.profile = "exact"; cfg.centerSymmetrize = false; cfg.decorrelateTail = false; cfg.frontDirectDb = 0; cfg.centerDirectDb = 0;
  const exactPrep = await prepUpmix71IrSet(set.floats, set.taps, set.fs, fs, "bench-exact");
  cfg.profile = "enhanced"; cfg.centerSymmetrize = true; cfg.decorrelateTail = true;
  const routing = window.__upmix71.routingInfo();
  const effMono = (floats, taps, coeffs, delays) => {
    const L = new Float64Array(taps + 1024), R = new Float64Array(taps + 1024);
    for (let s = 0; s < 8; s++) {
      const w = coeffs[s];
      if (!w) continue;
      const d = Math.round(delays[s] || 0);
      for (let ear = 0; ear < 2; ear++) {
        const dst = ear === 0 ? L : R;
        const base = (s * 2 + ear) * taps;
        for (let i = 0; i < taps; i++) dst[i + d] += floats[base + i] * w;
      }
    }
    return [L, R];
  };
  const monoMeas = (L, R) => {
    const searchN = Math.round(0.010 * fs);
    const per = (a) => {
      const win = window.__upmix71.measureDirectWindow(Float64Array.from(a, (v) => Math.abs(v)), Math.min(a.length, searchN));
      let et = 0, ew = 0, e50 = 0;
      const eEnd = Math.min(a.length, win.peak + Math.round(0.050 * fs));
      for (let i = 0; i < a.length; i++) { const e = a[i] * a[i]; et += e; if (i >= win.lo && i <= win.hi) ew += e; if (i >= win.peak && i < eEnd) e50 += e; }
      return { peak: win.peak, directRatio: et > 0 ? ew / et : 0, early50: et > 0 ? e50 / et : 0, energy: et };
    };
    const pL = per(L), pR = per(R);
    let c0 = 0, mx = -2, lag0 = 0;
    const norm = Math.sqrt(Math.max(pL.energy * pR.energy, 1e-30));
    for (let lag = -48; lag <= 48; lag++) {
      let c = 0;
      for (let i = 0; i < L.length; i++) { const j = i + lag; if (j >= 0 && j < R.length) c += L[i] * R[j]; }
      if (lag === 0) lag0 = c / norm;
      mx = Math.max(mx, c / norm);
    }
    void c0;
    const centroid = (a) => {
      const nFft = 65536;
      const re = new Float64Array(nFft), im = new Float64Array(nFft);
      re.set(a.subarray(0, Math.min(a.length, nFft)));
      computeRadix2FFT(re, im);
      let num = 0, den = 0;
      for (let b = 1; b < nFft / 2; b++) {
        const f = b * fs / nFft;
        if (f < 20 || f > 16000) continue;
        const m = Math.hypot(re[b], im[b]);
        num += f * m; den += m;
      }
      return den > 0 ? num / den : 0;
    };
    return {
      ildDb: 10 * Math.log10(Math.max(pL.energy, 1e-30) / Math.max(pR.energy, 1e-30)),
      directRatioL: pL.directRatio, directRatioR: pR.directRatio,
      early50L: pL.early50, early50R: pR.early50,
      iaccLag0: lag0, iaccMax: mx,
      peakL: pL.peak, peakR: pR.peak,
      centroidL: centroid(L), centroidR: centroid(R)
    };
  };
  const coeffMono = Array.from({ length: 8 }, (_, s) => (routing.matrix[s * 8] + routing.matrix[s * 8 + 1]) * routing.gains[s]);
  const coeffPhantom = [routing.gains[0], routing.gains[1], 0, 0, 0, 0, 0, 0];
  const coeffNoC = coeffMono.slice(); coeffNoC[2] = 0;
  const coeffConly = [0, 0, coeffMono[2], 0, 0, 0, 0, 0];
  const zeroDelays = [0,0,0,0,0,0,0,0];
  const mono = {
    stereoPhantom: monoMeas(...effMono(prepped.floats, prepped.taps, coeffPhantom, zeroDelays)),
    upmixExact: monoMeas(...effMono(exactPrep.floats, exactPrep.taps, coeffMono, routing.delays)),
    upmixEnhanced: monoMeas(...effMono(prepped.floats, prepped.taps, coeffMono, routing.delays)),
    upmixNoC: monoMeas(...effMono(prepped.floats, prepped.taps, coeffNoC, routing.delays)),
    centerSolo: monoMeas(...effMono(prepped.floats, prepped.taps, coeffConly, routing.delays))
  };

  cfg.profile = saved.profile; cfg.centerSymmetrize = saved.sym; cfg.frontDirectDb = saved.fd; cfg.centerDirectDb = saved.cd; cfg.mode = saved.mode;
  return { speakers: results, mono };
}
"""

def main():
    server = subprocess.Popen([sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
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
            gen = page.evaluate(GEN_JS)
            print(f"set: {gen}")
            bench = page.evaluate(BENCH_JS)
            speakers = bench.get("speakers", bench) if isinstance(bench, dict) else {}
            for spk, m in speakers.items():
                print(f"{spk}: ILD={m['ildDb']:+.2f} dB ITD={m['itdMs']:+.3f} ms IACC={m['iacc']:.3f} xcorrLag={m['xcorrLag']}")
            for name, m in (bench.get("mono", {}) if isinstance(bench, dict) else {}).items():
                print(f"mono/{name}: ILD={m['ildDb']:+.2f} dB D/R={m['directRatioL']:.3f}/{m['directRatioR']:.3f} early50={m['early50L']:.3f}/{m['early50R']:.3f} IACC0={m['iaccLag0']:.3f} IACCmax={m['iaccMax']:.3f} centroid={m['centroidL']:.0f}/{m['centroidR']:.0f} Hz peaks={m['peakL']}/{m['peakR']}")
            browser.close()
    finally:
        server.terminate()
    fails = []
    if errors:
        fails.append(f"pageerrors: {errors[:3]}")
    speakers = bench.get("speakers", bench) if isinstance(bench, dict) else {}
    if not bench or "error" in bench:
        fails.append(f"bench failed: {bench}")
    else:
        # Lateral speakers: ipsi ear must dominate; center near-zero ILD (enhanced).
        for spk in ["FL", "SL", "RL"]:
            if not (speakers[spk]["ildDb"] > 0.5):
                fails.append(f"{spk} ipsi-left dominance missing: {speakers[spk]}")
        for spk in ["FR", "SR", "RR"]:
            if not (speakers[spk]["ildDb"] < -0.5):
                fails.append(f"{spk} ipsi-right dominance missing: {speakers[spk]}")
        if abs(speakers["C"]["ildDb"]) > 3.0:
            fails.append(f"center ILD too large: {speakers['C']}")
        mono = bench.get("mono", {})
        for name in ("stereoPhantom", "upmixExact", "upmixEnhanced", "upmixNoC", "centerSolo"):
            m = mono.get(name)
            if not m or not all(k in m for k in ("directRatioL", "iaccLag0", "centroidL")):
                fails.append(f"mono comparison {name} incomplete: {m}")
    if fails:
        print("FAIL:", "; ".join(fails))
        return 1
    print("PASS")
    return 0

if __name__ == "__main__":
    sys.exit(main())
