/**
 * The Blood lexer: bytes → tokens.
 *
 * A clean-room implementation of the lexical rules in
 * `compiler/syntax/parse/lex.blood` and `compiler/syntax/parse/string/scan.blood`:
 *
 * - newline-sensitive: every token records whether a line break precedes it;
 * - `//` line comments are trivia, `///` (3+ slashes) are doc tokens, `/*` is
 *   refused, `#` starts no token, `::` is refused (dot paths only);
 * - numbers carry their radix, suffix, and a sign context (a `-` before a
 *   literal admits the signed-minimum magnitude; a `.` before one means a
 *   tuple index and never absorbs a fraction);
 * - strings support escapes, `$name` / `${...}` interpolation (holes are
 *   lexed eagerly, recursively), raw `r"..."` / `r#"..."#`, and line-oriented
 *   block `"""..."""` strings with common-indent dedent;
 * - `b"..."` byte strings (ASCII only), `c"..."` C strings, `'c'` chars,
 *   `@#hex` pins, and `r#ident` raw identifiers.
 *
 * Lexing fails fast: the first error aborts the scan and is reported as a
 * diagnostic. Callers check `diags` before parsing.
 */

import type { SourceFile } from "../common/span.js";
import { makeDiag, type Diagnostic } from "../common/diag.js";
import {
  classifyWord,
  NUMERIC_SUFFIXES,
  type LexToken,
  type NumberLit,
  type Punct,
  type StringPart,
  type Tok,
} from "./tokens.js";

export interface LexResult {
  tokens: LexToken[];
  diags: Diagnostic[];
}

const MAX_HOLE_DEPTH = 128;
const U64_MAX = (1n << 64n) - 1n;

/** Positive magnitude limit for an integer suffix (signed-min handled by sign). */
const INT_SUFFIX_LIMIT: ReadonlyMap<string, bigint> = new Map([
  ["u8", 0xffn],
  ["u16", 0xffffn],
  ["u32", 0xffffffffn],
  ["u64", U64_MAX],
  ["i8", 0x7fn],
  ["i16", 0x7fffn],
  ["i32", 0x7fffffffn],
  ["i64", 0x7fffffffffffffffn],
]);

/** Extra magnitude admitted after a `-` (the signed minimum). */
const INT_SUFFIX_NEG_LIMIT: ReadonlyMap<string, bigint> = new Map([
  ["i8", 0x80n],
  ["i16", 0x8000n],
  ["i32", 0x80000000n],
  ["i64", 0x8000000000000000n],
]);

type NumberContext = "plain" | "afterMinus" | "afterDot";

class LexFail extends Error {}

export class Lexer {
  readonly diags: Diagnostic[] = [];
  private pos: number;
  private prevTok: Tok | null = null;
  private holeDepth = 0;
  /** True until the first token is scanned (docs may start the file mid-line). */
  private firstToken = true;
  /** Whether a line break precedes the token currently being scanned. */
  private curNewline = false;
  /** Doc-token bookkeeping: a `///` run must bind to a following item. */
  private pendingDoc = false;
  private lastDocLo = 0;

  constructor(private readonly file: SourceFile) {
    this.pos = this.scriptStart();
  }

  lexAll(): LexResult {
    const tokens: LexToken[] = [];
    let newline = false;
    try {
      for (;;) {
        newline = this.skipTrivia() || newline;
        if (this.pos >= this.file.bytes.length) {
          if (this.pendingDoc) {
            this.error(
              this.lastDocLo,
              this.lastDocLo + 3,
              "lex.doc-no-target",
              "doc has no target: a `///` line must document an item",
            );
          }
          tokens.push({
            tok: { kind: "end" },
            span: { lo: this.pos, hi: this.pos },
            newline,
            text: "",
          });
          break;
        }
        this.curNewline = newline;
        const tok = this.scanToken();
        if (tok.tok.kind === "doc") {
          if (!this.pendingDoc) this.lastDocLo = tok.span.lo;
          this.pendingDoc = true;
        } else {
          this.pendingDoc = false;
        }
        this.firstToken = false;
        tokens.push({ ...tok, newline });
        newline = false;
      }
    } catch (e) {
      if (!(e instanceof LexFail)) throw e;
      tokens.push({
        tok: { kind: "end" },
        span: { lo: this.pos, hi: this.pos },
        newline,
        text: "",
      });
    }
    return { tokens, diags: this.diags };
  }

  // -- helpers -------------------------------------------------------------

  private get bytes(): Uint8Array {
    return this.file.bytes;
  }

  private error(
    lo: number,
    hi: number,
    code: string,
    message: string,
    hint?: string,
  ): never {
    this.diags.push(
      makeDiag(code, message, this.file.name, { lo, hi }, "error", hint),
    );
    throw new LexFail(message);
  }

  private text(lo: number, hi: number): string {
    return this.file.slice(lo, hi);
  }

  private tok(lo: number, hi: number, tok: Tok, newline = false): LexToken {
    return { tok, span: { lo, hi }, newline, text: this.text(lo, hi) };
  }

  /** Skip a UTF-8 BOM and a `#!` shebang line at byte 0. */
  private scriptStart(): number {
    const b = this.bytes;
    let start = 0;
    if (
      b.length >= 3 &&
      b[0] === 0xef &&
      b[1] === 0xbb &&
      b[2] === 0xbf
    ) {
      start = 3;
    }
    if (b.length - start >= 2 && b[start] === 0x23 && b[start + 1] === 0x21) {
      let i = start + 2;
      while (i < b.length && b[i] !== 0x0a && b[i] !== 0x0d) i++;
      return i;
    }
    return start;
  }

  /**
   * Skip whitespace and `//` line comments. Returns true when a line break was
   * crossed. `///` doc comments are not trivia and stop the skip.
   */
  private skipTrivia(): boolean {
    const b = this.bytes;
    let newline = false;
    for (;;) {
      if (this.pos >= b.length) return newline;
      const c = b[this.pos];
      if (c === 0x0a || c === 0x0d) {
        newline = true;
        this.pos++;
      } else if (c === 0x20 || (c >= 0x09 && c <= 0x0c)) {
        this.pos++;
      } else if (c === 0x2f && this.pos + 1 < b.length && b[this.pos + 1] === 0x2f) {
        if (this.pos + 2 < b.length && b[this.pos + 2] === 0x2f) return newline; // doc
        if (this.holeDepth > 0) {
          this.error(
            this.pos,
            this.pos + 2,
            "lex.comment-in-hole",
            "no comments in an interpolation hole; put the note on its own `//` line",
          );
        }
        this.pos += 2;
        while (this.pos < b.length && b[this.pos] !== 0x0a && b[this.pos] !== 0x0d) {
          this.pos++;
        }
      } else if (
        c === 0x2f &&
        this.pos + 1 < b.length &&
        b[this.pos + 1] === 0x2a &&
        this.holeDepth > 0
      ) {
        this.error(
          this.pos,
          this.pos + 2,
          "lex.comment-in-hole",
          "no comments in an interpolation hole; put the note on its own `//` line",
        );
      } else {
        return newline;
      }
    }
  }

  private numberContext(): NumberContext {
    const p = this.prevTok;
    if (p !== null && p.kind === "punct") {
      if (p.p === "-") return "afterMinus";
      if (p.p === ".") return "afterDot";
    }
    return "plain";
  }

  // -- token dispatch ------------------------------------------------------

  private scanToken(): LexToken {
    const b = this.bytes;
    const lo = this.pos;
    const c = b[lo];
    let out: LexToken;

    if (c >= 0x30 && c <= 0x39) {
      out = this.scanNumber(lo);
    } else if (c === 0x22) {
      // `"`
      out = this.scanString(lo);
    } else if (c === 0x27) {
      // `'`
      out = this.scanChar(lo);
    } else if (c >= 0x61 && c <= 0x7a) {
      // a-z
      out = this.scanLowerWord(lo);
    } else if (c >= 0x41 && c <= 0x5a) {
      // A-Z
      out = this.scanWord(lo);
    } else if (c === 0x5f) {
      // `_`
      out = this.scanWord(lo);
    } else {
      out = this.scanPunct(lo);
    }

    this.prevTok = out.tok;
    return out;
  }

  private scanLowerWord(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    const c = b[lo];
    if (c === 0x72 && lo + 1 < n) {
      // `r`
      const c1 = b[lo + 1];
      if (c1 === 0x22) return this.scanRawString(lo, 0); // r"..."
      if (c1 === 0x23) {
        // `r#`
        if (lo + 2 < n) {
          const c2 = b[lo + 2];
          if ((isWordByte(c2) && !isDigit(c2)) || c2 >= 0x80) {
            const hi = this.asciiWordEnd(lo + 2);
            this.pos = hi;
            return this.tok(lo, hi, { kind: "word", name: this.text(lo + 2, hi) });
          }
        }
        const hashes = this.rawStringHashes(lo);
        if (hashes > 0) return this.scanRawString(lo, hashes);
      }
    } else if (c === 0x62 && lo + 1 < n && b[lo + 1] === 0x22) {
      return this.scanBytes(lo); // b"..."
    } else if (c === 0x63 && lo + 1 < n && b[lo + 1] === 0x22) {
      return this.scanCStr(lo); // c"..."
    }
    return this.scanWord(lo);
  }

  private scanWord(lo: number): LexToken {
    const hi = this.asciiWordEnd(lo);
    this.pos = hi;
    const word = this.text(lo, hi);
    const fixed = classifyWord(word);
    if (fixed !== null) return this.tok(lo, hi, fixed);
    return this.tok(lo, hi, { kind: "word", name: word });
  }

  /** End of an ASCII word; a non-ASCII byte right after is an error. */
  private asciiWordEnd(at: number): number {
    const b = this.bytes;
    let i = at;
    while (i < b.length && isWordByte(b[i])) i++;
    if (i < b.length && b[i] >= 0x80) {
      this.rejectNonAscii(i);
    }
    return i;
  }

  private rejectNonAscii(at: number): never {
    const b = this.bytes;
    if (
      at + 2 < b.length &&
      b[at] === 0xef &&
      b[at + 1] === 0xbb &&
      b[at + 2] === 0xbf
    ) {
      this.error(
        at,
        at + 3,
        "lex.bom",
        "unexpected UTF-8 BOM (U+FEFF); save the file as UTF-8 without a BOM",
      );
    }
    this.error(at, at + 1, "lex.non-ascii", "expected ASCII identifier");
  }

  private scanPunct(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    const c = b[lo];
    const next = lo + 1 < n ? b[lo + 1] : 0;
    const next2 = lo + 2 < n ? b[lo + 2] : 0;

    const punct = (p: Punct, len: number): LexToken => {
      this.pos = lo + len;
      return this.tok(lo, lo + len, { kind: "punct", p });
    };

    switch (c) {
      case 0x28: return punct("(", 1);
      case 0x29: return punct(")", 1);
      case 0x2c: return punct(",", 1);
      case 0x7b: return punct("{", 1);
      case 0x7d: return punct("}", 1);
      case 0x3b: return punct(";", 1);
      case 0x5b: return punct("[", 1);
      case 0x5d: return punct("]", 1);
      case 0x2b: return punct("+", 1);
      case 0x2a: return punct("*", 1);
      case 0x25: return punct("%", 1);
      case 0x5e: return punct("^", 1);
      case 0x7e: return punct("~", 1);
      case 0x24: return punct("$$", 1); // `$` (quote hole/splice marker)
      case 0x2e: // `.`
        if (next === 0x2e) {
          if (next2 === 0x2e) return punct("...", 3);
          return punct("..", 2);
        }
        return punct(".", 1);
      case 0x3a: // `:`
        if (next === 0x3a && next2 !== 0x3c) {
          this.error(
            lo,
            lo + 2,
            "lex.colon-colon",
            "expected canonical dot path separator",
            "write `a.b.c`, not `a::b::c`",
          );
        }
        return punct(":", 1);
      case 0x3d: // `=`
        if (next === 0x3d) return punct("==", 2);
        if (next === 0x3e) return punct("=>", 2);
        return punct("=", 1);
      case 0x2d: // `-`
        if (next === 0x3e) return punct("->", 2);
        return punct("-", 1);
      case 0x3c: // `<`
        if (next === 0x3d) return punct("<=", 2);
        if (next === 0x3c) return punct("<<", 2);
        return punct("<", 1);
      case 0x3e: // `>`
        if (next === 0x3d) return punct(">=", 2);
        if (next === 0x3e) return punct(">>", 2);
        return punct(">", 1);
      case 0x26: // `&`
        if (next === 0x26) return punct("&&", 2);
        return punct("&", 1);
      case 0x7c: // `|`
        if (next === 0x7c) return punct("||", 2);
        return punct("|", 1);
      case 0x21: // `!`
        if (next === 0x3d) return punct("!=", 2);
        return punct("!", 1);
      case 0x3f: // `?`
        if (next === 0x3f) return punct("??", 2);
        return punct("?", 1);
      case 0x2f: // `/`
        if (next === 0x2a) {
          this.error(
            lo,
            lo + 2,
            "lex.block-comment",
            "Blood has no `/*` block comments; write each line as a `//` comment",
          );
        }
        if (next === 0x2f && next2 === 0x2f) {
          if (this.holeDepth > 0) {
            this.error(
              lo,
              lo + 3,
              "lex.comment-in-hole",
              "no comments in an interpolation hole; put the note on its own `//` line",
            );
          }
          return this.scanDoc(lo);
        }
        return punct("/", 1);
      case 0x23: // `#`
        if (next === 0x5b) {
          this.error(
            lo,
            lo + 2,
            "lex.rust-attr",
            "Blood uses `@...` attributes, not `#[...]`",
            "write `@derive(Copy)` instead of `#[derive(Copy)]`",
          );
        }
        this.error(
          lo,
          lo + 1,
          "lex.hash",
          "`#` starts no Blood token; attributes are written `@name(k: v)`",
        );
      case 0x40: // `@`
        if (next === 0x23) return this.scanPin(lo);
        return punct("@", 1);
      default:
        if (c >= 0x80) this.rejectNonAscii(lo);
        this.error(lo, lo + 1, "lex.unrecognized", "unrecognized or unsupported token");
    }
  }

  private scanDoc(lo: number): LexToken {
    if (!this.firstToken && !this.curNewline) {
      this.error(
        lo,
        lo + 3,
        "lex.doc-line",
        "doc must start on its own line",
        "put `///` lines directly above the item they document",
      );
    }
    const b = this.bytes;
    let i = lo + 3;
    while (i < b.length && b[i] !== 0x0a && b[i] !== 0x0d) i++;
    this.pos = i;
    let text = this.text(lo + 3, i);
    if (text.startsWith(" ")) text = text.slice(1);
    return this.tok(lo, i, { kind: "doc", text });
  }

  private scanPin(lo: number): LexToken {
    const b = this.bytes;
    let i = lo + 2;
    while (i < b.length && isLowerHex(b[i])) i++;
    if (i === lo + 2) {
      this.error(lo, lo + 2, "lex.pin", "expected hash digits after `@#`");
    }
    this.pos = i;
    return this.tok(lo, i, { kind: "pin", hex: this.text(lo + 2, i) });
  }

  // -- numbers -------------------------------------------------------------

  private scanNumber(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    const sign = this.numberContext();

    // Radix-prefixed integers: 0x / 0o / 0b (uppercase accepted).
    if (b[lo] === 0x30 && lo + 1 < n) {
      const radix = radixOf(b[lo + 1]);
      if (radix !== 0) {
        const start = lo + 2;
        let split = start;
        while (split < n) {
          const c = b[split];
          if (digitValue(c) < radix || (c === 0x5f && split > start)) split++;
          else break;
        }
        if (split === start) {
          const what =
            radix === 16 ? "hex" : radix === 8 ? "octal" : "binary";
          this.error(lo, lo + 2, "lex.number", `expected ${what} digits`);
        }
        let hi = split;
        if (hi < n && isWordByte(b[hi])) hi = this.wordEnd(hi + 1);
        const suffix = hi > split ? this.text(split, hi) : null;
        if (b[split - 1] === 0x5f) {
          const what =
            radix === 16 ? "hex" : radix === 8 ? "octal" : "binary";
          this.error(
            split - 1,
            split,
            "lex.number",
            `expected ${what} digit after \`_\``,
          );
        }
        if (suffix !== null) {
          if (!NUMERIC_SUFFIXES.has(suffix) || isFloatSuffix(suffix)) {
            this.error(
              lo,
              hi,
              "lex.number",
              "expected decimal integer with optional integer suffix",
            );
          }
          this.checkIntMagnitude(lo, split, start, radix, suffix, sign);
        } else {
          this.checkIntMagnitude(lo, split, start, radix, null, sign);
        }
        this.pos = hi;
        const digits = this.text(start, split).replace(/_/g, "");
        const num: NumberLit = {
          raw: this.text(lo, hi),
          radix: radix as 16 | 8 | 2,
          isFloat: false,
          suffix,
          intDigits: digits,
        };
        return this.tok(lo, hi, { kind: "number", num });
      }
    }

    // Decimal integers and floats.
    const integral = this.decimalEnd(lo);
    const hasFrac =
      integral + 1 < n &&
      b[integral] === 0x2e &&
      isDigit(b[integral + 1]) &&
      sign !== "afterDot";
    const pointEnd = hasFrac ? this.decimalEnd(integral + 1) : integral;
    if (pointEnd > integral && b[integral - 1] === 0x5f) {
      this.error(integral - 1, integral, "lex.number", "expected a digit after `_`");
    }
    const split = this.fractionEnd(lo, pointEnd);
    let hi = split;
    if (hi < n && isWordByte(b[hi])) hi = this.wordEnd(hi + 1);
    const isFloat = split !== integral;

    if (split === hi) {
      if (b[split - 1] === 0x5f) {
        this.error(split - 1, split, "lex.number", "expected a digit after `_`");
      }
      if (!isFloat && split - lo > 19) {
        this.checkIntMagnitude(lo, split, lo, 10, null, sign);
      }
      this.pos = hi;
      const num: NumberLit = {
        raw: this.text(lo, hi),
        radix: 10,
        isFloat,
        suffix: null,
        intDigits: isFloat ? null : this.text(lo, split).replace(/_/g, ""),
      };
      return this.tok(lo, hi, { kind: "number", num });
    }

    const suffixCand = this.text(split, hi);
    const floatSuffix = trailingFloatSuffix(suffixCand);
    if (floatSuffix === null) {
      if (isFloat) {
        this.error(
          split,
          hi,
          "lex.number",
          "expected `f32` or `f64` after a floating literal",
        );
      }
      if (b[split - 1] === 0x5f) {
        this.error(split - 1, split, "lex.number", "expected a digit after `_`");
      }
      if (!NUMERIC_SUFFIXES.has(suffixCand) || isFloatSuffix(suffixCand)) {
        this.error(
          lo,
          hi,
          "lex.number",
          "expected decimal integer with optional integer suffix",
        );
      }
      this.checkIntMagnitude(lo, split, lo, 10, suffixCand, sign);
      this.pos = hi;
      const num: NumberLit = {
        raw: this.text(lo, hi),
        radix: 10,
        isFloat: false,
        suffix: suffixCand,
        intDigits: this.text(lo, split).replace(/_/g, ""),
      };
      return this.tok(lo, hi, { kind: "number", num });
    }

    // A float spelling (fraction/exponent, or an f32/f64 suffix).
    this.pos = hi;
    const num: NumberLit = {
      raw: this.text(lo, hi),
      radix: 10,
      isFloat: true,
      suffix: floatSuffix,
      intDigits: null,
    };
    return this.tok(lo, hi, { kind: "number", num });
  }

  /** End of a run of decimal digits and `_`. */
  private decimalEnd(at: number): number {
    const b = this.bytes;
    let i = at;
    while (i < b.length && (isDigit(b[i]) || b[i] === 0x5f)) i++;
    return i;
  }

  /** End of a word-byte run (suffix candidate), including non-ASCII bytes. */
  private wordEnd(at: number): number {
    const b = this.bytes;
    let i = at;
    while (i < b.length && isWordByte(b[i])) i++;
    return i;
  }

  /** Consume an exponent (`e`/`E`, optional sign, digits) if present. */
  private fractionEnd(lo: number, pointEnd: number): number {
    const b = this.bytes;
    const n = b.length;
    if (pointEnd < n && (b[pointEnd] === 0x65 || b[pointEnd] === 0x45)) {
      if (b[pointEnd - 1] === 0x5f) {
        this.error(pointEnd - 1, pointEnd, "lex.number", "expected a digit after `_`");
      }
      let digits = pointEnd + 1;
      if (digits < n && (b[digits] === 0x2b || b[digits] === 0x2d)) digits++;
      if (digits < n && b[digits] === 0x5f) {
        this.error(digits, digits + 1, "lex.number", "expected exponent digits");
      }
      if (!(digits < n && isDigit(b[digits]))) {
        if (digits + 2 < n && b[digits] === 0xef && b[digits + 1] === 0xbb && b[digits + 2] === 0xbf) {
          this.rejectNonAscii(digits);
        }
        this.error(lo, lo + 1, "lex.number", "expected exponent digits");
      }
      return this.decimalEnd(digits + 1);
    }
    return pointEnd;
  }

  private checkIntMagnitude(
    lo: number,
    split: number,
    digitStart: number,
    radix: number,
    suffix: string | null,
    sign: NumberContext,
  ): void {
    let limit = U64_MAX;
    if (suffix !== null) {
      const pos = INT_SUFFIX_LIMIT.get(suffix);
      if (pos === undefined) return; // validated by the caller
      limit = pos;
      if (sign === "afterMinus") {
        const neg = INT_SUFFIX_NEG_LIMIT.get(suffix);
        if (neg !== undefined && neg > limit) limit = neg;
      }
    }
    const base = BigInt(radix);
    let value = 0n;
    for (let i = digitStart; i < split; i++) {
      const c = this.bytes[i];
      if (c === 0x5f) continue;
      value = value * base + BigInt(digitValue(c));
      if (value > limit) {
        this.error(
          lo,
          split,
          "lex.number",
          "integer magnitude exceeds suffix range",
        );
      }
    }
  }

  // -- strings -------------------------------------------------------------

  private scanString(lo: number): LexToken {
    const b = this.bytes;
    if (lo + 2 < b.length && b[lo + 1] === 0x22 && b[lo + 2] === 0x22) {
      return this.scanBlockString(lo);
    }
    this.pos = lo + 1;
    const parts = this.scanStringContent(lo, false);
    const end = this.pos;
    return this.tok(lo, end, { kind: "quoted", parts, raw: false, block: false });
  }

  /**
   * Scan string content until the closing quote (ordinary) or the line break
   * (block). `this.pos` is just past the opener on entry and just past the
   * closer (or at the line break) on exit.
   */
  private scanStringContent(opener: number, block: boolean): StringPart[] {
    const b = this.bytes;
    const parts: StringPart[] = [];
    let textStart = this.pos;
    let text = "";

    // Append the raw run up to `upto` to the running text; adjacent runs and
    // escapes merge into one part.
    const flushText = (upto: number): void => {
      if (upto > textStart) text += this.decode(textStart, upto);
      textStart = upto;
    };
    // Emit the running text before a structured part (hole or name).
    const pushText = (): void => {
      if (text.length > 0) {
        parts.push({ kind: "text", value: text });
        text = "";
      }
    };

    for (;;) {
      if (this.pos >= b.length) {
        this.error(opener, opener + 1, "lex.unterminated-string", "unterminated string");
      }
      const c = b[this.pos];
      if (!block && c === 0x22) {
        flushText(this.pos);
        pushText();
        this.pos++;
        return parts;
      }
      if (block && (c === 0x0a || c === 0x0d)) {
        flushText(this.pos);
        pushText();
        return parts;
      }
      if (block && c === 0x22 && this.pos + 2 < b.length && b[this.pos + 1] === 0x22 && b[this.pos + 2] === 0x22) {
        this.error(
          this.pos,
          this.pos + 3,
          "lex.block-string",
          "block string closer must start a line",
        );
      }
      if (c === 0x5c) {
        // `\` escape
        flushText(this.pos);
        const esc = this.scanEscape(this.pos, "string");
        text += String.fromCodePoint(esc.value);
        this.pos = esc.end;
        textStart = this.pos;
        continue;
      }
      if (c === 0x24 && this.pos + 1 < b.length) {
        const c1 = b[this.pos + 1];
        if (c1 === 0x24) {
          // `$$` → literal `$`
          flushText(this.pos);
          text += "$";
          this.pos += 2;
          textStart = this.pos;
          continue;
        }
        if (c1 === 0x7b) {
          // `${...}` hole
          flushText(this.pos);
          pushText();
          const dollarPos = this.pos;
          const hole = this.scanHole(dollarPos);
          parts.push({
            kind: "hole",
            tokens: hole.tokens,
            span: { lo: dollarPos, hi: hole.end + 1 },
          });
          this.pos = hole.end + 1;
          textStart = this.pos;
          continue;
        }
        if (isNameStart(c1)) {
          flushText(this.pos);
          pushText();
          const nameLo = this.pos + 1;
          let j = nameLo;
          while (j < b.length && isWordByte(b[j])) j++;
          const name = this.text(nameLo, j);
          parts.push({ kind: "name", name, span: { lo: this.pos, hi: j } });
          this.pos = j;
          textStart = this.pos;
          continue;
        }
      }
      this.pos++;
    }
  }

  /** Decode a byte range as UTF-8, erroring on invalid sequences. */
  private decode(lo: number, hi: number): string {
    try {
      return this.file.slice(lo, hi);
    } catch {
      this.error(lo, hi, "lex.utf8", "invalid UTF-8 byte sequence");
    }
  }

  /**
   * Scan an escape sequence at `at` (which points at `\`). Returns the scalar
   * value and the offset just past the escape.
   */
  private scanEscape(at: number, context: "string" | "char" | "bytes"): { value: number; end: number } {
    const b = this.bytes;
    const n = b.length;
    if (at + 1 >= n) {
      this.error(at, at + 1, "lex.escape", "unterminated escape sequence");
    }
    const c = b[at + 1];
    switch (c) {
      case 0x22: return { value: 0x22, end: at + 2 }; // \"
      case 0x27: return { value: 0x27, end: at + 2 }; // \'
      case 0x5c: return { value: 0x5c, end: at + 2 }; // \\
      case 0x6e: return { value: 0x0a, end: at + 2 }; // \n
      case 0x72: return { value: 0x0d, end: at + 2 }; // \r
      case 0x74: return { value: 0x09, end: at + 2 }; // \t
      case 0x30: return { value: 0x00, end: at + 2 }; // \0
      case 0x24: // \$$
        this.error(
          at,
          at + 2,
          "lex.escape",
          "`\\$$` is not an escape: write `$$$$` for a literal `$$` in a string, or `'$'` as a character",
        );
      case 0x78: { // \xHH
        if (at + 3 >= n || !isHex(b[at + 2]) || !isHex(b[at + 3])) {
          this.error(at, at + 2, "lex.escape", "expected two hex digits");
        }
        const value = hexValue(b[at + 2]) * 16 + hexValue(b[at + 3]);
        if (context === "bytes" && value > 0xff) {
          this.error(at, at + 4, "lex.escape", "byte escape out of range");
        }
        return { value, end: at + 4 };
      }
      case 0x75: { // \u{...}
        if (context === "bytes") {
          this.error(at, at + 2, "lex.escape", "byte strings have no `\\u{...}` escape; write each byte as `\\xNN`");
        }
        if (at + 2 >= n || b[at + 2] !== 0x7b) {
          this.error(at, at + 2, "lex.escape", "expected `{` after `\\u`");
        }
        let j = at + 3;
        let value = 0;
        let digits = 0;
        for (;;) {
          if (j >= n) this.error(at, n, "lex.escape", "unterminated `\\u{...}` escape");
          const d = b[j];
          if (d === 0x7d) {
            if (digits === 0) this.error(at, j + 1, "lex.escape", "expected hex digits in `\\u{...}`");
            break;
          }
          if (!isHex(d)) this.error(j, j + 1, "lex.escape", "expected hex digits in `\\u{...}`");
          value = value * 16 + hexValue(d);
          if (value > 0x10ffff) {
            this.error(at, j + 1, "lex.escape", "Unicode scalar out of range");
          }
          digits++;
          j++;
        }
        if (value >= 0xd800 && value <= 0xdfff) {
          this.error(at, j + 1, "lex.escape", "Unicode scalar out of range");
        }
        return { value, end: j + 1 };
      }
      default: {
        const ch = String.fromCharCode(c);
        this.error(
          at,
          at + 2,
          "lex.escape",
          `unknown escape sequence \\${ch}`,
          "valid escapes are \\n \\r \\t \\0 \\' \\\" \\\\ \\xHH \\u{...}",
        );
      }
    }
  }

  /**
   * Lex an interpolation hole `${...}` at `openPos` (the `$`). Returns the
   * hole's tokens and the offset of the closing `}`.
   */
  private scanHole(openPos: number): { tokens: LexToken[]; end: number } {
    if (this.holeDepth >= MAX_HOLE_DEPTH) {
      this.error(openPos, openPos + 2, "lex.hole-depth", "string interpolation nesting exceeds maximum parser depth");
    }
    const savedPrev = this.prevTok;
    const savedFirst = this.firstToken;
    const savedPending = this.pendingDoc;
    this.prevTok = null;
    this.holeDepth++;
    this.pos = openPos + 2;
    const tokens: LexToken[] = [];
    let depth = 0;
    let newline = false;
    try {
      for (;;) {
        newline = this.skipTrivia() || newline;
        if (this.pos >= this.bytes.length) {
          this.error(openPos, openPos + 2, "lex.unterminated-hole", "unterminated interpolation hole");
        }
        if (this.bytes[this.pos] === 0x7d && depth === 0) {
          const end = this.pos;
          tokens.push({
            tok: { kind: "end" },
            span: { lo: end, hi: end },
            newline,
            text: "",
          });
          this.pos++;
          return { tokens, end };
        }
        this.curNewline = newline;
        const tok = this.scanToken();
        if (tok.tok.kind === "punct") {
          if (tok.tok.p === "{") depth++;
          else if (tok.tok.p === "}") depth--;
        }
        tokens.push({ ...tok, newline });
        newline = false;
      }
    } finally {
      this.holeDepth--;
      this.prevTok = savedPrev;
      this.firstToken = savedFirst;
      this.pendingDoc = savedPending;
    }
  }

  // -- block strings ---------------------------------------------------------

  private scanBlockString(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;

    // The opening `"""` must be followed by a line break (trailing blanks OK).
    let p = lo + 3;
    while (p < n && (b[p] === 0x20 || b[p] === 0x09)) p++;
    const first = this.breakEnd(p);
    if (first === p) {
      this.error(
        p < n ? p : lo,
        p < n ? p + 1 : lo + 3,
        "lex.block-string",
        "break the line after the opening `\"\"\"`: a block string's text starts on the next line",
      );
    }

    interface Line {
      indentLo: number;
      indent: number;
      parts: StringPart[];
    }
    const lines: Line[] = [];
    let line = first;
    let closerMargin = 0;
    let closerIndentLo = 0;
    let end = 0;

    for (;;) {
      if (line > n) {
        this.error(lo, lo + 3, "lex.unterminated-string", "unterminated string");
      }
      const start = this.indentEnd(line);
      if (
        n - start >= 3 &&
        b[start] === 0x22 &&
        b[start + 1] === 0x22 &&
        b[start + 2] === 0x22
      ) {
        if (n - start >= 4 && b[start + 3] === 0x22) {
          this.error(start + 3, start + 4, "lex.block-string", "unexpected fourth closing quote");
        }
        closerMargin = start - line;
        closerIndentLo = line;
        end = start + 3;
        break;
      }
      const indent = start - line;
      this.pos = start;
      const parts = this.scanStringContent(lo, true);
      lines.push({ indentLo: line, indent, parts });
      line = this.breakEnd(this.pos);
    }

    // Common indentation prefix over the non-blank lines.
    let prefix: number[] | null = null;
    let anyNonBlank = false;
    for (const l of lines) {
      if (l.parts.length === 0) continue; // blank line
      anyNonBlank = true;
      const ind = Array.from(b.subarray(l.indentLo, l.indentLo + l.indent));
      if (prefix === null) {
        prefix = ind;
      } else {
        let k = 0;
        while (k < prefix.length && k < ind.length && prefix[k] === ind[k]) k++;
        prefix = prefix.slice(0, k);
      }
    }
    const pre = prefix ?? [];

    // The closer's margin must be a prefix of the common indent.
    if (anyNonBlank) {
      const ok =
        closerMargin <= pre.length &&
        pre.slice(0, closerMargin).every((v, i) => b[closerIndentLo + i] === v);
      if (!ok) {
        this.error(
          closerIndentLo,
          closerIndentLo + closerMargin,
          "lex.block-string",
          "block string closer is indented more than the content",
        );
      }
    }

    // Apply the dedent and join lines with `\n`, merging adjacent text parts.
    const parts: StringPart[] = [];
    const pushText = (value: string): void => {
      const last = parts[parts.length - 1];
      if (last && last.kind === "text") last.value += value;
      else parts.push({ kind: "text", value });
    };
    lines.forEach((l, idx) => {
      if (l.parts.length > 0) {
        const rest = l.indent - pre.length;
        if (rest > 0) {
          const head = this.decode(l.indentLo + pre.length, l.indentLo + l.indent);
          const firstPart = l.parts[0];
          pushText(head);
          const last = parts[parts.length - 1];
          if (firstPart.kind === "text" && last.kind === "text") {
            last.value += firstPart.value;
          } else {
            parts.push(firstPart);
          }
          for (const p of l.parts.slice(1)) parts.push(p);
        } else {
          for (const p of l.parts) {
            if (p.kind === "text") pushText(p.value);
            else parts.push(p);
          }
        }
      }
      if (idx < lines.length - 1) pushText("\n");
    });

    this.pos = end;
    return this.tok(lo, end, { kind: "quoted", parts, raw: false, block: true });
  }

  private indentEnd(at: number): number {
    const b = this.bytes;
    let i = at;
    while (i < b.length && (b[i] === 0x20 || b[i] === 0x09)) i++;
    return i;
  }

  /** Offset just past a line break at `at` (`\r\n`, `\n`, or `\r`); `at` if none. */
  private breakEnd(at: number): number {
    const b = this.bytes;
    if (at < b.length && b[at] === 0x0d) {
      return at + 1 < b.length && b[at + 1] === 0x0a ? at + 2 : at + 1;
    }
    if (at < b.length && b[at] === 0x0a) return at + 1;
    return at;
  }

  // -- raw / byte / C strings, chars -----------------------------------------

  /** Hash count when `r#*"..."` starts at `lo`; 0 when not a raw string. */
  private rawStringHashes(lo: number): number {
    const b = this.bytes;
    let i = lo + 1;
    let hashes = 0;
    while (i < b.length && b[i] === 0x23) {
      hashes++;
      i++;
    }
    if (i < b.length && b[i] === 0x22) return hashes;
    return 0;
  }

  private scanRawString(lo: number, hashes: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    const open = lo + 1 + hashes + 1; // past `r`, hashes, and `"`
    let i = open;
    for (;;) {
      if (i >= n) {
        this.error(lo, lo + 1, "lex.unterminated-string", "unterminated raw string");
      }
      if (b[i] === 0x22) {
        let ok = true;
        for (let k = 0; k < hashes; k++) {
          if (i + 1 + k >= n || b[i + 1 + k] !== 0x23) {
            ok = false;
            break;
          }
        }
        if (ok) {
          const end = i + 1 + hashes;
          const value = this.decode(open, i);
          this.pos = end;
          return this.tok(lo, end, {
            kind: "quoted",
            parts: [{ kind: "text", value }],
            raw: true,
            block: false,
          });
        }
      }
      i++;
    }
  }

  private scanBytes(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    if (n - lo >= 4 && b[lo + 2] === 0x22 && b[lo + 3] === 0x22) {
      this.error(lo, lo + 2, "lex.bytes", "byte strings have no block form");
    }
    const values: number[] = [];
    let i = lo + 2;
    for (;;) {
      if (i >= n) {
        this.error(lo, lo + 2, "lex.unterminated-string", "unterminated byte string");
      }
      const c = b[i];
      if (c === 0x22) {
        i++;
        break;
      }
      if (c >= 0x80) {
        this.error(
          i,
          i + 1,
          "lex.bytes",
          "byte strings hold ASCII only; write a byte above 0x7F as `\\xNN`",
        );
      }
      if (c === 0x5c) {
        if (i + 1 < n && b[i + 1] === 0x24) {
          this.error(i, i + 2, "lex.bytes", "`\\$` is not an escape in a byte string");
        }
        const esc = this.scanEscape(i, "bytes");
        values.push(esc.value);
        i = esc.end;
        continue;
      }
      values.push(c);
      i++;
    }
    this.pos = i;
    return this.tok(lo, i, { kind: "bytes", bytes: Uint8Array.from(values) });
  }

  private scanCStr(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    let i = lo + 2;
    let value = "";
    let textStart = i;
    for (;;) {
      if (i >= n) {
        this.error(lo, lo + 2, "lex.unterminated-string", "unterminated C string literal");
      }
      const c = b[i];
      if (c === 0x22) {
        value += this.decode(textStart, i);
        i++;
        break;
      }
      if (c === 0x00) {
        this.error(i, i + 1, "lex.cstr", "C strings cannot contain a NUL byte");
      }
      if (c === 0x5c) {
        value += this.decode(textStart, i);
        const esc = this.scanEscape(i, "string");
        if (esc.value === 0) {
          this.error(i, esc.end, "lex.cstr", "C strings cannot contain a NUL byte");
        }
        value += String.fromCodePoint(esc.value);
        i = esc.end;
        textStart = i;
        continue;
      }
      i++;
    }
    this.pos = i;
    return this.tok(lo, i, { kind: "cstr", value });
  }

  private scanChar(lo: number): LexToken {
    const b = this.bytes;
    const n = b.length;
    const i = lo + 1;
    if (i >= n || b[i] === 0x27 || b[i] === 0x0a || b[i] === 0x0d) {
      this.error(lo, lo + 1, "lex.char", "expected one character");
    }
    let value: string;
    let end: number;
    if (b[i] === 0x5c) {
      const esc = this.scanEscape(i, "char");
      value = String.fromCodePoint(esc.value);
      end = esc.end;
    } else if (b[i] < 0x80) {
      value = String.fromCharCode(b[i]);
      end = i + 1;
    } else {
      // One UTF-8 scalar.
      const step = utf8Step(b, i);
      if (step <= 0) {
        this.error(i, i + 1, "lex.utf8", "invalid UTF-8 byte sequence");
      }
      value = this.decode(i, i + step);
      end = i + step;
    }
    if (end >= n || b[end] !== 0x27) {
      this.error(lo, end, "lex.char", "expected one character and closing quote");
    }
    end++;
    this.pos = end;
    return this.tok(lo, end, { kind: "char", value });
  }
}

/** Lex a whole file. */
export function lex(file: SourceFile): LexResult {
  return new Lexer(file).lexAll();
}

// -- byte helpers ------------------------------------------------------------

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isWordByte(c: number): boolean {
  return (
    (c >= 0x30 && c <= 0x39) ||
    (c >= 0x41 && c <= 0x5a) ||
    c === 0x5f ||
    (c >= 0x61 && c <= 0x7a) ||
    c >= 0x80
  );
}

function isNameStart(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || c === 0x5f || (c >= 0x61 && c <= 0x7a);
}

function isHex(c: number): boolean {
  return isDigit(c) || (c >= 0x61 && c <= 0x66) || (c >= 0x41 && c <= 0x46);
}

function isLowerHex(c: number): boolean {
  return isDigit(c) || (c >= 0x61 && c <= 0x66);
}

function hexValue(c: number): number {
  if (isDigit(c)) return c - 0x30;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return c - 0x41 + 10;
}

function digitValue(c: number): number {
  if (isDigit(c)) return c - 0x30;
  if (c >= 0x61 && c <= 0x7a) return c - 0x61 + 10;
  if (c >= 0x41 && c <= 0x5a) return c - 0x41 + 10;
  return 99;
}

function radixOf(c: number): number {
  if (c === 0x78 || c === 0x58) return 16; // x X
  if (c === 0x6f || c === 0x4f) return 8; // o O
  if (c === 0x62 || c === 0x42) return 2; // b B
  return 0;
}

function isFloatSuffix(suffix: string): boolean {
  return suffix === "f16" || suffix === "f32" || suffix === "f64";
}

/**
 * The `f32`/`f64` suffix a spelling ends with, allowing `_` separators before
 * it (`1.2_f64`). Returns null when the spelling has no float suffix.
 */
function trailingFloatSuffix(cand: string): string | null {
  let s = cand;
  while (s.startsWith("_")) s = s.slice(1);
  if (s === "f32" || s === "f64") return s;
  return null;
}

/** Length of the UTF-8 sequence starting at `at`, or 0 when invalid. */
function utf8Step(b: Uint8Array, at: number): number {
  const c = b[at];
  if (c < 0x80) return 1;
  let len = 0;
  let min = 0;
  if (c >= 0xc2 && c <= 0xdf) {
    len = 2;
    min = 0x80;
  } else if (c >= 0xe0 && c <= 0xef) {
    len = 3;
    min = 0x800;
  } else if (c >= 0xf0 && c <= 0xf4) {
    len = 4;
    min = 0x10000;
  } else {
    return 0;
  }
  if (at + len > b.length) return 0;
  let value = c & (len === 2 ? 0x1f : len === 3 ? 0x0f : 0x07);
  for (let k = 1; k < len; k++) {
    const cc = b[at + k];
    if (cc < 0x80 || cc > 0xbf) return 0;
    value = (value << 6) | (cc & 0x3f);
  }
  if (value < min || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) {
    return 0;
  }
  return len;
}
