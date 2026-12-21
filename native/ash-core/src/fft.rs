//! Radix-2 FFT (f32, iterative, table-driven twiddles), packed real FFT
//! (even/odd packing, transform size N/2), and planned real convolution.
//!
//! JS references: js/03 `computeRadix2FFT`, js/16 `convolveFftPlanned`
//! (Float64 full-complex). Accuracy vs the JS kernels is gated at
//! rel. RMS <= -80 dB end-to-end (golden fixtures), not bit-exactness;
//! measured kernel residuals are ~-130 dB (tests/ash-core.mjs).

use std::collections::HashMap;

pub struct TwTables {
    rev: Vec<u32>,
    tw_re: Vec<f32>,
    tw_im: Vec<f32>,
}

#[derive(Default)]
pub struct FftCache {
    map: HashMap<usize, TwTables>,
}

pub fn next_pow2(n: usize) -> usize {
    let mut p = 1usize;
    while p < n {
        p <<= 1;
    }
    p
}

pub struct TwTables64 {
    rev: Vec<u32>,
    tw_re: Vec<f64>,
    tw_im: Vec<f64>,
}

#[derive(Default)]
pub struct Fft64Cache {
    map: HashMap<usize, TwTables64>,
}

impl Fft64Cache {
    fn tables(&mut self, n: usize) -> &TwTables64 {
        self.map.entry(n).or_insert_with(|| {
            let bits = n.trailing_zeros();
            let mut rev = vec![0u32; n];
            for i in 0..n {
                rev[i] = (i as u32).reverse_bits() >> (32 - bits);
            }
            let half = n / 2;
            let mut tw_re = vec![0f64; half];
            let mut tw_im = vec![0f64; half];
            for k in 0..half {
                let a = -2.0 * std::f64::consts::PI * k as f64 / n as f64;
                let (s, c) = a.sin_cos();
                tw_re[k] = c;
                tw_im[k] = s;
            }
            TwTables64 { rev, tw_re, tw_im }
        })
    }

    /// In-place iterative radix-2 FFT in f64 (minimum-phase design).
    pub fn fft(&mut self, re: &mut [f64], im: &mut [f64], inverse: bool) {
        let n = re.len();
        if n <= 1 {
            return;
        }
        let t = self.tables(n);
        let rev = &t.rev;
        let tw_re = &t.tw_re;
        let tw_im = &t.tw_im;
        for i in 0..n {
            let j = rev[i] as usize;
            if j > i {
                re.swap(i, j);
                im.swap(i, j);
            }
        }
        let mut len = 2usize;
        while len <= n {
            let half = len / 2;
            let step = n / len;
            for base in (0..n).step_by(len) {
                for k in 0..half {
                    let tw = k * step;
                    let wr = tw_re[tw];
                    let mut wi = tw_im[tw];
                    if inverse {
                        wi = -wi;
                    }
                    let a = base + k;
                    let b = a + half;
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
            let s = 1.0 / n as f64;
            for v in re.iter_mut() {
                *v *= s;
            }
            for v in im.iter_mut() {
                *v *= s;
            }
        }
    }
}

impl FftCache {
    fn tables(&mut self, n: usize) -> &TwTables {
        self.map.entry(n).or_insert_with(|| {
            let bits = n.trailing_zeros();
            let mut rev = vec![0u32; n];
            for i in 0..n {
                rev[i] = (i as u32).reverse_bits() >> (32 - bits);
            }
            let half = n / 2;
            let mut tw_re = vec![0f32; half];
            let mut tw_im = vec![0f32; half];
            for k in 0..half {
                let a = -2.0 * std::f32::consts::PI * k as f32 / n as f32;
                let (s, c) = a.sin_cos();
                tw_re[k] = c;
                tw_im[k] = s;
            }
            TwTables { rev, tw_re, tw_im }
        })
    }

    /// In-place iterative radix-2 FFT. `re`/`im` must have equal
    /// power-of-two length.
    pub fn fft(&mut self, re: &mut [f32], im: &mut [f32], inverse: bool) {
        let n = re.len();
        if n <= 1 {
            return;
        }
        let t = self.tables(n);
        // SAFETY: rev/twiddle tables are sized for n; re/im have length n.
        unsafe {
            let revp = t.rev.as_ptr();
            let twrp = t.tw_re.as_ptr();
            let twip = t.tw_im.as_ptr();
            let rep = re.as_mut_ptr();
            let imp = im.as_mut_ptr();
            for i in 0..n {
                let j = *revp.add(i) as usize;
                if j > i {
                    let tr = *rep.add(i);
                    *rep.add(i) = *rep.add(j);
                    *rep.add(j) = tr;
                    let ti = *imp.add(i);
                    *imp.add(i) = *imp.add(j);
                    *imp.add(j) = ti;
                }
            }
            let mut len = 2usize;
            while len <= n {
                let half = len / 2;
                let step = n / len;
                for base in (0..n).step_by(len) {
                    for k in 0..half {
                        let tw = k * step;
                        let wr = *twrp.add(tw);
                        let mut wi = *twip.add(tw);
                        if inverse {
                            wi = -wi;
                        }
                        let a = base + k;
                        let b = a + half;
                        let xr = *rep.add(b) * wr - *imp.add(b) * wi;
                        let xi = *rep.add(b) * wi + *imp.add(b) * wr;
                        *rep.add(b) = *rep.add(a) - xr;
                        *imp.add(b) = *imp.add(a) - xi;
                        *rep.add(a) += xr;
                        *imp.add(a) += xi;
                    }
                }
                len <<= 1;
            }
            if inverse {
                let s = 1.0 / n as f32;
                for v in re.iter_mut() {
                    *v *= s;
                }
                for v in im.iter_mut() {
                    *v *= s;
                }
            }
        }
    }
}

/// Packed real FFT: real input of length `n` (power of two, even; shorter
/// slices are zero-padded) -> half spectrum in `out_re`/`out_im`
/// (length n/2+1). `z_re`/`z_im` are scratch of length n/2.
pub fn rfft_forward(
    cache: &mut FftCache,
    x: &[f32],
    n: usize,
    z_re: &mut [f32],
    z_im: &mut [f32],
    out_re: &mut [f32],
    out_im: &mut [f32],
) {
    let m = n / 2;
    debug_assert!(m >= 1 && z_re.len() >= m && out_re.len() > m);
    for v in z_re[..m].iter_mut() {
        *v = 0.0;
    }
    for v in z_im[..m].iter_mut() {
        *v = 0.0;
    }
    let pairs = (x.len() / 2).min(m);
    for i in 0..pairs {
        z_re[i] = x[2 * i];
        z_im[i] = x[2 * i + 1];
    }
    if x.len() % 2 == 1 {
        let i = x.len() / 2;
        if i < m {
            z_im[i] = x[x.len() - 1];
        }
    }
    cache.fft(&mut z_re[..m], &mut z_im[..m], false);
    let t = cache.tables(n);
    let (twr, twi) = (&t.tw_re, &t.tw_im);
    for k in 0..=m {
        let zk_r = z_re[k % m];
        let zk_i = z_im[k % m];
        let k2 = (m - k) % m;
        let z2_r = z_re[k2];
        let z2_i = z_im[k2];
        let e_r = (zk_r + z2_r) * 0.5;
        let e_i = (zk_i - z2_i) * 0.5;
        let o_r = (zk_i + z2_i) * 0.5;
        let o_i = -(zk_r - z2_r) * 0.5;
        let (wr, wi) = if k < m { (twr[k], twi[k]) } else { (-1.0, 0.0) };
        out_re[k] = e_r + wr * o_r - wi * o_i;
        out_im[k] = e_i + wr * o_i + wi * o_r;
    }
}

/// Inverse packed real FFT: half spectrum (length n/2+1) -> real `out`
/// (length n). Scratch `z_re`/`z_im` length n/2.
pub fn irfft_half(
    cache: &mut FftCache,
    half_re: &[f32],
    half_im: &[f32],
    n: usize,
    z_re: &mut [f32],
    z_im: &mut [f32],
    out: &mut [f32],
) {
    let m = n / 2;
    debug_assert!(m >= 1 && half_re.len() > m && z_re.len() >= m && out.len() >= n);
    let t = cache.tables(n);
    let (twr, twi) = (&t.tw_re, &t.tw_im);
    for k in 0..m {
        let (yr, yi) = (half_re[k], half_im[k]);
        let km = m - k;
        let (br, bi) = (half_re[km], half_im[km]);
        let e_r = (yr + br) * 0.5;
        let e_i = (yi - bi) * 0.5;
        let wo_r = (yr - br) * 0.5;
        let wo_i = (yi + bi) * 0.5;
        let (wr, wi) = (twr[k], twi[k]);
        // O = WO * conj(W)
        let o_r = wo_r * wr + wo_i * wi;
        let o_i = wo_i * wr - wo_r * wi;
        z_re[k] = e_r - o_i;
        z_im[k] = e_i + o_r;
    }
    cache.fft(&mut z_re[..m], &mut z_im[..m], true);
    for i in 0..m {
        out[2 * i] = z_re[i];
        out[2 * i + 1] = z_im[i];
    }
}

/// FFT of a fixed real filter (half spectrum), computed once and reused
/// (the `convolveFftPlan` analogue). `n` is the transform size.
pub struct ConvPlan {
    pub n: usize,
    pub half_re: Vec<f32>,
    pub half_im: Vec<f32>,
    pub filter_len: usize,
}

impl ConvPlan {
    pub fn build(cache: &mut FftCache, filter: &[f32], n: usize) -> ConvPlan {
        let m = n / 2;
        let mut padded = vec![0f32; n];
        let mm = filter.len().min(n);
        padded[..mm].copy_from_slice(&filter[..mm]);
        let mut z_re = vec![0f32; m];
        let mut z_im = vec![0f32; m];
        let mut half_re = vec![0f32; m + 1];
        let mut half_im = vec![0f32; m + 1];
        rfft_forward(cache, &padded, n, &mut z_re, &mut z_im, &mut half_re, &mut half_im);
        ConvPlan {
            n,
            half_re,
            half_im,
            filter_len: filter.len(),
        }
    }
}

/// Planned real convolution via packed half-spectra. `a` may be shorter
/// than plan.n (zero-padded logically). `full_out` (length >= plan.n)
/// receives the linear convolution; returns a.len + filter_len - 1.
#[allow(clippy::too_many_arguments)]
pub fn convolve_real(
    cache: &mut FftCache,
    a: &[f32],
    plan: &ConvPlan,
    z_re: &mut [f32],
    z_im: &mut [f32],
    h_re: &mut [f32],
    h_im: &mut [f32],
    full_out: &mut [f32],
) -> usize {
    let n = plan.n;
    let m = n / 2;
    rfft_forward(cache, a, n, z_re, z_im, &mut h_re[..m + 1], &mut h_im[..m + 1]);
    for k in 0..=m {
        let (ar, ai) = (h_re[k], h_im[k]);
        h_re[k] = ar * plan.half_re[k] - ai * plan.half_im[k];
        h_im[k] = ar * plan.half_im[k] + ai * plan.half_re[k];
    }
    irfft_half(cache, &h_re[..m + 1], &h_im[..m + 1], n, &mut z_re[..m], &mut z_im[..m], full_out);
    a.len() + plan.filter_len - 1
}
