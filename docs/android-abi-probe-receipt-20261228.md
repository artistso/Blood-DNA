# Android ABI probe receipt — 2026-12-28

**ESTABLISHED**: 16 independent C link probes matched both Bionic's NDK export
tables and the predicted API availability. All sixteen C compilations passed;
six links succeeded with AArch64 PIE headers and actual dynamic imports;
the ten expected-unavailable links failed specifically with their tested undefined
symbol. No target executable was run. The output artifact contains only raw
symbol listings, probe sources, tool logs, `matrix.tsv`, and `report.json`.

- Probe source: [commit 39c52d7](https://github.com/artistso/Blood-DNA/commit/39c52d7ba2b9bd56e3479480f2fa227349bc830b).
- Standard runner CI: [run 52342355587](https://github.com/artistso/Blood-DNA/actions/runs/52342355587),
  completed successfully December 28, 2026.
- [Raw receipt (91,516-byte ZIP)](https://github.com/artistso/Blood-DNA/actions/runs/52342355587/artifacts/18069022621),
  archive SHA-256 `d07a8e4306b416304a60169270dbd771de2ca97933b49ebb71f5e3f9ddf8d561`.
- NDK r27d SDK revision 27.3.13750724, Linux x86-64 host, AArch64 Android targets.
- Previous full compiler link [failed on the same four symbols](https://github.com/artistso/Blood-DNA/actions/runs/52340201963);
  this test did not rerun that full build.

## Observed export and link results

A ✓ means the symbol was exported by the NDK `libc.so` stub, a separate
cross-link succeeded, and the requested symbol was present as a dynamic import
in the output ELF. A × means the symbol was absent from both `libc.so` and
`libdl.so` stubs and the separate link failed with its specific undefined
symbol. None of the four symbols was exported by `libdl.so` at any tested API.

| Symbol | API 28 | API 29 | API 30 | API 34 |
|---|---:|---:|---:|---:|
| copy_file_range | × | × | × | ✓ |
| getloadavg | × | ✓ | ✓ | ✓ |
| memfd_create | × | × | ✓ | ✓ |
| dlinfo | × | × | × | × |

Primary [Bionic API history](https://android.googlesource.com/platform/bionic/+/HEAD/docs/status.md)
and [public libdl map](https://android.googlesource.com/platform/bionic/+/refs/heads/main/libdl/libdl.map.txt)
agree with the measured result. These are link/SDK availability facts,
not guarantees about Samsung kernel support, app permissions or dynamic linker
behavior on a real device.

## NEW: smallest defensible compiler port architecture

1. Add a compile-time capability selector for Android/Bionic plus API level,
   backed by the existing distinct `TargetOsKind.Android` (avoid changing
   unrelated public OS matches). The
   [present target tag](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/codegen/target_profile.blood#L474-L489)
   intentionally maps Android to Linux, making GNU/Linux-only code reachable.
   Add focused target-lowering/reachability tests before building the compiler.
   Because new intrinsic support is absent from the old seed, bootstrap the
   host compiler with the existing version before compiling code that uses it.
2. Gate copy-file-range availability; preserve the existing
   [typed fallback](https://github.com/anomalyco/blood/blob/v0.0.24/std/sys/fs/os.blood#L1329-L1374)
   that causes a [real 64 KiB streamed copy](https://github.com/anomalyco/blood/blob/v0.0.24/std/sys/fs.blood#L1595-L1607).
   Gate [host load measurement](https://github.com/anomalyco/blood/blob/v0.0.24/std/perf.blood#L616-L628)
   so unavailable data is represented as `None`. Preserve genuine I/O errors;
   no fake success, no fake zero load.
3. Remove Linux x86-64 JIT reachability on Android AArch64; the
   [actual arena](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/dev_x64/arena.blood#L72-L108)
   already refuses non-x86-64 hosts at runtime. Static pruning avoids exposing
   memfd/dual-mapping machinery on an unsupported host. Never weaken W^X.
4. Separate GNU/Linux's in-process LLVM loader from Android. Its
   [dlinfo-based identity check](https://github.com/anomalyco/blood/blob/v0.0.24/compiler/emit/libllvm/os.blood#L246-L271)
   excludes transitive-symbol wrappers and must not silently disappear.
   First candidate should explicitly decline in-process libLLVM on Android,
   route to a trusted external Clang backend only if independently available,
   or fail with a typed diagnostic. A future Android-specific loader must
   demonstrate equivalent pinned-module and symbol ownership guarantees.
5. A compiler-only API 34 experiment removes three missing exports, but not
   `dlinfo`. It does not change the existing API 28 hello proof/Plasma
   contract and does not by itself establish host support. After focused
   compile-time pruning and link tests pass, consider one bounded complete
   self-cross-link; run `--version` and tiny source `check` on controlled
   hardware before attempting native test/run.

No source patch to upstream Blood, issue, pull request, or second full build
has been made. See [probe plan](android-abi-probe-plan.md) for reproducing the
test and further runtime caveats.
