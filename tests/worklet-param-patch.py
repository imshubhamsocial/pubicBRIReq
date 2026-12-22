#!/usr/bin/env python3
"""Live parameter-patch equivalence for the briq worklet engine.

Builds a worklet branch from the factory preset, patches a continuous
parameter in place through BriqNode.setParam (the knob-drag fast path), and
compares the render against a branch built directly with the patched preset.
Also checks that a patched node stays in the worklet engine (no rebuild).

Self-contained: spawns its own static server on 8150.
"""
import argparse, glob, json, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8150
URL = f"http://127.0.0.1:{PORT}/index.html"

PATCH_JS = r"""
async () => {
  const fs = 48000, len = fs;
  const mkSrc = (ctx) => {
    const b = ctx.createBuffer(2, len, fs);
    let seed = 987654;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x40000000) - 1; };
    for (let c = 0; c < 2; c++) { const d = b.getChannelData(c); for (let i = 0; i < len; i++) d[i] = rnd() * 0.3; }
    const src = ctx.createBufferSource(); src.buffer = b; return src;
  };
  const render = async (ctx, branch) => {
    const src = mkSrc(ctx);
    src.connect(branch.input);
    branch.output.gain.value = 1.0;
    branch.output.connect(ctx.destination);
    src.start(0);
    const r = await ctx.startRendering();
    branch.workletNode?.close();
    return [r.getChannelData(0), r.getChannelData(1)];
  };
  const residual = (A, B, skip) => {
    let ss = 0, bs = 0, mx = 0;
    for (let c = 0; c < 2; c++) {
      for (let i = skip; i < len; i++) {
        const d = B[c][i] - A[c][i];
        ss += d * d; bs += B[c][i] * B[c][i]; mx = Math.max(mx, Math.abs(d));
      }
    }
    return { relDb: ss > 0 ? 20 * Math.log10(Math.sqrt(ss / bs)) : -Infinity, maxAbs: mx };
  };

  // Scenario 1 (gated): stateless Volume op, patched in place vs rebuilt.
  const volPreset = { name: "patch-vol", pipeline: [{ name: "Volume", enabled: true, parameters: { vl: -5 } }] };
  const volPatched = structuredClone(volPreset);
  volPatched.pipeline[0].parameters.vl = -13.5;
  const ctxA = new OfflineAudioContext(2, len, fs);
  const branchA = await tryBuildWorkletBranch(ctxA, volPreset, null, { bypassBrir: true });
  if (!branchA) return { error: "worklet branch unavailable" };
  await branchA.workletNode.setParam("s0", "volume", -13.5);
  const A = await render(ctxA, branchA);
  const ctxB = new OfflineAudioContext(2, len, fs);
  const branchB = await tryBuildWorkletBranch(ctxB, volPatched, null, { bypassBrir: true });
  if (!branchB) return { error: "worklet branch unavailable (B)" };
  const B = await render(ctxB, branchB);
  const simple = residual(A, B, len >> 1);
  const engineAfter = JSON.stringify(audioEngine.engineInfo);

  // Scenario 2 (informational): full factory chain + BRIR, tail convergence.
  const full = structuredClone(state.preset);
  const volIdx = full.pipeline.findIndex((s) => s.name === "Volume");
  const fullPatched = structuredClone(full);
  fullPatched.pipeline[volIdx].parameters.vl = (full.pipeline[volIdx].parameters.vl || 0) - 8.5;
  const ctxC = new OfflineAudioContext(2, len, fs);
  const branchC = await tryBuildWorkletBranch(ctxC, full);
  if (!branchC) return { error: "worklet branch unavailable (C)" };
  await branchC.workletNode.setParam(`s${volIdx}`, "volume", fullPatched.pipeline[volIdx].parameters.vl);
  const C = await render(ctxC, branchC);
  const ctxD = new OfflineAudioContext(2, len, fs);
  const branchD = await tryBuildWorkletBranch(ctxD, fullPatched);
  if (!branchD) return { error: "worklet branch unavailable (D)" };
  const D = await render(ctxD, branchD);
  const fullRes = residual(C, D, len >> 1);

  return {
    volumeId: "s0", newVolume: -13.5,
    engineAfter,
    simple, fullRes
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


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-residual-db-rel", type=float, default=-80.0)
    ap.add_argument("--max-abs-diff", type=float, default=1e-6)
    args = ap.parse_args()

    wavs = sorted(f for f in os.listdir(os.path.join(ROOT, "test_suite"))
                  if f.endswith(".wav") and f.startswith("BRIR"))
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
            page.evaluate("loadFactoryPreset()")
            page.wait_for_timeout(1200)
            page.evaluate(LOAD_JS, brir_name)
            page.wait_for_timeout(1500)
            res = page.evaluate(PATCH_JS)
            browser.close()
    finally:
        server.terminate()

    if errors:
        print("pageerrors:", errors[:3])
        return 1
    if res.get("error"):
        print("FAIL:", res["error"])
        return 1
    print(f"patched {res['volumeId']}.volume = {res['newVolume']}")
    print(f"engine after: {res['engineAfter']}")
    print(f"volume-only tail: rel={res['simple']['relDb']:.1f} dB maxAbs={res['simple']['maxAbs']:.3e}")
    print(f"full-chain tail (informational, state history decays): "
          f"rel={res['fullRes']['relDb']:.1f} dB maxAbs={res['fullRes']['maxAbs']:.3e}")
    if "worklet" not in json.loads(res["engineAfter"]).get("kind", ""):
        print("FAIL: engine left the worklet path after patch")
        return 1
    if res["simple"]["relDb"] > args.max_residual_db_rel:
        print("FAIL: patched render differs from rebuilt render")
        return 1
    if res["simple"]["maxAbs"] > args.max_abs_diff:
        print("FAIL: max abs diff above gate")
        return 1
    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
