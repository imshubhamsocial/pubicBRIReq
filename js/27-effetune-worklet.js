    /**
     * ============================================================================
     * 27. EFFETUNE WASM ENGINE (upstream @effetune/dsp, vendored under vendor/)
     * ============================================================================
     * Realtime playback/live path runs the upstream C++/WASM DSP core inside a
     * single AudioWorklet node instead of the WebAudio node graph (js/12
     * buildDspBranch). The conversion is preset pipeline -> Chain v1 (semantic
     * long parameter names); IR assets are encoded ETA1 from our existing 1:1
     * prepareIr port (js/03), so preparation semantics are unchanged.
     * Hybrid by design: MUSHRA offline renders and the analyzer mirror stay on
     * buildDspBranch, and ANY failure here (load, validation, unsupported stage)
     * falls back to that branch for the rebuild. Loaded via dynamic import()
     * + importmap (index.html) because the app has no build step/modules.
     * Set window.__forceWebAudioEngine = true to force the fallback path.
     */
    const EFFETUNE_DSP_VERSION = "0.23.0";
    let workletModulePromise = null;
    let workletModuleError = null;
    const effetuneIrEtaCache = new Map();

    function detectWasmSimd() {
      try {
        // Same probe the upstream loader uses: minimal module returning a
        // v128.const (dsp/internal/dsp-wasm-loader.js SIMD_PROBE_BYTES).
        return WebAssembly.validate(new Uint8Array([
          0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
          0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
          0x03, 0x02, 0x01, 0x00,
          0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
          0x0b
        ]));
      } catch (_) { return false; }
    }

    function loadWorkletModule() {
      if (workletModuleError) return Promise.reject(workletModuleError);
      if (!workletModulePromise) {
        workletModulePromise = (async () => {
          const assetsUrl = new URL("vendor/@effetune/dsp/dist/assets.js", document.baseURI).href;
          const [workletMod, assetsMod] = await Promise.all([
            import("@effetune/dsp/worklet"),
            import(assetsUrl)
          ]);
          if (!workletMod.EffeTuneNode || typeof assetsMod.encodeEta1 !== "function") {
            throw new Error("vendored @effetune/dsp dist incomplete");
          }
          return { EffeTuneNode: workletMod.EffeTuneNode, encodeEta1: assetsMod.encodeEta1 };
        })().catch((err) => {
          workletModuleError = err;
          throw err;
        });
      }
      return workletModulePromise;
    }

    const EFFETUNE_PEQ_TYPEMAP = {
      pk: "peaking", ls: "lowShelf", hs: "highShelf", lp: "lowPass",
      hp: "highPass", bp: "bandPass", nt: "notch", ap: "allPass"
    };
    const EFFETUNE_PEQ_TYPES = new Set(["peaking", "lowPass", "highPass", "lowShelf", "highShelf", "bandPass", "notch", "allPass"]);
    const EFFETUNE_SKIP_STAGES = new Set(["Level Meter", "Spectrum Analyzer"]);

    // Convert an app preset pipeline to a Chain v1 document. Returns null when
    // an enabled, in-section stage has no upstream equivalent (caller falls
    // back to the WebAudio branch). Meter/analyzer stages are skipped: the
    // WebAudio analyser taps after the node still feed those readouts.
    function pipelineToEffetuneChain(preset, hasBrir) {
      if (!preset || !Array.isArray(preset.pipeline)) return null;
      const chain = [];
      let sectionOn = true;
      let hasIr = false;
      const irParams = (typeof getEffeTuneIrStageParams === "function") ? getEffeTuneIrStageParams(preset) : null;
      preset.pipeline.forEach((stage, idx) => {
        if (stage.name === "Section") { sectionOn = stage.enabled !== false; return; }
        if (!stage.enabled || !sectionOn || EFFETUNE_SKIP_STAGES.has(stage.name)) return;
        const p = stage.parameters || {};
        const ch = stage.channel === "L" ? "left" : stage.channel === "R" ? "right" : "all";
        const id = `s${idx}`;
        if (stage.name === "Volume") {
          chain.push({ id, type: "Volume", channel: ch, parameters: { volume: Number(p.vl) || 0 } });
        } else if (stage.name === "IR Reverb") {
          if (!hasBrir) return; // transparent without a BRIR, like buildDspBranch
          const cmRaw = String(irParams?.cm || p.cm || "auto");
          const channelMode = ["automatic", "mono", "independent", "trueStereo", "matrix"].includes(cmRaw)
            ? cmRaw : "automatic";
          const lt = parseInt(p.lt, 10);
          chain.push({
            id, type: "IRReverb", channel: ch, assets: { impulseResponse: "app-brir" },
            parameters: {
              channelMode,
              latency: [0, 128, 256, 512, 1024].includes(lt) ? lt : 1024,
              // Full-rate convolution only: the asset is prepared at the ctx
              // rate (decimated-rate asset feeding is unvalidated).
              convolutionRate: "full",
              wetLevel: Number(irParams?.dw ?? p.dw) || 0,
              dryEnabled: Boolean(irParams?.de ?? p.de),
              dryLevel: Number(irParams?.dl ?? p.dl) || 0,
              preDelay: Number(irParams?.pd ?? p.pd) || 0
            }
          });
          hasIr = true;
        } else if (stage.name === "Tilt EQ") {
          chain.push({ id, type: "TiltEQ", channel: ch, parameters: { pivotFrequency: Math.max(1, Number(p.f0) || 1000), slope: Number(p.sl) || 0 } });
        } else if (stage.name === "Stereo Blend") {
          chain.push({ id, type: "StereoBlend", channel: ch, parameters: { stereo: (Number(p.stereo ?? 1)) * 100 } });
        } else if (stage.name === "Crossfeed Filter") {
          chain.push({ id, type: "CrossfeedFilter", channel: ch, parameters: { level: Number(p.lv ?? -7.8), delay: Number(p.dl ?? 0.3), lowPassFrequency: Number(p.lf ?? 634) } });
        } else if (stage.name === "Stereo Balance") {
          chain.push({ id, type: "StereoBalance", channel: ch, parameters: { balance: Number(p.bl) || 0 } });
        } else if (stage.name === "15Band PEQ" || stage.name === "PEQ") {
          const frequencies = [], gains = [], qValues = [], filterTypes = [], enabledBands = [];
          for (let b = 0; b < 15; b++) {
            frequencies.push(Number(p[`f${b}`]) || 1000);
            gains.push(Number(p[`g${b}`]) || 0);
            qValues.push(Number(p[`q${b}`]) || 1);
            const rawType = String(p[`t${b}`] || "pk").toLowerCase();
            filterTypes.push(EFFETUNE_PEQ_TYPES.has(rawType) ? rawType : (EFFETUNE_PEQ_TYPEMAP[rawType] || "peaking"));
            enabledBands.push(Boolean(p[`e${b}`]));
          }
          chain.push({ id, type: "FifteenBandPEQ", channel: ch, parameters: { frequencies, gains, qValues, filterTypes, enabledBands, masterGain: Number(p.mg) || 0 } });
        } else {
          chain.push({ id, type: "__unsupported__", channel: ch, parameters: {} });
        }
      });
      if (chain.some((e) => e.type === "__unsupported__")) return null;
      return { doc: { version: 1, chain }, hasIr };
    }

    // ETA1 asset for the IR stage: same preparation as the convolver buffers
    // (js/12 prepareBrirConvolverBuffers incl. auditory window + effective
    // length trim — keep that computation in sync), resampled to ctx rate.
    async function buildEffetuneIrEta(encodeEta1, ctxRate) {
      const irParams = (typeof getEffeTuneIrStageParams === "function") ? getEffeTuneIrStageParams(null) : null;
      const srcFs = state.sampleRate || 48000;
      const cacheKey = [state.brirFileName, srcFs, ctxRate, state.channelOrder, state.brirTimeWindow,
        irParams ? `${irParams.dc ? 1 : 0}|${irParams.co}|${irParams.dt}|${irParams.tr}` : "default"].join("|");
      const hit = effetuneIrEtaCache.get(cacheKey);
      if (hit) return hit;
      const idxLR = state.channelOrder === "LL_LR_RL_RR" ? 1 : 2;
      const idxRL = state.channelOrder === "LL_LR_RL_RR" ? 2 : 1;
      const prepared = prepareBrirEffeTune(
        [state.brirRawChannels[0], state.brirRawChannels[idxLR], state.brirRawChannels[idxRL], state.brirRawChannels[3]],
        srcFs, irParams || {}
      ).channels;
      const windowedChs = prepared.map((ch) => applyAuditoryWindow(ch, srcFs, state.brirTimeWindow));
      const SILENCE_EPS = Math.pow(2, -20);
      let jointLastAbove = 0;
      for (const ch of windowedChs) {
        for (let i = ch.length - 1; i >= 0; i--) {
          if (Math.abs(ch[i]) > SILENCE_EPS) { if (i + 1 > jointLastAbove) jointLastAbove = i + 1; break; }
        }
      }
      const fullLen = windowedChs[0] ? windowedChs[0].length : 0;
      const windowCut = state.brirTimeWindow === "20ms" ? Math.round(0.020 * srcFs)
        : state.brirTimeWindow === "50ms" ? Math.round(0.050 * srcFs)
        : Infinity;
      let effLen = fullLen;
      if (jointLastAbove > 0 && fullLen > 0) {
        const cand = Math.min(jointLastAbove, windowCut);
        if (cand < fullLen * 0.9 || windowCut < fullLen) effLen = cand;
      }
      let channels = windowedChs.map((ch) => Float32Array.from(effLen < ch.length ? ch.subarray(0, effLen) : ch));
      if (Math.abs(srcFs - ctxRate) >= 1) {
        const dstLen = Math.max(1, Math.ceil((effLen * ctxRate) / srcFs));
        const resampled = [];
        for (const ch of channels) {
          const off = new OfflineAudioContext(1, dstLen, ctxRate);
          const b = off.createBuffer(1, ch.length, srcFs);
          b.getChannelData(0).set(ch);
          const s = off.createBufferSource(); s.buffer = b; s.connect(off.destination); s.start(0);
          const r = await off.startRendering();
          resampled.push(Float32Array.from(r.getChannelData(0)));
        }
        channels = resampled;
      }
      const eta = encodeEta1({ channels, sampleRate: ctxRate, topology: "trueStereo" });
      const result = { eta, frames: channels[0].length };
      if (effetuneIrEtaCache.size > 4) effetuneIrEtaCache.clear();
      effetuneIrEtaCache.set(cacheKey, result);
      return result;
    }

    function setEngineInfo(info) {
      audioEngine.engineInfo = info;
    }

    // Returns a branch-shaped object for rebuildAudioDspChain, or null to fall
    // back to buildDspBranch. Never throws.
    async function tryBuildWorkletBranch(ctx, presetOverride = null) {
      const fallback = (reason) => {
        setEngineInfo({ kind: "webaudio", version: EFFETUNE_DSP_VERSION, reason: String(reason).slice(0, 90) });
        return null;
      };
      if (window.__forceWebAudioEngine) return fallback("forced WebAudio");
      if (!window.AudioWorkletNode || !window.AudioContext || !window.isSecureContext) {
        return fallback("worklet/secure-context unavailable");
      }
      if (state.apoOverlay && state.apoOverlay.enabled
        && Array.isArray(state.apoOverlay.filters) && state.apoOverlay.filters.some((f) => f.enabled)) {
        return fallback("APO overlay not in WASM engine");
      }
      const preset = presetOverride || state.preset;
      const converted = pipelineToEffetuneChain(preset, !!state.brirLoaded);
      if (!converted) return fallback("unsupported preset stage");
      let mod;
      try {
        mod = await loadWorkletModule();
      } catch (err) {
        return fallback(err?.message || "module load failed");
      }
      let etaInfo = null;
      try {
        if (converted.hasIr) etaInfo = await buildEffetuneIrEta(mod.encodeEta1, ctx.sampleRate);
        const node = await mod.EffeTuneNode.create(ctx, converted.doc, {
          channels: 2,
          seed: 0,
          assetResolver: async () => etaInfo?.eta
        });
        const postGain = ctx.createGain();
        postGain.gain.value = 0.0;
        node.connect(postGain);
        const latencySamples = node.latencySamples || 0;
        setEngineInfo({
          kind: "worklet",
          version: EFFETUNE_DSP_VERSION,
          variant: detectWasmSimd() ? "SIMD" : "baseline",
          latencySamples,
          latencyMs: latencySamples ? (latencySamples * 1000 / ctx.sampleRate) : 0,
          effects: converted.doc.chain.length,
          irFrames: etaInfo ? etaInfo.frames : 0
        });
        return {
          input: node,
          output: postGain,
          nodes: [node, postGain],
          patch: {},
          liveWetGain: null,
          liveDryGain: null,
          workletNode: node,
          summaryText: `Live DSP [EffeTune WASM]: ${converted.doc.chain.length} effects`
        };
      } catch (err) {
        return fallback(err?.message || "worklet create failed");
      }
    }
