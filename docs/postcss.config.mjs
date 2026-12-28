// Keeps the page's styles off what has the class vp-raw: notebook outputs that
// bring their own (scripts/fetch-examples.mjs, styledHTML).
import { postcssIsolateStyles } from "vitepress";

export default { plugins: [postcssIsolateStyles({ includeFiles: [/base\.css/, /vp-doc\.css/] })] };
