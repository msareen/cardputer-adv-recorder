# Desktop sync app

Tauri 2 (Rust) + React/TypeScript/Vite app that logs in a local user, pairs
with a Cardputer ADV Recorder over Bluetooth, and pulls recordings over WiFi
with mutual TLS. See the
[architecture doc](../docs/architecture/Cardputer-ADV-Recorder-Sync-Architecture.pdf)
and [BLE protocol](../docs/ble-protocol.md).

Status: milestone 6. Local accounts (Argon2id); a host key per user in the
OS keychain; Bluetooth pairing with code comparison and WiFi provisioning;
Change WiFi; sync over HTTPS pinned to the device key; mDNS discovery with a
background worker that syncs your devices as soon as they enter sync mode;
system tray (closing the window keeps syncing while auto-sync is on); stay
logged in and start at login; library grouped by device and date with
search, playback, desktop-only rename, show in folder, and delete on device;
Sync over Bluetooth for when the Cardputer cannot reach WiFi. Recordings can
also come from audio files (Library > Import…, or drop them on the window)
and from this computer's microphone (Library > Record: a bar with time,
level, Stop & save (Space/Enter) and Discard (Esc) stays on every page;
saved under "This computer" and transcribed like a sync).

Settings: library folder, Auto-sync (per user), Stay logged in (opens
straight into that account; single-user computers only), Start at login
(starts hidden in the tray).

## Run

```sh
npm run app                    # one command: setup if needed, then the app with hot reload
npm run app -- --port 1430     # another dev port (also CPREC_DEV_PORT=1430)
npm run app -- --sample        # on demo data (src-tauri/sample.tauri.json)
npm run build          # type-check and build the frontend only
cd src-tauri && cargo test     # engine, store, auth and protocol tests
```

Needs Node, Rust 1.100 or newer (`rust-version` in `src-tauri/Cargo.toml`;
`rustup update stable`) and Python 3 on every system, plus:

- Windows: WebView2 (built into Windows 10/11) and the Visual Studio C++ build
  tools.
- macOS: Xcode Command Line Tools (`xcode-select --install`).
- Linux (Debian/Ubuntu): `sudo apt install build-essential pkg-config
  libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev
  libdbus-1-dev libasound2-dev libclang-dev`.

`npm run app` (`scripts/dev.mjs`) checks for those first and stops with the
command that installs whatever is missing. Then it runs `npm install` when
packages are missing or stale, fetches the bundled speech model if absent,
prepares the Rust target folder, finds libclang for sherpa-rs and checks the
port is free before `tauri dev`. From the repo root: `npm --prefix desktop run app`.

libclang (sherpa-rs's bindgen step) comes from `LIBCLANG_PATH` if set, else
from an installed copy: LLVM or Visual Studio's on Windows, the Xcode tools or
Homebrew LLVM on macOS, the distribution's on Linux. With none installed the
script installs the `libclang` pip package once into a per-user cache
(`%LOCALAPPDATA%\cprec-dev`, `~/Library/Caches/cprec-dev` or
`~/.cache/cprec-dev`). Plain `cargo` commands need `LIBCLANG_PATH` set to
such a folder (the cache's `libclang/clang/native`).

The microphone: macOS asks for permission the first time you press Record
(`NSMicrophoneUsageDescription` in `src-tauri/Info.plist`; signed builds
also need the `Entitlements.plist` audio-input entitlement). Windows uses
the default input device in Sound settings; if Settings > Privacy >
Microphone blocks desktop apps, recording fails or records silence.

## Develop without hardware

Run [`tools/mock-device`](../tools/mock-device/README.md), then in the app go
to Devices > Developer: add an unpaired device, `127.0.0.1:8080`. Unpaired
devices use plain HTTP; paired ones always use HTTPS. Start the mock with
`--mdns` and the app's discovery worker finds and auto-syncs it. Without a
window:

```sh
cd src-tauri
cargo run --example sync_cli -- 127.0.0.1:8080 ./cli-library   # one sync
cargo run --example discover_cli -- 10                         # list announcing devices
cargo run --example ble_scan_cli -- 8 [--all]                  # what Bluetooth sees (pairing debug)
```

## Release

Pushing a `v*` tag runs `.github/workflows/release.yml`: the firmware
images, then installers for Windows (MSI, NSIS), macOS (universal DMG) and
Linux (AppImage, deb) attached to the same GitHub release. Signing is used
when these repository secrets exist, and skipped otherwise:

| Secret | For |
| --- | --- |
| `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | Authenticode: base64 `.pfx` and its password |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` | Developer ID Application certificate (base64 `.p12`) |
| `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID` | Notarization (app-specific password) |

Local installer for this OS: `npm run tauri build` (output in
`src-tauri/target/release/bundle/`).

## Layout

- `src-tauri/src/`
  - `pairing.rs`: BLE pairing protocol (commitment, ECDH/HKDF, code,
    AES-GCM channel, CBOR, framing), tested against a Rust reference device
    and vectors shared with the firmware.
  - `ble.rs`: btleplug scan and GATT transport.
  - `ble_sync.rs`: the BLE sync fallback, `/v1` tunnelled through the
    pairing channel as a `Device`; tested end to end with the sync engine.
  - `identity.rs`: host key in the OS keychain, self-signed client cert.
  - `tls.rs`: rustls config pinning the device key, with client auth;
    tested against a local mutual-TLS server.
  - `device.rs`: the `Device` trait and its HTTP(S) client (`/v1`, Range
    resume).
  - `discovery.rs`: mDNS browsing and `Presence`, which decides when an
    announcing device is due (once per appearance, failures retried after
    60 s). The worker, tray and close-to-tray live in `lib.rs`.
  - `sync.rs`: one sync pass: download to `.part`, verify SHA-256, rename into
    the library, write SQLite, then ack. Tests run it against an in-memory
    fake device with dropped connections, bad hashes and busy errors.
  - `db.rs`: SQLite (`users`, `devices`, `recordings`), every query scoped by
    user.
  - `audio_import.rs`: imported files to 16-bit WAV (symphonia) under
    "Imported"; `mic_record.rs`: recording from this computer's default
    microphone (cpal, streamed to a WAV in `.partial/`) under "This computer".
  - `auth.rs`, `library.rs` (file layout
    `<library>/<device>/<YYYY-MM-DD>/<name>__<id8>.wav`), `protocol.rs`.
  - `lib.rs`: Tauri commands and the `sync-progress` event.
- `src/`: React UI only (`Login`, `Library`, `Devices`, `Settings`). Audio
  plays from the library through Tauri's asset protocol, scoped at login to
  the user's library folder.

Data lives in the app data folder (`cprec.sqlite`). The default library is
`<Music>/Cardputer Sync/<username>`. Host keys are keychain entries named
`cprec-desktop` / `host-key-<user id>-<username>`; deleting one means
re-pairing every device of that user.

Platform notes: Windows needs Bluetooth LE and nothing else (the app only
makes outbound connections). macOS reads the Bluetooth permission text from
`src-tauri/Info.plist`. Linux needs BlueZ and a Secret Service (GNOME Keyring
or KWallet).
