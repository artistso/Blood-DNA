/**
 * Diagnostics.
 *
 * Every compiler phase reports problems as `Diagnostic` values rather than
 * throwing. A diagnostic carries a stable string code, a message, and the byte
 * span it points at. Rendering produces the familiar
 *
 *   error[code]: message
 *     --> file.blood:3:5
 *      |
 *   3 |   let s = "abc
 *      |           ^^^^
 */

import type { SourceFile, Span } from "./span.js";

export type Severity = "error" | "warning";

export interface Diagnostic {
  code: string;
  severity: Severity;
  message: string;
  file: string;
  span: Span;
  hint?: string;
}

export function makeDiag(
  code: string,
  message: string,
  file: string,
  span: Span,
  severity: Severity = "error",
  hint?: string,
): Diagnostic {
  const d: Diagnostic = { code, severity, message, file, span };
  if (hint !== undefined) d.hint = hint;
  return d;
}

/** Render one diagnostic against its source file. */
export function renderDiag(file: SourceFile, d: Diagnostic): string {
  const { line, col } = file.lineCol(d.span.lo);
  const range = file.lineRange(line);
  let text: string;
  try {
    text = file.slice(range.lo, range.hi);
  } catch {
    text = "<invalid UTF-8>";
  }
  // Strip a trailing CR for display (CRLF files).
  if (text.endsWith("\r")) text = text.slice(0, -1);
  const width = String(line).length;
  const pad = " ".repeat(width);
  const caretStart = Math.max(0, d.span.lo - range.lo);
  const caretLen = Math.max(1, Math.min(d.span.hi - d.span.lo, text.length - caretStart || 1));
  const lines = [
    `${d.severity}[${d.code}]: ${d.message}`,
    `${pad} --> ${d.file}:${line}:${col}`,
    `${pad}  |`,
    `${line} | ${text}`,
    `${pad}  | ${" ".repeat(caretStart)}${"^".repeat(caretLen)}`,
  ];
  if (d.hint !== undefined) lines.push(`${pad}  = hint: ${d.hint}`);
  return lines.join("\n");
}

/** Render a list of diagnostics, each against its own file. */
export function renderDiags(
  files: Map<string, SourceFile>,
  diags: readonly Diagnostic[],
): string {
  return diags
    .map((d) => {
      const f = files.get(d.file);
      return f ? renderDiag(f, d) : `${d.severity}[${d.code}]: ${d.message}`;
    })
    .join("\n");
}
