//! Virtual-surround upmix + binaural fold core (WASM, no_std, ABI 3).
//!
//! Chain per 128-frame quantum: up to 8 input slots -> 8x8 routing matrix
//! (upstream ASH/E-APO modes: stereo upmix A/B, true 5.1/7.1 with C+SUB,
//! 7.1 downmix; see js/28 computeUpmix71Routing) -> per-speaker dezippered
//! gains + ring-buffer delays -> uniformly partitioned overlap-save
//! convolution (partition 128, FFT 256, zero added latency) -> ear sum ->
//! dezippered preamp. Supports room BRIRs up to 65536 taps/path.
//! Exact profile (PARAM_EXACT=1): gains/preamp snap at block rate, no dither
//! (upstream E-APO semantics). Enhanced: 10 ms dezipper + 1e-18 dither.
//!
//! Fixed static layout (memory never grows, JS views stay valid):
//!   IRBUF   16 * 65536 f32  upload buffer, path stride 65536 (time domain)
//!   HBUF    16 * 512 * 129 * 2 f32  per-path partition spectra
//!   XBUF    8 * 512 * 129 * 2 f32   per-speaker input spectrum ring
//!   PARAMS  128 f32         see PARAM_* offsets below
//!   RINGBUF 8 * 1024 f32    per-speaker signal history (delay reads)
//!   STAGING 10 * 1024 f32   in slots 0..7 | outL | outR (processor copies)
//!   REV     256 u32, TW 256 f32 (128 complex roots) uploaded by processor JS

#![no_std]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const SPK: usize = 8;
const SLOTS: usize = 8;
const PATHS: usize = 16;
// Partition size is a build variant: default 128 (low latency), `upmix512`
// build uses 512 (4x fewer partitions/MACs, +512-sample block latency,
// drained through the output queue). See build.sh.
#[cfg(upmix512)]
const PART: usize = 512;
#[cfg(not(upmix512))]
const PART: usize = 128;
const FFTN: usize = 2 * PART;
const BINS: usize = PART + 1;
const MAXTAPS: usize = 65536;
const MAXPART: usize = MAXTAPS / PART;
const RING: i32 = 2048; // >= FFTN + max delay (512 build: 1024 + up to 512)
const MAXF: usize = 1024;
const PARAM_WORDS: usize = 128;
const OUTQ: usize = 2048; // output queue ring (words per ear)

const PARAM_COEF: usize = 0; // 64: [spk][slot] routing matrix
const PARAM_GAIN: usize = 64; // 8: linear target gains (mute = 0)
const PARAM_DELAY: usize = 72; // 8: integer delay samples (truncated in core)
const PARAM_PREAMP: usize = 80; // 1: linear target
const PARAM_EXACT: usize = 81; // 1: 1 = snap gains + no dither (E-APO exact)
const PARAM_TAPS: usize = 82; // 1: active IR tap count (1..=MAXTAPS)
const PARAM_FRAC: usize = 83; // 8: fractional delay 0..1 per speaker (linear interp)
const PARAM_LFE: usize = 91; // 5: RBJ LP b0 b1 b2 a1 a2 for speaker 3 (Enhanced LFE row)

static mut IRBUF: [f32; PATHS * MAXTAPS] = [0.0; PATHS * MAXTAPS];
static mut HBUF: [f32; PATHS * MAXPART * BINS * 2] = [0.0; PATHS * MAXPART * BINS * 2];
static mut XBUF: [f32; SPK * MAXPART * BINS * 2] = [0.0; SPK * MAXPART * BINS * 2];
static mut PARAMS: [f32; PARAM_WORDS] = [0.0; PARAM_WORDS];
static mut RINGBUF: [f32; SPK * RING as usize] = [0.0; SPK * RING as usize];
static mut STAGING: [f32; 10 * MAXF] = [0.0; 10 * MAXF];
static mut PRESTASH: [f32; PART] = [0.0; PART];
static mut ACTIVE: [u8; PATHS * MAXPART] = [0; PATHS * MAXPART]; // per-path partition mask (pruning)
static mut REV: [u32; FFTN] = [0; FFTN];
static mut TW: [f32; FFTN] = [0.0; FFTN];
static mut CUR_GAIN: [f32; SPK] = [0.0; SPK];
static mut CUR_PREAMP: f32 = 0.0;
static mut DEZIP: f32 = 0.0;
static mut WPOS: i32 = 0;
static mut BLOCK_CTR: i32 = 0;
static mut LCG: u32 = 0x1234_5678;
static mut OUTQ_L: [f32; OUTQ] = [0.0; OUTQ];
static mut OUTQ_R: [f32; OUTQ] = [0.0; OUTQ];
static mut OUT_W: usize = 0; // total samples ever written
static mut OUT_COUNT: usize = 0; // samples available to drain
static mut LPX1: f32 = 0.0;
static mut LPX2: f32 = 0.0;
static mut LPY1: f32 = 0.0;
static mut LPY2: f32 = 0.0;

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    4
}

#[no_mangle]
pub extern "C" fn fft_n() -> i32 {
    FFTN as i32
}

#[no_mangle]
pub extern "C" fn partition_size() -> i32 {
    PART as i32
}

#[no_mangle]
pub extern "C" fn latency_samples() -> i32 {
    PART as i32
}

#[no_mangle]
pub extern "C" fn params_ptr() -> *mut f32 {
    unsafe { PARAMS.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn irbuf_ptr() -> *mut f32 {
    unsafe { IRBUF.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn staging_ptr() -> *mut f32 {
    unsafe { STAGING.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn rev_ptr() -> *mut u32 {
    unsafe { REV.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn tw_ptr() -> *mut f32 {
    unsafe { TW.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn max_frames() -> i32 {
    MAXF as i32
}

#[no_mangle]
pub extern "C" fn max_taps() -> i32 {
    MAXTAPS as i32
}

#[no_mangle]
pub extern "C" fn init(sample_rate: f32) {
    let sr = if sample_rate > 0.0 { sample_rate } else { 48000.0 };
    unsafe {
        let x = -1.0 / (0.010 * sr);
        DEZIP = 1.0 - (1.0 + x * (1.0 + x * (0.5 + x * (1.0 / 6.0 + x * (1.0 / 24.0)))));
    }
    reset();
}

#[no_mangle]
pub extern "C" fn reset() {
    unsafe {
        for v in RINGBUF.iter_mut() {
            *v = 0.0;
        }
        for v in XBUF.iter_mut() {
            *v = 0.0;
        }
        // Snap-init: gains/preamp start AT target (upstream config-load
        // semantics; load_ir runs reset after params are uploaded).
        for s in 0..SPK {
            CUR_GAIN[s] = PARAMS[PARAM_GAIN + s];
        }
        CUR_PREAMP = PARAMS[PARAM_PREAMP];
        WPOS = 0;
        BLOCK_CTR = 0;
        OUT_W = 0;
        OUT_COUNT = 0;
        LPX1 = 0.0;
        LPX2 = 0.0;
        LPY1 = 0.0;
        LPY2 = 0.0;
        LCG = 0x1234_5678;
    }
}

#[inline(always)]
fn dither(exact: bool) -> f32 {
    if exact {
        return 0.0;
    }
    unsafe {
        LCG = LCG.wrapping_mul(1664525).wrapping_add(1013904223);
        ((LCG >> 8) & 0x00FF_FFFF) as f32 * (1.0 / 16777216.0) * 2.0e-18 - 1.0e-18
    }
}

#[inline(always)]
fn active_taps() -> usize {
    unsafe { (PARAMS[PARAM_TAPS] as i32).clamp(1, MAXTAPS as i32) as usize }
}

#[inline(always)]
fn active_parts() -> usize {
    (active_taps() + PART - 1) / PART
}

fn fft256(re: &mut [f32; FFTN], im: &mut [f32; FFTN], inverse: bool) {
    unsafe {
        for i in 0..FFTN {
            let j = REV[i] as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut len = 2usize;
        while len <= FFTN {
            let half = len / 2;
            let step = FFTN / len;
            for base in (0..FFTN).step_by(len) {
                for k in 0..half {
                    let twidx = k * step;
                    let mut wr = TW[twidx * 2];
                    let mut wi = TW[twidx * 2 + 1];
                    if inverse {
                        wi = -wi;
                    }
                    let a = base + k;
                    let b = base + k + half;
                    let xr = re[b] * wr - im[b] * wi;
                    let xi = re[b] * wi + im[b] * wr;
                    re[b] = re[a] - xr;
                    im[b] = im[a] - xi;
                    re[a] += xr;
                    im[a] += xi;
                }
            }
            len <<= 1;
        }
        if inverse {
            let s = 1.0 / FFTN as f32;
            for v in re.iter_mut() {
                *v *= s;
            }
        }
    }
}

/// Build per-partition spectra from IRBUF, then reset streaming state.
/// Caller uploads IRBUF and PARAMS first (uploadIRs -> setParams -> loadIR).
#[no_mangle]
pub extern "C" fn load_ir() {
    unsafe {
        let taps = active_taps();
        let parts = active_parts();
        for v in HBUF.iter_mut() {
            *v = 0.0;
        }
        // Partition pruning mask: a partition is active iff its peak exceeds
        // -90 dB of the global IR peak (partition 0 always active). Pruned
        // partitions contribute < ~1e-4 relative amplitude — inaudible, and
        // the spectral MAC skips them every block (major CPU saving on long
        // cropped tails). Residual gated in tests/upmix71-core.mjs.
        let mut gpeak = 0.0f32;
        for path in 0..PATHS {
            for i in 0..taps {
                let a = IRBUF[path * MAXTAPS + i].abs();
                if a > gpeak { gpeak = a; }
            }
        }
        let thr = gpeak * 3.1623e-5;
        for path in 0..PATHS {
            for p in 0..MAXPART {
                if p >= parts { ACTIVE[path * MAXPART + p] = 0; continue; }
                if p == 0 { ACTIVE[path * MAXPART + p] = 1; continue; }
                let src_base = path * MAXTAPS + p * PART;
                let avail = (taps - p * PART).min(PART);
                let mut mx = 0.0f32;
                for i in 0..avail {
                    let a = IRBUF[src_base + i].abs();
                    if a > mx { mx = a; }
                }
                ACTIVE[path * MAXPART + p] = if mx > thr { 1 } else { 0 };
            }
        }
        let mut re = [0.0f32; FFTN];
        let mut im = [0.0f32; FFTN];
        for path in 0..PATHS {
            for p in 0..parts {
                if ACTIVE[path * MAXPART + p] == 0 { continue; }
                for i in 0..FFTN {
                    re[i] = 0.0;
                    im[i] = 0.0;
                }
                let src_base = path * MAXTAPS + p * PART;
                let avail = if taps > p * PART { (taps - p * PART).min(PART) } else { 0 };
                for i in 0..avail {
                    re[i] = IRBUF[src_base + i];
                }
                fft256(&mut re, &mut im, false);
                let dst = (path * MAXPART + p) * BINS * 2;
                for b in 0..BINS {
                    HBUF[dst + b * 2] = re[b];
                    HBUF[dst + b * 2 + 1] = im[b];
                }
            }
        }
    }
    reset();
}

/// Process one quantum. in_base points at staging slot 0 (8 input slots of
/// MAXF words each follow); out_l/out_r point at staging output slots 8/9.
/// The worklet always calls with frames == 128.
#[no_mangle]
pub extern "C" fn process(in_base: usize, out_l: usize, out_r: usize, frames: i32) {
    let n = frames.clamp(0, MAXF as i32) as usize;
    if n == 0 {
        return;
    }
    unsafe {
        let outp_l = core::slice::from_raw_parts_mut(out_l as *mut f32, n);
        let outp_r = core::slice::from_raw_parts_mut(out_r as *mut f32, n);
        for v in outp_l.iter_mut() {
            *v = 0.0;
        }
        for v in outp_r.iter_mut() {
            *v = 0.0;
        }
        let in_ptr = in_base as *const f32;
        let mut done = 0usize;
        while done < n {
            let take = (PART - (WPOS % PART as i32) as usize).min(n - done);
            process_partial(in_ptr, done, take);
            done += take;
            if (WPOS % PART as i32) == 0 && take > 0 {
                emit_block();
            }
        }
        // Drain the output queue (block latency = PART; for the 128 build
        // the block completes within this call so latency is unchanged).
        let drain = n.min(OUT_COUNT);
        let read_base = OUT_W - OUT_COUNT;
        for i in 0..drain {
            outp_l[i] = OUTQ_L[(read_base + i) % OUTQ];
            outp_r[i] = OUTQ_R[(read_base + i) % OUTQ];
        }
        OUT_COUNT -= drain;
    }
}

// Feed `take` (<=128) samples starting at staging offset `off` into speaker
// rings: slotSig[slot] -> matrix -> dezippered/snap gain -> ring.
unsafe fn process_partial(in_ptr: *const f32, off: usize, take: usize) {
    let dz = DEZIP;
    let exact = PARAMS[PARAM_EXACT] > 0.5;
    let (lb0, lb1, lb2, la1, la2) = (
        PARAMS[PARAM_LFE],
        PARAMS[PARAM_LFE + 1],
        PARAMS[PARAM_LFE + 2],
        PARAMS[PARAM_LFE + 3],
        PARAMS[PARAM_LFE + 4],
    );
    for i in 0..take {
        let idx = off + i;
        let mut slot = [0.0f32; SLOTS];
        for c in 0..SLOTS {
            slot[c] = *in_ptr.add(c * MAXF + idx);
        }
        if exact {
            CUR_PREAMP = PARAMS[PARAM_PREAMP];
        } else {
            CUR_PREAMP += dz * (PARAMS[PARAM_PREAMP] - CUR_PREAMP);
        }
        PRESTASH[(WPOS & (PART as i32 - 1)) as usize] = CUR_PREAMP;
        for s in 0..SPK {
            if exact {
                CUR_GAIN[s] = PARAMS[PARAM_GAIN + s];
            } else {
                CUR_GAIN[s] += dz * (PARAMS[PARAM_GAIN + s] - CUR_GAIN[s]);
            }
            let mut sig = 0.0f32;
            let base = PARAM_COEF + s * SLOTS;
            for c in 0..SLOTS {
                sig += slot[c] * PARAMS[base + c];
            }
            if s == 3 {
                // Enhanced LFE row: 120 Hz lowpass on the summed row signal
                // (gain applied after, matching the mirror IIR position).
                let lp = lb0 * sig + lb1 * LPX1 + lb2 * LPX2 - la1 * LPY1 - la2 * LPY2;
                LPX2 = LPX1;
                LPX1 = sig;
                LPY2 = LPY1;
                LPY1 = lp;
                sig = lp;
            }
            RINGBUF[s * RING as usize + WPOS as usize] = sig * CUR_GAIN[s];
        }
        WPOS += 1;
        if WPOS >= RING {
            WPOS -= RING;
        }
    }
}

unsafe fn emit_block() {
    let parts = active_parts();
    let head = BLOCK_CTR;
    let exact = PARAMS[PARAM_EXACT] > 0.5;
    let mut re = [0.0f32; FFTN];
    let mut im = [0.0f32; FFTN];
    let mut active_spk = [false; SPK];
    for s in 0..SPK {
        let g = CUR_GAIN[s];
        let gt = PARAMS[PARAM_GAIN + s];
        active_spk[s] = !(g == 0.0 && gt == 0.0);
        let dv = PARAMS[PARAM_DELAY + s];
        let delay = if dv <= 0.0 { 0 } else { dv as i32 };
        let frac = PARAMS[PARAM_FRAC + s].clamp(0.0, 1.0);
        let base = s * RING as usize;
        for i in 0..FFTN {
            let t = WPOS - FFTN as i32 + i as i32 - delay;
            let v0 = RINGBUF[base + (t & (RING - 1)) as usize];
            re[i] = if frac > 0.0 {
                let v1 = RINGBUF[base + ((t - 1) & (RING - 1)) as usize];
                v0 * (1.0 - frac) + v1 * frac
            } else { v0 };
            im[i] = 0.0;
        }
        fft256(&mut re, &mut im, false);
        let dst = (s * MAXPART + (head & (MAXPART as i32 - 1)) as usize) * BINS * 2;
        for b in 0..BINS {
            XBUF[dst + b * 2] = re[b];
            XBUF[dst + b * 2 + 1] = im[b];
        }
    }
    let mut acc = [0.0f32; PART];
    for ear in 0..2 {
        for v in acc.iter_mut() {
            *v = 0.0;
        }
        for s in 0..SPK {
            if !active_spk[s] {
                continue;
            }
            let path = s * 2 + ear;
            let mut yr = [0.0f32; BINS];
            let mut yi = [0.0f32; BINS];
            for p in 0..parts {
                if ACTIVE[path * MAXPART + p] == 0 { continue; }
                let slot = ((head - p as i32) & (MAXPART as i32 - 1)) as usize;
                let xs = (s * MAXPART + slot) * BINS * 2;
                let hs = (path * MAXPART + p) * BINS * 2;
                for b in 0..BINS {
                    let xr = XBUF[xs + b * 2];
                    let xi = XBUF[xs + b * 2 + 1];
                    let hr = HBUF[hs + b * 2];
                    let hi = HBUF[hs + b * 2 + 1];
                    yr[b] += xr * hr - xi * hi;
                    yi[b] += xr * hi + xi * hr;
                }
            }
            for i in 0..FFTN {
                re[i] = 0.0;
                im[i] = 0.0;
            }
            for b in 0..BINS {
                re[b] = yr[b];
                im[b] = yi[b];
            }
            for b in 1..PART {
                re[FFTN - b] = yr[b];
                im[FFTN - b] = -yi[b];
            }
            fft256(&mut re, &mut im, true);
            for i in 0..PART {
                acc[i] += re[PART + i];
            }
        }
        let base = OUT_W;
        for i in 0..PART {
            let pre = PRESTASH[i];
            let v = acc[i] * pre + dither(exact);
            if ear == 0 { OUTQ_L[(base + i) % OUTQ] = v; } else { OUTQ_R[(base + i) % OUTQ] = v; }
        }
    }
    OUT_W += PART;
    OUT_COUNT += PART;
    BLOCK_CTR = head.wrapping_add(1);
}
