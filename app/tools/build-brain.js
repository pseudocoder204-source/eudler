// Builds the extension's brain (extension/brain/ + the shared code in app/) into extension/dist/.
//   node tools/build-brain.js [--dev] [--claude-code] [--sizes] [--out=folder]
// --claude-code: asks Claude Code on this computer instead of the API (tools/my-build.js).
// --dev: logs to the console and allows a test server in place of the Claude API.
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const app = path.join(__dirname, '..');
const ext = path.join(app, '..', 'extension');
const src = path.join(ext, 'brain');
const out = process.argv.find((a) => a.startsWith('--out='))?.slice(6) ?? path.join(ext, 'dist');
const nm = path.join(app, 'node_modules');
const dev = process.argv.includes('--dev');
const shim = (f) => path.join(src, 'shims', f);
const none = Object.fromEntries(['fs', 'os', 'path', 'child_process', 'electron'].map((m) => [m, shim('none.js')]));

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'ort'), { recursive: true });
const common = { bundle: true, format: 'esm', platform: 'browser', target: 'chrome120', nodePaths: [nm], define: { __DEV__: String(dev), __CLAUDE_CODE__: String(process.argv.includes('--claude-code')) }, legalComments: 'linked', logLevel: 'warning' };
Promise.all([
  esbuild.build({ ...common, metafile: true, entryPoints: [path.join(src, 'main.js')], outfile: path.join(out, 'brain.js'), alias: { ...none, crypto: shim('crypto.js'), events: shim('events.js'), 'node:sqlite': shim('sqlite.js') } }),
  esbuild.build({ ...common, entryPoints: [path.join(src, 'models.js')], outfile: path.join(out, 'models.js'), alias: { 'onnxruntime-web': path.join(nm, 'onnxruntime-web/dist/ort.wasm.min.mjs') } }),
]).then(([main]) => {
  if (process.argv.includes('--sizes')) {
    const by = {};
    for (const [f, i] of Object.entries(Object.values(main.metafile.outputs).find((o) => o.entryPoint).inputs)) {
      const k = f.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1] ?? 'ours';
      by[k] = (by[k] ?? 0) + i.bytesInOutput;
    }
    console.log(Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => `${(n / 1e3).toFixed(0)}KB ${k}`).join('\n'));
  }
  fs.copyFileSync(path.join(nm, '@sqlite.org/sqlite-wasm/dist/sqlite3.wasm'), path.join(out, 'sqlite3.wasm'));
  for (const f of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) fs.copyFileSync(path.join(nm, 'onnxruntime-web/dist', f), path.join(out, 'ort', f));
  for (const f of fs.readdirSync(out, { recursive: true })) if (fs.statSync(path.join(out, f)).isFile()) console.log(`${(fs.statSync(path.join(out, f)).size / 1e6).toFixed(2)}MB dist/${f}`);
}, () => process.exit(1));
