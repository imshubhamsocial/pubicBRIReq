/**
 * ============================================================================
 * 27a. briq PROGRAM COMPILER (dual mode: page script + CommonJS)
 * ============================================================================
 * Compiles a Chain-v1 document (the semantic effect list produced by
 * pipelineToBriqChain, js/briq-worklet.js) into the flat program the briq WASM core
 * (native/briq) consumes:
 *
 *   u32 header: magic, version, max_frames, op_count, param_count, flags,
 *               ir_channels, ir_frames, latency, sample_rate(f32 bits),
 *               topology, reserved
 *   op records: kind, channel_spec, param_ofs, param_count, 0,0,0,0
 *   f64 params
 *
 * Parameter ranges replicate the reference engine's packers so the kernels
 * receive identical values. Loaded by index.html (before js/briq-worklet.js) and required
 * by tests/briq.mjs.
 * ============================================================================
 */
(function (root) {
  "use strict";

  const BRIQ_MAGIC = 0x45544331; // "ETC1"
  const BRIQ_VERSION = 1;
  const BRIQ_MAX_FRAMES = 128;

  const BRIQ_OP = {
    VOLUME: 0,
    BALANCE: 1,
    BLEND: 2,
    TILT: 3,
    PEQ: 4,
    CROSSFEED: 5,
    IR: 6,
    MATRIX: 7,
    MUTE: 8,
    POLARITY: 9,
    DELAY: 10,
    TIME_ALIGN: 11
  };

  const PEQ_TYPE_INDEX = ["pk", "lp", "hp", "ls", "hs", "bp", "no", "ap"];
  const PEQ_TYPE_LONG_TO_SHORT = {
    peaking: "pk", lowPass: "lp", highPass: "hp", lowShelf: "ls",
    highShelf: "hs", bandPass: "bp", notch: "no", allPass: "ap"
  };

  const num = (v, d) => (typeof v === "number" && isFinite(v) ? v : d);
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

  function channelSpec(ch) {
    if (ch === "left") return 0;
    if (ch === "right") return 1;
    if (typeof ch === "number" && Number.isInteger(ch)) return ch;
    if (typeof ch === "string" && /^pair\d+$/.test(ch)) return 16 + Number(ch.slice(4));
    return -2;
  }

  // One PEQ band as the reference kernel sees it:
  // [freq, gain, q, typeIndex, enabled]
  function peqBand(f, g, q, typeName, enabled) {
    const tShort = PEQ_TYPE_LONG_TO_SHORT[typeName] || typeName || "pk";
    return [
      clamp(num(f, 1000), 20, 20000),
      clamp(num(g, 0), -20, 20),
      clamp(num(q, 1), 0.1, 10),
      Math.max(0, PEQ_TYPE_INDEX.indexOf(tShort)),
      enabled ? 1 : 0
    ];
  }

  function peqBands(parameters, bands) {
    const out = [clamp(num(parameters.masterGain, 0), -20, 20)];
    for (let i = 0; i < bands; i++) {
      const f = Array.isArray(parameters.frequencies) ? parameters.frequencies[i] : undefined;
      const g = Array.isArray(parameters.gains) ? parameters.gains[i] : undefined;
      const q = Array.isArray(parameters.qValues) ? parameters.qValues[i] : undefined;
      const e = Array.isArray(parameters.enabledBands) ? parameters.enabledBands[i] : undefined;
      const t = Array.isArray(parameters.filterTypes) ? parameters.filterTypes[i] : "peaking";
      out.push(...peqBand(f, g, q, t, e));
    }
    return out;
  }

  /**
   * @param {object} chainDoc  {version, chain: [...]}
   * @param {object} opts      {sampleRate, irChannels, irFrames, latency,
   *                            topology, maxFrames}
   * @returns {{bytes: Uint8Array, ops: Array, ir: object|null}|null}
   */
  function compileBriqProgram(chainDoc, opts) {
    if (!chainDoc || !Array.isArray(chainDoc.chain)) return null;
    const sampleRate = num(opts && opts.sampleRate, 48000);
    const irChannels = num(opts && opts.irChannels, 0) | 0;
    const irFrames = num(opts && opts.irFrames, 0) | 0;
    let topology = num(opts && opts.topology, irChannels === 4 ? 3 : irChannels === 2 ? 2 : 1) | 0;
    const ops = [];
    const params = [];
    let irPresent = false;
    let latency = 0;

    const push = (id, kind, ch, values) => {
      const paramOfs = params.length;
      for (const v of values) params.push(v);
      ops.push({ id, kind, ch, paramOfs, paramCount: values.length });
    };

    for (const fx of chainDoc.chain) {
      if (!fx || fx.enabled === false) continue;
      const p = fx.parameters || {};
      const ch = channelSpec(fx.channel);
      switch (fx.type) {
        case "Volume":
          push(fx.id, BRIQ_OP.VOLUME, ch, [clamp(num(p.volume, 0), -60, 24)]);
          break;
        case "StereoBalance":
          push(fx.id, BRIQ_OP.BALANCE, ch, [clamp(num(p.balance, 0), -1, 1)]);
          break;
        case "StereoBlend":
          push(fx.id, BRIQ_OP.BLEND, ch, [clamp(num(p.stereo, 60), -200, 200)]);
          break;
        case "TiltEQ": {
          const pivot = num(p.pivotFrequency, 1002.2472422902518);
          const lnPivot = pivot > 0 ? Math.log(pivot) : -Infinity;
          push(fx.id, BRIQ_OP.TILT, ch, [
            clamp(lnPivot, 3, 9.9),
            clamp(num(p.slope, 0), -12, 12)
          ]);
          break;
        }
        case "FifteenBandPEQ":
          push(fx.id, BRIQ_OP.PEQ, ch, peqBands(p, 15));
          break;
        case "CrossfeedFilter":
          push(fx.id, BRIQ_OP.CROSSFEED, ch, [
            clamp(num(p.level, -6), -60, 0),
            clamp(num(p.delay, 0.3), 0, 1),
            clamp(num(p.lowPassFrequency, 700), 100, 20000)
          ]);
          break;
        case "MSMatrix":
          push(fx.id, BRIQ_OP.MATRIX, ch, [
            p.mode === 1 || p.mode === "1" ? 1 : 0,
            p.swap ? 1 : 0,
            clamp(num(p.midGain, 0), -18, 18),
            clamp(num(p.sideGain, 0), -18, 18)
          ]);
          break;
        case "Mute":
          push(fx.id, BRIQ_OP.MUTE, ch, []);
          break;
        case "PolarityInversion":
          push(fx.id, BRIQ_OP.POLARITY, ch, []);
          break;
        case "TimeAlignment":
          push(fx.id, BRIQ_OP.TIME_ALIGN, ch, [clamp(num(p.delay, 0), 0, 500)]);
          break;
        case "IRReverb": {
          const cm = p.channelMode || "automatic";
          if (cm === "matrix") return null; // convolution path matrix not implemented
          if (p.convolutionRate && p.convolutionRate !== "full") return null; // decimated rates not implemented
          topology = cm === "mono" ? 1
            : cm === "independent" ? 2
            : cm === "trueStereo" ? 3
            : irChannels >= 4 ? 3 : irChannels === 2 ? 2 : 1;
          const lt = [0, 128, 256, 512, 1024].includes(p.latency) ? p.latency : 128;
          latency = lt;
          const wetDb = clamp(num(p.wetLevel, -15), -96, 12);
          const dryDb = p.dryEnabled === false ? NaN : clamp(num(p.dryLevel, 0), -96, 12);
          const preSamples = clamp(num(p.preDelay, 0), 0, 500) * sampleRate / 1000;
          push(fx.id, BRIQ_OP.IR, ch, [wetDb, dryDb, preSamples]);
          irPresent = true;
          break;
        }
        default:
          return null;
      }
    }

    const headerWords = [
      BRIQ_MAGIC, BRIQ_VERSION, BRIQ_MAX_FRAMES, ops.length, params.length,
      irPresent ? 1 : 0, irPresent ? irChannels : 0, irPresent ? irFrames : 0,
      latency, f32Bits(sampleRate), irPresent ? topology : 0, 0
    ];
    const totalBytes = headerWords.length * 4 + ops.length * 8 * 4 + params.length * 8;
    const bytes = new Uint8Array(totalBytes);
    const dv = new DataView(bytes.buffer);
    let off = 0;
    for (const w of headerWords) { dv.setUint32(off, w >>> 0, true); off += 4; }
    for (const op of ops) {
      dv.setUint32(off, op.kind, true); off += 4;
      dv.setUint32(off, op.ch >>> 0, true); off += 4;
      dv.setUint32(off, op.paramOfs, true); off += 4;
      dv.setUint32(off, op.paramCount, true); off += 4;
      for (let i = 0; i < 4; i++) { dv.setUint32(off, 0, true); off += 4; }
    }
    for (const v of params) { dv.setFloat64(off, v, true); off += 8; }
    return {
      bytes,
      ops,
      params: Float64Array.from(params),
      ir: irPresent ? { channels: irChannels, frames: irFrames, latency, topology } : null
    };
  }

  const f32Scratch = new Float32Array(1);
  const u32Scratch = new Uint32Array(f32Scratch.buffer);
  function f32Bits(v) {
    f32Scratch[0] = v;
    return u32Scratch[0];
  }

  const api = { BRIQ_MAGIC, BRIQ_VERSION, BRIQ_MAX_FRAMES, BRIQ_OP, compileBriqProgram };
  root.BriqProgram = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
