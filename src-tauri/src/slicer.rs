//! Slicer handoff — Stage D.v1: write the exported project into a staging dir and
//! open it in the user's OrcaSlicer (GUI), where their U1 preset + print host are
//! already configured so they can Slice → Upload & Print. The AppImage path is
//! Rust-owned app settings, not a webview-supplied argument, so the webview can
//! never spawn an arbitrary binary.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(default)]
pub struct AppSettings {
    /// path to the OrcaSlicer binary/AppImage used to open exported projects.
    pub slicer_path: String,
    /// the user's Orca datadir (their presets) — used by the future CLI path.
    pub orca_datadir: String,
}

/// OrcaSlicer's flatpak app ids, current first. `io.github.softfever.OrcaSlicer`
/// is the pre-2.3.2 id: it is gone from Flathub, but it is still installed on
/// machines that never rebased, and the current manifest grants itself read
/// access to that id's config directory precisely so it can migrate from it.
/// Listing ONLY the legacy id is why a flatpak Orca installed today was found in
/// no scope at all (GitHub #17).
const ORCA_FLATPAK_IDS: [&str; 2] = ["com.orcaslicer.OrcaSlicer", "io.github.softfever.OrcaSlicer"];

/// `$XDG_DATA_HOME`, falling back to `~/.local/share`. This is where flatpak puts
/// a `--user` installation, and Fedora's GNOME Software installs per-user by
/// DEFAULT, so the system-wide export on its own finds nothing. A relative or
/// empty value is ignored rather than joined onto, which would otherwise produce
/// a relative candidate that `is_file()` resolves against the process cwd.
fn xdg_data_home(home: Option<&PathBuf>, env: &dyn Fn(&str) -> Option<PathBuf>) -> Option<PathBuf> {
    env("XDG_DATA_HOME")
        .filter(|p| p.is_absolute())
        .or_else(|| home.map(|h| h.join(".local/share")))
}

/// The OrcaSlicer flatpak app id a resolved binary belongs to, if that binary is
/// a flatpak export wrapper (`…/exports/bin/<app-id>`).
fn orca_flatpak_id(path: &Path) -> Option<&'static str> {
    let name = path.file_name()?.to_str()?;
    ORCA_FLATPAK_IDS.iter().copied().find(|id| *id == name)
}

/// Where OrcaSlicer usually installs, most likely first. `default_settings` takes
/// the first that actually exists, so a user who installed it in any of the usual
/// places gets a working handoff without ever touching a settings file — which
/// matters because nothing in the UI writes one yet.
///
/// `os` and `env` are parameters rather than `cfg!` so the Windows and macOS
/// branches are exercisable from the Linux CI runner: `cargo test --lib` only
/// ever runs on ubuntu, and "nobody exercised the non-Linux path" is precisely
/// how a home-relative AppImage shipped as the Windows default.
fn slicer_candidates_for(
    os: &str,
    home: Option<&PathBuf>,
    env: &dyn Fn(&str) -> Option<PathBuf>,
) -> Vec<PathBuf> {
    let under_home = |rel: &str| home.map(|h| h.join(rel));
    let under_env = |key: &str, rel: &str| env(key).map(|v| v.join(rel));
    let candidates = match os {
        "windows" => vec![
            under_env("ProgramFiles", "OrcaSlicer/orca-slicer.exe"),
            under_env("LOCALAPPDATA", "Programs/OrcaSlicer/orca-slicer.exe"),
            under_env("ProgramFiles(x86)", "OrcaSlicer/orca-slicer.exe"),
        ],
        "macos" => vec![
            Some(PathBuf::from("/Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer")),
            under_home("Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer"),
        ],
        _ => {
            let mut linux = vec![
                under_home("Applications/OrcaSlicer_V2.4.0-alpha.AppImage"),
                under_home("Applications/OrcaSlicer.AppImage"),
                Some(PathBuf::from("/usr/bin/orca-slicer")),
                Some(PathBuf::from("/usr/local/bin/orca-slicer")),
            ];
            // Flatpak exports, after the native installs. Per-user scope first
            // (GNOME Software's default on Fedora, which is the reported miss),
            // then system-wide, current app id before the legacy one in both.
            // The export is a `#!/bin/sh` wrapper that execs `flatpak run … "$@"`,
            // so spawning it with the .3mf path is enough: no `flatpak run`
            // special-casing here, and no scope for us to guess wrong.
            let user_bin = xdg_data_home(home, env).map(|d| d.join("flatpak/exports/bin"));
            for id in ORCA_FLATPAK_IDS {
                linux.push(user_bin.as_ref().map(|d| d.join(id)));
            }
            for id in ORCA_FLATPAK_IDS {
                linux.push(Some(PathBuf::from("/var/lib/flatpak/exports/bin").join(id)));
            }
            linux
        }
    };
    candidates.into_iter().flatten().collect()
}

/// OrcaSlicer's own data directory (where its presets live), per platform.
///
/// A flatpak Orca never reads `~/.config/OrcaSlicer`: inside the sandbox
/// `XDG_CONFIG_HOME` is `~/.var/app/<app-id>/config`, so on the host its presets
/// sit at `~/.var/app/<app-id>/config/OrcaSlicer`. `slicer` is the binary we
/// actually resolved, so the datadir follows the install we are about to launch.
/// Getting this wrong costs the whole binding: `slicer_project_settings`
/// errors, printFlow can only warn, and the handoff opens with no printer
/// preset bound at all.
fn orca_datadir_for(
    os: &str,
    home: Option<&PathBuf>,
    env: &dyn Fn(&str) -> Option<PathBuf>,
    slicer: Option<&Path>,
) -> Option<PathBuf> {
    if let Some(id) = slicer.and_then(orca_flatpak_id) {
        return home.map(|h| h.join(".var/app").join(id).join("config/OrcaSlicer"));
    }
    match os {
        "windows" => env("APPDATA").map(|v| v.join("OrcaSlicer")),
        "macos" => home.map(|h| h.join("Library/Application Support/OrcaSlicer")),
        _ => home.map(|h| h.join(".config/OrcaSlicer")),
    }
}

fn real_env(key: &str) -> Option<PathBuf> {
    std::env::var_os(key).map(PathBuf::from)
}

fn default_settings(app: &AppHandle) -> AppSettings {
    let home = app.path().home_dir().ok();
    let os = std::env::consts::OS;
    let candidates = slicer_candidates_for(os, home.as_ref(), &real_env);
    // The first that exists; failing that the most likely one, so `slicer_open`'s
    // "slicer not found at ..." names a real install path instead of an empty
    // string or a path from the wrong operating system.
    let slicer = candidates.iter().find(|p| p.is_file()).or_else(|| candidates.first());
    AppSettings {
        slicer_path: slicer.map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
        orca_datadir: orca_datadir_for(os, home.as_ref(), &real_env, slicer.map(|p| p.as_path()))
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default(),
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("settings.json"))
}

#[tauri::command]
pub fn settings_get(app: AppHandle) -> Result<AppSettings, String> {
    let path = settings_path(&app)?;
    match std::fs::read_to_string(&path) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(default_settings(&app)),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn settings_set(app: AppHandle, settings: AppSettings) -> Result<(), String> {
    let path = settings_path(&app)?;
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(&settings).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Return a staging path `app_data_dir()/print/<name>.3mf` for the sidecar to
/// write the export into (the sidecar takes any path). Name is sanitized like a
/// recovery slot so the webview can't escape the dir.
#[tauri::command]
pub fn print_staging_path(app: AppHandle, name: String, ext: String) -> Result<String, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("print");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let safe: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(80)
        .collect();
    let stem = if safe.is_empty() { "part".to_string() } else { safe };
    let ext: String = ext.chars().filter(|c| c.is_ascii_alphanumeric()).take(8).collect();
    let ext = if ext.is_empty() { "3mf".into() } else { ext };
    Ok(dir.join(format!("{stem}.{ext}")).to_string_lossy().into_owned())
}

/// Open a project file in OrcaSlicer's GUI. Detached spawn — we don't wait.
#[tauri::command]
pub fn slicer_open(app: AppHandle, path: String) -> Result<(), String> {
    let slicer = settings_get(app.clone())?.slicer_path;
    if slicer.is_empty() {
        return Err("no slicer configured — set the OrcaSlicer path in settings".into());
    }
    let bin = PathBuf::from(&slicer);
    if !bin.is_file() {
        // Nothing in the UI writes a settings file yet, so name the file the user
        // can edit. Otherwise the toast cites a path they have never heard of:
        // with nothing installed, `default_settings` falls back to the FIRST
        // candidate, which on Linux is a specific alpha AppImage.
        let cfg = settings_path(&app)
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| "settings.json".into());
        return Err(format!(
            "OrcaSlicer not found at {slicer} — if it is installed elsewhere, set \"slicer_path\" in {cfg}"
        ));
    }
    if PathBuf::from(&path).extension().and_then(|e| e.to_str()) != Some("3mf") {
        return Err("expected a .3mf project".into());
    }
    std::process::Command::new(&bin)
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("failed to launch OrcaSlicer: {e}"))
}

// --- Orca preset flattening (so a handoff project selects the user's U1 preset) -
//
// A minimal `printer_model` stub is NOT enough for OrcaSlicer to bind a machine
// preset on "open as project" — it falls back to "-" (no printer, no print host).
// So we flatten the user's ACTIVE machine preset (resolving its `inherits` chain
// the same way Orca does) plus a compatible process/filament, and embed that in
// Metadata/project_settings.config. Orca then selects the U1 (with its print_host
// 192.168.0.46), and the palette still owns the colors.

/// preset fields that are per-file metadata, not effective config — dropped after
/// the inherits chain is merged (mirrors the Orca preset model).
const META_KEYS: &[&str] = &[
    "inherits", "include", "from", "name", "setting_id", "filament_id", "renamed_from",
    "is_custom_defined", "version", "upward_compatible_machine", "instantiation",
];

/// One preset found on disk: its own keys as its JSON states them (a cache entry
/// is rendered into the same shape), and where it came from.
struct PresetFile {
    name: String,
    /// The system vendor it belongs to; empty for the user's own presets.
    vendor: String,
    /// The JSON file, or the `.opc` cache it was read out of.
    origin: PathBuf,
    json: serde_json::Map<String, serde_json::Value>,
}

impl PresetFile {
    fn user(&self) -> bool {
        self.vendor.is_empty()
    }
    /// A base preset (`"instantiation": "false"`, e.g. `fdm_U1`) exists only to
    /// be inherited; Orca never offers it, so neither may the picker.
    fn instantiable(&self) -> bool {
        self.json.get("instantiation").and_then(|v| v.as_str()) != Some("false")
    }
}

/// The vendor every other vendor's filaments may inherit from. Nothing else
/// crosses a vendor boundary (Orca's docs/HLSD/preset-cache.md, "How a vendor
/// is loaded").
const SHARED_LIBRARY: &str = "OrcaFilamentLibrary";

/// Every preset of one kind, scoped the way Orca resolves names.
///
/// Base presets reuse names across vendors (every vendor has its own
/// `fdm_filament_pla`), so a flat name → preset map let whichever vendor was
/// indexed last answer for all of them: an OrcaFilamentLibrary filament then
/// inherited Snapmaker's base and came out with the wrong temperatures. A
/// system preset's parents are looked up in its own vendor, then the shared
/// library; a user preset's in the user's presets, then any vendor.
#[derive(Default)]
struct PresetIndex {
    by_scope: HashMap<(String, String), PresetFile>,
    /// name → the scope a lookup from a user preset (or by bare name) lands on.
    by_name: HashMap<String, String>,
}

impl PresetIndex {
    fn insert(&mut self, f: PresetFile) {
        // A user preset beats a system one; an instantiable system preset beats
        // a base of the same name; otherwise the first vendor (sorted) keeps it.
        let rank = |p: &PresetFile| (p.user(), p.instantiable());
        let replace = match self.by_name.get(&f.name).and_then(|v| self.by_scope.get(&(v.clone(), f.name.clone()))) {
            Some(cur) => rank(&f) > rank(cur) || (cur.vendor == f.vendor),
            None => true,
        };
        if replace {
            self.by_name.insert(f.name.clone(), f.vendor.clone());
        }
        self.by_scope.insert((f.vendor.clone(), f.name.clone()), f);
    }
    /// By bare name, as the active printer or a user preset names it.
    fn get(&self, name: &str) -> Option<&PresetFile> {
        let v = self.by_name.get(name)?;
        self.by_scope.get(&(v.clone(), name.to_string()))
    }
    /// A parent or include named from inside `from`.
    fn find_from(&self, from: &PresetFile, name: &str) -> Option<&PresetFile> {
        if from.user() {
            return self.get(name);
        }
        self.by_scope
            .get(&(from.vendor.clone(), name.to_string()))
            .or_else(|| self.by_scope.get(&(SHARED_LIBRARY.to_string(), name.to_string())))
    }
    fn contains_key(&self, name: &str) -> bool {
        self.by_name.contains_key(name)
    }
    fn files(&self) -> impl Iterator<Item = &PresetFile> {
        self.by_scope.values()
    }
}

/// Every preset OrcaSlicer would load from a datadir, by kind, plus the system
/// caches that could not be read (so a preset missing because of one can say so).
#[derive(Default)]
struct Presets {
    machine: PresetIndex,
    process: PresetIndex,
    filament: PresetIndex,
    unreadable: Vec<String>,
}

impl Presets {
    /// A failed lookup, plus any system cache we could not read (the likely
    /// reason a preset is missing).
    fn explain(&self, why: &str) -> String {
        let mut s = why.to_string();
        if !self.unreadable.is_empty() {
            s.push_str(&format!(" (could not read {})", self.unreadable.join("; ")));
        }
        s
    }
}

/// Dotted version ("2.4.0.22", "02.04.00.22") as numbers, for Orca's
/// cache-vs-profile rule.
fn version_key(v: &str) -> Vec<u64> {
    v.split('.').map(|p| p.trim().parse().unwrap_or(0)).collect()
}

fn read_json_object(path: &Path) -> Option<serde_json::Map<String, serde_json::Value>> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    match v {
        serde_json::Value::Object(o) => Some(o),
        _ => None,
    }
}

/// Every preset of every kind in a datadir: the system vendors, then the
/// user's own presets in `user/default`.
///
/// A system vendor comes in one of two forms, and this follows Orca's own rule
/// for choosing (PresetBundle `load_vendors`, docs/HLSD/preset-cache.md):
/// - `system/<V>.opc`, the binary cache that is the WHOLE installation on a
///   packaged Orca 2.5 (no JSON at all);
/// - `system/<V>/<kind>/*.json` (with `system/<V>.json`), as Orca up to 2.4
///   installed, and as 2.5 still does after a profile update.
///
/// The cache is used when it reads and is at least as new as `<V>.json` (or
/// there is no `<V>.json`); otherwise the JSON tree.
fn load_presets(datadir: &Path) -> Presets {
    let mut p = Presets::default();
    let sysroot = datadir.join("system");
    let mut vendors: Vec<String> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&sysroot) {
        for e in entries.flatten() {
            let path = e.path();
            let stem = path.file_stem().and_then(|s| s.to_str()).map(str::to_string);
            let is_vendor = path.is_dir() || path.extension().and_then(|x| x.to_str()) == Some("opc");
            if let (true, Some(s)) = (is_vendor, stem) {
                if !vendors.contains(&s) {
                    vendors.push(s);
                }
            }
        }
    }
    vendors.sort(); // deterministic

    for v in &vendors {
        let opc_path = sysroot.join(format!("{v}.opc"));
        let profile_version = read_json_object(&sysroot.join(format!("{v}.json")))
            .and_then(|o| o.get("version").and_then(|x| x.as_str()).map(str::to_string));
        let mut served = false;
        if opc_path.is_file() {
            // Orca serves a cache only if it names the vendor its file is named for.
            let read = crate::orca_opc::read_opc(&opc_path).and_then(|c| {
                if c.vendor == *v {
                    Ok(c)
                } else {
                    Err(format!("it holds vendor \"{}\", not \"{v}\"", c.vendor))
                }
            });
            match read {
                Ok(c) => {
                    let current = profile_version
                        .as_deref()
                        .map(|pv| version_key(&c.version) >= version_key(pv))
                        .unwrap_or(true);
                    if current {
                        for (list, idx) in [(c.machine, &mut p.machine), (c.process, &mut p.process), (c.filament, &mut p.filament)] {
                            for e in list {
                                let mut json = e.config;
                                json.insert("name".into(), e.name.clone().into());
                                json.insert("inherits".into(), e.inherits.into());
                                json.insert("instantiation".into(), e.instantiation.into());
                                if !e.includes.is_empty() {
                                    json.insert("include".into(), e.includes.into());
                                }
                                idx.insert(PresetFile { name: e.name, vendor: v.clone(), origin: opc_path.clone(), json });
                            }
                        }
                        served = true;
                    }
                }
                Err(err) => {
                    // Only a problem if no JSON tree serves this vendor instead.
                    if !sysroot.join(v).is_dir() {
                        p.unreadable.push(format!("system/{v}.opc: {err}"));
                    }
                }
            }
        }
        if !served {
            for (kind, idx) in [("machine", &mut p.machine), ("process", &mut p.process), ("filament", &mut p.filament)] {
                let kd = sysroot.join(v).join(kind);
                let mut dirs = vec![kd.clone()];
                if let Ok(subs) = std::fs::read_dir(&kd) {
                    // one level of vendor subdirs (e.g. Polymaker)
                    dirs.extend(subs.flatten().map(|s| s.path()).filter(|s| s.is_dir()));
                }
                index_json_dirs(&dirs, v, idx);
            }
        }
    }
    for (kind, idx) in [("machine", &mut p.machine), ("process", &mut p.process), ("filament", &mut p.filament)] {
        index_json_dirs(&[datadir.join("user/default").join(kind)], "", idx);
    }
    p
}

fn index_json_dirs(dirs: &[PathBuf], vendor: &str, idx: &mut PresetIndex) {
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(dir) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            if path.extension().and_then(|x| x.to_str()) != Some("json") {
                continue;
            }
            let Some(json) = read_json_object(&path) else { continue };
            // A printer MODEL file (the vendor's catalogue entry) sits beside the
            // machine presets but is not one.
            if json.get("type").and_then(|t| t.as_str()) == Some("machine_model") {
                continue;
            }
            let Some(name) = json.get("name").and_then(|n| n.as_str()).map(str::to_string) else { continue };
            idx.insert(PresetFile { name, vendor: vendor.to_string(), origin: path, json });
        }
    }
}

/// Flatten one preset (by bare name) the way Orca installs it: its parent (by
/// `inherits`, recursively), then each preset it `include`s in order, then its
/// own keys on top. Returns the merged config and the names on the inherits
/// chain.
fn resolve_chain(
    idx: &PresetIndex,
    name: &str,
) -> Result<(serde_json::Map<String, serde_json::Value>, HashSet<String>), String> {
    resolve_file(idx, idx.get(name).ok_or_else(|| format!("\"{name}\" is not among OrcaSlicer's installed presets"))?)
}

fn resolve_file(
    idx: &PresetIndex,
    f: &PresetFile,
) -> Result<(serde_json::Map<String, serde_json::Value>, HashSet<String>), String> {
    let mut names = HashSet::new();
    let mut out = resolve_into(idx, f, &mut names, 0)?;
    for k in META_KEYS {
        out.remove(*k);
    }
    Ok((out, names))
}

fn resolve_into(
    idx: &PresetIndex,
    f: &PresetFile,
    chain: &mut HashSet<String>,
    depth: usize,
) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let name = &f.name;
    // Real chains are 3-5 deep; a cycle or a hostile file must not recurse forever.
    if depth > 32 || !chain.insert(name.clone()) {
        return Err(format!("\"{name}\" inherits from itself"));
    }
    let own = &f.json;
    let lookup = |n: &str, how: &str| {
        idx.find_from(f, n).ok_or_else(|| format!("\"{n}\", which \"{name}\" {how}, is not among OrcaSlicer's installed presets"))
    };
    // A preset detached in Orca's UI ("Tuned" made from scratch) carries
    // `"inherits": ""`. That is a root, not a parent named "" — treating it
    // as one failed the whole flatten with "preset not found: " and the
    // handoff silently fell back to the stub config (2026-09-08).
    let mut out = match own.get("inherits").and_then(|i| i.as_str()).filter(|i| !i.is_empty()) {
        Some(parent) => {
            let pf = lookup(parent, "inherits from")?;
            resolve_into(idx, pf, chain, depth + 1)?
        }
        None => serde_json::Map::new(),
    };
    let includes: Vec<String> = match own.get("include") {
        Some(serde_json::Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
        Some(serde_json::Value::String(s)) if !s.is_empty() => vec![s.clone()],
        _ => Vec::new(),
    };
    for inc in includes {
        // An include is a template, not an ancestor: it does not join the chain
        // that compatibility is matched against.
        let incf = lookup(&inc, "includes")?;
        let mut scratch = chain.clone();
        let cfg = resolve_into(idx, incf, &mut scratch, depth + 1)?;
        out.extend(cfg);
    }
    for (k, v) in own {
        out.insert(k.clone(), v.clone());
    }
    Ok(out)
}

/// True if a preset (of the same kind as `idx`) is compatible with the machine.
/// Resolves the candidate's inherits chain first, so a sparse user override
/// inherits `compatible_printers` from its system parent.
fn is_compatible(idx: &PresetIndex, f: &PresetFile, chain: &HashSet<String>) -> bool {
    resolve_file(idx, f)
        .ok()
        .and_then(|(cfg, _)| cfg.get("compatible_printers").and_then(|c| c.as_array()).cloned())
        .map(|cp| cp.iter().filter_map(|x| x.as_str()).any(|s| chain.contains(s)))
        .unwrap_or(false)
}

/// Every machine preset name that is the same printer as `cfg` (same
/// `printer_model` and `printer_variant`), plus the chain itself.
///
/// Process and filament presets declare `compatible_printers` by machine NAME,
/// and those names are the vendor's system presets. A user preset that inherits
/// one is covered by its chain; a DETACHED user preset (empty `inherits`) is
/// not, so nothing was compatible with it and Orca invented a blank process with
/// zero line widths. The family closes that gap the way Orca's own
/// `compatible_printers_condition` does: by what the printer is, not what it
/// is called.
fn machine_family(
    m_idx: &PresetIndex,
    cfg: &serde_json::Map<String, serde_json::Value>,
    chain: &HashSet<String>,
) -> HashSet<String> {
    let mut family = chain.clone();
    let key = |c: &serde_json::Map<String, serde_json::Value>| {
        (
            c.get("printer_model").and_then(|v| v.as_str()).map(str::to_string),
            c.get("printer_variant").and_then(|v| v.as_str()).map(str::to_string),
        )
    };
    let mine = key(cfg);
    if mine.0.is_none() {
        return family;
    }
    for f in m_idx.files().filter(|f| f.instantiable()) {
        if let Ok((other, _)) = resolve_file(m_idx, f) {
            if key(&other) == mine {
                family.insert(f.name.clone());
            }
        }
    }
    family
}

/// The user's most recently saved machine preset for the U1 (any user machine
/// preset if none is a U1). None when the user has no machine presets at all.
fn fallback_machine(m_idx: &PresetIndex) -> Option<String> {
    let mut best: Option<(bool, std::time::SystemTime, String)> = None;
    for f in m_idx.files().filter(|f| f.user()) {
        let is_u1 = resolve_file(m_idx, f)
            .ok()
            .and_then(|(c, _)| c.get("printer_model").and_then(|v| v.as_str()).map(|m| m == "Snapmaker U1"))
            .unwrap_or(false);
        let mtime = std::fs::metadata(&f.origin).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
        let cand = (is_u1, mtime, f.name.clone());
        if best.as_ref().map(|b| (cand.0, cand.1) > (b.0, b.1)).unwrap_or(true) {
            best = Some(cand);
        }
    }
    best.map(|b| b.2)
}

/// Best preset of a kind for the machine: compatible with it, preferring the
/// user's own presets, then a name hint (e.g. "0.20"), then alphabetical.
fn pick_preset(idx: &PresetIndex, chain: &HashSet<String>, hints: &[&str]) -> Option<String> {
    let mut user: Vec<String> = Vec::new();
    let mut sys: Vec<String> = Vec::new();
    for f in idx.files() {
        // Only what a bare-name lookup lands on: the project names its presets
        // by name alone, so Orca must be able to find the same one.
        let reachable = idx.get(&f.name).map(|g| std::ptr::eq(g, f)).unwrap_or(false);
        if reachable && f.instantiable() && is_compatible(idx, f, chain) {
            if f.user() {
                user.push(f.name.clone());
            } else {
                sys.push(f.name.clone());
            }
        }
    }
    for mut pool in [user, sys] {
        pool.sort();
        if let Some(h) = pool.iter().find(|n| hints.iter().all(|x| n.contains(x))).cloned() {
            return Some(h);
        }
        if let Some(f) = pool.first().cloned() {
            return Some(f);
        }
    }
    None
}

/// Orca's plate names (`s_keys_map_BedType`), in `BedType` order from 1, so a
/// legacy numeric `default_bed_type` reads too. None for anything else.
fn bed_type_name(v: &str) -> Option<&'static str> {
    const NAMES: [&str; 6] =
        ["Cool Plate", "Engineering Plate", "High Temp Plate", "Textured PEI Plate", "Textured Cool Plate", "Supertack Plate"];
    NAMES
        .iter()
        .find(|n| **n == v.trim())
        .copied()
        .or_else(|| v.trim().parse::<usize>().ok().filter(|i| (1..=6).contains(i)).map(|i| NAMES[i - 1]))
}

/// What a handoff embeds, plus what it could NOT bind, in words for the user.
#[derive(Serialize, Debug)]
pub struct ProjectSettings {
    pub settings: serde_json::Value,
    /// Empty when the machine, a process and a filament all bound.
    pub notes: Vec<String>,
}

/// Build the project_settings config for a handoff: the user's ACTIVE machine
/// preset PLUS a compatible process and filament (preferring the user's own
/// tuned presets), all flattened. Embedding all three is what makes OrcaSlicer
/// bind real named presets on "open as project" (a machine-only config makes it
/// invent blank project-custom process/filament named after the file). The
/// palette owns `filament_colour`, so it is stripped here.
#[tauri::command]
pub fn slicer_project_settings(app: AppHandle, filament_count: usize) -> Result<ProjectSettings, String> {
    project_settings_from(Path::new(&settings_get(app.clone())?.orca_datadir), filament_count)
}

/// `slicer_project_settings` without the app handle, so tests and the
/// end-to-end harness run the exact code the handoff runs. Reads the datadir
/// only; never writes to it.
fn project_settings_from(datadir: &Path, filament_count: usize) -> Result<ProjectSettings, String> {
    if !datadir.is_dir() {
        return Err(format!("OrcaSlicer's data folder was not found at {}", datadir.display()));
    }
    let conf: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(datadir.join("OrcaSlicer.conf"))
            .map_err(|e| format!("OrcaSlicer.conf could not be read: {e}"))?,
    )
    .map_err(|e| format!("OrcaSlicer.conf could not be read: {e}"))?;
    let active = conf
        .get("presets")
        .and_then(|p| p.get("machine"))
        .and_then(|m| m.as_str())
        .ok_or("OrcaSlicer.conf names no active printer")?
        .to_string();

    let presets = load_presets(datadir);
    let mut notes = Vec::new();
    let machine = if presets.machine.contains_key(&active) {
        active
    } else {
        // Orca makes the active machine "(file.3mf)" after opening any project
        // whose config it could not bind to a real preset, and keeps it until
        // the user picks another. That name exists nowhere on disk, so bind
        // the user's newest U1 preset instead of failing the whole handoff.
        fallback_machine(&presets.machine)
            .ok_or_else(|| {
                presets.explain(&format!(
                    "your active printer \"{active}\" is not among OrcaSlicer's installed presets, and you have no printer preset of your own to use instead"
                ))
            })?
    };
    let (mut cfg, chain) = resolve_chain(&presets.machine, &machine)
        .map_err(|e| format!("your printer \"{machine}\" could not be read: {}", presets.explain(&e)))?;
    let chain = machine_family(&presets.machine, &cfg, &chain);

    // process (prefer a 0.2mm profile) — merged over machine keys, brings real
    // line widths/speeds so Orca doesn't show a blank project process.
    match pick_preset(&presets.process, &chain, &["0.20"]) {
        Some(name) => match resolve_chain(&presets.process, &name) {
            Ok((pcfg, _)) => {
                cfg.extend(pcfg);
                cfg.insert("print_settings_id".into(), serde_json::Value::String(name));
            }
            Err(e) => notes.push(format!("the process \"{name}\" could not be read ({}); Orca will open with a blank process", presets.explain(&e))),
        },
        None => notes.push(format!("no OrcaSlicer process preset is compatible with \"{machine}\"; Orca will open with a blank process")),
    }
    // filament → per-slot arrays (one entry per toolhead / palette slot).
    let n = filament_count.max(1);
    match pick_preset(&presets.filament, &chain, &["PLA"]) {
        Some(name) => match resolve_chain(&presets.filament, &name) {
            Ok((fcfg, _)) => {
                for (k, v) in fcfg {
                    let one = match &v {
                        serde_json::Value::Array(a) if !a.is_empty() => a[0].clone(),
                        _ => v.clone(),
                    };
                    cfg.insert(k, serde_json::Value::Array(vec![one; n]));
                }
                cfg.insert(
                    "filament_settings_id".into(),
                    serde_json::Value::Array(vec![serde_json::Value::String(name); n]),
                );
            }
            Err(e) => notes.push(format!("the filament \"{name}\" could not be read ({}); Orca will open with a blank filament", presets.explain(&e))),
        },
        None => notes.push(format!("no OrcaSlicer filament preset is compatible with \"{machine}\"; Orca will open with a blank filament")),
    }

    if !cfg.contains_key("printer_settings_id") {
        cfg.insert("printer_settings_id".into(), serde_json::Value::String(machine));
    }
    // The plate. A project without `curr_bed_type` opens on Orca's default,
    // the Cool Plate, whatever plate the printer has (the CLI refused to slice
    // the U1 handoff for it: "Cool Plate does not support filament 1"). When
    // the user picks the printer by hand Orca uses its `default_bed_type`, so
    // the handoff does the same.
    if !cfg.contains_key("curr_bed_type") {
        if let Some(bed) = cfg.get("default_bed_type").and_then(|v| v.as_str()).and_then(bed_type_name) {
            cfg.insert("curr_bed_type".into(), bed.into());
        }
    }
    cfg.remove("filament_colour"); // palette owns the colors
    cfg.remove("compatible_printers"); // not meaningful in a project config
    Ok(ProjectSettings { settings: serde_json::Value::Object(cfg), notes })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reported 2026-08-02 from a Windows build: "open in orca links to appimage
    /// in windows". The defaults had no per-OS branching at all, so every
    /// platform got a home-relative Linux AppImage that cannot exist off Linux.
    /// All three branches are asserted here regardless of the host, because CI
    /// only ever runs `cargo test --lib` on ubuntu.
    #[test]
    fn slicer_candidates_match_the_platform() {
        let home = PathBuf::from("/home/tester");
        let env = |k: &str| match k {
            "ProgramFiles" => Some(PathBuf::from("C:\\Program Files")),
            "ProgramFiles(x86)" => Some(PathBuf::from("C:\\Program Files (x86)")),
            "LOCALAPPDATA" => Some(PathBuf::from("C:\\Users\\tester\\AppData\\Local")),
            "APPDATA" => Some(PathBuf::from("C:\\Users\\tester\\AppData\\Roaming")),
            _ => None,
        };
        let names = |os: &str| -> Vec<String> {
            slicer_candidates_for(os, Some(&home), &env)
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect()
        };

        let win = names("windows");
        assert!(!win.is_empty(), "windows must have candidates");
        assert!(win.iter().all(|n| n.ends_with(".exe")), "windows wants .exe: {win:?}");
        assert!(!win.iter().any(|n| n.contains("AppImage")), "the reported bug: {win:?}");
        assert!(win.iter().any(|n| n.contains("Program Files")), "expected a Program Files install: {win:?}");

        let mac = names("macos");
        assert!(mac.iter().all(|n| n.contains(".app/")), "macos wants a bundle: {mac:?}");
        assert!(!mac.iter().any(|n| n.contains("AppImage")), "no AppImage on macos: {mac:?}");

        let lin = names("linux");
        assert!(lin.iter().any(|n| n.contains("AppImage")), "linux wants an AppImage: {lin:?}");
        assert!(!lin.iter().any(|n| n.ends_with(".exe")), "no .exe on linux: {lin:?}");
    }

    /// The datadir was `~/.config/OrcaSlicer` everywhere, which is only right on
    /// Linux. Orca keeps presets in %APPDATA% on Windows and under
    /// ~/Library/Application Support on macOS.
    #[test]
    fn orca_datadir_matches_the_platform() {
        let home = PathBuf::from("/home/tester");
        let env = |k: &str| (k == "APPDATA").then(|| PathBuf::from("C:\\Users\\tester\\AppData\\Roaming"));
        let dir = |os: &str| orca_datadir_for(os, Some(&home), &env, None).unwrap().to_string_lossy().into_owned();

        assert!(dir("windows").contains("AppData"), "got {}", dir("windows"));
        assert!(!dir("windows").contains(".config"), "got {}", dir("windows"));
        assert!(dir("macos").contains("Library/Application Support"), "got {}", dir("macos"));
        assert!(dir("linux").ends_with(".config/OrcaSlicer"), "got {}", dir("linux"));
    }

    /// GitHub #17 (Fedora 44, 0.1.128): "Open in Orca" found nothing with Orca
    /// installed as a flatpak. TWO independent causes, and the reported one was
    /// not the decisive one: only the SYSTEM export was listed (GNOME Software
    /// installs per-user by default), AND the id listed was the retired pre-2.3.2
    /// one, so a current install missed in BOTH scopes. Adding the per-user path
    /// alone would not have fixed the reporter.
    ///
    /// The homes here are `/home/user`, not a plausible-looking developer name:
    /// scripts/check-repo-hygiene.sh reds the build on `/home/<name>/` unless the
    /// name is allowlisted, and it is the first step of the `test` job.
    #[test]
    fn linux_finds_flatpak_orca_in_both_scopes_and_both_ids() {
        let home = PathBuf::from("/home/user");
        let none = |_: &str| -> Option<PathBuf> { None };
        let names: Vec<String> = slicer_candidates_for("linux", Some(&home), &none)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();

        assert!(
            ORCA_FLATPAK_IDS.contains(&"com.orcaslicer.OrcaSlicer"),
            "the CURRENT Flathub id must be listed, not just the retired one",
        );
        for scope in ["/home/user/.local/share/flatpak/exports/bin", "/var/lib/flatpak/exports/bin"] {
            for id in ORCA_FLATPAK_IDS {
                let want = format!("{scope}/{id}");
                assert!(names.contains(&want), "missing flatpak candidate {want}: {names:?}");
            }
        }
        // a native install still wins over any flatpak export
        let native = names.iter().position(|n| n == "/usr/bin/orca-slicer").unwrap();
        let flatpak = names.iter().position(|n| n.contains("flatpak")).unwrap();
        assert!(native < flatpak, "native install must be preferred: {names:?}");
    }

    /// The per-user flatpak install follows $XDG_DATA_HOME, so hardcoding
    /// ~/.local/share misses anyone who has moved it.
    #[test]
    fn per_user_flatpak_candidate_honours_xdg_data_home() {
        let home = PathBuf::from("/home/user");
        let env = |k: &str| (k == "XDG_DATA_HOME").then(|| PathBuf::from("/home/user/data"));
        let names: Vec<String> = slicer_candidates_for("linux", Some(&home), &env)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert!(
            names.contains(&"/home/user/data/flatpak/exports/bin/com.orcaslicer.OrcaSlicer".to_string()),
            "XDG_DATA_HOME ignored: {names:?}",
        );
        assert!(!names.iter().any(|n| n.contains(".local/share/flatpak")), "stale hardcoded path: {names:?}");

        // An empty or relative XDG_DATA_HOME must not produce a relative
        // candidate, which `is_file()` would resolve against the process cwd.
        let bad = |k: &str| (k == "XDG_DATA_HOME").then(PathBuf::new);
        let rel: Vec<String> = slicer_candidates_for("linux", Some(&home), &bad)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        assert!(rel.iter().all(|n| n.starts_with('/')), "relative candidate: {rel:?}");
    }

    /// A flatpak Orca's presets live in its sandbox home, not ~/.config. Without
    /// this, slicer_project_settings errors, printFlow swallows it into a console
    /// warning, and the handoff opens with NO printer preset bound — the user
    /// sees Orca come up on "-" instead of their U1.
    #[test]
    fn flatpak_orca_datadir_points_into_the_sandbox_home() {
        let home = PathBuf::from("/home/user");
        let none = |_: &str| -> Option<PathBuf> { None };
        let flatpak =
            PathBuf::from("/home/user/.local/share/flatpak/exports/bin/com.orcaslicer.OrcaSlicer");
        assert_eq!(
            orca_datadir_for("linux", Some(&home), &none, Some(&flatpak)),
            Some(PathBuf::from("/home/user/.var/app/com.orcaslicer.OrcaSlicer/config/OrcaSlicer")),
        );
        // the legacy id resolves to its own sandbox home, not the current one
        let legacy =
            PathBuf::from("/var/lib/flatpak/exports/bin/io.github.softfever.OrcaSlicer");
        assert_eq!(
            orca_datadir_for("linux", Some(&home), &none, Some(&legacy)),
            Some(PathBuf::from("/home/user/.var/app/io.github.softfever.OrcaSlicer/config/OrcaSlicer")),
        );
        // a native install is unchanged
        let native = PathBuf::from("/usr/bin/orca-slicer");
        assert_eq!(
            orca_datadir_for("linux", Some(&home), &none, Some(&native)),
            Some(PathBuf::from("/home/user/.config/OrcaSlicer")),
        );
    }

    /// A hand-written settings.json that sets only `slicer_path` must still
    /// parse. Without #[serde(default)] it fails with "missing field
    /// orca_datadir" — which would make the advice in slicer_open's own error
    /// message produce a broken settings file.
    #[test]
    fn partial_settings_json_parses() {
        let s: AppSettings = serde_json::from_str(r#"{"slicer_path":"/usr/bin/orca-slicer"}"#).unwrap();
        assert_eq!(s.slicer_path, "/usr/bin/orca-slicer");
        assert_eq!(s.orca_datadir, "");
    }

    /// The user's real Orca datadir, read only; None (test skips) on a machine
    /// without one, which includes CI.
    fn real_datadir() -> Option<PathBuf> {
        let dd = dirs_home()?.join(".config/OrcaSlicer");
        dd.join("OrcaSlicer.conf").is_file().then_some(dd)
    }

    // Integration check against the user's real Orca datadir, through the exact
    // function the handoff command runs. Confirms the flatten binds the U1:
    // printer_model set, the print_host present so "Upload & Print" knows where
    // to send, and a real process + filament (not blanks). On Orca 2.5 the U1's
    // system parents live only in system/Snapmaker.opc, so this is also the
    // check that the cache reader feeds the flatten.
    #[test]
    fn flatten_binds_u1_from_real_datadir() {
        let Some(dd) = real_datadir() else { return };
        let out = project_settings_from(&dd, 4).expect("the handoff settings must build");
        assert!(out.notes.is_empty(), "everything should bind: {:?}", out.notes);
        let cfg = out.settings.as_object().unwrap();
        let s = |k: &str| cfg.get(k).and_then(|v| v.as_str()).map(str::to_string);
        assert_eq!(s("printer_model").as_deref(), Some("Snapmaker U1"));
        assert_eq!(s("curr_bed_type").as_deref(), Some("Textured PEI Plate"), "the U1's own default plate");
        // PLA on that plate, from the shared library's base: OrcaFilamentLibrary
        // presets must resolve their parents in the library, not in whichever
        // vendor also has a base of the same name (Snapmaker's says 0).
        assert_eq!(cfg["textured_plate_temp"][0].as_str(), Some("55"));
        assert!(s("print_host").is_some(), "print_host must survive the flatten");
        for k in META_KEYS {
            assert!(!cfg.contains_key(*k), "meta key {k} must be stripped");
        }
        // Values only the system parent (now inside the .opc) states.
        assert!(cfg.get("printable_area").and_then(|v| v.as_array()).map(|a| a.len() >= 4).unwrap_or(false));
        assert!(cfg.get("machine_start_gcode").and_then(|v| v.as_str()).map(|g| g.len() > 50).unwrap_or(false));
        let proc = s("print_settings_id").expect("a process");
        assert!(proc.contains("Snapmaker U1"), "process should target the U1: {proc}");
        assert!(
            s("line_width").map(|w| w != "0").unwrap_or(false),
            "process must carry a real line width, got {:?}",
            cfg.get("line_width"),
        );
        let fil = cfg["filament_settings_id"].as_array().unwrap();
        assert_eq!(fil.len(), 4, "one filament per palette slot");
        assert!(cfg.get("nozzle_temperature").and_then(|v| v.as_array()).map(|a| a.len() == 4).unwrap_or(false));
        eprintln!(
            "machine={:?} process={proc:?} filament={:?} keys={}",
            s("printer_settings_id"),
            fil[0],
            cfg.len()
        );
        // The end-to-end harness (see the PR notes) slices this with Orca's CLI.
        if let Some(out_path) = std::env::var_os("SINDRI_ORCA_SETTINGS_OUT") {
            std::fs::write(out_path, serde_json::to_string_pretty(&out.settings).unwrap()).unwrap();
        }
    }

    /// The negative control on the same datadir: a printer whose parent is
    /// nowhere must fail in words that name it, not hand back a config.
    #[test]
    fn a_missing_parent_fails_in_words_on_the_real_datadir() {
        let Some(dd) = real_datadir() else { return };
        let mut p = load_presets(&dd);
        p.machine.insert(PresetFile {
            name: "Ghost - Tuned".into(),
            vendor: String::new(),
            origin: dd.join("user/default/machine/ghost.json"),
            json: serde_json::from_str(r#"{"name":"Ghost - Tuned","inherits":"Snapmaker U9 (0.4 nozzle)"}"#).unwrap(),
        });
        let e = resolve_chain(&p.machine, "Ghost - Tuned").unwrap_err();
        assert_eq!(
            e,
            "\"Snapmaker U9 (0.4 nozzle)\", which \"Ghost - Tuned\" inherits from, is not among OrcaSlicer's installed presets"
        );
    }

    /// The cache reader checked against the JSON the cache was BUILT from.
    ///
    /// Point `ORCA_PROFILE_SRC` at a directory laid out like Orca's
    /// `resources/profiles` for the release whose caches are installed (a sparse
    /// checkout of the OrcaSlicer tag: `<V>.json` + `<V>/`, no `.opc`). Every
    /// preset there must flatten to the same config from the installed `.opc`
    /// files as from its JSON. What may differ is only what Orca's own parse
    /// does before it writes a cache, never a value the reader got wrong:
    /// - a key Orca does not define is dropped (`bed_model`, `type`, ...);
    /// - a value is stored by its option's type, so "0.20" is the double 0.2,
    ///   a scalar given for a vector option becomes a one-element vector and
    ///   back, and "" for a vector is an empty one;
    /// - legacy spellings are converted (`ORCA_LEGACY` below).
    ///
    /// Skips without the variable, which includes CI. Verified 2026-12-02
    /// against v2.5.2 (Snapmaker 02.04.00.22, OrcaFilamentLibrary 02.04.00.26):
    /// 1291 presets, no other difference.
    #[test]
    fn opc_flattens_like_the_json_it_was_built_from() {
        /// Keys Orca rewrites on parse (PrintConfigDef::handle_legacy and
        /// renamed options): wall_infill_order → wall_sequence,
        /// chamber_temperatures → chamber_temperature, enable_arc_fitting and
        /// ensure_vertical_shell_thickness from 0/1 to names, thumbnails gain
        /// "/PNG", temperature_vitrification is an int, and a plain string
        /// given for the string vector filament_notes is split at its ';'.
        const ORCA_LEGACY: &[&str] = &[
            "wall_sequence", "chamber_temperature", "enable_arc_fitting", "ensure_vertical_shell_thickness",
            "thumbnails", "temperature_vitrification", "filament_notes",
        ];
        let (Some(src), Some(dd)) = (std::env::var_os("ORCA_PROFILE_SRC"), real_datadir()) else { return };
        let json_dd = std::env::temp_dir().join(format!("sindricad-opc-vs-json-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&json_dd);
        std::fs::create_dir_all(&json_dd).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(PathBuf::from(&src), json_dd.join("system")).unwrap();
        let from_json = load_presets(&json_dd);
        let from_opc = load_presets(&dd);
        let _ = std::fs::remove_dir_all(&json_dd);
        assert!(from_opc.unreadable.is_empty(), "{:?}", from_opc.unreadable);

        let items = |v: &serde_json::Value| -> Vec<String> {
            match v {
                serde_json::Value::Array(a) => a.iter().map(|x| x.as_str().unwrap_or_default().to_string()).collect(),
                serde_json::Value::String(s) if s.is_empty() => Vec::new(),
                other => vec![other.as_str().unwrap_or_default().to_string()],
            }
        };
        let same = |a: &serde_json::Value, b: &serde_json::Value| -> bool {
            let num = |s: &str| s.trim_end_matches('%').parse::<f64>().ok();
            let (x, y) = (items(a), items(b));
            x.len() == y.len() && x.iter().zip(&y).all(|(p, q)| p == q || (num(p).is_some() && num(p) == num(q)))
        };
        let mut compared = 0;
        let mut diffs: Vec<String> = Vec::new();
        for (kind, j, o) in [
            ("machine", &from_json.machine, &from_opc.machine),
            ("process", &from_json.process, &from_opc.process),
            ("filament", &from_json.filament, &from_opc.filament),
        ] {
            for f in j.files() {
                let name = &f.name;
                let a = resolve_file(j, f).map(|x| x.0);
                let b = match o.by_scope.get(&(f.vendor.clone(), f.name.clone())) {
                    Some(g) => resolve_file(o, g).map(|x| x.0),
                    None => Err("absent from the cache".to_string()),
                };
                compared += 1;
                match (a, b) {
                    (Ok(a), Ok(b)) => {
                        let keys: HashSet<&String> = a.keys().chain(b.keys()).collect();
                        for k in keys {
                            match (a.get(k), b.get(k)) {
                                (Some(x), Some(y)) if same(x, y) => {}
                                (Some(_), None) => {} // a key Orca does not define
                                _ if ORCA_LEGACY.contains(&k.as_str()) => {}
                                (x, y) => diffs.push(format!("{kind} {name:?} {k}: json={x:?} opc={y:?}")),
                            }
                        }
                    }
                    (a, b) => diffs.push(format!("{kind} {name:?}: json={:?} opc={:?}", a.err(), b.err())),
                }
            }
        }
        eprintln!("compared {compared} presets, {} differences", diffs.len());
        for d in diffs.iter().take(20) {
            eprintln!("  {d}");
        }
        assert!(compared > 1000, "only {compared} presets compared");
        assert!(diffs.is_empty());
    }

    /// A datadir with one system machine, a DETACHED user copy of it
    /// (`"inherits": ""`, as Orca writes for a preset made from scratch), and a
    /// system process compatible with the system machine by name only.
    fn detached_fixture(tag: &str) -> PathBuf {
        let dd = std::env::temp_dir().join(format!("sindricad-slicer-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dd);
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w(
            "system/Snapmaker/machine/u1.json",
            r#"{"name":"Snapmaker U1 (0.4 nozzle)","printer_model":"Snapmaker U1","printer_variant":"0.4","nozzle_diameter":["0.4"]}"#,
        );
        w(
            "user/default/machine/tuned.json",
            r#"{"name":"Snapmaker U1 (0.4 nozzle) - Tuned","inherits":"","printer_model":"Snapmaker U1","printer_variant":"0.4","print_host":"192.0.2.1"}"#,
        );
        w(
            "system/Snapmaker/machine/other.json",
            r#"{"name":"Snapmaker U1 (0.6 nozzle)","printer_model":"Snapmaker U1","printer_variant":"0.6"}"#,
        );
        w(
            "system/Snapmaker/process/q.json",
            r#"{"name":"0.20 Quality @Snapmaker U1 (0.4 nozzle)","compatible_printers":["Snapmaker U1 (0.4 nozzle)"],"line_width":"0.42"}"#,
        );
        w(
            "system/Snapmaker/process/wrong.json",
            r#"{"name":"0.20 Quality @Snapmaker U1 (0.6 nozzle)","compatible_printers":["Snapmaker U1 (0.6 nozzle)"],"line_width":"0.62"}"#,
        );
        dd
    }

    /// `"inherits": ""` used to be looked up as a parent named "" and fail the
    /// whole flatten, so the handoff fell back to the stub config.
    #[test]
    fn a_detached_preset_flattens_as_a_root() {
        let dd = detached_fixture("root");
        let p = load_presets(&dd);
        let m_idx = &p.machine;
        let (cfg, chain) = resolve_chain(m_idx, "Snapmaker U1 (0.4 nozzle) - Tuned").expect("flatten");
        assert_eq!(cfg.get("print_host").and_then(|v| v.as_str()), Some("192.0.2.1"));
        assert!(!cfg.contains_key("inherits"));
        assert_eq!(chain.len(), 1);
    }

    /// A detached preset shares no NAME with the vendor presets that processes
    /// declare compatibility with, so by chain alone nothing matched and Orca
    /// showed a blank process. The family matches by printer_model + variant,
    /// and must not pull in the 0.6 nozzle's process.
    #[test]
    fn a_detached_preset_still_gets_its_familys_process() {
        let dd = detached_fixture("family");
        let p = load_presets(&dd);
        let m_idx = &p.machine;
        let (cfg, chain) = resolve_chain(m_idx, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap();
        let p_idx = &p.process;
        assert_eq!(pick_preset(p_idx, &chain, &["0.20"]), None, "by chain alone nothing is compatible");
        let family = machine_family(m_idx, &cfg, &chain);
        assert_eq!(
            pick_preset(p_idx, &family, &["0.20"]).as_deref(),
            Some("0.20 Quality @Snapmaker U1 (0.4 nozzle)"),
        );
    }

    /// The active machine Orca reports after opening an unbound project is
    /// "(file.3mf)", which exists nowhere; the fallback must pick the user's
    /// U1 preset, not a system one and not a non-U1 user preset.
    #[test]
    fn a_project_embedded_active_machine_falls_back_to_the_users_u1() {
        let dd = detached_fixture("fallback");
        std::fs::write(
            dd.join("user/default/machine/qidi.json"),
            r#"{"name":"Qidi X-Plus 4 - Mine","inherits":"","printer_model":"Qidi X-Plus 4","printer_variant":"0.4"}"#,
        )
        .unwrap();
        let p = load_presets(&dd);
        let m_idx = &p.machine;
        assert!(!m_idx.contains_key("(Untitled.3mf)"));
        assert_eq!(fallback_machine(m_idx).as_deref(), Some("Snapmaker U1 (0.4 nozzle) - Tuned"));
    }

    /// An Orca 2.5 datadir in miniature: the system presets exist only as
    /// `.opc` caches (Snapmaker + the shared filament library), the user's
    /// tuned printer is a JSON in user/default that inherits from the cache.
    /// Both vendors have a base called `fdm_filament_pla` with different plate
    /// temperatures, which is what scoping has to get right.
    fn opc_fixture(tag: &str) -> PathBuf {
        use crate::orca_opc::tests::{build, Entry, Opt};
        use crate::orca_opc::{CO_FLOAT, CO_INT, CO_STRING, CO_VECTOR};
        let dd = std::env::temp_dir().join(format!("sindricad-slicer-opc-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dd);
        std::fs::create_dir_all(dd.join("system")).unwrap();
        std::fs::create_dir_all(dd.join("user/default/machine")).unwrap();
        let s = |v: &'static str| move |w: &mut crate::orca_opc::tests::Writer| {
            w.s(v);
        };
        let vs = |v: &'static str| move |w: &mut crate::orca_opc::tests::Writer| {
            w.vs(&[v]);
        };
        let ints = |v: i32| move |w: &mut crate::orca_opc::tests::Writer| {
            w.u64(1).i32(v);
        };
        let (model, variant, bed, host) = (s("Snapmaker U1"), s("0.4"), s("Textured PEI Plate"), s("192.0.2.9"));
        let (gcode, compat, lw) = (s("G28 ; home"), vs("Snapmaker U1 (0.4 nozzle)"), |w: &mut crate::orca_opc::tests::Writer| {
            w.f64(0.42);
        });
        let (t0, t55, t35) = (ints(0), ints(55), ints(35));
        let fdm_u1: Vec<Opt> = vec![
            ("printer_model", CO_STRING, &model),
            ("default_bed_type", CO_STRING, &bed),
            ("machine_start_gcode", CO_STRING, &gcode),
            ("print_host", CO_STRING, &host),
        ];
        let u1: Vec<Opt> = vec![("printer_variant", CO_STRING, &variant)];
        let quality: Vec<Opt> = vec![("compatible_printers", CO_STRING | CO_VECTOR, &compat), ("line_width", CO_FLOAT, &lw)];
        let sm_pla_base: Vec<Opt> = vec![("textured_plate_temp", CO_INT | CO_VECTOR, &t0)];
        let sm_pla: Vec<Opt> = vec![("compatible_printers", CO_STRING | CO_VECTOR, &compat)];
        let snapmaker = build(
            "Snapmaker",
            &[],
            &[Entry { name: "0.20 Quality @Snapmaker U1 (0.4 nozzle)", inherits: "", includes: &[], instantiation: "true", opts: quality }],
            &[
                Entry { name: "fdm_filament_pla", inherits: "", includes: &[], instantiation: "false", opts: sm_pla_base },
                Entry { name: "Generic PLA @U1 0.4 nozzle", inherits: "Generic PLA @System", includes: &[], instantiation: "true", opts: sm_pla },
                Entry { name: "Snapmaker PLA (own base)", inherits: "fdm_filament_pla", includes: &[], instantiation: "true", opts: vec![] },
            ],
            &[
                Entry { name: "fdm_U1", inherits: "", includes: &[], instantiation: "false", opts: fdm_u1 },
                Entry { name: "Snapmaker U1 (0.4 nozzle)", inherits: "fdm_U1", includes: &[], instantiation: "true", opts: u1 },
            ],
        );
        let lib_base: Vec<Opt> = vec![("textured_plate_temp", CO_INT | CO_VECTOR, &t55), ("cool_plate_temp", CO_INT | CO_VECTOR, &t35)];
        let library = build(
            "OrcaFilamentLibrary",
            &[],
            &[],
            &[
                Entry { name: "fdm_filament_pla", inherits: "", includes: &[], instantiation: "false", opts: lib_base },
                Entry { name: "Generic PLA @System", inherits: "fdm_filament_pla", includes: &[], instantiation: "true", opts: vec![] },
            ],
            &[],
        );
        std::fs::write(dd.join("system/Snapmaker.opc"), snapmaker).unwrap();
        std::fs::write(dd.join("system/OrcaFilamentLibrary.opc"), library).unwrap();
        std::fs::write(
            dd.join("user/default/machine/tuned.json"),
            r#"{"name":"Snapmaker U1 (0.4 nozzle) - Tuned","inherits":"Snapmaker U1 (0.4 nozzle)","print_host":"192.0.2.1"}"#,
        )
        .unwrap();
        std::fs::write(dd.join("OrcaSlicer.conf"), r#"{"presets":{"machine":"Snapmaker U1 (0.4 nozzle) - Tuned"}}"#).unwrap();
        dd
    }

    /// Orca 2.5: the user's printer inherits from a preset that exists only in
    /// a `.opc` cache. Before, this failed with "preset not found" and the
    /// project opened unbound.
    #[test]
    fn a_user_preset_flattens_through_the_vendor_cache() {
        let dd = opc_fixture("bind");
        let out = project_settings_from(&dd, 2).expect("binds through the cache");
        assert!(out.notes.is_empty(), "{:?}", out.notes);
        let c = out.settings.as_object().unwrap();
        assert_eq!(c["printer_model"], "Snapmaker U1");
        assert_eq!(c["printer_variant"], "0.4");
        assert_eq!(c["print_host"], "192.0.2.1", "the user's override wins over the system value");
        assert_eq!(c["machine_start_gcode"], "G28 ; home");
        assert_eq!(c["print_settings_id"], "0.20 Quality @Snapmaker U1 (0.4 nozzle)");
        assert_eq!(c["line_width"], "0.42");
        assert_eq!(c["filament_settings_id"], serde_json::json!(["Generic PLA @U1 0.4 nozzle", "Generic PLA @U1 0.4 nozzle"]));
        // The library filament's parent is the LIBRARY's fdm_filament_pla, not
        // Snapmaker's same-named base with 0 (= plate unsupported).
        assert_eq!(c["textured_plate_temp"], serde_json::json!(["55", "55"]));
        assert_eq!(c["curr_bed_type"], "Textured PEI Plate");
        // ...and a Snapmaker filament naming the same base gets Snapmaker's.
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.filament, "Snapmaker PLA (own base)").unwrap().0["textured_plate_temp"], serde_json::json!(["0"]));
        for k in META_KEYS {
            assert!(!c.contains_key(*k), "{k}");
        }
    }

    /// A cache that cannot be read is named in the error, with the reason, so
    /// the toast says what is wrong instead of just "not found".
    #[test]
    fn an_unreadable_cache_is_named_when_the_parent_goes_missing() {
        let dd = opc_fixture("damaged");
        let p = dd.join("system/Snapmaker.opc");
        let mut b = std::fs::read(&p).unwrap();
        let n = b.len();
        b[n - 1] ^= 0xFF;
        std::fs::write(&p, b).unwrap();
        let e = project_settings_from(&dd, 1).map(|_| ()).unwrap_err();
        assert!(e.contains("\"Snapmaker U1 (0.4 nozzle)\", which \"Snapmaker U1 (0.4 nozzle) - Tuned\" inherits from"), "{e}");
        assert!(e.contains("system/Snapmaker.opc: checksum mismatch"), "{e}");
    }

    /// After a profile update Orca 2.5 has `<V>.json` + `<V>/` beside an older
    /// cache and loads the JSON; a cache at least as new wins.
    #[test]
    fn a_stale_cache_yields_to_newer_vendor_json() {
        let dd = opc_fixture("stale");
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w("system/Snapmaker/machine/u1.json", r#"{"name":"Snapmaker U1 (0.4 nozzle)","printer_model":"Snapmaker U1","printer_variant":"0.4","machine_start_gcode":"FROM JSON"}"#);
        // the fixture's cache says 2.5.0.1
        w("system/Snapmaker.json", r#"{"name":"Snapmaker","version":"02.05.00.02"}"#);
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.machine, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap().0["machine_start_gcode"], "FROM JSON");
        w("system/Snapmaker.json", r#"{"name":"Snapmaker","version":"02.05.00.01"}"#);
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.machine, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap().0["machine_start_gcode"], "G28 ; home");
    }

    /// The printer binds but nothing is compatible for a process or filament:
    /// still a project, and the user is told what Orca will open blank.
    #[test]
    fn an_unmatched_process_and_filament_are_notes_not_silence() {
        let dd = opc_fixture("notes");
        std::fs::write(
            dd.join("user/default/machine/tuned.json"),
            r#"{"name":"Snapmaker U1 (0.4 nozzle) - Tuned","inherits":"","printer_model":"Other","printer_variant":"9"}"#,
        )
        .unwrap();
        let out = project_settings_from(&dd, 1).unwrap();
        assert_eq!(out.notes.len(), 2, "{:?}", out.notes);
        assert!(out.notes[0].contains("no OrcaSlicer process preset is compatible") && out.notes[0].contains("blank process"));
        assert!(out.notes[1].contains("blank filament"));
    }

    #[test]
    fn bed_types_read_by_name_or_legacy_number() {
        assert_eq!(bed_type_name("Textured PEI Plate"), Some("Textured PEI Plate"));
        assert_eq!(bed_type_name("4"), Some("Textured PEI Plate"));
        assert_eq!(bed_type_name("1"), Some("Cool Plate"));
        assert_eq!(bed_type_name("0"), None);
        assert_eq!(bed_type_name("Glass"), None);
    }

    fn dirs_home() -> Option<PathBuf> {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}
