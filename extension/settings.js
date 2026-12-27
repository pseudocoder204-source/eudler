// First run and settings, one page. The key is kept in chrome.storage.local, which background.js
// limits to the extension's own pages, and is sent only to Anthropic.
const $ = (id) => document.getElementById(id);
const DEFAULTS = { talkKey: 'AltRight', readAhead: true, voice: true, keepMic: false, dailyCap: 1, backgroundCap: 0.15, neverRead: [] };
let settings = {};
async function save(change) {
  settings = { ...settings, ...change };
  await chrome.storage.local.set({ settings });
}
async function brain(op, args) {
  const r = await chrome.runtime.sendMessage({ board: 'settings', op, args });
  if (!r?.ok) throw new Error(r?.error ?? 'Eudler is still starting');
  return r.r;
}
const isSetUp = () => settings.agreed && settings.apiKey;

async function refresh() {
  $('saveKey').disabled = !settings.agreed;
  for (const id of ['getMeaning', 'getEars']) $(id).disabled = !isSetUp();
  if (!settings.agreed) $('keyStatus').textContent = 'Agree to the first step to go on.';
  else if (settings.apiKey) $('keyStatus').textContent = `Saved: ends in ${settings.apiKey.slice(-4)}.`;
  else $('keyStatus').textContent = '';
  const mic = await navigator.permissions.query({ name: 'microphone' });
  $('micStatus').textContent = mic.state === 'granted' ? 'Microphone allowed.' : '';
  if (!isSetUp()) return;
  try {
    const have = await brain('models.ready');
    for (const [set, id] of [['meaning', 'Meaning'], ['ears', 'Ears']]) {
      if (!have[set]) continue;
      $(`get${id}`).disabled = true;
      $(`${set}Status`).textContent = 'Ready.';
    }
    const s = await brain('spend');
    $('spent').textContent = `Today so far: $${s.total.toFixed(2)}, about ${s.calls} calls to Claude.`;
  } catch {}
}

$('agreed').addEventListener('change', async (e) => {
  await save({ agreed: e.target.checked });
  refresh();
});
$('saveKey').addEventListener('click', async () => {
  const apiKey = $('key').value.trim();
  if (!apiKey) return;
  $('keyStatus').textContent = 'Checking…';
  // Listing models costs nothing and says whether the key works
  const res = await fetch('https://api.anthropic.com/v1/models', { headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' } }).catch(() => null);
  if (!res) return ($('keyStatus').textContent = "Couldn't reach Anthropic. Check your connection and try again.");
  if (res.status === 401 || res.status === 403) return ($('keyStatus').textContent = "Anthropic didn't accept that key. Copy it again from the Console.");
  if (!res.ok) return ($('keyStatus').textContent = `Anthropic answered with an error (${res.status}). Try again in a moment.`);
  await save({ apiKey });
  $('key').value = '';
  refresh();
});
for (const [id, set] of [['getMeaning', 'meaning'], ['getEars', 'ears']]) {
  $(id).addEventListener('click', async () => {
    $(id).disabled = true;
    $(`${set}Status`).textContent = 'Starting…';
    try {
      await brain('models.get', { set });
      $(`${set}Status`).textContent = 'Ready.';
    } catch (e) {
      $(id).disabled = false;
      $(`${set}Status`).textContent = `That didn't work: ${e.message}`;
    }
  });
}
chrome.runtime.onMessage.addListener((m) => {
  if (m.to !== 'settings') return;
  if (m.event === 'download' && m.done < m.total) $(`${m.set}Status`).textContent = `Downloading: ${Math.round(m.done / 1e6)} of ${Math.round(m.total / 1e6)} MB. Keep Chrome open.`;
  if (m.event === 'failed') $('keyStatus').textContent = `Eudler couldn't start: ${m.error}`;
});
$('mic').addEventListener('click', async () => {
  try {
    (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());
  } catch {
    return ($('micStatus').textContent = 'Chrome said no. Click the icon at the left of the address bar to allow it, then try again.');
  }
  refresh();
});
for (const id of ['readAhead', 'voice', 'keepMic']) $(id).addEventListener('change', (e) => save({ [id]: e.target.checked }));
for (const id of ['dailyCap', 'backgroundCap']) $(id).addEventListener('change', (e) => {
  const n = Number(e.target.value);
  if (Number.isFinite(n) && n >= 0) save({ [id]: n });
});
$('talkKey').addEventListener('change', (e) => save({ talkKey: e.target.value }));
$('neverRead').addEventListener('change', (e) => save({ neverRead: e.target.value.split(/\s+/).map((x) => x.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/[/:].*$/, '').toLowerCase()).filter(Boolean) }));
let sure = false;
$('forget').addEventListener('click', async () => {
  if (!sure) {
    sure = true;
    $('forget').textContent = 'Yes, delete everything';
    return;
  }
  try {
    if (isSetUp()) await brain('forget');
    await chrome.storage.local.clear();
    $('forgetStatus').textContent = 'Deleted. Eudler restarts now.';
    setTimeout(() => chrome.runtime.reload(), 1200);
  } catch (e) {
    $('forgetStatus').textContent = `That didn't work: ${e.message}`;
  }
});

(async () => {
  settings = { ...DEFAULTS, ...(await chrome.storage.local.get('settings')).settings };
  $('agreed').checked = !!settings.agreed;
  for (const id of ['readAhead', 'voice', 'keepMic']) $(id).checked = settings[id];
  for (const id of ['dailyCap', 'backgroundCap', 'talkKey']) $(id).value = settings[id];
  $('neverRead').value = settings.neverRead.join('\n');
  refresh();
})();
