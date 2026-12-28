const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { test } = require('node:test');
const ts = require('typescript');

const filename = 'episode.srt';
const base64 = 'MQowMDowMDowMSwwMDAgLS0+IDAwOjAwOjAyLDAwMApUZXN0Cg==';
const source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../src/asbplayer.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText;

function event() {
  const listeners = new Set();
  return {
    listeners,
    addListener: (listener) => listeners.add(listener),
    removeListener: (listener) => listeners.delete(listener),
    emit: (...args) => [...listeners].forEach((listener) => listener(...args)),
  };
}

// Advance timers without sleeping. Port responses run in microtasks first, so
// RPC deadlines only expire when the simulated peer actually stops replying.
function clock() {
  let now = 1_000_000;
  let nextId = 0;
  let pumping = false;
  const timers = new Map();
  const pump = () => {
    pumping = false;
    const next = [...timers.entries()].sort((a, b) => a[1].due - b[1].due)[0];
    if (!next) return;
    const [id, timer] = next;
    timers.delete(id);
    now = timer.due;
    timer.callback();
    schedulePump();
  };
  const schedulePump = () => {
    if (timers.size && !pumping) {
      pumping = true;
      setImmediate(pump);
    }
  };
  class ClockDate extends Date {
    static now() { return now; }
  }
  return {
    Date: ClockDate,
    timers,
    setTimeout(callback, delay = 0) {
      const id = ++nextId;
      timers.set(id, { due: now + delay, callback });
      schedulePump();
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  };
}

function client(options = {}) {
  const time = clock();
  const messages = [];
  const connections = [];
  const createdTabs = [];
  const updatedTabs = [];
  const removedTabs = [];
  const updatedWindows = [];
  const tab = { id: 42, windowId: 7, title: 'Episode 1 - Example', url: 'https://www.crunchyroll.com/watch/example', active: true };
  const tabs = new Map([[tab.id, tab]]);
  let nextTabId = 100;
  let activeTabId = tab.id;
  let loaded = false;
  let approvals = 0;
  let approvalNotifications = 0;
  let disconnected = false;
  const onMessage = event();
  const onDisconnect = event();
  const port = {
    onMessage,
    onDisconnect,
    disconnect() { disconnected = true; },
    postMessage(request) {
      messages.push(JSON.parse(JSON.stringify(request)));
      queueMicrotask(() => {
        options.beforeReply?.(request, controls);
        if (options.disconnectAt === request.method) {
          chrome.runtime.lastError = { message: 'Receiving end does not exist' };
          onDisconnect.emit(port);
          chrome.runtime.lastError = undefined;
          return;
        }
        if (options.silentAt === request.method) return;
        const error = options.rpcErrors?.[request.method];
        if (error) {
          onMessage.emit({ jsonrpc: '2.0', id: request.id, error });
          return;
        }
        let result;
        switch (request.method) {
          case 'initialize':
            result = { state: options.initialState || 'approved' };
            break;
          case 'approval-state':
            result = { state: options.approvalStates?.[approvals++] || options.initialState || 'approved' };
            break;
          case 'get-bound-media':
            result = {
              media: options.noMedia ? [] : [{
                id: 'episode-video', type: 'streaming', active: true,
                title: tab.title,
                loadedSubtitles: loaded && !options.neverConfirm ? [{ trackNumber: 0, fileName: filename }] : [],
              }, ...(options.extraMedia || [])],
            };
            break;
          case 'load-subtitles':
            loaded = true;
            result = {};
            break;
          default:
            throw new Error(`Unexpected method ${request.method}`);
        }
        onMessage.emit({ jsonrpc: '2.0', id: request.id, result });
      });
    },
  };
  const chrome = {
    runtime: {
      getManifest: () => ({ name: 'Auto-load asbplayer Subtitles', version: '0.0.22' }),
      getURL: (relative) => `${options.firefox ? 'moz-extension' : 'chrome-extension'}://test-extension/${relative}`,
      connect(id, info) {
        connections.push({ id, ...info });
        if (options.connectThrows) throw new Error('No receiving end');
        return port;
      },
      lastError: undefined,
    },
    tabs: {
      async get(id) {
        const found = tabs.get(id);
        if (!found) throw new Error('No tab with that ID');
        return { ...found, active: id === activeTabId };
      },
      query: async (query) => [
        { ...(tabs.get(activeTabId) || tab), id: activeTabId, active: true },
        ...(query.lastFocusedWindow ? [] : options.otherActiveTabs || []),
      ],
      async create(properties) {
        if (options.tabCreationError) throw new Error(options.tabCreationError);
        const created = { id: nextTabId++, windowId: tab.windowId, title: 'asbplayer', ...properties };
        createdTabs.push(JSON.parse(JSON.stringify(properties)));
        tabs.set(created.id, created);
        if (created.active) activeTabId = created.id;
        return { ...created };
      },
      async update(id, properties) {
        const found = tabs.get(id);
        if (!found) throw new Error('No tab with that ID');
        updatedTabs.push({ id, ...properties });
        Object.assign(found, properties);
        if (properties.active) activeTabId = id;
        return { ...found };
      },
      async remove(id) {
        removedTabs.push(id);
        tabs.delete(id);
        if (activeTabId === id) activeTabId = tab.id;
      },
    },
    windows: {
      async update(id, properties) { updatedWindows.push({ id, ...properties }); },
    },
  };
  const controls = {
    tab,
    setActiveTab(id) { activeTabId = id; },
    get activeTabId() { return activeTabId; },
    openApproval: () => exports.openAsbplayerApproval(tab.id),
  };
  const exports = {};
  vm.runInNewContext(source, {
    exports, chrome, crypto: webcrypto, console,
    navigator: { userAgent: options.android ? 'Firefox Android' : 'Firefox Windows' },
    Date: time.Date,
    setTimeout: time.setTimeout,
    clearTimeout: time.clearTimeout,
  }, { filename: 'asbplayer.js' });
  return {
    messages, connections, controls, createdTabs, updatedTabs, removedTabs, updatedWindows,
    openApproval: (tabId = tab.id) => exports.openAsbplayerApproval(tabId),
    get approvalNotifications() { return approvalNotifications; },
    load: (expectedUrl) => exports.loadSubtitlesIntoAsbplayer(tab.id, filename, base64, async () => {
      approvalNotifications++;
      await options.onApprovalRequired?.(controls);
    }, expectedUrl),
    assertClosed() {
      assert.equal(onMessage.listeners.size, 0, 'message listener is removed');
      assert.equal(onDisconnect.listeners.size, 0, 'disconnect listener is removed');
      assert.equal(time.timers.size, 0, 'request timers are cleared');
      if (!options.connectThrows) assert.equal(disconnected, true, 'port is disconnected');
    },
  };
}

test('approved connections send the exact subtitle to explicit media and confirm it loaded', async () => {
  const api = client();
  assert.equal(await api.load(), true);
  assert.deepEqual(api.connections, [{ id: 'hkledmpjpaehamkiehglnbelcpdflcab', name: 'asbplayer-external-v1' }]);
  assert.deepEqual(api.messages[0].params, { name: 'Auto-load asbplayer Subtitles', version: '0.0.22' });
  const load = api.messages.find((message) => message.method === 'load-subtitles');
  assert.deepEqual(load.params, { files: [{ name: filename, base64 }], mediaId: 'episode-video' });
  assert.ok(api.messages.filter((message) => message.method === 'get-bound-media').length >= 2);
  api.assertClosed();
});

for (const [platform, android, id] of [
  ['desktop', false, '{e4b27483-2e73-4762-b2ec-8d988a143a40}'],
  ['Android', true, '{49de9206-c73e-4829-be4d-bda770d7f4b5}'],
]) {
  test(`Firefox ${platform} connects to its official asbplayer extension ID`, async () => {
    const api = client({ firefox: true, android });
    assert.equal(await api.load(), true);
    assert.equal(api.connections[0].id, id);
    api.assertClosed();
  });
}

test('same-title active tabs in separate windows cannot receive an ambiguous load', async () => {
  const api = client({ otherActiveTabs: [{ id: 99, title: 'Episode 1 - Example', active: true }] });
  await assert.rejects(api.load(), /multiple|same.*title|active/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('a stale expected episode URL is rejected before connecting to asbplayer', async () => {
  const api = client();
  await assert.rejects(api.load('https://www.crunchyroll.com/watch/previous'), /changed|episode/i);
  assert.equal(api.connections.length, 0);
  assert.equal(api.messages.length, 0);
});

test('pending approval waits, notifies once, then loads after approval', async () => {
  const api = client({ initialState: 'pending', approvalStates: ['pending', 'approved'] });
  assert.equal(await api.load(), true);
  assert.equal(api.approvalNotifications, 1);
  assert.equal(api.messages.filter((message) => message.method === 'approval-state').length, 2);
  api.assertClosed();
});

test('a new load reinitializes after approval is removed instead of caching prior approval', async () => {
  const peer = {};
  const api = client(peer);
  assert.equal(await api.load(), true);
  api.assertClosed();

  peer.initialState = 'pending';
  peer.approvalStates = ['approved'];
  assert.equal(await api.load(), true);
  assert.equal(api.connections.length, 2);
  assert.equal(api.messages.filter((message) => message.method === 'initialize').length, 2);
  assert.equal(api.approvalNotifications, 1);
  api.assertClosed();
});

test('a fresh load respects denial even when an earlier load was approved', async () => {
  const peer = {};
  const api = client(peer);
  assert.equal(await api.load(), true);
  peer.initialState = 'denied';

  await assert.rejects(api.load(), /denied|permission|approv/i);
  assert.equal(api.connections.length, 2);
  assert.equal(api.messages.filter((message) => message.method === 'initialize').length, 2);
  assert.equal(api.messages.filter((message) => message.method === 'load-subtitles').length, 1);
  api.assertClosed();
});

test('an approval page can only be opened for a pending request', async () => {
  const api = client();
  const result = await api.openApproval();
  assert.equal(result.opened, false);
  assert.equal(api.createdTabs.length, 0);
  assert.equal(api.connections.length, 0);
});

test('the approval button opens one asbplayer tab and polling survives while it is selected', async () => {
  let firstOpen;
  let secondOpen;
  const api = client({
    initialState: 'pending', approvalStates: ['pending', 'approved'],
    async onApprovalRequired(controls) {
      firstOpen = await controls.openApproval();
      secondOpen = await controls.openApproval();
      assert.notEqual(controls.activeTabId, controls.tab.id);
    },
  });

  assert.equal(await api.load(), true);
  assert.equal(firstOpen.opened, true);
  assert.equal(secondOpen.opened, true);
  assert.equal(api.createdTabs.length, 1, 'repeat clicks reuse the existing approval tab');
  assert.equal(api.createdTabs[0].url, 'chrome-extension://hkledmpjpaehamkiehglnbelcpdflcab/popup-ui.html');
  assert.equal(api.createdTabs[0].openerTabId, 42);
  assert.equal(api.createdTabs[0].active, true);
  assert.equal(api.messages.filter((message) => message.method === 'approval-state').length, 2);
  assert.equal(api.controls.activeTabId, 42, 'approval resumes the original episode tab');
  assert.ok(api.updatedTabs.some((item) => item.id === 42 && item.active));
  assert.ok(api.updatedWindows.some((item) => item.id === 7 && item.focused));
  assert.deepEqual(api.removedTabs, [], 'the approval page is left open rather than closed');
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), true);
  assert.equal((await api.openApproval()).opened, false, 'completed requests cannot reopen an approval page');
  api.assertClosed();
});

test('approval never steals focus from an unrelated tab', async () => {
  const api = client({
    initialState: 'pending', approvalStates: ['approved'],
    async onApprovalRequired(controls) {
      assert.equal((await controls.openApproval()).opened, true);
      controls.setActiveTab(99);
    },
  });
  await assert.rejects(api.load(), /active|episode|tab/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  assert.equal(api.updatedTabs.some((item) => item.id === 42 && item.active), false);
  assert.equal(api.updatedWindows.length, 0);
  api.assertClosed();
});

test('Firefox keeps manual approval guidance instead of opening a guessed extension URL', async () => {
  let opened;
  const api = client({
    firefox: true, initialState: 'pending', approvalStates: ['approved'],
    async onApprovalRequired(controls) { opened = await controls.openApproval(); },
  });
  assert.equal(await api.load(), true);
  assert.equal(opened.opened, false);
  assert.equal(api.createdTabs.length, 0);
  api.assertClosed();
});

test('a failed approval-page opening reports the error and still permits manual approval', async () => {
  let opened;
  const api = client({
    initialState: 'pending', approvalStates: ['approved'], tabCreationError: 'Cannot open asbplayer',
    async onApprovalRequired(controls) { opened = await controls.openApproval(); },
  });
  assert.equal(await api.load(), true);
  assert.equal(opened.opened, false);
  assert.match(opened.error, /open|asbplayer|failed/i);
  assert.equal(api.createdTabs.length, 0);
  api.assertClosed();
});

test('navigation remains blocked while an approval tab is open', async () => {
  const api = client({
    initialState: 'pending', approvalStates: ['approved'],
    async onApprovalRequired(controls) {
      assert.equal((await controls.openApproval()).opened, true);
      controls.tab.url = 'https://www.crunchyroll.com/watch/new-episode';
    },
  });
  await assert.rejects(api.load(), /changed|navigat|episode|tab/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  assert.equal((await api.openApproval()).opened, false);
  api.assertClosed();
});

for (const denial of [
  { initialState: 'denied' },
  { initialState: 'pending', approvalStates: ['denied'] },
]) {
  test(`denial ${denial.initialState === 'pending' ? 'while waiting' : 'at initialization'} never loads subtitles`, async () => {
    const api = client(denial);
    await assert.rejects(api.load(), /denied|approve|permission/i);
    assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
    api.assertClosed();
  });
}

test('missing or older asbplayer permits the caller to use the legacy integration', async () => {
  for (const options of [
    { connectThrows: true },
    { disconnectAt: 'initialize' },
    { rpcErrors: { initialize: { code: -32601, message: 'Method not found' } } },
  ]) {
    const api = client(options);
    assert.equal(await api.load(), null);
    api.assertClosed();
  }
});

test('initialization errors other than missing API never permit a legacy consent bypass', async () => {
  const api = client({ rpcErrors: { initialize: { code: -32001, message: 'Access is restricted' } } });
  await assert.rejects(api.load(), /Access is restricted/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('disconnect after initialization fails instead of reporting a successful load', async () => {
  const api = client({ disconnectAt: 'load-subtitles' });
  await assert.rejects(api.load(), /disconnect|receiving|connection/i);
  api.assertClosed();
});

test('RPC load errors are reported and the connection is cleaned up', async () => {
  const api = client({ rpcErrors: { 'load-subtitles': { code: -32000, message: 'Subtitle loading failed' } } });
  await assert.rejects(api.load(), /Subtitle loading failed/i);
  api.assertClosed();
});

test('changing the active tab during approval prevents loading into another episode', async () => {
  const api = client({
    initialState: 'pending', approvalStates: ['approved'],
    onApprovalRequired: (controls) => controls.setActiveTab(99),
  });
  await assert.rejects(api.load(), /active|episode|tab/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('navigation during approval prevents loading stale subtitles', async () => {
  const api = client({
    initialState: 'pending', approvalStates: ['approved'],
    onApprovalRequired: ({ tab }) => { tab.url = 'https://www.crunchyroll.com/watch/different'; },
  });
  await assert.rejects(api.load(), /changed|navigat|episode|tab/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('missing media is retried and eventually reported without dispatching a load', async () => {
  const api = client({ noMedia: true });
  await assert.rejects(api.load(), /media|video|detect|ready/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('ambiguous active videos never receive an arbitrary subtitle load', async () => {
  const api = client({ extraMedia: [{ id: 'second-video', type: 'streaming', title: 'Episode 1 - Example', active: true, loadedSubtitles: [] }] });
  await assert.rejects(api.load(), /multiple|ambiguous|video|select/i);
  assert.equal(api.messages.some((message) => message.method === 'load-subtitles'), false);
  api.assertClosed();
});

test('an accepted API request is not success until the filename appears as loaded', async () => {
  const api = client({ neverConfirm: true });
  await assert.rejects(api.load(), /confirm|load|timed|timeout/i);
  api.assertClosed();
});

test('approval and command timeouts leave no listeners or timers behind', async () => {
  for (const options of [{ initialState: 'pending' }, { silentAt: 'initialize' }, { silentAt: 'load-subtitles' }]) {
    const api = client(options);
    await assert.rejects(api.load(), /approv|timed|timeout|respond/i);
    api.assertClosed();
  }
});
