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
    /// Orca's name for it. A bundle preset carries its bundle prefix
    /// (`_local/<id>/…`), as Orca names it.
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
    /// Names a vendor gave this preset before renaming it (`renamed_from`,
    /// a list in a cache, a string or list in JSON).
    fn renamed_from(&self) -> Vec<String> {
        match self.json.get("renamed_from") {
            Some(serde_json::Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
            Some(serde_json::Value::String(s)) if !s.is_empty() => vec![s.clone()],
            _ => Vec::new(),
        }
    }
    fn string_list(&self, key: &str) -> Vec<String> {
        match self.json.get(key) {
            Some(serde_json::Value::Array(a)) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
            Some(serde_json::Value::String(s)) if !s.is_empty() => vec![s.clone()],
            _ => Vec::new(),
        }
    }
}

/// The vendor every other vendor's filaments may inherit from. Nothing else
/// crosses a vendor boundary (Orca's docs/HLSD/preset-cache.md, "How a vendor
/// is loaded").
const SHARED_LIBRARY: &str = "OrcaFilamentLibrary";

/// How one preset names another.
#[derive(Clone, Copy)]
enum Link {
    Inherits,
    Includes,
}

impl Link {
    fn verb(self) -> &'static str {
        match self {
            Link::Inherits => "inherits from",
            Link::Includes => "includes",
        }
    }
}

/// Every preset of one kind, scoped the way Orca resolves names.
///
/// Base presets reuse names across vendors (every vendor has its own
/// `fdm_filament_pla`), so a flat name → preset map let whichever vendor was
/// indexed last answer for all of them: an OrcaFilamentLibrary filament then
/// inherited Snapmaker's base and came out with the wrong temperatures. A
/// system preset's parents are looked up in its own vendor, then the shared
/// library; a user preset's in the user's presets, then any vendor, then
/// through the vendors' renames.
#[derive(Default)]
struct PresetIndex {
    by_scope: HashMap<(String, String), PresetFile>,
    /// name → the scope a lookup from a user preset (or by bare name) lands on.
    by_name: HashMap<String, String>,
    /// A system preset's old name → its current name (Orca's
    /// `m_map_system_profile_renamed`, built from `renamed_from`).
    renamed: HashMap<String, String>,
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
        if !f.user() {
            for old in f.renamed_from() {
                self.renamed.entry(old).or_insert_with(|| f.name.clone());
            }
        }
        self.by_scope.insert((f.vendor.clone(), f.name.clone()), f);
    }
    /// By bare name, as the active printer or a user preset names it. A name a
    /// vendor has since renamed resolves to the preset's current name, as
    /// Orca's `find_preset` does (following A → B → C).
    fn get(&self, name: &str) -> Option<&PresetFile> {
        let mut n = name.to_string();
        for _ in 0..8 {
            if let Some(f) = self.by_name.get(&n).and_then(|v| self.by_scope.get(&(v.clone(), n.clone()))) {
                return Some(f);
            }
            n = self.renamed.get(&n)?.clone();
        }
        None
    }
    /// A parent or include named from inside `from`.
    fn find_from(&self, from: &PresetFile, name: &str, link: Link) -> Option<&PresetFile> {
        if from.user() {
            // Orca resolves a user preset's parent with `find_preset2`: by name
            // (and renames), then a "Generic <material> @…" parent that is gone
            // falls back to the library's "Generic <material> @System".
            return self.get(name).or_else(|| match link {
                Link::Inherits => generic_library_name(name).and_then(|alt| self.get(&alt)),
                Link::Includes => None,
            });
        }
        let local = self.by_scope.get(&(from.vendor.clone(), name.to_string()));
        match link {
            // An include is always vendor-local.
            Link::Includes => local,
            Link::Inherits => local.or_else(|| self.by_scope.get(&(SHARED_LIBRARY.to_string(), name.to_string()))),
        }
    }
    #[cfg(test)]
    fn contains_key(&self, name: &str) -> bool {
        self.get(name).is_some()
    }
    fn files(&self) -> impl Iterator<Item = &PresetFile> {
        self.by_scope.values()
    }
}

/// Orca's `find_preset2` fallback for a missing "Generic …" parent: the regex
/// `^(?:.*?\b(?:\w+_)?)(Generic)\b\s+([^@]+?)\s*(?:@.*)?$` → "Generic $2 @System".
/// "Generic PLA @Foo 0.4" → "Generic PLA @System"; None when the name has no
/// "Generic <material>" in it.
fn generic_library_name(name: &str) -> Option<String> {
    let word = |c: char| c.is_alphanumeric() || c == '_';
    let mut from = 0;
    while let Some(off) = name[from..].find("Generic") {
        let at = from + off;
        let after = &name[at + "Generic".len()..];
        // "Generic" must start a word, or follow an underscore-ended prefix
        // (`\w+_`), and be followed by whitespace then the material.
        let before_ok = at == 0 || name[..at].ends_with('_') || !name[..at].chars().next_back().map(word).unwrap_or(false);
        if before_ok && after.starts_with(char::is_whitespace) {
            let material = after.split('@').next().unwrap_or("").trim();
            if !material.is_empty() {
                return Some(format!("Generic {material} @System"));
            }
        }
        from = at + "Generic".len();
    }
    None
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
/// cache-vs-profile rule. None when any part is not a number: Orca never
/// serves a cache it cannot judge.
fn version_key(v: &str) -> Option<Vec<u64>> {
    let parts: Option<Vec<u64>> = v.split('.').map(|p| p.trim().parse().ok()).collect();
    parts.filter(|p| !p.is_empty())
}

fn read_json_object(path: &Path) -> Option<serde_json::Map<String, serde_json::Value>> {
    let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    match v {
        serde_json::Value::Object(o) => Some(o),
        _ => None,
    }
}

const KINDS: [&str; 3] = ["machine", "process", "filament"];

impl Presets {
    fn kind_mut(&mut self, kind: &str) -> &mut PresetIndex {
        match kind {
            "machine" => &mut self.machine,
            "process" => &mut self.process,
            _ => &mut self.filament,
        }
    }
}

/// Every preset of every kind in a datadir: the system vendors, then the
/// user's own presets.
///
/// A system vendor comes in one of two forms, and this follows Orca's own rule
/// for choosing (PresetBundle `load_vendors`, docs/HLSD/preset-cache.md):
/// - `system/<V>.opc`, the binary cache that is the WHOLE installation on a
///   packaged Orca 2.5 (no JSON at all);
/// - `system/<V>/<kind>/*.json` (with `system/<V>.json`), as Orca up to 2.4
///   installed, and as 2.5 still does after a profile update.
///
/// The cache is used when it reads and either there is no `<V>.json`, or both
/// versions read and the cache's is at least as new; otherwise the JSON tree.
///
/// User presets come from where Orca loads them (PresetBundle
/// `load_user_presets`): `user/<preset_folder>/` (`app.preset_folder` in
/// OrcaSlicer.conf, the signed-in user's id; `default` when empty), each kind
/// with its detached roots in `<kind>/base/` first, then the bundles in
/// `_local/` and `_subscribed/`, named `_local/<bundle id>/<name>` as Orca
/// names them.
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
        let profile_json = sysroot.join(format!("{v}.json"));
        let profile_version = profile_json.is_file().then(|| {
            read_json_object(&profile_json)
                .and_then(|o| o.get("version").and_then(|x| x.as_str()).map(str::to_string))
                .and_then(|s| version_key(&s))
        });
        let has_tree = sysroot.join(v).is_dir();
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
                    let current = match &profile_version {
                        None => true,           // no <V>.json: the cache is the installation
                        Some(None) => false,    // a profile whose version cannot be judged
                        Some(Some(pv)) => version_key(&c.version).map(|cv| cv >= *pv).unwrap_or(false),
                    };
                    if current {
                        for (kind, list) in [("machine", c.machine), ("process", c.process), ("filament", c.filament)] {
                            for e in list {
                                let mut json = e.config;
                                json.insert("name".into(), e.name.clone().into());
                                json.insert("inherits".into(), e.inherits.into());
                                json.insert("instantiation".into(), e.instantiation.into());
                                if !e.includes.is_empty() {
                                    json.insert("include".into(), e.includes.into());
                                }
                                if !e.renamed_from.is_empty() {
                                    json.insert("renamed_from".into(), e.renamed_from.into());
                                }
                                p.kind_mut(kind).insert(PresetFile { name: e.name, vendor: v.clone(), origin: opc_path.clone(), json });
                            }
                        }
                        served = true;
                    } else if !has_tree {
                        p.unreadable.push(format!(
                            "system/{v}.opc: it is older than system/{v}.json (or one of their versions does not read) and there is no system/{v} folder"
                        ));
                    }
                }
                Err(err) => {
                    // Only a problem if no JSON tree serves this vendor instead.
                    if !has_tree {
                        p.unreadable.push(format!("system/{v}.opc: {err}"));
                    }
                }
            }
        }
        if !served {
            for kind in KINDS {
                let kd = sysroot.join(v).join(kind);
                let mut dirs = vec![kd.clone()];
                if let Ok(subs) = std::fs::read_dir(&kd) {
                    // one level of vendor subdirs (e.g. Polymaker)
                    dirs.extend(subs.flatten().map(|s| s.path()).filter(|s| s.is_dir()));
                }
                index_json_dirs(&dirs, v, "", p.kind_mut(kind));
            }
        }
    }

    let folder = read_json_object(&datadir.join("OrcaSlicer.conf"))
        .and_then(|c| c.get("app").and_then(|a| a.get("preset_folder")).and_then(|f| f.as_str()).map(str::to_string))
        .filter(|f| !f.is_empty() && !f.contains(['/', '\\']) && f != "..")
        .unwrap_or_else(|| "default".into());
    let user_root = datadir.join("user").join(folder);
    let mut roots: Vec<(PathBuf, String)> = vec![(user_root.clone(), String::new())];
    for sub in ["_local", "_subscribed"] {
        let Ok(entries) = std::fs::read_dir(user_root.join(sub)) else { continue };
        let mut bundles: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
        bundles.sort();
        for b in bundles {
            let id = read_json_object(&b.join("bundle_metadata.json"))
                .and_then(|m| m.get("id").and_then(|i| i.as_str()).map(str::to_string));
            if let Some(id) = id.filter(|i| !i.is_empty()) {
                roots.push((b, format!("{sub}/{id}/")));
            }
        }
    }
    for (root, prefix) in roots {
        for kind in KINDS {
            // detached roots first, as Orca loads them
            index_json_dirs(&[root.join(kind).join("base"), root.join(kind)], "", &prefix, p.kind_mut(kind));
        }
    }
    p
}

fn index_json_dirs(dirs: &[PathBuf], vendor: &str, prefix: &str, idx: &mut PresetIndex) {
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
            let Some(name) = json.get("name").and_then(|n| n.as_str()).map(|n| format!("{prefix}{n}")) else { continue };
            idx.insert(PresetFile { name, vendor: vendor.to_string(), origin: path, json });
        }
    }
}

/// One preset flattened: the merged config, the names on its inherits chain,
/// and what was skipped on the way (a missing include), in words.
#[derive(Debug)]
struct Flat {
    cfg: serde_json::Map<String, serde_json::Value>,
    chain: HashSet<String>,
    notes: Vec<String>,
}

/// Flatten one preset (by name) the way Orca installs it: its parent (by
/// `inherits`, recursively), then each preset it `include`s in order, then its
/// own keys on top.
fn resolve_chain(idx: &PresetIndex, name: &str) -> Result<Flat, String> {
    resolve_file(idx, idx.get(name).ok_or_else(|| format!("\"{name}\" is not among OrcaSlicer's installed presets"))?)
}

fn resolve_file(idx: &PresetIndex, f: &PresetFile) -> Result<Flat, String> {
    let mut chain = HashSet::new();
    let mut notes = Vec::new();
    let mut cfg = resolve_into(idx, f, &mut chain, &mut notes, 0)?;
    for k in META_KEYS {
        cfg.remove(*k);
    }
    Ok(Flat { cfg, chain, notes })
}

fn resolve_into(
    idx: &PresetIndex,
    f: &PresetFile,
    chain: &mut HashSet<String>,
    notes: &mut Vec<String>,
    depth: usize,
) -> Result<serde_json::Map<String, serde_json::Value>, String> {
    let name = &f.name;
    // Real chains are 3-5 deep; a cycle or a hostile file must not recurse forever.
    if depth > 32 || !chain.insert(name.clone()) {
        return Err(format!("\"{name}\" inherits from itself"));
    }
    let own = &f.json;
    let missing = |n: &str, link: Link| format!("\"{n}\", which \"{name}\" {}, is not among OrcaSlicer's installed presets", link.verb());
    // A preset detached in Orca's UI ("Tuned" made from scratch) carries
    // `"inherits": ""`. That is a root, not a parent named "" — treating it
    // as one failed the whole flatten with "preset not found: " and the
    // handoff silently fell back to the stub config (2026-09-08).
    let mut out = match own.get("inherits").and_then(|i| i.as_str()).filter(|i| !i.is_empty()) {
        Some(parent) => {
            let pf = idx.find_from(f, parent, Link::Inherits).ok_or_else(|| missing(parent, Link::Inherits))?;
            resolve_into(idx, pf, chain, notes, depth + 1)?
        }
        None => serde_json::Map::new(),
    };
    for inc in f.string_list("include") {
        // Orca (PresetBundle resolve_vendor_preset) skips an include it cannot
        // find and installs the preset anyway; so do we, but say so.
        let Some(incf) = idx.find_from(f, &inc, Link::Includes) else {
            notes.push(format!("{}, so its settings are missing", missing(&inc, Link::Includes)));
            continue;
        };
        // What Orca layers is the included base as INSTALLED (its diff against
        // the defaults, taken after its own parent and includes were applied),
        // so the include is resolved, not just its own keys. It is a template,
        // not an ancestor: it does not join the chain compatibility is matched
        // against.
        let mut scratch = chain.clone();
        let cfg = resolve_into(idx, incf, &mut scratch, notes, depth + 1)?;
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
fn is_compatible(cfg: &serde_json::Map<String, serde_json::Value>, chain: &HashSet<String>) -> bool {
    cfg.get("compatible_printers")
        .and_then(|c| c.as_array())
        .map(|cp| cp.iter().filter_map(|x| x.as_str()).any(|s| chain.contains(s)))
        .unwrap_or(false)
}

/// Every machine preset name that is the same printer as `cfg` (same
/// `printer_model` and `printer_variant`), plus the chain itself, plus the
/// names those presets had before a vendor renamed them (a process may still
/// list a printer by its old name).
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
    if mine.0.is_some() {
        for f in m_idx.files().filter(|f| f.instantiable()) {
            if let Ok(other) = resolve_file(m_idx, f) {
                if key(&other.cfg) == mine {
                    family.insert(f.name.clone());
                }
            }
        }
    }
    let old: Vec<String> = m_idx.renamed.iter().filter(|(_, new)| family.contains(*new)).map(|(o, _)| o.clone()).collect();
    family.extend(old);
    family
}

/// The user's most recently saved machine preset for the U1 (any user machine
/// preset if none is a U1), among those that actually flatten. None when there
/// is no such preset.
fn fallback_machine(m_idx: &PresetIndex) -> Option<String> {
    let mut best: Option<(bool, std::time::SystemTime, String)> = None;
    for f in m_idx.files().filter(|f| f.user()) {
        let Ok(flat) = resolve_file(m_idx, f) else { continue };
        let is_u1 = flat.cfg.get("printer_model").and_then(|v| v.as_str()) == Some("Snapmaker U1");
        let mtime = std::fs::metadata(&f.origin).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
        let cand = (is_u1, mtime, f.name.clone());
        if best.as_ref().map(|b| (cand.0, cand.1) > (b.0, b.1)).unwrap_or(true) {
            best = Some(cand);
        }
    }
    best.map(|b| b.2)
}

/// Words of a printer model that identify it in a preset name: "Snapmaker U1"
/// → ["U1"] (the vendor alone says nothing).
fn model_tokens(model: &str) -> Vec<String> {
    let words: Vec<&str> = model.split_whitespace().collect();
    words.iter().skip(if words.len() > 1 { 1 } else { 0 }).map(|w| w.to_string()).collect()
}

/// True when `token` appears in `s` as a whole word ("@U1" yes, "U10" no).
fn has_word(s: &str, token: &str) -> bool {
    let alnum = |c: Option<char>| c.map(|c| c.is_alphanumeric()).unwrap_or(false);
    s.match_indices(token).any(|(i, _)| !alnum(s[..i].chars().next_back()) && !alnum(s[i + token.len()..].chars().next()))
}

/// Best preset of a kind for the machine: compatible with it, preferring the
/// user's own presets, then a name hint (e.g. "0.20"), then alphabetical.
///
/// A user preset that cannot be flattened is left out, as Orca leaves it out;
/// when it looks meant for this printer (its own `compatible_printers` name
/// it, or its name or parent carries the model, e.g. "@U1") the user is told
/// which one and why, since it is likely the one they expected.
fn pick_preset(
    idx: &PresetIndex,
    family: &HashSet<String>,
    tokens: &[String],
    hints: &[&str],
    kind: &str,
    presets: &Presets,
    notes: &mut Vec<String>,
) -> Option<String> {
    let mut user: Vec<String> = Vec::new();
    let mut sys: Vec<String> = Vec::new();
    for f in idx.files() {
        // Only what a name lookup lands on: the project names its presets by
        // name alone, so Orca must be able to find the same one.
        let reachable = idx.get(&f.name).map(|g| std::ptr::eq(g, f)).unwrap_or(false);
        if !reachable || !f.instantiable() {
            continue;
        }
        match resolve_file(idx, f) {
            Ok(flat) if is_compatible(&flat.cfg, family) => {
                if f.user() {
                    user.push(f.name.clone());
                } else {
                    sys.push(f.name.clone());
                }
            }
            Ok(_) => {}
            Err(e) if f.user() => {
                let own_cp = f.string_list("compatible_printers");
                let meant_here = if own_cp.is_empty() {
                    let parent = f.json.get("inherits").and_then(|v| v.as_str()).unwrap_or("");
                    tokens.iter().any(|t| has_word(&f.name, t) || has_word(parent, t))
                } else {
                    own_cp.iter().any(|c| family.contains(c))
                };
                if meant_here {
                    notes.push(format!("your own {kind} \"{}\" was left out: {}", f.name, presets.explain(&e)));
                }
            }
            Err(_) => {}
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
/// numeric value (OrcaSlicer.conf, a legacy `default_bed_type`) reads too.
/// None for anything else.
fn bed_type_name(v: &str) -> Option<&'static str> {
    const NAMES: [&str; 6] =
        ["Cool Plate", "Engineering Plate", "High Temp Plate", "Textured PEI Plate", "Textured Cool Plate", "Supertack Plate"];
    NAMES
        .iter()
        .find(|n| **n == v.trim())
        .copied()
        .or_else(|| v.trim().parse::<usize>().ok().filter(|i| (1..=6).contains(i)).map(|i| NAMES[i - 1]))
}

/// What Orca remembers for one printer in OrcaSlicer.conf (`orca_presets`):
/// the process, the filament of each slot, and the plate the user last had on
/// it. Switching to that printer in Orca restores exactly these
/// (PresetBundle::load_selections), so they are what the handoff should open on.
struct Remembered {
    process: Option<String>,
    filaments: Vec<String>,
    bed: Option<&'static str>,
}

fn remembered(conf: &serde_json::Value, machine: &str) -> Option<Remembered> {
    let entry = conf
        .get("orca_presets")?
        .as_array()?
        .iter()
        .find(|e| e.get("machine").and_then(|m| m.as_str()) == Some(machine))?;
    let s = |k: &str| entry.get(k).and_then(|v| v.as_str()).map(str::trim).filter(|v| !v.is_empty()).map(str::to_string);
    let mut filaments: Vec<String> = s("filament").into_iter().collect();
    for i in 1..1000 {
        match s(&format!("filament_{i:02}")) {
            Some(f) if !filaments.is_empty() => filaments.push(f),
            _ => break,
        }
    }
    Some(Remembered {
        // Orca's placeholders for "nothing chosen yet".
        process: s("process").filter(|p| p != "Default Setting"),
        filaments: if filaments.iter().any(|f| f == "Default Filament") { Vec::new() } else { filaments },
        bed: s("curr_bed_type").as_deref().and_then(bed_type_name),
    })
}

/// What a handoff embeds, plus what it could NOT bind, in words for the user.
#[derive(Serialize, Debug)]
pub struct ProjectSettings {
    pub settings: serde_json::Value,
    /// Empty when everything bound as the user has it in Orca.
    pub notes: Vec<String>,
}

/// Build the project_settings config for a handoff: the user's ACTIVE machine
/// preset PLUS a process and a filament per slot, all flattened. Embedding all
/// three is what makes OrcaSlicer bind real named presets on "open as project"
/// (a machine-only config makes it invent blank project-custom process/filament
/// named after the file). The palette owns `filament_colour`, so it is stripped
/// here.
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
    let tried = presets
        .machine
        .get(&active)
        .ok_or_else(|| {
            if active.starts_with('(') && active.ends_with(".3mf)") {
                // Orca makes the active machine "(file.3mf)" after opening any
                // project whose config it could not bind to a real preset, and
                // keeps it until the user picks another. It exists nowhere on disk.
                "it is a temporary printer Orca made for a project file it opened".to_string()
            } else {
                presets.explain(&format!("\"{active}\" is not among OrcaSlicer's installed presets"))
            }
        })
        .and_then(|f| resolve_file(&presets.machine, f).map(|flat| (f.name.clone(), flat)).map_err(|e| presets.explain(&e)));
    let (machine, flat) = match tried {
        Ok(found) => found,
        Err(why) => {
            // Bind the user's newest U1 preset rather than fail the whole
            // handoff, and say so: the printer is not the one they had active.
            let Some(other) = fallback_machine(&presets.machine) else {
                return Err(format!("your active printer \"{active}\" could not be used: {why}"));
            };
            let flat = resolve_chain(&presets.machine, &other).map_err(|e| presets.explain(&e))?;
            notes.push(format!("your active printer \"{active}\" could not be used ({why}), so I used \"{other}\" instead"));
            (other, flat)
        }
    };
    let Flat { mut cfg, chain, notes: machine_notes } = flat;
    notes.extend(machine_notes);
    let family = machine_family(&presets.machine, &cfg, &chain);
    let tokens = cfg.get("printer_model").and_then(|v| v.as_str()).map(model_tokens).unwrap_or_default();
    let memory = remembered(&conf, &machine);

    // The process: what the user last had on this printer, else the best
    // compatible one (prefer a 0.2mm profile). Merged over the machine keys,
    // it brings real line widths/speeds so Orca doesn't show a blank process.
    let mut process = None;
    if let Some(name) = memory.as_ref().and_then(|m| m.process.clone()) {
        match resolve_chain(&presets.process, &name) {
            Ok(f) => process = Some((name, f)),
            Err(e) => notes.push(format!("the process you last used on \"{machine}\" could not be read ({}), so I picked one", presets.explain(&e))),
        }
    }
    if process.is_none() {
        match pick_preset(&presets.process, &family, &tokens, &["0.20"], "process", &presets, &mut notes) {
            Some(name) => match resolve_chain(&presets.process, &name) {
                Ok(f) => process = Some((name, f)),
                Err(e) => notes.push(format!("the process \"{name}\" could not be read ({}); Orca will open with a blank process", presets.explain(&e))),
            },
            None => notes.push(format!("no OrcaSlicer process preset is compatible with \"{machine}\"; Orca will open with a blank process")),
        }
    }
    if let Some((name, f)) = process {
        cfg.extend(f.cfg);
        notes.extend(f.notes);
        cfg.insert("print_settings_id".into(), serde_json::Value::String(name));
    }

    // Filaments → per-slot arrays (one entry per toolhead / palette slot): the
    // ones the user last had in each slot on this printer, else the best
    // compatible one in every slot. A slot past the remembered ones repeats
    // the first.
    let n = filament_count.max(1);
    let mut slot_names: Vec<String> = Vec::new();
    let mut flats: HashMap<String, serde_json::Map<String, serde_json::Value>> = HashMap::new();
    for name in memory.as_ref().map(|m| m.filaments.clone()).unwrap_or_default() {
        match resolve_chain(&presets.filament, &name) {
            Ok(f) => {
                notes.extend(f.notes);
                flats.insert(name.clone(), f.cfg);
                slot_names.push(name);
            }
            Err(e) => {
                notes.push(format!("the filament you last used on \"{machine}\" could not be read ({}), so I picked one", presets.explain(&e)));
                slot_names.clear();
                break;
            }
        }
    }
    if slot_names.is_empty() {
        match pick_preset(&presets.filament, &family, &tokens, &["PLA"], "filament", &presets, &mut notes) {
            Some(name) => match resolve_chain(&presets.filament, &name) {
                Ok(f) => {
                    notes.extend(f.notes);
                    flats.insert(name.clone(), f.cfg);
                    slot_names.push(name);
                }
                Err(e) => notes.push(format!("the filament \"{name}\" could not be read ({}); Orca will open with a blank filament", presets.explain(&e))),
            },
            None => notes.push(format!("no OrcaSlicer filament preset is compatible with \"{machine}\"; Orca will open with a blank filament")),
        }
    }
    if !slot_names.is_empty() {
        let slots: Vec<&String> = (0..n).map(|i| slot_names.get(i).unwrap_or(&slot_names[0])).collect();
        let first = |v: &serde_json::Value| match v {
            serde_json::Value::Array(a) if !a.is_empty() => a[0].clone(),
            _ => v.clone(),
        };
        let mut keys: Vec<&String> = slots.iter().flat_map(|s| flats[*s].keys()).collect();
        keys.sort();
        keys.dedup();
        for k in keys {
            // A key one slot's filament never sets takes the value of the first
            // slot that does; all vendor filaments inherit a common base, so
            // this is rare.
            let fallback = slots.iter().find_map(|s| flats[*s].get(k)).map(first).unwrap_or_default();
            let per_slot: Vec<serde_json::Value> =
                slots.iter().map(|s| flats[*s].get(k).map(first).unwrap_or_else(|| fallback.clone())).collect();
            cfg.insert(k.clone(), serde_json::Value::Array(per_slot));
        }
        cfg.insert(
            "filament_settings_id".into(),
            serde_json::Value::Array(slots.iter().map(|s| serde_json::Value::String((*s).clone())).collect()),
        );
        // Which filament each per-variant entry belongs to (1-based). Orca 2.5
        // reads the extruder-variant filament options (nozzle_temperature,
        // max volumetric speed, ...) through this index, and the CLI pads a
        // missing one with 1s: every slot then printed at slot 1's nozzle
        // temperature (PETG in slot 2 came out at PLA's 220 C). Each slot here
        // carries exactly one entry, so the index is 1..n, as Orca writes it.
        cfg.insert("filament_self_index".into(), (1..=n).map(|i| serde_json::Value::String(i.to_string())).collect());
    }

    if !cfg.contains_key("printer_settings_id") {
        cfg.insert("printer_settings_id".into(), serde_json::Value::String(machine));
    }
    // The plate. A project without `curr_bed_type` opens on Orca's default,
    // the Cool Plate, whatever plate the printer has (the CLI refused to slice
    // the U1 handoff for it: "Cool Plate does not support filament 1"). Orca
    // itself, on selecting a printer, takes the plate it remembers for that
    // printer, else the printer's `default_bed_type`; so does the handoff.
    if !cfg.contains_key("curr_bed_type") {
        let bed = memory
            .as_ref()
            .and_then(|m| m.bed)
            .or_else(|| cfg.get("default_bed_type").and_then(|v| v.as_str()).and_then(bed_type_name));
        if let Some(bed) = bed {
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

    /// The installed Orca's own system presets with a user side written here: a
    /// tuned U1, a filament saved under its old parent name, and the U1 active.
    /// Which printer the developer last picked in Orca, and their own presets,
    /// play no part (this failed whenever that was not the U1). None on a
    /// machine without Orca's Snapmaker presets, which includes CI.
    #[cfg(unix)]
    fn real_system_datadir(tag: &str) -> Option<PathBuf> {
        let system = real_datadir()?.join("system");
        if !system.join("Snapmaker.opc").is_file() && !system.join("Snapmaker").is_dir() {
            return None;
        }
        let dd = std::env::temp_dir().join(format!("sindricad-slicer-real-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dd);
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w(
            "user/default/machine/tuned.json",
            r#"{"name":"Snapmaker U1 (0.4 nozzle) - Tuned","inherits":"Snapmaker U1 (0.4 nozzle)","print_host":"192.0.2.1"}"#,
        );
        w("user/default/filament/cope.json", r#"{"name":"Panchroma CoPE @U1 - Vtuned","inherits":"Panchroma CoPE @U1"}"#);
        w("OrcaSlicer.conf", r#"{"presets":{"machine":"Snapmaker U1 (0.4 nozzle) - Tuned"}}"#);
        std::os::unix::fs::symlink(&system, dd.join("system")).unwrap();
        Some(dd)
    }

    // Integration check against the real system presets of the installed Orca,
    // through the exact function the handoff command runs. Confirms the flatten
    // binds the U1: printer_model set, the print_host present so "Upload &
    // Print" knows where to send, and a real process + filament (not blanks).
    // On Orca 2.5 the U1's system parents live only in system/Snapmaker.opc, so
    // this is also the check that the cache reader feeds the flatten.
    // What Orca remembers for a printer: the_printers_remembered_selections_win.
    #[cfg(unix)]
    #[test]
    fn flatten_binds_u1_from_real_system_presets() {
        let Some(dd) = real_system_datadir("u1") else { return };
        // Snapmaker renamed "Panchroma CoPE @U1" to "... @Snapmaker U1"
        // (renamed_from). Orca follows the rename; so must we, or the user's
        // filament silently drops out. With nothing remembered for the
        // printer, the picker prefers it. An Orca without that filament leaves
        // nothing to check here.
        let p = load_presets(&dd);
        let vt = "Panchroma CoPE @U1 - Vtuned";
        if p.filament.contains_key("Panchroma CoPE @Snapmaker U1") {
            let flat = resolve_chain(&p.filament, vt).expect("a renamed parent must still resolve");
            assert!(flat.chain.contains("Panchroma CoPE @Snapmaker U1"), "{:?}", flat.chain);
            let out = project_settings_from(&dd, 1).unwrap();
            assert_eq!(out.settings["filament_settings_id"], serde_json::json!([vt]));
        }

        std::fs::remove_file(dd.join("user/default/filament/cope.json")).unwrap();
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
        assert_eq!(s("print_host").as_deref(), Some("192.0.2.1"), "print_host must survive the flatten");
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
        eprintln!("process={proc:?} filaments={fil:?} keys={}", cfg.len());
        // The end-to-end harness (see the PR notes) slices this with Orca's CLI.
        if let Some(out_path) = std::env::var_os("SINDRI_ORCA_SETTINGS_OUT") {
            std::fs::write(out_path, serde_json::to_string_pretty(&out.settings).unwrap()).unwrap();
        }
        let _ = std::fs::remove_dir_all(&dd);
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
                let a = resolve_file(j, f).map(|x| x.cfg);
                let b = match o.by_scope.get(&(f.vendor.clone(), f.name.clone())) {
                    Some(g) => resolve_file(o, g).map(|x| x.cfg),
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
        let Flat { cfg, chain, .. } = resolve_chain(m_idx, "Snapmaker U1 (0.4 nozzle) - Tuned").expect("flatten");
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
        let Flat { cfg, chain, .. } = resolve_chain(m_idx, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap();
        let p_idx = &p.process;
        assert_eq!(pick(&p, p_idx, &chain, &["0.20"]), None, "by chain alone nothing is compatible");
        let family = machine_family(m_idx, &cfg, &chain);
        assert_eq!(
            pick(&p, p_idx, &family, &["0.20"]).as_deref(),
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
        let cope: Vec<Opt> = vec![("compatible_printers", CO_STRING | CO_VECTOR, &compat)];
        let fast = |w: &mut crate::orca_opc::tests::Writer| {
            w.f64(250.0);
        };
        let tmpl: Vec<Opt> = vec![("outer_wall_speed", CO_FLOAT, &fast)];
        let optimal: Vec<Opt> = vec![("compatible_printers", CO_STRING | CO_VECTOR, &compat)];
        let snapmaker = build(
            "Snapmaker",
            &[],
            &[
                Entry { name: "0.20 Quality @Snapmaker U1 (0.4 nozzle)", inherits: "", includes: &[], instantiation: "true", opts: quality, renamed_from: &[] },
                Entry { name: "tmpl_fast", inherits: "", includes: &[], instantiation: "false", opts: tmpl, renamed_from: &[] },
                Entry {
                    name: "0.16 Optimal @Snapmaker U1 (0.4 nozzle)",
                    inherits: "0.20 Quality @Snapmaker U1 (0.4 nozzle)",
                    includes: &["tmpl_gone", "tmpl_fast"],
                    instantiation: "true",
                    opts: optimal,
                    renamed_from: &[],
                },
            ],
            &[
                Entry { name: "fdm_filament_pla", inherits: "", includes: &[], instantiation: "false", opts: sm_pla_base, renamed_from: &[] },
                Entry { name: "Generic PLA @U1 0.4 nozzle", inherits: "Generic PLA @System", includes: &[], instantiation: "true", opts: sm_pla, renamed_from: &[] },
                Entry { name: "Snapmaker PLA (own base)", inherits: "fdm_filament_pla", includes: &[], instantiation: "true", opts: vec![], renamed_from: &[] },
                Entry {
                    name: "Panchroma CoPE @Snapmaker U1",
                    inherits: "fdm_filament_pla",
                    includes: &[],
                    instantiation: "true",
                    opts: cope,
                    renamed_from: &["Panchroma CoPE @U1"],
                },
            ],
            &[
                Entry { name: "fdm_U1", inherits: "", includes: &[], instantiation: "false", opts: fdm_u1, renamed_from: &[] },
                Entry { name: "Snapmaker U1 (0.4 nozzle)", inherits: "fdm_U1", includes: &[], instantiation: "true", opts: u1, renamed_from: &[] },
            ],
        );
        let lib_base: Vec<Opt> = vec![("textured_plate_temp", CO_INT | CO_VECTOR, &t55), ("cool_plate_temp", CO_INT | CO_VECTOR, &t35)];
        let library = build(
            "OrcaFilamentLibrary",
            &[],
            &[],
            &[
                Entry { name: "fdm_filament_pla", inherits: "", includes: &[], instantiation: "false", opts: lib_base, renamed_from: &[] },
                Entry { name: "Generic PLA @System", inherits: "fdm_filament_pla", includes: &[], instantiation: "true", opts: vec![], renamed_from: &[] },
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
        assert_eq!(resolve_chain(&p.filament, "Snapmaker PLA (own base)").unwrap().cfg["textured_plate_temp"], serde_json::json!(["0"]));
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
        assert_eq!(resolve_chain(&p.machine, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap().cfg["machine_start_gcode"], "FROM JSON");
        w("system/Snapmaker.json", r#"{"name":"Snapmaker","version":"02.05.00.01"}"#);
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.machine, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap().cfg["machine_start_gcode"], "G28 ; home");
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

    /// A vendor renamed a preset (`renamed_from`) after the user saved one
    /// against the old name. Orca follows the rename; before, the user's own
    /// tuned filament silently dropped out and Generic PLA took its place.
    #[test]
    fn a_renamed_parent_still_resolves_and_the_users_filament_wins() {
        let dd = opc_fixture("renamed");
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w("user/default/filament/cope.json", r#"{"name":"Panchroma CoPE @U1 - Vtuned","inherits":"Panchroma CoPE @U1","filament_max_volumetric_speed":["24"]}"#);
        let out = project_settings_from(&dd, 1).unwrap();
        assert!(out.notes.is_empty(), "{:?}", out.notes);
        assert_eq!(out.settings["filament_settings_id"], serde_json::json!(["Panchroma CoPE @U1 - Vtuned"]));
        assert_eq!(out.settings["textured_plate_temp"], serde_json::json!(["0"]), "the renamed parent's own (Snapmaker) base");
        // The old name answers by name lookup too (an active printer saved by
        // its old name, a remembered selection).
        let p = load_presets(&dd);
        assert_eq!(p.filament.get("Panchroma CoPE @U1").map(|f| f.name.as_str()), Some("Panchroma CoPE @Snapmaker U1"));
    }

    /// Orca opened a project it could not bind, so the active printer is the
    /// throwaway "(file.3mf)". The handoff binds the user's U1 preset and says
    /// it did, instead of quietly switching printers.
    #[test]
    fn a_fallback_printer_is_a_note() {
        let dd = opc_fixture("fallback-note");
        std::fs::write(dd.join("OrcaSlicer.conf"), r#"{"presets":{"machine":"(Untitled.3mf)"}}"#).unwrap();
        let out = project_settings_from(&dd, 1).unwrap();
        assert_eq!(out.settings["printer_settings_id"], "Snapmaker U1 (0.4 nozzle) - Tuned");
        assert_eq!(
            out.notes,
            vec![
                "your active printer \"(Untitled.3mf)\" could not be used (it is a temporary printer Orca made for a project file it opened), so I used \"Snapmaker U1 (0.4 nozzle) - Tuned\" instead"
            ]
        );
        // A user printer whose own parent is gone is not a fallback candidate.
        std::fs::write(dd.join("user/default/machine/broken.json"), r#"{"name":"Broken","inherits":"Nowhere"}"#).unwrap();
        assert_eq!(fallback_machine(&load_presets(&dd).machine).as_deref(), Some("Snapmaker U1 (0.4 nozzle) - Tuned"));
        // No usable printer at all: an error that says why.
        std::fs::remove_file(dd.join("user/default/machine/tuned.json")).unwrap();
        let e = project_settings_from(&dd, 1).map(|_| ()).unwrap_err();
        assert_eq!(e, "your active printer \"(Untitled.3mf)\" could not be used: it is a temporary printer Orca made for a project file it opened");
    }

    /// Orca layers each include between the parent and the preset's own keys,
    /// skips one it cannot find, and looks includes up in the same vendor only.
    #[test]
    fn includes_layer_in_order_and_a_missing_one_is_a_note() {
        let dd = opc_fixture("include");
        let p = load_presets(&dd);
        let flat = resolve_chain(&p.process, "0.16 Optimal @Snapmaker U1 (0.4 nozzle)").expect("still flattens");
        assert_eq!(flat.cfg["outer_wall_speed"], "250", "from the include");
        assert_eq!(flat.cfg["line_width"], "0.42", "from the parent");
        assert!(!flat.chain.contains("tmpl_fast"), "an include is not an ancestor");
        assert_eq!(
            flat.notes,
            vec!["\"tmpl_gone\", which \"0.16 Optimal @Snapmaker U1 (0.4 nozzle)\" includes, is not among OrcaSlicer's installed presets, so its settings are missing"]
        );
        // The handoff carries that note when it binds the preset.
        let conf = r#"{"presets":{"machine":"Snapmaker U1 (0.4 nozzle) - Tuned"},"orca_presets":[{"machine":"Snapmaker U1 (0.4 nozzle) - Tuned","process":"0.16 Optimal @Snapmaker U1 (0.4 nozzle)"}]}"#;
        std::fs::write(dd.join("OrcaSlicer.conf"), conf).unwrap();
        let out = project_settings_from(&dd, 1).unwrap();
        assert_eq!(out.settings["print_settings_id"], "0.16 Optimal @Snapmaker U1 (0.4 nozzle)");
        assert_eq!(out.notes.len(), 1, "{:?}", out.notes);
        assert!(out.notes[0].contains("tmpl_gone"));
    }

    /// Orca opens a printer on what it remembers for it in OrcaSlicer.conf
    /// (`orca_presets`): process, each slot's filament, and the plate.
    #[test]
    fn the_printers_remembered_selections_win() {
        let dd = opc_fixture("remembered");
        let conf = r#"{"presets":{"machine":"Snapmaker U1 (0.4 nozzle) - Tuned"},"orca_presets":[
            {"machine":"Snapmaker U1 (0.4 nozzle)","process":"nope","filament":"nope"},
            {"machine":"Snapmaker U1 (0.4 nozzle) - Tuned","process":"0.16 Optimal @Snapmaker U1 (0.4 nozzle)",
             "filament":"Snapmaker PLA (own base)","filament_01":"Generic PLA @U1 0.4 nozzle","curr_bed_type":"3"}]}"#;
        std::fs::write(dd.join("OrcaSlicer.conf"), conf).unwrap();
        let out = project_settings_from(&dd, 3).unwrap();
        let c = &out.settings;
        assert_eq!(c["print_settings_id"], "0.16 Optimal @Snapmaker U1 (0.4 nozzle)");
        assert_eq!(
            c["filament_settings_id"],
            serde_json::json!(["Snapmaker PLA (own base)", "Generic PLA @U1 0.4 nozzle", "Snapmaker PLA (own base)"]),
            "slot 3 has nothing remembered and repeats slot 1"
        );
        assert_eq!(c["textured_plate_temp"], serde_json::json!(["0", "55", "0"]), "each slot keeps its own filament's values");
        assert_eq!(c["cool_plate_temp"], serde_json::json!(["35", "35", "35"]), "a key only one filament sets fills the others");
        assert_eq!(c["curr_bed_type"], "High Temp Plate", "the plate Orca remembers beats the printer's default");
        assert_eq!(c["filament_self_index"], serde_json::json!(["1", "2", "3"]));

        // A remembered filament that no longer exists: say so, pick instead.
        let conf = conf.replace("\"filament_01\":\"Generic PLA @U1 0.4 nozzle\"", "\"filament_01\":\"Deleted PLA\"");
        std::fs::write(dd.join("OrcaSlicer.conf"), conf).unwrap();
        let out = project_settings_from(&dd, 2).unwrap();
        assert_eq!(out.settings["filament_settings_id"], serde_json::json!(["Generic PLA @U1 0.4 nozzle", "Generic PLA @U1 0.4 nozzle"]));
        assert!(out.notes.iter().any(|n| n.contains("the filament you last used") && n.contains("Deleted PLA")), "{:?}", out.notes);
    }

    /// A user preset Orca cannot load is left out; when it looks meant for
    /// this printer the user hears which one, otherwise (another printer's
    /// presets whose vendor is not installed) nothing is said.
    #[test]
    fn a_broken_user_preset_for_this_printer_is_named() {
        let dd = opc_fixture("broken-user");
        let w = |rel: &str, json: &str| std::fs::write(dd.join(rel), json).unwrap();
        std::fs::create_dir_all(dd.join("user/default/filament")).unwrap();
        w("user/default/filament/a.json", r#"{"name":"Mystery @U1 - Mine","inherits":"Mystery @U1"}"#);
        w("user/default/filament/b.json", r#"{"name":"Siraya PEBA @ Flashforge 5M - Mine","inherits":"Flashforge HS PLA","compatible_printers":[]}"#);
        w("user/default/filament/c.json", r#"{"name":"Other - Mine","inherits":"Gone","compatible_printers":["Snapmaker U1 (0.4 nozzle)"]}"#);
        let out = project_settings_from(&dd, 1).unwrap();
        let mut notes = out.notes.clone();
        notes.sort();
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert!(notes[0].starts_with("your own filament \"Mystery @U1 - Mine\" was left out: \"Mystery @U1\", which"), "{notes:?}");
        assert!(notes[1].starts_with("your own filament \"Other - Mine\" was left out"), "{notes:?}");
    }

    /// Orca's `find_preset2` fallback for a user preset whose "Generic …"
    /// parent is gone.
    #[test]
    fn a_missing_generic_parent_falls_back_to_the_library() {
        assert_eq!(generic_library_name("Generic PLA @Foo 0.4 nozzle").as_deref(), Some("Generic PLA @System"));
        assert_eq!(generic_library_name("Bambu_Generic PETG HF @BBL X1C").as_deref(), Some("Generic PETG HF @System"));
        assert_eq!(generic_library_name("Generic PLA").as_deref(), Some("Generic PLA @System"));
        assert_eq!(generic_library_name("NonGeneric PLA @X"), None);
        assert_eq!(generic_library_name("Panchroma CoPE @U1"), None);
        let dd = opc_fixture("generic");
        std::fs::create_dir_all(dd.join("user/default/filament")).unwrap();
        std::fs::write(dd.join("user/default/filament/g.json"), r#"{"name":"My PLA","inherits":"Generic PLA @Gone Printer"}"#).unwrap();
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.filament, "My PLA").unwrap().cfg["textured_plate_temp"], serde_json::json!(["55"]));
    }

    /// Orca loads user presets from `user/<preset_folder>/` (the signed-in
    /// user), detached roots from `<kind>/base/`, and bundles from `_local/`
    /// and `_subscribed/` under `_local/<id>/<name>`.
    #[test]
    fn user_presets_come_from_where_orca_loads_them() {
        let dd = opc_fixture("folders");
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w("OrcaSlicer.conf", r#"{"app":{"preset_folder":"1234567"},"presets":{"machine":"Signed In U1"}}"#);
        w("user/1234567/machine/s.json", r#"{"name":"Signed In U1","inherits":"Snapmaker U1 (0.4 nozzle)","print_host":"192.0.2.5"}"#);
        w("user/1234567/process/base/root.json", r#"{"name":"My Root Process","inherits":"","compatible_printers":["Snapmaker U1 (0.4 nozzle)"],"line_width":"0.5"}"#);
        w("user/1234567/process/child.json", r#"{"name":"My Child Process","inherits":"My Root Process","layer_height":"0.16"}"#);
        w("user/1234567/_local/b1/bundle_metadata.json", r#"{"id":"abc","name":"Shared"}"#);
        w("user/1234567/_local/b1/filament/f.json", r#"{"name":"Bundle PLA","inherits":"Generic PLA @U1 0.4 nozzle"}"#);
        w("user/1234567/_local/nometa/filament/f.json", r#"{"name":"Orphan","inherits":"Generic PLA @U1 0.4 nozzle"}"#);
        let p = load_presets(&dd);
        assert!(!p.machine.contains_key("Snapmaker U1 (0.4 nozzle) - Tuned"), "user/default is not the signed-in user's folder");
        assert!(p.filament.contains_key("_local/abc/Bundle PLA"));
        assert!(!p.filament.contains_key("Orphan"), "a bundle without metadata is not loaded");
        let out = project_settings_from(&dd, 1).unwrap();
        assert!(out.notes.is_empty(), "{:?}", out.notes);
        let c = &out.settings;
        assert_eq!(c["printer_settings_id"], "Signed In U1");
        assert_eq!(c["print_host"], "192.0.2.5");
        assert_eq!(c["print_settings_id"], "My Child Process", "the user's own (from base/) beats the system process");
        assert_eq!(c["line_width"], "0.5");
        assert_eq!(c["filament_settings_id"], serde_json::json!(["_local/abc/Bundle PLA"]));
    }

    /// A vendor JSON whose version does not read: Orca never serves the cache
    /// it cannot judge, so the JSON tree is used.
    #[test]
    fn an_unjudgeable_vendor_version_uses_the_json_tree() {
        let dd = opc_fixture("badversion");
        let w = |rel: &str, json: &str| {
            let p = dd.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, json).unwrap();
        };
        w("system/Snapmaker/machine/u1.json", r#"{"name":"Snapmaker U1 (0.4 nozzle)","printer_model":"Snapmaker U1","printer_variant":"0.4","machine_start_gcode":"FROM JSON"}"#);
        w("system/Snapmaker.json", r#"{"name":"Snapmaker","version":"beta"}"#);
        let p = load_presets(&dd);
        assert_eq!(resolve_chain(&p.machine, "Snapmaker U1 (0.4 nozzle) - Tuned").unwrap().cfg["machine_start_gcode"], "FROM JSON");
        assert_eq!(version_key("02.04.00.22"), Some(vec![2, 4, 0, 22]));
        assert_eq!(version_key("2.5.0-beta"), None);
    }

    #[test]
    fn bed_types_read_by_name_or_legacy_number() {
        assert_eq!(bed_type_name("Textured PEI Plate"), Some("Textured PEI Plate"));
        assert_eq!(bed_type_name("4"), Some("Textured PEI Plate"));
        assert_eq!(bed_type_name("1"), Some("Cool Plate"));
        assert_eq!(bed_type_name("0"), None);
        assert_eq!(bed_type_name("Glass"), None);
    }

    /// `pick_preset` without the notes plumbing, for the fixture tests.
    fn pick(p: &Presets, idx: &PresetIndex, family: &HashSet<String>, hints: &[&str]) -> Option<String> {
        pick_preset(idx, family, &[], hints, "preset", p, &mut Vec::new())
    }

    fn dirs_home() -> Option<PathBuf> {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}
