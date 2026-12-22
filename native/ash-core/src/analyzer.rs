//! Analyzer-chain kernels ported from js/dsp-utilities.js, js/brir-fft-and-parsers.js (additive ABI-2 exports):
//! biquad/tilt/crossfeed magnitude evaluation over the log grid, BRIR
//! telemetry, and the EffeTune IR preparation (`prepareBrirEffeTune`).
//! Arithmetic order mirrors the JS originals (f64 accumulation, sequential
//! loops in the same order) so results track the JS bootstrap kernels
//! within the ash-core -80 dB gate; inputs are f32 (JS callers already
//! stage Float64 measurement arrays into f32 for the existing WASM paths).

const INV_LN10: f64 = 1.0 / std::f64::consts::LN_10;

/// JS Math.round semantics (ties toward +inf), unlike Rust f64::round.
#[inline]
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

#[inline]
fn fast_log10(x: f64) -> f64 {
    x.ln() * INV_LN10
}

/// js/dsp-utilities.js `evalBiquadMagSq` + the js/calculation-engine.js `10*fastLog10(max(1e-30, magSq))` wrap,
/// for one grid point (trig precomputed by the caller).
#[inline]
pub fn biquad_mag_db_pt(c: &[f64], cos_w: f64, sin_w: f64, cos2_w: f64, sin2_w: f64) -> f64 {
    let num_re = c[0] + c[1] * cos_w + c[2] * cos2_w;
    let num_im = -(c[1] * sin_w + c[2] * sin2_w);
    let den_re = 1.0 + c[3] * cos_w + c[4] * cos2_w;
    let den_im = -(c[3] * sin_w + c[4] * sin2_w);
    let num_mag_sq = num_re * num_re + num_im * num_im;
    let den_mag_sq = (den_re * den_re + den_im * den_im).max(1e-30);
    10.0 * fast_log10((num_mag_sq / den_mag_sq).max(1e-30))
}

/// Grid evaluation with caller-supplied trig tables (js/calculation-engine.js cached tables).
/// `accumulate != 0` adds into `out`, otherwise overwrites.
pub fn eval_biquad_grid_db_trig(
    c: &[f64],
    cos_w: &[f64],
    sin_w: &[f64],
    cos2_w: &[f64],
    sin2_w: &[f64],
    out: &mut [f64],
    accumulate: bool,
) {
    let n = out.len().min(cos_w.len());
    for i in 0..n {
        let db = biquad_mag_db_pt(c, cos_w[i], sin_w[i], cos2_w[i], sin2_w[i]);
        if accumulate {
            out[i] += db;
        } else {
            out[i] = db;
        }
    }
}

/// Grid evaluation computing trig from frequencies (js/peq-workbench.js/js/mushra-loudness-and-generation.js pattern;
/// JS recomputed cos/sin per point per callsite — one point costs one
/// sin_cos here, shared by num/den).
pub fn eval_biquad_grid_db_freqs(
    c: &[f64],
    freqs: &[f64],
    fs: f64,
    out: &mut [f64],
    accumulate: bool,
) {
    let n = out.len().min(freqs.len());
    let two_pi_over_fs = 2.0 * std::f64::consts::PI / fs;
    for i in 0..n {
        let w = two_pi_over_fs * freqs[i];
        let (sin_w, cos_w) = w.sin_cos();
        let (sin2_w, cos2_w) = (2.0 * w).sin_cos();
        let db = biquad_mag_db_pt(c, cos_w, sin_w, cos2_w, sin2_w);
        if accumulate {
            out[i] += db;
        } else {
            out[i] = db;
        }
    }
}

/// js/dsp-utilities.js `evalTiltEqGridDb` inner cascade: 7 first-order shelves
/// (coeffs laid out [b0,b1,a1] per shelf) evaluated with ONE trig pair per
/// grid point (JS called evalFirstOrderIirMagDb per shelf, recomputing
/// cos/sin 7x). `trim_db` is the caller-computed 1 kHz normalization.
pub fn eval_first_order_cascade_grid_db(
    coeffs: &[f64],
    freqs: &[f64],
    fs: f64,
    trim_db: f64,
    out: &mut [f64],
) {
    let nsecs = coeffs.len() / 3;
    let n = out.len().min(freqs.len());
    let two_pi_over_fs = 2.0 * std::f64::consts::PI / fs;
    for i in 0..n {
        let w = two_pi_over_fs * freqs[i];
        let (sin_w, cos_w) = w.sin_cos();
        let mut db = trim_db;
        for s in 0..nsecs {
            let b0 = coeffs[3 * s];
            let b1 = coeffs[3 * s + 1];
            let a1 = coeffs[3 * s + 2];
            let num_re = b0 + b1 * cos_w;
            let num_im = -b1 * sin_w;
            let den_re = 1.0 + a1 * cos_w;
            let den_im = -a1 * sin_w;
            let mag_sq = (num_re * num_re + num_im * num_im)
                / ((den_re * den_re + den_im * den_im).max(1e-30));
            db += 10.0 * mag_sq.max(1e-30).log10();
        }
        out[i] = db;
    }
}

/// js/dsp-utilities.js `evalCrossfeedGridDb` grid loop.
pub fn eval_crossfeed_grid_db(
    x_gain_sq: f64,
    b0: f64,
    a1: f64,
    freqs: &[f64],
    fs: f64,
    out: &mut [f64],
) {
    let n = out.len().min(freqs.len());
    let two_pi_over_fs = 2.0 * std::f64::consts::PI / fs;
    for i in 0..n {
        let w = two_pi_over_fs * freqs[i];
        let (sin_w, cos_w) = w.sin_cos();
        let num_sq = (b0 + b0 * cos_w) * (b0 + b0 * cos_w) + (-b0 * sin_w) * (-b0 * sin_w);
        let den_sq = ((1.0 + a1 * cos_w) * (1.0 + a1 * cos_w) + (-a1 * sin_w) * (-a1 * sin_w))
            .max(1e-30);
        let cross_mag_sq = x_gain_sq * (num_sq / den_sq);
        out[i] = 10.0 * (1.0 + cross_mag_sq).log10();
    }
}

// ---------------------------------------------------------------------------
// BRIR telemetry (js/brir-fft-and-parsers.js `computeBrirSpectraData` tail / js/ash-worker.js `ashWTelemetry`)
// ---------------------------------------------------------------------------

fn find_peak_sample(arr: &[f32]) -> usize {
    let mut max_v = 0.0f32;
    let mut max_i = 0usize;
    for (i, &v) in arr.iter().enumerate() {
        let a = v.abs();
        if a > max_v {
            max_v = a;
            max_i = i;
        }
    }
    max_i
}

fn calc_c50(arr: &[f32], fs: f64) -> f64 {
    let split = (arr.len() as f64).min(js_round(0.050 * fs)) as usize;
    let (mut e_early, mut e_late) = (0.0f64, 0.0f64);
    for (i, &v) in arr.iter().enumerate() {
        let sq = v as f64 * v as f64;
        if i < split {
            e_early += sq;
        } else {
            e_late += sq;
        }
    }
    if e_late > 1e-24 {
        10.0 * (e_early.max(1e-24) / e_late).log10()
    } else {
        40.0
    }
}

/// Telemetry over the four mapped channels [LL, LR, RL, RR]:
/// out = [itdMs, ild1kDb, c50L, c50R, gain1kDb, rt60Ms,
///        energyLL, energyLR, energyRL, energyRR] (mapped order; the JS
/// outer/inner test uses original-order energies — callers pass channels
/// already mapped and recompute the test from these four sums by applying
/// their index map, or pass originals with idx_* selecting LL/RR).
/// `mag_sq` is the 4xgrid mapped spectra (LL, LR, RL, RR order).
#[allow(clippy::too_many_arguments)]
pub fn brir_telemetry(
    chans: [&[f32]; 4],
    idx_ll: usize,
    idx_rr: usize,
    fs: f64,
    mag_sq: &[f32],
    grid: &[f64],
    out: &mut [f64],
) {
    let ll = chans[idx_ll];
    let rr = chans[idx_rr];
    let len = ll.len();
    let itd_ms = ((find_peak_sample(rr) as f64 - find_peak_sample(ll) as f64) / fs) * 1000.0;
    let c50_l = calc_c50(ll, fs);
    let c50_r = calc_c50(rr, fs);

    // RT60 from the LL decay curve (js/brir-fft-and-parsers.js order: sequential remainder scan).
    let rt60_ms = {
        let mut tot_e = 0.0f64;
        for &v in ll {
            tot_e += v as f64 * v as f64;
        }
        let mut rem_e = tot_e;
        let (mut idx_m5, mut idx_m25) = (-1i64, -1i64);
        for (i, &v) in ll.iter().enumerate() {
            rem_e -= v as f64 * v as f64;
            let db = 10.0 * (rem_e.max(1e-30) / tot_e.max(1e-30)).log10();
            if idx_m5 < 0 && db <= -5.0 {
                idx_m5 = i as i64;
            }
            if idx_m25 < 0 && db <= -25.0 {
                idx_m25 = i as i64;
                break;
            }
        }
        if idx_m5 >= 0 && idx_m25 > idx_m5 {
            ((idx_m25 - idx_m5) as f64 / fs) * 3.0 * 1000.0
        } else {
            (len as f64 / fs) * 1000.0
        }
    };

    let gn = grid.len();
    let (mut e_l1k, mut e_r1k, mut cnt1k) = (0.0f64, 0.0f64, 0usize);
    for i in 0..gn {
        let f = grid[i];
        if (891.0..=1122.0).contains(&f) {
            e_l1k += mag_sq[i] as f64 + mag_sq[2 * gn + i] as f64;
            e_r1k += mag_sq[3 * gn + i] as f64 + mag_sq[gn + i] as f64;
            cnt1k += 1;
        }
    }
    let gain1k_db =
        10.0 * (((e_l1k + e_r1k) / (2 * cnt1k).max(1) as f64).max(1e-24)).log10();
    let ild1k_db = 10.0 * (e_r1k.max(1e-24) / e_l1k.max(1e-24)).log10();

    out[0] = itd_ms;
    out[1] = ild1k_db;
    out[2] = c50_l;
    out[3] = c50_r;
    out[4] = gain1k_db;
    out[5] = rt60_ms;
    for c in 0..4 {
        let mut e = 0.0f64;
        for &v in chans[c] {
            e += v as f64 * v as f64;
        }
        out[6 + c] = e;
    }
}

// ---------------------------------------------------------------------------
// EffeTune IR preparation (js/brir-fft-and-parsers.js `prepareBrirEffeTune` and helpers)
// ---------------------------------------------------------------------------

fn frame_energies_flat(
    buf: &[f64],
    nch: usize,
    stride: usize,
    offset: usize,
    len: usize,
    gains: Option<&[f64]>,
) -> Vec<f64> {
    let mut energies = vec![0.0f64; len];
    for ci in 0..nch {
        let gain = gains.map_or(1.0, |g| g[ci]);
        let row = &buf[ci * stride + offset..ci * stride + offset + len];
        for f in 0..len {
            let s = row[f] * gain;
            energies[f] += s * s;
        }
    }
    energies
}

fn detect_leading_silence(energies: &[f64], fs: f64) -> (usize, usize) {
    // Returns (onsetFrame, leadingSilenceFrames).
    let mut leading = 0usize;
    while leading < energies.len() && energies[leading] <= 1e-20 {
        leading += 1;
    }
    if leading == energies.len() {
        return (0, 0);
    }
    let window_frames = (8.0f64).max(js_round(fs * 0.001)) as usize;
    let mut window_energy = vec![0.0f64; energies.len()];
    let (mut running, mut peak) = (0.0f64, 0.0f64);
    for f in 0..energies.len() {
        running += energies[f];
        if f >= window_frames {
            running -= energies[f - window_frames];
        }
        window_energy[f] = running;
        if running > peak {
            peak = running;
        }
    }
    let threshold = peak * 0.01;
    let mut onset = leading;
    while onset < window_energy.len() && window_energy[onset] < threshold {
        onset += 1;
    }
    if onset == window_energy.len() {
        onset = leading;
    }
    (onset, leading)
}

fn channel_energies_flat(
    buf: &[f64],
    nch: usize,
    stride: usize,
    offset: usize,
    len: usize,
) -> Vec<f64> {
    (0..nch)
        .map(|ci| {
            buf[ci * stride + offset..ci * stride + offset + len]
                .iter()
                .fold(0.0f64, |acc, &v| acc + v * v)
        })
        .collect()
}

fn norm_gains(energies: &[f64], true_stereo: bool) -> Vec<f64> {
    if true_stereo {
        let total: f64 = energies.iter().sum();
        let g = if total > 0.0 {
            (energies.len() as f64 / total).sqrt()
        } else {
            1.0
        };
        vec![g; energies.len()]
    } else {
        energies
            .iter()
            .map(|&e| if e > 0.0 { 1.0 / e.sqrt() } else { 1.0 })
            .collect()
    }
}

fn estimate_rt60_flat(
    buf: &[f64],
    nch: usize,
    stride: usize,
    offset: usize,
    len: usize,
    fs: f64,
    gains: Option<&[f64]>,
) -> Option<f64> {
    let energies = frame_energies_flat(buf, nch, stride, offset, len, gains);
    let mut accumulated = vec![0.0f64; len];
    let mut total = 0.0f64;
    for f in (0..len).rev() {
        total += energies[f];
        accumulated[f] = total;
    }
    if !(total > 0.0) {
        return None;
    }
    let (mut count, mut sum_t, mut sum_db, mut sum_tdb, mut sum_t2) =
        (0.0f64, 0.0f64, 0.0f64, 0.0f64, 0.0f64);
    for f in 0..len {
        let db = 10.0 * (accumulated[f] / total).log10();
        if db > -5.0 || db < -35.0 {
            continue;
        }
        let t = f as f64 / fs;
        count += 1.0;
        sum_t += t;
        sum_db += db;
        sum_tdb += t * db;
        sum_t2 += t * t;
    }
    let den = count * sum_t2 - sum_t * sum_t;
    if count < 8.0 || den == 0.0 {
        return None;
    }
    let slope = (count * sum_tdb - sum_t * sum_db) / den;
    if slope < 0.0 {
        Some(-60.0 / slope)
    } else {
        None
    }
}

#[derive(Clone, Copy)]
struct DecayShape {
    extra_slope: f64,
    offset_db: f64,
}

fn decay_shape(frames: usize, fs: f64, decay_percent: f64, rt60: Option<f64>) -> Option<DecayShape> {
    let rt60 = rt60?;
    if decay_percent == 100.0 || !(rt60 > 0.0) {
        return None;
    }
    let extra_slope = (-60.0 / rt60) * (100.0 / decay_percent - 1.0);
    let end_db = extra_slope * (frames.saturating_sub(1) as f64) / fs;
    Some(DecayShape {
        extra_slope,
        offset_db: if end_db > 0.0 { end_db } else { 0.0 },
    })
}

#[inline]
fn decay_gain(shape: Option<DecayShape>, frame: usize, fs: f64) -> f64 {
    match shape {
        Some(s) => (10f64).powf((s.extra_slope * frame as f64 / fs - s.offset_db) / 20.0),
        None => 1.0,
    }
}

#[inline]
fn fade_out_gain(index: usize, fade_frames: usize) -> f64 {
    let phase = if fade_frames == 1 {
        1.0
    } else {
        index as f64 / (fade_frames - 1) as f64
    };
    0.5 + 0.5 * (std::f64::consts::PI * phase).cos()
}

/// Fused-copy variant of js/03 `prepareBrirEffeTune`.
/// `input` is channel-major f32 [nch][len]; `out` receives [nch][out_frames];
/// `meta` receives [leading, startFrame, initialGains..., finalGains...].
/// Returns out_frames. Single flat f64 work buffer; all passes run in place
/// over [start_frame, len) with the same per-sample operation order as JS.
pub fn prepare_ir(
    input: &[f32],
    nch: usize,
    len: usize,
    fs: f64,
    dc: bool,
    co_ms: f64,
    dt_pct: f64,
    tr_pct: f64,
    out: &mut [f32],
    meta: &mut [f64],
) -> usize {
    let max_frames = len;
    let true_stereo = nch == 4;
    let mut buf: Vec<f64> = input.iter().map(|&v| v as f64).collect();

    let frame_e = frame_energies_flat(&buf, nch, len, 0, len, None);
    let (onset_frame, leading) = detect_leading_silence(&frame_e, fs);
    let mut start_frame = leading;
    if dc {
        let cut_frame = onset_frame as i64 + js_round(co_ms * fs / 1000.0) as i64;
        let after_cut = cut_frame + 1;
        if after_cut > start_frame as i64 {
            start_frame = after_cut as usize;
        }
    }
    if start_frame >= len {
        start_frame = len.saturating_sub(1);
    }

    // Reference pass (dc only): gains/shape/final gains from the
    // leading-trimmed view, as upstream prepareIr computes them.
    let mut reference: Option<(Vec<f64>, Vec<f64>, Option<DecayShape>)> = None;
    if dc {
        let ref_len = len.saturating_sub(leading);
        let initial_gains = norm_gains(
            &channel_energies_flat(&buf, nch, len, leading, ref_len),
            true_stereo,
        );
        let rt60 = estimate_rt60_flat(&buf, nch, len, leading, ref_len, fs, Some(&initial_gains));
        let mut out_frames_req = js_round(ref_len as f64 * tr_pct / 100.0) as i64;
        if out_frames_req < 1 {
            out_frames_req = 1;
        }
        if out_frames_req > max_frames as i64 {
            out_frames_req = max_frames as i64;
        }
        let out_frames_req = (out_frames_req as usize).min(ref_len);
        let shape = decay_shape(ref_len, fs, dt_pct, rt60);
        let truncated = out_frames_req < ref_len;
        let fade_frames = if truncated {
            2048.min(out_frames_req)
        } else {
            0
        };
        let fade_start = out_frames_req - fade_frames;
        let mut energies = vec![0.0f64; nch];
        // Decay gain recurrence: one pow + per-frame multiply (JS calls
        // Math.pow per frame; accumulated rounding stays << 24-bit quantum).
        let (mut dg, dg_step) = match shape {
            Some(s) => (
                decay_gain(shape, 0, fs),
                (10f64).powf(s.extra_slope / (20.0 * fs)),
            ),
            None => (1.0, 1.0),
        };
        for f in 0..out_frames_req {
            let mut fg = 1.0f64;
            if truncated && f >= fade_start {
                fg = fade_out_gain(f - fade_start, fade_frames);
            }
            for ci in 0..nch {
                let s = buf[ci * len + leading + f] * initial_gains[ci] * dg * fg;
                energies[ci] += s * s;
            }
            dg *= dg_step;
        }
        let final_gains = norm_gains(&energies, true_stereo);
        reference = Some((initial_gains, final_gains, shape));
    }

    let work_len = len - start_frame;
    if dc {
        let fade_frames = 64.min(work_len);
        for f in 0..fade_frames {
            let phase = if fade_frames == 1 {
                1.0
            } else {
                f as f64 / (fade_frames - 1) as f64
            };
            let g = 0.5 - 0.5 * (std::f64::consts::PI * phase).cos();
            for ci in 0..nch {
                buf[ci * len + start_frame + f] *= g;
            }
        }
    }
    let initial_gains: Vec<f64> = match &reference {
        Some((g, _, _)) => g.clone(),
        None => norm_gains(
            &channel_energies_flat(&buf, nch, len, start_frame, work_len),
            true_stereo,
        ),
    };
    for ci in 0..nch {
        let g = initial_gains[ci];
        if g != 1.0 {
            let row = &mut buf[ci * len + start_frame..ci * len + start_frame + work_len];
            for v in row.iter_mut() {
                *v *= g;
            }
        }
    }

    let shape: Option<DecayShape> = match &reference {
        Some((_, _, s)) => *s,
        None => {
            let rt60 = estimate_rt60_flat(&buf, nch, len, start_frame, work_len, fs, None);
            decay_shape(work_len, fs, dt_pct, rt60)
        }
    };
    let decay_offset = if reference.is_some() {
        start_frame.saturating_sub(leading)
    } else {
        0
    };
    if let Some(s) = shape {
        let mut g = decay_gain(Some(s), decay_offset, fs);
        let g_step = (10f64).powf(s.extra_slope / (20.0 * fs));
        for f in 0..work_len {
            for ci in 0..nch {
                buf[ci * len + start_frame + f] *= g;
            }
            g *= g_step;
        }
    }

    let mut output_frames = js_round(work_len as f64 * tr_pct / 100.0) as i64;
    if output_frames < 1 {
        output_frames = 1;
    }
    if output_frames > max_frames as i64 {
        output_frames = max_frames as i64;
    }
    let output_frames = output_frames as usize;
    let truncated = output_frames < work_len;
    let out_frames = if truncated { output_frames } else { work_len };
    if truncated {
        let fade_frames = 2048.min(output_frames);
        let fade_start = output_frames - fade_frames;
        for idx in 0..fade_frames {
            let g = fade_out_gain(idx, fade_frames);
            for ci in 0..nch {
                buf[ci * len + start_frame + fade_start + idx] *= g;
            }
        }
    }
    let final_gains: Vec<f64> = match &reference {
        Some((_, g, _)) => g.clone(),
        None => norm_gains(
            &channel_energies_flat(&buf, nch, len, start_frame, out_frames),
            true_stereo,
        ),
    };
    for ci in 0..nch {
        let g = final_gains[ci];
        if g != 1.0 {
            let row = &mut buf[ci * len + start_frame..ci * len + start_frame + out_frames];
            for v in row.iter_mut() {
                *v *= g;
            }
        }
    }

    for ci in 0..nch {
        let src = &buf[ci * len + start_frame..ci * len + start_frame + out_frames];
        let dst = &mut out[ci * out_frames..(ci + 1) * out_frames];
        for (d, &s) in dst.iter_mut().zip(src.iter()) {
            *d = s as f32;
        }
    }
    if meta.len() >= 2 + 2 * nch {
        meta[0] = leading as f64;
        meta[1] = start_frame as f64;
        for ci in 0..nch {
            meta[2 + ci] = initial_gains[ci];
            meta[2 + nch + ci] = final_gains[ci];
        }
    }
    out_frames
}

// ---------------------------------------------------------------------------
// Filter designs (js/ash-toolset.js Kaiser/Bessel/Butterworth, js/mushra
// BS.1770 coefficients) — ported so the ASH worker no longer needs the
// page-script imports for staging helpers.
// ---------------------------------------------------------------------------

fn bessel_i0(x: f64) -> f64 {
    // js/ash-toolset besselI0Ash series.
    let mut sum = 1.0f64;
    let mut term = 1.0f64;
    let x24 = (x * x) / 4.0;
    for k in 1..60 {
        term *= x24 / ((k * k) as f64);
        sum += term;
        if term < sum * 1e-16 {
            break;
        }
    }
    sum
}

/// js/ash-toolset `firwinKaiserLowpassAsh`: normalized Kaiser-windowed sinc lowpass.
pub fn kaiser_lowpass(num_taps: usize, cutoff: f64, beta: f64, out: &mut [f64]) {
    let n = num_taps.min(out.len());
    if n == 0 {
        return;
    }
    let alpha = (num_taps - 1) as f64 / 2.0;
    let i0b = bessel_i0(beta);
    let mut sum = 0.0f64;
    for (i, slot) in out[..n].iter_mut().enumerate() {
        let arg = (2 * i) as f64 / (num_taps - 1).max(1) as f64 - 1.0;
        let win = if num_taps <= 1 {
            1.0
        } else {
            bessel_i0(beta * (1.0 - arg * arg).max(0.0).sqrt()) / i0b
        };
        let m = i as f64 - alpha;
        let u = cutoff * m;
        let sinc = if u.abs() < 1e-15 {
            1.0
        } else {
            (std::f64::consts::PI * u).sin() / (std::f64::consts::PI * u)
        };
        let h = cutoff * sinc * win;
        *slot = h;
        sum += h;
    }
    if sum != 0.0 {
        for v in out[..n].iter_mut() {
            *v /= sum;
        }
    }
}

/// js/ash-toolset `designButterworthSosAsh`. Writes sections as flat
/// [b0,b1,b2,a1,a2] per section; returns section count.
pub fn butterworth_sos(cutoff: f64, fs: f64, order: i32, hp: bool, out: &mut [f64]) -> usize {
    let n_order = (order.max(1)) as usize;
    let wa = 2.0 * fs * (std::f64::consts::PI * cutoff / fs).tan();
    let bilinear_pole = |pre: f64, pim: f64| -> (f64, f64) {
        let (nr, ni) = (2.0 * fs + pre, pim);
        let (dr, di) = (2.0 * fs - pre, -pim);
        let dd = dr * dr + di * di;
        ((nr * dr + ni * di) / dd, (ni * dr - nr * di) / dd)
    };
    let mut secs: Vec<[f64; 5]> = Vec::new();
    let n_pairs = n_order / 2;
    for k in 1..=n_pairs {
        let ang = std::f64::consts::PI / 2.0 + ((2 * k - 1) as f64 * std::f64::consts::PI) / (2.0 * n_order as f64);
        let (zre, zim) = bilinear_pole(wa * ang.cos(), wa * ang.sin());
        let a2 = zre * zre + zim * zim;
        secs.push(if hp {
            [1.0, -2.0, 1.0, -2.0 * zre, a2]
        } else {
            [1.0, 2.0, 1.0, -2.0 * zre, a2]
        });
    }
    if n_order % 2 == 1 {
        let zr = (2.0 * fs - wa) / (2.0 * fs + wa);
        secs.push(if hp {
            [1.0, -1.0, 0.0, -zr, 0.0]
        } else {
            [1.0, 1.0, 0.0, -zr, 0.0]
        });
    }
    let z0inv = if hp { -1.0 } else { 1.0 };
    let mut total = 1.0f64;
    for s in &secs {
        let b_val = s[0] + s[1] * z0inv + s[2] * z0inv * z0inv;
        let a_val = 1.0 + s[3] * z0inv + s[4] * z0inv * z0inv;
        total *= b_val / a_val;
    }
    if total != 0.0 && total.is_finite() && !secs.is_empty() {
        let g = 1.0 / total;
        secs[0][0] *= g;
        secs[0][1] *= g;
        secs[0][2] *= g;
    }
    let n = secs.len().min(out.len() / 5);
    for (i, s) in secs[..n].iter().enumerate() {
        out[i * 5..i * 5 + 5].copy_from_slice(s);
    }
    secs.len()
}

/// js/mushra-loudness-and-generation `computeItuBs1770KWeightingCoeffs`
/// flattened [s1(b0,b1,b2,a1,a2), s2(...)].
pub fn bs1770_coeffs(fs: f64, out: &mut [f64]) {
    if out.len() < 10 {
        return;
    }
    let (f0_1, g_1, q_1) = (1681.974450955533f64, 3.999843853973347f64, 0.7071752369554196f64);
    let k1 = (std::f64::consts::PI * f0_1 / fs).tan();
    let vh = (10f64).powf(g_1 / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0_1 = 1.0 + k1 / q_1 + k1 * k1;
    out[0] = (vh + (vb * k1) / q_1 + k1 * k1) / a0_1;
    out[1] = (2.0 * (k1 * k1 - vh)) / a0_1;
    out[2] = (vh - (vb * k1) / q_1 + k1 * k1) / a0_1;
    out[3] = (2.0 * (k1 * k1 - 1.0)) / a0_1;
    out[4] = (1.0 - k1 / q_1 + k1 * k1) / a0_1;
    let (f0_2, q_2) = (38.13547087602444f64, 0.5003270373238773f64);
    let k2 = (std::f64::consts::PI * f0_2 / fs).tan();
    let a0_2 = 1.0 + k2 / q_2 + k2 * k2;
    out[5] = 1.0 / a0_2;
    out[6] = -2.0 / a0_2;
    out[7] = 1.0 / a0_2;
    out[8] = (2.0 * (k2 * k2 - 1.0)) / a0_2;
    out[9] = (1.0 - k2 / q_2 + k2 * k2) / a0_2;
}

/// js/brir-fft-and-parsers.js `applyAuditoryWindow` into `out` (f32). mode: 0=full, 1=20ms, 2=50ms.
pub fn apply_auditory_window(input: &[f32], fs: f64, mode: i32, out: &mut [f32]) {
    let len = input.len().min(out.len());
    if mode == 0 {
        out[..len].copy_from_slice(&input[..len]);
        for v in &mut out[len..] {
            *v = 0.0;
        }
        return;
    }
    let (cutoff_sec, fade_sec) = if mode == 1 {
        (0.020, 0.003)
    } else {
        (0.050, 0.005)
    };
    let cutoff = (len as f64).min(js_round(cutoff_sec * fs)) as usize;
    let fade = (1.0f64).max(js_round(fade_sec * fs)) as usize;
    let fade_start = cutoff.saturating_sub(fade);
    for v in &mut out[..len] {
        *v = 0.0;
    }
    for i in 0..cutoff.min(len) {
        if i < fade_start {
            out[i] = input[i];
        } else {
            let u = (i - fade_start) as f64 / fade as f64;
            let w = 0.5 * (1.0 + (std::f64::consts::PI * u).cos());
            out[i] = input[i] * w as f32;
        }
    }
}
