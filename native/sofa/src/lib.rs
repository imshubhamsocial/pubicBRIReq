//! Lazy SOFA (HDF5) dataset extraction via hdf5-pure.
//! Split out of ash-core so boot WASM never ships hdf5-pure or flate2;
//! js/ash-worker-pool.js loads vendor/sofa/sofa.wasm only when a .sofa
//! file is actually parsed and drops the instance afterwards so memory
//! from large personal SOFA files is reclaimed immediately.

#[cfg(all(not(target_feature = "atomics"), target_family = "wasm"))]
#[global_allocator]
static TALC: talc::wasm::WasmDynamicTalc = talc::wasm::new_wasm_dynamic_allocator();

use hdf5_pure::File;

pub const SOFA_OK: i32 = 0;
pub const SOFA_ERR_PARSE: i32 = 1;
pub const SOFA_ERR_MISSING_IR: i32 = 2;
pub const SOFA_ERR_UNSUPPORTED: i32 = 3;

pub const SOFA_DS_IR: u32 = 0;
pub const SOFA_DS_POS: u32 = 1;
pub const SOFA_DS_DELAY: u32 = 2;

#[no_mangle]
pub extern "C" fn alloc_bytes(n: i32) -> usize {
    let words = (n.max(0) as usize).div_ceil(8).max(1);
    let mut v = vec![0u64; words];
    let ptr = v.as_mut_ptr() as usize;
    std::mem::forget(v);
    ptr
}

#[no_mangle]
pub extern "C" fn free_bytes(ptr: usize, n: i32) {
    if ptr == 0 {
        return;
    }
    let words = (n.max(0) as usize).div_ceil(8).max(1);
    let v: Vec<u64> = unsafe { Vec::from_raw_parts(ptr as *mut u64, words, words) };
    drop(v);
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    1
}

fn n32(v: i32) -> usize {
    v.max(0) as usize
}

fn open(data: &[u8]) -> Result<File, i32> {
    File::from_bytes(data.to_vec()).map_err(|_| SOFA_ERR_PARSE)
}

fn find_ds(file: &File, dotted: &str) -> Result<hdf5_pure::Dataset, hdf5_pure::Error> {
    match file.dataset(dotted) {
        Ok(ds) => Ok(ds),
        Err(_) => file.dataset(&dotted.replacen('.', "/", 1)),
    }
}

fn shape_of(file: &File, path: &str) -> Result<Vec<u64>, i32> {
    let ds = find_ds(file, path).map_err(|_| SOFA_ERR_UNSUPPORTED)?;
    ds.shape().map_err(|_| SOFA_ERR_UNSUPPORTED)
}

fn elems(shape: &[u64]) -> u64 {
    shape.iter().product()
}

fn attr_str(file: &File, path: &str, name: &str) -> String {
    let Ok(ds) = find_ds(file, path) else { return String::new() };
    let Ok(attrs) = ds.attrs() else { return String::new() };
    match attrs.get(name) {
        Some(v) => v.as_str().unwrap_or("").trim_end_matches('\0').trim().to_string(),
        None => String::new(),
    }
}

pub fn sofa_info_impl(data: &[u8], meta: &mut [f64], strs: &mut [u8]) -> i32 {
    let file = match open(data) {
        Ok(f) => f,
        Err(e) => return e,
    };
    let ir_shape = match shape_of(&file, "Data.IR") {
        Ok(s) => s,
        Err(_) => return SOFA_ERR_MISSING_IR,
    };
    let (m, r, n) = match ir_shape.len() {
        0 => (1u64, 1u64, 0u64),
        1 => (1, 1, ir_shape[0]),
        2 => (ir_shape[0], 1, ir_shape[1]),
        _ => (ir_shape[0], ir_shape[1], ir_shape[2]),
    };
    let mut fs = 48000.0f64;
    if let Ok(ds) = find_ds(&file, "Data.SamplingRate") {
        if let Ok(v) = ds.read_f64() {
            if !v.is_empty() && v[0].is_finite() && v[0] > 0.0 {
                fs = v[0];
            }
        }
    }
    let (pos_elems, has_pos) = match shape_of(&file, "SourcePosition") {
        Ok(s) => (elems(&s), 1.0),
        Err(_) => (0, 0.0),
    };
    let (delay_elems, delay_shape, has_delay) = match shape_of(&file, "Data.Delay") {
        Ok(s) => (elems(&s), s, 1.0),
        Err(_) => (0, Vec::new(), 0.0),
    };
    let ty = attr_str(&file, "SourcePosition", "Type");
    let units = attr_str(&file, "SourcePosition", "Units");
    let mut used = 0usize;
    for part in [ty.as_bytes(), units.as_bytes()] {
        for &b in part {
            if used < strs.len() {
                strs[used] = b;
                used += 1;
            }
        }
        if used < strs.len() {
            strs[used] = 0;
            used += 1;
        }
    }
    meta[0] = m as f64;
    meta[1] = r as f64;
    meta[2] = n as f64;
    meta[3] = fs;
    meta[4] = pos_elems as f64;
    meta[5] = delay_elems as f64;
    meta[6] = delay_shape.len() as f64;
    for i in 0..4 {
        meta[7 + i] = delay_shape.get(i).copied().unwrap_or(0) as f64;
    }
    meta[11] = used as f64;
    meta[12] = has_pos;
    meta[13] = has_delay;
    SOFA_OK
}

fn dataset_path(which: u32) -> Result<&'static str, i32> {
    match which {
        SOFA_DS_IR => Ok("Data.IR"),
        SOFA_DS_POS => Ok("SourcePosition"),
        SOFA_DS_DELAY => Ok("Data.Delay"),
        _ => Err(SOFA_ERR_UNSUPPORTED),
    }
}

pub fn sofa_decode_f32_impl(data: &[u8], which: u32, out: &mut [f32]) -> bool {
    let Ok(path) = dataset_path(which) else { return false };
    let Ok(file) = open(data) else { return false };
    let Ok(ds) = find_ds(&file, path) else { return false };
    let Ok(v) = ds.read_f32() else { return false };
    if v.len() != out.len() {
        return false;
    }
    out.copy_from_slice(&v);
    true
}

pub fn sofa_decode_f64_impl(data: &[u8], which: u32, out: &mut [f64]) -> bool {
    let Ok(path) = dataset_path(which) else { return false };
    let Ok(file) = open(data) else { return false };
    let Ok(ds) = find_ds(&file, path) else { return false };
    let Ok(v) = ds.read_f64() else { return false };
    if v.len() != out.len() {
        return false;
    }
    out.copy_from_slice(&v);
    true
}

#[no_mangle]
pub extern "C" fn sofa_info(
    data_ptr: usize,
    data_len: i32,
    meta_out: usize,
    strs_out: usize,
    strs_cap: i32,
) -> i32 {
    if data_ptr == 0 || meta_out == 0 {
        return SOFA_ERR_PARSE;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n32(data_len)) };
    let meta = unsafe { core::slice::from_raw_parts_mut(meta_out as *mut f64, 16) };
    let strs = if strs_out == 0 {
        &mut []
    } else {
        unsafe { core::slice::from_raw_parts_mut(strs_out as *mut u8, n32(strs_cap)) }
    };
    sofa_info_impl(data, meta, strs)
}

#[no_mangle]
pub extern "C" fn sofa_decode_f32(
    data_ptr: usize,
    data_len: i32,
    which: u32,
    out_ptr: usize,
    n_out: i32,
) -> i32 {
    if data_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n32(data_len)) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_ptr as *mut f32, n32(n_out)) };
    sofa_decode_f32_impl(data, which, out) as i32
}

#[no_mangle]
pub extern "C" fn sofa_decode_f64(
    data_ptr: usize,
    data_len: i32,
    which: u32,
    out_ptr: usize,
    n_out: i32,
) -> i32 {
    if data_ptr == 0 || out_ptr == 0 {
        return 0;
    }
    let data = unsafe { core::slice::from_raw_parts(data_ptr as *const u8, n32(data_len)) };
    let out = unsafe { core::slice::from_raw_parts_mut(out_ptr as *mut f64, n32(n_out)) };
    sofa_decode_f64_impl(data, which, out) as i32
}

#[cfg(test)]
mod tests {
    use super::*;
    use hdf5_pure::{AttrValue, FileBuilder};

    #[test]
    fn fixture_roundtrip() {
        let mut b = FileBuilder::new();
        let mut data = b.create_group("Data");
        data.create_dataset("IR")
            .with_f64_data(&[0.1f64, -0.2, 0.3, -0.4, 0.5, -0.6, 0.7, -0.8, 0.9, -1.0, 0.25, -0.25, 1.5, -1.5, 2.5, -2.5])
            .with_shape(&[2u64, 2, 4]);
        data.create_dataset("SamplingRate").with_f64_data(&[44100.0f64]);
        data.create_dataset("Delay")
            .with_f64_data(&[0.0f64, 1.0, 2.0, 3.0])
            .with_shape(&[2u64, 2]);
        b.add_group(data.finish());
        let mut sp = b.create_dataset("SourcePosition");
        sp.with_f32_data(&[10.0f32, 20.0, 30.0, 40.0, 50.0, 60.0])
            .with_shape(&[2u64, 3]);
        sp.set_attr("Type", AttrValue::String("spherical".into()));
        sp.set_attr("Units", AttrValue::String("degree".into()));
        let bytes = b.finish().unwrap();

        let mut meta = [0.0f64; 16];
        let mut strs = [0u8; 64];
        assert_eq!(sofa_info_impl(&bytes, &mut meta, &mut strs), SOFA_OK);
        assert_eq!(&meta[0..4], &[2.0, 2.0, 4.0, 44100.0]);
        assert_eq!(meta[4], 6.0);
        assert_eq!(meta[5], 4.0);
        assert_eq!(&meta[6..8], &[2.0, 2.0]);
        let used = meta[11] as usize;
        let text = std::str::from_utf8(&strs[..used]).unwrap();
        assert!(text.starts_with("spherical\0degree\0"), "attrs: {text:?}");

        let mut ir = [0.0f32; 16];
        assert!(sofa_decode_f32_impl(&bytes, SOFA_DS_IR, &mut ir));
        assert!((ir[0] - 0.1f32).abs() < 1e-7 && (ir[15] + 2.5f32).abs() < 1e-7);

        let mut pos = [0.0f64; 6];
        assert!(sofa_decode_f64_impl(&bytes, SOFA_DS_POS, &mut pos));
        assert_eq!(pos, [10.0, 20.0, 30.0, 40.0, 50.0, 60.0]);

        let mut delay = [0.0f64; 4];
        assert!(sofa_decode_f64_impl(&bytes, SOFA_DS_DELAY, &mut delay));
        assert_eq!(delay, [0.0, 1.0, 2.0, 3.0]);

        let mut short = [0.0f32; 3];
        assert!(!sofa_decode_f32_impl(&bytes, SOFA_DS_IR, &mut short));
        assert_eq!(sofa_info_impl(b"not hdf5 at all", &mut meta, &mut strs), SOFA_ERR_PARSE);
    }
}
