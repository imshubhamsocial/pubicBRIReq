//! R2 parsers: pure cores of `js/brir-fft-and-parsers.js` (IEM text, APO
//! text, PEQ normalization, preset-load transform, auditory window).
//! Oracle: `tests/r2-oracle.mjs` vs the JS originals. DOM/state side
//! effects of the JS wrappers (syncSlotCardVisuals, recalculateAll,
//! toasts) stay JS-side until wiring lands; these functions return the
//! computed values only.

use std::fmt::Write;
use serde_json::{json, Value};

#[inline]
fn is_canonical_json_num(tok: &str) -> bool {
    let b = tok.as_bytes();
    if b.is_empty() {
        return false;
    }
    let mut i = 0;
    if b[i] == b'-' {
        i += 1;
        if i == b.len() {
            return false;
        }
    }
    if b[i] == b'0' {
        i += 1;
        if i < b.len() && b[i].is_ascii_digit() {
            return false; // leading zero like 01 is invalid JSON
        }
    } else if b[i].is_ascii_digit() {
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
    } else {
        return false;
    }
    if i == b.len() {
        return !(b.len() == 2 && b[0] == b'-' && b[1] == b'0');
    }
    if b[i] == b'.' {
        i += 1;
        let d0 = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        return i > d0 && i == b.len();
    }
    false
}

#[inline]
fn push_num_tok_or_val(out: &mut String, tok: &str, val: f64) {
    if is_canonical_json_num(tok) {
        out.push_str(tok);
    } else {
        push_js_num(out, val);
    }
}

#[inline]
fn push_js_num(out: &mut String, x: f64) {
    if x.fract() == 0.0 && x.abs() < 9.0e15 {
        let _ = write!(out, "{}", x as i64);
    } else {
        let _ = write!(out, "{x}");
    }
}

#[inline]
fn js_number_token(tok: &str) -> f64 {
    // JS Number(token): "" -> 0, junk -> NaN.
    if tok.is_empty() {
        return 0.0;
    }
    tok.parse::<f64>().unwrap_or(f64::NAN)
}

#[inline]
fn write_pairs_tok_json(out: &mut String, pts: &[(&str, &str, f64, f64)]) {
    out.push('[');
    for (i, &(tf, td, f, d)) in pts.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push('[');
        push_num_tok_or_val(out, tf, f);
        out.push(',');
        push_num_tok_or_val(out, td, d);
        out.push(']');
    }
    out.push(']');
}

fn parse_iem_scan<'a>(raw: &'a str) -> (Vec<(&'a str, &'a str, f64, f64)>, Vec<(&'a str, &'a str, f64, f64)>, bool) {
    let est = (raw.len() / 20).max(16);
    let mut pts_l = Vec::with_capacity(est);
    let mut pts_r = Vec::new();
    let mut has_three = false;
    for line in raw.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty()
            || trimmed.starts_with('#')
            || trimmed.starts_with('*')
            || trimmed.starts_with(';')
        {
            continue;
        }
        let mut it = trimmed.split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '|');
        let (Some(t0), Some(t1)) = (it.next(), it.next()) else { continue };
        let f = js_number_token(t0);
        if !(f.is_finite() && f > 0.0) {
            continue;
        }
        let v1 = js_number_token(t1);
        if !v1.is_finite() {
            continue;
        }
        if let Some(t2) = it.next() {
            let v2 = js_number_token(t2);
            if v2.is_finite() {
                if !has_three {
                    has_three = true;
                    pts_r.reserve(pts_l.capacity());
                }
                pts_l.push((t0, t1, f, v1));
                pts_r.push((t0, t2, f, v2));
                continue;
            }
        }
        pts_l.push((t0, t1, f, v1));
    }
    (pts_l, pts_r, has_three)
}

/// Zero-alloc JSON string serialization for parseCompensatedIemText.
pub fn parse_iem_str(raw: &str, channel: i32) -> Result<String, ()> {
    let (pts_l, pts_r, has_three) = parse_iem_scan(raw);
    if pts_l.len() < 2 {
        return Err(());
    }
    let mut out = String::with_capacity(pts_l.len() * 28 + 32);
    out.push_str("{\"left\":");
    if has_three {
        write_pairs_tok_json(&mut out, &pts_l);
        out.push_str(",\"right\":");
        write_pairs_tok_json(&mut out, &pts_r);
    } else if channel == 1 {
        write_pairs_tok_json(&mut out, &pts_l);
        out.push_str(",\"right\":null");
    } else if channel == 2 {
        out.push_str("null,\"right\":");
        write_pairs_tok_json(&mut out, &pts_l);
    } else {
        write_pairs_tok_json(&mut out, &pts_l);
        out.push_str(",\"right\":");
        write_pairs_tok_json(&mut out, &pts_l);
    }
    out.push('}');
    Ok(out)
}

/// parseCompensatedIemText core. channel: 0=BOTH, 1=L, 2=R (ignored when
/// a valid 3-column row exists, exactly as JS). Returns
/// {"left":[[f,db]..],"right":[[f,db]..]|null} — null right = leave the
/// current side unchanged. Err(()) when < 2 valid rows (JS throws).
pub fn parse_iem(raw: &str, channel: i32) -> Result<Value, ()> {
    let s = parse_iem_str(raw, channel)?;
    serde_json::from_str(&s).map_err(|_| ())
}

#[no_mangle]
pub extern "C" fn parse_iem_json(
    text_ptr: usize,
    text_len: i32,
    channel: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let raw = super::sl_u8_c(text_ptr, super::n32(text_len));
    let text = match std::str::from_utf8(raw) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(raw),
    };
    match parse_iem_str(&text, channel) {
        Ok(s) => super::write_text_out(&s, out_ptr, out_cap),
        Err(()) => -1,
    }
}

// ---------------------------------------------------------------------------
// Equalizer APO text (JS regexes hand-scanned; no regex dep).
// ---------------------------------------------------------------------------

fn scan_unsigned(s: &[u8], mut i: usize) -> Option<(f64, usize)> {
    let start = i;
    while i < s.len() && s[i].is_ascii_digit() {
        i += 1;
    }
    if i == start {
        return None;
    }
    if i < s.len() && s[i] == b'.' {
        let mut j = i + 1;
        while j < s.len() && s[j].is_ascii_digit() {
            j += 1;
        }
        if j > i + 1 {
            i = j;
        }
    }
    std::str::from_utf8(&s[start..i]).ok()?.parse::<f64>().ok().map(|v| (v, i))
}

fn skip_ws(s: &[u8], mut i: usize) -> usize {
    while i < s.len() && (s[i] as char).is_whitespace() {
        i += 1;
    }
    i
}

fn skip_ws1(s: &[u8], i: usize) -> Option<usize> {
    let j = skip_ws(s, i);
    if j > i {
        Some(j)
    } else {
        None
    }
}

fn eat_ci(s: &[u8], i: usize, word: &[u8]) -> Option<usize> {
    if s.len() >= i + word.len() && s[i..i + word.len()].eq_ignore_ascii_case(word) {
        Some(i + word.len())
    } else {
        None
    }
}

#[inline]
fn apo_type_code(raw: &[u8]) -> &'static str {
    if raw.eq_ignore_ascii_case(b"pk") || raw.eq_ignore_ascii_case(b"peaking") {
        "pk"
    } else if raw.eq_ignore_ascii_case(b"ls")
        || raw.eq_ignore_ascii_case(b"lsc")
        || raw.eq_ignore_ascii_case(b"lowshelf")
    {
        "ls"
    } else if raw.eq_ignore_ascii_case(b"hs")
        || raw.eq_ignore_ascii_case(b"hsc")
        || raw.eq_ignore_ascii_case(b"highshelf")
    {
        "hs"
    } else if raw.eq_ignore_ascii_case(b"lp")
        || raw.eq_ignore_ascii_case(b"lpq")
        || raw.eq_ignore_ascii_case(b"lowpass")
    {
        "lp"
    } else if raw.eq_ignore_ascii_case(b"hp")
        || raw.eq_ignore_ascii_case(b"hpq")
        || raw.eq_ignore_ascii_case(b"highpass")
    {
        "hp"
    } else if raw.eq_ignore_ascii_case(b"bp") || raw.eq_ignore_ascii_case(b"bandpass") {
        "bp"
    } else if raw.eq_ignore_ascii_case(b"no") || raw.eq_ignore_ascii_case(b"notch") {
        "no"
    } else if raw.eq_ignore_ascii_case(b"ap") || raw.eq_ignore_ascii_case(b"allpass") {
        "ap"
    } else {
        "pk"
    }
}

/// Zero-alloc JSON string serialization for parseEqualizerApoText.
pub fn parse_apo_str(raw: &str) -> String {
    let mut preamp_db = 0.0f64;
    let mut current_channel = "BOTH";
    let mut filters_json = String::with_capacity(raw.len().min(4096) + 64);
    let mut first = true;
    for raw_line in raw.split('\n') {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let b = line.as_bytes();
        // Preamp: ^Preamp:\s*([+-]?\d+(?:\.\d+)?)\s*dB (case-insensitive)
        if let Some(mut i) = eat_ci(b, 0, b"preamp:") {
            i = skip_ws(b, i);
            if let Some((v, j)) = scan_signed_pre(b, i) {
                let k = skip_ws(b, j);
                if eat_ci(b, k, b"db").is_some() {
                    preamp_db += v;
                }
            }
            continue;
        }
        // Channel: ^Channel:\s*(.+)$
        if let Some(mut i) = eat_ci(b, 0, b"channel:") {
            i = skip_ws(b, i);
            let tok = line[i.min(line.len())..].trim().as_bytes();
            current_channel = if tok.eq_ignore_ascii_case(b"l")
                || tok.eq_ignore_ascii_case(b"left")
                || tok == b"1"
            {
                "L"
            } else if tok.eq_ignore_ascii_case(b"r")
                || tok.eq_ignore_ascii_case(b"right")
                || tok == b"2"
            {
                "R"
            } else {
                "BOTH"
            };
            continue;
        }
        let Some(mut i) = eat_ci(b, 0, b"filter") else { continue };
        if let Some(j) = skip_ws1(b, i) {
            if let Some((_, k)) = scan_unsigned(b, j) {
                i = k;
            }
        }
        if b.get(i) != Some(&b':') {
            continue;
        }
        i += 1;
        i = skip_ws(b, i);
        let enabled = if let Some(j) = eat_ci(b, i, b"on") {
            if b.get(j).map(|c| (*c as char).is_whitespace()).unwrap_or(false) {
                i = j;
                true
            } else {
                continue;
            }
        } else if let Some(j) = eat_ci(b, i, b"off") {
            if b.get(j).map(|c| (*c as char).is_whitespace()).unwrap_or(false) {
                i = j;
                false
            } else {
                continue;
            }
        } else {
            continue;
        };
        let Some(j) = skip_ws1(b, i) else { continue };
        i = j;
        let tstart = i;
        while i < b.len() && b[i].is_ascii_alphabetic() {
            i += 1;
        }
        if i == tstart {
            continue;
        }
        let ty = apo_type_code(&b[tstart..i]);
        let Some(j) = skip_ws1(b, i) else { continue };
        i = j;
        let Some(j) = eat_ci(b, i, b"fc") else { continue };
        i = j;
        let Some(j) = skip_ws1(b, i) else { continue };
        i = j;
        let Some((f0v, j)) = scan_unsigned(b, i) else { continue };
        i = skip_ws(b, j);
        let Some(j) = eat_ci(b, i, b"hz") else { continue };
        i = j;
        let mut gain_db = 0.0f64;
        if let Some(mark) = try_gain_clause(b, i) {
            gain_db = mark.0;
            i = mark.1;
        }
        let q = try_q_clause(b, i).map(|m| m.0).unwrap_or(0.7071);
        let f0 = if f0v == 0.0 { 1000.0 } else { f0v };
        if !first {
            filters_json.push(',');
        }
        first = false;
        filters_json.push_str(if enabled {
            "{\"enabled\":true,\"type\":\""
        } else {
            "{\"enabled\":false,\"type\":\""
        });
        filters_json.push_str(ty);
        filters_json.push_str("\",\"f0\":");
        push_js_num(&mut filters_json, f0);
        filters_json.push_str(",\"gainDb\":");
        push_js_num(&mut filters_json, gain_db);
        filters_json.push_str(",\"q\":");
        push_js_num(&mut filters_json, q);
        filters_json.push_str(",\"channel\":\"");
        filters_json.push_str(current_channel);
        filters_json.push_str("\"}");
    }
    let mut out = String::with_capacity(filters_json.len() + 48);
    out.push_str("{\"preampDb\":");
    push_js_num(&mut out, preamp_db);
    out.push_str(",\"filters\":[");
    out.push_str(&filters_json);
    out.push_str("]}");
    out
}

/// parseEqualizerApoText core (filter ids excluded — JS stamps
/// `apo_${Date.now()}_${idx}`; callers assign ids when wiring).
pub fn parse_apo(raw: &str) -> Value {
    serde_json::from_str(&parse_apo_str(raw)).unwrap()
}

fn scan_signed_pre(s: &[u8], i: usize) -> Option<(f64, usize)> {
    let start = i;
    let mut j = i;
    if j < s.len() && (s[j] == b'+' || s[j] == b'-') {
        j += 1;
    }
    let (v, k) = scan_unsigned(s, j)?;
    let signed = if s[start] == b'-' { -v } else { v };
    Some((signed, k))
}

fn try_gain_clause(b: &[u8], i: usize) -> Option<(f64, usize)> {
    let j = skip_ws1(b, i)?;
    let j = eat_ci(b, j, b"gain")?;
    let j = skip_ws1(b, j)?;
    let (v, j) = scan_signed_pre(b, j)?;
    let j = skip_ws(b, j);
    let j = eat_ci(b, j, b"db")?;
    Some((v, j))
}

fn try_q_clause(b: &[u8], i: usize) -> Option<(f64, usize)> {
    let j = skip_ws1(b, i)?;
    let j = eat_ci(b, j, b"q")?;
    let j = skip_ws1(b, j)?;
    let (v, j) = scan_unsigned(b, j)?;
    Some((v, j))
}

#[no_mangle]
pub extern "C" fn parse_apo_json(
    text_ptr: usize,
    text_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let raw = super::sl_u8_c(text_ptr, super::n32(text_len));
    let text = match std::str::from_utf8(raw) {
        Ok(s) => std::borrow::Cow::Borrowed(s),
        Err(_) => String::from_utf8_lossy(raw),
    };
    super::write_text_out(&parse_apo_str(&text), out_ptr, out_cap)
}

// ---------------------------------------------------------------------------
// PEQ normalization + preset-load transform (JSON Value level).
// ---------------------------------------------------------------------------

const NON_GAIN_TYPES: [&str; 6] = ["lp", "hp", "bp", "no", "notch", "ap"];
const DEFAULT_15_BAND_FREQS: [f64; 15] = [
    25.0, 40.0, 63.0, 100.0, 160.0, 250.0, 400.0, 630.0, 1000.0, 1600.0, 2500.0, 4000.0, 6300.0,
    10000.0, 16000.0,
];
const FK: [&str; 15] = ["f0","f1","f2","f3","f4","f5","f6","f7","f8","f9","f10","f11","f12","f13","f14"];
const GK: [&str; 15] = ["g0","g1","g2","g3","g4","g5","g6","g7","g8","g9","g10","g11","g12","g13","g14"];
const QK: [&str; 15] = ["q0","q1","q2","q3","q4","q5","q6","q7","q8","q9","q10","q11","q12","q13","q14"];
const TK: [&str; 15] = ["t0","t1","t2","t3","t4","t5","t6","t7","t8","t9","t10","t11","t12","t13","t14"];
const EK: [&str; 15] = ["e0","e1","e2","e3","e4","e5","e6","e7","e8","e9","e10","e11","e12","e13","e14"];

pub fn is_non_gain_type(t: &str) -> bool {
    NON_GAIN_TYPES.contains(&t)
}

fn json_num(x: f64) -> Value {
    // JS JSON.stringify prints integral floats without a decimal point.
    if x.fract() == 0.0 && x.abs() < 9.0e15 {
        json!(x as i64)
    } else {
        json!(x)
    }
}

/// normalizePeqStageParameters core (mutates the stage Value).
pub fn normalize_peq_stage(stage: &mut Value) {
    let obj = stage.as_object_mut().expect("stage object");
    if !obj.get("parameters").map(|p| p.is_object()).unwrap_or(false) {
        obj.insert("parameters".into(), json!({}));
    }
    let p = obj.get_mut("parameters").unwrap();
    let params = p.as_object_mut().unwrap();
    if !params.get("mg").map(|v| v.is_number()).unwrap_or(false) {
        params.insert("mg".into(), json!(0));
    }
    for b in 0..15 {
        if !params.get(FK[b]).map(|v| v.is_number()).unwrap_or(false) {
            params.insert(FK[b].into(), json_num(DEFAULT_15_BAND_FREQS[b]));
        }
        if !params.get(GK[b]).map(|v| v.is_number()).unwrap_or(false) {
            params.insert(GK[b].into(), json!(0));
        }
        if !params.get(QK[b]).map(|v| v.is_number()).unwrap_or(false) {
            params.insert(QK[b].into(), json!(1));
        }
        if !params.get(TK[b]).map(|v| v.is_string()).unwrap_or(false) {
            params.insert(TK[b].into(), json!("pk"));
        }
        if !params.get(EK[b]).map(|v| v.is_boolean()).unwrap_or(false) {
            params.insert(EK[b].into(), json!(false));
        }
    }
    let need_snapshot = match obj.get("_origParams") {
        Some(Value::Null) | None => true,
        Some(Value::Bool(false)) => true,
        Some(Value::Number(n)) => n.as_f64() == Some(0.0),
        Some(Value::String(s)) => s.is_empty(),
        Some(_) => false,
    };
    if need_snapshot {
        let snap = obj.get("parameters").cloned().unwrap_or(json!({}));
        obj.insert("_origParams".into(), snap);
    }
}

/// loadEffeTunePresetObject pure transform. Returns (preset, repaired).
pub fn preset_load_transform_in_place(parsed: &mut Value) -> Result<bool, ()> {
    let mut repaired = false;
    let stages = parsed
        .get_mut("pipeline")
        .and_then(|p| p.as_array_mut())
        .ok_or(())?;
    for stage in stages.iter_mut() {
        if !stage.get("enabled").map(|v| v.is_boolean()).unwrap_or(false) {
            if let Some(o) = stage.as_object_mut() {
                o.insert("enabled".into(), json!(true));
            }
        }
        let kind = match stage.get("name").and_then(|v| v.as_str()).unwrap_or("") {
            "15Band PEQ" | "PEQ" => 1u8,
            "IR Reverb" => 2u8,
            _ => 0u8,
        };
        if kind == 1 {
            normalize_peq_stage(stage);
        } else if kind == 2 {
            let needs_params = !stage
                .get("parameters")
                .map(|p| p.is_object())
                .unwrap_or(false);
            if needs_params {
                if let Some(o) = stage.as_object_mut() {
                    o.insert("parameters".into(), json!({}));
                }
            }
            let mut dw_clamped: Option<f64> = None;
            if let Some(dw) = stage
                .get("parameters")
                .and_then(|p| p.get("dw"))
                .and_then(|v| v.as_f64())
            {
                if dw > 12.0 || dw < -96.0 {
                    dw_clamped = Some(dw.clamp(-96.0, 12.0));
                    repaired = true;
                }
            }
            if let Some(c) = dw_clamped {
                if let Some(p) = stage.get_mut("parameters").and_then(|p| p.as_object_mut()) {
                    p.insert("dw".into(), json!(c));
                }
            }
            let snap = stage.get("parameters").cloned().unwrap_or(json!({}));
            if let Some(o) = stage.as_object_mut() {
                o.insert("_origIrParams".into(), snap);
            }
        }
    }
    Ok(repaired)
}

pub fn preset_load_transform(parsed: &Value) -> Result<(Value, bool), ()> {
    let mut cloned = parsed.clone();
    let repaired = preset_load_transform_in_place(&mut cloned)?;
    Ok((cloned, repaired))
}

#[no_mangle]
pub extern "C" fn normalize_peq_json(
    stage_ptr: usize,
    stage_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let raw = super::sl_u8_c(stage_ptr, super::n32(stage_len));
    let mut stage: Value = match serde_json::from_slice(raw) {
        Ok(v) => v,
        Err(_) => return -1,
    };
    normalize_peq_stage(&mut stage);
    super::write_text_out(&stage.to_string(), out_ptr, out_cap)
}

#[no_mangle]
pub extern "C" fn preset_load_json(
    preset_ptr: usize,
    preset_len: i32,
    out_ptr: usize,
    out_cap: i32,
) -> i32 {
    let raw = super::sl_u8_c(preset_ptr, super::n32(preset_len));
    let mut parsed: Value = match serde_json::from_slice(raw) {
        Ok(v) => v,
        Err(_) => return -1,
    };
    match preset_load_transform_in_place(&mut parsed) {
        Ok(repaired) => {
            let mut out = String::with_capacity(raw.len() + 256);
            out.push_str("{\"preset\":");
            if serde_json::to_writer(unsafe { out.as_mut_vec() }, &parsed).is_err() {
                return -1;
            }
            out.push_str(if repaired {
                ",\"repairedLegacyIrDw\":true}"
            } else {
                ",\"repairedLegacyIrDw\":false}"
            });
            super::write_text_out(&out, out_ptr, out_cap)
        }
        Err(()) => -1,
    }
}

// ---------------------------------------------------------------------------
// Auditory window + small helpers.
// ---------------------------------------------------------------------------

pub fn auditory_window_into(samples: &[f64], fs: f64, mode: i32, out: &mut [f64]) {
    let len = samples.len().min(out.len());
    out.fill(0.0);
    if mode == 0 {
        out[..len].copy_from_slice(&samples[..len]);
        return;
    }
    let (cutoff_sec, fade_sec) = if mode == 1 {
        (0.020, 0.003)
    } else {
        (0.050, 0.005)
    };
    let cutoff = (cutoff_sec * fs).round().min(len as f64) as usize;
    let fade = ((fade_sec * fs).round() as i64).max(1) as usize;
    let fade_start = cutoff.saturating_sub(fade);
    for i in 0..cutoff {
        if i < fade_start {
            out[i] = samples[i];
        } else {
            let u = (i - fade_start) as f64 / fade as f64;
            let w = 0.5 * (1.0 + (std::f64::consts::PI * u).cos());
            out[i] = samples[i] * w;
        }
    }
}

#[no_mangle]
pub extern "C" fn auditory_window(
    in_ptr: usize,
    len: i32,
    fs: f64,
    mode: i32,
    out_ptr: usize,
) -> i32 {
    let n = super::n32(len);
    if in_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let input = super::sl_f64_c(in_ptr, n);
    let out = super::sl_f64(out_ptr, n);
    auditory_window_into(input, fs, mode, out);
    1
}

#[no_mangle]
pub extern "C" fn next_power_of_2(n: i32) -> i32 {
    let mut p: i64 = 1;
    let target = n as i64;
    while p < target {
        p <<= 1;
    }
    p as i32
}

/// WAV channel-layout decision from parseWavBuffer:
/// 4 = first four direct, 2 = stereo ipsilateral map, 1 = mono duplicate.
#[no_mangle]
pub extern "C" fn wav_layout_code(num_channels: i32) -> i32 {
    if num_channels >= 4 {
        4
    } else if num_channels == 2 {
        2
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iem_three_col_and_single_col() {
        let v = parse_iem("20 1.5 2.5\n100 -1 0.5\n1000 0 0\n", 0).unwrap();
        assert_eq!(v["left"].as_array().unwrap().len(), 3);
        assert_eq!(v["right"].as_array().unwrap().len(), 3);
        let v2 = parse_iem("# c\n20 1.5\n100 -1\n1000 0\n", 1).unwrap();
        assert_eq!(v2["right"], Value::Null);
    }

    #[test]
    fn apo_parses_preamp_channel_filter() {
        let v = parse_apo("Preamp: -3.5 dB\nChannel: L\nFilter 1: ON PK Fc 1000 Hz Gain 6 dB Q 1.41\nFilter 2: OFF LPQ Fc 200 Hz Q 0.7071\n");
        assert_eq!(v["preampDb"], json!(-3.5));
        let f = v["filters"].as_array().unwrap();
        assert_eq!(f.len(), 2);
        assert_eq!(f[0]["type"], json!("pk"));
        assert_eq!(f[0]["channel"], json!("L"));
        assert_eq!(f[1]["enabled"], json!(false));
        assert_eq!(f[1]["q"], json!(0.7071));
    }

    #[test]
    fn normalize_defaults_and_snapshot() {
        let mut stage = json!({ "name": "15Band PEQ", "parameters": { "mg": "x", "e0": true, "t0": "ls" } });
        normalize_peq_stage(&mut stage);
        let p = &stage["parameters"];
        assert_eq!(p["mg"], json!(0));
        assert_eq!(p["f0"], json!(25));
        assert_eq!(p["f14"], json!(16000));
        assert_eq!(p["t0"], json!("ls"));
        assert!(stage.get("_origParams").is_some());
    }

    #[test]
    fn default_freqs_match_targets_asset() {
        let t = super::super::assets::targets().unwrap();
        assert_eq!(t.default_15_band_freqs.as_slice(), &DEFAULT_15_BAND_FREQS);
    }

    #[test]
    fn window_matches_js_shape() {
        let samples: Vec<f64> = (0..48000).map(|i| i as f64).collect();
        let mut out = vec![0.0; samples.len()];
        auditory_window_into(&samples, 48000.0, 2, &mut out);
        assert_eq!(out[0], 0.0);
        assert_eq!(out[2159], 2159.0); // fade starts at 2400-240=2160
        // fade end (2400) -> 0
        assert!(out[2400].abs() < 1e-9, "{}", out[2400]);
    }
}
