#!/usr/bin/env python3
"""Atmos player tab regression (headless Chromium).

Covers: playlist import + metadata/artwork probing from MP4 slices, now-playing
details, named-playlist CRUD and shared track pool, transport (play/pause/seek
while paused/stop), repeat/shuffle state, speaker mixer (solo, mute, mute all,
unmute all, mute-wins-over-solo), and the Atmos room selector linked to the
BRIR & Calibration room selection.
Self-contained: spawns its own static server on 8139. Exit 1 on failure.
"""
import os
import subprocess
import sys
import time
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = 8139
URL = f"http://127.0.0.1:{PORT}/index.html"
FILES = [
    "test_suite/aespa - Drama.m4a",
    "test_suite/St. Vincent - Down [Explicit].m4a",
    "test_suite/St. Vincent - Pay Your Way In Pain.m4a",
    "test_suite/St. Vincent - Live In The Dream.m4a",
]
OUT = os.environ.get("ATMOS_SHOTS", "/tmp/atmos-shots")
errors = []
results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + (f" :: {extra}" if extra else ""))


def wait_for(page, expr, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if page.evaluate(expr):
            return True
        page.wait_for_timeout(300)
    return False


def main():
    os.makedirs(OUT, exist_ok=True)
    server = subprocess.Popen(
        [sys.executable, "-m", "http.server", str(PORT), "--bind", "127.0.0.1"],
        cwd=ROOT, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1.0)
        with sync_playwright() as p:
            browser = p.chromium.launch(headless=True, args=["--autoplay-policy=no-user-gesture-required"])
            page = browser.new_page(viewport={"width": 1500, "height": 1400})
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: d.accept("Test List"))

            # Hermetic: only the static server + the Tailwind CDN runtime.
            def route(r):
                u = r.request.url
                if u.startswith("http://127.0.0.1") or u.startswith("http://localhost"):
                    return r.continue_()
                if "cdn.tailwindcss.com" in u:
                    return r.continue_()
                return r.abort()
            page.route("**/*", route)

            page.goto(URL, wait_until="domcontentloaded")
            page.wait_for_timeout(3000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.wait_for_timeout(400)
            page.evaluate("document.getElementById('uiTabBtn-atmos').click()")
            page.wait_for_timeout(900)

            check("atmos tab visible", page.evaluate("!document.getElementById('atmosSection').hidden"))
            check("12 speaker rows", page.evaluate("document.querySelectorAll('#atmosChannelRows [data-atmos-row]').length") == 12)
            check("12 solo + 12 mute buttons",
                  page.evaluate("document.querySelectorAll('#atmosChannelRows .atmosSoloBtn').length") == 12
                  and page.evaluate("document.querySelectorAll('#atmosChannelRows .atmosMuteBtn').length") == 12)
            check("room selector populated", page.evaluate("document.getElementById('atmosRoomSelect').options.length") > 3,
                  str(page.evaluate("document.getElementById('atmosRoomSelect').options.length")))
            check("room selector defaults to BRIR tab room",
                  page.evaluate("document.getElementById('atmosRoomSelect').value === document.getElementById('ashSpaceSelect').value"))
            check("album art is large on desktop",
                  page.evaluate("document.getElementById('atmosAlbumArtWrap').getBoundingClientRect().width >= 240"),
                  str(page.evaluate("document.getElementById('atmosAlbumArtWrap').getBoundingClientRect().width")))
            check("technical details collapsed by default",
                  page.evaluate("!document.querySelector('#atmosSection details').open"))
            check("one default playlist", page.evaluate("document.getElementById('atmosPlaylistSelect').options.length") == 1)
            check("2.0 layout offered", page.evaluate("[...document.getElementById('atmosLayoutSelect').options].some(o => o.value === '2.0')"))
            check("dialnorm select present", page.evaluate("!!document.getElementById('atmosDialnormSelect') && document.getElementById('atmosDialnormSelect').options.length === 2"))
            check("decoder policy controls present", page.evaluate("""
              !!document.getElementById('atmosDrcSelect') && !!document.getElementById('atmosValidationSelect')
              && !!document.getElementById('atmosOamdTrimSelect') && !!document.getElementById('atmosDecoderStats')
            """))
            check("numeric text fields are compact", page.evaluate("document.getElementById('atmosPreampInput').getBoundingClientRect().width") <= 80,
                  str(page.evaluate("document.getElementById('atmosPreampInput').getBoundingClientRect().width")))
            initial_ash_room = page.evaluate("document.getElementById('ashSpaceSelect').value")

            # --- Bridge equivalence: default policies via the new config export
            # must be bit-identical to the legacy speaker-layout create path.
            equiv = page.evaluate("""(async () => {
              const wasmBytes = await (await fetch('vendor/openjoc/openjoc.wasm?v=equiv' + Date.now())).arrayBuffer();
              const { instance } = await WebAssembly.instantiate(wasmBytes, { env: { openjoc_wasm_clock_now_ms: () => Date.now() } });
              const ex = instance.exports;
              const buf = await (await fetch('test_suite/aespa - Drama.m4a')).arrayBuffer();
              const d = atmosDemuxMp4(buf);
              const run = (create) => {
                const h = create();
                if (!h) return { err: 'create' };
                let hash = 2166136261 >>> 0, total = 0;
                for (const s of d.samples.slice(0, 24)) {
                  const ptr = ex.openjoc_wasm_alloc(s.bytes.length);
                  new Uint8Array(ex.memory.buffer, ptr, s.bytes.length).set(s.bytes);
                  const st = ex.openjoc_wasm_decoder_push_packet(h, ptr, s.bytes.length, -(2n ** 63n), 0);
                  ex.openjoc_wasm_dealloc(ptr, s.bytes.length);
                  if (st === -1) { ex.openjoc_wasm_decoder_destroy(h); return { err: 'decode' }; }
                  for (;;) {
                    if (ex.openjoc_wasm_decoder_receive_pcm(h) !== 1) break;
                    const pp = ex.openjoc_wasm_decoder_pcm_ptr(h);
                    const pl = ex.openjoc_wasm_decoder_pcm_len(h);
                    const u8 = new Uint8Array(ex.memory.buffer, pp, pl * 4);
                    for (let i = 0; i < u8.length; i++) { hash ^= u8[i]; hash = Math.imul(hash, 16777619) >>> 0; }
                    total += pl;
                    ex.openjoc_wasm_decoder_consume_pcm(h);
                  }
                }
                ex.openjoc_wasm_decoder_destroy(h);
                return { hash, total };
              };
              const legacy = run(() => ex.openjoc_wasm_decoder_create_with_speaker_layout(1, 3));
              const policy = run(() => ex.openjoc_wasm_decoder_create_with_speaker_config(1, 3, 1, 0, 0, 0, 0));
              return { legacy, policy, same: legacy.hash === policy.hash && legacy.total === policy.total && legacy.total > 0 };
            })()""")
            check("default policy config bit-identical to legacy create", equiv.get("same") is True, str(equiv))


            # --- Import + metadata probing ---
            page.set_input_files("#atmosFileInput", [os.path.join(ROOT, f) for f in FILES])
            ok = wait_for(page, "document.querySelectorAll('#atmosPlaylistTracks .atmosTrackRow').length === 4")
            check("4 tracks imported", ok)
            ok = wait_for(page, "document.getElementById('atmosNowAlbum').textContent.includes('4th Mini Album')")
            check("MP4 tag album read from moov", ok, page.evaluate("document.getElementById('atmosNowAlbum').textContent"))
            check("MP4 tag title", page.evaluate("document.getElementById('atmosNowTitle').textContent") == "Drama")
            check("tag artist", page.evaluate("document.getElementById('atmosNowArtist').textContent") == "aespa")
            check("tag genre", page.evaluate("document.getElementById('atmosNowAlbum').textContent.includes('International')"))
            ok = wait_for(page, "!document.getElementById('atmosAlbumArt').classList.contains('hidden')")
            check("cover art decoded", ok)
            check("codec detail", page.evaluate("[...document.querySelectorAll('#atmosTrackDetails dd')].some(d=>d.textContent.includes('E-AC-3'))"))
            check("bitrate detail", page.evaluate("[...document.querySelectorAll('#atmosTrackDetails dd')].some(d=>/kbps|Mbps/.test(d.textContent))"))
            check("sample rate detail", page.evaluate("[...document.querySelectorAll('#atmosTrackDetails dd')].some(d=>d.textContent.includes('48.0 kHz'))"))
            ok = wait_for(page, "[...document.querySelectorAll('#atmosPlaylistTracks .atmosTrackRow')].every(r=>!/--:--/.test(r.textContent))")
            check("durations probed for every track", ok)
            check("format chip", page.evaluate("document.getElementById('atmosNowChips').textContent.includes('MP4/M4A')"))

            # --- Playlist CRUD + shared pool ---
            page.evaluate("document.getElementById('atmosPlaylistNewBtn').click()")
            page.wait_for_timeout(300)
            check("new playlist created", page.evaluate("window.__atmosPlayer.playlists().length") == 2)
            check("new playlist active", page.evaluate("window.__atmosPlayer.activePlaylist()") == 2)
            page.set_input_files("#atmosFileInput", os.path.join(ROOT, FILES[0]))
            ok = wait_for(page, "window.__atmosPlayer.playlists()[1].tracks.length === 1")
            check("import into active playlist", ok)
            check("shared pool: same key in both playlists",
                  page.evaluate("window.__atmosPlayer.playlists()[0].tracks[0] === window.__atmosPlayer.playlists()[1].tracks[0]"))
            page.evaluate("document.getElementById('atmosPlaylistRenameBtn').click()")
            page.wait_for_timeout(300)
            check("rename playlist", page.evaluate("window.__atmosPlayer.playlists()[1].name") == "Test List")
            page.evaluate("document.getElementById('atmosPlaylistDeleteBtn').click()")
            page.wait_for_timeout(300)
            check("delete playlist", page.evaluate("window.__atmosPlayer.playlists().length") == 1)

            # --- Speaker mixer / 3D space ---
            check("3D speaker markers positioned", page.evaluate("""
              (() => {
                const el = document.querySelector('.atmosSpk3d[data-spk="FL"]');
                const st = document.getElementById('atmosSpeakerStage');
                return !!el && st.clientWidth > 100 && el.style.left !== '' && el.style.transform.includes('scale');
              })()
            """))
            check("speaker stage is tall", page.evaluate("document.getElementById('atmosSpeakerStage').clientHeight") >= 400,
                  str(page.evaluate("document.getElementById('atmosSpeakerStage').clientHeight")))
            check("solid torso mesh drawn", page.evaluate("document.querySelectorAll('#atmosSpeakerSvg polygon').length") >= 20,
                  str(page.evaluate("document.querySelectorAll('#atmosSpeakerSvg polygon').length")))
            check("empty objects hint shown", page.evaluate("!document.getElementById('atmosObjectHint').classList.contains('hidden')"))
            check("cards are opaque", page.evaluate("""
              (() => {
                const el = document.querySelector('#atmosSection .lg-subcard');
                const m = getComputedStyle(el).backgroundColor.match(/[\\d.]+/g).map(Number);
                return m.length === 4 && m[3] >= 0.8;
              })()
            """), page.evaluate("getComputedStyle(document.querySelector('#atmosSection .lg-subcard')).backgroundColor"))
            check("level bars stacked on the left", page.evaluate("""
              (() => {
                const panel = document.getElementById('atmosLevelPanel');
                const stage = document.getElementById('atmosSpeakerStage');
                const hint = [...stage.querySelectorAll('div')].find((d) => d.textContent.startsWith('drag to rotate'));
                const bars = panel.querySelectorAll('[data-atmos-meter]');
                if (bars.length !== 12 || !hint) return false;
                const pr = panel.getBoundingClientRect(), hr = hint.getBoundingClientRect(), sr = stage.getBoundingClientRect();
                return pr.left < sr.left + sr.width / 2 && pr.width <= hr.width && panel.querySelectorAll('[data-atmos-level-row]').length === 12;
              })()
            """))
            check("room shell and listener head drawn", page.evaluate("!!document.querySelector('#atmosSpeakerSvg polygon') && !!document.querySelector('#atmosSpeakerSvg ellipse')"))
            check("speaker cabinets drawn as 3D boxes", page.evaluate("document.querySelectorAll('#atmosSpeakerSvg .atmosCab').length") >= 12,
                  str(page.evaluate("document.querySelectorAll('#atmosSpeakerSvg .atmosCab').length")))
            before_pos = page.evaluate("document.querySelector('.atmosSpk3d[data-spk=\"SL\"]').style.left")
            box = page.locator("#atmosSpeakerStage").bounding_box()
            page.mouse.move(box["x"] + box["width"] * 0.1, box["y"] + box["height"] * 0.15)
            page.mouse.down()
            page.mouse.move(box["x"] + box["width"] * 0.4, box["y"] + box["height"] * 0.3, steps=6)
            page.mouse.up()
            after_pos = page.evaluate("document.querySelector('.atmosSpk3d[data-spk=\"SL\"]').style.left")
            check("drag rotates the 3D speaker space", before_pos != after_pos, f"{before_pos} -> {after_pos}")
            page.evaluate("document.getElementById('atmosResetViewBtn').click()")
            page.evaluate("document.querySelector('.atmosSpk3dLabel[data-spk=\"FR\"]').click()")
            check("speaker selection", page.evaluate("document.getElementById('atmosSelSpk').textContent") == "FR")
            page.evaluate("const g=document.getElementById('atmosSelGain'); g.value='3.5'; g.dispatchEvent(new Event('change'))")
            check("selected gain applies", page.evaluate("state.atmos.channels.FR.gainDb") == 3.5,
                  str(page.evaluate("state.atmos.channels.FR.gainDb")))
            page.evaluate("const g=document.getElementById('atmosSelGain'); g.value='0'; g.dispatchEvent(new Event('change'))")

            page.evaluate("document.querySelector('.atmosSoloBtn[data-spk=\"FL\"]').click()")
            check("solo pressed", page.evaluate("document.querySelector('.atmosSoloBtn[data-spk=\"FL\"]').getAttribute('aria-pressed')") == "true")
            check("solo dims other channel", page.evaluate("document.querySelector('[data-atmos-row=\"FR\"]').classList.contains('opacity-40')"))
            check("clear-solo button shown", page.evaluate("!document.getElementById('atmosClearSoloBtn').classList.contains('hidden')"))
            page.evaluate("document.querySelector('.atmosMuteBtn[data-spk=\"FL\"]').click()")
            check("mute wins over solo on same channel", page.evaluate("document.querySelector('[data-atmos-row=\"FL\"]').classList.contains('opacity-40')"))
            page.evaluate("document.getElementById('atmosClearSoloBtn').click()")
            check("clear solo", page.evaluate("[...document.querySelectorAll('.atmosSoloBtn')].every(b=>b.getAttribute('aria-pressed')==='false')"))
            page.evaluate("document.getElementById('atmosMuteAllBtn').click()")
            check("mute all", page.evaluate("[...document.querySelectorAll('.atmosMuteBtn')].every(b=>b.getAttribute('aria-pressed')==='true')"))
            page.evaluate("document.getElementById('atmosUnmuteAllBtn').click()")
            check("unmute all", page.evaluate("[...document.querySelectorAll('.atmosMuteBtn')].every(b=>b.getAttribute('aria-pressed')==='false')"))

            # --- Transport (test HRIRs: no listener fetch needed) ---
            page.evaluate("""
              const f = new Float32Array(12 * 2 * 256);
              for (let p = 0; p < 24; p++) for (let i = 0; i < 64; i++) f[p * 256 + i] = Math.exp(-i / 12) * (i % 2 ? -0.2 : 0.2);
              window.__upmix71.setTestHrirs(f);
            """)
            page.evaluate("document.querySelectorAll('#atmosPlaylistTracks .atmosTrackRow')[0].click()")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true", timeout=25)
            check("playback starts", ok, page.evaluate("document.getElementById('atmosStatusLine').textContent"))
            check("stage graph connected while playing", page.evaluate("window.__atmosPlayer.state().stageConnected") is True)
            check("stream rate reported", page.evaluate("window.__atmosPlayer.state().streamRate") == 48000)
            page.wait_for_timeout(1500)
            check("position advances", page.evaluate("window.__atmosPlayer.state().consumed") > 0,
                  str(page.evaluate("window.__atmosPlayer.state().consumed")))
            ok = wait_for(page, "document.getElementById('atmosDecoderStats').textContent.includes('Real-time factor')", timeout=8)
            check("decoder stats populated while playing", ok,
                  page.evaluate("document.getElementById('atmosDecoderStats').textContent")[:160])
            ok = wait_for(page, "[...document.querySelectorAll('#atmosLevelPanel [data-atmos-meter]')].some((m) => parseFloat(m.style.width) > 0)", timeout=8)
            check("speaker level meters respond", ok,
                  page.evaluate("[...document.querySelectorAll('#atmosLevelPanel [data-atmos-meter]')].map((m) => m.style.width).join(',')"))
            # These commercial E-AC-3 JOC tracks carry real OAMD: object_count is
            # only Some when OpenJOC parsed JOC metadata.
            check("JOC objects and complexity reported", page.evaluate("window.__atmosPlayer.state().playing && /JOC objects/.test(document.getElementById('atmosTrackDetails').textContent) && /Complexity/.test(document.getElementById('atmosTrackDetails').textContent)"),
                  page.evaluate("document.getElementById('atmosTrackDetails').textContent"))
            check("JOC codec chip", page.evaluate("document.getElementById('atmosNowChips').textContent.includes('E-AC-3 JOC')"))
            check("bed channel count from dec3", page.evaluate("[...document.querySelectorAll('#atmosTrackDetails dd')].some(d=>d.textContent.includes('6 (5.1)'))"),
                  page.evaluate("[...document.querySelectorAll('#atmosTrackDetails dd')].map(d=>d.textContent).join('|')"))

            # --- Prev / next while playing ---
            page.evaluate("document.getElementById('atmosNextBtn').click()")
            ok = wait_for(page, "document.getElementById('atmosNowTitle').textContent === 'Down [Explicit]'")
            check("next track selects", ok, page.evaluate("document.getElementById('atmosNowTitle').textContent"))
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true")
            check("next track autoplays", ok)
            page.evaluate("document.getElementById('atmosPrevBtn').click()")
            ok = wait_for(page, "document.getElementById('atmosNowTitle').textContent === 'Drama'")
            check("previous track selects", ok)
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true")
            check("previous track autoplays", ok)

            # --- OAMD object positions ---
            ok = wait_for(page, "window.__atmosPlayer.state().objectRecords > 0", timeout=20)
            check("object positions extracted from stream", ok,
                  f"objects={page.evaluate('window.__atmosPlayer.state().objects')} records={page.evaluate('window.__atmosPlayer.state().objectRecords')}")
            check("object records carry OpenJOC metadata gain",
                  page.evaluate("""(() => {
                    let any = false;
                    for (const list of atmosObjectQueue.values())
                      for (const r of list) { if (!Number.isFinite(r.gainDb)) return false; any = true; }
                    return any;
                  })()"""))
            ok = wait_for(page, "document.querySelectorAll('#atmosObjectLayer circle').length > 0", timeout=10)
            check("object dots drawn", ok)
            html1 = page.evaluate("document.getElementById('atmosObjectLayer').innerHTML")
            page.wait_for_timeout(700)
            html2 = page.evaluate("document.getElementById('atmosObjectLayer').innerHTML")
            check("objects move over time", bool(html1) and html1 != html2)
            radii1 = page.evaluate("[...document.querySelectorAll('#atmosObjectLayer [data-atmos-obj]')].map((c) => parseFloat(c.getAttribute('r')))")
            page.wait_for_timeout(500)
            radii2 = page.evaluate("[...document.querySelectorAll('#atmosObjectLayer [data-atmos-obj]')].map((c) => parseFloat(c.getAttribute('r')))")
            spread = max(radii1) - min(radii1) if radii1 else 0
            moved = max((abs(a - b) for a, b in zip(radii1, radii2)), default=0)
            check("objects pulse with level", bool(radii1) and spread > 1.0 and moved > 0.2,
                  f"spread={spread:.1f} moved={moved:.1f}")
            colours = page.evaluate("[...document.querySelectorAll('#atmosObjectLayer [data-atmos-obj]')].map((c) => c.getAttribute('fill'))")
            check("objects have distinct colours", len(set(colours)) >= min(4, len(colours)), f"{len(set(colours))} colours for {len(colours)} objects")
            check("objects button shows active state", page.evaluate("document.getElementById('atmosObjectsBtn').classList.contains('lg-btn-sky')"))
            page.evaluate("document.getElementById('atmosObjectsBtn').click()")
            check("objects toggle hides layer", page.evaluate("document.getElementById('atmosObjectLayer').innerHTML") == "")
            check("objects button shows inactive state", page.evaluate("!document.getElementById('atmosObjectsBtn').classList.contains('lg-btn-sky')"))
            page.evaluate("document.getElementById('atmosObjectsBtn').click()")
            ok = wait_for(page, "document.querySelectorAll('#atmosObjectLayer circle').length > 0", timeout=6)
            check("objects toggle shows layer", ok)
            records_before_seek = page.evaluate("window.__atmosPlayer.state().objectRecords")
            page.evaluate("window.__atmosPlayer.seek(30)")
            page.wait_for_timeout(300)
            check("seek clears stale object records", page.evaluate("window.__atmosPlayer.state().objectRecords") < records_before_seek,
                  f"{records_before_seek} -> {page.evaluate('window.__atmosPlayer.state().objectRecords')}")

            check("decode buffered capped at ~3s lead", page.evaluate("window.__atmosPlayer.state().buffered") <= 48000 * 3 + 16384,
                  str(page.evaluate("window.__atmosPlayer.state().buffered")))
            page.evaluate("window.__atmosPlayer.pause()")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === false")
            check("pause", ok)
            ok = wait_for(page, "window.__atmosPlayer.state().stageConnected === false", timeout=5)
            check("stage graph disconnected while paused", ok)
            page.evaluate("window.__atmosPlayer.seek(20)")
            page.wait_for_timeout(900)
            label = page.evaluate("document.getElementById('atmosTimeLabel').textContent")
            check("seek while paused shows target", label.startswith("0:20"), label)
            page.evaluate("window.__atmosPlayer.play()")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true")
            check("resume after seek", ok)
            page.wait_for_timeout(800)
            check("resume continues past target", page.evaluate("window.__atmosPlayer.state().consumed") >= 20 * 48000 - 4800)

            # --- Decoder policy change restarts the session with the new settings ---
            epoch_before = page.evaluate("window.__atmosPlayer.state().epoch")
            page.evaluate("const s=document.getElementById('atmosDrcSelect'); s.value='custom'; s.dispatchEvent(new Event('change'))")
            ok = wait_for(page, f"window.__atmosPlayer.state().epoch > {epoch_before} && window.__atmosPlayer.state().playing === true", timeout=25)
            check("DRC policy change restarts decode session", ok, str(page.evaluate("window.__atmosPlayer.state()")))
            check("custom DRC row shown", page.evaluate("!document.getElementById('atmosDrcCustomRow').classList.contains('hidden')"))
            page.evaluate("const s=document.getElementById('atmosDrcSelect'); s.value='line'; s.dispatchEvent(new Event('change'))")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true", timeout=25)
            check("session restores with DRC Line", ok)

            page.evaluate("window.__atmosPlayer.stop()")
            page.wait_for_timeout(500)
            label = page.evaluate("document.getElementById('atmosTimeLabel').textContent")
            check("stop resets to start", label.startswith("0:00"), label)
            check("stop tears down stage and worker",
                  page.evaluate("window.__atmosPlayer.state().stageBackend === null && window.__atmosPlayer.state().workerAlive === false && window.__atmosPlayer.state().loadedKey === null && window.__atmosPlayer.state().stageConnected === false"),
                  str(page.evaluate("window.__atmosPlayer.state()")))
            check("play still available after stop", page.evaluate("!document.getElementById('atmosPlayPauseBtn').disabled"))
            # Idle CPU after stop: main-thread TaskDuration over 3 s must be
            # near the never-played baseline (stage graph disconnected,
            # worker terminated, no decode-ahead).
            cdp_idle = page.context.new_cdp_session(page)
            cdp_idle.send("Performance.enable")
            def task_duration():
                m = cdp_idle.send("Performance.getMetrics")
                return {x["name"]: x["value"] for x in m["metrics"]}.get("TaskDuration", 0)
            t_before = task_duration()
            page.wait_for_timeout(3000)
            idle_delta = task_duration() - t_before
            check("idle CPU near zero after stop", idle_delta < 0.15, f"TaskDuration delta {idle_delta:.3f}s/3s")

            # --- Repeat / shuffle ---
            page.evaluate("document.getElementById('atmosRepeatBtn').click()")
            check("repeat all", page.evaluate("window.__atmosPlayer.state().repeat") == "all")
            page.evaluate("document.getElementById('atmosRepeatBtn').click()")
            check("repeat one", page.evaluate("window.__atmosPlayer.state().repeat") == "one")
            page.evaluate("document.getElementById('atmosRepeatBtn').click()")
            check("repeat off", page.evaluate("window.__atmosPlayer.state().repeat") == "off")
            page.evaluate("document.getElementById('atmosShuffleBtn').click()")
            check("shuffle on", page.evaluate("window.__atmosPlayer.state().shuffle") is True)
            page.evaluate("document.activeElement?.blur()")
            page.keyboard.press("r")
            check("keyboard r cycles repeat", page.evaluate("window.__atmosPlayer.state().repeat") == "all")

            # --- Room selector drives generation (synthesis stubbed, no network) ---
            page.evaluate("""
              window.__roomStub = [];
              window.loadRoomById = async (id) => {
                window.__roomStub.push('room:' + id);
                ashState.loadedRoomIr = { id, name: id, fs: 44100, rt60: 0.2, channels: null };
                return ashState.loadedRoomIr;
              };
              window.synthesizeAsh4chBrir = async (opts) => {
                if (!opts || !opts.captureDirs) {
                  window.__roomStub.push('bad-call:' + String(new Error().stack).replace(/\\n/g, ' | '));
                  return { pairs: [], fs: 44100 };
                }
                window.__roomStub.push('synth:' + (opts.spaceId || ''));
                opts.onProgress?.(0.5, 'stub half way');
                const pairs = [];
                for (let i = 0; i < opts.captureDirs.length; i++) pairs.push([new Float32Array(256).fill(0.01), new Float32Array(256).fill(0.01)]);
                return { pairs, fs: 44100 };
              };
              true;
            """)
            # Room selection is tied both ways: BRIR & Calibration is canonical.
            page.evaluate("""
              const sel = document.getElementById('ashSpaceSelect');
              sel.value = [...sel.options].map(o => o.value).find(v => v !== sel.value);
              sel.dispatchEvent(new Event('change'));
            """)
            ok = wait_for(page, "document.getElementById('atmosRoomSelect').value === document.getElementById('ashSpaceSelect').value && document.getElementById('atmosRoomSelect').value !== ''")
            check("BRIR tab room change mirrors to Atmos", ok,
                  f"ash={page.evaluate("document.getElementById('ashSpaceSelect').value")} atmos={page.evaluate("document.getElementById('atmosRoomSelect').value")}")
            page.evaluate("""
              const sel = document.getElementById('atmosRoomSelect');
              sel.value = [...sel.options].map(o => o.value).find(v => v !== sel.value);
              sel.dispatchEvent(new Event('change'));
            """)
            ok = wait_for(page, "document.getElementById('ashSpaceSelect').value === document.getElementById('atmosRoomSelect').value && document.getElementById('atmosRoomSelect').value !== ''")
            check("Atmos room change writes through to BRIR tab", ok,
                  f"ash={page.evaluate("document.getElementById('ashSpaceSelect').value")} atmos={page.evaluate("document.getElementById('atmosRoomSelect').value")}")
            # Generate while playing: the stage must be rebuilt onto the new
            # set, not left disposed (silent "playing" regression).
            page.evaluate("window.__atmosPlayer.play()")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true", timeout=25)
            check("playing before regeneration", ok, page.evaluate("document.getElementById('atmosStatusLine').textContent"))
            consumed_before_gen = page.evaluate("window.__atmosPlayer.state().consumed")
            page.evaluate("document.getElementById('atmosGenerateBtn').click()")
            ok = wait_for(page, "window.__roomStub.includes('synth:' + document.getElementById('atmosRoomSelect').value)")
            check("generation synthesises the selected Atmos room", ok, str(page.evaluate("window.__roomStub")).replace(" | ", "\n    "))
            ok = wait_for(page, "document.getElementById('atmosBrirMeta').textContent.includes(document.getElementById('atmosRoomSelect').value)")
            check("BRIR set meta records the Atmos room", ok, page.evaluate("document.getElementById('atmosBrirMeta').textContent"))
            check("BRIR tab room stays tied to Atmos room", page.evaluate("document.getElementById('ashSpaceSelect').value") == page.evaluate("document.getElementById('atmosRoomSelect').value"))
            check("generation progress closes", page.evaluate("document.getElementById('atmosGenProgressWrap').classList.contains('hidden')"))
            ok = wait_for(page, "window.__atmosPlayer.state().stageBackend != null && window.__atmosPlayer.state().stageFromRoom === true", timeout=15)
            check("stage rebuilt onto generated room set", ok, str(page.evaluate("window.__atmosPlayer.state()")))
            check("still playing after regeneration", page.evaluate("window.__atmosPlayer.state().playing") is True)
            ok = wait_for(page, f"window.__atmosPlayer.state().consumed > {consumed_before_gen} + 4800", timeout=15)
            check("playback advances after regeneration", ok,
                  f"before={consumed_before_gen} now={page.evaluate('window.__atmosPlayer.state().consumed')}")
            ok = wait_for(page, "[...document.querySelectorAll('#atmosLevelPanel [data-atmos-meter]')].some((m) => parseFloat(m.style.width) > 0)", timeout=8)
            check("audio meters respond after regeneration", ok)
            generated_room = page.evaluate("document.getElementById('atmosRoomSelect').value")
            page.evaluate("window.__atmosPlayer.pause()")
            page.wait_for_timeout(400)

            # --- Screenshots (dark + light) ---
            page.evaluate("window.scrollTo(0, 0); document.documentElement.setAttribute('data-theme','dark')")
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(OUT, "atmos-dark.png"), full_page=False)
            page.evaluate("document.documentElement.setAttribute('data-theme','light')")
            page.wait_for_timeout(400)
            page.screenshot(path=os.path.join(OUT, "atmos-light.png"), full_page=False)

            # --- Library persistence across a hard reload (cache cleared) ---
            page.wait_for_timeout(900)  # let the debounced save land
            saved = page.evaluate("persistIdbGet('kv', 'atmosLibraryV1')")
            check("library saved to IndexedDB", bool(saved) and len(saved.get("playlists", [])) == 1,
                  str(saved and [p["name"] for p in saved["playlists"]]))
            check("track blobs saved", page.evaluate("persistIdbGet('kv','atmosLibraryV1').then(rec => persistIdbGet('files', 'atmosTrack:' + Object.keys(rec.tracks)[0])).then(r => !!r && !!r.blob)") is True)
            cdp = page.context.new_cdp_session(page)
            cdp.send("Network.clearBrowserCache")
            page.reload(wait_until="domcontentloaded")
            page.wait_for_timeout(3000)
            page.evaluate("document.querySelector('.intro-x')?.click()")
            page.evaluate("document.getElementById('uiTabBtn-atmos').click()")
            ok = wait_for(page, "document.querySelectorAll('#atmosPlaylistTracks .atmosTrackRow').length === 4", timeout=15)
            check("playlist restored after hard reload", ok,
                  str(page.evaluate("document.querySelectorAll('#atmosPlaylistTracks .atmosTrackRow').length")))
            check("restored metadata", page.evaluate("document.getElementById('atmosNowTitle').textContent") == "Drama",
                  page.evaluate("document.getElementById('atmosNowTitle').textContent"))
            check("restored artwork", page.evaluate("!document.getElementById('atmosAlbumArt').classList.contains('hidden')"))
            check("restored track is playable", page.evaluate("window.__atmosPlayer.state().loadedKey === null && document.getElementById('atmosPlayPauseBtn').disabled === false"))
            page.evaluate("""
              const f = new Float32Array(12 * 2 * 256);
              for (let p = 0; p < 24; p++) for (let i = 0; i < 64; i++) f[p * 256 + i] = Math.exp(-i / 12) * (i % 2 ? -0.2 : 0.2);
              window.__upmix71.setTestHrirs(f);
            """)
            page.evaluate("window.__atmosPlayer.toggle()")
            ok = wait_for(page, "window.__atmosPlayer.state().playing === true", timeout=25)
            check("restored track plays", ok, page.evaluate("document.getElementById('atmosStatusLine').textContent"))
            ok = wait_for(page, "document.getElementById('atmosRoomSelect').value === document.getElementById('ashSpaceSelect').value && document.getElementById('ashSpaceSelect').value !== ''", timeout=20)
            check("room selection retained and tied after reload", ok and page.evaluate("document.getElementById('ashSpaceSelect').value") == generated_room,
                  f"generated={generated_room} ash={page.evaluate("document.getElementById('ashSpaceSelect').value")} atmos={page.evaluate("document.getElementById('atmosRoomSelect').value")}")
            # Changing the canonical room afterwards must stale the generated
            # set (no silent playback of the old room) and rebuild onto HRIRs.
            page.evaluate("""
              const sel = document.getElementById('ashSpaceSelect');
              sel.value = [...sel.options].map(o => o.value).find(v => v !== sel.value);
              sel.dispatchEvent(new Event('change'));
            """)
            ok = wait_for(page, f"document.getElementById('atmosBrirMeta').textContent.includes('Generated for {generated_room}')", timeout=15)
            check("generated set marked stale after room change", ok, page.evaluate("document.getElementById('atmosBrirMeta').textContent"))
            ok = wait_for(page, "window.__atmosPlayer.state().stageFromRoom === false", timeout=15)
            check("stage falls back to HRIR preview for new room", ok, str(page.evaluate("window.__atmosPlayer.state()")))
            check("still playing on HRIR fallback", page.evaluate("window.__atmosPlayer.state().playing") is True)

            browser.close()
    finally:
        server.terminate()

    check("zero page errors", not errors, "; ".join(errors[:3]))
    failed = results.count(False)
    print(f"\n{len(results) - failed}/{len(results)} checks passed")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
