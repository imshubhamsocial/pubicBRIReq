/**
 * ASH synthesis worker. Imports the exact same classic scripts the page
 * loads (02/03/14/16a/16) so every DSP kernel here is the identical code
 * path as the main-thread fallback — results are bit-identical by
 * construction. The worker only ever receives plain typed-array data and
 * task indices; all DOM/fetch/AudioContext work stays on the main thread.
 * Tasks are partitioned by grid elevation so per-elevation reductions keep
 * the main thread's accumulation order.
 */
const _ashWorkerVer = new URLSearchParams(self.location.search).get("v");
const _ashWorkerSfx = _ashWorkerVer ? `?v=${_ashWorkerVer}` : "";
importScripts(
  `02-dsp-utilities.js${_ashWorkerSfx}`,
  `03-brir-fft-and-parsers.js${_ashWorkerSfx}`,
  `14-mushra-loudness-and-generation.js${_ashWorkerSfx}`,
  `16a-ash-catalog.js${_ashWorkerSfx}`,
  `16-ash-toolset.js${_ashWorkerSfx}`
);

const ashW = {
  sofa: null,
  dirFix: null,
  lpSosShift: null,
  populateSamples: 0,
  rows: new Map(), // elevIdx -> { cells: [{L,R} x72], nearest: [72] }
  preparedByIdx: new Map(),
  room: null, // { sectorChs, customRoomChs, flAzDeg, frAzDeg, nFft }
  lf: null, // { subIr, hpSos, fbFiltering, invAvgB, subActive }
  eq: null, // { plan, cropSamples, legacyBiquads }
  smoothData: null // Float64Array staged for gaussianSmoothChunk tasks
};

function ashWReset() {
  ashW.sofa = null;
  ashW.dirFix = null;
  ashW.lpSosShift = null;
  ashW.populateSamples = 0;
  ashW.rows = new Map();
  ashW.preparedByIdx = new Map();
  ashW.room = null;
  ashW.lf = null;
  ashW.eq = null;
  ashW.smoothData = null;
}

function ashWPrepareIdx(idx) {
  let prep = ashW.preparedByIdx.get(idx);
  if (prep) return prep;
  const src = ashW.sofa;
  const prepChans = [];
  for (let c = 0; c < 2; c++) {
    const recIdx = Math.min(c, src.nReceivers - 1);
    const raw = new Float64Array(src.irLen);
    const base = (idx * src.nReceivers + recIdx) * src.irLen;
    for (let i = 0; i < src.irLen; i++) raw[i] = Number(src.irFlat[base + i]) || 0;
    prepChans.push(src.fs !== 44100 ? resamplePolyAsh(raw, src.fs, 44100) : raw);
  }
  const lpChans = prepChans.map((ch) => sosFilterAsh(ch, ashW.lpSosShift));
  let earliest = Infinity;
  for (const arr of lpChans) {
    let bi = 0;
    for (let i = 1; i < arr.length; i++) if (arr[i] > arr[bi]) bi = i;
    if (bi < earliest) earliest = bi;
  }
  const prepTargetIdx = Math.min(58, Math.min(prepChans[0].length, prepChans[1].length) - 1);
  prep = { chans: prepChans, shift: prepTargetIdx - earliest };
  ashW.preparedByIdx.set(idx, prep);
  return prep;
}

function ashWBuildRows(elevIndices, progress) {
  const src = ashW.sofa;
  const positions = src.sourcePositions;
  let doneCells = 0;
  const totalCells = Math.max(1, elevIndices.length * ASH_GRID_AZIMS.length);
  for (const ei of elevIndices) {
    const cells = ASH_GRID_AZIMS.map(() => ({ L: new Float64Array(ASH_TOTAL_SAMPLES_HRIR), R: new Float64Array(ASH_TOTAL_SAMPLES_HRIR) }));
    const nearest = [];
    for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
      const idx = sofaFindNearestDirectionAsh(positions, src.nMeasurements, ASH_GRID_AZIMS[a], ASH_GRID_ELEVS[ei], ashW.dirFix);
      nearest.push(idx);
      const prep = ashWPrepareIdx(idx);
      const chans = prep.chans;
      const shift = prep.shift;
      const copyN = Math.min(ashW.populateSamples, chans[0].length, ASH_TOTAL_SAMPLES_HRIR);
      const cell = cells[a];
      const dsts = [cell.L, cell.R];
      for (let c = 0; c < 2; c++) {
        for (let i = 0; i < copyN; i++) {
          const sIdx = i - shift;
          dsts[c][i] = sIdx >= 0 && sIdx < chans[c].length ? chans[c][sIdx] : 0;
        }
      }
      doneCells++;
      if (doneCells % 12 === 0) progress(doneCells / totalCells, "Stage 1/6: Building HRIR grid (nearest-direction mapping)...");
    }
    ashW.rows.set(ei, { cells, nearest });
  }
  progress(1, "Stage 1/6: Building HRIR grid (nearest-direction mapping)...");
  const flat = new Float64Array(elevIndices.length * ASH_GRID_AZIMS.length * 2 * ASH_TOTAL_SAMPLES_HRIR);
  const nearestAll = new Int32Array(elevIndices.length * ASH_GRID_AZIMS.length);
  elevIndices.forEach((ei, k) => {
    const row = ashW.rows.get(ei);
    nearestAll.set(row.nearest, k * ASH_GRID_AZIMS.length);
    row.cells.forEach((cell, a) => {
      const base = (((k * ASH_GRID_AZIMS.length) + a) * 2) * ASH_TOTAL_SAMPLES_HRIR;
      flat.set(cell.L, base);
      flat.set(cell.R, base + ASH_TOTAL_SAMPLES_HRIR);
    });
  });
  return { flat, nearestAll, transfer: [flat.buffer, nearestAll.buffer] };
}

function ashWSortedEis() {
  return [...ashW.rows.keys()].sort((x, y) => x - y);
}

// Writes the raw (pre-LF) pair into caller-owned buffers (zero-filled
// first): identical values to allocating fresh arrays per direction.
function ashWBuildSigPairInto(cellL, cellR, azDeg, sigL, sigR) {
  const nFft = ashW.room.nFft;
  sigL.fill(0); sigR.fill(0);
  sigL.set(cellL);
  sigR.set(cellR);
  if (ashW.room.sectorChs) {
    const sec = ashW.room.sectorChs[ashRoomSectorIdx(azDeg, ashW.room.sectorChs.length)];
    const sL = sec[0], sR = sec[1];
    for (let i = 0; i < nFft; i++) { sigL[i] += sL[i]; sigR[i] += sR[i]; }
  }
  const cp = ashWCustomPairForAz(azDeg);
  if (cp) for (let i = 0; i < nFft; i++) { sigL[i] += cp[0][i]; sigR[i] += cp[1][i]; }
}

function ashWRawDirBrirInto(row, azDeg, sigL, sigR) {
  const aIdx = Math.trunc(azDeg / 5);
  const cell = row.cells[aIdx];
  ashWBuildSigPairInto(cell.L, cell.R, azDeg, sigL, sigR);
}

function ashWPostPeakPair(pair) {
  let peak = 0;
  for (let ear = 0; ear < 2; ear++) {
    let sig = pair[ear];
    if (ashW.lf.invAvgB !== 1) for (let i = 0; i < sig.length; i++) sig[i] *= ashW.lf.invAvgB;
    if (ashW.lf.subActive) sig = ashWApplyLfStage(sig, ear);
    const conv = convolveFftPlanned(sig.subarray(0, ashW.eq.cropSamples), ashW.eq.plan);
    const lim = Math.min(ashW.eq.cropSamples, conv.length);
    const seg = ashWApplyLegacyEq(Float64Array.from(conv.subarray(0, lim)), ashW.eq.legacyBiquads);
    for (let i = 0; i < seg.length; i++) {
      const a = Math.abs(seg[i]);
      if (a > peak) peak = a;
    }
  }
  return peak;
}

function ashWCustomPairForAz(azDeg) {
  if (!ashW.room.customRoomChs) return null;
  const circDistDeg = (a, b) => { const x = Math.abs((((a - b) % 360) + 360) % 360); return Math.min(x, 360 - x); };
  return circDistDeg(azDeg, ashW.room.flAzDeg) <= circDistDeg(azDeg, ashW.room.frAzDeg)
    ? [ashW.room.customRoomChs[0], ashW.room.customRoomChs[1]]
    : [ashW.room.customRoomChs[2], ashW.room.customRoomChs[3]];
}

function ashWApplyLfStage(sig, ear) {
  let out = ashW.lf.fbFiltering ? sosFiltfiltAsh(sig, ashW.lf.hpSos) : sosFilterAsh(sig, ashW.lf.hpSos);
  const subEar = ashW.lf.subIr[ear];
  for (let i = 0; i < Math.min(out.length, subEar.length); i++) out[i] += subEar[i];
  return out;
}

function ashWApplyLegacyEq(data, biquads) {
  if (!biquads.length) return data;
  const tmp = new Float32Array(data.length);
  let cur = data;
  for (const bq of biquads) {
    applyBiquadBuffer(cur, tmp, bq);
    cur = Float64Array.from(tmp);
  }
  return cur;
}

async function ashWHandle(m, progress) {
  switch (m.type) {
    case "initSofa": {
      ashWReset();
      ashW.sofa = m.sofa;
      ashW.dirFix = ashDirFixFromUi(m.dirFixUi);
      ashW.lpSosShift = designButterworthSosAsh(10000, 44100, 8, "lp");
      ashW.populateSamples = Math.min(ASH_TOTAL_SAMPLES_HRIR, ashW.sofa.irLen);
      if (ashW.sofa.fs !== 44100) ashW.populateSamples = roundHalfEven((ashW.populateSamples * 44100) / ashW.sofa.fs);
      return {};
    }
    case "buildRows":
      return ashWBuildRows(m.elevIndices, progress);
    case "collectRows": {
      const eis = ashWSortedEis();
      const flat = new Float64Array(eis.length * ASH_GRID_AZIMS.length * 2 * ASH_TOTAL_SAMPLES_HRIR);
      eis.forEach((ei, k) => {
        const row = ashW.rows.get(ei);
        row.cells.forEach((cell, a) => {
          const base = (((k * ASH_GRID_AZIMS.length) + a) * 2) * ASH_TOTAL_SAMPLES_HRIR;
          flat.set(cell.L, base);
          flat.set(cell.R, base + ASH_TOTAL_SAMPLES_HRIR);
        });
      });
      return { eis, flat, transfer: [flat.buffer] };
    }
    case "scaleRows": {
      for (const ei of ashWSortedEis()) {
        for (const cell of ashW.rows.get(ei).cells) {
          for (const arr of [cell.L, cell.R]) for (let i = 0; i < arr.length; i++) arr[i] *= m.factor;
        }
      }
      return {};
    }
    case "forceSymmetry": {
      const totalAz = 72;
      const mirrorLeft = m.mode === "Mirror Left";
      for (const ei of ashWSortedEis()) {
        const cells = ashW.rows.get(ei).cells;
        for (let azim = 0; azim < totalAz; azim++) {
          const active = mirrorLeft ? azim <= Math.trunc(totalAz / 2) : (azim >= Math.trunc(totalAz / 2) || azim === 0);
          if (!active) continue;
          let azMirror = totalAz - azim;
          if (azMirror === totalAz) azMirror = 0;
          for (let chan = 0; chan < 2; chan++) {
            const srcKey = chan === 0 ? "R" : "L";
            const dstKey = chan === 0 ? "L" : "R";
            cells[azim][dstKey] = new Float64Array(cells[azMirror][srcKey]);
          }
        }
      }
      return {};
    }
    case "dfEqRows": {
      const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
      const eis = ashWSortedEis();
      const avgs = [];
      const transfer = [];
      const magBuf = new Float64Array(dfHalf);
      eis.forEach((ei, k) => {
        const row = ashW.rows.get(ei);
        const sumDb = new Float64Array(dfHalf);
        let count = 0;
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            const mag = rfftMagnitudeIntoAsh(row.cells[a][key], dfNf, magBuf);
            for (let b = 0; b < dfHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
            count++;
          }
        }
        const elevAvg = new Float64Array(dfHalf);
        if (count > 0) for (let b = 0; b < dfHalf; b++) elevAvg[b] = sumDb[b] / count;
        avgs.push({ ei, avg: elevAvg });
        transfer.push(elevAvg.buffer);
        progress((k + 1) / Math.max(1, eis.length), "Stage 2/6: HRIR diffuse-field EQ (averaging elevations)...");
      });
      return { avgs, transfer };
    }
    case "applyFir256": {
      const fir256 = m.fir256;
      const plan = convolveFftPlan(fir256, nextPowerOf2(ASH_TOTAL_SAMPLES_HRIR + fir256.length - 1));
      const eis = ashWSortedEis();
      eis.forEach((ei, k) => {
        const row = ashW.rows.get(ei);
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            const conv = convolveFftPlanned(row.cells[a][key], plan);
            const out = new Float64Array(ASH_TOTAL_SAMPLES_HRIR);
            out.set(conv.subarray(0, Math.min(ASH_TOTAL_SAMPLES_HRIR, conv.length)));
            row.cells[a][key] = out;
          }
        }
        progress((k + 1) / Math.max(1, eis.length), "Stage 2/6: HRIR diffuse-field EQ (applying)...");
      });
      return {};
    }
    case "applyLfSuppression": {
      for (const ei of ashWSortedEis()) {
        const row = ashW.rows.get(ei);
        for (let a = 0; a < ASH_GRID_AZIMS.length; a++) {
          for (const key of ["L", "R"]) {
            row.cells[a][key] = applyButterworthAsh(row.cells[a][key], m.cutoffHz, 44100, 9, "hp", m.zeroPhase);
          }
        }
      }
      return {};
    }
    case "roundRows": {
      for (const ei of ashWSortedEis()) {
        for (const cell of ashW.rows.get(ei).cells) {
          for (const key of ["L", "R"]) {
            const arr = cell[key];
            for (let i = 0; i < arr.length; i++) arr[i] = Math.fround(arr[i]);
          }
        }
      }
      return {};
    }
    case "setRoom":
      ashW.room = { sectorChs: m.sectorChs, customRoomChs: m.customRoomChs, flAzDeg: m.flAzDeg, frAzDeg: m.frAzDeg, nFft: m.nFft };
      return {};
    case "setLf":
      ashW.lf = { subIr: m.subIr, hpSos: m.hpSos, fbFiltering: m.fbFiltering, invAvgB: m.invAvgB, subActive: m.subActive };
      return {};
    case "dfCalib": {
      const dfNf = 65536, dfHalf = (dfNf >> 1) + 1;
      const avgs = [];
      const transfer = [];
      const sigL = new Float64Array(ashW.room.nFft);
      const sigR = new Float64Array(ashW.room.nFft);
      const magBuf = new Float64Array(dfHalf);
      m.elevDegs.forEach((elevDeg, k) => {
        const row = ashW.rows.get(m.gridEis[k]);
        const sumDb = new Float64Array(dfHalf);
        let count = 0;
        for (let az = 0; az < 360; az += 5) {
          ashWRawDirBrirInto(row, az, sigL, sigR);
          for (let ear = 0; ear < 2; ear++) {
            let sig = ear === 0 ? sigL : sigR;
            if (ashW.lf.invAvgB !== 1) for (let i = 0; i < sig.length; i++) sig[i] *= ashW.lf.invAvgB;
            if (ashW.lf.subActive) sig = ashWApplyLfStage(sig, ear);
            const mag = rfftMagnitudeIntoAsh(sig.subarray(0, Math.min(dfNf, sig.length)), dfNf, magBuf);
            for (let b = 0; b < dfHalf; b++) sumDb[b] += 20.0 * Math.log10(Math.max(mag[b], 1e-12));
            count++;
          }
        }
        const elevAvg = new Float64Array(dfHalf);
        if (count > 0) for (let b = 0; b < dfHalf; b++) elevAvg[b] = sumDb[b] / count;
        avgs.push({ elevDeg, avg: elevAvg });
        transfer.push(elevAvg.buffer);
        progress((k + 1) / Math.max(1, m.elevDegs.length), `Stage 5/6: DF calibration elevation ${elevDeg}°...`);
      });
      return { avgs, transfer };
    }
    case "setEq":
      ashW.eq = {
        plan: convolveFftPlan(m.eqFilter, nextPowerOf2(m.cropSamples + m.eqFilter.length - 1)),
        cropSamples: m.cropSamples,
        legacyBiquads: m.legacyBiquads || []
      };
      return {};
    case "postPeakBatch": {
      let peak = 0;
      const sigL = new Float64Array(ashW.room.nFft);
      const sigR = new Float64Array(ashW.room.nFft);
      m.items.forEach((item, k) => {
        ashWBuildSigPairInto(item.L, item.R, item.azDeg, sigL, sigR);
        const p = ashWPostPeakPair([sigL, sigR]);
        if (p > peak) peak = p;
        progress((k + 1) / Math.max(1, m.items.length), "Stage 6/6: Computing export peak over post grid...");
      });
      return { peak };
    }
    case "postPeak": {
      let peak = 0;
      let done = 0;
      const totalDirs = Math.max(1, m.gridEis.length * m.postAzims.length);
      const sigL = new Float64Array(ashW.room.nFft);
      const sigR = new Float64Array(ashW.room.nFft);
      m.gridEis.forEach((ei) => {
        const row = ashW.rows.get(ei);
        for (const azDeg of m.postAzims) {
          ashWRawDirBrirInto(row, azDeg, sigL, sigR);
          for (let ear = 0; ear < 2; ear++) {
            let sig = ear === 0 ? sigL : sigR;
            if (ashW.lf.invAvgB !== 1) for (let i = 0; i < sig.length; i++) sig[i] *= ashW.lf.invAvgB;
            if (ashW.lf.subActive) sig = ashWApplyLfStage(sig, ear);
            const conv = convolveFftPlanned(sig.subarray(0, ashW.eq.cropSamples), ashW.eq.plan);
            const lim = Math.min(ashW.eq.cropSamples, conv.length);
            const seg = ashWApplyLegacyEq(Float64Array.from(conv.subarray(0, lim)), ashW.eq.legacyBiquads);
            for (let i = 0; i < seg.length; i++) {
              const a = Math.abs(seg[i]);
              if (a > peak) peak = a;
            }
          }
          done++;
          if (done % 12 === 0) progress(done / totalDirs, "Stage 6/6: Computing export peak over post grid...");
        }
      });
      progress(1, "Stage 6/6: Computing export peak over post grid...");
      return { peak };
    }
    case "setSmoothData":
      ashW.smoothData = m.data;
      return {};
    case "gaussianSmoothChunk": {
      const out = new Float64Array(m.end - m.start);
      gaussianSmooth1dReflectRange(ashW.smoothData, m.sigma, m.start, m.end, out);
      return { segment: out, transfer: [out.buffer] };
    }
    case "analyzeBrir": {
      const data = computeBrirSpectraData({
        rawChs: m.rawChs,
        fs: m.fs,
        channelOrder: m.channelOrder,
        timeWindow: m.timeWindow,
        irParams: m.irParams,
        freqGridArr: m.freqGrid
      });
      const transfer = [];
      for (const s of data.spectraList) transfer.push(s.re.buffer, s.im.buffer, s.magSq.buffer);
      return {
        spectraList: data.spectraList,
        telemetry: data.telemetry,
        nFft: data.nFft,
        preparedFromPreset: data.preparedFromPreset,
        outerGreater: data.outerGreater,
        transfer
      };
    }
    case "lufs": {
      const buf = {
        sampleRate: m.fs,
        length: m.channels[0].length,
        numberOfChannels: m.channels.length,
        getChannelData(i) { return m.channels[i]; }
      };
      return { lufs: computeIntegratedLufs(buf) };
    }
    case "ping":
      return {};
    case "reset":
      ashWReset();
      return {};
    default:
      throw new Error(`Unknown ASH worker task: ${m.type}`);
  }
}

self.onmessage = async (e) => {
  const m = e.data;
  const id = m.id;
  const progress = (frac, label) => {
    try { self.postMessage({ id, progress: true, frac, label }); } catch (_) {}
  };
  try {
    const res = await ashWHandle(m, progress);
    const { transfer, ...data } = res || {};
    self.postMessage({ id, ok: true, ...data }, transfer || []);
  } catch (err) {
    try { self.postMessage({ id, ok: false, error: String((err && err.stack) || err) }); } catch (_) {}
  }
};
