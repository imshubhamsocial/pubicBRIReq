/**
 * ============================================================================
 * Atmos decode worker (not a page <script>): OpenJOC WASM speaker renderer
 * ============================================================================
 * Owns the upstream openjoc-wasm instance (vendor/openjoc/openjoc.wasm) and
 * one discrete-speaker decoder session. Input is either a raw E-AC-3
 * elementary stream (push_bytes framing) or demuxed MP4/M4A E-AC-3 samples
 * (push_packet with PTS). Output PCM frames are deinterleaved into canonical
 * Atmos slots (FL FR C LFE SL SR RL RR TFL TFR TBL TBR, 12 slots) and posted
 * as transferable Float32Arrays on a credit ("demand") basis so the main
 * thread's ring player backpressures.
 * Seek = decoder reset + decode-and-discard to the target (raw: from the
 * stream start; demuxed: restart at the access unit at/before the target).
 * Packet PTS is deliberately omitted: every E-AC-3 AU carries exactly 1536
 * samples (the decoder's input contract), while container timestamps are
 * unreliable for passthrough E-AC-3, and the session then rejects them as a
 * discontinuity. Seeking works in AU indices instead.
 * One pump loop runs per session; load/seek/demand set state and kick it,
 * and the running loop re-reads that state between decode steps (generation
 * checked after every step so stale PCM is never posted).
 * Protocol (main -> worker): init{wasm} load{epoch,mode,layoutCode,
 *   slotMap,slotCount,buffer|samples} demand{frames} seek{epoch,seconds} stop{}
 * Protocol (worker -> main): ready | info | chunk | eos | error
 * ============================================================================ */
"use strict";

const STATUS = { NeedMore: 0, FrameAvailable: 1, OutputPending: 2, EOS: 3, Error: -1 };
const ERROR_CATS = ["Invalid input", "Decode error", "Render error", "Lifecycle error", "Internal error"];
const NO_PTS = -(2n ** 63n);
const RAW_SLICE = 64 * 1024;

let ex = null;
let S = null; // active session state

function errText() {
  try {
    const ptr = ex.openjoc_wasm_decoder_error_ptr(S.handle);
    const len = ex.openjoc_wasm_decoder_error_len(S.handle);
    const cat = ex.openjoc_wasm_decoder_error_category(S.handle);
    let detail = "";
    if (ptr && len) detail = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len));
    return { category: cat >>> 0, message: detail || ERROR_CATS[cat >>> 0] || "OpenJOC error" };
  } catch (_) {
    return { category: 4, message: "OpenJOC error (unreadable)" };
  }
}

function fail(what) {
  const { category, message } = errText();
  S.ended = true;
  S.demand = 0;
  self.postMessage({ type: "error", epoch: S.epoch, what, category, message: `${ERROR_CATS[category] || "Error"}: ${message}` });
}

function destroyHandle(sess) {
  const s = sess || S;
  if (s && s.handle) {
    try { ex.openjoc_wasm_decoder_destroy(s.handle); } catch (_) {}
    s.handle = 0;
  }
}

const DRC_CODES = { off: 0, line: 1, rf: 2, custom: 3 };
const VALIDATION_CODES = { auto: 0, etsi: 1, vendor: 2 };

function createHandle(sess, layoutCode) {
  destroyHandle(sess);
  // Dialnorm mode 1 = unity dialnorm. The calibrated default (0) is ~13 dB
  // below the encoded programme (measured -29.8 vs -18.0 LUFS on a real
  // track) because it targets AVR-level calibration; this browser player has
  // no such downstream stage, so it plays at the programme's own level.
  // The policy knobs (DRC, validation profile, OAMD trim count) come from
  // the page's "Room & renderer" card via the load message.
  const cfg = sess.config || {};
  const dialnorm = cfg.dialnorm === 0 ? 0 : 1;
  const drc = DRC_CODES[cfg.drc] !== undefined ? DRC_CODES[cfg.drc] : DRC_CODES.line;
  const validation = VALIDATION_CODES[cfg.validation] !== undefined ? VALIDATION_CODES[cfg.validation] : VALIDATION_CODES.auto;
  const trim = Math.max(0, Math.min(255, Number(cfg.oamdTrim) || 0));
  let h = 0;
  if (typeof ex.openjoc_wasm_decoder_create_with_speaker_config === "function") {
    h = ex.openjoc_wasm_decoder_create_with_speaker_config(
      dialnorm, layoutCode, drc,
      Math.max(0, Math.min(100, Number(cfg.drcBoost) || 0)),
      Math.max(0, Math.min(100, Number(cfg.drcCut) || 0)),
      validation, trim
    );
  } else {
    // Older bridge without the policy export: only default policies exist.
    if (drc !== DRC_CODES.line || validation !== VALIDATION_CODES.auto || trim) {
      throw new Error("This OpenJOC build does not support decoder policy settings (reload to update the cached WASM).");
    }
    h = ex.openjoc_wasm_decoder_create_with_speaker_layout(dialnorm, layoutCode);
  }
  if (!h) throw new Error("OpenJOC speaker decoder creation failed (layout code " + layoutCode + ")");
  sess.handle = h;
  // Opt-in: record OAMD dynamic-object positions for the visualiser.
  try { ex.openjoc_wasm_decoder_enable_object_positions(h); } catch (_) {}
}

// Copy out buffered OAMD object-position records ([object_index, start_sample,
// ramp_samples, x, y, z, active] as f64) and drop them from the decoder.
// Bounded upstream (65 536 values); drained after every decode step.
function drainObjectPositions(sess) {
  if (!sess.handle) return;
  let ptr = 0, len = 0;
  try {
    ptr = ex.openjoc_wasm_decoder_object_positions_ptr(sess.handle);
    len = ex.openjoc_wasm_decoder_object_positions_len(sess.handle);
  } catch (_) { return; }
  if (!ptr || !len) return;
  const vals = Float64Array.from(new Float64Array(ex.memory.buffer, ptr, len));
  ex.openjoc_wasm_decoder_clear_object_positions(sess.handle);
  // Stride 8: the vendored bridge appends linear gain (local patch, see
  // vendor/openjoc/VERSION.txt). Main detects the stride from this field.
  self.postMessage({ type: "positions", epoch: sess.epoch, stride: 8, values: vals.buffer }, [vals.buffer]);
}

function allocWrite(bytes) {
  const ptr = ex.openjoc_wasm_alloc(bytes.length);
  if (!ptr) throw new Error("OpenJOC alloc failed (" + bytes.length + " bytes)");
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return ptr;
}

// Drain every queued PCM frame; returns deinterleaved canonical-slot frames.
function drainFrames(sess) {
  const frames = [];
  for (;;) {
    const have = ex.openjoc_wasm_decoder_receive_pcm(sess.handle);
    if (have === -1) { fail("receive"); return frames; }
    if (have !== 1) break;
    const ptr = ex.openjoc_wasm_decoder_pcm_ptr(sess.handle);
    const len = ex.openjoc_wasm_decoder_pcm_len(sess.handle);
    const samples = ex.openjoc_wasm_decoder_pcm_samples(sess.handle);
    const ch = ex.openjoc_wasm_decoder_channel_count(sess.handle);
    if (!ptr || !len || !samples || !ch) { ex.openjoc_wasm_decoder_consume_pcm(sess.handle); continue; }
    const pcm = new Float32Array(ex.memory.buffer, ptr, len);
    // Copy straight out of the WASM view into the deinterleaved frame (no
    // intermediate full-frame copy), then release it.
    const out = new Float32Array(sess.slotCount * samples);
    for (let j = 0; j < ch; j++) {
      const slot = sess.slotMap[j];
      if (slot == null || slot < 0) continue;
      const so = slot * samples;
      for (let i = 0; i < samples; i++) out[so + i] = pcm[i * ch + j];
    }
    ex.openjoc_wasm_decoder_consume_pcm(sess.handle);
    if (!sess.rate) {
      sess.rate = ex.openjoc_wasm_decoder_sample_rate(sess.handle) || 48000;
      sess.latency = ex.openjoc_wasm_decoder_latency_samples(sess.handle);
    }
    if (!sess.infoSent) {
      sess.infoSent = true;
      let objects = 0;
      let complexity = 0;
      try {
        objects = ex.openjoc_wasm_decoder_object_count(sess.handle) >>> 0;
        complexity = ex.openjoc_wasm_decoder_complexity_index(sess.handle) >>> 0;
      } catch (_) {}
      self.postMessage({
        type: "info", epoch: sess.epoch, rate: sess.rate, channels: ch,
        latency: sess.latency || 0, layoutChannels: sess.slotMap.length,
        objects, complexity
      });
    }
    frames.push({ data: out, samples });
  }
  drainObjectPositions(sess);
  return frames;
}

// Apply seek skip (decode-and-discard) then post frames. skipRemaining is
// armed lazily once the stream rate is known after a reset: raw seeks skip
// round(seconds*rate) output samples; sample seeks skip the output span
// between the seek sample's PTS and the target.
function emitFrames(sess, frames) {
  // Merge this drain's frames into one transferable chunk: the decoder
  // emits small (256-sample) frames, and a postMessage per frame costs
  // more main-thread time than the decode itself.
  const kept = [];
  for (const fr of frames) {
    let data = fr.data;
    let samples = fr.samples;
    sess.totalOut += samples;
    if (sess.skipRemaining === Infinity) {
      if (!sess.rate) continue; // rate unknown yet: discard whole frame
      sess.skipRemaining = Math.max(0, Math.round(sess.seekSec * sess.rate));
    }
    if (sess.skipRemaining > 0) {
      if (samples <= sess.skipRemaining) {
        sess.skipRemaining -= samples;
        if (sess.skipRemaining <= 0) sess.discarding = false;
        continue;
      }
      const cut = Math.floor(sess.skipRemaining);
      sess.skipRemaining = 0;
      sess.discarding = false;
      const kept = samples - cut;
      const trimmed = new Float32Array(sess.slotCount * kept);
      for (let c = 0; c < sess.slotCount; c++) {
        trimmed.set(data.subarray(c * samples + cut, (c + 1) * samples), c * kept);
      }
      data = trimmed;
      samples = kept;
    }
    if (!samples) continue;
    sess.demand -= samples;
    kept.push({ data, samples });
  }
  if (!kept.length) return;
  let buf, samples = kept[0].samples;
  if (kept.length === 1) {
    buf = kept[0].data.buffer;
  } else {
    samples = kept.reduce((a, f) => a + f.samples, 0);
    const merged = new Float32Array(sess.slotCount * samples);
    let off = 0;
    for (const f of kept) {
      for (let c = 0; c < sess.slotCount; c++) {
        merged.set(f.data.subarray(c * f.samples, (c + 1) * f.samples), c * samples + off);
      }
      off += f.samples;
    }
    buf = merged.buffer;
  }
  self.postMessage({ type: "chunk", epoch: sess.epoch, rate: sess.rate || 48000, samples, data: buf }, [buf]);
}

const tick = () => new Promise((r) => setTimeout(r, 0));

// Kick the pump: starts it when idle, or asks the running loop to re-read
// the session state (load/seek/demand changed it) between decode steps.
function kick() {
  if (!S) return;
  if (S.pumping) { S.kickPending = true; return; }
  pump(S, S.gen);
}

async function pump(sess, gen) {
  sess.pumping = true;
  try {
    for (;;) {
      if (S !== sess || sess.gen !== gen) return; // superseded: stop quietly
      const want = sess.discarding || sess.demand > 0;
      const atInputEnd = sess.mode === "raw" ? sess.rawPos >= sess.raw.length : sess.sampleIdx >= sess.samples.length;
      if (!want && !atInputEnd) return;
      if (atInputEnd) {
        let guard = 0;
        for (;;) {
          if (S !== sess || sess.gen !== gen) return;
          const st = ex.openjoc_wasm_decoder_flush(sess.handle);
          if (st === STATUS.Error) { fail("flush"); return; }
          const frames = drainFrames(sess);
          if (S !== sess || sess.gen !== gen) return;
          emitFrames(sess, frames);
          if (S !== sess || sess.gen !== gen) return;
          if (st === STATUS.EOS) break;
          if (++guard > 100000) break;
          await tick();
        }
        if (S !== sess || sess.gen !== gen) return;
        sess.discarding = false;
        sess.ended = true;
        self.postMessage({ type: "eos", epoch: sess.epoch, totalSamples: sess.totalOut, rate: sess.rate || 48000 });
        return;
      }
      let st;
      if (sess.mode === "raw") {
        const end = Math.min(sess.raw.length, sess.rawPos + RAW_SLICE);
        const slice = sess.raw.subarray(sess.rawPos, end);
        sess.rawPos = end;
        if (!slice.length) continue;
        const ptr = allocWrite(slice);
        try { st = ex.openjoc_wasm_decoder_push_bytes(sess.handle, ptr, slice.length); }
        finally { ex.openjoc_wasm_dealloc(ptr, slice.length); }
      } else {
        const smp = sess.samples[sess.sampleIdx++];
        const bytes = smp.bytes;
        const ptr = allocWrite(bytes);
        const flags = sess.firstAfterReset ? 3 : 0; // discontinuity | preroll
        sess.firstAfterReset = false;
        try { st = ex.openjoc_wasm_decoder_push_packet(sess.handle, ptr, bytes.length, NO_PTS, flags); }
        finally { ex.openjoc_wasm_dealloc(ptr, bytes.length); }
      }
      if (S !== sess || sess.gen !== gen) return; // reset happened mid-step: drop
      if (st === STATUS.Error) { fail("decode"); return; }
      // OutputPending means the bridge queue was full; draining below empties it
      // either way, and the consumed input is never re-pushed.
      const frames = drainFrames(sess);
      if (S !== sess || sess.gen !== gen) return;
      emitFrames(sess, frames);
      if (S !== sess || sess.gen !== gen) return;
      await tick(); // let demand/seek/stop messages land between steps
    }
  } catch (err) {
    if (S === sess) {
      sess.ended = true;
      self.postMessage({ type: "error", epoch: sess.epoch, what: "worker", category: 4, message: String((err && err.message) || err) });
    }
  } finally {
    sess.pumping = false;
    if (S !== sess) {
      if (S && S.kickPending) { S.kickPending = false; kick(); }
    } else if (sess.kickPending) {
      sess.kickPending = false;
      kick();
    }
  }
}

function freshSession(msg) {
  const prev = S;
  if (prev) prev.gen = -1;
  S = {
    gen: 1,
    epoch: msg.epoch,
    mode: msg.mode,
    slotMap: msg.slotMap,
    slotCount: msg.slotCount,
    raw: msg.mode === "raw" ? new Uint8Array(msg.buffer) : null,
    rawPos: 0,
    samples: msg.mode === "samples" ? msg.samples : [],
    sampleIdx: 0,
    handle: 0,
    rate: 0,
    latency: 0,
    demand: 0,
    discarding: false,
    seekSec: 0,
    skipRemaining: 0,
    totalOut: 0,
    ended: false,
    infoSent: false,
    pumping: false,
    kickPending: false,
    firstAfterReset: true,
    config: {
      dialnorm: msg.dialnorm,
      drc: msg.drc,
      drcBoost: msg.drcBoost,
      drcCut: msg.drcCut,
      validation: msg.validation,
      oamdTrim: msg.oamdTrim
    }
  };
  createHandle(S, msg.layoutCode);
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === "init") {
      // The bridge's only host import is a millisecond clock for its
      // decode/render timing summary.
      const imports = { env: { openjoc_wasm_clock_now_ms: () => Date.now() } };
      const { instance } = await WebAssembly.instantiate(msg.wasm, imports);
      ex = instance.exports;
      self.postMessage({ type: "ready" });
      return;
    }
    if (!ex) { self.postMessage({ type: "error", epoch: 0, what: "init", category: 4, message: "OpenJOC WASM not initialized" }); return; }
    if (msg.type === "load") {
      freshSession(msg);
      kick();
    } else if (msg.type === "demand") {
      if (S && !S.ended) {
        S.demand += Math.max(0, Math.floor(msg.frames) || 0);
        kick();
      }
    } else if (msg.type === "seek") {
      if (!S || !S.handle) return;
      S.gen++;
      S.epoch = msg.epoch;
      S.ended = false;
      S.demand = 0;
      S.discarding = true;
      S.seekSec = Math.max(0, Number(msg.seconds) || 0);
      S.infoSent = false;
      S.rate = 0; // re-derived after reset; skip armed lazily in emitFrames
      S.totalOut = 0;
      const prevRate = S.rate || 48000;
      ex.openjoc_wasm_decoder_reset(S.handle);
      // reset() keeps the session config, but re-arm the opt-in capture.
      try { ex.openjoc_wasm_decoder_enable_object_positions(S.handle); } catch (_) {}
      S.firstAfterReset = true;
      if (S.mode === "raw") {
        S.rawPos = 0;
        S.skipRemaining = Infinity; // armed once the rate is re-derived
      } else {
        // Constant 1536 samples per E-AC-3 AU: jump to the AU containing the
        // target and discard the remainder within it.
        const targetSamples = Math.round(S.seekSec * prevRate);
        const idx = Math.min(S.samples.length - 1, Math.floor(targetSamples / 1536));
        S.sampleIdx = Math.max(0, idx);
        S.skipRemaining = Math.max(0, targetSamples - S.sampleIdx * 1536);
      }
      kick();
    } else if (msg.type === "stats") {
      // On-demand decoder diagnostics for the page's stats block (only
      // asked while playing, so nothing runs when idle).
      if (!S || !S.handle) return;
      const h = S.handle;
      let profile = "";
      try {
        const ptr = ex.openjoc_wasm_decoder_profile_ptr(h);
        const len = ex.openjoc_wasm_decoder_profile_len(h);
        if (ptr && len) profile = new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr, len));
      } catch (_) {}
      const num = (fn) => { try { return ex[fn](h); } catch (_) { return 0; } };
      self.postMessage({
        type: "stats",
        epoch: S.epoch,
        renderer: num("openjoc_wasm_decoder_renderer"),
        profile,
        downmixIndex: num("openjoc_wasm_decoder_downmix_index"),
        objects: num("openjoc_wasm_decoder_object_count"),
        complexity: num("openjoc_wasm_decoder_complexity_index"),
        latency: num("openjoc_wasm_decoder_latency_samples"),
        queuedMs: num("openjoc_wasm_decoder_queued_audio_ms"),
        decodedAus: num("openjoc_wasm_decoder_decoded_access_units"),
        outputFrames: num("openjoc_wasm_decoder_output_frames"),
        outputSamples: num("openjoc_wasm_decoder_output_samples"),
        decodeMean: num("openjoc_wasm_decoder_decode_mean_ms"),
        decodeP95: num("openjoc_wasm_decoder_decode_p95_ms"),
        decodeMax: num("openjoc_wasm_decoder_decode_max_ms"),
        renderMean: num("openjoc_wasm_decoder_render_mean_ms"),
        renderP95: num("openjoc_wasm_decoder_render_p95_ms"),
        renderMax: num("openjoc_wasm_decoder_render_max_ms"),
        totalMean: num("openjoc_wasm_decoder_total_mean_ms"),
        totalP95: num("openjoc_wasm_decoder_total_p95_ms"),
        totalMax: num("openjoc_wasm_decoder_total_max_ms"),
        realtimeFactor: num("openjoc_wasm_decoder_realtime_factor")
      });
    } else if (msg.type === "stop") {
      if (S) {
        S.gen = -1;
        S.ended = true;
        S.demand = 0;
        destroyHandle(S);
        S.raw = null;
        S.samples = [];
      }
    }
  } catch (err) {
    self.postMessage({ type: "error", epoch: msg.epoch || (S && S.epoch) || 0, what: msg.type || "?", category: 4, message: String((err && err.message) || err) });
  }
};
