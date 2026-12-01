//! The `.sindri` container: a ZIP holding the document JSON plus the geometry it
//! references by content hash.
//!
//! WHY THIS EXISTS. Geometry used to live *inside* the document as base64 ASCII
//! BREP. On the reference 356 MiB STEP assembly that is 541.8 MiB of JSON — 4.2x
//! over the 128 MiB websocket frame cap, and 6.4x over the 64 MiB embedded-BREP
//! cap that is re-checked on every rebuild. Measured on that file: binary
//! BinTools is 224.1 MiB and deflates to 83.5 MiB, and reloading from the blob
//! takes 1.9 s against 189.0 s to re-import from STEP.
//!
//! WHY RUST OWNS IT, not the Python sidecar. `sidecar.rs` deliberately does not
//! auto-respawn, so a dead sidecar is permanent for the session — a save routed
//! through it would leave the user unable to save at all, with unsaved work in
//! front of them. Saving needs no geometry: the document comes from the frontend
//! and the blobs are already bytes on disk. Rust also already owns durable
//! document persistence (`recovery_write` in lib.rs), so this sits next to it.
//! This does NOT breach "Rust never touches geometry" — nothing here interprets
//! a shape, exactly as printer.rs moves gcode and tinkeratlas.rs moves 3MF.
//!
//! TWO RULES, both load-bearing rather than stylistic:
//!
//! 1. **Hash the STORED bytes once, at write time, and carry that hash.** Never
//!    re-derive one by re-serialising a shape: `write(read(x)) != x` byte-wise
//!    for BREP (reading rebuilds the shape graph in a different but equivalent
//!    order), so a re-derived hash changes every generation and every lookup
//!    would miss. The sidecar computes the hash when it first produces the bytes;
//!    this module only ever carries or VERIFIES it.
//! 2. **Never use a name from inside the archive as a path.** Extracted blobs are
//!    published under the hash we computed ourselves over the inflated bytes, so
//!    zip-slip is structurally impossible rather than filtered.
//!
//! LAYOUT (entry order matters only for the first entry):
//!
//! ```text
//! manifest.json        STORED, first — readable without a decompressor
//! document.json        DEFLATE — the CadDocument, carrying its own `version`
//! geom/<hash>.bbrep    DEFLATE — binary OCCT BinTools; the NAME is the hash
//! mesh/<key>.bin       DEFLATE(1) — packed f32/u32; optional by design, a
//!                      reader that skips this section is still correct
//! source/<sha256>.<fmt> DEFLATE — the mesh file an import was read from, so
//!                      "Update import from source" works on any machine.
//!                      Optional like meshes: a reader that skips it (every
//!                      build before this section existed) is still correct
//! canvas/<sha256>.<ext> STORED — a reference image ("canvas") placed on a
//!                      plane; ext is png | jpg | webp, decided by the bytes'
//!                      magic, never by a file name. Optional like sources:
//!                      an older reader ignores the section and the key
//! ```

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};

use blake2::digest::consts::U16;
use blake2::{Blake2b, Digest};
use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;

/// Bumped only when the ZIP LAYOUT changes. Distinct from the document's own
/// `version` (src/document/migrate.ts FORMAT_VERSION), which moves for different
/// reasons: a document migration does not reshape the archive, and vice versa.
pub const CONTAINER_VERSION: u32 = 1;

pub const HASH_ALG: &str = "blake2b-128";

const MANIFEST_NAME: &str = "manifest.json";
const DOCUMENT_NAME: &str = "document.json";

/// Zip-bomb guard: the DECLARED uncompressed sizes live in the central
/// directory, so we can refuse before inflating a single byte.
///
/// The cap is ABSOLUTE, not a compression ratio. A ratio test was tried in the
/// Python prototype and removed: it fires on legitimate data (a sparse or highly
/// repetitive blob deflates ~1000x, as does pretty-printed JSON) while adding
/// nothing, because what makes a bomb dangerous is the expanded SIZE and that is
/// already bounded here. Extraction also streams to disk rather than memory, so
/// the worst case is bounded disk use on a file the user chose to open.
const MAX_TOTAL_UNCOMPRESSED: u64 = 8 << 30; // 8 GiB

type Blake2b128 = Blake2b<U16>;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct BlobRow {
    pub entry: String,
    pub hash: String,
    pub bytes: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct MeshRow {
    pub entry: String,
    pub key: String,
    pub bytes: u64,
}

/// One embedded import source (sidecar/import_source.py). Keyed by the sha256
/// of the FILE, not the blob store's blake2b-128: it names a file a person may
/// hold and check with any tool, and it is the `sourceHash` the import feature
/// records.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SourceRow {
    pub entry: String,
    pub hash: String,
    pub format: String,
    pub bytes: u64,
}

/// The formats a source may carry. The readers pick a format by file suffix, so
/// the suffix is kept, and it lands in a filename, so it is checked against this
/// list rather than trusted.
const SOURCE_FORMATS: [&str; 4] = ["stl", "3mf", "obj", "glb"];

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f'))
}

fn is_source_format(f: &str) -> bool {
    SOURCE_FORMATS.contains(&f)
}

/// One embedded canvas image (a reference picture on a plane). Keyed by the
/// sha256 of the image file, like `SourceRow`.
#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct CanvasRow {
    pub entry: String,
    pub hash: String,
    pub ext: String,
    pub bytes: u64,
}

/// The image kinds a canvas may carry. The ext lands in a filename and decides
/// how the webview decodes the bytes, so it is checked against this list and
/// against the bytes' own magic, never trusted.
const CANVAS_EXTS: [&str; 3] = ["png", "jpg", "webp"];

/// Largest canvas image accepted anywhere: importing, saving into, opening from
/// a container, and handing to the webview. A reference photo is a few MiB; this
/// bounds what a hostile file can make us inflate and decode.
pub const MAX_CANVAS_IMAGE_BYTES: u64 = 25 * 1024 * 1024;

/// The most canvas images a container carries or an open reads, like the other
/// caps: a file listing thousands is cut to this many. Matches the frontend's
/// MAX_CANVASES (src/document/canvas.ts).
pub const MAX_CANVASES: usize = 64;

fn is_canvas_ext(e: &str) -> bool {
    CANVAS_EXTS.contains(&e)
}

/// The image kind of `head` by magic bytes: "png", "jpg" or "webp", else None.
/// Only the first 12 bytes are consulted.
pub fn sniff_image(head: &[u8]) -> Option<&'static str> {
    if head.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some("png")
    } else if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("jpg")
    } else if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        Some("webp")
    } else {
        None
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Manifest {
    pub container: u32,
    #[serde(rename = "hashAlg")]
    pub hash_alg: String,
    #[serde(default)]
    pub app: String,
    #[serde(default)]
    pub blobs: Vec<BlobRow>,
    #[serde(default)]
    pub meshes: Vec<MeshRow>,
    /// Absent in every container written before import sources existed; serde
    /// ignores the key in an older reader, so old and new open each other.
    #[serde(default)]
    pub sources: Vec<SourceRow>,
    /// Canvas images; absent in every container written before canvases
    /// existed, and ignored by older readers, exactly like `sources`.
    #[serde(default)]
    pub canvases: Vec<CanvasRow>,
}

/// The durable blob store: content-addressed geometry, one file per hash.
///
/// Under `app_data_dir()`, deliberately NOT `$XDG_CACHE_HOME`. `geomstore` lives
/// in the cache and is free to reclaim: its `evict()` drops any blob with a
/// refcount of 0, and `purge()` is wired to the Compute All button — a container
/// blob living there would be deleted by a user pressing a button. The container
/// is the source of truth for a user's geometry, so its blobs must be somewhere
/// nothing sweeps.
///
/// This directory is the SEAM between the two languages: Rust writes it when
/// opening a container, the Python sidecar writes it at import time, and both
/// read it. That is safe without any locking because the path is a pure function
/// of the content hash — two writers racing on the same hash are writing
/// byte-identical data, and each publishes via rename.
///
/// Flat, not sharded like geomstore's `blobs/<key[:2]>/`: that store holds one
/// blob per BODY (3,060 for the reference assembly), this one holds one per
/// IMPORT FEATURE, so directory sizes stay in the hundreds.
pub fn blob_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("blobs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// Packed viewport meshes carried alongside the blobs. Purely a reopen-speed
/// cache — losing this costs re-tessellation time, never data — but it lives
/// next to the blobs rather than in geomstore so a container can seed it.
pub fn mesh_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("meshes");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The import source store (sidecar/import_source.py `source_root`):
/// `<app data>/sources`, the sibling of `blob_dir`, which is how the sidecar
/// finds it from `SINDRI_BLOB_DIR` alone.
pub fn source_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("sources");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The canvas image store: `<app data>/canvas`, one file per image, named
/// `<sha256>.<ext>`. Rust is its only writer (import and container open).
pub fn canvas_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("canvas");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// A canvas image now in the store, as the frontend references it.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct CanvasImage {
    pub hash: String,
    pub ext: String,
    pub bytes: u64,
}

/// Copy the image at `src` into `canvas_dir` as `<sha256>.<ext>`.
///
/// The kind comes from the bytes' magic; the file's own name is irrelevant.
/// The size is checked from the file's metadata BEFORE reading anything, and
/// again while reading (the file may grow underneath us). Errors are stable
/// codes the frontend translates: `too_large`, `not_image`, `unreadable`
/// (the source), `store_failed` (the store could not be written).
pub fn import_canvas_image(src: &Path, canvas_dir: &Path) -> Result<CanvasImage, String> {
    import_canvas_image_capped(src, canvas_dir, MAX_CANVAS_IMAGE_BYTES)
}

fn import_canvas_image_capped(
    src: &Path,
    canvas_dir: &Path,
    cap: u64,
) -> Result<CanvasImage, String> {
    use sha2::Sha256;
    let meta = std::fs::metadata(src).map_err(|e| {
        eprintln!("canvas import: cannot stat {}: {e}", src.display());
        "unreadable".to_string()
    })?;
    if meta.len() > cap {
        return Err("too_large".to_string());
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    File::open(src)
        .and_then(|f| f.take(cap + 1).read_to_end(&mut data))
        .map_err(|e| {
            eprintln!("canvas import: cannot read {}: {e}", src.display());
            "unreadable".to_string()
        })?;
    if data.len() as u64 > cap {
        return Err("too_large".to_string());
    }
    let ext = sniff_image(&data).ok_or_else(|| "not_image".to_string())?;
    let hash = hex(&Sha256::digest(&data));

    let store_failed = |e: std::io::Error| {
        eprintln!("canvas import: cannot write the store {}: {e}", canvas_dir.display());
        "store_failed".to_string()
    };
    std::fs::create_dir_all(canvas_dir).map_err(store_failed)?;
    let dest = canvas_dir.join(format!("{hash}.{ext}"));
    if !dest.exists() {
        // Same hash => same bytes; an existing file is already this image.
        publish_bytes(&dest, &data).map_err(store_failed)?;
        fsync_dir(canvas_dir);
    }
    let _ = std::fs::remove_file(damaged_marker(canvas_dir, &hash, ext));
    Ok(CanvasImage {
        hash,
        ext: ext.to_string(),
        bytes: data.len() as u64,
    })
}

/// Write `data` to `dest` via a temp sibling + rename; no litter on failure.
fn publish_bytes(dest: &Path, data: &[u8]) -> std::io::Result<()> {
    let tmp = temp_sibling(dest);
    let run = || -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        std::fs::rename(&tmp, dest)
    };
    let r = run();
    if r.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    r
}

/// The content hash of a blob. See rule 1 in the module docs: call this once, on
/// the bytes as they are first produced.
///
/// Not called on any production path — Rust only ever VERIFIES a hash, and does
/// that while streaming, so it hashes incrementally rather than over a slice.
/// This is kept as the executable statement of which digest the format uses, and
/// is what `hash_matches_python` pins against the sidecar's copy.
#[allow(dead_code)]
pub fn hash_bytes(data: &[u8]) -> String {
    let mut h = Blake2b128::new();
    h.update(data);
    hex(&h.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// True if `path` is a ZIP. Cheap: reads two bytes. Used to tell a v5 container
/// from a legacy plain-JSON `.sindri` without parsing either.
pub fn looks_like_container(path: &Path) -> bool {
    let mut buf = [0u8; 2];
    File::open(path)
        .and_then(|mut f| f.read_exact(&mut buf))
        .map(|_| &buf == b"PK")
        .unwrap_or(false)
}

fn is_safe_key(key: &str) -> bool {
    !key.is_empty()
        && !key.contains("..")
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// fsync a directory so a rename INTO it is durable across a crash. Tolerant of
/// filesystems that refuse the operation outright.
fn fsync_dir(dir: &Path) {
    if let Ok(f) = File::open(dir) {
        let _ = f.sync_all();
    }
}

/// A temp path that cannot collide, in the SAME directory as the target — a temp
/// dir on another filesystem would make the rename fail with EXDEV.
fn temp_sibling(target: &Path) -> PathBuf {
    let mut n = target.as_os_str().to_os_string();
    n.push(format!(".tmp-{}", uuid_hex()));
    PathBuf::from(n)
}

fn uuid_hex() -> String {
    let mut b = [0u8; 16];
    // Failure here would mean no entropy source at all; a timestamp is a fine
    // fallback for a name that only has to be unique within one directory.
    if getrandom::getrandom(&mut b).is_err() {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        b[..16].copy_from_slice(&t.to_le_bytes()[..16.min(16)]);
    }
    hex(&b)
}

/// Publish a container at `dest`, atomically.
///
/// `blob_paths` maps content hash -> a readable path holding EXACTLY the bytes
/// that hash was computed over. `mesh_paths` maps a mesh key -> path and is
/// optional: meshes are a reopen-speed cache, and a container without them is
/// fully valid.
///
/// The archive is built at a sibling temp path, fsynced, then renamed over the
/// target. A crash leaves either the old file or the new one, never a torn one —
/// which matters because this file IS the user's geometry.
pub fn write_container(
    dest: &Path,
    document_json: &str,
    blob_paths: &BTreeMap<String, PathBuf>,
    mesh_paths: &BTreeMap<String, PathBuf>,
    app: &str,
) -> Result<Manifest, String> {
    write_container_with_sources(dest, document_json, blob_paths, mesh_paths, &BTreeMap::new(), app)
}

/// The optional sections a save may carry, for `write_container_full`. Every
/// map may be empty; rows that are unsafe or whose file vanished are skipped.
#[derive(Clone, Copy, Debug)]
pub struct WriteSections<'a> {
    /// mesh key -> path. A reopen-speed cache.
    pub mesh_paths: &'a BTreeMap<String, PathBuf>,
    /// sha256 -> (format, path). Import sources.
    pub source_paths: &'a BTreeMap<String, (String, PathBuf)>,
    /// sha256 -> (ext, path). Canvas images; ext must be png | jpg | webp.
    pub canvas_paths: &'a BTreeMap<String, (String, PathBuf)>,
}

/// `write_container`, also carrying import sources: `source_paths` maps a
/// sha256 to (format, a readable path holding exactly those bytes). Rows with
/// an unsafe hash or format, or whose file has vanished, are skipped: a source
/// is optional, and a save must never fail over one.
pub fn write_container_with_sources(
    dest: &Path,
    document_json: &str,
    blob_paths: &BTreeMap<String, PathBuf>,
    mesh_paths: &BTreeMap<String, PathBuf>,
    source_paths: &BTreeMap<String, (String, PathBuf)>,
    app: &str,
) -> Result<Manifest, String> {
    write_container_full(
        dest,
        document_json,
        blob_paths,
        &WriteSections {
            mesh_paths,
            source_paths,
            canvas_paths: &BTreeMap::new(),
        },
        app,
    )
}

/// The most general writer: geometry plus every optional section. A canvas row
/// with a non-sha256 hash, an ext outside png | jpg | webp, or a vanished file
/// is skipped: a canvas is optional, and a save must never fail over one.
pub fn write_container_full(
    dest: &Path,
    document_json: &str,
    blob_paths: &BTreeMap<String, PathBuf>,
    sections: &WriteSections<'_>,
    app: &str,
) -> Result<Manifest, String> {
    let WriteSections {
        mesh_paths,
        source_paths,
        canvas_paths,
    } = *sections;
    let mut manifest = Manifest {
        container: CONTAINER_VERSION,
        hash_alg: HASH_ALG.to_string(),
        app: app.to_string(),
        blobs: Vec::new(),
        meshes: Vec::new(),
        sources: Vec::new(),
        canvases: Vec::new(),
    };
    for (h, src) in blob_paths {
        let bytes = std::fs::metadata(src)
            .map_err(|e| format!("could not read geometry {}: {e}", src.display()))?
            .len();
        manifest.blobs.push(BlobRow {
            entry: format!("geom/{h}.bbrep"),
            hash: h.clone(),
            bytes,
        });
    }
    for (k, src) in mesh_paths {
        let bytes = match std::fs::metadata(src) {
            Ok(m) => m.len(),
            Err(_) => continue, // a cache entry that vanished is not an error
        };
        manifest.meshes.push(MeshRow {
            entry: format!("mesh/{k}.bin"),
            key: k.clone(),
            bytes,
        });
    }
    for (h, (fmt, src)) in source_paths {
        if !is_sha256_hex(h) || !is_source_format(fmt) {
            continue;
        }
        let bytes = match std::fs::metadata(src) {
            Ok(m) => m.len(),
            Err(_) => continue,
        };
        manifest.sources.push(SourceRow {
            entry: format!("source/{h}.{fmt}"),
            hash: h.clone(),
            format: fmt.clone(),
            bytes,
        });
    }
    for (h, (ext, src)) in canvas_paths {
        if !is_sha256_hex(h) || !is_canvas_ext(ext) || manifest.canvases.len() >= MAX_CANVASES {
            continue;
        }
        let bytes = match std::fs::metadata(src) {
            Ok(m) => m.len(),
            Err(_) => continue,
        };
        manifest.canvases.push(CanvasRow {
            entry: format!("canvas/{h}.{ext}"),
            hash: h.clone(),
            ext: ext.clone(),
            bytes,
        });
    }

    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let tmp = temp_sibling(dest);

    // Any failure past this point must not leave a temp file behind, and must
    // leave the previous file untouched.
    let build = || -> Result<(), String> {
        let file = File::create(&tmp).map_err(|e| e.to_string())?;
        let mut z = zip::ZipWriter::new(file);

        // STORED and first, so the manifest is readable by a hex dump or a
        // minimal reader with no decompressor in the loop.
        let stored = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .large_file(true);
        let deflated = SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .large_file(true);
        // Packed f32/u32 barely compresses; level 1 keeps the write fast.
        let deflated_fast = deflated.compression_level(Some(1));

        z.start_file(MANIFEST_NAME, stored).map_err(|e| e.to_string())?;
        let manifest_json = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
        z.write_all(manifest_json.as_bytes()).map_err(|e| e.to_string())?;

        z.start_file(DOCUMENT_NAME, deflated).map_err(|e| e.to_string())?;
        z.write_all(document_json.as_bytes()).map_err(|e| e.to_string())?;

        for row in &manifest.blobs {
            z.start_file(&row.entry, deflated).map_err(|e| e.to_string())?;
            copy_into(&mut z, &blob_paths[&row.hash])?;
        }
        for row in &manifest.meshes {
            z.start_file(&row.entry, deflated_fast).map_err(|e| e.to_string())?;
            copy_into(&mut z, &mesh_paths[&row.key])?;
        }
        for row in &manifest.sources {
            z.start_file(&row.entry, deflated).map_err(|e| e.to_string())?;
            copy_into(&mut z, &source_paths[&row.hash].1)?;
        }
        // PNG/JPEG/WebP are already compressed; deflating them buys nothing.
        for row in &manifest.canvases {
            z.start_file(&row.entry, stored).map_err(|e| e.to_string())?;
            copy_into(&mut z, &canvas_paths[&row.hash].1)?;
        }

        let mut file = z.finish().map_err(|e| e.to_string())?;
        file.flush().map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    };

    if let Err(e) = build() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, dest) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    if let Some(parent) = dest.parent() {
        fsync_dir(parent);
    }
    Ok(manifest)
}

fn copy_into<W: Write + Seek>(z: &mut zip::ZipWriter<W>, src: &Path) -> Result<(), String> {
    let mut f = File::open(src).map_err(|e| format!("{}: {e}", src.display()))?;
    std::io::copy(&mut f, z).map_err(|e| e.to_string())?;
    Ok(())
}

fn open_archive(path: &Path) -> Result<zip::ZipArchive<File>, String> {
    let f = File::open(path).map_err(|e| e.to_string())?;
    zip::ZipArchive::new(f).map_err(|_| "This document is damaged and cannot be opened.".to_string())
}

/// Refuse a bomb BEFORE inflating anything.
fn guard(z: &mut zip::ZipArchive<File>) -> Result<(), String> {
    let mut total: u64 = 0;
    for i in 0..z.len() {
        total = total.saturating_add(z.by_index_raw(i).map_err(|e| e.to_string())?.size());
        if total > MAX_TOTAL_UNCOMPRESSED {
            return Err(format!(
                "This document expands to more than {} GiB and was refused.",
                MAX_TOTAL_UNCOMPRESSED >> 30
            ));
        }
    }
    Ok(())
}

/// The manifest alone, without inflating any geometry. The error strings are
/// user-facing.
pub fn read_manifest(path: &Path) -> Result<Manifest, String> {
    let mut z = open_archive(path)?;
    guard(&mut z)?;
    let mut raw = String::new();
    z.by_name(MANIFEST_NAME)
        .map_err(|_| "This document is missing its manifest and cannot be opened.".to_string())?
        .read_to_string(&mut raw)
        .map_err(|_| "This document has an unreadable manifest and cannot be opened.".to_string())?;
    let manifest: Manifest = serde_json::from_str(&raw)
        .map_err(|_| "This document has an unreadable manifest and cannot be opened.".to_string())?;

    if manifest.container > CONTAINER_VERSION {
        return Err(format!(
            "This document uses a newer SindriCAD container format (v{}). \
             Update SindriCAD to open it.",
            manifest.container
        ));
    }
    if manifest.hash_alg != HASH_ALG {
        return Err(format!(
            "This document uses an unsupported hash ({}).",
            manifest.hash_alg
        ));
    }
    Ok(manifest)
}

/// Open a container: extract its geometry into `blob_dir` and return
/// `(document_json, manifest)`.
///
/// Every blob is streamed to a temp file while being hashed, and is published
/// only once the hash MATCHES the one the manifest declared. The published
/// filename is derived from that verified hash, never from the zip entry name.
///
/// A hash mismatch is a HARD error: it means truncation or tampering, and
/// silently accepting the bytes would put wrong geometry in front of the user.
pub fn read_container(
    path: &Path,
    blob_dir: &Path,
    mesh_dir: Option<&Path>,
) -> Result<(String, Manifest), String> {
    read_container_with_sources(path, blob_dir, mesh_dir, None)
}

/// `read_container`, also extracting import sources into `source_dir`. Each
/// one is published only if its bytes hash (sha256) to the name the manifest
/// gives it; a mismatched, missing or unsafely named source is dropped, never
/// an error: the document is whole without it, and "Update import from
/// source" then falls back to the path.
pub fn read_container_with_sources(
    path: &Path,
    blob_dir: &Path,
    mesh_dir: Option<&Path>,
    source_dir: Option<&Path>,
) -> Result<(String, Manifest), String> {
    read_container_full(
        path,
        blob_dir,
        ReadDirs {
            mesh_dir,
            source_dir,
            canvas_dir: None,
        },
    )
}

/// Where `read_container_full` puts each optional section. `None` skips it.
#[derive(Default, Clone, Copy, Debug)]
pub struct ReadDirs<'a> {
    pub mesh_dir: Option<&'a Path>,
    pub source_dir: Option<&'a Path>,
    pub canvas_dir: Option<&'a Path>,
}

/// The most general reader: `read_container_with_sources`, also extracting
/// canvas images into `dirs.canvas_dir`. A canvas is published only if its
/// sha256 matches the manifest's hash AND its magic bytes say exactly the
/// row's ext; an oversized, mismatched, missing or unsafely named canvas is
/// dropped, never an error: the document is whole without it.
pub fn read_container_full(
    path: &Path,
    blob_dir: &Path,
    dirs: ReadDirs<'_>,
) -> Result<(String, Manifest), String> {
    read_container_capped(path, blob_dir, dirs, MAX_CANVAS_IMAGE_BYTES)
}

fn read_container_capped(
    path: &Path,
    blob_dir: &Path,
    dirs: ReadDirs<'_>,
    canvas_cap: u64,
) -> Result<(String, Manifest), String> {
    let ReadDirs {
        mesh_dir,
        source_dir,
        canvas_dir,
    } = dirs;
    let manifest = read_manifest(path)?;
    std::fs::create_dir_all(blob_dir).map_err(|e| e.to_string())?;
    if let Some(d) = mesh_dir {
        std::fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }

    let mut z = open_archive(path)?;
    let mut document_json = String::new();
    z.by_name(DOCUMENT_NAME)
        .map_err(|_| "This document is missing its contents and cannot be opened.".to_string())?
        .read_to_string(&mut document_json)
        .map_err(|_| "This document is damaged and cannot be opened.".to_string())?;

    for row in &manifest.blobs {
        let final_path = blob_dir.join(format!("{}.bbrep", row.hash));
        if final_path.exists() {
            continue; // same hash => same bytes; nothing to do
        }
        extract_verified(&mut z, &row.entry, Some(&row.hash), &final_path, blob_dir)?;
    }

    if let Some(dir) = mesh_dir {
        for row in &manifest.meshes {
            // Keys are ours, but they land in a filename, so validate rather
            // than trust the file. Meshes are derived data: a bad row costs a
            // re-tessellation and must never fail an open.
            if !is_safe_key(&row.key) {
                continue;
            }
            let dest = dir.join(format!("{}.bin", row.key));
            let _ = extract_verified(&mut z, &row.entry, None, &dest, dir);
        }
    }

    if let Some(dir) = source_dir {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        for row in &manifest.sources {
            if !is_sha256_hex(&row.hash) || !is_source_format(&row.format) {
                continue;
            }
            let dest = dir.join(format!("{}.{}", row.hash, row.format));
            if dest.exists() {
                continue; // same hash => same bytes
            }
            let _ = extract_sha256(&mut z, &row.entry, &row.hash, &dest, dir);
        }
    }

    // A canvas store that cannot be made costs the canvases' images, never the
    // open: the document is whole without them.
    if let Some(dir) = canvas_dir.filter(|d| std::fs::create_dir_all(d).is_ok()) {
        // at most MAX_CANVASES, whatever the manifest lists
        for row in manifest.canvases.iter().take(MAX_CANVASES) {
            if !is_sha256_hex(&row.hash) || !is_canvas_ext(&row.ext) {
                eprintln!("container: canvas entry {:?} skipped: unsafe hash or type", row.entry);
                continue;
            }
            // Destination from the validated hash + ext only, never the entry.
            let dest = dir.join(format!("{}.{}", row.hash, row.ext));
            if dest.exists() {
                let _ = std::fs::remove_file(damaged_marker(dir, &row.hash, &row.ext));
                continue; // same hash => same bytes
            }
            let ext = row.ext.as_str();
            match extract_sha256_checked(&mut z, &row.entry, &row.hash, &dest, dir, canvas_cap, |head| {
                sniff_image(head) == Some(ext)
            }) {
                Ok(()) => {
                    let _ = std::fs::remove_file(damaged_marker(dir, &row.hash, &row.ext));
                }
                Err(reason) => {
                    // The file HAS this image, and it is bad: say so later
                    // (canvas_image_read answers "damaged", not "missing").
                    eprintln!("container: canvas entry {:?} skipped: {reason}", row.entry);
                    let _ = std::fs::write(damaged_marker(dir, &row.hash, &row.ext), reason.as_bytes());
                }
            }
        }
    }

    Ok((document_json, manifest))
}

/// Stream one entry to `final_path`, publishing it only if its sha256 is
/// `want`. Nothing is left behind on any failure.
fn extract_sha256(
    z: &mut zip::ZipArchive<File>,
    entry: &str,
    want: &str,
    final_path: &Path,
    dest_dir: &Path,
) -> Result<(), String> {
    extract_sha256_checked(z, entry, want, final_path, dest_dir, u64::MAX, |_| true)
}

/// `extract_sha256` with two more gates: the entry's DECLARED uncompressed
/// size (central directory, known before a byte is inflated) and the bytes
/// actually inflated must both be at most `cap`, and `head_ok` must accept the
/// first 12 bytes (or all of them, if fewer).
fn extract_sha256_checked(
    z: &mut zip::ZipArchive<File>,
    entry: &str,
    want: &str,
    final_path: &Path,
    dest_dir: &Path,
    cap: u64,
    head_ok: impl Fn(&[u8]) -> bool,
) -> Result<(), String> {
    use sha2::Sha256;
    let tmp = temp_sibling(final_path);
    let mut run = || -> Result<(), String> {
        let src = z.by_name(entry).map_err(|_| format!("missing {entry}"))?;
        if src.size() > cap {
            return Err(format!("{entry} declares more than the cap"));
        }
        // The declared size can lie; never inflate more than cap + 1 bytes.
        let mut src = src.take(cap.saturating_add(1));
        let mut out = File::create(&tmp).map_err(|e| e.to_string())?;
        let mut h = Sha256::new();
        let mut head: Vec<u8> = Vec::with_capacity(12);
        let mut total: u64 = 0;
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = src.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > cap {
                return Err(format!("{entry} inflates past the cap"));
            }
            if head.len() < 12 {
                let take = (12 - head.len()).min(n);
                head.extend_from_slice(&buf[..take]);
            }
            h.update(&buf[..n]);
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
        out.sync_all().map_err(|e| e.to_string())?;
        if hex(&h.finalize()) != want {
            return Err(format!("{entry} does not match its hash"));
        }
        if !head_ok(&head) {
            return Err(format!("{entry} is not the kind it claims"));
        }
        Ok(())
    };
    if let Err(e) = run() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, final_path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    fsync_dir(dest_dir);
    Ok(())
}

fn extract_verified(
    z: &mut zip::ZipArchive<File>,
    entry: &str,
    want_hash: Option<&str>,
    final_path: &Path,
    dest_dir: &Path,
) -> Result<(), String> {
    let tmp = temp_sibling(final_path);
    let mut run = || -> Result<(), String> {
        let mut src = z
            .by_name(entry)
            .map_err(|_| format!("This document is missing part of its geometry ({entry})."))?;
        let mut out = File::create(&tmp).map_err(|e| e.to_string())?;
        let mut h = Blake2b128::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = src.read(&mut buf).map_err(|_| {
                "This document is damaged and cannot be opened.".to_string()
            })?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        out.flush().map_err(|e| e.to_string())?;
        out.sync_all().map_err(|e| e.to_string())?;
        if let Some(want) = want_hash {
            if hex(&h.finalize()) != want {
                return Err("This document's geometry does not match its manifest — the file \
                            is damaged or was modified. Opening it was refused rather than \
                            showing you the wrong shape."
                    .to_string());
            }
        }
        Ok(())
    };
    if let Err(e) = run() {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, final_path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    fsync_dir(dest_dir);
    Ok(())
}

// ---------------------------------------------------------------------------
// Tauri commands. Privileged IPC, the same pattern as `recovery_write` — the
// webview holds only `fs:allow-read-text-file` / `fs:allow-write-text-file`, so
// it could not read or write a ZIP itself even if we wanted it to. Widening that
// to the binary APIs would reopen the post-XSS persistence channel the security
// round deliberately closed.

/// Write the document and the geometry it references to `path`, atomically.
///
/// `hashes` are the content hashes the document's import features carry; the
/// frontend collects them because it owns the document. Deliberately does NOT
/// consult the sidecar: `sidecar.rs` does not auto-respawn, so a save that
/// needed it would be impossible for the rest of the session.
#[tauri::command]
pub async fn container_save(
    app: tauri::AppHandle,
    path: String,
    document_json: String,
    hashes: Vec<String>,
    mesh_keys: Vec<String>,
    sources: Option<Vec<SourceRef>>,
    canvases: Option<Vec<CanvasRef>>,
) -> Result<SaveReport, String> {
    let blobs_root = blob_dir(&app)?;
    let meshes_root = mesh_dir(&app)?;

    let mut blobs = BTreeMap::new();
    let mut missing = Vec::new();
    for h in hashes {
        let p = blobs_root.join(format!("{h}.bbrep"));
        if p.exists() {
            blobs.insert(h, p);
        } else {
            missing.push(h);
        }
    }
    // Refuse rather than write a document whose geometry is not in it. The
    // atomic publish means the user still has their previous file, and the
    // in-memory document is untouched — both strictly better than a saved file
    // that opens with missing bodies somewhere else.
    if !missing.is_empty() {
        return Err(format!(
            "{} of this document's imported bodies could not be found in local storage, \
             so saving was stopped rather than writing a file with missing geometry. \
             The previous file is unchanged.",
            missing.len()
        ));
    }

    let mut meshes = BTreeMap::new();
    for k in mesh_keys {
        let p = meshes_root.join(format!("{k}.bin"));
        if p.exists() {
            meshes.insert(k, p); // absent meshes are a cache miss, never an error
        }
    }

    // Import sources (sidecar/import_source.py): carried when present in the
    // local store, skipped when not. A source is what makes "Update import
    // from source" work on another machine; its absence never stops a save,
    // because the document's geometry is complete without it.
    let mut source_paths = BTreeMap::new();
    if let Some(list) = sources {
        let sources_root = source_dir(&app)?;
        for s in list {
            if !is_sha256_hex(&s.hash) || !is_source_format(&s.format) {
                continue;
            }
            let p = sources_root.join(format!("{}.{}", s.hash, s.format));
            if p.exists() {
                source_paths.insert(s.hash, (s.format, p));
            }
        }
    }

    // Canvas images: never a reason to fail the save. One that is missing,
    // unreadable, or no longer the bytes its hash names is left out, and the
    // save goes on; the reply says which, so the user is told.
    let requested = canvases.unwrap_or_default();
    let (canvas_paths, skipped_canvases) = match canvas_dir(&app) {
        Ok(root) => select_canvas_images(&root, &requested),
        Err(e) => {
            eprintln!("container_save: no canvas store: {e}");
            (BTreeMap::new(), requested.iter().map(|c| c.hash.clone()).collect())
        }
    };

    let app_version = app.package_info().version.to_string();
    write_container_full(
        std::path::Path::new(&path),
        &document_json,
        &blobs,
        &WriteSections {
            mesh_paths: &meshes,
            source_paths: &source_paths,
            canvas_paths: &canvas_paths,
        },
        &app_version,
    )
    .map(|_| SaveReport { skipped_canvases })
}

/// What `container_save` reports back beside success: the canvas images (by
/// sha256) that could not go into the file. The frontend names the canvases.
#[derive(Serialize, Debug, Default)]
pub struct SaveReport {
    #[serde(rename = "skippedCanvases")]
    pub skipped_canvases: Vec<String>,
}

/// The canvas images a save can carry, checked BEFORE the archive is started
/// (its manifest is written first, so an image that failed half way would fail
/// the whole save): each must be a sha256/ext the format allows, exist in
/// `root`, be within the size cap, read through completely, hash to its name
/// and be the image type its suffix says. The rest come back as skipped
/// hashes, once each. At most MAX_CANVASES are carried.
pub fn select_canvas_images(
    root: &Path,
    requested: &[CanvasRef],
) -> (BTreeMap<String, (String, PathBuf)>, Vec<String>) {
    let mut ok = BTreeMap::new();
    let mut skipped = Vec::new();
    for c in requested {
        if ok.contains_key(&c.hash) || skipped.contains(&c.hash) {
            continue;
        }
        let good = ok.len() < MAX_CANVASES
            && is_sha256_hex(&c.hash)
            && is_canvas_ext(&c.ext)
            && read_canvas_image(root, &c.hash, &c.ext)
                .map(|bytes| {
                    use sha2::Sha256;
                    hex(&Sha256::digest(&bytes)) == c.hash
                })
                .unwrap_or(false);
        if good {
            ok.insert(c.hash.clone(), (c.ext.clone(), root.join(format!("{}.{}", c.hash, c.ext))));
        } else {
            skipped.push(c.hash.clone());
        }
    }
    (ok, skipped)
}

/// One canvas image the frontend asks a save to carry: its sha256 and ext, as
/// `canvas_image_pick` returned them.
#[derive(Deserialize, Debug, Clone)]
pub struct CanvasRef {
    pub hash: String,
    pub ext: String,
}

/// One import source the frontend asks a save to carry: the sha256 its import
/// feature recorded, and the format (the file suffix in the source store).
#[derive(Deserialize, Debug, Clone)]
pub struct SourceRef {
    pub hash: String,
    pub format: String,
}

/// Read a container at `path`: extract its geometry into the blob store and
/// return the document JSON. The blobs land before this returns, so the rebuild
/// the frontend kicks off on load can resolve them immediately.
#[tauri::command]
pub async fn container_open(app: tauri::AppHandle, path: String) -> Result<String, String> {
    let blobs = blob_dir(&app)?;
    let meshes = mesh_dir(&app)?;
    let sources = source_dir(&app)?;
    let canvases = canvas_dir(&app)?;
    read_container_full(
        std::path::Path::new(&path),
        &blobs,
        ReadDirs {
            mesh_dir: Some(&meshes),
            source_dir: Some(&sources),
            canvas_dir: Some(&canvases),
        },
    )
    .map(|(doc, _)| doc)
}

/// What `canvas_image_pick` hands back: the image now in the canvas store and
/// a name to call the canvas by (the file's stem), or `cancelled` when the user
/// closed the dialog.
#[derive(Serialize, Debug)]
pub struct CanvasPick {
    /// another canvas dialog is already open: none was opened for this call
    pub busy: bool,
    pub cancelled: bool,
    pub image: Option<CanvasImage>,
    pub name: Option<String>,
}

/// Insert > Canvas: show the native file dialog FROM RUST, and copy the image
/// the user chose into the canvas store.
///
/// The webview never names a path. An earlier version took one
/// (`canvas_image_import(path)`), which let any script running in the webview
/// make Rust read any image on the disk and hand its bytes back through
/// `canvas_image_read`. Here the only path ever read is the one this command's
/// own dialog just returned. `filter_name` is display text for the dialog's
/// filter (translated by the frontend), nothing more.
///
/// Error codes as `import_canvas_image`: `too_large`, `not_image`,
/// `unreadable`, `store_failed`.
#[tauri::command]
pub async fn canvas_image_pick(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    filter_name: String,
) -> Result<CanvasPick, String> {
    use tauri_plugin_dialog::DialogExt;
    // One canvas dialog at a time. The GTK chooser is not modal, so a second
    // Insert Canvas could stack a second dialog, and answering the older one
    // copied an image into the store that nothing would ever show.
    let Some(_pick) = PickGuard::take() else {
        return Ok(CanvasPick { busy: true, cancelled: false, image: None, name: None });
    };
    let dir = canvas_dir(&app)?;
    let label: String = filter_name.chars().take(80).collect();
    let (tx, rx) = std::sync::mpsc::channel();
    app.dialog()
        .file()
        .set_parent(&window)
        .add_filter(label, &["png", "jpg", "jpeg", "webp"])
        .pick_file(move |picked| {
            let _ = tx.send(picked);
        });
    // The dialog answers on its own thread; wait for it off the async runtime.
    let picked = tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten())
        .await
        .map_err(|e| e.to_string())?;
    let Some(picked) = picked else {
        return Ok(CanvasPick { busy: false, cancelled: true, image: None, name: None });
    };
    let path = picked.into_path().map_err(|e| {
        eprintln!("canvas pick: not a local path: {e}");
        "unreadable".to_string()
    })?;
    let name = canvas_name_of(&path);
    let image = import_canvas_image(&path, &dir)?;
    Ok(CanvasPick { busy: false, cancelled: false, image: Some(image), name: Some(name) })
}

static PICK_OPEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Holds the one-dialog-at-a-time flag for as long as a pick runs (the
/// dialog, then the copy into the store), and lets go on every way out.
struct PickGuard;
impl PickGuard {
    fn take() -> Option<PickGuard> {
        use std::sync::atomic::Ordering;
        PICK_OPEN
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| PickGuard)
    }
}
impl Drop for PickGuard {
    fn drop(&mut self) {
        PICK_OPEN.store(false, std::sync::atomic::Ordering::Release);
    }
}

/// A canvas name from a picked file: its stem, at most 200 characters.
fn canvas_name_of(path: &Path) -> String {
    path.file_stem()
        .map(|s| s.to_string_lossy().chars().take(200).collect())
        .unwrap_or_default()
}

/// The bytes of a stored canvas image, as a raw ArrayBuffer on the JS side.
/// Error codes: `bad_ref`, `missing`, `too_large`, `not_image`, `unreadable`.
#[tauri::command]
pub async fn canvas_image_read(
    app: tauri::AppHandle,
    hash: String,
    ext: String,
) -> Result<tauri::ipc::Response, String> {
    let dir = canvas_dir(&app)?;
    read_canvas_image(&dir, &hash, &ext).map(tauri::ipc::Response::new)
}

/// Tauri-free core of `canvas_image_read`.
/// Beside a canvas image that a file carried but that failed its checks on
/// open (hash, type, size): `<hash>.<ext>.damaged`, holding the reason. It
/// turns a later "missing" into "damaged", which is the truth: the image IS in
/// the file, it is just not usable. Removed whenever a good copy arrives.
fn damaged_marker(dir: &Path, hash: &str, ext: &str) -> PathBuf {
    dir.join(format!("{hash}.{ext}.damaged"))
}

fn read_canvas_image(dir: &Path, hash: &str, ext: &str) -> Result<Vec<u8>, String> {
    if !is_sha256_hex(hash) || !is_canvas_ext(ext) {
        return Err("bad_ref".to_string());
    }
    let p = dir.join(format!("{hash}.{ext}"));
    let meta = match std::fs::metadata(&p) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(if damaged_marker(dir, hash, ext).exists() { "damaged" } else { "missing" }.to_string())
        }
        Err(e) => {
            eprintln!("canvas read: cannot stat {}: {e}", p.display());
            return Err("unreadable".to_string());
        }
    };
    if meta.len() > MAX_CANVAS_IMAGE_BYTES {
        return Err("too_large".to_string());
    }
    let mut data = Vec::with_capacity(meta.len() as usize);
    File::open(&p)
        .and_then(|f| f.take(MAX_CANVAS_IMAGE_BYTES + 1).read_to_end(&mut data))
        .map_err(|e| {
            eprintln!("canvas read: cannot read {}: {e}", p.display());
            "unreadable".to_string()
        })?;
    if data.len() as u64 > MAX_CANVAS_IMAGE_BYTES {
        return Err("too_large".to_string());
    }
    if sniff_image(&data) != Some(ext) {
        return Err("not_image".to_string());
    }
    Ok(data)
}

/// True if `path` is a container rather than a legacy plain-JSON document.
#[tauri::command]
pub fn container_is_container(path: String) -> bool {
    looks_like_container(std::path::Path::new(&path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("sindri_container_{tag}_{}", uuid_hex()));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn blob(dir: &Path, name: &str, data: &[u8]) -> PathBuf {
        let p = dir.join(name);
        std::fs::write(&p, data).unwrap();
        p
    }

    /// The blob store is written by BOTH Rust (extracting a container) and the
    /// Python sidecar (importing geometry), and addressed purely by content
    /// hash. If the two languages ever disagree about that hash, every container
    /// reference dangles and it looks to the user like the geometry vanished.
    /// These vectors are duplicated verbatim in sidecar/test_blobstore.py so
    /// both sides are pinned to the same constants.
    #[test]
    fn hash_matches_python() {
        assert_eq!(hash_bytes(b""), "cae66941d9efbd404e4d88758ea67670");
        assert_eq!(hash_bytes(b"sindricad"), "dc82074d29de5d86a53adf0120a12de8");
        assert_eq!(
            hash_bytes(&[0x00u8, 0xff].repeat(8)),
            "2a7271a37f134cb3bfb8ff7e507e0da7"
        );
        assert_eq!(hash_bytes(b"x").len(), 32, "blake2b-128 as hex");
    }

    #[test]
    fn roundtrip_preserves_bytes_exactly() {
        let dir = tmpdir("rt");
        // One incompressible blob and one that deflates ~1000x, so both sides of
        // the compression path are covered.
        let a: Vec<u8> = (0..200_000u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
        let b = vec![0u8; 500_000];
        let (ha, hb) = (hash_bytes(&a), hash_bytes(&b));

        let mut blobs = BTreeMap::new();
        blobs.insert(ha.clone(), blob(&dir, "a.bin", &a));
        blobs.insert(hb.clone(), blob(&dir, "b.bin", &b));
        let mut meshes = BTreeMap::new();
        meshes.insert("deadbeef-t0".to_string(), blob(&dir, "m.bin", b"MESHDATA".repeat(1000).as_slice()));

        let doc = format!(r#"{{"version":5,"features":[{{"type":"import","geom":"{ha}"}}]}}"#);
        let dest = dir.join("part.sindri");
        write_container(&dest, &doc, &blobs, &meshes, "test").unwrap();

        assert!(looks_like_container(&dest), "written file is a zip");

        // The manifest must be first AND stored, or a minimal reader needs a
        // decompressor just to learn the format version.
        {
            let mut z = zip::ZipArchive::new(File::open(&dest).unwrap()).unwrap();
            assert_eq!(z.by_index(0).unwrap().name(), MANIFEST_NAME);
            assert_eq!(
                z.by_name(MANIFEST_NAME).unwrap().compression(),
                zip::CompressionMethod::Stored
            );
            assert!(
                z.by_name(&format!("geom/{hb}.bbrep")).unwrap().compressed_size() < 500_000,
                "the compressible blob should actually have shrunk"
            );
        }

        let out = dir.join("blobs");
        let meshes_out = dir.join("meshes");
        let (got_doc, manifest) = read_container(&dest, &out, Some(&meshes_out)).unwrap();

        assert_eq!(got_doc, doc, "document survives byte-for-byte");
        assert_eq!(manifest.container, CONTAINER_VERSION);
        assert_eq!(std::fs::read(out.join(format!("{ha}.bbrep"))).unwrap(), a);
        assert_eq!(std::fs::read(out.join(format!("{hb}.bbrep"))).unwrap(), b);
        assert!(meshes_out.join("deadbeef-t0.bin").exists());

        // Meshes are a cache: the same container must open fine without them.
        let out2 = dir.join("blobs2");
        let (got2, _) = read_container(&dest, &out2, None).unwrap();
        assert_eq!(got2, doc);

        // Re-reading is idempotent, not a duplicate-write, and leaves no litter.
        read_container(&dest, &out, Some(&meshes_out)).unwrap();
        let names: Vec<_> = std::fs::read_dir(&out)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names.len(), 2, "re-read did not duplicate: {names:?}");
        assert!(!names.iter().any(|n| n.contains(".tmp-")), "temp files left: {names:?}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The one that must never silently pass: a valid zip with a valid manifest
    /// but wrong bytes. Nothing else in the stack would notice, and the user
    /// would be shown the wrong shape.
    #[test]
    fn tampered_geometry_is_refused_and_nothing_is_published() {
        let dir = tmpdir("tamper");
        let data = vec![7u8; 50_000];
        let h = hash_bytes(&data);
        let mut blobs = BTreeMap::new();
        blobs.insert(h.clone(), blob(&dir, "d.bin", &data));
        let good = dir.join("ok.sindri");
        write_container(&good, r#"{"version":5}"#, &blobs, &BTreeMap::new(), "t").unwrap();

        let tampered = dir.join("bad.sindri");
        {
            let mut zin = zip::ZipArchive::new(File::open(&good).unwrap()).unwrap();
            let mut zout = zip::ZipWriter::new(File::create(&tampered).unwrap());
            let opts = SimpleFileOptions::default();
            for i in 0..zin.len() {
                let mut e = zin.by_index(i).unwrap();
                let name = e.name().to_string();
                let mut payload = Vec::new();
                e.read_to_end(&mut payload).unwrap();
                if name.starts_with("geom/") {
                    payload = vec![9u8; payload.len()]; // same size, different bytes
                }
                zout.start_file(&name, opts).unwrap();
                zout.write_all(&payload).unwrap();
            }
            zout.finish().unwrap();
        }

        let out = dir.join("blobs");
        let err = read_container(&tampered, &out, None).unwrap_err();
        assert!(err.contains("does not match"), "unexpected message: {err}");
        assert!(
            !out.join(format!("{h}.bbrep")).exists(),
            "a mismatching blob must never be published"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn truncated_file_is_refused_not_crashed_on() {
        let dir = tmpdir("trunc");
        let data = vec![3u8; 50_000];
        let mut blobs = BTreeMap::new();
        blobs.insert(hash_bytes(&data), blob(&dir, "d.bin", &data));
        let good = dir.join("ok.sindri");
        write_container(&good, r#"{"version":5}"#, &blobs, &BTreeMap::new(), "t").unwrap();

        let whole = std::fs::read(&good).unwrap();
        let trunc = dir.join("trunc.sindri");
        std::fs::write(&trunc, &whole[..whole.len() / 2]).unwrap();

        assert!(read_container(&trunc, &dir.join("blobs"), None).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Zip-slip: an archive naming its blob `../../evil` must not write there.
    /// The destination comes from the hash WE computed, so the name is inert.
    #[test]
    fn entry_names_are_never_used_as_paths() {
        let dir = tmpdir("slip");
        let data = b"payload".repeat(100);
        let h = hash_bytes(&data);
        let evil = dir.join("evil.sindri");
        {
            let mut z = zip::ZipWriter::new(File::create(&evil).unwrap());
            let opts = SimpleFileOptions::default();
            let manifest = Manifest {
                container: 1,
                hash_alg: HASH_ALG.to_string(),
                app: String::new(),
                blobs: vec![BlobRow {
                    entry: "../../../../tmp/pwned.bbrep".into(),
                    hash: h.clone(),
                    bytes: data.len() as u64,
                }],
                meshes: vec![MeshRow {
                    entry: "m".into(),
                    key: "../../pwned".into(),
                    bytes: 1,
                }],
                sources: Vec::new(),
                canvases: Vec::new(),
            };
            z.start_file(MANIFEST_NAME, opts).unwrap();
            z.write_all(serde_json::to_string(&manifest).unwrap().as_bytes()).unwrap();
            z.start_file(DOCUMENT_NAME, opts).unwrap();
            z.write_all(br#"{"version":5}"#).unwrap();
            z.start_file("../../../../tmp/pwned.bbrep", opts).unwrap();
            z.write_all(&data).unwrap();
            z.finish().unwrap();
        }

        let out = dir.join("blobs");
        read_container(&evil, &out, Some(&dir.join("meshes"))).unwrap();
        let names: Vec<_> = std::fs::read_dir(&out)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(names, vec![format!("{h}.bbrep")], "nothing escaped the store");
        assert!(!is_safe_key("../../pwned"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_write_leaves_the_previous_file_intact() {
        let dir = tmpdir("atomic");
        let dest = dir.join("part.sindri");
        std::fs::write(&dest, b"PREVIOUS GOOD FILE").unwrap();

        let mut blobs = BTreeMap::new();
        blobs.insert("deadbeef".to_string(), PathBuf::from("/nonexistent/x"));
        assert!(write_container(&dest, r#"{"version":5}"#, &blobs, &BTreeMap::new(), "t").is_err());

        assert_eq!(std::fs::read(&dest).unwrap(), b"PREVIOUS GOOD FILE");
        let litter: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".tmp-"))
            .collect();
        assert!(litter.is_empty(), "temp files left behind: {litter:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_newer_container_version_says_so_plainly() {
        let dir = tmpdir("newer");
        let p = dir.join("newer.sindri");
        {
            let mut z = zip::ZipWriter::new(File::create(&p).unwrap());
            z.start_file(MANIFEST_NAME, SimpleFileOptions::default()).unwrap();
            let m = format!(
                r#"{{"container":{},"hashAlg":"{}","blobs":[],"meshes":[]}}"#,
                CONTAINER_VERSION + 1,
                HASH_ALG
            );
            z.write_all(m.as_bytes()).unwrap();
            z.finish().unwrap();
        }
        let err = read_manifest(&p).unwrap_err();
        assert!(err.contains("Update SindriCAD"), "unexpected message: {err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn sha256_hex(data: &[u8]) -> String {
        use sha2::Sha256;
        hex(&Sha256::digest(data))
    }

    /// "Update import from source" on another machine needs the source mesh in
    /// the document. It rides in its own section, keyed by the sha256 the
    /// sidecar recorded, deduplicated, and comes back into the source store
    /// byte for byte.
    #[test]
    fn source_meshes_round_trip_keyed_by_sha256() {
        let dir = tmpdir("src");
        let stl = b"solid x\nendsolid x\n".repeat(400);
        let h = sha256_hex(&stl);
        let mut sources = BTreeMap::new();
        sources.insert(h.clone(), ("stl".to_string(), blob(&dir, "case.stl", &stl)));
        let doc = format!(r#"{{"version":5,"features":[{{"type":"import","sourceHash":"{h}"}}]}}"#);
        let dest = dir.join("doc.sindri");
        let manifest =
            write_container_with_sources(&dest, &doc, &BTreeMap::new(), &BTreeMap::new(), &sources, "t")
                .unwrap();
        assert_eq!(manifest.sources.len(), 1);
        assert_eq!(manifest.sources[0].entry, format!("source/{h}.stl"));
        assert_eq!(manifest.sources[0].bytes, stl.len() as u64);

        let blobs_out = dir.join("blobs");
        let src_out = dir.join("sources");
        let (got, m) =
            read_container_with_sources(&dest, &blobs_out, None, Some(&src_out)).unwrap();
        assert_eq!(got, doc);
        assert_eq!(m.sources.len(), 1);
        assert_eq!(std::fs::read(src_out.join(format!("{h}.stl"))).unwrap(), stl);

        // A reader that knows nothing of sources (every build before this one)
        // still opens it: the section is skipped, the document is intact.
        let (got_old, _) = read_container(&dest, &dir.join("blobs2"), None).unwrap();
        assert_eq!(got_old, doc);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A source is OPTIONAL data: a copy whose bytes do not match its hash is
    /// dropped (never published, so it can never be imported), and the document
    /// still opens. Geometry blobs keep their hard refusal.
    #[test]
    fn a_tampered_source_is_dropped_and_the_document_still_opens() {
        let dir = tmpdir("srctamper");
        let data = vec![9u8; 4096];
        let h = sha256_hex(&data);
        let mut sources = BTreeMap::new();
        sources.insert(h.clone(), ("stl".to_string(), blob(&dir, "s.stl", &data)));
        let good = dir.join("ok.sindri");
        write_container_with_sources(&good, r#"{"version":5}"#, &BTreeMap::new(), &BTreeMap::new(), &sources, "t")
            .unwrap();
        let bad = dir.join("bad.sindri");
        {
            let mut src = zip::ZipArchive::new(File::open(&good).unwrap()).unwrap();
            let mut z = zip::ZipWriter::new(File::create(&bad).unwrap());
            for i in 0..src.len() {
                let mut e = src.by_index(i).unwrap();
                let name = e.name().to_string();
                let mut buf = Vec::new();
                e.read_to_end(&mut buf).unwrap();
                if name.starts_with("source/") {
                    buf[10] ^= 0xff;
                }
                z.start_file(name, SimpleFileOptions::default()).unwrap();
                z.write_all(&buf).unwrap();
            }
            z.finish().unwrap();
        }
        let out = dir.join("sources");
        let (doc, _) = read_container_with_sources(&bad, &dir.join("blobs"), None, Some(&out)).unwrap();
        assert_eq!(doc, r#"{"version":5}"#);
        let left: Vec<_> = std::fs::read_dir(&out).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert!(left.is_empty(), "nothing published, no temp litter: {left:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The manifest's names are never paths: a row with a hash that is not
    /// sha256 hex, or a format outside the mesh formats, is skipped.
    #[test]
    fn source_rows_with_unsafe_names_are_skipped() {
        let dir = tmpdir("srcnames");
        let p = dir.join("evil.sindri");
        {
            let mut z = zip::ZipWriter::new(File::create(&p).unwrap());
            z.start_file(MANIFEST_NAME, SimpleFileOptions::default()).unwrap();
            let m = format!(
                r#"{{"container":{CONTAINER_VERSION},"hashAlg":"{HASH_ALG}","blobs":[],"meshes":[],
                    "sources":[{{"entry":"source/x","hash":"../../evil","format":"stl","bytes":1}},
                               {{"entry":"source/y","hash":"{}","format":"sh","bytes":1}}]}}"#,
                "a".repeat(64)
            );
            z.write_all(m.as_bytes()).unwrap();
            z.start_file(DOCUMENT_NAME, SimpleFileOptions::default()).unwrap();
            z.write_all(b"{}").unwrap();
            for n in ["source/x", "source/y"] {
                z.start_file(n, SimpleFileOptions::default()).unwrap();
                z.write_all(b"x").unwrap();
            }
            z.finish().unwrap();
        }
        let out = dir.join("sources");
        read_container_with_sources(&p, &dir.join("blobs"), None, Some(&out)).unwrap();
        assert_eq!(std::fs::read_dir(&out).unwrap().count(), 0);
        assert!(!dir.join("evil").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A container written before sources existed has no `sources` key at all.
    #[test]
    fn a_manifest_without_sources_still_parses() {
        let m: Manifest = serde_json::from_str(
            r#"{"container":1,"hashAlg":"blake2b-128","blobs":[],"meshes":[]}"#,
        )
        .unwrap();
        assert!(m.sources.is_empty());
    }

    // ---- canvas images -------------------------------------------------

    const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

    fn png_bytes(n: usize) -> Vec<u8> {
        let mut v = PNG_MAGIC.to_vec();
        v.extend((0..n as u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8));
        v
    }

    fn jpg_bytes(n: usize) -> Vec<u8> {
        let mut v = vec![0xFF, 0xD8, 0xFF, 0xE0];
        v.extend((0..n as u32).map(|i| (i.wrapping_mul(40503) >> 8) as u8));
        v
    }

    fn names_in(dir: &Path) -> Vec<String> {
        let mut v: Vec<_> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
            .collect();
        v.sort();
        v
    }

    fn write_with_canvases(
        dest: &Path,
        doc: &str,
        canvases: &BTreeMap<String, (String, PathBuf)>,
    ) -> Manifest {
        write_container_full(
            dest,
            doc,
            &BTreeMap::new(),
            &WriteSections {
                mesh_paths: &BTreeMap::new(),
                source_paths: &BTreeMap::new(),
                canvas_paths: canvases,
            },
            "t",
        )
        .unwrap()
    }

    fn canvas_dirs(dir: &Path) -> ReadDirs<'_> {
        ReadDirs {
            mesh_dir: None,
            source_dir: None,
            canvas_dir: Some(dir),
        }
    }

    /// Rewrite `src` to `dst`, passing each entry's bytes through `f`.
    fn rewrite_entries(src: &Path, dst: &Path, f: impl Fn(&str, &mut Vec<u8>)) {
        let mut zin = zip::ZipArchive::new(File::open(src).unwrap()).unwrap();
        let mut z = zip::ZipWriter::new(File::create(dst).unwrap());
        for i in 0..zin.len() {
            let mut e = zin.by_index(i).unwrap();
            let name = e.name().to_string();
            let mut buf = Vec::new();
            e.read_to_end(&mut buf).unwrap();
            f(&name, &mut buf);
            z.start_file(name, SimpleFileOptions::default()).unwrap();
            z.write_all(&buf).unwrap();
        }
        z.finish().unwrap();
    }

    #[test]
    fn canvas_images_round_trip_keyed_by_sha256() {
        let dir = tmpdir("canvas");
        let png = png_bytes(30_000);
        let jpg = jpg_bytes(20_000);
        let (hp, hj) = (sha256_hex(&png), sha256_hex(&jpg));
        let mut canvases = BTreeMap::new();
        canvases.insert(hp.clone(), ("png".to_string(), blob(&dir, "a.png", &png)));
        canvases.insert(hj.clone(), ("jpg".to_string(), blob(&dir, "b.jpeg", &jpg)));
        let doc = format!(r#"{{"version":5,"canvases":[{{"hash":"{hp}"}},{{"hash":"{hj}"}}]}}"#);
        let dest = dir.join("doc.sindri");
        let m = write_with_canvases(&dest, &doc, &canvases);
        assert_eq!(m.canvases.len(), 2);
        let row_p = m.canvases.iter().find(|r| r.hash == hp).unwrap();
        assert_eq!(row_p.entry, format!("canvas/{hp}.png"));
        assert_eq!(row_p.ext, "png");
        assert_eq!(row_p.bytes, png.len() as u64);
        let row_j = m.canvases.iter().find(|r| r.hash == hj).unwrap();
        assert_eq!(row_j.entry, format!("canvas/{hj}.jpg"));
        assert_eq!(row_j.bytes, jpg.len() as u64);

        let out = dir.join("canvas");
        let (got, m2) = read_container_full(&dest, &dir.join("blobs"), canvas_dirs(&out)).unwrap();
        assert_eq!(got, doc);
        assert_eq!(m2.canvases.len(), 2);
        assert_eq!(std::fs::read(out.join(format!("{hp}.png"))).unwrap(), png);
        assert_eq!(std::fs::read(out.join(format!("{hj}.jpg"))).unwrap(), jpg);

        // Re-opening deduplicates: same two files, no temp litter.
        read_container_full(&dest, &dir.join("blobs"), canvas_dirs(&out)).unwrap();
        assert_eq!(names_in(&out), {
            let mut v = vec![format!("{hp}.png"), format!("{hj}.jpg")];
            v.sort();
            v
        });

        // The served bytes are the stored bytes.
        assert_eq!(read_canvas_image(&out, &hp, "png").unwrap(), png);
        assert_eq!(read_canvas_image(&out, &hp, "jpg").unwrap_err(), "missing");
        assert_eq!(read_canvas_image(&out, "../x", "png").unwrap_err(), "bad_ref");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Every build before canvases existed reads with no canvas dir: it must
    /// still open the file and see the identical document.
    #[test]
    fn an_old_reader_opens_a_file_with_canvases() {
        let dir = tmpdir("canvasold");
        let png = png_bytes(5_000);
        let h = sha256_hex(&png);
        let mut canvases = BTreeMap::new();
        canvases.insert(h.clone(), ("png".to_string(), blob(&dir, "a.png", &png)));
        let doc = r#"{"version":5,"canvases":[1]}"#;
        let dest = dir.join("doc.sindri");
        write_with_canvases(&dest, doc, &canvases);

        let (a, _) = read_container(&dest, &dir.join("b1"), None).unwrap();
        let (b, _) = read_container_with_sources(&dest, &dir.join("b2"), None, Some(&dir.join("s"))).unwrap();
        assert_eq!(a, doc);
        assert_eq!(b, doc);
        assert!(!dir.join("canvas").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_manifest_without_canvases_still_parses() {
        let m: Manifest = serde_json::from_str(
            r#"{"container":1,"hashAlg":"blake2b-128","blobs":[],"meshes":[],"sources":[]}"#,
        )
        .unwrap();
        assert!(m.canvases.is_empty());
    }

    #[test]
    fn a_tampered_canvas_is_dropped_and_the_document_still_opens() {
        let dir = tmpdir("canvastamper");
        let png = png_bytes(4_000);
        let h = sha256_hex(&png);
        let mut canvases = BTreeMap::new();
        canvases.insert(h.clone(), ("png".to_string(), blob(&dir, "a.png", &png)));
        let good = dir.join("ok.sindri");
        write_with_canvases(&good, r#"{"version":5}"#, &canvases);
        let bad = dir.join("bad.sindri");
        rewrite_entries(&good, &bad, |name, buf| {
            if name.starts_with("canvas/") {
                buf[100] ^= 0xff;
            }
        });
        let out = dir.join("canvas");
        let (doc, _) = read_container_full(&bad, &dir.join("blobs"), canvas_dirs(&out)).unwrap();
        assert_eq!(doc, r#"{"version":5}"#);
        // no image and no temp litter: only the mark saying the file's copy is damaged
        assert_eq!(names_in(&out), vec![format!("{h}.png.damaged")], "nothing published, no temp litter");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The sha256 is right but the bytes are not a PNG: the magic gate drops it.
    #[test]
    fn a_canvas_whose_magic_does_not_match_its_ext_is_dropped() {
        let dir = tmpdir("canvasmagic");
        let text = b"<script>not an image</script>".repeat(50);
        let h = sha256_hex(&text);
        let jpg = jpg_bytes(1_000);
        let hj = sha256_hex(&jpg);
        let mut canvases = BTreeMap::new();
        canvases.insert(h.clone(), ("png".to_string(), blob(&dir, "a.png", &text)));
        // A real JPEG declared as png is also refused: the ext must be EXACT.
        canvases.insert(hj.clone(), ("png".to_string(), blob(&dir, "b.png", &jpg)));
        let dest = dir.join("doc.sindri");
        assert_eq!(write_with_canvases(&dest, "{}", &canvases).canvases.len(), 2);
        let out = dir.join("canvas");
        let (doc, _) = read_container_full(&dest, &dir.join("blobs"), canvas_dirs(&out)).unwrap();
        assert_eq!(doc, "{}");
        let left = names_in(&out);
        assert!(left.len() == 2 && left.iter().all(|n| n.ends_with(".damaged")), "only the damaged marks: {left:?}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Unsafe rows are skipped, and an entry named with `../` lands only under
    /// its verified hash: the entry name is never a path.
    #[test]
    fn canvas_rows_with_unsafe_names_never_escape_the_store() {
        let dir = tmpdir("canvasslip");
        let png = png_bytes(2_000);
        let h = sha256_hex(&png);
        let p = dir.join("evil.sindri");
        {
            let mut z = zip::ZipWriter::new(File::create(&p).unwrap());
            let o = SimpleFileOptions::default();
            z.start_file(MANIFEST_NAME, o).unwrap();
            let m = format!(
                r#"{{"container":{CONTAINER_VERSION},"hashAlg":"{HASH_ALG}","blobs":[],"meshes":[],
                    "canvases":[{{"entry":"canvas/x","hash":"../../evil","ext":"png","bytes":1}},
                                {{"entry":"canvas/y","hash":"{}","ext":"sh","bytes":1}},
                                {{"entry":"../../evil.png","hash":"{h}","ext":"png","bytes":1}}]}}"#,
                "a".repeat(64)
            );
            z.write_all(m.as_bytes()).unwrap();
            z.start_file(DOCUMENT_NAME, o).unwrap();
            z.write_all(b"{}").unwrap();
            for n in ["canvas/x", "canvas/y"] {
                z.start_file(n, o).unwrap();
                z.write_all(&png).unwrap();
            }
            z.start_file("../../evil.png", o).unwrap();
            z.write_all(&png).unwrap();
            z.finish().unwrap();
        }
        let out = dir.join("store").join("canvas");
        read_container_full(&p, &dir.join("blobs"), canvas_dirs(&out)).unwrap();
        assert_eq!(names_in(&out), vec![format!("{h}.png")], "only the verified hash name");
        assert_eq!(names_in(&dir.join("store")), vec!["canvas".to_string()]);
        assert!(!dir.join("evil").exists() && !dir.join("evil.png").exists());
        assert!(!dir.join("evil.sh").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_oversized_canvas_entry_is_dropped() {
        let dir = tmpdir("canvasbig");
        let png = png_bytes(1_000);
        let h = sha256_hex(&png);
        let mut canvases = BTreeMap::new();
        canvases.insert(h.clone(), ("png".to_string(), blob(&dir, "a.png", &png)));
        let dest = dir.join("doc.sindri");
        write_with_canvases(&dest, "{}", &canvases);

        let out = dir.join("canvas");
        let (doc, _) = read_container_capped(&dest, &dir.join("b"), canvas_dirs(&out), 100).unwrap();
        assert_eq!(doc, "{}");
        assert_eq!(names_in(&out), vec![format!("{h}.png.damaged")], "over the cap: dropped, no litter");

        // Exactly at the cap is allowed.
        read_container_capped(&dest, &dir.join("b"), canvas_dirs(&out), png.len() as u64).unwrap();
        assert_eq!(names_in(&out), vec![format!("{h}.png")]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sniff_image_reads_magic_bytes_only() {
        assert_eq!(sniff_image(&PNG_MAGIC), Some("png"));
        assert_eq!(sniff_image(&png_bytes(10)), Some("png"));
        assert_eq!(sniff_image(&[0xFF, 0xD8, 0xFF]), Some("jpg"));
        assert_eq!(sniff_image(&jpg_bytes(10)), Some("jpg"));
        assert_eq!(sniff_image(b"RIFF\x24\x00\x00\x00WEBPVP8 "), Some("webp"));
        assert_eq!(sniff_image(b"RIFF\x24\x00\x00\x00WAVEfmt "), None, "a WAV is RIFF too");
        assert_eq!(sniff_image(b"GIF89a......"), None);
        assert_eq!(sniff_image(b"hello world, not an image"), None);
        assert_eq!(sniff_image(&PNG_MAGIC[..7]), None, "truncated PNG magic");
        assert_eq!(sniff_image(&[0xFF, 0xD8]), None);
        assert_eq!(sniff_image(b"RIFF\0\0\0\0WEB"), None);
        assert_eq!(sniff_image(b""), None);
    }

    /// A save never fails over a canvas image: a missing file, a file whose
    /// bytes no longer hash to its name, an unsafe ref or one that is not an
    /// image are skipped and reported, each once, and the good one is carried.
    #[test]
    fn a_save_skips_bad_canvas_images_and_reports_them() {
        let dir = tmpdir("selcanvas");
        let good = png_bytes(1000);
        let gh = sha256_hex(&good);
        std::fs::write(dir.join(format!("{gh}.png")), &good).unwrap();
        // right name, wrong bytes (a damaged store file)
        let other = png_bytes(2000);
        let bad_hash = sha256_hex(&png_bytes(3000));
        std::fs::write(dir.join(format!("{bad_hash}.png")), &other).unwrap();
        let missing = "c".repeat(64);
        let r = |hash: &str, ext: &str| CanvasRef { hash: hash.to_string(), ext: ext.to_string() };
        let req = vec![r(&gh, "png"), r(&bad_hash, "png"), r(&missing, "jpg"), r("../../x", "png"), r(&gh, "png"), r(&missing, "jpg")];
        let (ok, skipped) = select_canvas_images(&dir, &req);
        assert_eq!(ok.keys().cloned().collect::<Vec<_>>(), vec![gh.clone()]);
        assert_eq!(skipped, vec![bad_hash, missing, "../../x".to_string()]);
        // and the file that is written carries the good one
        let dest = dir.join("doc.sindri");
        let m = write_container_full(&dest, "{}", &BTreeMap::new(), &WriteSections {
            mesh_paths: &BTreeMap::new(), source_paths: &BTreeMap::new(), canvas_paths: &ok,
        }, "t").unwrap();
        assert_eq!(m.canvases.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// No more than MAX_CANVASES are carried, or read back from a file that
    /// lists more.
    #[test]
    fn canvas_entries_are_capped_both_ways() {
        let dir = tmpdir("capcanvas");
        let mut paths = BTreeMap::new();
        let mut req = Vec::new();
        for i in 0..(MAX_CANVASES + 6) {
            let b = png_bytes(100 + i);
            let h = sha256_hex(&b);
            let p = dir.join(format!("{h}.png"));
            std::fs::write(&p, &b).unwrap();
            req.push(CanvasRef { hash: h.clone(), ext: "png".into() });
            paths.insert(h, ("png".to_string(), p));
        }
        let (ok, skipped) = select_canvas_images(&dir, &req);
        assert_eq!(ok.len(), MAX_CANVASES);
        assert_eq!(skipped.len(), 6);
        // a writer handed more still writes no more than the cap
        let dest = dir.join("many.sindri");
        let m = write_container_full(&dest, "{}", &BTreeMap::new(), &WriteSections {
            mesh_paths: &BTreeMap::new(), source_paths: &BTreeMap::new(), canvas_paths: &paths,
        }, "t").unwrap();
        assert_eq!(m.canvases.len(), MAX_CANVASES);
        // a hand-made file listing more: only the first MAX_CANVASES are read
        let forged = dir.join("forged.sindri");
        {
            let mut src = zip::ZipArchive::new(File::open(&dest).unwrap()).unwrap();
            let mut man: Manifest = serde_json::from_reader(src.by_name(MANIFEST_NAME).unwrap()).unwrap();
            let extra: Vec<(String, Vec<u8>)> = (0..6).map(|i| { let b = png_bytes(5000 + i); (sha256_hex(&b), b) }).collect();
            for (h, b) in &extra {
                man.canvases.push(CanvasRow { entry: format!("canvas/{h}.png"), hash: h.clone(), ext: "png".into(), bytes: b.len() as u64 });
            }
            let mut z = zip::ZipWriter::new(File::create(&forged).unwrap());
            z.start_file(MANIFEST_NAME, SimpleFileOptions::default()).unwrap();
            z.write_all(serde_json::to_string(&man).unwrap().as_bytes()).unwrap();
            for i in 0..src.len() {
                let mut e = src.by_index(i).unwrap();
                let name = e.name().to_string();
                if name == MANIFEST_NAME { continue; }
                let mut buf = Vec::new();
                e.read_to_end(&mut buf).unwrap();
                z.start_file(name, SimpleFileOptions::default()).unwrap();
                z.write_all(&buf).unwrap();
            }
            for (h, b) in &extra {
                z.start_file(format!("canvas/{h}.png"), SimpleFileOptions::default()).unwrap();
                z.write_all(b).unwrap();
            }
            z.finish().unwrap();
        }
        let out = dir.join("out");
        read_container_full(&forged, &dir.join("blobs"), ReadDirs { canvas_dir: Some(&out), ..Default::default() }).unwrap();
        assert_eq!(std::fs::read_dir(&out).unwrap().count(), MAX_CANVASES);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// One canvas dialog at a time: a second pick while one runs is refused,
    /// and the flag is let go when the first ends, however it ends.
    #[test]
    fn only_one_canvas_pick_runs_at_a_time() {
        let first = PickGuard::take().expect("nothing else is picking");
        assert!(PickGuard::take().is_none(), "a second pick must be refused");
        drop(first);
        let again = PickGuard::take();
        assert!(again.is_some(), "the flag was let go");
    }

    /// An image the file carries but that fails its checks reads back as
    /// "damaged", not "missing", and is logged; a good copy clears that.
    #[test]
    fn a_damaged_canvas_in_the_file_says_damaged_until_a_good_copy_arrives() {
        let dir = tmpdir("damaged");
        let png = png_bytes(4000);
        let h = sha256_hex(&png);
        let mut canvases = BTreeMap::new();
        canvases.insert(h.clone(), ("png".to_string(), blob(&dir, "c.png", &png)));
        let good = dir.join("good.sindri");
        write_container_full(&good, "{}", &BTreeMap::new(), &WriteSections {
            mesh_paths: &BTreeMap::new(), source_paths: &BTreeMap::new(), canvas_paths: &canvases,
        }, "t").unwrap();
        let bad = dir.join("bad.sindri");
        {
            let mut src = zip::ZipArchive::new(File::open(&good).unwrap()).unwrap();
            let mut z = zip::ZipWriter::new(File::create(&bad).unwrap());
            for i in 0..src.len() {
                let mut e = src.by_index(i).unwrap();
                let name = e.name().to_string();
                let mut buf = Vec::new();
                e.read_to_end(&mut buf).unwrap();
                if name.starts_with("canvas/") {
                    buf[20] ^= 0xff;
                }
                z.start_file(name, SimpleFileOptions::default()).unwrap();
                z.write_all(&buf).unwrap();
            }
            z.finish().unwrap();
        }
        let store = dir.join("store");
        let dirs = ReadDirs { canvas_dir: Some(&store), ..Default::default() };
        read_container_full(&bad, &dir.join("blobs"), dirs).unwrap();
        assert_eq!(read_canvas_image(&store, &h, "png").unwrap_err(), "damaged");
        assert_eq!(read_canvas_image(&store, &"e".repeat(64), "png").unwrap_err(), "missing");
        read_container_full(&good, &dir.join("blobs"), dirs).unwrap();
        assert_eq!(read_canvas_image(&store, &h, "png").unwrap(), png);
        assert!(!damaged_marker(&store, &h, "png").exists(), "a good copy clears the mark");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_picked_file_names_the_canvas_by_its_stem() {
        assert_eq!(canvas_name_of(Path::new("/home/u/Pictures/front view.jpeg")), "front view");
        assert_eq!(canvas_name_of(Path::new("C:/x/scan")), "scan");
        assert_eq!(canvas_name_of(&PathBuf::from("a".repeat(300) + ".png")).len(), 200);
        assert_eq!(canvas_name_of(Path::new("/")), "");
    }

    #[test]
    fn import_canvas_image_trusts_bytes_not_names() {
        let dir = tmpdir("canvasimport");
        let store = dir.join("canvas");
        let png = png_bytes(3_000);
        let h = sha256_hex(&png);

        let src = blob(&dir, "photo.txt", &png);
        let img = import_canvas_image(&src, &store).unwrap();
        assert_eq!(
            img,
            CanvasImage { hash: h.clone(), ext: "png".to_string(), bytes: png.len() as u64 }
        );
        assert_eq!(std::fs::read(store.join(format!("{h}.png"))).unwrap(), png);

        // Again, from another name: same reference, still one file.
        let src2 = blob(&dir, "copy.jpg", &png);
        assert_eq!(import_canvas_image(&src2, &store).unwrap(), img);
        assert_eq!(names_in(&store), vec![format!("{h}.png")]);

        let txt = blob(&dir, "notes.png", b"just some text, honestly");
        assert_eq!(import_canvas_image(&txt, &store).unwrap_err(), "not_image");

        let big = dir.join("huge.png");
        File::create(&big).unwrap().set_len(MAX_CANVAS_IMAGE_BYTES + 1).unwrap();
        assert_eq!(import_canvas_image(&big, &store).unwrap_err(), "too_large");

        assert_eq!(
            import_canvas_image(&dir.join("does-not-exist.png"), &store).unwrap_err(),
            "unreadable"
        );
        assert_eq!(names_in(&store), vec![format!("{h}.png")], "refusals publish nothing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_legacy_plain_json_document_is_not_mistaken_for_a_container() {
        let dir = tmpdir("legacy");
        let p = dir.join("legacy.sindri");
        std::fs::write(&p, br#"{"version": 4, "features": []}"#).unwrap();
        assert!(!looks_like_container(&p));
        assert!(read_manifest(&p).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
