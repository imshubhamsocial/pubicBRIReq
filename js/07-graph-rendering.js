    /**
     * ============================================================================
     * 9. HIGH-DPI INTERACTIVE GRAPH RENDERING & ISO TABLE
     * ============================================================================
     */
    function renderCanvas() {
      const canvas = document.getElementById("frCanvas");
      const wrapper = document.getElementById("canvasWrapper");
      if (!canvas || !wrapper || !state.computed) return;

      const dpr = window.devicePixelRatio || 1;
      const rect = wrapper.getBoundingClientRect();
      const width = Math.max(300, Math.floor(rect.width));
      const height = Math.max(150, Math.floor(rect.height));

      if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
        canvas.width = Math.floor(width * dpr);
        canvas.height = Math.floor(height * dpr);
      }

      const ctx = canvas.getContext("2d");
      ctx.save();
      ctx.scale(dpr, dpr);

      const pad = { top: 28, right: 20, bottom: 36, left: 54 };
      const plotW = Math.max(50, width - pad.left - pad.right);
      const plotH = Math.max(50, height - pad.top - pad.bottom);

      const bgGrad = ctx.createRadialGradient(width * 0.22, height * 0.14, 10, width * 0.5, height * 0.5, width * 0.85);
      bgGrad.addColorStop(0, "#0a1224");
      bgGrad.addColorStop(0.55, "#050916");
      bgGrad.addColorStop(1, "#03060f");
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      const logMin = Math.log10(state.fMin);
      const logMax = Math.log10(state.fMax);
      const xOfF = (f) => pad.left + ((Math.log10(f) - logMin) / (logMax - logMin)) * plotW;
      const yOfDb = (db) => pad.top + ((state.yMax - db) / (state.yMax - state.yMin)) * plotH;

      // Top Acoustic Region Strip (Bass, Midrange, Ear Gain, Treble)
      const zones = [
        { label: "BASS", f0: 20, f1: 200, bg: "rgba(56, 189, 248, 0.08)", fg: "#7dd3fc" },
        { label: "MIDRANGE", f0: 200, f1: 2000, bg: "rgba(148, 163, 184, 0.07)", fg: "#cbd5e1" },
        { label: "EAR GAIN", f0: 2000, f1: 4000, bg: "rgba(251, 146, 60, 0.11)", fg: "#fdba74" },
        { label: "TREBLE", f0: 4000, f1: 20000, bg: "rgba(244, 114, 182, 0.08)", fg: "#f9a8d4" }
      ];
      ctx.font = "600 9px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (const z of zones) {
        const zf0 = Math.max(state.fMin, z.f0);
        const zf1 = Math.min(state.fMax, z.f1);
        if (zf1 > zf0) {
          const zx0 = xOfF(zf0);
          const zx1 = xOfF(zf1);
          ctx.fillStyle = z.bg;
          ctx.fillRect(zx0, 6, zx1 - zx0, 16);
          if (zx1 - zx0 > 38) {
            ctx.fillStyle = z.fg;
            ctx.fillText(z.label, 0.5 * (zx0 + zx1), 14);
          }
        }
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(pad.left, pad.top, plotW, plotH);
      ctx.clip();

      const gridFreqs = [
        20, 30, 40, 50, 60, 70, 80, 90, 100,
        200, 300, 400, 500, 600, 700, 800, 900, 1000,
        2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000, 20000
      ];
      const majorFreqs = new Set([20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]);
      for (const gf of gridFreqs) {
        if (gf < state.fMin || gf > state.fMax) continue;
        const x = xOfF(gf);
        ctx.strokeStyle = majorFreqs.has(gf) ? "rgba(148, 163, 184, 0.22)" : "rgba(148, 163, 184, 0.08)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, pad.top);
        ctx.lineTo(x, pad.top + plotH);
        ctx.stroke();
      }

      const ySpan = state.yMax - state.yMin;
      const dbStep = ySpan <= 16 ? 1 : ySpan <= 32 ? 2 : ySpan <= 50 ? 3 : 6;
      const firstDb = Math.ceil(state.yMin / dbStep) * dbStep;
      for (let db = firstDb; db <= state.yMax; db += dbStep) {
        const y = yOfDb(db);
        ctx.strokeStyle = Math.abs(db) < 1e-6 ? "rgba(226, 232, 240, 0.35)" : "rgba(148, 163, 184, 0.12)";
        ctx.lineWidth = Math.abs(db) < 1e-6 ? 1.25 : 1;
        ctx.beginPath();
        ctx.moveTo(pad.left, y);
        ctx.lineTo(pad.left + plotW, y);
        ctx.stroke();
      }

      const comp = state.computed;

      // 0. Faint Real-Time Processed Playback FFT Spectrum (Background Layer)
      if (state.visibleCurves.liveFft && state.liveFftActive) {
        const fftMinDb = -96.0;
        const fftMaxDb = -6.0;
        const yOfFftDb = (dbfs) => {
          const norm = Math.max(0, Math.min(1, (dbfs - fftMinDb) / (fftMaxDb - fftMinDb)));
          return pad.top + plotH - norm * plotH;
        };

        ctx.save();
        ctx.beginPath();
        const baseBottomY = pad.top + plotH;
        let started = false;
        let firstX = pad.left;
        let lastX = pad.left + plotW;
        for (let i = 0; i < GRID_SIZE; i++) {
          const f = freqGrid[i];
          if (f < state.fMin * 0.95 || f > state.fMax * 1.05) continue;
          const x = xOfF(f);
          const y = yOfFftDb(state.liveFftGrid[i]);
          if (!started) {
            firstX = x;
            ctx.moveTo(x, baseBottomY);
            ctx.lineTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
          lastX = x;
        }
        if (started) {
          ctx.lineTo(lastX, baseBottomY);
          ctx.closePath();
          const grad = ctx.createLinearGradient(0, pad.top, 0, baseBottomY);
          grad.addColorStop(0.0, "rgba(125, 211, 252, 0.14)");
          grad.addColorStop(0.55, "rgba(125, 211, 252, 0.06)");
          grad.addColorStop(1.0, "rgba(125, 211, 252, 0.01)");
          ctx.fillStyle = grad;
          ctx.fill();

          // Faint top contour stroke
          ctx.beginPath();
          let strokeStarted = false;
          for (let i = 0; i < GRID_SIZE; i++) {
            const f = freqGrid[i];
            if (f < state.fMin * 0.95 || f > state.fMax * 1.05) continue;
            const x = xOfF(f);
            const y = yOfFftDb(state.liveFftGrid[i]);
            if (!strokeStarted) { ctx.moveTo(x, y); strokeStarted = true; }
            else ctx.lineTo(x, y);
          }
          ctx.strokeStyle = "rgba(148, 163, 184, 0.24)";
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
        ctx.restore();
      }

      // 1. Single-Line Speaker / Spatial Target Curve
      if (state.visibleCurves.speakerTarget && comp.targetCurve) {
        ctx.save();
        ctx.setLineDash([7, 4]);
        ctx.strokeStyle = "rgba(52, 211, 153, 0.85)";
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        for (let i = 0; i < GRID_SIZE; i++) {
          const x = xOfF(freqGrid[i]);
          const y = yOfDb(comp.targetCurve[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      }

      const drawPolyline = (arr, color, lineWidth = 2, dash = []) => {
        ctx.save();
        if (dash.length) ctx.setLineDash(dash);
        ctx.strokeStyle = color;
        ctx.lineWidth = lineWidth;
        ctx.lineJoin = "round";
        ctx.beginPath();
        for (let i = 0; i < GRID_SIZE; i++) {
          const x = xOfF(freqGrid[i]);
          const y = yOfDb(arr[i]);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };

      // 3. Optional 4ch BRIR Paths
      if (state.visibleCurves.brirPaths && comp.brirPaths) {
        drawPolyline(comp.brirPaths.LL, "rgba(244, 114, 182, 0.65)", 1.2);
        drawPolyline(comp.brirPaths.RR, "rgba(251, 113, 133, 0.65)", 1.2, [3, 3]);
        drawPolyline(comp.brirPaths.LR, "rgba(192, 132, 252, 0.45)", 1.0);
        drawPolyline(comp.brirPaths.RL, "rgba(129, 140, 248, 0.45)", 1.0, [2, 2]);
      }

      // 4. Base Compensated IEM FR
      if (state.visibleCurves.baseIem && state.iemLoaded) {
        drawPolyline(comp.baseR, "rgba(148, 163, 184, 0.75)", 1.5, [3, 3]);
      }

      // 5. Pre-APO Chain
      if (state.visibleCurves.preEqChain) {
        drawPolyline(comp.preApoR, "rgba(251, 191, 36, 0.85)", 1.6, [6, 4]);
      }

      // 6. Net EQ + DSP Delta Curve
      if (state.visibleCurves.netEqCurve) {
        drawPolyline(comp.netDspL, "rgba(192, 132, 252, 0.85)", 1.6);
        drawPolyline(comp.netDspR, "rgba(232, 121, 249, 0.85)", 1.6, [4, 3]);
      }

      // 7. Primary Final Left (Cyan) & Final Right (Orange) — crisp GPU-friendly strokes
      if (state.visibleCurves.leftFinal) {
        drawPolyline(comp.finalL, "rgba(56, 189, 248, 0.24)", 5.2);
        drawPolyline(comp.finalL, "#38bdf8", 2.35);
      }
      if (state.visibleCurves.rightFinal) {
        drawPolyline(comp.finalR, "rgba(251, 146, 60, 0.24)", 5.2);
        drawPolyline(comp.finalR, "#fb923c", 2.35);
      }

      // 8. Active / Hovered Main Corrections Band Preview Curve & Interactive Handles
      const focusEq = eqDragState.active
        ? { stageIdx: eqDragState.stageIdx, bandIdx: eqDragState.bandIdx }
        : hoveredEqHandle
          ? { stageIdx: hoveredEqHandle.stageIdx, bandIdx: hoveredEqHandle.bandIdx }
          : null;

      if (focusEq) {
        const bandCurve = evalSingleBandResponseGrid(focusEq.stageIdx, focusEq.bandIdx);
        if (bandCurve) {
          ctx.save();
          const zeroY = yOfDb(0);
          ctx.beginPath();
          ctx.moveTo(xOfF(freqGrid[0]), zeroY);
          for (let i = 0; i < GRID_SIZE; i++) {
            ctx.lineTo(xOfF(freqGrid[i]), yOfDb(bandCurve[i]));
          }
          ctx.lineTo(xOfF(freqGrid[GRID_SIZE - 1]), zeroY);
          ctx.closePath();
          ctx.fillStyle = "rgba(192, 132, 252, 0.16)";
          ctx.fill();
          ctx.strokeStyle = "rgba(216, 180, 254, 0.75)";
          ctx.lineWidth = 1.5;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          for (let i = 0; i < GRID_SIZE; i++) {
            const x = xOfF(freqGrid[i]);
            const y = yOfDb(bandCurve[i]);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ctx.restore();
        }
      }

      if (state.graphToolMode === "eq") {
        const handles = getMainCorrectionsActiveHandles(pad, plotW, plotH);
        for (const h of handles) {
          const isFocused = focusEq && focusEq.stageIdx === h.stageIdx && focusEq.bandIdx === h.bandIdx;
          ctx.save();
          ctx.beginPath();
          ctx.arc(h.x, h.y, isFocused ? 6.5 : 4.2, 0, Math.PI * 2);
          ctx.fillStyle = isFocused ? "#d8b4fe" : "rgba(192, 132, 252, 0.85)";
          ctx.fill();
          ctx.lineWidth = isFocused ? 2 : 1.25;
          ctx.strokeStyle = isFocused ? "#ffffff" : "#0f172a";
          ctx.stroke();

          if (isFocused) {
            const fTxt = h.f0 >= 1000 ? `${(h.f0 / 1000).toFixed(2)}k` : `${h.f0.toFixed(h.f0 < 100 ? 1 : 0)}`;
            const tTxt = h.t0.toUpperCase();
            const gTxt = NON_GAIN_FILTER_TYPES.has(h.t0) ? "" : `  ${h.g0 >= 0 ? "+" : ""}${h.g0.toFixed(1)} dB`;
            const qTxt = `Q ${h.q0.toFixed(2)}`;
            const badgeText = `MC #${String(h.bandIdx + 1).padStart(2, "0")} [${tTxt}]  ${fTxt}Hz${gTxt}  ${qTxt}  [R-Click: Type | Scroll: Q]`;
            ctx.font = "600 10.5px 'JetBrains Mono', monospace";
            const tw = ctx.measureText(badgeText).width + 14;
            const bx = Math.max(pad.left + 6, Math.min(pad.left + plotW - tw - 6, h.x - tw / 2));
            const by = h.y > pad.top + 34 ? h.y - 28 : h.y + 14;
            ctx.fillStyle = "rgba(15, 23, 42, 0.94)";
            ctx.strokeStyle = "rgba(192, 132, 252, 0.75)";
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(bx, by, tw, 20, 6);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = "#f3e8ff";
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(badgeText, bx + 7, by + 10);
          }
          ctx.restore();
        }
      }

      // Hover Crosshair Vertical Guide & Dots
      if (state.hoverIdx >= 0 && state.hoverIdx < GRID_SIZE) {
        const hx = xOfF(freqGrid[state.hoverIdx]);
        ctx.strokeStyle = "rgba(226, 232, 240, 0.4)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(hx, pad.top);
        ctx.lineTo(hx, pad.top + plotH);
        ctx.stroke();

        const drawDot = (val, color) => {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(hx, yOfDb(val), 4, 0, Math.PI * 2);
          ctx.fill();
        };
        if (state.visibleCurves.leftFinal) drawDot(comp.finalL[state.hoverIdx], "#22d3ee");
        if (state.visibleCurves.rightFinal) drawDot(comp.finalR[state.hoverIdx], "#fb923c");
      }

      ctx.restore();

      // Plot Border
      ctx.strokeStyle = "rgba(255, 255, 255, 0.16)";
      ctx.lineWidth = 1;
      ctx.strokeRect(pad.left, pad.top, plotW, plotH);

      // Left Axis dB Tick Labels
      ctx.fillStyle = "#94a3b8";
      ctx.font = "11px 'JetBrains Mono', monospace";
      ctx.textAlign = "right";
      ctx.textBaseline = "middle";
      for (let db = firstDb; db <= state.yMax; db += dbStep) {
        const y = yOfDb(db);
        const label = db > 0 ? `+${db}` : `${db}`;
        ctx.fillText(label, pad.left - 8, y);
      }

      // Bottom Axis Frequency Tick Labels
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      for (const gf of majorFreqs) {
        if (gf < state.fMin || gf > state.fMax) continue;
        const x = xOfF(gf);
        const label = gf >= 1000 ? `${gf / 1000}k` : `${gf}`;
        ctx.fillText(label, x, pad.top + plotH + 8);
      }

      ctx.restore();
    }

    function updateIsoTable() {
      const tbody = document.getElementById("isoTableBody");
      const comp = state.computed;
      if (!tbody || !comp) return;

      tbody.innerHTML = ISO_TABLE_FREQS.map((tf) => {
        let idx = 0;
        let minD = Infinity;
        for (let i = 0; i < GRID_SIZE; i++) {
          const d = Math.abs(freqGrid[i] - tf);
          if (d < minD) { minD = d; idx = i; }
        }

        const fLabel = tf >= 1000 ? `${(tf / 1000).toFixed(tf % 1000 === 0 ? 0 : 1)} kHz` : `${tf} Hz`;
        const bL = comp.baseL[idx];
        const bR = comp.baseR[idx];
        const nL = comp.netDspL[idx];
        const nR = comp.netDspR[idx];
        const fL = comp.finalL[idx];
        const fR = comp.finalR[idx];
        const tgt = comp.targetCurve[idx];
        const avg = 0.5 * (fL + fR);
        const delta = avg - tgt;

        let statusHtml = `<span class="lg-pill px-2.5 py-0.5 bg-emerald-400/18 text-emerald-200 border-emerald-300/35">On Target (${delta >= 0 ? "+" : ""}${delta.toFixed(1)} dB)</span>`;
        if (delta > 0.5) {
          statusHtml = `<span class="lg-pill px-2.5 py-0.5 bg-amber-400/20 text-amber-200 border-amber-300/40">+${delta.toFixed(1)} dB Above</span>`;
        } else if (delta < -0.5) {
          statusHtml = `<span class="lg-pill px-2.5 py-0.5 bg-sky-400/20 text-sky-200 border-sky-300/40">${delta.toFixed(1)} dB Below</span>`;
        }

        const fmt = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
        return `
          <tr class="hover:bg-white/[0.06] transition">
            <td class="py-2.5 px-3.5 font-semibold text-white">${fLabel}</td>
            <td class="py-2.5 px-3.5 text-slate-300/75">${fmt(bL)} / ${fmt(bR)} dB</td>
            <td class="py-2.5 px-3.5 text-purple-200">${fmt(nL)} / ${fmt(nR)} dB</td>
            <td class="py-2.5 px-3.5 text-cyan-200 font-semibold">${fmt(fL)} dB</td>
            <td class="py-2.5 px-3.5 text-orange-200 font-semibold">${fmt(fR)} dB</td>
            <td class="py-2.5 px-3.5 text-emerald-200/90">${fmt(tgt)} dB</td>
            <td class="py-2.5 px-3.5">${statusHtml}</td>
          </tr>
        `;
      }).join("");
    }

