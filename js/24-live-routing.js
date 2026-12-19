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
      sinkListenerTarget: null,
      ctxWatchdogTarget: null,
      gestureResumeArmed: false,
      ctxRecoveryPromise: null,
      lastCtxRecreateTs: 0,
      sinkNeedsRebind: false,
      autoSuspendSeq: 0,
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
      // Saved identity wins while waiting: inputLabel can be stale from a
      // previous session/device when the remembered device is unplugged.
      return getSavedInputIdentity()?.label || liveRoutingState.inputLabel || "input device";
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

    function isCtxRunning(ctx) {
      return Boolean(ctx && ctx.state === "running");
    }

    function isCtxBlocked(ctx) {
      return Boolean(ctx && (ctx.state === "suspended" || ctx.state === "interrupted" || ctx.state === "closed"));
    }

    function clearAutoSuspended() {
      liveRoutingState.autoSuspendSeq = (liveRoutingState.autoSuspendSeq || 0) + 1;
      liveRoutingState.autoSuspended = false;
    }

    function syncLiveRoutingStatus() {
      if (liveRoutingState.busy) return;
      if (liveRoutingState.active) {
        const running = isCtxRunning(audioEngine.ctx);
        setLiveRoutingStatus(running
          ? `Live: ${liveRoutingState.inputLabel || "audio input"}`
          : `Live: ${liveRoutingState.inputLabel || "audio input"} (suspended — click anywhere to resume)`, true);
      } else if (liveRoutingState.wantActive) {
        setLiveRoutingStatus(`Waiting for ${waitingForLabel()}…`, false);
      } else {
        setLiveRoutingStatus("Live input idle", false);
      }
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

    async function resumeCtxWithTimeout(ctx, timeoutMs = 1200) {
      if (!ctx) return false;
      if (ctx.state === "running") return true;
      if (ctx.state === "closed") return false;
      let timer = null;
      try {
        await Promise.race([
          ctx.resume(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("resume_timeout")), timeoutMs);
          })
        ]);
      } catch (_) {
        // Fall through to state check below.
      } finally {
        if (timer) clearTimeout(timer);
      }
      return ctx.state === "running";
    }

    function attachLiveStreamNodes(ctx, stream) {
      if (liveRoutingState.gainNode) {
        try { liveRoutingState.gainNode.disconnect(); } catch (_) {}
      }
      if (liveRoutingState.sourceNode) {
        try { liveRoutingState.sourceNode.disconnect(); } catch (_) {}
      }
      if (liveRoutingState.analyser) {
        try { liveRoutingState.analyser.disconnect(); } catch (_) {}
      }
      const sourceNode = ctx.createMediaStreamSource(stream);
      const gainNode = ctx.createGain();
      const gainDb = parseFloat(liveEl("liveInputGainSlider")?.value ?? "0") || 0;
      gainNode.gain.value = Math.pow(10.0, gainDb / 20.0);
      sourceNode.connect(gainNode);
      gainNode.connect(audioEngine.dspInputBus);
      gainNode.connect(audioEngine.dryBypassGain);

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      const liveTabNow = (window.__uiActiveTab || "analyze") === "live";
      if (liveTabNow) gainNode.connect(analyser);
      liveRoutingState.analyserConnected = liveTabNow;

      liveRoutingState.stream = stream;
      liveRoutingState.sourceNode = sourceNode;
      liveRoutingState.gainNode = gainNode;
      liveRoutingState.analyser = analyser;
      liveRoutingState.analyserBuf = new Float32Array(analyser.fftSize);
    }

    function ensureSinkListener(ctx) {
      if (!ctx || liveRoutingState.sinkListenerTarget === ctx || !("sinkchange" in ctx)) return;
      liveRoutingState.sinkListenerTarget = ctx;
      ctx.addEventListener("sinkchange", () => {
        if (ctx !== audioEngine.ctx) return;
        updateLiveLatencyReadout();
        refreshLiveDeviceLists();
      });
    }

    // Chrome suspends the AudioContext itself when the output/input device
    // vanishes; replug + setSinkId does not reliably resume it. While live
    // intent is on, watch statechange and run recovery (unless *we* suspended
    // it via the idle/hidden power option). If resume is gesture-gated by the
    // autoplay policy, fall back to a gesture listener.
    function armGestureResume() {
      if (liveRoutingState.gestureResumeArmed) return;
      liveRoutingState.gestureResumeArmed = true;
      const onGesture = () => {
        liveRoutingState.gestureResumeArmed = false;
        window.removeEventListener("pointerdown", onGesture);
        window.removeEventListener("keydown", onGesture);
        if (liveRoutingState.autoSuspended && !liveRoutingState.wantActive) return;
        const ctx = audioEngine.ctx;
        if (!ctx || ctx.state === "running") return;
        ensureLiveContextRunning({ fromUserGesture: true, reason: "gesture" }).then((ok) => {
          if (!ok && audioEngine.ctx && audioEngine.ctx.state !== "running" && !liveRoutingState.autoSuspended) {
            armGestureResume();
          }
        });
      };
      window.addEventListener("pointerdown", onGesture);
      window.addEventListener("keydown", onGesture);
    }

    async function recreateLiveAudioContext() {
      const now = Date.now();
      if (liveRoutingState.lastCtxRecreateTs && (now - liveRoutingState.lastCtxRecreateTs) < 4000) {
        return isCtxRunning(audioEngine.ctx);
      }
      liveRoutingState.lastCtxRecreateTs = now;
      if (typeof recreateAudioContext !== "function") return false;

      const prevStream = liveRoutingState.stream;
      const wasActive = liveRoutingState.active;
      const savedOut = getSavedOutputIdentity();

      const newCtx = await recreateAudioContext();
      if (!newCtx) return false;

      ensureCtxWatchdog(newCtx);
      ensureSinkListener(newCtx);

      if (wasActive && prevStream) {
        const hasLiveTrack = prevStream.getAudioTracks().some((t) => t.readyState === "live");
        if (hasLiveTrack) {
          attachLiveStreamNodes(newCtx, prevStream);
          startLiveInputMeterLoop();
        } else {
          stopLiveInput({ keepIntent: true });
          if (liveRoutingState.wantActive) scheduleLiveRestart();
        }
      }

      if (savedOut && "setSinkId" in newCtx && navigator.mediaDevices?.enumerateDevices) {
        try {
          const devices = await navigator.mediaDevices.enumerateDevices();
          const matchOut = matchLiveDevice(devices, "audiooutput", savedOut);
          if (matchOut && matchOut.deviceId !== "default") {
            const okSink = await safeSetSinkId(newCtx, matchOut.deviceId);
            if (!okSink) {
              liveRoutingState.sinkNeedsRebind = true;
              await safeSetSinkId(newCtx, "");
            } else {
              liveRoutingState.sinkNeedsRebind = false;
            }
          } else {
            liveRoutingState.sinkNeedsRebind = true;
          }
        } catch (_) {}
      }

      const running = await resumeCtxWithTimeout(newCtx, 1200);
      if (running) liveRoutingState.lastCtxRecreateTs = 0;
      updateLiveLatencyReadout();
      syncLiveRoutingStatus();
      return running;
    }

    async function ensureLiveContextRunning(opts = {}) {
      const fromUserGesture = Boolean(opts.fromUserGesture);
      const reason = opts.reason || "";
      if (fromUserGesture || liveRoutingState.wantActive) clearAutoSuspended();
      if (liveRoutingState.autoSuspended) return false;

      if (liveRoutingState.ctxRecoveryPromise) {
        return liveRoutingState.ctxRecoveryPromise;
      }

      const ctx = audioEngine.ctx;
      if (!ctx) return false;
      ensureCtxWatchdog(ctx);
      ensureSinkListener(ctx);
      if (isCtxRunning(ctx)) {
        liveRoutingState.lastCtxRecreateTs = 0;
        updateLiveLatencyReadout();
        syncLiveRoutingStatus();
        return true;
      }

      const run = (async () => {
        if (ctx.state === "closed") {
          const ok = await recreateLiveAudioContext();
          if (!ok) armGestureResume();
          return ok;
        }

        if (await resumeCtxWithTimeout(ctx, 1200)) {
          liveRoutingState.lastCtxRecreateTs = 0;
          updateLiveLatencyReadout();
          syncLiveRoutingStatus();
          return true;
        }

        const canEscalate = fromUserGesture
          || reason === "devicechange"
          || Boolean(navigator.userActivation?.hasBeenActive);
        if (!canEscalate) {
          armGestureResume();
          updateLiveLatencyReadout();
          syncLiveRoutingStatus();
          return false;
        }

        // Fallback 1: unbind a potentially stale sink back to system default.
        if ("setSinkId" in ctx && ctx.sinkId) {
          liveRoutingState.sinkNeedsRebind = true;
          await safeSetSinkId(ctx, "");
          if (await resumeCtxWithTimeout(ctx, 1200)) {
            liveRoutingState.lastCtxRecreateTs = 0;
            updateLiveLatencyReadout();
            syncLiveRoutingStatus();
            return true;
          }
        }

        // Fallback 2: recreate the wedged AudioContext (replaces <audio> too).
        const ok = await recreateLiveAudioContext();
        if (!ok) {
          armGestureResume();
          updateLiveLatencyReadout();
          syncLiveRoutingStatus();
        }
        return ok;
      })().finally(() => {
        liveRoutingState.ctxRecoveryPromise = null;
      });

      liveRoutingState.ctxRecoveryPromise = run;
      return run;
    }

    function resumeLiveContext(opts = {}) {
      return ensureLiveContextRunning(opts);
    }

    function ensureCtxWatchdog(targetCtx = null) {
      const ctx = targetCtx || audioEngine.ctx;
      if (!ctx || liveRoutingState.ctxWatchdogTarget === ctx) return;
      liveRoutingState.ctxWatchdogTarget = ctx;
      ctx.addEventListener("statechange", () => {
        if (ctx !== audioEngine.ctx) return;
        updateLiveLatencyReadout();
        syncLiveRoutingStatus();
        if (isCtxRunning(ctx)) {
          liveRoutingState.lastCtxRecreateTs = 0;
          return;
        }
        if (isCtxBlocked(ctx) && liveRoutingState.wantActive && !liveRoutingState.autoSuspended && !liveRoutingState.ctxRecoveryPromise) {
          ensureLiveContextRunning({ reason: "statechange" });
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
        // Remembered output survives unplug: reset a vanished sink back to
        // system default so the context isn't stranded on a dead deviceId,
        // and re-bind when the device reappears (even with the same deviceId).
        const savedOut = getSavedOutputIdentity();
        const matchOut = matchLiveDevice(devices, "audiooutput", savedOut);
        const ctxNow = audioEngine.ctx;
        if (matchOut && matchOut.deviceId !== "default") {
          outputSel.value = matchOut.deviceId;
          if (ctxNow && "setSinkId" in ctxNow) {
            const needBind = ctxNow.sinkId !== matchOut.deviceId
              || liveRoutingState.sinkNeedsRebind
              || ctxNow.state !== "running";
            if (needBind) {
              if (ctxNow.sinkId === matchOut.deviceId && (liveRoutingState.sinkNeedsRebind || ctxNow.state !== "running")) {
                await safeSetSinkId(ctxNow, "");
              }
              const okSink = await safeSetSinkId(ctxNow, matchOut.deviceId);
              if (okSink) {
                liveRoutingState.sinkNeedsRebind = false;
                saveLivePrefs({
                  outputDevice: { deviceId: matchOut.deviceId, label: matchOut.label || "", groupId: matchOut.groupId || "" },
                  outputLabel: matchOut.label || ""
                });
              } else {
                liveRoutingState.sinkNeedsRebind = true;
                await safeSetSinkId(ctxNow, "");
              }
              updateLiveLatencyReadout();
            }
          }
        } else if (savedOut && ctxNow && "setSinkId" in ctxNow && ctxNow.sinkId) {
          liveRoutingState.sinkNeedsRebind = true;
          await safeSetSinkId(ctxNow, "");
          updateLiveLatencyReadout();
        }
        const note = liveEl("liveOutputNote");
        if (note) note.textContent = sinkSupported
          ? "Output device (Chromium)"
          : "Output selection needs Chromium — using system default";
      }

      // Keep watchdog and sink listeners attached to the current context.
      ensureCtxWatchdog();
      ensureSinkListener(audioEngine.ctx);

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
        clearAutoSuspended();
        await ctx.setSinkId(deviceId);
        liveRoutingState.sinkNeedsRebind = false;
        saveLivePrefs({
          outputDevice: deviceId ? { deviceId, label, groupId: opt?.dataset?.groupId || "" } : null,
          outputLabel: deviceId ? label : ""
        });
        updateLiveLatencyReadout();
        if (liveRoutingState.wantActive || isCtxBlocked(ctx)) {
          await ensureLiveContextRunning({ fromUserGesture: true, reason: "sink" });
        }
        return true;
      } catch (err) {
        showToast(`Output device switch failed: ${err.message || err}`, "error");
        return false;
      }
    }

    async function startLiveInput(opts = {}) {
      if (liveRoutingState.busy || liveRoutingState.active) return;
      if (!navigator.mediaDevices?.getUserMedia) {
        showToast("Live input needs getUserMedia (HTTPS or localhost, Chromium recommended).", "error");
        return;
      }
      if (typeof mushraState !== "undefined" && mushraState.active) {
        showToast("Live input is unavailable during a MUSHRA session — end or leave the MUSHRA tab first.", "error");
        return;
      }
      // Capture user activation before any await so recovery can escalate if needed.
      const fromUserGesture = Boolean(opts.fromUserGesture || navigator.userActivation?.isActive);
      clearAutoSuspended();
      liveRoutingState.busy = true;
      liveRoutingState.wantActive = true;
      setLiveRoutingStatus("Requesting device…", false);
      try {
        const ctx = ensureAudioContextInitialized();
        ensureCtxWatchdog(ctx);
        ensureSinkListener(ctx);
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

        attachLiveStreamNodes(ctx, stream);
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
        // Device switch (unplug/replug) can suspend or wedge the context in
        // Chrome; await recovery (with sink fallback + recreate) after sink sync.
        ensureCtxWatchdog();
        ensureSinkListener(audioEngine.ctx);
        if (!isCtxRunning(audioEngine.ctx)) {
          await ensureLiveContextRunning({ fromUserGesture, reason: "start" });
        }
        startLiveInputMeterLoop();
        updateLiveLatencyReadout();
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
        syncLiveRoutingStatus();
        if (!liveRoutingState.active && liveRoutingState.wantActive) {
          scheduleLiveRestart();
        }
      }
    }

    function startLiveInputMeterLoop() {
      if (liveRoutingState.meterRafId) return;
      const dbEl = liveEl("liveInputDb");
      const tick = (ts) => {
        liveRoutingState.meterRafId = requestAnimationFrame(tick);
        if (!liveRoutingState.active || !liveRoutingState.analyser) return;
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
        else startLiveInput({ fromUserGesture: true });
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
          await refreshLiveDeviceLists();
          // Replug while waiting: start immediately (the backoff retry
          // would also catch it within a few seconds).
          if (liveRoutingState.wantActive && !liveRoutingState.active && !liveRoutingState.busy) {
            startLiveInput();
          } else if (liveRoutingState.wantActive && liveRoutingState.active && !isCtxRunning(audioEngine.ctx)) {
            // Output-only unplug/replug (e.g. USB DAC with BlackHole input):
            // input stayed active, so recover the suspended/wedged context here.
            await ensureLiveContextRunning({ reason: "devicechange" });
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
      if (liveRoutingState.active || liveRoutingState.wantActive || !audioEl.paused) return;
      if (performance.now() - (liveRoutingState.lastActivityTs || 0) < 60000) return;
      const seq = ++liveRoutingState.autoSuspendSeq;
      ctx.suspend().then(() => {
        if (seq !== liveRoutingState.autoSuspendSeq || liveRoutingState.active || liveRoutingState.wantActive || !audioEl.paused) {
          ctx.resume().catch(() => {});
          return;
        }
        liveRoutingState.autoSuspended = true;
      }).catch(() => {});
    }

    function resumeAutoSuspendedContext() {
      if (!liveRoutingState.autoSuspended) {
        liveRoutingState.autoSuspendSeq = (liveRoutingState.autoSuspendSeq || 0) + 1;
        return;
      }
      clearAutoSuspended();
      audioEngine.ctx?.resume().catch(() => {});
    }

    const liveDetailCache = {};
    function setLiveDetail(id, txt) {
      if (liveDetailCache[id] === txt) return;
      liveDetailCache[id] = txt;
      const el = liveEl(id);
      if (el) el.textContent = txt;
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
      awakeChk?.addEventListener("change", () => {
        saveLivePrefs({ keepAwake: !!awakeChk.checked });
        refreshWakeLock();
      });
      suspendChk?.addEventListener("change", () => {
        saveLivePrefs({ suspendIdle: !!suspendChk.checked });
        liveRoutingState.lastActivityTs = performance.now();
        if (!suspendChk.checked) resumeAutoSuspendedContext();
      });

      addAudioElListener("play", () => { liveRoutingState.lastActivityTs = performance.now(); resumeAutoSuspendedContext(); });
      addAudioElListener("pause", () => { liveRoutingState.lastActivityTs = performance.now(); });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          if (loadLivePrefs().suspendIdle && !liveRoutingState.active && !liveRoutingState.wantActive && audioEl.paused && audioEngine.ctx?.state === "running") {
            const seq = ++liveRoutingState.autoSuspendSeq;
            const ctxNow = audioEngine.ctx;
            ctxNow.suspend().then(() => {
              if (seq !== liveRoutingState.autoSuspendSeq || document.visibilityState !== "hidden" || liveRoutingState.active || liveRoutingState.wantActive || !audioEl.paused) {
                ctxNow.resume().catch(() => {});
                return;
              }
              liveRoutingState.autoSuspended = true;
            }).catch(() => {});
          }
        } else {
          resumeAutoSuspendedContext();
          refreshWakeLock();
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
      setInterval(() => { refreshLiveDetails(); refreshLiveControlLabels(); }, 1000);
      maybeAutoStartLiveInput();
    }

    initLiveRoutingUi();
    initLivePowerAndDetails();
