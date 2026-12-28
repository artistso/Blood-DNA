# Android NDK ABI probe (Dec 28, 2026)

This is a static ABI/link test only. No compiler rebuild, emulator, tablet
execution, API bypass or compatibility stubs.

The [prior bounded compiler cross-link](https://github.com/artistso/Blood-DNA/actions/runs/52340201963)
reached the Android AArch64 native linker and failed with four undefined symbols
at API 28: `copy_file_range`, `getloadavg`, `memfd_create`, `dlinfo`.
It took 6:54.42, used 9,125,728 KiB peak RSS and exited 1 (not timeout).
See the [original diagnostic receipt](https://github.com/artistso/Blood-DNA/actions/runs/52340201963/artifacts/18068543883).

## Reproduce on pinned NDK r27d, Linux x86-64

```sh
python3 experiments/android-abi/probe.py --ndk /path/to/ndk/27.3.13750724 --out new-abi-receipt
```

The CI workflow has a five-minute cap. At APIs 28, 29, 30 and 34 it
independently inspects both Bionic stub libraries (`libc.so`, `libdl.so`)
using the NDK's `llvm-readelf`, then separately compiles and links a
C probe for each of the four symbols (16 distinct object/link attempts).
Each probe contains an actual volatile function-pointer relocation;
no system call is made and no generated executable is ever run.
The C manual declarations intentionally bypass header API availability
annotations so an expected missing *link* symbol is not confused with
a front-end error. For successful links the probe checks the AArch64 ET_DYN
header and that the exact requested symbol remains an undefined dynamic import
resolved by the Android loader at run time. For expected unavailable symbols
it requires the explicit undefined-symbol diagnostic, not an arbitrary failure.

The `report.json`, `matrix.tsv`, probe C source and tool logs are uploaded.
Objects and executables are ephemeral, not distributed. Results that disagree
with the primary-source expected matrix cause CI failure.

## Expected availability before testing

| Symbol | API 28 | API 29 | API 30 | API 34 |
|---|---:|---:|---:|---:|
| `copy_file_range` | absent | absent | absent | present |
| `getloadavg` | absent | present | present | present |
| `memfd_create` | absent | absent | present | present |
| `dlinfo` | absent | absent | absent | absent |

Primary references: [Android Bionic API history](https://android.googlesource.com/platform/bionic/+/HEAD/docs/status.md),
[public libdl export map](https://android.googlesource.com/platform/bionic/+/refs/heads/main/libdl/libdl.map.txt),
and [copy_file_range declaration with API 34 guard](https://android.googlesource.com/platform/bionic/+/main/libc/include/unistd.h).

## Recommendations (not implemented by this audit)

- Upstream internally distinguishes Android's Bionic profile but
  [maps Android to Linux's public OS tag](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/codegen/target_profile.blood#L474-L489).
  Introduce a narrowly scoped compile-time libc/platform capability query
  rather than changing all public OS enum values. Test lowering and
  reachability pruning for Android, GNU Linux, and Darwin first.
- Preserve [copy_file_range's existing unsupported result](https://github.com/anomalyco/blood/blob/v0.0.24/std/sys/fs/os.blood#L1329-L1374),
  which causes the caller to [actually stream input/output bytes](https://github.com/anomalyco/blood/blob/v0.0.24/std/sys/fs.blood#L1595-L1607);
  below Android API 34 use that real fallback, keeping I/O error semantics.
- [host_loadavg_1m](https://github.com/anomalyco/blood/blob/v0.0.24/std/perf.blood#L616-L628)
  already represents unavailable load as an option. Below API 29 report
  unavailable, never invent a numeric result.
- [Linux x86-64 JIT arena](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/dev_x64/arena.blood#L72-L108)
  expressly requires x86-64; compile it out of Android AArch64 targets.
  Do not weaken W^X or replace memfd with a fabricated result.
- [libLLVM module ownership validation](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/emit/libllvm/os.blood#L246-L271)
  relies on glibc `dlinfo(RTLD_DI_LINKMAP)` to distinguish a requested
  handle's own exports from transitive dependency symbols. An Android-native
  backend needs an independently tested equivalent identity guarantee;
  `dladdr` alone is insufficient. Initially disable in-process libLLVM
  at compile time on Android (explicit unsupported result), preserving
  trusted external-Clang fallback where the environment actually supports it.
- A compiler-only API 34 target could remove three symbol absences but
  doesn't solve `dlinfo` and must not silently change Plasma or the
  demo program's API 28 contract. Host-side release bootstrap with the
  existing compiler is needed before introducing new intrinsics that a
  previous seed cannot understand.

No upstream issue/PR is submitted. Device-level linker namespace behavior,
library identity, permissions, cache/storage, executable storage restrictions,
AArch64 host target selection, and a device-compatible compiler/linker/std-store
still require independent validation before any compiler is called runnable
on Android.
