    /**
     * ============================================================================
     * 25. WEB MIDI CONTROL — learnable CC/Note mappings onto live DSP params
     * ============================================================================
     * Continuous controls patch retained AudioParams (js/12 patch registry)
     * directly and refresh the analyzer graph without an audio rebuild;
     * only genuinely structural params (Tilt coefficients, a master gain
     * that did not exist at build time) fall back to a throttled rebuild.
     * Chromium only: Safari/Firefox expose no Web MIDI — the panel shows
     * an explanatory status instead of failing.
     */
    const MIDI_PREFS_KEY = "pubic.midi.v1";
    const midiState = {
      access: null,
      learnTarget: null,
      mappings: [],
      analyzerTimer: null
    };

    function midiDb2Lin(db) { return Math.pow(10.0, db / 20.0); }

    function findMidiStage(stageName) {
      const preset = state.preset;
      if (!preset?.pipeline) return null;
      let sectionOn = true;
      for (const stage of preset.pipeline) {
        if (stage.name === "Section") { sectionOn = stage.enabled !== false; continue; }
        if (stage.name !== stageName) continue;
        if (!stage.enabled || !sectionOn) continue;
        return stage;
      }
      return null;
    }

    function scheduleMidiAnalyzerSync(skipAudio) {
      clearTimeout(midiState.analyzerTimer);
      midiState.analyzerTimer = setTimeout(() => {
        const list = document.getElementById("utilityPipelineList");
        const ae = document.activeElement;
        const typingInList = list && ae && list.contains(ae) && ae.tagName === "INPUT";
        if (!typingInList && typeof renderUtilityPipelineList === "function") {
          try { renderUtilityPipelineList(); } catch (_) {}
        }
        recalculateAll(skipAudio ? { skipAudio: true } : null);
      }, 150);
    }

    function setStageParam(stageName, key, value, minV, maxV) {
      const stage = findMidiStage(stageName);
      if (!stage) return null;
      if (!stage.parameters) stage.parameters = {};
      stage.parameters[key] = Math.max(minV, Math.min(maxV, value));
      return stage;
    }

    const MIDI_TARGETS = {
      outputVolume: {
        label: "Output volume", mode: "continuous", min: -36, max: 12,
        set: (v) => {
          const slider = document.getElementById("audioOutputVolSlider");
          if (!slider) return;
          slider.value = String(Math.round(v * 2) / 2);
          slider.dispatchEvent(new Event("input", { bubbles: true }));
        }
      },
      dspBypass: {
        label: "DSP bypass (A/B)", mode: "toggle",
        set: () => { document.getElementById("audioDspToggleBtn")?.click(); }
      },
      muteToggle: {
        label: "Mute toggle", mode: "toggle",
        set: () => { document.getElementById("audioMuteBtn")?.click(); }
      },
      limiterToggle: {
        label: "Limiter toggle", mode: "toggle",
        set: () => { document.getElementById("audioLimiterBtn")?.click(); }
      },
      transportToggle: {
        label: "Play / pause file", mode: "toggle",
        set: () => { document.getElementById("audioPlayPauseBtn")?.click(); }
      },
      liveToggle: {
        label: "Live input start/stop", mode: "toggle",
        set: () => { document.getElementById("liveInputToggleBtn")?.click(); }
      },
      presetPrev: {
        label: "Library preset: previous", mode: "toggle",
        set: () => { if (typeof window.__presetLibraryStep === "function") window.__presetLibraryStep(-1); else showToast("Preset library unavailable.", "warn"); }
      },
      presetNext: {
        label: "Library preset: next", mode: "toggle",
        set: () => { if (typeof window.__presetLibraryStep === "function") window.__presetLibraryStep(1); else showToast("Preset library unavailable.", "warn"); }
      },
      irWet: {
        label: "IR wet level (dw)", mode: "continuous", min: -96, max: 12,
        set: (v) => {
          if (!setStageParam("IR Reverb", "dw", v, -96, 12)) return;
          if (typeof updateLiveBrirWetDry === "function") updateLiveBrirWetDry();
          // Wet==0 dry-only branches have no convolver gain to patch:
          // fall back to a rebuild so raising dw restores the wet path.
          scheduleMidiAnalyzerSync(!!audioEngine.activePatch?.liveWetGain);
        }
      },
      irDry: {
        label: "IR dry level (dl)", mode: "continuous", min: -96, max: 12,
        set: (v) => {
          if (!setStageParam("IR Reverb", "dl", v, -96, 12)) return;
          if (typeof updateLiveBrirWetDry === "function") updateLiveBrirWetDry();
          scheduleMidiAnalyzerSync(!!audioEngine.activePatch?.liveDryGain);
        }
      },
      stageVolume: {
        label: "Volume stage (vl)", mode: "continuous", min: -60, max: 24,
        set: (v) => {
          if (!setStageParam("Volume", "vl", v, -60, 24)) return;
          const ok = patchAudioParam(audioEngine.activePatch?.volumeGain, midiDb2Lin(v));
          scheduleMidiAnalyzerSync(ok);
        }
      },
      stageBalance: {
        label: "Stereo balance (bl)", mode: "continuous", min: -1, max: 1,
        set: (v) => {
          const bl = Math.max(-1, Math.min(1, v));
          if (!setStageParam("Stereo Balance", "bl", bl, -1, 1)) return;
          const p = audioEngine.activePatch;
          const okL = patchAudioParam(p?.balanceL, bl > 0 ? Math.max(1e-6, 1.0 - bl) : 1.0);
          const okR = patchAudioParam(p?.balanceR, bl < 0 ? Math.max(1e-6, 1.0 + bl) : 1.0);
          scheduleMidiAnalyzerSync(okL && okR);
        }
      },
      stageBlend: {
        label: "Stereo blend", mode: "continuous", min: 0, max: 2,
        set: (v) => {
          const s = Math.max(0, Math.min(2, v));
          if (!setStageParam("Stereo Blend", "stereo", s, 0, 2)) return;
          const p = audioEngine.activePatch;
          const gSame = 0.5 + 0.5 * s;
          const gCross = 0.5 - 0.5 * s;
          let ok = true;
          for (const prm of (p?.blendSame || [])) ok = patchAudioParam(prm, gSame) && ok;
          for (const prm of (p?.blendCross || [])) ok = patchAudioParam(prm, Math.max(0, gCross)) && ok;
          scheduleMidiAnalyzerSync(ok && !!(p?.blendSame?.length));
        }
      },
      crossfeedLevel: {
        label: "Crossfeed level (lv)", mode: "continuous", min: -24, max: 0,
        set: (v) => {
          if (!setStageParam("Crossfeed Filter", "lv", v, -24, 0)) return;
          const p = audioEngine.activePatch;
          let ok = !!(p?.crossfeedGain?.length);
          for (const prm of (p?.crossfeedGain || [])) ok = patchAudioParam(prm, midiDb2Lin(v)) && ok;
          scheduleMidiAnalyzerSync(ok);
        }
      },
      peqMaster: {
        label: "PEQ master gain (mg)", mode: "continuous", min: -24, max: 24,
        set: (v) => {
          const stage = findMidiStage("15Band PEQ") || findMidiStage("PEQ");
          if (!stage) return;
          if (!stage.parameters) stage.parameters = {};
          stage.parameters.mg = Math.max(-24, Math.min(24, v));
          const ok = patchAudioParam(audioEngine.activePatch?.peqMasterGain, midiDb2Lin(v));
          scheduleMidiAnalyzerSync(ok);
        }
      },
      tiltSlope: {
        label: "Tilt slope (sl)", mode: "continuous", min: -12, max: 12,
        set: (v) => {
          if (!setStageParam("Tilt EQ", "sl", v, -12, 12)) return;
          scheduleMidiAnalyzerSync(false);
        }
      }
    };

    function loadMidiMappings() {
      try {
        const raw = localStorage.getItem(MIDI_PREFS_KEY);
        midiState.mappings = raw ? (JSON.parse(raw).mappings || []) : [];
      } catch (_) { midiState.mappings = []; }
    }

    function saveMidiMappings() {
      try { localStorage.setItem(MIDI_PREFS_KEY, JSON.stringify({ mappings: midiState.mappings })); } catch (_) {}
    }

    function midiMappingLabel(m) {
      if (!m) return "—";
      const what = m.kind === "note" ? `Note ${m.number}` : `CC${m.number}`;
      return `${what} ch${m.channel + 1}${m.portName ? ` · ${m.portName}` : ""}`;
    }

    function renderMidiLearnList() {
      const host = document.getElementById("midiLearnList");
      if (!host) return;
      host.innerHTML = "";
      for (const [id, target] of Object.entries(MIDI_TARGETS)) {
        const mapping = midiState.mappings.find((m) => m.target === id);
        const row = document.createElement("div");
        row.className = "flex flex-wrap items-center gap-2 px-2.5 py-1.5 rounded-xl bg-white/[0.04] border border-white/10 text-[11px]";
        const label = document.createElement("span");
        label.className = "text-slate-200 font-medium min-w-[150px]";
        label.textContent = target.label;
        const mapped = document.createElement("span");
        mapped.className = "font-mono text-sky-200";
        mapped.textContent = midiMappingLabel(mapping);
        const learnBtn = document.createElement("button");
        learnBtn.type = "button";
        learnBtn.className = "lg-btn px-2 py-0.5 text-[10px] font-semibold" + (midiState.learnTarget === id ? " lg-btn-amber" : "");
        learnBtn.textContent = midiState.learnTarget === id ? "Move a control…" : "Learn";
        learnBtn.addEventListener("click", () => {
          midiState.learnTarget = midiState.learnTarget === id ? null : id;
          renderMidiLearnList();
          if (midiState.learnTarget) showToast(`MIDI learn: move a control for “${target.label}” (Esc cancels).`, "info");
        });
        row.appendChild(label);
        row.appendChild(mapped);
        row.appendChild(learnBtn);
        if (mapping) {
          const clearBtn = document.createElement("button");
          clearBtn.type = "button";
          clearBtn.className = "lg-btn px-2 py-0.5 text-[10px]";
          clearBtn.textContent = "Clear";
          clearBtn.addEventListener("click", () => {
            midiState.mappings = midiState.mappings.filter((m) => m.target !== id);
            saveMidiMappings();
            renderMidiLearnList();
          });
          row.appendChild(clearBtn);
        }
        host.appendChild(row);
      }
    }

    function handleMidiMessage(event) {
      const data = event.data;
      if (!data || data.length < 2) return;
      // Instrumentation for the Live-tab detail readout (js/24).
      const descKind = (data[0] & 0xf0) === 0xb0 ? "CC" : (data[0] & 0xf0) === 0x90 ? "Note" : "0x" + (data[0] & 0xf0).toString(16);
      window.__lastMidiEvent = `${descKind}${data[1]} ch${(data[0] & 0x0f) + 1} = ${data.length > 2 ? data[2] : 0}`;
      const status = data[0] & 0xf0;
      const channel = data[0] & 0x0f;
      const number = data[1];
      const value = data.length > 2 ? data[2] : 0;
      const port = event.srcElement || event.target;
      const portId = port?.id || "";
      const portName = port?.name || "";

      if (midiState.learnTarget) {
        let kind = null;
        if (status === 0xb0) kind = "cc";
        else if (status === 0x90 && value > 0) kind = "note";
        if (!kind) return;
        const targetId = midiState.learnTarget;
        midiState.mappings = midiState.mappings.filter((m) => m.target !== targetId);
        const mapping = { target: targetId, kind, channel, number, portId, portName };
        midiState.mappings.push(mapping);
        saveMidiMappings();
        midiState.learnTarget = null;
        renderMidiLearnList();
        showToast(`MIDI mapped: ${MIDI_TARGETS[targetId].label} ← ${midiMappingLabel(mapping)}`, "success");
        return;
      }

      const kind = status === 0xb0 ? "cc" : (status === 0x90 && value > 0 ? "note" : null);
      if (!kind) return;
      const selectedPort = document.getElementById("midiInputSelect")?.value || "";
      if (selectedPort && portId && selectedPort !== portId) return;
      for (const m of midiState.mappings) {
        if (m.kind !== kind || m.channel !== channel || m.number !== number) continue;
        if (m.portId && portId && m.portId !== portId) continue;
        const target = MIDI_TARGETS[m.target];
        if (!target) continue;
        const v01 = Math.max(0, Math.min(1, value / 127));
        if (target.mode === "toggle") {
          if (v01 > 0.5) target.set(v01);
        } else {
          target.set(target.min + v01 * (target.max - target.min));
        }
      }
    }

    function refreshMidiPorts() {
      const sel = document.getElementById("midiInputSelect");
      const statusEl = document.getElementById("midiStatusText");
      if (!sel || !midiState.access) {
        if (statusEl && !midiState.access) statusEl.textContent = "Web MIDI not enabled";
        return;
      }
      const prev = sel.value;
      sel.innerHTML = "";
      const all = document.createElement("option");
      all.value = "";
      all.textContent = "All MIDI inputs";
      sel.appendChild(all);
      let count = 0;
      for (const port of midiState.access.inputs.values()) {
        port.onmidimessage = handleMidiMessage;
        const opt = document.createElement("option");
        opt.value = port.id;
        opt.textContent = port.name || port.manufacturer || `MIDI input ${++count}`;
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
      if (statusEl) statusEl.textContent = count > 0 ? `${count} MIDI input(s) listening` : "No MIDI inputs connected";
    }

    async function enableMidi() {
      const statusEl = document.getElementById("midiStatusText");
      if (!navigator.requestMIDIAccess) {
        if (statusEl) statusEl.textContent = "Web MIDI unsupported here (Chromium required)";
        showToast("Web MIDI is not available in this browser — use Chrome/Chromium for MIDI control.", "error");
        return;
      }
      try {
        midiState.access = await navigator.requestMIDIAccess({ sysex: false });
        midiState.access.onstatechange = () => { refreshMidiPorts(); };
        refreshMidiPorts();
        showToast("MIDI enabled — use Learn, then move a knob/fader.", "success");
      } catch (err) {
        if (statusEl) statusEl.textContent = "MIDI access denied";
        showToast(`MIDI access failed: ${err?.message || err}`, "error");
      }
    }

    function initMidiUi() {
      loadMidiMappings();
      renderMidiLearnList();
      document.getElementById("midiEnableBtn")?.addEventListener("click", enableMidi);
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && midiState.learnTarget) {
          midiState.learnTarget = null;
          renderMidiLearnList();
        }
      });
      const statusEl = document.getElementById("midiStatusText");
      if (statusEl && !navigator.requestMIDIAccess) {
        statusEl.textContent = "Web MIDI unsupported here (Chromium required)";
      }
    }

    initMidiUi();
