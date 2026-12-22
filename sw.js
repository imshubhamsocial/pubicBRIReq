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
const APP_ASSET_V = "20261221-73";
const APP_CACHE = `mybrir-app-${APP_ASSET_V}`;
// "ash-core-v2" is owned by js/23/js/22 (fetch-controlled WASM cache) and
// must survive service-worker updates.
const KEEP_CACHES = [APP_CACHE, "ash-core-v2"];

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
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
