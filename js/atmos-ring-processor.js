/**
 * ============================================================================
 * Atmos ring-buffer player processor (not a page <script>)
 * ============================================================================
 * Pulls deinterleaved multichannel chunks (12 canonical slots, stream rate)
 * from a port-fed queue and renders them into the node's 12 output channels
 * at the context rate. Equal rates take a direct-copy fast path; differing
 * rates use a fractional-position linear interpolation across chunk
 * boundaries (the Atmos context runs at 48 kHz, so this only engages for
 * non-48 kHz streams). Underrun renders silence (counted, reported
 * throttled); position reports carry cumulative consumed source samples.
 * Messages: config{slotCount,srcRate} chunk{data,samples} flush{epoch} eos{}
 * Posts:    position{sourceSamples,outFrames} flushed{epoch} underrun{n}
 *           levels{peaks: Float32Array(slotCount)} (per-channel peaks of the
 *           last ~8 quanta, transferable) ended{} (eos set and queue drained)
 * ============================================================================ */
class AtmosRingProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = []; // {data: Float32Array(slotCount*frames), frames}
    this.head = null;
    this.headPos = 0; // fractional source-frame position within head
    this.slotCount = 12;
    this.srcRate = 48000;
    this.eos = false;
    this.endedSent = false;
    this.outFrames = 0;
    this.srcConsumed = 0; // real source frames consumed (excludes underrun silence)
    this.nextReportAt = 4096;
    this.underruns = 0;
    this.lastUnderrunReport = 0;
    this.levels = null; // running per-slot peaks since the last report
    this.levelQuanta = 0;
    this.running = true; // paused gate: stop consuming the queue while paused
    this.epoch = 0;
    this.port.onmessage = (e) => this.onMessage(e.data || {});
  }

  onMessage(msg) {
    if (msg.type === "config") {
      this.slotCount = msg.slotCount || this.slotCount;
      this.srcRate = msg.srcRate || this.srcRate;
      this.queue.length = 0;
      this.head = null;
      this.headPos = 0;
      this.eos = false;
      this.endedSent = false;
    } else if (msg.type === "chunk") {
      this.queue.push({ data: msg.data, frames: msg.samples });
    } else if (msg.type === "running") {
      // Paused: keep the prefetched queue intact and don't advance position,
      // so a seek made while paused lands exactly where it was asked to.
      this.running = !!msg.value;
    } else if (msg.type === "flush") {
      this.queue.length = 0;
      this.head = null;
      this.headPos = 0;
      this.eos = false;
      this.endedSent = false;
      this.outFrames = 0;
      this.srcConsumed = 0;
      this.nextReportAt = 4096;
      this.epoch = msg.epoch != null ? msg.epoch : this.epoch;
      if (this.levels) this.levels.fill(0);
      this.levelQuanta = 0;
      this.port.postMessage({ type: "flushed", epoch: msg.epoch });
    } else if (msg.type === "eos") {
      this.eos = true;
    }
  }

  headSample(ch, idx) {
    // Sample ch of head at integer frame idx (0..frames-1); idx==frames
    // peeks the next chunk's first frame (or -1 when unavailable).
    const h = this.head;
    if (idx < h.frames) return h.data[ch * h.frames + idx];
    const nxt = this.queue[0];
    if (nxt && idx === h.frames) return nxt.data[ch * nxt.frames];
    return null;
  }

  advanceHead() {
    this.head = this.queue.length ? this.queue.shift() : null;
    this.headPos = 0;
  }

  process(inputs, outputs) {
    const out = outputs[0] || [];
    const chOut = out.length;
    const frames = chOut ? out[0].length : 0;
    if (!frames) return true;
    const slots = Math.min(chOut, this.slotCount);
    const ratio = this.srcRate / sampleRate;
    let produced = 0;

    if (!this.running) {
      for (let c = 0; c < chOut; c++) out[c].fill(0);
      return true;
    }
    if (!this.head && this.queue.length) { this.head = this.queue.shift(); this.headPos = 0; }

    if (ratio === 1) {
      // Direct-copy fast path.
      while (produced < frames && this.head) {
        const idx = Math.floor(this.headPos);
        const avail = this.head.frames - idx;
        const take = Math.min(avail, frames - produced);
        if (take > 0) {
          for (let c = 0; c < slots; c++) {
            out[c].subarray(produced, produced + take).set(
              this.head.data.subarray(c * this.head.frames + idx, c * this.head.frames + idx + take));
          }
          produced += take;
          this.headPos = idx + take;
          this.srcConsumed += take;
        }
        if (this.headPos >= this.head.frames) this.advanceHead();
      }
    } else {
      // Fractional linear interpolation across chunk boundaries.
      while (produced < frames && this.head) {
        const idx = Math.floor(this.headPos);
        const frac = this.headPos - idx;
        const aOk = idx < this.head.frames;
        const b = aOk ? this.headSample(0, idx + 1) : null;
        if (!aOk || b === null) {
          if (idx >= this.head.frames && this.queue.length) {
            // Cross into the next chunk exactly at its start.
            const carry = this.headPos - this.head.frames;
            this.advanceHead();
            if (!this.head) break;
            this.headPos = carry;
            continue;
          }
          break; // need the next chunk's first frame: stall (silence below)
        }
        for (let c = 0; c < slots; c++) {
          const a = this.head.data[c * this.head.frames + idx];
          const bv = c === 0 ? b : this.headSample(c, idx + 1);
          out[c][produced] = frac ? a + (bv - a) * frac : a;
        }
        produced++;
        this.headPos += ratio;
        this.srcConsumed += ratio;
        if (this.headPos >= this.head.frames && this.queue.length) {
          const carry = this.headPos - this.head.frames;
          this.advanceHead();
          this.headPos = carry;
        }
      }
    }

    if (produced < frames) {
      for (let c = 0; c < slots; c++) out[c].fill(0, produced);
      this.underruns++;
      const now = this.outFrames + produced;
      if (!this.eos && now - this.lastUnderrunReport > frames * 4) {
        this.lastUnderrunReport = now;
        this.port.postMessage({ type: "underrun", count: this.underruns });
      }
    }
    // Per-channel peak meters (pre-fold speaker feeds), reported every 8
    // quanta (~21 ms at 48 kHz) so the UI stays cheap.
    if (!this.levels || this.levels.length < slots) this.levels = new Float32Array(slots);
    for (let c = 0; c < slots; c++) {
      const buf = out[c];
      let pk = this.levels[c];
      for (let i = 0; i < produced; i++) { const a = buf[i] < 0 ? -buf[i] : buf[i]; if (a > pk) pk = a; }
      this.levels[c] = pk;
    }
    if (++this.levelQuanta >= 8) {
      this.levelQuanta = 0;
      const peaks = new Float32Array(this.levels);
      this.levels.fill(0);
      // Carry the source-sample timestamp + epoch so the main thread can
      // evaluate object directions at exactly this audio instant.
      this.port.postMessage(
        { type: "levels", epoch: this.epoch, sourceSamples: Math.floor(this.srcConsumed), peaks },
        [peaks.buffer]
      );
    }
    this.outFrames += frames;
    if (this.outFrames >= this.nextReportAt) {
      this.nextReportAt = this.outFrames + 4096;
      this.port.postMessage({
        type: "position",
        epoch: this.epoch,
        sourceSamples: Math.floor(this.srcConsumed),
        outFrames: this.outFrames
      });
    }
    if (this.eos && !this.head && !this.queue.length && !this.endedSent) {
      this.endedSent = true;
      this.port.postMessage({ type: "ended", epoch: this.epoch });
    }
    return true;
  }
}

registerProcessor("atmos-ring", AtmosRingProcessor);
