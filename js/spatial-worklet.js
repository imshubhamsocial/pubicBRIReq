// Plays the blocks of the Spatial worker (js/spatial-worker.js): planar stereo,
// handed back over the same port once heard. `null` there drops what is queued.
// The page sends {port} once, then {play} and {end}. Everything fades in 12 ms.
registerProcessor("spatial-out", class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.at = this.drop = this.gain = 0;
    this.port.onmessage = ({ data }) => {
      if (data.end) this.over = true;
      if ("play" in data) this.play = data.play;
      if (!data.port) return;
      this.worker = data.port;
      this.worker.onmessage = (e) => {
        if (e.data) this.queue.push(e.data);
        else this.drop = this.queue.length;
      };
    };
  }
  done() {
    const block = this.queue.shift();
    this.worker.postMessage(block, [block.buffer]);
    this.at = 0;
  }
  process(_, [[left, right]]) {
    const step = 1 / (0.012 * sampleRate);
    if (!this.gain) while (this.drop) { this.drop--; this.done(); }
    const target = this.play && !this.drop ? 1 : 0;
    if (!this.gain && !target) return !this.over;
    if (!this.queue.length) {
      if (this.gain) this.port.postMessage("empty");
      this.gain = 0;
      return !this.over;
    }
    for (let i = 0; i < left.length && this.queue.length; i++) {
      const block = this.queue[0], half = block.length / 2;
      this.gain = target ? Math.min(1, this.gain + step) : Math.max(0, this.gain - step);
      left[i] = block[this.at] * this.gain;
      if (right) right[i] = block[half + this.at] * this.gain;
      if (++this.at === half) { if (this.drop) this.drop--; this.done(); }
    }
    return !this.over;
  }
});
