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
                <span class="text-slate-300/80">Rating</span>
                <span data-mushra-score-label="${s.key}" class="text-xs font-mono tabular-nums font-semibold ${band.cls}">${s.score} / 100 (${band.label})</span>
              </div>
              <input type="range" min="0" max="100" step="1" value="${s.score}" aria-label="Rating for stimulus ${s.key}" style="--mushra-fill:${s.score}%" oninput="window.updateMushraRating('${s.key}', parseInt(this.value, 10), this)" onchange="window.commitMushraRating('${s.key}')" class="lg-range mushra-range w-full" />
              <div class="flex items-center justify-between text-[10px] leading-none text-slate-400/70 -mt-1 px-0.5" aria-hidden="true"><span>0</span><span>100</span></div>
            </div>
          </div>
        `;
      }).join("");
    }

    window.setMushraAudition = setMushraAudition;

    // Live drag updates state + label in place only: re-rendering the deck here
    // would destroy the dragged <input> and kill the gesture/focus.
    window.updateMushraRating = function (key, fieldOrValue, valueOrEl, maybeEl) {
      const value = typeof fieldOrValue === "string" ? valueOrEl : fieldOrValue;
      const el = typeof fieldOrValue === "string" ? maybeEl : valueOrEl;
      const item = mushraState.stimuli.find((s) => s.key === key);
      if (!item) return;
      item.score = value;
      if (el && el.style) el.style.setProperty("--mushra-fill", `${value}%`);
      const label = document.querySelector(`[data-mushra-score-label="${key}"]`);
      if (label) {
        const band = getMushraScoreBandLabel(value);
        label.textContent = `${value} / 100 (${band.label})`;
        label.classList.remove("text-emerald-300", "text-sky-300", "text-amber-300", "text-orange-300", "text-rose-300");
        label.classList.add(...band.cls.split(" "));
      }
    };

    // Fires when the drag/keyboard value is committed: refresh results only.
    window.commitMushraRating = function (key) {
      if (!mushraState.revealed) return;
      if (!mushraState.stimuli.some((s) => s.key === key)) return;
      renderMushraResults();
    };

    function revealAndAnalyzeMushra() {
      if (!mushraState.active) return;
      mushraState.revealed = true;
      document.getElementById("mushraStatusBadge").textContent = "Results Revealed — Ranking by Score";
      renderMushraDeck();
      renderMushraResults();
    }

    function renderMushraResults() {
      if (!mushraState.active) return;

      const ranked = [...mushraState.stimuli].sort((a, b) => b.score - a.score);
      const winner = ranked[0];
      if (!winner) return;
      const refItem = mushraState.stimuli.find((s) => s.id === "ref");
      const anchorItem = mushraState.stimuli.find((s) => s.id === "anchor");

      const sanityNotes = [];
      if (anchorItem) {
        sanityNotes.push(
          anchorItem.score <= Math.min(...mushraState.stimuli.map((s) => s.score)) + 5
            ? "Anchor check passed (Anchor rated lowest/near-lowest)."
            : `Note: Anchor (${anchorItem.key}) scored ${anchorItem.score}/100; verify volume matching or critical listening focus.`
        );
      }
      if (refItem) {
        sanityNotes.push(`Hidden Reference (${refItem.key}) scored ${refItem.score}/100.`);
      }

      const panel = document.getElementById("mushraResultsPanel");
      panel.classList.remove("hidden");
      panel.innerHTML = `
        <div class="lg-subcard p-4 border-emerald-300/40 bg-emerald-500/10 flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div>
            <div class="text-[11px] font-mono uppercase tracking-wider text-emerald-200">Highest Rated (${winner.key})</div>
            <div class="text-sm sm:text-base font-semibold text-white mt-0.5">${winner.name} — ${winner.score} / 100</div>
          </div>
          <button type="button" onclick="window.applyMushraWinner('${winner.key}')" class="lg-btn lg-btn-emerald px-3.5 py-2 text-xs font-semibold shrink-0">
            Apply Highest Rated
          </button>
        </div>

        <div class="lg-subcard p-3.5 space-y-1.5">
          <div class="font-semibold text-sky-200">MUSHRA Calibration &amp; Anchor Check</div>
          <ul class="list-disc pl-4 space-y-1 text-slate-200/90">
            ${sanityNotes.map((line) => `<li>${line}</li>`).join("")}
          </ul>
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
      recalculateAll();
      showToast(`Switched target curve to: ${lbl}`, "info");
    });

    const targetBoundsBtn = document.getElementById("targetBoundsBtn");
    if (targetBoundsBtn) {
      if (state.visibleCurves.targetBounds === undefined) state.visibleCurves.targetBounds = true;
      targetBoundsBtn.setAttribute("aria-pressed", state.visibleCurves.targetBounds ? "true" : "false");
      targetBoundsBtn.addEventListener("click", () => {
        state.visibleCurves.targetBounds = state.visibleCurves.targetBounds === false;
        targetBoundsBtn.setAttribute("aria-pressed", state.visibleCurves.targetBounds ? "true" : "false");
        renderCanvas();
      });
    }

    document.getElementById("mushraPlayPauseBtn").addEventListener("click", toggleAudioPlayPause);
    document.getElementById("mushraGenerateBtn").addEventListener("click", generateMushraVariations);
    document.getElementById("mushraListenRefBtn").addEventListener("click", () => setMushraAudition("REF"));
    document.getElementById("mushraRevealBtn").addEventListener("click", revealAndAnalyzeMushra);
    document.getElementById("mushraExitAuditionBtn").addEventListener("click", exitMushraAudition);


