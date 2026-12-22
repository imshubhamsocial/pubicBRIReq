#!/usr/bin/env python3
"""Whole-process CPU and memory usage for the app's active DSP engine.

Runs a fixed scenario (factory preset + reference BRIR, template track playing
for --seconds) and reports, for the browser session:
  - per-process CPU time delta (SystemInfo.getProcessInfo, browser target)
    as % of one core over the window
  - resident set size (RSS) of the renderer/GPU/browser processes at the end
  - page JS heap

Run it in two trees to compare engines (the engine under test is whatever the
served tree wires up). Self-contained: spawns its own static server on 8155.
"""
import argparse, json, os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8155
URL = f"http://127.0.0.1:{PORT}/index.html"


def process_rss_kb(pid):
    try:
        out = subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)], text=True).strip()
        return int(out) if out else None
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=15.0)
    ap.add_argument("--out", default=None)
    ap.add_argument("--no-play", action="store_true")
    args = ap.parse_args()

    wavs = sorted(f for f in os.listdir(os.path.join(ROOT, "test_suite"))
                  if f.endswith(".wav") and f.startswith("BRIR"))
    brir_name = wavs[0]
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=[
                "--autoplay-policy=no-user-gesture-required",
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
            ])
            page = browser.new_page()
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.evaluate("loadFactoryPreset()")
            page.wait_for_timeout(1500)
            page.evaluate("""async (brirName) => {
              const resp = await fetch(encodeURI('test_suite/' + brirName));
              const buf = await resp.arrayBuffer();
              await handleBrirFiles([new File([buf], brirName, { type: 'audio/wav' })]);
            }""", brir_name)
            page.wait_for_timeout(2500)
            if not args.no_play:
                page.evaluate("toggleAudioPlayPause()")
            page.wait_for_timeout(2000)
            engine = page.evaluate("audioEngine.engineInfo && JSON.stringify(audioEngine.engineInfo)")
            playing = page.evaluate("!audioEl.paused")

            bcdp = browser.new_browser_cdp_session()
            before = {p["id"]: p for p in bcdp.send("SystemInfo.getProcessInfo")["processInfo"]}
            t0 = time.time()
            time.sleep(args.seconds)
            wall = time.time() - t0
            after = {p["id"]: p for p in bcdp.send("SystemInfo.getProcessInfo")["processInfo"]}

            procs = []
            for pid, a in after.items():
                b = before.get(pid)
                if not b:
                    continue
                cpu = max(0.0, a["cpuTime"] - b["cpuTime"])
                procs.append({
                    "type": a["type"], "pid": pid,
                    "cpuSeconds": round(cpu, 3),
                    "corePercent": round(100.0 * cpu / wall, 2),
                    "rssKb": process_rss_kb(pid),
                })
            js_heap = page.evaluate("performance.memory ? performance.memory.usedJSHeapSize : null")
            result = {
                "engine": json.loads(engine) if engine else None,
                "playing": playing,
                "wallSeconds": round(wall, 2),
                "processes": procs,
                "jsHeapBytes": js_heap,
                "totalCorePercent": round(sum(x["corePercent"] for x in procs), 2),
            }
            browser.close()
    finally:
        server.terminate()

    print(json.dumps(result, indent=2))
    if args.out:
        with open(args.out, "w") as f:
            json.dump(result, f, indent=2)
    return 0


if __name__ == "__main__":
    sys.exit(main())
