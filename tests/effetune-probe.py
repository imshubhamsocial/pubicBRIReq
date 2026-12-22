#!/usr/bin/env python3
"""EffeTune upstream-engine golden capture probe.

NOTE: this tool captured the goldens from the reference engine that briq
replaced; it requires the old vendor package and is kept for provenance.
tests/effetune-golden.json is the frozen artifact consumed by tests/briq.mjs.

Renders isolated impulse responses (and one full-chain noise render) through
the vendored @effetune/dsp WASM worklet in headless Chromium and freezes them
into tests/effetune-golden.json. The Rust replacement core
(native/effetune-core) is validated against these goldens by
tests/effetune-core.mjs, so this must be run BEFORE the vendor package is
removed.

Golden format: {meta, cases: {id: {latency, frames, ch: [b64, b64]}}}
b64 = little-endian f32 bytes of one channel, trimmed jointly at -140 dB.
Self-contained: spawns its own static server on 8146.
"""
import argparse, base64, json, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8146
URL = f"http://127.0.0.1:{PORT}/index.html"
OUT = os.path.join(ROOT, "tests", "effetune-golden.json")
BRIR_GLOB_DIR = os.path.join(ROOT, "test_suite")

CAPTURE_JS = r"""
async () => {
  const fs = 48000;
  const IMPULSE_AT = 2048;
  const mod = await loadWorkletModule();
  const cases = [];
  const add = (id, chain, opts = {}) => cases.push({
    id, chain,
    len: opts.len || 16384,
    signal: opts.signal || "impulse",
    ir: !!opts.ir,
  });

  // ---- Volume (channel masks incl. L/R) ----
  const vol = (v, ch = "all") => [{ id: "v", type: "Volume", channel: ch, parameters: { volume: v } }];
  add("vol_m60", vol(-60));
  add("vol_m12", vol(-12));
  add("vol_0", vol(0));
  add("vol_p6", vol(6));
  add("vol_p24", vol(24));
  add("vol_left_m6", vol(-6, "left"));
  add("vol_right_p6", vol(6, "right"));

  // ---- Stereo Balance ----
  const bal = (b) => [{ id: "b", type: "StereoBalance", channel: "all", parameters: { balance: b } }];
  add("bal_m1", bal(-1));
  add("bal_m05", bal(-0.5));
  add("bal_p03", bal(0.3));
  add("bal_p1", bal(1));

  // ---- Stereo Blend (app passes percent) ----
  const blend = (s) => [{ id: "s", type: "StereoBlend", channel: "all", parameters: { stereo: s } }];
  add("blend_m100", blend(-100));
  add("blend_0", blend(0));
  add("blend_50", blend(50));
  add("blend_100", blend(100));
  add("blend_150", blend(150));
  add("blend_200", blend(200));

  // ---- Tilt EQ ----
  const tilt = (f0, sl) => [{ id: "t", type: "TiltEQ", channel: "all", parameters: { pivotFrequency: f0, slope: sl } }];
  add("tilt_s0_f1k", tilt(1000, 0));
  add("tilt_s6_f1k", tilt(1000, 6));
  add("tilt_m6_f1k", tilt(1000, -6));
  add("tilt_s12_f1k", tilt(1000, 12));
  add("tilt_s6_f100", tilt(100, 6));
  add("tilt_s6_f10k", tilt(10000, 6));

  // ---- Crossfeed Filter ----
  const xf = (lv, dl, lf) => [{ id: "x", type: "CrossfeedFilter", channel: "all",
    parameters: { level: lv, delay: dl, lowPassFrequency: lf } }];
  add("xf_default", xf(-7.8, 0.3, 634));
  add("xf_lv0", xf(0, 0.3, 634));
  add("xf_lvm60", xf(-60, 0.3, 634));
  add("xf_dl0", xf(-7.8, 0, 634));
  add("xf_dl1", xf(-7.8, 1, 634));
  add("xf_lf100", xf(-7.8, 0.3, 100));
  add("xf_lf20000", xf(-7.8, 0.3, 20000));

  // ---- Fifteen Band PEQ ----
  const peqCase = (id, bands, mg = 0) => {
    const p = {
      frequencies: [], gains: [], qValues: [], filterTypes: [], enabledBands: [], masterGain: mg,
    };
    for (let b = 0; b < 15; b++) {
      const d = bands[b];
      p.frequencies.push(d ? d.f : 1000);
      p.gains.push(d ? d.g : 0);
      p.qValues.push(d ? d.q : 1);
      p.filterTypes.push(d ? d.t : "peaking");
      p.enabledBands.push(!!d);
    }
    add(id, [{ id: "p", type: "FifteenBandPEQ", channel: "all", parameters: p }]);
  };
  peqCase("peq_alltypes", [
    { t: "peaking", f: 80, g: 6, q: 1 }, { t: "lowShelf", f: 200, g: -6, q: 5 },
    { t: "peaking", f: 500, g: 3, q: 2 }, { t: "highShelf", f: 2000, g: 6, q: 5 },
    { t: "lowPass", f: 4000, g: 0, q: 0.707 }, { t: "highPass", f: 60, g: 0, q: 0.707 },
    { t: "bandPass", f: 1000, g: 0, q: 3 }, { t: "notch", f: 3000, g: 0, q: 4 },
  ], 3);
  peqCase("peq_shelfq", [{ t: "lowShelf", f: 100, g: 6, q: 5 }, { t: "highShelf", f: 8000, g: 6, q: 5 }]);
  peqCase("peq_mgonly", [], -6);
  peqCase("peq_15pk", Array.from({ length: 15 }, (_, b) => ({
    t: "peaking", f: 32 * Math.pow(2, b * 0.66), g: (b % 2 ? -1 : 1) * (2 + b), q: 0.5 + b * 0.3,
  })));

  // ---- IR Reverb (app-pinned modes; real AS-043 BRIR asset) ----
  let irAsset = null;
  const needIr = cases.length >= 0;
  const etaInfo = needIr ? await buildEffetuneIrEta(mod.encodeEta1, fs) : null;
  if (!etaInfo) throw new Error("IR asset unavailable (is a BRIR loaded?)");
  irAsset = etaInfo.eta;
  const irCase = (id, params) => add(id, [{
    id: "ir", type: "IRReverb", channel: "all",
    assets: { impulseResponse: "app-brir" },
    parameters: Object.assign({
      channelMode: "automatic", latency: 1024, convolutionRate: "full",
      wetLevel: 0, dryEnabled: false, dryLevel: 0, preDelay: 0,
    }, params),
  }], { len: 65536, ir: true });
  for (const lt of [0, 128, 256, 512, 1024]) irCase(`ir_lt${lt}`, { latency: lt });
  irCase("ir_wetm15_dry0", { wetLevel: -15, dryEnabled: true, dryLevel: 0 });
  irCase("ir_wetm96", { wetLevel: -96 });
  irCase("ir_pd10", { preDelay: 10 });

  // ---- Full app chain: factory preset + BRIR ----
  const converted = pipelineToEffetuneChain(state.preset, true);
  if (converted) {
    add("full_chain_impulse", converted.doc.chain, { len: 65536, ir: true });
    add("full_chain_noise", converted.doc.chain, { len: 96000, signal: "noise", ir: true });
  }

  const b64 = (f32) => {
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let bin = "";
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return btoa(bin);
  };

  const render = async (c) => {
    const ctx = new OfflineAudioContext(2, c.len, fs);
    const node = await mod.EffeTuneNode.create(ctx, { version: 1, chain: c.chain }, {
      channels: 2, seed: 0,
      assetResolver: async () => (c.ir ? irAsset : undefined),
    });
    const latency = node.latencySamples || 0;
    const buf = ctx.createBuffer(2, c.len, fs);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      if (c.signal === "impulse") d[IMPULSE_AT] = 1.0;
      else {
        let seed = 1234567 + ch * 7919;
        for (let i = 0; i < c.len; i++) {
          seed = (seed * 1103515245 + 12345) & 0x7fffffff;
          d[i] = (seed / 0x40000000 - 1) * 0.3;
        }
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(node);
    node.connect(ctx.destination);
    src.start(0);
    const rendered = await ctx.startRendering();
    node.close();
    const chans = [rendered.getChannelData(0), rendered.getChannelData(1)];
    // Joint tail trim at -140 dB (impulse probes are <= 1.0 peak input).
    let last = 0;
    for (const a of chans) {
      for (let i = a.length - 1; i >= 0; i--) {
        if (Math.abs(a[i]) > 1e-7) { if (i + 1 > last) last = i + 1; break; }
      }
    }
    const frames = Math.min(chans[0].length, Math.max(4096, last + 128));
    const out = [];
    for (const a of chans) {
      const t = new Float32Array(frames);
      t.set(a.subarray(0, frames));
      out.push(b64(t));
    }
    let peak = 0;
    for (const a of chans) for (let i = 0; i < a.length; i++) peak = Math.max(peak, Math.abs(a[i]));
    return { latency, frames, ch: out, peak, chain: c.chain, signal: c.signal, len: c.len };
  };

  const results = {};
  for (const c of cases) results[c.id] = await render(c);
  return { results, irChannels: [etaInfo.channels[0], etaInfo.channels[1], etaInfo.channels[2], etaInfo.channels[3]].map(b64), irFrames: etaInfo.frames };
}
"""

LOAD_BRIR_JS = r"""
async (brirName) => {
  const resp = await fetch(encodeURI('test_suite/' + brirName));
  const buf = await resp.arrayBuffer();
  await handleBrirFiles([new File([buf], brirName, { type: 'audio/wav' })]);
  return { loaded: state.brirLoaded, chans: state.brirRawChannels ? state.brirRawChannels.length : 0 };
}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    wavs = sorted(f for f in os.listdir(BRIR_GLOB_DIR) if f.endswith(".wav") and f.startswith("BRIR"))
    if not wavs:
        print("FAIL: no reference BRIR in test_suite/")
        return 1
    brir_name = wavs[0]
    print(f"reference BRIR: {brir_name}")

    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    errors = []
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=[
                "--autoplay-policy=no-user-gesture-required",
            ])
            page = browser.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.evaluate("loadFactoryPreset()")
            page.wait_for_timeout(1200)
            loaded = page.evaluate(LOAD_BRIR_JS, brir_name)
            page.wait_for_timeout(1500)
            if not loaded or not loaded["loaded"]:
                print("FAIL: BRIR did not load")
                return 1
            print(f"BRIR loaded: {loaded}")
            t0 = time.time()
            captured = page.evaluate(CAPTURE_JS)
            results = captured["results"]
            print(f"captured {len(results)} cases in {time.time() - t0:.1f}s")
            browser.close()
    finally:
        server.terminate()

    if errors:
        print("pageerrors:", errors[:3])
        return 1

    meta = {
        "vendor": "@effetune/dsp 0.23.0",
        "sampleRate": 48000,
        "impulseAt": 2048,
        "noiseSeed": "1234567 + ch*7919, xorshift-free LCG (1103515245/12345), amp 0.3",
        "trim": "-140 dB joint, min 4096 frames, +128 margin",
        "brir": brir_name,
        "irFrames": captured["irFrames"],
        "irChannels": captured["irChannels"],
        "captured": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    doc = {"meta": meta, "cases": results}
    with open(args.out, "w") as f:
        json.dump(doc, f)
    size = os.path.getsize(args.out)
    print(f"wrote {args.out} ({size / 1e6:.2f} MB)")
    for cid, c in results.items():
        print(f"  {cid:22s} latency={c['latency']:5d} frames={c['frames']:6d} peak={c['peak']:.3g}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
