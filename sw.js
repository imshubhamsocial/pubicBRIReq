/*
 * App-shell service worker (disk cache only — Cache Storage).
 *
 * The deployment serves assets with `must-revalidate`, so without this
 * worker every page load and every worker spawn revalidates ~30 files
 * against the CDN and cold-start timing varies with network state. This
 * worker makes same-origin versioned assets (scripts with ?v=, vendor WASM,
 * fonts) cache-first from disk: repeat loads and worker importScripts are
 * local and deterministic. Unversioned vendor assets use
 * stale-while-revalidate. Navigations are never intercepted (fresh HTML
 * per deploy) and cross-origin ASH datasets are left to the IndexedDB
 * dataset caches in js/16.
 *
 * Nothing is retained in memory for speed: Cache Storage is disk-backed,
 * the worker process is browser-terminated when idle, and the ASH worker
 * pool lifecycle in js/23 is unchanged (10 s idle teardown).
 *
 * Keep APP_ASSET_V in sync with the `?v=` cache-buster on the script tags
 * in index.html; bump both together on every JS/WASM change.
 */
const APP_ASSET_V = "20261222-2";
const APP_CACHE = `mybrir-app-${APP_ASSET_V}`;
// "ash-core-v2" is owned by js/23/js/22 (fetch-controlled WASM cache) and
// must survive service-worker updates.
const KEEP_CACHES = [APP_CACHE, "ash-core-v2"];

// Precache the generation-critical shell (all versioned page scripts, the
// ASH worker script, both ash-core WASM variants) at install time so the
// first Generate on a repeat visit never pays network latency. Disk-only:
// Cache Storage entries stream to disk in the SW process, which the
// browser terminates when idle; page heap is unaffected. Per-URL failures
// are tolerated (allSettled) so one missing asset cannot abort install.
const PRECACHE_PATHS = [
  "js/01-targets-and-state.js", "js/02-dsp-utilities.js", "js/03-brir-fft-and-parsers.js",
  "js/04-calculation-engine.js", "js/05-pipeline-rendering.js", "js/06-peq-workbench.js",
  "js/07-graph-rendering.js", "js/08-ui-wiring.js", "js/09-main-corrections.js",
  "js/10-graph-interaction.js", "js/11-export-handlers.js", "js/12-audio-engine.js",
  "js/13-audio-controls.js", "js/24-live-routing.js", "js/27a-briq-program.js",
  "js/27-briq-worklet.js",
  "js/14-mushra-loudness-and-generation.js", "js/15-mushra-audition.js",
  "js/16a-ash-catalog.js", "js/16-ash-toolset.js", "js/17-ash-synthesis.js",
  "js/23-ash-worker-pool.js", "js/18-ui-tabs.js", "js/19-theme.js",
  "js/20-undo-redo.js", "js/26-preset-library.js", "js/21-intro-screen.js",
  "js/28-upmix71.js", "js/29-upmix71-synth.js", "js/22-ash-worker.js",
  "vendor/ash-core/ash-core.wasm", "vendor/ash-core/ash-core-simd.wasm",
  "vendor/briq/briq.wasm", "vendor/briq/briq-simd.wasm"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      await Promise.allSettled(
        PRECACHE_PATHS.map((p) => cache.add(new URL(`${p}?v=${APP_ASSET_V}`, self.location.href).href))
      );
    } catch (_) {}
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => !KEEP_CACHES.includes(n)).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate") return;
  const path = url.pathname;
  if (path === "/sw.js" || path.endsWith("/sw.js")) return;
  const cacheable =
    path.startsWith("/js/") ||
    path.startsWith("/vendor/") ||
    path.startsWith("/fonts/") ||
    path.startsWith("/media/");
  if (!cacheable) return;
  const versioned = url.searchParams.has("v");
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const hit = await cache.match(req);
    if (hit && versioned) return hit; // ?v= assets are immutable per deploy
    if (hit) {
      // Stale-while-revalidate for unversioned vendor assets.
      const network = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      }).catch(() => {});
      event.waitUntil(network);
      return hit;
    }
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  })());
});
