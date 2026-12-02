// Finds where a file declares a name, so that the tour can point at a line and so that the
// build can refuse a name that is gone. A file that only imports or calls the name does not
// declare it.

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A declaration in TypeScript or JavaScript: a function, a class, a type, a variable, or a
// method or property of a class or an object literal.
function scriptPatterns(name: string) {
  const n = escaped(name);
  const modifiers = "(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:abstract\\s+)?";
  return [
    new RegExp(`^\\s*${modifiers}(?:async\\s+)?function\\s*\\*?\\s*${n}\\b`),
    new RegExp(`^\\s*${modifiers}(?:class|interface|type|enum|namespace)\\s+${n}\\b`),
    new RegExp(`^\\s*${modifiers}(?:const|let|var)\\s+${n}\\b`),
    // A name among several that one statement declares: `const a = 1, name = 2`.
    new RegExp(`^\\s*${modifiers}(?:const|let|var)\\s+[^=]*=.*,\\s*${n}\\s*=(?!=)`),
    // A method, with its body or its signature on the line.
    new RegExp(
      `^\\s*(?:(?:public|private|protected|static|override|readonly|async|get|set)\\s+)*${n}\\s*(?:<[^>]*>)?\\([^)]*\\)\\s*(?::[^{;]+)?\\{`
    ),
    // A property that holds a function: `name: (…) =>` or `name: async function`.
    new RegExp(`^\\s*${n}\\s*[:=]\\s*(?:async\\s+)?(?:\\([^()]*\\)\\s*(?::[^=]+)?=>|function\\b|[A-Za-z_$][\\w$]*\\s*=>)`)
  ];
}

function pythonPatterns(name: string) {
  const n = escaped(name);
  return [new RegExp(`^\\s*(?:async\\s+)?def\\s+${n}\\b`), new RegExp(`^\\s*class\\s+${n}\\b`), new RegExp(`^${n}\\s*=`)];
}

function shellPatterns(name: string) {
  const n = escaped(name);
  return [new RegExp(`^\\s*(?:function\\s+)?${n}\\s*\\(\\)`), new RegExp(`^${n}=`)];
}

function patternsFor(path: string, name: string) {
  if (/\.(?:ts|tsx|js|jsx|mjs|cjs|svelte)$/.test(path)) return scriptPatterns(name);
  if (/\.py$/.test(path)) return pythonPatterns(name);
  if (/\.sh$/.test(path)) return shellPatterns(name);
  return null;
}

// The line, counted from 1, on which the file declares the name. 0 when it does not, and null
// when the build cannot look a name up in that kind of file.
export function declaredOn(path: string, text: string, name: string): number | null {
  const patterns = patternsFor(path, name);
  if (!patterns) return null;
  const lines = text.split("\n");
  for (const [index, line] of lines.entries())
    if (patterns.some((pattern) => pattern.test(line))) return index + 1;
  return 0;
}
