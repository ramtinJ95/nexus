import { test } from "node:test";
import assert from "node:assert/strict";
import { allSpecifiers, runtimeSpecifiers } from "./specifiers.ts";

test("allSpecifiers finds value imports, type imports, value and type re-exports, bare imports, and dynamic imports", () => {
  const source = [
    `import { a } from "./a.ts";`,
    `import type { B } from "./b.ts";`,
    `import type C from "./c.ts";`,
    `import type * as D from "./d.ts";`,
    `import "./side-effect.ts";`,
    `export { e } from "./e.ts";`,
    `export * from "./f.ts";`,
    `export * as g from "./g.ts";`,
    `export type { H } from "./h.ts";`,
    `export type * from "./i.ts";`,
    `export type * as j from "./j.ts";`,
    `const k = await import("./k.ts");`,
    "const l = await import(`./l.ts`);",
  ].join("\n");
  assert.deepEqual(allSpecifiers(source), [
    "./a.ts", "./b.ts", "./c.ts", "./d.ts", "./side-effect.ts",
    "./e.ts", "./f.ts", "./g.ts", "./h.ts", "./i.ts", "./j.ts", "./k.ts", "./l.ts",
  ]);
});

test("runtimeSpecifiers leaves out import type and export type, keeps value re-exports, and optionally omits dynamic imports", () => {
  const source = [
    `import { a } from "./a.ts";`,
    `import type {\n  B,\n  C,\n} from "./b.ts";`,
    `import "./side-effect.ts";`,
    `export type Local = { x: string }`,
    `export { d } from "./d.ts";`,
    `export * from "./e.ts";`,
    `export type { F } from "./f.ts";`,
    `export type * from "./g.ts";`,
    `export { type H, i } from "./i.ts";`,
    `const k = await import("./k.ts");`,
  ].join("\n");
  assert.deepEqual(runtimeSpecifiers(source), [
    "./a.ts", "./side-effect.ts", "./d.ts", "./e.ts", "./i.ts", "./k.ts",
  ]);
  assert.deepEqual(runtimeSpecifiers(source, { dynamic: false }), [
    "./a.ts", "./side-effect.ts", "./d.ts", "./e.ts", "./i.ts",
  ]);
});

test("specifier scanning detects imports and re-exports with zero whitespace before the quoted specifier", () => {
  const source = [
    `import"node:fs";`,
    `import{a}from"./a.ts";`,
    `export { x } from"../control/review-view.ts";`,
    `export{y}from"./y.ts";`,
    `export*from"./star.ts";`,
    `import type{T}from"./t.ts";`,
    `export type{U}from"./u.ts";`,
    `export type*from"./v.ts";`,
    `const dyn = import("./dyn.ts");`,
  ].join("\n");
  assert.deepEqual(allSpecifiers(source), [
    "node:fs", "./a.ts", "../control/review-view.ts", "./y.ts", "./star.ts", "./t.ts", "./u.ts", "./v.ts", "./dyn.ts",
  ]);
  assert.deepEqual(runtimeSpecifiers(source), [
    "node:fs", "./a.ts", "../control/review-view.ts", "./y.ts", "./star.ts", "./dyn.ts",
  ]);
  assert.deepEqual(runtimeSpecifiers(source, { dynamic: false }), [
    "node:fs", "./a.ts", "../control/review-view.ts", "./y.ts", "./star.ts",
  ]);
});

test("specifier scanning handles comment-separated imports, re-exports, and dynamic imports", () => {
  const source = [
    `export /* compatibility */ { x } from "../control/review-view.ts";`,
    `export * /* compatibility */ from "../protocol/roles.ts";`,
    `export /* a */ * /* b */ as /* c */ ns /* d */ from /* e */ "./ns.ts";`,
    `import /* a */ { y /* } */ } /* b */ from /* c */ "./y.ts";`,
    `import /* bare */ "node:fs";`,
    `import /* a */ type /* b */ { T } /* c */ from /* d */ "./t.ts";`,
    `export /* a */ type /* b */ * /* c */ from /* d */ "./u.ts";`,
    `const dyn = import(/* chunk */ "./dyn.ts");`,
  ].join("\n");
  assert.deepEqual(allSpecifiers(source), [
    "../control/review-view.ts", "../protocol/roles.ts", "./ns.ts", "./y.ts", "node:fs", "./t.ts", "./u.ts", "./dyn.ts",
  ]);
  assert.deepEqual(runtimeSpecifiers(source), [
    "../control/review-view.ts", "../protocol/roles.ts", "./ns.ts", "./y.ts", "node:fs", "./dyn.ts",
  ]);
  assert.deepEqual(runtimeSpecifiers(source, { dynamic: false }), [
    "../control/review-view.ts", "../protocol/roles.ts", "./ns.ts", "./y.ts", "node:fs",
  ]);
});

test("specifier scanning ignores comments, prose strings, and property lookups like Handoff[\"from\"]", () => {
  const source = [
    `// export { x } from "./comment.ts";`,
    `/* import "node:fs"; */`,
    `type F = Handoff["from"];`,
    `const x = ["from", "to"];`,
    `const msg = "read from", next = "./not-an-import.ts";`,
  ].join("\n");
  assert.deepEqual(allSpecifiers(source), []);
  assert.deepEqual(runtimeSpecifiers(source), []);
});
