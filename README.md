# Blood-DNA

The compiler. Blood-DNA is where the Blood language becomes ours:
our distribution, our targets, our improvements, eventually our own
compiler diverged from upstream.

## The three repos

- **bloodtype** — fork of [anomalyco/blood](https://github.com/anomalyco/blood)
  (MIT). Upstream-tracking. Improvements land there first while upstream
  is pre-alpha and churning.
- **Blood-DNA** (this repo) — the compiler product. Source of truth.
  DNA generates.
- **Blood-RNA** — the transcription layer. Android runtime bridge,
  editor/runner, extensions. RNA carries DNA output onto the device
  and executes it.

## Status

Scaffold, 2026-12-26. Proven on Atlas's VM with blood 0.0.24:

- `blood new hello` → `blood test` 1/1 → `blood run` prints
  `hello from hello`
- `blood build --target android-arm64` (NDK r27d) → 91 KB aarch64
  PIE ELF, interpreter `/system/bin/linker64`, in 6.6 s
- `--emit ir` for android-arm64 works host-free (32 shards, 3.3 MB)
- `--emit cdylib` requires `@export` functions

Blood upstream is early pre-alpha: no backward compatibility before
1.0, ownership checker has known gaps, crypto/TLS unaudited. Not
production. We build on it anyway, eyes open.

## Build the proof

This is an upstream Blood compiler distribution/integration milestone, not a new
compiler implementation or evidence of on-device compilation. On Linux x86-64,
use [Blood v0.0.24](https://github.com/anomalyco/blood/releases/tag/v0.0.24)
and [Android NDK r27d (27.3.13750724)](https://developer.android.com/ndk/downloads).
The GitHub Actions workflow pins the release archive SHA-256. Set the path to
your installed toolchain and NDK before running:

```sh
export PATH="/path/to/blood-0.0.24:$PATH"
export ANDROID_NDK_HOME=/path/to/android-ndk-r27d
scripts/build-android-hello.sh
```

A fresh output directory is required (default `out/android-arm64`; optional first
argument overrides it). Unit tests run, compiler and NDK versions are checked,
and the package is validated structurally as an AArch64 Android PIE executable.
Exact versions are pinned; bit-for-bit reproducibility has not been established.

See [DNA → RNA package contract](docs/artifact-contract.md) for manifest, APK
placement, trust boundary and acceptance criteria. The artifact is not a JNI
library and neither the ELF verification nor successful cross-compilation proves
it runs on a physical tablet.

## Direction

1. android-arm64 first: compiler binary that runs on the tablet.
2. CodeAssist integration via Blood-RNA shell app.
3. Diverge: our diagnostics, our std extensions, our targets.
4. Eventually: Blood-DNA is the compiler, bloodtype is history.

MIT. Upstream Blood is MIT, Copyright (c) 2026 Anomaly. See NOTICE.md.
