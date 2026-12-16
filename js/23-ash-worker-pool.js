/**
 * Main-thread side of the ASH worker pool (js/22-ash-worker.js).
 *
 * Workers import the same DSP kernels the page uses, keep their grid rows
 * resident between stages, and are partitioned by elevation so that the
 * order-sensitive reductions (per-elevation dB means) accumulate in exactly
 * the main thread's order. Any failure (no Worker support, script error,
 * task exception) fails the session and the caller falls back to the
 * original main-thread implementation unchanged.
 */
const ASH_WORKER_SCRIPT_VERSION = (() => {
  try {
    const src = (document.currentScript && document.currentScript.src) || "";
    const m = src.match(/[?&]v=([^&]+)/);
    return m ? m[1] : "";
  } catch (_) {
    return "";
  }
})();

const ashWorkerPool = { recs: null, nextId: 1 };

function ensureAshWorkerRecords() {
  if (ashWorkerPool.recs) {
    const alive = ashWorkerPool.recs.filter((r) => !r.failed);
    if (alive.length) {
      ashWorkerPool.recs = alive;
      return alive;
    }
    ashWorkerPool.recs = null;
  }
  // Leave one core for the main thread (UI, audio, progress); cap at 8
  // because each worker holds its own clone of the SOFA/room payloads.
  const count = Math.max(1, Math.min(8, (navigator.hardwareConcurrency || 2) - 1));
  const url = `js/22-ash-worker.js${ASH_WORKER_SCRIPT_VERSION ? `?v=${ASH_WORKER_SCRIPT_VERSION}` : ""}`;
  const recs = [];
  for (let i = 0; i < count; i++) {
    const w = new Worker(url);
    const rec = { w, failed: false, pending: new Map() };
    const rejectAll = (err) => {
      rec.failed = true;
      for (const p of rec.pending.values()) p.reject(err);
      rec.pending.clear();
      try { w.terminate(); } catch (_) {}
    };
    w.onmessage = (e) => {
      const d = e.data || {};
      const p = rec.pending.get(d.id);
      if (d.progress) {
        // Coalesce progress DOM writes on the main thread (max ~20/s/worker).
        const now = performance.now();
        if (d.frac < 1 && now - (rec.lastProgressAt || 0) < 50) return;
        rec.lastProgressAt = now;
        if (p && p.onProgress) { try { p.onProgress(d.frac, d.label); } catch (_) {} }
        return;
      }
      if (!p) return;
      rec.pending.delete(d.id);
      if (d.ok) p.resolve(d);
      else p.reject(new Error(d.error || "ASH worker task failed"));
    };
    w.onerror = (e) => rejectAll(new Error((e && e.message) || "ASH worker error"));
    w.onmessageerror = () => rejectAll(new Error("ASH worker message error"));
    recs.push(rec);
  }
  ashWorkerPool.recs = recs;
  return recs;
}

function ashWorkerCall(rec, msg, onProgress, transfer) {
  return new Promise((resolve, reject) => {
    if (rec.failed) {
      reject(new Error("ASH worker unavailable"));
      return;
    }
    const id = ashWorkerPool.nextId++;
    // Safety net only (legit tasks are far shorter): a silently-dead worker
    // must reject so the caller falls back to the main thread instead of
    // hanging generation forever.
    const timer = setTimeout(() => {
      if (rec.pending.delete(id)) reject(new Error("ASH worker task timed out"));
    }, 600000);
    rec.pending.set(id, {
      onProgress,
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); }
    });
    try {
      rec.w.postMessage({ id, ...msg }, transfer || []);
    } catch (err) {
      rec.pending.delete(id);
      clearTimeout(timer);
      reject(err);
    }
  });
}

function createAshWorkerSession() {
  try {
    if (typeof Worker === "undefined") return null;
    const recs = ensureAshWorkerRecords();
    if (!recs || !recs.length) return null;
    const session = {
      recs,
      failed: false,
      released: false,
      fail(err) {
        session.failed = true;
        session.release();
        if (err) console.warn("ASH worker session failed, using main thread:", err);
      },
      release() {
        if (session.released) return;
        session.released = true;
        for (const rec of session.recs) {
          try { rec.w.postMessage({ id: 0, type: "reset" }); } catch (_) {}
        }
      },
      ownerOfElev(ei) {
        return ei % session.recs.length;
      },
      elevsForWorker(wi) {
        const out = [];
        for (let ei = 0; ei < ASH_GRID_ELEVS.length; ei++) if (session.ownerOfElev(ei) === wi) out.push(ei);
        return out;
      },
      broadcast(type, payload = {}, onProgress) {
        return Promise.all(session.recs.map((rec, wi) =>
          ashWorkerCall(rec, { type, ...payload }, onProgress ? (frac, label) => onProgress(wi, frac, label) : undefined)
        ));
      },
      runOwned(type, payload = {}, onProgress) {
        return Promise.all(session.recs.map((rec, wi) => {
          const elevIndices = session.elevsForWorker(wi);
          if (!elevIndices.length) return Promise.resolve(null);
          return ashWorkerCall(rec, { type, elevIndices, ...payload }, onProgress ? (frac, label) => onProgress(wi, frac, label) : undefined);
        }));
      },
      async initSofa(sofa, opts) {
        await session.broadcast("initSofa", {
          dirFixUi: opts.dirFixUi,
          sofa: {
            fs: sofa.fs,
            nMeasurements: sofa.nMeasurements,
            nReceivers: sofa.nReceivers,
            irLen: sofa.irLen,
            irFlat: sofa.irFlat,
            sourcePositions: sofa.sourcePositions
          }
        });
      },
      async buildRows(onProgress) {
        const fracs = new Array(session.recs.length).fill(0);
        const weights = session.recs.map((_, wi) => session.elevsForWorker(wi).length);
        const total = ASH_GRID_ELEVS.length;
        const results = await session.runOwned("buildRows", {}, (wi, frac, label) => {
          fracs[wi] = frac || 0;
          if (onProgress) {
            const done = fracs.reduce((acc, f, i) => acc + f * weights[i], 0);
            onProgress(done / total, label);
          }
        });
        const segments = [];
        const nearestByEi = new Map();
        results.forEach((res, wi) => {
          if (!res) return;
          const eis = session.elevsForWorker(wi);
          eis.forEach((ei, k) => {
            const per = ASH_GRID_AZIMS.length * 2 * ASH_TOTAL_SAMPLES_HRIR;
            segments.push({ ei, flat: res.flat.subarray(k * per, (k + 1) * per) });
            nearestByEi.set(ei, res.nearestAll.subarray(k * ASH_GRID_AZIMS.length, (k + 1) * ASH_GRID_AZIMS.length));
          });
        });
        return { segments, nearestByEi };
      },
      async collectRows() {
        const results = await session.runOwned("collectRows");
        const segments = [];
        results.forEach((res) => {
          if (!res) return;
          res.eis.forEach((ei, k) => {
            const per = ASH_GRID_AZIMS.length * 2 * ASH_TOTAL_SAMPLES_HRIR;
            segments.push({ ei, flat: res.flat.subarray(k * per, (k + 1) * per) });
          });
        });
        return segments;
      },
      scaleRows(factor) {
        return session.broadcast("scaleRows", { factor });
      },
      forceSymmetry(mode) {
        return session.broadcast("forceSymmetry", { mode });
      },
      async dfEqRows(onProgress) {
        const fracs = new Array(session.recs.length).fill(0);
        const weights = session.recs.map((_, wi) => session.elevsForWorker(wi).length);
        const results = await session.runOwned("dfEqRows", {}, (wi, frac, label) => {
          fracs[wi] = frac || 0;
          if (onProgress) {
            const done = fracs.reduce((acc, f, i) => acc + f * weights[i], 0);
            onProgress(done / ASH_GRID_ELEVS.length, label);
          }
        });
        const elevResults = new Array(ASH_GRID_ELEVS.length);
        for (const res of results) {
          if (!res) continue;
          for (const item of res.avgs) elevResults[item.ei] = item.avg;
        }
        return elevResults;
      },
      applyFir256(fir256) {
        return session.broadcast("applyFir256", { fir256 });
      },
      applyLfSuppression(params) {
        return session.broadcast("applyLfSuppression", params);
      },
      roundRows() {
        return session.broadcast("roundRows");
      },
      // Chunked reflective Gaussian smoothing: data is staged once per
      // worker, then output ranges are computed in parallel. Each output's
      // arithmetic order matches gaussianSmooth1dReflect exactly.
      async gaussianSmooth(data, sigma) {
        const n = data.length;
        if (!(sigma > 0) || n <= 1) return Float64Array.from(data);
        await session.broadcast("setSmoothData", { data });
        const W = session.recs.length;
        const chunkSize = Math.max(1, Math.ceil(n / (W * 4)));
        const ranges = [];
        for (let s = 0; s < n; s += chunkSize) ranges.push([s, Math.min(n, s + chunkSize)]);
        const out = new Float64Array(n);
        await Promise.all(ranges.map(([start, end], ri) =>
          ashWorkerCall(session.recs[ri % W], { type: "gaussianSmoothChunk", sigma, start, end })
            .then((res) => { out.set(res.segment, start); })
        ));
        return out;
      },
      async smoothGaussianOctave(halfMag, fraction) {
        const prep = smoothGaussianOctavePrepareAsh(halfMag, fraction);
        const smoothed = await session.gaussianSmooth(prep.logSpectrum, prep.sigma);
        return smoothGaussianOctaveFinishAsh(prep, smoothed);
      },
      async analyzeBrir(params) {
        const res = await ashWorkerCall(session.recs[0], { type: "analyzeBrir", ...params });
        return {
          spectraByKey: { LL: res.spectraList[0], LR: res.spectraList[1], RL: res.spectraList[2], RR: res.spectraList[3] },
          spectraList: res.spectraList,
          telemetry: res.telemetry,
          nFft: res.nFft,
          preparedFromPreset: res.preparedFromPreset,
          outerGreater: res.outerGreater
        };
      },
      setRoom(payload) {
        return session.broadcast("setRoom", payload);
      },
      setLf(payload) {
        return session.broadcast("setLf", payload);
      },
      async dfCalib(elevDegs, onProgress) {
        const byWorker = session.recs.map(() => ({ elevDegs: [], gridEis: [] }));
        for (const elevDeg of elevDegs) {
          const ei = Math.trunc((elevDeg + 60) / 5);
          const bucket = byWorker[session.ownerOfElev(ei)];
          bucket.elevDegs.push(elevDeg);
          bucket.gridEis.push(ei);
        }
        const fracs = new Array(session.recs.length).fill(0);
        const results = await Promise.all(session.recs.map((rec, wi) => {
          const bucket = byWorker[wi];
          if (!bucket.elevDegs.length) return Promise.resolve(null);
          return ashWorkerCall(rec, { type: "dfCalib", elevDegs: bucket.elevDegs, gridEis: bucket.gridEis }, (frac, label) => {
            fracs[wi] = frac || 0;
            if (onProgress) {
              const done = fracs.reduce((acc, f, i) => acc + f * byWorker[i].elevDegs.length, 0);
              onProgress(done / Math.max(1, elevDegs.length), label);
            }
          });
        }));
        const byDeg = new Map();
        for (const res of results) {
          if (!res) continue;
          for (const item of res.avgs) byDeg.set(item.elevDeg, item.avg);
        }
        return elevDegs.map((d) => byDeg.get(d));
      },
      setEq(payload) {
        return session.broadcast("setEq", payload);
      },
      // Post-peak work is partitioned into many small direction batches
      // (not per-elevation): the combined result is a max, which is exact
      // under any partitioning, so finer batches stay bit-identical while
      // keeping all workers busy even when elevations are few (res0: 5).
      async postPeak(postGrid, grid, onProgress) {
        const dirs = [];
        for (const elevDeg of postGrid.elevs) {
          const ei = Math.trunc((elevDeg + 60) / 5);
          for (const azDeg of postGrid.azims) dirs.push({ ei, azDeg, aIdx: Math.trunc(azDeg / 5) });
        }
        const W = session.recs.length;
        const targetBatches = Math.max(W, W * 6);
        const chunkSize = Math.max(1, Math.ceil(dirs.length / targetBatches));
        const batches = [];
        for (let i = 0; i < dirs.length; i += chunkSize) batches.push(dirs.slice(i, i + chunkSize));
        const batchWorkers = batches.map((_, bi) => bi % W);
        const batchFracs = new Array(batches.length).fill(0);
        const results = await Promise.all(batches.map((batch, bi) => {
          const wi = batchWorkers[bi];
          const items = batch.map((d) => ({ azDeg: d.azDeg, L: grid[d.ei][d.aIdx].L, R: grid[d.ei][d.aIdx].R }));
          return ashWorkerCall(session.recs[wi], { type: "postPeakBatch", items }, (frac, label) => {
            batchFracs[bi] = frac || 0;
            if (onProgress) {
              const done = batches.reduce((acc, b, bj) => acc + b.length * batchFracs[bj], 0);
              onProgress(done / Math.max(1, dirs.length), label);
            }
          });
        }));
        let peak = 0;
        for (const res of results) if (res && isFinite(res.peak)) peak = Math.max(peak, res.peak);
        return peak;
      }
    };
    return session;
  } catch (_) {
    return null;
  }
}

// Runs the analyzer's pure compute half in a worker and applies the result
// exactly as analyzeBrirSpectraAndTelemetry would. Returns false when the
// session is unusable so the caller can run the synchronous path.
async function applyWorkerBrirSpectra(session) {
  if (!session || session.failed || !state.brirLoaded || !state.brirRawChannels) return false;
  const irParamsRaw = getEffeTuneIrStageParams();
  const data = await session.analyzeBrir({
    rawChs: state.brirRawChannels,
    fs: state.sampleRate,
    channelOrder: state.channelOrder,
    timeWindow: state.brirTimeWindow,
    irParams: irParamsRaw ? { dc: irParamsRaw.dc, co: irParamsRaw.co, dt: irParamsRaw.dt, tr: irParamsRaw.tr } : null,
    freqGrid
  });
  applyBrirSpectraData(data, state.sampleRate);
  return true;
}

// BS.1770 integrated LUFS in a worker (identical code path via the imported
// js/14 kernel). Channel slices are transferred zero-copy after slicing.
// Returns null on any failure so callers fall back to the synchronous path.
async function computeIntegratedLufsInWorker(channels, fs) {
  try {
    if (typeof Worker === "undefined") return null;
    const recs = ensureAshWorkerRecords();
    if (!recs || !recs.length) return null;
    const slices = channels.map((ch) => ch.slice());
    const res = await ashWorkerCall(recs[0], { type: "lufs", fs, channels: slices }, undefined, slices.map((a) => a.buffer));
    return typeof res.lufs === "number" ? res.lufs : null;
  } catch (_) {
    return null;
  }
}

// Worker-backed equivalent of buildAshHrirGridDataset's stages. The
// main-thread-only steps (elevation averaging, min-phase FIR design, sparse
// CTF adjustment, CTF magnitudes) are replicated here in the same order.
async function buildAshHrirGridDatasetWorker(src, opts, session) {
  const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
  const assembleGrid = (segments) => {
    const grid = ASH_GRID_ELEVS.map(() => ASH_GRID_AZIMS.map(() => ({ L: new Float64Array(ASH_TOTAL_SAMPLES_HRIR), R: new Float64Array(ASH_TOTAL_SAMPLES_HRIR) })));
    for (const seg of segments) {
      for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
        const base = a * 2 * ASH_TOTAL_SAMPLES_HRIR;
        grid[seg.ei][a].L.set(seg.flat.subarray(base, base + ASH_TOTAL_SAMPLES_HRIR));
        grid[seg.ei][a].R.set(seg.flat.subarray(base + ASH_TOTAL_SAMPLES_HRIR, base + 2 * ASH_TOTAL_SAMPLES_HRIR));
      }
    }
    return grid;
  };

  if (opts.onProgress) await opts.onProgress(0, "Stage 1/6: starting workers & loading HRIR dataset...");
  await session.initSofa(src, opts);
  const built = await session.buildRows((frac, label) => {
    if (opts.onProgress) return opts.onProgress(frac, label);
  });
  const nearestIndices = [];
  for (let ei = 0; ei < ASH_GRID_ELEVS.length; ei++) {
    const rowNearest = built.nearestByEi.get(ei);
    for (let a = 0; a < ASH_GRID_AZIMS.length; a++) nearestIndices.push(rowNearest[a]);
  }

  if (opts.preprocessed) {
    return { grid: assembleGrid(built.segments), positions: src.sourcePositions, nearestIndices, ctf: null };
  }

  if (opts.onProgress) await opts.onProgress(0.55, "Stage 2/6: HRIR diffuse-field EQ (raw SOFA workflow)...");
  const elevResults = await session.dfEqRows((frac, label) => {
    if (opts.onProgress) return opts.onProgress(0.55 + 0.2 * frac, label);
  });
  let numResults = 0;
  const avgDb = new Float64Array(dfHalf);
  for (const res of elevResults) {
    let s = 0;
    for (let b = 0; b < dfHalf; b++) s += Math.abs(res[b]);
    if (s > 0) { numResults++; for (let b = 0; b < dfHalf; b++) avgDb[b] += res[b]; }
  }
  if (numResults > 0) for (let b = 0; b < dfHalf; b++) avgDb[b] /= numResults;
  const avgMag = new Float64Array(dfHalf);
  for (let b = 0; b < dfHalf; b++) avgMag[b] = Math.pow(10.0, avgDb[b] / 20.0);

  const positions = src.sourcePositions;
  const roundedDirs = roundedDirectionsFromIndicesAsh(nearestIndices, positions);
  const uniqueRounded = new Set(roundedDirs.map(([az, el]) => `${az},${el}`));
  const uniqueElevations = new Set();
  for (let m = 0; m < src.nMeasurements; m++) uniqueElevations.add(Math.round((Number(positions[m * 3 + 1]) || 0) * 1000) / 1000);
  let adjMagSm = null;
  if (uniqueRounded.size < 16 || uniqueElevations.size === 1) {
    if (opts.onProgress) await opts.onProgress(0.78, "Stage 2/6: Sparse-direction CTF adjustment filter...");
    adjMagSm = await adjustCtfBasedOnDirectionsAsh(roundedDirs, opts.onProgress);
    for (let b = 0; b < dfHalf; b++) avgMag[b] *= adjMagSm[b];
  }

  const flattenedMag = levelSpectrumEndsAsh(avgMag, 120, 18500, dfNf, 44100, 0);
  const lvlMag = await session.smoothGaussianOctave(flattenedMag, 12);
  const avgMagSm = await session.smoothGaussianOctave(avgMag, 6);
  const lvlMagSm = await session.smoothGaussianOctave(lvlMag, 6);
  const invMag = new Float64Array(dfHalf);
  for (let b = 0; b < dfHalf; b++) invMag[b] = Math.pow(10.0, (-20.0 * Math.log10(Math.max(lvlMagSm[b], 1e-12))) / 20.0);
  const dfFir = buildMinPhaseFilterAsh(invMag, dfNf, 1024, "enhanced");
  const fir256 = dfFir.slice(0, ASH_TOTAL_SAMPLES_HRIR);

  await session.applyFir256(fir256);
  if (opts.lfSuppression) {
    if (opts.onProgress) await opts.onProgress(0.88, "Stage 2/6: HRIR LF suppression (Butterworth HP)...");
    await session.applyLfSuppression({ cutoffHz: opts.suppCutoffHz, zeroPhase: opts.suppZeroPhase });
  }
  await session.roundRows();

  const grid = assembleGrid(await session.collectRows());

  const ctfMagDbOf = (magHalf, truncLen) => {
    const fir = buildMinPhaseFilterAsh(magHalf, dfNf, truncLen, "enhanced");
    const mag = rfftMagnitudeAsh(fir, dfNf);
    const db = new Float64Array(dfHalf);
    for (let b = 0; b < dfHalf; b++) db[b] = 20.0 * Math.log10(Math.max(mag[b], 1e-12));
    return db;
  };
  const ctf = {
    plainDb: ctfMagDbOf(avgMagSm, 4096),
    leDb: ctfMagDbOf(lvlMagSm, 4096),
    adjDb: adjMagSm ? ctfMagDbOf(adjMagSm, 1024) : null
  };
  return { grid, positions, nearestIndices, ctf };
}

// Pre-warm the pool on idle after load: spawn workers and round-trip a ping
// so importScripts + JIT happen before the first synthesis instead of on
// its critical path (empty HTTP cache / incognito first Generate).
function prewarmAshWorkers() {
  try {
    if (typeof Worker === "undefined") return;
    const recs = ensureAshWorkerRecords();
    for (const rec of recs) ashWorkerCall(rec, { type: "ping" }).catch(() => {});
  } catch (_) {}
}
if (typeof requestIdleCallback === "function") requestIdleCallback(() => prewarmAshWorkers(), { timeout: 4000 });
else setTimeout(prewarmAshWorkers, 1000);
