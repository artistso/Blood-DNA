/**
 * Byte spans and source files.
 *
 * Blood spans are byte offsets into the UTF-8 encoding of a file (matching the
 * reference compiler, which works on `[u8]`). A span is `[lo, hi)` — `hi` is
 * exclusive. Line/column are 1-based; the column is a byte column.
 */

export interface Span {
  lo: number;
  hi: number;
}

export function span(lo: number, hi: number): Span {
  return { lo, hi };
}

export function spanLen(s: Span): number {
  return s.hi - s.lo;
}

export function spanMerge(a: Span, b: Span): Span {
  return { lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi) };
}

export function spanContains(outer: Span, inner: Span): boolean {
  return inner.lo >= outer.lo && inner.hi <= outer.hi;
}

export class SourceFile {
  readonly name: string;
  readonly bytes: Uint8Array;
  private readonly lineStarts: number[];

  constructor(name: string, text: string) {
    this.name = name;
    this.bytes = new TextEncoder().encode(text);
    this.lineStarts = [0];
    for (let i = 0; i < this.bytes.length; i++) {
      if (this.bytes[i] === 0x0a) this.lineStarts.push(i + 1);
    }
  }

  get len(): number {
    return this.bytes.length;
  }

  /** Decode the byte range `[lo, hi)` as UTF-8. Throws on invalid UTF-8. */
  slice(lo: number, hi: number): string {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      this.bytes.subarray(lo, hi),
    );
  }

  /** The 1-based line and byte-column of a byte offset. */
  lineCol(offset: number): { line: number; col: number } {
    const starts = this.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, col: offset - starts[lo] + 1 };
  }

  /** The byte range of a 1-based line, excluding the line break. */
  lineRange(line: number): Span {
    const start = this.lineStarts[line - 1] ?? this.bytes.length;
    const end =
      line < this.lineStarts.length
        ? this.lineStarts[line] - 1
        : this.bytes.length;
    return { lo: start, hi: Math.max(start, end) };
  }
}
