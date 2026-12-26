# Roadmap

## v0.1 — proof (done 2026-12-26)
- [x] blood 0.0.24 on VM, hello test/run
- [x] android-arm64 exe linked (91 KB aarch64 PIE)
- [x] Repos scaffolded: bloodtype / Blood-DNA / Blood-RNA

## v0.2 — compiler on tablet
- [ ] Cross-compile the blood compiler itself for android-arm64
- [ ] Blood-RNA shell app in CodeAssist runs it (jniLibs libblood.so)
- [ ] On-device: `blood check`, `blood test`, `blood run` a .blood file

## v0.3 — ours
- [ ] First bloodtype improvement commit (diagnostics or std)
- [ ] Pinned toolchain + reproducible build script
- [ ] Editor support: syntax, LSP wiring in the shell app

## Later
- [ ] Diverge compiler source into Blood-DNA
- [ ] Own std extensions, own targets
- [ ] 1.0 when upstream stabilizes or we stop caring
