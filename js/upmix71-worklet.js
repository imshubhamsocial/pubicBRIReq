/**
 * ============================================================================
 * 28a. VIRTUAL SURROUND WORKLET PROCESSOR (not a page <script>)
 * ============================================================================
 * Loads vendor/upmix71/upmix71*.wasm (Rust core ABI 6, native/upmix71/,
 * rustfft): partitioned FFT convolution of the per-speaker BRIR/HRTF pairs
 * with a routing matrix (upstream ASH/E-APO modes, js/upmix71.js; Atmos
 * identity routing, js/atmos-player.js). Node is N-slot-in / 2-out discrete
 * (slot count from the core's slot_count export); missing input channels
 * are zero-filled staging slots.
 * Protocol: init{wasmBytes} -> uploadIRs{data:paths*taps}
 *           -> setParams{data:paramWords} -> loadIR -> setParams...
 *           (params taps word must precede loadIR)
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
      const abi = ex.abi_version();
      if (abi !== 6 && abi !== 5) throw new Error(`upmix71 ABI version mismatch (want 6, got ${abi})`);
      this.core = ex;
      this.mem32 = new Float32Array(ex.memory.buffer);
      this.paramWords = ex.params_ptr() / 4;
      this.stageWords = ex.staging_ptr() / 4;
      this.maxFrames = ex.max_frames();
      this.partitionSize = ex.partition_size ? ex.partition_size() : 128;
      this.slotCount = ex.slot_count ? ex.slot_count() : 8;
      this.paramWordsCount = ex.param_words ? ex.param_words() : 128;
      ex.init(sampleRate);
      this.ready = true;
      this.port.postMessage({ type: "ready", abi, partition: this.partitionSize, slots: this.slotCount, words: this.paramWordsCount });
    } catch (err) {
      this.port.postMessage({ type: "initError", message: String(err && err.message || err) });
    }
  }

  applyOne(msg) {
    // ir_reserve can grow WASM memory (detaching the old buffer): refresh
    // the view before every message so following writes land correctly.
    this.mem32 = new Float32Array(this.core.memory.buffer);
    const mem = this.mem32;
    try {
      if (msg.type === "uploadIRs") {
        if (msg.data && msg.data.length && this.core.ir_reserve) {
          const ptr = this.core.ir_reserve(msg.data.length);
          if (!ptr) throw new Error("upmix71 ir_reserve failed");
          new Float32Array(this.core.memory.buffer, ptr, msg.data.length).set(msg.data);
          this.mem32 = new Float32Array(this.core.memory.buffer);
        }
      } else if (msg.type === "setParams") {
        if (msg.data && msg.data.length && msg.data.length <= this.paramWordsCount) {
          mem.set(msg.data, this.paramWords);
          // Short (legacy 128-word) blocks: zero the extension tail so
          // stale speaker 8..16 params never leak into a legacy render.
          if (msg.data.length < this.paramWordsCount) {
            mem.fill(0, this.paramWords + msg.data.length, this.paramWords + this.paramWordsCount);
          }
        }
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
      const slots = this.slotCount || 8;
      // Staging: input slots (0..slots-1), then outL (slots), outR (slots+1).
      for (let c = 0; c < slots; c++) {
        if (input[c]) mem.set(input[c].subarray(0, n), st + c * mf);
        else mem.fill(0, st + c * mf, st + c * mf + n);
      }
      const base = this.core.staging_ptr();
      this.core.process(base, base + slots * mf * 4, base + (slots + 1) * mf * 4, n);
      if (output[0]) output[0].set(mem.subarray(st + slots * mf, st + slots * mf + n));
      if (output[1]) output[1].set(mem.subarray(st + (slots + 1) * mf, st + (slots + 1) * mf + n));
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
