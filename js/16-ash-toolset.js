    /**
     * ============================================================================
     * 15. ASH TOOLSET BINAURAL ENGINE (GITHUB FETCHER, SOFA PARSER & 4CH WAV EXPORT)
     * ============================================================================
     */
    const ASH_GITHUB_RAW_BASE = "https://raw.githubusercontent.com/ShanonPearce/ASH-Toolset/main/";
    const ASH_REVERB_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/reverberation/reverberation_metadata_v3.csv`;
    const ASH_HRIR_META_URL = `${ASH_GITHUB_RAW_BASE}data/interim/hrir/hrir_metadata.csv`;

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
      npyCache: new Map() // ASH EQ-FIR / LF-BRIR .npy matrices by repo path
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
      const nearest = Math.max(1, 360 / Math.max(1, nSrc));
      let a = Math.round(az / nearest) * nearest;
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
        let sourceCoordType = "spherical";
        const spDs = f.get("SourcePosition");
        if (spDs && spDs.value) {
          sourcePositions = spDs.value;
          try {
            const tAttr = spDs.attrs && (spDs.attrs["Type"]?.value || spDs.attrs["Type"]);
            if (tAttr && String(tAttr).toLowerCase().includes("cartesian")) {
              sourceCoordType = "cartesian";
            }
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

        // Convert Cartesian SourcePosition [x, y, z] to spherical [azDeg, elDeg, r] if needed
        if (sourcePositions && sourceCoordType === "cartesian" && sourcePositions.length >= M * 3) {
          const sph = new Float64Array(M * 3);
          for (let m = 0; m < M; m++) {
            const x = Number(sourcePositions[m * 3]) || 0;
            const y = Number(sourcePositions[m * 3 + 1]) || 0;
            const z = Number(sourcePositions[m * 3 + 2]) || 0;
            const r = Math.hypot(x, y, z) || 1;
            sph[m * 3] = (Math.atan2(y, x) * 180) / Math.PI;
            sph[m * 3 + 1] = (Math.asin(Math.max(-1, Math.min(1, z / r))) * 180) / Math.PI;
            sph[m * 3 + 2] = r;
          }
          sourcePositions = sph;
        }

        return {
          name: fileName,
          fs,
          nMeasurements: M,
          nReceivers: R,
          irLen: N,
          irFlat,
          sourcePositions,
          delays,
          delayShape
        };
      } finally {
        try { if (f) f.close(); } catch (_) {}
        try { h5.FS.unlink(tmpName); } catch (_) {}
      }
    }

    function extractSofaStereoPair(sofaData, targetAzDeg = 30, dirCorrection = "none") {
      const { nMeasurements, nReceivers, irLen, irFlat, sourcePositions } = sofaData;

      const findNearestIdx = (wantAz) => {
        if (!sourcePositions || sourcePositions.length < nMeasurements * 3) {
          return Math.min(nMeasurements - 1, wantAz >= 0 ? 0 : Math.min(1, nMeasurements - 1));
        }
        let bestIdx = 0;
        let bestScore = Infinity;
        const normWant = ((wantAz % 360) + 360) % 360;
        for (let m = 0; m < nMeasurements; m++) {
          let az = Number(sourcePositions[m * 3]) || 0;
          const el = Number(sourcePositions[m * 3 + 1]) || 0;
          if (dirCorrection === "invert_az") az = -az;
          else if (dirCorrection === "rot_180") az = az + 180;
          else if (dirCorrection === "rot_90") az = az + 90;
          else if (dirCorrection === "rot_m90") az = az - 90;
          const normAz = ((az % 360) + 360) % 360;
          let dAz = Math.abs(normAz - normWant);
          if (dAz > 180) dAz = 360 - dAz;
          const score = dAz + Math.abs(el) * 2.5;
          if (score < bestScore) {
            bestScore = score;
            bestIdx = m;
          }
        }
        return bestIdx;
      };

      // In SOFA SimpleFreeFieldHRIR: +30° is Left of listener, 330° (-30°) is Right of listener
      const idxLeftSpk = findNearestIdx(targetAzDeg);
      const idxRightSpk = findNearestIdx(-targetAzDeg);

      const sliceIr = (mIdx, earIdx) => {
        const out = new Float64Array(irLen);
        const base = (mIdx * nReceivers + Math.min(earIdx, nReceivers - 1)) * irLen;
        for (let i = 0; i < irLen; i++) out[i] = Number(irFlat[base + i]) || 0;
        return out;
      };

      const earL = dirCorrection === "swap_lr" ? 1 : 0;
      const earR = dirCorrection === "swap_lr" ? 0 : 1;

      return {
        LL: sliceIr(idxLeftSpk, earL),
        LR: sliceIr(idxLeftSpk, earR),
        RL: sliceIr(idxRightSpk, earL),
        RR: sliceIr(idxRightSpk, earR),
        idxLeftSpk,
        idxRightSpk
      };
    }

    async function fetchAshCatalog(force = false) {
      if (ashState.catalogLoaded && !force) return;
      if (ashState.catalogPromise && !force) return await ashState.catalogPromise;

      const badge = document.getElementById("ashSyncBadge");
      badge.textContent = "Syncing ShanonPearce/ASH-Toolset CSV catalogs...";

      ashState.catalogPromise = (async () => {
        try {
          const [metaRes, reverbRes, hrirRes] = await Promise.allSettled([
            fetch(`${ASH_GITHUB_RAW_BASE}metadata.json`),
            fetch(ASH_REVERB_META_URL),
            fetch(ASH_HRIR_META_URL)
          ]);

          if (metaRes.status === "fulfilled" && metaRes.value.ok) {
            ashState.metadata = await metaRes.value.json();
          }

          let spaces = [...ASH_CURATED_SPACES];
          if (reverbRes.status === "fulfilled" && reverbRes.value.ok) {
            const rows = parseCsvRows(await reverbRes.value.text());
            if (rows.length > 0) {
              spaces = rows
                .filter((r) => r.id)
                .map((r) => {
                  const ghub = r.ghub_link || "";
                  const path = ghub.startsWith(ASH_GITHUB_RAW_BASE) ? ghub.slice(ASH_GITHUB_RAW_BASE.length) : (ghub || null);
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
                    fCrossover: parseInt(r.f_crossover, 10) || (isAnechoic ? 0 : 100),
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
          if (hrirRes.status === "fulfilled" && hrirRes.value.ok) {
            const rows = parseCsvRows(await hrirRes.value.text());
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
          showToast(`Synced ASH-Toolset ${ver} (${ashState.spaces.length} rooms, ${totalListeners} listeners).`, "success");
        } catch (err) {
          console.warn("ASH catalog fetch error:", err);
          ashState.spaces = [...ASH_CURATED_SPACES];
          ashState.datasets = ASH_CURATED_DATASETS;
          ashState.catalogLoaded = true;
          populateAshSpaceSelect();
          populateAshDatasetSelect();
          const totalListeners = ASH_CURATED_DATASETS.dummy.reduce((s, d) => s + d.listeners.length, 0) + ASH_CURATED_DATASETS.human.reduce((s, d) => s + d.listeners.length, 0);
          badge.textContent = `Built-in ASH-Toolset v4.2.2 (${ashState.spaces.length} spaces, ${totalListeners} SOFA/HRIRs)`;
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
      if (filtered.some((sp) => sp.id === prev)) sel.value = prev;
      else if (filtered.some((sp) => sp.id === "AS-043")) sel.value = "AS-043";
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
      lSel.innerHTML = ds.listeners.map((l, idx) => `<option value="${idx}">${l.name}</option>`).join("");
    }

    async function fetchSelectedRoomFile() {
      const spaceId = document.getElementById("ashSpaceSelect").value;
      const sp = ashState.spaces.find((s) => s.id === spaceId);
      const pill = document.getElementById("ashRoomStatusPill");

      if (!sp || sp.category === "anechoic" || sp.id === "AS-148") {
        ashState.loadedRoomIr = { id: sp?.id || "AS-148", name: sp?.name || "Anechoic Chamber - AS-148", fs: Number(document.getElementById("ashSampleRateSelect").value) || 48000, rt60: 0, channels: null };
        pill.textContent = "Anechoic (0.00s)";
        if (document.getElementById("ashLfAutoCheck").checked) {
          document.getElementById("ashLfXoverSlider").value = "0";
          document.getElementById("ashLfXoverVal").textContent = "0 Hz";
        }
        return;
      }

      if (document.getElementById("ashLfAutoCheck").checked) {
        const autoHz = sp.fCrossover || (sp.rt60 > 0.6 ? 90 : sp.rt60 > 0.35 ? 100 : 120);
        document.getElementById("ashLfXoverSlider").value = String(autoHz);
        document.getElementById("ashLfXoverVal").textContent = `${autoHz} Hz`;
      }

      if (sp.path) {
        const url = sp.path.startsWith("http") ? sp.path : `${ASH_GITHUB_RAW_BASE}${sp.path}`;
        pill.textContent = "Fetching room...";
        try {
          const res = await fetch(encodeURI(url));
          if (res.ok) {
            const buf = await res.arrayBuffer();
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

      ashState.loadedRoomIr = { id: sp.id, name: sp.name, fs: Number(document.getElementById("ashSampleRateSelect").value) || 48000, rt60: sp.rt60 || 0.35, channels: null };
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
      if (listener.url) candidates.push({ kind: "sofa", url: listener.url });
      if (listener.urlAlt) candidates.push({ kind: "sofa", url: listener.urlAlt });
      if (listener.npyPath) candidates.push({ kind: "npy", url: `${ASH_GITHUB_RAW_BASE}${listener.npyPath}` });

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
          const res = await fetch(encodeURI(cand.url));
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const buf = await res.arrayBuffer();
          const sofa = cand.kind === "npy"
            ? npyHrirToSofaData(parseNpyArrayBuffer(buf), listener.name)
            : await parseSofaArrayBuffer(buf, listener.name);
          if (listener.flipPolarity && sofa.irFlat) {
            for (let i = 0; i < sofa.irFlat.length; i++) sofa.irFlat[i] = -sofa.irFlat[i];
            sofa.catalogFlipApplied = true;
          }
          sofa.ashPreprocessed = cand.kind === "npy";
          ashState.loadedListenerSofa = sofa;
          const tag = cand.kind === "npy" ? "NPY" : "SOFA";
          pill.textContent = `${tag} Loaded (${sofa.irLen} smp)`;
          metaBox.textContent = `${tag} Loaded: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz${listener.flipPolarity ? " (polarity flipped)" : ""}`;
          showToast(`Fetched & parsed ${tag} listener: ${listener.name}`, "success");
          return;
        } catch (err) {
          lastErr = err;
        }
      }

      pill.textContent = "SOFA Fetch Fallback";
      metaBox.textContent = `Could not fetch ${listener.name} (${lastErr?.message || "CORS/network"}). Using analytical HATS HRIR or upload local .sofa.`;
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

    // =========================================================================
    // 1:1 PORTS OF UPSTREAM ASH-TOOLSET DSP (helper_functions.py /
    // brir_generation.py). These replace earlier invented approximations
    // (power-domain smoothing, 1 kHz-anchored clamped inverse, ad-hoc tapers).
    // =========================================================================
    function rfftMagnitudeAsh(arr, nFft) {
      const re = new Float64Array(nFft);
      const im = new Float64Array(nFft);
      re.set(arr.subarray(0, Math.min(arr.length, nFft)));
      computeRadix2FFT(re, im);
      const half = (nFft >> 1) + 1;
      const mag = new Float64Array(half);
      for (let b = 0; b < half; b++) mag[b] = Math.hypot(re[b], im[b]);
      return mag;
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
    function gaussianSmooth1dReflect(data, sigma) {
      const n = data.length;
      const out = new Float64Array(data);
      if (!(sigma > 0) || n <= 1) return out;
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
    function smoothGaussianOctaveAsh(halfMag, nFft, fraction = 6) {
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
      const logSmoothed = gaussianSmooth1dReflect(logSpectrum, sigma);
      const idxArr = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) idxArr[i] = i;
      const smoothedDb = interpLinearExtrap(logIndices, logSmoothed, idxArr);
      smoothedDb[0] = db[0];
      const out = new Float64Array(numBins);
      for (let i = 0; i < numBins; i++) out[i] = Math.pow(10.0, smoothedDb[i] / 20.0);
      return out;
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
      if (mode === "linear") {
        const re = new Float64Array(nFft);
        const im = new Float64Array(nFft);
        for (let k = 0; k < half; k++) {
          re[k] = Math.max(1e-8, Math.abs(halfMag[k]));
          if (k > 0 && k < nFft - k) re[nFft - k] = re[k];
        }
        computeRadix2IFFT(re, im);
        const out = new Float64Array(truncateLen);
        const center = Math.floor(truncateLen / 2);
        for (let i = 0; i < truncateLen; i++) {
          let src = i - center;
          src = ((src % nFft) + nFft) % nFft;
          out[i] = re[src];
        }
        const taper = Math.max(1, Math.floor(truncateLen * 0.125));
        for (let i = 0; i < taper; i++) {
          const w = hannWindowValue(2 * taper, taper + i);
          out[i] *= w;
          out[truncateLen - 1 - i] *= w;
        }
        return out;
      }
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
      let x = new Float64Array(arr);
      for (let si = 0; si < sosSections.length; si++) {
        const s = sosSections[si];
        const y = new Float64Array(x.length);
        let z1 = zis ? zis[si].z1 : 0, z2 = zis ? zis[si].z2 : 0;
        for (let i = 0; i < x.length; i++) {
          const inS = x[i];
          const outS = s.b0 * inS + z1;
          z1 = s.b1 * inS - s.a1 * outS + z2;
          z2 = s.b2 * inS - s.a2 * outS;
          y[i] = outS;
        }
        x = y;
      }
      return x;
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
    function sosFiltfiltAsh(arr, sosSections) {
      const n = arr.length;
      if (n <= 1 || !sosSections.length) return new Float64Array(arr);
      const padlen = Math.min(20000, n - 1);
      const xp = new Float64Array(n + 2 * padlen);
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

    // Zero-phase (filtfilt) Butterworth magnitude: |H|^2 of a Butterworth whose
    // order upstream halves when filtfilt=True (get_filter_sos). Warped
    // (bilinear) frequency ratio matches scipy's digital Butterworth exactly.
    function butterworthFiltfiltMask(freq, cutoff, fs, orderOrig, bType) {
      const N = Math.max(1, Math.floor(orderOrig / 2));
      if (freq <= 0) return bType === "hp" ? 0.0 : 1.0;
      const u = Math.tan((Math.PI * freq) / fs) / Math.tan((Math.PI * cutoff) / fs);
      const up = Math.pow(u * u, N);
      return bType === "hp" ? up / (1.0 + up) : 1.0 / (1.0 + up);
    }

    function applyButterworthZeroPhaseAsh(arr, cutoff, fs, order, bType) {
      const len = arr.length;
      if (len === 0) return new Float64Array(arr);
      const padLen = Math.min(32768, Math.max(1024, Math.ceil((8.0 * fs) / Math.max(1, cutoff))));
      const nFft = nextPowerOf2(len + 2 * padLen);
      const re = new Float64Array(nFft);
      const im = new Float64Array(nFft);
      re.set(arr, padLen);
      computeRadix2FFT(re, im);
      const half = nFft >> 1;
      for (let k = 0; k < nFft; k++) {
        const bin = k <= half ? k : nFft - k;
        const g = butterworthFiltfiltMask((bin * fs) / nFft, cutoff, fs, order, bType);
        re[k] *= g;
        im[k] *= g;
      }
      computeRadix2IFFT(re, im);
      return re.slice(padLen, padLen + len);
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
      for (const ch of channels) {
        const seg = ch.subarray(0, Math.min(analysisSamples, ch.length, nFft));
        const mag = rfftMagnitudeAsh(seg, nFft);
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
      ash_flat_highs: 11, harman_flat_highs: 12, hats_flat_highs: 13, toole_flat_highs: 14, rtings_flat_highs: 15
    };
    const ASH_HP_COMP_FIR_INDEX = { none: 0, ie: 1, oe: 2, one: 2, standard: 2, ffku: 3, ffavg: 4, rf: 7 };
    const ASH_ELF_FIR_INDEX = {
      none: 0, ash_ie: 1, ash_oe: 2, iso100_50: 3, iso100_75: 4, iso100: 5,
      iso80_50: 6, iso80_75: 7, iso80: 8, ash_ie_red: 9,
      mild: 6, moderate: 8, low: 3 // legacy local keys -> nearest upstream ELF entries
    };

    async function fetchAshNpyMatrix(relPath) {
      if (!ashState.npyCache) ashState.npyCache = new Map();
      if (!ashState.npyCache.has(relPath)) {
        ashState.npyCache.set(relPath, (async () => {
          const res = await fetch(`${ASH_GITHUB_RAW_BASE}${relPath}`);
          if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${relPath}`);
          return parseNpyArrayBuffer(await res.arrayBuffer());
        })());
      }
      return ashState.npyCache.get(relPath);
    }

    function ashNpyMatrixRow(npyArr, rowIdx, fs) {
      const rowLen = npyArr.shape[npyArr.shape.length - 1];
      const off = rowIdx * rowLen;
      const row = new Float64Array(rowLen);
      for (let i = 0; i < rowLen; i++) row[i] = Number(npyArr.values[off + i]) || 0;
      return fs !== 44100 ? resampleIrSincAsh(row, 44100, fs) : row;
    }

    async function fetchAshEqFir(kind, key, fs) {
      try {
        if (kind === "room") {
          const idx = ASH_ROOM_TARGET_FIR_INDEX[key];
          if (idx === undefined) return null;
          const m = await fetchAshNpyMatrix("data/interim/room_targets/room_targets_firs.npy");
          return ashNpyMatrixRow(m, idx, fs);
        }
        if (kind === "pinna") {
          const idx = ASH_HP_COMP_FIR_INDEX[key];
          if (idx === undefined) return null;
          const m = await fetchAshNpyMatrix("data/interim/headphone_comp/headphone_ear_comp_dataset.npy");
          return ashNpyMatrixRow(m, idx, fs);
        }
        if (kind === "elf") {
          const idx = ASH_ELF_FIR_INDEX[key];
          if (idx === undefined) return null;
          const m = await fetchAshNpyMatrix("data/interim/loudness_comp/loudness_comp_dataset.npy");
          return ashNpyMatrixRow(m, idx, fs);
        }
      } catch (err) {
        console.warn(`ASH ${kind} FIR fetch failed (${key}):`, err);
      }
      return null;
    }

    // Upstream LF-extension BRIRs: data/interim/lf_brir/lf_brir_dataset_<a-p>.npy,
    // shape [2, N] at 44100 Hz (L/R ear responses, direction-independent).
    async function fetchAshLfBrir(key, fs) {
      const letter = String(key || "").replace(/^resp_/, "");
      if (!/^[a-p]$/.test(letter)) return null;
      try {
        const m = await fetchAshNpyMatrix(`data/interim/lf_brir/lf_brir_dataset_${letter}.npy`);
        const perCh = Math.floor(m.values.length / 2);
        const chs = [0, 1].map((c) => {
          const row = new Float64Array(perCh);
          for (let i = 0; i < perCh; i++) row[i] = Number(m.values[c * perCh + i]) || 0;
          return row;
        });
        return fs !== 44100 ? chs.map((r) => resampleIrSincAsh(r, 44100, fs)) : chs;
      } catch (err) {
        console.warn(`ASH LF BRIR fetch failed (${key}):`, err);
        return null;
      }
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
    async function fetchAshHpRolloffFir(enabled, fs) {
      if (!enabled) return new Float64Array([1.0]);
      try {
        const res = await fetch(`${ASH_GITHUB_RAW_BASE}data/interim/low_frequency_roll-off_compensation.wav`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const row = parseMonoWavFir(await res.arrayBuffer());
        if (!row) return new Float64Array([1.0]);
        return fs !== 44100 ? resampleIrSincAsh(row, 44100, fs) : row;
      } catch (err) {
        console.warn("ASH headphone roll-off compensation fetch failed:", err);
        return new Float64Array([1.0]);
      }
    }

    // Windowed-sinc resampling (Kaiser beta=5, 32-tap half-width), matching
    // scipy.signal.resample_poly quality closely enough that HF magnitude
    // response is flat to ~20 kHz (linear interpolation loses ~4 dB @16 kHz
    // on 44.1->48 kHz paths). Used for HRIR/room/LF/EQ-FIR rate conversion.
    function resampleIrSincAsh(ir, srcFs, dstFs) {
      if (!ir || srcFs === dstFs) return ir ? new Float64Array(ir) : new Float64Array(256);
      const ratio = dstFs / srcFs;
      const outLen = Math.max(1, Math.round(ir.length * ratio));
      const out = new Float64Array(outLen);
      const fx = Math.min(1, srcFs / dstFs); // anti-alias cutoff (relative)
      const beta = 5.0;
      const i0beta = (() => {
        // I0(beta) via series (beta=5: converges quickly)
        let sum = 1, term = 1;
        for (let k = 1; k < 40; k++) {
          term *= (beta * beta / 4) / (k * k);
          sum += term;
          if (term < sum * 1e-15) break;
        }
        return sum;
      })();
      const i0 = (x) => {
        let sum = 1, term = 1;
        const x24 = (x * x) / 4;
        for (let k = 1; k < 40; k++) {
          term *= x24 / (k * k);
          sum += term;
          if (term < sum * 1e-15) break;
        }
        return sum;
      };
      const halfWidth = 32 / fx; // in input-sample units
      for (let i = 0; i < outLen; i++) {
        const t = i / ratio;
        const n0 = Math.max(0, Math.ceil(t - halfWidth));
        const n1 = Math.min(ir.length - 1, Math.floor(t + halfWidth));
        let acc = 0;
        for (let n = n0; n <= n1; n++) {
          const u = (t - n) * fx;
          const sinc = Math.abs(u) < 1e-12 ? 1 : Math.sin(Math.PI * u) / (Math.PI * u);
          const wArg = Math.abs(t - n) / halfWidth;
          const kw = wArg >= 1 ? 0 : i0(beta * Math.sqrt(Math.max(0, 1 - wArg * wArg))) / i0beta;
          acc += (ir[n] || 0) * sinc * kw;
        }
        out[i] = acc * fx;
      }
      return out;
    }

    function resampleIrLinear(ir, srcFs, dstFs) {
      if (!ir || srcFs === dstFs) return ir ? new Float64Array(ir) : new Float64Array(256);
      const ratio = dstFs / srcFs;
      const outLen = Math.max(64, Math.round(ir.length * ratio));
      const out = new Float64Array(outLen);
      for (let i = 0; i < outLen; i++) {
        const pos = i / ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const v0 = ir[Math.min(ir.length - 1, idx)] || 0;
        const v1 = ir[Math.min(ir.length - 1, idx + 1)] || 0;
        out[i] = v0 + (v1 - v0) * frac;
      }
      return out;
    }

    function generateFibonacciSphereDirections(numDirs = 192) {
      const dirs = [];
      const half = Math.max(1, Math.floor(numDirs / 2));
      const goldenAngle = Math.PI * (3 - Math.sqrt(5));
      for (let i = 0; i < half; i++) {
        const y = 1 - (i / Math.max(1, half - 1)) * 2;
        const elDeg = (Math.asin(Math.max(-1, Math.min(1, y))) * 180) / Math.PI;
        const azDeg = ((goldenAngle * i) * 180 / Math.PI) % 180;
        dirs.push({ azDeg, elDeg });
        dirs.push({ azDeg: -azDeg, elDeg });
      }
      return dirs;
    }

    function buildAnalyticalHrir(azDeg, elDeg, fs, len = 512) {
      // Spherical-head Woodworth ITD + frequency-dependent head-shadowing ILD + directional pinna cues
      // Calibrated to -6.5 dB (0.475) reference direct level so mono L+R sums near 0 dB unity
      const azRad = (azDeg * Math.PI) / 180;
      const elRad = (elDeg * Math.PI) / 180;
      const headRadius = 0.0875;
      const c = 343.0;
      const sinAz = Math.sin(azRad) * Math.cos(elRad);
      const cosAz = Math.cos(azRad) * Math.cos(elRad);
      const itdSec = (headRadius / c) * (Math.abs(sinAz) + Math.abs(Math.asin(Math.max(-1, Math.min(1, sinAz)))));
      const baseOffset = 60;
      const delayL = baseOffset + (sinAz < 0 ? Math.round(itdSec * fs) : 0);
      const delayR = baseOffset + (sinAz > 0 ? Math.round(itdSec * fs) : 0);
      const refGain = 0.460; // -6.74 dB per channel -> exact -0.75 dB mono sum
      const L = new Float64Array(len);
      const R = new Float64Array(len);
      if (delayL < len) L[delayL] = refGain;
      if (delayR < len) R[delayR] = refGain;

      // Contralateral acoustic head shadow (matches real HATS -16 dB HF ILD so LL+RL never cancels at 4-16 kHz)
      const shadowDbL = sinAz < 0 ? -16.0 * Math.abs(sinAz) : 1.0 * Math.abs(sinAz);
      const shadowDbR = sinAz > 0 ? -16.0 * Math.abs(sinAz) : 1.0 * Math.abs(sinAz);
      const shL = computeBiquadCoeffs("hs", 1800, shadowDbL, 0.55, fs);
      const shR = computeBiquadCoeffs("hs", 1800, shadowDbR, 0.55, fs);

      // Front-to-back directional pinna gain (survives diffuse-field calibration at ±30° frontal!)
      const frontPinnaDb = 4.0 * cosAz; // +3.5 dB @ ±30°, -4.0 dB @ rear
      const pinna = computeBiquadCoeffs("pk", 3300, frontPinnaDb, 1.1, fs);
      const hfFrontShelf = computeBiquadCoeffs("hs", 12500, 6.0 * cosAz, 0.7, fs);
      const notchF = Math.min(fs * 0.42, 7600 + 1800 * Math.sin(elRad));
      const notch = computeBiquadCoeffs("pk", notchF, -1.8 * (1.0 - 0.5 * Math.max(0, cosAz)), 2.5, fs);

      const tmpL = new Float32Array(len);
      const tmpR = new Float32Array(len);
      applyBiquadBuffer(L, tmpL, shL);
      applyBiquadBuffer(tmpL, tmpL, pinna);
      applyBiquadBuffer(tmpL, tmpL, hfFrontShelf);
      applyBiquadBuffer(tmpL, tmpL, notch);
      applyBiquadBuffer(R, tmpR, shR);
      applyBiquadBuffer(tmpR, tmpR, pinna);
      applyBiquadBuffer(tmpR, tmpR, hfFrontShelf);
      applyBiquadBuffer(tmpR, tmpR, notch);
      for (let i = 0; i < len; i++) { L[i] = tmpL[i]; R[i] = tmpR[i]; }
      return { L, R };
    }

