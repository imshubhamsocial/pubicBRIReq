/**
 * ============================================================================
 * 28a. EXPERIMENTAL VIRTUAL-7.1 WORKLET PROCESSOR (not a page <script>)
 * ============================================================================
 * Loads vendor/upmix71/upmix71.wasm (Rust core v2, native/upmix71/):
 * partitioned FFT convolution of the 16-path BRIR/HRTF set. Pattern follows
 * the vendored EffeTune processor (passthrough until ready, commands applied
 * at block start, errors reported once). Main-thread owner: js/28.
 * Protocol: init{wasmBytes} -> uploadIRs{data:16*65536} -> setParams{data:64}
 *           -> loadIR -> setParams... (params taps word must precede loadIR)
 * ============================================================================ */
class Upmix71Processor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ready = false;
    this.closed = false;
    this.core = null;
    this.mem32 = null;
    this.pending = [];
    this.port.onmessage = (e) => this.handleMessage(e.data);
  }

  handleMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    if (msg.type === "init") { this.init(msg); return; }
    if (msg.type === "close") { this.closed = true; this.core = null; this.ready = false; return; }
    if (msg.type === "uploadIRs" || msg.type === "setParams" || msg.type === "loadIR" || msg.type === "reset") {
      // Apply immediately once ready: block-start application deadlocks
      // offline builds (no quanta run before the caller starts rendering).
      if (this.ready && this.core) this.applyOne(msg);
      else this.pending.push(msg);
    }
  }

  async init(msg) {
    try {
      // No fetch() in AudioWorklet scope: main thread transfers the bytes
      // (same pattern as the vendored EffeTune processor initialize message).
      if (!msg.wasmBytes) throw new Error("wasm bytes missing");
      const { instance } = await WebAssembly.instantiate(msg.wasmBytes, {});
      const ex = instance.exports;
      if (ex.abi_version() !== 2) throw new Error("upmix71 ABI version mismatch (want 2)");
      this.core = ex;
      this.mem32 = new Float32Array(ex.memory.buffer);
      this.irWords = ex.irbuf_ptr() / 4;
      this.paramWords = ex.params_ptr() / 4;
      this.stageWords = ex.staging_ptr() / 4;
      this.maxFrames = ex.max_frames();
      // FFT bit-reversal + twiddle tables (Math available in worklet scope).
      const rev = new Uint32Array(256), tw = new Float32Array(256);
      for (let i = 0; i < 256; i++) {
        let r = 0, x = i;
        for (let b = 0; b < 8; b++) { r = (r << 1) | (x & 1); x >>= 1; }
        rev[i] = r;
      }
      for (let k = 0; k < 128; k++) {
        const a = -2 * Math.PI * k / 256;
        tw[2 * k] = Math.cos(a); tw[2 * k + 1] = Math.sin(a);
      }
      new Uint32Array(ex.memory.buffer, ex.rev_ptr(), 256).set(rev);
      this.mem32.set(tw, ex.tw_ptr() / 4);
      ex.init(sampleRate);
      this.ready = true;
      this.port.postMessage({ type: "ready", abi: 2 });
    } catch (err) {
      this.port.postMessage({ type: "initError", message: String(err && err.message || err) });
    }
  }

  applyOne(msg) {
    const mem = this.mem32;
    try {
      if (msg.type === "uploadIRs") {
        if (msg.data && msg.data.length === 16 * 65536) mem.set(msg.data, this.irWords);
      } else if (msg.type === "setParams") {
        if (msg.data && msg.data.length === 64) mem.set(msg.data, this.paramWords);
      } else if (msg.type === "loadIR") {
        this.core.load_ir();
        // Ack so the main thread can await IR installation before rendering
        // (offline renders can otherwise outrun the async port messages).
        this.port.postMessage({ type: "irLoaded" });
      } else if (msg.type === "reset") {
        this.core.reset();
      }
    } catch (_) {}
  }

  applyPending() {
    if (!this.core || !this.pending.length) return;
    const queued = this.pending.splice(0);
    for (const msg of queued) this.applyOne(msg);
  }

  passthrough(inputs, outputs) {
    const input = inputs[0] || [];
    const output = outputs[0] || [];
    for (let c = 0; c < output.length; c++) {
      if (input[c]) output[c].set(input[c]);
      else output[c].fill(0);
    }
  }

  process(inputs, outputs) {
    if (this.closed) return false;
    const output = outputs[0] || [];
    if (!this.ready || !this.core) {
      this.passthrough(inputs, outputs);
      return true;
    }
    this.applyPending();
    try {
      if (this.mem32.buffer !== this.core.memory.buffer) {
        this.mem32 = new Float32Array(this.core.memory.buffer);
      }
      const input = inputs[0] || [];
      const frames = output[0] ? output[0].length : 0;
      const n = Math.min(frames, this.maxFrames);
      const mem = this.mem32, st = this.stageWords, mf = this.maxFrames;
      if (input[0]) mem.set(input[0].subarray(0, n), st); else mem.fill(0, st, st + n);
      if (input[1]) mem.set(input[1].subarray(0, n), st + mf); else mem.fill(0, st + mf, st + 2 * mf);
      const base = this.core.staging_ptr();
      this.core.process(base, base + 4 * mf, base + 8 * mf, base + 12 * mf, n);
      if (output[0]) output[0].set(mem.subarray(st + 2 * mf, st + 2 * mf + n));
      if (output[1]) output[1].set(mem.subarray(st + 3 * mf, st + 3 * mf + n));
      if (frames > n && output[0]) {
        output[0].fill(0, n);
        if (output[1]) output[1].fill(0, n);
      }
    } catch (err) {
      for (const ch of output) ch.fill(0);
      this.port.postMessage({ type: "processingError", message: String(err && err.message || err) });
      return false;
    }
    return true;
  }
}

registerProcessor("upmix71-processor", Upmix71Processor);
