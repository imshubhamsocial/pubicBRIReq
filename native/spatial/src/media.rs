//! Finds the access units, format and tags of an MP4/M4A or raw E-AC-3 file,
//! reading only the parts it needs.

use std::ops::Range;

pub trait Source {
    fn len(&self) -> u64;
    /// The bytes of `at`, cut at the end of the file.
    fn read(&mut self, at: Range<u64>) -> Result<Vec<u8>, String>;
}

/// Samples per access unit.
pub const UNIT: u64 = 1536;
/// Tables of a very long programme stay far below this.
const MAX_MOOV: u64 = 64 << 20;
const GENRES: &str = "Blues;Classic Rock;Country;Dance;Disco;Funk;Grunge;Hip-Hop;Jazz;Metal;New Age;Oldies;Other;Pop;R&B;Rap;Reggae;Rock;Techno;Industrial;Alternative;Ska;Death Metal;Pranks;Soundtrack;Euro-Techno;Ambient;Trip-Hop;Vocal;Jazz+Funk;Fusion;Trance;Classical;Instrumental;Acid;House;Game;Sound Clip;Gospel;Noise;AlternRock;Bass;Soul;Punk;Space;Meditative;Instrumental Pop;Instrumental Rock;Ethnic;Gothic;Darkwave;Techno-Industrial;Electronic;Pop-Folk;Eurodance;Dream;Southern Rock;Comedy;Cult;Gangsta;Top 40;Christian Rap;Pop/Funk;Jungle;Native American;Cabaret;New Wave;Psychadelic;Rave;Showtunes;Trailer;Lo-Fi;Tribal;Acid Punk;Acid Jazz;Polka;Retro;Musical;Rock & Roll;Hard Rock";

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Tags {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: String,
    pub year: String,
    pub composer: String,
    pub track: u32,
    pub art: Vec<u8>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Media {
    pub container: &'static str,
    pub codec: &'static str,
    pub rate: u32,
    pub channels: u32,
    /// Bits per second, measured and as declared.
    pub bitrate: f64,
    pub nominal: f64,
    pub seconds: f64,
    pub tags: Tags,
    /// File offset and size of every access unit.
    pub units: Vec<(u64, u32)>,
}

pub fn open(source: &mut dyn Source) -> Result<Media, String> {
    let head = source.read(0..12)?;
    if head.get(4..8) == Some(b"ftyp") {
        open_mp4(source)
    } else {
        open_raw(source)
    }
}

// --- MP4 -------------------------------------------------------------------

fn be16(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from(u16::from_be_bytes(b.get(at..at + 2)?.try_into().ok()?)))
}

fn be32(b: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(b.get(at..at + 4)?.try_into().ok()?))
}

fn be64(b: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_be_bytes(b.get(at..at + 8)?.try_into().ok()?))
}

/// Type, header size and total size of the box starting at `b`; `rest` is what
/// a size of 0 stands for.
fn box_head(b: &[u8], rest: u64) -> Option<([u8; 4], u64, u64)> {
    let kind = b.get(4..8)?.try_into().ok()?;
    let (header, size) = match be32(b, 0)? {
        0 => (8, rest),
        1 => (16, be64(b, 8)?),
        n => (8, u64::from(n)),
    };
    (size >= header).then_some((kind, header, size))
}

/// The boxes directly inside `b`.
fn boxes(mut b: &[u8]) -> impl Iterator<Item = ([u8; 4], &[u8])> {
    std::iter::from_fn(move || {
        let (kind, header, size) = box_head(b, b.len() as u64)?;
        let content = b.get(header as usize..usize::try_from(size).ok()?)?;
        b = &b[size as usize..];
        Some((kind, content))
    })
}

fn child<'a>(b: &'a [u8], path: &[&[u8; 4]]) -> Option<&'a [u8]> {
    path.iter().try_fold(b, |b, kind| boxes(b).find(|(k, _)| k == *kind).map(|(_, content)| content))
}

fn open_mp4(source: &mut dyn Source) -> Result<Media, String> {
    let (mut at, end) = (0, source.len());
    let mut moov = None;
    while at + 8 <= end {
        let head = source.read(at..at + 16)?;
        let Some((kind, header, size)) = box_head(&head, end - at) else { break };
        match &kind {
            b"moof" => return Err("Fragmented MP4 is not supported: use a progressive .m4a or .mp4, or a raw .ec3 file.".into()),
            b"moov" if size > MAX_MOOV => return Err("The MP4 index is too large.".into()),
            b"moov" => moov = Some(source.read(at + header..at + size)?),
            _ => {}
        }
        at += size;
    }
    let moov = moov.ok_or("Not a playable MP4 file (no moov box).")?;
    if child(&moov, &[b"mvex"]).is_some() {
        return Err("Fragmented MP4 is not supported: use a progressive .m4a or .mp4, or a raw .ec3 file.".into());
    }
    let mut media = boxes(&moov)
        .filter(|(kind, _)| kind == b"trak")
        .find_map(|(_, trak)| read_track(trak))
        .ok_or("No E-AC-3 track in this MP4 file.")?;
    media.units.retain(|&(at, size)| size > 0 && at + u64::from(size) <= end);
    if media.units.is_empty() {
        return Err("The MP4 file is cut off before its audio.".into());
    }
    let meta = child(&moov, &[b"udta", b"meta"]).or_else(|| child(&moov, &[b"meta"]));
    // A full box: version and flags come before the children.
    if let Some(ilst) = meta.and_then(|m| child(m.get(4..)?, &[b"ilst"])) {
        media.tags = read_tags(ilst);
    }
    Ok(media)
}

fn read_track(trak: &[u8]) -> Option<Media> {
    let mdia = child(trak, &[b"mdia"])?;
    let stbl = child(mdia, &[b"minf", b"stbl"])?;
    let entry = child(stbl, &[b"stsd"])?.get(8..)?;
    if entry.get(4..8)? != b"ec-3" {
        return None;
    }
    let mut media = Media {
        container: "MP4/M4A",
        codec: "E-AC-3",
        channels: be16(entry, 24)?,
        rate: be32(entry, 32)? >> 16,
        ..Media::default()
    };
    // data_rate(13) substreams(3), then fscod(2) bsid(5) reserved(1) asvc(1)
    // bsmod(3) acmod(3) lfeon(1) of the first substream.
    if let Some(dec3) = child(entry.get(36..)?, &[b"dec3"]) {
        media.nominal = f64::from(be16(dec3, 0)? >> 3) * 1000.0;
        media.channels = channels(be16(dec3, 2)? >> 1 & 7, be16(dec3, 2)? & 1);
    }
    let mdhd = child(mdia, &[b"mdhd"])?;
    let scale = be32(mdhd, if mdhd.first()? == &1 { 20 } else { 12 })?;
    let stts = child(stbl, &[b"stts"])?;
    let ticks: u64 = stts.get(8..)?.chunks_exact(8).filter_map(|e| Some(u64::from(be32(e, 0)?) * u64::from(be32(e, 4)?))).sum();
    media.seconds = ticks as f64 / f64::from(scale.max(1));

    let stsz = child(stbl, &[b"stsz"])?;
    let (uniform, count) = (be32(stsz, 4)?, be32(stsz, 8)? as usize);
    let size = |i: usize| if uniform > 0 { Some(uniform) } else { be32(stsz, 12 + 4 * i) };
    let runs = child(stbl, &[b"stsc"])?.get(8..)?;
    let mut runs = runs.chunks_exact(12).filter_map(|e| Some((be32(e, 0)?, be32(e, 4)?))).peekable();
    let (chunks, wide) = match child(stbl, &[b"stco"]) {
        Some(b) => (b.get(8..)?, 4),
        None => (child(stbl, &[b"co64"])?.get(8..)?, 8),
    };
    let mut per_chunk = 1;
    for (i, chunk) in chunks.chunks_exact(wide).enumerate() {
        while let Some((_, n)) = runs.next_if(|(first, _)| *first as usize <= i + 1) {
            per_chunk = n;
        }
        let mut at = if wide == 8 { be64(chunk, 0)? } else { u64::from(be32(chunk, 0)?) };
        for _ in 0..per_chunk {
            if media.units.len() == count {
                break;
            }
            let size = size(media.units.len())?;
            media.units.push((at, size));
            at += u64::from(size);
        }
    }
    let bytes: u64 = media.units.iter().map(|&(_, size)| u64::from(size)).sum();
    media.bitrate = if media.seconds > 0.0 { bytes as f64 * 8.0 / media.seconds } else { media.nominal };
    Some(media)
}

fn read_tags(ilst: &[u8]) -> Tags {
    let mut tags = Tags::default();
    for (kind, item) in boxes(ilst) {
        // Type and locale come before the value.
        let Some(value) = child(item, &[b"data"]).and_then(|d| d.get(8..)) else { continue };
        let text = || String::from_utf8_lossy(value).trim_end_matches('\0').to_string();
        match &kind {
            b"\xA9nam" => tags.title = text(),
            b"\xA9ART" => tags.artist = text(),
            b"aART" if tags.artist.is_empty() => tags.artist = text(),
            b"\xA9alb" => tags.album = text(),
            b"\xA9gen" => tags.genre = text(),
            b"\xA9day" => tags.year = text().chars().take(10).collect(),
            b"\xA9wrt" => tags.composer = text(),
            b"gnre" => {
                let genre = be16(value, 0).and_then(|n| GENRES.split(';').nth((n as usize).checked_sub(1)?));
                tags.genre = genre.unwrap_or_default().into();
            }
            b"trkn" => tags.track = be16(value, 2).unwrap_or(0),
            b"covr" if tags.art.is_empty() => tags.art = value.to_vec(),
            _ => {}
        }
    }
    tags
}

// --- Raw E-AC-3 ------------------------------------------------------------

fn channels(acmod: u32, lfe: u32) -> u32 {
    [2, 1, 2, 3, 3, 4, 4, 5][acmod as usize & 7] + lfe
}

struct Frame {
    size: u32,
    blocks: u32,
    dependent: bool,
    rate: u32,
    channels: u32,
}

/// The sync frame starting at `b` (E-AC-3, or an AC-3 core).
fn frame(b: &[u8]) -> Option<Frame> {
    let b: &[u8; 8] = b.get(..8)?.try_into().ok()?;
    if b[..2] != [0x0B, 0x77] {
        return None;
    }
    let bits = |at: u32, n: u32| (u64::from_be_bytes(*b) >> (64 - at - n)) as u32 & ((1 << n) - 1);
    let bsid = bits(40, 5);
    let fscod = bits(32, 2) as usize;
    if bsid <= 10 {
        const KBPS: [u32; 19] = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640];
        let code = bits(34, 6);
        let kbps = *KBPS.get(code as usize / 2)?;
        let rate = *[48000, 44100, 32000].get(fscod)?;
        // 16-bit words of 1536 samples; at 44.1 kHz an odd code adds one.
        let words = kbps * 1000 * 96 / rate + u32::from(fscod == 1) * (code & 1);
        return Some(Frame { size: 2 * words, blocks: 6, dependent: false, rate, channels: channels(bits(48, 3), 0) });
    }
    if bsid > 16 {
        return None;
    }
    let (rate, blocks) = if fscod == 3 {
        (*[24000, 22050, 16000].get(bits(34, 2) as usize)?, 6)
    } else {
        ([48000, 44100, 32000][fscod], [1, 2, 3, 6][bits(34, 2) as usize])
    };
    Some(Frame {
        size: 2 * (bits(21, 11) + 1),
        blocks,
        dependent: bits(16, 2) == 1 || bits(18, 3) != 0,
        rate,
        channels: channels(bits(36, 3), bits(39, 1)),
    })
}

fn open_raw(source: &mut dyn Source) -> Result<Media, String> {
    const CHUNK: u64 = 1 << 20;
    let end = source.len();
    let mut media = Media { container: "EC-3", codec: "E-AC-3", ..Media::default() };
    let (mut at, mut start, mut chunk) = (0u64, 0u64, Vec::new());
    // Blocks gathered for the last unit; independent frames shorter than six
    // blocks share one.
    let mut blocks = 6;
    while at + 8 <= end {
        if at < start || at + 8 > start + chunk.len() as u64 {
            start = at;
            chunk = source.read(at..at + CHUNK)?;
        }
        let here = &chunk[(at - start) as usize..];
        let Some(f) = frame(here).filter(|f| f.size >= 8 && at + u64::from(f.size) <= end) else {
            // Look for the next sync word; a cut last frame ends the search.
            at += here[1..].windows(2).position(|w| w == [0x0B, 0x77]).map_or(here.len() as u64 - 1, |p| p as u64 + 1);
            continue;
        };
        if f.dependent {
            if let Some((unit, size)) = media.units.last_mut().filter(|(unit, size)| unit + u64::from(*size) == at) {
                debug_assert!(*unit < at);
                *size += f.size;
            }
        } else if blocks < 6 && media.units.last().is_some_and(|(unit, size)| unit + u64::from(*size) == at) {
            blocks += f.blocks;
            media.units.last_mut().expect("checked").1 += f.size;
        } else {
            blocks = f.blocks;
            media.units.push((at, f.size));
            (media.rate, media.channels) = (f.rate, f.channels);
        }
        at += u64::from(f.size);
    }
    if media.units.is_empty() {
        return Err("Not an MP4 or E-AC-3 file.".into());
    }
    media.seconds = media.units.len() as f64 * UNIT as f64 / f64::from(media.rate);
    let bytes: u64 = media.units.iter().map(|&(_, size)| u64::from(size)).sum();
    media.bitrate = bytes as f64 * 8.0 / media.seconds;
    media.nominal = media.bitrate;
    Ok(media)
}

#[cfg(test)]
mod tests {
    use super::*;

    impl Source for &[u8] {
        fn len(&self) -> u64 {
            <[u8]>::len(self) as u64
        }
        fn read(&mut self, at: Range<u64>) -> Result<Vec<u8>, String> {
            let end = (at.end as usize).min(<[u8]>::len(self));
            Ok(self[(at.start as usize).min(end)..end].to_vec())
        }
    }

    fn mp4_box(kind: &[u8; 4], content: &[u8]) -> Vec<u8> {
        [&(content.len() as u32 + 8).to_be_bytes()[..], kind, content].concat()
    }

    fn words(values: &[u32]) -> Vec<u8> {
        values.iter().flat_map(|v| v.to_be_bytes()).collect()
    }

    fn mp4(audio_first: bool) -> Vec<u8> {
        let mut dec3_entry = vec![0; 36];
        dec3_entry[4..8].copy_from_slice(b"ec-3");
        dec3_entry[25] = 2;
        dec3_entry[32..34].copy_from_slice(&48000u16.to_be_bytes());
        // 768 kbps; acmod 7 with LFE.
        dec3_entry.extend(mp4_box(b"dec3", &[(768 >> 5) as u8, ((768 & 31) << 3) as u8, 0x20, 0x0F]));
        let size = dec3_entry.len() as u32;
        dec3_entry[..4].copy_from_slice(&size.to_be_bytes());
        let ftyp = mp4_box(b"ftyp", b"M4A ");
        let mdat = mp4_box(b"mdat", &[7; 60]);
        let moov = |offset: u32| {
            let stbl = [
                mp4_box(b"stsd", &[words(&[0, 1]), dec3_entry.clone()].concat()),
                mp4_box(b"stts", &words(&[0, 1, 5, 1536])),
                mp4_box(b"stsz", &words(&[0, 0, 5, 10, 11, 12, 13, 14])),
                // Two units in the first two chunks, then one.
                mp4_box(b"stsc", &words(&[0, 2, 1, 2, 1, 3, 1, 1])),
                mp4_box(b"stco", &words(&[0, 3, offset, offset + 21, offset + 46])),
            ]
            .concat();
            let mdia = [mp4_box(b"mdhd", &words(&[0, 0, 0, 48000, 0])), mp4_box(b"minf", &mp4_box(b"stbl", &stbl))].concat();
            let data = |v: &[u8]| mp4_box(b"data", &[&[0; 8], v].concat());
            let ilst = [
                mp4_box(b"\xA9nam", &data("Song é".as_bytes())),
                mp4_box(b"gnre", &data(&[0, 9])),
                mp4_box(b"trkn", &data(&[0, 0, 0, 4, 0, 9])),
                mp4_box(b"covr", &data(&[0x89, 0x50, 1])),
            ]
            .concat();
            let meta = mp4_box(b"meta", &[words(&[0]), mp4_box(b"ilst", &ilst)].concat());
            let kids = [
                mp4_box(b"trak", &mp4_box(b"mdia", &[])), // a track without audio
                mp4_box(b"trak", &mp4_box(b"mdia", &mdia)),
                mp4_box(b"udta", &meta),
            ];
            mp4_box(b"moov", &kids.concat())
        };
        let start = ftyp.len() as u32 + 8;
        if audio_first {
            [ftyp.clone(), mdat, moov(start)].concat()
        } else {
            let offset = start + moov(0).len() as u32;
            [ftyp.clone(), moov(offset), mdat].concat()
        }
    }

    #[test]
    fn mp4_index_and_tags() {
        for audio_first in [true, false] {
            let file = mp4(audio_first);
            let m = open(&mut &file[..]).unwrap();
            let start = m.units[0].0;
            assert!(file[start as usize..][..60].iter().all(|&b| b == 7));
            assert_eq!(m.units, [(start, 10), (start + 10, 11), (start + 21, 12), (start + 33, 13), (start + 46, 14)]);
            assert_eq!((m.rate, m.channels, m.nominal), (48000, 6, 768_000.0));
            assert_eq!(m.seconds, 5.0 * 1536.0 / 48000.0);
            assert_eq!((m.tags.title.as_str(), m.tags.genre.as_str(), m.tags.track), ("Song é", "Jazz", 4));
            assert_eq!(m.tags.art, [0x89, 0x50, 1]);
        }
    }

    #[test]
    fn damaged_files_are_refused() {
        let file = mp4(false);
        for cut in 0..file.len() {
            let _ = open(&mut &file[..cut]);
        }
        assert!(open(&mut &file[..200]).is_err());
        assert!(open(&mut &b"no audio at all, just text"[..]).is_err());
        assert!(open(&mut &mp4_box(b"ftyp", b"iso5")[..]).is_err());
    }

    /// strmtyp, substream, size in bytes, block code, bsid 16.
    fn eac3(kind: u64, id: u64, size: usize, blocks: u64) -> Vec<u8> {
        let head = 0x0B77u64 << 48 | kind << 46 | id << 43 | ((size as u64 / 2 - 1) << 32) | blocks << 28 | 7 << 25 | 1 << 24 | 16 << 19;
        let mut f = head.to_be_bytes().to_vec();
        f.resize(size, 0);
        f
    }

    #[test]
    fn raw_units_join_their_frames() {
        let stream = [
            vec![1, 2, 3],
            eac3(0, 0, 100, 3), eac3(1, 0, 60, 3), // one with a dependent substream
            eac3(0, 0, 80, 3),
            eac3(0, 0, 20, 2), eac3(0, 0, 22, 2), // two of three blocks each
            eac3(0, 0, 90, 3),
            eac3(0, 0, 90, 3)[..50].to_vec(), // cut off
        ]
        .concat();
        let m = open(&mut &stream[..]).unwrap();
        assert_eq!(m.units, [(3, 160), (163, 80), (243, 42), (285, 90)]);
        assert_eq!((m.rate, m.channels), (48000, 6));
    }
}
