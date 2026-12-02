import assert from "node:assert/strict";
import { test } from "node:test";

import { inline, markdown } from "./markdown.ts";

test("code, bold, emphasis and links become their tags", () => {
  assert.equal(
    inline("Run `nexus start`, **once**, *now*: [docs](https://example.test/a)"),
    'Run <code>nexus start</code>, <strong>once</strong>, <em>now</em>: <a href="https://example.test/a">docs</a>'
  );
});

test("markup in the text is shown, not run", () => {
  assert.equal(inline('<script>"x" & y</script>'), "&lt;script&gt;&quot;x&quot; &amp; y&lt;/script&gt;");
  assert.equal(inline("`<b>` and `a*b*c`"), "<code>&lt;b&gt;</code> and <code>a*b*c</code>");
});

test("a link that is not to the web stays text", () => {
  assert.equal(inline("[x](javascript:alert(1))"), "[x](javascript:alert(1))");
});

test("blank lines part paragraphs, and a line break within one is a space", () => {
  assert.equal(markdown("One\ntwo.\n\n  Three.\n"), "<p>One two.</p><p>Three.</p>");
});
