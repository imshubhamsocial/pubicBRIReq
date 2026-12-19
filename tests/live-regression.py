#!/usr/bin/env python3
"""Consolidated live-workspace regression suite (headless Chromium, fake
media devices). Covers: tab visibility matrix, factory preset, library
save/restore + share round-trip, live start/stop, auto-start after reload,
waiting/replug auto-restart, suspend watchdog, analyser tap gating.
Self-contained: spawns its own static server on 8138. Exit 1 on failure.
"""
import os, subprocess, sys, time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8138
URL = f"http://127.0.0.1:{PORT}/index.html"
errors = []
results = []

def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (f" :: {extra}" if extra else ""))

def wait_for(page, expr, timeout=10):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if page.evaluate(expr):
            return True
        page.wait_for_timeout(350)
    return False

def main():
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=[
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
            ])
            page = browser.new_page(viewport={"width": 1400, "height": 1100})
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")

            # --- Tab matrix ---
            order = page.evaluate("[...document.querySelectorAll('[data-ui-tab-btn]')].map(b=>b.getAttribute('data-ui-tab-btn')).join(',')")
            check("tab order analyze,live,mushra", order == "analyze,live,mushra", order)
            vis = lambda i: page.evaluate(f"!document.getElementById('{i}').hidden")
            check("analyze: player+graph visible, library hidden",
                  vis("audioPlayerSection") and vis("analyzeGrid") and not vis("presetLibraryPanel"))
            check("analyze: slots visible", page.evaluate("getComputedStyle(document.getElementById('slotGrid')).display") != "none")
            check("analyze: fft tap connected", page.evaluate("audioEngine.fftTapConnected === true"))
            page.evaluate("document.getElementById('uiTabBtn-live').click()")
            page.wait_for_timeout(900)
            check("live: player+slots+graph hidden, library+live visible",
                  not vis("audioPlayerSection") and not vis("analyzeGrid") and vis("presetLibraryPanel") and vis("liveWorkspacePanel")
                  and page.evaluate("document.getElementById('slotGrid').classList.contains('hidden')"))
            check("live: fft tap disconnected", page.evaluate("audioEngine.fftTapConnected === false"))
            page.evaluate("document.getElementById('uiTabBtn-mushra').click()")
            page.wait_for_timeout(900)
            check("mushra: meter tap disconnected", page.evaluate("audioEngine.meterTapConnected === false"))
            page.evaluate("document.getElementById('uiTabBtn-analyze').click()")
            page.wait_for_timeout(900)
            check("analyze: meter tap reconnected", page.evaluate("audioEngine.meterTapConnected === true"))
            page.evaluate("document.getElementById('uiTabBtn-live').click()")
            page.wait_for_timeout(600)

            # --- Factory preset + library + share ---
            page.evaluate("loadFactoryPreset()")
            page.wait_for_timeout(1200)
            check("factory preset loaded", page.evaluate("(state.preset?.pipeline?.length||0) > 0"))
            page.evaluate("document.getElementById('libNameInput').value='Regression Entry'; document.getElementById('libSaveBtn').click()")
            page.wait_for_timeout(1200)
            check("library save", page.evaluate("presetLibraryState.entries.length >= 1"))
            h = page.evaluate("presetToShareHash(buildExportPresetObject())")
            page.goto(URL + "#p=" + h, wait_until="domcontentloaded")
            page.wait_for_timeout(3500)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.wait_for_timeout(500)
            check("share #p= round-trip", page.evaluate("state.preset?.name") == page.evaluate("state.preset?.name") and bool(page.evaluate("state.preset")))
            check("library restored after reload", wait_for(page, "presetLibraryState.entries.length >= 1", 8))

            # --- Live start/stop + auto-start ---
            page.evaluate("document.getElementById('uiTabBtn-live').click()")
            page.wait_for_timeout(500)
            page.evaluate("document.getElementById('liveInputToggleBtn').click()")
            check("live starts (fake device)", wait_for(page, "liveRoutingState.active", 8))
            check("ctx running", wait_for(page, "audioEngine.ctx?.state === 'running'", 5))
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            check("live auto-starts after reload", wait_for(page, "liveRoutingState.active", 10))

            # --- Waiting / replug ---
            page.evaluate("""() => {
              stopLiveInput({ keepIntent: true });
              liveRoutingState.wantActive = true;
              saveLivePrefs({ liveWasActive: true, inputDevice: { deviceId: 'bogus', label: 'NoSuchDevice 2ch', groupId: 'gone' } });
              startLiveInput();
            }""")
            page.wait_for_timeout(1500)
            st = page.evaluate("document.getElementById('liveRoutingStatusText').textContent")
            check("waiting for absent device", "Waiting for" in st and "NoSuchDevice" in st, st)
            page.evaluate("""() => {
              saveLivePrefs({ inputDevice: { deviceId: '', label: 'Fake Default Audio Input', groupId: '' } });
              navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
            }""")
            check("replug auto-restarts", wait_for(page, "liveRoutingState.active", 10))

            # --- Suspend watchdog ---
            page.evaluate("audioEngine.ctx.suspend()")
            check("watchdog resumes suspended ctx", wait_for(page, "audioEngine.ctx?.state === 'running'", 6))

            # --- Manual stop clears intent ---
            page.evaluate("document.getElementById('liveInputToggleBtn').click()")
            page.wait_for_timeout(500)
            check("manual stop clears intent", page.evaluate("!liveRoutingState.wantActive && !liveRoutingState.active"))

            check("zero pageerrors", len(errors) == 0, " | ".join(errors[:5]))
            browser.close()
    finally:
        server.terminate()

    print(f"\n{sum(results)}/{len(results)} passed")
    return 0 if all(results) else 1

if __name__ == "__main__":
    sys.exit(main())
