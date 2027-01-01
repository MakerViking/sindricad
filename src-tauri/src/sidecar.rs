//! Spawn, supervise, and reliably kill the Python geometry sidecar.
//!
//! In a packaged app the interpreter + deps ship as a bundled resource
//! (`sidecar-runtime/`, built by `scripts/build-sidecar-runtime.sh`) resolved via
//! Tauri's resource dir. In dev we fall back to the uv `.venv` next to the source.
//! The child never orphans: it runs in its own process group (Unix) or a Job Object
//! with KILL_ON_JOB_CLOSE (Windows), and the Python side ALSO dies with the parent
//! (PR_SET_PDEATHSIG on Linux, a getppid watchdog on macOS; see server.py).
//!
//! NOTE: the Windows Job Object path is `#[cfg(windows)]` and can only be
//! compile-verified on a Windows target / in CI.

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager};

#[cfg(unix)]
use std::os::unix::process::CommandExt;
#[cfg(windows)]
use std::os::windows::process::CommandExt;

/// Handle to the running sidecar, stored in Tauri managed state. Carries the
/// per-launch WebSocket auth token so the frontend can fetch it via the
/// `sidecar_token` command and dial the sidecar with `?token=…`.
pub struct Sidecar {
    pub child: Arc<Mutex<Option<Child>>>,
    pub token: String,
    /// The same `sidecar.log` handle the output mirroring writes through.
    /// Anything else that needs to reach a field report has to go through this
    /// handle rather than opening the file again: this one is not in append
    /// mode, so a second writer's line would be overwritten by the next thing
    /// Python said.
    log: Option<Arc<Mutex<std::fs::File>>>,
    /// Windows Job Object owning the child tree; closing it (kill/Drop) reaps the
    /// sidecar AND its ProcessPoolExecutor workers.
    #[cfg(windows)]
    job: Mutex<Option<windows::Win32::Foundation::HANDLE>>,
}

// The raw job HANDLE is only touched under the Mutex during the spawn/kill lifecycle.
#[cfg(windows)]
unsafe impl Send for Sidecar {}
#[cfg(windows)]
unsafe impl Sync for Sidecar {}

/// 256-bit shared secret for the sidecar WebSocket, from the OS CSPRNG (portable:
/// Windows/macOS/Linux). A failure here is treated as fatal rather than falling back
/// to a guessable token.
fn random_token() -> String {
    let mut buf = [0u8; 32];
    getrandom::getrandom(&mut buf).expect("OS CSPRNG unavailable");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// Where the interpreter, entry script, working dir, and (bundled only) the
/// site-packages to put on PYTHONPATH live.
#[cfg_attr(test, derive(Debug))]
struct Runtime {
    python: PathBuf,
    script: PathBuf,
    cwd: PathBuf,
    pythonpath: Option<PathBuf>,
}

// interpreter path within the bundled `sidecar-runtime/python/`
#[cfg(windows)]
const BUNDLED_PY: &str = "python.exe";
#[cfg(not(windows))]
const BUNDLED_PY: &str = "bin/python3.12";
// interpreter path within the dev uv `.venv`
#[cfg(windows)]
const VENV_PY: &str = "Scripts/python.exe";
#[cfg(not(windows))]
const VENV_PY: &str = "bin/python";

/// Pure fallback chain (bundled resource -> dev venv -> error), taking plain paths
/// so it's unit-testable without an `AppHandle`. `resource_dir` mirrors
/// `app.path().resource_dir().ok()`; `manifest_dir` mirrors `CARGO_MANIFEST_DIR`.
/// The old silent bare-`python`-on-PATH fallback is gone: it produced broken
/// bundles on clean machines.
fn pick_runtime(resource_dir: Option<PathBuf>, manifest_dir: &Path) -> std::io::Result<Runtime> {
    if let Some(res) = resource_dir {
        let base = res.join("sidecar-runtime");
        let python = base.join("python").join(BUNDLED_PY);
        if python.exists() {
            return Ok(Runtime {
                python,
                script: base.join("app").join("server.py"),
                cwd: base.join("app"),
                pythonpath: Some(base.join("site-packages")),
            });
        }
    }
    // dev layout: project root = parent of this crate's manifest dir
    let sidecar_dir = manifest_dir
        .parent()
        .map(|p| p.join("sidecar"))
        .unwrap_or_else(|| PathBuf::from("sidecar"));
    let venv_python = sidecar_dir.join(".venv").join(VENV_PY);
    if venv_python.exists() {
        return Ok(Runtime {
            python: venv_python,
            script: PathBuf::from("server.py"),
            cwd: sidecar_dir,
            pythonpath: None,
        });
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        "no Python sidecar runtime found: neither the bundled resource nor a dev .venv",
    ))
}

/// `\\?\UNC\server\share\...` -> `\\server\share\...`; any other path unchanged.
///
/// Field report e2631232 (0.1.277): SindriCAD run from a network share spawned
/// Python from a verbatim UNC path, and numpy's `_multiarray_umath` failed to
/// load with "The parameter is incorrect" (ERROR_INVALID_PARAMETER). The startup
/// probe loaded the very same `.pyd` fine; it calls LoadLibraryExW with no flags,
/// and Python's import passes LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, which rejects a
/// `\\?\UNC\` name. Local `\\?\C:\` paths load either way and every other
/// Windows install runs from one, so only the UNC form is rewritten, and only
/// while it stays under MAX_PATH, where the plain form is still a valid name.
fn plain_unc(p: PathBuf) -> PathBuf {
    const VERBATIM_UNC: &str = r"\\?\UNC\";
    let Some(s) = p.to_str() else { return p };
    match s.strip_prefix(VERBATIM_UNC) {
        Some(rest) if !rest.is_empty() && rest.len() + 2 < 260 => PathBuf::from(format!(r"\\{rest}")),
        _ => p,
    }
}

fn resolve_runtime(app: &AppHandle) -> std::io::Result<Runtime> {
    let resource_dir = app.path().resource_dir().ok().map(plain_unc);
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    pick_runtime(resource_dir, &manifest_dir)
}

/// Exit status the sidecar uses for "could not bind the port" (see
/// `EXIT_PORT_IN_USE` in sidecar/server.py). Anything else is an ordinary crash.
const EXIT_PORT_IN_USE: i32 = 3;

/// Payload of the `sidecar:died` event, and the answer of `sidecar_status`.
///
/// This used to be a bare cause string, which forced the frontend toast to open
/// with "The geometry engine crashed" no matter what had happened — including the
/// case where nothing crashed and the port was simply taken. `kind` lets the
/// frontend pick the sentence; `cause` still carries the detail a screenshot of
/// the toast has to be triageable from.
#[derive(Clone, Debug, serde::Serialize)]
pub struct SidecarDeath {
    /// "port_in_use", "startup_failure" or "crash"
    pub kind: &'static str,
    pub cause: String,
    /// A translation key the frontend maps to an extra, translated sentence
    /// (`cause` itself stays the raw, untranslated diagnostic a triager needs
    /// verbatim). `Some("cpuTooOld")` or `Some("dllInit")`, see `startup_hint`.
    pub hint: Option<&'static str>,
}

/// How the sidecar died, kept for as long as the app runs.
///
/// An event reaches only the listeners that exist when it is emitted, and the
/// engine can be gone before the page has registered one: a spawn that fails
/// does so inside `setup`. So the death is recorded here first and emitted
/// second, and the frontend asks (`sidecar_status`) once it is listening.
/// Managed on the builder, before `setup`, so the question always has an answer.
#[derive(Default)]
pub struct SidecarHealth(Mutex<Option<SidecarDeath>>);

impl SidecarHealth {
    fn record(&self, death: SidecarDeath) {
        if let Ok(mut g) = self.0.lock() {
            *g = Some(death);
        }
    }

    pub fn death(&self) -> Option<SidecarDeath> {
        self.0.lock().ok().and_then(|g| g.clone())
    }
}

/// Record a death and tell the frontend. In that order: a page that starts
/// listening between the two still finds it when it asks.
pub fn report_death(app: &AppHandle, death: SidecarDeath) {
    if let Some(health) = app.try_state::<SidecarHealth>() {
        health.record(death.clone());
    }
    let _ = app.emit("sidecar:died", death);
}

type Log = Arc<Mutex<std::fs::File>>;

/// Start this launch's `<dir>/sidecar.log`, replacing the previous launch's.
///
/// Windows release builds are windows_subsystem="windows": everything printed
/// goes nowhere, which made the first field failure undiagnosable, so it is all
/// mirrored here too. Opened before anything that can fail: a bug report attaches
/// this file, and a launch that never got as far as creating it sent the previous
/// launch's healthy log instead.
fn open_log(dir: &Path, header: &str) -> Option<Log> {
    std::fs::create_dir_all(dir).ok()?;
    let mut f = std::fs::File::create(dir.join("sidecar.log")).ok()?;
    // self-identifying header: field logs get pasted without context
    let _ = writeln!(f, "{header}");
    Some(Arc::new(Mutex::new(f)))
}

/// A sidecar that could not be launched at all: written to the log, and phrased
/// as the same "startup_failure" an engine that dies during import reports.
fn start_failure(err: &std::io::Error, log: Option<&Log>) -> SidecarDeath {
    let cause = err.to_string();
    let line = format!("[sidecar] DID NOT START: {cause}");
    eprintln!("{line}");
    if let Some(l) = log {
        if let Ok(mut f) = l.lock() {
            let _ = writeln!(f, "{line}");
        }
    }
    // Windows only, like the DLL hints in `classify_exit`: nothing on the other
    // platforms removes or blocks the bundled interpreter behind the user's back.
    #[cfg(windows)]
    let hint = spawn_hint(err.kind());
    #[cfg(not(windows))]
    let hint = None;
    SidecarDeath { kind: "startup_failure", cause, hint }
}

/// The interpreter being missing or refused is the "antivirus took or blocked a
/// file, or the install is damaged" case, which the "dllInit" sentence already
/// describes. Anything else (out of memory, say) gets no such advice.
#[cfg(any(test, windows))]
fn spawn_hint(kind: std::io::ErrorKind) -> Option<&'static str> {
    use std::io::ErrorKind::{NotFound, PermissionDenied};
    matches!(kind, NotFound | PermissionDenied).then_some("dllInit")
}

/// Name the program in a failed launch. The OS text alone ("Access is denied.")
/// does not say what was denied. The file name only: the full path is in the log,
/// and this ends up in a screenshot of the toast.
fn launch_error(python: &Path, e: std::io::Error) -> std::io::Error {
    let name = python.file_name().unwrap_or(python.as_os_str()).to_string_lossy();
    std::io::Error::new(e.kind(), format!("could not run {name}: {e}"))
}

/// Turn an exit status into something the frontend can phrase.
///
/// `fatal` is the last `FATAL:` line the sidecar wrote to stderr, if any. Using it
/// verbatim keeps the real port in the message (it is env-overridable via
/// `SINDRI_SIDECAR_PORT`) instead of hardcoding 8765 into Rust as a fourth copy.
///
/// `ready` says whether the sidecar ever printed `LISTENING`. A death BEFORE
/// that is not a crash the user can save their work from — nothing ever worked,
/// and telling them "the geometry engine crashed (exit code 1)" describes the
/// wrong event. Windows reports 647aadcc / 91b20cce / a58966e5 (0.1.202) are
/// that case: OpenBLAS could not get its buffers, Python exited 1 during import,
/// and the app spent the session reconnecting to a socket that never existed.
/// `last_err` is the sidecar's last stderr line, which for those reports is the
/// entire diagnosis and does NOT carry a `FATAL:` prefix — a startup failure is
/// usually the interpreter or a C library dying, not our own code reporting.
fn classify_exit(
    status: &std::process::ExitStatus,
    fatal: Option<String>,
    ready: bool,
    last_err: Option<String>,
) -> SidecarDeath {
    if status.code() == Some(EXIT_PORT_IN_USE) {
        return SidecarDeath {
            kind: "port_in_use",
            cause: fatal.unwrap_or_else(|| "the geometry engine could not open its port".into()),
            hint: None,
        };
    }
    if !ready {
        let cause = fatal.or(last_err).unwrap_or_else(|| describe_exit(status));
        // Windows-only: this error shape (a DLL present but failing to
        // initialise) does not occur on the other platforms, so only apply
        // the hint there, even though the text match itself is plain and
        // testable everywhere (see `is_dll_init_failure` below).
        #[cfg(windows)]
        let hint = startup_hint(&cause);
        #[cfg(not(windows))]
        let hint = None;
        return SidecarDeath { kind: "startup_failure", cause, hint };
    }
    SidecarDeath { kind: "crash", cause: describe_exit(status), hint: None }
}

/// The extra sentence for a Windows startup failure. A CPU too old for the
/// bundled numpy is checked first: its cause also mentions the DLL that failed,
/// and telling that user to reinstall or blame antivirus sends them nowhere.
#[cfg(any(test, windows))]
fn startup_hint(cause: &str) -> Option<&'static str> {
    if is_cpu_too_old(cause) {
        Some("cpuTooOld")
    } else if is_dll_init_failure(cause) {
        Some("dllInit")
    } else {
        None
    }
}

/// Whether the sidecar said its CPU cannot run the bundled numpy. Field report
/// 97358a30 (0.1.271, Windows 10): every DLL in numpy.libs loaded and numpy's
/// own extension failed its DLL init (1114). numpy 2.4 raised its x86-64
/// baseline to x86-64-v2 (SSE4.2, POPCNT), and on Windows a CPU without it
/// fails right there, in the loader, with the same error antivirus would
/// cause. sidecar/windll_probe.py asks Windows whether the CPU has SSE4.2 and,
/// only when it is reported absent, server.py ends stderr with
/// `FATAL: this processor lacks SSE4.2, ...` (windll_probe.CPU_TOO_OLD).
#[cfg(any(test, windows))]
fn is_cpu_too_old(cause: &str) -> bool {
    cause.to_lowercase().contains("lacks sse4.2")
}

/// Whether a startup diagnostic names a DLL that is present but fails to
/// initialise: `ImportError: DLL load failed while importing ...` or the raw
/// `STATUS_DLL_INIT_FAILED` text — a materially different condition from "the
/// specified module could not be found" (Windows only raises it once a DLL
/// has been located and mapped). Field report 14928c4f: numpy's
/// `_multiarray_umath` failed this way on Windows even though
/// python-build-standalone already ships vcruntime140.dll/vcruntime140_1.dll
/// next to the interpreter (see build-sidecar-runtime.ps1) and numpy's own
/// wheel needs exactly those two — so this is not a missing-file packaging gap
/// we can fix. The likelier causes (security software hooking or blocking a
/// DLL at load, or a damaged/partial install) are both things the user can act
/// on, unlike a bare "it crashed". sidecar/windll_probe.py names the DLL on the
/// lines BEFORE numpy's error, which stays the last line and so the cause.
///
/// Only called from the `#[cfg(windows)]` arm of `classify_exit` above, but kept
/// compiled (and tested) on every platform so the text match itself — the part
/// that is not actually OS-specific — still gets caught by a Linux/macOS CI run.
#[cfg(any(test, windows))]
fn is_dll_init_failure(cause: &str) -> bool {
    let lower = cause.to_lowercase();
    lower.contains("dll load failed") || lower.contains("dll init") || lower.contains("dll_init")
}

/// A stderr line that may be the cause `classify_exit` quotes: any non-blank
/// line, trimmed. The LAST one wins, so a diagnostic printed before an error
/// (windll_probe.py) never displaces the error itself.
fn stderr_cause_line(line: &str) -> Option<&str> {
    let t = line.trim();
    (!t.is_empty()).then_some(t)
}

/// How the sidecar died, in a form a human can act on.
///
/// A crash reaches us as an `ExitStatus`, and on Unix `status.code()` is `None`
/// for ANY signal death — which is every interesting case: SIGSEGV from OCCT,
/// SIGKILL from the OOM killer. Reporting just the code therefore threw away the
/// only thing that distinguishes "the geometry kernel faulted" from "the machine
/// ran out of memory", and a field report of an engine crash arrived with no way
/// to tell them apart (an Arch report on 2026-08-03 that came in as a screenshot
/// with no log at all).
fn describe_exit(status: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = status.signal() {
            let name = match sig {
                4 => "SIGILL",
                6 => "SIGABRT",
                7 => "SIGBUS",
                9 => "SIGKILL",
                11 => "SIGSEGV",
                15 => "SIGTERM",
                _ => "signal",
            };
            // the hint is the single most useful word for triage, and it is the
            // one a screenshot of the toast can carry
            let hint = match sig {
                9 => " — out of memory?",
                11 | 7 => " — geometry kernel fault",
                _ => "",
            };
            return format!("killed by {name} ({sig}){hint}");
        }
    }
    match status.code() {
        Some(c) => format!("exit code {c}"),
        None => "unknown cause".to_string(),
    }
}

/// Poll the child every ~2s so a sidecar death is noticed instead of silently
/// leaving the frontend spinning against a closed socket. `kill()` takes the
/// `Child` out of the `Mutex` before terminating it, so an empty slot here means
/// an intentional shutdown (Drop/exit) — not a crash — and the loop just stops.
/// Auto-respawn is deliberately NOT implemented: the token/CSP contract (a fresh
/// per-launch `SINDRI_SIDECAR_TOKEN` the frontend must re-fetch and re-dial with)
/// makes a live respawn non-trivial; revisit once the frontend can rotate tokens
/// without a full reload.
///
/// `log` is the same handle the output mirroring uses. Without it the crash line
/// went to stderr ONLY, which a packaged build discards — so `sidecar.log`, the
/// very file the bug reporter attaches, ended at the last thing Python said and
/// never recorded that the process had died, let alone how.
fn spawn_supervisor(
    app: AppHandle,
    child: Arc<Mutex<Option<Child>>>,
    log: Option<Arc<Mutex<std::fs::File>>>,
    fatal: Arc<Mutex<Option<String>>>,
    ready: Arc<AtomicBool>,
    last_err: Arc<Mutex<Option<String>>>,
) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let died = match child.lock() {
            Ok(mut guard) => match guard.as_mut() {
                Some(c) => match c.try_wait() {
                    Ok(Some(status)) => Some(status),
                    Ok(None) => None, // still running
                    Err(e) => {
                        eprintln!("[sidecar] supervisor: try_wait failed: {e}");
                        None
                    }
                },
                None => break, // kill() already took it — intentional shutdown
            },
            Err(_) => break, // Mutex poisoned; nothing productive left to do
        };
        if let Some(status) = died {
            let death = classify_exit(
                &status,
                fatal.lock().ok().and_then(|g| g.clone()),
                ready.load(Ordering::SeqCst),
                last_err.lock().ok().and_then(|g| g.clone()),
            );
            let line = if death.kind == "crash" {
                format!("[sidecar] CRASHED: exited unexpectedly ({})", death.cause)
            } else {
                format!("[sidecar] DID NOT START: {}", death.cause)
            };
            eprintln!("{line}");
            if let Some(l) = &log {
                if let Ok(mut f) = l.lock() {
                    let _ = writeln!(f, "{line}");
                }
            }
            report_death(&app, death);
            break;
        }
    });
}

/// Environment for the sidecar process.
///
/// Split out from `spawn` so a test can assert it: this is packaging behaviour
/// that only misfires on machines nobody here builds on, which is exactly how
/// the NixOS failure below shipped unnoticed.
fn configure_env(cmd: &mut Command, rt: &Runtime, token: &str, blobs: Option<&std::path::Path>) {
    cmd.env("SINDRI_SIDECAR_TOKEN", token) // hand the secret to the sidecar
        .env("PYTHONDONTWRITEBYTECODE", "1") // read-only bundle: never write .pyc
        // NixOS, issue #3: `appimage-run` exports PYTHONHOME=<AppDir>/usr, and an
        // INHERITED PYTHONHOME sends the bundled interpreter looking for its
        // stdlib under that prefix instead of under sidecar-runtime/python. It
        // then dies with "No module named 'encodings'" before executing a single
        // line, so the app opened with a dead engine. Our runtime is an ordinary
        // prefix layout and works its own home out from the executable path, so
        // it must never be told a different one. Reproduced verbatim against the
        // shipped 0.1.82 bundle by setting PYTHONHOME.
        .env_remove("PYTHONHOME")
        // And never let a user's own packages shadow the bundled numpy/OCP:
        // ~/.local/lib/pythonX.Y/site-packages joins sys.path for anyone who has
        // run `pip install --user`, where a mismatched numpy would break the
        // engine in a way that looks like our bug. Confirmed with a scratch HOME.
        .env("PYTHONNOUSERSITE", "1")
        // We spawn the sidecar with piped stdio, and a pipe is not a console, so
        // CPython gives sys.stdout the machine's ANSI code page with
        // errors='strict'. On a Japanese Windows that is cp932, and the stall
        // watchdog's own diagnostic print (server.py::_run_stall) carries an em
        // dash — so the DIAGNOSTIC raised UnicodeEncodeError and the message the
        // user saw was "'cp932' codec can't encode character '—'" instead of
        // the import result (field report f3b9c287, 0.1.171). UTF-8 mode also
        // relaxes the handler to surrogateescape, so no byte can kill a print.
        // Deliberately NOT PYTHONIOENCODING: it OVERRIDES UTF-8 mode for stdio and
        // resets the error handler back to strict, i.e. it would undo this.
        // Verified on this machine: PYTHONUTF8=1 => stdout utf-8/surrogateescape
        // and locale.getpreferredencoding(False) == utf-8.
        .env("PYTHONUTF8", "1")
        // Keep numpy's BLAS single-threaded. OpenBLAS sizes its per-thread
        // scratch buffers from the CPU count when the library initialises, and
        // on a memory-starved box that allocation loop gives up — "OpenBLAS
        // error: Memory allocation still failed after 10 retries, giving up."
        // — and takes the interpreter down with exit code 1 BEFORE the socket
        // binds. The engine then never starts, and all the user sees is the
        // frontend's reconnect loop (Windows field reports 647aadcc / 91b20cce
        // / a58966e5 on 0.1.202, whose sidecar.log is exactly those two lines
        // followed by "no LISTENING after 20s").
        //
        // We lose nothing: the sidecar parallelises with a ProcessPoolExecutor,
        // one OCCT rebuild per process, and no hot path is a large BLAS call —
        // numpy is here to marshal mesh arrays. The children inherit this, so
        // the pool workers stop paying for their own buffers too.
        //
        // All three names are set because which one a wheel's BLAS honours
        // depends on how it was built (OpenBLAS reads its own first, then the
        // OpenMP one; MKL is there for anyone whose numpy links it). The ones
        // that do not apply are simply ignored, and nothing in sidecar/ ever
        // writes these, so the value the process starts with is the one that
        // holds.
        .env("OPENBLAS_NUM_THREADS", "1")
        .env("OMP_NUM_THREADS", "1")
        .env("MKL_NUM_THREADS", "1");
    if let Some(pp) = &rt.pythonpath {
        cmd.env("PYTHONPATH", pp); // bundled site-packages (dir install, no venv)
    }
    // The durable geometry blob store (container.rs::blob_dir). Rust resolves
    // app_data_dir and tells the sidecar, rather than the sidecar guessing:
    // the two must agree exactly, since Rust writes this directory when opening
    // a container and Python writes it at import. Absent (e.g. a bare `python
    // server.py`) means "no store" and the sidecar falls back to its own
    // default — never a crash, since geometry can always be re-imported.
    if let Some(dir) = blobs {
        cmd.env("SINDRI_BLOB_DIR", dir);
    }
}

impl Sidecar {
    /// Launch the sidecar. The error is ready for `report_death`, and is already
    /// in `sidecar.log`.
    pub fn spawn(app: &AppHandle) -> Result<Self, SidecarDeath> {
        let header = format!(
            "SindriCAD {} ({} {})",
            app.package_info().version,
            std::env::consts::OS,
            std::env::consts::ARCH
        );
        let log = app.path().app_data_dir().ok().and_then(|d| open_log(&d, &header));
        Self::start(app, log.clone()).map_err(|e| start_failure(&e, log.as_ref()))
    }

    fn start(app: &AppHandle, log: Option<Log>) -> std::io::Result<Self> {
        let token = random_token();
        let rt = resolve_runtime(app)?;

        let mut cmd = Command::new(&rt.python);
        cmd.arg(&rt.script)
            .current_dir(&rt.cwd)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_env(&mut cmd, &rt, &token, crate::container::blob_dir(app).ok().as_deref());

        // own process group so we can SIGTERM the whole tree at once (Unix)
        #[cfg(unix)]
        cmd.process_group(0);

        // no console window for the sidecar (python.exe is a console-subsystem
        // binary; without this every launch pops an empty terminal)
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

        if let Some(l) = &log {
            if let Ok(mut f) = l.lock() {
                // display(), not {:?}: Debug doubles every Windows backslash
                let _ = writeln!(
                    f,
                    "spawn: \"{}\" \"{}\" (cwd \"{}\")",
                    rt.python.display(),
                    rt.script.display(),
                    rt.cwd.display()
                );
            }
        }

        let mut child = cmd.spawn().map_err(|e| launch_error(&rt.python, e))?;

        // Windows: put the child (and its future pool workers) in a kill-on-close job.
        #[cfg(windows)]
        let job = assign_kill_job(&child);
        // A failed assignment used to be silent, which left the two ways a sidecar
        // can lose the port ("a second instance is running" vs "a previous sidecar
        // was orphaned because the job never attached") indistinguishable in a field
        // log. Say so, in the file the bug reporter uploads.
        #[cfg(windows)]
        if job.is_none() {
            let line = "[sidecar] WARNING: Job Object not attached — this sidecar can \
                        outlive the app and hold its port";
            eprintln!("{line}");
            if let Some(l) = &log {
                if let Ok(mut f) = l.lock() {
                    let _ = writeln!(f, "{line}");
                }
            }
        }

        // Readiness: the sidecar prints `LISTENING <port>` once the WS is bound. Flip a
        // flag on that line, and warn loudly if it never comes (a broken bundled
        // runtime otherwise shows only as the frontend's endless reconnect).
        let ready = Arc::new(AtomicBool::new(false));
        if let Some(out) = child.stdout.take() {
            let ready = ready.clone();
            let log = log.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(out).lines().map_while(Result::ok) {
                    if line.contains("LISTENING") {
                        ready.store(true, Ordering::SeqCst);
                    }
                    println!("[sidecar] {line}");
                    if let Some(l) = &log {
                        if let Ok(mut f) = l.lock() {
                            let _ = writeln!(f, "{line}");
                        }
                    }
                }
            });
        }
        // Last `FATAL:` line the sidecar printed, so a death can be reported with the
        // sidecar's own words rather than a bare exit code.
        let fatal: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        // ...and the last stderr line of ANY kind, for the deaths our own code
        // never gets to report: an interpreter or C-library failure during
        // import prints its own message and exits, with no `FATAL:` prefix and
        // nothing of ours running to add one. That is the whole content of the
        // 647aadcc log ("OpenBLAS error: Memory allocation still failed after 10
        // retries, giving up."), and without keeping it the user was told only
        // "exit code 1".
        let last_err: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        if let Some(err) = child.stderr.take() {
            let log = log.clone();
            let fatal = fatal.clone();
            let last_err = last_err.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    if let Some(msg) = line.strip_prefix("FATAL: ") {
                        if let Ok(mut g) = fatal.lock() {
                            *g = Some(msg.to_string());
                        }
                    }
                    if let Some(cause) = stderr_cause_line(&line) {
                        if let Ok(mut g) = last_err.lock() {
                            *g = Some(cause.to_string());
                        }
                    }
                    eprintln!("[sidecar:err] {line}");
                    if let Some(l) = &log {
                        if let Ok(mut f) = l.lock() {
                            let _ = writeln!(f, "err: {line}");
                        }
                    }
                }
            });
        }
        {
            let ready = ready.clone();
            let log = log.clone(); // the supervisor below needs the original
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(20));
                if !ready.load(Ordering::SeqCst) {
                    eprintln!(
                        "[sidecar] WARNING: no LISTENING after 20s — the geometry engine \
                         may have failed to start (check [sidecar:err] above)"
                    );
                    if let Some(l) = &log {
                        if let Ok(mut f) = l.lock() {
                            let _ = writeln!(
                                f,
                                "WARNING: no LISTENING after 20s — the geometry engine \
                                 may have failed to start (see err: lines above)"
                            );
                        }
                    }
                }
            });
        }

        println!("[sidecar] spawned pid {}", child.id());
        let child = Arc::new(Mutex::new(Some(child)));
        spawn_supervisor(app.clone(), child.clone(), log.clone(), fatal, ready, last_err);
        Ok(Sidecar {
            child,
            token,
            log,
            #[cfg(windows)]
            job: Mutex::new(job),
        })
    }

    /// Write a line to stdout AND to `sidecar.log`.
    ///
    /// The log file is what a bug report uploads, and on a Windows release build
    /// (`windows_subsystem = "windows"`) stdout goes nowhere at all, so anything
    /// that only gets `println!`d is invisible in exactly the situation where it
    /// is needed. Callers outside the sidecar's own plumbing use this so their
    /// diagnostics survive into a field report.
    pub fn log_line(&self, line: &str) {
        println!("{line}");
        if let Some(l) = &self.log {
            if let Ok(mut f) = l.lock() {
                let _ = writeln!(f, "{line}");
            }
        }
    }

    /// Kill the sidecar and its whole process tree.
    pub fn kill(&self) {
        #[cfg(windows)]
        if let Ok(mut jg) = self.job.lock() {
            if let Some(job) = jg.take() {
                // KILL_ON_JOB_CLOSE: closing the handle terminates the child tree.
                unsafe {
                    let _ = windows::Win32::Foundation::CloseHandle(job);
                }
            }
        }
        if let Ok(mut guard) = self.child.lock() {
            if let Some(mut child) = guard.take() {
                let pid = child.id();
                #[cfg(unix)]
                unsafe {
                    // negative pid => signal the entire process group
                    libc::kill(-(pid as i32), libc::SIGTERM);
                }
                let _ = child.kill(); // direct child as a fallback
                let _ = child.wait();
                println!("[sidecar] killed pid {pid}");
            }
        }
    }
}

/// Create a Job Object with KILL_ON_JOB_CLOSE and assign the freshly-spawned child to
/// it, so the sidecar and its multiprocessing workers die with the app. Returns None
/// on failure (the direct `child.kill()` fallback still applies).
///
/// Known limitation: the child is assigned right after spawn rather than created
/// suspended, so a pool worker spawned in the first instants could in theory escape.
/// In practice the sidecar imports for ~1s before spawning any worker, so the window
/// is not hit; CREATE_SUSPENDED hardening is a follow-up to verify in CI.
#[cfg(windows)]
fn assign_kill_job(child: &Child) -> Option<windows::Win32::Foundation::HANDLE> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    unsafe {
        let job = CreateJobObjectW(None, windows::core::PCWSTR::null()).ok()?;
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const core::ffi::c_void,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .ok()?;
        let proc = HANDLE(child.as_raw_handle() as _);
        AssignProcessToJobObject(job, proc).ok()?;
        Some(job)
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_verbatim_unc_resource_dir_becomes_a_plain_unc_path() {
        let p = plain_unc(PathBuf::from(r"\\?\UNC\nas\share\CAD Programme\SindriCad"));
        assert_eq!(p, PathBuf::from(r"\\nas\share\CAD Programme\SindriCad"));
    }

    #[test]
    fn local_and_plain_paths_are_left_alone() {
        for s in [r"\\?\C:\Users\me\AppData\Local\SindriCAD", r"\\nas\share\x", "/opt/app", r"\\?\UNC\"] {
            assert_eq!(plain_unc(PathBuf::from(s)), PathBuf::from(s));
        }
    }

    #[test]
    fn a_unc_path_too_long_for_the_plain_form_stays_verbatim() {
        let long = format!(r"\\?\UNC\nas\share\{}", "d".repeat(300));
        assert_eq!(plain_unc(PathBuf::from(&long)), PathBuf::from(&long));
    }

    use super::*;

    /// NixOS issue #3: an inherited PYTHONHOME (appimage-run sets it to the
    /// AppDir prefix) makes the bundled interpreter hunt for its stdlib in the
    /// wrong place and abort with "No module named 'encodings'". It must be
    /// REMOVED, which is distinct from setting it to anything.
    #[test]
    fn sidecar_env_clears_pythonhome_and_user_site() {
        let rt = Runtime {
            python: PathBuf::from("/opt/app/sidecar-runtime/python/bin/python3.12"),
            script: PathBuf::from("server.py"),
            cwd: PathBuf::from("/opt/app/sidecar-runtime/app"),
            pythonpath: Some(PathBuf::from("/opt/app/sidecar-runtime/site-packages")),
        };
        let mut cmd = Command::new(&rt.python);
        configure_env(&mut cmd, &rt, "tok", Some(std::path::Path::new("/data/blobs")));

        let envs: Vec<_> = cmd.get_envs().collect();
        let find = |k: &str| envs.iter().find(|(n, _)| *n == std::ffi::OsStr::new(k));

        // `Some((_, None))` is the removal; a missing entry would mean it is
        // merely inherited, which is the bug.
        let home = find("PYTHONHOME").expect("PYTHONHOME must be handled explicitly");
        assert!(home.1.is_none(), "PYTHONHOME must be REMOVED, got {:?}", home.1);

        let nous = find("PYTHONNOUSERSITE").expect("PYTHONNOUSERSITE must be set");
        assert_eq!(nous.1, Some(std::ffi::OsStr::new("1")));

        // the bundled site-packages must still be handed over
        let pp = find("PYTHONPATH").expect("PYTHONPATH must be set for a bundle");
        assert_eq!(pp.1, Some(std::ffi::OsStr::new("/opt/app/sidecar-runtime/site-packages")));
    }

    /// Field f3b9c287 (Japanese Windows): stdio is a PIPE, not a console, so
    /// CPython picked the ANSI code page (cp932) with errors='strict' and the
    /// stall watchdog's own em-dashed diagnostic raised UnicodeEncodeError —
    /// which surfaced to the user as a codec error instead of the real result.
    /// PYTHONUTF8 forces utf-8 with surrogateescape for every spawn we make.
    #[test]
    fn sidecar_env_forces_utf8_stdio() {
        let rt = Runtime {
            python: PathBuf::from("/opt/app/python3.12"),
            script: PathBuf::from("server.py"),
            cwd: PathBuf::from("/opt/app"),
            pythonpath: None,
        };
        let mut cmd = Command::new(&rt.python);
        configure_env(&mut cmd, &rt, "tok", None);
        let envs: Vec<_> = cmd.get_envs().collect();
        let find = |k: &str| envs.iter().find(|(n, _)| *n == std::ffi::OsStr::new(k));

        let utf8 = find("PYTHONUTF8").expect("PYTHONUTF8 must be set");
        assert_eq!(utf8.1, Some(std::ffi::OsStr::new("1")));

        // PYTHONIOENCODING would OVERRIDE utf-8 mode for stdio and put the error
        // handler back to strict — setting it is the un-fix, so it must stay
        // absent (we also must not merely REMOVE it: a user who set it on
        // purpose keeps it, and layer two in server.py covers that case).
        assert!(
            find("PYTHONIOENCODING").is_none(),
            "PYTHONIOENCODING must not be touched — it overrides PYTHONUTF8 for stdio"
        );
    }

    /// The blob store is the seam between Rust and Python: Rust writes it when
    /// opening a container, the sidecar writes it at import. They must agree on
    /// the path, so Rust resolves it and TELLS the sidecar rather than letting
    /// each side guess. Absent is a valid state (a bare `python server.py`),
    /// which is why it is an Option — but when present it must be passed.
    #[test]
    fn sidecar_env_carries_the_blob_dir() {
        let rt = Runtime {
            python: PathBuf::from("/opt/app/python3.12"),
            script: PathBuf::from("server.py"),
            cwd: PathBuf::from("/opt/app"),
            pythonpath: None,
        };
        let mut cmd = Command::new(&rt.python);
        configure_env(&mut cmd, &rt, "tok", Some(std::path::Path::new("/data/blobs")));
        let envs: Vec<_> = cmd.get_envs().collect();
        let dir = envs
            .iter()
            .find(|(n, _)| *n == std::ffi::OsStr::new("SINDRI_BLOB_DIR"))
            .expect("SINDRI_BLOB_DIR must be passed when a store is resolved");
        assert_eq!(dir.1, Some(std::ffi::OsStr::new("/data/blobs")));

        // ...and omitted entirely when there is none, rather than set to "".
        // An empty value would make the sidecar's `or` fallback fire on a value
        // it was explicitly given, which is a confusing state to debug.
        let mut bare = Command::new(&rt.python);
        configure_env(&mut bare, &rt, "tok", None);
        assert!(
            !bare
                .get_envs()
                .any(|(n, _)| n == std::ffi::OsStr::new("SINDRI_BLOB_DIR")),
            "no store => the variable must be absent, not empty"
        );
    }

    /// A crash arrives as an ExitStatus whose `code()` is None for every signal
    /// death, so reporting the code alone could not tell a geometry-kernel fault
    /// from an OOM kill. Both must be named.
    #[cfg(unix)]
    #[test]
    fn describe_exit_names_the_signal_not_just_the_code() {
        use std::os::unix::process::ExitStatusExt;
        let segv = std::process::ExitStatus::from_raw(11); // killed by SIGSEGV
        assert_eq!(segv.code(), None, "precondition: a signal death has no exit code");
        let s = describe_exit(&segv);
        assert!(s.contains("SIGSEGV"), "got {s}");
        assert!(s.contains("11"), "got {s}");
        assert!(s.contains("kernel fault"), "a segfault should hint at the cause: {s}");

        let killed = std::process::ExitStatus::from_raw(9); // SIGKILL, e.g. the OOM killer
        let k = describe_exit(&killed);
        assert!(k.contains("SIGKILL"), "got {k}");
        assert!(k.contains("out of memory"), "SIGKILL should hint at OOM: {k}");

        // a clean non-zero exit still reports its code
        let code2 = std::process::ExitStatus::from_raw(2 << 8);
        assert_eq!(code2.signal(), None, "precondition: this one is a plain exit");
        assert!(describe_exit(&code2).contains("exit code 2"), "got {}", describe_exit(&code2));
    }

    /// A taken port is not a crash, and saying "exit code 1" for it sent a field
    /// reporter (bug 2c0cd78a) chasing a geometry bug that did not exist. Exit
    /// code 3 must classify separately and repeat the sidecar's own message.
    #[cfg(unix)]
    #[test]
    fn classify_exit_separates_a_taken_port_from_a_crash() {
        use std::os::unix::process::ExitStatusExt;

        let port = std::process::ExitStatus::from_raw(EXIT_PORT_IN_USE << 8);
        assert_eq!(port.code(), Some(EXIT_PORT_IN_USE), "precondition");
        let d = classify_exit(&port, Some("cannot open port 8765 on 127.0.0.1: …".into()), false, None);
        assert_eq!(d.kind, "port_in_use");
        assert!(d.cause.contains("8765"), "the port must survive into the message: {}", d.cause);

        // …and without a captured FATAL line it must still say something usable
        let d = classify_exit(&port, None, false, None);
        assert_eq!(d.kind, "port_in_use");
        assert!(!d.cause.is_empty());

        // an ordinary crash — i.e. one AFTER the engine came up — is untouched
        let segv = std::process::ExitStatus::from_raw(11);
        let d = classify_exit(&segv, None, true, None);
        assert_eq!(d.kind, "crash");
        assert!(d.cause.contains("SIGSEGV"), "got {}", d.cause);

        // a plain non-zero exit is a crash too, not a port problem
        let two = std::process::ExitStatus::from_raw(2 << 8);
        assert_eq!(classify_exit(&two, None, true, None).kind, "crash");
    }

    /// Field reports 647aadcc / 91b20cce / a58966e5 (Windows, 0.1.202): the
    /// bundled numpy's OpenBLAS sizes its per-thread scratch buffers from the
    /// CPU count at import, and on a memory-starved box that allocation loop
    /// gives up ("Memory allocation still failed after 10 retries") and takes
    /// the interpreter down with exit code 1 — before the socket ever binds.
    /// The sidecar's parallelism is a process pool, not BLAS threads, so
    /// pinning these to 1 costs nothing we use and removes the failure mode.
    /// All three names are set because which one is honoured depends on how
    /// the wheel's BLAS was built, and the loser is simply ignored.
    #[test]
    fn sidecar_env_pins_blas_to_one_thread() {
        let rt = Runtime {
            python: PathBuf::from("/opt/app/python3.12"),
            script: PathBuf::from("server.py"),
            cwd: PathBuf::from("/opt/app"),
            pythonpath: None,
        };
        let mut cmd = Command::new(&rt.python);
        configure_env(&mut cmd, &rt, "tok", None);
        let envs: Vec<_> = cmd.get_envs().collect();
        for key in ["OPENBLAS_NUM_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS"] {
            let e = envs
                .iter()
                .find(|(n, _)| *n == std::ffi::OsStr::new(key))
                .unwrap_or_else(|| panic!("{key} must be set"));
            assert_eq!(e.1, Some(std::ffi::OsStr::new("1")), "{key}");
        }
    }

    /// A crash BEFORE the socket ever bound is not "the geometry engine
    /// crashed, save your work" — there is nothing to save from and nothing
    /// worked. It has to classify apart so the frontend can say "could not
    /// start", and it has to carry the sidecar's last stderr line, which for
    /// 647aadcc is the whole diagnosis.
    #[cfg(unix)]
    #[test]
    fn a_death_before_listening_is_a_startup_failure_and_quotes_stderr() {
        use std::os::unix::process::ExitStatusExt;
        let one = std::process::ExitStatus::from_raw(1 << 8);

        let d = classify_exit(
            &one,
            None,
            false, // never printed LISTENING
            Some("OpenBLAS error: Memory allocation still failed after 10 retries, giving up.".into()),
        );
        assert_eq!(d.kind, "startup_failure");
        assert!(d.cause.contains("OpenBLAS"), "the err: line must survive: {}", d.cause);

        // with nothing on stderr it still has to say something concrete
        let d = classify_exit(&one, None, false, None);
        assert_eq!(d.kind, "startup_failure");
        assert!(d.cause.contains("exit code 1"), "got {}", d.cause);

        // once it HAS listened, the same exit is an ordinary crash again
        let d = classify_exit(&one, None, true, Some("some late noise".into()));
        assert_eq!(d.kind, "crash");

        // and a taken port stays a taken port, which also happens before ready
        let port = std::process::ExitStatus::from_raw(EXIT_PORT_IN_USE << 8);
        let d = classify_exit(&port, Some("cannot open port 8765 on 127.0.0.1: …".into()), false, None);
        assert_eq!(d.kind, "port_in_use");
    }

    /// 14928c4f (Windows, 0.1.232): numpy's `_multiarray_umath` died at import
    /// with `DLL load failed while importing ...` / STATUS_DLL_INIT_FAILED.
    /// We do not claim a packaging fix (the runtime already ships the DLLs
    /// numpy needs, see build-sidecar-runtime.ps1) — only that the startup
    /// error names the likely cause instead of a bare traceback line.
    #[test]
    fn dll_init_failure_text_is_recognised() {
        assert!(is_dll_init_failure(
            "ImportError: DLL load failed while importing _multiarray_umath: \
             The specified procedure could not be found."
        ));
        assert!(is_dll_init_failure("STATUS_DLL_INIT_FAILED"));
        assert!(is_dll_init_failure("dll init routine failed")); // case-insensitive
        assert!(!is_dll_init_failure("OpenBLAS error: Memory allocation still failed"));
        assert!(!is_dll_init_failure("exit code 1"));
    }

    /// The hint is Windows-only: this error shape (a DLL present but failing
    /// to initialise) does not occur on the other platforms, so `classify_exit`
    /// must only set it there even though the text match works everywhere.
    #[cfg(unix)]
    #[test]
    fn classify_exit_never_sets_the_dll_hint_off_windows() {
        use std::os::unix::process::ExitStatusExt;
        let one = std::process::ExitStatus::from_raw(1 << 8);
        let d = classify_exit(
            &one,
            None,
            false,
            Some("ImportError: DLL load failed while importing _multiarray_umath".into()),
        );
        assert_eq!(d.kind, "startup_failure");
        assert_eq!(d.hint, None, "the hint is Windows-only, this build is not Windows");
    }

    /// 14928c4f follow-up: on a DLL init failure the sidecar now prints
    /// windll_probe.py's lines (one names the failing DLL, with "FAIL") before
    /// numpy's traceback. The cause has to stay numpy's own last line, and still
    /// read as a DLL init failure, or the toast loses its hint.
    #[test]
    fn the_dll_probe_lines_never_become_the_cause() {
        let stderr = "\
[windll_probe] windows (10, 0, 22631, 2, '') on AMD64
[windll_probe] ok   numpy.libs\\libscipy_openblas64_-b788.dll
[windll_probe] FAIL numpy.libs\\msvcp140-a4c2.dll: [WinError 1114] A dynamic link library (DLL) initialization routine failed
[windll_probe] ok   numpy\\_core\\_multiarray_umath.cp312-win_amd64.pyd
Traceback (most recent call last):
  File \"C:\\app\\server.py\", line 49, in <module>
    import numpy as np
ImportError: 

IMPORTANT: PLEASE READ THIS FOR ADVICE ON HOW TO SOLVE THIS ISSUE!

Original error was: DLL load failed while importing _multiarray_umath: A dynamic link library (DLL) initialization routine failed.

";
        let last_err = stderr.lines().filter_map(stderr_cause_line).last().map(String::from);
        let cause = last_err.clone().unwrap();
        assert!(cause.starts_with("Original error was: DLL load failed"), "got {cause}");
        assert!(is_dll_init_failure(&cause));

        #[cfg(unix)]
        let one = {
            use std::os::unix::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(1 << 8)
        };
        #[cfg(windows)]
        let one = {
            use std::os::windows::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(1)
        };
        let d = classify_exit(&one, None, false, last_err);
        assert_eq!(d.kind, "startup_failure");
        assert_eq!(d.cause, cause);
        #[cfg(windows)]
        assert_eq!(d.hint, Some("dllInit"));
    }

    /// 97358a30: the FATAL line server.py prints when windll_probe reports a
    /// CPU without SSE4.2 becomes the cause (a FATAL beats the last stderr
    /// line) and picks the CPU hint, not the antivirus one, even though it
    /// names the DLL that failed too.
    #[test]
    fn a_cpu_without_sse42_gets_its_own_hint_not_the_antivirus_one() {
        let fatal = "this processor lacks SSE4.2, which numpy 2.5.1 needs (x86-64-v2) \
                     (DLL load failed while importing _multiarray_umath)";
        assert!(is_cpu_too_old(fatal));
        assert!(is_dll_init_failure(fatal), "it still names the DLL failure");
        assert_eq!(startup_hint(fatal), Some("cpuTooOld"));
        assert_eq!(
            startup_hint("Original error was: DLL load failed while importing _multiarray_umath: x"),
            Some("dllInit")
        );
        assert_eq!(startup_hint("exit code 1"), None);
        // the probe's own log lines name SSE4.2 too, but never with "lacks"
        assert!(!is_cpu_too_old("[windll_probe] cpu features ssse3=yes sse4_1=yes sse4_2=yes"));

        #[cfg(unix)]
        let one = {
            use std::os::unix::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(1 << 8)
        };
        #[cfg(windows)]
        let one = {
            use std::os::windows::process::ExitStatusExt;
            std::process::ExitStatus::from_raw(1)
        };
        let d = classify_exit(
            &one,
            Some(fatal.into()),
            false,
            Some("Original error was: DLL load failed while importing _multiarray_umath".into()),
        );
        assert_eq!(d.kind, "startup_failure");
        assert_eq!(d.cause, fatal);
        #[cfg(windows)]
        assert_eq!(d.hint, Some("cpuTooOld"));
        #[cfg(not(windows))]
        assert_eq!(d.hint, None);
    }

    #[cfg(windows)]
    #[test]
    fn classify_exit_sets_the_dll_hint_on_a_windows_dll_init_failure() {
        use std::os::windows::process::ExitStatusExt;
        let one = std::process::ExitStatus::from_raw(1);
        let d = classify_exit(
            &one,
            None,
            false,
            Some("ImportError: DLL load failed while importing _multiarray_umath".into()),
        );
        assert_eq!(d.kind, "startup_failure");
        assert_eq!(d.hint, Some("dllInit"));

        // an ordinary startup failure (no DLL text) still gets no hint
        let d = classify_exit(&one, None, false, Some("exit code 1".into()));
        assert_eq!(d.hint, None);
    }

    /// Fresh, empty scratch dir under the OS temp dir, wiped on both entry and Drop
    /// so repeated runs (and a prior crashed run) never see stale fixture files.
    struct TmpDir(PathBuf);
    impl TmpDir {
        fn new(label: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("sindricad-test-{label}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("create tmp fixture dir");
            TmpDir(dir)
        }
    }
    impl Drop for TmpDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn touch(path: &Path) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("create fixture parent dir");
        }
        std::fs::write(path, b"").expect("write fixture file");
    }

    #[test]
    fn pick_runtime_prefers_bundled_resource_when_present() {
        let tmp = TmpDir::new("bundled");
        let resource_dir = tmp.0.join("resource");
        touch(&resource_dir.join("sidecar-runtime").join("python").join(BUNDLED_PY));
        // manifest_dir is irrelevant once the bundled runtime is found — point it
        // somewhere that doesn't even exist to prove it's never consulted.
        let manifest_dir = tmp.0.join("does-not-exist");

        let rt = pick_runtime(Some(resource_dir.clone()), &manifest_dir).expect("bundled runtime resolves");
        assert_eq!(rt.python, resource_dir.join("sidecar-runtime").join("python").join(BUNDLED_PY));
        assert_eq!(rt.script, resource_dir.join("sidecar-runtime").join("app").join("server.py"));
        assert_eq!(rt.cwd, resource_dir.join("sidecar-runtime").join("app"));
        assert_eq!(rt.pythonpath, Some(resource_dir.join("sidecar-runtime").join("site-packages")));
    }

    #[test]
    fn pick_runtime_falls_back_to_dev_venv_when_no_bundle() {
        let tmp = TmpDir::new("venv");
        let manifest_dir = tmp.0.join("src-tauri"); // parent (tmp.0) is the "project root"
        std::fs::create_dir_all(&manifest_dir).expect("create manifest dir");
        let sidecar_dir = tmp.0.join("sidecar");
        touch(&sidecar_dir.join(".venv").join(VENV_PY));

        // No resource dir (dev run) and no bundled runtime under it either.
        let rt = pick_runtime(None, &manifest_dir).expect("dev venv resolves");
        assert_eq!(rt.python, sidecar_dir.join(".venv").join(VENV_PY));
        assert_eq!(rt.script, PathBuf::from("server.py"));
        assert_eq!(rt.cwd, sidecar_dir);
        assert_eq!(rt.pythonpath, None);
    }

    #[test]
    fn pick_runtime_errors_when_neither_runtime_exists() {
        let tmp = TmpDir::new("neither");
        let manifest_dir = tmp.0.join("src-tauri");
        std::fs::create_dir_all(&manifest_dir).expect("create manifest dir");
        // deliberately: no sidecar-runtime under any resource dir, no sidecar/.venv

        let err = pick_runtime(None, &manifest_dir).expect_err("neither runtime present");
        assert_eq!(err.kind(), std::io::ErrorKind::NotFound);
    }

    /// The audit's case: with no runtime to launch, the log a bug report attaches
    /// was still the previous launch's, and the failure was printed nowhere else.
    #[test]
    fn a_failed_launch_replaces_the_previous_log_and_says_why() {
        let tmp = TmpDir::new("spawn-fail");
        std::fs::write(tmp.0.join("sidecar.log"), "LISTENING 8765 (yesterday)\n").unwrap();

        let log = open_log(&tmp.0, "SindriCAD 1.2.3 (os arch)").expect("log opens");
        let err = pick_runtime(None, &tmp.0.join("src-tauri")).expect_err("no runtime");
        let death = start_failure(&err, Some(&log));

        assert_eq!(death.kind, "startup_failure");
        assert!(death.cause.contains("no Python sidecar runtime found"), "{}", death.cause);
        let text = std::fs::read_to_string(tmp.0.join("sidecar.log")).unwrap();
        assert!(!text.contains("yesterday"), "the previous launch's log survived: {text}");
        assert!(text.starts_with("SindriCAD 1.2.3"), "{text}");
        assert!(text.contains(&format!("DID NOT START: {}", death.cause)), "{text}");
    }

    #[test]
    fn a_program_that_cannot_run_is_named_without_its_path() {
        let tmp = TmpDir::new("no-such-python");
        let python = tmp.0.join("python-gone");
        let e = Command::new(&python).spawn().expect_err("nothing there to run");
        let e = launch_error(&python, e);
        assert_eq!(e.kind(), std::io::ErrorKind::NotFound);
        let text = e.to_string();
        assert!(text.contains("could not run python-gone: "), "{text}");
        assert!(!text.contains(&*tmp.0.to_string_lossy()), "{text}");
    }

    #[test]
    fn only_a_missing_or_blocked_interpreter_gets_the_antivirus_hint() {
        use std::io::ErrorKind;
        assert_eq!(spawn_hint(ErrorKind::NotFound), Some("dllInit"));
        assert_eq!(spawn_hint(ErrorKind::PermissionDenied), Some("dllInit"));
        assert_eq!(spawn_hint(ErrorKind::OutOfMemory), None);
    }

    /// A death nobody was listening for is still there to be asked about, more
    /// than once (a webview reload asks again).
    #[test]
    fn a_recorded_death_can_be_asked_for_later() {
        let health = SidecarHealth::default();
        assert!(health.death().is_none());
        health.record(SidecarDeath { kind: "crash", cause: "exit code 1".into(), hint: None });
        for _ in 0..2 {
            assert_eq!(health.death().expect("kept").cause, "exit code 1");
        }
    }
}
