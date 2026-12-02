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
// (sherpa-rs copies its DLLs there), and checks the port is free. The port
// goes to Vite (CPREC_DEV_PORT, read by vite.config.ts) and to Tauri's devUrl
// through a merged config, so both always agree. Other arguments are passed
// to `tauri dev`.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
  console.log(`[app] ${command} ${args.join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", shell: process.platform === "win32", ...options });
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

function ensureModel() {
  const models = path.join(srcTauri, "resources", "models");
  if (existsSync(models) && readdirSync(models).length > 0) return;
  const python = process.platform === "win32" ? "python" : "python3";
  run(python, [path.join(repo, "tools", "fetch_models.py")], { cwd: repo });
}

function ensureBuildDirs() {
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(srcTauri, process.env.CARGO_TARGET_DIR)
    : path.join(srcTauri, "target");
  mkdirSync(path.join(targetDir, "debug", "deps"), { recursive: true });
  if (!process.env.LIBCLANG_PATH && !existsSync(path.join(targetDir, "debug", "build"))) {
    console.warn(
      "[app] First build: sherpa-rs needs libclang. If it fails with \"Unable to find libclang\",\n" +
        "      set LIBCLANG_PATH to a folder with libclang.dll (LLVM, or `pip install libclang --target <dir>`\n" +
        "      gives <dir>/clang/native).",
    );
  }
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
ensureNodeModules();
ensureModel();
ensureBuildDirs();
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
  env: { ...process.env, CPREC_DEV_PORT: String(port) },
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}
