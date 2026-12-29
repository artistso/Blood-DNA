/**
 * Blood surface parser (M2).
 *
 * A recursive-descent parser over the lexer's token stream, producing the
 * surface AST from `ast.ts`. Mirrors the reference `compiler/syntax/parse/`:
 * expression precedence is operator-driven, `a..b`/`a..=b` lower to
 * `std.iter.range*` calls, `is` chains build one pattern per condition,
 * control forms fold bottom-up, and every block folds its prefixes
 * (let/defer/errdefer/assert/provide) into the expression that followed.
 */

import { SourceFile, Span } from "../common/span.js";
import { makeDiag } from "../common/diag.js";
import type { Diagnostic } from "../common/diag.js";
import { LexToken, Tok } from "../lexer/tokens.js";
import type { Keyword, ExprHead, TypeHead, ContextWord, Punct } from "../lexer/tokens.js";
import { lex } from "../lexer/lexer.js";

/** Punctuation spellings (the `Punct` type is a plain string union). */
const P = {
  At: "@", Dollar: "$$", Question: "?",
  LParen: "(", RParen: ")", LBrace: "{", RBrace: "}", LBracket: "[", RBracket: "]",
  Comma: ",", Semi: ";", Colon: ":", Dot: ".", Assign: "=", Lt: "<", Gt: ">",
  Add: "+", Sub: "-", Mul: "*", Div: "/", Rem: "%",
  BitAnd: "&", BitOr: "|", BitXor: "^", Bang: "!", Tilde: "~",
  Range: "..", Ellipsis: "...", Arrow: "->", FatArrow: "=>",
  Eq: "==", Ne: "!=", Le: "<=", Ge: ">=", Shl: "<<", Shr: ">>", And: "&&", Or: "||", Coalesce: "??",
} as const;

/** Keyword spellings (the `Keyword` type is a plain string union). */
const KW = {
  Underscore: "_", Namespace: "namespace", Priv: "priv", Fn: "fn", Struct: "struct",
  Enum: "enum", Const: "const", Test: "test", Requires: "requires", Ensures: "ensures",
  View: "view", Mut: "mut", Move: "move", Let: "let", If: "if", Else: "else",
  Match: "match", Loop: "loop", For: "for", Recur: "recur", Continue: "continue",
  While: "while", Return: "return", Break: "break", Region: "region",
  Self: "self", SelfType: "Self", True: "true", False: "false",
} as const;

/** Expression-head spellings. */
const EH = {
  Assert: "assert", Fail: "fail", Try: "try", Provide: "provide", Scope: "scope",
  Fork: "fork", All: "all", Race: "race", Quote: "quote", RaceOk: "race_ok",
  WithTimeout: "with_timeout",
} as const;

/** Context-word spellings. */
const CW = {
  Is: "is", As: "as", In: "in", Where: "where", From: "from", Needs: "needs",
  Fails: "fails", Catch: "catch", Extern: "extern", Service: "service", Layer: "layer",
  Bundle: "bundle", Default: "default", Trait: "trait", Impl: "impl", Type: "type",
  Linear: "linear", Defer: "defer", Copy: "copy", Errdefer: "errdefer",
  Shareable: "shareable", Pub: "pub", Prop: "prop",
} as const;

/** Type-head spellings. */
const TH = {
  Dyn: "dyn", Buf: "buf", Simd: "simd", String: "String", Substring: "Substring",
} as const;
import type {
  Attr, BinOp, Binder, CallArg, ClosureParam, Contract, Expr, ExprField, Field, FailsRow,
  ForSource, FormatPart, Generic, Item, LoopInit, MatchArm, MemberFn, Param, Pattern,
  PatField, ProvideItem, Type, UnaryOp, Variant, Vis,
} from "./ast.js";

// -- errors --------------------------------------------------------------------

/** A refused parse: one or more diagnostics, mirroring the reference `Rejected`. */
export class ParseRejected extends Error {
  readonly diags: Diagnostic[];
  constructor(diags: Diagnostic[]) {
    super(diags.length > 0 ? diags[0].message : "parse failed");
    this.name = "ParseRejected";
    this.diags = diags;
  }
}

function reject(src: SourceFile, lo: number, message: string, code = "parse"): never {
  const diag = makeDiag(code, message, src.name ?? "", src.lineRange(lo));
  throw new ParseRejected([diag]);
}

function rejectCode(src: SourceFile, lo: number, code: string, message: string): never {
  const diag = makeDiag(code, message, src.name ?? "", src.lineRange(lo));
  throw new ParseRejected([diag]);
}

// -- cursor ------------------------------------------------------------------

/** The parse cursor: token stream, position, and the scope counters the grammar uses. */
export class Cursor {
  readonly src: SourceFile;
  readonly tokens: LexToken[];
  pos = 0;
  /** end of the last consumed token; spans end here */
  lastHi = 0;
  /** nesting depth (expressions, patterns); MAX_PARSE_DEPTH guard */
  depth = 0;
  /** token index where the active if-condition scope opened (0 = none) */
  ifCondDepth = 0;
  /** a brace group in the active condition parses as struct fields */
  ifCondPreferFields = false;
  /** the active `match` scrutinee's span (for `?` hole numbering) */
  matchHeader: Span | null = null;
  /** expr depth at which matchHeader was set (constructs above this depth are still allowed) */
  matchHeaderDepth = 0;
  /** nesting depth of `quote { .. }` blocks (enables quoted-match splice arms) */
  quoteDepth = 0;
  /** a leftover `>` or `=` when a `>>`/`>=` token closed a nested type-arg list */
  angleTail: string | null = null;

  constructor(src: SourceFile, tokens: LexToken[]) {
    this.src = src;
    this.tokens = tokens;
    if (tokens.length > 0) this.lastHi = tokens[0].span.lo;
  }

  peek(i = 0): LexToken {
    const j = this.pos + i;
    return j < this.tokens.length ? this.tokens[j] : this.tokens[this.tokens.length - 1];
  }

  next(): LexToken {
    const t = this.tokens[this.pos];
    if (this.pos < this.tokens.length - 1) {
      this.pos += 1;
      this.lastHi = this.tokens[this.pos - 1].span.hi;
    }
    return t;
  }

  peekLo(i = 0): number {
    return this.peek(i).span.lo;
  }

  peekHi(i = 0): number {
    return this.peek(i).span.hi;
  }

  /** a line break precedes the peeked token */
  atNewline(i = 0): boolean {
    return this.peek(i).newline;
  }

  atEnd(): boolean {
    return this.peek().tok.kind === "end";
  }

  isKw(k: Keyword): boolean {
    const t = this.peek().tok;
    return t.kind === "keyword" && t.kw === k;
  }

  isKwAt(i: number, k: Keyword): boolean {
    const t = this.peek(i).tok;
    return t.kind === "keyword" && t.kw === k;
  }

  isCtx(k: ContextWord): boolean {
    const t = this.peek().tok;
    return t.kind === "context" && t.kw === k;
  }

  isCtxAt(i: number, k: ContextWord): boolean {
    const t = this.peek(i).tok;
    return t.kind === "context" && t.kw === k;
  }

  isPunct(p: Punct): boolean {
    const t = this.peek().tok;
    return t.kind === "punct" && t.p === p;
  }

  isPunctAt(i: number, p: Punct): boolean {
    const t = this.peek(i).tok;
    return t.kind === "punct" && t.p === p;
  }

  isKind(k: Tok["kind"]): boolean {
    return this.peek().tok.kind === k;
  }

  isKindAt(i: number, k: Tok["kind"]): boolean {
    return this.peek(i).tok.kind === k;
  }

  isWord(): boolean {
    return this.peek().tok.kind === "word";
  }

  isExprHead(k: ExprHead): boolean {
    const t = this.peek().tok;
    return t.kind === "exprHead" && t.kw === k;
  }

  isTypeHead(k: TypeHead): boolean {
    const t = this.peek().tok;
    return t.kind === "typeHead" && t.kw === k;
  }

  eatKw(k: Keyword): boolean {
    if (this.isKw(k)) { this.next(); return true; }
    return false;
  }

  eatCtx(k: ContextWord): boolean {
    if (this.isCtx(k)) { this.next(); return true; }
    return false;
  }

  eatPunct(p: Punct): boolean {
    if (this.isPunct(p)) { this.next(); return true; }
    return false;
  }

  /** span from `lo` through the end of the last consumed token */
  spanFrom(lo: number): Span {
    return { lo, hi: Math.max(this.lastHi, lo) };
  }

  /** a word-like token: word, keyword, or context word */
  isWordlike(): boolean {
    const k = this.peek().tok.kind;
    return k === "word" || k === "keyword" || k === "context";
  }

  /** the decoded name of a word-like token (`r#foo` → `foo`) */
  wordName(): string {
    const text = this.peek().text;
    return text.startsWith("r#") ? text.slice(2) : text;
  }

  /** can this token start an expression? */
  atExprStart(): boolean {
    const k = this.peek().tok.kind;
    if (k === "word" || k === "context" || k === "typeHead" || k === "exprHead") return true;
    if (k === "keyword") {
      return this.isKw(KW.True) || this.isKw(KW.False) || this.isKw(KW.Self)
        || this.isKw(KW.SelfType) || this.isKw(KW.View);
    }
    if (k === "punct") {
      const p = (this.peek().tok as { kind: "punct"; p: Punct }).p;
      return p === P.LParen || p === P.LBracket || p === P.LBrace || p === P.Sub
        || p === P.Bang || p === P.Tilde || p === P.Dollar || p === P.Question
        || p === P.Dot;
    }
    return k === "number" || k === "quoted" || k === "bytes" || k === "cstr" || k === "char" || k === "pin";
  }
}

const MAX_PARSE_DEPTH = 128;

// -- small helpers ------------------------------------------------------------

function describe(t: LexToken): string {
  const k = t.tok;
  switch (k.kind) {
    case "word": return `identifier \`${k.name}\``;
    case "keyword": return `keyword \`${k.kw}\``;
    case "context": return `\`${k.kw}\``;
    case "exprHead": return `\`${k.kw}\``;
    case "typeHead": return `\`${k.kw}\``;
    case "punct": return `\`${k.p}\``;
    case "number": return `number \`${k.num.raw}\``;
    case "quoted": return "a string literal";
    case "bytes": return "a byte string literal";
    case "cstr": return "a C string literal";
    case "char": return "a character literal";
    case "pin": return `pin \`${t.text}\``;
    case "doc": return "a doc comment";
    case "end": return "end of input";
    default: return "this token";
  }
}

function expectPunct(c: Cursor, p: Punct, what?: string): void {
  if (!c.eatPunct(p)) {
    reject(c.src, c.peekLo(), what ?? `expected \`${p}\``);
  }
}

function expectKw(c: Cursor, k: Keyword): void {
  if (!c.eatKw(k)) reject(c.src, c.peekLo(), `expected \`${k}\``);
}

/** `,` or a newline separates list members (ending at `close`) */
function parseSep(c: Cursor, close: Punct, what: string): void {
  if (c.eatPunct(P.Comma)) return;
  if (c.atNewline() || c.isPunct(close)) return;
  reject(c.src, c.peekLo(), `expected ${what}`);
}

function eatMut(c: Cursor): boolean {
  if (c.isKw(KW.Mut)) { c.next(); return true; }
  return false;
}

function eatMove(c: Cursor): boolean {
  if (c.isKw(KW.Move)) { c.next(); return true; }
  return false;
}

/** `pub`/`priv` visibility marker; `pub` is contextual and only a marker before a word. */
function parseVis(c: Cursor): Vis {
  const t = c.peek().tok;
  if (t.kind === "context" && t.kw === CW.Pub) {
    const next = c.peek(1);
    if (next.tok.kind !== "end" && !next.newline && (next.tok.kind === "word" || next.tok.kind === "keyword" || next.tok.kind === "context" || next.tok.kind === "typeHead")) {
      c.next();
      return "pub";
    }
  }
  if (c.eatKw(KW.Priv)) return "priv";
  return "bare";
}

/** dotted path: `a.b.c`, segments separated by same-line dots */
function parseDottedName(c: Cursor): string {
  const t = c.peek().tok;
  if (t.kind !== "word" && !(t.kind === "keyword" && t.kw === KW.Self)) {
    reject(c.src, c.peekLo(), `expected a name, found ${describe(c.peek())}`);
  }
  const first = c.wordName();
  c.next();
  let out = first;
  while (c.isPunct(P.Dot) && !c.atNewline(1)) {
    c.next();
    const seg = c.peek().tok;
    if (seg.kind !== "word" && seg.kind !== "context" && seg.kind !== "typeHead"
      && !(seg.kind === "keyword")) {
      reject(c.src, c.peekLo(), `expected a path segment after \`.\``);
    }
    const segName = c.wordName();
    c.next();
    out += "." + segName;
  }
  return out;
}

/** `let assert <pat> = <expr>` marker: `assert` followed by an expression-start token */
function letAssertMarker(c: Cursor): boolean {
  if (!c.isExprHead(EH.Assert)) return false;
  const n = c.peek(1).tok;
  if (n.kind === "punct" && (n.p === P.Assign || n.p === P.Colon || n.p === P.Semi || n.p === P.RBrace)) return false;
  return n.kind !== "end";
}

/** `assert` at expression head starts `assert <cond>` rather than naming a path */
function assertTakesOperand(c: Cursor): boolean {
  if (!c.isExprHead(EH.Assert)) return false;
  const n = c.peek(1).tok;
  if (n.kind === "punct") {
    if (n.p === P.Dot) return !c.peek(1).newline && c.peek(1).span.lo > c.peekLo();
    return n.p === P.Bang || n.p === P.Sub || n.p === P.Tilde || n.p === P.LParen
      || n.p === P.LBracket || n.p === P.Dollar || n.p === P.Question;
  }
  if (n.kind === "keyword") return n.kw === "true" || n.kw === "false";
  return n.kind === "word" || n.kind === "context" || n.kind === "typeHead" || n.kind === "exprHead"
    || n.kind === "number" || n.kind === "quoted" || n.kind === "bytes" || n.kind === "cstr" || n.kind === "char";
}

/** whether the condition of an `if`/`while` reads braces as struct literals */
function ifCondReadsConstructors(c: Cursor): boolean {
  let i = c.pos;
  let depth = 0;
  // stack of control-keyword flags, one per paren/bracket/brace nesting level
  const ctrlStack: boolean[] = [];
  const n = c.tokens.length;
  while (i < n) {
    const kind = c.tokens[i].tok;
    if (kind.kind === "end") return false;
    if (kind.kind === "context" && kind.kw === CW.Is) return false;
    if (kind.kind === "punct") {
      const p = kind.p;
      if (p === P.Semi && depth === 0) return false;
      if (p === P.LBrace && i !== c.pos) {
        const prev = c.tokens[i - 1].tok;
        const prev2 = i >= 2 ? c.tokens[i - 2].tok : null;
        const afterDot = prev2 !== null && prev2.kind === "punct" && prev2.p === P.Dot;
        let cannotHead = false;
        if (prev.kind === "quoted" || prev.kind === "bytes" || prev.kind === "cstr" || prev.kind === "char") cannotHead = true;
        else if (prev.kind === "punct" && (prev.p === P.RBracket || prev.p === P.Question)) cannotHead = true;
        else if (prev.kind === "number" || (prev.kind === "keyword" && (prev.kw === "true" || prev.kw === "false"))) cannotHead = !afterDot;
        if (cannotHead) {
          if (depth === 0) return false;
          i += 1; continue;
        }
        if (depth > 0) {
          // inside nested parens/brackets: a `{` is a construct unless this
          // nesting level contains a control keyword (if/match/while/for/loop)
          if (ctrlStack[depth]) return false;
          return true;
        }
        // depth 0: only a construct tested with `is` counts
        const after = skipBalancedBraces(c, i);
        return after !== null && isTestAt(c, after);
      }
      if (p === P.LParen || p === P.LBracket || p === P.LBrace) {
        ctrlStack[depth] = false;
        depth += 1;
        i += 1; continue;
      }
      if (p === P.RParen || p === P.RBracket || p === P.RBrace) {
        if (depth === 0) return false;
        depth -= 1;
        i += 1; continue;
      }
      i += 1;
      continue;
    }
    if (kind.kind === "keyword"
      && (kind.kw === "if" || kind.kw === "match" || kind.kw === "while"
        || kind.kw === "for" || kind.kw === "loop")) {
      if (depth > 0) ctrlStack[depth] = true;
    }
    i += 1;
  }
  return false;
}

function isTestAt(c: Cursor, at: number): boolean {
  if (at >= c.tokens.length) return false;
  const t = c.tokens[at].tok;
  return t.kind === "context" && t.kw === CW.Is;
}

/** whether a `{` after `is Variant` holds pattern fields (not a control block) */
function patFieldsFollow(c: Cursor): boolean {
  if (c.angleTail !== null) return false;
  const after = skipBalancedBraces(c, c.pos);
  if (after === null || after >= c.tokens.length) return false;
  const nx = c.tokens[after].tok;
  if (nx.kind === "punct" && (nx.p === P.BitAnd || nx.p === P.BitOr)) return true;
  if (nx.kind === "punct" && nx.p === P.LBrace && !c.tokens[after].newline) return true;
  // a control keyword on the SAME LINE as the brace's `}` means the brace is a
  // block body (e.g. `is V { body } else { .. }`); on a new line it is a
  // struct-literal pattern and the keyword starts a new statement
  if (!c.tokens[after].newline && nx.kind === "keyword"
    && (nx.kw === "else" || nx.kw === "if" || nx.kw === "match"
      || nx.kw === "while" || nx.kw === "for" || nx.kw === "loop")) {
    return false;
  }
  return braceHoldsFields(c);
}

/** index just past the matching `}` of the brace at `open`, or null */
function skipBalancedBraces(c: Cursor, open: number): number | null {
  if (open >= c.tokens.length) return null;
  let depth = 0;
  for (let i = open; i < c.tokens.length; i++) {
    const t = c.tokens[i].tok;
    if (t.kind !== "punct") continue;
    if (t.p === P.LBrace) depth += 1;
    else if (t.p === P.RBrace) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

/** consume doc comments; the next token must be a valid target */
function skipDocs(c: Cursor, what: string): void {
  while (c.isKind("doc")) {
    const lo = c.peekLo();
    c.next();
    const t = c.peek().tok;
    if (t.kind === "end" || (t.kind === "punct" && (t.p === P.RBrace || t.p === P.RParen || t.p === P.RBracket))) {
      reject(c.src, lo, `a \`///\` doc comment needs ${what} to attach to`);
    }
  }
}

// -- literals ---------------------------------------------------------------

interface RawPart {
  kind: "text" | "name" | "hole";
  text?: string;
  name?: string;
  tokens?: LexToken[];
}

/** build FormatParts from the lexer's string parts, parsing `${...}` holes */
function stringPartsToFormat(c: Cursor, parts: RawPart[], lo: number): FormatPart[] {
  const out: FormatPart[] = [];
  for (const p of parts) {
    if (p.kind === "text") out.push({ kind: "text", value: p.text ?? "" });
    else if (p.kind === "name") out.push({ kind: "expr", expr: { kind: "path", span: { lo, hi: lo }, name: p.name ?? "" } });
    else {
      // hole: `${ ... }` with its own token stream ending in `end`
      const tok = p.tokens ?? [];
      const sub = new Cursor(c.src, tok);
      let inner: Expr;
      try {
        inner = parseExpr(sub, true);
      } catch (e) {
        if (e instanceof ParseRejected) reject(c.src, p.tokens![0].span.lo, e.diags[0].message);
        throw e;
      }
      out.push({ kind: "expr", expr: inner });
    }
  }
  return out;
}

/** a string literal token as an expression: plain strings are `lit`, interpolated ones `format` */
function stringExpr(c: Cursor, t: LexToken): Expr {
  const tok = t.tok;
  if (tok.kind !== "quoted") reject(c.src, t.span.lo, "expected a string literal");
  const parts = tok.parts as unknown as RawPart[];
  const allText = parts.length > 0 && parts.every((p) => p.kind === "text");
  if (allText) return { kind: "lit", span: t.span, spelling: t.text };
  return { kind: "format", span: t.span, tag: null, parts: stringPartsToFormat(c, parts, t.span.lo) };
}

// -- types -------------------------------------------------------------------

function parseType(c: Cursor): Type {
  const lo = c.peekLo();
  return parseTypeInner(c, lo);
}

function parseTypeInner(c: Cursor, lo: number): Type {
  const t = c.peek().tok;
  // closure type: `|T, T| -> R` or `|| -> R`
  if (t.kind === "punct" && t.p === P.BitOr) {
    c.next();
    const params: { binder: "view" | "mut" | "move"; ty: Type }[] = [];
    // `||` shorthand: two pipes, no params
    if (c.isPunct(P.BitOr)) {
      c.next();
    } else {
      while (!c.isPunct(P.BitOr) && !c.atEnd()) {
        let binder: "view" | "mut" | "move" = "view";
        if (eatMove(c)) binder = "move";
        else if (eatMut(c)) binder = "mut";
        const ty = parseType(c);
        params.push({ binder, ty });
        if (!c.eatPunct(P.Comma) && !c.isPunct(P.BitOr)) {
          reject(c.src, c.peekLo(), "expected `,` or `|` in a closure type");
        }
      }
      c.next(); // closing `|`
    }
    let ret: Type | null = null;
    if (c.isPunct(P.Arrow)) {
      c.next();
      ret = parseType(c);
    }
    return { kind: "closure", span: c.spanFrom(lo), params, ret, from: null, forwardsFails: false };
  }
  if (t.kind === "typeHead") {
    if (t.kw === TH.Dyn) {
      c.next();
      const ty = parseType(c);
      return { kind: "any", span: c.spanFrom(lo), ty };
    }
    if (t.kw === TH.Buf) {
      c.next();
      expectPunct(c, P.Lt);
      const elem = parseType(c);
      eatAngleClose(c);
      return { kind: "buf", span: c.spanFrom(lo), elem };
    }
    if (t.kw === TH.Simd) {
      c.next();
      expectPunct(c, P.Lt);
      const laneTok = c.peek().tok;
      if (laneTok.kind !== "word" && laneTok.kind !== "typeHead") {
        reject(c.src, c.peekLo(), "expected a SIMD lane type");
      }
      const lane = c.wordName();
      c.next();
      expectPunct(c, P.Comma, "expected `,` after the SIMD lane type");
      if (!c.isKind("number")) reject(c.src, c.peekLo(), "expected SIMD lane count");
      const width = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
      c.next();
      eatAngleClose(c);
      return { kind: "simd", span: c.spanFrom(lo), lane, width };
    }
    // String / Substring are plain path types
  }
  if (t.kind === "keyword" && t.kw === KW.Fn) {
    c.next();
    const params = parseTypeArgList(c);
    const ret = parseOptionalArrow(c);
    consumeTypeFails(c);
    return { kind: "fn", span: c.spanFrom(lo), params, ret };
  }
  if (t.kind === "keyword" && t.kw === KW.View) {
    c.next();
    const elem = parseType(c);
    return { kind: "view", span: c.spanFrom(lo), elem };
  }
  if (t.kind === "keyword" && t.kw === KW.SelfType) {
    c.next();
    return { kind: "path", span: c.spanFrom(lo), name: "Self", args: [] };
  }
  if (t.kind === "word" || (t.kind === "keyword" && t.kw === KW.Self)) {
    const name = parseDottedName(c);
    let args: Type[] = [];
    if (c.isPunct(P.Lt)) args = parseTypeArgs(c);
    // `Path -> R` — a bare function type (no `fn` keyword, no `|` closure syntax)
    if (c.isPunct(P.Arrow) && !c.atNewline()) {
      c.next();
      const ret = parseType(c);
      consumeTypeFails(c);
      return { kind: "fn", span: c.spanFrom(lo), params: [], ret };
    }
    return { kind: "path", span: c.spanFrom(lo), name, args };
  }
  if (t.kind === "punct" && t.p === P.LParen) {
    c.next();
    if (c.isPunct(P.RParen)) {
      c.next();
      return { kind: "unit", span: c.spanFrom(lo) };
    }
    const items = [parseType(c)];
    while (c.eatPunct(P.Comma)) {
      if (c.isPunct(P.RParen)) break;
      items.push(parseType(c));
    }
    expectPunct(c, P.RParen);
    return { kind: "tuple", span: c.spanFrom(lo), items };
  }
  if (t.kind === "punct" && t.p === P.LBracket) {
    c.next();
    if (c.eatPunct(P.Semi)) {
      if (!c.isKind("number")) reject(c.src, c.peekLo(), "expected a literal array length");
      const len = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
      c.next();
      const elem = parseType(c);
      expectPunct(c, P.RBracket);
      return { kind: "array", span: c.spanFrom(lo), len, elem };
    }
    const elem = parseType(c);
    if (c.eatPunct(P.Semi)) {
      if (!c.isKind("number")) reject(c.src, c.peekLo(), "expected a literal array length");
      const len = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
      c.next();
      expectPunct(c, P.RBracket);
      return { kind: "array", span: c.spanFrom(lo), len, elem };
    }
    expectPunct(c, P.RBracket);
    return { kind: "slice", span: c.spanFrom(lo), elem };
  }
  reject(c.src, lo, `expected a type, found ${describe(c.peek())}`);
}

function parseOptionalArrow(c: Cursor): Type | null {
  if (c.isPunct(P.Arrow)) { c.next(); return parseType(c); }
  return null;
}

/** consume an optional `fails E` / `fails { A, B }` / `fails none` clause after a type */
function consumeTypeFails(c: Cursor): void {
  if (!c.isCtx(CW.Fails)) return;
  c.next();
  if (c.isKw(KW.Underscore) || (c.isWord() && c.wordName() === "none")) {
    if (c.isKw(KW.Underscore)) c.next();
    else c.next();
    return;
  }
  if (c.isPunct(P.LBrace)) {
    parseTypeList(c);
  } else {
    parseType(c);
  }
}

/** `(A, B)` parameter list of a closure/fn type */
function parseTypeArgList(c: Cursor): { binder: Binder; ty: Type }[] {
  const out: { binder: Binder; ty: Type }[] = [];
  if (!c.isPunct(P.LParen)) return out;
  c.next();
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    out.push({ binder, ty: parseType(c) });
    if (!c.eatPunct(P.Comma)) break;
  }
  expectPunct(c, P.RParen);
  return out;
}

/** `<A, B>` type arguments */
function parseTypeArgs(c: Cursor): Type[] {
  expectPunct(c, P.Lt);
  const out: Type[] = [];
  while (true) {
    if (c.angleTail !== null || c.isPunct(P.Gt) || c.isPunct(P.Shr) || c.isPunct(P.Ge)) break;
    if (c.isPunct(P.RBrace) || c.atEnd()) break;
    out.push(parseType(c));
    if (c.angleTail !== null) break;
    if (!c.eatPunct(P.Comma)) break;
  }
  eatAngleClose(c);
  return out;
}

function eatAngleClose(c: Cursor): boolean {
  if (c.angleTail !== null) {
    c.angleTail = null;
    return true;
  }
  const t = c.peek().tok;
  if (t.kind === "punct" && (t.p === P.Gt || t.p === P.Shr || t.p === P.Ge)) {
    if (t.p === P.Shr) {
      c.next();
      c.angleTail = P.Gt;
    } else {
      c.next();
    }
    return true;
  }
  return false;
}

// -- patterns -----------------------------------------------------------------

function parsePattern(c: Cursor, constructors = true, braces = true): Pattern {
  const lo = c.peekLo();
  const first = parsePatternInner(c, lo, constructors, braces);
  if (!c.isPunct(P.BitOr)) return first;
  const alts = [first];
  while (c.eatPunct(P.BitOr)) {
    alts.push(parsePatternInner(c, c.peekLo(), constructors, braces));
  }
  return { kind: "or", span: c.spanFrom(lo), alts };
}

/** whether the `{` at the cursor holds variant fields (not an if/loop body) */
function braceHoldsFields(c: Cursor): boolean {
  const open = c.pos;
  const after = skipBalancedBraces(c, open);
  if (after === null) return false;
  // scan the brace's first token: a field name, `..` rest, or `}` (empty struct)
  let i = open + 1;
  if (i >= c.tokens.length) return false;
  const first = c.tokens[i].tok;
  if (first.kind === "punct" && (first.p === P.Range || first.p === P.Comma)) return true;
  if (first.kind === "punct" && first.p === P.RBrace) return true;
  if (first.kind !== "word" && first.kind !== "context"
    && !(first.kind === "keyword" && first.kw === KW.Self)) return false;
  // a field is `name`, `name:`, or `name,`; a body starts with `let`/`if`/etc.
  if (first.kind === "keyword" && (first.kw === KW.Let || first.kw === KW.If || first.kw === KW.While
    || first.kw === KW.For || first.kw === KW.Loop || first.kw === KW.Match || first.kw === KW.Return
    || first.kw === KW.Break || first.kw === KW.Continue)) return false;
  // after the name: `:`, `,`, or `}` means fields
  const j = i + 1;
  if (j >= c.tokens.length) return false;
  const nx = c.tokens[j].tok;
  if (nx.kind === "punct" && (nx.p === P.Colon || nx.p === P.Comma || nx.p === P.RBrace)) return true;
  return false;
}

/** braceHoldsFields at an offset from the cursor */
function braceHoldsFieldsAt(c: Cursor, off: number): boolean {
  const saved = c.pos;
  c.pos = saved + off;
  const r = braceHoldsFields(c);
  c.pos = saved;
  return r;
}

/** Whether a `{` follows a dotted path (`A.B {`) or immediately (`A {`), holding fields. */
function bracePatternFollows(c: Cursor): boolean {
  // scan forward over dotted path segments
  let i = 1;
  while (c.isPunctAt(i, P.Dot)) {
    i++;
    const seg = c.peek(i).tok;
    if (seg.kind !== "word" && seg.kind !== "context" && seg.kind !== "typeHead" && seg.kind !== "keyword" && seg.kind !== "exprHead") return false;
    i++;
  }
  return c.isPunctAt(i, P.LBrace) && braceHoldsFieldsAt(c, i);
}

function parsePatternInner(c: Cursor, lo: number, constructors: boolean, braces = true): Pattern {
  const t = c.peek().tok;
  if (t.kind === "punct" && t.p === P.Dot) {
    // `.Variant` implicit-variant pattern (a leading `.` in a pattern is always a variant)
    c.next();
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context" && nameTok.kind !== "typeHead"
      && !(nameTok.kind === "keyword" && nameTok.kw === KW.Self)) {
      reject(c.src, c.peekLo(), "expected a variant name after `.`");
    }
    const name = c.wordName();
    c.next();
    if (c.isPunct(P.LParen)) {
      c.next();
      const fields = parsePatFieldsParen(c, constructors);
      expectPunct(c, P.RParen);
      return { kind: "variant", span: c.spanFrom(lo), path: name, fields, rest: false, braced: false };
    }
    if (c.isPunct(P.LBrace) && (braces || patFieldsFollow(c))) {
      const { fields, rest } = parsePatFieldsBrace(c, constructors);
      return { kind: "variant", span: c.spanFrom(lo), path: name, fields, rest, braced: true };
    }
    return { kind: "variant", span: c.spanFrom(lo), path: name, fields: [], rest: false, braced: false };
  }
  if (t.kind === "keyword" && t.kw === KW.Underscore) {
    c.next();
    return { kind: "wildcard", span: c.spanFrom(lo) };
  }
  if (t.kind === "punct" && t.p === P.LParen) {
    c.next();
    if (c.isPunct(P.RParen)) {
      c.next();
      return { kind: "tuple", span: c.spanFrom(lo), items: [] };
    }
    const items = [parsePattern(c, constructors)];
    while (c.eatPunct(P.Comma)) {
      if (c.isPunct(P.RParen)) break;
      items.push(parsePattern(c, constructors));
    }
    expectPunct(c, P.RParen);
    return { kind: "tuple", span: c.spanFrom(lo), items };
  }
  if (t.kind === "number" || t.kind === "char" || t.kind === "quoted"
    || (t.kind === "keyword" && (t.kw === "true" || t.kw === "false"))) {
    const spell = c.peek().text;
    c.next();
    return { kind: "lit", span: c.spanFrom(lo), spelling: spell };
  }
  if (t.kind === "keyword" && t.kw === KW.Self) {
    c.next();
    return { kind: "name", span: c.spanFrom(lo), path: "Self" };
  }
  if (t.kind === "word" || (t.kind === "keyword" && (t.kw === "Self" || t.kw === "mut"))
    || t.kind === "typeHead") {
    let name = c.wordName();
    const nameStart = c.pos;
    c.next();
    // dotted path tail: `.` must be immediately adjacent (no whitespace/newline)
    while (c.isPunct(P.Dot) && c.pos > 0 && c.peek().span.lo === c.tokens[c.pos - 1].span.hi) {
      c.next();
      const seg = c.peek().tok;
      if (seg.kind !== "word" && seg.kind !== "context"
        && !(seg.kind === "keyword" && seg.kw === KW.Self)) {
        reject(c.src, c.peekLo(), "expected a path segment after `.`");
      }
      name = `${name}.${c.wordName()}`;
      c.next();
    }
    const dotted = c.pos > nameStart + 1;
    if (c.isPunct(P.LParen)) {
      c.next();
      const fields = parsePatFieldsParen(c, constructors);
      expectPunct(c, P.RParen);
      return { kind: "variant", span: c.spanFrom(lo), path: name, fields, rest: false, braced: false };
    }
    if (c.isPunct(P.LBrace) && (braces || patFieldsFollow(c))) {
      const { fields, rest } = parsePatFieldsBrace(c, constructors);
      return { kind: "variant", span: c.spanFrom(lo), path: name, fields, rest, braced: true };
    }
    if (dotted) {
      return { kind: "variant", span: c.spanFrom(lo), path: name, fields: [], rest: false, braced: false };
    }
    return { kind: "name", span: c.spanFrom(lo), path: name };
  }
  reject(c.src, lo, `expected a pattern, found ${describe(c.peek())}`);
}

/** `(a, b)` variant fields, positionally named "0".."n" */
function parsePatFieldsParen(c: Cursor, constructors: boolean): PatField[] {
  const out: PatField[] = [];
  let i = 0;
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    // `..` rest pattern
    if (c.isPunct(P.Range)) {
      c.next();
      out.push({ name: "..", pat: { kind: "wildcard", span: c.spanFrom(c.peekLo()) }, shorthand: false });
      break;
    }
    out.push({ name: String(i), pat: parsePattern(c, constructors), shorthand: false });
    i += 1;
    if (!c.eatPunct(P.Comma)) break;
  }
  return out;
}

/** `{ a, b, .. }` variant fields */
function parsePatFieldsBrace(c: Cursor, constructors: boolean): { fields: PatField[]; rest: boolean } {
  c.next(); // `{`
  const fields: PatField[] = [];
  let rest = false;
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    if (c.eatPunct(P.Range)) {
      if (c.isPunct(P.Assign)) c.next(); // `..=`
      rest = true;
      continue;
    }
    if (c.eatPunct(P.Comma)) continue;
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context" && nameTok.kind !== "typeHead" && nameTok.kind !== "exprHead"
      && !(nameTok.kind === "keyword" && nameTok.kw === "Self")) {
      reject(c.src, c.peekLo(), "expected a variant field name");
    }
    const name = c.wordName();
    c.next();
    if (c.isPunct(P.Colon)) {
      c.next();
      fields.push({ name, pat: parsePattern(c, constructors), shorthand: false });
    } else {
      fields.push({ name, pat: { kind: "name", span: c.spanFrom(c.peekLo()), path: name }, shorthand: true });
    }
    if (c.eatPunct(P.Comma)) continue;
    if (!c.isPunct(P.RBrace)) reject(c.src, c.peekLo(), "expected `,` between variant fields");
  }
  c.next(); // `}`
  return { fields, rest };
}

// -- expressions ---------------------------------------------------------------

type BinOpKind = BinOp | "is" | "range" | "rangeInclusive";

const BINOP_PREC: Record<string, number> = {
  "||": 1, "&&": 2, "is": 3, "==": 4, "!=": 4,
  "<": 5, ">": 5, "<=": 5, ">=": 5,
  "|": 6, "^": 7, "&": 8, "<<": 9, ">>": 9,
  "+": 10, "-": 10, "*": 11, "/": 11, "%": 11,
  "..": 11, "..=": 11,
};

function binopAt(c: Cursor): BinOpKind | null {
  // a compound-assignment operator (`+=`) is not a binary operator here
  if (compoundOpAt(c) !== null) return null;
  const t = c.peek().tok;
  if (t.kind !== "punct") return null;
  const p = t.p;
  if (p === P.Or || p === P.And || p === P.Eq || p === P.Ne
    || p === P.Lt || p === P.Le || p === P.Gt || p === P.Ge
    || p === P.BitOr || p === P.BitXor || p === P.BitAnd
    || p === P.Shl || p === P.Shr
    || p === P.Add || p === P.Sub || p === P.Mul || p === P.Div || p === P.Rem) {
    const name = p === P.Or ? "||" : p === P.And ? "&&" : p === P.Eq ? "==" : p === P.Ne ? "!="
      : p === P.Lt ? "<" : p === P.Le ? "<=" : p === P.Gt ? ">" : p === P.Ge ? ">="
        : p === P.BitOr ? "|" : p === P.BitXor ? "^" : p === P.BitAnd ? "&"
          : p === P.Shl ? "<<" : p === P.Shr ? ">>"
            : p === P.Add ? "+" : p === P.Sub ? "-" : p === P.Mul ? "*" : p === P.Div ? "/" : "%";
    return name as BinOp;
  }
  if (p === P.Range) {
    if (c.isPunctAt(1, P.Assign) && c.peek(1).span.lo === c.peekHi()) return "rangeInclusive";
    return "range";
  }
  return null;
}

/** `is` as a binary operator (context word) */
function isAt(c: Cursor): boolean {
  return c.isCtx(CW.Is);
}

// -- range lowering ------------------------------------------------------------

function emitStdIterRangeCall(c: Cursor, lo: number, name: string, start: Expr, end: Expr): Expr {
  const head: Span = { lo, hi: lo };
  const stdPath: Expr = { kind: "path", span: head, name: "std" };
  const iter: Expr = { kind: "field", span: head, field: "iter", base: stdPath };
  const callee: Expr = { kind: "field", span: head, field: name, base: iter };
  return { kind: "call", span: c.spanFrom(lo), callee, typeArgs: [], args: [{ binder: "view", value: start }, { binder: "view", value: end }] };
}

function rangeCall(c: Cursor, lo: number, start: Expr, end: Expr, inclusive: boolean): Expr {
  return emitStdIterRangeCall(c, lo, inclusive ? "range_inclusive" : "range", start, end);
}

/** `..=b` in a for/comprehension/slice bound: wrap `b` in `std.iter.inclusive_bound` */
function inclusiveForBound(end: Expr, inclusive: boolean): Expr {
  if (!inclusive) return end;
  const span = end.span;
  const head: Span = { lo: span.hi, hi: span.hi };
  const stdPath: Expr = { kind: "path", span: head, name: "std" };
  const iter: Expr = { kind: "field", span: head, field: "iter", base: stdPath };
  const callee: Expr = { kind: "field", span: head, field: "inclusive_bound", base: iter };
  return { kind: "call", span, callee, typeArgs: [], args: [{ binder: "view", value: end }] };
}

// -- type-arg lookahead -------------------------------------------------------

/** Whether `<` at the cursor starts type arguments: a matching close followed by a call-ish token */
function exprTypeArgsFollow(c: Cursor): boolean {
  const n = c.tokens.length;
  let depth = 0; // angle depth
  let paren = 0;
  for (let i = c.pos; i < n; i++) {
    const t = c.tokens[i].tok;
    if (t.kind !== "punct") continue;
    if (t.p === P.Lt) { depth += 1; continue; }
    if (t.p === P.Gt) {
      depth -= 1;
      if (depth <= 0) return callishAfter(c, i + 1);
      continue;
    }
    if (t.p === P.Shr) {
      depth -= 2;
      if (depth <= 0) return callishAfter(c, i + 1);
      continue;
    }
    if (t.p === P.Ge) {
      depth -= 1;
      if (depth <= 0) return callishAfter(c, i + 1);
      continue;
    }
    if (t.p === P.LParen || t.p === P.LBracket) { paren += 1; continue; }
    if (t.p === P.LBrace) return false; // type args can't contain a block
    if (t.p === P.RParen || t.p === P.RBracket || t.p === P.RBrace) {
      paren -= 1;
      if (paren < 0) return false;
      continue;
    }
    if (t.p === P.Comma && paren === 0) continue;
    if (paren === 0 && (t.p === P.Semi || t.p === P.FatArrow)) return false;
    // binary operators can't appear inside type arguments — the `<` is a comparison
    if (depth > 0
      && (t.p === P.Or || t.p === P.And || t.p === P.Coalesce || t.p === P.Eq || t.p === P.Ne
        || t.p === P.Le || t.p === P.Add || t.p === P.Sub || t.p === P.Mul || t.p === P.Div
        || t.p === P.Rem || t.p === P.BitOr || t.p === P.BitXor || t.p === P.BitAnd
        || t.p === P.Shl)) return false;
    if (c.tokens[i].newline && paren === 0) return false;
  }
  return false;
}

function callishAfter(c: Cursor, at: number): boolean {
  if (at >= c.tokens.length) return false;
  const t = c.tokens[at].tok;
  if (t.kind !== "punct") return false;
  return t.p === P.LParen || t.p === P.Dot || t.p === P.LBracket || t.p === P.Question
    || (t.p === P.LBrace && !c.tokens[at].newline);
}

// -- expression pipeline --------------------------------------------------------

/** Parse one expression, leaving the delimiter or next statement alone. */
function parseExpr(c: Cursor, constructors = true): Expr {
  return parseExprRange(c, constructors, false);
}

/** Parse an expression; with `stopRange`, the operator chain stops at `..`/`..=`. */
function parseExprRange(c: Cursor, constructors: boolean, stopRange: boolean): Expr {
  if (c.depth >= MAX_PARSE_DEPTH) {
    reject(c.src, c.peekLo(), "expression nesting exceeds maximum parser depth");
  }
  c.depth += 1;
  try {
    return parseAssignTail(c, constructors, stopRange);
  } finally {
    c.depth -= 1;
  }
}

/** `=` and compound (`+=` etc.) assignment tail of an expression */
function parseAssignTail(c: Cursor, constructors: boolean, stopRange: boolean): Expr {
  const lo = c.peekLo();
  const value = parseCoalesceOperand(c, constructors, lo, stopRange);
  if (c.isPunct(P.Assign)) {
    c.next();
    const rhs = parseExprRange(c, constructors, stopRange);
    return { kind: "assign", span: c.spanFrom(lo), place: value, value: rhs };
  }
  const cop = compoundOpAt(c);
  if (cop !== null) {
    c.next(); // the binop half (`+`)
    c.next(); // the `=`
    const rhs = parseExprRange(c, constructors, stopRange);
    const bin: Expr = { kind: "binary", span: c.spanFrom(lo), op: cop, lhs: value, rhs };
    return { kind: "assign", span: c.spanFrom(lo), place: value, value: bin };
  }
  return value;
}

/** compound-assignment operator (`+=` etc., lexed as a binop token then `=`), or null */
function compoundOpAt(c: Cursor): BinOp | null {
  const t = c.peek().tok;
  if (t.kind !== "punct") return null;
  const p = t.p;
  const m: Record<string, BinOp> = {
    [P.Add]: "add", [P.Sub]: "sub", [P.Mul]: "mul", [P.Div]: "div", [P.Rem]: "rem",
    [P.BitAnd]: "bitAnd", [P.BitOr]: "bitOr", [P.BitXor]: "bitXor",
    [P.Shl]: "shl", [P.Shr]: "shr",
  };
  const op = m[p];
  if (op === undefined) return null;
  // the `=` must be adjacent (no newline) to form the compound operator
  if (!c.isPunctAt(1, P.Assign) || c.atNewline(1)) return null;
  return op;
}

/** `??` and postfix `catch {}`, above the binary operators. */
function parseCoalesceOperand(c: Cursor, constructors: boolean, lo: number, stopRange: boolean): Expr {
  let first = exprCatchSuffix(c, exprBinOp(c, constructors, 1, stopRange));
  if (!c.isPunct(P.Coalesce)) return first;
  const chain: Expr[] = [first];
  while (c.isPunct(P.Coalesce)) {
    const qLo = c.peekLo();
    c.next();
    if (!operandFollows(c)) {
      reject(c.src, qLo, "`??` needs a fallback after it: write (f()?)? to unwrap both fails and Option");
    }
    chain.push(exprCatchSuffix(c, exprBinOp(c, constructors, 1, stopRange)));
  }
  // right-fold: a ?? b ?? c = a ?? (b ?? c)
  let acc = chain[chain.length - 1];
  for (let i = chain.length - 2; i >= 0; i--) {
    acc = { kind: "default", span: c.spanFrom(lo), operand: chain[i], fallback: acc };
  }
  return acc;
}

function operandFollows(c: Cursor): boolean {
  const t = c.peek().tok;
  return t.kind === "word" || t.kind === "context" || t.kind === "typeHead" || t.kind === "exprHead"
    || t.kind === "number" || t.kind === "quoted" || t.kind === "bytes" || t.kind === "cstr" || t.kind === "char"
    || (t.kind === "keyword" && (t.kw === "true" || t.kw === "false" || t.kw === "self" || t.kw === "Self" || t.kw === "if"
      || t.kw === "match" || t.kw === "loop" || t.kw === "region" || t.kw === "view"
      || t.kw === "break" || t.kw === "continue" || t.kw === "return" || t.kw === "mut" || t.kw === "move"))
    || (t.kind === "punct" && (t.p === P.Bang || t.p === P.Sub || t.p === P.Tilde
      || t.p === P.LParen || t.p === P.LBracket || t.p === P.LBrace || t.p === P.Dollar
      || t.p === P.Question || t.p === P.Dot));
}

/** Postfix `expr catch { .. }`: lowers to a try with a wildcard arm. */
function exprCatchSuffix(c: Cursor, base: Expr): Expr {
  while (c.isCtx(CW.Catch) && !c.atNewline() && c.isPunctAt(1, P.LBrace)) {
    c.next();
    const arms = parseMatchArms(c);
    const passOn = arms.some((a) => a.pat.kind === "wildcard" && a.body.kind === "propagate");
    base = {
      kind: "try",
      span: c.spanFrom(base.span.lo),
      body: base,
      arms,
      passOn,
    };
  }
  return base;
}

/** Precedence-climbing binary operator chain, with `is` patterns and range lowering. */
function exprBinOp(c: Cursor, constructors: boolean, minPrec: number, stopRange: boolean): Expr {
  let left = exprOperand(c, constructors);
  while (true) {
    if (isAt(c)) {
      const prec = BINOP_PREC["is"];
      if (prec < minPrec) break;
      if (stopRange) break;
      const lo = c.peekLo();
      const isNewline = c.atNewline();
      c.next();
      if (isNewline && c.isPunct(P.LParen)) {
        // newline-leading `is(` is a call to `is`
        const args = exprArgs(c);
        left = { kind: "call", span: c.spanFrom(lo), callee: { kind: "path", span: { lo, hi: lo }, name: "is" }, typeArgs: [], args };
        continue;
      }
      const pat = parsePattern(c, constructors, false);
      left = { kind: "is", span: c.spanFrom(lo), value: left, pat };
      continue;
    }
    const op = binopAt(c);
    if (op === null) break;
    const prec = BINOP_PREC[op];
    if (prec < minPrec) break;
    if (stopRange && (op === "range" || op === "rangeInclusive")) break;
    const lo = c.peekLo();
    if (op === "range" || op === "rangeInclusive") {
      c.eatPunct(P.Range);
      if (op === "rangeInclusive") c.eatPunct(P.Assign);
      const rhs = exprOperand(c, constructors);
      left = rangeCall(c, lo, left, rhs, op === "rangeInclusive");
      continue;
    }
    c.next();
    const rhs = exprBinOp(c, constructors, prec + 1, stopRange);
    left = { kind: "binary", span: c.spanFrom(lo), op: op as BinOp, lhs: left, rhs };
  }
  return left;
}

/** Prefix operators (`! - ~`) and the primary operand. */
function exprOperand(c: Cursor, constructors: boolean): Expr {
  const prefixes: UnaryOp[] = [];
  while (true) {
    const t = c.peek().tok;
    if (t.kind !== "punct") break;
    let op: UnaryOp | null = null;
    if (t.p === P.Bang) op = "not";
    else if (t.p === P.Tilde) op = "bitNot";
    else if (t.p === P.Sub) {
      if (c.isKindAt(1, "number")) break; // `-5` is a literal, handled by the primary
      op = "neg";
    }
    if (op === null) break;
    prefixes.push(op);
    c.next();
  }
  let chain = exprStrong(c, constructors);
  for (let i = prefixes.length - 1; i >= 0; i--) {
    chain = { kind: "unary", span: chain.span, op: prefixes[i], operand: chain };
  }
  return chain;
}

/** True for expression kinds that can be followed by `.member` across a newline. */
function postfixableBase(e: Expr): boolean {
  return e.kind === "lit" || e.kind === "format";
}

/** True if the token is a word starting with a lowercase letter (method name). */
function isLowerWord(t: LexToken): boolean {
  const tok = t.tok;
  return tok.kind === "word" && tok.name.length > 0 && /^[a-z]/.test(tok.name);
}

/** Postfix members: `.f`, `.f(args)`, calls, indexing, `?`, constructs, tagged strings. */
function exprStrong(c: Cursor, constructors: boolean): Expr {
  const moveLo = c.peekLo();
  const moved = eatMove(c);
  let base = exprPrimary(c, constructors);
  if (moved) base = { kind: "move", span: c.spanFrom(moveLo), value: base };
  let canTag = base.kind === "path";
  let lastProp = false;
  while (true) {
    const t = c.peek().tok;
    if (t.kind === "punct" && t.p === P.Dot && (!c.atNewline() || (postfixableBase(base) && c.peek(1).tok.kind === "word" && isLowerWord(c.peek(1))))) {
      c.next();
      // quoted splice field: `.$name` / `.$(expr)` after a splice inside `quote { .. }`
      if (c.quoteDepth > 0 && c.isPunct(P.Dollar)) {
        c.next();
        let name = "";
        if (c.isPunct(P.LParen)) {
          c.next();
          const inner = parseExpr(c, constructors);
          expectPunct(c, P.RParen);
          name = "(" + inner.kind + ")";
        } else {
          name = c.wordName();
          c.next();
        }
        base = { kind: "spliceField", span: c.spanFrom(base.span.lo), base, name };
        canTag = false;
        lastProp = false;
        continue;
      }
      const nameTok = c.peek().tok;
      if (nameTok.kind !== "word" && !(nameTok.kind === "keyword" && (nameTok.kw === "Self" || nameTok.kw === "view" || (nameTok.kw !== "mut" && nameTok.kw !== "move")))
        && !(nameTok.kind === "context") && nameTok.kind !== "typeHead" && nameTok.kind !== "exprHead"
        && !(nameTok.kind === "number" && nameTok.num.intDigits !== null && /^[0-9]+$/.test(nameTok.num.intDigits))) {
        reject(c.src, c.peekLo(), `expected a member name after \`.\``);
      }
      const name = c.wordName();
      c.next();
      const fieldWord = nameTok.kind === "word";
      if (c.isPunct(P.Lt) && exprTypeArgsFollow(c)) {
        const typeArgs = parseTypeArgs(c);
        if (!c.atNewline() && c.isPunct(P.LParen)) {
          const args = exprArgs(c);
          exprTrailing(c, constructors, args);
          base = { kind: "dotCall", span: c.spanFrom(base.span.lo), recv: base, member: name, typeArgs, args };
        } else {
          const field: Expr = { kind: "field", span: c.spanFrom(base.span.lo), field: name, base };
          base = { kind: "applied", span: c.spanFrom(base.span.lo), base: field, typeArgs };
        }
        canTag = false;
      } else {
        base = { kind: "field", span: c.spanFrom(base.span.lo), field: name, base };
        canTag = canTag && fieldWord;
      }
      lastProp = false;
      continue;
    }
    if (t.kind === "quoted" && !c.atNewline() && canTag && c.peekLo() === base.span.hi) {
      const t2 = c.next();
      base = taggedStringExpr(c, base, t2);
      canTag = false;
      lastProp = false;
      continue;
    }
    if (t.kind === "punct" && t.p === P.LParen && !c.atNewline()) {
      if (lastProp) reject(c.src, c.peekLo(), "put '?' after the call: f(x)?");
      const args = exprArgs(c);
      exprTrailing(c, constructors, args);
      base = { kind: "call", span: c.spanFrom(base.span.lo), callee: base, typeArgs: [], args };
      canTag = false;
      lastProp = false;
      continue;
    }
    if (t.kind === "punct" && t.p === P.LBracket && !c.atNewline()) {
      c.next();
      base = parseIndexOrSlice(c, constructors, base);
      canTag = false;
      lastProp = false;
      continue;
    }
    if (t.kind === "punct" && t.p === P.Question) {
      c.next();
      base = { kind: "propagate", span: c.spanFrom(base.span.lo), operand: base };
      canTag = false;
      lastProp = true;
      continue;
    }
    if (t.kind === "punct" && t.p === P.LBrace && !c.atNewline()) {
      // `f { ... }` — a call with a block-closure argument, not a struct literal
      const bh = (c.matchHeader === null || c.depth > c.matchHeaderDepth + 1)
        ? blockClosureHeader(c) : null;
      if (bh) {
        const args: CallArg[] = [{ binder: "view" as Binder, value: parseBlockClosureWith(c, bh, constructors) }];
        base = { kind: "call", span: c.spanFrom(base.span.lo), callee: base, typeArgs: [], args };
        canTag = false;
        lastProp = false;
        continue;
      }
      if ((c.matchHeader === null || c.depth > c.matchHeaderDepth + 1)
        && (constructors || (c.ifCondDepth !== 0 && c.depth >= c.ifCondDepth && c.ifCondPreferFields))
        && (base.kind === "path" || base.kind === "field" || base.kind === "implicitVariant" || base.kind === "spliceField")) {
        base = parseConstruct(c, base, constructors);
        canTag = false;
        lastProp = false;
        continue;
      }
      break;
    }
    break;
  }
  return base;
}

function taggedStringExpr(c: Cursor, tag: Expr, t: LexToken): Expr {
  const parts = stringExprParts(c, t);
  const tagName = tag.kind === "path" ? tag.name : null;
  return { kind: "format", span: { lo: tag.span.lo, hi: t.span.hi }, tag: tagName, parts };
}

/** `[x]`, `[a..b]`, `[..b]`, `[a..]` */
function parseIndexOrSlice(c: Cursor, constructors: boolean, base: Expr): Expr {
  const lo = c.peekLo();
  if (c.isPunct(P.Range)) {
    const inclusive = eatRangeOp(c);
    const hi = c.isPunct(P.RBracket) ? null : parseSliceUpper(c, constructors, inclusive);
    expectPunct(c, P.RBracket);
    return { kind: "byteSlice", span: c.spanFrom(lo), base, lo: null, hi };
  }
  const index = parseExprRange(c, constructors, true);
  if (c.isPunct(P.Range)) {
    const inclusive = eatRangeOp(c);
    const hi = c.isPunct(P.RBracket) ? null : parseSliceUpper(c, constructors, inclusive);
    expectPunct(c, P.RBracket);
    return { kind: "byteSlice", span: c.spanFrom(lo), base, lo: index, hi };
  }
  expectPunct(c, P.RBracket);
  return { kind: "index", span: c.spanFrom(lo), base, index };
}

function parseSliceUpper(c: Cursor, constructors: boolean, inclusive: boolean): Expr {
  const end = parseExprRange(c, constructors, true);
  return inclusiveForBound(end, inclusive);
}

/** consume `..`/`..=`; returns inclusivity */
function eatRangeOp(c: Cursor): boolean {
  if (!c.eatPunct(P.Range)) return false;
  if (c.isPunct(P.Assign) && c.peekLo() === c.lastHi) {
    c.next();
    return true;
  }
  return false;
}

/** a call's same-line trailing closure: `f(a) { .. }` or `f(a) |x: T| ...` */
/** whether `|` at the cursor starts a pipe closure (`|x: T| ..`), not bitwise or */
function pipeClosureFollows(c: Cursor): boolean {
  if (c.atNewline() || !c.isPunct(P.BitOr)) return false;
  let at = c.pos + 1;
  if (at >= c.tokens.length || c.tokens[at].newline) return false;
  const binder = c.tokens[at].tok;
  if (binder.kind === "keyword" && (binder.kw === "mut" || binder.kw === "move")) {
    at += 1;
  } else if (binder.kind === "keyword" && binder.kw === "view") {
    if (at + 1 >= c.tokens.length || c.tokens[at + 1].newline) return false;
    const next = c.tokens[at + 1].tok;
    if (next.kind === "punct" && next.p === P.Colon) return false;
    at += 1;
  } else {
    return false;
  }
  if (at + 1 >= c.tokens.length) return false;
  const t = c.tokens[at];
  const after = c.tokens[at + 1].tok;
  return !t.newline && !c.tokens[at + 1].newline
    && after.kind === "punct" && after.p === P.Colon
    && (t.tok.kind === "word" || t.tok.kind === "context" || t.tok.kind === "typeHead");
}

function exprTrailing(c: Cursor, constructors: boolean, args: CallArg[]): void {
  if (c.atNewline()) return;
  if (c.isPunct(P.LBrace) && (c.matchHeader === null || c.depth > c.matchHeaderDepth + 1)) {
    const header = blockClosureHeader(c);
    // A clear closure header (`|..|`, `name =>`, `(..) =>`) is always a
    // closure argument; a bare `{` only when constructors are allowed.
    if (header !== null || constructors) {
      const closure = header !== null
        ? parseBlockClosureWith(c, header, constructors)
        : parseBareBlockClosure(c);
      args.push({ binder: "view", value: closure });
      return;
    }
  }
  if ((constructors || (c.ifCondDepth !== 0 && c.ifCondPreferFields)) && c.isPunct(P.BitOr)
    && pipeClosureFollows(c)) {
    args.push({ binder: "view", value: parsePipeClosure(c, constructors) });
  }
}

function parseBareBlockClosure(c: Cursor): Expr {
  const lo = c.peekLo();
  const body = parseBlock(c);
  return { kind: "closure", span: c.spanFrom(lo), spelling: "block", params: [], ret: null, body };
}

// -- primary ------------------------------------------------------------------

/** True when the token immediately before `pos` is a binary operator, meaning the
 * current word is an operand of a binary expression rather than an expr head. */
function prevIsBinaryOp(c: Cursor): boolean {
  if (c.pos === 0) return false;
  const prev = c.tokens[c.pos - 1].tok;
  if (prev.kind !== "punct") return false;
  return prev.p === P.Eq || prev.p === P.Ne || prev.p === P.Lt || prev.p === P.Gt
    || prev.p === P.Le || prev.p === P.Ge || prev.p === P.Add || prev.p === P.Sub
    || prev.p === P.Mul || prev.p === P.Div || prev.p === P.Rem
    || prev.p === P.BitAnd || prev.p === P.BitOr || prev.p === P.BitXor
    || prev.p === P.Shl || prev.p === P.Shr || prev.p === P.And || prev.p === P.Or
    || prev.p === P.Coalesce;
}

function exprPrimary(c: Cursor, constructors: boolean): Expr {
  const lo = c.peekLo();
  const t = c.peek().tok;
  switch (t.kind) {
    case "number": {
      const text = c.peek().text;
      const prev = c.pos > 0 ? c.tokens[c.pos - 1].tok : null;
      if (prev !== null && prev.kind === "punct" && prev.p === P.Sub) {
        if (!/^(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9_]+)?)(?:[iu](?:8|16|32|64|128))?$/.test(text)) {
          reject(c.src, lo, "integer magnitude exceeds suffix range");
        }
      }
      c.next();
      return { kind: "lit", span: c.spanFrom(lo), spelling: text };
    }
    case "quoted": {
      const t2 = c.next();
      return stringExpr(c, t2);
    }
    case "char":
    case "cstr":
    case "bytes": {
      const spell = c.peek().text;
      c.next();
      return { kind: "lit", span: c.spanFrom(lo), spelling: spell };
    }
    case "pin": {
      // a pin alone is not a valid expression head
      reject(c.src, lo, `expected an expression, found ${describe(c.peek())}`);
    }
    case "punct": {
      const p = t.p;
      if (p === P.Dot) {
        c.next();
        if (c.isPunct(P.LBrace) && !c.atNewline()) {
          const head: Expr = { kind: "implicitVariant", span: { lo, hi: lo }, name: "" };
          return parseConstruct(c, head, constructors);
        }
        const nameTok = c.peek().tok;
        if (nameTok.kind !== "word" && nameTok.kind !== "context"
          && !(nameTok.kind === "keyword" && nameTok.kw === "Self")) {
          reject(c.src, c.peekLo(), "expected a variant name after `.`");
        }
        const vname = c.wordName();
        c.next();
        return { kind: "implicitVariant", span: c.spanFrom(lo), name: vname };
      }
      if (p === P.LBrace) {
        const header = blockClosureHeader(c);
        if (header !== null) return parseBlockClosureWith(c, header, constructors);
        return parseControl(c, constructors);
      }
      if (p === P.LParen) {
        c.next();
        if (c.isPunct(P.RParen)) {
          c.next();
          return { kind: "lit", span: c.spanFrom(lo), spelling: "()" };
        }
        const inner = parseExpr(c, constructors);
        if (c.eatPunct(P.Comma)) {
          return parseTupleTail(c, constructors, lo, inner);
        }
        expectPunct(c, P.RParen);
        return inner;
      }
      if (p === P.LBracket) {
        return parseListExpr(c);
      }
      if (p === P.BitOr || p === P.Or) {
        return parsePipeClosure(c, constructors);
      }
      if (p === P.Sub && c.isKindAt(1, "number")) {
        c.next();
        const spelling = "-" + c.peek().text;
        c.next();
        return { kind: "lit", span: c.spanFrom(lo), spelling };
      }
      if (p === "$$") {
        // `$$` is a literal dollar; a single `$` starts a written hole
        if (c.isPunctAt(1, "$$")) {
          c.next();
          c.next();
          return { kind: "lit", span: c.spanFrom(lo), spelling: "$$" };
        }
        return parseQuoteDollar(c);
      }
      if (p === P.Question) {
        c.next();
        const numTok = c.peek();
        if (numTok.tok.kind !== "number") {
          // bare `?` is an error-propagating hole (e.g. `_ => ?`)
          return { kind: "propagate", span: c.spanFrom(lo), operand: { kind: "lit", span: c.spanFrom(lo), spelling: "()" } };
        }
        if (numTok.text.endsWith("u32") || numTok.text.endsWith("u64")) {
          reject(c.src, numTok.span.lo, "expected unsuffixed hole number");
        }
        c.next();
        expectPunct(c, P.Colon, "expected `:` after the hole number");
        const ty = parseType(c);
        return { kind: "hole", span: c.spanFrom(lo), name: "h" + numTok.text.replace(/[^0-9]/g, ""), ty };
      }
      reject(c.src, lo, `expected an expression, found \`${p}\``);
    }
    case "keyword": {
      if (t.kw === "true" || t.kw === "false") {
        c.next();
        return { kind: "lit", span: c.spanFrom(lo), spelling: t.kw };
      }
      if (t.kw === "self") {
        c.next();
        return { kind: "path", span: c.spanFrom(lo), name: "self" };
      }
      if (t.kw === "Self" && c.isPunctAt(1, P.Dot)) {
        c.next();
        return { kind: "path", span: c.spanFrom(lo), name: "Self" };
      }
      if (t.kw === "recur") {
        rejectCode(c.src, lo, "old-syntax", "`recur` was removed; write `continue(args)` instead");
      }
      if (t.kw === "mut") {
        reject(c.src, lo, "`mut` can't start this expression: it goes before a parameter, an argument (`f(mut x)`) or a loop's list (`for x in mut xs`). Elsewhere, change the value itself, as in `c.n += 1` or `v.push(1)`. To name something `mut`, use `r#mut`");
      }
      if (t.kw === "region") {
        rejectCode(c.src, lo, "old-syntax", "`region { .. }` was removed; write `provide { std.mem.Arena } { .. }` instead");
      }
      if (t.kw === "if" || t.kw === "match" || t.kw === "for" || t.kw === "loop" || t.kw === "while"
        || t.kw === "continue" || t.kw === "break" || t.kw === "return") {
        return parseControl(c, constructors);
      }
      return exprWordPrimary(c, constructors, lo);
    }
    case "exprHead": {
      if (t.kw === "try" && !exprHeadIsName(c, "try")) return parseControl(c, constructors);
      if (t.kw === "assert") {
        if (!c.atNewline() && c.isKwAt(1, "let")) {
          rejectCode(c.src, lo, "parse", "`assert let` is not valid syntax; write `let assert <pat> = <expr>` instead");
        }
        if (assertTakesOperand(c)) return parseControl(c, constructors);
      }
      if (t.kw === "quote" && c.isPunctAt(1, P.LBrace) && !quoteIsOperand(c)) {
        c.next();
        const prevQuote = c.quoteDepth;
        c.quoteDepth += 1;
        const body = parseBlock(c);
        c.quoteDepth = prevQuote;
        return { kind: "quote", span: c.spanFrom(lo), lo: body.span.lo, hi: body.span.hi };
      }
      if (t.kw === "provide" && c.isPunctAt(1, P.LBrace)) {
        if (constructors || provideHasSecondBrace(c)) {
          c.next();
          const items = parseProvideItems(c, constructors);
          const body = parseBlock(c);
          return { kind: "provide", span: c.spanFrom(lo), items, body };
        }
        return exprWordPrimary(c, constructors, lo);
      }
      const concHead = (c.matchHeader === null || c.depth > c.matchHeaderDepth + 1) && !prevIsBinaryOp(c) &&
        ((t.kw === "scope" && (c.isPunctAt(1, P.LBrace) || c.isPunctAt(1, P.LParen)))
        || ((t.kw === "all" || t.kw === "race" || t.kw === "race_ok" || t.kw === "fork") && c.isPunctAt(1, P.LBrace))
        || (t.kw === "with_timeout" && c.isPunctAt(1, P.LParen)));
      if (concHead) {
        return parseConcHead(c, constructors, lo, t.kw);
      }
      if (t.kw === "fail" && !exprHeadIsName(c, "fail")) {
        c.next();
        const value = parseExprRange(c, constructors, false);
        return { kind: "fail", span: c.spanFrom(lo), value };
      }
      return exprWordPrimary(c, constructors, lo);
    }
    case "word":
    case "context":
    case "typeHead": {
      // standalone `catch { .. }` — a catch block with labeled closure params
      if (t.kind === "context" && t.kw === CW.Catch && c.isPunctAt(1, P.LBrace)) {
        c.next(); // `catch`
        const arms = parseMatchArms(c);
        const passOn = arms.some((a) => a.pat.kind === "wildcard" && a.body.kind === "propagate");
        return { kind: "try", span: c.spanFrom(lo), body: { kind: "lit", span: c.spanFrom(lo), spelling: "()" }, arms, passOn };
      }
      return exprWordPrimary(c, constructors, lo);
    }
    default:
      reject(c.src, lo, `expected an expression, found ${describe(c.peek())}`);
  }
}

/** whether an expression-head word is being used as a plain name (`try.foo`, `fail.foo`) */
function exprHeadIsName(c: Cursor, _head: string): boolean {
  const n = c.peek(1).tok;
  if (n.kind === "punct" && n.p === P.Dot) return !c.peek(1).newline && c.peek(1).span.lo > c.peekHi();
  return false;
}

/** whether `quote` is an operand (not the quote-block construct) — true when the
 *  previous token is a binary operator that puts `quote` in RHS-operand position.
 *  Expression-start positions (`=`, `(`, `[`, `,`, `=>`, …) still allow the construct. */
function quoteIsOperand(c: Cursor): boolean {
  if (c.pos === 0) return false;
  const prev = c.tokens[c.pos - 1].tok;
  if (prev.kind !== "punct") return false;
  const p = prev.p;
  return p === P.Eq || p === P.Ne || p === P.Lt || p === P.Gt || p === P.Le || p === P.Ge
    || p === P.Shl || p === P.Shr || p === P.And || p === P.Or || p === P.Coalesce
    || p === P.Add || p === P.Sub || p === P.Mul || p === P.Div || p === P.Rem
    || p === P.BitAnd || p === P.BitOr || p === P.BitXor
    || p === P.Range;
}

function provideHasSecondBrace(c: Cursor): boolean {
  // `provide { items } { body }`: the items brace closes and a brace follows
  const after = skipBalancedBraces(c, c.pos + 1);
  return after !== null && after < c.tokens.length
    && c.tokens[after].tok.kind === "punct" && (c.tokens[after].tok as { p: Punct }).p === P.LBrace;
}

/** a word as an expression primary: path, pinned path, or head of a call/applied/closure */
function exprWordPrimary(c: Cursor, constructors: boolean, lo: number): Expr {
  const nameTok = c.peek().tok;
  let name: string;
  if (nameTok.kind === "word") {
    name = c.wordName();
  } else if (nameTok.kind === "keyword" || nameTok.kind === "context" || nameTok.kind === "typeHead" || nameTok.kind === "exprHead") {
    name = c.wordName();
  } else {
    reject(c.src, lo, `expected a name, found ${describe(c.peek())}`);
  }
  c.next();
  let path: Expr;
  if (c.isKind("pin") && c.peekLo() === c.peekHi()) {
    const pinTok = c.next();
    const pinText = pinTok.text.startsWith("@#") ? pinTok.text.slice(2) : pinTok.text;
    path = { kind: "pinned", span: c.spanFrom(lo), name, pin: pinText };
  } else {
    path = { kind: "path", span: c.spanFrom(lo), name };
  }
  if (c.isPunct(P.Lt) && exprTypeArgsFollow(c)) {
    const typeArgs = parseTypeArgs(c);
    if (!c.atNewline() && c.isPunct(P.LParen)) {
      const args = exprArgs(c);
      exprTrailing(c, constructors, args);
      return { kind: "call", span: c.spanFrom(lo), callee: path, typeArgs, args };
    }
    if (constructors && !c.atNewline() && c.isPunct(P.LBrace) && blockBindersFollow(c)) {
      const closure = parseBlockClosure(c, constructors);
      return { kind: "call", span: c.spanFrom(lo), callee: path, typeArgs, args: [{ binder: "view", value: closure }] };
    }
    return { kind: "applied", span: c.spanFrom(lo), base: path, typeArgs };
  }
  return path;
}

/** `block_binders_follow`: `{` then `|params|` (a block closure header) */
function blockBindersFollow(c: Cursor): boolean {
  return c.isPunctAt(1, P.BitOr);
}

// -- call arguments ------------------------------------------------------------

interface RawArg {
  binder: Binder;
  value: Expr;
  label: string | null;
}

function exprArgs(c: Cursor): CallArg[] {
  if (!c.eatPunct(P.LParen)) {
    reject(c.src, c.peekLo(), "expected `(`");
  }
  const raw: RawArg[] = [];
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    let label: string | null = null;
    const nameTok = c.peek().tok;
    if (nameTok.kind === "word" && c.isPunctAt(1, P.Colon)) {
      label = c.wordName();
      c.next();
      c.next(); // `:`
    }
    const value = c.isKw(KW.Let) ? parseLetStmt(c) : parseExpr(c, true);
    raw.push({ binder, value, label });
    parseSep(c, P.RParen, "comma, newline");
  }
  expectPunct(c, P.RParen);
  return regroupArgs(c, raw);
}

/** labeled tail args regroup into one construct: `V(a, b: v)` → Construct{..} */
function regroupArgs(c: Cursor, raw: RawArg[]): CallArg[] {
  const labeled = raw.filter((r) => r.label !== null);
  if (labeled.length === 0) return raw.map((r) => ({ binder: r.binder, value: r.value }));
  const positional = raw.filter((r) => r.label === null);
  const fields: ExprField[] = labeled.map((r) => ({ name: r.label!, value: r.value, shorthand: false }));
  const head: Expr = { kind: "implicitVariant", span: { lo: fields[0].value.span.lo, hi: fields[0].value.span.lo }, name: "" };
  const construct: Expr = {
    kind: "construct",
    span: c.spanFrom(raw[0].value.span.lo),
    head,
    fields,
    update: positional.length > 0 ? positional[0].value : null,
  };
  // one positional becomes the construct's update; multiple positionals stay
  // as separate args with the labeled fields folded into a trailing construct
  if (positional.length <= 1) {
    return [{ binder: "view", value: construct }];
  }
  return [
    ...positional.map((r) => ({ binder: r.binder, value: r.value })),
    { binder: "view", value: construct },
  ];
}

// -- constructs ----------------------------------------------------------------

/** `head { a: v, b, ..rest }` */
function parseConstruct(c: Cursor, head: Expr, constructors: boolean): Expr {
  const lo = c.peekLo();
  c.next(); // `{`
  const fields: ExprField[] = [];
  let update: Expr | null = null;
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    if (c.eatPunct(P.Range)) {
      if (c.isPunct(P.Assign)) c.next();
      update = parseExprRange(c, constructors, true);
      parseSep(c, P.RBrace, "comma, newline");
      continue;
    }
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context" && nameTok.kind !== "typeHead" && nameTok.kind !== "exprHead"
      && !(nameTok.kind === "keyword" && (nameTok.kw === KW.Self || nameTok.kw === KW.View || (nameTok.kw !== KW.Mut && nameTok.kw !== KW.Move)))) {
      reject(c.src, c.peekLo(), "expected a field name");
    }
    const name = c.wordName();
    c.next();
    if (c.isPunct(P.Colon)) {
      c.next();
      fields.push({ name, value: parseExpr(c, true), shorthand: false });
    } else {
      fields.push({ name, value: { kind: "path", span: c.spanFrom(c.peekLo()), name }, shorthand: true });
    }
    parseSep(c, P.RBrace, "comma, newline");
  }
  expectPunct(c, P.RBrace);
  return { kind: "construct", span: c.spanFrom(lo), head, fields, update };
}

// -- closures ------------------------------------------------------------------

/** classify a block-closure header at `{`; null means a plain block */
function blockClosureHeader(c: Cursor): "binders" | "parenReturn" | "parenMissing" | "unparenReturn" | null {
  if (!c.isPunct(P.LBrace)) return null;
  const next = c.peek(1).tok;
  if (next.kind === "punct" && next.p === P.BitOr) return "binders";
  if (next.kind === "punct" && next.p === P.LParen) {
    // `(params) -> R =>` or `(params) =>`
    const close = skipParenGroup(c, c.pos + 1);
    if (close === null) return null;
    const after = c.tokens[close].tok;
    if (after.kind === "punct" && after.p === P.Arrow) return "parenReturn";
    if (after.kind === "punct" && after.p === P.FatArrow) return "parenMissing";
    return null;
  }
  // `name =>`, `mut name =>`, `move name =>`, or `name: Type =>`
  let wi = 1;
  if (c.peek(wi).tok.kind === "keyword" && (c.peek(wi).tok as { kw: string }).kw === "mut") wi = 2;
  else if (c.peek(wi).tok.kind === "keyword" && (c.peek(wi).tok as { kw: string }).kw === "move") wi = 2;
  if (c.peek(wi).tok.kind === "word") {
    if (c.isPunctAt(wi + 1, P.FatArrow) && !c.atNewline(wi + 1)) return "unparenReturn";
    // `name: Type =>` — labeled closure param with type
    if (c.isPunctAt(wi + 1, P.Colon) && !c.atNewline(wi + 1)) {
      // find the `=>` after the type
      let j = c.pos + wi + 2;
      let depth = 0;
      while (j < c.tokens.length) {
        const tk = c.tokens[j].tok;
        if (tk.kind === "punct") {
          if (tk.p === P.LParen || tk.p === P.LBracket || tk.p === P.LBrace) depth += 1;
          else if (tk.p === P.RParen || tk.p === P.RBracket || tk.p === P.RBrace) {
            if (depth === 0) break;
            depth -= 1;
          } else if (tk.p === P.FatArrow && depth === 0 && !c.tokens[j].newline) return "unparenReturn";
          else if (tk.p === P.Comma && depth === 0) break;
          else if (tk.p === P.Semi && depth === 0) break;
        }
        if (c.tokens[j].newline && depth === 0 && tk.kind !== "number" && tk.kind !== "word") break;
        j += 1;
      }
    }
    // `a, b =>` — multiple unnamed closure params, comma-separated
    if (c.isPunctAt(wi + 1, P.Comma) && !c.atNewline(wi + 1)) {
      let j = c.pos + wi + 2;
      let depth = 0;
      while (j < c.tokens.length) {
        const tk = c.tokens[j].tok;
        if (tk.kind === "punct") {
          if (tk.p === P.LParen || tk.p === P.LBracket || tk.p === P.LBrace) depth += 1;
          else if (tk.p === P.RParen || tk.p === P.RBracket || tk.p === P.RBrace) {
            if (depth === 0) break;
            depth -= 1;
          } else if (tk.p === P.FatArrow && depth === 0 && !c.tokens[j].newline) return "unparenReturn";
          else if (tk.p === P.Comma && depth === 0) { j += 1; continue; }
          else if (tk.p === P.Semi && depth === 0) break;
        }
        if (c.tokens[j].newline && depth === 0 && tk.kind !== "number" && tk.kind !== "word") break;
        j += 1;
      }
    }
  }
  return null;
}

function skipParenGroup(c: Cursor, open: number): number | null {
  let depth = 0;
  for (let i = open; i < c.tokens.length; i++) {
    const t = c.tokens[i].tok;
    if (t.kind !== "punct") continue;
    if (t.p === P.LParen) depth += 1;
    else if (t.p === P.RParen) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return null;
}

function parseBlockClosure(c: Cursor, constructors: boolean): Expr {
  const header = blockClosureHeader(c);
  if (header === null) {
    // called only when binders are known to follow
    return parseBlockClosureWith(c, "binders", constructors);
  }
  return parseBlockClosureWith(c, header, constructors);
}

function parseBlockClosureWith(c: Cursor, header: "binders" | "parenReturn" | "parenMissing" | "unparenReturn", _constructors: boolean): Expr {
  const lo = c.peekLo(); // `{`
  let params: ClosureParam[] = [];
  let ret: Type | null = null;
  c.next(); // `{`
  if (header === "binders") {
    params = parsePipeParams(c);
    expectPunct(c, P.BitOr);
    ret = parseOptionalArrow(c);
  } else if (header === "parenReturn" || header === "parenMissing") {
    expectPunct(c, P.LParen);
    params = parseClosureParams(c);
    expectPunct(c, P.RParen);
    if (header === "parenReturn") ret = parseOptionalArrow(c);
  } else {
    // unparenReturn: `name =>`, `name: Type =>`, `mut name =>`, or `a, b =>`
    params = [];
    while (true) {
      let binder: Binder = "view";
      if (eatMove(c)) binder = "move";
      else if (eatMut(c)) binder = "mut";
      const nameTok = c.peek().tok;
      if (nameTok.kind !== "word" && nameTok.kind !== "context") reject(c.src, c.peekLo(), "expected a closure parameter");
      const pname = c.wordName();
      const pspan = c.peek().span;
      c.next();
      // `name: Type` — labeled closure param with type annotation
      let pty: Type | null = null;
      if (c.isPunct(P.Colon)) {
        c.next();
        pty = parseType(c);
      }
      params.push({ name: pname, binder, ty: pty, span: pspan });
      if (!c.eatPunct(P.Comma)) break;
    }
  }
  expectPunct(c, P.FatArrow, "expected `=>` in the closure header");
  let body: Expr;
  if (c.isPunct(P.LBrace) && !c.atNewline()) {
    body = parseBlock(c);
  } else {
    body = parseBlockStmt(c);
    if (c.isPunct(P.RBrace)) c.next(); // close the block-closure brace
  }
  return { kind: "closure", span: c.spanFrom(lo), spelling: "block", params, ret, body };
}

/** `|x: T, y|` parameter list */
function parsePipeParams(c: Cursor): ClosureParam[] {
  const out: ClosureParam[] = [];
  while (!c.isPunct(P.BitOr) && !c.atEnd()) {
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    const nameTok = c.peek().tok;
    if (nameTok.kind === "keyword" && nameTok.kw === KW.Underscore) {
      c.next();
      out.push({ name: "", binder, ty: null, span: c.spanFrom(c.peekLo()) });
    } else if (nameTok.kind === "word" || nameTok.kind === "context"
      || (nameTok.kind === "keyword" && nameTok.kw === "Self")
      || nameTok.kind === "typeHead") {
      const span = c.peek().span;
      const name = c.wordName();
      c.next();
      let ty: Type | null = null;
      if (c.isPunct(P.Colon)) {
        c.next();
        ty = parseType(c);
      }
      out.push({ name, binder, ty, span });
    } else {
      reject(c.src, c.peekLo(), "expected a closure parameter name");
    }
    if (!c.eatPunct(P.Comma)) break;
  }
  return out;
}

/** `(x: T, y)` closure parameter list */
function parseClosureParams(c: Cursor): ClosureParam[] {
  const out: ClosureParam[] = [];
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    const nameTok = c.peek().tok;
    if (nameTok.kind === "keyword" && nameTok.kw === KW.Underscore) {
      c.next();
      out.push({ name: "", binder, ty: null, span: c.spanFrom(c.peekLo()) });
    } else if (nameTok.kind === "word" || (nameTok.kind === "keyword" && nameTok.kw === "Self")
      || nameTok.kind === "typeHead") {
      const span = c.peek().span;
      const name = c.wordName();
      c.next();
      let ty: Type | null = null;
      if (c.isPunct(P.Colon)) {
        c.next();
        ty = parseType(c);
      }
      out.push({ name, binder, ty, span });
    } else {
      reject(c.src, c.peekLo(), "expected a closure parameter name");
    }
    if (!c.eatPunct(P.Comma)) break;
  }
  return out;
}

/** `|p: T, q| ret? body` */
function parsePipeClosure(c: Cursor, constructors: boolean): Expr {
  const lo = c.peekLo();
  const opener = c.peek().tok;
  c.next(); // `|` or `||`
  // `||` shorthand: no params, no closing `|`
  const params = opener.kind === "punct" && opener.p === P.Or ? [] : parsePipeParams(c);
  if (opener.kind !== "punct" || opener.p !== P.Or) expectPunct(c, P.BitOr);
  const ret = parseOptionalArrow(c);
  let body: Expr;
  if (c.isPunct(P.LBrace) && !c.atNewline()) {
    body = parseBlock(c);
  } else {
    body = parseExpr(c, constructors);
  }
  return { kind: "closure", span: c.spanFrom(lo), spelling: "pipe", params, ret, body };
}

// -- list / comprehension -------------------------------------------------------

function parseListExpr(c: Cursor): Expr {
  const lo = c.peekLo();
  c.next(); // `[`
  if (c.isPunct(P.RBracket)) {
    c.next();
    return { kind: "list", span: c.spanFrom(lo), items: [] };
  }
  const first = parseExpr(c, true);
  if (c.isPunct(P.Semi)) {
    // repeat literal: `[v; N]`
    c.next(); // `;`
    const at = c.peekLo();
    if (!c.isKind("number")) reject(c.src, at, "expected a literal array repeat length");
    const len = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
    c.next();
    expectPunct(c, P.RBracket, "expected `]` after the repeat length");
    return { kind: "repeat", span: c.spanFrom(lo), value: first, len };
  }
  if (c.isKw(KW.For)) {
    // comprehension: `[item for pat in src if filter]`
    const item = first;
    expectKw(c, KW.For);
    const pat = parsePattern(c, true);
    let ty: Type | null = null;
    if (c.isPunct(P.Colon)) {
      c.next();
      ty = parseType(c);
    }
    expectCtx(c, CW.In);
    let access: Binder = "view";
    if (eatMove(c)) access = "move";
    else if (eatMut(c)) access = "mut";
    const source = parseForSource(c, true, access);
    let filter: Expr | null = null;
    if (c.eatKw(KW.If)) {
      filter = parseExpr(c, true);
    }
    expectPunct(c, P.RBracket);
    return { kind: "comprehension", span: c.spanFrom(lo), item, pat, ty, source, filter };
  }
  const items: Expr[] = [first];
  parseSep(c, P.RBracket, "comma, newline");
  while (!c.isPunct(P.RBracket) && !c.atEnd()) {
    if (c.isPunct(P.Range) && c.isPunctAt(1, P.Dollar)) {
      reject(c.src, c.peekLo(), "list splices are not supported in this milestone");
    }
    items.push(parseExpr(c, true));
    parseSep(c, P.RBracket, "comma, newline");
  }
  expectPunct(c, P.RBracket);
  return { kind: "list", span: c.spanFrom(lo), items };
}

/** `for pat in start..end` source or a plain sequence */
function parseForSource(c: Cursor, constructors: boolean, access: Binder): ForSource {
  if (c.isPunct(P.Range)) {
    // `..end` / `..=end`: the start is implicit 0
    const inclusive = eatRangeOp(c);
    const end = inclusiveForBound(parseExprRange(c, constructors, true), inclusive);
    return { kind: "range", start: { kind: "lit", span: end.span, spelling: "0" }, end };
  }
  const start = parseExprRange(c, constructors, true);
  if (c.isPunct(P.Range)) {
    const inclusive = eatRangeOp(c);
    const end = c.isPunct(P.RBracket) || c.isPunct(P.RBrace) || c.atEnd()
      ? null
      : inclusiveForBound(parseExprRange(c, constructors, true), inclusive);
    return { kind: "range", start, end };
  }
  return { kind: "seq", access, seq: start };
}

function expectCtx(c: Cursor, k: ContextWord): void {
  if (!c.eatCtx(k)) reject(c.src, c.peekLo(), `expected \`${k}\``);
}

// -- concurrency heads -----------------------------------------------------------

function parseConcHead(c: Cursor, constructors: boolean, lo: number, head: ExprHead): Expr {
  c.next(); // the expr-head word
  switch (head) {
    case "fork": {
      const body = parseBlock(c);
      return { kind: "fork", span: c.spanFrom(lo), body };
    }
    case "with_timeout": {
      expectPunct(c, P.LParen);
      const delay = parseExpr(c, constructors);
      expectPunct(c, P.RParen);
      const body = parseBlock(c);
      return { kind: "withTimeout", span: c.spanFrom(lo), delay, body };
    }
    case "all":
    case "race":
    case "race_ok": {
      const arms: Expr[] = [];
      while (c.isPunct(P.LBrace) && !c.atNewline()) {
        arms.push(parseBlock(c));
        if (c.eatPunct(P.Comma) || c.atNewline()) continue;
        if (c.isPunct(P.LBrace)) continue;
        break;
      }
      if (arms.length === 0) reject(c.src, c.peekLo(), "expected a brace arm");
      if (head === "all") return { kind: "all", span: c.spanFrom(lo), arms };
      return { kind: "race", span: c.spanFrom(lo), arms, okOnly: head === "race_ok" };
    }
    case "scope": {
      let maxConcurrency: number | null = null;
      if (c.isPunct(P.LParen)) {
        expectPunct(c, P.LParen);
        if (!c.isKind("number")) reject(c.src, c.peekLo(), "expected a scope concurrency limit");
        maxConcurrency = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
        c.next();
        expectPunct(c, P.RParen);
      } else if (c.isPunct(P.LBrace)) {
        // `scope { n } { body }`: a single literal then a brace is the limit form
        const save = c.pos;
        c.next();
        if (c.isKind("number") && skipBalancedBraces(c, c.pos) !== null
          && c.isPunct(P.LBrace)) {
          maxConcurrency = Number.parseInt(c.peek().text.replace(/[^0-9]/g, ""), 10);
          c.next();
          expectPunct(c, P.RBrace);
        } else {
          c.pos = save;
        }
      }
      const body = parseBlock(c);
      return { kind: "scope", span: c.spanFrom(lo), maxConcurrency, body };
    }
    default:
      reject(c.src, lo, `unexpected expression head \`${head}\``);
  }
}

// -- quote dollars / holes --------------------------------------------------------

function parseQuoteDollar(c: Cursor): Expr {
  const lo = c.peekLo();
  c.next(); // `$`
  const nameTok = c.peek().tok;
  if (nameTok.kind !== "word") {
    reject(c.src, c.peekLo(), "expected a hole name after `$`");
  }
  if (nameTok.name.startsWith("h") && /^h[0-9]+$/.test(nameTok.name)) {
    reject(c.src, c.peekLo(), `written hole name $${nameTok.name} is reserved: ?N names holes hN`);
  }
  c.next();
  let ty: Type | null = null;
  if (c.isPunct(P.Colon)) {
    c.next();
    ty = parseType(c);
  }
  return { kind: "hole", span: c.spanFrom(lo), name: nameTok.name, ty };
}

function parseTupleTail(c: Cursor, constructors: boolean, lo: number, first: Expr): Expr {
  const items = [first];
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    items.push(parseExpr(c, constructors));
    parseSep(c, P.RParen, "comma, newline");
  }
  expectPunct(c, P.RParen);
  return { kind: "tuple", span: c.spanFrom(lo), items };
}

// -- provide items ---------------------------------------------------------------

function parseProvideItems(c: Cursor, constructors: boolean): ProvideItem[] {
  expectPunct(c, P.LBrace);
  const items: ProvideItem[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    items.push({ kind: "wiring", wiring: { binder, value: parseExpr(c, constructors) }, service: null, value: null });
    parseSep(c, P.RBrace, "comma, newline");
  }
  expectPunct(c, P.RBrace);
  if (items.length === 0) reject(c.src, c.peekLo(), "expected a provided item");
  return items;
}

// -- string parts -----------------------------------------------------------------

function stringExprParts(c: Cursor, t: LexToken): FormatPart[] {
  const tok = t.tok;
  if (tok.kind !== "quoted") reject(c.src, t.span.lo, "expected a string literal");
  const parts = tok.parts as unknown as RawPart[];
  return stringPartsToFormat(c, parts, t.span.lo);
}

// -- blocks --------------------------------------------------------------------


/** `{ ... }`: statements fold their prefixes around the final tail expression. */
function parseBlock(c: Cursor): Expr {
  const lo = c.peekLo();
  c.next(); // `{`
  const exprs: Expr[] = [];
  while (true) {
    skipDocs(c, "a statement");
    if (c.isPunct(P.RBrace) || c.atEnd()) break;
    let expr = parseBlockStmt(c);
    // fold a trailing `else` / `else if` chain into a preceding `if`
    while (expr.kind === "if" && c.isKw(KW.Else)) {
      expr = foldElseInto(c, expr);
    }
    exprs.push(expr);
    // a semicolon-less statement followed by a newline-leading `-` is refused
    const nxt = c.peek().tok;
    if (!c.atNewline() && !c.isPunct(P.RBrace) && !c.atEnd()
      && nxt.kind === "punct" && nxt.p === P.Sub && c.atNewline()) {
      reject(c.src, c.peekLo(), "a newline-leading `-` cannot follow a statement without `;`");
    }
  }
  expectPunct(c, P.RBrace);
  const prefixes = exprs.filter((e) => isPrefixKind(e.kind));
  const tail = exprs.length > 0 ? exprs[exprs.length - 1] : null;
  const stmts = exprs.filter((e) => !isPrefixKind(e.kind) && e !== tail);
  let result: Expr = tail ?? { kind: "lit", span: c.spanFrom(lo), spelling: "()" };
  for (let i = prefixes.length - 1; i >= 0; i--) {
    result = withBody(prefixes[i], result);
  }
  return { kind: "block", span: c.spanFrom(lo), stmts, tail: result };
}

function isPrefixKind(kind: string): boolean {
  return kind === "let" || kind === "letPat" || kind === "defer" || kind === "errdefer"
    || kind === "assert" || kind === "provide";
}

/** re-attach a prefix node's body to the folded result */
function withBody(prefix: Expr, body: Expr): Expr {
  switch (prefix.kind) {
    case "let": return { ...prefix, body };
    case "letPat": return { ...prefix, body };
    case "defer": return { ...prefix, body };
    case "errdefer": return { ...prefix, body };
    case "assert": return prefix; // assert has no body slot; kept as a statement
    case "provide": return { ...prefix, body };
    default: return prefix;
  }
}

/** one statement of a block: a prefix (let/defer/assert/provide) or an expression */
function parseBlockStmt(c: Cursor): Expr {
  if (c.isPunct(P.At)) {
    const attrs = parseAttrs(c);
    if (c.isKw(KW.Fn)) {
      const lo = c.peekLo();
      const item = parseFn(c, { ns: "", vis: "bare", attrs, ownership: "affine", shareable: false, isExtern: false });
      return { kind: "block", span: c.spanFrom(lo), stmts: [], tail: item as unknown as Expr };
    }
    // attributes on a non-fn statement: fall through to expression parsing
  }
  if (c.isKw(KW.Let)) {
    const e = parseLetStmt(c);
    c.eatPunct(P.Semi);
    return e;
  }
  if (c.isCtx(CW.Defer) || c.isCtx(CW.Errdefer)) return parseDeferStmt(c);
  if (c.isExprHead(EH.Assert) && assertTakesOperand(c)) {
    const lo = c.peekLo();
    c.next();
    const cond = parseExpr(c, true);
    c.eatPunct(P.Semi);
    return { kind: "assert", span: c.spanFrom(lo), cond };
  }
  if (c.isExprHead(EH.Provide) && c.isPunctAt(1, P.LBrace)) {
    const lo = c.peekLo();
    c.next();
    const items = parseProvideItems(c, true);
    const body = parseBlock(c);
    return { kind: "provide", span: c.spanFrom(lo), items, body };
  }
  const expr = parseExpr(c, true);
  c.eatPunct(P.Semi);
  return expr;
}

/** `let [assert] <pat> [: T] = <expr> [else { .. }]` */
function parseLetStmt(c: Cursor): Expr {
  const lo = c.peekLo();
  c.next(); // `let`
  if (letAssertMarker(c)) {
    const pat = parsePattern(c, true);
    let ty: Type | null = null;
    if (c.isPunct(P.Colon)) {
      c.next();
      ty = parseType(c);
    }
    expectPunct(c, P.Assign, "expected `=` after the pattern");
    const value = parseExpr(c, true);
    let otherwise: Expr | null = { kind: "assert", span: value.span, cond: value };
    if (c.eatKw(KW.Else)) {
      otherwise = parseBlock(c);
    }
    return { kind: "letPat", span: c.spanFrom(lo), pat, ty, value, otherwise, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
  }
  // `let (a, b) = ..` binds through a tuple pattern
  if (c.isPunct(P.LParen)) {
    const pat = parsePattern(c, true);
    let ty: Type | null = null;
    if (c.isPunct(P.Colon)) {
      c.next();
      ty = parseType(c);
    }
    expectPunct(c, P.Assign, "expected `=` after the pattern");
    const value = parseExpr(c, true);
    let otherwise: Expr | null = { kind: "assert", span: value.span, cond: value };
    if (c.eatKw(KW.Else)) {
      otherwise = parseBlock(c);
    }
    return { kind: "letPat", span: c.spanFrom(lo), pat, ty, value, otherwise, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
  }
  // `let Name { .. } = ..` or `let A.B { .. } = ..` binds through a struct pattern
  const letHead = c.peek().tok;
  if (letHead.kind === "word" || letHead.kind === "context" || letHead.kind === "typeHead" || letHead.kind === "exprHead"
    || (letHead.kind === "keyword" && (letHead.kw === KW.Self || letHead.kw === KW.View || (letHead.kw !== KW.Mut && letHead.kw !== KW.Move)))) {
    if (bracePatternFollows(c)) {
      const pat = parsePattern(c, true);
      let ty: Type | null = null;
      if (c.isPunct(P.Colon)) {
        c.next();
        ty = parseType(c);
      }
      expectPunct(c, P.Assign, "expected `=` after the pattern");
      const value = parseExpr(c, true);
      let otherwise: Expr | null = { kind: "assert", span: value.span, cond: value };
      if (c.eatKw(KW.Else)) {
        otherwise = parseBlock(c);
      }
      return { kind: "letPat", span: c.spanFrom(lo), pat, ty, value, otherwise, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
    }
  }
  // `let .Variant { .. } = ..` binds through a pattern
  if (c.isPunct(P.Dot)) {
    const pat = parsePattern(c, true);
    let ty: Type | null = null;
    if (c.isPunct(P.Colon)) {
      c.next();
      ty = parseType(c);
    }
    expectPunct(c, P.Assign, "expected `=` after the pattern");
    const value = parseExpr(c, true);
    let otherwise: Expr | null = { kind: "assert", span: value.span, cond: value };
    if (c.eatKw(KW.Else)) {
      otherwise = parseBlock(c);
    }
    return { kind: "letPat", span: c.spanFrom(lo), pat, ty, value, otherwise, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
  }
  const nameTok = c.peek().tok;
  if (nameTok.kind === "keyword" && nameTok.kw === KW.Mut) {
    rejectCode(c.src, c.peekLo(), "old-syntax", "`let mut` was removed; `let` binds mutably by default, so write `let x` or `let move x`");
  }
  if (nameTok.kind !== "word" && nameTok.kind !== "keyword" && nameTok.kind !== "context"
    && nameTok.kind !== "typeHead" && nameTok.kind !== "exprHead") {
    reject(c.src, c.peekLo(), `expected a name after \`let\`, found ${describe(c.peek())}`);
  }
  const nameTok2 = c.peek().tok;
  // `let Some(x) = ..` / `let Option.Some(x) = ..` — a name path followed by `(` is a pattern
  const patNameOk = nameTok2.kind === "exprHead" || nameTok2.kind === "word" || nameTok2.kind === "typeHead" || nameTok2.kind === "context"
    || (nameTok2.kind === "keyword" && (nameTok2.kw === KW.Self || nameTok2.kw === KW.View || (nameTok2.kw !== KW.Mut && nameTok2.kw !== KW.Move)));
  let patParenAt = patNameOk && c.isPunctAt(1, P.LParen) ? 1 : -1;
  // scan dotted path: `A.B(` 
  if (patParenAt < 0 && patNameOk) {
    let i = 1;
    while (c.isPunctAt(i, P.Dot)) {
      i++;
      const seg = c.peek(i).tok;
      if (seg.kind !== "word" && seg.kind !== "context" && seg.kind !== "typeHead" && seg.kind !== "keyword" && seg.kind !== "exprHead") break;
      i++;
    }
    if (c.isPunctAt(i, P.LParen)) patParenAt = i;
  }
  if (patParenAt >= 0) {
    const pat = parsePattern(c, true);
    let ty: Type | null = null;
    if (c.isPunct(P.Colon)) {
      c.next();
      ty = parseType(c);
    }
    expectPunct(c, P.Assign, "expected `=` after the pattern");
    const value = parseExpr(c, true);
    let otherwise: Expr | null = { kind: "assert", span: value.span, cond: value };
    if (c.eatKw(KW.Else)) {
      otherwise = parseBlock(c);
    }
    return { kind: "letPat", span: c.spanFrom(lo), pat, ty, value, otherwise, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
  }
  const name = c.wordName();
  c.next();
  let ty: Type | null = null;
  if (c.isPunct(P.Colon)) {
    c.next();
    ty = parseType(c);
  }
  expectPunct(c, P.Assign, "expected `=` after the binding");
  const value = parseExpr(c, true);
  if (c.isKw(KW.Else)) {
    reject(c.src, c.peekLo(), "`else` goes with a pattern binding: write `let <pat> = <expr> else { .. }`");
  }
  return { kind: "let", span: c.spanFrom(lo), name, ty, value, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
}

/** `defer <expr>` / `errdefer <expr>` */
function parseDeferStmt(c: Cursor): Expr {
  const lo = c.peekLo();
  const kind = c.isCtx(CW.Errdefer) ? "errdefer" : "defer";
  c.next();
  const action = parseExpr(c, true);
  if (!c.eatPunct(P.Semi) && !c.atNewline() && !c.isPunct(P.RBrace) && !c.atEnd()) {
    reject(c.src, c.peekLo(), `expected end of the ${kind} action`);
  }
  return { kind, span: c.spanFrom(lo), action, body: { kind: "lit", span: { lo, hi: lo }, spelling: "()" } };
}

// -- control forms ---------------------------------------------------------------

/** a block, or a control operand (if/match/loop/continue/break/return/assert/try) */
function parseControl(c: Cursor, constructors: boolean): Expr {
  const lo = c.peekLo();
  if (c.isPunct(P.LBrace)) return parseBlock(c);
  const sk = c.peek().tok;
  c.next();
  if (sk.kind === "keyword") {
    switch (sk.kw) {
      case KW.If: return parseIfChain(c, lo);
      case KW.Match: return parseMatch(c, lo);
      case KW.For: return parseFor(c, lo);
      case KW.Loop: return parseLoop(c, lo);
      case KW.While: return parseWhile(c, lo);
      case KW.Continue: {
        const args: Expr[] = [];
        if (c.isPunct(P.LParen)) {
          c.next();
          while (!c.isPunct(P.RParen) && !c.atEnd()) {
            args.push(parseExpr(c, constructors));
            parseSep(c, P.RParen, "comma, newline");
          }
          expectPunct(c, P.RParen);
        }
        return { kind: "recur", span: c.spanFrom(lo), args };
      }
      case KW.Break: return { kind: "break", span: c.spanFrom(lo), value: controlValue(c, constructors) };
      case KW.Return: return { kind: "return", span: c.spanFrom(lo), value: controlValue(c, constructors) };
      default: break;
    }
  }
  if (sk.kind === "exprHead") {
    if (sk.kw === EH.Try) return parseTry(c, constructors, lo);
    if (sk.kw === EH.Assert) {
      const cond = parseExpr(c, constructors);
      return { kind: "assert", span: c.spanFrom(lo), cond };
    }
  }
  reject(c.src, lo, "expected a control form");
}

/** a value that may follow `break`/`return`: absent before a closer or newline */
function controlValue(c: Cursor, constructors: boolean): Expr | null {
  const t = c.peek().tok;
  if (t.kind === "punct" && (t.p === P.RParen || t.p === P.RBrace || t.p === P.RBracket
    || t.p === P.Semi || t.p === P.Comma)) return null;
  if (c.atNewline() || c.atEnd()) return null;
  return parseExpr(c, constructors);
}

/** one if/else-if condition, with the prefer-fields scope the grammar uses */
function parseIfCond(c: Cursor): Expr {
  const prevDepth = c.ifCondDepth;
  const prevPref = c.ifCondPreferFields;
  c.ifCondDepth = c.depth + 1;
  c.ifCondPreferFields = ifCondReadsConstructors(c);
  try {
    return parseExpr(c, false);
  } finally {
    c.ifCondDepth = prevDepth;
    c.ifCondPreferFields = prevPref;
  }
}

/** `if c { .. } else if c2 { .. } else { .. }`, built bottom-up */
function parseIfChain(c: Cursor, lo: number): Expr {
  const pairs: { cond: Expr; then: Expr }[] = [];
  let elseBlock: Expr | null = null;
  while (true) {
    const cond = parseIfCond(c);
    const then = parseBlock(c);
    pairs.push({ cond, then });
    if (c.eatKw(KW.Else)) {
      if (c.isKw(KW.If)) {
        c.next(); // consume the `if` of `else if`
        continue;
      }
      elseBlock = parseBlock(c);
      break;
    }
    break;
  }
  let acc: Expr | null = elseBlock;
  for (let i = pairs.length - 1; i >= 0; i--) {
    acc = { kind: "if", span: c.spanFrom(lo), cond: pairs[i].cond, thenBranch: pairs[i].then, elseBranch: acc };
  }
  return acc ?? { kind: "lit", span: c.spanFrom(lo), spelling: "()" };
}

/** fold a following `else { .. }` or `else if ..` chain into an `if` node */
function foldElseInto(c: Cursor, ifNode: Expr): Expr {
  if (ifNode.kind !== "if") return ifNode;
  c.next(); // `else`
  if (c.isKw(KW.If)) {
    const elseIf = parseIfChain(c, c.peekLo());
    return { ...ifNode, elseBranch: elseIf };
  }
  return { ...ifNode, elseBranch: parseBlock(c) };
}

function parseMatch(c: Cursor, lo: number): Expr {
  const prevHeader = c.matchHeader;
  const prevHeaderDepth = c.matchHeaderDepth;
  const scrutinee = (() => {
    c.matchHeader = { lo, hi: lo };
    c.matchHeaderDepth = c.depth;
    const e = parseExpr(c, true);
    return e;
  })();
  // keep the gate set through the arms `{` so the scrutinee does not consume
  // it; parseMatchArms releases the gate after consuming the opening brace
  c.matchHeader = scrutinee.span;
  const arms = parseMatchArms(c);
  c.matchHeader = prevHeader;
  c.matchHeaderDepth = prevHeaderDepth;
  return { kind: "match", span: c.spanFrom(lo), scrutinee, arms };
}

function parseMatchArms(c: Cursor): MatchArm[] {
  expectPunct(c, P.LBrace);
  c.matchHeader = null; // arm bodies may use struct literals
  const arms: MatchArm[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    skipDocs(c, "a match arm");
    if (c.isPunct(P.RBrace)) break;
    // quoted match arms may be list splices: `..$name` or `..$(expr)`
    if (c.quoteDepth > 0 && c.isPunct(P.Range) && c.isPunctAt(1, P.Dollar)) {
      c.next(); // `..`
      c.next(); // `$`
      let name = "";
      if (c.isPunct(P.LParen)) {
        c.next();
        const inner = parseExpr(c, true);
        expectPunct(c, P.RParen);
        name = `($ ${inner.kind})`;
      } else {
        name = c.wordName();
        c.next();
      }
      arms.push({ pat: { kind: "splice", span: c.spanFrom(c.peekLo()), name }, guard: null, body: { kind: "lit", span: { lo: c.peekLo(), hi: c.peekLo() }, spelling: "" } });
      parseSep(c, P.RBrace, "comma, newline");
      continue;
    }
    const pat = parsePattern(c, true);
    let guard: Expr | null = null;
    if (c.eatKw(KW.If)) {
      guard = parseExpr(c, false);
    }
    expectPunct(c, P.FatArrow, "expected `=>` in the match arm");
    const body = parseExpr(c, true);
    arms.push({ pat, guard, body });
    parseSep(c, P.RBrace, "comma, newline");
  }
  expectPunct(c, P.RBrace);
  return arms;
}

function parseTry(c: Cursor, constructors: boolean, lo: number): Expr {
  if (c.isPunct(P.LBrace)) {
    const body = parseBlock(c);
    if (c.isCtx(CW.Catch) && c.isPunctAt(1, P.LBrace)) {
      c.next(); // `catch`
      const arms = parseMatchArms(c);
      const passOn = arms.some((a) => a.pat.kind === "wildcard" && a.body.kind === "propagate");
      return { kind: "try", span: c.spanFrom(lo), body, arms, passOn };
    }
    return { kind: "tryResult", span: c.spanFrom(lo), operand: body };
  }
  const operand = parseExpr(c, constructors);
  if (operand.kind === "let" || operand.kind === "letPat") {
    reject(c.src, operand.span.lo, "`try` needs a call or a block, not a `let`");
  }
  return { kind: "tryResult", span: c.spanFrom(lo), operand };
}

function parseFor(c: Cursor, lo: number): Expr {
  const pat = parsePattern(c, true);
  let ty: Type | null = null;
  if (c.isPunct(P.Colon)) {
    c.next();
    ty = parseType(c);
  }
  expectCtx(c, CW.In);
  let access: Binder = "view";
  if (eatMove(c)) access = "move";
  else if (eatMut(c)) access = "mut";
  const source = parseForSource(c, false, access);
  const body = parseBlock(c);
  let elseBody: Expr | null = null;
  if (c.eatKw(KW.Else)) {
    elseBody = parseBlock(c);
  }
  return { kind: "for", span: c.spanFrom(lo), pat, ty, access, source, elseBody, body };
}

function parseLoop(c: Cursor, lo: number): Expr {
  const init: LoopInit[] = [];
  if (c.isPunct(P.LParen)) {
    c.next();
    while (!c.isPunct(P.RParen) && !c.atEnd()) {
      const nameTok = c.peek().tok;
      if (nameTok.kind !== "word" && nameTok.kind !== "context") reject(c.src, c.peekLo(), "expected a loop counter name");
      const name = c.wordName();
      c.next();
      let ty: Type | null = null;
      if (c.isPunct(P.Colon)) {
        c.next();
        ty = parseType(c);
      }
      expectPunct(c, P.Assign, "expected `=` in the loop initializer");
      const value = parseExpr(c, true);
      init.push({ name, ty, value });
      if (!c.eatPunct(P.Comma)) break;
    }
    expectPunct(c, P.RParen);
  }
  const body = parseBlock(c);
  return { kind: "tailLoop", span: c.spanFrom(lo), init, body };
}

function parseWhile(c: Cursor, lo: number): Expr {
  const cond = parseIfCond(c);
  const body = parseBlock(c);
  return { kind: "while", span: c.spanFrom(lo), cond, body };
}

// -- items ---------------------------------------------------------------------

interface ItemOpts {
  ns: string;
  vis: Vis;
  attrs: Attr[];
  ownership: "affine" | "linear";
  shareable: boolean;
  isExtern: boolean;
}

function parseItem(c: Cursor, opts: ItemOpts): Item {
  const lo = c.peekLo();
  const t = c.peek().tok;
  if (t.kind === "keyword") {
    switch (t.kw) {
      case KW.Fn: return finishItem(c, opts, parseFn(c, opts), lo);
      case KW.Struct: return finishItem(c, opts, parseStruct(c, opts), lo);
      case KW.Enum: return finishItem(c, opts, parseEnum(c, opts), lo);
      case KW.Const: return finishItem(c, opts, parseConst(c), lo);
      case KW.Test: return finishItem(c, opts, parseTest(c, false), lo);
      default: break;
    }
  }
  if (t.kind === "context") {
    switch (t.kw) {
      case CW.Prop: return finishItem(c, opts, parseTest(c, true), lo);
      case CW.Trait: return finishItem(c, opts, parseTrait(c), lo);
      case CW.Impl: return finishItem(c, opts, parseImpl(c), lo);
      case CW.Service: return finishItem(c, opts, parseService(c, opts), lo);
      case CW.Layer: return finishItem(c, opts, parseLayer(c), lo);
      case CW.Bundle: return finishItem(c, opts, parseBundle(c), lo);
      case CW.Type: return finishItem(c, opts, parseTypeAlias(c), lo);
      default: break;
    }
  }
  reject(c.src, lo, `expected an item, found ${describe(c.peek())}`);
}

function finishItem(c: Cursor, opts: ItemOpts, item: Item, lo: number): Item {
  return { ...item, span: c.spanFrom(lo), ns: opts.ns, attrs: opts.attrs, vis: opts.vis, kind: item.kind };
}

/** `fn name <generics> (params) -> R [from ..] [needs ..] [fails ..] [contracts] [= symbol|@intrinsic] [body]` */
function parseFn(c: Cursor, opts: ItemOpts): Item {
  const lo = c.peekLo();
  c.next(); // `fn`
  const name = parseDottedName(c);
  const generics = parseGenerics(c);
  const params = parseParamList(c, { allowDefaults: true, isExtern: opts.isExtern });
  const ret = parseOptionalArrow(c);
  const from = parseFromClause(c);
  const needsFails = parseNeedsAndFails(c);
  const contracts = parseContracts(c);
  let intrinsic: string | null = null;
  let externSymbol: string | null = null;
  if (c.isPunct(P.Assign)) {
    c.next();
    if (opts.isExtern) {
      externSymbol = parseExternSymbol(c);
    } else if (c.isPunct(P.At)) {
      c.next();
      const word = c.peek().tok;
      if (word.kind !== "word" || word.name !== "intrinsic") {
        reject(c.src, c.peekLo(), "expected `@intrinsic` after `=`");
      }
      c.next();
      // `@intrinsic("c_symbol")` — consume the optional argument list
      if (c.isPunct(P.LParen)) {
        c.next();
        while (!c.isPunct(P.RParen) && !c.atEnd()) {
          parseExpr(c, true);
          parseSep(c, P.RParen, "comma, newline");
        }
        expectPunct(c, P.RParen);
      }
      intrinsic = "intrinsic";
    } else {
      reject(c.src, c.peekLo(), "expected `@intrinsic` or a C symbol after `=`");
    }
  }
  const sigOnly = externSymbol !== null || intrinsic !== null
    || (!opts.isExtern && (c.eatPunct(P.Semi) || c.isPunct(P.RBrace) || c.atEnd()
      || (c.atNewline() && !c.isPunct(P.LBrace))));
  let body: Expr | null = null;
  if (!sigOnly) {
    body = parseBlock(c);
  } else if (!(c.atNewline() || c.isPunct(P.RBrace) || c.atEnd() || c.eatPunct(P.Semi))) {
    reject(c.src, c.peekLo(), "expected end of function signature");
  }
  return {
    span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare",
    kind: { kind: "fn", head: { generics, params, ret, from, needs: needsFails.needs, fails: needsFails.fails }, contracts, body, intrinsic, externSymbol },
  };
}

function parseExternSymbol(c: Cursor): string {
  c.eatPunct(P.Assign);
  const t = c.peek();
  if (t.tok.kind !== "quoted") reject(c.src, c.peekLo(), "expected a literal C symbol");
  c.next();
  const parts = t.tok.parts as unknown as { kind: string; text?: string }[];
  if (parts.length !== 1 || parts[0].kind !== "text") {
    reject(c.src, t.span.lo, "expected a literal C symbol");
  }
  return parts[0].text ?? "";
}

/** `<T: Bound, U = V>` */
function parseGenerics(c: Cursor): Generic[] {
  if (!c.isPunct(P.Lt)) return [];
  c.next();
  const out: Generic[] = [];
  while (!c.isPunct(P.Gt) && !c.isPunct(P.Shr) && !c.isPunct(P.Ge) && !c.atEnd()) {
    const span = c.peek().span;
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context") reject(c.src, c.peekLo(), "expected a type parameter name");
    const gname = c.wordName();
    c.next();
    let bounds: Type[] = [];
    let relaxed: Type[] = [];
    if (c.isPunct(P.Colon)) {
      c.next();
      bounds.push(parseType(c));
      while (c.isPunct(P.Add)) {
        c.next();
        // `?Trait` discard bound: `+ ?Discard`
        if (c.isPunct(P.Question)) {
          c.next();
          const qb = parseType(c);
          (qb as { discard?: boolean }).discard = true;
          bounds.push(qb);
        } else {
          bounds.push(parseType(c));
        }
      }
    }
    let def: Type | null = null;
    if (c.isPunct(P.Assign)) {
      c.next();
      def = parseType(c);
    }
    out.push({ span, name: gname, bounds, relaxed, def });
    if (!c.eatPunct(P.Comma)) break;
  }
  eatAngleClose(c);
  return out;
}

interface ParamOpts {
  allowDefaults: boolean;
  isExtern: boolean;
}

function parseParamList(c: Cursor, opts: ParamOpts): Param[] {
  expectPunct(c, P.LParen);
  const params: Param[] = [];
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    const attrs = parseAttrs(c);
    let binder: Binder = "view";
    if (eatMove(c)) binder = "move";
    else if (eatMut(c)) binder = "mut";
    // `...name: Type` — variadic (rest) parameter
    let variadic = false;
    if (c.eatPunct(P.Ellipsis)) variadic = true;
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context" && nameTok.kind !== "typeHead"
      && nameTok.kind !== "exprHead"
      && !(nameTok.kind === "keyword" && (nameTok.kw === KW.Self || nameTok.kw === KW.View || (nameTok.kw !== KW.Mut && nameTok.kw !== KW.Move)))) reject(c.src, c.peekLo(), "expected a parameter name");
    const name = c.wordName();
    const span = c.peek().span;
    c.next();
    expectPunct(c, P.Colon, "expected `:` after the parameter name");
    const ty = parseType(c);
    let def: Expr | null = null;
    if (c.isPunct(P.Assign)) {
      if (!opts.allowDefaults) {
        reject(c.src, c.peekLo(), "default parameter values are only allowed on functions and traits");
      }
      c.next();
      def = parseExpr(c, true);
    }
    // `from {}` or `from path` clause after a parameter's type/default
    if (c.isCtx(CW.From)) {
      parseFromClause(c);
    }
    params.push({ span, name, binder, ty, attrs, def, variadic });
    if (!c.eatPunct(P.Comma)) break;
  }
  expectPunct(c, P.RParen);
  return params;
}

function parseFromClause(c: Cursor): string[] | null {
  if (!c.isCtx(CW.From)) return null;
  c.next();
  // `from path.to.name` — a dotted path
  if (!c.isPunct(P.LBrace)) {
    const path = parseDottedName(c);
    return path.split(".");
  }
  // `from { param1, param2 }` — a brace-enclosed list of parameter names
  c.next(); // `{`
  const names: string[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    const t = c.peek().tok;
    if (t.kind !== "word") reject(c.src, c.peekLo(), `expected a parameter name in \`from\` clause, found ${describe(c.peek())}`);
    names.push(c.wordName());
    c.next();
    if (c.isPunct(P.Comma)) { c.next(); continue; }
    if (c.isPunct(P.RBrace)) break;
    if (c.atNewline() && !c.isPunct(P.RBrace)) { c.next(); continue; }
    reject(c.src, c.peekLo(), "expected `,` or `}` in `from` clause");
  }
  expectPunct(c, P.RBrace);
  return names;
}

function parseNeedsAndFails(c: Cursor): { needs: Type[] | null; fails: FailsRow } {
  let needs: Type[] | null = null;
  if (c.isCtx(CW.Needs)) {
    c.next();
    needs = parseTypeList(c);
  }
  let fails: FailsRow = { kind: "none" };
  if (c.isCtx(CW.Fails)) {
    c.next();
    if (c.isKw(KW.Underscore) || (c.isWord() && c.wordName() === "none")) {
      // `fails none`
      if (c.isKw(KW.Underscore)) c.next();
      else c.next();
      fails = { kind: "none" };
    } else {
      fails = { kind: "declared", errors: parseTypeList(c) };
    }
  }
  return { needs, fails };
}

/** `{ A, B }` or `A, B` type list ending at `}` */
function parseTypeList(c: Cursor): Type[] {
  if (c.isPunct(P.LBrace)) {
    c.next();
    const out = parseTypeListBody(c);
    expectPunct(c, P.RBrace);
    return out;
  }
  return parseTypeListBody(c);
}

function parseTypeListBody(c: Cursor): Type[] {
  const out: Type[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    out.push(parseType(c));
    parseSep(c, P.RBrace, "comma, newline");
  }
  return out;
}

function parseContracts(c: Cursor): Contract[] {
  const out: Contract[] = [];
  while (c.isKw(KW.Requires) || c.isKw(KW.Ensures)) {
    const ensures = c.isKw(KW.Ensures);
    const lo = c.peekLo();
    c.next();
    const cond = c.isPunct(P.LBrace) && !c.atNewline() ? parseBlock(c) : parseExpr(c, false);
    out.push({ span: c.spanFrom(lo), ensures, cond });
  }
  return out;
}

/** `[linear] struct Name <generics> { fields }` */
function parseStruct(c: Cursor, opts: ItemOpts): Item {
  const lo = c.peekLo();
  c.next(); // `struct`
  const name = parseDottedName(c);
  const generics = parseGenerics(c);
  const fields = parseFields(c);
  return {
    span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare",
    kind: { kind: "struct", ownership: opts.ownership, generics, fields },
  };
}

/** `[linear] enum Name <generics> { variants }` */
function parseEnum(c: Cursor, opts: ItemOpts): Item {
  const lo = c.peekLo();
  c.next(); // `enum`
  const name = parseDottedName(c);
  const generics = parseGenerics(c);
  expectPunct(c, P.LBrace);
  const variants: Variant[] = [];
  const seen = new Set<string>();
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    skipDocs(c, "a variant");
    if (c.isPunct(P.RBrace)) break;
    const attrs = parseAttrs(c);
    const vis = parseVis(c);
    const vlo = c.peekLo();
    const vname = parseItemName(c);
    if (seen.has(vname)) {
      reject(c.src, vlo, `duplicate variant \`${vname}\``);
    }
    seen.add(vname);
    let fields: Field[] = [];
    if (c.isPunct(P.LBrace)) {
      c.next();
      fields = parseFieldList(c);
      expectPunct(c, P.RBrace);
    } else if (c.isPunct(P.LParen)) {
      c.next();
      fields = parseTupleVariantFields(c);
      expectPunct(c, P.RParen);
    }
    // a bare variant name carries no payload
    variants.push({ span: c.spanFrom(vlo), name: vname, fields, attrs, vis });
    parseSep(c, P.RBrace, "comma, newline");
  }
  expectPunct(c, P.RBrace);
  return {
    span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare",
    kind: { kind: "enum", ownership: opts.ownership, generics, variants },
  };
}

function parseTupleVariantFields(c: Cursor): Field[] {
  const out: Field[] = [];
  let i = 0;
  while (!c.isPunct(P.RParen) && !c.atEnd()) {
    out.push({ span: c.peek().span, name: String(i), ty: parseType(c), def: null, attrs: [], vis: "bare" });
    i += 1;
    if (!c.eatPunct(P.Comma)) break;
  }
  return out;
}

/** `{ name: T [= def], .. }` struct fields */
function parseFields(c: Cursor): Field[] {
  expectPunct(c, P.LBrace);
  const fields = parseFieldList(c);
  expectPunct(c, P.RBrace);
  return fields;
}

function parseFieldList(c: Cursor): Field[] {
  const out: Field[] = [];
  const seen = new Set<string>();
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    skipDocs(c, "a field");
    if (c.isPunct(P.RBrace)) break;
    const attrs = parseAttrs(c);
    const vis = parseVis(c);
    const lo = c.peekLo();
    const nameTok = c.peek().tok;
    if (nameTok.kind !== "word" && nameTok.kind !== "context" && nameTok.kind !== "typeHead" && nameTok.kind !== "exprHead"
      && !(nameTok.kind === "keyword" && (nameTok.kw === KW.Self || nameTok.kw === KW.View || (nameTok.kw !== KW.Mut && nameTok.kw !== KW.Move)))) reject(c.src, c.peekLo(), "expected a field name");
    const fname = c.wordName();
    c.next();
    if (seen.has(fname)) {
      reject(c.src, lo, `duplicate field \`${fname}\``);
    }
    seen.add(fname);
    expectPunct(c, P.Colon, "expected `:` after the field name");
    const ty = parseType(c);
    let def: Expr | null = null;
    if (c.isPunct(P.Assign)) {
      c.next();
      def = parseExpr(c, true);
    }
    out.push({ span: c.spanFrom(lo), name: fname, ty, def, attrs, vis });
    parseSep(c, P.RBrace, "comma, newline");
  }
  return out;
}

function parseItemName(c: Cursor): string {
  const t = c.peek().tok;
  if (t.kind !== "word" && t.kind !== "typeHead" && t.kind !== "context"
    && !(t.kind === "keyword" && t.kw === KW.Self)) reject(c.src, c.peekLo(), `expected a name, found ${describe(c.peek())}`);
  const name = c.wordName();
  c.next();
  return name;
}

/** `const name: T = expr` */
function parseConst(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `const`
  const name = parseItemName(c);
  expectPunct(c, P.Colon, "expected `:` after the const name");
  const ty = parseType(c);
  expectPunct(c, P.Assign, "expected `=` after the const type");
  const value = parseExpr(c, true);
  itemEnd(c, "end of const");
  return { span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare", kind: { kind: "const", ty, value } };
}

/** `test "name" (params) { body }` / `prop "name" (params) where { guard } { body }` */
function parseTest(c: Cursor, isProp: boolean): Item {
  const lo = c.peekLo();
  c.next(); // `test` / `prop`
  const name = parseTestName(c, isProp ? "prop" : "test");
  const params = c.isPunct(P.LParen) ? parseParamList(c, { allowDefaults: false, isExtern: false }) : [];
  let guard: Expr | null = null;
  if (isProp) {
    expectCtx(c, CW.Where);
    guard = c.isPunct(P.LBrace) && !c.atNewline() ? parseBlock(c) : parseExpr(c, true);
  }
  if (c.isCtx(CW.Needs)) {
    reject(c.src, c.peekLo(), `${isProp ? "prop" : "test"} takes no \`needs\` clause; supply layers with \`provide { ... }\` instead`);
  }
  if (c.isCtx(CW.Fails)) {
    reject(c.src, c.peekLo(), `${isProp ? "prop" : "test"} takes no \`fails\` clause; omit it and use \`?\` directly in the body`);
  }
  const body = parseTestBody(c);
  return { span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare", kind: { kind: "test", isProp, params, guard, body } };
}

function parseTestName(c: Cursor, what: string): string {
  const t = c.peek();
  if (t.tok.kind !== "quoted") reject(c.src, c.peekLo(), `expected quoted ${what} name`);
  c.next();
  const parts = t.tok.parts as unknown as { kind: string; text?: string }[];
  if (parts.length > 0 && parts.every((p) => p.kind === "text")) {
    return parts.map((p) => p.text ?? "").join("");
  }
  return t.text;
}

function parseTestBody(c: Cursor): Expr {
  const lo = c.peekLo();
  if (c.isExprHead(EH.Provide) && c.isPunctAt(1, P.LBrace)) {
    c.next();
    const items = parseProvideItems(c, true);
    const body = parseBlock(c);
    const provided: Expr = { kind: "provide", span: c.spanFrom(lo), items, body };
    return { kind: "block", span: c.spanFrom(lo), stmts: [], tail: provided };
  }
  return parseBlock(c);
}

/** `trait Name <generics> { members }` */
function parseTrait(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `trait`
  const name = parseItemName(c);
  const generics = parseGenerics(c);
  const members = parseMembers(c, { allowBody: false });
  return { span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare", kind: { kind: "trait", generics, members } };
}

/** `impl [generics] Trait for T { members }` or `impl ... ;` */
function parseImpl(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `impl`
  const generics = parseGenerics(c);
  const traitTy = parseType(c);
  if (c.isKw(KW.For)) {
    c.next(); // `for`
    const forTy2 = parseType(c);
    if (c.isCtx(CW.Needs)) {
      reject(c.src, c.peekLo(), "`needs` is not allowed on an impl; write the bounds on the trait or use a layer");
    }
    if (c.eatPunct(P.Semi)) {
      return { span: c.spanFrom(lo), name: "", ns: "", attrs: [], vis: "bare", kind: { kind: "impl", generics, traitTy, forTy: forTy2, members: [], derived: true } };
    }
    const members = parseMembers(c, { allowBody: true });
    return { span: c.spanFrom(lo), name: "", ns: "", attrs: [], vis: "bare", kind: { kind: "impl", generics, traitTy, forTy: forTy2, members, derived: false } };
  }
  const forTy = { kind: "unit", span: traitTy.span } as Type;
  if (c.isCtx(CW.Needs)) {
    reject(c.src, c.peekLo(), "`needs` is not allowed on an impl; write the bounds on the trait or use a layer");
  }
  if (c.eatPunct(P.Semi)) {
    return { span: c.spanFrom(lo), name: "", ns: "", attrs: [], vis: "bare", kind: { kind: "impl", generics, traitTy: traitTy ?? { kind: "unit", span: forTy.span }, forTy, members: [], derived: true } };
  }
  const members = parseMembers(c, { allowBody: true });
  return { span: c.spanFrom(lo), name: "", ns: "", attrs: [], vis: "bare", kind: { kind: "impl", generics, traitTy: traitTy ?? { kind: "unit", span: forTy.span }, forTy, members, derived: false } };
}

/** `service Name [default <layer>] { members }` */
function parseService(c: Cursor, opts: ItemOpts): Item {
  const lo = c.peekLo();
  c.next(); // `service`
  const name = parseItemName(c);
  let defaultLayer: Type | null = null;
  if (c.isCtx(CW.Default)) {
    c.next();
    defaultLayer = parseType(c);
  }
  const members = parseMembers(c, { allowBody: false });
  return {
    span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare",
    kind: { kind: "service", members, shareable: opts.shareable, isExtern: opts.isExtern, defaultLayer },
  };
}

/** `layer Name (params) [services A, B] [needs ..] [fails ..] { members | let state | defer | .. }` */
function parseLayer(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `layer`
  const name = parseDottedName(c);
  const params = c.isPunct(P.LParen) ? parseParamList(c, { allowDefaults: false, isExtern: false }) : [];
  expectPunct(c, P.Colon, "expected `:` after the layer name");
  const services: Type[] = [parseType(c)];
  while (c.eatPunct(P.Comma)) {
    services.push(parseType(c));
  }
  const needsFails = parseNeedsAndFails(c);
  expectPunct(c, P.LBrace);
  const members: MemberFn[] = [];
  const states: { name: string; span: Span; ty: Type; value: Expr }[] = [];
  const cleanups: { kind: "defer" | "errdefer"; span: Span; action: Expr }[] = [];
  let forward: Span | null = null;
  const seen = new Set<string>();
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    skipDocs(c, "a layer member");
    if (c.isPunct(P.RBrace)) break;
    if (c.isPunct(P.Range)) {
      // `..` forward, last, before the closing brace
      const at = c.peekLo();
      c.next();
      forward = c.spanFrom(at);
      break;
    }
    if (c.isKw(KW.Let)) {
      const state = parseLayerState(c);
      if (seen.has(state.name)) {
        reject(c.src, state.span.lo, `duplicate member \`${state.name}\``);
      }
      seen.add(state.name);
      states.push(state);
      continue;
    }
    if (c.isCtx(CW.Defer) || c.isCtx(CW.Errdefer)) {
      const dlo = c.peekLo();
      const kind = c.isCtx(CW.Errdefer) ? "errdefer" : "defer";
      c.next();
      const action = parseExpr(c, true);
      itemEnd(c, "end of layer step");
      cleanups.push({ kind, span: c.spanFrom(dlo), action });
      continue;
    }
    const member = parseMemberFn(c, { allowBody: true });
    if (seen.has(member.name)) {
      reject(c.src, member.span.lo, `duplicate member \`${member.name}\``);
    }
    seen.add(member.name);
    members.push(member);
  }
  expectPunct(c, P.RBrace);
  return {
    span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare",
    kind: { kind: "layer", params, services, needs: needsFails.needs, fails: needsFails.fails, members, forward, states, cleanups },
  };
}

function parseLayerState(c: Cursor): { name: string; span: Span; ty: Type; value: Expr } {
  const lo = c.peekLo();
  c.next(); // `let`
  const nameTok = c.peek().tok;
  if (nameTok.kind !== "word" && nameTok.kind !== "context") reject(c.src, c.peekLo(), "expected a layer state name");
  const name = c.wordName();
  c.next();
  expectPunct(c, P.Colon, "a layer's `let` needs a type");
  const ty = parseType(c);
  expectPunct(c, P.Assign, "expected `=` in the layer state");
  const value = parseExpr(c, true);
  itemEnd(c, "end of layer state");
  return { name, span: c.spanFrom(lo), ty, value };
}

/** `bundle Name = { A, B }` */
function parseBundle(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `bundle`
  const name = parseItemName(c);
  expectPunct(c, P.Assign, "expected `=` after the bundle name");
  expectPunct(c, P.LBrace);
  const items: Type[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    items.push(parseType(c));
    parseSep(c, P.RBrace, "comma, newline");
  }
  expectPunct(c, P.RBrace);
  return { span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare", kind: { kind: "bundle", items } };
}

/** `type Name [<generics>] = T [where rule]` */
function parseTypeAlias(c: Cursor): Item {
  const lo = c.peekLo();
  c.next(); // `type`
  const name = parseItemName(c);
  const generics = parseGenerics(c);
  expectPunct(c, P.Assign, "expected `=` after the type alias name");
  const ty = parseType(c);
  let rule: Expr | null = null;
  if (c.isCtx(CW.Where)) {
    c.next();
    rule = parseExpr(c, true);
  }
  itemEnd(c, "end of type alias");
  return { span: c.spanFrom(lo), name, ns: "", attrs: [], vis: "bare", kind: { kind: "alias", generics, ty, rule } };
}

/** one `fn` member of a trait/impl/service/layer */
function parseMembers(c: Cursor, opts: { allowBody: boolean }): MemberFn[] {
  expectPunct(c, P.LBrace);
  const out: MemberFn[] = [];
  while (!c.isPunct(P.RBrace) && !c.atEnd()) {
    skipDocs(c, "a member");
    if (c.isPunct(P.RBrace)) break;
    out.push(parseMemberFn(c, opts));
  }
  expectPunct(c, P.RBrace);
  return out;
}

function parseMemberFn(c: Cursor, opts: { allowBody: boolean }): MemberFn {
  const lo = c.peekLo();
  const attrs = parseAttrs(c);
  const vis = parseVis(c);
  expectKw(c, KW.Fn);
  const nameTok = c.peek().tok;
  if (nameTok.kind !== "word" && nameTok.kind !== "context") reject(c.src, c.peekLo(), "expected a member name");
  const name = c.wordName();
  c.next();
  const generics = parseGenerics(c);
  const params = parseParamList(c, { allowDefaults: opts.allowBody, isExtern: false });
  const ret = parseOptionalArrow(c);
  const from = parseFromClause(c);
  const needsFails = parseNeedsAndFails(c);
  const contracts = parseContracts(c);
  let externSymbol: string | null = null;
  if (c.isPunct(P.Assign) && c.isKindAt(1, "quoted")) {
    externSymbol = parseExternSymbol(c);
  }
  let body: Expr | null = null;
  const sigEnd = c.eatPunct(P.Semi) || c.atNewline() || c.isPunct(P.RBrace) || c.atEnd();
  if (opts.allowBody && !sigEnd) {
    body = parseBlock(c);
  } else if (!sigEnd) {
    reject(c.src, c.peekLo(), "expected end of member signature");
  }
  return {
    span: c.spanFrom(lo), name, vis, attrs,
    head: { generics, params, ret, from, needs: needsFails.needs, fails: needsFails.fails },
    contracts, body, externSymbol, from,
  };
}

/** require a declaration's end: `;`, line break, `}` or end of input */
function itemEnd(c: Cursor, what: string): void {
  if (!c.eatPunct(P.Semi) && !c.atNewline() && !c.isPunct(P.RBrace) && !c.atEnd()) {
    reject(c.src, c.peekLo(), `expected ${what}`);
  }
}

// -- attributes -----------------------------------------------------------------

/** `@path(key: expr, ..)` */
function parseAttrs(c: Cursor): Attr[] {
  const out: Attr[] = [];
  while (c.isPunct(P.At)) {
    const lo = c.peekLo();
    c.next();
    let path: string;
    if (c.isKind("pin")) {
      const pinTok = c.next();
      path = "pin:" + (pinTok.text.startsWith("@#") ? pinTok.text.slice(2) : pinTok.text);
    } else {
      path = parseDottedName(c);
    }
    const args: { key: string; value: Expr }[] = [];
    if (c.isPunct(P.LParen)) {
      c.next();
      while (!c.isPunct(P.RParen) && !c.atEnd()) {
        let key = "";
        const keyTok = c.peek().tok;
        if ((keyTok.kind === "word" || keyTok.kind === "context") && c.isPunctAt(1, P.Colon)) {
          key = c.wordName();
          c.next();
          c.next(); // `:`
        }
        const value = parseExpr(c, true);
        args.push({ key, value });
        parseSep(c, P.RParen, "comma, newline");
      }
      expectPunct(c, P.RParen);
    }
    out.push({ span: c.spanFrom(lo), path, args });
  }
  return out;
}

// -- file entry ------------------------------------------------------------------

/** Parse a Blood source file into its surface items. */
export function parse(src: SourceFile): { items: Item[]; ns: string; nsSpan: Span | null } {
  const lexed = lex(src);
  if (lexed.diags.length > 0) throw new ParseRejected(lexed.diags);
  const c = new Cursor(src, lexed.tokens);
  let ns = "";
  let nsSpan: Span | null = null;
  if (c.isKw(KW.Namespace)) {
    const at = c.peekLo();
    c.next();
    ns = parseNamespaceLine(c);
    nsSpan = c.spanFrom(at);
  }
  const items: Item[] = [];
  // manifest files hold one bare constructor expression (e.g. `Package { .. }`)
  // instead of item declarations
  let manifest = false;
  {
    let i = c.pos;
    while (i < c.tokens.length && c.tokens[i].tok.kind === "doc") i++;
    if (i < c.tokens.length) {
      const t = c.tokens[i].tok;
      if (t.kind === "word" && c.isPunctAt(i + 1, P.LBrace)) manifest = true;
    }
  }
  if (manifest) {
    c.depth = 0;
    skipDocs(c, "the value");
    parseExpr(c, true);
    while (!c.atEnd()) {
      skipDocs(c, "end of file");
      if (c.atEnd()) break;
      reject(c.src, c.peekLo(), "expected end of file after the value");
    }
    return { items, ns, nsSpan };
  }
  while (!c.atEnd()) {
    skipDocs(c, "an item");
    if (c.atEnd()) break;
    if (c.isKw(KW.Namespace)) {
      c.next();
      ns = parseNamespaceLine(c);
      continue;
    }
    const lo = c.peekLo();
    const attrs = parseAttrs(c);
    const vis = parseVis(c);
    const ownership = parseDeclOwnership(c);
    let shareable = false;
    let isExtern = false;
    if (c.isCtx(CW.Shareable)) {
      shareable = true;
      c.next();
    }
    if (c.isCtx(CW.Extern)) {
      isExtern = true;
      c.next();
    }
    const item = parseItem(c, { ns, vis, attrs, ownership, shareable, isExtern });
    items.push({ ...item, span: c.spanFrom(lo), ns, attrs, vis });
  }
  return { items, ns, nsSpan };
}

/** `namespace a.b.c;` */
function parseNamespaceLine(c: Cursor): string {
  const startAt = c.peekLo();
  let ns = parseItemName(c);
  while (c.eatPunct(P.Dot)) {
    const segTok = c.peek().tok;
    if (segTok.kind === "number") {
      reject(c.src, c.peekLo(), "expected an unescaped identifier in the namespace");
    }
    if (segTok.kind !== "word") {
      reject(c.src, c.peekLo(), "expected an unescaped identifier in the namespace");
    }
    const segName = c.wordName();
    c.next();
    ns += "." + segName;
  }
  if (!c.eatPunct(P.Semi) && !c.atNewline() && !c.atEnd()) {
    reject(c.src, startAt, "namespace terminator");
  }
  return ns;
}

/** `linear`/`copy` item modifiers */
function parseDeclOwnership(c: Cursor): "affine" | "linear" {
  if (c.isCtx(CW.Copy)) {
    rejectCode(c.src, c.peekLo(), "old-syntax", "`copy` item modifier was removed; write `@derive(Copy)` on a `struct` or `enum` instead");
  }
  if (c.isCtx(CW.Linear)) {
    c.next();
    if (!c.isKw(KW.Struct) && !c.isKw(KW.Enum)) {
      reject(c.src, c.peekLo(), "`linear` applies to a struct or enum");
    }
    return "linear";
  }
  return "affine";
}

