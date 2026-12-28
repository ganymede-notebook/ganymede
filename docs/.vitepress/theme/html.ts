// Shows notebook outputs that bring their own styles, such as the probe
// package's cards (docs/scripts/fetch-examples.mjs marks them .nb-html), each
// in a shadow root: the styles stay off the page, and the output is as tall
// as it needs. Output that could run a script never gets here: it goes in a
// sandboxed frame. The output's text shows until this runs.

export function showHtml() {
  for (const el of document.querySelectorAll<HTMLElement>(".nb-html:not([data-shown])")) {
    el.dataset.shown = "";
    el.attachShadow({ mode: "open" }).innerHTML = el.dataset.html!;
  }
}
