    /**
     * ============================================================================
     * 14. MUSHRA BLIND LISTENING STUDIO (ITU-R BS.1534)
     * ============================================================================
     */
    const mushraState = {
      active: false,
      revealed: false,
      auditionKey: null, // null | "REF" | "A".."L"
      referencePreset: null,
      refLufs: null,
      refCachedBuffer: null,
      lufsMatched: false,
      lufsMatching: false,
      lufsMatchSeq: 0,
      lufsTrackName: "",
      trackCache: {},
      stimuli: []
    };

    function getMushraAuditionPreset() {
      if (!mushraState.active || !mushraState.auditionKey) return null;
      if (mushraState.auditionKey === "REF") return mushraState.referencePreset;
      const item = mushraState.stimuli.find((s) => s.key === mushraState.auditionKey);
      return item ? item.preset : null;
    }

    function getMushraAuditionGainDb() {
      if (!mushraState.active || !mushraState.auditionKey) return 0.0;
      if (mushraState.auditionKey === "REF") return 0.0;
      const item = mushraState.stimuli.find((s) => s.key === mushraState.auditionKey);
      return item && isFinite(item.lufsMatchGainDb) ? item.lufsMatchGainDb : 0.0;
    }

    /**
     * Exact ITU-R BS.1770-4 K-Weighting Filter Coefficients (arbitrary sample rate).
     */
    function computeItuBs1770KWeightingCoeffs(fs) {
      const f0_1 = 1681.974450955533;
      const G_1 = 3.999843853973347;
      const Q_1 = 0.7071752369554196;
      const K1 = Math.tan((Math.PI * f0_1) / fs);
      const Vh = Math.pow(10.0, G_1 / 20.0);
      const Vb = Math.pow(Vh, 0.4996667741545416);
      const a0_1 = 1.0 + K1 / Q_1 + K1 * K1;
      const s1 = {
        b0: (Vh + (Vb * K1) / Q_1 + K1 * K1) / a0_1,
        b1: (2.0 * (K1 * K1 - Vh)) / a0_1,
        b2: (Vh - (Vb * K1) / Q_1 + K1 * K1) / a0_1,
        a1: (2.0 * (K1 * K1 - 1.0)) / a0_1,
        a2: (1.0 - K1 / Q_1 + K1 * K1) / a0_1
      };

      const f0_2 = 38.13547087602444;
      const Q_2 = 0.5003270373238773;
      const K2 = Math.tan((Math.PI * f0_2) / fs);
      const a0_2 = 1.0 + K2 / Q_2 + K2 * K2;
      const s2 = {
        b0: 1.0 / a0_2,
        b1: -2.0 / a0_2,
        b2: 1.0 / a0_2,
        a1: (2.0 * (K2 * K2 - 1.0)) / a0_2,
        a2: (1.0 - K2 / Q_2 + K2 * K2) / a0_2
      };
      return { s1, s2 };
    }

    function applyBiquadBuffer(src, dst, c) {
      let z1 = 0.0, z2 = 0.0;
      const b0 = c.b0, b1 = c.b1, b2 = c.b2, a1 = c.a1, a2 = c.a2;
      for (let i = 0; i < src.length; i++) {
        const x = src[i];
        const y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        dst[i] = y;
      }
    }

    /**
     * Computes ITU-R BS.1770-4 Integrated Loudness (LUFS) with 400 ms / 75% overlap
     * gating (-70 LUFS absolute gate and -10 LU relative gate).
     */
    function computeIntegratedLufs(audioBuffer) {
      const fs = audioBuffer.sampleRate;
      const len = audioBuffer.length;
      if (len === 0) return -Infinity;

      const rawL = audioBuffer.getChannelData(0);
      const rawR = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : rawL;
      const { s1, s2 } = computeItuBs1770KWeightingCoeffs(fs);

      const tmpL = new Float32Array(len);
      const tmpR = new Float32Array(len);
      const yL = new Float32Array(len);
      const yR = new Float32Array(len);
      applyBiquadBuffer(rawL, tmpL, s1);
      applyBiquadBuffer(tmpL, yL, s2);
      applyBiquadBuffer(rawR, tmpR, s1);
      applyBiquadBuffer(tmpR, yR, s2);

      const prefL = new Float64Array(len + 1);
      const prefR = new Float64Array(len + 1);
      for (let i = 0; i < len; i++) {
        prefL[i + 1] = prefL[i] + yL[i] * yL[i];
        prefR[i + 1] = prefR[i] + yR[i] * yR[i];
      }

      const blockSize = Math.max(1, Math.round(0.400 * fs));
      const hopSize = Math.max(1, Math.round(0.100 * fs));
      if (len < blockSize) {
        const zL = prefL[len] / len;
        const zR = prefR[len] / len;
        return -0.691 + 10.0 * Math.log10(Math.max(1e-20, zL + zR));
      }

      const absBlocks = [];
      let sumZL_abs = 0.0;
      let sumZR_abs = 0.0;
      for (let start = 0; start + blockSize <= len; start += hopSize) {
        const end = start + blockSize;
        const zL = (prefL[end] - prefL[start]) / blockSize;
        const zR = (prefR[end] - prefR[start]) / blockSize;
        const lufs = -0.691 + 10.0 * Math.log10(Math.max(1e-20, zL + zR));
        if (lufs > -70.0) {
          absBlocks.push({ zL, zR, lufs });
          sumZL_abs += zL;
          sumZR_abs += zR;
        }
      }
      if (absBlocks.length === 0) return -Infinity;

      const meanZL_abs = sumZL_abs / absBlocks.length;
      const meanZR_abs = sumZR_abs / absBlocks.length;
      const relGate = -0.691 + 10.0 * Math.log10(Math.max(1e-20, meanZL_abs + meanZR_abs)) - 10.0;

      let sumZL_rel = 0.0;
      let sumZR_rel = 0.0;
      let relCount = 0;
      for (let i = 0; i < absBlocks.length; i++) {
        if (absBlocks[i].lufs > relGate) {
          sumZL_rel += absBlocks[i].zL;
          sumZR_rel += absBlocks[i].zR;
          relCount++;
        }
      }
      if (relCount === 0) return -Infinity;

      const meanZL_rel = sumZL_rel / relCount;
      const meanZR_rel = sumZR_rel / relCount;
      return -0.691 + 10.0 * Math.log10(Math.max(1e-20, meanZL_rel + meanZR_rel));
    }

    async function getDecodedTrackBuffer(trackIdx) {
      const track = audioEngine.tracks[trackIdx];
      if (!track) return null;
      if (track.decodedBuffer) return track.decodedBuffer;
      if (track.decodePromise) return await track.decodePromise;

      const ctx = ensureAudioContextInitialized();
      track.decodePromise = (async () => {
        const arrBuf = await track.file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(arrBuf);
        track.decodedBuffer = decoded;
        return decoded;
      })();
      try {
        return await track.decodePromise;
      } finally {
        track.decodePromise = null;
      }
    }

    async function renderPresetAndMeasureLufs(decodedBuffer, presetObj) {
      const fs = decodedBuffer.sampleRate;
      const len = decodedBuffer.length;
      const offCtx = new OfflineAudioContext(2, len, fs);
      const offBrir = state.brirLoaded ? await prepareBrirConvolverBuffers(fs, offCtx) : null;
      const src = offCtx.createBufferSource();
      src.buffer = decodedBuffer;
      const branch = buildDspBranch(offCtx, offBrir, presetObj, 0.0);
      branch.output.gain.value = 1.0;
      src.connect(branch.input);
      branch.output.connect(offCtx.destination);
      src.start(0);
      const rendered = await offCtx.startRendering();
      let lufs = null;
      if (typeof computeIntegratedLufsInWorker === "function") {
        const chs = rendered.numberOfChannels > 1
          ? [rendered.getChannelData(0), rendered.getChannelData(1)]
          : [rendered.getChannelData(0)];
        lufs = await computeIntegratedLufsInWorker(chs, rendered.sampleRate);
      }
      if (lufs === null || lufs === undefined) lufs = computeIntegratedLufs(rendered);
      return { lufs, buffer: rendered };
    }

    function applyGainToAudioBuffer(audioBuffer, gainDb) {
      if (!audioBuffer || !isFinite(gainDb) || Math.abs(gainDb) <= 1e-5) return audioBuffer;
      const lin = Math.pow(10.0, gainDb / 20.0);
      for (let ch = 0; ch < audioBuffer.numberOfChannels; ch++) {
        const data = audioBuffer.getChannelData(ch);
        for (let i = 0; i < data.length; i++) {
          data[i] *= lin;
        }
      }
      return audioBuffer;
    }

    async function loudnessMatchMushraStimuli(onProgress = null) {
      if (!mushraState.referencePreset || !mushraState.stimuli.length) return false;
      const seq = ++mushraState.lufsMatchSeq;
      const badgeEl = document.getElementById("mushraStatusBadge");

      if (!audioEngine.trackLoaded || audioEngine.activeTrackIdx < 0) {
        mushraState.lufsMatched = false;
        mushraState.lufsMatching = false;
        return false;
      }

      const trackIdx = audioEngine.activeTrackIdx;
      const track = audioEngine.tracks[trackIdx];

      // Return cached equalized tracks & LUFS values immediately if already computed for this track
      const cachedForTrack = mushraState.trackCache[trackIdx];
      if (cachedForTrack && cachedForTrack.trackName === track.name && cachedForTrack.stimuli.length === mushraState.stimuli.length) {
        mushraState.refLufs = cachedForTrack.refLufs;
        mushraState.refCachedBuffer = cachedForTrack.refCachedBuffer;
        for (let i = 0; i < mushraState.stimuli.length; i++) {
          const s = mushraState.stimuli[i];
          const c = cachedForTrack.stimuli[i];
          s.lufsBeforeMatch = c.lufsBeforeMatch;
          s.lufsMatchGainDb = c.lufsMatchGainDb;
          s.lufsAfterMatch = c.lufsAfterMatch;
          s.cachedBuffer = c.cachedBuffer;
        }
        mushraState.lufsMatched = true;
        mushraState.lufsMatching = false;
        mushraState.lufsTrackName = track.name;
        if (badgeEl) {
          const audLabel = mushraState.auditionKey === "REF" ? "REF" : `Stimulus ${mushraState.auditionKey || "REF"}`;
          badgeEl.textContent = `Blind Test Active — Auditioning ${audLabel} | ITU-R BS.1770 Matched (${mushraState.refLufs.toFixed(1)} LUFS)`;
        }
        if (audioEngine.ctx) await rebuildAudioDspChain();
        if (mushraState.revealed) revealAndAnalyzeMushra();
        return true;
      }

      mushraState.lufsMatching = true;
      mushraState.lufsMatched = false;
      if (badgeEl) {
        badgeEl.textContent = `Measuring Integrated LUFS (ITU-R BS.1770) on "${track.name}"...`;
      }

      try {
        const decoded = await getDecodedTrackBuffer(trackIdx);
        if (seq !== mushraState.lufsMatchSeq || !decoded) return false;

        const totalSteps = 1 + mushraState.stimuli.length;
        if (onProgress) onProgress(0, totalSteps, "REF");
        if (badgeEl) badgeEl.textContent = `LUFS Matching (ITU-R BS.1770): 1/${totalSteps} (REF)...`;
        const refRes = await renderPresetAndMeasureLufs(decoded, mushraState.referencePreset);
        if (seq !== mushraState.lufsMatchSeq) return false;
        const refLufs = refRes.lufs;
        mushraState.refLufs = refLufs;
        mushraState.refCachedBuffer = refRes.buffer;
        if (onProgress) onProgress(1, totalSteps, "REF");

        // Renders are independent per stimulus and offline rendering is
        // deterministic, so batches render concurrently (verified
        // sample-identical); gains are still applied in stimulus order.
        const bytesPerRender = Math.max(1, decoded.length * decoded.numberOfChannels * 4);
        const batchSize = Math.max(1, Math.min(4, Math.floor((256 * 1024 * 1024) / bytesPerRender)));
        for (let start = 0; start < mushraState.stimuli.length; start += batchSize) {
          const batch = mushraState.stimuli.slice(start, start + batchSize);
          if (badgeEl) badgeEl.textContent = `LUFS Matching (ITU-R BS.1770): ${start + 2}/${totalSteps} (${batch[0].key})...`;
          const results = await Promise.all(batch.map((s) => renderPresetAndMeasureLufs(decoded, s.preset)));
          if (seq !== mushraState.lufsMatchSeq) return false;

          for (let k = 0; k < batch.length; k++) {
            const s = batch[k];
            const stimLufs = results[k].lufs;
            s.lufsBeforeMatch = stimLufs;
            if (isFinite(refLufs) && isFinite(stimLufs) && refLufs > -65 && stimLufs > -65) {
              s.lufsMatchGainDb = Math.max(-24, Math.min(24, refLufs - stimLufs));
              s.lufsAfterMatch = stimLufs + s.lufsMatchGainDb;
            } else {
              s.lufsMatchGainDb = 0.0;
              s.lufsAfterMatch = stimLufs;
            }
            s.cachedBuffer = applyGainToAudioBuffer(results[k].buffer, s.lufsMatchGainDb);
            if (onProgress) onProgress(start + k + 2, totalSteps, s.key);
          }
        }

        mushraState.trackCache[trackIdx] = {
          trackName: track.name,
          refLufs,
          refCachedBuffer: mushraState.refCachedBuffer,
          stimuli: mushraState.stimuli.map((s) => ({
            lufsBeforeMatch: s.lufsBeforeMatch,
            lufsMatchGainDb: s.lufsMatchGainDb,
            lufsAfterMatch: s.lufsAfterMatch,
            cachedBuffer: s.cachedBuffer
          }))
        };

        mushraState.lufsMatched = true;
        mushraState.lufsMatching = false;
        mushraState.lufsTrackName = track.name;
        if (badgeEl) {
          const audLabel = mushraState.auditionKey === "REF" ? "REF" : `Stimulus ${mushraState.auditionKey || "REF"}`;
          badgeEl.textContent = `Blind Test Active — Auditioning ${audLabel} | ITU-R BS.1770 Matched (${refLufs.toFixed(1)} LUFS)`;
        }

        if (audioEngine.ctx) await rebuildAudioDspChain();
        if (mushraState.revealed) revealAndAnalyzeMushra();
        return true;
      } catch (err) {
        if (seq !== mushraState.lufsMatchSeq) return false;
        mushraState.lufsMatching = false;
        console.warn("LUFS matching failed:", err);
        showToast(`LUFS matching error: ${err.message}`, "error");
        return false;
      }
    }

    function getMushraScoreBandLabel(score) {
      if (score >= 80) return { label: "Excellent", cls: "text-emerald-300" };
      if (score >= 60) return { label: "Good", cls: "text-sky-300" };
      if (score >= 40) return { label: "Fair", cls: "text-amber-300" };
      if (score >= 20) return { label: "Poor", cls: "text-orange-300" };
      return { label: "Bad", cls: "text-rose-300" };
    }

    function clonePresetClean(src) {
      if (!src) return { name: "MUSHRA Baseline", pipeline: [] };
      const c = JSON.parse(JSON.stringify(src));
      if (!Array.isArray(c.pipeline)) c.pipeline = [];
      return c;
    }

    function appendTuningSectionToPreset(presetObj, sectionTitle, bands) {
      presetObj.pipeline.push({
        name: "Section",
        enabled: true,
        parameters: { cm: sectionTitle }
      });
      const peq = { name: "15Band PEQ", enabled: true, parameters: { mg: 0 } };
      normalizePeqStageParameters(peq);
      bands.slice(0, 15).forEach((b, idx) => {
        peq.parameters[`e${idx}`] = true;
        peq.parameters[`t${idx}`] = b.t || "pk";
        peq.parameters[`f${idx}`] = b.f;
        peq.parameters[`g${idx}`] = b.g;
        peq.parameters[`q${idx}`] = b.q;
      });
      presetObj.pipeline.push(peq);
      return presetObj;
    }

    /**
     * Evaluates a candidate MUSHRA preset analytically against the current IEM + BRIR + APO chain
     * across 5 perceptual bands: Bass (20-200), Mids (200-2k), EarGain (2-3.5k), Presence (3.5-6.5k), Air (6.5-16k).
     */
    function analyzePresetMetrics(candidatePreset) {
      const fs = state.sampleRate || 48000;
      const N = 256;
      const evalIemL = createLogPchipInterpolator(state.iemPointsL);
      const evalIemR = createLogPchipInterpolator(state.iemPointsR);
      const arrL = new Float64Array(N);
      const arrR = new Float64Array(N);
      const freqs = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        const f = 20.0 * Math.pow(1000.0, i / (N - 1));
        freqs[i] = f;
        arrL[i] = evalIemL(f);
        arrR[i] = evalIemR(f);
      }

      if (candidatePreset?.pipeline) {
        let secOn = true;
        for (const st of candidatePreset.pipeline) {
          if (st.name === "Section") { secOn = st.enabled !== false; continue; }
          if (!st.enabled || !secOn) continue;
          const p = st.parameters || {};
          if (st.name === "Volume") {
            const vl = Number(p.vl) || 0;
            if (Math.abs(vl) > 1e-6) {
              for (let i = 0; i < N; i++) { arrL[i] += vl; arrR[i] += vl; }
            }
          } else if (st.name === "Tilt EQ") {
            const sl = Number(p.sl) || 0;
            const pivot = Math.max(1.0, Number(p.f0) || 1000.0);
            if (Math.abs(sl) > 1e-6) {
              const shelfFreqs = [28, 79, 224, 632, 1789, 5060, 14310];
              const shelfGainDb = Math.max(-24, Math.min(24, 1.5 * sl));
              const shelves = shelfFreqs.map((fc) => computeFirstOrderShelfCoeffs(fc, shelfGainDb, fs));
              let c1k = 0;
              for (const s of shelves) c1k += evalFirstOrderIirMagDb(s, 1000.0, fs);
              const trimDb = Math.max(-36, Math.min(36, sl * Math.log2(1000.0 / pivot) - c1k));
              for (let i = 0; i < N; i++) {
                let db = trimDb;
                for (const s of shelves) db += evalFirstOrderIirMagDb(s, freqs[i], fs);
                arrL[i] += db; arrR[i] += db;
              }
            }
          } else if (st.name === "15Band PEQ" || st.name === "PEQ") {
            const ch = st.channel === "L" || st.channel === "R" ? st.channel : "BOTH";
            const applyL = ch === "BOTH" || ch === "L";
            const applyR = ch === "BOTH" || ch === "R";
            const mg = Number(p.mg) || 0;
            if (mg !== 0) {
              for (let i = 0; i < N; i++) {
                if (applyL) arrL[i] += mg;
                if (applyR) arrR[i] += mg;
              }
            }
            for (let b = 0; b < 15; b++) {
              if (!p[`e${b}`]) continue;
              const t = (p[`t${b}`] || "pk").toLowerCase();
              const isNoGain = NON_GAIN_FILTER_TYPES.has(t);
              const gVal = isNoGain ? 0 : (Number(p[`g${b}`]) || 0);
              if (!isNoGain && Math.abs(gVal) < 1e-6) continue;
              const c = computeBiquadCoeffs(t, p[`f${b}`] || 1000, gVal, p[`q${b}`] || 1.0, fs);
              for (let i = 0; i < N; i++) {
                const w = (2.0 * Math.PI * freqs[i]) / fs;
                const db = 10.0 * fastLog10(Math.max(1e-30, evalBiquadMagSq(c, Math.cos(w), Math.sin(w), Math.cos(2 * w), Math.sin(2 * w))));
                if (applyL) arrL[i] += db;
                if (applyR) arrR[i] += db;
              }
            }
          }
        }
      }

      const irStage = candidatePreset?.pipeline?.find((s) => s.name === "IR Reverb");
      if (state.brirLoaded && state.brirGridSpectra && (!irStage || isPipelineStageEffectivelyEnabled(irStage, candidatePreset))) {
        const wet = Math.max(0, Math.min(1, state.dwPercent / 100.0));
        const dry = 1.0 - wet;
        const irWetDb = irStage?.parameters && typeof irStage.parameters.dw === "number" ? Math.max(-96, Math.min(12, irStage.parameters.dw)) : 0.0;
        const wetLin = wet * (irWetDb <= -96 ? 0.0 : Math.pow(10.0, irWetDb / 20.0));
        const sp = state.brirGridSpectra;
        const nSq = (state.brirNormLinear || 1.0) ** 2;
        for (let i = 0; i < N; i++) {
          const gIdx = Math.min(GRID_SIZE - 1, Math.round((i / (N - 1)) * (GRID_SIZE - 1)));
          const wL = (sp.LL.magSq[gIdx] + sp.RL.magSq[gIdx]) * nSq;
          const wR = (sp.RR.magSq[gIdx] + sp.LR.magSq[gIdx]) * nSq;
          arrL[i] += 10.0 * fastLog10(Math.max(1e-30, dry * dry + wetLin * wetLin * wL));
          arrR[i] += 10.0 * fastLog10(Math.max(1e-30, dry * dry + wetLin * wetLin * wR));
        }
      }

      let sL1k = 0, sR1k = 0, c1k = 0;
      for (let i = 0; i < N; i++) {
        if (freqs[i] >= 891 && freqs[i] <= 1122) {
          sL1k += arrL[i];
          sR1k += arrR[i];
          c1k++;
        }
      }
      const refL = c1k ? sL1k / c1k : 0;
      const refR = c1k ? sR1k / c1k : 0;
      const trim = state.offsetTrimDb || 0;

      const evalTarget = getActiveSpeakerTargetEvaluator();

      let sumSqErr = 0;
      let maxOver = 0, maxOverFreq = 0;
      let bassSum = 0, bassCnt = 0;
      let subBassSum = 0, subBassCnt = 0;
      let midBassSum = 0, midBassCnt = 0;
      let midSum = 0, midCnt = 0;
      let earSum = 0, earCnt = 0;
      let presSum = 0, presCnt = 0;
      let airSum = 0, airCnt = 0;
      const deltaFromMid = new Float64Array(N);

      for (let i = 0; i < N; i++) {
        const f = freqs[i];
        const yL = arrL[i] - (state.anchorMode === "raw" ? 0 : refL) + trim;
        const yR = arrR[i] - (state.anchorMode === "raw" ? 0 : refR) + trim;
        const avg = 0.5 * (yL + yR);
        const tgt = evalTarget(f);
        const diff = avg - tgt;
        sumSqErr += diff * diff;
        if (diff > maxOver) { maxOver = diff; maxOverFreq = f; }
        deltaFromMid[i] = diff;
        if (f <= 200) { bassSum += diff; bassCnt++; }
        if (f <= 85) { subBassSum += diff; subBassCnt++; }
        else if (f <= 200) { midBassSum += diff; midBassCnt++; }
        if (f > 200 && f <= 2000) { midSum += diff; midCnt++; }
        else if (f > 2000 && f <= 3500) { earSum += diff; earCnt++; }
        else if (f > 3500 && f <= 6500) { presSum += diff; presCnt++; }
        else if (f > 6500 && f <= 16000) { airSum += diff; airCnt++; }
      }

      return {
        freqs,
        deltaFromMid,
        targetRmseDb: Math.sqrt(sumSqErr / N),
        bassDelta: bassCnt ? bassSum / bassCnt : 0,
        subBassDelta: subBassCnt ? subBassSum / subBassCnt : 0,
        midBassDelta: midBassCnt ? midBassSum / midBassCnt : 0,
        midDelta: midCnt ? midSum / midCnt : 0,
        earDelta: earCnt ? earSum / earCnt : 0,
        presDelta: presCnt ? presSum / presCnt : 0,
        airDelta: airCnt ? airSum / airCnt : 0,
        maxOver,
        maxOverFreq
      };
    }

    function makeShelfBias(f, fc, gainDb, isHigh = false) {
      const ratio = isHigh ? f / fc : fc / f;
      return gainDb / (1.0 + Math.pow(Math.max(1e-4, ratio), -2.4));
    }

    function makeBellBias(f, f0, gainDb, q = 1.1) {
      const oct = Math.log2(Math.max(1e-4, f) / f0);
      const bw = 1.0 / Math.max(0.25, q);
      return gainDb * Math.exp(-0.5 * (oct / (0.65 * bw)) ** 2);
    }

    function buildBiasedAutoEqVariant(refPreset, name, biasFn) {
      state.preset = clonePresetClean(refPreset);
      streamlineMainCorrectionsToBounds({ targetBiasFn: biasFn, silent: true });
      const out = clonePresetClean(state.preset);
      out.name = name;
      return out;
    }

    /**
     * Generates 12 comprehensive MUSHRA variations (A-L) by re-solving the broad
     * Main Corrections filters directly toward distinct target curves/tilts/shelves
     * while strictly enforcing all Auto EQ exemptions (Q > 3.0 resonance peaks,
     * >= 4 kHz HpTF adjustments, >= 6 dB specific tweaks, and non-gain filters).
     */
    async function generateMushraVariations() {
      if (!audioEngine.trackLoaded || audioEngine.activeTrackIdx < 0) {
        showToast("Load an audio test track first so all stimuli can be ITU-R BS.1770 LUFS-matched before starting.", "warn");
        return;
      }
      if (mushraState.lufsMatching) return;
      const refPreset = clonePresetClean(state.preset);
      refPreset.name = `${refPreset.name || "Preset"} (Reference)`;
      const refMetrics = analyzePresetMetrics(refPreset);
      const savedPreset = clonePresetClean(state.preset);

      const peakFreq = refMetrics.maxOver > 1.0 && refMetrics.maxOverFreq >= 3500
        ? Math.round(Math.min(14000, refMetrics.maxOverFreq))
        : 7800;
      const peakCut = refMetrics.maxOver > 1.5
        ? -Math.min(5.0, Math.round(refMetrics.maxOver * 7) / 10)
        : -2.8;

      const specs = [
        {
          id: "ref",
          name: "Hidden Reference (Current Preset)",
          description: "Unmodified preloaded EffeTune preset + BRIR + APO chain.",
          preset: refPreset,
          profile: null
        },
        {
          id: "centered",
          name: "Bounds-Centered (Auto EQ)",
          description: "Broad Main Corrections solved to active speaker target (Q > 3.0 & ≥ 4 kHz HpTF preserved).",
          biasFn: null,
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "bass_sub",
          name: "Target: Sub-Bass Shelf (60 Hz, +2.6 dB)",
          description: "Re-solved broad EQ toward a 60 Hz sub-bass shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 60, 2.6, false),
          profile: { tilt: 0, bassDb: 2.6, bassFc: 60, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "bass_mid",
          name: "Target: Mid-Bass Shelf (145 Hz, +2.4 dB)",
          description: "Re-solved broad EQ toward a 145 Hz punchy mid-bass shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 145, 2.4, false),
          profile: { tilt: 0, bassDb: 2.4, bassFc: 145, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "tilt_warm",
          name: "Target: Warm Tilt (-0.6 dB/oct)",
          description: "Re-solved broad EQ to a -0.6 dB/oct downward tilted speaker target (HpTF/peaks preserved).",
          biasFn: (f) => -0.6 * Math.log2(f / 1000.0),
          profile: { tilt: -0.6, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "tilt_bright",
          name: "Target: Bright Tilt (+0.6 dB/oct)",
          description: "Re-solved broad EQ to a +0.6 dB/oct upward tilted speaker target (HpTF/peaks preserved).",
          biasFn: (f) => 0.6 * Math.log2(f / 1000.0),
          profile: { tilt: 0.6, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "upper_mid_fwd",
          name: "Target: Forward Upper-Mid (+2.0 dB @ 2.6k)",
          description: "Re-solved broad EQ with +2.0 dB vocal/ear-gain target (HpTF/peaks preserved).",
          biasFn: (f) => makeBellBias(f, 2600, 2.0, 1.1),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 2.0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "upper_mid_relax",
          name: "Target: Relaxed Upper-Mid (-2.0 dB @ 2.8k)",
          description: "Re-solved broad EQ with -2.0 dB relaxed pinna target (HpTF/peaks preserved).",
          biasFn: (f) => makeBellBias(f, 2800, -2.0, 1.1),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: -2.0, trebDb: 0, trebFc: 6500 }
        },
        {
          id: "treble_shelf_low",
          name: "Target: Smooth Treble Shelf (-2.2 dB @ 4.8k)",
          description: "Re-solved broad EQ toward a -2.2 dB lower-treble shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 4800, -2.2, true),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: -2.2, trebFc: 4800 }
        },
        {
          id: "treble_shelf_air",
          name: "Target: Extended Air Shelf (+2.5 dB @ 9k)",
          description: "Re-solved broad EQ toward a +2.5 dB upper-air shelf target (HpTF/peaks preserved).",
          biasFn: (f) => makeShelfBias(f, 9000, 2.5, true),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: 2.5, trebFc: 9000 }
        },
        {
          id: "peaks_tamed",
          name: `Target: Peak Tamed (${peakCut.toFixed(1)} dB @ ${(peakFreq / 1000).toFixed(1)}k)`,
          description: `Re-solved broad EQ with ${peakCut.toFixed(1)} dB suppression around ${peakFreq} Hz while keeping reference resonance filters.`,
          biasFn: (f) => makeBellBias(f, peakFreq, peakCut, 2.2),
          profile: { tilt: 0, bassDb: 0, bassFc: 95, upperMidDb: 0, trebDb: peakCut * 0.4, trebFc: peakFreq }
        }
      ];

      // Build each biased variant cleanly with Auto EQ exemptions
      const rawList = specs.map((sp) => {
        if (sp.preset) return sp;
        return {
          ...sp,
          preset: buildBiasedAutoEqVariant(refPreset, sp.name, sp.biasFn)
        };
      });

      // Restore user's live UI preset immediately
      state.preset = savedPreset;
      syncSlotCardVisuals();
      renderUtilityPipelineList();
      renderPeqWorkbench();
      recalculateAll();

      // 12. Anchor
      const anchorMode = document.getElementById("mushraAnchorMode").value;
      let anchorPreset;
      let anchorDesc;
      if (anchorMode === "dry") {
        anchorPreset = { name: "Dry Un-EQ'd Anchor", pipeline: [] };
        anchorDesc = "Dry un-equalized pass-through anchor (no EffeTune PEQ/reverb).";
      } else {
        const cutoff = anchorMode === "lp7000" ? 7000 : 3500;
        anchorPreset = clonePresetClean(refPreset);
        anchorPreset.name = `ITU Anchor (${cutoff / 1000} kHz LP)`;
        appendTuningSectionToPreset(anchorPreset, "MUSHRA ITU Anchor", [
          { t: "lp", f: cutoff, g: 0, q: 0.707 },
          { t: "pk", f: 1200, g: -3.2, q: 0.9 }
        ]);
        anchorDesc = `ITU-R BS.1534 bandwidth-limited (${cutoff} Hz LP + mid-scoop) low-anchor.`;
      }
      rawList.push({
        id: "anchor",
        name: anchorPreset.name,
        description: anchorDesc,
        preset: anchorPreset,
        profile: null
      });

      for (let i = rawList.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rawList[i], rawList[j]] = [rawList[j], rawList[i]];
      }

      const keys = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L"];
      mushraState.referencePreset = refPreset;
      mushraState.active = false;
      mushraState.revealed = false;
      mushraState.auditionKey = null;
      mushraState.refLufs = null;
      mushraState.refCachedBuffer = null;
      mushraState.lufsMatched = false;
      mushraState.trackCache = {};
      mushraState.stimuli = rawList.map((item, i) => ({
        key: keys[i],
        id: item.id,
        name: item.name,
        description: item.description,
        preset: item.preset,
        profile: item.profile,
        lufsBeforeMatch: null,
        lufsMatchGainDb: 0.0,
        lufsAfterMatch: null,
        cachedBuffer: null,
        score: 50
      }));

      const genBtn = document.getElementById("mushraGenerateBtn");
      const emptyState = document.getElementById("mushraEmptyState");
      const emptyTitle = document.getElementById("mushraEmptyTitle");
      const emptySub = document.getElementById("mushraEmptySub");
      const progWrap = document.getElementById("mushraPrepProgressWrap");
      const progBar = document.getElementById("mushraPrepProgressBar");
      const progText = document.getElementById("mushraPrepProgressText");

      genBtn.disabled = true;
      genBtn.textContent = "Calculating LUFS (0/13)...";
      emptyState.classList.remove("hidden");
      document.getElementById("mushraDeckGrid").classList.add("hidden");
      document.getElementById("mushraResultsPanel").classList.add("hidden");
      document.getElementById("mushraListenRefBtn").classList.add("hidden");
      document.getElementById("mushraRevealBtn").classList.add("hidden");
      document.getElementById("mushraExitAuditionBtn").classList.add("hidden");
      emptyTitle.textContent = "Rendering & Loudness-Matching All MUSHRA Stimuli...";
      emptySub.textContent = "Computing ITU-R BS.1770 integrated LUFS and caching equalized tracks before the blind test begins.";
      progWrap.classList.remove("hidden");
      progBar.style.width = "0%";
      progText.textContent = "0 / 13 profiles rendered & matched";

      const ok = await loudnessMatchMushraStimuli((done, total, label) => {
        const pct = Math.round((done / total) * 100);
        genBtn.textContent = `Calculating LUFS (${done}/${total})...`;
        progBar.style.width = `${pct}%`;
        progText.textContent = `${done} / ${total} profiles rendered & cached (${label})`;
      });

      genBtn.disabled = false;
      genBtn.textContent = "Generate & Shuffle Variations";
      progWrap.classList.add("hidden");

      if (!ok) {
        emptyTitle.textContent = "Ready to Generate MUSHRA Blind Variations";
        emptySub.textContent = "Load an audio track above (and optionally your EffeTune preset + compensated IEM FR + BRIR), then click Generate & Shuffle Variations. All 13 profiles will be rendered and ITU-R BS.1770 LUFS-matched before the test begins.";
        return;
      }

      mushraState.active = true;
      mushraState.auditionKey = "REF";
      emptyState.classList.add("hidden");
      document.getElementById("mushraDeckGrid").classList.remove("hidden");
      document.getElementById("mushraListenRefBtn").classList.remove("hidden");
      document.getElementById("mushraRevealBtn").classList.remove("hidden");
      document.getElementById("mushraExitAuditionBtn").classList.remove("hidden");
      document.getElementById("mushraStatusBadge").textContent = `Blind Test Active (12 Stimuli A–L) — Auditioning REF | ITU-R BS.1770 Matched (${mushraState.refLufs.toFixed(1)} LUFS)`;

      renderMushraDeck();
      if (audioEngine.ctx) await rebuildAudioDspChain();
      showToast(`All 12 stimuli rendered, cached & LUFS-matched to ${mushraState.refLufs.toFixed(2)} LUFS. Ready to begin!`, "success");
    }

