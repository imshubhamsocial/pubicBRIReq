//! Block binaural fold for sources that can be rendered ahead of time (the
//! spatial player's decode worker): 12 speakers -> 2 ears, uniform overlap-save
//! convolution with large blocks. A block of input gives the same samples of
//! output, so it adds no delay, and one block costs one forward transform per
//! sounding speaker plus two inverse ones.
//!
//! The transform is a complex FFT of one block length: `x[n] + i x[n + block]`,
//! twisted by `e^(i pi n / 2 block)`, multiplies like the negacyclic convolution
//! of the `2 * block` real samples. What wraps around lands in the half that
//! overlap-save discards, so the sign does not matter, and there is no real-FFT
//! step to pay for. Real and imaginary parts are separate planes throughout,
//! which vectorizes without shuffles.
//!
//! Compiled into the spatial crate by `#[path]`: a dependency on this crate would
//! add its `extern "C"` exports to that binary.

/// FL FR C LFE SL SR RL RR TFL TFR TBL TBR
pub const SPEAKERS: usize = 12;
const CENTRE: usize = 2;
pub const LFE: usize = 3;
/// Partitions this far below the speaker's energy are not convolved (-120 dB).
const PRUNE: f64 = 1e-12;

/// 120 Hz Butterworth lowpass (RBJ biquad) of the LFE.
struct Lowpass {
    b: [f64; 3],
    a: [f64; 2],
    z: [f64; 2],
}

impl Lowpass {
    fn new(rate: f64) -> Self {
        let (sin, cos) = (2.0 * std::f64::consts::PI * 120.0 / rate).sin_cos();
        let alpha = sin / (2.0 * std::f64::consts::FRAC_1_SQRT_2);
        let a0 = 1.0 + alpha;
        let b = (1.0 - cos) / a0;
        Self { b: [b / 2.0, b, b / 2.0], a: [-2.0 * cos / a0, (1.0 - alpha) / a0], z: [0.0; 2] }
    }

    fn run(&mut self, x: f32) -> f32 {
        let x = f64::from(x);
        let y = self.b[0] * x + self.z[0];
        self.z[0] = self.b[1] * x - self.a[0] * y + self.z[1];
        self.z[1] = self.b[2] * x - self.a[1] * y;
        y as f32
    }

    fn idle(&self) -> bool {
        self.z.iter().all(|z| z.abs() < 1e-9)
    }
}

/// One spectrum: the real parts, then the imaginary parts.
type Spectrum = Box<[f32]>;

/// Stockham radix-4 FFT with one radix-2 stage where needed, unnormalized.
struct Fft {
    /// Per radix-4 stage of `m` butterflies: cos and sin of 1, 2 and 3 steps.
    stages: Vec<(usize, Vec<f32>)>,
    scratch: Vec<f32>,
}

impl Fft {
    fn new(points: usize) -> Self {
        assert!(points.is_power_of_two());
        let mut stages = Vec::new();
        let mut n = points;
        while n >= 4 {
            let m = n / 4;
            let angle = |k: usize, p: usize| -std::f64::consts::TAU * (k * p) as f64 / n as f64;
            let table = |k: usize| {
                (0..m).map(move |p| angle(k, p).cos() as f32).chain((0..m).map(move |p| angle(k, p).sin() as f32))
            };
            stages.push((m, (1..4).flat_map(table).collect()));
            n = m;
        }
        Self { stages, scratch: vec![0.0; 2 * points] }
    }

    /// `e^(-2 pi i k n / points)`; swap `re` and `im` for the inverse.
    fn run(&mut self, re: &mut [f32], im: &mut [f32]) {
        let points = re.len();
        let (sr, si) = self.scratch.split_at_mut(points);
        let mut stride = 1;
        let mut swapped = false;
        for (m, twiddles) in &self.stages {
            if swapped {
                radix_four(sr, si, re, im, *m, stride, twiddles);
            } else {
                radix_four(re, im, sr, si, *m, stride, twiddles);
            }
            swapped = !swapped;
            stride *= 4;
        }
        if stride < points {
            if swapped {
                radix_two(sr, si, re, im);
            } else {
                radix_two(re, im, sr, si);
            }
            swapped = !swapped;
        }
        if swapped {
            re.copy_from_slice(sr);
            im.copy_from_slice(si);
        }
    }
}

fn radix_two(xr: &[f32], xi: &[f32], yr: &mut [f32], yi: &mut [f32]) {
    for (x, y) in [(xr, yr), (xi, yi)] {
        let (a, b) = x.split_at(x.len() / 2);
        let (sum, difference) = y.split_at_mut(a.len());
        for (((a, b), s), d) in a.iter().zip(b).zip(sum).zip(difference) {
            *s = a + b;
            *d = a - b;
        }
    }
}

#[inline(always)]
fn quarters(x: &[f32], n: usize) -> [&[f32]; 4] {
    std::array::from_fn(|k| &x[k * n..][..n])
}

#[inline(always)]
fn quarters_mut(x: &mut [f32], n: usize) -> [&mut [f32]; 4] {
    let (a, x) = x.split_at_mut(n);
    let (b, x) = x.split_at_mut(n);
    let (c, x) = x.split_at_mut(n);
    [a, b, c, &mut x[..n]]
}

/// The four outputs of one butterfly, before their twiddles.
#[inline(always)]
fn butterfly(r: [f32; 4], i: [f32; 4]) -> ([f32; 4], [f32; 4]) {
    let (acr, aci, amr, ami) = (r[0] + r[2], i[0] + i[2], r[0] - r[2], i[0] - i[2]);
    let (bdr, bdi, bmr, bmi) = (r[1] + r[3], i[1] + i[3], r[1] - r[3], i[1] - i[3]);
    ([acr + bdr, amr + bmi, acr - bdr, amr - bmi], [aci + bdi, ami - bmr, aci - bdi, ami + bmr])
}

fn radix_four(xr: &[f32], xi: &[f32], yr: &mut [f32], yi: &mut [f32], m: usize, stride: usize, twiddles: &[f32]) {
    let quarter = m * stride;
    let ([ar, br, cr, dr], [ai, bi, ci, di]) = (quarters(xr, quarter), quarters(xi, quarter));
    let w: [&[f32]; 6] = std::array::from_fn(|k| &twiddles[k * m..][..m]);
    if stride == 1 {
        // One butterfly after the other: groups of four across, then transposed.
        let groups = yr.chunks_exact_mut(16).zip(yi.chunks_exact_mut(16));
        for (g, (yr, yi)) in groups.enumerate() {
            let (mut ur, mut ui) = ([[0.0f32; 4]; 4], [[0.0f32; 4]; 4]);
            let at = |x: &[f32]| -> [f32; 4] { x[4 * g..4 * g + 4].try_into().expect("four") };
            let (ar, br, cr, dr) = (at(ar), at(br), at(cr), at(dr));
            let (ai, bi, ci, di) = (at(ai), at(bi), at(ci), at(di));
            let w = w.map(at);
            for q in 0..4 {
                let (r, i) = butterfly([ar[q], br[q], cr[q], dr[q]], [ai[q], bi[q], ci[q], di[q]]);
                (ur[0][q], ui[0][q]) = (r[0], i[0]);
                for k in 1..4 {
                    let (c, s) = (w[2 * k - 2][q], w[2 * k - 1][q]);
                    ur[k][q] = r[k] * c - i[k] * s;
                    ui[k][q] = r[k] * s + i[k] * c;
                }
            }
            for q in 0..4 {
                for k in 0..4 {
                    yr[4 * q + k] = ur[k][q];
                    yi[4 * q + k] = ui[k][q];
                }
            }
        }
        return;
    }
    let outputs = yr.chunks_exact_mut(4 * stride).zip(yi.chunks_exact_mut(4 * stride));
    for (p, (yr, yi)) in outputs.enumerate() {
        let w = w.map(|w| w[p]);
        let (from, to) = (p * stride, (p + 1) * stride);
        let (ar, br, cr, dr) = (&ar[from..to], &br[from..to], &cr[from..to], &dr[from..to]);
        let (ai, bi, ci, di) = (&ai[from..to], &bi[from..to], &ci[from..to], &di[from..to]);
        let ([r0, r1, r2, r3], [i0, i1, i2, i3]) = (quarters_mut(yr, stride), quarters_mut(yi, stride));
        for q in 0..stride {
            let (r, i) = butterfly([ar[q], br[q], cr[q], dr[q]], [ai[q], bi[q], ci[q], di[q]]);
            (r0[q], i0[q]) = (r[0], i[0]);
            (r1[q], i1[q]) = (r[1] * w[0] - i[1] * w[1], r[1] * w[1] + i[1] * w[0]);
            (r2[q], i2[q]) = (r[2] * w[2] - i[2] * w[3], r[2] * w[3] + i[2] * w[2]);
            (r3[q], i3[q]) = (r[3] * w[4] - i[3] * w[5], r[3] * w[5] + i[3] * w[4]);
        }
    }
}

/// The transform described at the top of this file.
struct Transform {
    fft: Fft,
    /// `e^(-i pi n / 2 block)`: cosines, then sines.
    twist: Vec<f32>,
}

impl Transform {
    fn new(block: usize) -> Self {
        let angle = |n: usize| -std::f64::consts::PI * n as f64 / (2 * block) as f64;
        let twist = (0..block).map(|n| angle(n).cos() as f32).chain((0..block).map(|n| angle(n).sin() as f32));
        Self { fft: Fft::new(block), twist: twist.collect() }
    }

    /// `2 * block` samples to a spectrum.
    fn forward(&mut self, time: &[f32], spectrum: &mut [f32]) {
        let block = time.len() / 2;
        let (first, second) = time.split_at(block);
        let (cos, sin) = self.twist.split_at(block);
        let (re, im) = spectrum.split_at_mut(block);
        for n in 0..block {
            // The twist conjugated, to go with the conjugate placement below.
            re[n] = first[n] * cos[n] + second[n] * sin[n];
            im[n] = first[n] * sin[n] - second[n] * cos[n];
        }
        self.fft.run(re, im);
    }

    /// The second half of the samples; the spectrum is used up.
    fn inverse(&mut self, spectrum: &mut [f32], out: &mut [f32]) {
        let block = out.len();
        let (re, im) = spectrum.split_at_mut(block);
        self.fft.run(im, re);
        let (cos, sin) = self.twist.split_at(block);
        for n in 0..block {
            out[n] = re[n] * sin[n] - im[n] * cos[n];
        }
    }
}

/// `acc += x * h`, bin by bin.
#[inline]
fn multiply_add(acc: &mut [f32], x: &[f32], h: &[f32]) {
    let bins = acc.len() / 2;
    let (ar, ai) = acc.split_at_mut(bins);
    let (xr, xi) = x.split_at(bins);
    let (hr, hi) = h.split_at(bins);
    let (hr, hi, xi, ai) = (&hr[..bins], &hi[..bins], &xi[..bins], &mut ai[..bins]);
    for k in 0..bins {
        ar[k] += xr[k] * hr[k] - xi[k] * hi[k];
        ai[k] += xr[k] * hi[k] + xi[k] * hr[k];
    }
}

struct Speaker {
    /// Per ear, the partitions worth convolving and their delay in blocks.
    ears: [Vec<(usize, Spectrum)>; 2],
    /// Input spectra, a ring over blocks; `false` where the block was silent.
    history: Vec<(bool, Spectrum)>,
    /// The previous block, then the current one.
    window: Vec<f32>,
    gain: f32,
}

pub struct Fold {
    block: usize,
    transform: Transform,
    speakers: Vec<Speaker>,
    targets: [f32; SPEAKERS],
    lfe_gain: f32,
    lowpass: Lowpass,
    at: usize,
    partitions: usize,
    acc: Spectrum,
}

impl Fold {
    /// `irs` holds, per speaker, `taps` samples for the left ear and then the
    /// right one. Each speaker's pair is scaled to unit energy. The LFE has no
    /// position: it goes to the centre speaker, whose pair it would share.
    pub fn new(block: usize, rate: f64, irs: &[f32], taps: usize) -> Result<Self, String> {
        Self::read(block, rate, irs.len(), taps, |at, pair| pair.copy_from_slice(&irs[at..][..pair.len()]))
    }

    /// `new` for `samples` that `copy` hands over in parts: it fills a slice with
    /// those from an index on.
    pub fn read(block: usize, rate: f64, samples: usize, taps: usize, copy: impl Fn(usize, &mut [f32])) -> Result<Self, String> {
        if taps == 0 || samples != SPEAKERS * 2 * taps {
            return Err(format!("The speaker set needs {} samples, not {samples}.", SPEAKERS * 2 * taps));
        }
        let mut pair = vec![0.0; 2 * taps];
        let mut transform = Transform::new(block);
        let empty = || vec![0.0f32; 2 * block].into_boxed_slice();
        let mut time = vec![0.0; 2 * block];
        let mut partitions = 1;
        let mut speakers = Vec::with_capacity(SPEAKERS);
        for index in 0..SPEAKERS {
            copy(index * 2 * taps, &mut pair);
            if pair.iter().any(|v| !v.is_finite()) {
                return Err("The speaker set has non-finite samples.".into());
            }
            let energy: f64 = pair.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
            if index != LFE && energy < 1e-20 {
                return Err(format!("Speaker {index} of the set is silent."));
            }
            // The inverse transform is unnormalized.
            let scale = 1.0 / energy.max(1e-20).sqrt() / block as f64;
            let mut ears = [Vec::new(), Vec::new()];
            for (ear, ir) in ears.iter_mut().zip(pair.chunks_exact(taps)) {
                if index == LFE {
                    break;
                }
                for (delay, part) in ir.chunks(block).enumerate() {
                    if part.iter().map(|&v| f64::from(v) * f64::from(v)).sum::<f64>() <= energy * PRUNE {
                        continue;
                    }
                    time.fill(0.0);
                    for (t, &v) in time.iter_mut().zip(part) {
                        *t = (f64::from(v) * scale) as f32;
                    }
                    let mut spectrum = empty();
                    transform.forward(&time, &mut spectrum);
                    partitions = partitions.max(delay + 1);
                    ear.push((delay, spectrum));
                }
            }
            speakers.push(Speaker { ears, history: Vec::new(), window: Vec::new(), gain: 0.0 });
        }
        for speaker in speakers.iter_mut().enumerate().filter(|(i, _)| *i != LFE).map(|(_, s)| s) {
            speaker.history = (0..partitions).map(|_| (false, empty())).collect();
            speaker.window = vec![0.0; 2 * block];
        }
        Ok(Self {
            block,
            transform,
            speakers,
            targets: [1.0; SPEAKERS],
            lfe_gain: 0.0,
            lowpass: Lowpass::new(rate),
            at: 0,
            partitions,
            acc: empty(),
        })
    }

    pub fn block(&self) -> usize {
        self.block
    }

    /// Length of the response in blocks: what is left to hear after the input ends.
    pub fn partitions(&self) -> usize {
        self.partitions
    }

    /// Linear gains, reached by a ramp over the next block.
    pub fn set_gains(&mut self, gains: [f32; SPEAKERS]) {
        self.targets = gains;
    }

    /// Forget the past (a seek or another track). Gains apply at once.
    pub fn reset(&mut self) {
        for (speaker, &target) in self.speakers.iter_mut().zip(&self.targets) {
            speaker.history.iter_mut().for_each(|(sounding, _)| *sounding = false);
            speaker.window.fill(0.0);
            speaker.gain = target;
        }
        self.lfe_gain = self.targets[LFE];
        self.lowpass.z = [0.0; 2];
    }

    /// Fold one block. `input` is planar, `SPEAKERS * block` samples.
    pub fn process(&mut self, input: &[f32], left: &mut [f32], right: &mut [f32]) {
        let n = self.block;
        debug_assert_eq!(input.len(), SPEAKERS * n);
        self.at = (self.at + 1) % self.partitions;
        for index in (0..SPEAKERS).filter(|&i| i != LFE) {
            let speaker = &mut self.speakers[index];
            let (past, now) = speaker.window.split_at_mut(n);
            past.copy_from_slice(now);
            let (from, to) = (speaker.gain, self.targets[index]);
            let step = (to - from) / n as f32;
            let source = &input[index * n..][..n];
            if step == 0.0 {
                now.iter_mut().zip(source).for_each(|(o, &x)| *o = x * to);
            } else {
                now.iter_mut().zip(source).enumerate().for_each(|(i, (o, &x))| *o = x * (from + step * (i + 1) as f32));
            }
            speaker.gain = to;
            if index == CENTRE {
                let source = &input[LFE * n..][..n];
                let (from, to) = (self.lfe_gain, self.targets[LFE]);
                let step = (to - from) / n as f32;
                if !self.lowpass.idle() || source.iter().any(|&x| x != 0.0) {
                    for (i, (o, &x)) in now.iter_mut().zip(source).enumerate() {
                        *o += self.lowpass.run(x) * (from + step * (i + 1) as f32);
                    }
                }
                self.lfe_gain = to;
            }
            let (sounding, spectrum) = &mut speaker.history[self.at];
            *sounding = speaker.window.iter().any(|&x| x != 0.0);
            if *sounding {
                self.transform.forward(&speaker.window, spectrum);
            }
        }
        for (ear, out) in [left, right].into_iter().enumerate() {
            self.acc.fill(0.0);
            let mut sounding = false;
            for speaker in &self.speakers {
                for (delay, h) in &speaker.ears[ear] {
                    let (active, x) = &speaker.history[(self.at + self.partitions - delay) % self.partitions];
                    if *active {
                        multiply_add(&mut self.acc, x, h);
                        sounding = true;
                    }
                }
            }
            if !sounding {
                out[..n].fill(0.0);
                continue;
            }
            self.transform.inverse(&mut self.acc, &mut out[..n]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Rng(u32);
    impl Rng {
        fn next(&mut self) -> f32 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 17;
            self.0 ^= self.0 << 5;
            self.0 as f32 / u32::MAX as f32 - 0.5
        }
    }

    fn set(taps: usize, decay: f64) -> Vec<f32> {
        let mut rng = Rng(7);
        (0..SPEAKERS * 2 * taps)
            .map(|i| (f64::from(rng.next()) * (-((i % taps) as f64) * decay).exp()) as f32)
            .collect()
    }

    /// The fold against direct convolution in f64, gains and LFE included.
    fn error_db(block: usize, taps: usize, decay: f64) -> f64 {
        const BLOCKS: usize = 7;
        let irs = set(taps, decay);
        let gains: [f32; SPEAKERS] = std::array::from_fn(|i| if i == 5 { 0.0 } else { 0.5 + i as f32 * 0.1 });
        let mut rng = Rng(99);
        // Speaker 8 is silent for a while, to exercise the skipping.
        let input: Vec<Vec<f32>> = (0..SPEAKERS)
            .map(|s| (0..BLOCKS * block).map(|i| if s == 8 && i / block < 4 { 0.0 } else { rng.next() }).collect())
            .collect();
        let mut fold = Fold::new(block, 48000.0, &irs, taps).unwrap();
        fold.set_gains(gains);
        fold.reset();
        let mut got = [Vec::new(), Vec::new()];
        for b in 0..BLOCKS {
            let planar: Vec<f32> = input.iter().flat_map(|x| x[b * block..][..block].to_vec()).collect();
            let (mut l, mut r) = (vec![0.0; block], vec![0.0; block]);
            fold.process(&planar, &mut l, &mut r);
            got[0].extend(l);
            got[1].extend(r);
        }
        let mut lowpass = Lowpass::new(48000.0);
        let lfe: Vec<f32> = input[LFE].iter().map(|&x| lowpass.run(x)).collect();
        let (mut signal, mut error) = (0.0, 0.0);
        for (ear, got) in got.iter().enumerate() {
            for t in (0..BLOCKS * block).step_by(37) {
                let mut want = 0.0f64;
                for s in 0..SPEAKERS {
                    let (x, position) = if s == LFE { (&lfe, CENTRE) } else { (&input[s], s) };
                    let pair = &irs[position * 2 * taps..][..2 * taps];
                    let energy: f64 = pair.iter().map(|&v| f64::from(v).powi(2)).sum();
                    let sum: f64 =
                        (0..taps.min(t + 1)).map(|k| f64::from(pair[ear * taps + k]) * f64::from(x[t - k])).sum();
                    want += sum / energy.sqrt() * f64::from(gains[s]);
                }
                signal += want * want;
                error += (want - f64::from(got[t])).powi(2);
            }
        }
        10.0 * (error / signal).log10()
    }

    #[test]
    fn equals_direct_convolution() {
        for (block, taps, decay) in [(512, 256, 0.02), (512, 512, 0.0), (512, 1500, 0.001), (2048, 5000, 0.0005)] {
            let db = error_db(block, taps, decay);
            assert!(db < -120.0, "block {block}, {taps} taps: {db:.1} dB");
        }
    }

    /// Dropping partitions below -120 dB stays below it.
    #[test]
    fn pruned_tail() {
        let mut irs = set(4096, 0.02);
        irs[4000] = 1e-9;
        let fold = Fold::new(512, 48000.0, &irs, 4096).unwrap();
        assert!(fold.partitions() < 8);
        assert!(error_db(512, 4096, 0.02) < -110.0);
    }

    #[test]
    fn gain_changes_ramp_without_a_jump() {
        let mut irs = vec![0.0; SPEAKERS * 2];
        irs.iter_mut().for_each(|v| *v = 1.0);
        let mut fold = Fold::new(256, 48000.0, &irs, 1).unwrap();
        fold.reset();
        let mut input = vec![0.0; SPEAKERS * 256];
        input[..256].fill(1.0);
        let (mut l, mut r) = (vec![0.0; 256], vec![0.0; 256]);
        fold.process(&input, &mut l, &mut r);
        let last = l[255];
        fold.set_gains([0.0; SPEAKERS]);
        fold.process(&input, &mut l, &mut r);
        assert!((last - l[0]).abs() < 0.01 && l[255].abs() < 1e-5);
        assert!(l.windows(2).all(|w| (w[0] - w[1]).abs() < 0.01));
    }

    #[test]
    fn refuses_bad_sets() {
        assert!(Fold::new(512, 48000.0, &[0.0; 10], 4).is_err());
        assert!(Fold::new(512, 48000.0, &vec![0.0; SPEAKERS * 8], 4).is_err());
    }
}
