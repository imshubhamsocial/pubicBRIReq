    async function setMushraAudition(key) {
      if (!mushraState.active) return;
      if (!audioEngine.trackLoaded) {
        showToast("Load at least one audio test track first to audition MUSHRA stimuli.", "warn");
        return;
      }
      if (key !== "REF" && mushraState.auditionKey === key) {
        key = "REF";
      }
      mushraState.auditionKey = key;
      const lufsSuffix = mushraState.lufsMatched && isFinite(mushraState.refLufs)
        ? ` | ITU-R BS.1770 Matched (${mushraState.refLufs.toFixed(1)} LUFS)`
        : mushraState.lufsMatching
          ? " | Measuring LUFS..."
          : "";
      document.getElementById("mushraStatusBadge").textContent = (key === "REF"
        ? "Blind Test Active — Auditioning REF"
        : `Blind Test Active — Auditioning Stimulus ${key}`) + lufsSuffix;
      renderMushraDeck();

      const ctx = ensureAudioContextInitialized();
      if (ctx.state === "suspended") {
        try { await ctx.resume(); } catch (_) {}
      }
      if (!audioEngine.dspActive) {
        document.getElementById("audioDspToggleBtn").click();
      }
      await rebuildAudioDspChain();
      if (audioEl.paused || audioEl.ended) {
        try {
          await audioEl.play();
        } catch (err) {
          showToast(`Audio playback error: ${err.message}`, "error");
        }
      }
      syncPlayPauseIcons();
    }

    function renderMushraDeck() {
      const grid = document.getElementById("mushraDeckGrid");
      if (!grid || !mushraState.active) return;

      const refBtn = document.getElementById("mushraListenRefBtn");
      refBtn.className = mushraState.auditionKey === "REF"
        ? "lg-btn lg-btn-sky px-3.5 py-2 text-xs font-semibold ring-2 ring-sky-300/60"
        : "lg-btn px-3.5 py-2 text-xs font-semibold text-sky-200";

      grid.innerHTML = mushraState.stimuli.map((s) => {
        const isPlayingThis = mushraState.auditionKey === s.key;
        const band = getMushraScoreBandLabel(s.score);
        const titleText = mushraState.revealed ? s.name : `Blind Stimulus ${s.key}`;

        return `
          <div class="lg-subcard p-3.5 space-y-2.5 transition ${isPlayingThis ? "border-sky-300/65 shadow-[0_0_24px_-6px_rgba(56,189,248,0.45)]" : ""}">
            <div class="flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span class="lg-pill px-2.5 py-0.5 text-xs font-mono font-bold ${isPlayingThis ? "bg-sky-400/30 text-sky-100 border-sky-300/60" : "bg-purple-400/20 text-purple-200 border-purple-300/35"}">${s.key}</span>
                  <span class="text-xs font-semibold text-white truncate">${titleText}</span>
                </div>
                ${mushraState.revealed ? `<p class="text-[10.5px] text-slate-300/80 mt-1 leading-snug">${s.description}</p>` : ""}
              </div>
              <button type="button" onclick="window.setMushraAudition('${s.key}')" class="lg-btn ${isPlayingThis ? "lg-btn-sky" : ""} px-2.5 py-1 text-xs font-semibold shrink-0" title="${isPlayingThis ? "Playing — click again to play Reference (REF)" : `Listen to Stimulus ${s.key}`}">
                ${isPlayingThis ? "Playing" : "Listen"}
              </button>
            </div>

            <div>
              <div class="flex items-center justify-between text-[11px] mb-0.5">
                <span class="text-slate-300/80">Preference Score</span>
                <span class="font-mono tabular-nums font-semibold ${band.cls}">${s.score} / 100 (${band.label})</span>
              </div>
              <input type="range" min="0" max="100" step="1" value="${s.score}" oninput="window.updateMushraRating('${s.key}', 'score', parseInt(this.value, 10))" class="lg-range w-full" />
            </div>

            <!-- Granular Timbre, Vocal, Presence (3-6k), Air (8-16k), Bass & Spatial Matrix -->
            <div class="grid grid-cols-2 gap-1.5 text-[10.5px]">
              <div>
                <label class="block text-[9.5px] text-slate-400 mb-0.5">Timbral Tone</label>
                <select onchange="window.updateMushraRating('${s.key}', 'timbre', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Dark" ${s.timbre === "Dark" ? "selected" : ""}>Dark / Muffled</option>
                  <option value="Warm" ${s.timbre === "Warm" ? "selected" : ""}>Warm / Full</option>
                  <option value="Natural" ${s.timbre === "Natural" ? "selected" : ""}>Natural / True</option>
                  <option value="Forward" ${s.timbre === "Forward" ? "selected" : ""}>Forward / Vivid</option>
                  <option value="Bright" ${s.timbre === "Bright" ? "selected" : ""}>Bright / Thin</option>
                  <option value="Metallic" ${s.timbre === "Metallic" ? "selected" : ""}>Metallic / Shouty</option>
                </select>
              </div>
              <div>
                <label class="block text-[9.5px] text-slate-400 mb-0.5">Vocal / Mids</label>
                <select onchange="window.updateMushraRating('${s.key}', 'vocalTag', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Organic" ${s.vocalTag === "Organic" ? "selected" : ""}>Organic / Clear</option>
                  <option value="Recessed" ${s.vocalTag === "Recessed" ? "selected" : ""}>Recessed / Veiled</option>
                  <option value="Boxy" ${s.vocalTag === "Boxy" ? "selected" : ""}>Boxy / Thick</option>
                  <option value="Nasally" ${s.vocalTag === "Nasally" ? "selected" : ""}>Nasally / Hollow</option>
                </select>
              </div>
              <div>
                <label class="block text-[9.5px] text-amber-300/80 mb-0.5">Presence (3–6 kHz)</label>
                <select onchange="window.updateMushraRating('${s.key}', 'presenceTag', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Soft" ${s.presenceTag === "Soft" ? "selected" : ""}>Soft / Laid-back</option>
                  <option value="Balanced" ${s.presenceTag === "Balanced" ? "selected" : ""}>Balanced / Clean</option>
                  <option value="Edgy" ${s.presenceTag === "Edgy" ? "selected" : ""}>Forward / Edgy</option>
                  <option value="Sibilant" ${s.presenceTag === "Sibilant" ? "selected" : ""}>Sibilant / Piercing</option>
                </select>
              </div>
              <div>
                <label class="block text-[9.5px] text-pink-300/80 mb-0.5">Air (8–16 kHz)</label>
                <select onchange="window.updateMushraRating('${s.key}', 'airTag', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Veiled" ${s.airTag === "Veiled" ? "selected" : ""}>Rolled-off / Dull</option>
                  <option value="Smooth" ${s.airTag === "Smooth" ? "selected" : ""}>Smooth / Extended</option>
                  <option value="Crisp" ${s.airTag === "Crisp" ? "selected" : ""}>Crisp / Airy</option>
                  <option value="Splashy" ${s.airTag === "Splashy" ? "selected" : ""}>Zingy / Splashy</option>
                </select>
              </div>
              <div>
                <label class="block text-[9.5px] text-slate-400 mb-0.5">Bass Weight</label>
                <select onchange="window.updateMushraRating('${s.key}', 'bassTag', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Lean" ${s.bassTag === "Lean" ? "selected" : ""}>Lean / Light</option>
                  <option value="Balanced" ${s.bassTag === "Balanced" ? "selected" : ""}>Tight &amp; Balanced</option>
                  <option value="Full" ${s.bassTag === "Full" ? "selected" : ""}>Full / Impactful</option>
                  <option value="Bloated" ${s.bassTag === "Bloated" ? "selected" : ""}>Bloated / Muddy</option>
                </select>
              </div>
              <div>
                <label class="block text-[9.5px] text-slate-400 mb-0.5">Spatial / Stage</label>
                <select onchange="window.updateMushraRating('${s.key}', 'spatialTag', this.value)" class="lg-input w-full px-1.5 py-1 text-[10.5px]">
                  <option value="Intimate" ${s.spatialTag === "Intimate" ? "selected" : ""}>Intimate / Close</option>
                  <option value="Natural" ${s.spatialTag === "Natural" ? "selected" : ""}>Natural / Coherent</option>
                  <option value="Wide" ${s.spatialTag === "Wide" ? "selected" : ""}>Wide / Spacious</option>
                  <option value="Hollow" ${s.spatialTag === "Hollow" ? "selected" : ""}>Hollow / Colored</option>
                </select>
              </div>
            </div>
          </div>
        `;
      }).join("");
    }

    window.setMushraAudition = setMushraAudition;

    window.updateMushraRating = function (key, field, value) {
      const item = mushraState.stimuli.find((s) => s.key === key);
      if (!item) return;
      item[field] = value;
      if (field === "score") {
        renderMushraDeck();
      }
      if (mushraState.revealed) {
        revealAndAnalyzeMushra();
      }
    };

    function revealAndAnalyzeMushra() {
      if (!mushraState.active) return;
      mushraState.revealed = true;
      document.getElementById("mushraStatusBadge").textContent = "Results Revealed — Treble & Timbre Analysis Ready";
      renderMushraDeck();

      const ranked = [...mushraState.stimuli].sort((a, b) => b.score - a.score);
      const winner = ranked[0];
      const refItem = mushraState.stimuli.find((s) => s.id === "ref");
      const anchorItem = mushraState.stimuli.find((s) => s.id === "anchor");

      const sanityNotes = [];
      if (anchorItem && anchorItem.score <= Math.min(...mushraState.stimuli.map((s) => s.score)) + 5) {
        sanityNotes.push("Anchor check passed (Anchor rated lowest/near-lowest).");
      } else if (anchorItem) {
        sanityNotes.push(`Note: Anchor (${anchorItem.key}) scored ${anchorItem.score}/100; verify volume matching or critical listening focus.`);
      }
      if (refItem) {
        sanityNotes.push(`Hidden Reference (${refItem.key}) scored ${refItem.score}/100 (${refItem.metrics.targetRmseDb.toFixed(2)} dB RMSE vs ${getActiveSpeakerTargetLabel()}).`);
      }

      const nonAnchorTop = ranked.filter((s) => s.id !== "anchor").slice(0, 2);
      const avgTopRmse = nonAnchorTop.reduce((a, s) => a + s.metrics.targetRmseDb, 0) / Math.max(1, nonAnchorTop.length);
      const avgTopBass = nonAnchorTop.reduce((a, s) => a + s.metrics.bassDelta, 0) / Math.max(1, nonAnchorTop.length);
      const avgTopPres = nonAnchorTop.reduce((a, s) => a + s.metrics.presDelta, 0) / Math.max(1, nonAnchorTop.length);
      const avgTopAir = nonAnchorTop.reduce((a, s) => a + s.metrics.airDelta, 0) / Math.max(1, nonAnchorTop.length);

      const sibilantItems = mushraState.stimuli.filter((s) => s.presenceTag === "Sibilant" || s.presenceTag === "Edgy" || s.airTag === "Splashy");
      const veiledItems = mushraState.stimuli.filter((s) => s.airTag === "Veiled" || s.vocalTag === "Recessed");
      const organicItems = mushraState.stimuli.filter((s) => s.timbre === "Natural" && s.vocalTag === "Organic");

      const insights = [];
      insights.push(`Top-rated configurations averaged <strong>${avgTopRmse.toFixed(2)} dB RMSE</strong> vs the <strong>${getActiveSpeakerTargetLabel()}</strong>.`);

      if (avgTopPres < -0.8) {
        insights.push(`<strong>Presence (3.5–6.5 kHz)</strong>: You preferred a smoother, relaxed presence region (${avgTopPres.toFixed(1)} dB vs bounds midpoint).`);
      } else if (avgTopPres > 0.8) {
        insights.push(`<strong>Presence (3.5–6.5 kHz)</strong>: You favored forward vocal/instrument bite (+${avgTopPres.toFixed(1)} dB vs midpoint).`);
      } else {
        insights.push(`<strong>Presence (3.5–6.5 kHz)</strong>: Your preference centered cleanly on the speaker target (${avgTopPres >= 0 ? "+" : ""}${avgTopPres.toFixed(1)} dB).`);
      }

      if (avgTopAir > 0.8) {
        insights.push(`<strong>Upper Treble / Air (6.5–16 kHz)</strong>: You preferred extended air &amp; sparkle (+${avgTopAir.toFixed(1)} dB vs midpoint).`);
      } else if (avgTopAir < -0.8) {
        insights.push(`<strong>Upper Treble / Air (6.5–16 kHz)</strong>: You preferred a smoother, relaxed top end (${avgTopAir.toFixed(1)} dB).`);
      }

      if (avgTopBass > 1.0) {
        insights.push(`<strong>Timbral Weight (20–200 Hz)</strong>: Favored fuller bass/body (+${avgTopBass.toFixed(1)} dB).`);
      } else if (avgTopBass < -1.0) {
        insights.push(`<strong>Timbral Weight (20–200 Hz)</strong>: Favored tighter, leaner low end (${avgTopBass.toFixed(1)} dB).`);
      }

      if (sibilantItems.length > 0) {
        insights.push(`Sibilance/glare flagged on: <span class="text-amber-200">${sibilantItems.map((h) => `${h.key} (${h.presenceTag}/${h.airTag})`).join(", ")}</span>.`);
      }
      if (veiledItems.length > 0) {
        insights.push(`Veiled/recessed treble flagged on: <span class="text-slate-300">${veiledItems.map((h) => h.key).join(", ")}</span>.`);
      }
      if (organicItems.length > 0) {
        insights.push(`Most natural/organic timbre reported on: <span class="text-emerald-200">${organicItems.map((o) => o.key).join(", ")}</span>.`);
      }

      // Predict absolute preferred target curve from ALL non-anchor stimuli (including Hidden Reference)
      // using their actual measured FR curves (Compensated IEM + BRIR + APO + Preset vs active speaker target)
      const nonAnchor = ranked.filter((s) => s.id !== "anchor" && s.metrics?.deltaFromMid);
      const maxScore = nonAnchor.length ? Math.max(...nonAnchor.map((s) => s.score)) : 50;
      const minScore = nonAnchor.length ? Math.min(...nonAnchor.map((s) => s.score)) : 50;
      const refGridFreqs = nonAnchor[0]?.metrics?.freqs;
      const nGrid = refGridFreqs ? refGridFreqs.length : 0;
      const predictedDeltaCurve = new Float64Array(nGrid);

      let wSum = 0;
      for (const s of nonAnchor) {
        // Exponential + excess weighting so top-rated curves dominate without ignoring runner-ups
        const norm = maxScore > minScore ? (s.score - minScore) / (maxScore - minScore) : 1.0;
        const w = Math.pow(norm, 2.5) + 0.02;
        wSum += w;
        for (let k = 0; k < nGrid; k++) {
          predictedDeltaCurve[k] += w * s.metrics.deltaFromMid[k];
        }
      }
      if (wSum > 0) {
        for (let k = 0; k < nGrid; k++) predictedDeltaCurve[k] /= wSum;
      }

      // Extract interpretable absolute regional targets (relative to active speaker target)
      let pBass = 0, pBassCnt = 0, pSub = 0, pSubCnt = 0, pMidBass = 0, pMidBassCnt = 0;
      let pEar = 0, pEarCnt = 0, pPres = 0, pPresCnt = 0, pAir = 0, pAirCnt = 0;
      let sumX = 0, sumY = 0, sumXX = 0, sumXY = 0, nTilt = 0;
      for (let k = 0; k < nGrid; k++) {
        const f = refGridFreqs[k];
        const y = predictedDeltaCurve[k];
        if (f <= 200) { pBass += y; pBassCnt++; }
        if (f <= 85) { pSub += y; pSubCnt++; }
        else if (f <= 200) { pMidBass += y; pMidBassCnt++; }
        if (f >= 1500 && f <= 3500) { pEar += y; pEarCnt++; }
        if (f > 3500 && f <= 6500) { pPres += y; pPresCnt++; }
        if (f > 6500 && f <= 16000) { pAir += y; pAirCnt++; }
        if (f >= 80 && f <= 10000) {
          const x = Math.log2(f / 1000.0);
          sumX += x; sumY += y; sumXX += x * x; sumXY += x * y; nTilt++;
        }
      }

      const bassVal = pBassCnt ? pBass / pBassCnt : 0;
      const subVal = pSubCnt ? pSub / pSubCnt : 0;
      const midBassVal = pMidBassCnt ? pMidBass / pMidBassCnt : 0;
      const bassFc = Math.abs(subVal) > Math.abs(midBassVal) + 0.5 ? 70 : Math.abs(midBassVal) > Math.abs(subVal) + 0.5 ? 140 : 100;
      const presVal = pPresCnt ? pPres / pPresCnt : 0;
      const airVal = pAirCnt ? pAir / pAirCnt : 0;
      const trebFc = Math.abs(airVal) > Math.abs(presVal) + 0.5 ? 8500 : 5200;
      const trebVal = Math.abs(airVal) > Math.abs(presVal) ? airVal : 0.5 * (presVal + airVal);
      const tiltSlope = nTilt > 2 && (nTilt * sumXX - sumX * sumX) > 1e-6
        ? (nTilt * sumXY - sumX * sumY) / (nTilt * sumXX - sumX * sumX)
        : 0;

      const pred = {
        freqs: refGridFreqs,
        deltaCurve: predictedDeltaCurve,
        tilt: Math.round(tiltSlope * 100) / 100,
        bassDb: Math.round(bassVal * 10) / 10,
        bassFc,
        upperMidDb: Math.round((pEarCnt ? pEar / pEarCnt : 0) * 10) / 10,
        trebDb: Math.round(trebVal * 10) / 10,
        trebFc
      };
      mushraState.predictedProfile = pred;

      const panel = document.getElementById("mushraResultsPanel");
      panel.classList.remove("hidden");

      const fmtD = (v) => `${v >= 0 ? "+" : ""}${v.toFixed(1)}`;
      panel.innerHTML = `
        <div class="lg-subcard p-4 border-emerald-300/40 bg-emerald-500/10 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <div class="text-[11px] font-mono uppercase tracking-wider text-emerald-200">Best Sounding Configuration (${winner.key})</div>
            <div class="text-sm sm:text-base font-semibold text-white mt-0.5">${winner.name} — ${winner.score} / 100</div>
            <div class="text-xs text-slate-200/85 mt-0.5">${winner.metrics.targetRmseDb.toFixed(2)} dB RMSE | Timbre: ${winner.timbre} (${winner.vocalTag}) | Presence: ${winner.presenceTag} | Air: ${winner.airTag} | Bass: ${winner.bassTag}</div>
          </div>
          <div class="flex flex-wrap items-center gap-2 shrink-0">
            <button type="button" onclick="window.applyMushraWinner('${winner.key}')" class="lg-btn lg-btn-emerald px-3.5 py-2 text-xs font-semibold">
              Apply Winner
            </button>
            <button type="button" onclick="window.applyPredictedMushraCurve()" class="lg-btn lg-btn-purple px-3.5 py-2 text-xs font-semibold" title="Synthesize a new preset directly to your predicted tilt, bass shelf, upper-mid & treble shelf while preserving all reference resonance peaks & HF HpTF adjustments">
              Synthesize Predicted Curve
            </button>
          </div>
        </div>

        <div class="lg-subcard p-3.5 border-purple-300/35 bg-purple-500/10 flex flex-wrap items-center justify-between gap-3 text-xs font-mono">
          <span class="text-purple-200 font-semibold">Predicted Preference Target:</span>
          <span class="text-slate-100">Tilt: <strong>${pred.tilt >= 0 ? "+" : ""}${pred.tilt.toFixed(2)} dB/oct</strong></span>
          <span class="text-cyan-200">Bass Shelf: <strong>${pred.bassDb >= 0 ? "+" : ""}${pred.bassDb.toFixed(1)} dB @ ${pred.bassFc} Hz</strong></span>
          <span class="text-amber-200">Upper-Mid: <strong>${pred.upperMidDb >= 0 ? "+" : ""}${pred.upperMidDb.toFixed(1)} dB @ 2.7 kHz</strong></span>
          <span class="text-pink-200">Treble Shelf: <strong>${pred.trebDb >= 0 ? "+" : ""}${pred.trebDb.toFixed(1)} dB @ ${pred.trebFc} Hz</strong></span>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-3.5 text-xs">
          <div class="lg-subcard p-3.5 space-y-1.5">
            <div class="font-semibold text-purple-200">Treble, Timbre &amp; Peak Diagnosis</div>
            <ul class="list-disc pl-4 space-y-1 text-slate-200/90">
              ${insights.map((line) => `<li>${line}</li>`).join("")}
            </ul>
          </div>
          <div class="lg-subcard p-3.5 space-y-1.5">
            <div class="font-semibold text-sky-200">MUSHRA Calibration &amp; Anchor Check</div>
            <ul class="list-disc pl-4 space-y-1 text-slate-200/90">
              ${sanityNotes.map((line) => `<li>${line}</li>`).join("")}
            </ul>
          </div>
        </div>

        <div class="lg-subcard overflow-x-auto rounded-2xl">
          <table class="w-full text-left border-collapse text-xs font-mono tabular-nums">
            <thead>
              <tr class="bg-white/[0.04] text-slate-200 border-b border-white/10">
                <th class="py-2.5 px-3">Rank</th>
                <th class="py-2.5 px-3">Slot</th>
                <th class="py-2.5 px-3">Configuration</th>
                <th class="py-2.5 px-3">Score</th>
                <th class="py-2.5 px-3">LUFS Match (BS.1770)</th>
                <th class="py-2.5 px-3">Target RMSE</th>
                <th class="py-2.5 px-3">Bass / Mid / Pres(3-6k) / Air(6-16k) Δ</th>
                <th class="py-2.5 px-3">Peak Above Target</th>
                <th class="py-2.5 px-3">Timbre &amp; Treble Tags</th>
                <th class="py-2.5 px-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-white/[0.06]">
              ${ranked.map((s, idx) => `
                <tr class="hover:bg-white/[0.05]">
                  <td class="py-2 px-3 font-bold text-white">#${idx + 1}</td>
                  <td class="py-2 px-3"><span class="lg-pill px-2 py-0.5 bg-purple-400/20 text-purple-200">${s.key}</span></td>
                  <td class="py-2 px-3 font-sans font-medium text-white">${s.name}</td>
                  <td class="py-2 px-3 font-bold ${getMushraScoreBandLabel(s.score).cls}">${s.score}</td>
                  <td class="py-2 px-3 text-sky-200">${isFinite(s.lufsBeforeMatch) && s.lufsBeforeMatch !== null ? `${s.lufsBeforeMatch.toFixed(1)} → ${(s.lufsAfterMatch ?? s.lufsBeforeMatch).toFixed(1)} (${s.lufsMatchGainDb >= 0 ? "+" : ""}${s.lufsMatchGainDb.toFixed(2)} dB)` : "Pending"}</td>
                  <td class="py-2 px-3 text-emerald-200">${s.metrics.targetRmseDb.toFixed(2)} dB</td>
                  <td class="py-2 px-3 text-slate-200">${fmtD(s.metrics.bassDelta)} / ${fmtD(s.metrics.midDelta)} / ${fmtD(s.metrics.presDelta)} / ${fmtD(s.metrics.airDelta)} dB</td>
                  <td class="py-2 px-3 ${s.metrics.maxOver > 2.5 ? "text-amber-300" : "text-slate-300"}">${s.metrics.maxOver > 0 ? `+${s.metrics.maxOver.toFixed(1)} dB @ ${Math.round(s.metrics.maxOverFreq)}Hz` : "0.0 dB"}</td>
                  <td class="py-2 px-3 font-sans text-[11px] text-slate-300">${s.timbre}/${s.vocalTag} • Pres:${s.presenceTag} • Air:${s.airTag}</td>
                  <td class="py-2 px-3 text-right">
                    <button type="button" onclick="window.applyMushraWinner('${s.key}')" class="lg-btn px-2.5 py-1 text-[11px] font-sans font-semibold text-emerald-200">Load</button>
                  </td>
                </tr>
              `).join("")}
            </tbody>
          </table>
        </div>
      `;
    }

    window.applyPredictedMushraCurve = function () {
      const pred = mushraState.predictedProfile;
      const ref = mushraState.referencePreset;
      if (!pred || !ref || !pred.freqs || !pred.deltaCurve) return;
      const pts = [];
      for (let i = 0; i < pred.freqs.length; i++) {
        pts.push({ f: pred.freqs[i], db: pred.deltaCurve[i] });
      }
      const evalPredDelta = createLogPchipInterpolator(pts);
      const predBiasFn = (f) => evalPredDelta(f);
      const synthesized = buildBiasedAutoEqVariant(ref, `${ref.name || "Preset"} (MUSHRA Predicted)`, predBiasFn);
      loadEffeTunePresetObject(synthesized, "MUSHRA_Predicted_Optimal.effetune_preset");
      mushraState.auditionKey = null;
      document.getElementById("mushraStatusBadge").textContent = "Applied Synthesized Predicted Curve to Main Analyzer";
      scheduleAudioDspUpdate();
      showToast(
        `Synthesized predicted curve (Tilt ${pred.tilt >= 0 ? "+" : ""}${pred.tilt} dB/oct, Bass ${pred.bassDb >= 0 ? "+" : ""}${pred.bassDb} dB, Treble ${pred.trebDb >= 0 ? "+" : ""}${pred.trebDb} dB) with all resonance/HpTF exemptions preserved!`,
        "success"
      );
    };

    window.applyMushraWinner = function (key) {
      const item = mushraState.stimuli.find((s) => s.key === key);
      if (!item) return;
      loadEffeTunePresetObject(item.preset, `${item.name}.effetune_preset`);
      mushraState.auditionKey = null;
      document.getElementById("mushraStatusBadge").textContent = `Applied "${item.name}" to Main Analyzer`;
      scheduleAudioDspUpdate();
      showToast(`Applied MUSHRA winner "${item.name}" to Main Analyzer!`, "success");
    };

    function exitMushraAudition() {
      mushraState.auditionKey = null;
      document.getElementById("mushraStatusBadge").textContent = "Audition Exited — Main Analyzer Preset Active";
      renderMushraDeck();
      scheduleAudioDspUpdate();
      showToast("Returned live audio to your Main Analyzer preset.", "info");
    }

    document.getElementById("speakerTargetSelect").addEventListener("change", (e) => {
      state.speakerTargetId = e.target.value;
      const lbl = getActiveSpeakerTargetLabel();
      const hdrLbl = document.getElementById("headerTargetBadge");
      if (hdrLbl) hdrLbl.textContent = lbl;
      const legLbl = document.getElementById("speakerTargetLegendLabel");
      if (legLbl) legLbl.textContent = lbl;
      const isoTitle = document.getElementById("isoMatrixTitle");
      if (isoTitle) isoTitle.textContent = `Exact Calculated ISO Frequency Matrix (${lbl})`;
      recalculateAll();
      if (typeof mushraState !== "undefined" && mushraState.active) {
        mushraState.stimuli.forEach((s) => { s.metrics = analyzePresetMetrics(s.preset); });
        if (mushraState.revealed) revealAndAnalyzeMushra();
      }
      showToast(`Switched target curve to: ${lbl}`, "info");
    });

    document.getElementById("jumpMushraBtn").addEventListener("click", () => {
      document.getElementById("mushraStudioSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    document.getElementById("mushraPlayPauseBtn").addEventListener("click", toggleAudioPlayPause);
    document.getElementById("mushraGenerateBtn").addEventListener("click", generateMushraVariations);
    document.getElementById("mushraListenRefBtn").addEventListener("click", () => setMushraAudition("REF"));
    document.getElementById("mushraRevealBtn").addEventListener("click", revealAndAnalyzeMushra);
    document.getElementById("mushraExitAuditionBtn").addEventListener("click", exitMushraAudition);


