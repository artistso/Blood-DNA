# Architecture

## Layers

1. **bloodtype** — upstream fork. Compiler in `compiler/` (self-hosting,
   written in Blood), std in `std/`, packages in `pkg/`. Sync upstream
   while pre-alpha; cherry-pick our improvements on top.
2. **Blood-DNA** — product layer: pinned toolchain versions, build
   scripts, target matrix, release artifacts. First target:
   android-arm64 (`aarch64-unknown-linux-android28`).
3. **Blood-RNA** — device layer: Android shell app (CodeAssist project),
   runtime bridge, editor/runner. Consumes DNA artifacts.

## Compiler facts (verified 2026-12-26, blood 0.0.24)

- Targets: linux-x64/arm64, macos-arm64, windows experimental,
  wasm32, Apple staticlib, android-arm64 exe/cdylib/dylib.
- Android link needs NDK API 28+: clang, ld.lld, sysroot, crtbegin_so.o.
  Set `ANDROID_NDK_HOME` or `BLOOD_CC`.
- IR emit is host-free; exe/cdylib link is not.
- cdylib/staticlib need `@export` functions in the entry module.
- Incremental check/test: only changed work re-runs.

## Divergence policy

- Improvements that are generic go to bloodtype first.
- Product decisions (defaults, targets, packaging) live here.
- When upstream churn slows or our changes outgrow the fork,
  Blood-DNA absorbs the compiler source and bloodtype freezes.
