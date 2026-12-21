//! SOS filtering (scipy sosfilt / sosfiltfilt ports, js/16), reflective
//! Gaussian smoothing (scipy.ndimage.gaussian_filter1d port, js/16),
//! polyphase resampling (js/16 `resamplePolyAsh` arithmetic; Kaiser taps are
//! designed by the JS glue and uploaded), and small scalar helpers.
//!
//! SOS sections are flat f64 sextuples [b0,b1,b2,a1,a2] per section (the JS
//! glue flattens its section objects). Filtering runs DF2T with f64 state
//! (mirroring the JS Float64 kernels) but stores f32 samples between
//! sections; the STEADY-STATE zi computation is the js/16 formula verbatim.

/// Ties-to-even rounding (Python round / js `roundHalfEven`).
pub fn round_half_even(x: f64) -> f64 {
    let f = x.floor();
    let d = x - f;
    if d < 0.5 {
        f
    } else if d > 0.5 {
        f + 1.0
    } else if (f % 2.0).abs() == 0.0 {
        f
    } else {
        f + 1.0
    }
}

/// js/16 `ashRoomSectorIdx` (az in degrees, nSrc sectors).
pub fn room_sector_idx(az_deg: f32, n_src: usize) -> usize {
    let az = ((az_deg % 360.0) + 360.0) % 360.0;
    if n_src == 7 {
        if az < 15.0 || az > 345.0 {
            return 0;
        }
        if az < 60.0 {
            return 1;
        }
        if az < 120.0 {
            return 2;
        }
        if az < 180.0 {
            return 3;
        }
        if az <= 240.0 {
            return 4;
        }
        if az <= 300.0 {
            return 5;
        }
        return 6;
    }
    if n_src == 5 {
        if az < 15.0 || az > 345.0 {
            return 0;
        }
        if az < 120.0 {
            return 1;
        }
        if az < 180.0 {
            return 2;
        }
        if az <= 240.0 {
            return 3;
        }
        return 4;
    }
    let nearest = (360.0f64 / (n_src.max(1) as f64)).max(1.0);
    let nearest_i = nearest.trunc() as i64;
    let mut a = round_half_even(az as f64 / nearest) * nearest;
    if a >= 360.0 {
        a = 0.0;
    }
    let idx = (a / nearest).floor() as i64;
    let _ = nearest_i;
    (idx.max(0) as usize).min(n_src.saturating_sub(1))
}

pub fn circ_dist_deg(a: f32, b: f32) -> f32 {
    let x = ((a - b) % 360.0 + 360.0) % 360.0;
    x.min(360.0 - x)
}

/// scipy sosfilt_zi steady state per section (js/16 formula).
pub fn sos_zi_steady(sos: &[f64], x0: f64) -> Vec<(f64, f64)> {
    let nsec = sos.len() / 5;
    let mut zis = Vec::with_capacity(nsec);
    let mut u = x0;
    for s in 0..nsec {
        let b0 = sos[s * 5];
        let b1 = sos[s * 5 + 1];
        let b2 = sos[s * 5 + 2];
        let a1 = sos[s * 5 + 3];
        let a2 = sos[s * 5 + 4];
        let g = (b0 + b1 + b2) / (1.0 + a1 + a2);
        let out = u * g;
        zis.push((out - b0 * u, b2 * u - a2 * out));
        u = out;
    }
    zis
}

/// DF2T cascade in place. When `zis` is Some, its per-section state seeds
/// each section (and is consumed); filtfilt's forward/backward passes.
pub fn sos_filter_inplace(buf: &mut [f32], sos: &[f64], zis: Option<&[(f64, f64)]>) {
    let nsec = sos.len() / 5;
    for si in 0..nsec {
        let b0 = sos[si * 5];
        let b1 = sos[si * 5 + 1];
        let b2 = sos[si * 5 + 2];
        let a1 = sos[si * 5 + 3];
        let a2 = sos[si * 5 + 4];
        let (mut z1, mut z2) = match zis {
            Some(z) => z[si],
            None => (0.0, 0.0),
        };
        for v in buf.iter_mut() {
            let x = *v as f64;
            let y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            *v = y as f32;
        }
    }
}

/// scipy sosfiltfilt (padtype 'even', padlen=min(20000,n-1)), js/16 port.
pub fn sos_filtfilt_inplace(buf: &mut [f32], sos: &[f64], scratch: &mut Vec<f32>) {
    let n = buf.len();
    if n <= 1 || sos.is_empty() {
        return;
    }
    let padlen = (n - 1).min(20000);
    let total = n + 2 * padlen;
    scratch.resize(total, 0.0);
    scratch[padlen..padlen + n].copy_from_slice(buf);
    for j in 0..padlen {
        scratch[j] = buf[padlen - j];
        scratch[padlen + n + j] = buf[n - 2 - j];
    }
    let zi = sos_zi_steady(sos, scratch[0] as f64);
    sos_filter_inplace(scratch, sos, Some(&zi));
    scratch.reverse();
    let zi2 = sos_zi_steady(sos, scratch[0] as f64);
    sos_filter_inplace(scratch, sos, Some(&zi2));
    scratch.reverse();
    buf.copy_from_slice(&scratch[padlen..padlen + n]);
}

/// One DF2T biquad section over f32 data with f64 state (js/14
/// `applyBiquadBuffer` semantics: f64 state, f32-stored output per section).
pub fn biquad_inplace(buf: &mut [f32], c: &[f64]) {
    let (b0, b1, b2, a1, a2) = (c[0], c[1], c[2], c[3], c[4]);
    let (mut z1, mut z2) = (0.0f64, 0.0f64);
    for v in buf.iter_mut() {
        let x = *v as f64;
        let y = b0 * x + z1;
        z1 = b1 * x - a1 * y + z2;
        z2 = b2 * x - a2 * y;
        *v = y as f32;
    }
}

/// DF2T SOS cascade over an f64 buffer (js/16 `sosFilterAsh` semantics).
/// Used by the parametric-EQ impulse render (8192 samples, 50 sections).
pub fn sos_filter_f64_inplace(buf: &mut [f64], sos: &[f64]) {
    let nsec = sos.len() / 5;
    for si in 0..nsec {
        let b0 = sos[si * 5];
        let b1 = sos[si * 5 + 1];
        let b2 = sos[si * 5 + 2];
        let a1 = sos[si * 5 + 3];
        let a2 = sos[si * 5 + 4];
        let (mut z1, mut z2) = (0.0f64, 0.0f64);
        for v in buf.iter_mut() {
            let x = *v;
            let y = b0 * x + z1;
            z1 = b1 * x - a1 * y + z2;
            z2 = b2 * x - a2 * y;
            *v = y;
        }
    }
}

/// Legacy-EQ biquads (flat f64, 5/section) applied in place.
pub fn legacy_eq_inplace(buf: &mut [f32], legacy: &[f64]) {
    let n = legacy.len() / 5;
    for s in 0..n {
        biquad_inplace(buf, &legacy[s * 5..s * 5 + 5]);
    }
}

/// Build the reflected ('reflect' = edge-duplicated) extension of `data`
/// with `radius` samples on each side (js/16 `gaussianReflectKernelExtAsh`).
pub fn gaussian_ext(data: &[f32], radius: usize, ext: &mut Vec<f32>) {
    let n = data.len();
    ext.resize(n + 2 * radius, 0.0);
    if n == 0 {
        return;
    }
    let period = 2 * n;
    let refl = |idx: i64| -> usize {
        let mut m = idx % period as i64;
        if m < 0 {
            m += period as i64;
        }
        let m = m as usize;
        if m < n {
            m
        } else {
            period - 1 - m
        }
    };
    for i in -(radius as i64)..(n as i64 + radius as i64) {
        ext[(i + radius as i64) as usize] = data[refl(i)];
    }
}

/// Outputs [start,end) of the reflective Gaussian convolution into `out`
/// (kernel tap order identical to js/16; f64 accumulation).
pub fn gaussian_range(
    data: &[f32],
    kernel: &[f32],
    radius: usize,
    start: usize,
    end: usize,
    out: &mut [f32],
    ext: &mut Vec<f32>,
) {
    gaussian_ext(data, radius, ext);
    for (oi, i) in (start..end).enumerate() {
        let mut acc = 0.0f64;
        let base = i;
        for k in 0..=2 * radius {
            acc += kernel[k] as f64 * ext[base + k] as f64;
        }
        out[oi] = acc as f32;
    }
}

/// js/16 `resamplePolyAsh` inner loop (taps pre-designed and up-scaled by
/// the JS glue). Writes up to `out.len()` samples; returns full nOut.
#[allow(clippy::too_many_arguments)]
pub fn resample_poly(
    x: &[f32],
    taps: &[f32],
    up: i64,
    down: i64,
    half_len: i64,
    out: &mut [f32],
) -> usize {
    let n_in = x.len() as i64;
    if n_in == 0 || up <= 0 || down <= 0 {
        return 0;
    }
    let n_out = (n_in * up) / down + if (n_in * up) % down != 0 { 1 } else { 0 };
    let n_pre_pad = down - (half_len % down);
    let n_pre_remove = (half_len + n_pre_pad) / down;
    let hp_len = n_pre_pad + taps.len() as i64;
    let fill = (n_out as usize).min(out.len());
    for j in 0..fill as i64 {
        let t = (n_pre_remove + j) * down;
        let n0 = ((t - hp_len).div_euclid(up) + 1).max(0);
        let n1 = (t.div_euclid(up)).min(n_in - 1);
        let mut acc = 0.0f64;
        let mut n = n0;
        while n <= n1 {
            let hi = t - n * up;
            if hi >= n_pre_pad {
                acc += x[n as usize] as f64 * taps[(hi - n_pre_pad) as usize] as f64;
            }
            n += 1;
        }
        out[j as usize] = acc as f32;
    }
    n_out as usize
}

/// 20*log10(max(mag,1e-12)) — the DF dB-sum nonlinearity (js/16, js/22).
#[inline]
pub fn mag_to_db(mag: f32) -> f64 {
    20.0 * (mag.max(1e-12f32) as f64).log10()
}
