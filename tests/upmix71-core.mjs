#!/usr/bin/env node
// upmix71 WASM core v2 oracle test: instantiate vendor/upmix71/upmix71.wasm
// (partitioned overlap-save, ABI 2) in Node, run deterministic stereo blocks,
// compare against an independent DIRECT-convolution JS reference of the same
// documented math (matrix -> ring delays -> dezippered gains -> per-path FIR
// -> preamp). Run: node tests/upmix71-core.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SR = 48000, SPK = 8, PATHS = 16, PART = 128, TAPS = 1024, MAXTAPS = 65536;
const f32 = Math.fround;

let seed = 424242;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x40000000 - 1; };

// --- synthetic IRs: decaying noise + sparse peaks, per path ---
const irs = new Float32Array(PATHS * TAPS);
for (let p = 0; p < PATHS; p++) {
  for (let k = 0; k < TAPS; k++) irs[p * TAPS + k] = rnd() * Math.exp(-k / 300) * 0.35;
  irs[p * TAPS + ((p * 37) % 200)] += 0.8 - 0.03 * p;
}

function lpCoeffs(fc, q, fs) {
  const w0 = 2 * Math.PI * fc / fs, cosW = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return [(1 - cosW) / 2 / a0, (1 - cosW) / a0, (1 - cosW) / 2 / a0, -2 * cosW / a0, (1 - alpha) / a0];
}
function makeParams(coeffs) {
  const p = new Float32Array(64);
  const gains   = [1, 1, 1, 1, 1, 1, 1, 1];
  const delays  = [0, 0, 0, 0, 0, 0, 10, 10];
  coeffs.forEach((c, s) => { p[s*2] = c[0]; p[s*2+1] = c[1]; });
  gains.forEach((g, s) => { p[16+s] = g; });
  delays.forEach((d, s) => { p[24+s] = d; });
  p[32] = 0.50119;
  lpCoeffs(120, 0.7071, SR).forEach((c, i) => { p[33+i] = c; });
  p[38] = TAPS;
  return p;
}

// --- direct-convolution oracle (no FFT anywhere) ---
function makeOracle(params) {
  const dz = 1 - Math.exp(-1 / (0.010 * SR));
  const hist = Array.from({ length: SPK }, () => []); // undelayed sig per speaker
  const cur = new Float64Array(SPK);
  let curPre = 0, x1 = 0, x2 = 0, y1 = 0, y2 = 0, t = 0;
  const [b0,b1,b2,a1,a2] = params.subarray(33, 38);
  return function block(inL, inR) {
    const outL = [], outR = [];
    for (let i = 0; i < inL.length; i++, t++) {
      const l = inL[i], r = inR[i], m = 0.5 * (l + r);
      const lp = b0*m + b1*x1 + b2*x2 - a1*y1 - a2*y2;
      x2 = x1; x1 = m; y2 = y1; y1 = lp;
      curPre += dz * (params[32] - curPre);
      for (let s = 0; s < SPK; s++) {
        cur[s] += dz * (params[16+s] - cur[s]);
        const sig = s === 3 ? lp * params[s*2] * cur[s]
          : (l * params[s*2] + r * params[s*2+1]) * cur[s];
        hist[s].push(f32(sig));
      }
      let accL = 0, accR = 0;
      for (let s = 0; s < SPK; s++) {
        const delay = Math.round(params[24+s]);
        for (let ear = 0; ear < 2; ear++) {
          const hbase = (s * 2 + ear) * TAPS;
          let sum = 0;
          const h = hist[s];
          for (let k = 0; k < TAPS; k++) {
            const idx = t - delay - k;
            if (idx < 0) break;
            sum += h[idx] * irs[hbase + k];
          }
          if (ear === 0) accL += sum; else accR += sum;
        }
      }
      outL.push(accL * curPre);
      outR.push(accR * curPre);
    }
    return [Float64Array.from(outL), Float64Array.from(outR)];
  };
}

// --- wasm instance + twiddle/rev upload (contract mirrors processor JS) ---
const bytes = readFileSync(join(ROOT, "vendor/upmix71/upmix71.wasm"));
const { instance } = await WebAssembly.instantiate(bytes, {});
const ex = instance.exports;
if (ex.abi_version() !== 2) throw new Error("ABI version mismatch (expected 2)");
const mem32 = new Float32Array(ex.memory.buffer);
const mem32u = new Uint32Array(ex.memory.buffer);
{
  const rev = new Uint32Array(256), tw = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = 0, x = i;
    for (let b = 0; b < 8; b++) { r = (r << 1) | (x & 1); x >>= 1; }
    rev[i] = r;
  }
  for (let k = 0; k < 128; k++) {
    const a = -2 * Math.PI * k / 256;
    tw[2*k] = Math.cos(a); tw[2*k+1] = Math.sin(a);
  }
  mem32u.set(rev, ex.rev_ptr() / 4);
  mem32.set(tw, ex.tw_ptr() / 4);
  // upload IRs at core stride MAXTAPS
  const upload = new Float32Array(PATHS * MAXTAPS);
  for (let p = 0; p < PATHS; p++) upload.set(irs.subarray(p * TAPS, (p + 1) * TAPS), p * MAXTAPS);
  mem32.set(upload, ex.irbuf_ptr() / 4);
}

function runWasm(params, blocks) {
  ex.init(SR);
  mem32.set(params, ex.params_ptr() / 4);
  ex.load_ir(); // builds spectra + resets streaming state
  const st = ex.staging_ptr() / 4, mf = ex.max_frames();
  const oracle = makeOracle(params);
  let maxAbs = 0, sumSqErr = 0, sumSqRef = 0;
  for (const [inL, inR] of blocks) {
    mem32.set(inL, st); mem32.set(inR, st + mf);
    ex.process(ex.staging_ptr(), ex.staging_ptr() + 4 * mf,
      ex.staging_ptr() + 8 * mf, ex.staging_ptr() + 12 * mf, inL.length);
    const gotL = mem32.subarray(st + 2 * mf, st + 2 * mf + inL.length);
    const gotR = mem32.subarray(st + 3 * mf, st + 3 * mf + inL.length);
    const [refL, refR] = oracle(inL, inR);
    for (let i = 0; i < inL.length; i++) {
      for (const [g, r] of [[gotL[i], refL[i]], [gotR[i], refR[i]]]) {
        maxAbs = Math.max(maxAbs, Math.abs(g - r));
        sumSqErr += (g - r) ** 2; sumSqRef += r ** 2;
      }
    }
  }
  return { maxAbs, relDb: 10 * Math.log10(Math.max(sumSqErr, 1e-30) / Math.max(sumSqRef, 1e-30)) };
}

function makeBlocks() {
  let s2 = 987654321;
  const r2 = () => { s2 = (s2 * 1103515245 + 12345) & 0x7fffffff; return s2 / 0x40000000 - 1; };
  const blocks = [];
  for (let b = 0; b < 20; b++) {
    const L = new Float32Array(PART), R = new Float32Array(PART);
    for (let i = 0; i < PART; i++) {
      const mode = Math.floor(b / 5);
      if (mode === 0) { L[i] = R[i] = r2() * 0.4; }
      else if (mode === 1) { L[i] = r2() * 0.4; R[i] = 0; }
      else if (mode === 2) { L[i] = 0; R[i] = r2() * 0.4; }
      else { L[i] = r2() * 0.4; R[i] = r2() * 0.4; }
    }
    blocks.push([L, R]);
  }
  return blocks;
}

// Upstream e_apo_config_creation factors (adj B 0.6237 / A 0.8128, 2dp-rounded).
const COEFFS_B = [[0.62,0],[0,0.62],[0.44,0.44],[0,0],[0.44,-0.44],[-0.44,0.44],[0.31,-0.31],[-0.31,0.31]];
const COEFFS_A = [[0.41,0],[0,0.41],[0.16,0.16],[0,0],[0.24,0],[0,0.24],[0.24,0],[0,0.24]];
let fail = 0;
for (const [label, coeffs] of [["Method B", COEFFS_B], ["Method A", COEFFS_A]]) {
  const { maxAbs, relDb } = runWasm(makeParams(coeffs), makeBlocks());
  const ok = maxAbs < 5e-4 && relDb < -90;
  console.log(`${label}: maxAbs=${maxAbs.toExponential(2)} residual=${relDb.toFixed(1)} dB rel ${ok ? "PASS" : "FAIL"}`);
  if (!ok) fail++;
}
process.exit(fail ? 1 : 0);
