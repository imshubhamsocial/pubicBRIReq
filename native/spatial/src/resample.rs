//! Streaming polyphase resampler for the stereo output, when the audio context
//! does not run at the stream's rate.

/// Filter length per output sample, in input samples.
const TAPS: usize = 128;
/// Kaiser window: about 100 dB of stopband.
const BETA: f64 = 10.0;

fn gcd(a: usize, b: usize) -> usize {
    if b == 0 { a } else { gcd(b, a % b) }
}

fn bessel_i0(x: f64) -> f64 {
    let (mut sum, mut term, mut k) = (1.0, 1.0, 1.0);
    while term > sum * 1e-17 {
        term *= (x / (2.0 * k)) * (x / (2.0 * k));
        sum += term;
        k += 1.0;
    }
    sum
}

pub struct Resampler {
    up: usize,
    down: usize,
    /// `[up][TAPS]`
    filter: Vec<f32>,
    /// Input still needed, per channel.
    held: [Vec<f32>; 2],
    /// Position of the next output, in 1/up input samples from `held[_][0]`.
    at: usize,
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        let g = gcd(from as usize, to as usize);
        let (up, down) = (to as usize / g, from as usize / g);
        // Passband to 90% of the lower Nyquist frequency.
        let cutoff = 0.952 * (up as f64 / down as f64).min(1.0);
        let mut filter = vec![0.0f32; up * TAPS];
        for (phase, taps) in filter.chunks_exact_mut(TAPS).enumerate() {
            let mut exact = [0.0f64; TAPS];
            for (k, tap) in exact.iter_mut().enumerate() {
                let t = k as f64 - (TAPS / 2) as f64 + 1.0 - phase as f64 / up as f64;
                let x = std::f64::consts::PI * t * cutoff;
                let sinc = if x.abs() < 1e-12 { 1.0 } else { x.sin() / x };
                let w = 1.0 - (2.0 * t / TAPS as f64).powi(2);
                *tap = cutoff * sinc * if w > 0.0 { bessel_i0(BETA * w.sqrt()) / bessel_i0(BETA) } else { 0.0 };
            }
            // Unity gain at DC for every phase.
            let sum: f64 = exact.iter().sum();
            taps.iter_mut().zip(exact).for_each(|(t, e)| *t = (e / sum) as f32);
        }
        let mut r = Self { up, down, filter, held: [Vec::new(), Vec::new()], at: 0 };
        r.reset();
        r
    }

    /// Forget the past. The first output lines up with the first input.
    pub fn reset(&mut self) {
        for held in &mut self.held {
            held.clear();
            held.resize(TAPS / 2 - 1, 0.0);
        }
        self.at = 0;
    }

    pub fn process(&mut self, input: [&[f32]; 2], output: &mut [Vec<f32>; 2]) {
        for (held, input) in self.held.iter_mut().zip(input) {
            held.extend_from_slice(input);
        }
        let available = self.held[0].len();
        while self.at / self.up + TAPS <= available {
            let (start, phase) = (self.at / self.up, self.at % self.up);
            let taps = &self.filter[phase * TAPS..][..TAPS];
            for (held, output) in self.held.iter().zip(output.iter_mut()) {
                let mut sums = [0.0f32; 8];
                for (x, h) in held[start..start + TAPS].chunks_exact(8).zip(taps.chunks_exact(8)) {
                    for i in 0..8 {
                        sums[i] += x[i] * h[i];
                    }
                }
                output.push(sums.iter().sum());
            }
            self.at += self.down;
        }
        let used = (self.at / self.up).min(available);
        for held in &mut self.held {
            held.drain(..used);
        }
        self.at -= used * self.up;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn error_db(from: u32, to: u32, hz: f64) -> f64 {
        let sine = |rate: u32, n: usize| -> Vec<f32> {
            (0..n).map(|i| (i as f64 * hz * std::f64::consts::TAU / f64::from(rate)).sin() as f32).collect()
        };
        let input = sine(from, 24000);
        let mut out = [Vec::new(), Vec::new()];
        let mut r = Resampler::new(from, to);
        for part in input.chunks(2048) {
            r.process([part, part], &mut out);
        }
        assert_eq!(out[0], out[1]);
        let want = sine(to, out[0].len());
        let span = 200..want.len() - 200;
        let error: f64 = span.clone().map(|i| f64::from(want[i] - out[0][i]).powi(2)).sum();
        10.0 * (error / (span.len() as f64 / 2.0)).log10()
    }

    #[test]
    fn sines_keep_level_and_time() {
        for (from, to) in [(48000, 44100), (48000, 96000), (44100, 48000), (48000, 88200)] {
            for hz in [100.0, 1000.0, 10000.0, 18000.0] {
                let db = error_db(from, to, hz);
                assert!(db < -90.0, "{from} to {to} at {hz} Hz: {db:.1} dB");
            }
        }
    }

    #[test]
    fn above_the_new_limit_is_removed() {
        let input: Vec<f32> = (0..24000).map(|i| (f64::from(i) * 23000.0 * std::f64::consts::TAU / 48000.0).sin() as f32).collect();
        let mut out = [Vec::new(), Vec::new()];
        Resampler::new(48000, 44100).process([&input, &input], &mut out);
        assert!(out[0][200..out[0].len() - 200].iter().all(|v| v.abs() < 1e-4));
    }
}
