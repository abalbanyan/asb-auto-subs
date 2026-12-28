const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const ts = require('typescript');

const subtitleName = 'Example Episode 03.srt';
const subtitleUrl = 'https://jimaku.cc/test-subtitle.srt';
const subtitleText = '1\n00:00:01,000 --> 00:00:02,000\nOriginal test subtitle.\n';
const episodeUrl = 'https://www.crunchyroll.com/watch/example';
const lookup = { storageId: 99, anilistId: 99 };
const sourcePath = path.join(__dirname, '..', 'src', 'background.ts');
const compiled = ts.transpileModule(
  fs.readFileSync(sourcePath, 'utf8') + '\nglobalThis.backgroundUnderTest = { downloadSubs };',
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function createBackground({
  initialStorage = {},
  apiResult = true,
  apiError,
  legacyResult = true,
  pendingApproval = false,
  openApprovalResult = { opened: true },
  initialSync = {},
} = {}) {
  const stored = { ...initialStorage };
  const syncStored = { apiKey: 'test-key', ...initialSync };
  let approvalPending = pendingApproval;
  const tabs = new Map([[7, { id: 7, url: episodeUrl, title: 'Example' }]]);
  const apiCalls = [];
  const approvalOpenCalls = [];
  const downloads = [];
  const messages = [];
  const fetches = [];
  const warnings = [];
  const downloadCallbacks = [];
  const pendingCallbacks = [];
  const scripts = [];
  const removedFiles = [];
  const openedPopups = [];
  const event = () => ({ listeners: [], addListener(listener) { this.listeners.push(listener); } });
  function readStorage(values, keys) {
    if (keys === undefined || keys === null) return { ...values };
    return Object.fromEntries(
      (Array.isArray(keys) ? keys : [keys])
        .filter((key) => Object.hasOwn(values, key))
        .map((key) => [key, values[key]]),
    );
  }
  const chrome = {
    runtime: {
      id: 'test-extension',
      getManifest: () => ({ name: 'Auto-load asbplayer Subtitles', version: '0.0.23' }),
      getURL: (relative) => `chrome-extension://test-extension/${relative}`,
      onInstalled: event(), onMessage: event(), lastError: undefined,
    },
    webNavigation: { onCommitted: event(), onCompleted: event(), onHistoryStateUpdated: event() },
    storage: {
      local: {
        get(keys, callback) {
          const result = readStorage(stored, keys);
          if (callback) {
            pendingCallbacks.push(Promise.resolve().then(() => callback(result)));
            return;
          }
          return Promise.resolve(result);
        },
        async set(values) { Object.assign(stored, values); },
        async remove(keys) {
          for (const key of Array.isArray(keys) ? keys : [keys]) delete stored[key];
        },
      },
      sync: {
        async get(keys) { return readStorage(syncStored, keys); },
      },
    },
    tabs: {
      get(tabId, callback) {
        const tab = tabs.get(tabId);
        if (!tab) return Promise.reject(new Error('No tab with that ID'));
        if (callback) {
          pendingCallbacks.push(Promise.resolve().then(() => callback({ ...tab })));
          return;
        }
        return Promise.resolve({ ...tab });
      },
      async query() { return [{ ...tabs.get(7) }]; },
      async sendMessage(tabId, message) {
        messages.push({ tabId, ...message });
        if (message.action === 'loadSubsIntoAsb') return legacyResult;
        if (message.action === 'getAnimeMetaData') return { title: 'Example', episode: 3, anilistId: 99 };
      },
    },
    action: { async openPopup() { openedPopups.push(true); } },
    scripting: {
      async insertCSS(properties) { scripts.push({ action: 'insertCSS', ...properties }); },
      async executeScript(properties) { scripts.push({ action: 'executeScript', ...properties }); return []; },
    },
    downloads: {
      download(options, callback) {
        downloads.push({ ...options });
        downloadCallbacks.push(Promise.resolve(callback(51)));
      },
      async removeFile(id) { removedFiles.push(id); },
    },
  };
  const context = vm.createContext({
    exports: {},
    chrome,
    console: { ...console, warn: (...args) => warnings.push(args), error: (...args) => warnings.push(args), table() {} },
    Error,
    URL,
    btoa,
    require(name) {
      if (name === './animeSites') return { animeSites: new Map([
        ['crunchyroll.com', { isOnEpSite: (url) => url.includes('/watch/') }],
      ]) };
      if (name === './asbplayer') return {
        getAsbplayerIconUrl() {
          return 'chrome-extension://hkledmpjpaehamkiehglnbelcpdflcab/icon/image.png';
        },
        async openAsbplayerApproval(tabId) {
          approvalOpenCalls.push(tabId);
          return openApprovalResult;
        },
        async loadSubtitlesIntoAsbplayer(tabId, name, base64, onApprovalPending, expectedUrl) {
          apiCalls.push({ tabId, name, base64, downloadsStarted: downloads.length });
          if (approvalPending) await onApprovalPending();
          if (apiError) throw new Error(apiError);
          return apiResult;
        },
      };
      throw new Error(`Unexpected dependency: ${name}`);
    },
    async fetch(url) {
      fetches.push(url);
      if (url === 'https://jimaku.cc/api/entries/search?anilist_id=99') {
        return Response.json([{ id: 123, anilist_id: 99 }]);
      }
      if (url === 'https://jimaku.cc/api/entries/123/files?episode=3') {
        return Response.json([{ name: subtitleName, url: subtitleUrl }]);
      }
      if (url === subtitleUrl) return new Response(subtitleText);
      throw new Error(`Unexpected fetch: ${url}`);
    },
  });
  vm.runInContext(compiled, context, { filename: sourcePath });
  return {
    stored, apiCalls, approvalOpenCalls, downloads, messages, fetches, warnings,
    scripts, removedFiles, openedPopups,
    setApprovalPending(value) { approvalPending = value; },
    setTab(tabId, properties) {
      tabs.set(tabId, { id: tabId, url: episodeUrl, title: 'Example', ...tabs.get(tabId), ...properties });
    },
    async navigate(name, details = {}) {
      const navigation = { tabId: 7, url: episodeUrl, frameId: 0, documentId: 'document-1', ...details };
      await Promise.all(chrome.webNavigation[name].listeners.map((listener) => listener(navigation)));
      await Promise.all(pendingCallbacks);
      await Promise.all(downloadCallbacks);
    },
    dispatch(message, sender = { id: chrome.runtime.id, tab: { id: 7 } }) {
      return new Promise((resolve) => {
        let waiting = false;
        for (const listener of chrome.runtime.onMessage.listeners) {
          waiting = listener(message, sender, resolve) === true || waiting;
        }
        if (!waiting) resolve(undefined);
      });
    },
    async run() {
      const result = await context.backgroundUnderTest.downloadSubs(7, 'Example', lookup, 3);
      await Promise.all(downloadCallbacks);
      return result;
    },
  };
}

test('a previously downloaded subtitle is sent to asbplayer again without a duplicate download', async () => {
  const background = createBackground({ initialStorage: {
    '99_3': 73,
    '99_3_selectedSubtitle': subtitleName,
  } });

  const result = await background.run();

  assert.equal(result.loadedIntoAsb, true);
  assert.equal(result.alreadyDownloaded, false);
  assert.equal(result.name, subtitleName);
  assert.equal(background.downloads.length, 0);
  assert.equal(background.apiCalls.length, 1);
  assert.equal(background.apiCalls[0].tabId, 7);
  assert.equal(background.apiCalls[0].name, subtitleName);
  assert.equal(background.apiCalls[0].base64, Buffer.from(subtitleText).toString('base64'));
  assert.equal(background.stored['99_3'], 73);
  assert.equal(background.messages.some((message) => message.action === 'loadSubsIntoAsb'), false);
});

test('denied API access preserves the download and never falls back to a synthetic drop', async () => {
  const denial = 'asbplayer denied access.';
  const background = createBackground({ apiError: denial });

  const result = await background.run();

  assert.equal(result.loadedIntoAsb, false);
  assert.equal(result.asbError, denial);
  assert.equal(background.downloads.length, 1);
  assert.equal(background.downloads[0].filename, `subs/${subtitleName}`);
  assert.equal(background.stored['99_3'], 51);
  assert.equal(background.messages.some((message) => message.action === 'loadSubsIntoAsb'), false);
});

test('the legacy drop path is used only when the external API is unavailable', async () => {
  const background = createBackground({ apiResult: null });

  const result = await background.run();

  assert.equal(result.loadedIntoAsb, true);
  assert.equal(result.asbError, undefined);
  const drops = background.messages.filter((message) => message.action === 'loadSubsIntoAsb');
  assert.equal(drops.length, 1);
  assert.equal(drops[0].tabId, 7);
  assert.equal(drops[0].name, subtitleName);
  assert.equal(drops[0].base64, Buffer.from(subtitleText).toString('base64'));
});

test('the subtitle download starts while approval is pending and the page receives approval guidance', async () => {
  const background = createBackground({ pendingApproval: true });

  await background.run();

  assert.equal(background.apiCalls[0].downloadsStarted, 1);
  const statuses = background.messages.filter((message) => message.action === 'notifyAsbplayerApprovalRequired');
  assert.equal(statuses.length, 1);
  assert.match(statuses[0].message, /asbplayer.*Approve.*Confirm/);
  assert.equal(statuses[0].canOpenApproval, true);
  assert.equal(background.messages.some((message) => message.action === 'dismissAsbplayerApproval'), true);
});

test('the toast button requests approval for the content script sender tab', async () => {
  const background = createBackground();
  const result = await background.dispatch({ action: 'openAsbplayerApproval' });
  assert.equal(result.opened, true);
  assert.deepEqual(background.approvalOpenCalls, [7]);
});

test('approval-page failure is returned to the toast without opening another tab', async () => {
  const background = createBackground({ openApprovalResult: { opened: false, error: 'Approval request has ended.' } });
  const result = await background.dispatch({ action: 'openAsbplayerApproval' });
  assert.equal(result.opened, false);
  assert.equal(result.error, 'Approval request has ended.');
  assert.deepEqual(background.approvalOpenCalls, [7]);
});

test('an approval button request without an episode tab is rejected', async () => {
  const background = createBackground();
  const result = await background.dispatch({ action: 'openAsbplayerApproval' }, { id: 'test-extension' });
  assert.equal(result.opened, false);
  assert.deepEqual(background.approvalOpenCalls, []);
});

test('a completed episode navigation requests approval even with an API key already saved', async () => {
  const background = createBackground({ pendingApproval: true });
  await background.navigate('onCommitted');
  await background.navigate('onCompleted');

  assert.equal(background.apiCalls.length, 1);
  assert.equal(background.downloads.length, 1);
  assert.equal(background.scripts.filter((script) => script.action === 'executeScript').length, 1);
  assert.equal(background.messages.filter((message) => message.action === 'notifyAsbplayerApprovalRequired').length, 1);
});

test('refreshing the same episode after approval removal requests approval again without redownloading', async () => {
  const background = createBackground();
  await background.navigate('onCommitted');
  await background.navigate('onCompleted');
  background.setApprovalPending(true);
  await background.navigate('onCommitted', { documentId: 'document-2' });
  await background.navigate('onCompleted', { documentId: 'document-2' });

  assert.equal(background.apiCalls.length, 2);
  assert.equal(background.downloads.length, 1);
  assert.deepEqual(background.removedFiles, []);
  assert.equal(background.messages.filter((message) => message.action === 'notifyAsbplayerApprovalRequired').length, 1);
});

test('history and completion events for the same document do not start duplicate loads', async () => {
  const background = createBackground();
  await background.navigate('onCommitted');
  await Promise.all([
    background.navigate('onHistoryStateUpdated'),
    background.navigate('onCompleted'),
  ]);

  assert.equal(background.apiCalls.length, 1);
  assert.equal(background.downloads.length, 1);
});

test('same-URL refreshes without document IDs still start a fresh load after commit', async () => {
  const background = createBackground();
  for (let reload = 0; reload < 2; reload++) {
    await background.navigate('onCommitted', { documentId: undefined });
    await background.navigate('onCompleted', { documentId: undefined });
  }
  assert.equal(background.apiCalls.length, 2);
  assert.equal(background.downloads.length, 1);
});

test('separate tabs showing the same episode each perform their own subtitle load', async () => {
  const background = createBackground();
  background.setTab(8, {});
  await background.navigate('onCompleted');
  await background.navigate('onCompleted', { tabId: 8, documentId: 'other-tab-document' });

  assert.deepEqual(background.apiCalls.map((call) => call.tabId), [7, 8]);
  assert.equal(background.downloads.length, 1);
});

test('subframes, stale routes, and obsolete documents do not start subtitle loads', async () => {
  const background = createBackground();
  await background.navigate('onCommitted', { documentId: 'current-document' });
  await background.navigate('onCompleted', { frameId: 1, documentId: 'current-document' });
  await background.navigate('onHistoryStateUpdated', { url: 'https://www.crunchyroll.com/watch/previous', documentId: 'current-document' });
  await background.navigate('onCompleted', { documentId: 'obsolete-document' });

  assert.equal(background.apiCalls.length, 0);
  assert.equal(background.fetches.length, 0);
  assert.equal(background.scripts.length, 0);
});

test('completed episode loads respect the disabled setting', async () => {
  const background = createBackground({ initialSync: { disabled: true } });
  await background.navigate('onCompleted');

  assert.equal(background.apiCalls.length, 0);
  assert.equal(background.fetches.length, 0);
  assert.equal(background.scripts.length, 0);
});

test('completed episode loads with no API key preserve the setup prompt', async () => {
  const background = createBackground({ initialSync: { apiKey: '' } });
  await background.navigate('onCompleted');

  assert.equal(background.apiCalls.length, 0);
  assert.equal(background.fetches.length, 0);
  assert.equal(background.openedPopups.length, 1);
});

test('completed episode loads respect disabled series', async () => {
  const background = createBackground({ initialSync: { disabledSeries: { Example: true } } });
  await background.navigate('onCompleted');

  assert.equal(background.apiCalls.length, 0);
  assert.equal(background.fetches.length, 0);
  assert.equal(background.messages.filter((message) => message.action === 'getAnimeMetaData').length, 1);
});
