import { describe, expect, it } from "vitest";
import { SourceFile } from "../src/common/span.js";
import { lex } from "../src/lexer/lexer.js";
import { tokName, type LexToken, type Tok } from "../src/lexer/tokens.js";

function lexAll(src: string): LexToken[] {
  const { tokens, diags } = lex(new SourceFile("test.blood", src));
  expect(diags).toEqual([]);
  return tokens;
}

function lexErr(src: string): string {
  const { diags } = lex(new SourceFile("test.blood", src));
  expect(diags.length).toBeGreaterThan(0);
  return diags[0].message;
}

/** Compact rendering of a token stream for golden assertions. */
function show(tokens: LexToken[]): string {
  return tokens
    .map((t) => {
      const tok: Tok = t.tok;
      let s: string;
      switch (tok.kind) {
        case "keyword": s = `kw(${tok.kw})`; break;
        case "exprHead": s = `head(${tok.kw})`; break;
        case "typeHead": s = `tyhead(${tok.kw})`; break;
        case "context": s = `ctx(${tok.kw})`; break;
        case "punct": s = `p(${tok.p})`; break;
        case "word": s = `w(${tok.name})`; break;
        case "number": s = `n(${tok.num.raw})`; break;
        case "quoted": s = `s(${tok.parts.map(partShow).join("|")})`; break;
        case "bytes": s = `b(${Array.from(tok.bytes).join(",")})`; break;
        case "cstr": s = `c(${JSON.stringify(tok.value)})`; break;
        case "char": s = `ch(${JSON.stringify(tok.value)})`; break;
        case "doc": s = `doc(${JSON.stringify(tok.text)})`; break;
        case "pin": s = `pin(${tok.hex})`; break;
        case "end": s = "end"; break;
      }
      return t.newline ? `⏎${s}` : s;
    })
    .join(" ");
}

function partShow(p: LexToken["tok"] extends never ? never : import("../src/lexer/tokens.js").StringPart): string {
  switch (p.kind) {
    case "text": return JSON.stringify(p.value);
    case "name": return `$${p.name}`;
    case "hole": return `\${${show(p.tokens)}}`;
  }
}

describe("words and fixed tables", () => {
  it("classifies keywords, heads, and context words", () => {
    expect(show(lexAll("fn let mut move view if else match loop for while return break"))).toBe(
      "kw(fn) kw(let) kw(mut) kw(move) kw(view) kw(if) kw(else) kw(match) kw(loop) kw(for) kw(while) kw(return) kw(break) end",
    );
    expect(show(lexAll("assert fail try provide scope fork all race quote race_ok with_timeout"))).toBe(
      "head(assert) head(fail) head(try) head(provide) head(scope) head(fork) head(all) head(race) head(quote) head(race_ok) head(with_timeout) end",
    );
    expect(show(lexAll("dyn buf simd String Substring"))).toBe(
      "tyhead(dyn) tyhead(buf) tyhead(simd) tyhead(String) tyhead(Substring) end",
    );
    expect(show(lexAll("is as in where from needs fails catch extern pub prop"))).toBe(
      "ctx(is) ctx(as) ctx(in) ctx(where) ctx(from) ctx(needs) ctx(fails) ctx(catch) ctx(extern) ctx(pub) ctx(prop) end",
    );
  });

  it("keeps scalar names and ordinary words as words", () => {
    expect(show(lexAll("u8 u64 i32 f64 bool str hello _foo _"))).toBe(
      "w(u8) w(u64) w(i32) w(f64) w(bool) w(str) w(hello) w(_foo) kw(_) end",
    );
  });

  it("distinguishes self and Self", () => {
    expect(show(lexAll("self Self"))).toBe("kw(self) kw(Self) end");
  });

  it("reads raw identifiers r#name as words", () => {
    expect(show(lexAll("r#fn r#type"))).toBe("w(fn) w(type) end");
  });
});

describe("punctuation", () => {
  it("lexes multi-character operators", () => {
    expect(show(lexAll(".. ... -> => == != <= >= << >> && || ??"))).toBe(
      "p(..) p(...) p(->) p(=>) p(==) p(!=) p(<=) p(>=) p(<<) p(>>) p(&&) p(||) p(??) end",
    );
  });

  it("lexes single-character punctuation", () => {
    expect(show(lexAll("@ ? ( ) { } [ ] , ; : . = < > + - * / % & | ^ ! ~"))).toBe(
      "p(@) p(?) p(() p()) p({) p(}) p([) p(]) p(,) p(;) p(:) p(.) p(=) p(<) p(>) p(+) p(-) p(*) p(/) p(%) p(&) p(|) p(^) p(!) p(~) end",
    );
  });

  it("refuses :: but allows turbofish ::<", () => {
    expect(lexErr("a::b")).toContain("dot path separator");
    expect(show(lexAll("a::<T>"))).toBe("w(a) p(:) p(:) p(<) w(T) p(>) end");
  });

  it("refuses block comments and #", () => {
    expect(lexErr("/* hi */")).toContain("no `/*` block comments");
    expect(lexErr("#[derive]")).toContain("not `#[...]`");
    expect(lexErr("# hi")).toContain("starts no Blood token");
  });
});

describe("comments, docs, newlines", () => {
  it("skips line comments and tracks newlines", () => {
    expect(show(lexAll("let x = 1 // note\nlet y = 2"))).toBe(
      "kw(let) w(x) p(=) n(1) ⏎kw(let) w(y) p(=) n(2) end",
    );
  });

  it("routes /// to doc tokens", () => {
    expect(show(lexAll("/// hello\nfn f()"))).toBe(
      'doc("hello") ⏎kw(fn) w(f) p(() p()) end',
    );
    // A 4th slash is doc text (the docs stage strips `///` plus one space).
    expect(show(lexAll("//// four\nfn f()"))).toBe(
      'doc("/ four") ⏎kw(fn) w(f) p(() p()) end',
    );
  });

  it("requires docs to start their own line and have a target", () => {
    expect(lexErr("let x = 1 /// d")).toContain("own line");
    expect(lexErr("/// d")).toContain("no target");
    expect(lexErr("fn f() {}\n/// d")).toContain("no target");
    // A doc on the first line of the file is fine without a preceding break.
    expect(show(lexAll("/// d\nfn f()"))).toBe('doc("d") ⏎kw(fn) w(f) p(() p()) end');
  });

  it("skips a BOM and shebang", () => {
    expect(show(lexAll("﻿fn f()"))).toBe("kw(fn) w(f) p(() p()) end");
    expect(show(lexAll("#!/usr/bin/env blood\nfn f()"))).toBe(
      "⏎kw(fn) w(f) p(() p()) end",
    );
  });

  it("refuses a mid-file BOM", () => {
    expect(lexErr("fn f() ﻿")).toContain("BOM");
  });
});

describe("numbers", () => {
  it("lexes decimal integers with suffixes and underscores", () => {
    expect(show(lexAll("42 1_000 255u8 0xFF 0o17 0b101"))).toBe(
      "n(42) n(1_000) n(255u8) n(0xFF) n(0o17) n(0b101) end",
    );
  });

  it("lexes floats with f32/f64 suffixes", () => {
    expect(show(lexAll("1.5f64 1e3f32 1.2_f64 1e-3_f32 1f32"))).toBe(
      "n(1.5f64) n(1e3f32) n(1.2_f64) n(1e-3_f32) n(1f32) end",
    );
  });

  it("requires f32/f64 after a fraction or exponent when suffixed", () => {
    expect(lexErr("1.5u8")).toContain("expected `f32` or `f64`");
    expect(lexErr("1e3i32")).toContain("expected `f32` or `f64`");
  });

  it("accepts unsuffixed floats (resolved later)", () => {
    const toks = lexAll("1.5 1e3");
    expect(toks[0].tok.kind).toBe("number");
    expect(toks[1].tok.kind).toBe("number");
  });

  it("checks integer magnitude against the suffix", () => {
    expect(lexErr("256u8")).toContain("exceeds suffix range");
    expect(lexErr("128i8")).toContain("exceeds suffix range");
    expect(show(lexAll("-128i8"))).toBe("p(-) n(128i8) end");
    expect(show(lexAll("18446744073709551615"))).toBe("n(18446744073709551615) end");
    expect(lexErr("18446744073709551616")).toContain("exceeds suffix range");
  });

  it("does not absorb a fraction after a dot (tuple index)", () => {
    expect(show(lexAll("x.1"))).toBe("w(x) p(.) n(1) end");
    expect(show(lexAll("1..2"))).toBe("n(1) p(..) n(2) end");
  });

  it("refuses bad underscore and exponent spellings", () => {
    expect(lexErr("1_")).toContain("expected a digit after `_`");
    expect(lexErr("1_e3")).toContain("expected a digit after `_`");
    expect(lexErr("1e_3")).toContain("expected exponent digits");
    expect(lexErr("1e")).toContain("expected exponent digits");
    expect(lexErr("0x")).toContain("expected hex digits");
    expect(lexErr("0x_ff")).toContain("expected hex digits");
  });

  it("refuses unknown suffixes", () => {
    expect(lexErr("1xyz")).toContain("expected decimal integer");
    expect(lexErr("1f16")).toContain("expected decimal integer");
  });
});

describe("strings", () => {
  it("lexes plain strings and escapes", () => {
    expect(show(lexAll('"hello"'))).toBe('s("hello") end');
    expect(show(lexAll('"a\\nb\\t\\"q\\""'))).toBe('s("a\\nb\\t\\"q\\"") end');
    expect(show(lexAll('"\\x41\\u{1F600}"'))).toBe('s("A😀") end');
  });

  it("handles $$ as a literal dollar and $5 as literal text", () => {
    expect(show(lexAll('"$$"'))).toBe('s("$") end');
    expect(show(lexAll('"cost $5"'))).toBe('s("cost $5") end');
  });

  it("lexes $name and ${...} interpolation", () => {
    expect(show(lexAll('"hi $name!"'))).toBe('s("hi "|$name|"!") end');
    expect(show(lexAll('"${x + 1}"'))).toBe('s(${w(x) p(+) n(1) end}) end');
  });

  it("lexes nested holes and strings in holes", () => {
    expect(show(lexAll('"${f("}")}"'))).toBe('s(${w(f) p(() s("}") p()) end}) end');
  });

  it("refuses comments and backslashes in holes", () => {
    expect(lexErr('"${x // hi}"')).toContain("no comments in an interpolation hole");
    expect(lexErr('"${x \\}"')).toContain("unrecognized");
  });

  it("refuses unterminated strings and bad escapes", () => {
    expect(lexErr('"abc')).toContain("unterminated string");
    expect(lexErr('"a\\qb"')).toContain("unknown escape");
    expect(lexErr('"a\\$$b"')).toContain("not an escape");
    expect(lexErr('"${x"')).toContain("unterminated");
  });

  it("lexes raw strings", () => {
    expect(show(lexAll('r"a\\nb"'))).toBe('s("a\\\\nb") end');
    expect(show(lexAll('r#"a"b"#'))).toBe('s("a\\"b") end');
    expect(lexErr('r"abc')).toContain("unterminated raw string");
  });

  it("lexes block strings with dedent", () => {
    const src = '"""\n    hello\n      world\n    """';
    expect(show(lexAll(src))).toBe('s("hello\\n  world") end');
  });

  it("requires a line break after the block opener", () => {
    expect(lexErr('"""hello\n"""')).toContain("break the line after");
  });

  it("requires the block closer to start a line", () => {
    expect(lexErr('"""\nhello """\n"""')).toContain("closer must start a line");
  });

  it("lexes byte strings", () => {
    expect(show(lexAll('b"AB\\x43"'))).toBe("b(65,66,67) end");
    expect(lexErr('b"é"')).toContain("ASCII only");
    expect(lexErr('b"\\u{41}"')).toContain("no `\\u{...}`");
    expect(lexErr('b"""x"""')).toContain("no block form");
  });

  it("lexes C strings and refuses NUL", () => {
    expect(show(lexAll('c"hi\\n"'))).toBe('c("hi\\n") end');
    expect(lexErr('c"a\\0b"')).toContain("NUL");
  });

  it("lexes char literals", () => {
    expect(show(lexAll("'a' '\\n' '\\u{1F600}'"))).toBe('ch("a") ch("\\n") ch("😀") end');
    expect(lexErr("''")).toContain("expected one character");
    expect(lexErr("'ab'")).toContain("expected one character and closing quote");
  });
});

describe("pins and misc", () => {
  it("lexes @#hex pins", () => {
    expect(show(lexAll("@#deadbeef"))).toBe("pin(deadbeef) end");
    expect(lexErr("@#")).toContain("expected hash digits");
    expect(lexErr("@#DEAD")).toContain("expected hash digits");
  });

  it("lexes @name attributes as @ + word", () => {
    expect(show(lexAll("@derive(Copy)"))).toBe("p(@) w(derive) p(() w(Copy) p()) end");
  });

  it("names tokens for errors", () => {
    expect(tokName({ kind: "end" })).toBe("end of file");
    expect(tokName({ kind: "word", name: "x" })).toBe("identifier `x`");
  });
});
