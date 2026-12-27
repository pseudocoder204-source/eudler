// Every function the board runs inside a page, by name. In Electron they're sent as text; Chrome
// takes no code as text from an extension, so tools/build-extension.js copies these into the
// extension (extension/page-scripts.js) and pages there run them by name. Each must stand alone
// (no outside variables): it's run as its own source text.
const { pageScript, settleScript, scrollScript } = require('./perception');
const { itemsScript } = require('./items');
const { healthScript } = require('./probe');
const { locateScript, focusScript, valueScript, isFocusedScript, clickScript } = require('./controller');

module.exports = { pageScript, settleScript, scrollScript, itemsScript, locateScript, focusScript, valueScript, isFocusedScript, clickScript, healthScript };
