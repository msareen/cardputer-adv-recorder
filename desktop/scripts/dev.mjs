#!/usr/bin/env node
// One command to run the desktop app in development:
//
//   npm run app                       # port 1420
//   npm run app -- --port 1430        # another port (also: CPREC_DEV_PORT=1430)
//   npm run app -- --sample           # demo data (src-tauri/sample.tauri.json)
//   npm --prefix desktop run app      # same, from the repo root
//
// Before `tauri dev` it installs npm packages when they are missing or stale,
// fetches the bundled speech model if absent, creates target/debug/deps
// (sherpa-rs copies its DLLs there), finds libclang for sherpa-rs's bindgen
// (installing it with pip when none is installed), and checks the port is
// free. Tools it cannot install (Rust, Xcode tools, Linux dev packages) stop
// it with the command that installs them. Windows, macOS and Linux. The port
// goes to Vite (CPREC_DEV_PORT, read by vite.config.ts) and to Tauri's devUrl
// through a merged config, so both always agree. Other arguments are passed
// to `tauri dev`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repo = path.resolve(desktop, "..");
const srcTauri = path.join(desktop, "src-tauri");

function fail(message) {
  console.error(`\n[app] ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  // `npm run app --port 1430` (no `--`) reaches us as npm_config_port.
  let port = process.env.CPREC_DEV_PORT ?? process.env.npm_config_port ?? "1420";
  let sample = false;
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--port" || arg === "-p") {
      port = argv[++i];
    } else if (arg.startsWith("--port=")) {
      port = arg.slice("--port=".length);
    } else if (arg === "--sample") {
      sample = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: npm run app -- [--port N] [--sample] [extra tauri dev arguments]");
      process.exit(0);
    } else {
      rest.push(arg);
    }
  }
  const number = Number(port);
  // Vite's HMR uses port + 1 when TAURI_DEV_HOST is set.
  if (!Number.isInteger(number) || number < 1024 || number > 65534) {
    fail(`Invalid port "${port}": use a number from 1024 to 65534.`);
  }
  return { port: number, sample, rest };
}

function run(command, args, options = {}) {
  // The shell (needed for npm.cmd on Windows) splits on spaces, so quote
  // arguments such as paths under "C:\Users\First Last".
  const quoted = args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg));
  console.log(`[app] ${command} ${quoted.join(" ")}`);
  const result = spawnSync(command, quoted, { stdio: "inherit", shell: true, ...options });
  if (result.status !== 0) fail(`${command} ${args.join(" ")} failed.`);
}

function ensureNodeModules() {
  const marker = path.join(desktop, "node_modules", ".package-lock.json");
  const lock = path.join(desktop, "package-lock.json");
  const stale =
    !existsSync(marker) ||
    statSync(path.join(desktop, "package.json")).mtimeMs > statSync(marker).mtimeMs ||
    (existsSync(lock) && statSync(lock).mtimeMs > statSync(marker).mtimeMs);
  if (stale) run("npm", ["install"], { cwd: desktop });
}

// Output of a command, or null if it is missing or fails. No shell, so
// paths with spaces need no quoting.
function capture(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
}

// Python 3 for the model fetch and the libclang fallback: python3 on macOS
// and Linux, python or the py launcher on Windows (where python3 may be the
// Microsoft Store stub, which fails --version).
let pythonCommand;
function python() {
  if (pythonCommand) return pythonCommand;
  const candidates =
    process.platform === "win32"
      ? [["python", []], ["py", ["-3"]], ["python3", []]]
      : [["python3", []], ["python", []]];
  for (const [command, pre] of candidates) {
    const version = capture(command, [...pre, "--version"]);
    if (version && /Python 3\./.test(version)) return (pythonCommand = [command, pre]);
  }
  fail("Python 3 not found (needed for the speech model and libclang). Install it from https://www.python.org/downloads/.");
}

function runPython(args, options) {
  const [command, pre] = python();
  run(command, [...pre, ...args], options);
}

// Warns up front when rustc is older than Cargo.toml's rust-version (the
// single source for the minimum), instead of letting cargo stop later.
function checkRustVersion() {
  const toml = readFileSync(path.join(srcTauri, "Cargo.toml"), "utf8");
  const wanted = toml.match(/^rust-version\s*=\s*"([^"]+)"/m)?.[1];
  const found = capture("rustc", ["--version"])?.match(/^rustc (\d+(?:\.\d+)*)/)?.[1];
  if (!wanted || !found) return;
  const parts = (v) => v.split(".").map(Number);
  const [a, b] = [parts(found), parts(wanted)];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff > 0) return;
    if (diff < 0) {
      console.warn(
        `\n[app] WARNING: rustc ${found} is older than the ${wanted} this app needs (rust-version in src-tauri/Cargo.toml).\n` +
          "      The build will fail. Update it with: rustup update stable\n",
      );
      return;
    }
  }
}

// Tools `tauri dev` needs that npm cannot install. Stops with the command
// that fixes each one, before a long build fails less clearly.
function checkPrerequisites() {
  if (!capture("cargo", ["--version"])) {
    fail("Rust (cargo) not found. Install it from https://rustup.rs, then open a new terminal.");
  }
  checkRustVersion();
  if (process.platform === "darwin" && !capture("xcode-select", ["-p"])) {
    fail("Xcode Command Line Tools not found (C compiler and libclang). Run: xcode-select --install");
  }
  if (process.platform === "linux") {
    // Tauri's webview and tray, BLE (BlueZ over D-Bus) and the microphone (ALSA).
    const packages = {
      "webkit2gtk-4.1": "libwebkit2gtk-4.1-dev",
      "ayatana-appindicator3-0.1|appindicator3-0.1": "libayatana-appindicator3-dev",
      "librsvg-2.0": "librsvg2-dev",
      "dbus-1": "libdbus-1-dev",
      alsa: "libasound2-dev",
    };
    const apt = (list) =>
      `On Debian/Ubuntu: sudo apt install ${list.join(" ")}\n` +
      "      (other distributions: the matching -devel packages, see https://v2.tauri.app/start/prerequisites/)";
    if (!capture("pkg-config", ["--version"])) {
      fail(`pkg-config not found. ${apt(["pkg-config", "build-essential", ...Object.values(packages)])}`);
    }
    const missing = Object.entries(packages)
      .filter(([modules]) => !modules.split("|").some((m) => capture("pkg-config", ["--exists", m]) !== null))
      .map(([, pkg]) => pkg);
    if (missing.length) fail(`Missing system libraries for the desktop app. ${apt(missing)}`);
  }
}

function ensureModel() {
  const models = path.join(srcTauri, "resources", "models");
  if (existsSync(models) && readdirSync(models).length > 0) return;
  runPython([path.join(repo, "tools", "fetch_models.py")], { cwd: repo });
}

function ensureBuildDirs() {
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(srcTauri, process.env.CARGO_TARGET_DIR)
    : path.join(srcTauri, "target");
  mkdirSync(path.join(targetDir, "debug", "deps"), { recursive: true });
}

// The per-user cache for what this script installs.
function cacheDir() {
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA ?? os.homedir(), "cprec-dev");
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "cprec-dev");
  return path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "cprec-dev");
}

// Does `dir` hold a libclang that clang-sys (bindgen) loads?
function hasLibclang(dir) {
  let names;
  try {
    names = dir ? readdirSync(dir) : [];
  } catch {
    return false;
  }
  const pattern =
    process.platform === "win32"
      ? /^(lib)?clang\.dll$/i
      : process.platform === "darwin"
        ? /^libclang\.dylib$/
        : /^libclang(-\d+(\.\d+)*)?\.so(\.\d+)*$/;
  return names.some((n) => pattern.test(n));
}

function subdirs(dir, pattern) {
  try {
    return readdirSync(dir)
      .filter((n) => pattern.test(n))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

// Folders where an installed libclang usually is, newest LLVM first.
function libclangCandidates() {
  if (process.platform === "win32") {
    const list = [path.join(process.env.ProgramFiles ?? "C:\\Program Files", "LLVM", "bin")];
    for (const root of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (!root) continue;
      for (const year of subdirs(path.join(root, "Microsoft Visual Studio"), /^\d{4}$/)) {
        for (const edition of subdirs(year, /./)) {
          list.push(path.join(edition, "VC", "Tools", "Llvm", "x64", "bin"));
        }
      }
    }
    return list;
  }
  if (process.platform === "darwin") {
    const developer = capture("xcode-select", ["-p"]);
    return [
      developer && path.join(developer, "usr", "lib"), // Command Line Tools
      developer && path.join(developer, "Toolchains", "XcodeDefault.xctoolchain", "usr", "lib"), // Xcode.app
      "/Library/Developer/CommandLineTools/usr/lib",
      "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib",
      "/opt/homebrew/opt/llvm/lib",
      "/usr/local/opt/llvm/lib",
    ];
  }
  return [
    capture("llvm-config", ["--libdir"]),
    ...subdirs("/usr/lib", /^llvm-\d+$/).map((d) => path.join(d, "lib")),
    ...subdirs("/usr/lib64", /^llvm\d*$/).map((d) => path.join(d, "lib")),
    "/usr/lib/x86_64-linux-gnu",
    "/usr/lib/aarch64-linux-gnu",
    "/usr/lib64",
    "/usr/lib",
    "/usr/local/lib",
  ];
}

// sherpa-rs runs bindgen, which loads libclang at build time. Uses
// LIBCLANG_PATH if set, else an installed one (LLVM or Visual Studio on
// Windows, Xcode tools or Homebrew LLVM on macOS, the distribution's on
// Linux), else installs the `libclang` pip package once into the per-user
// cache. Returns the folder to pass on as LIBCLANG_PATH.
function findLibclang() {
  if (process.env.LIBCLANG_PATH) return process.env.LIBCLANG_PATH;
  const cache = path.join(cacheDir(), "libclang");
  const cached = path.join(cache, "clang", "native");
  const found = [...libclangCandidates(), cached].find(hasLibclang);
  if (found) return found;

  const hint =
    process.platform === "win32"
      ? "Install LLVM (https://github.com/llvm/llvm-project/releases)"
      : process.platform === "darwin"
        ? "Run xcode-select --install, or brew install llvm"
        : "Install libclang (Debian/Ubuntu: sudo apt install libclang-dev; Fedora: sudo dnf install clang-devel)";
  console.log(`[app] libclang not found (sherpa-rs needs it); installing the libclang pip package into ${cache}`);
  const [command, pre] = python();
  const args = [...pre, "-m", "pip", "install", "--disable-pip-version-check", "--quiet", "--upgrade", "libclang", "--target", cache];
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0 || !hasLibclang(cached)) {
    fail(`Could not install libclang with pip. ${hint}, or set LIBCLANG_PATH to a folder that has it.`);
  }
  return cached;
}

function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, "localhost");
  });
}

const { port, sample, rest } = parseArgs(process.argv.slice(2));
checkPrerequisites();
ensureNodeModules();
ensureModel();
ensureBuildDirs();
const libclang = findLibclang();
if (!(await portFree(port))) {
  fail(`Port ${port} is in use (an earlier \`tauri dev\` or Vite?). Stop it or pick another: npm run app -- --port ${port + 10}`);
}

// Tauri merges --config files in order; this one only moves the dev URL.
const portConfig = path.join(os.tmpdir(), `cprec-dev-port-${port}.json`);
writeFileSync(portConfig, JSON.stringify({ build: { devUrl: `http://localhost:${port}` } }));
const configs = [];
if (sample) configs.push("--config", path.join(srcTauri, "sample.tauri.json"));
configs.push("--config", portConfig);

const tauri = path.join(desktop, "node_modules", "@tauri-apps", "cli", "tauri.js");
console.log(`[app] tauri dev on http://localhost:${port}${sample ? " (sample data)" : ""}`);
const child = spawn(process.execPath, [tauri, "dev", ...configs, ...rest], {
  cwd: desktop,
  stdio: "inherit",
  env: {
    ...process.env,
    CPREC_DEV_PORT: String(port),
    ...(libclang ? { LIBCLANG_PATH: libclang } : {}),
  },
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
