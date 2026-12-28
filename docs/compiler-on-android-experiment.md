# Bounded experimental self-cross-link of upstream Blood

This is a **research-only** CI branch. It neither changes the upstream source
nor claims to deliver a compiler that runs on Android. The proof program's
manifest and runtime packaging contract are separate from this experiment.

## Source and command

- Source: [anomalyco/blood v0.0.24](https://github.com/anomalyco/blood/tree/41b020de0f8213cccfbd1d538d937ca0eb4b9c1a), immutable commit
  `41b020de0f8213cccfbd1d538d937ca0eb4b9c1a`.
- Host seed: published Blood 0.0.24 Linux x86_64 archive pinned by SHA-256
  `e17a873659d8efbc8b772a50fdfda5d4caa34918f03d69b7bbc519028aceda94`.
- NDK: r27d, SDK package `27.3.13750724`. Target:
  `aarch64-unknown-linux-android28`.
- Upstream [root package](https://github.com/anomalyco/blood/blob/v0.0.24/package.blood)
  defines the compiler entry as `blood.drive.main`. The
  [release recipe](https://github.com/anomalyco/blood/blob/v0.0.24/tools/build-linux-compiler-release.sh)
  stages a minimal closure and builds the same entry with an explicit cross
  target. The Android target is cross-compile-only per
  [upstream targets](https://github.com/anomalyco/blood/blob/v0.0.24/docs/targets.md).

The candidate command (not independently known to succeed) is:

```sh
sh upstream-blood/tools/stage-bootstrap-ws.sh /tmp/bootstrap-ws /path/to/upstream-blood
cd /tmp/bootstrap-ws
BLOOD_TOOLCHAIN=local BLOOD_TOOLCHAIN_AUTO=0 BLOOD_STD_STORE=0 \
BLOOD_JOBS=2 BLOOD_THREADS=2 \
blood --db /tmp/compiler-db build --target android-arm64 blood.drive.main -o /tmp/blood-android-arm64-candidate
```

CI uses a public repository standard runner, an 8-minute process timeout and
a 12-minute job timeout. Exit code 124 is a timeout, not evidence of
compiler incompatibility. A known exact compiler error or link error, if
reported, is distinct from a resource/time limit. One attempt only;
no paid runner, retry loop, or source patch.

## Physical device work still required

1. If cross-link and ELF gates pass, preserve candidate bytes, source and
   notices; install via trusted APK native-extraction or an appropriate
   development environment. Android executable storage restrictions prohibit
   treating a writable app cache as arbitrary code-loading authority.
2. Run the installed compiler `--version` inside a test environment with
   explicit writable cache/storage and time/output limits. This is distinct
   from executing the packaged hello proof.
3. Supply a compatible standard-library store; upstream's Linux distribution
   creates it using the new toolchain (`blood build --std-store`), so do not
   assume a host-built store works for this candidate.
4. Attempt `blood check` against a tiny local project with network disabled,
   then `blood test` only in an environment whose executable and permission
   behavior is understood. Native build/run additionally needs a *device-
   compatible* Clang/linker/sysroot, not the NDK's Linux x86_64 host executables.
5. Inspect host detection: upstream
   [std.os.Os](https://github.com/anomalyco/blood/blob/v0.0.24/std/os.blood)
   has no separate Android variant, and
   [host_target_of](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/drive_core/host.blood)
   maps Linux/AArch64 to GNU Linux. The `BLOOD_NATIVE_TARGET=android-arm64`
   override exists, but its behavior on a physical Android host is unproven.
   A targeted host-detection/stdlib/linker port may be required.

The hello proof's v1 16MiB package limit is not assumed suitable for a full
compiler; this experiment uploads diagnostics and, only if static validation
passes and bytes fit a 128MiB artifact cap, the exact candidate with notices.
No external/user supplied binaries, no automatic execution, no runtime release.
All evidence is explicitly labeled as host cross-link work.
