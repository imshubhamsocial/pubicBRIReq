// Spatial worker boot; exists only while a track plays or files are imported.
// The work is Rust (native/spatial/src/web.rs).
const v = new URLSearchParams(self.location.search).get("v");
const q = v ? `?v=${v}` : "";
importScripts(`../vendor/spatial/spatial.js${q}`);
const ready = spatial({ module_or_path: `../vendor/spatial/spatial_bg.wasm${q}` });
self.onmessage = (e) => ready.then(() => spatial.message(e.data))
  .catch((err) => self.postMessage({ error: String((err && err.message) || err) }));
