// Stamp asset URLs in index.html with a version so browsers fetch fresh files after a deploy.
import { readFileSync, writeFileSync } from "node:fs";
const p = new URL("../public/index.html", import.meta.url);
const v = Date.now().toString(36);
const html = readFileSync(p, "utf8").replace(/(\/(?:style\.css|app\.js|config\.js))(\?v=[\w]+)?"/g, `$1?v=${v}"`);
writeFileSync(p, html);
console.log("stamped", v);
