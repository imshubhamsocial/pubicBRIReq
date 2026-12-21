//! Resident ASH synthesis session (one per worker instance).
//!
//! Mirrors the task set of js/22-ash-worker.js: SOFA upload, HRIR grid build
//! (nearest-direction + resample + LP shift), per-elevation DF dB averages,
//! FIR-256 application, LF suppression, room/LF/EQ staging, fused DF
//! calibration and post-peak scans, and capture-pair rendering. Grid rows
//! stay resident in `grid` (flat f32, layout [elev][az][ch][256]) between
//! stages — the JS worker held them as 3600 Float64 cell objects; here one
//! flat buffer per instance.
//!
//! JS-side staging that stays in JS (by design): Butterworth SOS *design*
//! (js/16, small), Kaiser resample tap *design* (js/16), min-phase FIR
//! design, spectrum leveling, and all DOM/fetch/orchestration (js/17/23).

use crate::dsp::*;
use crate::fft::*;

pub const ELEVS: usize = 25; // -60..60 step 5
pub const AZIMS: usize = 72; // 0..355 step 5
pub const HRIR: usize = 256;
pub const DF_NF: usize = 65536;
pub const DF_HALF: usize = DF_NF / 2 + 1;

fn cell_offset(ei: usize, az: usize, ch: usize) -> usize {
    ((ei * AZIMS) + az) * 2 * HRIR + ch * HRIR
}

pub struct Session {
    pub fft_cache: FftCache,
    pub fft64_cache: Fft64Cache,
    // SOFA
    sofa_fs: i32,
    n_meas: usize,
    n_recv: usize,
    ir_len: usize,
    ir_flat: Vec<f32>,
    // Sorted global measurement indices present in `ir_flat` when the IR
    // is sharded per worker (empty = full upload, identity mapping).
    ir_remap: Vec<i32>,
    positions: Vec<f32>,
    populate: usize,
    lp_sos: Vec<f64>,
    fix_kind: i32, // 0 none 1 flip 2 front_back 3 left 4 right 5 invert_el 6 back_cw 7 offset_az 8 offset_el
    fix_a: f64,
    fix_b: f64,
    // resample taps (JS-designed)
    rs_taps: Vec<f32>,
    rs_up: i64,
    rs_down: i64,
    rs_half: i64,
    // grid
    grid: Vec<f32>,
    present: [bool; ELEVS],
    // room
    room_sector: Vec<f32>, // [nsec][2][nfft]
    n_sec: usize,
    room_custom: Vec<f32>, // [4][nfft]
    fl_az: f32,
    fr_az: f32,
    room_nfft: usize,
    // LF
    lf_sub: Vec<f32>, // [2][nfft]
    lf_hp: Vec<f64>,
    lf_fb: bool,
    lf_inv_avg_b: f64,
    lf_active: bool,
    // EQ plan
    eq_re: Vec<f32>,
    eq_im: Vec<f32>,
    eq_n: usize,
    eq_len: usize,
    crop: usize,
    legacy: Vec<f64>,
    // gaussian
    smooth: Vec<f32>,
    // CTF reference matrix (sparse-direction adjustment, js/16)
    ctf_ref: Vec<f32>, // [dir][ch][samp]
    ctf_nch: usize,
    ctf_nsamp: usize,
}

impl Default for Session {
    fn default() -> Self {
        Session {
            fft_cache: FftCache::default(),
            fft64_cache: Fft64Cache::default(),
            sofa_fs: 44100,
            n_meas: 0,
            n_recv: 0,
            ir_len: 0,
            ir_flat: Vec::new(),
            ir_remap: Vec::new(),
            positions: Vec::new(),
            populate: 0,
            lp_sos: Vec::new(),
            fix_kind: 0,
            fix_a: 0.0,
            fix_b: 0.0,
            rs_taps: Vec::new(),
            rs_up: 1,
            rs_down: 1,
            rs_half: 0,
            // Lazily sized on first build_rows/set_grid: an idle worker
            // (prewarmed, never summoned) must not hold the 3.7 MB grid.
            grid: Vec::new(),
            present: [false; ELEVS],
            room_sector: Vec::new(),
            n_sec: 0,
            room_custom: Vec::new(),
            fl_az: 30.0,
            fr_az: 330.0,
            room_nfft: 0,
            lf_sub: Vec::new(),
            lf_hp: Vec::new(),
            lf_fb: false,
            lf_inv_avg_b: 1.0,
            lf_active: false,
            eq_re: Vec::new(),
            eq_im: Vec::new(),
            eq_n: 0,
            eq_len: 0,
            crop: 0,
            legacy: Vec::new(),
            smooth: Vec::new(),
            ctf_ref: Vec::new(),
            ctf_nch: 0,
            ctf_nsamp: 0,
        }
    }
}

impl Session {
    pub fn new() -> Session {
        Session::default()
    }

    /// Full reset + SOFA upload (js/22 `initSofa`).
    #[allow(clippy::too_many_arguments)]
    pub fn sofa_init(
        &mut self,
        fs: i32,
        n_meas: usize,
        n_recv: usize,
        ir_len: usize,
        ir_flat: &[f32],
        positions: &[f32],
        populate: usize,
        lp_sos: &[f64],
        fix_kind: i32,
        fix_a: f64,
        fix_b: f64,
    ) {
        *self = Session::new();
        self.sofa_fs = fs;
        self.n_meas = n_meas;
        self.n_recv = n_recv.max(1);
        self.ir_len = ir_len;
        self.ir_flat = ir_flat.to_vec();
        self.positions = positions.to_vec();
        self.populate = populate;
        self.lp_sos = lp_sos.to_vec();
        self.fix_kind = fix_kind;
        self.fix_a = fix_a;
        self.fix_b = fix_b;
    }

    /// Phase 1 of sharded SOFA upload: positions + metadata only (the IR
    /// subset follows once this worker reports its needed measurements).
    #[allow(clippy::too_many_arguments)]
    pub fn sofa_init_positions(
        &mut self,
        fs: i32,
        n_meas: usize,
        n_recv: usize,
        ir_len: usize,
        positions: &[f32],
        populate: usize,
        lp_sos: &[f64],
        fix_kind: i32,
        fix_a: f64,
        fix_b: f64,
    ) {
        *self = Session::new();
        self.sofa_fs = fs;
        self.n_meas = n_meas;
        self.n_recv = n_recv.max(1);
        self.ir_len = ir_len;
        self.positions = positions.to_vec();
        self.populate = populate;
        self.lp_sos = lp_sos.to_vec();
        self.fix_kind = fix_kind;
        self.fix_a = fix_a;
        self.fix_b = fix_b;
    }

    /// Phase 2: install this worker's IR subset (`flat` layout
    /// [subset_meas][receiver][ir_len]) + sorted global-index remap.
    pub fn set_ir_subset(&mut self, flat: &[f32], remap: &[i32]) {
        self.ir_flat = flat.to_vec();
        self.ir_remap = remap.to_vec();
    }

    /// Nearest measurement index per (elevation, azimuth) cell, in
    /// argument order — lets the main thread shard the IR upload.
    pub fn nearest_rows(&self, eis: &[i32], out: &mut [i32]) {
        for (pos, &ei) in eis.iter().enumerate() {
            let elev = ei as f32 * 5.0 - 60.0;
            for az in 0..AZIMS {
                out[pos * AZIMS + az] = self.nearest(az as f32 * 5.0, elev) as i32;
            }
        }
    }

    fn map_ir_idx(&self, global_idx: usize) -> usize {
        if self.ir_remap.is_empty() {
            return global_idx;
        }
        match self.ir_remap.binary_search(&(global_idx as i32)) {
            Ok(i) => i,
            Err(i) => i.min(self.ir_remap.len() - 1),
        }
    }

    pub fn set_resample_taps(&mut self, taps: &[f32], up: i64, down: i64, half_len: i64) {
        self.rs_taps = taps.to_vec();
        self.rs_up = up;
        self.rs_down = down;
        self.rs_half = half_len;
    }

    fn nearest(&self, target_az: f32, target_el: f32) -> usize {
        let (mut t_az, mut t_el) = (target_az, target_el);
        if self.fix_kind != 0 {
            match self.fix_kind {
                1 => t_az = ((-t_az) % 360.0 + 360.0) % 360.0,
                2 => t_az = (t_az + 180.0) % 360.0,
                3 => t_az = (t_az + 90.0) % 360.0,
                4 => t_az = (((t_az - 90.0) % 360.0) + 360.0) % 360.0,
                5 => t_el = -t_el,
                6 => t_az = (((t_az + 180.0) % 360.0) + 360.0) % 360.0,
                7 => t_az = (((t_az + self.fix_a as f32) % 360.0) + 360.0) % 360.0,
                8 => t_el += self.fix_b as f32,
                _ => {}
            }
            t_el = t_el.clamp(-90.0, 90.0);
        }
        let mut best_idx = 0usize;
        let mut best_dist = f32::INFINITY;
        for i in 0..self.n_meas {
            let d_az = self.positions[i * 3] - t_az;
            let d_el = self.positions[i * 3 + 1] - t_el;
            let dist = (d_el * d_el + d_az * d_az).sqrt();
            if dist < best_dist {
                best_dist = dist;
                best_idx = i;
            }
        }
        best_idx
    }

    /// Prepare one SOFA source pair exactly like js/22 `ashWPrepareIdx`:
    /// extract receivers, resample to 44.1k if needed, LP-shift SOS, then
    /// peak-align. Returns (chans, shift).
    fn prepare_idx(&self, idx: usize) -> ([Vec<f32>; 2], i32) {
        let mut chans: [Vec<f32>; 2] = [Vec::new(), Vec::new()];
        let local_idx = self.map_ir_idx(idx);
        for c in 0..2 {
            let rec = c.min(self.n_recv - 1);
            let base = (local_idx * self.n_recv + rec) * self.ir_len;
            let raw = &self.ir_flat[base..base + self.ir_len];
            if self.sofa_fs != 44100 && !self.rs_taps.is_empty() {
                let n_in = raw.len() as i64;
                let n_out = (n_in * self.rs_up / self.rs_down
                    + if (n_in * self.rs_up) % self.rs_down != 0 { 1 } else { 0 }) as usize;
                let mut out = vec![0f32; n_out];
                if n_out > 0 {
                    resample_poly(raw, &self.rs_taps, self.rs_up, self.rs_down, self.rs_half, &mut out);
                }
                chans[c] = out;
            } else {
                chans[c] = raw.to_vec();
            }
        }
        // The LP-shift filter is ONLY for peak detection (js/22
        // ashWPrepareIdx): the stored chans stay unfiltered.
        let mut lp_chans: [Vec<f32>; 2] = [Vec::new(), Vec::new()];
        for c in 0..2 {
            lp_chans[c] = chans[c].clone();
            if !self.lp_sos.is_empty() {
                sos_filter_inplace(&mut lp_chans[c], &self.lp_sos, None);
            }
        }
        let mut earliest = usize::MAX;
        for arr in lp_chans.iter() {
            let mut bi = 0usize;
            for i in 1..arr.len() {
                if arr[i] > arr[bi] {
                    bi = i;
                }
            }
            if bi < earliest {
                earliest = bi;
            }
        }
        let prep_target = 58usize.min(chans[0].len().min(chans[1].len()).saturating_sub(1));
        (chans, prep_target as i32 - earliest as i32)
    }

    /// js/22 `buildRows` for the given elevation indices. `nearest_out`
    /// receives elevIndices.len()*72 entries in argument order.
    pub fn build_rows(&mut self, eis: &[i32], nearest_out: &mut [i32]) {
        let full = ELEVS * AZIMS * 2 * HRIR;
        if self.grid.len() != full {
            self.grid.resize(full, 0.0);
        }
        for &ei in eis {
            let ei = ei as usize;
            let row_base = ei * AZIMS * 2 * HRIR;
            for v in &mut self.grid[row_base..row_base + AZIMS * 2 * HRIR] {
                *v = 0.0;
            }
        }
        for (pos, &ei_raw) in eis.iter().enumerate() {
            let ei = ei_raw as usize;
            let elev = (ei as f32) * 5.0 - 60.0;
            for az in 0..AZIMS {
                let idx = self.nearest(az as f32 * 5.0, elev);
                nearest_out[pos * AZIMS + az] = idx as i32;
                let (chans, shift) = self.prepare_idx(idx);
                let copy_n = self.populate.min(chans[0].len()).min(HRIR);
                for c in 0..2 {
                    let off = cell_offset(ei, az, c);
                    for i in 0..copy_n {
                        let s_idx = i as i32 - shift;
                        let v = if s_idx >= 0 && (s_idx as usize) < chans[c].len() {
                            chans[c][s_idx as usize]
                        } else {
                            0.0
                        };
                        self.grid[off + i] = v;
                    }
                }
            }
            self.present[ei] = true;
        }
    }

    pub fn present_eis(&self) -> Vec<i32> {
        (0..ELEVS)
            .filter(|&ei| self.present[ei])
            .map(|ei| ei as i32)
            .collect()
    }

    /// Copy owned rows (argument order) into `out` (collectRows).
    pub fn collect_rows(&self, eis: &[i32], out: &mut [f32]) {
        let per = AZIMS * 2 * HRIR;
        for (pos, &ei) in eis.iter().enumerate() {
            let ei = ei as usize;
            out[pos * per..(pos + 1) * per]
                .copy_from_slice(&self.grid[ei * per..(ei + 1) * per]);
        }
    }

    pub fn scale_rows(&mut self, factor: f32) {
        for ei in 0..ELEVS {
            if !self.present[ei] {
                continue;
            }
            let base = ei * AZIMS * 2 * HRIR;
            for v in &mut self.grid[base..base + AZIMS * 2 * HRIR] {
                *v *= factor;
            }
        }
    }

    /// js/22 `forceSymmetry` (per-assignment snapshot semantics).
    pub fn force_symmetry(&mut self, mirror_left: bool) {
        let mut tmp = [0f32; HRIR];
        for ei in 0..ELEVS {
            if !self.present[ei] {
                continue;
            }
            for azim in 0..AZIMS {
                let active = if mirror_left {
                    azim <= AZIMS / 2
                } else {
                    azim >= AZIMS / 2 || azim == 0
                };
                if !active {
                    continue;
                }
                let mut az_mirror = AZIMS - azim;
                if az_mirror == AZIMS {
                    az_mirror = 0;
                }
                for chan in 0..2 {
                    let (src_ch, dst_ch) = if chan == 0 { (1usize, 0usize) } else { (0usize, 1usize) };
                    let src_off = cell_offset(ei, az_mirror, src_ch);
                    tmp.copy_from_slice(&self.grid[src_off..src_off + HRIR]);
                    let dst_off = cell_offset(ei, azim, dst_ch);
                    self.grid[dst_off..dst_off + HRIR].copy_from_slice(&tmp);
                }
            }
        }
    }

    /// js/22 `dfEqRows`: per-elevation dB-mean magnitude (rFFT 65536).
    /// `out` layout [n_eis][DF_HALF].
    pub fn df_eq_rows(&mut self, eis: &[i32], out: &mut [f32]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let m = DF_NF / 2;
        let mut z_re = vec![0f32; m];
        let mut z_im = vec![0f32; m];
        let mut h_re = vec![0f32; DF_HALF];
        let mut h_im = vec![0f32; DF_HALF];
        let mut sum_db = vec![0.0f64; DF_HALF];
        for (pos, &ei) in eis.iter().enumerate() {
            let ei = ei as usize;
            for v in sum_db.iter_mut() {
                *v = 0.0;
            }
            let mut count = 0usize;
            for az in 0..AZIMS {
                for ch in 0..2 {
                    let off = cell_offset(ei, az, ch);
                    let mut cell = [0f32; HRIR];
                    cell.copy_from_slice(&self.grid[off..off + HRIR]);
                    rfft_forward(&mut cache, &cell, DF_NF, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
                    for b in 0..DF_HALF {
                        let mag = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
                        sum_db[b] += mag_to_db(mag);
                    }
                    count += 1;
                }
            }
            let seg = &mut out[pos * DF_HALF..(pos + 1) * DF_HALF];
            if count > 0 {
                for b in 0..DF_HALF {
                    seg[b] = (sum_db[b] / count as f64) as f32;
                }
            } else {
                for v in seg.iter_mut() {
                    *v = 0.0;
                }
            }
        }
        self.fft_cache = cache;
    }

    /// js/22 `applyFir256`: planned FFT convolution per cell, keep first 256.
    pub fn apply_fir256(&mut self, fir: &[f32], eis: &[i32]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let plan_n = next_pow2(HRIR + fir.len() - 1);
        let plan = ConvPlan::build(&mut cache, fir, plan_n);
        let m = plan_n / 2;
        let mut z_re = vec![0f32; m.max(1)];
        let mut z_im = vec![0f32; m.max(1)];
        let mut h_re = vec![0f32; m + 1];
        let mut h_im = vec![0f32; m + 1];
        let mut full = vec![0f32; plan_n];
        let keep = HRIR.min(HRIR + fir.len() - 1);
        for &ei in eis {
            let ei = ei as usize;
            for az in 0..AZIMS {
                for ch in 0..2 {
                    let off = cell_offset(ei, az, ch);
                    let mut cell = [0f32; HRIR];
                    cell.copy_from_slice(&self.grid[off..off + HRIR]);
                    convolve_real(&mut cache, &cell, &plan, &mut z_re, &mut z_im, &mut h_re, &mut h_im, &mut full);
                    self.grid[off..off + keep].copy_from_slice(&full[..keep]);
                }
            }
        }
        self.fft_cache = cache;
    }

    /// js/22 `applyLfSuppression` (SOS pre-designed by the JS glue:
    /// zero-phase = halved-order filtfilt, else direct sosfilt).
    pub fn apply_lf_suppression(&mut self, sos: &[f64], zero_phase: bool, eis: &[i32]) {
        if sos.is_empty() {
            return;
        }
        let mut tmp = vec![0f32; HRIR];
        let mut scratch: Vec<f32> = Vec::new();
        for &ei in eis {
            let ei = ei as usize;
            for az in 0..AZIMS {
                for ch in 0..2 {
                    let off = cell_offset(ei, az, ch);
                    tmp.copy_from_slice(&self.grid[off..off + HRIR]);
                    if zero_phase {
                        sos_filtfilt_inplace(&mut tmp, sos, &mut scratch);
                    } else {
                        sos_filter_inplace(&mut tmp, sos, None);
                    }
                    self.grid[off..off + HRIR].copy_from_slice(&tmp);
                }
            }
        }
    }

    pub fn set_room(&mut self, sector: &[f32], n_sec: usize, custom: &[f32], fl_az: f32, fr_az: f32, nfft: usize) {
        self.room_sector = sector.to_vec();
        self.n_sec = n_sec;
        self.room_custom = custom.to_vec();
        self.fl_az = fl_az;
        self.fr_az = fr_az;
        self.room_nfft = nfft;
    }

    /// sub: [2][nfft] packed (empty when inactive). hp: flat f64 SOS.
    pub fn set_lf(&mut self, sub: &[f32], hp: &[f64], fb: bool, inv_avg_b: f64, active: bool) {
        self.lf_sub = sub.to_vec();
        self.lf_hp = hp.to_vec();
        self.lf_fb = fb;
        self.lf_inv_avg_b = inv_avg_b;
        self.lf_active = active;
    }

    pub fn set_eq(&mut self, eq: &[f32], crop: usize, legacy: &[f64]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let plan_n = next_pow2(crop + eq.len().saturating_sub(1).max(1)).max(2);
        let plan = ConvPlan::build(&mut cache, eq, plan_n);
        self.eq_re = plan.half_re;
        self.eq_im = plan.half_im;
        self.eq_n = plan_n;
        self.eq_len = eq.len();
        self.crop = crop;
        self.legacy = legacy.to_vec();
        self.fft_cache = cache;
    }

    /// Replicate the full main-thread grid (after scale/symmetry) into this
    /// worker so DF calibration can be tiled by direction across ALL
    /// workers instead of elevation-owner only. Layout [ei][az][ch][256].
    pub fn set_grid(&mut self, flat: &[f32]) {
        let full = ELEVS * AZIMS * 2 * HRIR;
        if flat.len() == full {
            if self.grid.len() != full {
                self.grid.resize(full, 0.0);
            }
            self.grid.copy_from_slice(flat);
            self.present = [true; ELEVS];
        }
    }

    /// One (elevation, azimuth-range) tile of df_calib: raw dB partial sums
    /// (NO division) into `out` (DF_HALF). Caller combines tiles in
    /// azimuth order and divides by the total count.
    pub fn df_calib_range(&mut self, ei: usize, az0: usize, az1: usize, out: &mut [f32]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let nfft = self.room_nfft;
        let mut sig_l = vec![0f32; nfft];
        let mut sig_r = vec![0f32; nfft];
        let mut z_re = vec![0f32; DF_NF / 2];
        let mut z_im = vec![0f32; DF_NF / 2];
        let mut h_re = vec![0f32; DF_HALF];
        let mut h_im = vec![0f32; DF_HALF];
        let mut scratch: Vec<f32> = Vec::new();
        let mut sum_db = vec![0.0f64; DF_HALF];
        for az in az0..az1.min(AZIMS) {
            let az_deg = (az * 5) as f32;
            let off_l = cell_offset(ei, az, 0);
            let off_r = cell_offset(ei, az, 1);
            let mut cell_l = [0f32; HRIR];
            let mut cell_r = [0f32; HRIR];
            cell_l.copy_from_slice(&self.grid[off_l..off_l + HRIR]);
            cell_r.copy_from_slice(&self.grid[off_r..off_r + HRIR]);
            self.build_pair_cells(&cell_l, &cell_r, az_deg, &mut sig_l, &mut sig_r);
            for ear in 0..2 {
                if ear == 0 {
                    self.apply_lf(&mut sig_l, 0, &mut scratch);
                } else {
                    self.apply_lf(&mut sig_r, 1, &mut scratch);
                }
                let sig = if ear == 0 { &sig_l } else { &sig_r };
                let m = DF_NF.min(sig.len());
                rfft_forward(&mut cache, &sig[..m], DF_NF, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
                for b in 0..DF_HALF {
                    let mag = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
                    sum_db[b] += mag_to_db(mag);
                }
            }
        }
        for b in 0..DF_HALF {
            out[b] = sum_db[b] as f32;
        }
        self.fft_cache = cache;
    }

    /// js/16 `subBrirAlignAsh`: level the sub against its 20–170 Hz band,
    /// pick polarity/shift maximizing the post-LP peak-to-peak envelope,
    /// then roll both channels (shared shift+polarity). `sub`/`out` are
    /// packed [2][nfft]; `lp_sos` is the JS-designed halved-order LP.
    pub fn align_sub_brir(
        &mut self,
        sub: &[f32],
        brir_sample: &[f32],
        lp_sos: &[f64],
        f_crossover: f64,
        nfft: usize,
        out: &mut [f32],
    ) {
        let fs = 44100.0f64;
        let shift_quota = ((1.05 * fs) / f_crossover / 2.0) as i64;
        // JS Math.floor((-quota/2)/10)*10 / Math.ceil((quota/2)/10)*10
        // (float division before rounding — quota/2 is NOT integer division).
        let min_shift = (-(shift_quota as f64) / 2.0 / 10.0).floor() as i64 * 10;
        let max_shift = ((shift_quota as f64) / 2.0 / 10.0).ceil() as i64 * 10;
        let peak_window = ((fs / f_crossover) * 0.95) as usize;
        if nfft == 0 || sub.len() < 2 * nfft || out.len() < 2 * nfft {
            return;
        }
        let mut work: Vec<f32> = sub[..2 * nfft].to_vec();
        // Band level from sub ch0.
        let mut cache = std::mem::take(&mut self.fft_cache);
        let m = nfft / 2;
        let mut z_re = vec![0f32; m.max(1)];
        let mut z_im = vec![0f32; m.max(1)];
        let mut h_re = vec![0f32; m + 1];
        let mut h_im = vec![0f32; m + 1];
        rfft_forward(&mut cache, &work[..nfft], nfft, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
        let fb0 = ((20.0 * nfft as f64 / fs) as usize).min(m + 1);
        let fb1 = ((170.0 * nfft as f64 / fs) as usize).min(m + 1);
        let (mut sum_s, mut cnt_s) = (0.0f64, 0usize);
        for b in fb0..fb1 {
            sum_s += (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt() as f64;
            cnt_s += 1;
        }
        let avg_mag = if cnt_s > 0 { sum_s / cnt_s as f64 } else { 0.0 };
        if avg_mag != 0.0 {
            let g = avg_mag as f32;
            for v in work.iter_mut() {
                *v /= g;
            }
        }
        let mut brir_lp: Vec<f32> = brir_sample[..nfft.min(brir_sample.len())].to_vec();
        brir_lp.resize(nfft, 0.0);
        let mut sub_lp: Vec<f32> = work[..nfft].to_vec();
        let mut scratch: Vec<f32> = Vec::new();
        sos_filtfilt_inplace(&mut brir_lp, lp_sos, &mut scratch);
        sos_filtfilt_inplace(&mut sub_lp, lp_sos, &mut scratch);
        self.fft_cache = cache;

        let n = nfft as i64;
        let eval_align = |pol: f64| -> (f64, i64) {
            let mut best_overall = f64::NEG_INFINITY;
            let mut best_shift = min_shift;
            let mut sh = min_shift;
            while sh < max_shift {
                let mut best = 0.0f64;
                for hop in 0..48i64 {
                    let start = hop * 25;
                    let end = (start + peak_window as i64).min(n);
                    if end <= start {
                        continue;
                    }
                    let (mut mx, mut mn) = (f64::NEG_INFINITY, f64::INFINITY);
                    for i in start..end {
                        let si = (i - sh).rem_euclid(n);
                        let v = brir_lp[i as usize] as f64 + pol * sub_lp[si as usize] as f64;
                        if v > mx {
                            mx = v;
                        }
                        if v < mn {
                            mn = v;
                        }
                    }
                    let pp = mx - mn;
                    if pp > best {
                        best = pp;
                    }
                }
                if best > best_overall {
                    best_overall = best;
                    best_shift = sh;
                }
                sh += 10;
            }
            (best_overall, best_shift)
        };
        let (best_p, shift_p) = eval_align(1.0);
        let (best_n, shift_n) = eval_align(-1.0);
        let use_pos = best_p > best_n;
        let (chosen_shift, chosen_pol) = if use_pos {
            (shift_p, 1.0f32)
        } else {
            (shift_n, -1.0f32)
        };
        for c in 0..2 {
            let src_base = c * nfft;
            let mut rolled = vec![0f32; nfft];
            for i in 0..nfft {
                let si = (i as i64 - chosen_shift).rem_euclid(nfft as i64) as usize;
                rolled[i] = work[src_base + si] * chosen_pol;
            }
            if chosen_shift < 0 {
                let tail_start = (nfft as i64 + chosen_shift) as usize;
                for v in rolled.iter_mut().skip(tail_start) {
                    *v = 0.0;
                }
                for i in 0..30.min(nfft) {
                    let hann = 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / 59.0).cos();
                    rolled[i] *= hann as f32;
                }
            }
            out[src_base..src_base + nfft].copy_from_slice(&rolled);
        }
    }

    pub fn set_smooth(&mut self, data: &[f32]) {
        self.smooth = data.to_vec();
    }

    pub fn set_ctf_ref(&mut self, data: &[f32], nch: usize, nsamp: usize) {
        self.ctf_ref = data.to_vec();
        self.ctf_nch = nch;
        self.ctf_nsamp = nsamp;
    }

    /// Partial dB sums (no division) over the given reference-matrix dirs,
    /// all channels (js/16 `dirDb` accumulation). `out` len DF_HALF.
    pub fn ctf_db_sum_dirs(&mut self, dirs: &[i32], out: &mut [f32]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let m = DF_NF / 2;
        let mut z_re = vec![0f32; m];
        let mut z_im = vec![0f32; m];
        let mut h_re = vec![0f32; DF_HALF];
        let mut h_im = vec![0f32; DF_HALF];
        let mut sum_db = vec![0.0f64; DF_HALF];
        for &d in dirs {
            let d = d.max(0) as usize;
            for ch in 0..self.ctf_nch {
                let base = (d * self.ctf_nch + ch) * self.ctf_nsamp;
                if base + self.ctf_nsamp > self.ctf_ref.len() {
                    continue;
                }
                let seg: Vec<f32> = self.ctf_ref[base..base + self.ctf_nsamp].to_vec();
                rfft_forward(&mut cache, &seg, DF_NF, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
                for b in 0..DF_HALF {
                    let mag = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
                    sum_db[b] += mag_to_db(mag);
                }
            }
        }
        for b in 0..DF_HALF {
            out[b] = sum_db[b] as f32;
        }
        self.fft_cache = cache;
    }

    pub fn gaussian_chunk(&mut self, kernel: &[f32], start: usize, end: usize, out: &mut [f32]) {
        let radius = (kernel.len() / 2).min((kernel.len() - 1) / 2);
        let mut ext: Vec<f32> = Vec::new();
        gaussian_range(&self.smooth, kernel, radius, start, end, out, &mut ext);
    }

    // ---- fused pair processing (shared by df_calib / post_peak / pairs) ----

    fn build_pair_cells(
        &self,
        cell_l: &[f32],
        cell_r: &[f32],
        az_deg: f32,
        sig_l: &mut [f32],
        sig_r: &mut [f32],
    ) {
        let nfft = self.room_nfft;
        for v in sig_l.iter_mut() {
            *v = 0.0;
        }
        for v in sig_r.iter_mut() {
            *v = 0.0;
        }
        let m = cell_l.len().min(nfft);
        sig_l[..m].copy_from_slice(&cell_l[..m]);
        let m2 = cell_r.len().min(nfft);
        sig_r[..m2].copy_from_slice(&cell_r[..m2]);
        if self.n_sec > 0 && !self.room_sector.is_empty() {
            let sec = room_sector_idx(az_deg, self.n_sec);
            let base = sec * 2 * nfft;
            for i in 0..nfft {
                sig_l[i] += self.room_sector[base + i];
                sig_r[i] += self.room_sector[base + nfft + i];
            }
        }
        if !self.room_custom.is_empty() {
            let take_left = circ_dist_deg(az_deg, self.fl_az) <= circ_dist_deg(az_deg, self.fr_az);
            let base = if take_left { 0 } else { 2 * nfft };
            for i in 0..nfft {
                sig_l[i] += self.room_custom[base + i];
                sig_r[i] += self.room_custom[base + nfft + i];
            }
        }
    }

    fn apply_lf(&self, sig: &mut [f32], ear: usize, scratch: &mut Vec<f32>) {
        if self.lf_inv_avg_b != 1.0 {
            let g = self.lf_inv_avg_b as f32;
            for v in sig.iter_mut() {
                *v *= g;
            }
        }
        if self.lf_active {
            if self.lf_fb {
                sos_filtfilt_inplace(sig, &self.lf_hp, scratch);
            } else {
                sos_filter_inplace(sig, &self.lf_hp, None);
            }
            let nfft = self.room_nfft.max(sig.len());
            let base = ear * nfft;
            let avail = self.lf_sub.len().saturating_sub(base);
            let m = avail.min(sig.len());
            for i in 0..m {
                sig[i] += self.lf_sub[base + i];
            }
        }
    }

    /// EQ-convolve `sig[0..crop]` with the resident plan (packed real
    /// convolution); result lands in `full[0..crop]` (legacy EQ applied by
    /// caller on that slice).
    #[allow(clippy::too_many_arguments)]
    fn eq_convolve(
        &self,
        cache: &mut FftCache,
        sig: &[f32],
        z_re: &mut [f32],
        z_im: &mut [f32],
        h_re: &mut [f32],
        h_im: &mut [f32],
        full: &mut [f32],
    ) {
        let n = self.eq_n;
        debug_assert!(n >= 2 && self.eq_len >= 1);
        let m = n / 2;
        let take = self.crop.min(sig.len());
        rfft_forward(cache, &sig[..take], n, z_re, z_im, &mut h_re[..m + 1], &mut h_im[..m + 1]);
        for k in 0..=m {
            let (ar, ai) = (h_re[k], h_im[k]);
            h_re[k] = ar * self.eq_re[k] - ai * self.eq_im[k];
            h_im[k] = ar * self.eq_im[k] + ai * self.eq_re[k];
        }
        irfft_half(cache, &h_re[..m + 1], &h_im[..m + 1], n, &mut z_re[..m], &mut z_im[..m], full);
    }

    /// js/22 `dfCalib`: per-elevation fused raw-BrIr + LF + rFFT dB means.
    /// `out` layout [n_eis][DF_HALF] in argument order.
    pub fn df_calib(&mut self, eis: &[i32], out: &mut [f32]) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let nfft = self.room_nfft;
        let mut sig_l = vec![0f32; nfft];
        let mut sig_r = vec![0f32; nfft];
        let mut z_re = vec![0f32; DF_NF / 2];
        let mut z_im = vec![0f32; DF_NF / 2];
        let mut h_re = vec![0f32; DF_HALF];
        let mut h_im = vec![0f32; DF_HALF];
        let mut scratch: Vec<f32> = Vec::new();
        let mut sum_db = vec![0.0f64; DF_HALF];
        for (pos, &ei) in eis.iter().enumerate() {
            let ei = ei as usize;
            for v in sum_db.iter_mut() {
                *v = 0.0;
            }
            let mut count = 0usize;
            for az_deg in (0..360).step_by(5) {
                let az = (az_deg / 5) as usize;
                let off_l = cell_offset(ei, az, 0);
                let off_r = cell_offset(ei, az, 1);
                // copy cells out first (build_pair needs &self + &mut sigs)
                let mut cell_l = [0f32; HRIR];
                let mut cell_r = [0f32; HRIR];
                cell_l.copy_from_slice(&self.grid[off_l..off_l + HRIR]);
                cell_r.copy_from_slice(&self.grid[off_r..off_r + HRIR]);
                self.build_pair_cells(&cell_l, &cell_r, az_deg as f32, &mut sig_l, &mut sig_r);
                for ear in 0..2 {
                    if ear == 0 {
                        self.apply_lf(&mut sig_l, 0, &mut scratch);
                    } else {
                        self.apply_lf(&mut sig_r, 1, &mut scratch);
                    }
                    let sig = if ear == 0 { &sig_l } else { &sig_r };
                    let m = DF_NF.min(sig.len());
                    rfft_forward(&mut cache, &sig[..m], DF_NF, &mut z_re, &mut z_im, &mut h_re, &mut h_im);
                    for b in 0..DF_HALF {
                        let mag = (h_re[b] * h_re[b] + h_im[b] * h_im[b]).sqrt();
                        sum_db[b] += mag_to_db(mag);
                    }
                    count += 1;
                }
            }
            let seg = &mut out[pos * DF_HALF..(pos + 1) * DF_HALF];
            if count > 0 {
                for b in 0..DF_HALF {
                    seg[b] = (sum_db[b] / count as f64) as f32;
                }
            } else {
                for v in seg.iter_mut() {
                    *v = 0.0;
                }
            }
        }
        self.fft_cache = cache;
    }

    /// js/22 `postPeakBatch`: data layout per item [az_deg, L(256), R(256)].
    /// Returns the max post-EQ absolute sample over all items/ears.
    pub fn post_peak_items(&mut self, data: &[f32], n_items: usize) -> f32 {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let nfft = self.room_nfft;
        let crop = self.crop;
        let mut sig_l = vec![0f32; nfft];
        let mut sig_r = vec![0f32; nfft];
        let em = (self.eq_n / 2).max(1);
        let mut z_re = vec![0f32; em];
        let mut z_im = vec![0f32; em];
        let mut h_re = vec![0f32; em + 1];
        let mut h_im = vec![0f32; em + 1];
        let mut full = vec![0f32; self.eq_n.max(2)];
        let mut scratch: Vec<f32> = Vec::new();
        let mut peak = 0.0f32;
        let stride = 1 + 2 * HRIR;
        for it in 0..n_items {
            let base = it * stride;
            let az_deg = data[base];
            let cell_l = &data[base + 1..base + 1 + HRIR];
            let cell_r = &data[base + 1 + HRIR..base + 1 + 2 * HRIR];
            let mut cl = [0f32; HRIR];
            let mut cr = [0f32; HRIR];
            cl.copy_from_slice(cell_l);
            cr.copy_from_slice(cell_r);
            self.build_pair_cells(&cl, &cr, az_deg, &mut sig_l, &mut sig_r);
            for ear in 0..2 {
                if ear == 0 {
                    self.apply_lf(&mut sig_l, 0, &mut scratch);
                } else {
                    self.apply_lf(&mut sig_r, 1, &mut scratch);
                }
                let sig = if ear == 0 { &sig_l } else { &sig_r };
                self.eq_convolve(&mut cache, sig, &mut z_re, &mut z_im, &mut h_re, &mut h_im, &mut full);
                let seg_len = crop.min(full.len());
                if !self.legacy.is_empty() {
                    legacy_eq_inplace(&mut full[..seg_len], &self.legacy);
                }
                for i in 0..seg_len {
                    let a = full[i].abs();
                    if a > peak {
                        peak = a;
                    }
                }
            }
        }
        self.fft_cache = cache;
        peak
    }

    /// Capture pairs (js/17 captureDirs loop, worker-resident): meta layout
    /// per item [ei, az_deg, in_post_grid(0/1), pair_gain]. Output per item
    /// is [L(crop), R(crop)] scaled by export_scale*pair_gain (resampling to
    /// the export rate stays in the JS glue, as in js/17).
    pub fn compute_pairs(
        &mut self,
        meta: &[f32],
        n_items: usize,
        export_scale: f64,
        out: &mut [f32],
    ) {
        let mut cache = std::mem::take(&mut self.fft_cache);
        let nfft = self.room_nfft;
        let crop = self.crop;
        let mut sig_l = vec![0f32; nfft];
        let mut sig_r = vec![0f32; nfft];
        let em = (self.eq_n / 2).max(1);
        let mut z_re = vec![0f32; em];
        let mut z_im = vec![0f32; em];
        let mut h_re = vec![0f32; em + 1];
        let mut h_im = vec![0f32; em + 1];
        let mut full = vec![0f32; self.eq_n.max(2)];
        let mut scratch: Vec<f32> = Vec::new();
        for it in 0..n_items {
            let ei = meta[it * 4] as usize;
            let az_deg = meta[it * 4 + 1];
            let in_post = meta[it * 4 + 2] != 0.0;
            let gain = (export_scale * meta[it * 4 + 3] as f64) as f32;
            let az = ((az_deg as i32) / 5).rem_euclid(AZIMS as i32) as usize;
            let off_l = cell_offset(ei, az, 0);
            let off_r = cell_offset(ei, az, 1);
            let mut cell_l = [0f32; HRIR];
            let mut cell_r = [0f32; HRIR];
            cell_l.copy_from_slice(&self.grid[off_l..off_l + HRIR]);
            cell_r.copy_from_slice(&self.grid[off_r..off_r + HRIR]);
            self.build_pair_cells(&cell_l, &cell_r, az_deg, &mut sig_l, &mut sig_r);
            for ear in 0..2 {
                if ear == 0 {
                    self.apply_lf(&mut sig_l, 0, &mut scratch);
                } else {
                    self.apply_lf(&mut sig_r, 1, &mut scratch);
                }
                let sig = if ear == 0 { &sig_l } else { &sig_r };
                self.eq_convolve(&mut cache, sig, &mut z_re, &mut z_im, &mut h_re, &mut h_im, &mut full);
                let seg_len = crop.min(full.len());
                if !self.legacy.is_empty() {
                    legacy_eq_inplace(&mut full[..seg_len], &self.legacy);
                }
                let out_base = it * 2 * crop + ear * crop;
                if in_post {
                    for i in 0..crop {
                        out[out_base + i] = if i < seg_len { full[i] * gain } else { 0.0 };
                    }
                } else {
                    for i in 0..crop {
                        out[out_base + i] = 0.0;
                    }
                }
            }
        }
        self.fft_cache = cache;
    }
}

/// Whole-buffer reflective Gaussian smoothing via FFT convolution
/// (used for large kernels where the direct dot product dominates:
/// 32769 bins × ~1163 taps ≈ 38M MACs vs ~3 packed FFTs of 65536).
/// Equivalent linear convolution of the reflected extension with the
/// reversed kernel; valid outputs start at offset 2*radius.
pub fn gaussian_fft(cache: &mut FftCache, data: &[f32], kernel: &[f32], radius: usize, out: &mut [f32]) {
    let mut ext: Vec<f32> = Vec::new();
    gaussian_ext(data, radius, &mut ext);
    let krev: Vec<f32> = kernel.iter().rev().copied().collect();
    let total = ext.len() + krev.len() - 1;
    let n = next_pow2(total.max(2));
    let plan = ConvPlan::build(cache, &krev, n);
    let m = n / 2;
    let mut z_re = vec![0f32; m];
    let mut z_im = vec![0f32; m];
    let mut h_re = vec![0f32; m + 1];
    let mut h_im = vec![0f32; m + 1];
    let mut full = vec![0f32; n];
    convolve_real(cache, &ext, &plan, &mut z_re, &mut z_im, &mut h_re, &mut h_im, &mut full);
    let off = 2 * radius;
    let take = data.len().min(out.len()).min(full.len().saturating_sub(off));
    out[..take].copy_from_slice(&full[off..off + take]);
}
