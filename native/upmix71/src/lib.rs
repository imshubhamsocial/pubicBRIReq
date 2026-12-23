//! Virtual-surround upmix + binaural fold core (WASM, ABI 6).
//!
//! Chain per 128-frame quantum: up to 16 input slots -> routing matrix
//! (upstream ASH/E-APO modes: stereo upmix A/B, true 5.1/7.1 with C+SUB,
//! 7.1 downmix; see js/upmix71.js computeUpmix71Routing) -> per-speaker dezippered
//! gains + ring-buffer delays -> partitioned overlap-save convolution
//! over real FFTs (rustfft/realfft) -> per-ear spectral sum (one inverse
//! FFT per ear per stage) -> dezippered preamp. Engine variants: the
//! PART=128 builds use a multi-resolution ladder with zero added latency;
//! the PART=512 efficient build uses uniform partitions (+512 latency).
//! Supports room BRIRs up to 65536 taps/path. Exact profile
//! (PARAM_EXACT=1): gains/preamp snap at block rate, no dither (upstream
//! E-APO semantics). Enhanced: 10 ms dezipper + 1e-18 dither.
//!
//! Memory: host-visible statics are only PARAMS (128 f32) and the staging
//! block (10 x 1024 f32). IR staging is an exact-size Vec reserved via
//! `ir_reserve`; spectra/history are exact-sized at load (see
//! convolver.rs). No allocation happens in `process`.

mod convolver;

use convolver::{Convolver, DelayFrac, SPK};

const SLOTS: usize = 16;
const MAXTAPS: usize = 65536;
const MAXF: usize = 1024;
const PARAM_WORDS: usize = 352;
/// Frontend quantum: routing/gain-ramp chunk fed to the convolver.
const Q: usize = 128;
/// Preamp ring depth (power of two; drain lag is at most the 512 latency).
const PRE_RING: usize = 4096;
const DEFAULT_HIST_RING: usize = 4096;

// ABI 6 param layout keeps every ABI-5 offset (legacy block 0..127) and
// adds an extension block for speakers/slots 8..15, so legacy 8x8 renders
// are numerically unchanged. Routing coef(s,c):
//   s<8, c<8   -> PARAM_COEF + s*8 + c            (legacy 8x8 block)
//   s<8, c>=8  -> PARAM_EXT_COEF + s*8 + (c-8)    (64 words @128)
//   s>=8       -> PARAM_EXT_COEF + 64 + (s-8)*16 + c (128 words)
// Gains/delays/fracs for s>=8 live in the matching EXT blocks.
const PARAM_COEF: usize = 0; // 64: legacy [spk 0..8][slot 0..8] routing matrix
const PARAM_GAIN: usize = 64; // 8: linear target gains (mute = 0)
const PARAM_DELAY: usize = 72; // 8: integer delay samples (truncated in core)
const PARAM_PREAMP: usize = 80; // 1: linear target
const PARAM_EXACT: usize = 81; // 1: 1 = snap gains + no dither (E-APO exact)
const PARAM_TAPS: usize = 82; // 1: active IR tap count (1..=MAXTAPS)
const PARAM_FRAC: usize = 83; // 8: fractional delay 0..1 per speaker (linear interp)
const PARAM_LFE: usize = 91; // 5: RBJ LP b0 b1 b2 a1 a2 for speaker 3 (Enhanced LFE row)
const PARAM_EXT_COEF: usize = 128; // 192: extension routing (see above)
const PARAM_EXT_GAIN: usize = 320; // 8: gains for speakers 8..16
const PARAM_EXT_DELAY: usize = 328; // 8: delays for speakers 8..16
const PARAM_EXT_FRAC: usize = 336; // 8: frac delays for speakers 8..16

fn coef_at(p: &[f32; PARAM_WORDS], s: usize, c: usize) -> f32 {
    if s < 8 {
        if c < 8 {
            p[PARAM_COEF + s * 8 + c]
        } else {
            p[PARAM_EXT_COEF + s * 8 + (c - 8)]
        }
    } else {
        p[PARAM_EXT_COEF + 64 + (s - 8) * 16 + c]
    }
}

fn gain_at(p: &[f32; PARAM_WORDS], s: usize) -> f32 {
    if s < 8 {
        p[PARAM_GAIN + s]
    } else {
        p[PARAM_EXT_GAIN + (s - 8)]
    }
}

fn delay_at(p: &[f32; PARAM_WORDS], s: usize) -> f32 {
    if s < 8 {
        p[PARAM_DELAY + s]
    } else {
        p[PARAM_EXT_DELAY + (s - 8)]
    }
}

fn frac_at(p: &[f32; PARAM_WORDS], s: usize) -> f32 {
    if s < 8 {
        p[PARAM_FRAC + s]
    } else {
        p[PARAM_EXT_FRAC + (s - 8)]
    }
}

static mut PARAMS: [f32; PARAM_WORDS] = [0.0; PARAM_WORDS];
static mut STAGING: [f32; (16 + 2) * MAXF] = [0.0; (16 + 2) * MAXF];
static mut IR_STAGING: Vec<f32> = Vec::new();

fn read_params() -> [f32; PARAM_WORDS] {
    unsafe { core::ptr::addr_of!(PARAMS).read() }
}

#[derive(Clone, Copy)]
struct RouteEntry {
    slot: u8,
    coef: f32,
}

struct Engine {
    conv: Convolver,
    dezip: f32,
    /// [speaker][hist_ring] post-routing signal history (delay reads).
    hist: Vec<f32>,
    hist_ring: usize,
    /// [take] scratch for one speaker's routed signal.
    sigbuf: Vec<f32>,
    /// [speaker][Q] per-sample gain ramp for the current chunk.
    gain_ramp: Vec<f32>,
    /// [PRE_RING] preamp value per absolute sample position, by abs index.
    prestash: Vec<f32>,
    /// Drain scratch (raw ring samples before preamp/dither).
    tmp_l: Vec<f32>,
    tmp_r: Vec<f32>,
    cur_gain: [f32; SPK],
    cur_preamp: f32,
    abs_in: u64, // total samples fed into hist
    lcg: u32,
    lp_x1: f32,
    lp_x2: f32,
    lp_y1: f32,
    lp_y2: f32,
    // Sparse routing plan: nonzero (slot, coef) entries per speaker row.
    route_off: [usize; SPK + 1],
    route_entries: Vec<RouteEntry>,
    param_snapshot: [f32; PARAM_WORDS],
}

static mut ENGINE: Option<Engine> = None;

fn engine() -> Option<&'static mut Engine> {
    unsafe { (*core::ptr::addr_of_mut!(ENGINE)).as_mut() }
}

impl Engine {
    fn new(sample_rate: f32) -> Engine {
        let sr = if sample_rate > 0.0 { sample_rate } else { 48000.0 };
        let x = -1.0 / (0.010 * sr);
        let dezip = 1.0 - (1.0 + x * (1.0 + x * (0.5 + x * (1.0 / 6.0 + x * (1.0 / 24.0)))));
        Engine {
            conv: Convolver::new(),
            dezip,
            hist: vec![0.0; SPK * DEFAULT_HIST_RING],
            hist_ring: DEFAULT_HIST_RING,
            sigbuf: vec![0.0; Q],
            gain_ramp: vec![0.0; SPK * Q],
            prestash: vec![0.0; PRE_RING],
            tmp_l: vec![0.0; MAXF],
            tmp_r: vec![0.0; MAXF],
            cur_gain: [0.0; SPK],
            cur_preamp: 0.0,
            abs_in: 0,
            lcg: 0x1234_5678,
            lp_x1: 0.0,
            lp_x2: 0.0,
            lp_y1: 0.0,
            lp_y2: 0.0,
            route_off: [0; SPK + 1],
            route_entries: Vec::new(),
            param_snapshot: [f32::NAN; PARAM_WORDS],
        }
    }

    fn ensure_plan(&mut self) {
        let p = read_params();
        if p == self.param_snapshot {
            return;
        }
        self.param_snapshot = p;
        self.route_entries.clear();
        for s in 0..SPK {
            self.route_off[s] = self.route_entries.len();
            for c in 0..SLOTS {
                let coef = coef_at(&p, s, c);
                if coef != 0.0 {
                    self.route_entries.push(RouteEntry { slot: c as u8, coef });
                }
            }
        }
        self.route_off[SPK] = self.route_entries.len();
    }

    fn reset(&mut self) {
        for v in self.hist.iter_mut() {
            *v = 0.0;
        }
        for v in self.prestash.iter_mut() {
            *v = 0.0;
        }
        self.conv.reset_streams();
        // Snap-init: gains/preamp start AT target (upstream config-load
        // semantics; load_ir runs reset after params are uploaded).
        let p = read_params();
        for s in 0..SPK {
            self.cur_gain[s] = gain_at(&p, s);
        }
        self.cur_preamp = p[PARAM_PREAMP];
        self.abs_in = 0;
        self.lp_x1 = 0.0;
        self.lp_x2 = 0.0;
        self.lp_y1 = 0.0;
        self.lp_y2 = 0.0;
        self.lcg = 0x1234_5678;
        self.ensure_plan();
    }

    #[inline]
    fn dither(&mut self, exact: bool) -> f32 {
        if exact {
            return 0.0;
        }
        self.lcg = self.lcg.wrapping_mul(1664525).wrapping_add(1013904223);
        ((self.lcg >> 8) & 0x00FF_FFFF) as f32 * (1.0 / 16777216.0) * 2.0e-18 - 1.0e-18
    }

    /// Feed `take` (<= Q, chunk-local) samples starting at staging offset
    /// `off` into speaker histories: slots -> sparse routing ->
    /// (speaker 3: LFE lowpass) -> gain ramp -> ring. Advances abs_in.
    unsafe fn process_partial(&mut self, in_ptr: *const f32, off: usize, take: usize) {
        let p = read_params();
        let exact = p[PARAM_EXACT] > 0.5;
        let dz = self.dezip;
        let abs0 = self.abs_in as usize;
        let hmask = self.hist_ring - 1;
        // Gain trajectories (same per-sample recurrence/order as the old
        // scalar core; values stored so the routing multiplies below can
        // run as flat loops).
        if exact {
            self.cur_preamp = p[PARAM_PREAMP];
            for s in 0..SPK {
                self.cur_gain[s] = gain_at(&p, s);
            }
            for i in 0..take {
                self.prestash[(abs0 + i) & (PRE_RING - 1)] = self.cur_preamp;
            }
        } else {
            for i in 0..take {
                self.cur_preamp += dz * (p[PARAM_PREAMP] - self.cur_preamp);
                self.prestash[(abs0 + i) & (PRE_RING - 1)] = self.cur_preamp;
                for s in 0..SPK {
                    self.cur_gain[s] += dz * (gain_at(&p, s) - self.cur_gain[s]);
                    self.gain_ramp[s * Q + i] = self.cur_gain[s];
                }
            }
        }
        let (lb0, lb1, lb2, la1, la2) = (
            p[PARAM_LFE],
            p[PARAM_LFE + 1],
            p[PARAM_LFE + 2],
            p[PARAM_LFE + 3],
            p[PARAM_LFE + 4],
        );
        for s in 0..SPK {
            // Copy this row's sparse entries out (small) to free the
            // borrow on self.route_entries while sigbuf is written.
            let mut ent = [RouteEntry { slot: 0, coef: 0.0 }; SLOTS];
            let mut n_ent = 0usize;
            for e in &self.route_entries[self.route_off[s]..self.route_off[s + 1]] {
                ent[n_ent] = *e;
                n_ent += 1;
            }
            for v in self.sigbuf[..take].iter_mut() {
                *v = 0.0;
            }
            for e in ent[..n_ent].iter() {
                let coef = e.coef;
                let slot_base = e.slot as usize * MAXF + off;
                for i in 0..take {
                    self.sigbuf[i] += coef * *in_ptr.add(slot_base + i);
                }
            }
            if s == 3 {
                // Enhanced LFE row: 120 Hz lowpass on the summed row
                // signal (gain applied after, matching the mirror IIR
                // position). Runs even for an all-zero row: state decay
                // is part of the documented semantics.
                for i in 0..take {
                    let sig = self.sigbuf[i];
                    let lp = lb0 * sig + lb1 * self.lp_x1 + lb2 * self.lp_x2
                        - la1 * self.lp_y1 - la2 * self.lp_y2;
                    self.lp_x2 = self.lp_x1;
                    self.lp_x1 = sig;
                    self.lp_y2 = self.lp_y1;
                    self.lp_y1 = lp;
                    self.sigbuf[i] = lp;
                }
            }
            let base = s * self.hist_ring;
            if exact {
                let g = self.cur_gain[s];
                for i in 0..take {
                    let idx = (abs0 + i) & hmask;
                    self.hist[base + idx] = self.sigbuf[i] * g;
                }
            } else {
                for i in 0..take {
                    let idx = (abs0 + i) & hmask;
                    self.hist[base + idx] = self.sigbuf[i] * self.gain_ramp[s * Q + i];
                }
            }
        }
        self.abs_in += take as u64;
    }
}

fn ensure_engine() -> &'static mut Engine {
    let e = engine();
    match e {
        Some(e) => e,
        None => {
            unsafe { *core::ptr::addr_of_mut!(ENGINE) = Some(Engine::new(48000.0)); }
            engine().expect("engine just installed")
        }
    }
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    6
}

/// Maximum speaker count the core is compiled for (8 legacy speakers may
/// be active; the rest stay inert while their gains/routes are zero).
#[no_mangle]
pub extern "C" fn spk_count() -> i32 {
    SPK as i32
}

/// Maximum input slot count (staging layout: slots, then outL, outR).
#[no_mangle]
pub extern "C" fn slot_count() -> i32 {
    SLOTS as i32
}

/// Parameter block size in f32 words (ABI 6).
#[no_mangle]
pub extern "C" fn param_words() -> i32 {
    PARAM_WORDS as i32
}

#[no_mangle]
pub extern "C" fn fft_n() -> i32 {
    convolver::FFTN as i32
}

#[no_mangle]
pub extern "C" fn partition_size() -> i32 {
    convolver::PART as i32
}

#[no_mangle]
pub extern "C" fn latency_samples() -> i32 {
    convolver::LATENCY as i32
}

#[no_mangle]
pub extern "C" fn params_ptr() -> *mut f32 {
    core::ptr::addr_of_mut!(PARAMS) as *mut f32
}

#[no_mangle]
pub extern "C" fn staging_ptr() -> *mut f32 {
    core::ptr::addr_of_mut!(STAGING) as *mut f32
}

#[no_mangle]
pub extern "C" fn max_frames() -> i32 {
    MAXF as i32
}

#[no_mangle]
pub extern "C" fn max_taps() -> i32 {
    MAXTAPS as i32
}

/// Reserves exact-size IR staging (`samples` f32, channel-major
/// [path][taps]) and returns its pointer (null on OOM). The host writes
/// the IR there, then calls setParams + load_ir. Staging is retained
/// (exact-size) for load_ir re-runs and replaced on the next reserve.
#[no_mangle]
pub extern "C" fn ir_reserve(samples: u32) -> *mut f32 {
    let mut v: Vec<f32> = Vec::new();
    if v.try_reserve_exact(samples as usize).is_err() {
        return core::ptr::null_mut();
    }
    v.resize(samples as usize, 0.0);
    let ptr = v.as_mut_ptr();
    unsafe {
        *core::ptr::addr_of_mut!(IR_STAGING) = v;
    }
    ptr
}

#[no_mangle]
pub extern "C" fn init(sample_rate: f32) {
    let sr = if sample_rate > 0.0 { sample_rate } else { 48000.0 };
    unsafe {
        *core::ptr::addr_of_mut!(ENGINE) = Some(Engine::new(sr));
    }
    if let Some(e) = engine() {
        e.reset();
    }
}

#[no_mangle]
pub extern "C" fn reset() {
    ensure_engine().reset();
}

/// Build convolution spectra from IR_STAGING, size the history ring,
/// then reset streaming state. Caller uploads staging (ir_reserve),
/// then PARAMS (taps word must be set), then load_ir.
#[no_mangle]
pub extern "C" fn load_ir() {
    let taps = (read_params()[PARAM_TAPS] as i32).clamp(1, MAXTAPS as i32) as usize;
    let e = ensure_engine();
    {
        // Staging is retained (exact-size, replaced on next ir_reserve) so
        // load_ir can be re-run after param changes, as with the old core.
        let ir: &Vec<f32> = unsafe { &*core::ptr::addr_of!(IR_STAGING) };
        e.conv.load(ir, taps);
    }
    let ring = e.conv.required_hist_ring();
    if ring != e.hist_ring {
        e.hist = vec![0.0; SPK * ring];
        e.hist_ring = ring;
    }
    e.reset();
}

/// Process one quantum. in_base points at staging slot 0 (16 input slots of
/// MAXF words each follow); out_l/out_r point at staging output slots 16/17.
/// The worklet always calls with frames == 128.
#[no_mangle]
pub extern "C" fn process(in_base: usize, out_l: usize, out_r: usize, frames: i32) {
    let n = frames.clamp(0, MAXF as i32) as usize;
    if n == 0 {
        return;
    }
    let outp_l = unsafe { core::slice::from_raw_parts_mut(out_l as *mut f32, n) };
    let outp_r = unsafe { core::slice::from_raw_parts_mut(out_r as *mut f32, n) };
    for v in outp_l.iter_mut() {
        *v = 0.0;
    }
    for v in outp_r.iter_mut() {
        *v = 0.0;
    }
    let Some(e) = engine() else { return };
    e.ensure_plan();
    let in_ptr = in_base as *const f32;
    let mut done = 0usize;
    while done < n {
        let in_block = (e.abs_in % Q as u64) as usize;
        let take = (Q - in_block).min(n - done);
        unsafe { e.process_partial(in_ptr, done, take) };
        done += take;
        // Per-speaker delay/frac + activity snapshot for this chunk.
        let p = read_params();
        let mut delay_frac: DelayFrac = [(0, 0.0); SPK];
        let mut active = [false; SPK];
        for s in 0..SPK {
            let dv = delay_at(&p, s);
            let delay = if dv <= 0.0 { 0i32 } else { dv as i32 };
            let frac = frac_at(&p, s).clamp(0.0, 1.0);
            delay_frac[s] = (delay, frac);
            let row_nonzero = e.route_off[s + 1] > e.route_off[s];
            active[s] = row_nonzero && !(e.cur_gain[s] == 0.0 && gain_at(&p, s) == 0.0);
        }
        let hist_ring = e.hist_ring;
        let abs_end = e.abs_in;
        let hist = &e.hist;
        e.conv.on_chunk(hist, hist_ring, abs_end, &delay_frac, &active);
    }
    // Drain assembled samples, applying per-sample preamp + dither
    // (ear-major order, matching the old core's dither sequence).
    let exact = read_params()[PARAM_EXACT] > 0.5;
    let (count, start) = {
        let conv = &mut e.conv;
        let tmp_l = &mut e.tmp_l;
        let tmp_r = &mut e.tmp_r;
        conv.drain_raw(tmp_l, tmp_r, n, e.abs_in)
    };
    for i in 0..count {
        let pre = e.prestash[((start as usize) + i) & (PRE_RING - 1)];
        let raw = e.tmp_l[i];
        let dv = e.dither(exact);
        outp_l[i] = raw * pre + dv;
    }
    for i in 0..count {
        let pre = e.prestash[((start as usize) + i) & (PRE_RING - 1)];
        let raw = e.tmp_r[i];
        let dv = e.dither(exact);
        outp_r[i] = raw * pre + dv;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dezipper_matches_closed_form() {
        // init() dezipper coeff: 1 - exp(-1/(0.01*sr)) evaluated by the
        // 4th-order Taylor form used in Engine::new.
        let sr = 48000.0f32;
        let e = Engine::new(sr);
        let exact = 1.0f32 - (-1.0f32 / (0.010 * sr)).exp();
        assert!((e.dezip - exact).abs() < 1e-6, "{} vs {}", e.dezip, exact);
    }
}
