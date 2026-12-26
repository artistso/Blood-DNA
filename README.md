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

```sh
curl -fsSLO https://github.com/anomalyco/blood/raw/HEAD/tools/install/install.sh
sh install.sh
export PATH="$HOME/.blood/bin:$PATH"
export ANDROID_NDK_HOME=/path/to/android-ndk-r27d   # API 28+
scripts/build-android-hello.sh
```

## Direction

1. android-arm64 first: compiler binary that runs on the tablet.
2. CodeAssist integration via Blood-RNA shell app.
3. Diverge: our diagnostics, our std extensions, our targets.
4. Eventually: Blood-DNA is the compiler, bloodtype is history.

MIT. Upstream Blood is MIT, Copyright (c) 2026 Anomaly. See NOTICE.md.
