# RCA: desktop build warnings (`unreachable_code`, `deprecated`)

Seen on 2026-12-03 building `desktop/src-tauri` (`cprec-desktop` lib) with
rustc 1.100.0 (2026-11-09), tower-http 0.6.11. The build succeeds and the app
runs; there are only two warnings and neither changes how the app behaves.

```
warning: unreachable call
   --> src/agent_mcp.rs:487:57
warning: use of deprecated method `std::sync::atomic::Atomic::<u32>::fetch_update`: renamed to `try_update`
   --> src/mic_record.rs:283:30
```

---

## 1. `unreachable call` in `src/agent_mcp.rs` (`download`)

### Root cause

```rust
match tower_http::services::ServeFile::new_with_mime(&path, &"audio/wav".parse().unwrap()).oneshot(req).await {
    Ok(resp) => resp.map(Body::new),
    Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
}
```

`ServeFile` implements `tower::Service` with `Error = std::convert::Infallible`.
I/O problems such as a missing or unreadable file never come back as `Err`.
ServeFile turns them into `Ok` responses (404, 500 and so on). `Infallible` has
no values, so the compiler knows the `Err(e)` arm can't run and flags
`e.to_string()` as unreachable. The handler was written as if `ServeFile` could
fail with an error value, and it can't.

### Impact

None at run time. Error handling is unchanged: file errors already reach the
client as HTTP status codes from `ServeFile`. The only effect is the warning.

### Fix

State that the `Err` case is impossible. If tower-http ever changes the error
type to one that can occur, this line stops compiling, so the change can't slip
through unnoticed.

```diff
--- a/desktop/src-tauri/src/agent_mcp.rs
+++ b/desktop/src-tauri/src/agent_mcp.rs
@@ async fn download(State(core): State<Arc<AgentCore>>, UrlPath(ticket): UrlPath<String>, req: Request) -> Response {
     match tower_http::services::ServeFile::new_with_mime(&path, &"audio/wav".parse().unwrap()).oneshot(req).await {
         Ok(resp) => resp.map(Body::new),
-        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
+        // ServeFile's error type is Infallible: file errors arrive as Ok(404/500) responses.
+        Err(never) => match never {},
     }
 }
```

The fix works on every Rust version.

---

## 2. Deprecated `fetch_update` in `src/mic_record.rs` (peak meter)

### Root cause

```rust
let _ = peak.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
    (max > f32::from_bits(old)).then_some(max.to_bits())
});
```

The standard library renamed `Atomic*::fetch_update` to `try_update` "for
consistency" (the new name matches the `update` / `try_update` pair), and newer
toolchains mark the old name `#[deprecated]`. The code didn't change; the
toolchain did. The build machine has a newer rustc than the one the code was
written on, so the warning shows up only there.

### Impact

None. The two methods have the same semantics.

`src/sync.rs:468` and `src/sync.rs:485` use `fetch_update` too, but only inside
`#[cfg(test)] mod tests` (`FakeDevice`). They don't warn in a normal build. They
do warn under `cargo test` on a new toolchain.

### Fix

Pick an option based on the toolchain on the source machine (`rustc --version`):

**Option A: the source machine's rustc also shows this warning.** Rename the
call:

```diff
--- a/desktop/src-tauri/src/mic_record.rs
+++ b/desktop/src-tauri/src/mic_record.rs
@@
-                let _ = peak.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
+                let _ = peak.try_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
                     (max > f32::from_bits(old)).then_some(max.to_bits())
                 });
```

Do the same in `src/sync.rs` lines 468 and 485 (`.fetch_update(` →
`.try_update(`) so `cargo test` stays clean.

Only use this option if every machine and CI runner that builds the app has a
toolchain where `try_update` is stable. On an older rustc it fails with "no
method named `try_update`". `Cargo.toml` has no `rust-version`, and CI uses
whatever stable it installs.

**Option B: the source machine's rustc is older (no warning there).** Keep
`fetch_update` and silence the warning only where it fires, so every toolchain
builds:

```diff
--- a/desktop/src-tauri/src/mic_record.rs
+++ b/desktop/src-tauri/src/mic_record.rs
@@
+                // Renamed to try_update in newer std; keep the old name so older toolchains build.
+                #[allow(deprecated)]
                 let _ = peak.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |old| {
                     (max > f32::from_bits(old)).then_some(max.to_bits())
                 });
```

Optionally add the same `#[allow(deprecated)]` to the two `let drop = ...` /
`let bad = ...` statements in `src/sync.rs`.

**Recommendation:** use Option B now, because it builds everywhere. Switch to
Option A once all build machines and CI run the newer toolchain.

**Resolution (2026-12-03):** the Windows dev machine was updated from rustc
1.97.1 to 1.100.1 to match the Mac, and Option A was applied (`try_update` in
`mic_record.rs` and both `sync.rs` call sites). Builds now need a rustc recent
enough to have `try_update` (1.100 works); run `rustup update stable` on an
older machine.

---

## Verify

From `desktop/src-tauri`:

```sh
cargo build 2>&1 | grep -E "^warning|^error"     # expect no cprec-desktop warnings
cargo test                                         # sync / agent tests still pass
```

If `tauri dev` is running, use `CARGO_TARGET_DIR=target-test cargo test` so the
two builds don't fight over the target-dir lock.
