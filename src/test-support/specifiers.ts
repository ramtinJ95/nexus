/**
 * Extracts static and dynamic module specifiers from TypeScript/JavaScript source for layer and contract guard tests.
 */

/** Type-only imports and re-exports are erased when Node strips types, so they load nothing at run time. */
const typeOnly = /\b(?:import|export)\s+type\s+(?:\*(?:\s+as\s+[\w$]+)?|[\w$]+(?:\s*,\s*\{[^}]*\})?|\{[^}]*\})\s+from\s+["'][^"']+["']/g;
/** Every static `from` (import or re-export), bare `import`, or dynamic `import(`. */
const withDynamic = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;
/** Static `from` (import or re-export) and bare `import` only (excludes dynamic `import(`). */
const staticOnly = /(?:\bfrom\s+|\bimport\s+)["']([^"']+)["']/g;

/** Every static or dynamic import/export specifier, `import type` and `export type` included. */
export function allSpecifiers(source: string): string[] {
  return [...source.matchAll(withDynamic)].map((match) => match[1]!);
}

/**
 * Run-time import/export specifiers only: `import type` and `export type` are left out, while value imports,
 * value re-exports (`export { x } from`, `export * from`), bare `import "x"`, and (unless `dynamic: false`)
 * dynamic `import("x")` are included.
 */
export function runtimeSpecifiers(source: string, { dynamic = true }: { dynamic?: boolean } = {}): string[] {
  const stripped = source.replace(typeOnly, "");
  return [...stripped.matchAll(dynamic ? withDynamic : staticOnly)].map((match) => match[1]!);
}
