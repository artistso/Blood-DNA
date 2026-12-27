/**
 * The Blood token model.
 *
 * Mirrors the reference `Tok` enum (`compiler/syntax/parse/token/table.blood`)
 * and the word tables in `kinds.blood`. Fixed words are keyed by their source
 * spelling, so `tok.kw === "fn"` reads naturally in the parser.
 */

import type { Span } from "../common/span.js";

export type Keyword =
  | "_"
  | "namespace"
  | "priv"
  | "fn"
  | "struct"
  | "enum"
  | "const"
  | "test"
  | "requires"
  | "ensures"
  | "view"
  | "mut"
  | "move"
  | "let"
  | "if"
  | "else"
  | "match"
  | "loop"
  | "for"
  | "recur"
  | "continue"
  | "while"
  | "return"
  | "break"
  | "region"
  | "self"
  | "Self"
  | "true"
  | "false";

export type ExprHead =
  | "assert"
  | "fail"
  | "try"
  | "provide"
  | "scope"
  | "fork"
  | "all"
  | "race"
  | "quote"
  | "race_ok"
  | "with_timeout";

export type TypeHead = "dyn" | "buf" | "simd" | "String" | "Substring";

export type ContextWord =
  | "is"
  | "as"
  | "in"
  | "where"
  | "from"
  | "needs"
  | "fails"
  | "catch"
  | "extern"
  | "service"
  | "layer"
  | "bundle"
  | "default"
  | "trait"
  | "impl"
  | "type"
  | "linear"
  | "defer"
  | "copy"
  | "errdefer"
  | "shareable"
  | "pub"
  | "prop";

export type Punct =
  | "@"
  | "$$"
  | "?"
  | "("
  | ")"
  | "{"
  | "}"
  | "["
  | "]"
  | ","
  | ";"
  | ":"
  | "."
  | "="
  | "<"
  | ">"
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "&"
  | "|"
  | "^"
  | "!"
  | "~"
  | ".."
  | "..."
  | "->"
  | "=>"
  | "=="
  | "!="
  | "<="
  | ">="
  | "<<"
  | ">>"
  | "&&"
  | "||"
  | "??";

export const KEYWORDS: readonly Keyword[] = [
  "_", "namespace", "priv", "fn", "struct", "enum", "const", "test",
  "requires", "ensures", "view", "mut", "move", "let", "if", "else",
  "match", "loop", "for", "recur", "continue", "while", "return",
  "break", "region", "self", "Self", "true", "false",
];

export const EXPR_HEADS: readonly ExprHead[] = [
  "assert", "fail", "try", "provide", "scope", "fork", "all", "race",
  "quote", "race_ok", "with_timeout",
];

export const TYPE_HEADS: readonly TypeHead[] = [
  "dyn", "buf", "simd", "String", "Substring",
];

export const CONTEXT_WORDS: readonly ContextWord[] = [
  "is", "as", "in", "where", "from", "needs", "fails", "catch", "extern",
  "service", "layer", "bundle", "default", "trait", "impl", "type",
  "linear", "defer", "copy", "errdefer", "shareable", "pub", "prop",
];

/** Scalar type names. These are ordinary words, never reserved. */
export const SCALAR_NAMES: ReadonlySet<string> = new Set([
  "u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64",
  "f16", "f32", "f64", "bool", "str",
]);

/** Numeric literal suffixes (the scalar table minus `bool`/`str`). */
export const NUMERIC_SUFFIXES: ReadonlySet<string> = new Set([
  "u8", "u16", "u32", "u64", "i8", "i16", "i32", "i64", "f16", "f32", "f64",
]);

/** A numeric literal, split for the resolver. */
export interface NumberLit {
  /** The full source spelling, e.g. `0xFF_u8` or `1.5e3_f64`. */
  raw: string;
  radix: 10 | 16 | 8 | 2;
  isFloat: boolean;
  /** The scalar suffix (`u8`, `f64`, ...), or null when unsuffixed. */
  suffix: string | null;
  /**
   * For integers: the digit string with prefix, underscores, and suffix
   * removed (still in the literal's radix). Null for floats.
   */
  intDigits: string | null;
}

/** One piece of a string literal. */
export type StringPart =
  | { kind: "text"; value: string }
  | { kind: "name"; name: string; span: Span }
  | { kind: "hole"; tokens: LexToken[]; span: Span };

export type Tok =
  | { kind: "keyword"; kw: Keyword }
  | { kind: "exprHead"; kw: ExprHead }
  | { kind: "typeHead"; kw: TypeHead }
  | { kind: "context"; kw: ContextWord }
  | { kind: "punct"; p: Punct }
  | { kind: "word"; name: string }
  | { kind: "number"; num: NumberLit }
  | { kind: "quoted"; parts: StringPart[]; raw: boolean; block: boolean }
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "cstr"; value: string }
  | { kind: "char"; value: string }
  | { kind: "doc"; text: string }
  | { kind: "pin"; hex: string }
  | { kind: "end" };

export interface LexToken {
  tok: Tok;
  span: Span;
  /** A line break precedes this token (statement separation). */
  newline: boolean;
  /** The exact source spelling of the token. */
  text: string;
}

/** Fixed-word lookup: spelling → token (for keywords, heads, context words). */
const FIXED_WORDS: ReadonlyMap<string, Tok> = (() => {
  const m = new Map<string, Tok>();
  for (const kw of KEYWORDS) m.set(kw, { kind: "keyword", kw });
  for (const kw of EXPR_HEADS) m.set(kw, { kind: "exprHead", kw });
  for (const kw of TYPE_HEADS) m.set(kw, { kind: "typeHead", kw });
  for (const kw of CONTEXT_WORDS) m.set(kw, { kind: "context", kw });
  return m;
})();

/** Classify a scanned word. Returns null for an ordinary identifier. */
export function classifyWord(word: string): Tok | null {
  return FIXED_WORDS.get(word) ?? null;
}

/** A short human name for a token, used in parser error messages. */
export function tokName(tok: Tok): string {
  switch (tok.kind) {
    case "keyword": return `\`${tok.kw}\``;
    case "exprHead": return `\`${tok.kw}\``;
    case "typeHead": return `\`${tok.kw}\``;
    case "context": return `\`${tok.kw}\``;
    case "punct": return `\`${tok.p}\``;
    case "word": return `identifier \`${tok.name}\``;
    case "number": return `number \`${tok.num.raw}\``;
    case "quoted": return "a string literal";
    case "bytes": return "a byte string literal";
    case "cstr": return "a C string literal";
    case "char": return "a character literal";
    case "doc": return "a doc comment";
    case "pin": return `pin \`@#${tok.hex}\``;
    case "end": return "end of file";
  }
}

export function isPunct(tok: LexToken, p: Punct): boolean {
  return tok.tok.kind === "punct" && tok.tok.p === p;
}

export function isKeyword(tok: LexToken, kw: Keyword): boolean {
  return tok.tok.kind === "keyword" && tok.tok.kw === kw;
}

export function isContext(tok: LexToken, kw: ContextWord): boolean {
  return tok.tok.kind === "context" && tok.tok.kw === kw;
}

export function isWord(tok: LexToken, name?: string): boolean {
  return tok.tok.kind === "word" && (name === undefined || tok.tok.name === name);
}
