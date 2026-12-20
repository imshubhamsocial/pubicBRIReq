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
     * setSinkId is unavailable on file://.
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
      wantActive: false,
      restartTimer: null,
      restartAttempt: 0,
      activeDeviceId: "",
      sinkListenerAttached: false,
      ctxWatchdogAttached: false,
      sinkNeedsRebind: false,
      sinkRebindInFlight: false,
      wedgeStage: 0,
      wedgeStuckCount: 0,
      wedgeSilentCount: 0,
      wedgeLastTime: null,
      wedgeLastRecoveryTs: 0,
      wedgeRecoveryInFlight: false,
      lastDevicechangeRecoveryTs: 0,
      lastInputActiveTs: 0,
      gestureResumeArmed: false,
      inputLabel: "",
      devicesKnown: false,
      battery: null,
      wakeLock: null,
      autoSuspended: false,
      lastActivityTs: 0,
      meterFrames: 0,
      meterFpsMeasured: 0,
      lastFpsTs: 0,
      lastFpsFrames: 0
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
      if (btn) btn.textContent = liveRoutingState.busy ? "Working…" : ((live || liveRoutingState.wantActive) ? "Stop live input" : "Start live input");
    }

    // Device identity survives unplug/replug: deviceIds can change across
    // sessions, so match primarily on (label, groupId). Legacy flat fields
    // (inputDeviceId/inputLabel/outputLabel) are read as fallback and kept
    // updated alongside the identity objects.
    function getSavedInputIdentity() {
      const p = loadLivePrefs();
      if (p.inputDevice && (p.inputDevice.label || p.inputDevice.deviceId)) return p.inputDevice;
      if (p.inputDeviceId || p.inputLabel) return { deviceId: p.inputDeviceId || "", label: p.inputLabel || "", groupId: "" };
      return null;
    }

    function getSavedOutputIdentity() {
      const p = loadLivePrefs();
      if (p.outputDevice && (p.outputDevice.label || p.outputDevice.deviceId)) return p.outputDevice;
      if (p.outputLabel) return { deviceId: "", label: p.outputLabel, groupId: "" };
      return null;
    }

    function matchLiveDevice(devices, kind, saved) {
      if (!saved || !devices?.length) return null;
      const list = devices.filter((d) => d.kind === kind);
      return list.find((d) => saved.label && d.label === saved.label && saved.groupId && d.groupId === saved.groupId)
        || list.find((d) => saved.deviceId && d.deviceId === saved.deviceId)
        || list.find((d) => saved.label && d.label === saved.label)
        || null;
    }

    function persistSelectionIdentities() {
      const patch = {};
      const inSel = liveEl("liveInputSelect");
      const inOpt = inSel?.selectedOptions?.[0];
      const savedIn = getSavedInputIdentity();
      if (inSel?.value && inOpt) {
        const label = inOpt.dataset?.deviceLabel || "";
        if (label || !savedIn?.label) {
          patch.inputDevice = { deviceId: inSel.value, label, groupId: inOpt.dataset?.groupId || "" };
          patch.inputDeviceId = inSel.value;
          patch.inputLabel = label;
        }
      }
      const outSel = liveEl("liveOutputSelect");
      const outOpt = outSel?.selectedOptions?.[0];
      const savedOut = getSavedOutputIdentity();
      if (outSel?.value && outOpt) {
        const label = outOpt.dataset?.deviceLabel || "";
        if (label || !savedOut?.label) {
          patch.outputDevice = { deviceId: outSel.value, label, groupId: outOpt.dataset?.groupId || "" };
          patch.outputLabel = label;
        }
      }
      if (Object.keys(patch).length) saveLivePrefs(patch);
    }

    function waitingForLabel() {
      return liveRoutingState.inputLabel || getSavedInputIdentity()?.label || "input device";
    }

    // Backoff loop used while live intent is on but the device is absent
    // (unplugged) or gone: replug auto-restarts with no button press.
    function scheduleLiveRestart() {
      if (!liveRoutingState.wantActive || liveRoutingState.active || liveRoutingState.busy) return;
      if (liveRoutingState.restartTimer) return;
      liveRoutingState.restartAttempt = (liveRoutingState.restartAttempt || 0) + 1;
      const delay = Math.min(5000, 800 * Math.pow(1.6, liveRoutingState.restartAttempt - 1));
      liveRoutingState.restartTimer = setTimeout(() => {
        liveRoutingState.restartTimer = null;
        if (liveRoutingState.wantActive && !liveRoutingState.active && !liveRoutingState.busy) startLiveInput();
      }, Math.round(delay));
    }

    // Chrome suspends the AudioContext itself when the output/input device
    // vanishes; replug + setSinkId does not reliably resume it. While live
    // intent is on, watch statechange and resume (unless *we* suspended it
    // via the idle/hidden power option). If resume is gesture-gated by the
    // autoplay policy, fall back to a one-shot gesture resume.
    function armGestureResume() {
      if (liveRoutingState.gestureResumeArmed) return;
      liveRoutingState.gestureResumeArmed = true;
      const onGesture = () => {
        liveRoutingState.gestureResumeArmed = false;
        window.removeEventListener("pointerdown", onGesture);
        window.removeEventListener("keydown", onGesture);
        // A real user gesture is explicit intent: it supersedes any idle
        // auto-suspend, so clear the flag before resuming.
        liveRoutingState.autoSuspended = false;
        if (audioEngine.ctx?.state === "suspended") {
          audioEngine.ctx.resume().then(() => {
            if (liveRoutingState.sinkNeedsRebind) reassertOutputSink("gesture");
          }).catch(() => {});
        } else if (liveRoutingState.sinkNeedsRebind) {
          reassertOutputSink("gesture");
        }
      };
      window.addEventListener("pointerdown", onGesture);
      window.addEventListener("keydown", onGesture);
    }

    function resumeLiveContext() {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state !== "suspended" || liveRoutingState.autoSuspended) return;
      ctx.resume()
        .then(async () => {
          if (audioEngine.ctx?.state === "suspended") {
            armGestureResume();
            return;
          }
          // After an OS device switch the context may resume but the output
          // sink stream stays dead; rebind the remembered sink once.
          if (liveRoutingState.sinkNeedsRebind) {
            const prefs = loadLivePrefs();
            const savedOut = prefs.outputDevice || (prefs.outputLabel ? { deviceId: "", label: prefs.outputLabel, groupId: "" } : null);
            let targetId = "";
            try {
              const devs = await navigator.mediaDevices.enumerateDevices();
              const match = matchLiveDevice(devs, "audiooutput", savedOut);
              targetId = match?.deviceId || "";
            } catch (_) {}
            if (targetId && "setSinkId" in ctx) {
              const ok = await rebindOutputSink(ctx, targetId, { persist: false });
              if (!ok) showToast("Audio output rebind failed — select the output device manually.", "warn");
            }
          }
          if (liveRoutingState.active) setLiveRoutingStatus(`Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
          updateLiveLatencyReadout();
        })
        .catch(() => armGestureResume());
    }

    async function safeSetSinkId(ctx, deviceId, timeoutMs = 1000) {
      if (!ctx || !("setSinkId" in ctx) || ctx.state === "closed") return false;
      let timer = null;
      try {
        await Promise.race([
          ctx.setSinkId(deviceId || ""),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("setSinkId_timeout")), timeoutMs);
          })
        ]);
        return true;
      } catch (_) {
        return false;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // Force the output stream to restart on the saved device: unbind to
    // system default first when the ctx already claims the target sink
    // (same-id replug wedge: sinkId looks right but the device stream is
    // dead and only an unbind/rebind cycle restarts it in Chromium).
    async function reassertOutputSink(reason) {
      const ctx = audioEngine.ctx;
      if (!ctx || !("setSinkId" in ctx)) return false;
      const prefs = loadLivePrefs();
      const savedOut = prefs.outputDevice || (prefs.outputLabel ? { deviceId: "", label: prefs.outputLabel, groupId: "" } : null);
      let targetId = "";
      try {
        const devs = await navigator.mediaDevices.enumerateDevices();
        const match = matchLiveDevice(devs, "audiooutput", savedOut);
        targetId = match?.deviceId || (liveEl("liveOutputSelect")?.value || "");
      } catch (_) {
        targetId = liveEl("liveOutputSelect")?.value || "";
      }
      if (!targetId) {
        // No remembered output currently present (unplugged) — keep the
        // saved preference so it rebinds on replug; use system default for now.
        liveRoutingState.sinkNeedsRebind = false;
        await safeSetSinkId(ctx, "");
        return false;
      }
      const ok = await rebindOutputSink(ctx, targetId, { persist: false });
      if (!ok && (liveRoutingState.wantActive || !audioEl.paused)) {
        showToast("Audio output was lost — re-select the output device.", "warn");
      }
      if (ok && liveRoutingState.wantActive) resumeLiveContext();
      return ok;
    }

    async function rebindOutputSink(ctx, deviceId, opts = {}) {
      if (!ctx || !("setSinkId" in ctx)) return false;
      if (liveRoutingState.sinkRebindInFlight) return false;
      liveRoutingState.sinkRebindInFlight = true;
      try {
        // Same-id replug wedge: cycle "" -> deviceId to restart the stream.
        // If the cycle fails, fall back to a direct set (better to keep the
        // remembered device than to drop to default).
        let ok = false;
        if (liveRoutingState.sinkNeedsRebind && ctx.sinkId === deviceId) {
          await safeSetSinkId(ctx, "");
          ok = await safeSetSinkId(ctx, deviceId);
          if (!ok) ok = await safeSetSinkId(ctx, deviceId); // direct retry
        } else {
          ok = await safeSetSinkId(ctx, deviceId);
        }
        if (ok) {
          liveRoutingState.sinkNeedsRebind = false;
          liveRoutingState.sinkRebindFailCount = 0;
          if (opts.persist !== false) {
            saveLivePrefs({
              outputDevice: deviceId ? { deviceId, label: liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.deviceLabel || "", groupId: liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.groupId || "" } : null,
              outputLabel: deviceId ? (liveEl("liveOutputSelect")?.selectedOptions?.[0]?.dataset?.deviceLabel || "") : ""
            });
          }
        } else {
          // Couldn't bind the remembered device now; keep the saved preference
          // so the next replug/devicechange retries, but don't loop tightly.
          liveRoutingState.sinkNeedsRebind = false;
          liveRoutingState.sinkRebindFailCount = (liveRoutingState.sinkRebindFailCount || 0) + 1;
        }
        updateLiveLatencyReadout();
        return ok;
      } finally {
        liveRoutingState.sinkRebindInFlight = false;
        liveRoutingState.lastSinkRebindTs = Date.now();
      }
    }

    function ensureCtxWatchdog() {
      const ctx = audioEngine.ctx;
      if (!ctx || liveRoutingState.ctxWatchdogAttached) return;
      liveRoutingState.ctxWatchdogAttached = true;
      ctx.addEventListener("statechange", () => {
        updateLiveLatencyReadout();
        if (ctx.state === "suspended" && liveRoutingState.wantActive && !liveRoutingState.autoSuspended) {
          // Chrome suspends around device switches; the sink stream is
          // typically dead after resume until a rebind cycle restarts it.
          liveRoutingState.sinkNeedsRebind = true;
          resumeLiveContext();
        }
      });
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
          opt.dataset.groupId = d.groupId || "";
          opt.textContent = d.label || `${fallbackLabel} ${i + 1}`;
          sel.appendChild(opt);
        });
        const savedIn = kind === "audioinput" ? getSavedInputIdentity() : null;
        const savedMatch = savedIn ? matchLiveDevice(devices, kind, savedIn) : null;
        const wanted = (savedMatch && savedMatch.deviceId)
          || (prev && list.some((d) => d.deviceId === prev) ? prev : "")
          || (prevLabel && list.find((d) => d.label === prevLabel)?.deviceId)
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
          opt.dataset.groupId = d.groupId || "";
          opt.textContent = d.label || `Audio output ${i + 1}`;
          outputSel.appendChild(opt);
        });
        outputSel.disabled = !sinkSupported;
        // Remembered output survives unplug: absent from the list simply
        // leaves the saved identity untouched (and the select on default)
        // until the device reappears, when it is re-selected + re-applied.
        const savedOut = getSavedOutputIdentity();
        const matchOut = matchLiveDevice(devices, "audiooutput", savedOut);
        // Remembered output vanished: its sink stream is dead; flag a
        // forced unbind/rebind cycle when it reappears (even same-id).
        if (savedOut && !matchOut) liveRoutingState.sinkNeedsRebind = true;
        if (matchOut && matchOut.deviceId !== "default") {
          outputSel.value = matchOut.deviceId;
          const ctxNow = audioEngine.ctx;
          if (ctxNow && "setSinkId" in ctxNow && (ctxNow.sinkId !== matchOut.deviceId || liveRoutingState.sinkNeedsRebind)) {
            rebindOutputSink(ctxNow, matchOut.deviceId, { persist: false }).then((ok) => {
              if (ok) {
                if (liveRoutingState.wantActive) resumeLiveContext();
              } else {
                showToast("Audio output was lost after device change — re-select the output device.", "warn");
              }
            }).catch((err) => {
              showToast(`Audio output rebind failed: ${err?.message || err}`, "error");
            });
          }
        }
        const note = liveEl("liveOutputNote");
        if (note) note.textContent = sinkSupported
          ? "Output device (Chromium)"
          : "Output selection needs Chromium — using system default";
      }

      // Keep the sink listener attached once the context exists.
      ensureCtxWatchdog();
      const ctxNow = audioEngine.ctx;
      if (ctxNow && !liveRoutingState.sinkListenerAttached && "sinkchange" in ctxNow) {
        liveRoutingState.sinkListenerAttached = true;
        ctxNow.addEventListener("sinkchange", () => {
          updateLiveLatencyReadout();
          const recentRebind = Date.now() - (liveRoutingState.lastSinkRebindTs || 0) < 1500;
          if (!liveRoutingState.sinkRebindInFlight && !recentRebind && (liveRoutingState.wantActive || !audioEl.paused)) {
            liveRoutingState.sinkNeedsRebind = true;
          }
          refreshLiveDeviceLists();
        });
      }

      // Active input vanished (unplugged): keep intent, go to waiting so
      // replug (devicechange or retry) restarts without a button press.
      if (liveRoutingState.active && liveRoutingState.activeDeviceId) {
        const stillThere = devices.some((d) => d.kind === "audioinput" && d.deviceId === liveRoutingState.activeDeviceId);
        if (!stillThere) {
          stopLiveInput({ keepIntent: true });
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          scheduleLiveRestart();
        }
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
      const opt = sel.selectedOptions?.[0];
      const label = opt?.dataset?.deviceLabel || opt?.textContent || "";
      try {
        await ctx.setSinkId(deviceId);
        liveRoutingState.sinkNeedsRebind = false;
        liveRoutingState.sinkRebindFailCount = 0;
        saveLivePrefs({
          outputDevice: deviceId ? { deviceId, label, groupId: opt?.dataset?.groupId || "" } : null,
          outputLabel: deviceId ? label : ""
        });
        updateLiveLatencyReadout();
        if (liveRoutingState.wantActive) {
          liveRoutingState.autoSuspended = false;
          resumeLiveContext();
        }
        return true;
      } catch (err) {
        // Clear broken saved sink so a refresh doesn't re-apply it.
        await safeSetSinkId(ctx, "");
        saveLivePrefs({ outputDevice: null, outputLabel: "" });
        if (sel) sel.value = "";
        showToast(`Output device switch failed: ${err.message || err}. Reverted to system default.`, "error");
        updateLiveLatencyReadout();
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
      liveRoutingState.wantActive = true;
      // Explicit start supersedes an idle auto-suspend (resumeLiveContext
      // otherwise refuses to resume an auto-suspended context).
      liveRoutingState.autoSuspended = false;
      setLiveRoutingStatus("Requesting device…", false);
      try {
        const ctx = ensureAudioContextInitialized();
        const prefs = readLiveCtxPrefs();
        const sel = liveEl("liveInputSelect");
        // Resolve the remembered device by identity; if it is currently
        // absent (unplugged), wait for it instead of failing — the retry
        // loop (scheduleLiveRestart) picks it up when it reappears.
        let enumerated = [];
        try { enumerated = await navigator.mediaDevices.enumerateDevices(); } catch (_) {}
        const savedIn = getSavedInputIdentity();
        const savedMatch = matchLiveDevice(enumerated, "audioinput", savedIn);
        if (savedIn && enumerated.length > 0 && !savedMatch) {
          setLiveRoutingStatus(`Waiting for ${savedIn.label || "input device"}…`, false);
          scheduleLiveRestart();
          return;
        }
        const deviceId = savedMatch?.deviceId || sel?.value || "";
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
        try { liveRoutingState.activeDeviceId = track?.getSettings?.().deviceId || deviceId || ""; }
        catch (_) { liveRoutingState.activeDeviceId = deviceId || ""; }
        saveLivePrefs({ inputLabel: liveRoutingState.inputLabel, inputDeviceId: liveRoutingState.activeDeviceId || deviceId });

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
        liveRoutingState.analyserConnected = true;

        liveRoutingState.stream = stream;
        liveRoutingState.sourceNode = sourceNode;
        liveRoutingState.gainNode = gainNode;
        liveRoutingState.analyser = analyser;
        liveRoutingState.analyserBuf = new Float32Array(analyser.fftSize);
        liveRoutingState.active = true;

        if (track) {
          track.addEventListener("ended", () => {
            if (liveRoutingState.stream === stream && liveRoutingState.wantActive) {
              stopLiveInput({ keepIntent: true });
              setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
              scheduleLiveRestart();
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

        liveRoutingState.lastActivityTs = performance.now();
        liveRoutingState.restartAttempt = 0;
        saveLivePrefs({ liveWasActive: true });
        refreshWakeLock();
        await refreshLiveDeviceLists();
        persistSelectionIdentities();
        // Device switch (unplug/replug) suspends the context in Chrome;
        // resume now that stream + sink are in place, with gesture fallback.
        ensureCtxWatchdog();
        if (liveRoutingState.sinkNeedsRebind && ctx.state === "running") {
          reassertOutputSink("start");
        }
        if (ctx.state !== "running") {
          resumeLiveContext();
          if (ctx.state !== "running") armGestureResume();
        }
        startLiveInputMeterLoop();
        if (typeof wakeAudioMeterLoop === "function") wakeAudioMeterLoop();
        updateLiveLatencyReadout();
        setLiveRoutingStatus(`Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
        showToast(`Live input: ${liveRoutingState.inputLabel || "audio input"} — route app audio to the matching virtual device output.`, "success");
      } catch (err) {
        const name = err?.name || "";
        if ((name === "NotFoundError" || name === "OverconstrainedError") && liveRoutingState.wantActive) {
          // Device absent (unplugged): wait quietly and retry on replug.
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          scheduleLiveRestart();
        } else if (name === "NotAllowedError") {
          liveRoutingState.wantActive = false;
          saveLivePrefs({ liveWasActive: false });
          showToast("Live input failed: Microphone permission denied — allow it in the browser site settings (see the mic prompt).", "error");
          setLiveRoutingStatus("Live input idle", false);
        } else {
          showToast(`Live input failed: ${err?.message || String(err)}`, "error");
          setLiveRoutingStatus("Live input idle", false);
        }
      } finally {
        liveRoutingState.busy = false;
        if (liveRoutingState.active) {
          const suspended = audioEngine.ctx?.state === "suspended";
          setLiveRoutingStatus(suspended
            ? `Live: ${liveRoutingState.inputLabel || "audio input"} (suspended — click anywhere to resume)`
            : `Live: ${liveRoutingState.inputLabel || "audio input"}`, true);
        } else if (liveRoutingState.wantActive) {
          setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
          // Transient failures (device busy, aborted) keep intent: keep
          // the backoff retry loop alive (no-op if a retry is pending).
          scheduleLiveRestart();
        } else {
          setLiveRoutingStatus("Live input idle", false);
        }
      }
    }

    function startLiveInputMeterLoop() {
      if (liveRoutingState.meterRafId) return;
      const dbEl = liveEl("liveInputDb");
      const tick = (ts) => {
        liveRoutingState.meterRafId = requestAnimationFrame(tick);
        // Sleep when live input is inactive: stop the rAF chain instead of
        // waking at display rate forever (startLiveInput re-wakes it).
        if (!liveRoutingState.active) {
          cancelAnimationFrame(liveRoutingState.meterRafId);
          liveRoutingState.meterRafId = null;
          return;
        }
        if (!liveRoutingState.analyser) return;
        // Input analyser only feeds the Live-tab readout: disconnect it
        // while another tab is shown so it costs no render-thread work.
        const liveTabNow = (window.__uiActiveTab || "analyze") === "live";
        if (!liveTabNow && liveRoutingState.analyserConnected) {
          try { liveRoutingState.gainNode?.disconnect(liveRoutingState.analyser); } catch (_) {}
          liveRoutingState.analyserConnected = false;
          return;
        }
        if (liveTabNow && !liveRoutingState.analyserConnected) {
          try { liveRoutingState.gainNode?.connect(liveRoutingState.analyser); } catch (_) {}
          liveRoutingState.analyserConnected = true;
        }
        if (!liveRoutingState.analyserConnected) return;
        const meterGap = window.__liveMeterFps ? 1000 / window.__liveMeterFps : 33;
        if (ts - (liveRoutingState.lastMeterTs || 0) < meterGap) return;
        liveRoutingState.lastMeterTs = ts;
        liveRoutingState.meterFrames++;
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

    // opts.keepIntent: teardown for unplug/restart paths — live intent
    // (wantActive + persisted liveWasActive) survives so replug restarts.
    function stopLiveInput(opts = {}) {
      const keepIntent = !!opts.keepIntent;
      if (!keepIntent) {
        liveRoutingState.wantActive = false;
        liveRoutingState.restartAttempt = 0;
        if (liveRoutingState.restartTimer) {
          clearTimeout(liveRoutingState.restartTimer);
          liveRoutingState.restartTimer = null;
        }
        saveLivePrefs({ liveWasActive: false });
      }
      if (!liveRoutingState.active) {
        if (!keepIntent) setLiveRoutingStatus("Live input idle", false);
        return;
      }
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
      liveRoutingState.lastActivityTs = performance.now();
      liveRoutingState.analyserConnected = false;
      liveRoutingState.activeDeviceId = "";
      refreshWakeLock();
      if (!keepIntent) setLiveRoutingStatus("Live input idle", false);
    }

    // Stream restart for settings that only apply to a fresh stream
    // (input device). Gain patches live; output sink switches live;
    // context rate/latency apply on reload (auto-start then reopens).
    function restartLiveInput() {
      if (liveRoutingState.busy) return;
      if (liveRoutingState.active) stopLiveInput({ keepIntent: true });
      startLiveInput();
    }

    // Auto-start after reload when the previous session left live input on
    // (persisted liveWasActive). Permission previously granted = no prompt;
    // a suspended context (autoplay policy) resumes on first gesture.
    function maybeAutoStartLiveInput() {
      if (!loadLivePrefs().liveWasActive) return;
      let savedTab = "";
      try { savedTab = localStorage.getItem("biriUiActiveTab") || ""; } catch (_) {}
      if (savedTab === "mushra" || (window.__uiActiveTab || "") === "mushra") return;
      armGestureResume();
      setTimeout(() => {
        if (liveRoutingState.active || liveRoutingState.busy) return;
        // startLiveInput manages intent: absent device -> waiting + retry;
        // permission denied -> intent cleared there.
        startLiveInput();
      }, 600);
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
        if (liveRoutingState.active || liveRoutingState.wantActive) stopLiveInput();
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
      const inputSel = liveEl("liveInputSelect");
      inputSel?.addEventListener("change", () => {
        persistSelectionIdentities();
        if (liveRoutingState.active || liveRoutingState.wantActive) restartLiveInput();
      });
      const onCtxPrefChange = () => {
        if (typeof saveSettingsNow === "function") saveSettingsNow();
        updateLiveLatencyReadout();
      };
      srSel?.addEventListener("change", onCtxPrefChange);
      lhSel?.addEventListener("change", onCtxPrefChange);

      if (navigator.mediaDevices?.addEventListener) {
        navigator.mediaDevices.addEventListener("devicechange", async () => {
          const wasLiveActive = liveRoutingState.active;
          // Device replug can leave the sink stream dead while ctx looks
          // healthy; force a rebind on the next refresh when audio should flow.
          if (liveRoutingState.wantActive || !audioEl.paused) {
            liveRoutingState.sinkNeedsRebind = true;
          }
          await refreshLiveDeviceLists();
          // Replug while waiting: start immediately (the backoff retry
          // would also catch it within a few seconds).
          if (liveRoutingState.wantActive && !liveRoutingState.active && !liveRoutingState.busy) {
            startLiveInput();
            return;
          }
          // Output replug while live is active: force one rebind pass after
          // settle. (No automatic stream reattach here — it caused disruptive
          // loops; the wedge detector handles frozen-clock cases.)
          if (wasLiveActive && liveRoutingState.wantActive && !liveRoutingState.wedgeRecoveryInFlight && !window.__skipLiveWedgeReattach) {
            const now = Date.now();
            if (now - (liveRoutingState.lastDevicechangeRecoveryTs || 0) > 4000) {
              liveRoutingState.lastDevicechangeRecoveryTs = now;
              setTimeout(async () => {
                if (window.__skipLiveWedgeReattach) return;
                if (!liveRoutingState.wantActive || liveRoutingState.busy || liveRoutingState.wedgeRecoveryInFlight) return;
                liveRoutingState.sinkNeedsRebind = true;
                await reassertOutputSink("devicechange-settle");
              }, 900);
            }
          }
        });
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

    // =========================================================================
    // POWER / PERFORMANCE SETTINGS + LIVE DETAILS INSTRUMENTATION
    // =========================================================================
    function effectiveLiveMeterFps() {
      const prefs = loadLivePrefs();
      let fps = parseInt(prefs.meterFps, 10);
      if (![60, 30, 10].includes(fps)) fps = 30;
      const b = liveRoutingState.battery;
      if (prefs.powerSaver && b && !b.charging) fps = Math.min(fps, 10);
      return fps;
    }

    function applyLiveMeterFps() {
      window.__liveMeterFps = effectiveLiveMeterFps();
    }

    async function refreshWakeLock() {
      const want = loadLivePrefs().keepAwake && liveRoutingState.active;
      try {
        if (want && !liveRoutingState.wakeLock && navigator.wakeLock) {
          liveRoutingState.wakeLock = await navigator.wakeLock.request("screen");
          liveRoutingState.wakeLock.addEventListener("release", () => { liveRoutingState.wakeLock = null; });
        } else if (!want && liveRoutingState.wakeLock) {
          await liveRoutingState.wakeLock.release();
          liveRoutingState.wakeLock = null;
        }
      } catch (_) { liveRoutingState.wakeLock = null; }
    }

    function maybeAutoSuspendContext() {
      const ctx = audioEngine.ctx;
      if (!ctx || ctx.state !== "running" || !loadLivePrefs().suspendIdle) return;
      if (liveRoutingState.active || !audioEl.paused) return;
      if (performance.now() - (liveRoutingState.lastActivityTs || 0) < 60000) return;
      ctx.suspend().then(() => {
        // Conditions may have changed while suspend() was in flight
        // (live started / playback began): undo instead of flagging.
        if (liveRoutingState.active || !audioEl.paused) ctx.resume().catch(() => {});
        else liveRoutingState.autoSuspended = true;
      }).catch(() => {});
    }

    function resumeAutoSuspendedContext() {
      if (!liveRoutingState.autoSuspended) return;
      liveRoutingState.autoSuspended = false;
      audioEngine.ctx?.resume().catch(() => {});
    }

    const liveDetailCache = {};
    function setLiveDetail(id, txt) {
      if (liveDetailCache[id] === txt) return;
      liveDetailCache[id] = txt;
      const el = liveEl(id);
      if (el) el.textContent = txt;
    }

    function isWedgeStillPresent() {
      const ctx = audioEngine.ctx;
      const shouldFlow = liveRoutingState.active || (!audioEl.paused && !audioEl.ended);
      if (!shouldFlow || !ctx || ctx.state !== "running") return false;
      // If currentTime is advancing again, the render thread recovered.
      // (Caller may set a probe; otherwise use the stuck count heuristic.)
      return (liveRoutingState.wedgeStuckCount || 0) >= 2;
    }

    async function recoverByContextRecreation() {
      const wasLive = liveRoutingState.wantActive || liveRoutingState.active;
      const fileWasPlaying = !audioEl.paused && !audioEl.ended;
      const filePos = audioEl.currentTime || 0;
      const trackIdx = audioEngine.activeTrackIdx;
      // Rung 3 cannot safely restore file playback (media element bound once).
      if (fileWasPlaying && audioEngine.mediaSource && !audioEngine.mediaSourceIsDummy) {
        showToast("Audio output stalled — reloading the page is required to restore file playback.", "warn");
        return;
      }
      try {
        if (wasLive) stopLiveInput({ keepIntent: true });
        await new Promise(r => setTimeout(r, 120));
        await recreateAudioEngineContext();
        liveRoutingState.ctxWatchdogAttached = false;
        liveRoutingState.sinkListenerAttached = false;
        ensureCtxWatchdog();
        await refreshLiveDeviceLists();
        // Restore output sink.
        liveRoutingState.sinkNeedsRebind = true;
        await reassertOutputSink("recreate");
        // Restore live stream.
        if (wasLive) {
          await startLiveInput();
        }
        // Restore file playback position/state if possible (dummy-source case
        // means file output is unavailable; report clearly).
        if (fileWasPlaying && !audioEngine.mediaSourceIsDummy && trackIdx >= 0) {
          // Best effort: element is still positioned; just resume.
          try { await audioEl.play(); } catch (_) {}
        } else if (audioEngine.mediaSourceIsDummy) {
          showToast("Audio engine was reset after a wedge; file playback needs a page refresh. Live input was restored.", "warn");
        }
        updateLiveLatencyReadout();
      } catch (err) {
        console.warn("[wedge] context recreation failed", err);
        showToast("Audio recovery failed — refresh the page if sound is missing.", "error");
      }
    }

    async function recoverAudioWedge() {
      const ctx = audioEngine.ctx;
      if (!ctx) return;
      // Rung 1: sink rebind cycle.
      liveRoutingState.wedgeStage = 1;
      console.warn("[wedge] rung1 sink rebind");
      liveRoutingState.sinkNeedsRebind = true;
      await reassertOutputSink("wedge-r1");
      await new Promise(r => setTimeout(r, 1200));
      // Probe: if time advanced during wait, we're good.
      const tProbe = audioEngine.ctx?.currentTime;
      await new Promise(r => setTimeout(r, 300));
      if (audioEngine.ctx && audioEngine.ctx.currentTime > (tProbe || 0) + 0.05) { liveRoutingState.wedgeStuckCount = 0; liveRoutingState.wedgeStage = 0; return; }

      // Rung 2: live stream reattach (equivalent to Stop/Start).
      if (liveRoutingState.wantActive) {
        liveRoutingState.wedgeStage = 2;
        console.warn("[wedge] rung2 live stream reattach");
        try {
          stopLiveInput({ keepIntent: true });
          await new Promise(r => setTimeout(r, 200));
          await startLiveInput();
        } catch (err) {
          console.warn("[wedge] rung2 failed", err);
        }
        await new Promise(r => setTimeout(r, 1200));
        const tProbe2 = audioEngine.ctx?.currentTime;
        await new Promise(r => setTimeout(r, 300));
        if (audioEngine.ctx && audioEngine.ctx.currentTime > (tProbe2 || 0) + 0.05) { liveRoutingState.wedgeStuckCount = 0; liveRoutingState.wedgeStage = 0; return; }
      }

      // Rung 3: full AudioContext recreation (last resort).
      liveRoutingState.wedgeStage = 3;
      console.warn("[wedge] rung3 context recreation");
      await recoverByContextRecreation();
      liveRoutingState.wedgeStuckCount = 0;
      liveRoutingState.wedgeStage = 0;
    }

    function detectAndRecoverWedge() {
      const ctx = audioEngine.ctx;
      const shouldFlow = liveRoutingState.active || (!audioEl.paused && !audioEl.ended);
      if (!shouldFlow || !ctx) {
        liveRoutingState.wedgeStuckCount = 0;
        liveRoutingState.wedgeLastTime = null;
        liveRoutingState.wedgeStage = 0;
        return;
      }
      if (ctx.state !== "running") {
        liveRoutingState.wedgeStuckCount = 0;
        liveRoutingState.wedgeLastTime = ctx.currentTime;
        return;
      }
      const now = ctx.currentTime;
      const last = liveRoutingState.wedgeLastTime;
      liveRoutingState.wedgeLastTime = now;
      if (last == null) return;
      const advanced = now - last;
      if (advanced < 0.05) {
        liveRoutingState.wedgeStuckCount = (liveRoutingState.wedgeStuckCount || 0) + 1;
      } else {
        liveRoutingState.wedgeStuckCount = 0;
        liveRoutingState.wedgeStage = 0;
        return;
      }
      if (liveRoutingState.wedgeStuckCount < 2) return;
      if (liveRoutingState.wedgeRecoveryInFlight) return;
      const ts = Date.now();
      if (ts - (liveRoutingState.wedgeLastRecoveryTs || 0) < 8000) return;
      liveRoutingState.wedgeLastRecoveryTs = ts;
      liveRoutingState.wedgeRecoveryInFlight = true;
      recoverAudioWedge().finally(() => { liveRoutingState.wedgeRecoveryInFlight = false; });
    }

    function refreshLiveDetails() {
      const ctx = audioEngine.ctx;
      // Context line
      if (!ctx) {
        setLiveDetail("liveDetailCtx", "not created");
      } else {
        const totalMs = ctx.outputLatency != null ? (((ctx.baseLatency || 0) + ctx.outputLatency) * 1000).toFixed(1) : "n/a";
        let extra = "";
        try {
          const ps = ctx.playbackStats;
          if (ps && ps.totalFramesCount != null) extra = ` · ${ps.totalFramesCount.toLocaleString()} fr`;
        } catch (_) {}
        setLiveDetail("liveDetailCtx", `${ctx.state} · ${(ctx.sampleRate / 1000).toFixed(1)} kHz · ≈${totalMs} ms${extra}`);
      }
      // Input track actual settings (proves AEC/NS/AGC state)
      const track = liveRoutingState.stream?.getAudioTracks?.()[0];
      if (track) {
        try {
          const s = track.getSettings();
          setLiveDetail("liveDetailInput", `${track.label || "input"} · ${s.sampleRate || "?"} Hz · ${s.channelCount || "?"}ch · AEC ${s.echoCancellation ? "on" : "off"}`);
        } catch (_) {
          setLiveDetail("liveDetailInput", track.label || "input");
        }
      } else {
        setLiveDetail("liveDetailInput", "stopped");
      }
      // Output sink
      if (ctx && "sinkId" in ctx) {
        const outSel = liveEl("liveOutputSelect");
        const lbl = ctx.sinkId
          ? (outSel?.selectedOptions?.[0]?.dataset?.deviceLabel || outSel?.selectedOptions?.[0]?.textContent || ctx.sinkId)
          : "system default";
        setLiveDetail("liveDetailOutput", String(lbl).slice(0, 44));
      } else {
        setLiveDetail("liveDetailOutput", "system default");
      }
      // DSP engine (upstream WASM via js/27, or WebAudio mirror fallback)
      const ei = audioEngine.engineInfo;
      if (!ei) {
        setLiveDetail("liveDetailEngine", "—");
      } else if (ei.kind === "worklet") {
        const ctxExtraMs = ctx ? (((ctx.baseLatency || 0) + (ctx.outputLatency || 0)) * 1000) : 0;
        const totMs = (ei.latencyMs || 0) + ctxExtraMs;
        setLiveDetail("liveDetailEngine", `EffeTune WASM ${ei.version} (${ei.variant}) · ${ei.effects} eff · lat ${ei.latencyMs ? ei.latencyMs.toFixed(1) + " ms" : "0 ms"} · tot ~${totMs.toFixed(1)} ms${ei.irFrames ? ` · IR ${ei.irFrames}` : ""}`);
      } else {
        setLiveDetail("liveDetailEngine", `WebAudio fallback${ei.reason ? ` — ${ei.reason}` : ""}`);
      }
      // DSP graph stats
      const branch = audioEngine.activeBranch;
      if (branch) {
        const patchKeys = audioEngine.activePatch ? Object.keys(audioEngine.activePatch).filter((k) => audioEngine.activePatch[k]).length : 0;
        setLiveDetail("liveDetailGraph", `${branch.nodes.length} nodes · rebuild #${audioEngine.rebuildSeq} · ${patchKeys} patch pts`);
      } else {
        setLiveDetail("liveDetailGraph", "—");
      }
      // Heap (Chromium performance.memory)
      try {
        if (performance.memory) {
          const usedMb = performance.memory.usedJSHeapSize / 1048576;
          const limMb = performance.memory.jsHeapSizeLimit / 1048576;
          setLiveDetail("liveDetailHeap", `${usedMb.toFixed(0)} / ${limMb.toFixed(0)} MB`);
        } else {
          setLiveDetail("liveDetailHeap", "n/a (browser)");
        }
      } catch (_) { setLiveDetail("liveDetailHeap", "n/a"); }
      // Battery
      const bat = liveRoutingState.battery;
      setLiveDetail("liveDetailBattery", bat ? `${Math.round(bat.level * 100)}%${bat.charging ? " · charging" : " · discharging"}` : "n/a");
      // Meter fps (measured from the live-input loop when active, else target)
      const now = performance.now();
      if (liveRoutingState.lastFpsTs) {
        const dt = (now - liveRoutingState.lastFpsTs) / 1000;
        if (dt >= 0.9) {
          liveRoutingState.meterFpsMeasured = Math.round((liveRoutingState.meterFrames - liveRoutingState.lastFpsFrames) / dt);
          liveRoutingState.lastFpsTs = now;
          liveRoutingState.lastFpsFrames = liveRoutingState.meterFrames;
        }
      } else {
        liveRoutingState.lastFpsTs = now;
        liveRoutingState.lastFpsFrames = liveRoutingState.meterFrames;
      }
      setLiveDetail("liveDetailFps", liveRoutingState.active
        ? `${liveRoutingState.meterFpsMeasured} fps (target ${effectiveLiveMeterFps()})`
        : `target ${effectiveLiveMeterFps()} fps`);
      maybeAutoSuspendContext();
    }

    function refreshLiveControlLabels() {
      const volLabel = liveEl("liveOutVolLabel");
      if (volLabel) {
        volLabel.textContent = audioEngine.muted
          ? "MUTE"
          : `${audioEngine.outputGainDb >= 0 ? "+" : ""}${audioEngine.outputGainDb.toFixed(1)} dB`;
      }
      const volSlider = liveEl("liveOutVolSlider");
      if (volSlider && document.activeElement !== volSlider) volSlider.value = String(audioEngine.outputGainDb);
      const muteBtn = liveEl("liveMuteBtn");
      if (muteBtn) muteBtn.textContent = audioEngine.muted ? "Unmute" : "Mute";
      const dspLbl = liveEl("liveDspToggleLabel");
      const dspDot = liveEl("liveDspToggleDot");
      const dspBtn = liveEl("liveDspToggleBtn");
      if (dspLbl) dspLbl.textContent = audioEngine.dspActive ? "DSP: ACTIVE (A/B)" : "DSP: BYPASSED (DRY)";
      if (dspDot) dspDot.className = "w-2 h-2 rounded-full " + (audioEngine.dspActive
        ? "bg-emerald-300 shadow-[0_0_8px_rgba(110,231,183,0.9)]"
        : "bg-amber-300");
      if (dspBtn) dspBtn.className = "lg-btn px-3 py-1.5 text-xs font-semibold flex items-center gap-1.5 " + (audioEngine.dspActive ? "lg-btn-emerald" : "lg-btn-amber");
      const limBtn = liveEl("liveLimiterBtn");
      if (limBtn) {
        limBtn.textContent = audioEngine.limiterEnabled ? "Limiter: ON" : "Limiter: OFF";
        limBtn.className = audioEngine.limiterEnabled
          ? "lg-btn lg-btn-indigo px-3 py-1.5 text-xs font-mono"
          : "lg-btn px-3 py-1.5 text-xs font-mono text-slate-300";
      }
    }

    function initLivePowerAndDetails() {
      const prefs = loadLivePrefs();
      const rateSel = liveEl("liveMeterRateSelect");
      const saverChk = liveEl("livePowerSaverCheck");
      const awakeChk = liveEl("liveKeepAwakeCheck");
      const suspendChk = liveEl("liveSuspendIdleCheck");
      const irLatSel = liveEl("liveIrLatencySelect");
      if (irLatSel && [0, 128, 256, 512, 1024].includes(parseInt(prefs.irLatency, 10))) irLatSel.value = String(parseInt(prefs.irLatency, 10));
      if (rateSel && [60, 30, 10].includes(parseInt(prefs.meterFps, 10))) rateSel.value = String(prefs.meterFps);
      if (saverChk) saverChk.checked = !!prefs.powerSaver;
      if (awakeChk) awakeChk.checked = !!prefs.keepAwake;
      if (suspendChk) suspendChk.checked = !!prefs.suspendIdle;
      liveRoutingState.lastActivityTs = performance.now();

      try {
        if (navigator.getBattery) {
          navigator.getBattery().then((b) => {
            liveRoutingState.battery = b;
            const onBattChange = () => { applyLiveMeterFps(); refreshLiveDetails(); };
            b.addEventListener("chargingchange", onBattChange);
            b.addEventListener("levelchange", onBattChange);
          }).catch(() => {});
        }
      } catch (_) {}

      rateSel?.addEventListener("change", () => {
        saveLivePrefs({ meterFps: parseInt(rateSel.value, 10) || 30 });
        applyLiveMeterFps();
        refreshLiveDetails();
      });
      saverChk?.addEventListener("change", () => {
        saveLivePrefs({ powerSaver: !!saverChk.checked });
        applyLiveMeterFps();
        refreshLiveDetails();
      });
      irLatSel?.addEventListener("change", () => {
        // Persisted override read by the js/27 converter; null = preset value.
        const v = irLatSel.value === "preset" ? null : parseInt(irLatSel.value, 10);
        saveLivePrefs({ irLatency: v });
        if (typeof scheduleAudioDspUpdate === "function") scheduleAudioDspUpdate();
        refreshLiveDetails();
      });
      awakeChk?.addEventListener("change", () => {
        saveLivePrefs({ keepAwake: !!awakeChk.checked });
        refreshWakeLock();
      });
      suspendChk?.addEventListener("change", () => {
        saveLivePrefs({ suspendIdle: !!suspendChk.checked });
        liveRoutingState.lastActivityTs = performance.now();
        if (!suspendChk.checked) resumeAutoSuspendedContext();
      });

      audioEl.addEventListener("play", () => { liveRoutingState.lastActivityTs = performance.now(); resumeAutoSuspendedContext(); });
      audioEl.addEventListener("pause", () => { liveRoutingState.lastActivityTs = performance.now(); });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          if (loadLivePrefs().suspendIdle && !liveRoutingState.active && audioEl.paused && audioEngine.ctx?.state === "running") {
            const ctxNow = audioEngine.ctx;
            ctxNow.suspend().then(() => {
              if (document.visibilityState !== "hidden" || liveRoutingState.active || !audioEl.paused) ctxNow.resume().catch(() => {});
              else liveRoutingState.autoSuspended = true;
            }).catch(() => {});
          }
        } else {
          resumeAutoSuspendedContext();
          refreshWakeLock();
          // Device switches while hidden can leave a running ctx with a
          // dead sink stream; re-assert sink when we become visible again.
          if (liveRoutingState.sinkNeedsRebind) {
            const ctxNow = audioEngine.ctx;
            if (ctxNow?.state === "suspended" && liveRoutingState.wantActive && !liveRoutingState.autoSuspended) {
              resumeLiveContext();
            } else {
              reassertOutputSink("visibility");
            }
          }
        }
      });

      // Duplicated player controls (synced through the Analyze-tab handlers)
      const liveMuteBtn = liveEl("liveMuteBtn");
      liveMuteBtn?.addEventListener("click", () => {
        liveEl("audioMuteBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveDspBtn = liveEl("liveDspToggleBtn");
      liveDspBtn?.addEventListener("click", () => {
        liveEl("audioDspToggleBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveLimBtn = liveEl("liveLimiterBtn");
      liveLimBtn?.addEventListener("click", () => {
        liveEl("audioLimiterBtn")?.click();
        refreshLiveControlLabels();
      });
      const liveVol = liveEl("liveOutVolSlider");
      liveVol?.addEventListener("input", (e) => {
        const main = liveEl("audioOutputVolSlider");
        if (main) {
          main.value = e.target.value;
          main.dispatchEvent(new Event("input", { bubbles: true }));
        }
        refreshLiveControlLabels();
      });
      const liveClip = liveEl("liveClipLed");
      liveClip?.addEventListener("click", () => {
        liveEl("audioClipLed")?.click();
        liveClip.className = "lg-pill px-2.5 py-1 text-[10px] font-mono font-bold text-slate-400 shrink-0 transition cursor-pointer";
      });

      applyLiveMeterFps();
      refreshLiveControlLabels();
      refreshLiveDetails();
      // DOM readouts only exist on the Live tab; off-tab, only the cheap
      // idle auto-suspend check runs (refreshLiveDetails also calls it, but
      // keeping it here preserves auto-suspend on every tab).
      setInterval(() => {
        maybeAutoSuspendContext();
        if ((window.__uiActiveTab || "analyze") === "live") {
          refreshLiveDetails();
          refreshLiveControlLabels();
        }
      }, 1000);
      maybeAutoStartLiveInput();
    }

    initLiveRoutingUi();
    initLivePowerAndDetails();
