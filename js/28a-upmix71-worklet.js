/**
 * ============================================================================
 * 28a. VIRTUAL SURROUND WORKLET PROCESSOR (not a page <script>)
 * ============================================================================
 * Loads vendor/upmix71/upmix71.wasm (Rust core v3, native/upmix71/):
 * partitioned FFT convolution of the 16-path BRIR/HRTF set with an 8x8
 * routing matrix (upstream ASH/E-APO modes, js/28). Node is 8-in / 2-out
 * discrete; missing input channels are zero-filled staging slots.
 * Protocol: init{wasmBytes} -> uploadIRs{data:16*65536} -> setParams{data:128}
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
      if (this.ready && this.core) this.applyOne(msg);
      else this.pending.push(msg);
    }
  }

  async init(msg) {
    try {
      if (!msg.wasmBytes) throw new Error("wasm bytes missing");
      const { instance } = await WebAssembly.instantiate(msg.wasmBytes, {});
      const ex = instance.exports;
      if (ex.abi_version() !== 4) throw new Error("upmix71 ABI version mismatch (want 4)");
      this.core = ex;
      this.mem32 = new Float32Array(ex.memory.buffer);
      this.irWords = ex.irbuf_ptr() / 4;
      this.paramWords = ex.params_ptr() / 4;
      this.stageWords = ex.staging_ptr() / 4;
      this.maxFrames = ex.max_frames();
      const fftN = ex.fft_n ? ex.fft_n() : 256;
      const bits = Math.log2(fftN);
      const rev = new Uint32Array(fftN), tw = new Float32Array(fftN);
      for (let i = 0; i < fftN; i++) {
        let r = 0, x = i;
        for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
        rev[i] = r;
      }
      for (let k = 0; k < fftN / 2; k++) {
        const a = -2 * Math.PI * k / fftN;
        tw[2 * k] = Math.cos(a); tw[2 * k + 1] = Math.sin(a);
      }
      new Uint32Array(ex.memory.buffer, ex.rev_ptr(), fftN).set(rev);
      this.mem32.set(tw, ex.tw_ptr() / 4);
      this.partitionSize = ex.partition_size ? ex.partition_size() : fftN / 2;
      ex.init(sampleRate);
      this.ready = true;
      this.port.postMessage({ type: "ready", abi: 4, partition: this.partitionSize });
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
        if (msg.data && msg.data.length === 128) mem.set(msg.data, this.paramWords);
      } else if (msg.type === "loadIR") {
        this.core.load_ir();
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
      // Staging: 8 input slots (0..7), then outL (8), outR (9).
      for (let c = 0; c < 8; c++) {
        if (input[c]) mem.set(input[c].subarray(0, n), st + c * mf);
        else mem.fill(0, st + c * mf, st + c * mf + n);
      }
      const base = this.core.staging_ptr();
      this.core.process(base, base + 8 * mf * 4, base + 9 * mf * 4, n);
      if (output[0]) output[0].set(mem.subarray(st + 8 * mf, st + 8 * mf + n));
      if (output[1]) output[1].set(mem.subarray(st + 9 * mf, st + 9 * mf + n));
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
