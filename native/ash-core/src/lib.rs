//! ASH synthesis WASM core (ABI 1) — see session.rs for the task model.
//!
//! Plain extern "C" surface over linear memory, following the
//! native/upmix71 precedent (no wasm-bindgen: the app has no build step).
//! JS glue allocates buffers with `alloc_bytes`, writes via typed-array
//! views, calls a task, reads results, frees. Views must be re-created
//! after any call that may grow memory (allocations inside tasks are
//! Rust-side Vecs; the exported memory only grows via alloc_bytes).

mod dsp;
mod fft;
mod parametric;
mod session;
mod spectrum;

use dsp::*;
use dsp::resample_poly as dsp_resample_poly;
use dsp::sos_filter_inplace as dsp_sos_filter_inplace;
use dsp::sos_filtfilt_inplace as dsp_sos_filtfilt_inplace;
use fft::*;
use fft::rfft_forward as fft_rfft_forward;
use fft::irfft_half as fft_irfft_half;
use session::*;

static mut SESS: Option<Session> = None;

fn sess() -> &'static mut Session {
    unsafe {
        match SESS.as_mut() {
            Some(s) => s,
            None => {
                SESS = Some(Session::new());
                SESS.as_mut().unwrap()
            }
        }
    }
}

unsafe fn sl_f32(ptr: usize, len: usize) -> &'static mut [f32] {
    if len == 0 || ptr == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut f32, len)
    }
}
unsafe fn sl_f32_c(ptr: usize, len: usize) -> &'static [f32] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f32, len)
    }
}
unsafe fn sl_f64(ptr: usize, len: usize) -> &'static mut [f64] {
    if len == 0 || ptr == 0 {
        &mut []
    } else {
        std::slice::from_raw_parts_mut(ptr as *mut f64, len)
    }
}
unsafe fn sl_f64_c(ptr: usize, len: usize) -> &'static [f64] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const f64, len)
    }
}
unsafe fn sl_i32_c(ptr: usize, len: usize) -> &'static [i32] {
    if len == 0 || ptr == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr as *const i32, len)
    }
}
fn n32(v: i32) -> usize {
    v.max(0) as usize
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    2
}

#[no_mangle]
pub extern "C" fn init() {
    unsafe {
        SESS = Some(Session::new());
    }
}

/// Zeroed byte allocation (8-byte aligned). Pair with `free_bytes`.
#[no_mangle]
pub extern "C" fn alloc_bytes(n: i32) -> usize {
    let words = ((n.max(0) as usize) + 7) / 8;
    let mut v = vec![0u64; words.max(1)];
    let ptr = v.as_mut_ptr() as usize;
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn free_bytes(ptr: usize, n: i32) {
    if ptr == 0 {
        return;
    }
    let words = ((n.max(0) as usize) + 7) / 8;
    let words = words.max(1);
    let v: Vec<u64> = unsafe { Vec::from_raw_parts(ptr as *mut u64, words, words) };
    drop(v);
}

// ---------------- session tasks ----------------

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sofa_init(
    fs: i32,
    n_meas: i32,
    n_recv: i32,
    ir_len: i32,
    ir_ptr: usize,
    ir_elems: i32,
    pos_ptr: usize,
    pos_elems: i32,
    populate: i32,
    lp_ptr: usize,
    lp_nsec: i32,
    fix_kind: i32,
    fix_a: f64,
    fix_b: f64,
) {
    let ir = unsafe { sl_f32_c(ir_ptr, n32(ir_elems)) }.to_vec();
    let pos = unsafe { sl_f32_c(pos_ptr, n32(pos_elems)) }.to_vec();
    let lp = unsafe { sl_f64_c(lp_ptr, n32(lp_nsec) * 5) }.to_vec();
    sess().sofa_init(
        fs,
        n32(n_meas),
        n32(n_recv),
        n32(ir_len),
        &ir,
        &pos,
        n32(populate),
        &lp,
        fix_kind,
        fix_a,
        fix_b,
    );
}

#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn sofa_init_positions(
    fs: i32,
    n_meas: i32,
    n_recv: i32,
    ir_len: i32,
    pos_ptr: usize,
    pos_elems: i32,
    populate: i32,
    lp_ptr: usize,
    lp_nsec: i32,
    fix_kind: i32,
    fix_a: f64,
    fix_b: f64,
) {
    let pos = unsafe { sl_f32_c(pos_ptr, n32(pos_elems)) }.to_vec();
    let lp = unsafe { sl_f64_c(lp_ptr, n32(lp_nsec) * 5) }.to_vec();
    sess().sofa_init_positions(
        fs,
        n32(n_meas),
        n32(n_recv),
        n32(ir_len),
        &pos,
        n32(populate),
        &lp,
        fix_kind,
        fix_a,
        fix_b,
    );
}

#[no_mangle]
pub extern "C" fn sofa_set_ir_subset(ir_ptr: usize, ir_elems: i32, remap_ptr: usize, remap_len: i32) {
    let ir = unsafe { sl_f32_c(ir_ptr, n32(ir_elems)) }.to_vec();
    let remap = unsafe { sl_i32_c(remap_ptr, n32(remap_len)) }.to_vec();
    sess().set_ir_subset(&ir, &remap);
}

#[no_mangle]
pub extern "C" fn sofa_nearest_rows(ei_ptr: usize, ei_n: i32, out_ptr: usize) {
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    let out = unsafe {
        std::slice::from_raw_parts_mut(out_ptr as *mut i32, eis.len() * AZIMS)
    };
    sess().nearest_rows(&eis, out);
}

#[no_mangle]
pub extern "C" fn set_resample_taps(ptr: usize, len: i32, up: i32, down: i32, half_len: i32) {
    let taps = unsafe { sl_f32_c(ptr, n32(len)) }.to_vec();
    sess().set_resample_taps(&taps, up as i64, down as i64, half_len as i64);
}

#[no_mangle]
pub extern "C" fn build_rows(ei_ptr: usize, ei_n: i32, nearest_ptr: usize) {
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    let nearest = unsafe { sl_f32_c(nearest_ptr, 0) };
    let _ = nearest;
    // nearest buffer is i32-typed JS view over the same bytes.
    let out = unsafe {
        std::slice::from_raw_parts_mut(nearest_ptr as *mut i32, eis.len() * AZIMS)
    };
    sess().build_rows(&eis, out);
}

#[no_mangle]
pub extern "C" fn collect_rows(ei_ptr: usize, ei_n: i32, out_ptr: usize) {
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, eis.len() * AZIMS * 2 * HRIR) };
    sess().collect_rows(&eis, out);
}

#[no_mangle]
pub extern "C" fn scale_rows(factor: f32) {
    sess().scale_rows(factor);
}

#[no_mangle]
pub extern "C" fn force_symmetry(mirror_left: i32) {
    sess().force_symmetry(mirror_left != 0);
}

#[no_mangle]
pub extern "C" fn df_eq_rows(ei_ptr: usize, ei_n: i32, out_ptr: usize) {
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, eis.len() * DF_HALF) };
    sess().df_eq_rows(&eis, out);
}

#[no_mangle]
pub extern "C" fn apply_fir256(fir_ptr: usize, fir_len: i32, ei_ptr: usize, ei_n: i32) {
    let fir = unsafe { sl_f32_c(fir_ptr, n32(fir_len)) }.to_vec();
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    sess().apply_fir256(&fir, &eis);
}

#[no_mangle]
pub extern "C" fn apply_lf_suppression(sos_ptr: usize, nsec: i32, zero_phase: i32, ei_ptr: usize, ei_n: i32) {
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) }.to_vec();
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    sess().apply_lf_suppression(&sos, zero_phase != 0, &eis);
}

#[no_mangle]
pub extern "C" fn set_room(sector_ptr: usize, n_sec: i32, custom_ptr: usize, fl_az: f32, fr_az: f32, nfft: i32) {
    let n = n32(nfft);
    let sector = unsafe { sl_f32_c(sector_ptr, n32(n_sec) * 2 * n) }.to_vec();
    let custom = unsafe { sl_f32_c(custom_ptr, 4 * n) }.to_vec();
    sess().set_room(&sector, n32(n_sec), &custom, fl_az, fr_az, n);
}

#[no_mangle]
pub extern "C" fn set_lf(sub_ptr: usize, sub_elems: i32, hp_ptr: usize, hp_nsec: i32, fb: i32, inv_avg_b: f64, active: i32) {
    let sub = unsafe { sl_f32_c(sub_ptr, n32(sub_elems)) }.to_vec();
    let hp = unsafe { sl_f64_c(hp_ptr, n32(hp_nsec) * 5) }.to_vec();
    sess().set_lf(&sub, &hp, fb != 0, inv_avg_b, active != 0);
}

#[no_mangle]
pub extern "C" fn set_eq(eq_ptr: usize, eq_len: i32, crop: i32, legacy_ptr: usize, legacy_elems: i32) {
    let eq = unsafe { sl_f32_c(eq_ptr, n32(eq_len)) }.to_vec();
    let legacy = unsafe { sl_f64_c(legacy_ptr, n32(legacy_elems)) }.to_vec();
    sess().set_eq(&eq, n32(crop), &legacy);
}

#[no_mangle]
pub extern "C" fn set_smooth(ptr: usize, n: i32) {
    let data = unsafe { sl_f32_c(ptr, n32(n)) }.to_vec();
    sess().set_smooth(&data);
}

#[no_mangle]
pub extern "C" fn gaussian_chunk(kernel_ptr: usize, kernel_len: i32, start: i32, end: i32, out_ptr: usize) {
    let kernel = unsafe { sl_f32_c(kernel_ptr, n32(kernel_len)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, (n32(end)).saturating_sub(n32(start))) };
    sess().gaussian_chunk(&kernel, n32(start), n32(end), out);
}

#[no_mangle]
pub extern "C" fn set_ctf_ref(ptr: usize, len: i32, nch: i32, nsamp: i32) {
    let data = unsafe { sl_f32_c(ptr, n32(len)) }.to_vec();
    sess().set_ctf_ref(&data, n32(nch), n32(nsamp));
}

#[no_mangle]
pub extern "C" fn ctf_db_sum_dirs(dir_ptr: usize, n: i32, out_ptr: usize) {
    let dirs = unsafe { sl_i32_c(dir_ptr, n32(n)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, DF_HALF) };
    sess().ctf_db_sum_dirs(&dirs, out);
}

#[no_mangle]
pub extern "C" fn set_grid(ptr: usize, len: i32) {
    let data = unsafe { sl_f32_c(ptr, n32(len)) }.to_vec();
    sess().set_grid(&data);
}

#[no_mangle]
pub extern "C" fn df_calib_range(ei: i32, az0: i32, az1: i32, out_ptr: usize) {
    let out = unsafe { sl_f32(out_ptr, DF_HALF) };
    sess().df_calib_range(n32(ei), n32(az0), n32(az1), out);
}

#[no_mangle]
pub extern "C" fn df_calib(ei_ptr: usize, ei_n: i32, out_ptr: usize) {
    let eis = unsafe { sl_i32_c(ei_ptr, n32(ei_n)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, eis.len() * DF_HALF) };
    sess().df_calib(&eis, out);
}

#[no_mangle]
pub extern "C" fn post_peak_items(data_ptr: usize, n_items: i32) -> f32 {
    let n = n32(n_items);
    let data = unsafe { sl_f32_c(data_ptr, n * (1 + 2 * HRIR)) }.to_vec();
    sess().post_peak_items(&data, n)
}

#[no_mangle]
pub extern "C" fn compute_pairs(meta_ptr: usize, n_items: i32, export_scale: f64, out_ptr: usize, crop: i32) {
    let n = n32(n_items);
    let meta = unsafe { sl_f32_c(meta_ptr, n * 4) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, n * 2 * n32(crop)) };
    sess().compute_pairs(&meta, n, export_scale, out);
}

// ---------------- stateless kernels ----------------

#[no_mangle]
pub extern "C" fn fft_forward(re_ptr: usize, im_ptr: usize, n: i32, inverse: i32) {
    let nn = n32(n);
    let re = unsafe { sl_f32(re_ptr, nn) };
    let im = unsafe { sl_f32(im_ptr, nn) };
    sess().fft_cache.fft(re, im, inverse != 0);
}

/// Packed real FFT (test/glue convenience): real x (len <= n) -> half
/// spectrum (len n/2+1).
#[no_mangle]
pub extern "C" fn rfft_forward(x_ptr: usize, n: i32, out_re_ptr: usize, out_im_ptr: usize) {
    let nn = n32(n);
    let x = unsafe { sl_f32_c(x_ptr, nn) }.to_vec();
    let m = (nn / 2).max(1);
    let mut z_re = vec![0f32; m];
    let mut z_im = vec![0f32; m];
    let ore = unsafe { sl_f32(out_re_ptr, m + 1) };
    let oim = unsafe { sl_f32(out_im_ptr, m + 1) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    fft_rfft_forward(&mut cache, &x, nn, &mut z_re, &mut z_im, ore, oim);
    sess().fft_cache = cache;
}

#[no_mangle]
pub extern "C" fn irfft_half(half_re_ptr: usize, half_im_ptr: usize, n: i32, out_ptr: usize) {
    let nn = n32(n);
    let m = (nn / 2).max(1);
    let hre = unsafe { sl_f32_c(half_re_ptr, m + 1) }.to_vec();
    let him = unsafe { sl_f32_c(half_im_ptr, m + 1) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut z_re = vec![0f32; m];
    let mut z_im = vec![0f32; m];
    let mut cache = std::mem::take(&mut sess().fft_cache);
    fft_irfft_half(&mut cache, &hre, &him, nn, &mut z_re, &mut z_im, out);
    sess().fft_cache = cache;
}

#[no_mangle]
pub extern "C" fn sos_filter_inplace(ptr: usize, n: i32, sos_ptr: usize, nsec: i32) {
    let buf = unsafe { sl_f32(ptr, n32(n)) };
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) };
    dsp_sos_filter_inplace(buf, sos, None);
}

#[no_mangle]
pub extern "C" fn sos_filtfilt_inplace(ptr: usize, n: i32, sos_ptr: usize, nsec: i32) {
    let buf = unsafe { sl_f32(ptr, n32(n)) };
    let sos = unsafe { sl_f64_c(sos_ptr, n32(nsec) * 5) }.to_vec();
    let mut scratch: Vec<f32> = Vec::new();
    dsp_sos_filtfilt_inplace(buf, &sos, &mut scratch);
}

#[no_mangle]
pub extern "C" fn gaussian_smooth_full(data_ptr: usize, n: i32, kernel_ptr: usize, kernel_len: i32, out_ptr: usize) {
    let nn = n32(n);
    let data = unsafe { sl_f32_c(data_ptr, nn) }.to_vec();
    let kernel = unsafe { sl_f32_c(kernel_ptr, n32(kernel_len)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, nn) };
    if nn <= 1 {
        out.copy_from_slice(&data);
        return;
    }
    let radius = (kernel.len() - 1) / 2;
    if nn >= 4096 && kernel.len() > 63 {
        let mut cache = std::mem::take(&mut sess().fft_cache);
        gaussian_fft(&mut cache, &data, &kernel, radius, out);
        sess().fft_cache = cache;
    } else {
        let mut ext: Vec<f32> = Vec::new();
        gaussian_range(&data, &kernel, radius, 0, nn, out, &mut ext);
    }
}

#[no_mangle]
pub extern "C" fn resample_poly(
    in_ptr: usize,
    n_in: i32,
    taps_ptr: usize,
    taps_len: i32,
    up: i32,
    down: i32,
    half_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let x = unsafe { sl_f32_c(in_ptr, n32(n_in)) }.to_vec();
    let taps = unsafe { sl_f32_c(taps_ptr, n32(taps_len)) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, n32(out_cap)) };
    dsp_resample_poly(&x, &taps, up as i64, down as i64, half_len as i64, out) as i32
}

/// 4-channel windowed spectra mapped to the log frequency grid
/// (js/03 `computeBrirSpectraData` FFT half; telemetry stays in JS).
/// out layout per channel: [re(grid), im(grid), magSq(grid)] f32.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn analyze_spectra(
    c0: usize,
    c1: usize,
    c2: usize,
    c3: usize,
    ch_len: i32,
    nfft: i32,
    fs: f64,
    grid_ptr: usize,
    grid_n: i32,
    out_ptr: usize,
) {
    let nn = n32(nfft);
    let cl = n32(ch_len);
    let gn = n32(grid_n);
    let grid = unsafe { sl_f64_c(grid_ptr, gn) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, 4 * 3 * gn) };
    let chs = [c0, c1, c2, c3];
    let mut cache = FftCache::default();
    let hm = (nn / 2).max(1);
    let mut z_re = vec![0f32; hm];
    let mut z_im = vec![0f32; hm];
    let mut re = vec![0f32; hm + 1];
    let mut im = vec![0f32; hm + 1];
    let half_bins = (nn >> 1) as i64;
    let bin_hz = fs / nn as f64;
    let mut pref = vec![0.0f64; (half_bins as usize) + 1];
    for (ci, &cptr) in chs.iter().enumerate() {
        let ch = unsafe { sl_f32_c(cptr, cl) };
        let m = cl.min(nn);
        fft_rfft_forward(&mut cache, &ch[..m], nn, &mut z_re, &mut z_im, &mut re, &mut im);
        // prefix sums of per-bin mag^2 over bins 1..=half_bins (pref[b] =
        // sum_{1..=b}); JS band sum is inclusive lo..hi.
        pref[0] = 0.0;
        for b in 1..=(half_bins as usize) {
            pref[b] = pref[b - 1] + (re[b] as f64) * (re[b] as f64) + (im[b] as f64) * (im[b] as f64);
        }
        let obase = ci * 3 * gn;
        for i in 0..gn {
            let fc = grid[i];
            let f_lo = if i == 0 { fc * 0.98 } else { (grid[i - 1] * fc).sqrt() };
            let f_hi = if i + 1 == gn { fc * 1.02 } else { (fc * grid[i + 1]).sqrt() };
            let exact_bin = fc / bin_hz;
            let b0 = exact_bin.floor().clamp(0.0, half_bins as f64) as usize;
            let b1 = ((exact_bin.floor() as i64 + 1).min(half_bins)).max(0) as usize;
            let frac = exact_bin - exact_bin.floor();
            let c_re = re[b0] as f64 * (1.0 - frac) + re[b1] as f64 * frac;
            let c_im = im[b0] as f64 * (1.0 - frac) + im[b1] as f64 * frac;
            out[obase + i] = c_re as f32;
            out[obase + gn + i] = c_im as f32;
            let lo_bin = ((f_lo / bin_hz).floor() as i64).max(1);
            let hi_bin = ((f_hi / bin_hz).ceil() as i64).min(half_bins);
            let mag_sq = if hi_bin <= lo_bin {
                c_re * c_re + c_im * c_im
            } else {
                let lo = lo_bin as usize;
                let hi = hi_bin as usize;
                let sum = pref[hi] - pref[lo - 1];
                let count = (hi - lo + 1) as f64;
                if count > 0.0 { sum / count } else { c_re * c_re + c_im * c_im }
            };
            out[obase + 2 * gn + i] = mag_sq as f32;
        }
    }
}

/// ITU-R BS.1770 integrated loudness (js/14 semantics: f64 DF2T state,
/// f32-rounded inter-stage samples, f64 prefix energies, abs+relative
/// gating). `coeffs` = [s1(b0,b1,b2,a1,a2), s2(...)]. Streaming: only
/// hop/block boundary prefix sums are retained.
/// js/16 smooth_gaussian_octave (whole): f64 magnitudes -> f32 output.
#[no_mangle]
pub extern "C" fn smooth_gaussian_octave(data_ptr: usize, n: i32, fraction: f64, out_ptr: usize) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    spectrum::smooth_gaussian_octave(&mut cache, &data, fraction, out);
    sess().fft_cache = cache;
}

/// js/16 level_spectrum_ends.
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn level_spectrum_ends(
    data_ptr: usize,
    n: i32,
    low_hz: f64,
    high_hz: f64,
    nfft: f64,
    fs: f64,
    smooth_win: f64,
    out_ptr: usize,
) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, nn) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    spectrum::level_spectrum_ends(&mut cache, &data, low_hz, high_hz, nfft, fs, smooth_win, out);
    sess().fft_cache = cache;
}

/// js/16 build_min_phase_filter. `simple` != 0 selects the simple fade.
#[no_mangle]
pub extern "C" fn build_min_phase_filter(
    data_ptr: usize,
    n: i32,
    nfft: i32,
    truncate_len: i32,
    simple: i32,
    out_ptr: usize,
    out_len: i32,
) {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, n32(out_len)) };
    let mut cache = std::mem::take(&mut sess().fft64_cache);
    spectrum::build_min_phase_filter(&mut cache, &data, n32(nfft), n32(truncate_len), simple != 0, out);
    sess().fft64_cache = cache;
}

/// Packed real-FFT magnitude (js/16 rfftMagnitudeAsh): f32 in, f32 half.
#[no_mangle]
pub extern "C" fn rfft_magnitude(x_ptr: usize, len: i32, nfft: i32, out_ptr: usize) {
    let nn = n32(nfft);
    let x = unsafe { sl_f32_c(x_ptr, n32(len)) }.to_vec();
    let m = (nn / 2).max(1);
    let out = unsafe { sl_f32(out_ptr, m + 1) };
    let mut z_re = vec![0f32; m];
    let mut z_im = vec![0f32; m];
    let mut h_re = vec![0f32; m + 1];
    let mut h_im = vec![0f32; m + 1];
    let mut cache = std::mem::take(&mut sess().fft_cache);
    fft_rfft_forward(&mut cache, &x, nn, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
    sess().fft_cache = cache;
    for b in 0..=m.min(out.len().saturating_sub(1)) {
        out[b] = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
    }
}

/// js/16 buildParametricEqAsh: returns final LM cost, writes 8192-tap
/// impulse to out.
#[no_mangle]
pub extern "C" fn build_parametric_eq(
    data_ptr: usize,
    n: i32,
    low_hz: f64,
    high_hz: f64,
    out_ptr: usize,
    out_len: i32,
) -> f64 {
    let nn = n32(n);
    let data = unsafe { sl_f64_c(data_ptr, nn) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, n32(out_len)) };
    parametric::build_parametric_eq(&data, low_hz, high_hz, out)
}

/// js/16 normalize_brir_band measurement: packed channels -> [sumDb, count].
#[no_mangle]
#[allow(clippy::too_many_arguments)]
pub extern "C" fn normalize_band_db_sum(
    packed_ptr: usize,
    n_channels: i32,
    channel_len: i32,
    segment_len: i32,
    nfft: i32,
    fs: f64,
    f0: f64,
    f1: f64,
    out_ptr: usize,
) {
    let nc = n32(n_channels);
    let cl = n32(channel_len);
    let packed = unsafe { sl_f32_c(packed_ptr, nc * cl) }.to_vec();
    let out = unsafe { sl_f64(out_ptr, 2) };
    let mut cache = std::mem::take(&mut sess().fft_cache);
    let (sum_db, count) = spectrum::normalize_band_db_sum(
        &mut cache,
        &packed,
        nc,
        cl,
        n32(segment_len),
        n32(nfft),
        fs,
        f0,
        f1,
    );
    sess().fft_cache = cache;
    if out.len() >= 2 {
        out[0] = sum_db;
        out[1] = count as f64;
    }
}

/// js/16 subBrirAlignAsh (LP SOS supplied by the glue).
#[no_mangle]
pub extern "C" fn align_sub_brir(
    sub_ptr: usize,
    brir_ptr: usize,
    lp_ptr: usize,
    lp_nsec: i32,
    f_crossover: f64,
    nfft: i32,
    out_ptr: usize,
) {
    let nn = n32(nfft);
    let sub = unsafe { sl_f32_c(sub_ptr, 2 * nn) }.to_vec();
    let brir = unsafe { sl_f32_c(brir_ptr, nn) }.to_vec();
    let lp = unsafe { sl_f64_c(lp_ptr, n32(lp_nsec) * 5) }.to_vec();
    let out = unsafe { sl_f32(out_ptr, 2 * nn) };
    sess().align_sub_brir(&sub, &brir, &lp, f_crossover, nn, out);
}

/// js/04 applyOctaveSmoothing (main-thread instance; f64 in/out).
#[no_mangle]
pub extern "C" fn octave_smoothing(
    in_ptr: usize,
    len: i32,
    step_oct: f64,
    octaves: f64,
    power: i32,
    out_ptr: usize,
) {
    let nn = n32(len);
    let input = unsafe { sl_f64_c(in_ptr, nn) };
    let out = unsafe { sl_f64(out_ptr, nn) };
    spectrum::octave_smoothing(input, step_oct, octaves, power != 0, out);
}

#[no_mangle]
pub extern "C" fn lufs(c0: usize, c1: usize, len: i32, fs: i32, coeff_ptr: usize) -> f64 {
    let n = n32(len);
    if n == 0 {
        return f64::NEG_INFINITY;
    }
    let ch0 = unsafe { sl_f32_c(c0, n) };
    let ch1 = unsafe { sl_f32_c(c1, n) };
    let cf = unsafe { sl_f64_c(coeff_ptr, 10) };
    let block = (((0.400 * fs as f64)).round() as usize).max(1);
    let hop = (((0.100 * fs as f64)).round() as usize).max(1);
    // boundary positions needing prefix sums
    let mut positions: Vec<usize> = Vec::new();
    if n >= block {
        let mut s = 0usize;
        while s + block <= n {
            positions.push(s);
            positions.push(s + block);
            s += hop;
        }
    }
    positions.push(n);
    positions.sort_unstable();
    positions.dedup();
    // streaming pass
    let biquad = |x: f32, st: &mut (f64, f64), c: &[f64]| -> f32 {
        let y = c[0] * x as f64 + st.0;
        st.0 = c[1] * x as f64 - c[3] * y + st.1;
        st.1 = c[2] * x as f64 - c[4] * y;
        y as f32
    };
    let (s1, s2) = (&cf[0..5], &cf[5..10]);
    let (mut l1, mut l2, mut r1, mut r2) = ((0.0, 0.0), (0.0, 0.0), (0.0, 0.0), (0.0, 0.0));
    let (mut cum_l, mut cum_r) = (0.0f64, 0.0f64);
    let mut bp_idx = 0usize;
    let mut bounds: Vec<(f64, f64)> = Vec::with_capacity(positions.len());
    if positions.first() == Some(&0) {
        bounds.push((0.0, 0.0));
        bp_idx = 1;
    }
    for i in 0..n {
        let yl = biquad(biquad(ch0[i], &mut l1, s1) as f64 as f32, &mut l2, s2);
        let yr = biquad(biquad(ch1[i], &mut r1, s1) as f64 as f32, &mut r2, s2);
        cum_l += yl as f64 * yl as f64;
        cum_r += yr as f64 * yr as f64;
        if bp_idx < positions.len() && i + 1 == positions[bp_idx] {
            bounds.push((cum_l, cum_r));
            bp_idx += 1;
        }
    }
    let total = |pos: usize| -> (f64, f64) {
        if pos == 0 {
            return (0.0, 0.0);
        }
        match positions.binary_search(&pos) {
            Ok(idx) => bounds[idx],
            Err(_) => (cum_l, cum_r),
        }
    };
    if n < block {
        let zl = cum_l / n as f64;
        let zr = cum_r / n as f64;
        return -0.691 + 10.0 * (zl + zr).max(1e-20).log10();
    }
    let mut abs_blocks: Vec<(f64, f64, f64)> = Vec::new();
    let (mut sum_zl, mut sum_zr) = (0.0f64, 0.0f64);
    let mut s = 0usize;
    while s + block <= n {
        let (el, er) = total(s + block);
        let (sl_, sr_) = total(s);
        let zl = (el - sl_) / block as f64;
        let zr = (er - sr_) / block as f64;
        let l = -0.691 + 10.0 * (zl + zr).max(1e-20).log10();
        if l > -70.0 {
            abs_blocks.push((zl, zr, l));
            sum_zl += zl;
            sum_zr += zr;
        }
        s += hop;
    }
    if abs_blocks.is_empty() {
        return f64::NEG_INFINITY;
    }
    let mean_zl = sum_zl / abs_blocks.len() as f64;
    let mean_zr = sum_zr / abs_blocks.len() as f64;
    let rel_gate = -0.691 + 10.0 * (mean_zl + mean_zr).max(1e-20).log10() - 10.0;
    let (mut srl, mut srr, mut cnt) = (0.0f64, 0.0f64, 0usize);
    for &(zl, zr, l) in &abs_blocks {
        if l > rel_gate {
            srl += zl;
            srr += zr;
            cnt += 1;
        }
    }
    if cnt == 0 {
        return f64::NEG_INFINITY;
    }
    let mzl = srl / cnt as f64;
    let mzr = srr / cnt as f64;
    -0.691 + 10.0 * (mzl + mzr).max(1e-20).log10()
}
