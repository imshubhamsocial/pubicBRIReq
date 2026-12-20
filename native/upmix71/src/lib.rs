//! Experimental virtual-7.1 upmix + binaural fold core (WASM, no_std, ABI 2).
//!
//! Chain per 128-frame quantum: stereo -> matrix (8 speakers, LFE row fed by
//! a 120 Hz lowpassed mono) -> per-speaker dezippered gains + ring-buffer
//! delays -> uniformly partitioned overlap-save convolution (partition 128,
//! FFT 256, Gardner first-half-valid output, zero added latency) -> ear sum
//! -> dezippered preamp. Supports room BRIRs up to 65536 taps/path.
//!
//! Fixed static layout (memory never grows, JS views stay valid):
//!   IRBUF   16 * 65536 f32  upload buffer, path stride 65536 (time domain)
//!   HBUF    16 * 512 * 129 * 2 f32  per-path partition spectra [path][part][bin][re,im]
//!   XBUF    8 * 512 * 129 * 2 f32   per-speaker input spectrum ring [spk][slot][bin][re,im]
//!   PARAMS  64 f32          see PARAM_* offsets below
//!   RINGBUF 8 * 1024 f32    per-speaker signal history (delay reads)
//!   STAGING 4 * 1024 f32    inL | inR | outL | outR (processor copies)
//!   REV     256 u32, TW 256 f32 (128 complex roots) uploaded by the processor JS

#![no_std]

#[panic_handler]
fn panic(_info: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

const SPK: usize = 8;
const PATHS: usize = 16;
const PART: usize = 128;
const FFTN: usize = 256;
const BINS: usize = 129;
const MAXTAPS: usize = 65536;
const MAXPART: usize = MAXTAPS / PART;
const RING: i32 = 1024;
const MAXF: usize = 1024;
const PARAM_WORDS: usize = 64;

const PARAM_COEF: usize = 0; // 16: [spk][2] (L, R)
const PARAM_GAIN: usize = 16; // 8: linear target gains (mute = 0)
const PARAM_DELAY: usize = 24; // 8: delay samples (rounded + clamped in core)
const PARAM_PREAMP: usize = 32; // 1: linear target
const PARAM_LFE: usize = 33; // 5: RBJ LP b0 b1 b2 a1 a2 (normalized)
const PARAM_TAPS: usize = 38; // 1: active IR tap count (1..=MAXTAPS)

static mut IRBUF: [f32; PATHS * MAXTAPS] = [0.0; PATHS * MAXTAPS];
static mut HBUF: [f32; PATHS * MAXPART * BINS * 2] = [0.0; PATHS * MAXPART * BINS * 2];
static mut XBUF: [f32; SPK * MAXPART * BINS * 2] = [0.0; SPK * MAXPART * BINS * 2];
static mut PARAMS: [f32; PARAM_WORDS] = [0.0; PARAM_WORDS];
static mut RINGBUF: [f32; SPK * RING as usize] = [0.0; SPK * RING as usize];
static mut STAGING: [f32; 4 * MAXF] = [0.0; 4 * MAXF];
static mut REV: [u32; FFTN] = [0; FFTN];
static mut TW: [f32; FFTN] = [0.0; FFTN]; // 128 complex roots, re/im interleaved
static mut CUR_GAIN: [f32; SPK] = [0.0; SPK];
static mut CUR_PREAMP: f32 = 0.0;
static mut DEZIP: f32 = 0.0;
static mut WPOS: i32 = 0;
static mut BLOCK_CTR: i32 = 0;
static mut LPX1: f32 = 0.0;
static mut LPX2: f32 = 0.0;
static mut LPY1: f32 = 0.0;
static mut LPY2: f32 = 0.0;
static mut LCG: u32 = 0x1234_5678;

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    2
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
        // exp(x) for tiny |x| via Taylor (no_std has no f32::exp); |x| <= 0.0125 for sr >= 8000.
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
        for v in CUR_GAIN.iter_mut() {
            *v = 0.0;
        }
        CUR_PREAMP = 0.0;
        WPOS = 0;
        BLOCK_CTR = 0;
        LPX1 = 0.0;
        LPX2 = 0.0;
        LPY1 = 0.0;
        LPY2 = 0.0;
        LCG = 0x1234_5678;
    }
}

#[inline(always)]
fn dither() -> f32 {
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

// Iterative radix-2 DIT FFT over interleaved-by-planar arrays:
// re/im are separate [FFTN] buffers. forward uses TW (exp(-2piik/N)),
// inverse conjugates and scales by 1/N.
fn fft256(re: &mut [f32; FFTN], im: &mut [f32; FFTN], inverse: bool) {
    unsafe {
        // bit-reversal permutation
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
                    let twidx = k * step; // 0..128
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
            for v in im.iter_mut() {
                *v *= s;
            }
        }
    }
}

/// Build per-partition spectra from IRBUF (time domain, stride MAXTAPS)
/// using PARAM_TAPS, then reset streaming state. Caller uploads IRBUF and
/// PARAMS first (processor applies uploadIRs -> setParams -> loadIR).
#[no_mangle]
pub extern "C" fn load_ir() {
    unsafe {
        let taps = active_taps();
        let parts = active_parts();
        for v in HBUF.iter_mut() {
            *v = 0.0;
        }
        let mut re = [0.0f32; FFTN];
        let mut im = [0.0f32; FFTN];
        for path in 0..PATHS {
            for p in 0..parts {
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

/// Process one quantum. The worklet always calls with frames == 128;
/// shorter calls are buffered internally (zeros out) until a full
/// partition accumulates — partitioned convolution is block-based.
#[no_mangle]
pub extern "C" fn process(in_l: usize, in_r: usize, out_l: usize, out_r: usize, frames: i32) {
    let n = frames.clamp(0, MAXF as i32) as usize;
    if n == 0 {
        return;
    }
    unsafe {
        let inp_l = core::slice::from_raw_parts(in_l as *const f32, n);
        let inp_r = core::slice::from_raw_parts(in_r as *const f32, n);
        let outp_l = core::slice::from_raw_parts_mut(out_l as *mut f32, n);
        let outp_r = core::slice::from_raw_parts_mut(out_r as *mut f32, n);
        for v in outp_l.iter_mut() {
            *v = 0.0;
        }
        for v in outp_r.iter_mut() {
            *v = 0.0;
        }
        // Block-buffered: accumulate into staging-sized pending counters.
        // Simplest correct contract: require quantum-sized calls and treat
        // any trailing partial as zero-padded into the next block via the
        // pending ring below (PENDWpos in RINGBUF domain handled by caller
        // passing full quanta; partials here are processed sample-wise into
        // the ring and only emit when a partition completes).
        let mut done = 0usize;
        while done < n {
            let take = (PART - (WPOS % PART as i32) as usize).min(n - done);
            process_partial(&inp_l[done..done + take], &inp_r[done..done + take]);
            done += take;
            if (WPOS % PART as i32) == 0 && take > 0 {
                emit_block(&mut *outp_l, &mut *outp_r, done - take);
            }
        }
    }
}

// Feed `take` (<=128) samples into speaker rings; dezipper + LP run per sample.
// WPOS advances; caller emits a block whenever WPOS wraps to a multiple of PART.
unsafe fn process_partial(inp_l: &[f32], inp_r: &[f32]) {
    let dz = DEZIP;
    let (lb0, lb1, lb2, la1, la2) = (
        PARAMS[PARAM_LFE],
        PARAMS[PARAM_LFE + 1],
        PARAMS[PARAM_LFE + 2],
        PARAMS[PARAM_LFE + 3],
        PARAMS[PARAM_LFE + 4],
    );
    for i in 0..inp_l.len() {
        let l = inp_l[i];
        let r = inp_r[i];
        let m = 0.5 * (l + r);
        let lp = lb0 * m + lb1 * LPX1 + lb2 * LPX2 - la1 * LPY1 - la2 * LPY2;
        LPX2 = LPX1;
        LPX1 = m;
        LPY2 = LPY1;
        LPY1 = lp;
        CUR_PREAMP += dz * (PARAMS[PARAM_PREAMP] - CUR_PREAMP);
        // Stash per-sample preamp for the block emit (last 128 ring).
        STAGING[3 * MAXF + (WPOS & (PART as i32 - 1)) as usize] = CUR_PREAMP;
        for s in 0..SPK {
            CUR_GAIN[s] += dz * (PARAMS[PARAM_GAIN + s] - CUR_GAIN[s]);
            let sig = if s == 3 {
                // LFE row: lowpassed mono, not (L,R)
                lp * PARAMS[PARAM_COEF + s * 2] * CUR_GAIN[s]
            } else {
                (l * PARAMS[PARAM_COEF + s * 2] + r * PARAMS[PARAM_COEF + s * 2 + 1]) * CUR_GAIN[s]
            };
            RINGBUF[s * RING as usize + WPOS as usize] = sig;
        }
        WPOS += 1;
        if WPOS >= RING {
            WPOS -= RING;
        }
    }
}

// One full 128-sample block is in the rings (ending at WPOS): FFT the
// delayed frames per speaker into XBUF, spectral-MAC + IFFT per path,
// accumulation into out buffers at offset `off`.
unsafe fn emit_block(outp_l: &mut [f32], outp_r: &mut [f32], off: usize) {
    let parts = active_parts();
    let head = BLOCK_CTR; // newest spectrum lands at head & 511 after increment
    let mut re = [0.0f32; FFTN];
    let mut im = [0.0f32; FFTN];
    // Forward FFTs per speaker (shared across its two ear paths).
    let mut active_spk = [false; SPK];
    for s in 0..SPK {
        let g = CUR_GAIN[s];
        let gt = PARAMS[PARAM_GAIN + s];
        active_spk[s] = !(g == 0.0 && gt == 0.0);
        // Always FFT + store (even muted): ring slots must stay fresh so a
        // later unmute never reads pre-mute spectra as partition history.
        let dv = PARAMS[PARAM_DELAY + s];
        let delay = if dv <= 0.0 { 0 } else { (dv + 0.5) as i32 };
        let base = s * RING as usize;
        for i in 0..FFTN {
            // frame = [prev block (128), current block (128)] of delayed sig
            let t = WPOS - FFTN as i32 + i as i32 - delay;
            re[i] = RINGBUF[base + (t & (RING - 1)) as usize];
            im[i] = 0.0;
        }
        fft256(&mut re, &mut im, false);
        let dst = (s * MAXPART + (head & (MAXPART as i32 - 1)) as usize) * BINS * 2;
        for b in 0..BINS {
            XBUF[dst + b * 2] = re[b];
            XBUF[dst + b * 2 + 1] = im[b];
        }
    }
    // Spectral MAC + IFFT per path, valid first half = block output.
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
            // Conjugate symmetry for the real IFFT: bins 129..255 mirror 127..1.
            for b in 1..128 {
                re[FFTN - b] = yr[b];
                im[FFTN - b] = -yi[b];
            }
            fft256(&mut re, &mut im, true);
            // Overlap-save with frame [prev, curr] x [segment, zeros]: the
            // SECOND half is the linear-conv-valid output (current block).
            for i in 0..PART {
                acc[i] += re[PART + i];
            }
        }
        let out: &mut [f32] = if ear == 0 { &mut *outp_l } else { &mut *outp_r };
        for i in 0..PART {
            let pre = STAGING[3 * MAXF + i];
            out[off + i] = acc[i] * pre + dither();
        }
    }
    BLOCK_CTR = head.wrapping_add(1);
}
