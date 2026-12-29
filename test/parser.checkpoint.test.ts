import { describe, expect, it } from "vitest";
import { SourceFile } from "../src/common/span.js";
import { Cursor, parse, ParseRejected } from "../src/parser/parser.js";
import { parseWhole } from "../scripts/conformance/parse-whole.mjs";

const full = (text: string) => parseWhole(new SourceFile("fixture.blood", text), parse, Cursor);

describe("whole-file parser checkpoints (syntax only)", () => {
  it("retains multiple declarations and arithmetic AST", () => {
    const p = full("namespace example.demo\nfn add(a: i32, b: i32) -> i32 { a + b }\nfn keep(value: i32) -> i32 { value }\n");
    expect(p.ns).toBe("example.demo");
    expect(p.items.map((it: { name: string }) => it.name)).toEqual(["add", "keep"]);
    expect(p.items[0].kind).toMatchObject({
      kind: "fn",
      head: { params: [{ name: "a" }, { name: "b" }], ret: { kind: "path", name: "i32" } },
      body: { kind: "block", tail: { kind: "binary" } },
    });
  });

  // Known mismatch on the Arena snapshot: emitted "+" vs declared BinOp "add".
  // This expected-failure sentinel turns red once fixed (remove .fails then).
  it.fails("matches the declared BinOp contract for addition", () => {
    const p = full("fn add(a: i32, b: i32) -> i32 { a + b }");
    expect(p.items[0].kind).toMatchObject({ body: { tail: { kind: "binary", op: "add" } } });
  });

  it("retains declared needs/fails rows rather than just consuming tokens", () => {
    const p = full("fn work() needs { IO } fails { Fault } { 0 }\n");
    expect(p.items[0].kind).toMatchObject({
      kind: "fn",
      head: { needs: [{ kind: "path", name: "IO" }], fails: { kind: "declared", errors: [{ kind: "path", name: "Fault" }] } },
    });
  });

  it("retains a variadic parameter marker", () => {
    const p = full("fn gather(...items: i32) {}\n");
    expect(p.items[0].kind).toMatchObject({ kind: "fn", head: { params: [{ name: "items", variadic: true }] } });
  });

  it.each([
    "fn f() {",
    "fn f() {}\n}",
    "fn f() {}\nfn broken(",
    "fn f() {}\n/* invalid Blood comment */",
    "Package {}\nfn extra() {}",
  ])("rejects incomplete/extra source: %s", (source) => {
    expect(() => full(source)).toThrow(ParseRejected);
  });

  it("does not treat successful prefix parse as whole-file acceptance", () => {
    const fakePrefixParser = (src: SourceFile) => {
      const c = new Cursor(src, [
        { tok: { kind: "word", name: "x" }, span: { lo: 0, hi: 1 }, newline: false, text: "x" },
        { tok: { kind: "end" }, span: { lo: 1, hi: 1 }, newline: false, text: "" },
      ]);
      c.atEnd(); // observed root, but not its terminal token
      return { items: [], ns: "", nsSpan: null };
    };
    expect(() => parseWhole(new SourceFile("prefix.blood", "x"), fakePrefixParser, Cursor)).toThrow("verified EOF cursor");
  });
});
