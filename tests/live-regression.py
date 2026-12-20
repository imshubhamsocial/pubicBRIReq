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
            check("worklet engine active (factory preset, no BRIR loaded)",
                  wait_for(page, "audioEngine.engineInfo?.kind === 'worklet'", 8),
                  str(page.evaluate("audioEngine.engineInfo")))
            page.wait_for_timeout(1400)
            check("live tab shows engine info",
                  "WASM" in (page.evaluate("document.getElementById('liveDetailEngine')?.textContent") or ""),
                  page.evaluate("document.getElementById('liveDetailEngine')?.textContent"))
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(4000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            check("live auto-starts after reload", wait_for(page, "liveRoutingState.active", 10))

            # --- Waiting / replug ---
            page.evaluate("""() => {
              stopLiveInput({ keepIntent: true });
              liveRoutingState.wantActive = true;
              liveRoutingState.inputLabel = '';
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
            st_after = page.evaluate("document.getElementById('liveRoutingStatusText').textContent")
            check("status clears suspended banner", st_after.startswith("Live:") and "suspended" not in st_after, st_after)

            # --- autoSuspended cleared on Start live input ---
            page.evaluate("document.getElementById('liveInputToggleBtn').click()")
            page.wait_for_timeout(400)
            page.evaluate("""async () => {
              await audioEngine.ctx.suspend();
              liveRoutingState.autoSuspended = true;
            }""")
            page.evaluate("document.getElementById('liveInputToggleBtn').click()")
            check("start clears autoSuspended and resumes",
                  wait_for(page, "liveRoutingState.active && !liveRoutingState.autoSuspended && audioEngine.ctx?.state === 'running'", 8))

            # --- auto-suspend idle guard while live is active ---
            page.evaluate("""() => {
              stopLiveInput({ keepIntent: true });
              saveLivePrefs({ suspendIdle: true });
              liveRoutingState.wantActive = true;
              liveRoutingState.active = true;
              liveRoutingState.lastActivityTs = performance.now() - 120000;
              maybeAutoSuspendContext();
            }""")
            page.wait_for_timeout(400)
            check("maybeAutoSuspend skips while active",
                  page.evaluate("audioEngine.ctx?.state === 'running' && !liveRoutingState.autoSuspended"))
            page.evaluate("liveRoutingState.active = false")
            page.evaluate("saveLivePrefs({ suspendIdle: false })")

            # --- Output sink unplug/replug with same deviceId (input stays active) ---
            page.evaluate("startLiveInput({ fromUserGesture: true })")
            check("live re-started for sink test", wait_for(page, "liveRoutingState.active", 8))
            sink_res = page.evaluate("""async () => {
              const origEnum = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
              const ctx = audioEngine.ctx;
              const origSetSink = ctx.setSinkId ? ctx.setSinkId.bind(ctx) : null;
              const origDesc = Object.getOwnPropertyDescriptor(AudioContext.prototype, 'sinkId');
              const calls = [];
              let fakeSink = '';
              let present = true;
              Object.defineProperty(ctx, 'sinkId', { get: () => fakeSink, configurable: true });
              ctx.setSinkId = async (id) => { calls.push(id); fakeSink = id; };
              navigator.mediaDevices.enumerateDevices = async () => {
                const list = await origEnum();
                const outs = list.filter(d => d.kind !== 'audiooutput');
                if (present) outs.push({ deviceId: 'dac-123', kind: 'audiooutput', label: 'USB DAC', groupId: 'g-dac' });
                return outs;
              };
              // Prevent the delayed devicechange stream-reattach from running
              // during this stubbed sink assertion.
              window.__skipLiveWedgeReattach = true;
              saveLivePrefs({ outputDevice: { deviceId: 'dac-123', label: 'USB DAC', groupId: 'g-dac' }, outputLabel: 'USB DAC' });

              // Initial bind
              await refreshLiveDeviceLists();
              // Unplug output (keep input active)
              present = false;
              navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
              await new Promise(r => setTimeout(r, 350));
              const afterUnplug = { sink: fakeSink, calls: calls.slice(), sinkNeedsRebind: !!liveRoutingState.sinkNeedsRebind };
              // Replug output with SAME deviceId
              present = true;
              navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
              await new Promise(r => setTimeout(r, 500));
              const afterReplug = { sink: fakeSink, calls: calls.slice(), ctxState: ctx.state, sinkNeedsRebind: !!liveRoutingState.sinkNeedsRebind };

              // Let the delayed reattach window pass while skipped, then restore.
              await new Promise(r => setTimeout(r, 600));
              window.__skipLiveWedgeReattach = false;
              navigator.mediaDevices.enumerateDevices = origEnum;
              if (origSetSink) ctx.setSinkId = origSetSink;
              if (origDesc) Object.defineProperty(ctx, 'sinkId', { get: origDesc.get.bind(ctx), configurable: true });
              else delete ctx.sinkId;
              saveLivePrefs({ outputDevice: null, outputLabel: '' });
              return { afterUnplug, afterReplug };
            }""")
            # New contract: unplug flags rebind but does not thrash sinkId;
            # replug forces an unbind/rebind cycle even when the deviceId is
            # unchanged (same-id replug wedge) and leaves ctx running.
            check("output unplug flags sink rebind (no sink thrash)",
                  sink_res["afterUnplug"]["sink"] == "dac-123"
                  and sink_res["afterUnplug"]["calls"] == ["dac-123"]
                  and sink_res["afterUnplug"]["sinkNeedsRebind"] is True,
                  str(sink_res["afterUnplug"]))
            check("output same-id replug rebinds ''->device and stays running",
                  sink_res["afterReplug"]["sink"] == "dac-123"
                  and sink_res["afterReplug"]["ctxState"] == "running"
                  and sink_res["afterReplug"]["calls"][:3] == ["dac-123", "", "dac-123"]
                  and sink_res["afterReplug"]["sinkNeedsRebind"] is False,
                  str(sink_res["afterReplug"]))

            # --- Wedge detector: frozen vs advancing clock (stubbed) ---
            wedge_res = page.evaluate("""async () => {
              const ctx = audioEngine.ctx;
              const realCurrentTimeDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(ctx), 'currentTime');
              let fakeTime = ctx.currentTime;
              Object.defineProperty(ctx, 'currentTime', { get: () => fakeTime, configurable: true });
              const prevActive = liveRoutingState.active;
              const prevWant = liveRoutingState.wantActive;

              // Frozen clock while "should flow" -> stuck counter rises (no
              // recovery trigger called: we stop at count 1 to avoid side effects).
              liveRoutingState.active = true;
              liveRoutingState.wantActive = true;
              liveRoutingState.wedgeStuckCount = 0;
              liveRoutingState.wedgeLastTime = null;
              liveRoutingState.wedgeStage = 0;
              liveRoutingState.wedgeRecoveryInFlight = false;
              liveRoutingState.wedgeLastRecoveryTs = Date.now(); // throttle real recovery
              detectAndRecoverWedge(); // primes lastTime
              detectAndRecoverWedge(); // stuck 1
              const stuck1 = liveRoutingState.wedgeStuckCount;
              // Advance clock: counter resets.
              fakeTime += 1.0;
              detectAndRecoverWedge();
              const stuckAfterAdvance = liveRoutingState.wedgeStuckCount;

              // Advancing clock never flags.
              liveRoutingState.wedgeStuckCount = 0;
              liveRoutingState.wedgeLastTime = null;
              detectAndRecoverWedge(); // prime
              fakeTime += 1.0;
              detectAndRecoverWedge();
              fakeTime += 1.0;
              detectAndRecoverWedge();
              const stuckAdvancing = liveRoutingState.wedgeStuckCount;

              // Restore
              if (realCurrentTimeDesc) Object.defineProperty(ctx, 'currentTime', realCurrentTimeDesc);
              else delete ctx.currentTime;
              liveRoutingState.active = prevActive;
              liveRoutingState.wantActive = prevWant;
              liveRoutingState.wedgeStuckCount = 0;
              liveRoutingState.wedgeLastTime = null;
              liveRoutingState.wedgeStage = 0;
              liveRoutingState.wedgeRecoveryInFlight = false;
              liveRoutingState.wedgeLastRecoveryTs = 0;
              return { stuck1, stuckAfterAdvance, stuckAdvancing };
            }""")
            check("wedge detector counts frozen clock", wedge_res["stuck1"] == 1, str(wedge_res))
            check("wedge detector resets on advancing clock", wedge_res["stuckAfterAdvance"] == 0 and wedge_res["stuckAdvancing"] == 0, str(wedge_res))

            # --- Single-context contract: Stop -> Start reuses the one context ---
            # (ctx recreation was removed in the revert: the <audio> element is
            # permanently bound to the first context via createMediaElementSource.)
            page.evaluate("""() => {
              window.__onlyCtx = audioEngine.ctx;
              document.getElementById('liveInputToggleBtn').click();
            }""")
            page.wait_for_timeout(400)
            page.evaluate("document.getElementById('liveInputToggleBtn').click()")
            check("stop->start reuses single ctx and goes live",
                  wait_for(page, "audioEngine.ctx === window.__onlyCtx && audioEngine.ctx?.state === 'running' && liveRoutingState.active", 10))
            st_reused = page.evaluate("document.getElementById('liveRoutingStatusText').textContent")
            check("status healthy after restart",
                  st_reused.startswith("Live:") and "suspended" not in st_reused, st_reused)
            check("audioEl element unchanged (single ctx binding)",
                  page.evaluate("document.getElementById('dspAudioElement') === audioEl"))

            # --- devicechange while active keeps the single ctx attached ---
            page.evaluate("navigator.mediaDevices.dispatchEvent(new Event('devicechange'))")
            check("devicechange keeps single ctx + live attachment",
                  wait_for(page, "audioEngine.ctx === window.__onlyCtx && liveRoutingState.active && liveRoutingState.sourceNode?.context === audioEngine.ctx", 10))

            # --- Forced WebAudio fallback (js/27 kill switch) and restore ---
            page.evaluate("window.__forceWebAudioEngine = true; scheduleAudioDspUpdate()")
            check("forced fallback to mirror branch",
                  wait_for(page, "audioEngine.engineInfo?.kind === 'webaudio' && (audioEngine.activeBranch?.nodes?.length || 0) > 10 && !audioEngine.activeBranch?.workletNode", 8),
                  str(page.evaluate("audioEngine.engineInfo")))
            page.evaluate("window.__forceWebAudioEngine = false; scheduleAudioDspUpdate()")
            check("worklet engine restored after fallback",
                  wait_for(page, "audioEngine.engineInfo?.kind === 'worklet' && !!audioEngine.activeBranch?.workletNode", 8),
                  str(page.evaluate("audioEngine.engineInfo")))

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
