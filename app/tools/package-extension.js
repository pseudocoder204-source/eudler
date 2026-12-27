// Makes the zip for the Chrome Web Store: a public build of the brain, and the extension without
// what only development needs (the key that fixes the ID, the brain's source, test tools).
//   node tools/package-extension.js [--out=folder]   -> launch/build/store/eudler-<version>.zip and the same unpacked
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..', '..');
const ext = path.join(root, 'extension');
const LEAVE_OUT = new Set(['brain', 'dist', 'id.txt']);

const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
delete manifest.key;
// The maker's own build (tools/my-build.js): Claude Code instead of the API, which it can't reach
const mine = process.argv.includes('--claude-code');
if (mine) {
  manifest.name = 'Eudler (Claude Code)';
  manifest.permissions.push('nativeMessaging');
  manifest.content_security_policy.extension_pages = manifest.content_security_policy.extension_pages.replace(' https://api.anthropic.com', '');
}
const out = path.resolve(process.argv.find((a) => a.startsWith('--out='))?.slice(6) ?? path.join(root, 'launch', 'build', 'store', 'eudler'));
fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(ext, out, { recursive: true, filter: (f) => !LEAVE_OUT.has(path.relative(ext, f)) });
// Built on its own, so a development build in extension/dist is left alone
execFileSync(process.execPath, [path.join(__dirname, 'build-brain.js'), `--out=${path.join(out, 'dist')}`, ...(mine ? ['--claude-code'] : [])], { stdio: 'inherit' });
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));

// The licences of the packages built in: they ask to travel with the code
const nm = path.join(__dirname, '..', 'node_modules');
const licences = ['@anthropic-ai/sdk', '@opentelemetry/api', '@sqlite.org/sqlite-wasm', '@stablelib/base64', 'chrono-node', 'fast-sha256', 'onnxruntime-web', 'parakeet.js', 'standardwebhooks'].map((p) => {
  const file = fs.existsSync(path.join(nm, p)) && fs.readdirSync(path.join(nm, p)).find((f) => /^(licen[sc]e|copying|unlicense)/i.test(f));
  const { version, license } = JSON.parse(fs.readFileSync(path.join(nm, p, 'package.json'), 'utf8'));
  return `${p} ${version} (${license})\n\n${fs.readFileSync(file ? path.join(nm, p, file) : path.join(__dirname, 'licences', `${p}.txt`), 'utf8').trim()}`; // two packages ship without theirs
});
const models = `Models the extension downloads from Hugging Face:

Parakeet TDT 0.6B v3 by NVIDIA (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3), converted to ONNX and int8 by istupakov
(https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx). CC BY 4.0: https://creativecommons.org/licenses/by/4.0/

nomic-embed-text v1.5 by Nomic AI (https://huggingface.co/nomic-ai/nomic-embed-text-v1.5).
Apache License 2.0: https://www.apache.org/licenses/LICENSE-2.0`;
fs.writeFileSync(path.join(out, 'licenses.txt'), `${[models, ...licences].join(`\n\n${'='.repeat(80)}\n\n`)}\n`);

// Everything the manifest names is there, and no code comes from anywhere else (a store rule)
const named = [manifest.background.service_worker, manifest.options_page, manifest.action.default_popup, ...Object.values(manifest.icons ?? {}), ...manifest.content_scripts.flatMap((c) => c.js), ...manifest.web_accessible_resources.flatMap((w) => w.resources)];
// No API key ever ships: yours is in .env, users give their own
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
for (const f of walk(out)) if (/sk-ant-[\w-]{20,}/.test(fs.readFileSync(f, 'latin1'))) throw new Error(`an API key is in ${path.relative(out, f)}: nothing was packed`);
const missing = named.filter((f) => !fs.existsSync(path.join(out, f)));
if (missing.length) throw new Error(`the manifest names files that aren't there: ${missing.join(', ')}`);
if (!manifest.icons?.[128]) throw new Error('no 128px icon');

if (mine) process.exit(); // never a zip: it isn't for the store
const zip = `${out}-${manifest.version}.zip`;
fs.rmSync(zip, { force: true });
execFileSync('zip', ['-qr9', zip, '.'], { cwd: out });
console.log(`${path.relative(process.cwd(), zip)}: ${(fs.statSync(zip).size / 1e6).toFixed(1)}MB, version ${manifest.version}`);
