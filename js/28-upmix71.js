    /**
     * ============================================================================
     * 28. EXPERIMENTAL VIRTUAL-7.1 UPMIX (post-DSP binaural fold)
     * ============================================================================
     * Stereo chain output is upmixed to virtual speakers (upstream ASH E-APO
     * defaults: L/R ∓30, C 0, sides ∓90, rears ∓135, all el 0), each convolved
     * with its ASH BRIR/HRTF pair and summed to ears. Runs in the custom WASM
     * worklet (js/28a + vendor/upmix71/) with a WebAudio mirror fallback.
     * While enabled the loaded BRIR wet path is bypassed (js/12 hooks).
     * Matrix factors replicate upstream e_apo_config_creation.py (Method B
     * gain_adjust 0.6237: front 0.62, side 0.44, rear 0.31, center 0.44;
     * sides/rears are pure difference signals; SUB row silent).
     * ============================================================================ */
    const UPMIX71_ASSET_V = "20261220-35";
    const UPMIX71_SPEAKERS = ["FL", "FR", "C", "LFE", "SL", "SR", "RL", "RR"];
    const UPMIX71_DEFAULTS = {
      FL:  { gainDb: 0.0, muted: false, azimuthDeg: -30, elevationDeg: 0 },
      FR:  { gainDb: 0.0, muted: false, azimuthDeg: 30, elevationDeg: 0 },
      C:   { gainDb: 0.0, muted: false, azimuthDeg: 0, elevationDeg: 0 },
      LFE: { gainDb: 0.0, muted: true, azimuthDeg: 0, elevationDeg: 0 },
      SL:  { gainDb: 0.0, muted: false, azimuthDeg: -90, elevationDeg: 0 },
      SR:  { gainDb: 0.0, muted: false, azimuthDeg: 90, elevationDeg: 0 },
      RL:  { gainDb: 0.0, muted: false, azimuthDeg: -135, elevationDeg: 0 },
      RR:  { gainDb: 0.0, muted: false, azimuthDeg: 135, elevationDeg: 0 }
    };
    let upmix71Stage = null;
    let upmix71Wired = false;
    let upmix71WasmFailed = false;
    let upmix71ProcessorOkCtx = null;
    let upmix71TestHrirs = null; // Float32Array(16*256) @44100, tests only
    let upmix71GridCache = null; // { key, grid }
    let upmix71FloatCache = null; // { key, floats }
    let upmix71HrirSeq = 0;
    let upmix71HrirTimer = null;
    let upmix71IrCache = null; // { key, floats (16*taps contiguous), taps }
    let upmix71GridBuildPromise = null;
    let upmix71PrepBlocked = false; // test hook: toggle must never build
    let upmix71PathSpectra = null; // { key, spectra[16] } log-grid spectra of the BRIR set
    let upmix71AggCache = null; // { key, magSqL, magSqR, normSq } DF aggregate for the graph

    const upmix71Db2Lin = (db) => Math.pow(10.0, db / 20.0);
    const upmix71ClampNum = (v, lo, hi, dflt) => (isFinite(v) ? Math.max(lo, Math.min(hi, v)) : dflt);

    // Signed GUI azimuth (negative = left, upstream TOOLTIP_AZIMUTH) ->
    // ASH internal grid azimuth 0..355 (upstream: dezired_az = -az mod 360).
    function upmix71SignedToAshAzimuth(azDeg) {
      const a = Number(azDeg) || 0;
      return ((-a) % 360 + 360) % 360;
    }

    // Upstream e_apo_config_creation.py matrix (factors rounded to 2dp as
    // upstream). Method B sides/rears are pure difference signals; SUB = 0.
    function computeUpmix71Matrix(cfg) {
      const isB = !cfg || cfg.method !== "A";
      const adj = isB ? 0.6237 : 0.8128;
      const r2 = (v) => Math.round(v * 100) / 100;
      const front = r2((isB ? 1.0 : 0.5) * adj);
      const side = r2((isB ? 0.7 : 0.3) * adj);
      const rear = r2((isB ? 0.5 : 0.3) * adj);
      const center = r2((isB ? 0.7 : 0.2) * adj);
      const m = new Float32Array(16);
      const set = (s, l, r) => { m[s * 2] = l; m[s * 2 + 1] = r; };
      set(0, front, 0); set(1, 0, front); set(2, center, center); set(3, 0, 0);
      if (isB) {
        set(4, side, -side); set(5, -side, side);
        set(6, rear, -rear); set(7, -rear, rear);
      } else {
        set(4, side, 0); set(5, 0, side);
        set(6, rear, 0); set(7, 0, rear);
      }
      return m;
    }

    function upmix71SpeakerGainLin(cfg, spkIdx, layout) {
      const id = UPMIX71_SPEAKERS[spkIdx];
      const ch = cfg.channels[id];
      if (!ch || ch.muted) return 0;
      if (layout === "2.0" && spkIdx >= 2) return 0;
      if (layout === "5.1" && spkIdx >= 6) return 0;
      return upmix71Db2Lin(Number(ch.gainDb) || 0);
    }

    // Upstream est_peak_gain_from_dir semantics: gain/coeff-weighted IRs
    // summed per ear, FFT magnitude max over 10 Hz-19 kHz. Memoized by
    // IR-set key + gains/method/layout (FFT cost ~100 ms at 131072).
    let upmix71PeakCache = null;
    function computeUpmix71PeakDbFromIr(layout) {
      const ir = upmix71IrCache;
      if (!ir || !ir.floats || !ir.taps) return null;
      if (!String(ir.key || "").startsWith("brir:")) return null; // estimator is BRIR-set based (upstream)
      const cfg = state.upmix71;
      const gainsKey = UPMIX71_SPEAKERS.map((id) => `${id}:${cfg.channels[id].gainDb}:${cfg.channels[id].muted ? 1 : 0}`).join(",") + `|${cfg.method}|${layout}`;
      const key = `${ir.key}|${gainsKey}`;
      if (upmix71PeakCache && upmix71PeakCache.key === key) return upmix71PeakCache.db;
      const taps = ir.taps, rate = ir.rate || 48000;
      const nFft = Math.max(65536, nextPowerOf2(2 * taps));
      let peakDb = -120;
      for (let ear = 0; ear < 2; ear++) {
        const re = new Float64Array(nFft), im = new Float64Array(nFft);
        for (let s = 0; s < 8; s++) {
          // Upstream est sums channel-gain-weighted BRIRs (no upmix coeffs).
          const w = upmix71SpeakerGainLin(cfg, s, layout);
          if (!w) continue;
          const src = ir.floats.subarray((s * 2 + ear) * taps, (s * 2 + ear + 1) * taps);
          for (let i = 0; i < taps; i++) re[i] += src[i] * w;
        }
        computeRadix2FFT(re, im);
        const binHz = rate / nFft;
        const b0 = Math.max(1, Math.floor(10 / binHz)), b1 = Math.min(nFft >> 1, Math.ceil(19000 / binHz));
        let mx = 0;
        for (let b = b0; b <= b1; b++) {
          const mag = Math.hypot(re[b], im[b]);
          if (mag > mx) mx = mag;
        }
        if (mx > 0) peakDb = Math.max(peakDb, 20.0 * Math.log10(mx));
      }
      upmix71PeakCache = { key, db: peakDb };
      return peakDb;
    }

    function computeUpmix71PeakDb(layout) {
      try {
        const db = computeUpmix71PeakDbFromIr(layout);
        if (db !== null && isFinite(db)) return db;
      } catch (_) {}
      return computeUpmix71WorstCaseDb(layout);
    }

    // Upstream "Prevent All Clipping": normalize the 2.0-stereo summed peak
    // to 0 dB regardless of layout (callbacks.py e_apo_config_acquire).
    function computeUpmix71AutoPreampDb() {
      const est2 = computeUpmix71PeakDb("2.0");
      return Math.max(-24, Math.min(0, -est2));
    }

    // Worst-case coherent per-input summation (fallback when no IR set).
    function computeUpmix71WorstCaseDb(layout) {
      const cfg = state.upmix71;
      const coeffs = computeUpmix71Matrix(cfg);
      let worst = 0;
      for (let input = 0; input < 2; input++) {
        let sum = 0;
        for (let s = 0; s < 8; s++) {
          const g = upmix71SpeakerGainLin(cfg, s, layout);
          if (!g) continue;
          const c = s === 3 ? 0.5 * coeffs[s * 2] : coeffs[s * 2 + input];
          sum += Math.abs(c) * g;
        }
        if (sum > worst) worst = sum;
      }
      return worst > 0 ? 20.0 * Math.log10(worst) : 0;
    }

    // 64-word parameter block shared by the WASM core and the mirror stage.
    function computeUpmix71Params(rate, taps = 256) {
      const cfg = state.upmix71;
      const p = new Float32Array(64);
      p.set(computeUpmix71Matrix(cfg), 0);
      const delays = [0, 0, 0, 0, cfg.sideDelaySamples, cfg.sideDelaySamples, cfg.rearDelaySamples, cfg.rearDelaySamples];
      for (let s = 0; s < 8; s++) {
        p[16 + s] = upmix71SpeakerGainLin(cfg, s, cfg.layout);
        p[24 + s] = upmix71ClampNum(Number(delays[s]) || 0, 0, 512, 0);
      }
      p[32] = cfg.autoPreamp
        ? upmix71Db2Lin(computeUpmix71AutoPreampDb())
        : upmix71Db2Lin(Number(cfg.preampDb) || 0);
      const lp = computeBiquadCoeffs("lp", 120, 0, 0.7071, rate);
      p[33] = lp.b0; p[34] = lp.b1; p[35] = lp.b2; p[36] = lp.a1; p[37] = lp.a2;
      p[38] = taps;
      return p;
    }

    function sanitizePresetForUpmix71(preset) {
      if (!preset || !Array.isArray(preset.pipeline)) return preset;
      const clone = JSON.parse(JSON.stringify(preset));
      for (const s of clone.pipeline) {
        if (s.name === "IR Reverb") s.enabled = false;
      }
      return clone;
    }

    function isUpmix71ActiveForRebuild() {
      if (!state.upmix71?.enabled) return false;
      if (typeof mushraState !== "undefined" && mushraState.active) return false;
      return true;
    }

    function upmix71StageBackend() {
      if (!upmix71Stage) return null;
      return upmix71Stage.backend === "wasm" ? "WASM" : "WebAudio mirror";
    }

    // ------------------------------------------------------------------
    // HRIR acquisition: ASH grid (same dataset the synthesiser consumes)
    // ------------------------------------------------------------------
    async function upmix71ResampleMono(samples, srcFs, dstFs) {
      const src = samples instanceof Float32Array ? samples : Float32Array.from(samples, Number);
      if (Math.abs(srcFs - dstFs) < 1) return Float32Array.from(src);
      const dstLen = Math.max(1, Math.ceil((src.length * dstFs) / srcFs));
      const off = new OfflineAudioContext(1, dstLen, dstFs);
      const buf = off.createBuffer(1, src.length, srcFs);
      buf.getChannelData(0).set(src);
      const node = off.createBufferSource();
      node.buffer = buf;
      node.connect(off.destination);
      node.start(0);
      const rendered = await off.startRendering();
      return Float32Array.from(rendered.getChannelData(0));
    }

    function upmix71GridCacheKey(sofa) {
      const dirFixUi = document.getElementById("ashDirCorrectionSelect")?.value || "none";
      return `${sofa.loadedListenerKey || sofa.name || ""}|${sofa.fs}|${dirFixUi}`;
    }

    function getUpmix71GridIfReady() {
      if (upmix71TestHrirs) return null;
      const sofa = ashState.loadedListenerSofa;
      if (!sofa) return null;
      const key = upmix71GridCacheKey(sofa);
      return upmix71GridCache && upmix71GridCache.key === key ? upmix71GridCache.grid : null;
    }

    function upmix71StudioSynthRunning() {
      return !!document.getElementById("ashSynthesizeBtn")?.disabled;
    }

    // Sole HRIR-grid builder, background-driven only (panel interval after a
    // listener loads). The ON/OFF toggle never builds: it consumes prepared
    // data only, so toggling can't start synthesis work or disturb the
    // shared worker pool while the ASH studio is synthesizing.
    function buildUpmix71GridBackground() {
      if (upmix71GridBuildPromise) return upmix71GridBuildPromise;
      const flight = (async () => {
        try {
          if (upmix71PrepBlocked) return null;
          const sofa = ashState.loadedListenerSofa;
          if (!sofa || upmix71StudioSynthRunning()) return null;
          const key = upmix71GridCacheKey(sofa);
          if (upmix71GridCache && upmix71GridCache.key === key) return upmix71GridCache.grid;
          let session = null;
          try { session = typeof createAshWorkerSession === "function" ? createAshWorkerSession() : null; } catch (_) { session = null; }
          const built = await buildAshHrirGridDataset(sofa, {
            dirFixUi: document.getElementById("ashDirCorrectionSelect")?.value || "none",
            lfSuppression: false,
            suppCutoffHz: 120,
            suppZeroPhase: false,
            preprocessed: Boolean(sofa.ashPreprocessed),
            workerSession: session && !session.failed ? session : null,
            onProgress: async (frac, label) => {
              upmix71SetStatus(`Preparing HRTF grid in background ${Math.round((frac || 0) * 100)}% — ${label || ""}`);
            }
          });
          const usedSession = built.workerSession || session;
          try { usedSession?.release?.(); } catch (_) {}
          if (ashState.loadedListenerSofa === sofa) upmix71GridCache = { key, grid: built.grid };
          return built.grid;
        } catch (err) {
          console.warn("upmix71 background HRTF grid build failed:", err);
          return null;
        }
      })();
      upmix71GridBuildPromise = flight;
      flight.then(() => { if (upmix71GridBuildPromise === flight) upmix71GridBuildPromise = null; });
      return flight;
    }

    function upmix71HrirKeyFor(rate) {
      const cfg = state.upmix71;
      const dirs = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      const src = upmix71TestHrirs ? "test" : `${upmix71GridCache?.key || ""}`;
      return `${src}|${dirs}|${rate}`;
    }

    // Anechoic HRIR pairs @44100 (contiguous 16*256), cached by dirs+grid.
    async function ensureUpmix71Pairs44100() {
      const key = upmix71HrirKeyFor(44100);
      if (upmix71FloatCache && upmix71FloatCache.key === key) return upmix71FloatCache.floats;
      let pairs44100 = null;
      if (upmix71TestHrirs) {
        pairs44100 = upmix71TestHrirs;
      } else {
        const grid = upmix71PrepBlocked ? null : getUpmix71GridIfReady();
        if (!grid) return null; // not prepared — toggle path never builds
        pairs44100 = new Float32Array(16 * 256);
        const cfg = state.upmix71;
        UPMIX71_SPEAKERS.forEach((id, s) => {
          const ch = cfg.channels[id];
          const el = upmix71ClampNum(Number(ch.elevationDeg) || 0, -60, 60, 0);
          const eIdx = Math.round((el + 60) / 5);
          const azN = upmix71SignedToAshAzimuth(ch.azimuthDeg);
          const aIdx = Math.round(azN / 5) % 72;
          const cell = grid[eIdx][aIdx];
          pairs44100.set(cell.L, (s * 2) * 256);
          pairs44100.set(cell.R, (s * 2 + 1) * 256);
        });
      }
      upmix71FloatCache = { key, floats: pairs44100 };
      return pairs44100;
    }

    // Window (state.brirTimeWindow, as 4ch prep) + resample to ctx rate.
    // Input: contiguous 16*tapsIn @ srcFs. Output: { floats: 16*taps, taps, key }.
    async function prepUpmix71IrSet(floatsIn, tapsIn, srcFs, rate, keyBase) {
      const mode = state.brirTimeWindow || "full";
      const effLenSrc = mode === "20ms" ? Math.min(tapsIn, Math.round(0.020 * srcFs))
        : mode === "50ms" ? Math.min(tapsIn, Math.round(0.050 * srcFs))
        : tapsIn;
      const taps = Math.abs(srcFs - rate) < 1 ? effLenSrc : Math.max(1, Math.ceil((effLenSrc * rate) / srcFs));
      const floats = new Float32Array(16 * taps);
      await Promise.all(Array.from({ length: 16 }, async (_, i) => {
        const seg = floatsIn.subarray(i * tapsIn, i * tapsIn + effLenSrc);
        const windowed = typeof applyAuditoryWindow === "function"
          ? applyAuditoryWindow(seg, srcFs, mode)
          : seg;
        const rs = await upmix71ResampleMono(windowed.subarray(0, effLenSrc), srcFs, rate);
        floats.set(rs.subarray(0, taps), i * taps);
      }));
      return { floats, taps, rate, key: `${keyBase}|${rate}|${mode}` };
    }

    // Unified IR set for the stage: BRIR set (js/29) when source=brir and a
    // set is loaded, else anechoic HRIR pairs. Contiguous 16*taps @ ctx rate.
    async function ensureUpmix71IrSet(rate) {
      const cfg = state.upmix71;
      let keyBase = null, floatsIn = null, tapsIn = 0, srcFs = 44100;
      if (cfg.source === "brir" && typeof getUpmix71BrirSet === "function") {
        const set = getUpmix71BrirSet();
        if (set) {
          keyBase = `brir:${cfg.brirSetMeta?.key || ""}`;
          floatsIn = set.floats; tapsIn = set.taps; srcFs = set.fs;
        }
      }
      if (!floatsIn) {
        if (cfg.source === "brir") return null; // never silently fall back to HRIR
        keyBase = `hrir:${upmix71HrirKeyFor(44100)}`;
        floatsIn = await ensureUpmix71Pairs44100();
        if (!floatsIn) return null; // HRIR grid not prepared yet (background build)
        tapsIn = 256; srcFs = 44100;
      }
      const key = `${keyBase}|${rate}|${state.brirTimeWindow || "full"}`;
      if (upmix71IrCache && upmix71IrCache.key === key) return upmix71IrCache;
      const irSet = await prepUpmix71IrSet(floatsIn, tapsIn, srcFs, rate, keyBase);
      upmix71IrCache = irSet;
      return irSet;
    }

    function upmix71BuffersFromFloats(ctx, floats, taps) {
      const bufs = [];
      for (let i = 0; i < 16; i++) {
        const b = ctx.createBuffer(1, taps, ctx.sampleRate);
        b.getChannelData(0).set(floats.subarray(i * taps, (i + 1) * taps));
        bufs.push(b);
      }
      return bufs;
    }

    // ------------------------------------------------------------------
    // Diffuse-field aggregate of the surround BRIR set (graph + SUM info).
    // Per-path log-grid spectra (windowed like the 4ch analysis), combined
    // per ear with the active upmix matrix/gains under the SUM ear-summation
    // mode (power / coherent / ipsi), 1 kHz-normalized like the 4ch path.
    // ------------------------------------------------------------------
    function computeUpmix71PathSpectra() {
      const set = (typeof getUpmix71BrirSet === "function") ? getUpmix71BrirSet() : null;
      if (!set) return null;
      const cfg = state.upmix71;
      const key = `${cfg.brirSetMeta?.key || ""}|${set.fs}|${state.brirTimeWindow || "full"}`;
      if (upmix71PathSpectra && upmix71PathSpectra.key === key) return upmix71PathSpectra.spectra;
      const taps = set.taps, fs = set.fs;
      const nFft = nextPowerOf2(Math.max(2 * taps, 65536));
      const spectra = [];
      for (let p = 0; p < 16; p++) {
        const seg = set.floats.subarray(p * taps, (p + 1) * taps);
        const win = applyAuditoryWindow(seg, fs, state.brirTimeWindow || "full");
        const re = new Float64Array(nFft), im = new Float64Array(nFft);
        re.set(win);
        computeRadix2FFT(re, im);
        spectra.push(mapComplexFftToLogGrid(re, im, nFft, fs, freqGrid));
      }
      upmix71PathSpectra = { key, spectra };
      upmix71AggCache = null;
      return spectra;
    }

    function computeUpmix71AggregateSpectra() {
      const cfg = state.upmix71;
      if (!cfg.enabled) return null;
      const spectra = computeUpmix71PathSpectra();
      if (!spectra) return null;
      const gainsKey = UPMIX71_SPEAKERS.map((id) => `${id}:${cfg.channels[id].gainDb}:${cfg.channels[id].muted ? 1 : 0}`).join(",");
      const key = `${upmix71PathSpectra.key}|${cfg.method}|${cfg.layout}|${state.brirSumMode}|${gainsKey}`;
      if (upmix71AggCache && upmix71AggCache.key === key) return upmix71AggCache;
      const coeffs = computeUpmix71Matrix(cfg);
      const mode = state.brirSumMode;
      const magSqL = new Float64Array(GRID_SIZE), magSqR = new Float64Array(GRID_SIZE);
      // Per-speaker power sums (both ears, matrix-weighted): retain each
      // direction's room coloration that the all-speaker DF average flattens.
      const speakerMagSq = UPMIX71_SPEAKERS.map((_, s) => {
        const arr = new Float64Array(GRID_SIZE);
        const g = upmix71SpeakerGainLin(cfg, s, cfg.layout);
        if (!g) return arr;
        const w2 = g * g * (coeffs[s * 2] * coeffs[s * 2] + coeffs[s * 2 + 1] * coeffs[s * 2 + 1]);
        if (!w2) return arr;
        for (let ear = 0; ear < 2; ear++) {
          const src = spectra[s * 2 + ear].magSq;
          for (let i = 0; i < GRID_SIZE; i++) arr[i] += w2 * src[i];
        }
        return arr;
      });
      const ipsilateral = (s, ear) => ear === 0 ? (s === 0 || s === 4 || s === 6) : (s === 1 || s === 5 || s === 7);
      if (mode === "coherent") {
        for (let ear = 0; ear < 2; ear++) {
          const dst = ear === 0 ? magSqL : magSqR;
          const reFromL = new Float64Array(GRID_SIZE), imFromL = new Float64Array(GRID_SIZE);
          const reFromR = new Float64Array(GRID_SIZE), imFromR = new Float64Array(GRID_SIZE);
          for (let s = 0; s < 8; s++) {
            const g = upmix71SpeakerGainLin(cfg, s, cfg.layout);
            if (!g) continue;
            const wL = g * coeffs[s * 2], wR = g * coeffs[s * 2 + 1];
            if (!wL && !wR) continue;
            const sp = spectra[s * 2 + ear];
            for (let i = 0; i < GRID_SIZE; i++) {
              reFromL[i] += wL * sp.re[i]; imFromL[i] += wL * sp.im[i];
              reFromR[i] += wR * sp.re[i]; imFromR[i] += wR * sp.im[i];
            }
          }
          for (let i = 0; i < GRID_SIZE; i++) {
            dst[i] = reFromL[i] * reFromL[i] + imFromL[i] * imFromL[i]
              + reFromR[i] * reFromR[i] + imFromR[i] * imFromR[i];
          }
        }
      } else {
        for (let s = 0; s < 8; s++) {
          const g = upmix71SpeakerGainLin(cfg, s, cfg.layout);
          if (!g) continue;
          const w2 = g * g * (coeffs[s * 2] * coeffs[s * 2] + coeffs[s * 2 + 1] * coeffs[s * 2 + 1]);
          if (!w2) continue;
          for (let ear = 0; ear < 2; ear++) {
            if (mode === "ipsi" && s !== 2 && !ipsilateral(s, ear)) continue;
            const src = spectra[s * 2 + ear].magSq;
            const dst = ear === 0 ? magSqL : magSqR;
            for (let i = 0; i < GRID_SIZE; i++) dst[i] += w2 * src[i];
          }
        }
      }
      let sum1k = 0, cnt1k = 0;
      for (let i = 0; i < GRID_SIZE; i++) {
        if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) {
          sum1k += 0.5 * (magSqL[i] + magSqR[i]);
          cnt1k++;
        }
      }
      const mean1k = cnt1k > 0 ? sum1k / cnt1k : 0;
      const normSq = state.brirNorm1k && mean1k > 1e-24 ? 1.0 / mean1k : 1.0;
      // Diffuse-field average: unweighted mean over all active paths
      // (the plotted "Surround DF" curve; own 1 kHz normalization).
      const avgMagSq = new Float64Array(GRID_SIZE);
      let activePaths = 0;
      for (let s = 0; s < 8; s++) {
        if (!upmix71SpeakerGainLin(cfg, s, cfg.layout)) continue;
        for (let ear = 0; ear < 2; ear++) {
          const src = spectra[s * 2 + ear].magSq;
          for (let i = 0; i < GRID_SIZE; i++) avgMagSq[i] += src[i];
          activePaths++;
        }
      }
      let avgNormSq = 1.0;
      if (activePaths > 0) {
        for (let i = 0; i < GRID_SIZE; i++) avgMagSq[i] /= activePaths;
        if (state.brirNorm1k) {
          let s1k = 0, c1k = 0;
          for (let i = 0; i < GRID_SIZE; i++) {
            if (freqGrid[i] >= 891.0 && freqGrid[i] <= 1122.0) { s1k += avgMagSq[i]; c1k++; }
          }
          const m1k = c1k > 0 ? s1k / c1k : 0;
          if (m1k > 1e-24) avgNormSq = 1.0 / m1k;
        }
      }
      upmix71AggCache = { key, magSqL, magSqR, normSq, speakerMagSq, avgMagSq, avgNormSq };
      return upmix71AggCache;
    }

    // Graph BRIR contribution in surround mode (called from js/04): same
    // dry/wet law as the no-preset-stage 4ch path, DF aggregate as the wet.
    function applyUpmix71SurroundToArrays(arrL, arrR) {
      const agg = computeUpmix71AggregateSpectra();
      if (!agg) return false;
      const wet = Math.max(0, Math.min(1, state.dwPercent / 100.0));
      if (wet <= 1e-6) return false;
      const dry = 1.0 - wet;
      const nSq = agg.normSq;
      for (let i = 0; i < GRID_SIZE; i++) {
        const totalL = dry * dry + wet * wet * agg.magSqL[i] * nSq;
        const totalR = dry * dry + wet * wet * agg.magSqR[i] * nSq;
        arrL[i] += 10.0 * Math.log10(Math.max(1e-30, totalL));
        arrR[i] += 10.0 * Math.log10(Math.max(1e-30, totalR));
      }
      return true;
    }

    function updateSumSurroundInfo() {
      const badge = document.getElementById("sumSurroundBadge");
      const body = document.getElementById("sumSurroundBody");
      if (!badge || !body) return;
      const cfg = state.upmix71;
      if (!cfg.enabled) {
        badge.textContent = "OFF";
        badge.className = "lg-pill px-2 py-0.5 text-[10px] bg-slate-500/25 text-slate-300";
        body.textContent = "Enable Virtual Surround to sum its BRIR set into the graph (diffuse-field average, Ear Summation above).";
        return;
      }
      badge.textContent = "ON";
      badge.className = "lg-pill px-2 py-0.5 text-[10px] bg-emerald-400/20 text-emerald-200 border-emerald-300/35";
      const backend = upmix71StageBackend() || "…";
      if (cfg.source === "brir" && typeof getUpmix71BrirSet === "function" && getUpmix71BrirSet()) {
        const m = cfg.brirSetMeta;
        body.textContent = `Room set: ${m?.spaceId || "?"} × ${m?.listenerName || "?"} · ${m?.taps || getUpmix71BrirSet().taps} taps @${((m?.fs || getUpmix71BrirSet().fs) / 1000).toFixed(1)} kHz · ${backend}. Graph: diffuse-field average of all paths (${state.brirSumMode}; toggle “Surround DF”).`;
      } else if (cfg.source === "brir") {
        body.textContent = `No room BRIR set loaded — graph is pre-upmix stereo. Generate the set in the Virtual Surround card.`;
      } else {
        body.textContent = `Anechoic HRIR preview · ${backend}. Generate a room BRIR set for the diffuse-field graph.`;
      }
    }

    // ------------------------------------------------------------------
    // WebAudio mirror stage (fallback; same math as the WASM core)
    // ------------------------------------------------------------------
    function buildUpmix71MirrorStage(ctx, hrirBuffers, params64) {
      const nodes = [];
      const track = (n) => { nodes.push(n); return n; };
      const input = track(ctx.createGain());
      const preamp = track(ctx.createGain());
      preamp.gain.value = Math.max(0, params64[32]);
      input.connect(preamp);
      const split = track(ctx.createChannelSplitter(2));
      preamp.connect(split);
      const merge = track(ctx.createChannelMerger(2));
      const fs = ctx.sampleRate;
      const lp = computeBiquadCoeffs("lp", 120, 0, 0.7071, fs);
      let lpNode = null;
      try { lpNode = track(ctx.createIIRFilter([lp.b0, lp.b1, lp.b2], [1.0, lp.a1, lp.a2])); } catch (_) { lpNode = null; }
      const speakers = [];
      for (let s = 0; s < 8; s++) {
        const isLfe = s === 3;
        const sum = track(ctx.createGain());
        const coeffL = track(ctx.createGain());
        const coeffR = track(ctx.createGain());
        coeffL.gain.value = params64[s * 2];
        coeffR.gain.value = params64[s * 2 + 1];
        if (isLfe && lpNode) {
          const monoL = track(ctx.createGain()); monoL.gain.value = 0.5;
          const monoR = track(ctx.createGain()); monoR.gain.value = 0.5;
          split.connect(monoL, 0); split.connect(monoR, 1);
          monoL.connect(lpNode); monoR.connect(lpNode);
          lpNode.connect(sum);
        } else {
          split.connect(coeffL, 0);
          split.connect(coeffR, 1);
          coeffL.connect(sum);
          coeffR.connect(sum);
        }
        const trim = track(ctx.createGain());
        trim.gain.value = Math.max(0, params64[16 + s]);
        sum.connect(trim);
        const delayNode = track(ctx.createDelay(0.02));
        delayNode.delayTime.value = Math.max(0, params64[24 + s]) / fs;
        trim.connect(delayNode);
        const convL = track(ctx.createConvolver());
        const convR = track(ctx.createConvolver());
        convL.normalize = false; convR.normalize = false;
        convL.buffer = hrirBuffers[s * 2];
        convR.buffer = hrirBuffers[s * 2 + 1];
        delayNode.connect(convL); convL.connect(merge, 0, 0);
        delayNode.connect(convR); convR.connect(merge, 0, 1);
        speakers.push({ sum, coeffL, coeffR, trim, delayNode, convL, convR });
      }
      // LFE lowpass is shared: disconnect-safe single feed into its sum node.
      const output = track(ctx.createGain());
      merge.connect(output);
      const stage = {
        backend: "mirror", ctx, input, output, nodes,
        setParams(p) {
          const now = ctx.currentTime;
          preamp.gain.setTargetAtTime(Math.max(0, p[32]), now, 0.010);
          for (let s = 0; s < 8; s++) {
            const sp = speakers[s];
            sp.coeffL.gain.setTargetAtTime(p[s * 2], now, 0.010);
            sp.coeffR.gain.setTargetAtTime(p[s * 2 + 1], now, 0.010);
            sp.trim.gain.setTargetAtTime(Math.max(0, p[16 + s]), now, 0.010);
            sp.delayNode.delayTime.setTargetAtTime(Math.max(0, p[24 + s]) / fs, now, 0.010);
          }
        },
        setIr(bufs) {
          const now = ctx.currentTime;
          output.gain.setTargetAtTime(0, now, 0.005);
          setTimeout(() => {
            for (let s = 0; s < 8; s++) {
              speakers[s].convL.buffer = bufs[s * 2];
              speakers[s].convR.buffer = bufs[s * 2 + 1];
            }
            output.gain.setTargetAtTime(1.0, ctx.currentTime, 0.005);
          }, 40);
        },
        dispose() {
          for (const n of nodes) { try { n.disconnect(); } catch (_) {} }
        }
      };
      stage.setParams(params64);
      output.gain.setValueAtTime(1.0, ctx.currentTime);
      return stage;
    }

    // ------------------------------------------------------------------
    // WASM worklet stage (primary)
    // ------------------------------------------------------------------
    let upmix71WasmBytesPromise = null;
    function upmix71FetchWasmBytes() {
      if (!upmix71WasmBytesPromise) {
        const url = new URL("vendor/upmix71/upmix71.wasm", document.baseURI).href + `?v=${UPMIX71_ASSET_V}`;
        upmix71WasmBytesPromise = fetch(url).then((r) => {
          if (!r.ok) throw new Error(`upmix71.wasm fetch ${r.status}`);
          return r.arrayBuffer();
        });
      }
      return upmix71WasmBytesPromise;
    }

    async function ensureUpmix71ProcessorModule(ctx) {
      if (upmix71ProcessorOkCtx === ctx) return;
      const url = new URL(`js/28a-upmix71-worklet.js?v=${UPMIX71_ASSET_V}`, document.baseURI).href;
      await ctx.audioWorklet.addModule(url);
      upmix71ProcessorOkCtx = ctx;
    }

    async function buildUpmix71WasmStage(ctx, floats, params64) {
      if (!window.AudioWorkletNode || !window.isSecureContext || !ctx.audioWorklet) {
        throw new Error("AudioWorklet unavailable (needs secure context)");
      }
      await ensureUpmix71ProcessorModule(ctx);
      const node = new AudioWorkletNode(ctx, "upmix71-processor", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2],
        channelCount: 2, channelCountMode: "explicit", channelInterpretation: "discrete"
      });
      const inGain = ctx.createGain();
      const outGain = ctx.createGain();
      inGain.connect(node);
      node.connect(outGain);
      const stage = {
        backend: "wasm", ctx, input: inGain, output: outGain, nodes: [inGain, node, outGain],
        onError: null, _irWaiters: [],
        setParams(p) {
          const data = Float32Array.from(p);
          node.port.postMessage({ type: "setParams", data }, [data.buffer]);
        },
        setIr(floats16xtaps, params) {
          const taps = Math.floor(floats16xtaps.length / 16);
          const padded = new Float32Array(16 * 65536);
          for (let i = 0; i < 16; i++) {
            padded.set(floats16xtaps.subarray(i * taps, (i + 1) * taps), i * 65536);
          }
          node.port.postMessage({ type: "uploadIRs", data: padded }, [padded.buffer]);
          const pdata = Float32Array.from(params);
          node.port.postMessage({ type: "setParams", data: pdata }, [pdata.buffer]);
          node.port.postMessage({ type: "loadIR" });
          // Resolves when the processor confirms load_ir() ran (see js/28a).
          return new Promise((resolve) => { stage._irWaiters.push(resolve); });
        },
        dispose() {
          try { node.port.postMessage({ type: "close" }); } catch (_) {}
          try { inGain.disconnect(); } catch (_) {}
          try { node.disconnect(); } catch (_) {}
          try { outGain.disconnect(); } catch (_) {}
        }
      };
      const wasmBytes = await upmix71FetchWasmBytes();
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("upmix71 worklet init timeout")), 4000);
        node.port.onmessage = (e) => {
          const m = e.data || {};
          if (m.type === "ready") { clearTimeout(timer); resolve(); }
          else if (m.type === "irLoaded") {
            const waiters = stage._irWaiters.splice(0);
            for (const w of waiters) w();
          }
          else if (m.type === "initError") { clearTimeout(timer); reject(new Error(m.message || "worklet init failed")); }
          else if (m.type === "processingError" && stage.onError) stage.onError(new Error(m.message || "worklet processing failed"));
        };
        const copy = wasmBytes.slice(0);
        node.port.postMessage({ type: "init", wasmBytes: copy }, [copy]);
      });
      await stage.setIr(floats, params64);
      return stage;
    }

    async function ensureUpmix71Stage() {
      const ctx = audioEngine.ctx;
      if (!ctx) return null;
      const irSet = await ensureUpmix71IrSet(ctx.sampleRate);
      if (!irSet) {
        throw new Error("surround data not prepared yet — load an ASH listener (HRIR grid prepares in the background) or generate the room BRIR set first");
      }
      const wantWasm = !upmix71WasmFailed && !window.__forceWebAudioEngine && irSet.taps <= 65536;
      const key = `${wantWasm ? "wasm" : "mirror"}|${irSet.key}`;
      if (upmix71Stage && upmix71Stage.ctx === ctx && upmix71Stage.key === key) return upmix71Stage;
      const params = computeUpmix71Params(ctx.sampleRate, irSet.taps);
      let stage = null;
      if (wantWasm) {
        try {
          stage = await buildUpmix71WasmStage(ctx, irSet.floats, params);
        } catch (err) {
          console.warn("upmix71 WASM stage failed, using WebAudio mirror:", err);
          upmix71WasmFailed = true;
          stage = null;
        }
      }
      if (!stage) {
        stage = buildUpmix71MirrorStage(ctx, upmix71BuffersFromFloats(ctx, irSet.floats, irSet.taps), params);
      }
      stage.key = key;
      stage.taps = irSet.taps;
      // IR cache just populated: displayed peaks/preamp may change.
      if (document.getElementById("upmix71Panel")) upmix71RefreshPeaksAndMs();
      stage.onError = () => {
        if (upmix71Stage !== stage) return;
        console.warn("upmix71 stage error — rebuilding with mirror");
        upmix71WasmFailed = true;
        upmix71Stage = null;
        upmix71Wired = false;
        ensureUpmix71Stage().then(() => {
          syncUpmix71Wiring();
          upmix71RefreshStatus();
        }).catch(() => {});
      };
      const old = upmix71Stage;
      upmix71Stage = stage;
      upmix71Wired = false;
      if (old && old !== stage) { try { old.dispose(); } catch (_) {} }
      return stage;
    }

    // ------------------------------------------------------------------
    // Graph wiring (called from js/12 rebuild + toggles)
    // ------------------------------------------------------------------
    function upmix71AppendSummary() {
      const backend = upmix71StageBackend();
      if (!backend) return;
      for (const id of ["audioDspChainSummary", "liveDspChainSummary"]) {
        const el = document.getElementById(id);
        if (el && !el.textContent.includes("Virtual Surround")) {
          el.textContent += ` → Virtual Surround (${backend})`;
        }
      }
    }

    function syncUpmix71Wiring() {
      const ctx = audioEngine.ctx;
      if (!ctx || !audioEngine.dspMasterGain || !audioEngine.outputGainNode) return;
      if (upmix71Stage && upmix71Stage.ctx !== ctx) {
        try { upmix71Stage.dispose(); } catch (_) {}
        upmix71Stage = null;
        upmix71Wired = false;
      }
      const want = isUpmix71ActiveForRebuild() && !!upmix71Stage && upmix71Stage.ctx === ctx;
      if (upmix71Wired === want) {
        if (want) upmix71AppendSummary();
        return;
      }
      const master = audioEngine.dspMasterGain;
      const dry = audioEngine.dryBypassGain;
      const out = audioEngine.outputGainNode;
      try { master.disconnect(out); } catch (_) {}
      try { dry.disconnect(out); } catch (_) {}
      if (upmix71Stage) {
        // External edges only: blanket disconnect() on stage.input/output
        // would sever internal hops (inGain->worklet, input->preamp).
        try { master.disconnect(upmix71Stage.input); } catch (_) {}
        try { dry.disconnect(upmix71Stage.input); } catch (_) {}
        try { upmix71Stage.output.disconnect(out); } catch (_) {}
      }
      if (want) {
        master.connect(upmix71Stage.input);
        dry.connect(upmix71Stage.input);
        upmix71Stage.output.connect(out);
      } else {
        master.connect(out);
        dry.connect(out);
      }
      upmix71Wired = want;
      if (want) upmix71AppendSummary();
    }

    function upmix71ApplyParamsLive() {
      if (!upmix71Stage || !audioEngine.ctx) return;
      upmix71Stage.setParams(computeUpmix71Params(audioEngine.ctx.sampleRate, upmix71Stage.taps || 256));
    }

    async function upmix71RefreshHrirsLive() {
      const seq = ++upmix71HrirSeq;
      if (!state.upmix71.enabled || !audioEngine.ctx || !upmix71Stage) return;
      try {
        const rate = audioEngine.ctx.sampleRate;
        const irSet = await ensureUpmix71IrSet(rate);
        if (!irSet) {
          upmix71SetStatus("HRTF grid not prepared yet — it builds in the background after a listener loads.");
          return;
        }
        if (seq !== upmix71HrirSeq || !upmix71Stage) return;
        if (upmix71Stage.backend === "wasm") {
          upmix71Stage.setIr(irSet.floats, computeUpmix71Params(rate, irSet.taps));
        } else {
          upmix71Stage.setIr(upmix71BuffersFromFloats(audioEngine.ctx, irSet.floats, irSet.taps));
        }
        upmix71Stage.taps = irSet.taps;
        upmix71Stage.key = `${upmix71Stage.backend}|${irSet.key}`;
        upmix71RefreshStatus();
      } catch (err) {
        console.warn("upmix71 IR refresh failed:", err);
      }
    }

    function upmix71ScheduleHrirRefresh() {
      if (upmix71HrirTimer) clearTimeout(upmix71HrirTimer);
      upmix71HrirTimer = setTimeout(() => { upmix71RefreshHrirsLive(); }, 250);
    }

    // ------------------------------------------------------------------
    // Enable flow
    // ------------------------------------------------------------------
    async function setUpmix71Enabled(on) {
      if (on && typeof mushraState !== "undefined" && mushraState.active) {
        showToast("Virtual Surround is unavailable during MUSHRA audition (experimental).", "warn");
        return false;
      }
      state.upmix71.enabled = !!on;
      upmix71SyncEnableButtons();
      if (!on) {
        syncUpmix71Wiring();
        if (typeof recalculateAll === "function") recalculateAll();
        upmix71RefreshStatus();
        return true;
      }
      try {
        ensureAudioContextInitialized();
        upmix71SetStatus("Loading HRTF directions…");
        const stage = await ensureUpmix71Stage();
        if (!stage) throw new Error("stage build failed");
        if (typeof recalculateAll === "function") recalculateAll();
        syncUpmix71Wiring();
        upmix71RefreshStatus();
        showToast(`Virtual Surround on (${upmix71StageBackend()}). BRIR wet path bypassed.`, "success");
        return true;
      } catch (err) {
        console.warn("upmix71 enable failed:", err);
        state.upmix71.enabled = false;
        try { syncUpmix71Wiring(); } catch (_) {}
        upmix71SyncEnableButtons();
        upmix71RefreshStatus();
        showToast(`Virtual Surround unavailable: ${err.message || err}`, "error");
        return false;
      }
    }

    // ------------------------------------------------------------------
    // Panel UI
    // ------------------------------------------------------------------
    function upmix71SetStatus(text) {
      const el = document.getElementById("upmix71StatusLine");
      if (el && el.textContent !== text) el.textContent = text;
    }

    function upmix71RefreshStatus() {
      const cfg = state.upmix71;
      let src;
      if (cfg.source === "brir" && cfg.brirSetMeta) {
        const hasData = typeof getUpmix71BrirSet === "function" && !!getUpmix71BrirSet();
        const stale = hasData && typeof upmix71BrirKeyNow === "function" && upmix71BrirKeyNow() !== cfg.brirSetMeta.key;
        src = hasData
          ? `room BRIR ${cfg.brirSetMeta.spaceId} × ${cfg.brirSetMeta.listenerName}${stale ? " · settings changed — regenerate to update" : ""}`
          : "no room set loaded — generate below";
      } else if (upmix71TestHrirs) src = "test HRTFs (window.__upmix71)";
      else {
        const sofa = ashState.loadedListenerSofa;
        if (!sofa) src = "no listener loaded";
        else if (getUpmix71GridIfReady()) src = `${sofa.name || sofa.loadedListenerKey || "ASH listener"}`;
        else src = upmix71GridBuildPromise
          ? `${sofa.name || sofa.loadedListenerKey || "ASH listener"} · HRIR grid preparing in background…`
          : `${sofa.name || sofa.loadedListenerKey || "ASH listener"} · HRIR grid not prepared yet`;
      }
      const backend = cfg.enabled ? ` · ${upmix71StageBackend() || "…"}` : "";
      upmix71SetStatus(`HRTF: ${src}${backend}${cfg.enabled ? " · BRIR bypassed" : ""}`);
      if (typeof updateSumSurroundInfo === "function") updateSumSurroundInfo();
    }

    function upmix71SyncEnableButtons() {
      const on = !!state.upmix71.enabled;
      const label = `Virtual Surround: ${on ? "ON" : "OFF"}`;
      const main = document.getElementById("upmix71EnableBtn");
      if (main) {
        main.textContent = label;
        main.className = `lg-btn w-full px-3 py-2 text-xs font-semibold ${on ? "lg-btn-emerald" : "text-slate-200"}`;
      }
      const live = document.getElementById("upmix71LiveToggleBtn");
      if (live) {
        live.textContent = label;
        live.classList.toggle("lg-btn-emerald", on);
        live.classList.toggle("text-slate-300", !on);
      }
    }

    function upmix71BuildChannelRows() {
      const tbodyL = document.getElementById("upmix71ChannelRowsL");
      const tbodyR = document.getElementById("upmix71ChannelRowsR");
      if (!tbodyL && !tbodyR) return;
      const azOpts = [];
      for (let a = -180; a < 180; a += 5) azOpts.push(a);
      const elOpts = [];
      for (let e = -60; e <= 60; e += 5) elOpts.push(e);
      const rowHtml = (id) => `
        <tr class="border-b border-white/5" data-upmix71-row="${id}">
          <td class="py-1 pr-2 font-mono text-slate-100">${id === "FL" ? "L" : id === "FR" ? "R" : id}</td>
          <td class="py-1 pr-2"><button type="button" class="upmix71MuteBtn lg-btn px-2 py-0.5 text-[10px] font-mono" data-spk="${id}" aria-pressed="false" title="Mute ${id}">M</button></td>
          <td class="py-1 pr-2"><input id="upmix71Gain_${id}" type="number" step="0.5" min="-24" max="12" class="lg-input w-full min-w-0 px-1.5 py-1 text-right font-mono text-[11px]" /></td>
          <td class="py-1 pr-2"><select id="upmix71El_${id}" class="lg-input w-full min-w-0 px-1.5 py-1 font-mono text-[11px]">${elOpts.map((v) => `<option value="${v}">${v > 0 ? "+" : ""}${v}</option>`).join("")}</select></td>
          <td class="py-1"><select id="upmix71Az_${id}" class="lg-input w-full min-w-0 px-1.5 py-1 font-mono text-[11px]">${azOpts.map((v) => `<option value="${v}">${v > 0 ? "+" : ""}${v}</option>`).join("")}</select></td>
        </tr>`;
      // Symmetric split: left/center speakers left of the diagram, right beside it.
      if (tbodyL) tbodyL.innerHTML = ["FL", "C", "LFE", "SL", "RL"].map(rowHtml).join("");
      if (tbodyR) tbodyR.innerHTML = ["FR", "SR", "RR"].map(rowHtml).join("");
    }

    function upmix71BuildDiagram() {
      const host = document.getElementById("upmix71Diagram");
      if (!host) return;
      const cfg = state.upmix71;
      const cx = 110, cy = 110, r = 80;
      let svg = `<svg width="340" height="340" viewBox="0 0 220 220" style="width:100%;max-width:340px;height:auto">`;
      svg += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="#475569" stroke-width="1.5"/>`;
      svg += `<ellipse cx="${cx}" cy="${cy}" rx="13" ry="17" fill="#94a3b8"/>`;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        const az = (Number(ch.azimuthDeg) || 0) * Math.PI / 180;
        const rr = id === "LFE" ? r - 30 : r;
        const x = cx + rr * Math.sin(az), y = cy - rr * Math.cos(az);
        const label = id === "FL" ? "L" : id === "FR" ? "R" : id;
        const muted = ch.muted || (cfg.layout === "5.1" && (id === "RL" || id === "RR"));
        svg += `<g opacity="${muted ? 0.35 : 1}"><rect x="${(x - 14).toFixed(1)}" y="${(y - 10).toFixed(1)}" width="28" height="20" rx="4" fill="#1e293b" stroke="#64748b"/><text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="middle" font-size="10" fill="#e2e8f0" font-family="monospace">${label}</text></g>`;
      }
      svg += `</svg>`;
      host.innerHTML = svg;
    }

    function upmix71RefreshPeaksAndMs() {
      const cfg = state.upmix71;
      const setText = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      const fmt = (db) => `${db >= 0 ? "+" : ""}${db.toFixed(1)}`;
      // Displayed peaks include the current preamp (upstream semantics).
      const preampNow = cfg.autoPreamp ? computeUpmix71AutoPreampDb() : (Number(cfg.preampDb) || 0);
      setText("upmix71Peak20", fmt(computeUpmix71PeakDb("2.0") + preampNow));
      setText("upmix71Peak51", fmt(computeUpmix71PeakDb("5.1") + preampNow));
      setText("upmix71Peak71", fmt(computeUpmix71PeakDb("7.1") + preampNow));
      const rate = audioEngine.ctx?.sampleRate || state.sampleRate || 48000;
      setText("upmix71SideDelayMs", `${(cfg.sideDelaySamples * 1000 / rate).toFixed(2)} ms`);
      setText("upmix71RearDelayMs", `${(cfg.rearDelaySamples * 1000 / rate).toFixed(2)} ms`);
      if (cfg.autoPreamp) {
        const autoDb = computeUpmix71AutoPreampDb();
        const inp = document.getElementById("upmix71PreampInput");
        if (inp && document.activeElement !== inp) inp.value = autoDb.toFixed(1);
      }
    }

    function syncUpmix71PanelFromState() {
      const cfg = state.upmix71;
      const setVal = (id, v) => { const el = document.getElementById(id); if (el && el.value !== String(v)) el.value = String(v); };
      setVal("upmix71LayoutSelect", cfg.layout);
      setVal("upmix71SourceSelect", cfg.source === "brir" ? "brir" : "hrir");
      const metaEl = document.getElementById("upmix71BrirMeta");
      if (metaEl) {
        const m = cfg.brirSetMeta;
        const hasData = typeof getUpmix71BrirSet === "function" && !!getUpmix71BrirSet();
        metaEl.textContent = m && hasData
          ? `Room set: ${m.spaceId} × ${m.listenerName} · ${m.taps} taps @${(m.fs / 1000).toFixed(1)} kHz`
          : m ? "Saved room set not loaded — regenerate below."
          : "No room set generated yet.";
      }
      setVal("upmix71MethodSelect", cfg.method);
      setVal("upmix71SideDelayInput", cfg.sideDelaySamples);
      setVal("upmix71RearDelayInput", cfg.rearDelaySamples);
      if (!cfg.autoPreamp) setVal("upmix71PreampInput", cfg.preampDb);
      const autoChk = document.getElementById("upmix71AutoPreampCheck");
      if (autoChk) autoChk.checked = !!cfg.autoPreamp;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        setVal(`upmix71Gain_${id}`, ch.gainDb);
        setVal(`upmix71Az_${id}`, ch.azimuthDeg);
        setVal(`upmix71El_${id}`, ch.elevationDeg);
        const btn = document.querySelector(`.upmix71MuteBtn[data-spk="${id}"]`);
        if (btn) {
          btn.setAttribute("aria-pressed", ch.muted ? "true" : "false");
          btn.classList.toggle("lg-btn-rose", !!ch.muted);
        }
      }
      upmix71SyncEnableButtons();
      upmix71RefreshPeaksAndMs();
      upmix71BuildDiagram();
      upmix71RefreshStatus();
    }

    function upmix71ReadPanelToState() {
      const cfg = state.upmix71;
      const val = (id) => document.getElementById(id)?.value;
      let layoutChanged = false;
      if (val("upmix71LayoutSelect") && val("upmix71LayoutSelect") !== cfg.layout) { cfg.layout = val("upmix71LayoutSelect"); layoutChanged = true; }
      if (val("upmix71MethodSelect")) cfg.method = val("upmix71MethodSelect");
      cfg.sideDelaySamples = Math.round(upmix71ClampNum(parseInt(val("upmix71SideDelayInput"), 10), 0, 512, 50));
      cfg.rearDelaySamples = Math.round(upmix71ClampNum(parseInt(val("upmix71RearDelayInput"), 10), 0, 512, 100));
      const autoChk = document.getElementById("upmix71AutoPreampCheck");
      cfg.autoPreamp = !!autoChk?.checked;
      if (!cfg.autoPreamp) cfg.preampDb = upmix71ClampNum(parseFloat(val("upmix71PreampInput")), -24, 12, -5.8);
      let dirsChanged = false;
      for (const id of UPMIX71_SPEAKERS) {
        const ch = cfg.channels[id];
        ch.gainDb = upmix71ClampNum(parseFloat(val(`upmix71Gain_${id}`)), -24, 12, 0);
        const az = parseInt(val(`upmix71Az_${id}`), 10);
        const el = parseInt(val(`upmix71El_${id}`), 10);
        if (isFinite(az) && az !== ch.azimuthDeg) { ch.azimuthDeg = az; dirsChanged = true; }
        if (isFinite(el) && el !== ch.elevationDeg) { ch.elevationDeg = el; dirsChanged = true; }
      }
      return { layoutChanged, dirsChanged };
    }

    function upmix71InitPanel() {
      const panel = document.getElementById("upmix71Panel");
      if (!panel) return;
      // Own full-width card in the analyze grid, right after the Advanced
      // Settings host (fills the horizontal row below graph+aside).
      const advHost = document.getElementById("ashAdvancedHost");
      const aside = document.getElementById("analyzeAside");
      if (advHost) advHost.after(panel);
      else if (aside && panel.parentElement !== aside) aside.appendChild(panel);
      upmix71BuildChannelRows();
      const onPanelEdit = () => {
        const { dirsChanged } = upmix71ReadPanelToState();
        upmix71ApplyParamsLive();
        upmix71RefreshPeaksAndMs();
        upmix71BuildDiagram();
        if (dirsChanged) {
          // BRIR sets bake directions at generation; HRIR mode refreshes live.
          if (state.upmix71.source === "brir") upmix71RefreshStatus();
          else upmix71ScheduleHrirRefresh();
        }
      };
      panel.addEventListener("input", onPanelEdit);
      panel.addEventListener("change", onPanelEdit);
      panel.addEventListener("click", (e) => {
        const btn = e.target.closest?.(".upmix71MuteBtn");
        if (!btn) return;
        const ch = state.upmix71.channels[btn.dataset.spk];
        if (!ch) return;
        ch.muted = !ch.muted;
        btn.setAttribute("aria-pressed", ch.muted ? "true" : "false");
        btn.classList.toggle("lg-btn-rose", ch.muted);
        upmix71ApplyParamsLive();
        upmix71RefreshPeaksAndMs();
        upmix71BuildDiagram();
      });
      document.getElementById("upmix71EnableBtn")?.addEventListener("click", () => { setUpmix71Enabled(!state.upmix71.enabled); });
      document.getElementById("upmix71LiveToggleBtn")?.addEventListener("click", () => { setUpmix71Enabled(!state.upmix71.enabled); });
      document.getElementById("upmix71SourceSelect")?.addEventListener("change", async (e) => {
        state.upmix71.source = e.target.value === "brir" ? "brir" : "hrir";
        upmix71IrCache = null;
        if (state.upmix71.source === "brir" && typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()) {
          const ok = typeof restoreUpmix71BrirSet === "function" ? await restoreUpmix71BrirSet() : false;
          if (!ok) showToast("No room BRIR set available — generate one below or switch back to HRIR.", "warn");
        }
        if (state.upmix71.enabled) {
          const built = await ensureUpmix71Stage().catch(() => null);
          if (!built) {
            state.upmix71.enabled = false;
            showToast("Surround data not prepared for this source yet — see status line.", "warn");
          }
          syncUpmix71Wiring();
          upmix71SyncEnableButtons();
        }
        syncUpmix71PanelFromState();
      });
      document.getElementById("upmix71GenerateBtn")?.addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        const genWrap = document.getElementById("upmix71GenProgressWrap");
        const genBar = document.getElementById("upmix71GenProgressBar");
        const genPct = document.getElementById("upmix71GenProgressPct");
        const genLabel = document.getElementById("upmix71GenProgressLabel");
        genWrap?.classList.remove("hidden");
        let lastStatus = "Generating room BRIR set…";
        const genPoll = setInterval(() => {
          // Single-pass synthesis: synth stages map to 0-92%, capture tail 8%.
          const synthBar = document.getElementById("ashSynthProgressBar");
          const frac = synthBar ? Math.max(0, Math.min(1, (parseFloat(synthBar.style.width) || 0) / 100)) : 0;
          const overall = Math.round(frac * 92);
          if (genBar) genBar.style.width = `${overall}%`;
          if (genPct) genPct.textContent = `${overall}%`;
          if (genLabel) genLabel.textContent = lastStatus;
        }, 150);
        try {
          if (typeof generateUpmix71BrirSet !== "function") throw new Error("synthesis module (js/29) not loaded");
          upmix71SetStatus("Generating room BRIR set…");
          await generateUpmix71BrirSet((t) => { lastStatus = t; upmix71SetStatus(t); });
          upmix71IrCache = null;
          syncUpmix71PanelFromState();
          if (state.upmix71.enabled) {
            await ensureUpmix71Stage().catch(() => null);
            if (typeof recalculateAll === "function") recalculateAll();
            syncUpmix71Wiring();
          }
          showToast("Virtual Surround room BRIR set ready.", "success");
        } catch (err) {
          console.warn("upmix71 BRIR generation failed:", err);
          showToast(`7.1 BRIR generation failed: ${err.message || err}`, "error");
          upmix71RefreshStatus();
        } finally {
          clearInterval(genPoll);
          genWrap?.classList.add("hidden");
          if (genBar) genBar.style.width = "0%";
          btn.disabled = false;
          syncUpmix71PanelFromState();
        }
      });
      document.getElementById("upmix71ResetBtn")?.addEventListener("click", async () => {
        const wasEnabled = state.upmix71.enabled;
        const prevSource = state.upmix71.source;
        const prevMeta = state.upmix71.brirSetMeta;
        state.upmix71 = {
          enabled: wasEnabled, source: prevSource, brirSetMeta: prevMeta, layout: "7.1", method: "B",
          sideDelaySamples: 0, rearDelaySamples: 10,
          autoPreamp: true, preampDb: -5.8,
          channels: JSON.parse(JSON.stringify(UPMIX71_DEFAULTS))
        };
        syncUpmix71PanelFromState();
        if (wasEnabled) {
          const built = await ensureUpmix71Stage().catch(() => null);
          if (!built) {
            state.upmix71.enabled = false;
            upmix71SyncEnableButtons();
            showToast("Surround data not prepared yet — see status line.", "warn");
          } else {
            upmix71ApplyParamsLive();
            upmix71ScheduleHrirRefresh();
          }
          if (typeof recalculateAll === "function") recalculateAll();
          syncUpmix71Wiring();
        }
        showToast("Virtual Surround reset to reference defaults.", "success");
      });
      // Listener changes in the ASH studio invalidate cached HRTF directions.
      for (const id of ["ashListenerSelect", "ashDatasetSelect", "ashListenerTypeSelect"]) {
        document.getElementById(id)?.addEventListener("change", () => {
          upmix71FloatCache = null;
          if (state.upmix71.enabled) upmix71ScheduleHrirRefresh();
          upmix71RefreshStatus();
        });
      }
      document.getElementById("ashUserSofaInput")?.addEventListener("change", () => {
        upmix71FloatCache = null;
        if (state.upmix71.enabled) upmix71ScheduleHrirRefresh();
      });
      syncUpmix71PanelFromState();
      // Status line follows ASH listener loads (no event exists for fetch
      // completion). Also retries the BRIR-set restore: at boot, js/29's
      // restore runs before js/20's async history restore sets brirSetMeta.
      setInterval(async () => {
        if (!document.getElementById("upmix71Panel")) return;
        upmix71RefreshStatus();
        const cfg = state.upmix71;
        // Background-prep the HRIR grid once a listener is loaded and the
        // ASH studio is idle — toggling never builds (see builder comment).
        if (!upmix71TestHrirs && !upmix71GridBuildPromise && ashState.loadedListenerSofa
          && !getUpmix71GridIfReady() && !upmix71StudioSynthRunning()) {
          buildUpmix71GridBackground().then((grid) => {
            if (grid && cfg.enabled && cfg.source === "hrir") upmix71ScheduleHrirRefresh();
            upmix71RefreshStatus();
          }).catch(() => {});
        }
        if (cfg.brirSetMeta && typeof getUpmix71BrirSet === "function" && !getUpmix71BrirSet()
          && typeof restoreUpmix71BrirSet === "function") {
          const ok = await restoreUpmix71BrirSet();
          if (ok) {
            upmix71IrCache = null;
            syncUpmix71PanelFromState();
            if (cfg.enabled && audioEngine.ctx) {
              await ensureUpmix71Stage().catch(() => null);
              syncUpmix71Wiring();
            }
          }
        }
      }, 2000);
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", upmix71InitPanel);
    } else {
      upmix71InitPanel();
    }

    // Test/debug hooks (window.__forceWebAudioEngine precedent).
    window.__upmix71 = {
      signedToAshAzimuth: upmix71SignedToAshAzimuth,
      peakDb: computeUpmix71PeakDb,
      computeMatrix: computeUpmix71Matrix,
      computeParams: computeUpmix71Params,
      buildMirrorStage: buildUpmix71MirrorStage,
      buildWasmStage: buildUpmix71WasmStage,
      buffersFromFloats: upmix71BuffersFromFloats,
      setTestHrirs(floats44100) {
        upmix71TestHrirs = floats44100 instanceof Float32Array ? floats44100 : Float32Array.from(floats44100);
        upmix71FloatCache = null;
        upmix71IrCache = null;
      },
      setTestBrirSet(floats, fs) {
        if (typeof setUpmix71BrirSetData === "function") setUpmix71BrirSetData(floats, fs || 48000);
        upmix71IrCache = null;
      },
      enable: setUpmix71Enabled,
      setPrepBlocked(v) { upmix71PrepBlocked = !!v; },
      aggregateInfo() {
        const agg = (() => { try { return computeUpmix71AggregateSpectra(); } catch (_) { return null; } })();
        return agg ? { available: true, normSq: agg.normSq, mode: state.brirSumMode } : { available: false };
      },
      stageInfo() {
        return upmix71Stage
          ? { backend: upmix71Stage.backend, wired: upmix71Wired, taps: upmix71Stage.taps || null, key: upmix71Stage.key || null }
          : null;
      }
    };
