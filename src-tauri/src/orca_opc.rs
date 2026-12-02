//! Reader for OrcaSlicer's per-vendor system preset cache, `<vendor>.opc`.
//!
//! Since OrcaSlicer 2.5 a packaged build ships, and installs into
//! `<datadir>/system/`, one binary `.opc` file per vendor instead of the vendor's
//! preset JSON tree. A user preset still names its system parent by `inherits`,
//! so flattening the user's printer for a project handoff has to read these.
//!
//! The format is defined in OrcaSlicer's `src/libslic3r/PresetCacheFormat.{hpp,cpp}`
//! (design notes in `docs/HLSD/preset-cache.md`), `CACHE_VERSION` 2 as of v2.5.2:
//!
//! ```text
//! header (20 bytes, little endian, packed):
//!   u32 magic "ZCRO" (0x4F52435A)   u32 cache version
//!   u64 body size (= file size - 20) u32 CRC-32 of the body
//! body (cereal binary archive; a string or container size is a u64):
//!   u32 cache version, string vendor name, string vendor version
//!   dictionary: vec<string> option keys, vec<u16> their ConfigOptionType,
//!               vec<string> enum value names ([0] is always "")
//!   map<string, VendorProfile>        (skipped here)
//!   process entries, filament entries, machine entries:
//!     u32 count, then per entry:
//!       string name, string sub_path,
//!       config: u32 count, then per option u16 key index + value by type,
//!       string inherits, vec<string> includes, string description,
//!       string instantiation, string setting_id, string filament_id,
//!       vec<string> renamed_from
//!   u64 parse error count
//! ```
//!
//! Each entry is the preset in SOURCE form: its own keys plus the names it
//! inherits and includes, exactly what its JSON file stated. Values are turned
//! back into the strings Orca's own JSON presets carry ("0.42", "15%", "1",
//! "0x0", "nil"), so a cache entry and a JSON preset flatten the same way.
//!
//! The file is user-local but read as untrusted: every length is checked against
//! the bytes actually left before anything is allocated on its strength, the
//! file size is capped, and every failure is an error naming what was wrong,
//! never a panic and never a partially read vendor.

use std::path::Path;

/// Little-endian "ZCRO" — Orca's `CACHE_MAGIC` 0x4F52435A ("ORCZ" as a u32).
const MAGIC: u32 = 0x4F52_435A;
/// The only layout this reader understands (Orca's `CACHE_VERSION`).
pub const CACHE_VERSION: u32 = 2;
const HEADER_LEN: usize = 20;
/// The biggest shipped vendor (Creality) is about 2 MB; the whole profile tree
/// of every vendor together is well under this.
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// Orca indexes the dictionary with a u16.
const MAX_DICT: u64 = 0xFFFF;
/// A count from the file is a promise to allocate; like Orca's own reader
/// (MAX_RESERVED_ENTRIES), reserve at most this much up front and let the
/// vector grow past it as elements actually arrive.
const MAX_RESERVE: usize = 4096;

/// One preset as the cache states it, ready to flatten like a preset JSON.
#[derive(Debug, Clone)]
pub struct OpcPreset {
    pub name: String,
    pub inherits: String,
    pub includes: Vec<String>,
    pub instantiation: String,
    /// Names this preset had before a vendor renamed it. A user preset saved
    /// against an old name still finds its parent through these.
    pub renamed_from: Vec<String>,
    /// The preset's own keys, each a JSON string or array of strings.
    pub config: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone)]
pub struct OpcVendor {
    pub vendor: String,
    pub version: String,
    pub process: Vec<OpcPreset>,
    pub filament: Vec<OpcPreset>,
    pub machine: Vec<OpcPreset>,
}

/// Read and parse one `.opc` file.
pub fn read_opc(path: &Path) -> Result<OpcVendor, String> {
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len > MAX_FILE_BYTES {
        return Err(format!("{len} bytes is larger than any OrcaSlicer preset cache ({MAX_FILE_BYTES} max)"));
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    parse_opc(&bytes)
}

/// Parse a whole `.opc` image. Strict: header, CRC, version, and that the body
/// ends exactly where the last field does.
pub fn parse_opc(bytes: &[u8]) -> Result<OpcVendor, String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(format!("{} bytes is larger than any OrcaSlicer preset cache", bytes.len()));
    }
    if bytes.len() < HEADER_LEN {
        return Err("too short to be an OrcaSlicer preset cache".into());
    }
    let mut h = Reader::new(&bytes[..HEADER_LEN]);
    if h.u32()? != MAGIC {
        return Err("not an OrcaSlicer preset cache (bad magic)".into());
    }
    let header_version = h.u32()?;
    let body_len = h.u64()?;
    let crc = h.u32()?;
    let body = &bytes[HEADER_LEN..];
    if body_len != body.len() as u64 || body_len == 0 {
        return Err(format!("header says {body_len} body bytes, the file has {} (truncated or padded)", body.len()));
    }
    if header_version != CACHE_VERSION {
        return Err(unsupported_version(header_version));
    }
    if crc32fast::hash(body) != crc {
        return Err("checksum mismatch (the file is damaged)".into());
    }

    let mut r = Reader::new(body);
    let body_version = r.u32()?;
    if body_version != CACHE_VERSION {
        return Err(unsupported_version(body_version));
    }
    let vendor = r.string()?;
    let version = r.string()?;

    let keys = r.vec_string()?;
    let types = r.vec_u16()?;
    let enums = r.vec_string()?;
    if keys.len() != types.len() {
        return Err("option dictionary key and type tables differ in length".into());
    }
    if keys.len() as u64 > MAX_DICT || enums.len() as u64 > MAX_DICT {
        return Err("option dictionary is larger than the u16 it is indexed with".into());
    }
    if enums.first().map(|s| !s.is_empty()).unwrap_or(true) {
        return Err("option dictionary is missing its unnamed-enum slot".into());
    }
    let dict = Dict { keys, types, enums };

    skip_vendor_map(&mut r)?;
    let process = read_entries(&mut r, &dict)?;
    let filament = read_entries(&mut r, &dict)?;
    let machine = read_entries(&mut r, &dict)?;
    let _parse_errors = r.u64()?;
    if r.remaining() != 0 {
        return Err(format!("{} unexpected bytes after the last preset", r.remaining()));
    }
    Ok(OpcVendor { vendor, version, process, filament, machine })
}

fn unsupported_version(v: u32) -> String {
    format!("preset cache format version {v}; this SindriCAD reads version {CACHE_VERSION} (OrcaSlicer 2.5)")
}

struct Dict {
    keys: Vec<String>,
    types: Vec<u16>,
    enums: Vec<String>,
}

/// Bounds-checked little-endian cursor. Nothing here can panic: every read
/// checks what is left first.
struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Reader { buf, pos: 0 }
    }
    fn remaining(&self) -> usize {
        self.buf.len() - self.pos
    }
    fn take(&mut self, n: usize) -> Result<&'a [u8], String> {
        if n > self.remaining() {
            return Err(format!("truncated at byte {} (wanted {n} more, {} left)", self.pos, self.remaining()));
        }
        let s = &self.buf[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn arr<const N: usize>(&mut self) -> Result<[u8; N], String> {
        let mut a = [0u8; N];
        a.copy_from_slice(self.take(N)?);
        Ok(a)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.arr()?))
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.arr()?))
    }
    fn i32(&mut self) -> Result<i32, String> {
        Ok(i32::from_le_bytes(self.arr()?))
    }
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.arr()?))
    }
    fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.arr()?))
    }
    /// A cereal size tag for `elem` bytes per element, refused when the
    /// elements could not fit in what is left (so a garbage length never sizes
    /// an allocation).
    fn count(&mut self, elem: usize) -> Result<usize, String> {
        let at = self.pos;
        let n = self.u64()?;
        let need = n.checked_mul(elem.max(1) as u64);
        match need {
            Some(b) if b <= self.remaining() as u64 => Ok(n as usize),
            _ => Err(format!("length {n} at byte {at} runs past the end of the file")),
        }
    }
    fn string(&mut self) -> Result<String, String> {
        let n = self.count(1)?;
        let b = self.take(n)?;
        // Orca keeps whatever bytes the JSON had; a stray invalid sequence must
        // not cost the user the whole vendor.
        Ok(String::from_utf8_lossy(b).into_owned())
    }
    fn vec_string(&mut self) -> Result<Vec<String>, String> {
        let n = self.count(8)?; // each string is at least its 8-byte length
        let mut v = Vec::with_capacity(n.min(MAX_RESERVE));
        for _ in 0..n {
            v.push(self.string()?);
        }
        Ok(v)
    }
    fn vec_u16(&mut self) -> Result<Vec<u16>, String> {
        let n = self.count(2)?;
        (0..n).map(|_| self.u16()).collect()
    }
}

/// `std::map<std::string, VendorProfile>` — read past, field by field, in the
/// order `VendorProfile::serialize` writes them (Preset.hpp).
fn skip_vendor_map(r: &mut Reader) -> Result<(), String> {
    let vendors = r.count(8)?;
    for _ in 0..vendors {
        r.string()?; // map key
        for _ in 0..5 {
            r.string()?; // name, id, config_version (as text), config_update_url, changelog_url
        }
        let models = r.count(8)?;
        for _ in 0..models {
            r.string()?; // id
            r.string()?; // name
            r.string()?; // model_id
            r.u8()?; // technology (PrinterTechnology : unsigned char)
            r.string()?; // family
            r.vec_string()?; // variants (PrinterVariant is just its name)
            r.vec_string()?; // default_materials
            r.vec_string()?; // not_support_bed_types
            for _ in 0..9 {
                // bed_model, bed_texture, image_bed_type, bottom_texture_end_name,
                // use_double_extruder_default_texture, bottom_texture_rect,
                // bottom_texture_rect_longer, middle_texture_rect, hotend_model
                r.string()?;
            }
        }
        r.vec_string()?; // default_filaments (std::set)
        r.vec_string()?; // default_sla_materials (std::set)
    }
    Ok(())
}

fn read_entries(r: &mut Reader, dict: &Dict) -> Result<Vec<OpcPreset>, String> {
    let n = r.u32()? as usize;
    // An entry is at least 9 sizes long; refuse a count that cannot fit.
    if n.saturating_mul(9 * 8) > r.remaining() {
        return Err(format!("{n} presets cannot fit in the {} bytes left", r.remaining()));
    }
    let mut out = Vec::with_capacity(n.min(MAX_RESERVE));
    for _ in 0..n {
        let name = r.string()?;
        let _sub_path = r.string()?;
        let config = read_config(r, dict).map_err(|e| format!("preset \"{name}\": {e}"))?;
        let inherits = r.string()?;
        let includes = r.vec_string()?;
        let _description = r.string()?;
        let instantiation = r.string()?;
        let _setting_id = r.string()?;
        let _filament_id = r.string()?;
        let renamed_from = r.vec_string()?;
        out.push(OpcPreset { name, inherits, includes, instantiation, renamed_from, config });
    }
    Ok(out)
}

// ConfigOptionType (Config.hpp).
pub(crate) const CO_VECTOR: u16 = 0x4000;
pub(crate) const CO_FLOAT: u16 = 1;
pub(crate) const CO_INT: u16 = 2;
pub(crate) const CO_STRING: u16 = 3;
pub(crate) const CO_PERCENT: u16 = 4;
pub(crate) const CO_FLOAT_OR_PERCENT: u16 = 5;
pub(crate) const CO_POINT: u16 = 6;
pub(crate) const CO_POINT3: u16 = 7;
pub(crate) const CO_BOOL: u16 = 8;
pub(crate) const CO_ENUM: u16 = 9;
pub(crate) const CO_POINTS_GROUPS: u16 = 10 + CO_VECTOR;
pub(crate) const CO_INTS_GROUPS: u16 = 11 + CO_VECTOR;

/// Orca's nil sentinels for nullable vectors (Config.hpp `nil_value()`).
const INT_NIL: i32 = i32::MAX;
const BOOL_NIL: u8 = u8::MAX;

fn read_config(r: &mut Reader, dict: &Dict) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    use serde_json::Value;
    let n = r.u32()? as usize;
    if n.saturating_mul(2) > r.remaining() {
        return Err(format!("{n} options cannot fit in the {} bytes left", r.remaining()));
    }
    let mut out = serde_json::Map::new();
    for _ in 0..n {
        let idx = r.u16()? as usize;
        let (key, ty) = match (dict.keys.get(idx), dict.types.get(idx)) {
            (Some(k), Some(t)) => (k, *t),
            _ => return Err(format!("option index {idx} is past the end of the dictionary")),
        };
        let v = read_value(r, dict, ty).map_err(|e| format!("option {key}: {e}"))?;
        out.insert(
            key.clone(),
            match v {
                Val::One(s) => Value::String(s),
                Val::Many(v) => Value::Array(v.into_iter().map(Value::String).collect()),
            },
        );
    }
    Ok(out)
}

enum Val {
    One(String),
    Many(Vec<String>),
}

/// A number the way a preset JSON spells it: shortest text that reads back to
/// the same double, never exponent notation. NaN is Orca's float nil.
fn num(x: f64) -> String {
    if x.is_nan() {
        "nil".into()
    } else {
        format!("{x}")
    }
}

fn read_value(r: &mut Reader, dict: &Dict, ty: u16) -> Result<Val, String> {
    use Val::{Many, One};
    Ok(match ty {
        CO_FLOAT => One(num(r.f64()?)),
        CO_INT => One(r.i32()?.to_string()),
        CO_STRING => One(r.string()?),
        CO_PERCENT => One(format!("{}%", num(r.f64()?))),
        CO_FLOAT_OR_PERCENT => {
            let v = r.f64()?;
            let pct = r.u8()? != 0;
            One(if pct { format!("{}%", num(v)) } else { num(v) })
        }
        CO_POINT => {
            let (x, y) = (r.f64()?, r.f64()?);
            One(format!("{},{}", num(x), num(y)))
        }
        CO_POINT3 => {
            let (x, y, z) = (r.f64()?, r.f64()?, r.f64()?);
            One(format!("{},{},{}", num(x), num(y), num(z)))
        }
        CO_BOOL => One(if r.u8()? != 0 { "1" } else { "0" }.into()),
        CO_ENUM | 0x4009 => {
            // Enums are written by NAME through the dictionary (PresetCacheFormat.cpp
            // save_enum_option): u32 count, then per value a u16 name index, and
            // for index 0 (a value the writer could not name) the raw i32.
            let cnt = r.u32()? as usize;
            if ty == CO_ENUM && cnt != 1 {
                return Err(format!("a scalar enum carrying {cnt} values"));
            }
            if cnt.saturating_mul(2) > r.remaining() {
                return Err(format!("{cnt} enum values cannot fit"));
            }
            let mut v = Vec::with_capacity(cnt.min(MAX_RESERVE));
            for _ in 0..cnt {
                let i = r.u16()? as usize;
                if i == 0 {
                    let raw = r.i32()?;
                    v.push(if raw == INT_NIL { "nil".into() } else { raw.to_string() });
                } else {
                    v.push(dict.enums.get(i).cloned().ok_or_else(|| format!("enum value index {i} is past the end of the dictionary"))?);
                }
            }
            if ty == CO_ENUM {
                One(v.pop().unwrap_or_default())
            } else {
                Many(v)
            }
        }
        // cereal writes a vector of arithmetic values as its size plus one raw block.
        t if t == CO_FLOAT | CO_VECTOR => {
            let n = r.count(8)?;
            Many((0..n).map(|_| r.f64().map(num)).collect::<Result<_, _>>()?)
        }
        t if t == CO_PERCENT | CO_VECTOR => {
            let n = r.count(8)?;
            Many(
                (0..n)
                    .map(|_| r.f64().map(|x| if x.is_nan() { "nil".into() } else { format!("{}%", num(x)) }))
                    .collect::<Result<_, _>>()?,
            )
        }
        t if t == CO_INT | CO_VECTOR => {
            let n = r.count(4)?;
            Many(
                (0..n)
                    .map(|_| r.i32().map(|i| if i == INT_NIL { "nil".into() } else { i.to_string() }))
                    .collect::<Result<_, _>>()?,
            )
        }
        t if t == CO_BOOL | CO_VECTOR => {
            // ConfigOptionBools is a vector<unsigned char>, one byte per value.
            let n = r.count(1)?;
            Many(
                r.take(n)?
                    .iter()
                    .map(|&b| match b {
                        BOOL_NIL => "nil".into(),
                        0 => "0".into(),
                        _ => "1".into(),
                    })
                    .collect(),
            )
        }
        t if t == CO_STRING | CO_VECTOR => Many(r.vec_string()?),
        t if t == CO_FLOAT_OR_PERCENT | CO_VECTOR => {
            // FloatOrPercent is a struct, so element by element: f64 then bool.
            let n = r.count(9)?;
            let mut v = Vec::with_capacity(n.min(MAX_RESERVE));
            for _ in 0..n {
                let x = r.f64()?;
                let pct = r.u8()? != 0;
                v.push(if x.is_nan() {
                    "nil".into()
                } else if pct {
                    format!("{}%", num(x))
                } else {
                    num(x)
                });
            }
            Many(v)
        }
        t if t == CO_POINT | CO_VECTOR => {
            // ConfigOptionPoints::save: size, then the Vec2d array as one block.
            let n = r.count(16)?;
            Many((0..n).map(|_| Ok::<_, String>(format!("{}x{}", num(r.f64()?), num(r.f64()?)))).collect::<Result<_, _>>()?)
        }
        CO_POINTS_GROUPS => {
            let groups = r.count(8)?;
            let mut v = Vec::with_capacity(groups.min(MAX_RESERVE));
            for _ in 0..groups {
                let n = r.count(16)?;
                let pts: Vec<String> =
                    (0..n).map(|_| Ok::<_, String>(format!("{}x{}", num(r.f64()?), num(r.f64()?)))).collect::<Result<_, _>>()?;
                v.push(pts.join(","));
            }
            Many(v)
        }
        CO_INTS_GROUPS => {
            let groups = r.count(8)?;
            let mut v = Vec::with_capacity(groups.min(MAX_RESERVE));
            for _ in 0..groups {
                let n = r.count(4)?;
                let ints: Vec<String> = (0..n).map(|_| r.i32().map(|i| i.to_string())).collect::<Result<_, _>>()?;
                v.push(ints.join(","));
            }
            Many(v)
        }
        other => return Err(format!("unknown option type {other:#x} (written by a newer OrcaSlicer?)")),
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Builds `.opc` images to the spec above, so the reader is tested against
    /// the layout rather than against itself.
    #[derive(Default)]
    pub(crate) struct Writer(pub Vec<u8>);
    impl Writer {
        pub fn u8(&mut self, v: u8) -> &mut Self {
            self.0.push(v);
            self
        }
        pub fn u16(&mut self, v: u16) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        pub fn u32(&mut self, v: u32) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        pub fn i32(&mut self, v: i32) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        pub fn u64(&mut self, v: u64) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        pub fn f64(&mut self, v: f64) -> &mut Self {
            self.0.extend_from_slice(&v.to_le_bytes());
            self
        }
        pub fn s(&mut self, v: &str) -> &mut Self {
            self.u64(v.len() as u64);
            self.0.extend_from_slice(v.as_bytes());
            self
        }
        pub fn vs(&mut self, v: &[&str]) -> &mut Self {
            self.u64(v.len() as u64);
            for x in v {
                self.s(x);
            }
            self
        }
    }

    /// One option to write: dictionary key, type, and a closure writing its value.
    pub(crate) type Opt<'a> = (&'a str, u16, &'a dyn Fn(&mut Writer));

    pub(crate) struct Entry<'a> {
        pub name: &'a str,
        pub inherits: &'a str,
        pub includes: &'a [&'a str],
        pub instantiation: &'a str,
        pub opts: Vec<Opt<'a>>,
        pub renamed_from: &'a [&'a str],
    }

    /// A complete file: header + body, one vendor profile with one model, and
    /// the three entry lists.
    pub(crate) fn build(vendor: &str, enums: &[&str], process: &[Entry], filament: &[Entry], machine: &[Entry]) -> Vec<u8> {
        let mut keys: Vec<(&str, u16)> = Vec::new();
        for e in process.iter().chain(filament).chain(machine) {
            for (k, t, _) in &e.opts {
                if !keys.iter().any(|(kk, _)| kk == k) {
                    keys.push((k, *t));
                }
            }
        }
        let mut b = Writer::default();
        b.u32(CACHE_VERSION).s(vendor).s("2.5.0.1");
        b.u64(keys.len() as u64);
        for (k, _) in &keys {
            b.s(k);
        }
        b.u64(keys.len() as u64);
        for (_, t) in &keys {
            b.u16(*t);
        }
        let mut all_enums = vec![""];
        all_enums.extend_from_slice(enums);
        b.vs(&all_enums);
        // vendor map: one vendor, one model with one variant
        b.u64(1).s(vendor);
        b.s(vendor).s(vendor).s("2.5.0").s("").s("");
        b.u64(1).s("U1").s("U1").s("").u8(0).s("Snapmaker").vs(&["0.4"]).vs(&["PLA"]).vs(&[]);
        for _ in 0..9 {
            b.s("");
        }
        b.vs(&["PLA"]).vs(&[]);
        for list in [process, filament, machine] {
            b.u32(list.len() as u32);
            for e in list {
                b.s(e.name).s("sub/path.json");
                b.u32(e.opts.len() as u32);
                for (k, _, w) in &e.opts {
                    let idx = keys.iter().position(|(kk, _)| kk == k).unwrap();
                    b.u16(idx as u16);
                    w(&mut b);
                }
                b.s(e.inherits).vs(e.includes).s("").s(e.instantiation).s("").s("").vs(e.renamed_from);
            }
        }
        b.u64(0);
        frame(&b.0)
    }

    pub(crate) fn frame(body: &[u8]) -> Vec<u8> {
        let mut f = Writer::default();
        f.u32(MAGIC).u32(CACHE_VERSION).u64(body.len() as u64).u32(crc32fast::hash(body));
        f.0.extend_from_slice(body);
        f.0
    }

    fn every_type() -> Vec<u8> {
        let opts: Vec<Opt> = vec![
            ("layer_height", CO_FLOAT, &|w| {
                w.f64(0.2);
            }),
            ("nozzle_diameter", CO_FLOAT | CO_VECTOR, &|w| {
                w.u64(2).f64(0.4).f64(f64::NAN);
            }),
            ("wall_loops", CO_INT, &|w| {
                w.i32(3);
            }),
            ("temps", CO_INT | CO_VECTOR, &|w| {
                w.u64(2).i32(210).i32(i32::MAX);
            }),
            ("print_host", CO_STRING, &|w| {
                w.s("192.0.2.7\nline2");
            }),
            ("compatible_printers", CO_STRING | CO_VECTOR, &|w| {
                w.vs(&["Snapmaker U1 (0.4 nozzle)"]);
            }),
            ("sparse_infill_density", CO_PERCENT, &|w| {
                w.f64(15.0);
            }),
            ("retract_before_wipe", CO_PERCENT | CO_VECTOR, &|w| {
                w.u64(2).f64(70.0).f64(f64::NAN);
            }),
            ("outer_wall_line_width", CO_FLOAT_OR_PERCENT, &|w| {
                w.f64(110.0).u8(1);
            }),
            ("first_layer_width", CO_FLOAT_OR_PERCENT | CO_VECTOR, &|w| {
                w.u64(3).f64(0.42).u8(0).f64(50.0).u8(1).f64(f64::NAN).u8(0);
            }),
            ("origin", CO_POINT, &|w| {
                w.f64(1.5).f64(-2.0);
            }),
            ("printable_area", CO_POINT | CO_VECTOR, &|w| {
                w.u64(2).f64(0.0).f64(0.0).f64(270.0).f64(0.0);
            }),
            ("offset3", CO_POINT3, &|w| {
                w.f64(1.0).f64(2.0).f64(3.0);
            }),
            ("enable_arc_fitting", CO_BOOL, &|w| {
                w.u8(1);
            }),
            ("retract_when_changing_layer", CO_BOOL | CO_VECTOR, &|w| {
                w.u64(3).u8(1).u8(0).u8(0xFF);
            }),
            ("gcode_flavor", CO_ENUM, &|w| {
                w.u32(1).u16(1);
            }),
            ("nozzle_type", CO_ENUM | CO_VECTOR, &|w| {
                w.u32(3).u16(2).u16(0).i32(7).u16(0).i32(i32::MAX);
            }),
            ("extruder_groups", CO_INTS_GROUPS, &|w| {
                w.u64(2).u64(2).i32(1).i32(2).u64(1).i32(3);
            }),
            ("bed_exclude_groups", CO_POINTS_GROUPS, &|w| {
                w.u64(1).u64(2).f64(0.0).f64(1.0).f64(2.0).f64(3.0);
            }),
        ];
        let m = Entry { name: "M", inherits: "", includes: &[], instantiation: "true", opts, renamed_from: &[] };
        build("Snapmaker", &["klipper", "hardened_steel"], &[], &[], &[m])
    }

    #[test]
    fn every_option_type_reads_back_as_preset_json_text() {
        let v = parse_opc(&every_type()).expect("parse");
        assert_eq!((v.vendor.as_str(), v.version.as_str()), ("Snapmaker", "2.5.0.1"));
        assert_eq!(v.machine.len(), 1);
        let c = serde_json::Value::Object(v.machine[0].config.clone());
        let want = serde_json::json!({
            "layer_height": "0.2",
            "nozzle_diameter": ["0.4", "nil"],
            "wall_loops": "3",
            "temps": ["210", "nil"],
            "print_host": "192.0.2.7\nline2",
            "compatible_printers": ["Snapmaker U1 (0.4 nozzle)"],
            "sparse_infill_density": "15%",
            "retract_before_wipe": ["70%", "nil"],
            "outer_wall_line_width": "110%",
            "first_layer_width": ["0.42", "50%", "nil"],
            "origin": "1.5,-2",
            "printable_area": ["0x0", "270x0"],
            "offset3": "1,2,3",
            "enable_arc_fitting": "1",
            "retract_when_changing_layer": ["1", "0", "nil"],
            "gcode_flavor": "klipper",
            "nozzle_type": ["hardened_steel", "7", "nil"],
            "extruder_groups": ["1,2", "3"],
            "bed_exclude_groups": ["0x1,2x3"],
        });
        assert_eq!(c, want);
    }

    #[test]
    fn entry_metadata_survives() {
        let opts: Vec<Opt> = vec![("line_width", CO_FLOAT, &|w| {
            w.f64(0.42);
        })];
        let p = Entry { name: "0.20 Standard", inherits: "fdm_process_common", includes: &["tmpl_a", "tmpl_b"], instantiation: "true", opts, renamed_from: &["0.20 Std", "0.2 Standard"] };
        let v = parse_opc(&build("V", &[], &[p], &[], &[])).unwrap();
        let e = &v.process[0];
        assert_eq!(e.name, "0.20 Standard");
        assert_eq!(e.inherits, "fdm_process_common");
        assert_eq!(e.includes, vec!["tmpl_a", "tmpl_b"]);
        assert_eq!(e.instantiation, "true");
        assert_eq!(e.renamed_from, vec!["0.20 Std", "0.2 Standard"]);
        assert!(v.filament.is_empty() && v.machine.is_empty());
    }

    /// Every way a file can be wrong is an error in words, never a panic.
    #[test]
    fn damaged_files_are_refused_in_words() {
        let good = every_type();
        assert!(parse_opc(&good).is_ok());

        let err = |b: &[u8]| parse_opc(b).expect_err("must refuse");
        assert!(err(b"").contains("too short"));
        assert!(err(b"{\"name\": \"not a cache at all\"}").contains("bad magic"));

        let mut flipped = good.clone();
        let last = flipped.len() - 1;
        flipped[last] ^= 0xFF;
        assert!(err(&flipped).contains("checksum"));

        assert!(err(&good[..good.len() - 1]).contains("truncated or padded"));
        let mut padded = good.clone();
        padded.push(0);
        assert!(err(&padded).contains("truncated or padded"));

        let mut newer = good.clone();
        newer[4] = 3;
        assert!(err(&newer).contains("format version 3"));

        // Every truncation of the BODY, re-framed with a valid header and CRC so
        // it gets past the checksum: the parser must refuse each one cleanly.
        let body = &good[HEADER_LEN..];
        for cut in 1..body.len() {
            assert!(parse_opc(&frame(&body[..cut])).is_err(), "a body cut at {cut} must not parse");
        }
        // A trailing byte after the last field is not tolerated either.
        let mut longer = body.to_vec();
        longer.push(0);
        assert!(err(&frame(&longer)).contains("unexpected bytes"));
    }

    /// A length word of garbage must be refused before it sizes an allocation.
    #[test]
    fn absurd_lengths_do_not_allocate() {
        let mut b = Writer::default();
        b.u32(CACHE_VERSION).u64(u64::MAX - 3);
        assert!(parse_opc(&frame(&b.0)).unwrap_err().contains("runs past the end"));

        let mut b = Writer::default();
        b.u32(CACHE_VERSION).s("V").s("1").u64(1 << 40);
        assert!(parse_opc(&frame(&b.0)).unwrap_err().contains("runs past the end"));
    }

    #[test]
    fn an_unknown_option_type_names_the_option() {
        let opts: Vec<Opt> = vec![("future_thing", 0x4077, &|w| {
            w.u64(0);
        })];
        let m = Entry { name: "M", inherits: "", includes: &[], instantiation: "true", opts, renamed_from: &[] };
        let e = parse_opc(&build("V", &[], &[], &[], &[m])).unwrap_err();
        assert!(e.contains("future_thing") && e.contains("unknown option type"), "{e}");
    }

    /// The real cache Orca 2.5 installed, when this machine has one: it must
    /// parse whole, and the U1 must be there with real values.
    #[test]
    fn reads_the_real_snapmaker_cache_when_present() {
        let Some(home) = std::env::var_os("HOME") else { return };
        let p = std::path::PathBuf::from(home).join(".config/OrcaSlicer/system/Snapmaker.opc");
        if !p.is_file() {
            return;
        }
        // Every installed vendor parses whole, not just the one the U1 is in.
        for f in std::fs::read_dir(p.parent().unwrap()).unwrap().flatten() {
            if f.path().extension().and_then(|x| x.to_str()) == Some("opc") {
                let v = read_opc(&f.path()).unwrap_or_else(|e| panic!("{}: {e}", f.path().display()));
                eprintln!("{}: {} {} process, {} filament, {} machine", v.vendor, v.version, v.process.len(), v.filament.len(), v.machine.len());
            }
        }
        let v = read_opc(&p).expect("the installed Snapmaker cache must parse");
        assert_eq!(v.vendor, "Snapmaker");
        let u1 = v.machine.iter().find(|e| e.name == "Snapmaker U1 (0.4 nozzle)").expect("U1 machine");
        assert_eq!(u1.config.get("printer_model").and_then(|x| x.as_str()), Some("Snapmaker U1"));
        eprintln!(
            "Snapmaker.opc {}: {} process, {} filament, {} machine; U1 inherits {:?} includes {:?}",
            v.version,
            v.process.len(),
            v.filament.len(),
            v.machine.len(),
            u1.inherits,
            u1.includes
        );
    }
}
