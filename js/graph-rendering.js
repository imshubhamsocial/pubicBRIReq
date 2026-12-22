    /**
     * ============================================================================
     * 9. HIGH-DPI INTERACTIVE GRAPH RENDERING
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

      // Theme-aware palette (dark = original colours; light = white plot,
      // slate grid/axes, 600-level curve colours for contrast on white).
      const isLight = document.documentElement.getAttribute("data-theme") === "light";
      const P = isLight ? {
        bg: ["#ffffff", "#f8fafc", "#eef2f6"],
        zoneBg: ["rgba(2, 132, 199, 0.10)", "rgba(100, 116, 139, 0.10)", "rgba(234, 88, 12, 0.10)", "rgba(219, 39, 119, 0.08)"],
        zoneFg: ["#0369a1", "#475569", "#c2410c", "#be185d"],
        gridMajor: "rgba(100, 116, 139, 0.30)", gridMinor: "rgba(100, 116, 139, 0.13)",
        zeroLine: "rgba(71, 85, 105, 0.5)",
        axisText: "#475569", border: "rgba(15, 23, 42, 0.28)",
        boundsFill: "rgba(16, 185, 129, 0.16)", boundsStroke: "rgba(5, 150, 105, 0.5)", target: "rgba(5, 150, 105, 0.95)",
        live: ["rgba(2, 132, 199, 0.20)", "rgba(2, 132, 199, 0.08)", "rgba(2, 132, 199, 0.02)"], liveStroke: "rgba(100, 116, 139, 0.4)",
        brirLL: "rgba(219, 39, 119, 0.75)", brirRR: "rgba(225, 29, 72, 0.75)", brirLR: "rgba(147, 51, 234, 0.6)", brirRL: "rgba(79, 70, 229, 0.6)",
        surrAvg: "rgba(190, 24, 93, 0.95)",
        base: "rgba(100, 116, 139, 0.9)", preApo: "rgba(217, 119, 6, 0.95)",
        netL: "rgba(147, 51, 234, 0.95)", netR: "rgba(192, 38, 211, 0.95)",
        finalLGlow: "rgba(2, 132, 199, 0.18)", finalL: "#0284c7",
        finalRGlow: "rgba(234, 88, 12, 0.18)", finalR: "#ea580c",
        bandFill: "rgba(147, 51, 234, 0.15)", bandStroke: "rgba(147, 51, 234, 0.85)",
        handleFill: "rgba(147, 51, 234, 0.9)", handleFocus: "#a855f7",
        badgeBg: "rgba(255, 255, 255, 0.97)", badgeStroke: "rgba(147, 51, 234, 0.8)", badgeText: "#581c87",
        hoverLine: "rgba(71, 85, 105, 0.45)", dotL: "#0891b2", dotR: "#ea580c"
      } : {
        bg: ["#0a1224", "#050916", "#03060f"],
        zoneBg: ["rgba(56, 189, 248, 0.08)", "rgba(148, 163, 184, 0.07)", "rgba(251, 146, 60, 0.11)", "rgba(244, 114, 182, 0.08)"],
        zoneFg: ["#7dd3fc", "#cbd5e1", "#fdba74", "#f9a8d4"],
        gridMajor: "rgba(148, 163, 184, 0.22)", gridMinor: "rgba(148, 163, 184, 0.08)",
        zeroLine: "rgba(226, 232, 240, 0.35)",
        axisText: "#94a3b8", border: "rgba(255, 255, 255, 0.16)",
        boundsFill: "rgba(52, 211, 153, 0.20)", boundsStroke: "rgba(52, 211, 153, 0.45)", target: "rgba(52, 211, 153, 0.85)",
        live: ["rgba(125, 211, 252, 0.14)", "rgba(125, 211, 252, 0.06)", "rgba(125, 211, 252, 0.01)"], liveStroke: "rgba(148, 163, 184, 0.24)",
        brirLL: "rgba(244, 114, 182, 0.65)", brirRR: "rgba(251, 113, 133, 0.65)", brirLR: "rgba(192, 132, 252, 0.45)", brirRL: "rgba(129, 140, 248, 0.45)",
        surrAvg: "rgba(244, 114, 182, 0.95)",
        base: "rgba(148, 163, 184, 0.75)", preApo: "rgba(251, 191, 36, 0.85)",
        netL: "rgba(192, 132, 252, 0.85)", netR: "rgba(232, 121, 249, 0.85)",
        finalLGlow: "rgba(56, 189, 248, 0.24)", finalL: "#38bdf8",
        finalRGlow: "rgba(251, 146, 60, 0.24)", finalR: "#fb923c",
        bandFill: "rgba(192, 132, 252, 0.16)", bandStroke: "rgba(216, 180, 254, 0.75)",
        handleFill: "rgba(192, 132, 252, 0.85)", handleFocus: "#d8b4fe",
        badgeBg: "rgba(15, 23, 42, 0.94)", badgeStroke: "rgba(192, 132, 252, 0.75)", badgeText: "#f3e8ff",
        hoverLine: "rgba(226, 232, 240, 0.4)", dotL: "#22d3ee", dotR: "#fb923c"
      };

      const pad = { top: 28, right: 20, bottom: 36, left: 54 };
      const plotW = Math.max(50, width - pad.left - pad.right);
      const plotH = Math.max(50, height - pad.top - pad.bottom);

      const bgGrad = ctx.createRadialGradient(width * 0.22, height * 0.14, 10, width * 0.5, height * 0.5, width * 0.85);
      bgGrad.addColorStop(0, P.bg[0]);
      bgGrad.addColorStop(0.55, P.bg[1]);
      bgGrad.addColorStop(1, P.bg[2]);
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, width, height);

      const logMin = Math.log10(state.fMin);
      const logMax = Math.log10(state.fMax);
      const xOfF = (f) => pad.left + ((Math.log10(f) - logMin) / (logMax - logMin)) * plotW;
      const yOfDb = (db) => pad.top + ((state.yMax - db) / (state.yMax - state.yMin)) * plotH;

      // Top Acoustic Region Strip (Bass, Midrange, Ear Gain, Treble)
      const zones = [
        { label: "BASS", f0: 20, f1: 200, bg: P.zoneBg[0], fg: P.zoneFg[0] },
        { label: "MIDRANGE", f0: 200, f1: 2000, bg: P.zoneBg[1], fg: P.zoneFg[1] },
        { label: "EAR GAIN", f0: 2000, f1: 4000, bg: P.zoneBg[2], fg: P.zoneFg[2] },
        { label: "TREBLE", f0: 4000, f1: 20000, bg: P.zoneBg[3], fg: P.zoneFg[3] }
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
        ctx.strokeStyle = majorFreqs.has(gf) ? P.gridMajor : P.gridMinor;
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
        ctx.strokeStyle = Math.abs(db) < 1e-6 ? P.zeroLine : P.gridMinor;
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
          grad.addColorStop(0.0, P.live[0]);
          grad.addColorStop(0.55, P.live[1]);
          grad.addColorStop(1.0, P.live[2]);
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
          ctx.strokeStyle = P.liveStroke;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
        ctx.restore();
      }

      // 1. Single-Line Speaker / Spatial Target Curve (+ shaded +/-2.5 dB bounds,
      //    toggled independently by the "±2.5 dB Bounds" legend button)
      if (state.visibleCurves.speakerTarget && comp.targetCurve) {
        const boundsDb = typeof TARGET_BOUNDS_DB === "number" ? TARGET_BOUNDS_DB : 2.5;
        if (state.visibleCurves.targetBounds !== false) {
          ctx.save();
          ctx.beginPath();
          for (let i = 0; i < GRID_SIZE; i++) {
            const x = xOfF(freqGrid[i]);
            const y = yOfDb(comp.targetCurve[i] + boundsDb);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
          for (let i = GRID_SIZE - 1; i >= 0; i--) {
            const x = xOfF(freqGrid[i]);
            const y = yOfDb(comp.targetCurve[i] - boundsDb);
            ctx.lineTo(x, y);
          }
          ctx.closePath();
          ctx.fillStyle = P.boundsFill;
          ctx.fill();
          ctx.strokeStyle = P.boundsStroke;
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.restore();
        }

        ctx.save();
        ctx.setLineDash([7, 4]);
        ctx.strokeStyle = P.target;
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
        drawPolyline(comp.brirPaths.LL, P.brirLL, 1.2);
        drawPolyline(comp.brirPaths.RR, P.brirRR, 1.2, [3, 3]);
        drawPolyline(comp.brirPaths.LR, P.brirLR, 1.0);
        drawPolyline(comp.brirPaths.RL, P.brirRL, 1.0, [2, 2]);
      }

      // 3b. Virtual Surround diffuse-field average (toggle: Surround DF legend)
      if (comp.surroundDf && state.visibleCurves.surroundDf) {
        drawPolyline(comp.surroundDf.avg, P.surrAvg, 2.4);
      }

      // 4. Base compensated headphone FR
      if (state.visibleCurves.baseIem && state.iemLoaded) {
        drawPolyline(comp.baseR, P.base, 1.5, [3, 3]);
      }

      // 5. Pre-APO Chain
      if (state.visibleCurves.preEqChain) {
        drawPolyline(comp.preApoR, P.preApo, 1.6, [6, 4]);
      }

      // 6. Net EQ + DSP Delta Curve
      if (state.visibleCurves.netEqCurve) {
        drawPolyline(comp.netDspL, P.netL, 1.6);
        drawPolyline(comp.netDspR, P.netR, 1.6, [4, 3]);
      }

      // 7. Primary Final Left (Cyan) & Final Right (Orange) — crisp GPU-friendly strokes
      if (state.visibleCurves.leftFinal) {
        drawPolyline(comp.finalL, P.finalLGlow, 5.2);
        drawPolyline(comp.finalL, P.finalL, 2.35);
      }
      if (state.visibleCurves.rightFinal) {
        drawPolyline(comp.finalR, P.finalRGlow, 5.2);
        drawPolyline(comp.finalR, P.finalR, 2.35);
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
          ctx.fillStyle = P.bandFill;
          ctx.fill();
          ctx.strokeStyle = P.bandStroke;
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
          ctx.fillStyle = isFocused ? P.handleFocus : P.handleFill;
          ctx.fill();
          ctx.lineWidth = isFocused ? 2 : 1.25;
          ctx.strokeStyle = isFocused ? "#ffffff" : "#0f172a";
          ctx.stroke();

          if (isFocused) {
            const fTxt = h.f0 >= 1000 ? `${(h.f0 / 1000).toFixed(2)}k` : `${h.f0.toFixed(h.f0 < 100 ? 1 : 0)}`;
            const tTxt = h.t0.toUpperCase();
            const gTxt = NON_GAIN_FILTER_TYPES.has(h.t0) ? "" : `  ${h.g0 >= 0 ? "+" : ""}${h.g0.toFixed(1)} dB`;
            const qTxt = `Q ${h.q0.toFixed(2)}`;
            const badgeText = `MC #${String(h.bandIdx + 1).padStart(2, "0")} [${tTxt}]  ${fTxt}Hz${gTxt}  ${qTxt}`;
            ctx.font = "600 10.5px 'JetBrains Mono', monospace";
            const tw = ctx.measureText(badgeText).width + 14;
            const bx = Math.max(pad.left + 6, Math.min(pad.left + plotW - tw - 6, h.x - tw / 2));
            const by = h.y > pad.top + 34 ? h.y - 28 : h.y + 14;
            ctx.fillStyle = P.badgeBg;
            ctx.strokeStyle = P.badgeStroke;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.roundRect(bx, by, tw, 20, 6);
            ctx.fill();
            ctx.stroke();
            ctx.fillStyle = P.badgeText;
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
        ctx.strokeStyle = P.hoverLine;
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
        if (state.visibleCurves.leftFinal) drawDot(comp.finalL[state.hoverIdx], P.dotL);
        if (state.visibleCurves.rightFinal) drawDot(comp.finalR[state.hoverIdx], P.dotR);
      }

      ctx.restore();

      // Plot Border
      ctx.strokeStyle = P.border;
      ctx.lineWidth = 1;
      ctx.strokeRect(pad.left, pad.top, plotW, plotH);

      // Watermark: italic site wordmark, half-transparent, top-right inside the
      // plot (below the TREBLE zone label), drawn over the curves.
      const wmFontSize = Math.max(10, Math.min(16, width * 0.016));
      ctx.save();
      ctx.font = `italic 700 ${wmFontSize}px 'JetBrains Mono', monospace`;
      ctx.letterSpacing = "0.5px";
      const wmText = "dsp.kamikami.eu";
      if (plotW >= 220 && ctx.measureText(wmText).width <= plotW * 0.45) {
        // Sit below the empty-chain hint pill while it is visible;
        // otherwise just below the zone strip.
        let wmY = pad.top + 14;
        const wmHint = document.getElementById("emptyCanvasHint");
        if (wmHint && !wmHint.classList.contains("hidden")) {
          wmY = Math.max(wmY, wmHint.offsetTop + wmHint.offsetHeight + 10);
        }
        ctx.globalAlpha = 0.5;
        ctx.fillStyle = P.zoneFg[3];
        ctx.textAlign = "right";
        ctx.textBaseline = "middle";
        ctx.fillText(wmText, pad.left + plotW - 14, wmY);
      }
      ctx.letterSpacing = "0px";
      ctx.restore();

      // Left Axis dB Tick Labels
      ctx.fillStyle = P.axisText;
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
