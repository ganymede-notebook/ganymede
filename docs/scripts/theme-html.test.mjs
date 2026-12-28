// showHtml (.vitepress/theme/html.ts) puts an output's own HTML in a shadow
// root (#1446). Run against a stub document.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { showHtml } from "../.vitepress/theme/html.ts";

const saved = globalThis.document;
afterEach(() => { globalThis.document = saved; });

test("each output's HTML goes in an open shadow root, once", () => {
  const el = {
    dataset: { html: "<style>p{color:red}</style><p>card</p>" },
    attachShadow(init) {
      // As in a browser, a second root on one element is an error.
      assert.equal(this.shadowRoot, undefined);
      assert.deepEqual(init, { mode: "open" });
      return (this.shadowRoot = { innerHTML: "" });
    },
  };
  globalThis.document = {
    querySelectorAll(selector) {
      assert.equal(selector, ".nb-html:not([data-shown])");
      return [el].filter((e) => e.dataset.shown === undefined);
    },
  };
  showHtml();
  assert.equal(el.shadowRoot.innerHTML, el.dataset.html);
  showHtml();
});
