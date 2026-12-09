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
  ].join("\n");
  assert.deepEqual(allSpecifiers(source), [
    "./a.ts", "./b.ts", "./c.ts", "./d.ts", "./side-effect.ts",
    "./e.ts", "./f.ts", "./g.ts", "./h.ts", "./i.ts", "./j.ts", "./k.ts",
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

test("specifier scanning ignores property lookups like Handoff[\"from\"]", () => {
  const source = `type F = Handoff["from"]; const x = ["from", "to"];`;
  assert.deepEqual(allSpecifiers(source), []);
  assert.deepEqual(runtimeSpecifiers(source), []);
});
