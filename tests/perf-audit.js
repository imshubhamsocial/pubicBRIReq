/* perf-audit.js — paste into the DevTools console on the deployed page
 * (or run via Playwright evaluate) to dump the Phase-0 / iteration
 * measurements for the conditions card. Read-only; changes nothing.
 *
 * Usage: load a preset + BRIR, start live input if desired, then paste.
 * For CPU A/B numbers use the browser Task Manager (Helium: Shift+Esc):
 * 3 x 60 s median per configuration, same preset/device/rate/tab.
 */
(() => {
  const out = { when: new Date().toISOString() };
  const ae = window.audioEngine;
  out.ctx = ae?.ctx ? {
    state: ae.ctx.state,
    sampleRate: ae.ctx.sampleRate,
    baseLatencyMs: +((ae.ctx.baseLatency || 0) * 1000).toFixed(2),
    outputLatencyMs: ae.ctx.outputLatency != null ? +(ae.ctx.outputLatency * 1000).toFixed(2) : null,
    sinkId: ae.ctx.sinkId || "(default)"
  } : null;
  if (ae?.activeBranch) {
    const byType = {};
    for (const n of ae.activeBranch.nodes) {
      const t = n.constructor.name;
      byType[t] = (byType[t] || 0) + 1;
    }
    out.branch = {
      nodeCount: ae.activeBranch.nodes.length,
      byType,
      patchKeys: ae.activePatch ? Object.keys(ae.activePatch).filter((k) => ae.activePatch[k]) : [],
      rebuildSeq: ae.rebuildSeq,
      summary: document.getElementById("audioDspChainSummary")?.textContent || ""
    };
  }
  if (window.state?.brirRawChannels) {
    const TH = Math.pow(2, -20);
    out.brir = {
      file: state.brirFileName,
      fs: state.sampleRate,
      frames: state.brirRawChannels[0].length,
      lastAboveMinus120dBFS: state.brirRawChannels.reduce((acc, ch) => {
        for (let i = ch.length - 1; i >= 0; i--) {
          if (Math.abs(ch[i]) > TH) return Math.max(acc, i + 1);
        }
        return acc;
      }, 0)
    };
  }
  if (performance.memory) {
    out.memory = {
      usedJSHeapMB: +(performance.memory.usedJSHeapSize / 1048576).toFixed(1),
      limitMB: +(performance.memory.jsHeapSizeLimit / 1048576).toFixed(0)
    };
  }
  out.live = window.liveRoutingState ? {
    active: liveRoutingState.active,
    wantActive: liveRoutingState.wantActive,
    label: liveRoutingState.inputLabel,
    sinkNeedsRebind: !!liveRoutingState.sinkNeedsRebind,
    wedgeStage: liveRoutingState.wedgeStage || 0
  } : null;
  if (ae?.ctx && ae.analyserL) {
    const peak = (an) => {
      const buf = new Float32Array(an.fftSize);
      an.getFloatTimeDomainData(buf);
      let p = 0;
      for (const v of buf) p = Math.max(p, Math.abs(v));
      return p;
    };
    out.outputPeaks = { L: peak(ae.analyserL), R: peak(ae.analyserR), meterTapConnected: ae.meterTapConnected };
  }
  if (ae?.ctx?.getOutputTimestamp) {
    const ts = ae.ctx.getOutputTimestamp();
    out.outputTimestamp = { contextTime: ts.contextTime, performanceTime: ts.performanceTime };
  }
  out.activeTab = window.__uiActiveTab || "(analyze)";
  out.meterFps = window.__liveMeterFps || 30;
  out.engine = ae?.engineInfo || null;
  console.log(JSON.stringify(out, null, 2));
  return out;
})();

/* Wedge snapshot — run while audio is wedged (ctx "running" but silent):
 * samples ctx.currentTime 1 s apart to distinguish a frozen render clock
 * from a live clock with a dead device stream. Async: returns a Promise.
 *
 * (async () => {
 *   const ctx = audioEngine.ctx;
 *   const t0 = ctx.currentTime;
 *   await new Promise(r => setTimeout(r, 1000));
 *   return {
 *     state: ctx.state, sinkId: ctx.sinkId || "(default)",
 *     currentTimeAdvance1s: ctx.currentTime - t0,
 *     sinkNeedsRebind: liveRoutingState.sinkNeedsRebind,
 *     wedgeStage: liveRoutingState.wedgeStage,
 *     engine: audioEngine.engineInfo,
 *   };
 * })()
 */
