// Test-only instrumentation; never changes parser source.
export function parseWhole(source, parse, Cursor) {
  // Root cursor is identified by its complete source and terminal byte span.
  // Interpolation cursors end inside the enclosing source, not at its EOF.
  const original = Cursor.prototype.atEnd;
  let root = null;
  Cursor.prototype.atEnd = function () {
    const result = original.call(this);
    const end = this.tokens.at(-1);
    if (this.src === source && end?.tok.kind === "end" &&
        end.span.lo === source.len && end.span.hi === source.len) {
      root = this;
    }
    return result;
  };
  try {
    const program = parse(source);
    if (!root || root.pos !== root.tokens.length - 1 ||
        root.peek().tok.kind !== "end") {
      throw new Error("full-file parser returned without a verified EOF cursor");
    }
    return program;
  } finally {
    Cursor.prototype.atEnd = original;
  }
}
