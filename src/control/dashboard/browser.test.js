import { test } from "node:test";
import assert from "node:assert/strict";
import { focused, isMac, typing } from "./browser.js";
import { chunk, isOutdated } from "./chunk.js";

test("chunk.js imports with no DOM globals and offers reload when a dynamic import rejects", async (t) => {
  assert.equal(isOutdated(), false);
  const replaced = [];
  const prevDoc = globalThis.document;
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  });
  globalThis.document = {
    getElementById: (id) => id === "refresh-state" ? { replaceChildren: (...nodes) => replaced.push(...nodes) } : null,
    createElement: (tag) => ({ tag }),
  };
  const err = new TypeError("chunk missing");
  await assert.rejects(chunk(Promise.reject(err)), (thrown) => thrown === err);
  assert.equal(isOutdated(), true);
  assert.equal(replaced[0], "Dashboard updated — ");
  assert.equal(replaced[1].textContent, "Reload");
});

test("isMac detects Mac and iOS platforms", () => {
  assert.equal(isMac({ platform: "MacIntel" }), true);
  assert.equal(isMac({ platform: "iPhone" }), true);
  assert.equal(isMac({ platform: "iPad" }), true);
  assert.equal(isMac({ platform: "Linux x86_64" }), false);
  assert.equal(isMac({ platform: "Win32" }), false);
  assert.equal(isMac(undefined), false);
});

test("focused requires both visible visibilityState and document.hasFocus()", () => {
  assert.equal(focused({ visibilityState: "visible", hasFocus: () => true }), true);
  assert.equal(focused({ visibilityState: "visible", hasFocus: () => false }), false);
  assert.equal(focused({ visibilityState: "hidden", hasFocus: () => true }), false);
  assert.equal(focused({ visibilityState: "hidden", hasFocus: () => false }), false);
});

test("typing identifies inputs, textareas, selects, and contenteditable elements", (t) => {
  class FakeElement {
    constructor({ matchInput = false, editableAttr = null } = {}) {
      this.matchInput = matchInput;
      this.editableAttr = editableAttr;
    }
    closest(selector) {
      if (selector === "input, textarea, select") return this.matchInput ? this : null;
      if (selector === "[contenteditable]") return this.editableAttr !== null ? this : null;
      return null;
    }
    getAttribute(name) { return name === "contenteditable" ? this.editableAttr : null; }
  }
  class FakeInput extends FakeElement {}
  class FakeTextArea extends FakeElement {}
  class FakeSelect extends FakeElement {}
  const saved = {
    Element: globalThis.Element,
    HTMLInputElement: globalThis.HTMLInputElement,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLSelectElement: globalThis.HTMLSelectElement,
  };
  Object.assign(globalThis, {
    Element: FakeElement,
    HTMLInputElement: FakeInput,
    HTMLTextAreaElement: FakeTextArea,
    HTMLSelectElement: FakeSelect,
  });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  });

  assert.equal(typing(null), false);
  assert.equal(typing(new FakeElement()), false);
  assert.equal(typing(new FakeInput()), true);
  assert.equal(typing(new FakeTextArea()), true);
  assert.equal(typing(new FakeSelect()), true);
  assert.equal(typing({ isContentEditable: true }), true);
  assert.equal(typing({ isContentEditable: false }), false);
  assert.equal(typing(new FakeElement({ matchInput: true })), true);
  assert.equal(typing(new FakeElement({ editableAttr: "" })), true);
  assert.equal(typing(new FakeElement({ editableAttr: "true" })), true);
  assert.equal(typing(new FakeElement({ editableAttr: "false" })), false, "contenteditable=false is not editable");
});
