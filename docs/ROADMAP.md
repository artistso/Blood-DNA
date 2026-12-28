# Blood-DNA roadmap

A clean-room compiler for the [Blood language](https://github.com/artistso/bloodtype),
written in TypeScript, emitting C, compiled with the system C compiler (`gcc`/`clang`).

The reference repository is used **only** as the language specification (grammar, types,
ownership rules, diagnostics). No reference code is copied; the implementation here is new.

## Pipeline

```
.blood source
  → lex        tokens (newline-sensitive, doc routing)
  → parse      AST
  → ingest     files → packages/namespaces, item collection, visibility
  → resolve    name resolution, paths, prelude, generics, traits
  → check      types, effects (needs/fails), ownership (16 rules), contracts
  → ir         lowered, ownership-annotated, backend-neutral IR
  → codegen    C source
  → link       cc → native executable
```

## Phases

| Phase | Goal | Status |
| --- | --- | --- |
| **M0** | Repo scaffold, spec extraction, grammar notes | ✅ |
| **M1** | Lexer: tokens, numbers, strings (interpolation, raw, block, bytes, C strings, chars), doc comments, pins, diagnostics | ✅ |
| **M2** | Parser: items, types, expressions (Pratt), patterns, closures, statements | 🚧 |
| **M3** | Ingest + resolve: packages, namespaces, visibility, name/path resolution, prelude | 🚧 |
| **M4** | Type checker: inference, generics, traits/impls, enum/struct layout, `derive` | 🚧 |
| **M5** | Effects: `needs`/`fails`/`provide`/layers, `?`, `??`, `catch`, contracts | ⬜ |
| **M6** | Ownership checker: the 16 rules, views, moves, borrows, affine/linear/Copy | ⬜ |
| **M7** | IR + ownership lowering | ⬜ |
| **M8** | C runtime (`Vec`, `Option`, `Result`, `str`, `Map`, slices, errors) + C emitter | ⬜ |
| **M9** | CLI: `blood-dna check`, `build`, `run`, `test`, diagnostics, exit codes | ⬜ |
| **M10** | Comptime, `@derive` expansion, closures lowering, concurrency, WASM target | ⬜ |

## Milestone definition of done

- **M1**: every token class in `docs/ARCHITECTURE.md` lexes; golden tests over the reference
  corpus' token shapes; errors carry byte offsets and line/column.
- **M2**: parses the examples in `examples/` (hand-written corpus mirroring Blood's forms);
  AST round-trips through a printer that re-parses to the same tree.
- **M3–M6**: `blood-dna check` accepts the `examples/` corpus and rejects a curated set of
  negative cases (from `skills/blood/references/{language,traps,errors}.md`).
- **M8**: `blood-dna build examples/hello.blood` produces a native binary that runs.
- **M9**: `blood-dna test` runs `test "..." { assert ... }` blocks with failure diffs.

## Non-goals for now

- Self-hosting (Blood written in Blood) — this implementation is TypeScript until M10+.
- Matching the reference's 3.6M-line stdlib. We grow a small standard library in C/Blood as needed.
- Incremental store caching, LSP, property-based testing, model checking: after the core works.
