    /**
     * ============================================================================
     * 20. UNDO / REDO (Ctrl/Cmd+Z) — snapshot-based history over the analyzer
     * state slices (IEM, EffeTune preset incl. PEQ/pipeline utilities, BRIR,
     * APO overlay, and display/target settings). A 300 ms poll diffs the
     * current slices against the last captured snapshot; every distinct
     * change pushes the previous snapshot onto the undo stack, so EQ edits,
     * graph drags, file loads, synthesis and clears are all undoable without
     * instrumenting every mutation site. BRIR sample arrays are immutable
     * after load/synthesis (analysis/playback copy before transforming),
     * so snapshots reference them instead of cloning megabytes per entry.
     * Native text undo keeps priority inside text/number inputs.
     * ============================================================================
     */
    const UNDO_JSON_KEYS = [
      "iemPointsL", "iemPointsR", "iemLoaded", "iemLabel",
      "speakerTargetId", "anchorMode", "offsetTrimDb",
      "preset", "presetFileName", "apoOverlay",
      "smoothOctaves", "smoothDomain",
      "brirTimeWindow", "brirNorm1k", "brirNormLinear", "brirSumMode", "channelOrder",
      "visibleCurves"
    ];
    const UNDO_BRIR_SCALAR_KEYS = [
      "brirLoaded", "brirFileName", "brirNumChannels", "brirLengthSamples",
      "brirFftSize", "brirPreparedFromPreset", "sampleRate",
      "brirExportScale", "brirMaxAmpEst", "brirAvgMagBLf", "brirCropSamples", "brirProvenance"
    ];
    const UNDO_STACK_MAX = 60;
    const UNDO_COALESCE_MS = 1200;

    const undoStack = [];
    const redoStack = [];
    let undoLastSnap = null;
    let undoLastPushAt = 0;
    let undoApplying = false;

    function undoCloneValue(v) {
      if (v === null || v === undefined) return v;
      if (typeof structuredClone === "function") {
        try { return structuredClone(v); } catch (_) {}
      }
      return JSON.parse(JSON.stringify(v));
    }

    function snapshotUndoState() {
      const j = {};
      for (const k of UNDO_JSON_KEYS) j[k] = undoCloneValue(state[k]);
      const b = {};
      for (const k of UNDO_BRIR_SCALAR_KEYS) b[k] = undoCloneValue(state[k]);
      return { j, b, chRef: state.brirRawChannels || null };
    }

    function undoSnapshotHash(snap) {
      return JSON.stringify(snap.j) + "|" + JSON.stringify(snap.b);
    }

    function undoSnapshotsEqual(a, b) {
      return a.chRef === b.chRef && undoSnapshotHash(a) === undoSnapshotHash(b);
    }

    function undoDiffLabel(prev, cur) {
      if (prev.chRef !== cur.chRef || prev.b.brirFileName !== cur.b.brirFileName || prev.b.brirLoaded !== cur.b.brirLoaded) {
        return cur.b.brirLoaded ? "BRIR load / synthesis" : "BRIR unload";
      }
      const pj = prev.j, cj = cur.j;
      if (pj.presetFileName !== cj.presetFileName) return "preset load";
      if (JSON.stringify(pj.preset) !== JSON.stringify(cj.preset)) return "EQ / pipeline change";
      if (pj.iemLoaded !== cj.iemLoaded || pj.iemLabel !== cj.iemLabel) return "IEM load";
      if (JSON.stringify(pj.apoOverlay) !== JSON.stringify(cj.apoOverlay)) return "APO overlay change";
      if (JSON.stringify(pj.iemPointsL) !== JSON.stringify(cj.iemPointsL) || JSON.stringify(pj.iemPointsR) !== JSON.stringify(cj.iemPointsR)) return "IEM change";
      return "settings change";
    }

    function syncUndoButtons() {
      const undoBtn = document.getElementById("undoBtn");
      const redoBtn = document.getElementById("redoBtn");
      const topU = undoStack[undoStack.length - 1];
      const topR = redoStack[redoStack.length - 1];
      if (undoBtn) {
        undoBtn.disabled = !topU;
        undoBtn.classList.toggle("opacity-40", !topU);
        undoBtn.classList.toggle("pointer-events-none", !topU);
        undoBtn.title = topU ? `Undo: ${topU.label} (Ctrl/Cmd+Z)` : "Undo (Ctrl/Cmd+Z) — nothing to undo";
      }
      if (redoBtn) {
        redoBtn.disabled = !topR;
        redoBtn.classList.toggle("opacity-40", !topR);
        redoBtn.classList.toggle("pointer-events-none", !topR);
        redoBtn.title = topR ? `Redo: ${topR.label} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z) — nothing to redo";
      }
    }

    function pollUndoState() {
      if (undoApplying || !undoLastSnap) return;
      let cur;
      try { cur = snapshotUndoState(); } catch (_) { return; }
      if (undoSnapshotsEqual(undoLastSnap, cur)) return;
      const label = undoDiffLabel(undoLastSnap, cur);
      const now = performance.now();
      const top = undoStack[undoStack.length - 1];
      // Coalesce bursts (typing, slider/graph drags) into one undo step.
      if (!(top && top.label === label && now - undoLastPushAt < UNDO_COALESCE_MS)) {
        undoStack.push({ snap: undoLastSnap, label });
        if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
        redoStack.length = 0;
        undoLastPushAt = now;
      }
      undoLastSnap = cur;
      syncUndoButtons();
    }

    function setValueIfExists(id, value) {
      const el = document.getElementById(id);
      if (el && value !== undefined && value !== null) el.value = String(value);
    }

    function applyUndoSnapshot(snap) {
      undoApplying = true;
      try {
        for (const k of UNDO_JSON_KEYS) {
          if (k in snap.j) state[k] = undoCloneValue(snap.j[k]);
        }
        for (const k of UNDO_BRIR_SCALAR_KEYS) {
          if (k in snap.b) state[k] = undoCloneValue(snap.b[k]);
        }
        state.brirRawChannels = snap.chRef;
        if (typeof audioEngine !== "undefined" && audioEngine) audioEngine.brirBufferCacheKey = "";

        // Resync DOM controls that mirror the restored state.
        setValueIfExists("speakerTargetSelect", state.speakerTargetId);
        const targetLbl = getActiveSpeakerTargetLabel();
        const hdrLbl = document.getElementById("headerTargetBadge");
        if (hdrLbl) hdrLbl.textContent = targetLbl;
        const legLbl = document.getElementById("speakerTargetLegendLabel");
        if (legLbl) legLbl.textContent = targetLbl;
        const boundsBtn = document.getElementById("targetBoundsBtn");
        if (boundsBtn) boundsBtn.setAttribute("aria-pressed", state.visibleCurves?.targetBounds === false ? "false" : "true");
        document.querySelectorAll(".legend-toggle").forEach((btn) => {
          const key = btn.dataset.curve;
          if (key && state.visibleCurves) btn.classList.toggle("opacity-45", !state.visibleCurves[key]);
        });
        setValueIfExists("brirSumMode", state.brirSumMode);
        setValueIfExists("channelMapSelect", state.channelOrder);
        setValueIfExists("brirTimeWindow", state.brirTimeWindow);
        setValueIfExists("smoothDomainMode", state.smoothDomain);
        const norm1kEl = document.getElementById("brirNorm1kToggle");
        if (norm1kEl) norm1kEl.checked = Boolean(state.brirNorm1k);
        const trimEl = document.getElementById("offsetTrimSlider");
        if (trimEl) trimEl.value = String(state.offsetTrimDb ?? 0);
        const trimVal = document.getElementById("offsetTrimVal");
        if (trimVal) trimVal.textContent = `${(state.offsetTrimDb ?? 0) >= 0 ? "+" : ""}${(state.offsetTrimDb ?? 0).toFixed(1)} dB`;
        if (typeof setAnchorMode === "function") setAnchorMode(state.anchorMode);
        if (typeof setSmoothingOctaves === "function") setSmoothingOctaves(state.smoothOctaves);

        syncSlotCardVisuals();
        renderUtilityPipelineList();
        renderPeqWorkbench();
        analyzeBrirSpectraAndTelemetry();
        recalculateAll();
      } finally {
        undoApplying = false;
      }
      undoLastSnap = snapshotUndoState();
      syncUndoButtons();
    }

    function performUndo() {
      const entry = undoStack.pop();
      if (!entry) {
        showToast("Nothing to undo.", "info");
        return;
      }
      redoStack.push({ snap: snapshotUndoState(), label: entry.label });
      if (redoStack.length > UNDO_STACK_MAX) redoStack.shift();
      applyUndoSnapshot(entry.snap);
      showToast(`Undid: ${entry.label}`, "info");
    }

    function performRedo() {
      const entry = redoStack.pop();
      if (!entry) {
        showToast("Nothing to redo.", "info");
        return;
      }
      undoStack.push({ snap: snapshotUndoState(), label: entry.label });
      if (undoStack.length > UNDO_STACK_MAX) undoStack.shift();
      applyUndoSnapshot(entry.snap);
      showToast(`Redid: ${entry.label}`, "info");
    }

    function undoIsEditableTarget(t) {
      if (!t || t === document.body) return false;
      if (t.isContentEditable) return true;
      const tag = t.tagName;
      if (tag === "TEXTAREA") return true;
      if (tag === "INPUT") {
        const type = String(t.type || "text").toLowerCase();
        return ["text", "number", "search", "email", "url", "password", "tel", "date", "time", "month", "week", "datetime-local"].includes(type);
      }
      return false;
    }

    document.getElementById("undoBtn")?.addEventListener("click", performUndo);
    document.getElementById("redoBtn")?.addEventListener("click", performRedo);

    document.addEventListener("keydown", (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = String(e.key || "").toLowerCase();
      if (key !== "z" && key !== "y") return;
      if (undoIsEditableTarget(e.target)) return; // native text undo wins in inputs
      const mushraBtn = document.getElementById("uiTabBtn-mushra");
      if (mushraBtn && mushraBtn.getAttribute("aria-selected") === "true") return;
      if (key === "y" || (key === "z" && e.shiftKey)) {
        e.preventDefault();
        performRedo();
      } else {
        e.preventDefault();
        performUndo();
      }
    });

    undoLastSnap = snapshotUndoState();
    syncUndoButtons();
    setInterval(pollUndoState, 300);
