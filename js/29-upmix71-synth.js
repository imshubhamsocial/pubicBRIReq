    /**
     * ============================================================================
     * 29. EXPERIMENTAL VIRTUAL-7.1 ROOM BRIR SET SYNTHESIS
     * ============================================================================
     * Generates the 16-path (8 virtual speakers x 2 ears) room BRIR set by
     * capturing speaker pairs from the existing upstream-1:1 synthesiser
     * (js/17 synthesizeAsh4chBrir) — the same combo pattern MUSHRA uses
     * (js/14 synthesizeAshComboBrir). No DSP is duplicated: DF calibration,
     * room/sector/SOFA handling, EQ chain, crop and export scaling are
     * literally the 4ch path's, and speaker-independent stages (DF grid,
     * max_amp, crop) make the four captures mutually coherent. Deviation:
     * panel speaker gains stay realtime (not baked like fde_gain_*).
     * ============================================================================ */
    let upmix71BrirSetData = null; // { floats: Float32Array(16*taps), fs, taps }

    function getUpmix71BrirSet() {
      return upmix71BrirSetData;
    }

    function setUpmix71BrirSetData(floats, fs) {
      const taps = Math.floor(floats.length / 16);
      upmix71BrirSetData = { floats: Float32Array.from(floats.subarray(0, 16 * taps)), fs: fs || 48000, taps };
      return upmix71BrirSetData;
    }

    // Stable listener identity from the selects (sofa loadedListenerKey
    // formats vary by fetch path and caused false STALE reports).
    function upmix71ListenerIdentity() {
      const lt = document.getElementById("ashListenerTypeSelect")?.value || "";
      if (lt === "user_sofa") {
        const s = ashState.loadedListenerSofa;
        return `user:${s?.name || ""}|${s?.nMeasurements || ""}|${s?.fs || ""}`;
      }
      const list = lt === "human" ? ashState.datasets.human : ashState.datasets.dummy;
      const ds = list?.find((d) => d.id === document.getElementById("ashDatasetSelect")?.value) || list?.[0];
      const idx = parseInt(document.getElementById("ashListenerSelect")?.value, 10);
      const l = ds?.listeners?.[idx];
      return `${lt}:${ds?.id || ""}:${l?.id || idx}`;
    }

    function upmix71BrirKeyNow() {
      const cfg = state.upmix71;
      const dirs = UPMIX71_SPEAKERS.map((id) => `${cfg.channels[id].azimuthDeg},${cfg.channels[id].elevationDeg}`).join(";");
      const parts = [
        document.getElementById("ashSpaceSelect")?.value || "",
        upmix71ListenerIdentity(),
        dirs,
        document.getElementById("ashDirectGainSlider")?.value || "",
        document.getElementById("ashRoomTargetSelect")?.value || "",
        document.getElementById("ashDriverEarSelect")?.value || "",
        document.getElementById("ashLoudnessSelect")?.value || "",
        document.getElementById("ashLfExtSelect")?.value || "",
        document.getElementById("ashLfXoverSlider")?.value || "",
        document.getElementById("ashDirCorrectionSelect")?.value || "",
        document.getElementById("ashSampleRateSelect")?.value || "",
        "res2", // capture always runs at spatial res High (forced during generation)
        "v4"
      ];
      return parts.join("|");
    }

    async function persistUpmix71BrirSet() {
      try {
        if (!upmix71BrirSetData || !state.upmix71.brirSetMeta) return;
        if (typeof persistIdbPut !== "function") return;
        const { floats, fs, taps } = upmix71BrirSetData;
        await persistIdbPut("kv", "upmix71BrirV4", {
          key: state.upmix71.brirSetMeta.key, fs, taps,
          data: floats.buffer.slice(0)
        });
      } catch (_) {}
    }

    let upmix71RestorePromise = null;
    function restoreUpmix71BrirSet() {
      // Guarded: boot restore races js/20 undo-history restore (which is what
      // populates brirSetMeta), so callers may retry; one flight at a time.
      if (upmix71RestorePromise) return upmix71RestorePromise;
      const flight = (async () => {
        try {
          const meta = state.upmix71.brirSetMeta;
          if (!meta?.key || typeof persistIdbGet !== "function") { console.warn("upmix71 restore: no meta/key", { meta: !!meta, fn: typeof persistIdbGet }); return false; }
          const rec = await persistIdbGet("kv", "upmix71BrirV4");
          if (!rec || rec.key !== meta.key || !rec.data) {
            console.warn("upmix71 restore: rec mismatch", { hasRec: !!rec, recKey: rec?.key, metaKey: meta.key, hasData: !!rec?.data });
            state.upmix71.brirSetMeta = null; // stale/mirrored-era set: force regenerate
            return false;
          }
          const floats = new Float32Array(rec.data);
          if (floats.length < 16) return false;
          setUpmix71BrirSetData(floats, rec.fs || meta.fs || 48000);
          return true;
        } catch (e) {
          console.warn("upmix71 restore threw:", e);
          return false;
        }
      })();
      // Clear AFTER assignment: an async-IIFE finally would run before the
      // assignment on synchronous early returns, stranding a resolved promise.
      upmix71RestorePromise = flight;
      flight.then(() => { if (upmix71RestorePromise === flight) upmix71RestorePromise = null; });
      return flight;
    }

    async function generateUpmix71BrirSet(onStatus = null) {
      const cfg = state.upmix71;
      // Single-pass capture (js/17 opts.captureDirs): grid/DF/EQ/crop/peak
      // run once; all 7 directions are captured from that shared pipeline.
      const dirOf = (id) => ({
        azimDeg: Math.round(upmix71SignedToAshAzimuth(cfg.channels[id].azimuthDeg) / 5) * 5 % 360,
        elevDeg: Math.max(-60, Math.min(60, Math.round((Number(cfg.channels[id].elevationDeg) || 0) / 5) * 5))
      });
      const captureDirs = ["FL", "FR", "C", "SL", "SR", "RL", "RR"].map(dirOf);
      const STATE_KEYS = ["sampleRate", "brirNumChannels", "brirLengthSamples", "brirRawChannels", "brirLoaded",
        "brirFileName", "brirExportScale", "brirMaxAmpEst", "brirAvgMagBLf", "brirCropSamples", "brirProvenance",
        "brirGridSpectra", "brirTelemetry", "brirNormLinear", "brirFftSize", "brirPreparedFromPreset", "brirTimeWindow"];
      const SELECT_IDS = ["advSpatialRes"];
      const savedState = {};
      for (const k of STATE_KEYS) savedState[k] = state[k];
      const savedAsh = { room: ashState.loadedRoomIr, listener: ashState.loadedListenerSofa };
      const savedCache = { key: audioEngine.brirBufferCacheKey, buf: audioEngine.brirBufferCache };
      const savedDom = {};
      for (const id of SELECT_IDS) savedDom[id] = document.getElementById(id)?.value;
      const pillRoom = document.getElementById("ashRoomStatusPill");
      const pillListener = document.getElementById("ashListenerStatusPill");
      const metaBox = document.getElementById("ashSofaMetaBox");
      const savedText = { room: pillRoom?.textContent, listener: pillListener?.textContent, meta: metaBox?.textContent };
      const origToast = window.showToast;
      const origPersist = window.persistGeneratedBrir;
      const origRes = savedDom.advSpatialRes;
      let pairOf = null;
      let genFs = 0;
      try { undoSuppressPoll = true; } catch (_) {}
      window.showToast = () => {};
      if (typeof origPersist === "function") window.persistGeneratedBrir = () => {};
      try {
        const resSel = document.getElementById("advSpatialRes");
        if (resSel) resSel.value = "2"; // High post grid covers all panel elevations
        if (typeof populateAshElevSelects === "function") populateAshElevSelects();
        if (onStatus) onStatus("Synthesizing 7-speaker BRIR set (full ASH pipeline)…");
        // Never overlap the background HRIR-grid build (js/28): both share
        // the worker pool, whose session reset would corrupt the other.
        try { if (typeof upmix71GridBuildPromise !== "undefined" && upmix71GridBuildPromise) await upmix71GridBuildPromise; } catch (_) {}
        const capture = await synthesizeAsh4chBrir({
          captureDirs,
          onProgress: (frac, label) => { if (onStatus) onStatus(label || "Synthesizing…"); }
        });
        if (!capture || !Array.isArray(capture.pairs) || capture.pairs.length !== 7) {
          throw new Error("ASH synthesis produced no surround capture (check listener/room fetch above).");
        }
        genFs = capture.fs;
        // Speaker order FL FR C LFE SL SR RL RR; LFE reuses the C pair.
        const P = capture.pairs;
        pairOf = [P[0], P[1], P[2], P[2], P[3], P[4], P[5], P[6]];
      } finally {
        for (const k of STATE_KEYS) state[k] = savedState[k];
        ashState.loadedRoomIr = savedAsh.room;
        ashState.loadedListenerSofa = savedAsh.listener;
        audioEngine.brirBufferCacheKey = savedCache.key;
        audioEngine.brirBufferCache = savedCache.buf;
        for (const id of SELECT_IDS) {
          const el = document.getElementById(id);
          if (el && savedDom[id] !== undefined) el.value = savedDom[id];
        }
        if (typeof populateAshElevSelects === "function") populateAshElevSelects();
        if (typeof syncSpeakerPresetFromIndependent === "function") syncSpeakerPresetFromIndependent();
        if (pillRoom && savedText.room !== undefined) pillRoom.textContent = savedText.room;
        if (pillListener && savedText.listener !== undefined) pillListener.textContent = savedText.listener;
        if (metaBox && savedText.meta !== undefined) metaBox.textContent = savedText.meta;
        window.showToast = origToast;
        if (typeof origPersist === "function") window.persistGeneratedBrir = origPersist;
        try { undoSuppressPoll = false; } catch (_) {}
      }
      if (!pairOf) throw new Error("Surround BRIR capture incomplete.");
      let taps = Infinity;
      for (const pair of pairOf) for (const ch of pair) taps = Math.min(taps, ch.length);
      if (!isFinite(taps) || taps < 16) throw new Error("Captured BRIR set too short.");
      const floats = new Float32Array(16 * taps);
      pairOf.forEach((pair, s) => {
        floats.set(pair[0].subarray(0, taps), (s * 2) * taps);
        floats.set(pair[1].subarray(0, taps), (s * 2 + 1) * taps);
      });
      setUpmix71BrirSetData(floats, genFs);
      const sofa = ashState.loadedListenerSofa;
      state.upmix71.brirSetMeta = {
        key: upmix71BrirKeyNow(), fs: genFs, taps,
        spaceId: document.getElementById("ashSpaceSelect")?.value || savedState.brirFileName || "",
        listenerName: sofa?.name || sofa?.loadedListenerKey || "",
        generatedAt: Date.now()
      };
      state.upmix71.source = "brir";
      await persistUpmix71BrirSet();
      return upmix71BrirSetData;
    }

    // Boot restore (js/28 panel sync happens on its own init; re-sync after).
    restoreUpmix71BrirSet().then((ok) => {
      if (ok && typeof syncUpmix71PanelFromState === "function") syncUpmix71PanelFromState();
    }).catch(() => {});
