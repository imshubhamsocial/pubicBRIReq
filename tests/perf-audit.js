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
    label: liveRoutingState.inputLabel
  } : null;
  out.activeTab = window.__uiActiveTab || "(analyze)";
  out.meterFps = window.__liveMeterFps || 30;
  console.log(JSON.stringify(out, null, 2));
  return out;
})();
