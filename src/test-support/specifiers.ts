/**
 * Extracts static and dynamic module specifiers from TypeScript/JavaScript source for layer and contract guard tests.
 */

/** Replaces comments with a space while preserving single-line string literals intact. */
const commentOrString = /"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const stripComments = (source: string) => source.replace(commentOrString, (match) => (match[0] === "/" ? " " : match));

/**
 * Single-pass lexical matcher run on comment-stripped source: skips single-line string literals so prose or property
 * lookups such as `Handoff["from"]` cannot spoof a specifier, then captures type-only imports/re-exports, static
 * runtime imports/re-exports (with optional whitespace before the quoted specifier), bare side-effect imports, and
 * dynamic `import(...)` calls.
 */
const token = new RegExp([
  String.raw`"(?:\\.|[^"\\\n])*"`,
  String.raw`'(?:\\.|[^'\\\n])*'`,
  // Capture group 1: type-only static import or re-export
  String.raw`\b(?:import|export)\s+type(?:\s*\*(?:\s+as\s+[\w$]+)?|\s+[\w$]+(?:\s*,\s*\{[^}]*\})?|\s*\{[^}]*\})\s*from\s*["']([^"']+)["']`,
  // Capture group 2: runtime static import or re-export with `from`
  String.raw`\b(?:import|export)(?:\s*\*(?:\s+as\s+[\w$]+)?|\s+[\w$]+(?:\s*,\s*(?:\*\s+as\s+[\w$]+|\{[^}]*\}))?|\s*\{[^}]*\})\s*from\s*["']([^"']+)["']`,
  // Capture group 3: bare side-effect import
  String.raw`\bimport\s*["']([^"']+)["']`,
  // Capture group 4: dynamic import()
  String.raw`\bimport\s*\(\s*["'\x60]([^"'\x60$\n]+)["'\x60]`,
].join("|"), "g");

interface ScannedSpecifier {
  readonly specifier: string;
  readonly typeOnly: boolean;
  readonly dynamic: boolean;
}

function scanSpecifiers(source: string): ScannedSpecifier[] {
  const found: ScannedSpecifier[] = [];
  for (const match of stripComments(source).matchAll(token)) {
    if (match[1] !== undefined) found.push({ specifier: match[1], typeOnly: true, dynamic: false });
    else if (match[2] !== undefined) found.push({ specifier: match[2], typeOnly: false, dynamic: false });
    else if (match[3] !== undefined) found.push({ specifier: match[3], typeOnly: false, dynamic: false });
    else if (match[4] !== undefined) found.push({ specifier: match[4], typeOnly: false, dynamic: true });
  }
  return found;
}

/** Every static or dynamic import/export specifier, `import type` and `export type` included. */
export function allSpecifiers(source: string): string[] {
  return scanSpecifiers(source).map((item) => item.specifier);
}

/**
 * Run-time import/export specifiers only: `import type` and `export type` are left out, while value imports,
 * value re-exports (`export { x } from`, `export * from`), bare `import "x"`, and (unless `dynamic: false`)
 * dynamic `import("x")` are included.
 */
export function runtimeSpecifiers(source: string, { dynamic = true }: { dynamic?: boolean } = {}): string[] {
  return scanSpecifiers(source)
    .filter((item) => !item.typeOnly && (dynamic || !item.dynamic))
    .map((item) => item.specifier);
}
