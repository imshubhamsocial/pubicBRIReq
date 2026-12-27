//! What the Spatial player remembers: settings (`state.spatial`, part of undo) and
//! the playlists. No DOM here.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Slot order of the worker (`native/briq-surround/src/fold.rs`).
pub const SPEAKERS: [&str; 12] = ["FL", "FR", "C", "LFE", "SL", "SR", "RL", "RR", "TFL", "TFR", "TBL", "TBR"];
pub const LFE: usize = 3;
/// Azimuth and elevation in degrees, right positive: OpenJOC's virtual speakers.
pub const DIRECTIONS: [(f64, f64); 12] = [
    (-45.0, 0.0), (45.0, 0.0), (0.0, 0.0), (0.0, 0.0), (-90.0, 0.0), (90.0, 0.0),
    (-135.0, 0.0), (135.0, 0.0), (-45.0, 35.0), (45.0, 35.0), (-135.0, 35.0), (135.0, 35.0),
];

/// OpenJOC layout code and the slots it feeds.
pub fn layout(name: &str) -> (u32, &'static [usize]) {
    match name {
        "2.0" => (6, &[0, 1]),
        "5.1" => (0, &[0, 1, 2, 3, 4, 5]),
        "7.1" => (1, &[0, 1, 2, 3, 4, 5, 6, 7]),
        "5.1.4" => (2, &[0, 1, 2, 3, 4, 5, 8, 9, 10, 11]),
        _ => (3, &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    }
}

#[derive(Clone, Copy, Default, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Channel {
    pub gain_db: f64,
    pub muted: bool,
    pub solo: bool,
}

/// The generated room set, kept in IndexedDB under `spatialBrirV1`.
#[derive(Clone, Default, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RoomSet {
    pub key: String,
    pub fs: f64,
    pub taps: f64,
    pub space_id: String,
    pub listener_name: String,
}

#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub layout: String,
    pub preamp_db: f64,
    pub volume_db: f64,
    /// 1 = unity, 0 = calibrated.
    pub dialnorm_mode: u32,
    pub drc_mode: String,
    pub drc_boost: f64,
    pub drc_cut: f64,
    pub validation_profile: String,
    pub oamd_trim: u32,
    pub repeat: String,
    pub shuffle: bool,
    pub show_objects: bool,
    pub channels: BTreeMap<String, Channel>,
    pub brir_set_meta: Option<RoomSet>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            layout: "7.1.4".into(),
            preamp_db: 0.0,
            volume_db: 0.0,
            dialnorm_mode: 1,
            drc_mode: "line".into(),
            drc_boost: 100.0,
            drc_cut: 100.0,
            validation_profile: "auto".into(),
            oamd_trim: 0,
            repeat: "off".into(),
            shuffle: false,
            show_objects: true,
            channels: SPEAKERS.iter().map(|id| (id.to_string(), Channel::default())).collect(),
            brir_set_meta: None,
        }
    }
}

impl Settings {
    pub fn parse(json: Option<&str>) -> Self {
        json.and_then(|s| serde_json::from_str(s).ok()).unwrap_or_default()
    }

    pub fn channel(&self, slot: usize) -> Channel {
        self.channels.get(SPEAKERS[slot]).copied().unwrap_or_default()
    }

    pub fn edit_channel(&mut self, slot: usize, edit: impl FnOnce(&mut Channel)) {
        edit(self.channels.entry(SPEAKERS[slot].into()).or_default());
    }

    pub fn any_solo(&self) -> bool {
        self.channels.values().any(|c| c.solo)
    }

    /// Mute wins over solo; any solo silences the rest.
    pub fn audible(&self, slot: usize) -> bool {
        let c = self.channel(slot);
        !c.muted && (c.solo || !self.any_solo())
    }

    pub fn gains(&self) -> [f64; 12] {
        std::array::from_fn(|i| if self.audible(i) { gain(self.channel(i).gain_db) } else { 0.0 })
    }

    /// The decoder is built with these, so a change means a new one: dialnorm,
    /// layout, DRC, boost, cut, validation, OAMD trim.
    pub fn decoder(&self) -> [f64; 7] {
        let code = |name: &str, names: &[&str]| names.iter().position(|n| *n == name).unwrap_or(0) as f64;
        [
            f64::from(self.dialnorm_mode.min(1)),
            f64::from(layout(&self.layout).0),
            code(&self.drc_mode, &["off", "line", "rf", "custom"]),
            self.drc_boost.clamp(0.0, 100.0),
            self.drc_cut.clamp(0.0, 100.0),
            code(&self.validation_profile, &["auto", "etsi", "vendor"]),
            f64::from(self.oamd_trim.min(8)),
        ]
    }
}

pub fn gain(db: f64) -> f64 {
    10f64.powf(db / 20.0)
}

/// Saved per track; the field names are those of earlier saved libraries.
#[derive(Clone, Default, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Tags {
    pub name: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: String,
    pub year: String,
    pub composer: String,
    pub track_no: Option<f64>,
    pub container: String,
    pub codec: String,
    pub sample_rate: f64,
    pub channels: f64,
    pub bitrate: f64,
    pub nominal_bitrate: f64,
    pub duration_sec: Option<f64>,
    pub size_bytes: f64,
    pub last_modified: f64,
}

impl Tags {
    /// From the file name alone, `Artist - Title.ext`.
    pub fn from_name(name: &str, size: f64, modified: f64) -> Self {
        let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
        let (artist, title) = stem.split_once(" - ").unwrap_or(("", stem));
        Self {
            name: name.into(),
            title: title.trim().into(),
            artist: artist.trim().into(),
            size_bytes: size,
            last_modified: modified,
            ..Default::default()
        }
    }

    /// Overwrite with the fields present in `json`.
    pub fn merge(&mut self, json: &str) {
        let (Ok(Value::Object(mut all)), Ok(Value::Object(new))) =
            (serde_json::to_value(&*self), serde_json::from_str(json)) else { return };
        all.extend(new);
        if let Ok(merged) = serde_json::from_value(Value::Object(all)) {
            *self = merged;
        }
    }

    pub fn label(&self) -> &str {
        if self.title.is_empty() { &self.name } else { &self.title }
    }

    pub fn artist(&self) -> &str {
        if self.artist.is_empty() { "Unknown artist" } else { &self.artist }
    }

    pub fn initials(&self) -> String {
        let clean = self.label().replace(|c: char| !c.is_alphanumeric(), " ");
        let first: String = clean.split_whitespace().take(2).filter_map(|w| w.chars().next()).collect();
        if first.is_empty() { "♪".into() } else { first.to_uppercase() }
    }
}

pub fn fingerprint(name: &str, size: f64, modified: f64) -> String {
    format!("{name}|{size}|{modified}")
}

#[derive(Clone, Default, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Playlist {
    pub id: u32,
    pub name: String,
    pub track_keys: Vec<String>,
}

#[derive(Clone, PartialEq, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Library {
    pub playlists: Vec<Playlist>,
    pub active_id: u32,
    pub next_id: u32,
    pub current_key: Option<String>,
    pub tracks: BTreeMap<String, Tags>,
}

impl Default for Library {
    fn default() -> Self {
        Self {
            playlists: vec![Playlist { id: 1, name: "Playlist 1".into(), track_keys: vec![] }],
            active_id: 1,
            next_id: 2,
            current_key: None,
            tracks: BTreeMap::new(),
        }
    }
}

impl Library {
    /// A saved library, without tracks whose audio is gone (`have`).
    pub fn restore(json: &str, have: impl Fn(&str) -> bool) -> Option<Self> {
        let mut saved: Library = serde_json::from_str(json).ok()?;
        saved.tracks.retain(|key, _| have(key));
        for list in &mut saved.playlists {
            list.track_keys.retain(|key| saved.tracks.contains_key(key));
        }
        let first = saved.playlists.first()?.id;
        if !saved.playlists.iter().any(|p| p.id == saved.active_id) {
            saved.active_id = first;
        }
        saved.next_id = saved.playlists.iter().map(|p| p.id + 1).fold(saved.next_id, u32::max);
        let keys = &saved.active().track_keys;
        if !saved.current_key.as_ref().is_some_and(|k| keys.contains(k)) {
            saved.current_key = keys.first().cloned();
        }
        Some(saved)
    }

    fn position(&self) -> usize {
        self.playlists.iter().position(|p| p.id == self.active_id).unwrap_or(0)
    }

    pub fn active(&self) -> &Playlist {
        &self.playlists[self.position()]
    }

    pub fn active_mut(&mut self) -> &mut Playlist {
        let at = self.position();
        &mut self.playlists[at]
    }

    pub fn index(&self) -> Option<usize> {
        let current = self.current_key.as_ref()?;
        self.active().track_keys.iter().position(|k| k == current)
    }

    pub fn seconds(&self) -> f64 {
        self.active().track_keys.iter().filter_map(|k| self.tracks.get(k)?.duration_sec).sum()
    }

    pub fn add_playlist(&mut self, name: &str) {
        let id = self.next_id;
        self.next_id += 1;
        let name = if name.trim().is_empty() { format!("Playlist {id}") } else { name.trim().into() };
        self.playlists.push(Playlist { id, name, track_keys: vec![] });
        self.switch(id);
    }

    pub fn switch(&mut self, id: u32) {
        self.active_id = id;
        self.current_key = self.active().track_keys.first().cloned();
    }

    /// Delete the active playlist; the last one stays.
    pub fn delete_playlist(&mut self) {
        if self.playlists.len() > 1 {
            let at = self.position();
            self.playlists.remove(at);
            self.switch(self.playlists[at.saturating_sub(1)].id);
        }
    }

    pub fn remove(&mut self, key: &str) {
        let current = self.current_key.as_deref() == Some(key);
        let keys = &mut self.active_mut().track_keys;
        let Some(at) = keys.iter().position(|k| k == key) else { return };
        keys.remove(at);
        let next = keys.get(at.min(keys.len().saturating_sub(1))).cloned();
        if current {
            self.current_key = next;
        }
    }

    /// Forget tracks no playlist holds, and return their keys.
    pub fn prune(&mut self) -> Vec<String> {
        let used = |key: &String| self.playlists.iter().any(|p| p.track_keys.contains(key));
        let gone: Vec<String> = self.tracks.keys().filter(|k| !used(k)).cloned().collect();
        gone.iter().for_each(|k| drop(self.tracks.remove(k)));
        gone
    }

    /// Previous or next track, around the ends.
    pub fn step(&self, forward: bool) -> Option<usize> {
        let n = self.active().track_keys.len();
        if n == 0 {
            return None;
        }
        Some(match (self.index(), forward) {
            (Some(i), true) => (i + 1) % n,
            (Some(i), false) => (i + n - 1) % n,
            (None, true) => 0,
            (None, false) => n - 1,
        })
    }

    /// The track after this one has ended; `random` is in 0..1.
    pub fn after_end(&self, settings: &Settings, random: f64) -> Option<usize> {
        let n = self.active().track_keys.len();
        let current = self.index();
        if settings.shuffle && n > 1 {
            let pick = ((random * (n - 1) as f64) as usize).min(n - 2);
            return Some(pick + usize::from(current.is_some_and(|c| pick >= c)));
        }
        let next = current.map_or(0, |i| i + 1);
        if next < n { Some(next) } else { (settings.repeat == "all" && n > 0).then_some(0) }
    }
}

pub fn time(seconds: f64) -> String {
    let t = seconds.max(0.0).round() as u64;
    format!("{}:{:02}", t / 60, t % 60)
}

pub fn bytes(n: f64) -> String {
    const MB: f64 = 1048576.0;
    if n >= 1024.0 * MB {
        format!("{:.2} GB", n / 1024.0 / MB)
    } else if n >= MB {
        format!("{:.1} MB", n / MB)
    } else {
        format!("{:.0} kB", n / 1024.0)
    }
}

pub fn bitrate(bps: f64) -> String {
    if bps >= 1e6 { format!("{:.2} Mbps", bps / 1e6) } else { format!("{:.0} kbps", bps / 1000.0) }
}

/// The usual name of a channel count.
pub fn channel_layout(channels: f64) -> String {
    match channels as u32 {
        1 => "1.0".into(),
        2 => "2.0".into(),
        6 => "5.1".into(),
        8 => "7.1".into(),
        n => format!("{n}ch"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn library(keys: &[&str]) -> Library {
        let mut l = Library::default();
        for key in keys {
            l.active_mut().track_keys.push(key.to_string());
            l.tracks.insert(key.to_string(), Tags { name: key.to_string(), ..Default::default() });
        }
        l.current_key = keys.first().map(|k| k.to_string());
        l
    }

    #[test]
    fn settings_survive_json_and_damage() {
        let mut s = Settings::default();
        s.edit_channel(2, |c| c.gain_db = -3.0);
        s.brir_set_meta = Some(RoomSet { space_id: "AS-043".into(), ..Default::default() });
        assert_eq!(Settings::parse(Some(&serde_json::to_string(&s).unwrap())), s);
        assert_eq!(Settings::parse(Some("null")), Settings::default());
        // Saved by the earlier player: unknown and missing fields.
        let old = Settings::parse(Some(r#"{"layout":"5.1","roomId":"AS-1","channels":{"FL":{"muted":true}},"brirSetMeta":null}"#));
        assert_eq!(old.layout, "5.1");
        assert!(!old.audible(0) && old.audible(1));
        assert_eq!(old.decoder(), [1.0, 0.0, 1.0, 100.0, 100.0, 0.0, 0.0]);
    }

    #[test]
    fn mute_wins_over_solo() {
        let mut s = Settings::default();
        s.edit_channel(0, |c| (c.solo, c.gain_db) = (true, 6.0));
        s.edit_channel(1, |c| (c.solo, c.muted) = (true, true));
        let gains = s.gains();
        assert!((gains[0] - 1.9953).abs() < 1e-3);
        assert!(gains[1..].iter().all(|g| *g == 0.0));
    }

    #[test]
    fn playback_order() {
        let mut l = library(&["a", "b", "c"]);
        let mut s = Settings::default();
        assert_eq!((l.step(true), l.step(false)), (Some(1), Some(2)));
        assert_eq!(l.after_end(&s, 0.0), Some(1));
        l.current_key = Some("c".into());
        assert_eq!(l.after_end(&s, 0.0), None);
        s.repeat = "all".into();
        assert_eq!(l.after_end(&s, 0.0), Some(0));
        // Shuffle never repeats the track that just played.
        s.shuffle = true;
        l.current_key = Some("b".into());
        assert_eq!([0.0, 0.49, 0.5, 0.999].map(|r| l.after_end(&s, r).unwrap()), [0, 0, 2, 2]);
        assert_eq!(library(&[]).after_end(&s, 0.5), None);
    }

    #[test]
    fn editing_playlists() {
        let mut l = library(&["a", "b"]);
        l.add_playlist(" ");
        assert_eq!((l.active().name.as_str(), l.active_id, l.current_key.as_deref()), ("Playlist 2", 2, None));
        l.active_mut().track_keys.push("a".into());
        l.switch(1);
        l.remove("a");
        assert_eq!(l.current_key.as_deref(), Some("b"));
        assert!(l.prune().is_empty(), "the other playlist still has it");
        l.switch(2);
        l.delete_playlist();
        assert_eq!((l.active_id, l.prune()), (1, vec!["a".to_string()]));
        l.delete_playlist();
        assert_eq!(l.playlists.len(), 1);
    }

    #[test]
    fn restoring() {
        let mut l = library(&["a", "b"]);
        l.current_key = Some("b".into());
        let json = serde_json::to_string(&l).unwrap();
        assert_eq!(Library::restore(&json, |_| true), Some(l));
        let partial = Library::restore(&json, |k| k == "a").unwrap();
        assert_eq!((partial.current_key.as_deref(), partial.active().track_keys.len()), (Some("a"), 1));
        assert_eq!(Library::restore(r#"{"playlists":[]}"#, |_| true), None);
    }

    #[test]
    fn tags_and_labels() {
        let mut t = Tags::from_name("aespa - Drama.m4a", 5.0, 0.0);
        assert_eq!((t.artist.as_str(), t.label(), t.initials().as_str()), ("aespa", "Drama", "D"));
        t.merge(r#"{"album":"Drama - EP","durationSec":215.4,"trackNo":1}"#);
        assert_eq!((t.album.as_str(), t.duration_sec, t.title.as_str()), ("Drama - EP", Some(215.4), "Drama"));
        assert_eq!((time(215.4).as_str(), bytes(20.5e6).as_str(), bitrate(768e3).as_str()), ("3:35", "19.6 MB", "768 kbps"));
    }
}
