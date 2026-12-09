import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { pageUrls } from "./contract.ts";

const api = resolve(import.meta.dirname, "../api");
const files = readdirSync(import.meta.dirname).filter((file) => /\.[jt]s$/.test(file) && !/\.test\.[jt]s$/.test(file));
const specifier = /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']([^"']+)["']/g;

test("src/control/dashboard does not import from src/control/api, type-only imports included", () => {
  const forbidden = files.flatMap((file) => [...readFileSync(join(import.meta.dirname, file), "utf8").matchAll(specifier)]
    .map((match) => match[1]!)
    .filter((target) => target.startsWith(".") && !relative(api, resolve(import.meta.dirname, target)).startsWith(".."))
    .map((target) => `${file} imports ${target}`));
  assert.deepEqual(forbidden, []);
});

const pageSegments = [...new Set(Object.values(pageUrls).flatMap(({ pattern }) => {
  const m = /^\^\\\/([a-z]+)/.exec(pattern.source);
  return m === null ? [] : [m[1]!];
}))];
const pageAnchors = [pageUrls.home.needsYou(), pageUrls.home.inFlight()].map((href) => href.slice(1));
const pageLiteral = new RegExp(`(?:^|["'\`=^])(?:\\/|\\\\\\/)(?:${[...pageSegments, ...pageAnchors].join("|")})(?=$|[^A-Za-z0-9._-])`);
const homeLiteral = /(?:href\^?=|location\.(?:assign|replace)\(|location\.pathname\s*[!=]==?\s*|history\.(?:replaceState|pushState)\([^)]*,\s*)["'`]\/(?:$|#|\?|["'`])/;
const codeToken = /(["'`])(?:\\.|(?!\1)[\s\S])*?\1|\/(?:\[[^\]]*\]|\\.|[^/\\\n])+\/[gimsuvy]*/g;
const stripComments = (source: string) => source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

test("browser scripts build and match dashboard page URLs through pageUrls rather than typing literal paths", () => {
  const browserScripts = files.filter((file) => file.endsWith(".js") && !file.endsWith("-kit.js"));
  const hits: string[] = [];
  for (const file of browserScripts) {
    const code = stripComments(readFileSync(join(import.meta.dirname, file), "utf8"));
    for (const [token] of code.matchAll(codeToken)) {
      if (token.startsWith('"./') || token.startsWith("'./") || token.startsWith('"../') || token.startsWith("'../")) continue;
      if (pageLiteral.test(token)) hits.push(`${file}: ${token}`);
    }
    for (const [match] of code.matchAll(new RegExp(homeLiteral.source, "g"))) hits.push(`${file}: ${match}`);
  }
  assert.deepEqual(hits, []);
});
