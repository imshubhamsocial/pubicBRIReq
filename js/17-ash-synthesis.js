    /**
     * ASH-Toolset binaural BRIR synthesis — 1:1 port of upstream
     * brir_generation.generate_integrated_brir (spatial_res 0) +
     * brir_export.export_brir true-stereo scaling, at native 44.1 kHz
     * (CN.FS / CN.N_FFT). The UI sample-rate select is the EXPORT rate:
     * upstream resamples only the final scaled/cropped true-stereo WAV.
     * Deviations (documented): custom room WAV/SOFA inputs and the
     * baked-in LF suppression of precompiled ASH NPY listeners for
     * anechoic spaces (upstream GUI rebuilds those from SOFA).
     */
    async function synthesizeAsh4chBrir() {
      const tStart = performance.now();
      const progWrap = document.getElementById("ashSynthProgressWrap");
      const progBar = document.getElementById("ashSynthProgressBar");
      const stageTxt = document.getElementById("ashSynthStageText");
      const timerTxt = document.getElementById("ashSynthTimerText");
      const synBtn = document.getElementById("ashSynthesizeBtn");
      const yieldUi = () => new Promise((r) => setTimeout(r, 0));
      const updateProg = async (pct, label) => {
        if (progWrap) progWrap.classList.remove("hidden");
        const sec = ((performance.now() - tStart) / 1000).toFixed(1);
        if (progBar) progBar.style.width = `${Math.min(100, Math.max(0, pct))}%`;
        if (stageTxt) stageTxt.textContent = label;
        if (timerTxt) timerTxt.textContent = `${sec}s (${Math.round(pct)}%)`;
        await yieldUi();
      };
      const db2mag = (v) => Math.pow(10.0, v / 20.0);
      const mag2db = (v) => 20.0 * Math.log10(Math.max(v, 1e-12));
      const fs = 44100; // CN.FS — upstream synthesis rate, always

      if (synBtn) synBtn.disabled = true;
      try {
        const exportFs = parseInt(document.getElementById("ashSampleRateSelect").value, 10) || 44100;
        const firLen = Math.max(256, Math.min(32768, parseInt(document.getElementById("advGeneralFirLen").value, 10) || 4096));
        const directGainDbRaw = parseFloat(document.getElementById("ashDirectGainSlider").value) || 0;
        const spkAngle = parseFloat(document.getElementById("ashSpeakerAngleSelect").value) || 30;
        const forceSym = document.getElementById("advForceSymmetry").value;
        const directPol = document.getElementById("advDirectPolarity").value;
        const lfNoiseSupp = document.getElementById("advLfNoiseSupp").checked;
        const suppCutoffHz = Math.max(20, Math.min(200, parseFloat(document.getElementById("advSuppCutoff").value) || 120));
        const zeroPhaseSupp = document.getElementById("advZeroPhaseSupp").checked;
        const earlyReflDelayRaw = parseFloat(document.getElementById("advEarlyReflDelay").value);
        const earlyReflDelayMs = Math.max(0, Math.min(20, isFinite(earlyReflDelayRaw) ? earlyReflDelayRaw : 0.5));
        const hrtfDfCalMode = document.getElementById("advDfCalib").value; // upstream hrtf_df_cal_mode
        const calibMethod = document.getElementById("advCalibMethod")?.value || "Min. Phase FIR - Enhanced";
        const calibFactor = Math.max(0, Math.min(1, parseFloat(document.getElementById("advCalibFactor").value) || 1.0));
        const calibSmoothN = Math.max(1, Math.min(48, parseInt(document.getElementById("advCalibSmoothN").value, 10) || 6));
        const calibLowHz = Math.max(5, Math.min(200, parseFloat(document.getElementById("advCalibLowHz").value) || 10));
        const calibHighHz = Math.max(5000, Math.min(24000, parseFloat(document.getElementById("advCalibHighHz").value) || 19500));
        const tailCropDb = parseFloat(document.getElementById("advTailCropDb").value) || -90.0;
        const maxOutLen = Math.max(1024, Math.min(524288, parseInt(document.getElementById("advMaxOutLen").value, 10) || 131072));
        const zeroPhaseLfExt = document.getElementById("advZeroPhaseLfExt").checked;
        const lfExt = document.getElementById("ashLfExtSelect").value;
        const lfXover = parseFloat(document.getElementById("ashLfXoverSlider").value) || 0;
        const roomTarget = document.getElementById("ashRoomTargetSelect").value;

        // ---- Ensure listener + room data are loaded for current selections
        await updateProg(3, "Loading listener HRTF dataset...");
        const lType = document.getElementById("ashListenerTypeSelect").value;
        if (lType !== "user_sofa") {
          const list = lType === "human" ? ashState.datasets.human : ashState.datasets.dummy;
          const dsId = document.getElementById("ashDatasetSelect").value;
          const ds = list.find((d) => d.id === dsId) || list[0];
          const lIdx = parseInt(document.getElementById("ashListenerSelect").value, 10);
          const listener = ds?.listeners?.[lIdx];
          const have = ashState.loadedListenerSofa;
          if (listener && (!have || !String(have.loadedListenerKey || "").startsWith(listener.id + "|"))) {
            await fetchSelectedListenerSofa();
          }
        }
        const sofa = ashState.loadedListenerSofa;
        if (!sofa) {
          showToast("No listener HRTF loaded — select a listener (or upload a .sofa) and generate again.", "error");
          return;
        }
        const selectedSpaceId = document.getElementById("ashSpaceSelect").value;
        if (!ashState.loadedRoomIr || ashState.loadedRoomIr.id !== selectedSpaceId) {
          await fetchSelectedRoomFile();
        }
        const room = ashState.loadedRoomIr || { id: "AS-148", name: "Anechoic Chamber - AS-148", rt60: 0, channels: null };
        const spaceRec = ashState.spaces.find((s) => s.id === selectedSpaceId) || null;
        const measRt60Ms = Math.round((room.rt60 || 0) * 1000);
        if (measRt60Ms > 0 && !room.channels && !room.sectors && !room.sofa) {
          showToast(`Room data for ${room.name} is unavailable (fetch failed?) — generation aborted.`, "error");
          return;
        }
        // Upstream: short mode if space in AC_SPACE_LIST_LOWRT60 else long mode
        const nFft = spaceRec && spaceRec.lowRt60 === false ? 131072 : 65536;
        const orderCrossover = (spaceRec && spaceRec.orderCrossover) || 9;
        const fadeStartMs = (spaceRec && spaceRec.fadeStart) || 0;

        // ---- Stage 1/2: HRIR grid dataset (upstream load_hrirs_list +
        // sofa_workflow_new_dataset). Anechoic spaces: upstream GUI disables
        // HRIR LF suppression for that generation (name contains "anechoic").
        await updateProg(8, "Stage 1/6: Building HRIR grid dataset (25x72)... ");
        const isAnechoicSpace = /anechoic/i.test(spaceRec?.name || room.name || "");
        const hrirPreprocessed = Boolean(sofa.ashPreprocessed);
        const lfSuppression = lfNoiseSupp && !isAnechoicSpace && !hrirPreprocessed;
        const built = await buildAshHrirGridDataset(sofa, {
          dirFixUi: document.getElementById("ashDirCorrectionSelect").value,
          lfSuppression,
          suppCutoffHz,
          suppZeroPhase: zeroPhaseSupp,
          preprocessed: hrirPreprocessed,
          onProgress: async (frac, label) => { await updateProg(8 + frac * 16, label); }
        });
        const grid = built.grid; // [25 elev][72 azim] {L,R} 256 smp @44100

        // Direct gain (round 2dp, clamp +-10 dB — CN.DIRECT_GAIN_MAX/MIN)
        let directGainDb = Math.round(directGainDbRaw * 100) / 100;
        directGainDb = Math.max(-10, Math.min(10, directGainDb));
        const directGainLin = db2mag(directGainDb);
        // Polarity: catalog flip already applied at fetch; net flip per mode
        const fetchFlipApplied = Boolean(sofa.catalogFlipApplied);
        let globalFlip = false;
        if (directPol === "Reversed" || directPol === "Invert") globalFlip = !fetchFlipApplied;
        else if (directPol === "Original") globalFlip = fetchFlipApplied;
        const gridScale = directGainLin * (globalFlip ? -1 : 1);
        if (gridScale !== 1) {
          for (let e = 0; e < grid.length; e++) for (let a = 0; a < grid[e].length; a++) {
            for (const arr of [grid[e][a].L, grid[e][a].R]) for (let i = 0; i < arr.length; i++) arr[i] *= gridScale;
          }
        }
        // Force symmetry — upstream in-place hemisphere copy semantics
        if (forceSym === "Mirror Left" || forceSym === "Mirror Right") {
          const totalAz = 72;
          for (let e = 0; e < grid.length; e++) {
            for (let azim = 0; azim < totalAz; azim++) {
              const active = forceSym === "Mirror Left" ? azim <= Math.trunc(totalAz / 2) : (azim >= Math.trunc(totalAz / 2) || azim === 0);
              if (!active) continue;
              let azMirror = totalAz - azim;
              if (azMirror === totalAz) azMirror = 0;
              for (let chan = 0; chan < 2; chan++) {
                const srcKey = chan === 0 ? "R" : "L";
                const dstKey = chan === 0 ? "L" : "R";
                grid[e][azim][dstKey] = new Float64Array(grid[e][azMirror][srcKey]);
              }
            }
          }
        }

        // ---- Room preparation: zero-pad to n_fft, normalize_brir_band,
        // fade window, early-reflection delay (upstream order).
        await updateProg(26, "Stage 3/6: Preparing reverberation data...");
        const fadeWin = buildAshFadeWindow(nFft, fadeStartMs, fs);
        const erDelaySmp = Math.trunc((earlyReflDelayMs / 1000) * fs);
        const applyFadeDelay = (ch) => {
          const out = new Float64Array(nFft);
          for (let i = erDelaySmp; i < nFft; i++) out[i] = (ch[i - erDelaySmp] || 0) * (i - erDelaySmp < fadeWin.length ? fadeWin[i - erDelaySmp] : 0);
          return out;
        };
        let sectorChs = null; // [nSec][2] of Float64Array(nFft), ASH NPY rooms
        let customRoomChs = null; // [4] for custom WAV/SOFA rooms (documented deviation)
        if (measRt60Ms > 0) {
          if (room.sectors && room.sectors.length) {
            sectorChs = room.sectors.map((pair) => pair.map((ch) => {
              const a = new Float64Array(nFft);
              const srcArr = ch.length && room.fs && room.fs !== fs ? resamplePolyAsh(ch, room.fs, fs) : ch;
              a.set(srcArr.subarray(0, Math.min(srcArr.length, nFft)));
              return a;
            }));
            normalizeBrirBandAsh(sectorChs.flat(), fs, nFft, 600, 1400, 10000);
            sectorChs = sectorChs.map((pair) => pair.map(applyFadeDelay));
          } else if (room.channels) {
            customRoomChs = [0, 1, 2, 3].map((c) => {
              const a = new Float64Array(nFft);
              const srcRaw = room.channels[c] || room.channels[0];
              const srcArr = srcRaw.length && room.fs && room.fs !== fs ? resamplePolyAsh(srcRaw, room.fs, fs) : srcRaw;
              a.set(srcArr.subarray(0, Math.min(srcArr.length, nFft)));
              return a;
            });
            normalizeBrirBandAsh(customRoomChs, fs, nFft, 600, 1400, 10000);
            customRoomChs = customRoomChs.map(applyFadeDelay);
          } else if (room.sofa) {
            const rs = room.sofa;
            const rsPos = rs.sourcePositions;
            const pickPair = (azDeg) => {
              const idx = sofaFindNearestDirectionAsh(rsPos, rs.nMeasurements, azDeg, 0, null);
              return [0, 1].map((c) => {
                const recIdx = Math.min(c, rs.nReceivers - 1);
                const raw = new Float64Array(rs.irLen);
                const base = (idx * rs.nReceivers + recIdx) * rs.irLen;
                for (let i = 0; i < rs.irLen; i++) raw[i] = Number(rs.irFlat[base + i]) || 0;
                return rs.fs !== fs ? resamplePolyAsh(raw, rs.fs, fs) : raw;
              });
            };
            const fl = pickPair(((spkAngle % 360) + 360) % 360);
            const fr = pickPair(((360 - (spkAngle % 360)) % 360 + 360) % 360);
            customRoomChs = [fl[0], fl[1], fr[0], fr[1]].map((ch) => {
              const a = new Float64Array(nFft);
              a.set(ch.subarray(0, Math.min(ch.length, nFft)));
              return a;
            });
            normalizeBrirBandAsh(customRoomChs, fs, nFft, 600, 1400, 10000);
            customRoomChs = customRoomChs.map(applyFadeDelay);
          }
        }

        // Raw (pre-LF-division) BRIR pair for one grid direction
        const rawDirBrir = (elevDeg, azDeg) => {
          const eIdx = Math.trunc((elevDeg + 60) / 5);
          const aIdx = Math.trunc(azDeg / 5);
          const cell = grid[eIdx][aIdx];
          const sigL = new Float64Array(nFft); sigL.set(cell.L);
          const sigR = new Float64Array(nFft); sigR.set(cell.R);
          if (sectorChs) {
            const sec = sectorChs[ashRoomSectorIdx(azDeg, sectorChs.length)];
            const sL = sec[0], sR = sec[1];
            for (let i = 0; i < nFft; i++) { sigL[i] += sL[i]; sigR[i] += sR[i]; }
          }
          return [sigL, sigR];
        };

        // ---- True-stereo channels (elev 0, FL=+angle / FR=-angle)
        await updateProg(34, "Stage 4/6: Integrating HRIRs and reverberation...");
        const flAzDeg = ((spkAngle % 360) + 360) % 360;
        const frAzDeg = ((360 - (spkAngle % 360)) % 360 + 360) % 360;
        const flAzIdx = Math.trunc(flAzDeg / 5) * 5;
        const frAzIdx = Math.trunc(frAzDeg / 5) * 5;
        let ts = [...rawDirBrir(0, flAzIdx), ...rawDirBrir(0, frAzIdx)];
        if (customRoomChs) for (let c = 0; c < 4; c++) for (let i = 0; i < nFft; i++) ts[c][i] += customRoomChs[c][i];

        // ---- LF level alignment (pre-division sample retained for sub align)
        const lfSamplePre = new Float64Array(ts[0]);
        let avgMagB = 1.0;
        {
          const magB = rfftMagnitudeAsh(lfSamplePre, nFft);
          const fb0 = Math.trunc((50 * nFft) / fs), fb1 = Math.trunc((180 * nFft) / fs);
          let sumB = 0, cntB = 0;
          for (let b = fb0; b < fb1 && b < magB.length; b++) { sumB += magB[b]; cntB++; }
          avgMagB = cntB ? sumB / cntB : 0;
          if (avgMagB > 0) for (let c = 0; c < 4; c++) for (let i = 0; i < nFft; i++) ts[c][i] /= avgMagB;
        }
        const invAvgB = avgMagB > 0 ? 1.0 / avgMagB : 1.0;

        // ---- LF-extension (sub) integration
        const fbFiltering = zeroPhaseLfExt || lfXover < 45;
        let subIr = null;
        let hpSos = null;
        if (lfXover >= 8 && lfExt !== "none") {
          const subChs = await fetchAshLfBrir(lfExt);
          if (subChs) {
            subIr = [new Float64Array(nFft), new Float64Array(nFft)];
            const avail = Math.min(65536, subChs[0].length); // upstream CN.N_FFT fill quirk
            subIr[0].set(subChs[0].subarray(0, avail));
            subIr[1].set(subChs[1].subarray(0, avail));
            await updateProg(46, "Stage 5/6: Aligning LF-extension BRIR...");
            subBrirAlignAsh(subIr, lfSamplePre, lfXover, orderCrossover, nFft);
            const lpSos = designButterworthSosAsh(lfXover, fs, fbFiltering ? Math.max(1, Math.trunc(orderCrossover / 2)) : orderCrossover, "lp");
            for (let c = 0; c < 2; c++) {
              subIr[c] = fbFiltering ? sosFiltfiltAsh(subIr[c], lpSos) : sosFilterAsh(subIr[c], lpSos);
              for (let i = 0; i < nFft; i++) subIr[c][i] *= fadeWin[i];
            }
            hpSos = designButterworthSosAsh(lfXover, fs, fbFiltering ? Math.max(1, Math.trunc(orderCrossover / 2)) : orderCrossover, "hp");
          } else {
            showToast("ASH LF-extension dataset unavailable (network); kept original room LF without crossover.", "warn");
          }
        }
        const subActive = Boolean(subIr);
        const applyLfStage = (sig, ear) => {
          let out = fbFiltering ? sosFiltfiltAsh(sig, hpSos) : sosFilterAsh(sig, hpSos);
          const subEar = subIr[ear];
          for (let i = 0; i < Math.min(out.length, subEar.length); i++) out[i] += subEar[i];
          return out;
        };
        if (subActive) for (let c = 0; c < 4; c++) ts[c] = applyLfStage(ts[c], c % 2);

        // ---- Crop length from the post-LF LL sample (upstream order)
        let cropSamples;
        {
          const sampleAbs = new Float64Array(ts[0].length);
          let pk = 0;
          for (let i = 0; i < sampleAbs.length; i++) { const a = Math.abs(ts[0][i]); sampleAbs[i] = a; if (a > pk) pk = a; }
          if (pk > 0) for (let i = 0; i < sampleAbs.length; i++) sampleAbs[i] /= pk * 2.0;
          cropSamples = getCropIndexRelativeAsh(sampleAbs, tailCropDb, 8000, 100);
          let outMax = measRt60Ms <= 0 ? 512 : measRt60Ms <= 400 ? 33075 : measRt60Ms <= 1250 ? 64500 : measRt60Ms <= 1500 ? 99225 : 127890;
          if (outMax > nFft) outMax = Math.max(nFft, 4000);
          if (cropSamples < 2000 || cropSamples > outMax) cropSamples = outMax;
          if (cropSamples > maxOutLen) cropSamples = maxOutLen;
        }

        // ---- Integrated DF calibration over the exact process grid
        await updateProg(58, "Stage 5/6: Integrated DF calibration (648-dir grid)...");
        const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
        const processElevs = [-60, -45, -30, -15, 0, 15, 30, 45, 60];
        const elevResults = [];
        for (let ei = 0; ei < processElevs.length; ei++) {
          const sumDb = new Float64Array(dfHalf);
          let count = 0;
          for (let az = 0; az < 360; az += 5) {
            const pair = rawDirBrir(processElevs[ei], az);
            for (let ear = 0; ear < 2; ear++) {
              let sig = pair[ear];
              if (invAvgB !== 1) for (let i = 0; i < nFft; i++) sig[i] *= invAvgB;
              if (subActive) sig = applyLfStage(sig, ear);
              const mag = rfftMagnitudeAsh(sig.subarray(0, Math.min(dfNf, sig.length)), dfNf);
              for (let b = 0; b < dfHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
              count++;
            }
            if (az % 90 === 85) await yieldUi();
          }
          const elevAvg = new Float64Array(dfHalf);
          if (count > 0) for (let b = 0; b < dfHalf; b++) elevAvg[b] = sumDb[b] / count;
          elevResults.push(elevAvg);
          await updateProg(58 + Math.round(14 * (ei / processElevs.length)), `Stage 5/6: DF calibration elevation ${processElevs[ei]}°...`);
        }
        const avgDbAll = new Float64Array(dfHalf);
        let numResultsAvg = 0;
        for (const res of elevResults) {
          let s = 0;
          for (let b = 0; b < dfHalf; b++) s += Math.abs(res[b]);
          if (s > 0) { numResultsAvg++; for (let b = 0; b < dfHalf; b++) avgDbAll[b] += res[b]; }
        }
        if (numResultsAvg > 0) for (let b = 0; b < dfHalf; b++) avgDbAll[b] /= numResultsAvg;
        const sortedDb = Float64Array.from(avgDbAll).sort((x, y) => x - y);
        const medianDb = sortedDb[dfHalf >> 1];
        for (let b = 0; b < dfHalf; b++) avgDbAll[b] = Math.min(medianDb + 40.0, Math.max(medianDb - 20.0, avgDbAll[b]));
        const avgMagDf = new Float64Array(dfHalf);
        for (let b = 0; b < dfHalf; b++) avgMagDf[b] = db2mag(avgDbAll[b]);
        const lvlDf = levelSpectrumEndsAsh(avgMagDf, calibLowHz, calibHighHz, dfNf, fs, calibSmoothN);
        let smDf = smoothGaussianOctaveAsh(lvlDf, dfNf, calibSmoothN);
        const ctf = built.ctf;
        if (ctf && ctf.adjDb) {
          for (let b = 0; b < dfHalf; b++) smDf[b] = db2mag(mag2db(smDf[b]) + ctf.adjDb[b] * 0.8);
        }
        const calibFactorUp = Math.max(0.05, calibFactor);
        const invDf = new Float64Array(dfHalf);
        for (let b = 0; b < dfHalf; b++) invDf[b] = db2mag(-mag2db(smDf[b]) * calibFactorUp);
        // HRIR CTF reversal modes (upstream hrtf_df_cal_mode)
        if (hrtfDfCalMode === "Retain Diffuse-field" || hrtfDfCalMode === "Retain and level spectrum ends") {
          const ctfDb = hrtfDfCalMode === "Retain Diffuse-field" ? (ctf && ctf.plainDb) : (ctf && ctf.leDb);
          if (ctfDb) {
            for (let b = 0; b < dfHalf; b++) invDf[b] = db2mag(mag2db(invDf[b]) + ctfDb[b]);
          } else {
            showToast("CTF retain mode needs a SOFA-built HRIR dataset (precompiled NPY has no CTF); using Enable Calibration.", "warn");
          }
        }
        const calibModeUp = calibMethod.includes("Simple") ? "simple" : "enhanced";
        let eqFilter = buildMinPhaseFilterAsh(invDf, dfNf, firLen, calibModeUp);
        const roomTargetFir = await fetchAshEqFir("room", roomTarget);
        const pinnaFir = await fetchAshEqFir("pinna", document.getElementById("ashDriverEarSelect").value);
        const elfFir = await fetchAshEqFir("elf", document.getElementById("ashLoudnessSelect").value);
        const lfCompFir = await fetchAshHpRolloffFir(document.getElementById("ashHpRolloffCheck").checked);
        for (const firPart of [roomTargetFir, pinnaFir, lfCompFir, elfFir]) {
          if (firPart && firPart.length > 1) eqFilter = convolveFft(eqFilter, firPart);
        }

        // ---- Apply EQ to true-stereo channels (upstream: convolve the
        // crop-length slice, crop to crop_samples)
        await updateProg(78, "Stage 6/6: Applying EQ chain & export scaling...");
        let tsEq = ts.map((ch) => {
          const conv = convolveFft(ch.subarray(0, cropSamples), eqFilter);
          const out = new Float64Array(cropSamples);
          out.set(conv.subarray(0, Math.min(cropSamples, conv.length)));
          return out;
        });
        // Legacy local-only room targets (not in upstream ROOM_TARGETS)
        const legacyEqBiquads = [];
        if (roomTarget === "bk1974") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 120, 2.5, 0.707, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -2.0, 0.45, fs));
        } else if (roomTarget === "tilt1db") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 250, 3.0, 0.45, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -3.0, 0.45, fs));
        }
        if (legacyEqBiquads.length > 0) {
          const tmp = new Float32Array(cropSamples);
          for (let c = 0; c < 4; c++) {
            for (const bq of legacyEqBiquads) {
              applyBiquadBuffer(tsEq[c], tmp, bq);
              for (let i = 0; i < cropSamples; i++) tsEq[c][i] = tmp[i];
            }
          }
        }

        // ---- max_amp over the exact post-process grid (upstream export)
        await updateProg(84, "Stage 6/6: Computing export peak over post grid...");
        let peakGlobal = 0;
        for (let c = 0; c < 4; c++) for (let i = 0; i < cropSamples; i++) {
          const a = Math.abs(tsEq[c][i]);
          if (a > peakGlobal) peakGlobal = a;
        }
        {
          const postAz = ashPostAzimuths();
          let dirCount = 0;
          for (const elevDeg of ASH_POST_ELEVS) {
            for (const azDeg of postAz) {
              const pair = rawDirBrir(elevDeg, azDeg);
              for (let ear = 0; ear < 2; ear++) {
                let sig = pair[ear];
                if (invAvgB !== 1) for (let i = 0; i < nFft; i++) sig[i] *= invAvgB;
                if (subActive) sig = applyLfStage(sig, ear);
                const conv = convolveFft(sig.subarray(0, cropSamples), eqFilter);
                const lim = Math.min(cropSamples, conv.length);
                for (let i = 0; i < lim; i++) {
                  const a = Math.abs(conv[i]);
                  if (a > peakGlobal) peakGlobal = a;
                }
              }
              dirCount++;
              if (dirCount % 24 === 0) await yieldUi();
            }
          }
          // Legacy local-target biquads also move peaks: recompute TS peak
          // after biquads (already included tsEq above).
        }
        if (!(peakGlobal > 0)) peakGlobal = 1e-12;

        // ---- Export scaling (upstream brir_export), float32, resample to UI rate
        const reductionGain = db2mag((10 - directGainDb) * -0.5);
        const exportScale = reductionGain / peakGlobal;
        let finalChs = tsEq.map((ch) => {
          const o = new Float32Array(cropSamples);
          for (let i = 0; i < cropSamples; i++) o[i] = ch[i] * exportScale;
          return o;
        });
        if (exportFs !== fs) {
          finalChs = finalChs.map((ch) => {
            const rs = resampleSignalExactLenAsh(Float64Array.from(ch), fs, exportFs);
            const o = new Float32Array(rs.length);
            o.set(rs);
            return o;
          });
        }

        state.sampleRate = exportFs;
        state.brirNumChannels = 4;
        state.brirLengthSamples = finalChs[0].length;
        state.brirRawChannels = finalChs;
        state.brirLoaded = true;
        state.brirExportScale = exportScale;
        state.brirMaxAmpEst = peakGlobal;
        state.brirAvgMagBLf = avgMagB;
        state.brirCropSamples = cropSamples;
        const lSel = document.getElementById("ashListenerSelect");
        const lName = document.getElementById("ashListenerTypeSelect").value === "user_sofa"
          ? (ashState.loadedListenerSofa?.name || "UserSOFA")
          : (lSel.options[lSel.selectedIndex]?.text || "HATS");
        state.brirFileName = `ASH_${room.name.replace(/[^a-z0-9]+/gi, "_")}_${lName.replace(/[^a-z0-9]+/gi, "_")}.wav`;
        audioEngine.brirBufferCacheKey = "";

        analyzeBrirSpectraAndTelemetry();
        syncSlotCardVisuals();
        recalculateAll();

        const elapsedSec = ((performance.now() - tStart) / 1000).toFixed(2);
        await updateProg(100, `Complete: ${room.name} (${finalChs[0].length.toLocaleString()} samples @ ${exportFs} Hz)`);
        if (timerTxt) timerTxt.textContent = `${elapsedSec}s (100%)`;
        showToast(`Synthesized 4ch True-Stereo BRIR in ${elapsedSec}s (${finalChs[0].length.toLocaleString()} samples @ ${exportFs} Hz).`, "success");
      } finally {
        if (synBtn) synBtn.disabled = false;
      }
    }

    function encode4chWavAndDownload(channels, sampleRate, fileName, bitFormat = "32f") {
      if (!channels || channels.length < 4 || !channels[0]?.length) {
        showToast("No 4-channel BRIR loaded or synthesized to export.", "warn");
        return;
      }

      const numFrames = channels[0].length;
      const numChannels = 4;
      const isFloat = bitFormat === "32f";
      const bitsPerSample = isFloat ? 32 : 24;
      const bytesPerSample = bitsPerSample >> 3;
      const blockAlign = numChannels * bytesPerSample;
      const dataSize = numFrames * blockAlign;
      const buffer = new ArrayBuffer(44 + dataSize);
      const view = new DataView(buffer);

      const writeStr = (off, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
      };

      writeStr(0, "RIFF");
      view.setUint32(4, 36 + dataSize, true);
      writeStr(8, "WAVE");
      writeStr(12, "fmt ");
      view.setUint32(16, 16, true);
      view.setUint16(20, isFloat ? 3 : 1, true); // 3 = IEEE Float, 1 = PCM
      view.setUint16(22, numChannels, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * blockAlign, true);
      view.setUint16(32, blockAlign, true);
      view.setUint16(34, bitsPerSample, true);
      writeStr(36, "data");
      view.setUint32(40, dataSize, true);

      let ptr = 44;
      for (let f = 0; f < numFrames; f++) {
        for (let c = 0; c < 4; c++) {
          const val = Math.max(-1.0, Math.min(1.0, channels[c][f] || 0.0));
          if (isFloat) {
            view.setFloat32(ptr, val, true);
            ptr += 4;
          } else {
            const iv = Math.round(val * 8388607.0);
            view.setUint8(ptr, iv & 0xff);
            view.setUint8(ptr + 1, (iv >> 8) & 0xff);
            view.setUint8(ptr + 2, (iv >> 16) & 0xff);
            ptr += 3;
          }
        }
      }

      const outName = fileName && fileName.toLowerCase().endsWith(".wav")
        ? fileName
        : `${fileName || "BRIR_True_Stereo_4ch"}.wav`;
      triggerDownload(new Blob([buffer], { type: "audio/wav" }), outName);
      showToast(`Exported 4ch True-Stereo BRIR: ${outName}`, "success");
    }

    // Populate curated ASH-Toolset rooms & listeners immediately on page load, then sync live GitHub catalog
    ashState.datasets = ASH_CURATED_DATASETS;
    populateAshSpaceSelect();
    populateAshDatasetSelect();
    fetchSelectedRoomFile();
    fetchAshCatalog(false).then(() => { fetchSelectedListenerSofa(); }).catch(() => {});

    // Wire ASH Toolset Dropdown Click / Focus Fetching & Controls
    ["ashSpaceSelect", "ashSpaceCategorySelect", "ashListenerTypeSelect", "ashDatasetSelect", "ashListenerSelect", "ashRoomTargetSelect", "ashDriverEarSelect", "ashLfExtSelect"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener("pointerdown", () => {
          if (!ashState.catalogLoaded && !ashState.catalogLoading) {
            fetchAshCatalog(false);
          }
        });
      }
    });

    document.getElementById("ashSyncCatalogBtn").addEventListener("click", () => fetchAshCatalog(true));
    document.getElementById("ashSpaceCategorySelect").addEventListener("change", populateAshSpaceSelect);
    document.getElementById("ashSpaceSelect").addEventListener("change", fetchSelectedRoomFile);
    document.getElementById("ashListenerTypeSelect").addEventListener("change", populateAshDatasetSelect);
    document.getElementById("ashDatasetSelect").addEventListener("change", populateAshListenerSelect);
    document.getElementById("ashListenerSelect").addEventListener("change", fetchSelectedListenerSofa);

    document.getElementById("ashDirectGainSlider").addEventListener("input", (e) => {
      const v = parseFloat(e.target.value) || 0;
      document.getElementById("ashDirectGainVal").textContent = `${v >= 0 ? "+" : ""}${v.toFixed(1)} dB`;
    });
    document.getElementById("ashLfXoverSlider").addEventListener("input", (e) => {
      document.getElementById("ashLfAutoCheck").checked = false;
      document.getElementById("ashLfXoverVal").textContent = `${e.target.value} Hz`;
    });

    document.getElementById("ashUserSofaInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const buf = await file.arrayBuffer();
        const sofa = await parseSofaArrayBuffer(buf, file.name);
        sofa.loadedListenerKey = `user|${file.name}`;
        sofa.loadedKind = "sofa";
        ashState.loadedListenerSofa = sofa;
        document.getElementById("ashListenerStatusPill").textContent = `User SOFA (${sofa.irLen} smp)`;
        document.getElementById("ashSofaMetaBox").textContent = `User SOFA: ${sofa.name} | ${sofa.nMeasurements} dirs × ${sofa.nReceivers} ears × ${sofa.irLen} smp @ ${sofa.fs} Hz`;
        showToast(`Loaded local listener SOFA: ${file.name}`, "success");
      } catch (err) {
        showToast(`SOFA parse error: ${err.message}`, "error");
      }
      e.target.value = "";
    });

    document.getElementById("ashCustomRoomInput").addEventListener("change", async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const buf = await file.arrayBuffer();
        if (file.name.toLowerCase().endsWith(".sofa")) {
          const sofa = await parseSofaArrayBuffer(buf, file.name);
          ashState.loadedRoomIr = { name: file.name, fs: sofa.fs, rt60: 0.4, sofa };
          document.getElementById("ashRoomStatusPill").textContent = `Custom SOFA (${sofa.nMeasurements} pts)`;
        } else {
          const wav = parseWavBuffer(buf);
          ashState.loadedRoomIr = { name: file.name, fs: wav.sampleRate, rt60: wav.numFrames / wav.sampleRate, channels: wav.fourCh };
          document.getElementById("ashRoomStatusPill").textContent = `Custom WAV (${wav.numFrames} smp)`;
        }
        showToast(`Loaded custom room IR: ${file.name}`, "success");
      } catch (err) {
        showToast(`Room IR error: ${err.message}`, "error");
      }
      e.target.value = "";
    });

    document.getElementById("ashSynthesizeBtn").addEventListener("click", synthesizeAsh4chBrir);

    document.getElementById("ashExport4chBtn").addEventListener("click", async () => {
      if (!state.brirLoaded || !state.brirRawChannels) {
        await synthesizeAsh4chBrir();
      }
      const fmt = document.getElementById("ashExportBitDepthSelect").value;
      encode4chWavAndDownload(state.brirRawChannels, state.sampleRate, state.brirFileName || "ASH_True_Stereo_4ch.wav", fmt);
    });

