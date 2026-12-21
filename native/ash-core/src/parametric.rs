//! Parametric EQ fit ported from js/16 `buildParametricEqAsh`: 50 peaking
//! SOS sections fitted to the inverse-DF target with bound-projected
//! Levenberg–Marquardt and an analytic Jacobian (js/16 semantics verbatim;
//! scratch buffers are allocated once and reused across iterations).
//!
//! Returns the final LM cost; the impulse response (8192 taps) is written
//! to `out`.

use crate::dsp::sos_filter_f64_inplace;
use std::collections::BTreeSet;

const FS: f64 = 44100.0;
const NF: usize = 8192;
const HALF_P: usize = NF / 2 + 1;
const NUM_F: usize = 50;
const N_PAR: usize = NUM_F * 3;

fn solve_cholesky(amat: &[f64], bvec: &[f64]) -> Option<Vec<f64>> {
    let n = bvec.len();
    let mut l = amat.to_vec();
    for i in 0..n {
        for j in 0..=i {
            let mut s = l[i * n + j];
            for k in 0..j {
                s -= l[i * n + k] * l[j * n + k];
            }
            if i == j {
                if !(s > 0.0) || !s.is_finite() {
                    return None;
                }
                l[i * n + j] = s.sqrt();
            } else {
                l[i * n + j] = s / l[j * n + j];
            }
        }
        for v in l[i * n..(i + 1) * n].iter_mut().skip(i + 1) {
            *v = 0.0;
        }
    }
    let mut y = vec![0.0f64; n];
    for i in 0..n {
        let mut s = bvec[i];
        for k in 0..i {
            s -= l[i * n + k] * y[k];
        }
        y[i] = s / l[i * n + i];
    }
    let mut x = vec![0.0f64; n];
    for i in (0..n).rev() {
        let mut s = y[i];
        for k in (i + 1)..n {
            s -= l[k * n + i] * x[k];
        }
        x[i] = s / l[i * n + i];
    }
    Some(x)
}

struct Fit {
    n_fit: usize,
    target: Vec<f64>,
    z1r: Vec<f64>,
    z1i: Vec<f64>,
    z2r: Vec<f64>,
    z2i: Vec<f64>,
}

impl Fit {
    fn eval_resp(&self, pp: &[f64], want_jac: bool, resp: &mut [f64], jac: &mut [f64]) {
        for v in resp.iter_mut() {
            *v = 0.0;
        }
        if want_jac {
            for v in jac.iter_mut() {
                *v = 0.0;
            }
        }
        let c20 = 20.0 / std::f64::consts::LN_10;
        for k in 0..NUM_F {
            let f0 = pp[k * 3].exp();
            let gain = pp[k * 3 + 1];
            let q = pp[k * 3 + 2].exp();
            let a_gain = 10.0f64.powf(gain / 40.0);
            let w0 = 2.0 * std::f64::consts::PI * f0 / FS;
            let (sin_w0, cos_w0) = w0.sin_cos();
            let alpha = sin_w0 / (2.0 * q);
            let b0 = 1.0 + alpha * a_gain;
            let b1 = -2.0 * cos_w0;
            let b2 = 1.0 - alpha * a_gain;
            let a0 = 1.0 + alpha / a_gain;
            let a1 = -2.0 * cos_w0;
            let a2 = 1.0 - alpha / a_gain;
            let dw = 2.0 * std::f64::consts::PI / FS;
            let da = a_gain * std::f64::consts::LN_10 / 40.0;
            let dalpha_f = (cos_w0 / (2.0 * q)) * dw;
            let dcos_f = -sin_w0 * dw;
            let dalpha_q = -alpha / q;
            let derivs: [[f64; 6]; 3] = [
                [dalpha_f * a_gain, -2.0 * dcos_f, -dalpha_f * a_gain, dalpha_f / a_gain, -2.0 * dcos_f, -dalpha_f / a_gain],
                [alpha * da, 0.0, -alpha * da, (-alpha * da) / (a_gain * a_gain), 0.0, (alpha * da) / (a_gain * a_gain)],
                [dalpha_q * a_gain, 0.0, -dalpha_q * a_gain, dalpha_q / a_gain, 0.0, -dalpha_q / a_gain],
            ];
            for i in 0..self.n_fit {
                let nr = b0 + b1 * self.z1r[i] + b2 * self.z2r[i];
                let ni = b1 * self.z1i[i] + b2 * self.z2i[i];
                let dr = a0 + a1 * self.z1r[i] + a2 * self.z2r[i];
                let di = a1 * self.z1i[i] + a2 * self.z2i[i];
                let dd = dr * dr + di * di;
                let hr = (nr * dr + ni * di) / dd;
                let hi = (ni * dr - nr * di) / dd;
                let mag = hr.hypot(hi);
                resp[i] += 20.0 * (mag + 1e-12).log10();
                if want_jac {
                    let nn = nr * nr + ni * ni;
                    let fac = c20 * (mag / (mag + 1e-12));
                    for qd in 0..3 {
                        let dv = &derivs[qd];
                        let npr = dv[0] + dv[1] * self.z1r[i] + dv[2] * self.z2r[i];
                        let npi = dv[1] * self.z1i[i] + dv[2] * self.z2i[i];
                        let dpr = dv[3] + dv[4] * self.z1r[i] + dv[5] * self.z2r[i];
                        let dpi = dv[4] * self.z1i[i] + dv[5] * self.z2i[i];
                        let dre = (npr * nr + npi * ni) / nn - (dpr * dr + dpi * di) / dd;
                        let chain = if qd == 0 {
                            f0
                        } else if qd == 2 {
                            q
                        } else {
                            1.0
                        };
                        jac[i * N_PAR + k * 3 + qd] = fac * dre * chain;
                    }
                }
            }
        }
    }
}

fn make_fit(half_mag_inv: &[f64], low_hz: f64, high_hz: f64) -> (Fit, Vec<f64>, Vec<f64>, Vec<f64>) {
    let inv_len = half_mag_inv.len().max(1);
    let mut diff_db = vec![0.0f64; HALF_P];
    for i in 0..HALF_P {
        let pos = i as f64 * (inv_len - 1) as f64 / (HALF_P - 1) as f64;
        let lo = pos.floor().max(0.0) as usize;
        let hi = (lo + 1).min(inv_len - 1);
        let t = pos - lo as f64;
        let mag = (half_mag_inv[lo] * (1.0 - t) + half_mag_inv[hi] * t).max(1e-12);
        diff_db[i] = (20.0 * mag.log10()).clamp(-20.0, 20.0);
    }
    let mut fit_set = BTreeSet::new();
    let ln4096 = 4096.0f64.ln();
    for j in 0..512usize {
        let v = (ln4096 * j as f64 / 511.0).exp();
        fit_set.insert((v as usize).clamp(1, 4096));
    }
    let fit_idx: Vec<usize> = fit_set.into_iter().collect();
    let n_fit = fit_idx.len();
    let mut target = vec![0.0f64; n_fit];
    let mut z1r = vec![0.0f64; n_fit];
    let mut z1i = vec![0.0f64; n_fit];
    let mut z2r = vec![0.0f64; n_fit];
    let mut z2i = vec![0.0f64; n_fit];
    for (i, &idx) in fit_idx.iter().enumerate() {
        target[i] = diff_db[idx];
        let w = 2.0 * std::f64::consts::PI * idx as f64 / NF as f64;
        let (s1, c1) = w.sin_cos();
        let (s2, c2) = (2.0 * w).sin_cos();
        z1r[i] = c1;
        z1i[i] = -s1;
        z2r[i] = c2;
        z2i[i] = -s2;
    }
    let fit = Fit {
        n_fit,
        target,
        z1r,
        z1i,
        z2r,
        z2i,
    };
    let mut p = vec![0.0f64; N_PAR];
    let mut lo_b = vec![0.0f64; N_PAR];
    let mut hi_b = vec![0.0f64; N_PAR];
    let (ln_lo, ln_hi) = (low_hz.ln(), high_hz.ln());
    for k in 0..NUM_F {
        let f0 = (ln_lo + ((ln_hi - ln_lo) * k as f64) / (NUM_F - 1) as f64).exp();
        let pos = ((f0 * NF as f64) / FS).min((HALF_P - 1) as f64 - 0.001);
        let lo = pos.floor().max(0.0) as usize;
        let g0 = diff_db[lo] + (diff_db[lo + 1] - diff_db[lo]) * (pos - lo as f64);
        p[k * 3] = f0.ln();
        p[k * 3 + 1] = g0;
        p[k * 3 + 2] = 0.0;
        lo_b[k * 3] = ln_lo;
        hi_b[k * 3] = ln_hi;
        lo_b[k * 3 + 1] = -15.0;
        hi_b[k * 3 + 1] = 15.0;
        lo_b[k * 3 + 2] = 0.5f64.ln();
        hi_b[k * 3 + 2] = 5.0f64.ln();
    }
    (fit, p, lo_b, hi_b)
}

pub fn build_parametric_eq(half_mag_inv: &[f64], low_hz: f64, high_hz: f64, out: &mut [f32]) -> f64 {
    if half_mag_inv.is_empty() || out.is_empty() {
        return f64::INFINITY;
    }
    let (fit, mut p, lo_b, hi_b) = make_fit(half_mag_inv, low_hz, high_hz);
    let n_fit = fit.n_fit;

    // LM loop with reused scratch (no per-iteration allocations).
    let mut resp = vec![0.0f64; n_fit];
    let mut jac = vec![0.0f64; n_fit * N_PAR];
    let mut trial_resp = vec![0.0f64; n_fit];
    let mut dummy_jac: Vec<f64> = Vec::new();
    let mut r = vec![0.0f64; n_fit];
    let mut jtj = vec![0.0f64; N_PAR * N_PAR];
    let mut jtr = vec![0.0f64; N_PAR];
    let mut amat = vec![0.0f64; N_PAR * N_PAR];
    let mut neg = vec![0.0f64; N_PAR];
    let mut p_trial = vec![0.0f64; N_PAR];

    fit.eval_resp(&p, true, &mut resp, &mut jac);
    let mut cost = 0.0f64;
    for i in 0..n_fit {
        r[i] = resp[i] - fit.target[i];
        cost += r[i] * r[i];
    }
    let mut lambda = 1e-3f64;
    let mut stale = 0usize;
    for _iter in 0..250 {
        for v in jtj.iter_mut() {
            *v = 0.0;
        }
        for v in jtr.iter_mut() {
            *v = 0.0;
        }
        for i in 0..n_fit {
            let row_off = i * N_PAR;
            let ri = r[i];
            for a in 0..N_PAR {
                let ja = jac[row_off + a];
                if ja == 0.0 {
                    continue;
                }
                jtr[a] += ja * ri;
                for b in a..N_PAR {
                    jtj[a * N_PAR + b] += ja * jac[row_off + b];
                }
            }
        }
        for a in 0..N_PAR {
            for b in a..N_PAR {
                jtj[b * N_PAR + a] = jtj[a * N_PAR + b];
            }
        }
        let mut accepted = false;
        for _attempt in 0..30 {
            amat.copy_from_slice(&jtj);
            for d in 0..N_PAR {
                amat[d * N_PAR + d] += lambda * jtj[d * N_PAR + d] + 1e-12;
            }
            for d in 0..N_PAR {
                neg[d] = -jtr[d];
            }
            let delta = match solve_cholesky(&amat, &neg) {
                Some(v) => v,
                None => {
                    lambda *= 10.0;
                    continue;
                }
            };
            for d in 0..N_PAR {
                p_trial[d] = (p[d] + delta[d]).clamp(lo_b[d], hi_b[d]);
            }
            fit.eval_resp(&p_trial, false, &mut trial_resp, &mut dummy_jac);
            let mut tc = 0.0f64;
            for i in 0..n_fit {
                let e = trial_resp[i] - fit.target[i];
                tc += e * e;
            }
            if tc < cost {
                let rel = (cost - tc) / cost.max(1e-30);
                p.copy_from_slice(&p_trial);
                cost = tc;
                lambda = (lambda / 3.0).max(1e-12);
                accepted = true;
                if rel < 1e-11 {
                    stale += 1;
                } else {
                    stale = 0;
                }
                break;
            }
            lambda *= 10.0;
            if lambda > 1e13 {
                break;
            }
        }
        if !accepted {
            break;
        }
        fit.eval_resp(&p, true, &mut resp, &mut jac);
        for i in 0..n_fit {
            r[i] = resp[i] - fit.target[i];
        }
        if stale >= 3 {
            break;
        }
    }

    let mut sections = vec![0.0f64; NUM_F * 5];
    for k in 0..NUM_F {
        let f0 = p[k * 3].exp();
        let gain = p[k * 3 + 1];
        let q = p[k * 3 + 2].exp();
        let a_gain = 10.0f64.powf(gain / 40.0);
        let w0 = 2.0 * std::f64::consts::PI * f0 / FS;
        let (sin_w0, cos_w0) = w0.sin_cos();
        let alpha = sin_w0 / (2.0 * q);
        let b0 = 1.0 + alpha * a_gain;
        let b1 = -2.0 * cos_w0;
        let b2 = 1.0 - alpha * a_gain;
        let a0 = 1.0 + alpha / a_gain;
        let a1 = -2.0 * cos_w0;
        let a2 = 1.0 - alpha / a_gain;
        sections[k * 5] = b0 / a0;
        sections[k * 5 + 1] = b1 / a0;
        sections[k * 5 + 2] = b2 / a0;
        sections[k * 5 + 3] = a1 / a0;
        sections[k * 5 + 4] = a2 / a0;
    }
    let mut impulse = vec![0.0f64; NF];
    impulse[0] = 1.0;
    sos_filter_f64_inplace(&mut impulse, &sections);
    for i in 0..NF.min(out.len()) {
        out[i] = impulse[i] as f32;
    }
    cost
}
