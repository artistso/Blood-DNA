/**
 * Blood's surface AST, in the shape the reference `compiler/syntax/ast.blood`
 * defines (spans attached to every node; nothing is resolved yet).
 *
 * Types stay unresolved paths (`u8` is a `path` until resolve maps it); enum
 * and struct construction share one `construct` node whose head is the written
 * path/field chain; `a..b` in value position is stored as a `std.iter.range`
 * call exactly as the reference stores it.
 */

import type { Span } from "../common/span.js";

/** How a value enters a call, a `for` source, or a closure capture. */
export type Binder = "view" | "mut" | "move";

export type Type =
  | { kind: "unit"; span: Span }
  | { kind: "path"; span: Span; name: string; args: Type[] }
  | { kind: "slice"; span: Span; elem: Type }
  | { kind: "array"; span: Span; len: number; elem: Type }
  | { kind: "tuple"; span: Span; items: Type[] }
  | { kind: "closure"; span: Span; params: TypeArg[]; ret: Type | null; from: string[] | null; forwardsFails: boolean }
  | { kind: "fn"; span: Span; params: TypeArg[]; ret: Type | null }
  | { kind: "view"; span: Span; elem: Type }
  | { kind: "buf"; span: Span; elem: Type }
  | { kind: "any"; span: Span; ty: Type } // `dyn Trait`
  | { kind: "simd"; span: Span; lane: string; width: number };

export interface TypeArg {
  binder: Binder;
  ty: Type;
}

export type UnaryOp = "not" | "neg" | "bitNot";
export type BinOp =
  | "or" | "and" | "eq" | "ne" | "lt" | "le" | "gt" | "ge"
  | "bitOr" | "bitXor" | "bitAnd" | "shl" | "shr"
  | "add" | "sub" | "mul" | "div" | "rem";

export interface ExprField {
  name: string;
  value: Expr;
  shorthand: boolean;
}

export type Expr =
  | { kind: "lit"; span: Span; spelling: string }
  | { kind: "path"; span: Span; name: string }
  | { kind: "unit"; span: Span } // `()`
  | { kind: "unary"; span: Span; op: UnaryOp; operand: Expr }
  | { kind: "binary"; span: Span; op: BinOp; lhs: Expr; rhs: Expr }
  | { kind: "let"; span: Span; name: string; ty: Type | null; value: Expr; body: Expr }
  | { kind: "letPat"; span: Span; pat: Pattern; ty: Type | null; value: Expr; otherwise: Expr | null; body: Expr }
  | { kind: "assign"; span: Span; place: Expr; value: Expr }
  | { kind: "block"; span: Span; stmts: Expr[]; tail: Expr | null }
  | { kind: "if"; span: Span; cond: Expr; thenBranch: Expr; elseBranch: Expr | null }
  | { kind: "match"; span: Span; scrutinee: Expr; arms: MatchArm[] }
  | { kind: "while"; span: Span; cond: Expr; body: Expr }
  | { kind: "tailLoop"; span: Span; init: LoopInit[]; body: Expr }
  | { kind: "recur"; span: Span; args: Expr[] }
  | { kind: "break"; span: Span; value: Expr | null }
  | { kind: "return"; span: Span; value: Expr | null }
  | { kind: "for"; span: Span; pat: Pattern; ty: Type | null; access: Binder; source: ForSource; elseBody: Expr | null; body: Expr }
  | { kind: "fail"; span: Span; value: Expr }
  | { kind: "propagate"; span: Span; operand: Expr }
  | { kind: "tryResult"; span: Span; operand: Expr }
  | { kind: "try"; span: Span; body: Expr; arms: MatchArm[]; passOn: boolean }
  | { kind: "call"; span: Span; callee: Expr; typeArgs: Type[]; args: CallArg[] }
  | { kind: "dotCall"; span: Span; recv: Expr; member: string; typeArgs: Type[]; args: CallArg[] }
  | { kind: "field"; span: Span; field: string; base: Expr }
  | { kind: "spliceField"; span: Span; base: Expr; name: string }
  | { kind: "applied"; span: Span; base: Expr; typeArgs: Type[] }
  | { kind: "index"; span: Span; base: Expr; index: Expr }
  | { kind: "byteSlice"; span: Span; base: Expr; lo: Expr | null; hi: Expr | null }
  | { kind: "tuple"; span: Span; items: Expr[] }
  | { kind: "construct"; span: Span; head: Expr; fields: ExprField[]; update: Expr | null }
  | { kind: "implicitVariant"; span: Span; name: string } // `.Variant` / `.{ fields }` head
  | { kind: "hole"; span: Span; name: string; ty: Type | null }
  | { kind: "pinned"; span: Span; name: string; pin: string } // `name@#hex`
  | { kind: "format"; span: Span; tag: string | null; parts: FormatPart[] } // `"..$x.."` / `tag".."`
  | { kind: "arrayRepeat"; span: Span; value: Expr; len: number }
  | { kind: "list"; span: Span; items: Expr[] }
  | { kind: "repeat"; span: Span; value: Expr; len: number }
  | { kind: "comprehension"; span: Span; item: Expr; pat: Pattern; ty: Type | null; source: ForSource; filter: Expr | null }
  | { kind: "is"; span: Span; value: Expr; pat: Pattern }
  | { kind: "move"; span: Span; value: Expr }
  | { kind: "defer"; span: Span; action: Expr; body: Expr }
  | { kind: "errdefer"; span: Span; action: Expr; body: Expr }
  | { kind: "assert"; span: Span; cond: Expr }
  | { kind: "provide"; span: Span; items: ProvideItem[]; body: Expr }
  | { kind: "scope"; span: Span; maxConcurrency: number | null; body: Expr }
  | { kind: "all"; span: Span; arms: Expr[] }
  | { kind: "race"; span: Span; arms: Expr[]; okOnly: boolean }
  | { kind: "fork"; span: Span; body: Expr }
  | { kind: "withTimeout"; span: Span; delay: Expr; body: Expr }
  | { kind: "closure"; span: Span; spelling: "pipe" | "block"; params: ClosureParam[]; ret: Type | null; body: Expr }
  | { kind: "default"; span: Span; operand: Expr; fallback: Expr } // `a ?? b`
  | { kind: "quote"; span: Span; lo: number; hi: number }; // token range, expanded later

export type FormatPart =
  | { kind: "text"; value: string }
  | { kind: "expr"; expr: Expr };

export interface CallArg {
  binder: Binder;
  value: Expr;
}

export interface MatchArm {
  pat: Pattern;
  guard: Expr | null;
  body: Expr;
}

export interface LoopInit {
  name: string;
  ty: Type | null;
  value: Expr;
}

export type ForSource =
  | { kind: "range"; start: Expr; end: Expr | null }
  | { kind: "seq"; access: Binder; seq: Expr };

export interface ProvideItem {
  kind: "wiring" | "service";
  /** `wiring`: the layer name or value; `service`: the layer being replaced. */
  wiring: CallArg | null;
  service: Expr | null;
  value: Expr | null;
}

export interface ClosureParam {
  name: string;
  binder: Binder;
  ty: Type | null;
  span: Span;
}

export type Pattern =
  | { kind: "wildcard"; span: Span }
  | { kind: "name"; span: Span; path: string } // a binding (lowercase) or `Self` path
  | { kind: "lit"; span: Span; spelling: string }
  | { kind: "variant"; span: Span; path: string; fields: PatField[]; rest: boolean; braced: boolean }
  | { kind: "tuple"; span: Span; items: Pattern[] }
  | { kind: "or"; span: Span; alts: Pattern[] }
  | { kind: "splice"; span: Span; name: string }; // `..$name` quoted-match splice arm

export interface PatField {
  name: string;
  pat: Pattern;
  shorthand: boolean;
}

// -- items -------------------------------------------------------------------

export interface Attr {
  span: Span;
  path: string;
  args: { key: string; value: Expr }[];
}

export type Vis = "bare" | "pub" | "priv";

export interface Field {
  span: Span;
  name: string;
  ty: Type;
  def: Expr | null;
  attrs: Attr[];
  vis: Vis;
}

export interface Variant {
  span: Span;
  name: string;
  fields: Field[];
  attrs: Attr[];
  vis: Vis;
}

export interface Param {
  span: Span;
  name: string;
  binder: Binder;
  ty: Type;
  attrs: Attr[];
  def: Expr | null;
  variadic: boolean;
}

export interface Generic {
  span: Span;
  name: string;
  bounds: Type[];
  relaxed: Type[];
  def: Type | null;
}

export interface Contract {
  span: Span;
  ensures: boolean;
  cond: Expr;
}

export type FailsRow =
  | { kind: "none" }
  | { kind: "declared"; errors: Type[] }
  | { kind: "forwarded"; errors: Type[] };

export interface FnHead {
  generics: Generic[];
  params: Param[];
  ret: Type | null;
  from: string[] | null;
  needs: Type[] | null;
  fails: FailsRow;
}

export type Ownership = "affine" | "linear";

export type ItemKind =
  | { kind: "fn"; head: FnHead; contracts: Contract[]; body: Expr | null; intrinsic: string | null; externSymbol: string | null }
  | { kind: "struct"; ownership: Ownership; generics: Generic[]; fields: Field[] }
  | { kind: "enum"; ownership: Ownership; generics: Generic[]; variants: Variant[] }
  | { kind: "const"; ty: Type; value: Expr }
  | { kind: "test"; isProp: boolean; params: Param[]; guard: Expr | null; body: Expr }
  | { kind: "alias"; generics: Generic[]; ty: Type; rule: Expr | null }
  | { kind: "trait"; generics: Generic[]; members: MemberFn[] }
  | { kind: "impl"; generics: Generic[]; traitTy: Type; forTy: Type; members: MemberFn[]; derived: boolean }
  | { kind: "service"; members: MemberFn[]; shareable: boolean; isExtern: boolean; defaultLayer: Type | null }
  | { kind: "bundle"; items: Type[] }
  | {
    kind: "layer"; params: Param[]; services: Type[]; needs: Type[] | null; fails: FailsRow;
    members: MemberFn[]; forward: Span | null;
    states: { name: string; span: Span; ty: Type; value: Expr }[];
    cleanups: { kind: "defer" | "errdefer"; span: Span; action: Expr }[];
  };

export interface Item {
  span: Span;
  name: string;
  ns: string;
  attrs: Attr[];
  vis: Vis;
  kind: ItemKind;
}

export interface Program {
  ns: string;
  nsSpan: Span | null;
  items: Item[];
}

/** A trait/service/impl/layer member: one function signature, with a body only in impls. */
export interface MemberFn {
  span: Span;
  name: string;
  vis: Vis;
  attrs: Attr[];
  head: FnHead;
  contracts: Contract[];
  body: Expr | null;
  externSymbol: string | null;
  from: string[] | null;
}
