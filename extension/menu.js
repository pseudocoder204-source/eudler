// What Eudler's button opens: type a request on the page you're on, the settings, or a reset.
const $ = (id) => document.getElementById(id);
$('type').addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    await chrome.tabs.sendMessage(tab.id, { board: 'ui', show: 'input' }, { frameId: 0 });
    window.close();
  } catch {
    // Chrome keeps extensions out of its own pages; a page opened before Eudler was added has no box yet
    $('note').textContent = /^https?:/.test(tab?.url ?? '') ? 'Reload this page, then try again.' : "Chrome doesn't allow this here. Go to a website first.";
  }
});
const settings = async (hash) => {
  const url = chrome.runtime.getURL('settings.html');
  const [open] = await chrome.tabs.query({ url: `${url}*` });
  if (open) {
    await chrome.tabs.update(open.id, { url: url + hash, active: true });
    await chrome.windows.update(open.windowId, { focused: true });
  } else await chrome.tabs.create({ url: url + hash });
  window.close();
};
$('settings').addEventListener('click', () => settings(''));
$('reset').addEventListener('click', () => settings('#reset'));
