// Copies the page scripts (browser/page-scripts.js) into the extension as source, so the extension
// can run them by name. Run after changing any page script:  node tools/build-extension.js
const fs = require('fs');
const path = require('path');
const scripts = require('../browser/page-scripts');

const out = path.join(__dirname, '..', '..', 'extension', 'page-scripts.js');
const body = Object.entries(scripts).map(([name, fn]) => `  ${JSON.stringify(name)}: ${fn.toString()},`).join('\n');
fs.writeFileSync(out, `// Built by app/tools/build-extension.js from app/browser/page-scripts.js: don't edit here.\nself.PAGE_SCRIPTS = {\n${body}\n};\n`);
console.log(`${Object.keys(scripts).length} page scripts → ${out}`);
