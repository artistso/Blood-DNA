# Architecture

## Layout

```
src/
  cli.ts               argument parsing, commands, exit codes
  common/
    span.ts            byte spans, line/column, diagnostics
    diag.ts            Diagnostic, Code, severity, rendering
  lexer/
    tokens.ts          Tok, Keyword, Punct, ... token model
    lexer.ts           byte scanner → LexToken stream
    string_scan.ts     string/bytes/cstr/char literal scanning + interpolation holes
  ast/
    ast.ts             node definitions
    print.ts           AST printer (round-trip testing)
  parser/
    parser.ts          recursive-descent + Pratt expression parser
    items.ts           definitions
    expr.ts            expressions, closures, calls
    pat.ts             patterns
    type.ts            types
  ingest/              files → modules, namespaces, item tables
  resolve/             name resolution
  check/               types, traits, effects, ownership
  ir/                  lowered IR
  codegen/             C emitter
  runtime/             C runtime sources (vec.c, str.c, ...)
test/                  vitest suites (golden + negative)
examples/              .blood programs the compiler must accept
```

## Lexical model

Blood is **newline sensitive**: a statement may end at a line break, and `;` is optional.
Every token therefore carries:

- `kind` (keyword / expr-head / type-head / context / punct / word / number / quoted /
  bytes / cstr / char / doc / pin / end),
- `text` (exact source spelling; empty for fixed tokens unless requested),
- `span` (byte `lo`/`hi` into the file),
- `newline` (a line break precedes this token).

Whitespace and `//` line comments are trivia. `///` (and `////`) are **doc** tokens, never
comments. `/* */` is refused. `#` is refused outside a pin (`@#hex`). `::` is refused; the
canonical path separator is `.`.

### Token vocabulary

Keywords: `_ namespace priv fn struct enum const test requires ensures view mut move let if
else match loop for recur continue while return break region self Self true false`

Expression heads: `assert fail try provide scope fork all race quote race_ok with_timeout`

Type heads: `dyn buf simd String Substring`

Context words: `is as in where from needs fails catch extern service layer bundle default
trait impl type linear defer copy errdefer shareable pub prop`

Punctuation: `@ $$ ? ( ) { } [ ] , ; : . = < > + - * / % & | ^ ! ~ .. ... -> => == != <= >=
<< >> && || ??`

Scalar type names (`u8`..`u64`, `i8`..`i64`, `f16`..`f64`, `bool`, `str`) are ordinary
words that name types in type position, not reserved words.

### Literals

- decimal / `0x` / `0o` / `0b`, `_` digit separators, optional integer suffix (`u8`..`u64`,
  `i8`..`i64`), floats need `f32`/`f64` when a fraction or exponent is present.
- `"..."` with escapes (`\n \r \t \0 \' \" \\ \xHH \u{...}`) and `$name` / `${expr}`
  interpolation; `$$` is a literal dollar; `r"..."` / `r#"..."#` raw; `"""..."""` block.
- `'c'` char (one Unicode scalar or escape), `b"..."` byte array, `c"..."` C string.

## AST

See `src/ast/ast.ts`. Nodes are plain discriminated unions with a `span`. Every name keeps
its source spelling; resolution produces a separate `NodeId`/`DefId` mapping rather than
mutating the AST.

## Runtime strategy (M8)

Emit C that includes a small runtime (`src/runtime/blood_rt.h/.c`):

- `str`: 24-byte value, ≤23 bytes inline, else `{ptr,len}` (owned).
- `Vec<T>`: `{T* ptr, u64 len, u64 cap}` with an arena/fast path.
- `Option<T>` / `Result<T,E>`: tagged unions.
- Errors: `blood_fail` longjmp/return-based propagation, with the `fails` row as an enum.
- No GC: ownership lowering inserts frees; `Copy` types are passed by value.

The emitter targets C11 and the host C compiler. WASM comes later via a `wasm32` target
and a WASM runtime.

## Conventions

- TypeScript strict mode. No `any` in the front end (diagnostics carry strings, not objects).
- Every phase is a pure function over immutable inputs plus a diagnostics sink.
- Errors are values: phases return `{ ok, value, diags }` and never throw for user errors.
- Tests: golden `.blood` fixtures under `test/fixtures/` with `.tokens/` or `.ast/` snapshots.
