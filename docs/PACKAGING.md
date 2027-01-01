# Packaging SindriCAD

SindriCAD is a [Tauri 2](https://v2.tauri.app) desktop app in three parts:

- **Frontend**: TypeScript and Vite, built by `npm run build` into `dist/`.
- **Shell**: Rust (`src-tauri/`).
- **Geometry sidecar**: a Python ([build123d](https://build123d.readthedocs.io)) process
  the shell starts. Every installer carries its own Python and its own OpenCASCADE, so
  nothing has to be installed for it on the user's machine.

**No system OpenCASCADE is needed to build or to run.** OCCT comes inside the
`cadquery-ocp-novtk` wheel pinned in `sidecar/uv.lock`. Only the optional `rust-geom` spike
links a system OCCT: see [the last section](#optional-the-rust-geom-spike).

---

## The bundled sidecar runtime

[`scripts/build-sidecar-runtime.sh`](../scripts/build-sidecar-runtime.sh) (Linux, macOS)
and [`scripts/build-sidecar-runtime.ps1`](../scripts/build-sidecar-runtime.ps1) (Windows)
build `src-tauri/sidecar-runtime/`:

```
sidecar-runtime/
  python/         a relocatable python-build-standalone 3.12, copied in whole
  site-packages/  the exact dependencies from sidecar/uv.lock
  app/            the sidecar's own *.py files and the data files they read
```

The script ends by importing the geometry module with the packaged interpreter, so a file
it forgot to ship fails the build instead of the user's first start. A new data file the
sidecar reads has to be added to **both** scripts.

`src-tauri/tauri.bundle.conf.json` ships that folder as a resource. At start
`src-tauri/src/sidecar.rs` looks for the bundled runtime first and then for the development
one, `sidecar/.venv` (made by `uv sync`). With neither, it reports that no sidecar runtime
was found; it never falls back to a `python` on `PATH`.

---

## Building an installer yourself

You need Node 22, a stable Rust toolchain and [uv](https://docs.astral.sh/uv/), plus the
system packages below. Then, from the repo root:

```sh
npm ci
bash scripts/build-sidecar-runtime.sh     # Windows: ./scripts/build-sidecar-runtime.ps1
node scripts/collect-licenses.mjs         # after the runtime: it copies texts out of it
bash scripts/stage-sindri-mcp.sh          # the MCP server that is installed beside the app
npm run tauri build -- --config src-tauri/tauri.bundle.conf.json \
  --config '{"bundle":{"createUpdaterArtifacts":false}}'
```

**On Linux, set two variables before the last command.** The AppImage step fails without
them, because linuxdeploy cannot find or strip the libraries inside the sidecar runtime:

```sh
export NO_STRIP=true
export LD_LIBRARY_PATH="$(find "$PWD/src-tauri/sidecar-runtime" -name 'lib*.so*' -printf '%h\n' | sort -u | paste -sd: -)"
```

They are only needed for the AppImage. To skip it, add `--bundles deb,rpm` to the last
command instead.

The second `--config` turns the updater files off. They are signed with a key only the
release build has, and without it `tauri build` stops with an error about the secret key.

The installers land in `src-tauri/target/release/bundle/`. Leaving out
`tauri.bundle.conf.json` builds an app with no geometry engine inside: it only works on a
machine that has this checkout and its `sidecar/.venv`.

### System packages

**Linux.** The list CI installs is in
[`.github/actions/linux-deps/action.yml`](../.github/actions/linux-deps/action.yml). On
Ubuntu or Debian:

```sh
sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file \
  libssl-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libudev-dev \
  patchelf libfuse2
```

On Arch: `sudo pacman -S --needed webkit2gtk-4.1 base-devel`. Produces `.AppImage`, `.deb`
and `.rpm`.

**macOS.** The Xcode command line tools. Produces `.app` and `.dmg`.

**Windows.** The Visual Studio C++ build tools, which Rust needs, and Git Bash for the
staging script. Produces `.msi` and `-setup.exe`.

### The AppImage needs one more step

Tauri's AppImage bundler copies GTK and WebKit into the image, and that copy fails at
startup against a newer host's GPU drivers. CI therefore unpacks the image, removes the
bundled system libraries, repacks it and signs it again (the step "Un-bundle the system
stack from the AppImage" in the workflow). An AppImage straight out of `tauri build` has
not had that done. This is why the published AppImage needs WebKitGTK 4.1 from the
distribution, like the `.deb` and `.rpm`.

---

## CI and releases

[`.github/workflows/build.yml`](../.github/workflows/build.yml) builds on three runners:

| Runner | Target |
|---|---|
| `ubuntu-22.04` | Linux x86_64 (an older glibc, so the result runs on more systems) |
| `macos-15` | macOS, Apple Silicon |
| `windows-latest` | Windows x86_64 |

There is no Intel Mac and no Linux arm64 build.

The installers are built only after the `test` job passes. On a push to `main`, when the
builds and the `e2e` job are green as well, the `release` job publishes. Pull requests run
everything except `release`.

**Version numbers.** The checked-in version stays `0.1.0`. CI stamps every build
`0.1.<run number>`, which is what the updater compares. Run numbers also go to pull
requests and failed runs, so the published versions have gaps.

**The rolling beta.** The `beta` tag moves to every published build, and its files are
replaced: installers for all three platforms, their `.sig` files and `latest.json`. The
in-app updater reads `latest.json` from there, and the README links there. Its download
addresses stop working when the next build lands, because the file names carry the version.
The release notes come from the top section of `CHANGELOG.md`.

**Versioned pre-releases.** Each published build also gets a pre-release of its own, tagged
`v0.1.<run number>`, for anyone who pins a download by address and checksum:

- It holds the Linux AppImage and its `.sig`, nothing else. Everything else is on `beta`.
- Its files are never replaced. Running the workflow again leaves an existing one alone,
  since a rebuilt AppImage has different bytes.
- **Only the newest 10 are kept.** Older ones are deleted together with their tag, so a
  pinned address works for about ten builds and then has to move on.
- It is published after the beta is complete, so a failure there cannot hold a beta back.
- The updater does not use it.

---

## Code signing

Two different things are called signing here.

**Updater signatures** are in place. The `.sig` beside each updater file is made with the
project's own key (`TAURI_SIGNING_PRIVATE_KEY`, a repository secret), and the app refuses an
update that does not match the public key in `tauri.conf.json`. Dependabot runs do not get
the secret, so CI turns the updater files off for them, and such a build is not shippable.

**Operating system signing** is not. The installers are unsigned on every platform:

- **macOS** reports the downloaded app as damaged until its quarantine flag is cleared (see
  [Install](../README.md#install)). Signing needs a paid Apple Developer account and a
  Developer ID certificate. The config for it is ready in
  `src-tauri/tauri.macos-sign.conf.json`: add the `APPLE_*` secrets and pass it as a second
  `--config`. See [Tauri's macOS signing docs](https://v2.tauri.app/distribute/sign/macos/).
- **Windows** shows a SmartScreen warning. Signing needs an Authenticode certificate. See
  [Tauri's Windows signing docs](https://v2.tauri.app/distribute/sign/windows/).
- **Linux** has no equivalent to do.

---

## Optional: the `rust-geom` spike

An experimental geometry path in Rust (`src-tauri/src/geom.rs`), off by default and in no
shipped build. It needs the Cargo feature `rust-geom` and `VITE_GEOM=rust` for the frontend.
The Python sidecar is the geometry engine, and there is no plan to replace it with this.

It links the **system** OCCT through the vendored fork in `third_party/opencascade-rs`,
whose build script refuses anything but 7.8 or a later 7.x and whose C++ bridge was patched
for the 7.9 API, so in practice it wants **7.9.x**. It was only ever built on Arch:

```sh
sudo pacman -S --needed opencascade cmake
cd src-tauri
DEP_OCCT_ROOT=/usr CMAKE_POLICY_VERSION_MINIMUM=3.5 cargo build --features rust-geom
```

`DEP_OCCT_ROOT` is the install prefix where cmake looks for OpenCASCADE, and
`CMAKE_POLICY_VERSION_MINIMUM` is needed because OCCT's CMake files declare a minimum that
CMake 4 rejects. Ubuntu's packaged OCCT is too old. The workflow's `rust-geom-check` job
runs by hand only and is expected to fail for that reason.
