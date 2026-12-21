//! Spectrum shaping kernels ported from js/16 (smooth_gaussian_octave,
//! level_spectrum_ends, build_min_phase_filter, normalize_brir_band) and
//! the analyzer fractional-octave smoothing from js/04.
//!
//! Storage is f32 at the ABI boundary with f64 internal math for the
//! shaping/resampling stages (matching the JS Float64 kernels closely);
//! the Gaussian middle reuses the FFT-convolution path from session.rs.

use crate::dsp::*;
use crate::fft::*;
use crate::session::gaussian_fft;

pub fn hann_window_value(m: f64, k: f64) -> f64 {
    if m <= 1.0 {
        return 1.0;
    }
    0.5 - 0.5 * (2.0 * std::f64::consts::PI * k / (m - 1.0)).cos()
}

/// js/16 `interpLinearExtrap` verbatim (including its forward/backward
/// pointer walk).
pub fn interp_linear_extrap(xs: &[f64], ys: &[f64], x_out: &[f64], out: &mut [f64]) {
    let n = xs.len();
    if n == 0 {
        for v in out.iter_mut() {
            *v = 0.0;
        }
        return;
    }
    let mut j = 0usize;
    for (i, &x) in x_out.iter().enumerate() {
        if n == 1 {
            out[i] = ys[0];
            continue;
        }
        if x <= xs[0] {
            let dx = xs[1] - xs[0];
            out[i] = if dx > 0.0 {
                ys[0] + ((x - xs[0]) / dx) * (ys[1] - ys[0])
            } else {
                ys[0]
            };
            continue;
        }
        if x >= xs[n - 1] {
            let dx = xs[n - 1] - xs[n - 2];
            out[i] = if dx > 0.0 {
                ys[n - 1] + ((x - xs[n - 1]) / dx) * (ys[n - 1] - ys[n - 2])
            } else {
                ys[n - 1]
            };
            continue;
        }
        while j < n - 2 && xs[j + 1] < x {
            j += 1;
        }
        while j > 0 && xs[j] > x {
            j -= 1;
        }
        let dx = xs[j + 1] - xs[j];
        let t = if dx > 0.0 { (x - xs[j]) / dx } else { 0.0 };
        out[i] = ys[j] + t * (ys[j + 1] - ys[j]);
    }
}

/// js/16 `smoothGaussianOctavePrepareAsh`.
pub fn smooth_octave_prepare(
    half_mag: &[f64],
    fraction: f64,
) -> (Vec<f64>, Vec<f64>, Vec<f64>, f64) {
    let num_bins = half_mag.len();
    let mut db = vec![0.0f64; num_bins];
    for i in 0..num_bins {
        db[i] = 20.0 * half_mag[i].max(1e-12).log10();
    }
    let xs: Vec<f64> = (0..num_bins).map(|i| i as f64).collect();
    let top_log = (num_bins.max(1) - 1) as f64;
    let top_log = if top_log < 1.0 { 1.0f64.ln() } else { top_log.ln() };
    let denom = (num_bins - 1).max(1) as f64;
    let mut log_indices = vec![0.0f64; num_bins];
    for j in 0..num_bins {
        log_indices[j] = (top_log * j as f64 / denom).exp();
    }
    let mut log_spectrum = vec![0.0f64; num_bins];
    interp_linear_extrap(&xs, &db, &log_indices, &mut log_spectrum);
    let num_octaves = ((num_bins.max(1) - 1) as f64).max(1.0).log2();
    let points_per_octave = num_bins as f64 / num_octaves.max(1e-9);
    let sigma = points_per_octave / fraction.max(1e-9) / 2.5;
    (db, log_indices, log_spectrum, sigma)
}

/// js/16 `smoothGaussianOctaveFinishAsh`.
pub fn smooth_octave_finish(
    db: &[f64],
    log_indices: &[f64],
    log_smoothed: &[f64],
    out: &mut [f32],
) {
    let num_bins = db.len();
    let idx: Vec<f64> = (0..num_bins).map(|i| i as f64).collect();
    let mut smoothed_db = vec![0.0f64; num_bins];
    interp_linear_extrap(log_indices, log_smoothed, &idx, &mut smoothed_db);
    if num_bins > 0 {
        smoothed_db[0] = db[0];
    }
    for i in 0..num_bins.min(out.len()) {
        out[i] = 10.0f64.powf(smoothed_db[i] / 20.0) as f32;
    }
}

/// Whole js/16 `smoothGaussianOctaveAsh`: prepare + reflective Gaussian
/// (FFT path for large kernels, direct otherwise) + finish.
pub fn smooth_gaussian_octave(
    cache: &mut FftCache,
    half_mag: &[f64],
    fraction: f64,
    out: &mut [f32],
) {
    let n = half_mag.len();
    if n == 0 {
        return;
    }
    let (db, log_indices, log_spectrum, sigma) = smooth_octave_prepare(half_mag, fraction);
    let smoothed: Vec<f64> = if !(sigma > 0.0) || n <= 1 {
        log_spectrum.clone()
    } else {
        let radius = (4.0 * sigma + 0.5).floor().max(1.0) as usize;
        let mut kernel = vec![0.0f64; 2 * radius + 1];
        let mut k_sum = 0.0f64;
        for i in -(radius as i64)..=(radius as i64) {
            let t = i as f64 / sigma;
            let v = (-0.5 * t * t).exp();
            kernel[(i + radius as i64) as usize] = v;
            k_sum += v;
        }
        for v in kernel.iter_mut() {
            *v /= k_sum;
        }
        let data32: Vec<f32> = log_spectrum.iter().map(|&v| v as f32).collect();
        let kernel32: Vec<f32> = kernel.iter().map(|&v| v as f32).collect();
        let mut out32 = vec![0f32; n];
        if n >= 4096 && kernel32.len() > 63 {
            gaussian_fft(cache, &data32, &kernel32, radius, &mut out32);
        } else {
            let mut ext: Vec<f32> = Vec::new();
            gaussian_range(&data32, &kernel32, radius, 0, n, &mut out32, &mut ext);
        }
        out32.iter().map(|&v| v as f64).collect()
    };
    smooth_octave_finish(&db, &log_indices, &smoothed, out);
}

/// js/16 `levelSpectrumEndsAsh`.
#[allow(clippy::too_many_arguments)]
pub fn level_spectrum_ends(
    cache: &mut FftCache,
    half_mag: &[f64],
    low_freq: f64,
    high_freq: f64,
    nfft: f64,
    fs: f64,
    smooth_win: f64,
    out: &mut [f32],
) {
    let len = half_mag.len();
    if len == 0 {
        return;
    }
    let mut flat: Vec<f64> = half_mag.to_vec();
    let freq_res = fs / nfft;
    let mut low_bin = (low_freq / freq_res).floor() as i64;
    let mut high_bin = ((high_freq / freq_res).floor() as i64).min(len as i64 - 1);
    if low_bin > high_bin {
        low_bin = high_bin;
    }
    if low_bin > 0 {
        let v = half_mag[low_bin as usize];
        for item in flat.iter_mut().take(low_bin as usize) {
            *item = v;
        }
    }
    if high_bin < len as i64 && high_bin > 0 {
        let v = half_mag[(high_bin - 1) as usize];
        for item in flat.iter_mut().skip(high_bin as usize) {
            *item = v;
        }
    }
    if smooth_win >= 1.0 {
        smooth_gaussian_octave(cache, &flat, 12.0, out);
    } else {
        for i in 0..len.min(out.len()) {
            out[i] = flat[i] as f32;
        }
    }
}

/// js/16 `buildMinPhaseFilterAsh` (mode: `simple` selects the simple fade;
/// every other mode takes the enhanced fade, exactly as the JS dispatch).
pub fn build_min_phase_filter(
    cache: &mut Fft64Cache,
    half_mag: &[f64],
    nfft: usize,
    truncate_len: usize,
    simple: bool,
    out: &mut [f32],
) {
    if nfft == 0 || !nfft.is_power_of_two() {
        return;
    }
    let half = (nfft >> 1) + 1;
    let mut log_re = vec![0.0f64; nfft];
    let mut log_im = vec![0.0f64; nfft];
    for k in 0..half.min(half_mag.len()) {
        let lm = half_mag[k].abs().max(1e-8).ln();
        log_re[k] = lm;
        if k > 0 && k < nfft - k {
            log_re[nfft - k] = lm;
        }
    }
    cache.fft(&mut log_re, &mut log_im, true);
    for i in 1..(nfft >> 1) {
        log_re[i] *= 2.0;
    }
    for i in (nfft >> 1) + 1..nfft {
        log_re[i] = 0.0;
    }
    for v in log_im.iter_mut() {
        *v = 0.0;
    }
    cache.fft(&mut log_re, &mut log_im, false);
    for i in 0..nfft {
        let mag = log_re[i].clamp(-30.0, 30.0).exp();
        let ph = log_im[i];
        log_re[i] = mag * ph.cos();
        log_im[i] = mag * ph.sin();
    }
    cache.fft(&mut log_re, &mut log_im, true);
    let trunc = truncate_len.min(nfft).min(out.len());
    for i in 0..trunc {
        out[i] = log_re[i] as f32;
    }
    if simple {
        for j in 0..trunc {
            out[j] *= hann_window_value(2.0 * trunc as f64, (trunc + j) as f64) as f32;
        }
    } else {
        let fade_start = trunc / 4;
        let fade_len = trunc - fade_start;
        if fade_len > 0 {
            for j in 0..fade_len {
                out[fade_start + j] *=
                    hann_window_value(2.0 * fade_len as f64, (fade_len + j) as f64) as f32;
            }
        }
    }
}

/// js/16 `normalizeBrirBandAsh` measurement half: dB sum over
/// [f0,f1] across packed channels (each `channel_len` samples, first
/// `segment_len` analyzed). Returns (sum_db, count); the caller derives
/// the common scalar and applies it.
#[allow(clippy::too_many_arguments)]
pub fn normalize_band_db_sum(
    cache: &mut FftCache,
    packed: &[f32],
    n_channels: usize,
    channel_len: usize,
    segment_len: usize,
    nfft: usize,
    fs: f64,
    f0: f64,
    f1: f64,
) -> (f64, usize) {
    if nfft == 0 || n_channels == 0 || channel_len == 0 {
        return (0.0, 0);
    }
    let fb_start = (f0 * nfft as f64 / fs).floor() as usize;
    let fb_end = (f1 * nfft as f64 / fs).floor() as usize;
    let seg_len = segment_len.min(channel_len).min(nfft);
    let m = nfft / 2;
    let mut z_re = vec![0f32; m.max(1)];
    let mut z_im = vec![0f32; m.max(1)];
    let mut h_re = vec![0f32; m + 1];
    let mut h_im = vec![0f32; m + 1];
    let mut sum_db = 0.0f64;
    let mut count = 0usize;
    for c in 0..n_channels {
        let base = c * channel_len;
        if base + seg_len > packed.len() {
            break;
        }
        rfft_forward(
            cache,
            &packed[base..base + seg_len],
            nfft,
            &mut z_re,
            &mut z_im,
            &mut h_re,
            &mut h_im,
        );
        for b in fb_start..fb_end.min(m + 1) {
            let mag = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
            sum_db += mag_to_db(mag);
            count += 1;
        }
    }
    (sum_db, count)
}

/// js/04 `applyOctaveSmoothing` (frequency grid assumed uniform in log2;
/// `step_oct` supplied by the JS glue from the live grid).
pub fn octave_smoothing(
    input: &[f64],
    step_oct: f64,
    octaves: f64,
    power: bool,
    out: &mut [f64],
) {
    let n = input.len().min(out.len());
    if n == 0 {
        return;
    }
    if octaves <= 1e-5 {
        out[..n].copy_from_slice(&input[..n]);
        return;
    }
    let sigma_bins = (octaves / (2.0 * (2.0 * std::f64::consts::LN_2).sqrt())) / step_oct;
    if sigma_bins < 0.25 {
        out[..n].copy_from_slice(&input[..n]);
        return;
    }
    let radius = (((sigma_bins * 3.2).ceil() as i64).min(n as i64 - 1)).max(0) as usize;
    let mut kernel = vec![0.0f64; 2 * radius + 1];
    let mut k_sum = 0.0f64;
    for k in -(radius as i64)..=(radius as i64) {
        let t = k as f64 / sigma_bins;
        let w = (-0.5 * t * t).exp();
        kernel[(k + radius as i64) as usize] = w;
        k_sum += w;
    }
    for v in kernel.iter_mut() {
        *v /= k_sum;
    }
    let mut src = vec![0.0f64; n];
    if power {
        for i in 0..n {
            src[i] = 10.0f64.powf(input[i] / 10.0);
        }
    } else {
        src[..n].copy_from_slice(&input[..n]);
    }
    for i in 0..n {
        let k_min = (-(radius as i64)).max(-(i as i64));
        let k_max = (radius as i64).min(n as i64 - 1 - i as i64);
        let mut acc = 0.0f64;
        let mut w_acc = 0.0f64;
        for k in k_min..=k_max {
            let w = kernel[(k + radius as i64) as usize];
            acc += src[(i as i64 + k) as usize] * w;
            w_acc += w;
        }
        let val = acc / w_acc.max(1e-30);
        out[i] = if power {
            10.0 * val.max(1e-30).log10()
        } else {
            val
        };
    }
}
