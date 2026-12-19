    /**
     * ============================================================================
     * 24. LIVE INPUT ROUTING + OUTPUT DEVICE SELECTION + CONTEXT LATENCY PREFS
     * ============================================================================
     * Routes a physical/virtual audio input device (e.g. BlackHole 2ch on
     * macOS, fed by other apps' output) through the existing EffeTune DSP
     * chain in realtime, and lets the user pick the playback output device
     * via AudioContext.setSinkId (Chromium). The stream source docks onto
     * the persistent input bus in parallel with the file <audio> element
     * (see js/12), so switching sources never rebuilds the DSP branch.
     * Requires a secure context (HTTPS or localhost): getUserMedia,
     * setSinkId and Web MIDI are unavailable on file://.
     */
    const LIVE_PREFS_KEY = "pubic.live.v1";
    const liveRoutingState = {
      stream: null,
      sourceNode: null,
      gainNode: null,
      analyser: null,
      analyserBuf: null,
      meterRafId: null,
      active: false,
      busy: false,
      inputLabel: "",
      devicesKnown: false
    };
    let livePrefsCache = null;

    function loadLivePrefs() {
      if (livePrefsCache) return livePrefsCache;
      try {
        const raw = localStorage.getItem(LIVE_PREFS_KEY);
        livePrefsCache = raw ? JSON.parse(raw) : {};
      } catch (_) { livePrefsCache = {}; }
      return livePrefsCache;
    }

    function saveLivePrefs(patch) {
      const prefs = Object.assign({}, loadLivePrefs(), patch || {});
      livePrefsCache = prefs;
      try { localStorage.setItem(LIVE_PREFS_KEY, JSON.stringify(prefs)); } catch (_) {}
      return prefs;
    }

    function isLiveInputActive() {
      return !!liveRoutingState.active;
    }

    function liveEl(id) { return document.getElementById(id); }

    function setLiveRoutingStatus(text, live) {
      const dot = liveEl("liveRoutingStatusDot");
      const txt = liveEl("liveRoutingStatusText");
      if (txt) txt.textContent = text;
      if (dot) {
        dot.className = "w-2.5 h-2.5 rounded-full shrink-0 " + (live
          ? "bg-rose-400 shadow-[0_0_8px_rgba(251,113,133,0.9)]"
          : "bg-slate-500");
      }
      const btn = liveEl("liveInputToggleBtn");
      if (btn) btn.textContent = liveRoutingState.busy ? "Working…" : (live ? "Stop live input" : "Start live input");
    }

    async function refreshLiveDeviceLists() {
      const inputSel = liveEl("liveInputSelect");
      const outputSel = liveEl("liveOutputSelect");
      if (!inputSel || !navigator.mediaDevices?.enumerateDevices) return;
      let devices = [];
      try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (_) { return; }
      liveRoutingState.devicesKnown = devices.length > 0;

      const fill = (sel, kind, fallbackLabel) => {
        const prev = sel.value;
        const prevLabel = sel.selectedOptions?.[0]?.dataset?.deviceLabel || "";
        const list = devices.filter((d) => d.kind === kind);
        sel.innerHTML = "";
        list.forEach((d, i) => {
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.dataset.deviceLabel = d.label || "";
          opt.textContent = d.label || `${fallbackLabel} ${i + 1}`;
          sel.appendChild(opt);
        });
        const wanted = prev && list.some((d) => d.deviceId === prev) ? prev
          : (prevLabel && list.find((d) => d.label === prevLabel)?.deviceId)
          || list.find((d) => /blackhole/i.test(d.label || ""))?.deviceId
          || list[0]?.deviceId || "";
        if (wanted) sel.value = wanted;
        sel.disabled = list.length === 0;
        return list;
      };

      fill(inputSel, "audioinput", "Audio input");

      const sinkSupported = typeof AudioContext !== "undefined" && "setSinkId" in AudioContext.prototype;
      if (outputSel) {
        outputSel.innerHTML = "";
        const def = document.createElement("option");
        def.value = "";
        def.dataset.deviceLabel = "";
        def.textContent = "System default output";
        outputSel.appendChild(def);
        const outs = devices.filter((d) => d.kind === "audiooutput");
        outs.forEach((d, i) => {
          if (d.deviceId === "default") return;
          const opt = document.createElement("option");
          opt.value = d.deviceId;
          opt.dataset.deviceLabel = d.label || "";
          opt.textContent = d.label || `Audio output ${i + 1}`;
          outputSel.appendChild(opt);
        });
        outputSel.disabled = !sinkSupported;
        const savedLabel = loadLivePrefs().outputLabel || "";
        const match = savedLabel && outs.find((d) => d.label === savedLabel);
        if (match && match.deviceId !== "default") outputSel.value = match.deviceId;
        const note = liveEl("liveOutputNote");
        if (note) note.textContent = sinkSupported
          ? "Output device (Chromium)"
          : "Output selection needs Chromium — using system default";
      }
    }

    function updateLiveLatencyReadout() {
      const readout = liveEl("liveLatencyReadout");
      const note = liveEl("liveCtxReloadNote");
      const ctx = audioEngine.ctx;
      if (readout) {
        if (!ctx) {
          readout.textContent = "Context not created yet";
        } else {
          const baseMs = ((ctx.baseLatency || 0) * 1000).toFixed(1);
          const outMs = ctx.outputLatency != null ? (ctx.outputLatency * 1000).toFixed(1) : "n/a";
          const total = ctx.outputLatency != null ? (((ctx.baseLatency || 0) + ctx.outputLatency) * 1000).toFixed(1) : "n/a";
          readout.textContent = `ctx ${ctx.sampleRate} Hz · base ${baseMs} ms · out ${outMs} ms · ≈${total} ms`;
        }
      }
      if (note) {
        const srSel = liveEl("liveCtxSampleRateSelect");
        const lhSel = liveEl("liveLatencyHintSelect");
        const applied = audioEngine.ctxPrefsApplied;
        const mismatch = ctx && applied && srSel && lhSel && (
          parseInt(srSel.value, 10) !== applied.sampleRate ||
          lhSel.value !== applied.latencyHint);
        note.classList.toggle("hidden", !mismatch);
        if (mismatch) note.textContent = "Sample-rate/latency changes apply on reload (the audio context is created once).";
      }
    }

    async function applyLiveOutputSink() {
      const sel = liveEl("liveOutputSelect");
      const ctx = audioEngine.ctx;
      if (!sel || !ctx || !("setSinkId" in ctx)) return false;
      const deviceId = sel.value || "";
      const label = sel.selectedOptions?.[0]?.dataset?.deviceLabel || sel.selectedOptions?.[0]?.textContent || "";
      try {
        await ctx.setSinkId(deviceId);
        saveLivePrefs({ outputLabel: deviceId ? label : "" });
        updateLiveLatencyReadout();
        return true;
      } catch (err) {
        showToast(`Output device switch failed: ${err.message || err}`, "error");
        return false;
      }
    }

    async function startLiveInput() {
      if (liveRoutingState.busy || liveRoutingState.active) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        showToast("Live input needs getUserMedia (HTTPS or localhost, Chromium recommended).", "error");
        return;
      }
      if (typeof mushraState !== "undefined" && mushraState.active) {
        showToast("Live input is unavailable during a MUSHRA session — end or leave the MUSHRA tab first.", "error");
        return;
      }
      liveRoutingState.busy = true;
      setLiveRoutingStatus("Requesting device…", false);
      try {
        const ctx = ensureAudioContextInitialized();
        const prefs = readLiveCtxPrefs();
        const sel = liveEl("liveInputSelect");
        const deviceId = sel?.value || "";
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: deviceId ? { exact: deviceId } : undefined,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            sampleRate: { ideal: prefs.sampleRate }
          }
        });
        const track = stream.getAudioTracks()[0];
        liveRoutingState.inputLabel = track?.label || sel?.selectedOptions?.[0]?.textContent || "";
        saveLivePrefs({ inputLabel: liveRoutingState.inputLabel, inputDeviceId: deviceId });

        const sourceNode = ctx.createMediaStreamSource(stream);
        const gainNode = ctx.createGain();
        const gainDb = parseFloat(liveEl("liveInputGainSlider")?.value ?? "0") || 0;
        gainNode.gain.value = Math.pow(10.0, gainDb / 20.0);
        sourceNode.connect(gainNode);
        gainNode.connect(audioEngine.dspInputBus);
        gainNode.connect(audioEngine.dryBypassGain);

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        gainNode.connect(analyser);

        liveRoutingState.stream = stream;
        liveRoutingState.sourceNode = sourceNode;
        liveRoutingState.gainNode = gainNode;
        liveRoutingState.analyser = analyser;
        liveRoutingState.analyserBuf = new Float32Array(analyser.fftSize);
        liveRoutingState.active = true;

        if (track) {
          track.addEventListener("ended", () => {
            if (liveRoutingState.stream === stream) {
              stopLiveInput();
              showToast("Live input device ended.", "warn");
            }
          });
        }

        // File element is paused while live dominates (saves CPU; the
        // element source stays connected and silent).
        if (!audioEl.paused) audioEl.pause();

        // Feedback guard: a physical microphone routed to speakers can
        // howl — force the safety limiter on unless the (virtual) input
        // looks like BlackHole.
        if (!/blackhole/i.test(liveRoutingState.inputLabel) && !audioEngine.limiterEnabled) {
          liveEl("audioLimiterBtn")?.click();
          showToast("Live input is not BlackHole — safety limiter enabled (feedback protection).", "warn");
        }

        await refreshLiveDeviceLists();
        startLiveInputMeterLoop();
        updateLiveLatencyReadout();
        setLiveRoutingStatus(`Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
        showToast(`Live input: ${liveRoutingState.inputLabel || "audio input"} — route app audio to the matching virtual device output.`, "success");
      } catch (err) {
        const name = err?.name || "";
        const hint = name === "NotAllowedError"
          ? "Microphone permission denied — allow it in the browser site settings (see the mic prompt)."
          : name === "NotFoundError" || name === "OverconstrainedError"
            ? "Input device not found — refresh the device list and pick another input."
            : (err?.message || String(err));
        showToast(`Live input failed: ${hint}`, "error");
        setLiveRoutingStatus("Live input idle", false);
      } finally {
        liveRoutingState.busy = false;
        setLiveRoutingStatus(liveRoutingState.active
          ? `Live: ${liveRoutingState.inputLabel || "audio input"}`
          : "Live input idle", liveRoutingState.active);
      }
    }

    function startLiveInputMeterLoop() {
      if (liveRoutingState.meterRafId) return;
      const dbEl = liveEl("liveInputDb");
      const tick = (ts) => {
        liveRoutingState.meterRafId = requestAnimationFrame(tick);
        if (!liveRoutingState.active || !liveRoutingState.analyser) return;
        if (ts - (liveRoutingState.lastMeterTs || 0) < 33) return;
        liveRoutingState.lastMeterTs = ts;
        liveRoutingState.analyser.getFloatTimeDomainData(liveRoutingState.analyserBuf);
        let peak = 0;
        for (let i = 0; i < liveRoutingState.analyserBuf.length; i++) {
          const a = Math.abs(liveRoutingState.analyserBuf[i]);
          if (a > peak) peak = a;
        }
        if (dbEl) {
          const db = peak > 1e-6 ? 20.0 * Math.log10(peak) : -96;
          dbEl.textContent = `in ${db <= -90 ? "-∞" : db.toFixed(1) + " dBFS"}`;
        }
      };
      liveRoutingState.meterRafId = requestAnimationFrame(tick);
    }

    function stopLiveInput() {
      if (!liveRoutingState.active) return;
      const ctx = audioEngine.ctx;
      const gainNode = liveRoutingState.gainNode;
      const sourceNode = liveRoutingState.sourceNode;
      const stream = liveRoutingState.stream;
      liveRoutingState.active = false;
      liveRoutingState.stream = null;
      liveRoutingState.sourceNode = null;
      liveRoutingState.gainNode = null;
      liveRoutingState.analyser = null;
      const dbEl = liveEl("liveInputDb");
      if (dbEl) dbEl.textContent = "in -∞ dBFS";
      if (ctx && gainNode) {
        try { gainNode.gain.setTargetAtTime(0, ctx.currentTime, 0.015); } catch (_) {}
        setTimeout(() => {
          try { gainNode.disconnect(); } catch (_) {}
          try { sourceNode?.disconnect(); } catch (_) {}
        }, 80);
      }
      if (stream) stream.getTracks().forEach((t) => { try { t.stop(); } catch (_) {} });
      setLiveRoutingStatus("Live input idle", false);
    }

    function initLiveRoutingUi() {
      const toggleBtn = liveEl("liveInputToggleBtn");
      const refreshBtn = liveEl("liveInputRefreshBtn");
      const gainSlider = liveEl("liveInputGainSlider");
      const gainLabel = liveEl("liveInputGainLabel");
      const outputSel = liveEl("liveOutputSelect");
      const srSel = liveEl("liveCtxSampleRateSelect");
      const lhSel = liveEl("liveLatencyHintSelect");
      if (!toggleBtn) return;

      const prefs = loadLivePrefs();
      if (gainSlider && isFinite(prefs.inputGainDb)) {
        gainSlider.value = String(prefs.inputGainDb);
        if (gainLabel) gainLabel.textContent = `${Number(prefs.inputGainDb) >= 0 ? "+" : ""}${Number(prefs.inputGainDb).toFixed(1)} dB`;
      }

      toggleBtn.addEventListener("click", () => {
        if (liveRoutingState.active) stopLiveInput();
        else startLiveInput();
      });
      refreshBtn?.addEventListener("click", () => {
        refreshLiveDeviceLists().then(() => showToast("Audio device list refreshed.", "info"));
      });
      gainSlider?.addEventListener("input", (e) => {
        const db = parseFloat(e.target.value) || 0;
        if (gainLabel) gainLabel.textContent = `${db >= 0 ? "+" : ""}${db.toFixed(1)} dB`;
        saveLivePrefs({ inputGainDb: db });
        if (audioEngine.ctx && liveRoutingState.gainNode) {
          liveRoutingState.gainNode.gain.setTargetAtTime(Math.pow(10.0, db / 20.0), audioEngine.ctx.currentTime, 0.015);
        }
      });
      outputSel?.addEventListener("change", () => { applyLiveOutputSink(); });
      const onCtxPrefChange = () => {
        if (typeof saveSettingsNow === "function") saveSettingsNow();
        updateLiveLatencyReadout();
      };
      srSel?.addEventListener("change", onCtxPrefChange);
      lhSel?.addEventListener("change", onCtxPrefChange);

      if (navigator.mediaDevices?.addEventListener) {
        navigator.mediaDevices.addEventListener("devicechange", () => { refreshLiveDeviceLists(); });
      }
      if (audioEngine.ctx && "sinkchange" in audioEngine.ctx) {
        audioEngine.ctx.addEventListener("sinkchange", () => { updateLiveLatencyReadout(); });
      }
      // Restore the saved output sink once the (single) context exists.
      const restoreSink = setInterval(() => {
        if (!audioEngine.ctx) return;
        clearInterval(restoreSink);
        if (audioEngine.ctx && !("sinkchange" in audioEngine.ctx)) {
          // sinkchange unsupported here; still try the saved label.
        }
        if (audioEngine.ctx && "setSinkId" in audioEngine.ctx && loadLivePrefs().outputLabel) {
          if (outputSel && outputSel.value) applyLiveOutputSink();
        }
        updateLiveLatencyReadout();
      }, 400);

      refreshLiveDeviceLists();
      updateLiveLatencyReadout();
      setLiveRoutingStatus("Live input idle", false);
    }

    initLiveRoutingUi();
