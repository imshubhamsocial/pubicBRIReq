    /**
     * ASH-Toolset binaural BRIR synthesis following upstream
     * brir_generation.generate_integrated_brir() order:
     * 1) Listener HRTF extraction/resampling + symmetry/polarity
     * 2) HRIR diffuse-field EQ + Butterworth LF suppression (raw SOFA only;
     *    ASH NPY datasets have both baked in — see hrir_processing)
     * 4) Room integration: normalize_brir_band(600-1400 Hz), upstream fade
     *    window + early-reflection delay, direct HRIR addition (192-dir
     *    procedural room only as offline fallback for unmeasured spaces)
     * 5) LF level alignment (50-180 Hz LL mean), measured LFR sub-BRIR
     *    alignment + Butterworth crossover (per-space order_crossover),
     *    integrated DF calibration FIR convolved with upstream room-target /
     *    pinna-comp / roll-off-comp / ELF FIRs
     * 6) Upstream relative tail crop & Slot 3 4ch True-Stereo telemetry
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

      if (synBtn) synBtn.disabled = true;
      try {
        const fs = parseInt(document.getElementById("ashSampleRateSelect").value, 10) || 48000;
        const firLen = Math.max(256, Math.min(32768, parseInt(document.getElementById("advGeneralFirLen").value, 10) || 4096));
        const directGainDb = parseFloat(document.getElementById("ashDirectGainSlider").value) || 0;
        const dirCorrection = document.getElementById("ashDirCorrectionSelect").value;
        const spkAngle = parseFloat(document.getElementById("ashSpeakerAngleSelect").value) || 30;
        const forceSym = document.getElementById("advForceSymmetry").value;
        const directPol = document.getElementById("advDirectPolarity").value;
        const lfNoiseSupp = document.getElementById("advLfNoiseSupp").checked;
        const suppCutoffHz = Math.max(20, Math.min(200, parseFloat(document.getElementById("advSuppCutoff").value) || 120));
        const zeroPhaseSupp = document.getElementById("advZeroPhaseSupp").checked;
        const earlyReflDelayRaw = parseFloat(document.getElementById("advEarlyReflDelay").value);
        const earlyReflDelayMs = Math.max(0, Math.min(20, isFinite(earlyReflDelayRaw) ? earlyReflDelayRaw : 0.5));
        const dfCalibEnabled = document.getElementById("advDfCalib").value === "Enable Calibration";
        const calibMethod = document.getElementById("advCalibMethod")?.value || "Min. Phase FIR - Enhanced";
        const calibFactor = Math.max(0, Math.min(1, parseFloat(document.getElementById("advCalibFactor").value) || 1.0));
        const calibSmoothN = Math.max(1, Math.min(48, parseInt(document.getElementById("advCalibSmoothN").value, 10) || 6));
        const calibLowHz = Math.max(5, Math.min(200, parseFloat(document.getElementById("advCalibLowHz").value) || 10));
        const calibHighHz = Math.max(5000, Math.min(24000, parseFloat(document.getElementById("advCalibHighHz").value) || 19500));
        const tailCropDb = parseFloat(document.getElementById("advTailCropDb").value) || -90.0;
        const maxOutLen = Math.max(1024, Math.min(524288, parseInt(document.getElementById("advMaxOutLen").value, 10) || 131072));
        const zeroPhaseLfExt = document.getElementById("advZeroPhaseLfExt").checked;

        // Stage 1: Load & Resample 192-dir Mirror-Symmetric Spherical HRTF Grid
        await updateProg(8, "Stage 1/6: Loading & resampling 192-dir listener HRTF grid...");
        const gridDirs = generateFibonacciSphereDirections(192);
        const hrtfGrid = [];
        const hasSofa = Boolean(ashState.loadedListenerSofa);
        const lfExt = document.getElementById("ashLfExtSelect").value;
        const lfXover = parseFloat(document.getElementById("ashLfXoverSlider").value) || 0;
        const targetDirectPeakIdx = Math.round((60 / 48000) * fs);

        // Upstream polarity is a single global decision per dataset
        // (hrir_processing.get_polarity from hrtf_metadata flip_polarity,
        // applied to the whole HRIR set at load — see fetchSelectedListenerSofa).
        // "Auto Select" therefore applies no further per-array flip here;
        // "Reversed" (legacy "Invert"/"Positive") flips every HRIR together
        // so direct/room coherence is preserved.
        const fetchFlipApplied = hasSofa && Boolean(ashState.loadedListenerSofa.catalogFlipApplied);
        const globalFlip = directPol === "Reversed" || directPol === "Invert"
          ? !fetchFlipApplied
          : directPol === "Original"
            ? fetchFlipApplied
            : false;
        const fixPolarityAndAlign = (arr, targetPeakIdx = -1) => {
          let maxAbs = 0, peakVal = 0, peakIdx = 0;
          for (let i = 0; i < arr.length; i++) {
            const a = Math.abs(arr[i]);
            if (a > maxAbs) { maxAbs = a; peakVal = arr[i]; peakIdx = i; }
          }
          if (globalFlip) {
            for (let i = 0; i < arr.length; i++) arr[i] = -arr[i];
          }
          if (targetPeakIdx > 0 && peakIdx !== targetPeakIdx) {
            const shift = targetPeakIdx - peakIdx;
            const out = new Float64Array(Math.max(arr.length + Math.max(0, shift), targetPeakIdx + 256));
            for (let i = 0; i < arr.length; i++) {
              const dst = i + shift;
              if (dst >= 0 && dst < out.length) out[dst] = arr[i];
            }
            return out;
          }
          return arr;
        };

        const extractSofaDir = (azDeg, elDeg) => {
          const { nMeasurements, nReceivers, irLen, irFlat, sourcePositions, fs: sofaFs } = ashState.loadedListenerSofa;
          let bestIdx = 0, bestScore = Infinity;
          const normWant = ((azDeg % 360) + 360) % 360;
          if (sourcePositions && sourcePositions.length >= nMeasurements * 3) {
            for (let m = 0; m < nMeasurements; m++) {
              let az = Number(sourcePositions[m * 3]) || 0;
              const el = Number(sourcePositions[m * 3 + 1]) || 0;
              if (dirCorrection === "invert_az") az = -az;
              else if (dirCorrection === "rot_180") az += 180;
              else if (dirCorrection === "rot_90") az += 90;
              else if (dirCorrection === "rot_m90") az -= 90;
              const normAz = ((az % 360) + 360) % 360;
              let dAz = Math.abs(normAz - normWant);
              if (dAz > 180) dAz = 360 - dAz;
              const score = dAz + Math.abs(el - elDeg) * 1.5;
              if (score < bestScore) { bestScore = score; bestIdx = m; }
            }
          }
          const earL = dirCorrection === "swap_lr" ? 1 : 0;
          const earR = dirCorrection === "swap_lr" ? 0 : 1;
          const { delays, delayShape } = ashState.loadedListenerSofa;
          const slice = (eIdx) => {
            const recIdx = Math.min(eIdx, nReceivers - 1);
            let delaySmp = 0;
            if (delays && delays.length > 0) {
              if (delayShape && delayShape[0] >= nMeasurements) {
                delaySmp = Math.max(0, Math.round(Number(delays[bestIdx * nReceivers + recIdx]) || 0));
              } else {
                delaySmp = Math.max(0, Math.round(Number(delays[recIdx]) || 0));
              }
            }
            const raw = new Float64Array(irLen + delaySmp);
            const base = (bestIdx * nReceivers + recIdx) * irLen;
            for (let i = 0; i < irLen; i++) raw[i + delaySmp] = Number(irFlat[base + i]) || 0;
            return resampleIrSincAsh(raw, sofaFs, fs);
          };
          return { L: slice(earL), R: slice(earR) };
        };

        // Upstream shift_2d_impulse_response (sofa_dataset_transform):
        // shift each ear pair together so the earliest positive peak of the
        // 10 kHz low-passed pair lands at sample 58 (at 44.1 kHz).
        const lpSosShift = designButterworthSosAsh(10000, fs, 8, "lp");
        const shiftPairEarliestLpPeak = (pair) => {
          const lpL = sosFilterAsh(pair.L, lpSosShift);
          const lpR = sosFilterAsh(pair.R, lpSosShift);
          let earliest = Infinity;
          for (const arr of [lpL, lpR]) {
            let bi = 0;
            for (let i = 1; i < arr.length; i++) if (arr[i] > arr[bi]) bi = i;
            if (bi < earliest) earliest = bi;
          }
          const targetIdx = Math.min(Math.round((58 * fs) / 44100), Math.min(pair.L.length, pair.R.length) - 1);
          const shift = targetIdx - earliest;
          if (!shift || !isFinite(shift)) return pair;
          const shiftArr2 = (arr) => {
            const out = new Float64Array(arr.length);
            for (let i = 0; i < arr.length; i++) {
              const srcIdx = i - shift;
              out[i] = srcIdx >= 0 && srcIdx < arr.length ? arr[srcIdx] : 0;
            }
            return out;
          };
          pair.L = shiftArr2(pair.L);
          pair.R = shiftArr2(pair.R);
          return pair;
        };

        for (let k = 0; k < gridDirs.length; k++) {
          const d = gridDirs[k];
          const pair = hasSofa ? extractSofaDir(d.azDeg, d.elDeg) : buildAnalyticalHrir(d.azDeg, d.elDeg, fs, 512);
          if (forceSym === "Mirror Left") pair.R = new Float64Array(pair.L);
          else if (forceSym === "Mirror Right") pair.L = new Float64Array(pair.R);
          shiftPairEarliestLpPeak(pair);
          pair.L = fixPolarityAndAlign(pair.L, -1);
          pair.R = fixPolarityAndAlign(pair.R, -1);
          hrtfGrid.push(pair);
          if (k % 48 === 47) await yieldUi();
        }

        // Direct stereo speaker HRIRs (±spkAngle), aligned so ipsilateral peak sits at targetDirectPeakIdx (60 @ 48kHz)
        const directLeft = hasSofa ? extractSofaDir(spkAngle, 0) : buildAnalyticalHrir(spkAngle, 0, fs, 512);
        const directRight = hasSofa ? extractSofaDir(-spkAngle, 0) : buildAnalyticalHrir(-spkAngle, 0, fs, 512);
        if (forceSym === "Mirror Left") {
          directRight.R = new Float64Array(directLeft.L);
          directRight.L = new Float64Array(directLeft.R);
        } else if (forceSym === "Mirror Right") {
          directLeft.L = new Float64Array(directRight.R);
          directLeft.R = new Float64Array(directRight.L);
        }
        // Direct pairs get the same upstream shift_2d alignment as grid
        // HRIRs (replaces the former absolute-peak alignment).
        shiftPairEarliestLpPeak(directLeft);
        shiftPairEarliestLpPeak(directRight);
        directLeft.L = fixPolarityAndAlign(directLeft.L, -1);
        directLeft.R = fixPolarityAndAlign(directLeft.R, -1);
        directRight.L = fixPolarityAndAlign(directRight.L, -1);
        directRight.R = fixPolarityAndAlign(directRight.R, -1);

        // Normalize HRTF set to ASH-Toolset reference level (~0.472 direct peak, -6.5 dB mono-safe headroom)
        let maxDirectPeak = 1e-6;
        for (const arr of [directLeft.L, directRight.R]) {
          for (let i = 0; i < arr.length; i++) {
            const a = Math.abs(arr[i]);
            if (a > maxDirectPeak) maxDirectPeak = a;
          }
        }
        // SOFA-sourced HRIRs keep upstream absolute levels (raw SOFA is
        // renormalized by the Stage 2 DF EQ; pre-processed ASH NPY datasets
        // carry authoritative levels). Only the analytical fallback HRTFs
        // get peak normalization for sane absolute levels.
        const hrtfNormScale = hasSofa ? 1.0 : 0.386 / maxDirectPeak;
        const scaleArr = (arr, s) => { for (let i = 0; i < arr.length; i++) arr[i] *= s; };
        scaleArr(directLeft.L, hrtfNormScale);
        scaleArr(directLeft.R, hrtfNormScale);
        scaleArr(directRight.L, hrtfNormScale);
        scaleArr(directRight.R, hrtfNormScale);
        for (let k = 0; k < hrtfGrid.length; k++) {
          scaleArr(hrtfGrid[k].L, hrtfNormScale);
          scaleArr(hrtfGrid[k].R, hrtfNormScale);
        }

        // Stage 2 (upstream hrir_processing.sofo_workflow_new_dataset):
        // HRIR diffuse-field EQ + LF suppression, applied ONLY to raw SOFA
        // listeners. ASH repo NPY datasets already have both baked in
        // (ashPreprocessed), and the analytical fallback has no measured LF.
        const hrirPreprocessed = hasSofa && Boolean(ashState.loadedListenerSofa.ashPreprocessed);
        let hrirDfFirShared = null;
        if (hasSofa && !hrirPreprocessed) {
          await updateProg(22, "Stage 2/6: HRIR diffuse-field EQ (raw SOFA)...");
          const hrirFftSize = 65536; // upstream CN.N_FFT
          const hrirHalf = (hrirFftSize >> 1) + 1;
          const sumDb = new Float64Array(hrirHalf);
          let dbCount = 0;
          const accumDb = (arr) => {
            const mag = rfftMagnitudeAsh(arr, hrirFftSize);
            for (let b = 0; b < hrirHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
            dbCount++;
          };
          for (let k = 0; k < hrtfGrid.length; k++) {
            accumDb(hrtfGrid[k].L);
            accumDb(hrtfGrid[k].R);
            if (k % 48 === 47) await yieldUi();
          }
          accumDb(directLeft.L); accumDb(directLeft.R); accumDb(directRight.L); accumDb(directRight.R);
          const avgMag = new Float64Array(hrirHalf);
          for (let b = 0; b < hrirHalf; b++) avgMag[b] = Math.pow(10.0, (sumDb[b] / Math.max(1, dbCount)) / 20.0);
          // Upstream: level ends (120 Hz / 18.5 kHz), 1/6-octave Gaussian
          // smoothing, invert, 1024-tap min-phase FIR.
          const lvlMag = levelSpectrumEndsAsh(avgMag, 120, 18500, hrirFftSize, fs, 7);
          const smMag = smoothGaussianOctaveAsh(lvlMag, hrirFftSize, 6);
          const invMag = new Float64Array(hrirHalf);
          for (let b = 0; b < hrirHalf; b++) invMag[b] = 1.0 / Math.max(1e-12, smMag[b]);
          const hrirDfFir = buildMinPhaseFilterAsh(invMag, hrirFftSize, 1024, "enhanced");
          hrirDfFirShared = hrirDfFir;
          const applyFirKeepLen = (holder, keyName) => {
            const src = holder[keyName];
            const conv = convolveFft(src, hrirDfFir);
            const outNow = new Float64Array(src.length);
            outNow.set(conv.subarray(0, Math.min(src.length, conv.length)));
            holder[keyName] = outNow;
          };
          for (let k = 0; k < hrtfGrid.length; k++) {
            applyFirKeepLen(hrtfGrid[k], "L");
            applyFirKeepLen(hrtfGrid[k], "R");
            if (k % 32 === 31) await yieldUi();
          }
          applyFirKeepLen(directLeft, "L"); applyFirKeepLen(directLeft, "R");
          applyFirKeepLen(directRight, "L"); applyFirKeepLen(directRight, "R");

          // Upstream LF suppression: Butterworth HP (order 9) at the
          // suppression cutoff, forward-backward iff zero-phase enabled.
          if (lfNoiseSupp) {
            await updateProg(30, "Stage 2/6: HRIR LF suppression (Butterworth HP)...");
            const applyHpSupp = (holder, keyName) => {
              holder[keyName] = applyButterworthAsh(holder[keyName], suppCutoffHz, fs, 9, "hp", zeroPhaseSupp);
            };
            for (let k = 0; k < hrtfGrid.length; k++) {
              applyHpSupp(hrtfGrid[k], "L");
              applyHpSupp(hrtfGrid[k], "R");
              if (k % 32 === 31) await yieldUi();
            }
            applyHpSupp(directLeft, "L"); applyHpSupp(directLeft, "R");
            applyHpSupp(directRight, "L"); applyHpSupp(directRight, "R");
          }
        } else {
          await updateProg(22, hrirPreprocessed
            ? "Stage 2/6: HRIR dataset already DF-calibrated (ASH NPY)..."
            : "Stage 2/6: Analytical HRTF model (no SOFA processing)...");
        }

        // Stage 4: Acoustic Space Spherical-Grid Binaural Convolution
        const selectedSpaceId = document.getElementById("ashSpaceSelect").value;
        if (!ashState.loadedRoomIr || ashState.loadedRoomIr.id !== selectedSpaceId) {
          await fetchSelectedRoomFile();
        }
        if (!ashState.loadedRoomIr || ashState.loadedRoomIr.id !== selectedSpaceId) {
          const spMatch = ashState.spaces.find((s) => s.id === selectedSpaceId);
          if (spMatch) {
            ashState.loadedRoomIr = { id: spMatch.id, name: spMatch.name, fs, rt60: spMatch.rt60 || 0, channels: null };
          }
        }
        const room = ashState.loadedRoomIr || { id: "AS-148", name: "Anechoic Chamber - AS-148", rt60: 0, channels: null };
        const rt60 = room.rt60 || 0;
        // Upstream per-space metadata (reverberation_metadata_v3.csv):
        // crossover order, reverb fade start, low-RT60 FFT size class.
        const roomSpaceRec = ashState.spaces.find((s) => s.id === selectedSpaceId) || null;
        const roomOrderCrossover = (roomSpaceRec && roomSpaceRec.orderCrossover) || 9;
        const roomFadeStartMs = (roomSpaceRec && roomSpaceRec.fadeStart) || 0;
        const nFftUp = roomSpaceRec && roomSpaceRec.lowRt60 === false ? 131072 : 65536;
        const roomLen = rt60 <= 0.01
          ? Math.max(directLeft.L.length, directRight.R.length)
          : Math.min(maxOutLen, Math.max(directLeft.L.length, Math.round(rt60 * fs * 1.35)));

        const outChannels = [
          new Float64Array(roomLen),
          new Float64Array(roomLen),
          new Float64Array(roomLen),
          new Float64Array(roomLen)
        ];

        const directGainLin = Math.pow(10.0, directGainDb / 20.0);
        const addDirect = (dst, src) => {
          for (let i = 0; i < Math.min(dst.length, src.length); i++) dst[i] += src[i] * directGainLin;
        };
        addDirect(outChannels[0], directLeft.L);
        addDirect(outChannels[1], directLeft.R);
        addDirect(outChannels[2], directRight.L);
        addDirect(outChannels[3], directRight.R);

        // Prepared sector room IRs (ASH NPY only) retained for the
        // integrated DF-average pseudo-BRIR grid in Stage 5.
        let dfSectorChs = null;
        if (room.channels && room.channels[0]?.length > 0) {
          await updateProg(55, `Stage 4/6: Convolving ${room.name} WAV/NPY/SOFA with calibrated HRTFs...`);
          const erDelaySmp = Math.round((earlyReflDelayMs / 1000.0) * fs);
          const roomFs = room.fs || fs;
          const fadeWin = buildAshFadeWindow(nFftUp, roomFadeStartMs, fs);
          const applyFade = (ch) => {
            const faded = new Float64Array(ch.length);
            for (let i = 0; i < ch.length; i++) faded[i] = ch[i] * (i < fadeWin.length ? fadeWin[i] : 0);
            return faded;
          };
          let mainRoomChs;
          if (room.sectors && room.sectors.length) {
            // Upstream normalize_brir_band over ALL sector measurements of
            // the dataset, then fade; +-30 deg channels picked by sector.
            const secResampled = room.sectors.map((pair) => pair.map((ch) => (roomFs !== fs ? resampleIrSincAsh(ch, roomFs, fs) : new Float64Array(ch))));
            normalizeBrirBandAsh(secResampled.flat(), fs, nFftUp, 600, 1400, 10000);
            dfSectorChs = secResampled.map((pair) => pair.map(applyFade));
            const nSec = dfSectorChs.length;
            const liS = ashRoomSectorIdx(spkAngle, nSec), riS = ashRoomSectorIdx(-spkAngle, nSec);
            mainRoomChs = [dfSectorChs[liS][0], dfSectorChs[liS][1], dfSectorChs[riS][0], dfSectorChs[riS][1]];
          } else {
            const resampledChs = [];
            for (let c = 0; c < 4; c++) {
              const rawCh = room.channels[c] || room.channels[0];
              resampledChs.push(roomFs !== fs ? resampleIrSincAsh(rawCh, roomFs, fs) : new Float64Array(rawCh));
            }
            // Upstream normalize_brir_band(600-1400 Hz, first 10000 samples):
            // single global log-mean scalar over all room measurements, then
            // the upstream fade-out window and early-reflection delay. No
            // additional room high-pass (upstream applies none here).
            normalizeBrirBandAsh(resampledChs, fs, nFftUp, 600, 1400, 10000);
            mainRoomChs = resampledChs.map(applyFade);
          }
          for (let c = 0; c < 4; c++) {
            const rCh = mainRoomChs[c];
            const copyLen = Math.max(0, Math.min(rCh.length, roomLen - erDelaySmp));
            for (let i = 0; i < copyLen; i++) outChannels[c][i + erDelaySmp] += rCh[i];
          }
        } else if (rt60 > 0.01) {
          // 192-direction decorrelated spherical-grid FFT room convolution (corr ~0.02, zero mono ringing)
          const convFftSize = nextPowerOf2(roomLen + hrtfGrid[0].L.length);
          const accRe = [new Float64Array(convFftSize), new Float64Array(convFftSize), new Float64Array(convFftSize), new Float64Array(convFftSize)];
          const accIm = [new Float64Array(convFftSize), new Float64Array(convFftSize), new Float64Array(convFftSize), new Float64Array(convFftSize)];
          const erStart = Math.max(targetDirectPeakIdx, Math.round((earlyReflDelayMs / 1000.0) * fs));
          const decayRate = Math.log(1000.0) / Math.max(0.05, rt60);
          // Natural room air-absorption starting at ~11 kHz (preserves crisp 4-10 kHz room presence)
          const lpAlpha = Math.min(0.95, Math.max(0.25, (2 * Math.PI * 11000) / (fs + 2 * Math.PI * 11000)));
          const dirScale = 0.0116 / Math.sqrt(hrtfGrid.length / 24);
          const erGainBase = 0.0135 / Math.sqrt(hrtfGrid.length / 12);

          const rRe = new Float64Array(convFftSize);
          const rIm = new Float64Array(convFftSize);
          const hRe = new Float64Array(convFftSize);
          const hIm = new Float64Array(convFftSize);

          for (let k = 0; k < hrtfGrid.length; k++) {
            if (k % 16 === 0) {
              const pct = 42 + (k / hrtfGrid.length) * 32;
              await updateProg(pct, `Stage 4/6: Binauralizing ${room.name} (${k}/${hrtfGrid.length} spherical dirs)...`);
            }
            const d = gridDirs[k];
            for (let spk = 0; spk < 2; spk++) {
              rRe.fill(0); rIm.fill(0);
              const spkAz = spk === 0 ? spkAngle : -spkAngle;
              const azDiff = ((d.azDeg - spkAz + 540) % 360) - 180;
              // Independent per-direction seed so L/R early reflections & late tail are naturally decorrelated
              let seed = (k + 1) * 7919 + spk * 104729 + selectedSpaceId.length * 131;
              const nextRand = () => {
                seed = (seed * 1664525 + 1013904223) >>> 0;
                return (seed / 4294967296) * 2.0 - 1.0;
              };
              const dirWeight = 0.55 + 0.45 * Math.cos((azDiff * Math.PI) / 180);
              // Dense micro-cluster of 6 early reflections per direction (prevents sparse comb-filter ringing)
              for (let er = 0; er < 6; er++) {
                const erMs = 0.4 + Math.abs(nextRand()) * 42.0;
                const erTap = erStart + Math.round((erMs / 1000.0) * fs);
                if (erTap < roomLen) {
                  const erGain = nextRand() * erGainBase * Math.exp(-((erTap - erStart) / fs) * decayRate * 0.6);
                  rRe[erTap] += dirWeight * erGain;
                }
              }
              // Continuous diffuse Gaussian tail with progressive HF air damping
              let lp = 0;
              for (let i = erStart; i < roomLen; i++) {
                const w = (nextRand() + nextRand() + nextRand()) * 0.577;
                const t = (i - erStart) / fs;
                const dynAlpha = Math.max(0.14, lpAlpha * Math.exp(-t * 1.1));
                lp += dynAlpha * (w - lp);
                const env = Math.exp(-decayRate * t);
                rRe[i] += lp * env * dirScale * 0.72;
              }
              computeRadix2FFT(rRe, rIm);

              hRe.fill(0); hIm.fill(0);
              hRe.set(hrtfGrid[k].L.subarray(0, convFftSize));
              computeRadix2FFT(hRe, hIm);
              const chL = spk === 0 ? 0 : 2;
              for (let b = 0; b < convFftSize; b++) {
                accRe[chL][b] += rRe[b] * hRe[b] - rIm[b] * hIm[b];
                accIm[chL][b] += rRe[b] * hIm[b] + rIm[b] * hRe[b];
              }

              hRe.fill(0); hIm.fill(0);
              hRe.set(hrtfGrid[k].R.subarray(0, convFftSize));
              computeRadix2FFT(hRe, hIm);
              const chR = spk === 0 ? 1 : 3;
              for (let b = 0; b < convFftSize; b++) {
                accRe[chR][b] += rRe[b] * hRe[b] - rIm[b] * hIm[b];
                accIm[chR][b] += rRe[b] * hIm[b] + rIm[b] * hRe[b];
              }
            }
          }

          for (let c = 0; c < 4; c++) {
            computeRadix2IFFT(accRe[c], accIm[c]);
            const tail = accRe[c].subarray(0, roomLen);
            for (let i = 0; i < roomLen; i++) outChannels[c][i] += tail[i];
          }
        }

        // Stage 5 (upstream brir_generation: LF level alignment, LF-BRIR
        // integration, integrated DF calibration, FIR EQ chain). Upstream
        // forces forward-backward filtering below 45 Hz.
        await updateProg(82, "Stage 5/6: LF integration & integrated DF calibration...");
        const fbFiltering = zeroPhaseLfExt || lfXover < 45;

        // (a) Level-align the HF BRIR by the LL sample's mean magnitude at
        // 50-180 Hz (upstream divides every output by this scalar; the
        // pre-division sample is retained for sub alignment, as upstream).
        const lfSamplePre = new Float64Array(outChannels[0]);
        let avgMagBLf = 1.0;
        {
          const magB = rfftMagnitudeAsh(lfSamplePre, nFftUp);
          const fb0 = Math.floor((50 * nFftUp) / fs), fb1 = Math.floor((180 * nFftUp) / fs);
          let sumB = 0, cntB = 0;
          for (let b = fb0; b < fb1 && b < magB.length; b++) { sumB += magB[b]; cntB++; }
          avgMagBLf = cntB ? sumB / cntB : 0;
          if (avgMagBLf > 0) {
            for (let c = 0; c < 4; c++) for (let i = 0; i < outChannels[c].length; i++) outChannels[c][i] /= avgMagBLf;
          }
        }
        let dfSubUp = null;
        let dfSubActive = false;

        // (b) LF-extension integration with the real ASH LFR BRIRs:
        // sub_brir_align() level/polarity/shift alignment, Butterworth LP on
        // the sub, room fade window, Butterworth HP on the main BRIR, then
        // per-ear addition (L sub -> LL/RL, R sub -> LR/RR).
        if (lfExt !== "none" && lfXover >= 8) {
          const subChs = await fetchAshLfBrir(lfExt, fs);
          if (subChs) {
            let subUp = [new Float64Array(nFftUp), new Float64Array(nFftUp)];
            for (let c = 0; c < 2; c++) subUp[c].set(subChs[c].subarray(0, Math.min(nFftUp, subChs[c].length)));
            {
              const magS = rfftMagnitudeAsh(subUp[0], nFftUp);
              const sb0 = Math.floor((20 * nFftUp) / fs), sb1 = Math.floor((170 * nFftUp) / fs);
              let sumS = 0, cntS = 0;
              for (let b = sb0; b < sb1 && b < magS.length; b++) { sumS += magS[b]; cntS++; }
              const avgMagS = cntS ? sumS / cntS : 0;
              if (avgMagS > 0) for (let c = 0; c < 2; c++) for (let i = 0; i < nFftUp; i++) subUp[c][i] /= avgMagS;

              const brirLp = applyButterworthAsh(lfSamplePre, lfXover, fs, roomOrderCrossover, "lp", true);
              const subLp = applyButterworthAsh(subUp[0], lfXover, fs, roomOrderCrossover, "lp", true);
              const peakWindow = Math.max(1, Math.floor((fs / lfXover) * 0.95));
              const quota = Math.floor((1.05 * fs) / lfXover / 2);
              const minShift = Math.floor(-quota / 2 / 10) * 10;
              const maxShift = Math.ceil(quota / 2 / 10) * 10;
              const evalAlign = (pol) => {
                let bestOverall = -Infinity, bestShift = minShift;
                for (let sh = minShift; sh < maxShift; sh += 10) {
                  let best = 0;
                  for (let hop = 0; hop < 48; hop++) {
                    const start = hop * 25;
                    const end = Math.min(start + peakWindow, brirLp.length);
                    if (end <= start) continue;
                    let mx = -Infinity, mn = Infinity;
                    for (let i = start; i < end; i++) {
                      let si = (i - sh) % subLp.length;
                      if (si < 0) si += subLp.length;
                      const v = brirLp[i] + pol * subLp[si];
                      if (v > mx) mx = v;
                      if (v < mn) mn = v;
                    }
                    const pp = mx - mn;
                    if (pp > best) best = pp;
                  }
                  if (best > bestOverall) { bestOverall = best; bestShift = sh; }
                }
                return { best: bestOverall, shift: bestShift };
              };
              const resP = evalAlign(1), resN = evalAlign(-1);
              const usePos = resP.best >= resN.best;
              const chosenShift = usePos ? resP.shift : resN.shift;
              const chosenPol = usePos ? 1 : -1;
              for (let c = 0; c < 2; c++) {
                const src = subUp[c];
                const rolled = new Float64Array(nFftUp);
                for (let i = 0; i < nFftUp; i++) {
                  let si = (i - chosenShift) % nFftUp;
                  if (si < 0) si += nFftUp;
                  rolled[i] = src[si] * chosenPol;
                }
                if (chosenShift < 0) {
                  for (let i = nFftUp + chosenShift; i < nFftUp; i++) rolled[i] = 0;
                  for (let i = 0; i < Math.min(30, nFftUp); i++) rolled[i] *= hannWindowValue(60, i);
                }
                subUp[c] = rolled;
              }
            }
            const fadeWinSub = buildAshFadeWindow(nFftUp, roomFadeStartMs, fs);
            for (let c = 0; c < 2; c++) {
              subUp[c] = applyButterworthAsh(subUp[c], lfXover, fs, roomOrderCrossover, "lp", fbFiltering);
              for (let i = 0; i < nFftUp; i++) subUp[c][i] *= fadeWinSub[i];
            }
            dfSubUp = subUp;
            dfSubActive = true;
            for (let c = 0; c < 4; c++) {
              outChannels[c] = applyButterworthAsh(outChannels[c], lfXover, fs, roomOrderCrossover, "hp", fbFiltering);
              const subEar = subUp[c % 2];
              const addLen = Math.min(outChannels[c].length, subEar.length);
              for (let i = 0; i < addLen; i++) outChannels[c][i] += subEar[i];
            }
          } else {
            showToast("ASH LF-extension dataset unavailable (network); kept original room LF without crossover.", "warn");
          }
        }

        // (c) Tail-crop length from the pre-EQ LL sample (upstream order).
        let ashCropSamples;
        {
          const sampleAbs = new Float64Array(outChannels[0].length);
          let pk = 0;
          for (let i = 0; i < sampleAbs.length; i++) { const a = Math.abs(outChannels[0][i]); sampleAbs[i] = a; if (a > pk) pk = a; }
          if (pk > 0) for (let i = 0; i < sampleAbs.length; i++) sampleAbs[i] /= pk * 2.0;
          ashCropSamples = getCropIndexRelativeAsh(sampleAbs, tailCropDb, 8000, 100);
          const rt60ms = Math.round(rt60 * 1000);
          let outMax = rt60ms <= 0 ? 512 : rt60ms <= 400 ? 33075 : rt60ms <= 1250 ? 64500 : rt60ms <= 1500 ? 99225 : 127890;
          if (outMax > nFftUp) outMax = Math.max(nFftUp, 4000);
          if (ashCropSamples < 2000 || ashCropSamples > outMax) ashCropSamples = outMax;
          if (ashCropSamples > maxOutLen) ashCropSamples = maxOutLen;
        }

        // (d) Integrated DF calibration (dB-average over the 4 outputs,
        // median clip, level ends, Gaussian smoothing, inverted min-phase
        // FIR) convolved with the upstream room-target / pinna-comp /
        // roll-off-comp / ELF FIRs, then applied once to every channel.
        await updateProg(88, "Stage 5/6: Integrated DF calibration & ASH EQ FIR chain...");
        const roomTarget = document.getElementById("ashRoomTargetSelect").value;
        let eqFilter = new Float64Array([1.0]);
        if (dfCalibEnabled) {
          const dfNf = 65536;
          const dfHalf = (dfNf >> 1) + 1;
          const sumDb = new Float64Array(dfHalf);
          let dfDbCount = 0;
          // Upstream calc_eq_for_brirs averages in dB over ALL processed
          // directions/channels of the full BRIR array — not just the four
          // +-30 deg outputs (averaging only those would wrongly flatten
          // their directional pinna features). Reconstruct pseudo-BRIR
          // spectra over the spherical grid: HRIR(dir)*directGain + sector
          // room (ASH NPY rooms), scaled by the LF-division scalar, with
          // the HP crossover and per-ear sub applied in the frequency
          // domain (magnitude-accurate for the dB average).
          const subFft = dfSubActive && dfSubUp ? [0, 1].map((ear) => {
            const re = new Float64Array(dfNf), im = new Float64Array(dfNf);
            re.set(dfSubUp[ear].subarray(0, Math.min(dfNf, dfSubUp[ear].length)));
            computeRadix2FFT(re, im);
            return { re, im };
          }) : null;
          const accumPseudo = (hrirArr, roomArr, ear, weight = 1) => {
            const re = new Float64Array(dfNf), im = new Float64Array(dfNf);
            const lim = Math.min(dfNf, Math.max(hrirArr.length, roomArr ? roomArr.length : 0));
            for (let i = 0; i < lim; i++) {
              re[i] = (hrirArr[i] || 0) * directGainLin + (roomArr ? (roomArr[i] || 0) : 0);
            }
            computeRadix2FFT(re, im);
            const invAvg = avgMagBLf > 0 ? 1.0 / avgMagBLf : 1.0;
            if (subFft) {
              for (let k = 0; k < dfNf; k++) {
                const bin = k <= (dfNf >> 1) ? k : dfNf - k;
                const freq = (bin * fs) / dfNf;
                let mask = butterworthFiltfiltMask(freq, lfXover, fs, roomOrderCrossover, "hp");
                if (!fbFiltering) mask = Math.sqrt(butterworthFiltfiltMask(freq, lfXover, fs, roomOrderCrossover * 2, "hp"));
                re[k] = re[k] * invAvg * mask + subFft[ear].re[k];
                im[k] = im[k] * invAvg * mask + subFft[ear].im[k];
              }
            } else if (invAvg !== 1.0) {
              for (let k = 0; k < dfNf; k++) { re[k] *= invAvg; im[k] *= invAvg; }
            }
            for (let b = 0; b < dfHalf; b++) sumDb[b] += weight * 20.0 * Math.log10(Math.max(Math.hypot(re[b], im[b]), 1e-12));
            dfDbCount += weight;
          };
          const nSecDf = dfSectorChs ? dfSectorChs.length : 0;
          // Upstream process set (spatial_res 0, variant 0): elevations
          // -60..60 step 15 deg, all azimuths step 5 deg. Reweight the
          // fibonacci grid so each elevation band carries equal total
          // weight, matching that elevation-uniform average.
          const dfElevBands = [-60, -45, -30, -15, 0, 15, 30, 45, 60];
          const bandCounts = new Array(dfElevBands.length).fill(0);
          const dirBand = gridDirs.map((d) => {
            let best = -1, bd = Infinity;
            for (let bi = 0; bi < dfElevBands.length; bi++) {
              const dd = Math.abs(d.elDeg - dfElevBands[bi]);
              if (dd < bd) { bd = dd; best = bi; }
            }
            if (bd <= 7.5) bandCounts[best]++;
            return bd <= 7.5 ? best : -1;
          });
          for (let k = 0; k < hrtfGrid.length; k++) {
            const bi = dirBand[k];
            if (bi < 0) continue;
            const wBand = 72 / Math.max(1, bandCounts[bi]);
            const dAz = gridDirs[k].azDeg;
            const az360 = dAz < 0 ? dAz + 360 : dAz;
            const sec = nSecDf ? ashRoomSectorIdx(az360, nSecDf) : -1;
            accumPseudo(hrtfGrid[k].L, sec >= 0 ? dfSectorChs[sec][0] : null, 0, wBand);
            accumPseudo(hrtfGrid[k].R, sec >= 0 ? dfSectorChs[sec][1] : null, 1, wBand);
            if (k % 32 === 31) await yieldUi();
          }
          if (dfDbCount < 2) {
            for (let c = 0; c < 4; c++) {
              const mag = rfftMagnitudeAsh(outChannels[c], dfNf);
              for (let b = 0; b < dfHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
            }
            dfDbCount = 4;
          }
          const avgDb = new Float64Array(dfHalf);
          for (let b = 0; b < dfHalf; b++) avgDb[b] = sumDb[b] / Math.max(1, dfDbCount);
          const sortedDb = Float64Array.from(avgDb).sort();
          const medianDb = sortedDb[dfHalf >> 1];
          for (let b = 0; b < dfHalf; b++) avgDb[b] = Math.min(medianDb + 40.0, Math.max(medianDb - 20.0, avgDb[b]));
          const avgMagDf = new Float64Array(dfHalf);
          for (let b = 0; b < dfHalf; b++) avgMagDf[b] = Math.pow(10.0, avgDb[b] / 20.0);
          const lvlDf = levelSpectrumEndsAsh(avgMagDf, calibLowHz, calibHighHz, dfNf, fs, calibSmoothN);
          const smDf = smoothGaussianOctaveAsh(lvlDf, dfNf, calibSmoothN);
          const factorUp = Math.max(0.05, calibFactor);
          const invDf = new Float64Array(dfHalf);
          for (let b = 0; b < dfHalf; b++) invDf[b] = Math.pow(Math.max(1e-12, smDf[b]), -factorUp);
          const calibModeUp = calibMethod.includes("Simple") ? "simple" : calibMethod.includes("Linear") ? "linear" : "enhanced";
          eqFilter = buildMinPhaseFilterAsh(invDf, dfNf, firLen, calibModeUp);
        }
        const roomTargetFir = await fetchAshEqFir("room", roomTarget, fs);
        const pinnaFir = await fetchAshEqFir("pinna", document.getElementById("ashDriverEarSelect").value, fs);
        const elfFir = await fetchAshEqFir("elf", document.getElementById("ashLoudnessSelect").value, fs);
        const lfCompFir = await fetchAshHpRolloffFir(document.getElementById("ashHpRolloffCheck").checked, fs);
        for (const firPart of [roomTargetFir, pinnaFir, lfCompFir, elfFir]) {
          if (firPart && firPart.length > 1) eqFilter = convolveFft(eqFilter, firPart);
        }
        for (let c = 0; c < 4; c++) {
          const conv = convolveFft(outChannels[c], eqFilter);
          outChannels[c].set(conv.subarray(0, Math.min(outChannels[c].length, conv.length)));
        }
        // Legacy local-only room targets (not in upstream ROOM_TARGETS).
        const legacyEqBiquads = [];
        if (roomTarget === "bk1974") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 120, 2.5, 0.707, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -2.0, 0.45, fs));
        } else if (roomTarget === "tilt1db") {
          legacyEqBiquads.push(computeBiquadCoeffs("ls", 250, 3.0, 0.45, fs));
          legacyEqBiquads.push(computeBiquadCoeffs("hs", 4000, -3.0, 0.45, fs));
        }
        if (legacyEqBiquads.length > 0) {
          const tmp = new Float32Array(roomLen);
          for (let c = 0; c < 4; c++) {
            for (const bq of legacyEqBiquads) {
              applyBiquadBuffer(outChannels[c], tmp, bq);
              for (let i = 0; i < roomLen; i++) outChannels[c][i] = tmp[i];
            }
          }
        }

        // Stage 6 (upstream crop/finalise + brir_export scaling): crop to
        // the pre-EQ crop length, then apply the upstream export gain
        // reduction_gain / max_amp over the whole generated array, with
        // reduction_gain_db = (DIRECT_GAIN_MAX(10) - directGainDb) * -1/2.
        // (Upstream max_amp spans all directions; here the four true-stereo
        // channels, whose ipsilateral peaks approach the global maximum.)
        await updateProg(94, `Stage 6/6: Cropping tail (${tailCropDb} dB) & analyzing 4ch BRIR...`);
        let peakGlobal = 1e-12;
        for (let c = 0; c < 4; c++) {
          for (let i = 0; i < outChannels[c].length; i++) {
            const a = Math.abs(outChannels[c][i]);
            if (a > peakGlobal) peakGlobal = a;
          }
        }
        // Upstream max_amp spans ALL processed directions, where side
        // directions at elev ~+-30 deg peak well above the +-30 deg stereo
        // channels. Estimate it from time-domain pseudo-BRIR peaks over the
        // spherical grid (HRIR*{#directGain} + sector room, LF-division
        // scalar, per-ear sub; HP/EQ FIRs neglected — peak estimate only).
        {
          const invAvg6 = avgMagBLf > 0 ? 1.0 / avgMagBLf : 1.0;
          const nSec6 = dfSectorChs ? dfSectorChs.length : 0;
          const outPeakPre = peakGlobal;
          const peakCandidates = [];
          const pseudoPeak = (hrirArr, roomArr, ear) => {
            const lim = Math.min(roomLen, Math.max(hrirArr.length, roomArr ? roomArr.length : 0, dfSubActive && dfSubUp ? dfSubUp[ear].length : 0));
            let pk = 0;
            for (let i = 0; i < lim; i++) {
              const v = ((hrirArr[i] || 0) * directGainLin + (roomArr ? (roomArr[i] || 0) : 0)) * invAvg6 + (dfSubActive && dfSubUp ? (dfSubUp[ear][i] || 0) : 0);
              const a = Math.abs(v);
              if (a > pk) pk = a;
            }
            peakCandidates.push({ pk, hrirArr, roomArr, ear });
            return pk;
          };
          for (let k = 0; k < hrtfGrid.length; k++) {
            const dAz = gridDirs[k].azDeg;
            const az360 = dAz < 0 ? dAz + 360 : dAz;
            const sec = nSec6 ? ashRoomSectorIdx(az360, nSec6) : -1;
            pseudoPeak(hrtfGrid[k].L, sec >= 0 ? dfSectorChs[sec][0] : null, 0, false);
            pseudoPeak(hrtfGrid[k].R, sec >= 0 ? dfSectorChs[sec][1] : null, 1, false);
          }
          const liS6 = nSec6 ? ashRoomSectorIdx(spkAngle, nSec6) : -1;
          const riS6 = nSec6 ? ashRoomSectorIdx(-spkAngle, nSec6) : -1;
          pseudoPeak(directLeft.L, liS6 >= 0 ? dfSectorChs[liS6][0] : null, 0, true);
          pseudoPeak(directLeft.R, liS6 >= 0 ? dfSectorChs[liS6][1] : null, 1, true);
          pseudoPeak(directRight.L, riS6 >= 0 ? dfSectorChs[riS6][0] : null, 0, true);
          pseudoPeak(directRight.R, riS6 >= 0 ? dfSectorChs[riS6][1] : null, 1, true);
          // Denser sampling of the likely global-peak region (upstream
          // process elevations x azimuths step 5 deg) for max_amp.
          {
            const extraElevs = [-30, -15, 0, 15, 30];
            for (const el of extraElevs) {
              for (let az = 0; az < 360; az += 5) {
                const azSigned = az > 180 ? az - 360 : az;
                let pair;
                try {
                  pair = hasSofa ? extractSofaDir(azSigned, el) : buildAnalyticalHrir(azSigned, el, fs, 512);
                } catch (_) { continue; }
                shiftPairEarliestLpPeak(pair);
                pair.L = fixPolarityAndAlign(pair.L, -1);
                pair.R = fixPolarityAndAlign(pair.R, -1);
                if (hasSofa && !hrirPreprocessed && hrirDfFirShared) {
                  for (const keyName of ["L", "R"]) {
                    const conv = convolveFft(pair[keyName], hrirDfFirShared);
                    const kept = new Float64Array(pair[keyName].length);
                    kept.set(conv.subarray(0, Math.min(pair[keyName].length, conv.length)));
                    pair[keyName] = kept;
                  }
                  if (lfNoiseSupp) {
                    pair.L = applyButterworthAsh(pair.L, suppCutoffHz, fs, 9, "hp", zeroPhaseSupp);
                    pair.R = applyButterworthAsh(pair.R, suppCutoffHz, fs, 9, "hp", zeroPhaseSupp);
                  }
                }
                const secX = nSec6 ? ashRoomSectorIdx(az, nSec6) : -1;
                pseudoPeak(pair.L, secX >= 0 ? dfSectorChs[secX][0] : null, 0, false);
                pseudoPeak(pair.R, secX >= 0 ? dfSectorChs[secX][1] : null, 1, false);
              }
              await yieldUi();
            }
          }
          // Refine the estimate exactly for the strongest candidates:
          // build their pseudo-BRIR series and convolve with the actual EQ
          // FIR chain, then take the true peak (HP crossover neglected in
          // the pseudo series — negligible for peak estimation).
          peakCandidates.sort((a, b) => b.pk - a.pk);
          for (const cand of peakCandidates.slice(0, 16)) {
            const lim = Math.min(roomLen, Math.max(cand.hrirArr.length, cand.roomArr ? cand.roomArr.length : 0, dfSubActive && dfSubUp ? dfSubUp[cand.ear].length : 0));
            const series = new Float64Array(lim);
            for (let i = 0; i < lim; i++) {
              series[i] = ((cand.hrirArr[i] || 0) * directGainLin + (cand.roomArr ? (cand.roomArr[i] || 0) : 0)) * invAvg6 + (dfSubActive && dfSubUp ? (dfSubUp[cand.ear][i] || 0) : 0);
            }
            const hpSeries = dfSubActive ? applyButterworthAsh(series, lfXover, fs, roomOrderCrossover, "hp", fbFiltering) : series;
            const conv = convolveFft(hpSeries, eqFilter);
            const convLim = Math.min(roomLen, conv.length);
            for (let i = 0; i < convLim; i++) {
              const a = Math.abs(conv[i]);
              if (a > peakGlobal) peakGlobal = a;
            }
          }
          if (outPeakPre > peakGlobal) peakGlobal = outPeakPre;
          state.brirExportScale = Math.pow(10.0, (((10 - directGainDb) * -0.5)) / 20.0) / peakGlobal;
          state.brirMaxAmpEst = peakGlobal;
          state.brirAvgMagBLf = avgMagBLf;
        }
        const reductionGain = Math.pow(10.0, (((10 - directGainDb) * -0.5)) / 20.0);
        const exportScale = reductionGain / peakGlobal;
        for (let c = 0; c < 4; c++) for (let i = 0; i < outChannels[c].length; i++) outChannels[c][i] *= exportScale;
        const finalLen = Math.max(1, Math.min(roomLen, ashCropSamples));
        const trimmedChannels = outChannels.map((ch) => ch.slice(0, finalLen));

        state.sampleRate = fs;
        state.brirNumChannels = 4;
        state.brirLengthSamples = finalLen;
        state.brirRawChannels = trimmedChannels;
        state.brirLoaded = true;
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
        await updateProg(100, `Complete: ${room.name} (${finalLen.toLocaleString()} samples @ ${fs} Hz)`);
        if (timerTxt) timerTxt.textContent = `${elapsedSec}s (100%)`;
        showToast(`Synthesized 4ch True-Stereo BRIR in ${elapsedSec}s (${finalLen.toLocaleString()} samples @ ${fs} Hz).`, "success");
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
    fetchAshCatalog(false);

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

    document.getElementById("exportBrirWavBtn").addEventListener("click", () => {
      const fmt = document.getElementById("ashExportBitDepthSelect")?.value || "32f";
      encode4chWavAndDownload(state.brirRawChannels, state.sampleRate, state.brirFileName || "True_Stereo_4ch_BRIR.wav", fmt);
    });
