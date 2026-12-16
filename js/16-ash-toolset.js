    /**
     * ============================================================================
     * 15. ASH TOOLSET BINAURAL ENGINE (GITHUB FETCHER, SOFA PARSER & 4CH WAV EXPORT)
     * ============================================================================
     */
    // Pinned to the upstream commit the goldens were generated against
    // (metadata v4.2.2); bump deliberately with new goldens, never track main.
    const ASH_UPSTREAM_COMMIT = "8e36665b24880e4abd73f6dd924f1d839a2aab0e";
    const ASH_GITHUB_RAW_BASE = `https://raw.githubusercontent.com/ShanonPearce/ASH-Toolset/${ASH_UPSTREAM_COMMIT}/`;
    const ASH_REVERB_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/reverberation/reverberation_metadata_v3.csv`;
    const ASH_HRIR_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/hrir/hrir_metadata.csv`;
    // Upstream load_hrirs_list skips the SOFA rebuild for these listeners
    // (gdrive_url_high rows) and always uses the precompiled repo NPY.
    const ASH_GDRIVE_HIGH_IDS = new Set(["B&K-4128", "MMHR-B&K-4128C", "MMHR-DADEC", "MMHR-HMSII.2", "MMHR-KEMAR", "PKU-KEMAR-N", "PKU-KEMAR-L"]);

    function ashRepoRelPath(url) {
      const s = String(url || "");
      if (s.startsWith(ASH_GITHUB_RAW_BASE)) return s.slice(ASH_GITHUB_RAW_BASE.length);
      const m = s.match(/\/ShanonPearce\/ASH-Toolset\/(?:main|[0-9a-f]{40})\/(.+)$/);
      return m ? m[1] : s;
    }

    // CORS fallback for SOFA hosts that send no ACAO header (sofacoustics.org).
    // Templates come from ?ashProxy=, localStorage, or the Advanced UI field;
    // "{url}" in a template is replaced with the encoded target URL.
    function ashProxyTemplates() {
      const out = [];
      try { const q = new URLSearchParams(location.search).get("ashProxy"); if (q) out.push(q); } catch (_) {}
      try { const s = localStorage.getItem("ashCorsProxy"); if (s && s.trim()) out.push(s.trim()); } catch (_) {}
      const el = document.getElementById("advCorsProxy");
      if (el && el.value && el.value.trim() && !out.includes(el.value.trim())) out.push(el.value.trim());
      return out.filter(Boolean);
    }

    const ASH_IDB_NAME = "pubicAshCacheV1";
    function ashIdbOpen() {
      return new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error("IndexedDB unavailable"));
        const rq = indexedDB.open(ASH_IDB_NAME, 1);
        rq.onupgradeneeded = () => { rq.result.createObjectStore("blobs"); };
        rq.onsuccess = () => resolve(rq.result);
        rq.onerror = () => reject(rq.error);
      });
    }
    async function ashCacheGet(key) {
      try {
        const db = await ashIdbOpen();
        const hit = await new Promise((resolve, reject) => {
          const tx = db.transaction("blobs", "readonly");
          const rq = tx.objectStore("blobs").get(key);
          rq.onsuccess = () => resolve(rq.result || null);
          rq.onerror = () => reject(rq.error);
        });
        db.close();
        return hit && hit.buf ? hit.buf : null;
      } catch (_) { return null; }
    }
    async function ashCachePut(key, buf) {
      try {
        if (!buf || buf.byteLength > 96 * 1024 * 1024) return;
        const db = await ashIdbOpen();
        await new Promise((resolve, reject) => {
          const tx = db.transaction("blobs", "readwrite");
          tx.objectStore("blobs").put({ buf: buf.slice(0) }, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        db.close();
      } catch (_) {}
    }

    // Single fetch path for all ASH datasets: IndexedDB cache (pinned URLs are
    // immutable), then direct, then configured CORS proxies. Throws on failure
    // so synthesis fails closed instead of silently dropping a dataset.
    const ashFetchInflight = new Map();
    async function fetchAshArrayBuffer(url, opts = {}) {
      // Dedupe concurrent fetches (startup auto-load vs Generate) so a cold
      // dataset downloads once, not twice in parallel.
      const key = opts.cache === false ? `${url}|nocache` : url;
      const pending = ashFetchInflight.get(key);
      if (pending) return pending;
      const p = fetchAshArrayBufferUncached(url, opts);
      ashFetchInflight.set(key, p);
      try { return await p; } finally { if (ashFetchInflight.get(key) === p) ashFetchInflight.delete(key); }
    }

    async function fetchAshArrayBufferUncached(url, opts = {}) {
      const useCache = opts.cache !== false;
      if (useCache) {
        const hit = await ashCacheGet(url);
        if (hit) return { buf: hit, viaProxy: false, fromCache: true };
      }
      let lastErr = null;
      try {
        const res = await fetch(url);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          // Cache write off the critical path: a slow IDB put of a large
          // dataset must not stall the fetch/synthesis that needs the bytes.
          if (useCache) ashCachePut(url, buf).catch(() => {});
          return { buf, viaProxy: false, fromCache: false };
        }
        lastErr = new Error(`HTTP ${res.status} fetching ${url}`);
      } catch (e) { lastErr = e; }
      for (const tpl of ashProxyTemplates()) {
        const purl = tpl.includes("{url}") ? tpl.split("{url}").join(encodeURIComponent(url)) : tpl + encodeURIComponent(url);
        try {
          const res = await fetch(purl);
          if (res.ok) {
            const buf = await res.arrayBuffer();
            if (useCache) ashCachePut(url, buf).catch(() => {});
            return { buf, viaProxy: true, fromCache: false };
          }
          lastErr = new Error(`HTTP ${res.status} via proxy for ${url}`);
        } catch (e) { lastErr = e; }
      }
      throw lastErr || new Error(`ASH fetch failed: ${url}`);
    }

    const ASH_CURATED_SPACES = (typeof ASH_BUILTIN_SPACES !== "undefined" && Array.isArray(ASH_BUILTIN_SPACES))
      ? ASH_BUILTIN_SPACES
      : [{ id: "AS-148", code: "AS-148", name: "Anechoic Chamber - AS-148", category: "anechoic", col1: "Anechoic", col2: "", rt60: 0.0, fCrossover: 0, orderCrossover: 9, fadeStart: 0, lowRt60: true, path: null }];

    function buildDatasetsFromTuples(tupleMap) {
      const expand = (groups) => (groups || []).map((g) => ({
        id: g.id,
        name: g.name,
        listeners: (g.items || []).map((it) => ({
          id: it[0],
          name: it[1],
          url: it[2] || "",
          urlAlt: it[3] || "",
          npyPath: it[4] || "",
          flipPolarity: Boolean(it[5])
        }))
      }));
      return {
        dummy: expand(tupleMap?.dummy),
        human: expand(tupleMap?.human)
      };
    }

    const ASH_CURATED_DATASETS = (typeof ASH_BUILTIN_DATASET_TUPLES !== "undefined")
      ? buildDatasetsFromTuples(ASH_BUILTIN_DATASET_TUPLES)
      : { dummy: [], human: [] };

    const ASH_NPY_BY_SHORT = (() => {
      const map = new Map();
      for (const grp of [...ASH_CURATED_DATASETS.dummy, ...ASH_CURATED_DATASETS.human]) {
        for (const l of grp.listeners) {
          if (l.npyPath) map.set(l.id, l.npyPath);
        }
      }
      return map;
    })();

    const ashState = {
      catalogLoaded: false,
      catalogLoading: false,
      catalogPromise: null,
      metadata: null,
      treeFiles: [],
      spaces: [...ASH_CURATED_SPACES],
      datasets: ASH_CURATED_DATASETS,
      listenersByDataset: {},
      roomTargets: [],
      lfResponses: [],
      loadedRoomIr: null, // { id, name, fs, rt60, channels: [Float64Array...] }
      loadedListenerSofa: null, // { name, fs, irs, sourcePositions, nMeasurements, irLen }
      h5ReadyPromise: null,
      npyCache: new Map(), // ASH EQ-FIR / LF-BRIR .npy matrices by repo path
      userRoomTargetFir: null, // Float64Array from user .npy upload (upstream user room targets)
      userSubChs: null // [L,R] Float64Arrays from user .npy upload (upstream AS-import sub responses)
    };

    function classifySpaceCategory(name, col1 = "", col2 = "") {
      const n = String(name || "").toLowerCase();
      const c1 = String(col1 || "").toLowerCase();
      const c2 = String(col2 || "").toLowerCase();
      if (n.includes("anechoic") || c1.includes("anechoic")) return "anechoic";
      if (n.includes("studio") || n.includes("control") || n.includes("broadcast")) return "studio";
      if (n.includes("listening") || n.includes("living") || n.includes("small") || n.includes("treated") || n.includes("bedroom") || n.includes("tatami") || n.includes("car interior")) return "listening";
      if (n.includes("lab") || n.includes("booth")) return "lab";
      if (n.includes("hall") || n.includes("auditorium") || n.includes("opera") || n.includes("theatre") || n.includes("theater") || n.includes("church") || n.includes("cathedral") || n.includes("chapel") || n.includes("atrium") || n.includes("foyer") || n.includes("concert") || n.includes("symphony") || n.includes("large")) return "hall";
      if (n.includes("conference") || n.includes("seminar") || n.includes("office") || n.includes("meeting") || n.includes("lecture") || n.includes("classroom") || n.includes("school")) return "office";
      if (c2.includes("outdoor") || n.includes("outdoor") || n.includes("forest") || n.includes("courtyard") || n.includes("tennis") || n.includes("park") || n.includes("street")) return "outdoor";
      return "other";
    }

    function parseCsvRows(csvText) {
      const text = String(csvText || "").replace(/^\uFEFF/, "");
      const rows = [];
      let row = [];
      let field = "";
      let inQuotes = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inQuotes) {
          if (ch === '"') {
            if (text[i + 1] === '"') {
              field += '"';
              i++;
            } else {
              inQuotes = false;
            }
          } else {
            field += ch;
          }
        } else {
          if (ch === '"') {
            inQuotes = true;
          } else if (ch === ",") {
            row.push(field);
            field = "";
          } else if (ch === "\r") {
            if (text[i + 1] === "\n") i++;
            row.push(field);
            if (row.some((c) => c.length > 0)) rows.push(row);
            row = [];
            field = "";
          } else if (ch === "\n") {
            row.push(field);
            if (row.some((c) => c.length > 0)) rows.push(row);
            row = [];
            field = "";
          } else {
            field += ch;
          }
        }
      }
      if (field.length > 0 || row.length > 0) {
        row.push(field);
        if (row.some((c) => c.length > 0)) rows.push(row);
      }
      if (rows.length < 2) return [];
      const headers = rows[0].map((h) => h.trim());
      return rows.slice(1).map((cols) => {
        const obj = {};
        for (let c = 0; c < headers.length; c++) {
          obj[headers[c]] = (cols[c] ?? "").trim();
        }
        return obj;
      });
    }

    function parseNpyArrayBuffer(arrayBuffer) {
      const bytes = new Uint8Array(arrayBuffer);
      if (bytes.length < 10 || bytes[0] !== 0x93 || bytes[1] !== 0x4e || bytes[2] !== 0x55 || bytes[3] !== 0x4d || bytes[4] !== 0x50 || bytes[5] !== 0x59) {
        throw new Error("Invalid NPY file header.");
      }
      const major = bytes[6];
      const dv = new DataView(arrayBuffer);
      const headerLen = major === 1 ? dv.getUint16(8, true) : dv.getUint32(8, true);
      const dataOffset = (major === 1 ? 10 : 12) + headerLen;
      const headerStr = new TextDecoder("latin1").decode(bytes.subarray(major === 1 ? 10 : 12, dataOffset));
      const descrMatch = headerStr.match(/'descr'\s*:\s*'([^']+)'/);
      const shapeMatch = headerStr.match(/'shape'\s*:\s*\(([^)]*)\)/);
      if (!descrMatch || !shapeMatch) throw new Error("Unsupported NPY header format.");
      const descr = descrMatch[1];
      const shape = shapeMatch[1].split(",").map((s) => s.trim()).filter(Boolean).map(Number);
      const dataBuf = arrayBuffer.slice(dataOffset);
      let values;
      if (descr === "<f4" || descr === "|f4") {
        values = new Float32Array(dataBuf);
      } else if (descr === "<f8" || descr === "|f8") {
        values = new Float64Array(dataBuf);
      } else {
        throw new Error(`Unsupported NPY dtype: ${descr}`);
      }
      return { descr, shape, values };
    }

    function npyHrirToSofaData(npy, fileName) {
      // Expected ASH-Toolset HRIR NPY shape: [1, 25, 72, 2, 256] (elev -60..60 step 5, azim 0..355 step 5)
      const s = npy.shape;
      const nElev = s.length === 5 ? s[1] : s[0];
      const nAzim = s.length === 5 ? s[2] : s[1];
      const nRec = s.length === 5 ? s[3] : s[2];
      const irLen = s.length === 5 ? s[4] : s[3];
      const M = nElev * nAzim;
      const sourcePositions = new Float64Array(M * 3);
      const elevStep = nElev > 1 ? 120 / (nElev - 1) : 5;
      const azimStep = nAzim > 0 ? 360 / nAzim : 5;
      let idx = 0;
      for (let e = 0; e < nElev; e++) {
        const el = -60 + e * elevStep;
        for (let a = 0; a < nAzim; a++) {
          const az = a * azimStep;
          sourcePositions[idx * 3] = az;
          sourcePositions[idx * 3 + 1] = el;
          sourcePositions[idx * 3 + 2] = 1.0;
          idx++;
        }
      }
      return {
        name: fileName,
        fs: 44100,
        nMeasurements: M,
        nReceivers: nRec,
        irLen,
        irFlat: npy.values,
        sourcePositions,
        delays: null,
        delayShape: null,
        // Repo-built HRIR datasets (data/interim/hrir/...) are upstream
        // sofa_workflow outputs: diffuse-field EQ + LF suppression already
        // baked in. Synthesis must not apply them a second time.
        ashPreprocessed: true
      };
    }

    function npyRoomToFourCh(npy) {
      // Expected ASH-Toolset reverberation NPY shape: [1, 7, 2, N] at 44100 Hz.
      // Upstream brir_generation maps each output azimuth to a reverb sector:
      // az<15 or az>345 -> 0, az<60 -> 1, az<120 -> 2, az<180 -> 3,
      // az<=240 -> 4, az<=300 -> 5, else 6 (5-sector variant analogous).
      // For the +-30 deg stereo pair: left (+30) -> sector 1, right (-30) -> 0.
      const s = npy.shape;
      const nSrc = s.length === 4 ? s[1] : (s.length === 3 ? s[0] : 1);
      const nCh = s.length === 4 ? s[2] : (s.length === 3 ? s[1] : 2);
      const N = s[s.length - 1];
      const vals = npy.values;
      const extract = (srcIdx, chIdx) => {
        const sClamped = Math.min(srcIdx, nSrc - 1);
        const cClamped = Math.min(chIdx, nCh - 1);
        const offset = (sClamped * nCh + cClamped) * N;
        const out = new Float64Array(N);
        for (let i = 0; i < N; i++) out[i] = Number(vals[offset + i]) || 0;
        return out;
      };
      const pickIdx = (azDeg) => {
        const az = ((azDeg % 360) + 360) % 360;
        if (nSrc === 7) {
          if (az < 15 || az > 345) return 0;
          if (az < 60) return 1;
          if (az < 120) return 2;
          if (az < 180) return 3;
          if (az <= 240) return 4;
          if (az <= 300) return 5;
          return 6;
        }
        if (nSrc === 5) {
          if (az < 15 || az > 345) return 0;
          if (az < 120) return 1;
          if (az < 180) return 2;
          if (az <= 240) return 3;
          return 4;
        }
        const nearest = Math.max(1, 360 / Math.max(1, nSrc));
        let a = Math.round(az / nearest) * nearest;
        if (a >= 360) a = 0;
        return Math.min(nSrc - 1, Math.floor(a / nearest));
      };
      const li = pickIdx(30), ri = pickIdx(-30);
      const sectors = [];
      for (let si = 0; si < nSrc; si++) sectors.push([extract(si, 0), extract(si, Math.min(1, nCh - 1))]);
      return {
        fs: 44100,
        numFrames: N,
        fourCh: [extract(li, 0), extract(li, 1), extract(ri, 0), extract(ri, 1)],
        sectors,
        sectorPickIdx: pickIdx
      };
    }

    // Upstream reverb-sector index for an azimuth (see npyRoomToFourCh).
    function ashRoomSectorIdx(azDeg, nSrc) {
      const az = ((azDeg % 360) + 360) % 360;
      if (nSrc === 7) {
        if (az < 15 || az > 345) return 0;
        if (az < 60) return 1;
        if (az < 120) return 2;
        if (az < 180) return 3;
        if (az <= 240) return 4;
        if (az <= 300) return 5;
        return 6;
      }
      if (nSrc === 5) {
        if (az < 15 || az > 345) return 0;
        if (az < 120) return 1;
        if (az < 180) return 2;
        if (az <= 240) return 3;
        return 4;
      }
      const nearest = Math.max(1, Math.trunc(360 / Math.max(1, nSrc)));
      let a = roundHalfEven(az / nearest) * nearest;
      if (a >= 360) a = 0;
      return Math.min(nSrc - 1, Math.floor(a / nearest));
    }

    async function ensureH5WasmLoaded() {
      if (window.h5wasm && window.h5wasm.ready) {
        await window.h5wasm.ready;
        return window.h5wasm;
      }
      if (ashState.h5ReadyPromise) return await ashState.h5ReadyPromise;

      ashState.h5ReadyPromise = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = "https://cdn.jsdelivr.net/npm/h5wasm@0.10.3/dist/iife/h5wasm.min.js";
        s.async = true;
        s.onload = async () => {
          try {
            if (window.h5wasm && window.h5wasm.ready) {
              await window.h5wasm.ready;
              resolve(window.h5wasm);
            } else {
              reject(new Error("h5wasm failed to initialize."));
            }
          } catch (err) {
            reject(err);
          }
        };
        s.onerror = () => reject(new Error("Failed to load h5wasm WebAssembly SOFA parser from CDN."));
        document.head.appendChild(s);
      });
      return await ashState.h5ReadyPromise;
    }

    async function parseSofaArrayBuffer(arrayBuffer, fileName = "file.sofa") {
      const h5 = await ensureH5WasmLoaded();
      const tmpName = `sofa_${Date.now()}_${Math.random().toString(36).slice(2)}.sofa`;
      h5.FS.writeFile(tmpName, new Uint8Array(arrayBuffer));
      let f = null;
      try {
        f = new h5.File(tmpName, "r");
        const irDs = f.get("Data.IR");
        if (!irDs) throw new Error("Missing Data.IR dataset in SOFA file.");
        const irShape = irDs.shape; // Typically [M, R, N]
        const irFlat = irDs.value;

        let fs = 48000;
        const srDs = f.get("Data.SamplingRate");
        if (srDs && srDs.value && srDs.value.length > 0) {
          fs = Number(srDs.value[0]) || 48000;
        }

        let sourcePositions = null;
        let posType = "spherical";
        let posUnits = "degree";
        const spDs = f.get("SourcePosition");
        if (spDs && spDs.value) {
          sourcePositions = spDs.value;
          try {
            const decodeAttr = (v) => {
              if (v == null) return "";
              if (typeof v === "string") return v;
              if (ArrayBuffer.isView(v) || Array.isArray(v)) return new TextDecoder().decode(new Uint8Array(v)).replace(/\0.*$/, "");
              return String(v);
            };
            const tRaw = spDs.attrs?.["Type"]?.value ?? spDs.attrs?.["Type"];
            const uRaw = spDs.attrs?.["Units"]?.value ?? spDs.attrs?.["Units"];
            const tStr = decodeAttr(tRaw).toLowerCase();
            if (tStr) posType = tStr;
            const uStr = decodeAttr(uRaw).toLowerCase();
            if (uStr) posUnits = uStr;
          } catch (_) {}
        }

        let delays = null;
        let delayShape = null;
        try {
          const dDs = f.get("Data.Delay");
          if (dDs && dDs.value) {
            delays = dDs.value;
            delayShape = dDs.shape;
          }
        } catch (_) {}

        const M = irShape[0] || 1;
        const R = irShape[1] || 2;
        const N = irShape[2] || Math.floor(irFlat.length / (M * R));

        // Upstream sofa_normalise_source_positions: spherical, degrees,
        // azimuth 0..360, elevation clipped to -90..90.
        if (sourcePositions && sourcePositions.length >= M * 3) {
          sourcePositions = sofaNormaliseSourcePositionsAsh(sourcePositions, posType, posUnits, M);
        }

        return {
          name: fileName,
          fs,
          nMeasurements: M,
          nReceivers: R,
          irLen: N,
          irFlat,
          sourcePositions,
          // Upstream readers return Data.IR raw; Data.Delay is not applied by
          // sofa_dataset_transform. Kept for metadata/debug only.
          delays,
          delayShape
        };
      } finally {
        try { if (f) f.close(); } catch (_) {}
        try { h5.FS.unlink(tmpName); } catch (_) {}
      }
    }

    // Python round() semantics (ties to even), used by upstream index math.
    function roundHalfEven(x) {
      const f = Math.floor(x);
      const diff = x - f;
      if (diff > 0.5) return f + 1;
      if (diff < 0.5) return f;
      return f % 2 === 0 ? f : f + 1;
    }

    // Upstream hrir_processing.sofa_normalise_source_positions: cartesian ->
    // spherical, radians -> degrees, azimuth to 0..360, elevation clip -90..90.
    function sofaNormaliseSourcePositionsAsh(positions, posType, posUnits, mCount) {
      const out = new Float64Array(mCount * 3);
      const isCart = String(posType || "").toLowerCase().includes("cartesian");
      const isRad = String(posUnits || "").toLowerCase().includes("rad");
      for (let m = 0; m < mCount; m++) {
        let az = Number(positions[m * 3]) || 0;
        let el = Number(positions[m * 3 + 1]) || 0;
        let r = Number(positions[m * 3 + 2]) || 0;
        if (isCart) {
          const x = az, y = el, z = r;
          r = Math.hypot(x, y, z);
          az = (Math.atan2(y, x) * 180) / Math.PI;
          el = (Math.asin(Math.max(-1, Math.min(1, r > 0 ? z / r : 0))) * 180) / Math.PI;
        } else if (isRad) {
          az = (az * 180) / Math.PI;
          el = (el * 180) / Math.PI;
        }
        az = ((az % 360) + 360) % 360;
        if (Math.abs(az - 360) < 1e-9) az = 0;
        el = Math.max(-90, Math.min(90, el));
        out[m * 3] = az; out[m * 3 + 1] = el; out[m * 3 + 2] = r;
      }
      return out;
    }

    // Upstream direction-fix values (target-side transforms), parsed from the
    // UI select values. Returns null for "none".
    function ashDirFixFromUi(uiValue) {
      switch (uiValue) {
        case "flip_azimuth": return "flip_azimuth";
        case "front_back": return "front_back";
        case "back_cw_start": return "back_cw_start";
        case "left_start": return "left_start";
        case "right_start": return "right_start";
        case "invert_elevation": return "invert_elevation";
        case "offset_5": return { kind: "offset", az: 5 };
        case "offset_m5": return { kind: "offset", az: -5 };
        case "offset_10": return { kind: "offset", az: 10 };
        case "offset_m10": return { kind: "offset", az: -10 };
        case "elevation_offset_5": return { kind: "elevation_offset", el: 5 };
        case "elevation_offset_m5": return { kind: "elevation_offset", el: -5 };
        case "elevation_offset_10": return { kind: "elevation_offset", el: 10 };
        case "elevation_offset_m10": return { kind: "elevation_offset", el: -10 };
        default: return null;
      }
    }

    // Upstream hrir_processing.sofa_find_nearest_direction: direction fix is
    // applied to the TARGET angles, distance is plain Euclidean in (az, el)
    // degrees with NO azimuth wrap handling (upstream quirk, kept).
    function sofaFindNearestDirectionAsh(positions, nMeasurements, targetAzimuth, targetElevation, fixValue) {
      let tAz = targetAzimuth;
      let tEl = targetElevation;
      if (fixValue != null) {
        if (typeof fixValue === "string") {
          if (fixValue === "flip_azimuth") tAz = ((-tAz) % 360 + 360) % 360;
          else if (fixValue === "front_back") tAz = (tAz + 180) % 360;
          else if (fixValue === "left_start") tAz = (tAz + 90) % 360;
          else if (fixValue === "right_start") tAz = (((tAz - 90) % 360) + 360) % 360;
          else if (fixValue === "invert_elevation") tEl = -tEl;
          else if (fixValue === "back_cw_start") {
            tAz = (tAz + 180) % 360;
            tAz = ((-tAz) % 360 + 360) % 360;
          }
        } else if (fixValue.kind === "offset") {
          tAz = (((tAz + fixValue.az) % 360) + 360) % 360;
        } else if (fixValue.kind === "elevation_offset") {
          tEl = tEl + fixValue.el;
        }
        tEl = Math.max(-90, Math.min(90, tEl));
      }
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < nMeasurements; i++) {
        const dAz = (Number(positions[i * 3]) || 0) - tAz;
        const dEl = (Number(positions[i * 3 + 1]) || 0) - tEl;
        const dist = Math.sqrt(dEl * dEl + dAz * dAz);
        if (dist < bestDist) { bestDist = dist; bestIdx = i; }
      }
      return bestIdx;
    }

    // Upstream generate_rounded_directions_from_indices (spatial_res 0: 5 deg).
    function roundedDirectionsFromIndicesAsh(nearestIndices, positions) {
      const out = [];
      for (const idxRaw of nearestIndices) {
        const idx = Math.trunc(idxRaw);
        if (idx < 0) continue;
        const az = Number(positions[idx * 3]) || 0;
        const el = Number(positions[idx * 3 + 1]) || 0;
        let azR = 5 * roundHalfEven(az / 5);
        azR = ((azR % 360) + 360) % 360;
        const elR = 5 * roundHalfEven(el / 5);
        out.push([Math.trunc(azR), Math.trunc(elR)]);
      }
      return out;
    }

    async function fetchAshCatalog(force = false) {
      if (ashState.catalogLoaded && !force) return;
      if (ashState.catalogPromise && !force) return await ashState.catalogPromise;

      const badge = document.getElementById("ashSyncBadge");
      badge.textContent = "Syncing ShanonPearce/ASH-Toolset CSV catalogs...";

      ashState.catalogPromise = (async () => {
        try {
          const catOpts = { cache: !force };
          const [metaRes, reverbRes, hrirRes] = await Promise.allSettled([
            fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}metadata.json`, catOpts),
            fetchAshArrayBuffer(ASH_REVERB_META_URL, catOpts),
            fetchAshArrayBuffer(ASH_HRIR_META_URL, catOpts)
          ]);
          const dec = (r) => new TextDecoder().decode(r.value.buf);

          if (metaRes.status === "fulfilled") {
            try { ashState.metadata = JSON.parse(dec(metaRes)); } catch (_) {}
          }

          let spaces = [...ASH_CURATED_SPACES];
          if (reverbRes.status === "fulfilled") {
            const rows = parseCsvRows(dec(reverbRes));
            if (rows.length > 0) {
              spaces = rows
                .filter((r) => r.id)
                .map((r) => {
                  const ghub = r.ghub_link || "";
                  const path = ashRepoRelPath(ghub) || null;
                  const col1 = r.collection_1 || "";
                  const col2 = r.collection_2 || "";
                  const isAnechoic = r.id === "AS-148" || col1.toLowerCase() === "anechoic";
                  return {
                    id: r.id,
                    code: r.id,
                    name: r.name_gui || r.id,
                    category: classifySpaceCategory(r.name_gui, col1, col2),
                    col1,
                    col2,
                    rt60: Math.round((Number(r.meas_rt60) || 0)) / 1000.0,
                    // Upstream Auto mode uses the CSV f_crossover verbatim; 0 disables
                    // sub integration (0 < MIN_FILT_FREQ). Never invent a fallback.
                    fCrossover: parseInt(r.f_crossover, 10) || 0,
                    orderCrossover: parseInt(r.order_crossover, 10) || 9,
                    fadeStart: Number(r.fade_start) || 0,
                    lowRt60: (r.low_rt60 || "").toLowerCase() === "yes",
                    path: isAnechoic ? null : path
                  };
                })
                .sort((a, b) => a.id.localeCompare(b.id));
            }
          }
          ashState.spaces = spaces;

          let datasets = ASH_CURATED_DATASETS;
          if (hrirRes.status === "fulfilled") {
            const rows = parseCsvRows(dec(hrirRes));
            if (rows.length > 0) {
              const dummyMap = new Map();
              const humanMap = new Map();
              for (const r of rows) {
                const ds = r.dataset || "Other";
                const rawUrl = r.url || "";
                const url = rawUrl.startsWith("N/A") ? "" : rawUrl;
                const rawAlt = r.url_alternative || "";
                const urlAlt = rawAlt.includes("drive.google.com") ? "" : rawAlt;
                const shortId = r.name_short || r.name_gui || r.id;
                const item = {
                  id: shortId,
                  name: r.name_gui || shortId,
                  url,
                  urlAlt,
                  npyPath: ASH_NPY_BY_SHORT.get(shortId) || "",
                  flipPolarity: (r.flip_polarity || "").toLowerCase() === "yes"
                };
                const target = (r.hrtf_type || "").toLowerCase().includes("human") ? humanMap : dummyMap;
                if (!target.has(ds)) target.set(ds, []);
                target.get(ds).push(item);
              }
              const toList = (m) => Array.from(m.entries()).map(([id, listeners]) => ({
                id,
                name: `${id} (${listeners.length})`,
                listeners
              }));
              datasets = { dummy: toList(dummyMap), human: toList(humanMap) };
            }
          }
          ashState.datasets = datasets;
          ashState.catalogLoaded = true;
          populateAshSpaceSelect();
          populateAshDatasetSelect();

          const totalListeners = datasets.dummy.reduce((s, d) => s + d.listeners.length, 0) + datasets.human.reduce((s, d) => s + d.listeners.length, 0);
          const ver = ashState.metadata?.version ? `v${ashState.metadata.version}` : "latest";
          badge.textContent = `Synced ASH-Toolset ${ver} (${ashState.spaces.length} spaces, ${totalListeners} SOFA/HRIRs)`;
          showToast(`Catalog synced (${ashState.spaces.length} rooms, ${totalListeners} listeners).`, "success");
        } catch (err) {
          console.warn("ASH catalog fetch error:", err);
          ashState.spaces = [...ASH_CURATED_SPACES];
          ashState.datasets = ASH_CURATED_DATASETS;
          ashState.catalogLoaded = true;
          populateAshSpaceSelect();
          populateAshDatasetSelect();
          const totalListeners = ASH_CURATED_DATASETS.dummy.reduce((s, d) => s + d.listeners.length, 0) + ASH_CURATED_DATASETS.human.reduce((s, d) => s + d.listeners.length, 0);
          badge.textContent = `Saved catalog (v4.2.2): ${ashState.spaces.length} spaces, ${totalListeners} listeners`;
        } finally {
          ashState.catalogPromise = null;
        }
      })();
      return await ashState.catalogPromise;
    }

    function populateAshSpaceSelect() {
      const cat = document.getElementById("ashSpaceCategorySelect").value;
      const sel = document.getElementById("ashSpaceSelect");
      const prev = sel.value;
      const filtered = ashState.spaces.filter((sp) => {
        if (cat === "all") return true;
        if (cat.startsWith("col:")) {
          const want = cat.slice(4);
          return sp.col1 === want || sp.col2 === want;
        }
        return sp.category === cat;
      });
      sel.innerHTML = filtered.map((sp) => `<option value="${sp.id}">${sp.id} — ${String(sp.name).replace(/\s*-\s*AS-\d+\s*$/, "")}${sp.rt60 > 0 ? ` (RT60 ~${sp.rt60.toFixed(2)}s)` : ""}</option>`).join("");
      // No valid previous selection -> upstream GUI default (first CSV space).
      if (filtered.some((sp) => sp.id === prev)) sel.value = prev;
      else if (filtered.length) sel.value = filtered[0].id;
    }

    function populateAshDatasetSelect() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      const dsWrap = document.getElementById("ashDatasetWrap");
      const lWrap = document.getElementById("ashListenerSelectWrap");
      const uWrap = document.getElementById("ashUserSofaWrap");

      if (lType === "user_sofa") {
        dsWrap.classList.add("hidden");
        lWrap.classList.add("hidden");
        uWrap.classList.remove("hidden");
        return;
      }

      dsWrap.classList.remove("hidden");
      lWrap.classList.remove("hidden");
      uWrap.classList.add("hidden");

      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsSel = document.getElementById("ashDatasetSelect");
      const prev = dsSel.value;
      dsSel.innerHTML = list.map((d) => `<option value="${d.id}">${d.name}</option>`).join("");
      if (list.some((d) => d.id === prev)) dsSel.value = prev;
      // Upstream GUI default listener lives in the MMHR dataset (dummy heads).
      else if (lType === "dummy" && list.some((d) => d.id === "MMHR")) dsSel.value = "MMHR";
      populateAshListenerSelect();
    }

    function populateAshListenerSelect() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      if (lType === "user_sofa") return;
      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsId = document.getElementById("ashDatasetSelect").value;
      const ds = list.find((d) => d.id === dsId) || list[0];
      const lSel = document.getElementById("ashListenerSelect");
      if (!ds || !ds.listeners?.length) {
        lSel.innerHTML = `<option value="">No listeners in dataset</option>`;
        return;
      }
      const prevIdx = lSel.value;
      lSel.innerHTML = ds.listeners.map((l, idx) => `<option value="${idx}">${l.name}</option>`).join("");
      if (prevIdx !== "" && ds.listeners[Number(prevIdx)]) lSel.value = prevIdx;
      // Upstream GUI default listener (hrir_metadata.csv default=Yes row).
      else if (lType === "dummy" && ds.id === "MMHR") {
        const pref = ds.listeners.findIndex((l) => l.id === "MMHR-B&K-4128C");
        if (pref >= 0) lSel.value = String(pref);
      }
    }

    async function fetchSelectedRoomFile() {
      const spaceId = document.getElementById("ashSpaceSelect").value;
      const sp = ashState.spaces.find((s) => s.id === spaceId);
      const pill = document.getElementById("ashRoomStatusPill");

      // Upstream: Auto crossover = metadata f_crossover verbatim (0 disables sub
      // integration). Spaces with meas_rt60 = 0 (e.g. AS-148 Anechoic) skip the
      // reverberation integration entirely in generate_integrated_brir.
      if (document.getElementById("ashLfAutoCheck").checked) {
        const autoHz = sp ? (sp.fCrossover || 0) : 0;
        document.getElementById("ashLfXoverSlider").value = String(autoHz);
        document.getElementById("ashLfXoverVal").textContent = `${autoHz} Hz`;
      }

      if (!sp || !sp.path || !(sp.rt60 > 0)) {
        ashState.loadedRoomIr = { id: sp?.id || "AS-148", name: sp?.name || "Anechoic Chamber - AS-148", fs: 44100, rt60: sp?.rt60 || 0, channels: null };
        pill.textContent = !(sp?.rt60 > 0) ? "Anechoic (0.00s)" : "No room file";
        return;
      }

      if (sp.path) {
        const relPath = ashRepoRelPath(sp.path);
        const url = relPath.startsWith("http") ? relPath : `${ASH_GITHUB_RAW_BASE}${relPath}`;
        pill.textContent = "Fetching room...";
        try {
          {
            const { buf } = await fetchAshArrayBuffer(encodeURI(url));
            if (url.toLowerCase().endsWith(".npy")) {
              const npy = parseNpyArrayBuffer(buf);
              const roomNpy = npyRoomToFourCh(npy);
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: roomNpy.fs, rt60: sp.rt60, channels: roomNpy.fourCh, isAshNpy: true, sectors: roomNpy.sectors || null };
              pill.textContent = `ASH NPY (${roomNpy.numFrames} smp)`;
              showToast(`Fetched ASH-Toolset room: ${sp.name}`, "success");
              return;
            } else if (url.toLowerCase().endsWith(".sofa")) {
              const sofa = await parseSofaArrayBuffer(buf, sp.name);
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: sofa.fs, rt60: sp.rt60, sofa };
              pill.textContent = `SOFA Room (${sofa.nMeasurements} pts)`;
              showToast(`Fetched room SOFA: ${sp.name}`, "success");
              return;
            } else if (url.toLowerCase().endsWith(".wav")) {
              const wav = parseWavBuffer(buf);
              ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: wav.sampleRate, rt60: sp.rt60, channels: wav.fourCh };
              pill.textContent = `WAV Room (${wav.numFrames} smp)`;
              showToast(`Fetched room WAV: ${sp.name}`, "success");
              return;
            }
          }
        } catch (err) {
          console.warn("Room file fetch fallback to parametric room:", err);
        }
      }

      ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: 44100, rt60: sp.rt60 || 0, channels: null };
      pill.textContent = `Room Model (RT60 ${(sp.rt60 || 0.35).toFixed(2)}s)`;
    }

    async function fetchSelectedListenerSofa() {
      const lType = document.getElementById("ashListenerTypeSelect").value;
      if (lType === "user_sofa") return;
      const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const dsId = document.getElementById("ashDatasetSelect").value;
      const ds = list.find((d) => d.id === dsId) || list[0];
      const lIdx = parseInt(document.getElementById("ashListenerSelect").value, 10);
      const listener = ds?.listeners?.[lIdx];
      const pill = document.getElementById("ashListenerStatusPill");
      const metaBox = document.getElementById("ashSofaMetaBox");

      if (!listener) return;
      const candidates = [];
      // Canonical target is the upstream GUI-cold semantics: SOFA-built
      // datasets, except gdrive_url_high listeners which upstream always
      // takes from the precompiled repo NPY (no SOFA build).
      if (ASH_GDRIVE_HIGH_IDS.has(listener.id)) {
        if (listener.npyPath) candidates.push({ kind: "npy", url: `${ASH_GITHUB_RAW_BASE}${listener.npyPath}` });
      } else {
        if (listener.url) candidates.push({ kind: "sofa", url: listener.url });
        if (listener.urlAlt) candidates.push({ kind: "sofa", url: listener.urlAlt });
        if (listener.npyPath) candidates.push({ kind: "npy", url: `${ASH_GITHUB_RAW_BASE}${listener.npyPath}` });
      }

      if (candidates.length === 0) {
        pill.textContent = "External Dataset";
        metaBox.textContent = `${listener.name}: No direct SOFA/NPY URL — upload local .sofa or synthesize with analytical HATS model.`;
        ashState.loadedListenerSofa = null;
        return;
      }

      pill.textContent = "Fetching SOFA...";
      metaBox.textContent = `Downloading ${listener.name}...`;
      let lastErr = null;
      for (const cand of candidates) {
        try {
          const { buf, viaProxy, fromCache } = await fetchAshArrayBuffer(encodeURI(cand.url));
          const sofa = cand.kind === "npy"
            ? npyHrirToSofaData(parseNpyArrayBuffer(buf), listener.name)
            : await parseSofaArrayBuffer(buf, listener.name);
          sofa.loadedViaProxy = viaProxy;
          sofa.loadedFromCache = fromCache;
          if (listener.flipPolarity && sofa.irFlat) {
            for (let i = 0; i < sofa.irFlat.length; i++) sofa.irFlat[i] = -sofa.irFlat[i];
            sofa.catalogFlipApplied = true;
          }
          sofa.ashPreprocessed = cand.kind === "npy";
          sofa.loadedKind = cand.kind;
          sofa.loadedListenerKey = `${listener.id}|${cand.kind}`;
          ashState.loadedListenerSofa = sofa;
          const tag = cand.kind === "npy" ? "NPY" : "SOFA";
          pill.textContent = `${tag} Loaded (${sofa.irLen} smp)`;
          const prov = cand.kind === "npy"
            ? (ASH_GDRIVE_HIGH_IDS.has(listener.id) ? "precompiled NPY (gdrive-high)" : "precompiled NPY")
            : "SOFA build";
          metaBox.textContent = `${tag} Loaded: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz | ${prov}${sofa.loadedViaProxy ? " via CORS proxy" : ""}${listener.flipPolarity ? " | polarity flipped" : ""}`;
          showToast(`Loaded listener: ${listener.name}`, "success");
          return;
        } catch (err) {
          lastErr = err;
        }
      }

      pill.textContent = "SOFA Fetch Failed";
      metaBox.textContent = `Could not fetch ${listener.name} (${lastErr?.message || "CORS/network"}). Generation is blocked — set a CORS proxy in Advanced Settings or upload the .sofa locally.`;
      ashState.loadedListenerSofa = null;
    }

    // =========================================================================
    // 1:1 ASH-TOOLSET DSP HELPERS (IFFT, FFT CONVOLUTION, OCTAVE SMOOTH, CEPSTRUM)
    // =========================================================================
    function computeRadix2IFFT(re, im) {
      const n = re.length;
      for (let i = 0; i < n; i++) im[i] = -im[i];
      computeRadix2FFT(re, im);
      const invN = 1.0 / n;
      for (let i = 0; i < n; i++) {
        re[i] *= invN;
        im[i] = -im[i] * invN;
      }
    }

    function convolveFft(a, b) {
      const outLen = a.length + b.length - 1;
      const nFft = nextPowerOf2(outLen);
      const aRe = new Float64Array(nFft);
      const aIm = new Float64Array(nFft);
      const bRe = new Float64Array(nFft);
      const bIm = new Float64Array(nFft);
      aRe.set(a);
      bRe.set(b);
      computeRadix2FFT(aRe, aIm);
      computeRadix2FFT(bRe, bIm);
      for (let i = 0; i < nFft; i++) {
        const re = aRe[i] * bRe[i] - aIm[i] * bIm[i];
        const im = aRe[i] * bIm[i] + aIm[i] * bRe[i];
        aRe[i] = re;
        aIm[i] = im;
      }
      computeRadix2IFFT(aRe, aIm);
      return aRe.slice(0, outLen);
    }

    // Cached-spectrum convolution plan: FFT of the fixed filter `b` is computed
    // once and reused. The per-call arithmetic is identical to convolveFft
    // (same transform, same multiply order), so results are bit-identical.
    function convolveFftPlan(b, nFft) {
      const bRe = new Float64Array(nFft);
      const bIm = new Float64Array(nFft);
      bRe.set(b.subarray(0, Math.min(b.length, nFft)));
      computeRadix2FFT(bRe, bIm);
      return { nFft, bRe, bIm, bLength: b.length, b: Float64Array.from(b) };
    }

    // Reused per-size FFT scratch for planned convolutions (zeroed before
    // each call; the returned slice is a copy). Safe: no reentrancy between
    // fill and use inside this function.
    const _convolveScratchBySize = new Map();
    function convolveFftPlanned(a, plan) {
      const outLen = a.length + plan.bLength - 1;
      if (plan.nFft < nextPowerOf2(outLen)) plan = convolveFftPlan(plan.b, nextPowerOf2(outLen));
      const nFft = plan.nFft;
      let scratch = _convolveScratchBySize.get(nFft);
      if (!scratch) {
        scratch = { re: new Float64Array(nFft), im: new Float64Array(nFft) };
        _convolveScratchBySize.set(nFft, scratch);
      }
      const aRe = scratch.re;
      const aIm = scratch.im;
      aRe.fill(0);
      aIm.fill(0);
      aRe.set(a);
      computeRadix2FFT(aRe, aIm);
      const bRe = plan.bRe, bIm = plan.bIm;
      for (let i = 0; i < nFft; i++) {
        const re = aRe[i] * bRe[i] - aIm[i] * bIm[i];
        const im = aRe[i] * bIm[i] + aIm[i] * bRe[i];
        aRe[i] = re;
        aIm[i] = im;
      }
      computeRadix2IFFT(aRe, aIm);
      return aRe.slice(0, outLen);
    }

    // =========================================================================
    // 1:1 PORTS OF UPSTREAM ASH-TOOLSET DSP (helper_functions.py /
    // brir_generation.py). These replace earlier invented approximations
    // (power-domain smoothing, 1 kHz-anchored clamped inverse, ad-hoc tapers).
    // =========================================================================
    // Reused per-size FFT scratch (zeroed before each call, so results are
    // identical to allocating fresh zeroed buffers). Safe: this function has
    // no await/reentrancy between fill and use, and returns a fresh array.
    const _rfftScratchBySize = new Map();
    // Writes the half-spectrum magnitude into caller-owned `out` (length
    // (nFft>>1)+1) so hot loops can reuse one buffer across signals. Values
    // are identical to rfftMagnitudeAsh, which allocates the output.
    function rfftMagnitudeIntoAsh(arr, nFft, out) {
      let scratch = _rfftScratchBySize.get(nFft);
      if (!scratch) {
        scratch = { re: new Float64Array(nFft), im: new Float64Array(nFft) };
        _rfftScratchBySize.set(nFft, scratch);
      }
      const re = scratch.re;
      const im = scratch.im;
      re.fill(0);
      im.fill(0);
      re.set(arr.subarray(0, Math.min(arr.length, nFft)));
      computeRadix2FFT(re, im);
      const half = (nFft >> 1) + 1;
      for (let b = 0; b < half; b++) out[b] = Math.hypot(re[b], im[b]);
      return out;
    }

    function rfftMagnitudeAsh(arr, nFft) {
      return rfftMagnitudeIntoAsh(arr, nFft, new Float64Array((nFft >> 1) + 1));
    }

    function interpLinearExtrap(xs, ys, xOut) {
      const n = xs.length;
      const out = new Float64Array(xOut.length);
      let j = 0;
      for (let i = 0; i < xOut.length; i++) {
        const x = xOut[i];
        if (n === 1) { out[i] = ys[0]; continue; }
        if (x <= xs[0]) {
          const dx = xs[1] - xs[0];
          out[i] = dx > 0 ? ys[0] + ((x - xs[0]) / dx) * (ys[1] - ys[0]) : ys[0];
          continue;
        }
        if (x >= xs[n - 1]) {
          const dx = xs[n - 1] - xs[n - 2];
          out[i] = dx > 0 ? ys[n - 1] + ((x - xs[n - 1]) / dx) * (ys[n - 1] - ys[n - 2]) : ys[n - 1];
          continue;
        }
        while (j < n - 2 && xs[j + 1] < x) j++;
        while (j > 0 && xs[j] > x) j--;
        const dx = xs[j + 1] - xs[j];
        const t = dx > 0 ? (x - xs[j]) / dx : 0;
        out[i] = ys[j] + t * (ys[j + 1] - ys[j]);
      }
      return out;
    }

    // scipy.ndimage.gaussian_filter1d(sigma, mode='reflect', truncate=4.0).
    // 'reflect' duplicates the edge sample: (d c b a | a b c d | d c b a).
    function gaussianReflectKernelExtAsh(data, sigma) {
      const n = data.length;
      const radius = Math.max(1, Math.floor(4.0 * sigma + 0.5));
      const kernel = new Float64Array(2 * radius + 1);
      let kSum = 0;
      for (let i = -radius; i <= radius; i++) {
        const v = Math.exp(-0.5 * (i / sigma) * (i / sigma));
        kernel[i + radius] = v;
        kSum += v;
      }
      for (let i = 0; i < kernel.length; i++) kernel[i] /= kSum;
      const period = 2 * n;
      const refl = (idx) => {
        let m = idx % period;
        if (m < 0) m += period;
        return m < n ? m : period - 1 - m;
      };
      // Extended (reflected) buffer so the inner loop is a plain dot product.
      const ext = new Float64Array(n + 2 * radius);
      for (let i = -radius; i < n + radius; i++) ext[i + radius] = data[refl(i)];
      return { ext, kernel, radius };
    }

    // Computes outputs [start, end) of gaussianSmooth1dReflect into
    // out[0 .. end-start). Per-output arithmetic (kernel tap order) is
    // identical to the full-array version, so chunked results match exactly.
    function gaussianSmooth1dReflectRange(data, sigma, start, end, out) {
      const n = data.length;
      if (!(sigma > 0) || n <= 1) {
        for (let i = start; i < end; i++) out[i - start] = data[i];
        return;
      }
      const { ext, kernel, radius } = gaussianReflectKernelExtAsh(data, sigma);
      for (let i = start; i < end; i++) {
        let acc = 0;
        const base = i;
        for (let k = 0; k <= 2 * radius; k++) acc += kernel[k] * ext[base + k];
        out[i - start] = acc;
      }
    }

    function gaussianSmooth1dReflect(data, sigma) {
      const n = data.length;
      const out = new Float64Array(data);
      if (!(sigma > 0) || n <= 1) return out;
      const { ext, kernel, radius } = gaussianReflectKernelExtAsh(data, sigma);
      for (let i = 0; i < n; i++) {
        let acc = 0;
        const base = i;
        for (let k = 0; k <= 2 * radius; k++) acc += kernel[k] * ext[base + k];
        out[i] = acc;
      }
      return out;
    }

    // Upstream smooth_gaussian_octave(): log-domain fractional-octave Gaussian
    // smoothing via geometric resampling, sigma = (points_per_octave/fraction)/2.5.
    // Prepare/finish split so callers can run the Gaussian stage in workers
    // (chunked by output range) while the interp stages stay put. The
    // composition is exactly smoothGaussianOctaveAsh.
    function smoothGaussianOctavePrepareAsh(halfMag, fraction = 6) {
      const numBins = halfMag.length;
      const db = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) db[i] = 20.0 * Math.log10(Math.max(halfMag[i], 1e-12));
      const xs = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) xs[i] = i;
      const logIndices = new Float64Array(numBins);
      const topLog = Math.log(Math.max(1, numBins - 1));
      for (let j = 0; j < numBins; j++) logIndices[j] = Math.exp((topLog * j) / Math.max(1, numBins - 1));
      const logSpectrum = interpLinearExtrap(xs, db, logIndices);
      const numOctaves = Math.log2(Math.max(1, numBins - 1));
      const pointsPerOctave = numBins / Math.max(1e-9, numOctaves);
      const sigma = pointsPerOctave / Math.max(1e-9, fraction) / 2.5;
      return { db, logIndices, logSpectrum, sigma, numBins };
    }

    function smoothGaussianOctaveFinishAsh(prep, logSmoothed) {
      const { db, logIndices, numBins } = prep;
      const idxArr = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) idxArr[i] = i;
      const smoothedDb = interpLinearExtrap(logIndices, logSmoothed, idxArr);
      smoothedDb[0] = db[0];
      const out = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) out[i] = Math.pow(10.0, smoothedDb[i] / 20.0);
      return out;
    }

    function smoothGaussianOctaveAsh(halfMag, nFft, fraction = 6) {
      const prep = smoothGaussianOctavePrepareAsh(halfMag, fraction);
      return smoothGaussianOctaveFinishAsh(prep, gaussianSmooth1dReflect(prep.logSpectrum, prep.sigma));
    }

    // Upstream level_spectrum_ends(): flatten ends to the edge bins, then (when
    // smooth_win >= 1) 1/12-octave Gaussian smoothing — the smooth_win value
    // itself is unused upstream beyond that trigger.
    function levelSpectrumEndsAsh(halfMag, lowFreq, highFreq, nFft, fs, smoothWin = 1) {
      const len = halfMag.length;
      const out = new Float64Array(halfMag);
      const freqRes = fs / nFft;
      let lowBin = Math.floor(lowFreq / freqRes);
      let highBin = Math.min(len - 1, Math.floor(highFreq / freqRes));
      lowBin = Math.min(lowBin, highBin);
      if (lowBin > 0) for (let i = 0; i < lowBin; i++) out[i] = halfMag[lowBin];
      if (highBin < len && highBin > 0) for (let i = highBin; i < len; i++) out[i] = halfMag[highBin - 1];
      if (smoothWin >= 1) return smoothGaussianOctaveAsh(out, nFft, 12);
      return out;
    }

    function hannWindowValue(m, k) {
      if (m <= 1) return 1.0;
      return 0.5 - 0.5 * Math.cos((2.0 * Math.PI * k) / (m - 1));
    }

    // Upstream build_min_phase_filter() ("enhanced") and
    // build_min_phase_filter_simple(): real-cepstrum minimum-phase FIR.
    // mode: "enhanced" (fade from truncateLen/4) | "simple" (fade over second
    // half) | "linear" (local extra: zero-phase symmetric FIR, same magnitude).
    function buildMinPhaseFilterAsh(halfMag, nFft, truncateLen, mode = "enhanced") {
      const half = (nFft >> 1) + 1;
      const logRe = new Float64Array(nFft);
      const logIm = new Float64Array(nFft);
      for (let k = 0; k < half; k++) {
        const lm = Math.log(Math.max(Math.abs(halfMag[k]), 1e-8));
        logRe[k] = lm;
        if (k > 0 && k < nFft - k) logRe[nFft - k] = lm;
      }
      computeRadix2IFFT(logRe, logIm);
      for (let i = 1; i < (nFft >> 1); i++) logRe[i] *= 2.0;
      for (let i = (nFft >> 1) + 1; i < nFft; i++) logRe[i] = 0.0;
      logIm.fill(0.0);
      computeRadix2FFT(logRe, logIm);
      for (let i = 0; i < nFft; i++) {
        const mag = Math.exp(Math.max(-30, Math.min(30, logRe[i])));
        const ph = logIm[i];
        logRe[i] = mag * Math.cos(ph);
        logIm[i] = mag * Math.sin(ph);
      }
      computeRadix2IFFT(logRe, logIm);
      const out = logRe.slice(0, truncateLen);
      if (mode === "simple") {
        for (let j = 0; j < truncateLen; j++) out[j] *= hannWindowValue(2 * truncateLen, truncateLen + j);
      } else {
        const fadeStart = Math.floor(truncateLen / 4);
        const fadeLen = truncateLen - fadeStart;
        if (fadeLen > 0) {
          for (let j = 0; j < fadeLen; j++) out[fadeStart + j] *= hannWindowValue(2 * fadeLen, fadeLen + j);
        }
      }
      return out;
    }

    // ---- Spatial-resolution direction grids (upstream CN.SP... tables) ----
    // Process grid (variant 0): elev multiple of PR step, azim multiple of 5.
    function ashProcessElevs(spatialRes) {
      const out = [];
      if (spatialRes === 0) { for (let e = -60; e <= 60; e += 15) out.push(e); }
      else { for (let e = -60; e <= 60; e += 5) out.push(e); }
      return out;
    }
    // Post-processing grid (variant 1) — also the max_amp domain upstream.
    function ashPostGrid(spatialRes) {
      if (spatialRes === 2) {
        const elevs = [], azims = [];
        for (let e = -60; e <= 60; e += 5) elevs.push(e);
        for (let a = 0; a < 360; a += 5) azims.push(a);
        return { elevs, azims };
      }
      const azSet = new Set(ASH_POST_AZIMS_CIRC);
      for (let a = 0; a < 360; a += 15) azSet.add(a);
      const azims = [...azSet].sort((x, y) => x - y);
      if (spatialRes === 1) {
        // elev %15==0 within -45..45, plus ELEV_ANGLES_WAV_MED extras
        const es = new Set([-45, -30, -15, -10, -5, 0, 5, 10, 15, 30, 45]);
        return { elevs: [...es].sort((x, y) => x - y), azims };
      }
      return { elevs: [-30, -15, 0, 15, 30], azims };
    }

    function solveCholeskyAsh(amat, bvec) {
      const n = bvec.length;
      const L = Float64Array.from(amat);
      for (let i = 0; i < n; i++) {
        for (let j = 0; j <= i; j++) {
          let s = L[i * n + j];
          for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
          if (i === j) {
            if (!(s > 0) || !isFinite(s)) return null;
            L[i * n + j] = Math.sqrt(s);
          } else {
            L[i * n + j] = s / L[j * n + j];
          }
        }
        for (let j = i + 1; j < n; j++) L[i * n + j] = 0;
      }
      const y = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        let s = bvec[i];
        for (let k = 0; k < i; k++) s -= L[i * n + k] * y[k];
        y[i] = s / L[i * n + i];
      }
      const x = new Float64Array(n);
      for (let i = n - 1; i >= 0; i--) {
        let s = y[i];
        for (let k = i + 1; k < n; k++) s -= L[k * n + i] * x[k];
        x[i] = s / L[i * n + i];
      }
      return x;
    }

    // Upstream equalize_brirs_parametric calibration mode (50 peaking SOS,
    // bounds f0/gain/Q). scipy fits with L-BFGS-B on the same objective; we
    // fit the identical residual with bound-projected Levenberg–Marquardt and
    // an analytic Jacobian — validated by response diff, not bit-exactness.
    function buildParametricEqAsh(halfMagInv, lowHz, highHz) {
      const fs = 44100, nFftP = 8192, halfP = (nFftP >> 1) + 1, numF = 50, nPar = numF * 3;
      const invLen = halfMagInv.length;
      const diffDb = new Float64Array(halfP);
      for (let i = 0; i < halfP; i++) {
        const pos = (i * (invLen - 1)) / (halfP - 1);
        const lo = Math.floor(pos), hi = Math.min(invLen - 1, lo + 1), t = pos - lo;
        const mag = Math.max(halfMagInv[lo] * (1 - t) + halfMagInv[hi] * t, 1e-12);
        diffDb[i] = Math.max(-20, Math.min(20, 20.0 * Math.log10(mag)));
      }
      const fitSet = new Set();
      for (let j = 0; j < 512; j++) {
        const v = Math.exp((Math.log(4096) * j) / 511);
        fitSet.add(Math.max(1, Math.min(4096, Math.trunc(v))));
      }
      const fitIdx = [...fitSet].sort((a, b) => a - b);
      const nFit = fitIdx.length;
      const target = new Float64Array(nFit);
      const zw = new Float64Array(nFit), z1r = new Float64Array(nFit), z1i = new Float64Array(nFit);
      const z2r = new Float64Array(nFit), z2i = new Float64Array(nFit);
      for (let i = 0; i < nFit; i++) {
        const idx = fitIdx[i];
        target[i] = diffDb[idx];
        const w = (2.0 * Math.PI * idx) / nFftP;
        zw[i] = w;
        z1r[i] = Math.cos(w); z1i[i] = -Math.sin(w);
        z2r[i] = Math.cos(2 * w); z2i[i] = -Math.sin(2 * w);
      }
      const p = new Float64Array(nPar), loB = new Float64Array(nPar), hiB = new Float64Array(nPar);
      for (let k = 0; k < numF; k++) {
        const f0 = Math.exp(Math.log(lowHz) + ((Math.log(highHz) - Math.log(lowHz)) * k) / (numF - 1));
        const pos = Math.min(halfP - 1.001, (f0 * nFftP) / fs);
        const lo = Math.floor(pos), g0 = diffDb[lo] + (diffDb[lo + 1] - diffDb[lo]) * (pos - lo);
        // Optimise in [ln f0, gain, ln Q] — raw-Hz parameters are badly scaled for LM.
        p[k * 3] = Math.log(f0); p[k * 3 + 1] = g0; p[k * 3 + 2] = 0.0;
        loB[k * 3] = Math.log(lowHz); hiB[k * 3] = Math.log(highHz);
        loB[k * 3 + 1] = -15; hiB[k * 3 + 1] = 15;
        loB[k * 3 + 2] = Math.log(0.5); hiB[k * 3 + 2] = Math.log(5.0);
      }
      const C20 = 20.0 / Math.LN10;
      function evalResp(pp, wantJac) {
        const resp = new Float64Array(nFit);
        const jac = wantJac ? new Float64Array(nFit * nPar) : null;
        for (let k = 0; k < numF; k++) {
          const f0 = Math.exp(pp[k * 3]), gain = pp[k * 3 + 1], Q = Math.exp(pp[k * 3 + 2]);
          const A = Math.pow(10.0, gain / 40.0);
          const w0 = (2.0 * Math.PI * f0) / fs;
          const sinW0 = Math.sin(w0), cosW0 = Math.cos(w0);
          const alpha = sinW0 / (2.0 * Q);
          const b0 = 1 + alpha * A, b1 = -2 * cosW0, b2 = 1 - alpha * A;
          const a0 = 1 + alpha / A, a1 = -2 * cosW0, a2 = 1 - alpha / A;
          // coeff derivatives wrt [f0, gain, Q]
          const dw = (2.0 * Math.PI) / fs;
          const dA = (A * Math.LN10) / 40.0;
          const dalphaF = (cosW0 / (2.0 * Q)) * dw, dcosF = -sinW0 * dw;
          const dalphaQ = -alpha / Q;
          const derivs = [
            [dalphaF * A, -2 * dcosF, -dalphaF * A, dalphaF / A, -2 * dcosF, -dalphaF / A],
            [alpha * dA, 0, -alpha * dA, (-alpha * dA) / (A * A), 0, (alpha * dA) / (A * A)],
            [dalphaQ * A, 0, -dalphaQ * A, dalphaQ / A, 0, -dalphaQ / A]
          ];
          for (let i = 0; i < nFit; i++) {
            const Nr = b0 + b1 * z1r[i] + b2 * z2r[i];
            const Ni = b1 * z1i[i] + b2 * z2i[i];
            const Dr = a0 + a1 * z1r[i] + a2 * z2r[i];
            const Di = a1 * z1i[i] + a2 * z2i[i];
            const dd = Dr * Dr + Di * Di;
            const Hr = (Nr * Dr + Ni * Di) / dd;
            const Hi = (Ni * Dr - Nr * Di) / dd;
            const mag = Math.hypot(Hr, Hi);
            resp[i] += 20.0 * Math.log10(mag + 1e-12);
            if (jac) {
              const nn = Nr * Nr + Ni * Ni;
              const fac = C20 * (mag / (mag + 1e-12));
              for (let q = 0; q < 3; q++) {
                const dv = derivs[q];
                const Npr = dv[0] + dv[1] * z1r[i] + dv[2] * z2r[i];
                const Npi = dv[1] * z1i[i] + dv[2] * z2i[i];
                const Dpr = dv[3] + dv[4] * z1r[i] + dv[5] * z2r[i];
                const Dpi = dv[4] * z1i[i] + dv[5] * z2i[i];
                const dre = (Npr * Nr + Npi * Ni) / nn - (Dpr * Dr + Dpi * Di) / dd;
                // chain rule into log-parameter space: d/dlnf0 = f0*d/df0, d/dlnQ = Q*d/dQ
                jac[i * nPar + k * 3 + q] = fac * dre * (q === 0 ? f0 : q === 2 ? Q : 1);
              }
            }
          }
        }
        return { resp, jac };
      }
      let cur = evalResp(p, true);
      let r = new Float64Array(nFit);
      let cost = 0;
      for (let i = 0; i < nFit; i++) { r[i] = cur.resp[i] - target[i]; cost += r[i] * r[i]; }
      let lambda = 1e-3, stale = 0;
      for (let iter = 0; iter < 250; iter++) {
        const JTJ = new Float64Array(nPar * nPar);
        const JTr = new Float64Array(nPar);
        for (let i = 0; i < nFit; i++) {
          const rowOff = i * nPar, ri = r[i];
          for (let a = 0; a < nPar; a++) {
            const ja = cur.jac[rowOff + a];
            if (ja === 0) continue;
            JTr[a] += ja * ri;
            for (let b = a; b < nPar; b++) JTJ[a * nPar + b] += ja * cur.jac[rowOff + b];
          }
        }
        for (let a = 0; a < nPar; a++) for (let b = a + 1; b < nPar; b++) JTJ[b * nPar + a] = JTJ[a * nPar + b];
        let accepted = false;
        for (let attempt = 0; attempt < 30; attempt++) {
          const Amat = Float64Array.from(JTJ);
          for (let d = 0; d < nPar; d++) Amat[d * nPar + d] += lambda * JTJ[d * nPar + d] + 1e-12;
          const neg = new Float64Array(nPar);
          for (let d = 0; d < nPar; d++) neg[d] = -JTr[d];
          const delta = solveCholeskyAsh(Amat, neg);
          if (!delta) { lambda *= 10; continue; }
          const pTrial = new Float64Array(nPar);
          for (let d = 0; d < nPar; d++) pTrial[d] = Math.max(loB[d], Math.min(hiB[d], p[d] + delta[d]));
          const tr = evalResp(pTrial, false);
          let tc = 0;
          for (let i = 0; i < nFit; i++) { const e = tr.resp[i] - target[i]; tc += e * e; }
          if (tc < cost) {
            const rel = (cost - tc) / Math.max(cost, 1e-30);
            p.set(pTrial);
            cost = tc;
            lambda = Math.max(lambda / 3, 1e-12);
            accepted = true;
            if (rel < 1e-11) stale++; else stale = 0;
            break;
          }
          lambda *= 10;
          if (lambda > 1e13) break;
        }
        if (!accepted) break;
        cur = evalResp(p, true);
        for (let i = 0; i < nFit; i++) r[i] = cur.resp[i] - target[i];
        if (stale >= 3) break;
      }
      const sections = [];
      for (let k = 0; k < numF; k++) {
        const f0 = Math.exp(p[k * 3]), gain = p[k * 3 + 1], Q = Math.exp(p[k * 3 + 2]);
        const A = Math.pow(10.0, gain / 40.0);
        const w0 = (2.0 * Math.PI * f0) / fs;
        const alpha = Math.sin(w0) / (2.0 * Q), cosW0 = Math.cos(w0);
        const b0 = 1 + alpha * A, b1 = -2 * cosW0, b2 = 1 - alpha * A;
        const a0 = 1 + alpha / A, a1 = -2 * cosW0, a2 = 1 - alpha / A;
        sections.push({ b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 });
      }
      const impulse = new Float64Array(nFftP);
      impulse[0] = 1.0;
      return sosFilterAsh(impulse, sections);
    }

    // scipy.signal.butter(..., output='sos') equivalent: digital Butterworth
    // SOS sections via bilinear transform of the analog prototype.
    function designButterworthSosAsh(cutoff, fs, order, bType) {
      const N = Math.max(1, Math.round(order));
      const isLp = bType !== "hp";
      const Wa = 2.0 * fs * Math.tan((Math.PI * cutoff) / fs);
      const sections = [];
      const bilinearPole = (pre, pim) => {
        // z = (2fs + s) / (2fs - s)
        const nr = 2.0 * fs + pre, ni = pim;
        const dr = 2.0 * fs - pre, di = -pim;
        const dd = dr * dr + di * di;
        return { re: (nr * dr + ni * di) / dd, im: (ni * dr - nr * di) / dd };
      };
      const nPairs = Math.floor(N / 2);
      for (let k = 1; k <= nPairs; k++) {
        const ang = Math.PI / 2 + ((2 * k - 1) * Math.PI) / (2 * N);
        const z = bilinearPole(Wa * Math.cos(ang), Wa * Math.sin(ang));
        // Conjugate pole pair; double zero at z=-1 (LP) / z=+1 (HP).
        sections.push(isLp
          ? { b0: 1, b1: 2, b2: 1, a1: -2.0 * z.re, a2: z.re * z.re + z.im * z.im }
          : { b0: 1, b1: -2, b2: 1, a1: -2.0 * z.re, a2: z.re * z.re + z.im * z.im });
      }
      if (N % 2 === 1) {
        const zr = (2.0 * fs - Wa) / (2.0 * fs + Wa);
        // Real pole section with a single finite zero (LP z=-1 / HP z=+1).
        sections.push(isLp
          ? { b0: 1, b1: 1, b2: 0, a1: -zr, a2: 0 }
          : { b0: 1, b1: -1, b2: 0, a1: -zr, a2: 0 });
      }
      // Normalize: LP gain 1 at DC (z=1), HP gain 1 at Nyquist (z=-1).
      const z0inv = isLp ? 1.0 : -1.0; // z0^-1 at evaluation point
      let total = 1.0;
      for (const s of sections) {
        const bVal = s.b0 + s.b1 * z0inv + s.b2 * z0inv * z0inv;
        const aVal = 1.0 + s.a1 * z0inv + s.a2 * z0inv * z0inv;
        total *= bVal / aVal;
      }
      if (total !== 0 && isFinite(total) && sections.length) {
        const g = 1.0 / total;
        sections[0].b0 *= g; sections[0].b1 *= g; sections[0].b2 *= g;
      }
      return sections;
    }

    // scipy.signal.sosfilt equivalent (DF2T per section, optional zi state).
    function sosFilterAsh(arr, sosSections, zis = null) {
      // Two ping-pong buffers for the whole cascade (per-call allocations,
      // returned array is caller-owned): identical per-sample arithmetic to
      // allocating a fresh output per section.
      let bufA = new Float64Array(arr);
      if (!sosSections.length) return bufA;
      let bufB = new Float64Array(arr.length);
      for (let si = 0; si < sosSections.length; si++) {
        const s = sosSections[si];
        const x = bufA;
        const y = bufB;
        let z1 = zis ? zis[si].z1 : 0, z2 = zis ? zis[si].z2 : 0;
        for (let i = 0; i < x.length; i++) {
          const inS = x[i];
          const outS = s.b0 * inS + z1;
          z1 = s.b1 * inS - s.a1 * outS + z2;
          z2 = s.b2 * inS - s.a2 * outS;
          y[i] = outS;
        }
        bufA = y;
        bufB = x;
      }
      return bufA;
    }

    // scipy.signal.sosfilt_zi equivalent: per-section steady-state DF2T
    // state for a constant input x0 (cascade DC gains propagate sectionwise).
    function sosZiSteadyStateAsh(sosSections, x0) {
      const zis = [];
      let u = x0;
      for (const s of sosSections) {
        const gSection = (s.b0 + s.b1 + s.b2) / (1.0 + s.a1 + s.a2);
        const out = u * gSection;
        zis.push({ z1: out - s.b0 * u, z2: s.b2 * u - s.a2 * out });
        u = out;
      }
      return zis;
    }

    // scipy.signal.sosfiltfilt equivalent (padtype='even', Gustafsson zi).
    // The padded-extension buffer is reused per size (every index is written
    // below before use; sosFilterAsh copies it, so reuse is safe).
    const _filtfiltScratchBySize = new Map();
    function sosFiltfiltAsh(arr, sosSections) {
      const n = arr.length;
      if (n <= 1 || !sosSections.length) return new Float64Array(arr);
      const padlen = Math.min(20000, n - 1);
      const scratchKey = `${n}:${padlen}`;
      let xp = _filtfiltScratchBySize.get(scratchKey);
      if (!xp) {
        xp = new Float64Array(n + 2 * padlen);
        _filtfiltScratchBySize.set(scratchKey, xp);
      }
      xp.set(arr, padlen);
      // scipy even_ext: plain mirror about the edge samples (no 2*x0 offset):
      // left = x[padlen], x[padlen-1], ..., x[1]; right = x[n-2], ..., x[n-1-padlen].
      for (let j = 0; j < padlen; j++) xp[j] = arr[padlen - j];
      for (let j = 0; j < padlen; j++) xp[padlen + n + j] = arr[n - 2 - j];
      let y = sosFilterAsh(xp, sosSections, sosZiSteadyStateAsh(sosSections, xp[0]));
      y.reverse();
      y = sosFilterAsh(y, sosSections, sosZiSteadyStateAsh(sosSections, y[0]));
      y.reverse();
      return y.slice(padlen, padlen + n);
    }

    // Upstream get_filter_sos + apply_sos_filter dispatch. Zero-phase uses
    // true sosfiltfilt (order halved first, as upstream get_filter_sos does).
    function applyButterworthAsh(arr, cutoff, fs, order, bType, zeroPhase) {
      if (!(cutoff >= 8)) return new Float64Array(arr);
      if (zeroPhase) {
        const effOrder = Math.max(1, Math.floor(order / 2));
        return sosFiltfiltAsh(arr, designButterworthSosAsh(cutoff, fs, effOrder, bType));
      }
      return sosFilterAsh(arr, designButterworthSosAsh(cutoff, fs, order, bType));
    }

    // Upstream normalize_brir_band(): single global scalar so the log-domain
    // (dB) mean magnitude over [f0,f1] across ALL channels equals 0 dB,
    // measured on the first analysisSamples zero-padded to nFft.
    function normalizeBrirBandAsh(channels, fs, nFft, f0, f1, analysisSamples = 10000) {
      const fbStart = Math.floor((f0 * nFft) / fs);
      const fbEnd = Math.floor((f1 * nFft) / fs);
      let sumDb = 0, count = 0;
      const mag = new Float64Array((nFft >> 1) + 1);
      for (const ch of channels) {
        const seg = ch.subarray(0, Math.min(analysisSamples, ch.length, nFft));
        rfftMagnitudeIntoAsh(seg, nFft, mag);
        for (let b = fbStart; b < fbEnd && b < mag.length; b++) {
          sumDb += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
          count++;
        }
      }
      if (!count) return 1.0;
      const avgMag = Math.max(1e-12, Math.pow(10.0, sumDb / count / 20.0));
      for (const ch of channels) for (let i = 0; i < ch.length; i++) ch[i] /= avgMag;
      return avgMag;
    }

    // Upstream get_crop_index_relative().
    function getCropIndexRelativeAsh(absArr, thresholdDb, tailIgnore = 0, headIgnore = 0, minFloorDb = -140.0) {
      const arrayLen = absArr.length;
      if (arrayLen === 0) return 0;
      tailIgnore = Math.min(tailIgnore, arrayLen >> 1);
      headIgnore = Math.max(0, Math.min(headIgnore, arrayLen - 1));
      const validLen = arrayLen - tailIgnore;
      if (validLen <= 0) return 0;
      if (headIgnore >= validLen) return 0;
      let peak = 0;
      for (let i = headIgnore; i < validLen; i++) if (absArr[i] > peak) peak = absArr[i];
      if (peak <= 0) return 0;
      const thrDb = Math.max(thresholdDb, minFloorDb);
      const thr = peak * Math.pow(10.0, thrDb / 20.0);
      let lastIdx = -1;
      for (let i = validLen - 1; i >= 0; i--) {
        if (absArr[i] > thr) { lastIdx = i; break; }
      }
      if (lastIdx < 0) return 0;
      if (tailIgnore > 0 && lastIdx === validLen - 1) return arrayLen - 1;
      return lastIdx;
    }

    // Upstream reverberation fade-out window (brir_generation.py): with
    // fade_start>0, unity then a 4000-sample Hann fade starting at
    // fade_start*0.95 ms; otherwise unity to 0.9*nFft then Hann to zero.
    function buildAshFadeWindow(nFft, fadeStartMs, fs) {
      const out = new Float64Array(nFft);
      const nFadeWinStart = Math.trunc((fadeStartMs * 0.95 / 1000.0) * fs);
      // At higher local sample rates the fade start can exceed the fixed
      // upstream FFT length; fall back to the no-fade-start window instead
      // of silencing the room (upstream 44.1 kHz never reaches this case).
      const noiseFade = fadeStartMs > 0 && nFadeWinStart < nFft;
      const rt60SnapStart = Math.trunc(nFft * 0.9);
      if (noiseFade) {
        for (let i = 0; i < Math.min(nFadeWinStart, nFft); i++) out[i] = 1.0;
        for (let j = 0; j < 4000; j++) {
          const idx = nFadeWinStart + j;
          if (idx < nFft) out[idx] = hannWindowValue(8000, 4000 + j);
        }
      } else {
        for (let i = 0; i < Math.min(rt60SnapStart, nFft); i++) out[i] = 1.0;
        const lSize = Math.abs(rt60SnapStart - nFft) * 2;
        for (let idx = rt60SnapStart; idx < nFft; idx++) {
          out[idx] = hannWindowValue(lSize, lSize / 2 + (idx - rt60SnapStart));
        }
      }
      return out;
    }

    // =========================================================================
    // UPSTREAM EQ / LF DATASET FETCHERS (room targets, driver-ear comp,
    // loudness comp, LF-extension BRIRs, headphone roll-off comp). Row indices
    // follow the upstream metadata CSVs exactly (headphone_comp rows are
    // indexed over ALL rows including hidden legacy ones, as upstream does).
    // =========================================================================
    const ASH_ROOM_TARGET_FIR_INDEX = {
      flat: 0, ash: 1, harman: 2, hats: 3, toole: 4, rtings: 5,
      ash_low: 6, harman_low: 7, hats_low: 8, toole_low: 9, rtings_low: 10,
      ash_flat_highs: 11, harman_flat_highs: 12, hats_flat_highs: 13, toole_flat_highs: 14, rtings_flat_highs: 15,
      audioadvice3: 16, audioadvice4: 17, audioadvice5: 18, nad: 19,
      harman4db: 20, harman6db: 21, harman8db: 22, stormlcr: 23, stormsurround: 24,
      audioadvice3fh: 25, audioadvice4fh: 26, audioadvice5fh: 27, nadfh: 28, stormlcrfh: 29, stormsurroundfh: 30
    };
    const ASH_HP_COMP_FIR_INDEX = { none: 0, ie: 1, oe: 2, one: 2, standard: 2, ffku: 3, ffavg: 4, oe37: 5, oe41: 6, rf: 7 };
    const ASH_ELF_FIR_INDEX = {
      none: 0, ash_ie: 1, ash_oe: 2, iso100_50: 3, iso100_75: 4, iso100: 5,
      iso80_50: 6, iso80_75: 7, iso80: 8, ash_ie_red: 9, ash_oe_v37: 10,
      mild: 6, moderate: 8, low: 3 // legacy local keys -> nearest upstream ELF entries
    };

    async function fetchAshNpyMatrix(relPath) {
      if (!ashState.npyCache) ashState.npyCache = new Map();
      if (!ashState.npyCache.has(relPath)) {
        const p = (async () => {
          const { buf } = await fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}${relPath}`);
          return parseNpyArrayBuffer(buf);
        })();
        // Never cache a rejected promise: a later retry must be able to succeed.
        p.catch(() => { if (ashState.npyCache.get(relPath) === p) ashState.npyCache.delete(relPath); });
        ashState.npyCache.set(relPath, p);
      }
      return ashState.npyCache.get(relPath);
    }

    // All ASH EQ/LF datasets are native 44.1 kHz and the whole synthesis runs
    // at 44.1 kHz (upstream CN.FS); no resampling here.
    function ashNpyMatrixRow(npyArr, rowIdx) {
      const rowLen = npyArr.shape[npyArr.shape.length - 1];
      const off = rowIdx * rowLen;
      const row = new Float64Array(rowLen);
      for (let i = 0; i < rowLen; i++) row[i] = Number(npyArr.values[off + i]) || 0;
      return row;
    }

    // Throws on fetch failure (fail-closed): upstream generation would error
    // on a missing dict entry, and silently dropping an EQ component changes
    // the sound. Returns null only for local-only keys with no upstream row
    // (bk1974/tilt1db legacy room targets, handled by biquads in js/17).
    async function fetchAshEqFir(kind, key) {
      if (kind === "room") {
        if (key === "user") {
          if (!ashState.userRoomTargetFir) throw new Error("User room target .npy not uploaded.");
          return ashState.userRoomTargetFir;
        }
        const idx = ASH_ROOM_TARGET_FIR_INDEX[key];
        if (idx === undefined) return null;
        const m = await fetchAshNpyMatrix("data/interim/room_targets/room_targets_firs.npy");
        return ashNpyMatrixRow(m, idx);
      }
      if (kind === "pinna") {
        const idx = ASH_HP_COMP_FIR_INDEX[key];
        if (idx === undefined) throw new Error(`Unknown driver-to-ear key: ${key}`);
        const m = await fetchAshNpyMatrix("data/interim/headphone_comp/headphone_ear_comp_dataset.npy");
        return ashNpyMatrixRow(m, idx);
      }
      if (kind === "elf") {
        const idx = ASH_ELF_FIR_INDEX[key];
        if (idx === undefined) throw new Error(`Unknown loudness-comp key: ${key}`);
        const m = await fetchAshNpyMatrix("data/interim/loudness_comp/loudness_comp_dataset.npy");
        return ashNpyMatrixRow(m, idx);
      }
      throw new Error(`Unknown EQ FIR kind: ${kind}`);
    }

    // Upstream LF-extension BRIRs: data/interim/lf_brir/lf_brir_dataset_<a-p>.npy,
    // shape [2, N] at 44100 Hz (L/R ear responses, direction-independent).
    async function fetchAshLfBrir(key) {
      if (key === "user") {
        if (!ashState.userSubChs) throw new Error("User LF-extension .npy not uploaded.");
        return ashState.userSubChs;
      }
      const letter = String(key || "").replace(/^resp_/, "");
      if (!/^[a-p]$/.test(letter)) throw new Error(`Unknown LF-extension key: ${key}`);
      const m = await fetchAshNpyMatrix(`data/interim/lf_brir/lf_brir_dataset_${letter}.npy`);
      const perCh = Math.floor(m.values.length / 2);
      const chs = [0, 1].map((c) => {
        const row = new Float64Array(perCh);
        for (let i = 0; i < perCh; i++) row[i] = Number(m.values[c * perCh + i]) || 0;
        return row;
      });
      return chs;
    }

    function parseMonoWavFir(arrayBuffer) {
      const view = new DataView(arrayBuffer);
      if (view.byteLength < 44) return null;
      const fourCC = (o) => String.fromCharCode(view.getUint8(o), view.getUint8(o + 1), view.getUint8(o + 2), view.getUint8(o + 3));
      if (fourCC(0) !== "RIFF" || fourCC(8) !== "WAVE") return null;
      let offset = 12, audioFormat = 1, numCh = 1, bits = 16;
      while (offset + 8 <= view.byteLength) {
        const id = fourCC(offset);
        const size = view.getUint32(offset + 4, true);
        const body = offset + 8;
        if (id === "fmt " && size >= 16) {
          audioFormat = view.getUint16(body, true);
          numCh = view.getUint16(body + 2, true) || 1;
          bits = view.getUint16(body + 14, true);
        } else if (id === "data") {
          const bps = Math.max(1, bits >> 3);
          const frames = Math.floor(size / (numCh * bps));
          const out = new Float64Array(frames);
          for (let f = 0; f < frames; f++) {
            const ptr = body + f * numCh * bps;
            let v = 0;
            if (audioFormat === 3 && bits === 32) v = view.getFloat32(ptr, true);
            else if (audioFormat === 3 && bits === 64) v = view.getFloat64(ptr, true);
            else if (audioFormat === 1 && bits === 24) {
              const iv = view.getUint8(ptr) | (view.getUint8(ptr + 1) << 8) | (view.getUint8(ptr + 2) << 16);
              v = (iv & 0x800000 ? iv - 0x1000000 : iv) / 8388608.0;
            } else if (audioFormat === 1 && bits === 32) v = view.getInt32(ptr, true) / 2147483648.0;
            else if (bits === 16) v = view.getInt16(ptr, true) / 32768.0;
            else if (bits === 8) v = (view.getUint8(ptr) - 128) / 128.0;
            out[f] = v;
          }
          return out;
        }
        offset = body + size + (size & 1);
      }
      return null;
    }

    // Upstream 'low_frequency_roll-off_compensation.wav'; when the option is
    // off upstream convolve data_lf_comp_eq=impulse[0:32] (a delta), so we
    // return a single delta tap in that case.
    async function fetchAshHpRolloffFir(enabled) {
      if (!enabled) return new Float64Array([1.0]);
      const { buf } = await fetchAshArrayBuffer(`${ASH_GITHUB_RAW_BASE}data/interim/low_frequency_roll-off_compensation.wav`);
      const row = parseMonoWavFir(buf);
      if (!row) throw new Error("Could not parse ASH low_frequency_roll-off_compensation.wav");
      return row;
    }

    // =========================================================================
    // scipy.signal.resample_poly port (window=('kaiser', 5.0), padtype='constant'),
    // matching upstream hf.resample_signal(mode='Performance') exactly:
    // firwin(2*half_len+1, 1/max(up,down)) with half_len=10*max(up,down),
    // h *= up, zero pre-pad of (down - half_len % down) taps, upfirdn, then
    // drop n_pre_remove = (half_len + n_pre_pad) // down output samples.
    // The FIR is symmetric, so direct polyphase evaluation is identical.
    // =========================================================================
    function besselI0Ash(x) {
      let sum = 1, term = 1;
      const x24 = (x * x) / 4;
      for (let k = 1; k < 60; k++) {
        term *= x24 / (k * k);
        sum += term;
        if (term < sum * 1e-16) break;
      }
      return sum;
    }

    function kaiserWindowAsh(n, beta) {
      const out = new Float64Array(n);
      if (n <= 1) { out.fill(1); return out; }
      const i0b = besselI0Ash(beta);
      for (let k = 0; k < n; k++) {
        const arg = (2 * k) / (n - 1) - 1;
        out[k] = besselI0Ash(beta * Math.sqrt(Math.max(0, 1 - arg * arg))) / i0b;
      }
      return out;
    }

    function firwinKaiserLowpassAsh(numTaps, cutoff, beta) {
      const alpha = (numTaps - 1) / 2;
      const win = kaiserWindowAsh(numTaps, beta);
      const h = new Float64Array(numTaps);
      let sum = 0;
      for (let i = 0; i < numTaps; i++) {
        const m = i - alpha;
        const u = cutoff * m;
        const sinc = Math.abs(u) < 1e-15 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
        h[i] = cutoff * sinc * win[i];
        sum += h[i];
      }
      if (sum !== 0) for (let i = 0; i < numTaps; i++) h[i] /= sum;
      return h;
    }

    function gcdAsh(a, b) {
      a = Math.abs(a); b = Math.abs(b);
      while (b !== 0) { const t = a % b; a = b; b = t; }
      return a || 1;
    }

    // Kaiser prototype FIR depends only on the reduced rate pair; cache the
    // up-scaled taps (read-only afterwards) instead of redesigning per call.
    const _resampleFirCache = new Map();
    function resamplePolyAsh(x, srcFs, dstFs) {
      if (!x || x.length === 0) return new Float64Array(0);
      if (srcFs === dstFs) return new Float64Array(x);
      let up = Math.round(dstFs), down = Math.round(srcFs);
      const g = gcdAsh(up, down);
      up = Math.trunc(up / g); down = Math.trunc(down / g);
      if (up === 1 && down === 1) return new Float64Array(x);
      const nIn = x.length;
      const nOut = Math.floor((nIn * up) / down) + ((nIn * up) % down !== 0 ? 1 : 0);
      const maxRate = Math.max(up, down);
      const halfLen = 10 * maxRate;
      const firKey = `${up}/${down}`;
      let h = _resampleFirCache.get(firKey);
      if (!h) {
        h = firwinKaiserLowpassAsh(2 * halfLen + 1, 1 / maxRate, 5.0);
        for (let i = 0; i < h.length; i++) h[i] *= up;
        _resampleFirCache.set(firKey, h);
      }
      const nPrePad = down - (halfLen % down);
      const nPreRemove = Math.trunc((halfLen + nPrePad) / down);
      const hpLen = nPrePad + h.length;
      const out = new Float64Array(nOut);
      for (let j = 0; j < nOut; j++) {
        const t = (nPreRemove + j) * down;
        let n0 = Math.max(0, Math.floor((t - hpLen) / up) + 1);
        let n1 = Math.min(nIn - 1, Math.floor(t / up));
        let acc = 0;
        for (let n = n0; n <= n1; n++) {
          const hi = t - n * up;
          if (hi >= nPrePad) acc += x[n] * h[hi - nPrePad];
        }
        out[j] = acc;
      }
      return out;
    }

    // Upstream hf.resample_signal length enforcement: exact target length
    // round(in_len * dst / src) (Python round, half-even), crop or zero-pad.
    function resampleSignalExactLenAsh(x, srcFs, dstFs) {
      const y = resamplePolyAsh(x, srcFs, dstFs);
      if (srcFs === dstFs) return y;
      const targetLen = roundHalfEven((x.length * dstFs) / srcFs);
      if (y.length === targetLen) return y;
      const out = new Float64Array(targetLen);
      out.set(y.subarray(0, Math.min(y.length, targetLen)));
      return out;
    }

    // =========================================================================
    // Upstream HRIR dataset build (hrir_processing.sofa_workflow_new_dataset +
    // sofa_dataset_transform), spatial_res 0 output grid:
    // elevations -60..60 step 5 (25), azimuths 0..355 step 5 (72), 2 ch, 256 smp @44.1k.
    // src: {fs, nMeasurements, nReceivers, irLen, irFlat, sourcePositions}
    // Raw SOFA paths get the DF EQ + LF suppression; ashPreprocessed (ASH repo
    // NPY) sources already carry both baked in and skip them, as upstream does
    // for its precompiled datasets.
    // =========================================================================
    const ASH_GRID_ELEVS = [];
    for (let e = -60; e <= 60; e += 5) ASH_GRID_ELEVS.push(e);
    const ASH_GRID_AZIMS = [];
    for (let a = 0; a < 360; a += 5) ASH_GRID_AZIMS.push(a);
    const ASH_TOTAL_SAMPLES_HRIR = 256;

    async function buildAshHrirGridDataset(src, opts) {
      if (opts.workerSession && !opts.workerSession.failed && typeof buildAshHrirGridDatasetWorker === "function") {
        try {
          return await buildAshHrirGridDatasetWorker(src, opts, opts.workerSession);
        } catch (err) {
          opts.workerSession.fail(err);
          // One retry with a fresh session before the main-thread fallback:
          // cold-cache worker start/import failures are usually transient,
          // and the fallback is ~10x slower at Stage 2.
          try { if (opts.onProgress) await opts.onProgress(0.02, "Stage 1/6: workers failed to start — retrying..."); } catch (_) {}
          // Terminate the failed pool explicitly: sibling workers may not
          // have fired onerror yet, and ensureAshWorkerRecords would
          // otherwise hand the retry session zombie workers.
          try { for (const rec of opts.workerSession.recs || []) { rec.failed = true; try { rec.w.terminate(); } catch (_) {} } } catch (_) {}
          let retrySession = null;
          try { retrySession = typeof createAshWorkerSession === "function" ? createAshWorkerSession() : null; } catch (_) {}
          if (retrySession && !retrySession.failed) {
            try {
              const res = await buildAshHrirGridDatasetWorker(src, opts, retrySession);
              // Let the caller continue later stages on the retry session
              // instead of the failed one it originally created.
              res.workerSession = retrySession;
              return res;
            } catch (err2) {
              retrySession.fail(err2);
            }
          }
          try { if (opts.onProgress) await opts.onProgress(0.02, "Stage 1/6: workers unavailable — using main thread (slower)..."); } catch (_) {}
        }
      }
      const dirFix = ashDirFixFromUi(opts.dirFixUi);
      const yieldUi = () => new Promise((r) => setTimeout(r, 0));
      const positions = src.sourcePositions;
      const grid = ASH_GRID_ELEVS.map(() => ASH_GRID_AZIMS.map(() => ({ L: new Float64Array(ASH_TOTAL_SAMPLES_HRIR), R: new Float64Array(ASH_TOTAL_SAMPLES_HRIR) })));
      const nearestIndices = [];
      const lpSosShift = designButterworthSosAsh(10000, 44100, 8, "lp");
      let populateSamples = Math.min(ASH_TOTAL_SAMPLES_HRIR, src.irLen);
      if (src.fs !== 44100) populateSamples = roundHalfEven((populateSamples * 44100) / src.fs);
      let cellCount = 0;
      const cellYield = makeUiYieldTimer(12);
      // Many grid cells share one nearest source direction; the resampled/
      // peak-shifted pair depends only on that source index, so prepare each
      // unique index once and reuse it (identical values, read-only reuse).
      const preparedByIdx = new Map();
      for (let e = 0; e < ASH_GRID_ELEVS.length; e++) {
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          const idx = sofaFindNearestDirectionAsh(positions, src.nMeasurements, ASH_GRID_AZIMS[a], ASH_GRID_ELEVS[e], dirFix);
          nearestIndices.push(idx);
          let prep = preparedByIdx.get(idx);
          if (!prep) {
            const prepChans = [];
            for (let c = 0; c < 2; c++) {
              const recIdx = Math.min(c, src.nReceivers - 1);
              const raw = new Float64Array(src.irLen);
              const base = (idx * src.nReceivers + recIdx) * src.irLen;
              for (let i = 0; i < src.irLen; i++) raw[i] = Number(src.irFlat[base + i]) || 0;
              prepChans.push(src.fs !== 44100 ? resamplePolyAsh(raw, src.fs, 44100) : raw);
            }
            // shift_2d_impulse_response(target 58) on the resampled pair
            const lpChans = prepChans.map((ch) => sosFilterAsh(ch, lpSosShift));
            let earliest = Infinity;
            for (const arr of lpChans) {
              let bi = 0;
              for (let i = 1; i < arr.length; i++) if (arr[i] > arr[bi]) bi = i;
              if (bi < earliest) earliest = bi;
            }
            const prepTargetIdx = Math.min(58, Math.min(prepChans[0].length, prepChans[1].length) - 1);
            prep = { chans: prepChans, shift: prepTargetIdx - earliest };
            preparedByIdx.set(idx, prep);
          }
          const chans = prep.chans;
          const shift = prep.shift;
          const copyN = Math.min(populateSamples, chans[0].length, ASH_TOTAL_SAMPLES_HRIR);
          const cell = grid[e][a];
          const dsts = [cell.L, cell.R];
          for (let c = 0; c < 2; c++) {
            for (let i = 0; i < copyN; i++) {
              const sIdx = i - shift;
              dsts[c][i] = sIdx >= 0 && sIdx < chans[c].length ? chans[c][sIdx] : 0;
            }
          }
          cellCount++;
          if (cellCount % 180 === 0 || cellYield()) {
            if (opts.onProgress) await opts.onProgress(cellCount / (ASH_GRID_ELEVS.length * ASH_GRID_AZIMS.length), "Stage 1/6: Building HRIR grid (nearest-direction mapping)...");
            await yieldUi();
          }
        }
      }

      if (opts.preprocessed) {
        return { grid, positions, nearestIndices, ctf: null };
      }

      // DF EQ: per-elevation dB means (fr_flat = 0), averaged over elevations.
      if (opts.onProgress) await opts.onProgress(0.55, "Stage 2/6: HRIR diffuse-field EQ (raw SOFA workflow)...");
      const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
      const elevResults = [];
      const dfYield = makeUiYieldTimer(12);
      const magBuf = new Float64Array(dfHalf);
      for (let e = 0; e < ASH_GRID_ELEVS.length; e++) {
        const sumDb = new Float64Array(dfHalf);
        let count = 0;
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            const mag = rfftMagnitudeIntoAsh(grid[e][a][key], dfNf, magBuf);
            for (let b = 0; b < dfHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
            count++;
          }
          if (dfYield()) {
            if (opts.onProgress) await opts.onProgress(0.55 + 0.2 * ((e + (a + 1) / ASH_GRID_AZIMS.length) / ASH_GRID_ELEVS.length), "Stage 2/6: HRIR diffuse-field EQ (averaging elevations)...");
            await yieldUi();
          }
        }
        const elevAvg = new Float64Array(dfHalf);
        if (count > 0) for (let b = 0; b < dfHalf; b++) elevAvg[b] = sumDb[b] / count;
        elevResults.push(elevAvg);
        if (opts.onProgress) await opts.onProgress(0.55 + 0.2 * (e / ASH_GRID_ELEVS.length), "Stage 2/6: HRIR diffuse-field EQ (averaging elevations)...");
        await yieldUi();
      }
      let numResults = 0;
      const avgDb = new Float64Array(dfHalf);
      for (const res of elevResults) {
        let s = 0;
        for (let b = 0; b < dfHalf; b++) s += Math.abs(res[b]);
        if (s > 0) { numResults++; for (let b = 0; b < dfHalf; b++) avgDb[b] += res[b]; }
      }
      if (numResults > 0) for (let b = 0; b < dfHalf; b++) avgDb[b] /= numResults;
      const avgMag = new Float64Array(dfHalf);
      for (let b = 0; b < dfHalf; b++) avgMag[b] = Math.pow(10.0, avgDb[b] / 20.0);

      // Sparse-direction CTF adjustment (upstream: <16 unique rounded dirs
      // or single-elevation datasets), multiplied into the average magnitude.
      const roundedDirs = roundedDirectionsFromIndicesAsh(nearestIndices, positions);
      const uniqueRounded = new Set(roundedDirs.map(([az, el]) => `${az},${el}`));
      const uniqueElevations = new Set();
      for (let m = 0; m < src.nMeasurements; m++) uniqueElevations.add(Math.round((Number(positions[m * 3 + 1]) || 0) * 1000) / 1000);
      let adjMagSm = null;
      if (uniqueRounded.size < 16 || uniqueElevations.size === 1) {
        if (opts.onProgress) await opts.onProgress(0.78, "Stage 2/6: Sparse-direction CTF adjustment filter...");
        adjMagSm = await adjustCtfBasedOnDirectionsAsh(roundedDirs, opts.onProgress);
        for (let b = 0; b < dfHalf; b++) avgMag[b] *= adjMagSm[b];
      }

      const lvlMag = levelSpectrumEndsAsh(avgMag, 120, 18500, dfNf, 44100, 7);
      const avgMagSm = smoothGaussianOctaveAsh(avgMag, dfNf, 6);
      const lvlMagSm = smoothGaussianOctaveAsh(lvlMag, dfNf, 6);
      const invMag = new Float64Array(dfHalf);
      for (let b = 0; b < dfHalf; b++) invMag[b] = Math.pow(10.0, (-20.0 * Math.log10(Math.max(lvlMagSm[b], 1e-12))) / 20.0);
      const dfFir = buildMinPhaseFilterAsh(invMag, dfNf, 1024, "enhanced");
      const fir256 = dfFir.slice(0, ASH_TOTAL_SAMPLES_HRIR);
      const fir256Plan = convolveFftPlan(fir256, nextPowerOf2(ASH_TOTAL_SAMPLES_HRIR + fir256.length - 1));
      const firYield = makeUiYieldTimer(12);
      // apply_eq_to_hrirs: convolve with first 256 taps, keep first 256 samples
      for (let e = 0; e < ASH_GRID_ELEVS.length; e++) {
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            const conv = convolveFftPlanned(grid[e][a][key], fir256Plan);
            const out = new Float64Array(ASH_TOTAL_SAMPLES_HRIR);
            out.set(conv.subarray(0, Math.min(ASH_TOTAL_SAMPLES_HRIR, conv.length)));
            grid[e][a][key] = out;
          }
        }
        if (e % 6 === 5 || firYield()) await yieldUi();
      }

      // LF suppression (upstream apply_hp_to_hrirs, order CN.ORDER = 9)
      if (opts.lfSuppression) {
        if (opts.onProgress) await opts.onProgress(0.88, "Stage 2/6: HRIR LF suppression (Butterworth HP)...");
        const lfYield = makeUiYieldTimer(12);
        for (let e = 0; e < ASH_GRID_ELEVS.length; e++) {
          for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
            for (const key of ["L", "R"]) {
              grid[e][a][key] = applyButterworthAsh(grid[e][a][key], opts.suppCutoffHz, 44100, 9, "hp", opts.suppZeroPhase);
            }
          }
          if (e % 6 === 5 || lfYield()) await yieldUi();
        }
      }

      // Upstream saves the built dataset as float32 and generation reloads it
      // as float64 — replicate that rounding exactly.
      for (let e = 0; e < ASH_GRID_ELEVS.length; e++) {
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            const arr = grid[e][a][key];
            for (let i = 0; i < arr.length; i++) arr[i] = Math.fround(arr[i]);
          }
        }
      }

      // CTF magnitudes for the optional DF-calibration reversal modes:
      // min-phase FIR round-trips exactly as upstream's saved CTF WAVs.
      const ctfMagDbOf = (magHalf, truncLen) => {
        const fir = buildMinPhaseFilterAsh(magHalf, dfNf, truncLen, "enhanced");
        const mag = rfftMagnitudeAsh(fir, dfNf);
        const db = new Float64Array(dfHalf);
        for (let b = 0; b < dfHalf; b++) db[b] = 20.0 * Math.log10(Math.max(mag[b], 1e-12));
        return db;
      };
      const ctf = {
        plainDb: ctfMagDbOf(avgMagSm, 4096),
        leDb: ctfMagDbOf(lvlMagSm, 4096),
        adjDb: adjMagSm ? ctfMagDbOf(adjMagSm, 1024) : null
      };
      return { grid, positions, nearestIndices, ctf };
    }

    // Upstream adjust_ctf_based_on_directions: adjustment = (all-direction
    // reference CTF) - (selected-directions CTF), dB domain, 1/12-oct smoothed.
    async function adjustCtfBasedOnDirectionsAsh(roundedDirs, onProgress) {
      const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
      const ref = await fetchAshNpyMatrix("data/interim/hrir/intrp/hrir_averaged_reference.npy");
      const s = ref.shape;
      const hasLead = s.length === 5;
      const nElev = hasLead ? s[1] : s[0];
      const nAzim = hasLead ? s[2] : s[1];
      const nCh = hasLead ? s[3] : s[2];
      const nSamp = s[s.length - 1];
      const ctfMagBuf = new Float64Array(dfHalf);
      const dirDb = async (flatIdx, ch, acc) => {
        const base = (flatIdx * nCh + ch) * nSamp;
        const seg = new Float64Array(nSamp);
        for (let i = 0; i < nSamp; i++) seg[i] = Number(ref.values[base + i]) || 0;
        const mag = rfftMagnitudeIntoAsh(seg, dfNf, ctfMagBuf);
        for (let b = 0; b < dfHalf; b++) acc[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
      };
      // All-direction mean (cached on ashState; 1800 dirs x 2 ch FFTs, once)
      if (!ashState.ctfRefAllDb) {
        ashState.ctfRefAllDb = (async () => {
          const allDb = new Float64Array(dfHalf);
          let cnt = 0;
          const total = nElev * nAzim;
          const ctfYield = makeUiYieldTimer(12);
          for (let d = 0; d < total; d++) {
            for (let ch = 0; ch < nCh; ch++) { await dirDb(d, ch, allDb); cnt++; }
            if (d % 180 === 179 || ctfYield()) {
              if (onProgress) onProgress(0.8 + 0.08 * (d / total), "Stage 2/6: CTF reference average (sparse adjustment)...");
              await new Promise((r) => setTimeout(r, 0));
            }
          }
          if (cnt > 0) for (let b = 0; b < dfHalf; b++) allDb[b] /= cnt;
          return allDb;
        })();
      }
      const allDb = await ashState.ctfRefAllDb;
      const selected = new Set();
      for (const [azR, elR] of roundedDirs) {
        let eIdx = roundHalfEven((elR - (-60)) / 5);
        eIdx = Math.max(0, Math.min(nElev - 1, eIdx));
        let aIdx = ((roundHalfEven(azR / 5) % nAzim) + nAzim) % nAzim;
        aIdx = Math.max(0, Math.min(nAzim - 1, aIdx));
        selected.add(eIdx * nAzim + aIdx);
      }
      const selDb = new Float64Array(dfHalf);
      let selCnt = 0;
      const selYield = makeUiYieldTimer(12);
      for (const flatIdx of selected) {
        for (let ch = 0; ch < nCh; ch++) { await dirDb(flatIdx, ch, selDb); selCnt++; }
        if (selYield()) await new Promise((r) => setTimeout(r, 0));
      }
      if (selCnt > 0) for (let b = 0; b < dfHalf; b++) selDb[b] /= selCnt;
      const adjMag = new Float64Array(dfHalf);
      for (let b = 0; b < dfHalf; b++) adjMag[b] = Math.pow(10.0, (allDb[b] - selDb[b]) / 20.0);
      return smoothGaussianOctaveAsh(adjMag, dfNf, 12);
    }

    // Upstream brir_generation.sub_brir_align (port): level/polarity/shift
    // alignment of the LFR sub-BRIR against the pre-division LL sample.
    // subIr is mutated in place; both channels share shift + polarity.
    function subBrirAlignAsh(subIr, brirSample, fCrossover, orderVar, nFft) {
      const fs = 44100;
      const effOrder = Math.max(1, Math.trunc(orderVar / 2));
      const lpSos = designButterworthSosAsh(fCrossover, fs, effOrder, "lp");
      const shiftQuota = Math.trunc((1.05 * fs) / fCrossover / 2);
      const minShift = Math.floor((-shiftQuota / 2) / 10) * 10;
      const maxShift = Math.ceil((shiftQuota / 2) / 10) * 10;
      const peakWindow = Math.trunc((fs / fCrossover) * 0.95);
      const fb0 = Math.trunc((20 * nFft) / fs);
      const fb1 = Math.trunc((170 * nFft) / fs);
      const magS = rfftMagnitudeAsh(subIr[0], nFft);
      let sumS = 0, cntS = 0;
      for (let b = fb0; b < fb1 && b < magS.length; b++) { sumS += magS[b]; cntS++; }
      const avgMag = cntS ? sumS / cntS : 0;
      if (avgMag) for (let c = 0; c < 2; c++) for (let i = 0; i < nFft; i++) subIr[c][i] /= avgMag;
      const brirLp = sosFiltfiltAsh(brirSample, lpSos);
      const subLp = sosFiltfiltAsh(subIr[0], lpSos);
      const n = brirLp.length;
      const evalAlign = (pol) => {
        let bestOverall = -Infinity, bestShift = minShift;
        for (let sh = minShift; sh < maxShift; sh += 10) {
          let best = 0;
          for (let hop = 0; hop < 48; hop++) {
            const start = hop * 25;
            const end = Math.min(start + peakWindow, n);
            if (end <= start) continue;
            let mx = -Infinity, mn = Infinity;
            for (let i = start; i < end; i++) {
              let si = (i - sh) % n;
              if (si < 0) si += n;
              const v = brirLp[i] + pol * subLp[si];
              if (v > mx) mx = v;
              if (v < mn) mn = v;
            }
            const pp = mx - mn;
            if (pp > best) best = pp;
          }
          if (best > bestOverall) { bestOverall = best; bestShift = sh; }
        }
        return { best: bestOverall, shift: bestShift };
      };
      const resP = evalAlign(1), resN = evalAlign(-1);
      const usePos = resP.best > resN.best;
      const chosenShift = usePos ? resP.shift : resN.shift;
      const chosenPol = usePos ? 1 : -1;
      for (let c = 0; c < 2; c++) {
        const src = subIr[c];
        const rolled = new Float64Array(nFft);
        for (let i = 0; i < nFft; i++) {
          let si = (i - chosenShift) % nFft;
          if (si < 0) si += nFft;
          rolled[i] = src[si] * chosenPol;
        }
        if (chosenShift < 0) {
          for (let i = nFft + chosenShift; i < nFft; i++) rolled[i] = 0;
          for (let i = 0; i < Math.min(30, nFft); i++) rolled[i] *= hannWindowValue(60, i);
        }
        subIr[c].set(rolled);
      }
      return { shift: chosenShift, polarity: chosenPol };
    }

    // Upstream AZ_ANGLES_ALL_WAV_CIRC (channel_config_azimuths.csv "yes" set);
    // ashPostGrid() above builds the per-spatial_res post sets from it.
    const ASH_POST_AZIMS_CIRC = [0, 5, 15, 20, 25, 30, 35, 40, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 320, 325, 330, 335, 340, 345, 355];
