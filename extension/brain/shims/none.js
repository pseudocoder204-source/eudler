// Node and Electron modules that code for the helper imports but the extension never uses (starting
// programs, files). The few names read while loading get harmless answers; anything else fails loudly.
const no = (what) => () => {
  throw new Error(`${what} isn't available in the extension`);
};
module.exports = {
  tmpdir: () => '',
  homedir: () => '',
  join: (...parts) => parts.join('/'),
  spawn: no('starting programs'),
  mkdirSync: no('files'),
  BrowserWindow: class {
    constructor() {
      no('windows')();
    }
  },
};
