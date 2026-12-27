//! One playing track: access units in, stereo blocks at the output rate out.

use std::collections::VecDeque;

use crate::fold::{Fold, SPEAKERS};
use crate::media::UNIT;
use crate::objects::{Dot, Objects};
use crate::resample::Resampler;

/// Samples per ear of an output block, and of a fold block.
pub const BLOCK: usize = 2048;
/// Units decoded before a seek target, for the decoder's overlap and filters.
const PREROLL: u64 = 2;

/// Interleaved PCM of one or more decoded units.
pub trait Decoder {
    /// Forget the stream; the next unit starts a new one.
    fn reset(&mut self) -> Result<(), String>;
    fn unit(&mut self, index: usize, pcm: &mut Vec<f32>) -> Result<(), String>;
    /// The rest after the last unit.
    fn flush(&mut self, pcm: &mut Vec<f32>) -> Result<(), String>;
    /// Object position records since the last call.
    fn positions(&mut self, records: &mut Vec<f64>);
    /// Samples by which the output trails the input.
    fn latency(&self) -> u64;
    /// The speaker slot of every channel.
    fn slots(&self) -> &[usize];
}

/// What a block shows while it is heard.
#[derive(Clone, Debug, Default)]
pub struct Frame {
    pub seconds: f64,
    pub speakers: [f32; SPEAKERS],
    pub dots: Vec<Dot>,
}

pub struct Player<D> {
    pub decoder: D,
    units: usize,
    rate: u32,
    fold: Fold,
    /// The next speaker set, faded in over one block.
    next: Option<Fold>,
    gains: [f32; SPEAKERS],
    resampler: Option<Resampler>,
    pub objects: Objects,
    unit: usize,
    flushed: bool,
    /// Decoded samples to drop: preroll, seek offset and latency.
    skip: u64,
    /// Blocks of reverberation left after the last input.
    tail: usize,
    /// Stream sample at the start of the fold's input queue.
    at: u64,
    queue: [VecDeque<f32>; SPEAKERS],
    out: [Vec<f32>; 2],
    /// Reused buffers.
    pcm: Vec<f32>,
    records: Vec<f64>,
    input: Vec<f32>,
    folded: [Vec<f32>; 4],
    frame: Frame,
}

fn peak(samples: &[f32]) -> f32 {
    samples.iter().fold(0.0, |p, v| p.max(v.abs()))
}

impl<D: Decoder> Player<D> {
    pub fn new(decoder: D, units: usize, rate: u32, output_rate: u32, fold: Fold, gains: [f32; SPEAKERS]) -> Self {
        Self {
            decoder,
            units,
            rate,
            fold,
            next: None,
            gains,
            resampler: (rate != output_rate).then(|| Resampler::new(rate, output_rate)),
            objects: Objects::new(f64::from(rate)),
            unit: 0,
            flushed: false,
            skip: 0,
            tail: 0,
            at: 0,
            queue: Default::default(),
            out: Default::default(),
            pcm: Vec::new(),
            records: Vec::new(),
            input: vec![0.0; SPEAKERS * BLOCK],
            folded: std::array::from_fn(|_| vec![0.0; BLOCK]),
            frame: Frame::default(),
        }
    }

    pub fn set_gains(&mut self, gains: [f32; SPEAKERS]) {
        self.gains = gains;
        self.fold.set_gains(gains);
    }

    pub fn set_fold(&mut self, mut fold: Fold) {
        fold.set_gains(self.gains);
        fold.reset();
        self.next = Some(fold);
    }

    pub fn seek(&mut self, seconds: f64) -> Result<(), String> {
        let last = (self.units as u64 * UNIT).saturating_sub(1);
        let target = ((seconds.max(0.0) * f64::from(self.rate)).round() as u64).min(last);
        let unit = (target / UNIT).saturating_sub(PREROLL);
        self.decoder.reset()?;
        if let Some(next) = self.next.take() {
            self.fold = next;
        }
        self.fold.set_gains(self.gains);
        self.fold.reset();
        if let Some(r) = &mut self.resampler {
            r.reset();
        }
        self.objects.reset((unit * UNIT) as f64);
        self.unit = unit as usize;
        self.flushed = false;
        self.skip = target - unit * UNIT + self.decoder.latency();
        self.tail = self.fold.partitions();
        self.at = target;
        self.queue.iter_mut().for_each(VecDeque::clear);
        self.out.iter_mut().for_each(Vec::clear);
        Ok(())
    }

    /// Decode until the fold has a block of input. False once nothing is left.
    fn fill(&mut self) -> Result<bool, String> {
        while self.queue[0].len() < BLOCK && !self.flushed {
            self.pcm.clear();
            if self.unit < self.units {
                self.decoder.unit(self.unit, &mut self.pcm)?;
                self.unit += 1;
            } else {
                self.decoder.flush(&mut self.pcm)?;
                self.flushed = true;
            }
            self.records.clear();
            self.decoder.positions(&mut self.records);
            self.objects.push(&self.records);
            let slots = self.decoder.slots();
            let frames = self.pcm.len() / slots.len().max(1);
            let skip = self.skip.min(frames as u64) as usize;
            self.skip -= skip as u64;
            for (slot, queue) in self.queue.iter_mut().enumerate() {
                match slots.iter().position(|&s| s == slot) {
                    Some(channel) => queue.extend(self.pcm[skip * slots.len()..].iter().skip(channel).step_by(slots.len())),
                    None => queue.extend(std::iter::repeat_n(0.0, frames - skip)),
                }
            }
        }
        if self.queue[0].is_empty() {
            self.tail = self.tail.saturating_sub(1);
            return Ok(self.tail > 0);
        }
        Ok(true)
    }

    /// The next block, or `None` after the end of the track.
    pub fn render(&mut self, left: &mut [f32], right: &mut [f32]) -> Result<Option<Frame>, String> {
        while self.out[0].len() < BLOCK {
            if !self.fill()? {
                if self.out[0].is_empty() {
                    return Ok(None);
                }
                self.out.iter_mut().for_each(|o| o.resize(BLOCK, 0.0));
                break;
            }
            for (queue, input) in self.queue.iter_mut().zip(self.input.chunks_exact_mut(BLOCK)) {
                let n = queue.len().min(BLOCK);
                input[..n].iter_mut().zip(queue.drain(..n)).for_each(|(i, q)| *i = q);
                input[n..].fill(0.0);
            }
            for (level, input) in self.frame.speakers.iter_mut().zip(self.input.chunks_exact(BLOCK)) {
                *level = peak(input);
            }
            let [l, r, l2, r2] = &mut self.folded;
            self.fold.process(&self.input, l, r);
            if let Some(mut next) = self.next.take() {
                next.process(&self.input, l2, r2);
                for (from, to) in [(l, l2), (r, r2)] {
                    for (i, (from, to)) in from.iter_mut().zip(to).enumerate() {
                        *from += (*to - *from) * ((i + 1) as f32 / BLOCK as f32);
                    }
                }
                self.tail = self.tail.max(next.partitions());
                self.fold = next;
            }
            let [l, r, ..] = &self.folded;
            match &mut self.resampler {
                Some(resampler) => resampler.process([l, r], &mut self.out),
                None => {
                    self.out[0].extend_from_slice(l);
                    self.out[1].extend_from_slice(r);
                }
            }
            self.frame.seconds = self.at as f64 / f64::from(self.rate);
            let middle = self.at as f64 + (BLOCK / 2) as f64;
            self.objects.at(middle, &self.frame.speakers, &mut self.frame.dots);
            self.at += BLOCK as u64;
        }
        for (out, block) in self.out.iter_mut().zip([&mut *left, &mut *right]) {
            block.copy_from_slice(&out[..BLOCK]);
            out.drain(..BLOCK);
        }
        Ok(Some(self.frame.clone()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Channel 0 carries the sample number, `LATENCY` samples late, as OpenJOC does.
    struct Ramp {
        slots: Vec<usize>,
        next: Option<u64>,
        expected: Option<usize>,
        units: usize,
    }
    const LATENCY: u64 = 609;
    const SCALE: f32 = 1.0 / 1048576.0;

    impl Ramp {
        fn emit(&mut self, samples: u64, pcm: &mut Vec<f32>) {
            let next = self.next.as_mut().unwrap();
            for _ in 0..samples {
                let value = next.checked_sub(LATENCY).map_or(0.0, |v| v as f32 * SCALE);
                pcm.extend([value, 0.0]);
                *next += 1;
            }
        }
    }

    impl Decoder for Ramp {
        fn reset(&mut self) -> Result<(), String> {
            (self.next, self.expected) = (None, None);
            Ok(())
        }
        fn unit(&mut self, index: usize, pcm: &mut Vec<f32>) -> Result<(), String> {
            assert!(index < self.units && self.expected.is_none_or(|e| e == index));
            self.expected = Some(index + 1);
            self.next.get_or_insert(index as u64 * UNIT);
            self.emit(UNIT, pcm);
            Ok(())
        }
        fn flush(&mut self, pcm: &mut Vec<f32>) -> Result<(), String> {
            self.emit(LATENCY, pcm);
            Ok(())
        }
        fn positions(&mut self, _: &mut Vec<f64>) {}
        fn latency(&self) -> u64 {
            LATENCY
        }
        fn slots(&self) -> &[usize] {
            &self.slots
        }
    }

    fn player(units: usize, output_rate: u32, taps: usize) -> Player<Ramp> {
        // Every speaker straight to the left ear.
        let mut irs = vec![0.0; SPEAKERS * 2 * taps];
        (0..SPEAKERS).for_each(|s| irs[s * 2 * taps] = 1.0);
        let decoder = Ramp { slots: vec![0, 1], next: None, expected: None, units };
        Player::new(decoder, units, 48000, output_rate, Fold::new(BLOCK, 48000.0, &irs, taps).unwrap(), [1.0; SPEAKERS])
    }

    fn play(p: &mut Player<Ramp>) -> (Vec<f32>, Vec<Frame>) {
        let (mut l, mut r) = (vec![0.0; BLOCK], vec![0.0; BLOCK]);
        let (mut out, mut frames) = (Vec::new(), Vec::new());
        while let Some(frame) = p.render(&mut l, &mut r).unwrap() {
            out.extend_from_slice(&l);
            frames.push(frame);
            assert!(r.iter().all(|v| v.abs() < 1e-6));
        }
        (out, frames)
    }

    #[test]
    fn seeks_to_the_sample_and_plays_to_the_end() {
        let mut p = player(40, 48000, 4);
        for seconds in [0.0, 0.01, 0.5, 1.0, 1.279] {
            p.seek(seconds).unwrap();
            let first = (seconds * 48000.0f64).round() as usize;
            let (out, frames) = play(&mut p);
            let left = 40 * UNIT as usize - first;
            assert!(out.len() >= left && out.len() < left + 2 * BLOCK);
            assert_eq!(frames[0].seconds, first as f64 / 48000.0);
            for (i, v) in out.iter().enumerate() {
                let want = if i < left { (first + i) as f32 * SCALE } else { 0.0 };
                assert!((v - want).abs() < 1e-5, "from {seconds}: sample {i} is {v}, not {want}");
            }
        }
        p.seek(99.0).unwrap();
        assert!(play(&mut p).0.len() <= 2 * BLOCK);
    }

    #[test]
    fn other_output_rate_and_speaker_set() {
        let mut p = player(60, 44100, 4);
        p.seek(0.2).unwrap();
        let (mut l, mut r) = (vec![0.0; BLOCK], vec![0.0; BLOCK]);
        for block in 0..12 {
            p.render(&mut l, &mut r).unwrap().unwrap();
            if block == 5 {
                let mut irs = vec![0.0; SPEAKERS * 2 * 5000];
                (0..SPEAKERS).for_each(|s| irs[s * 2 * 5000] = 1.0);
                p.set_fold(Fold::new(BLOCK, 48000.0, &irs, 5000).unwrap());
            }
            for i in (0..BLOCK).skip(if block == 0 { 200 } else { 0 }) {
                let want = (9600.0 + (block * BLOCK + i) as f32 * 48000.0 / 44100.0) * SCALE;
                assert!((l[i] - want).abs() < 1e-4, "block {block}, sample {i}: {} not {want}", l[i]);
            }
        }
    }
}
