import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import React, { act } from 'react';
import { EditorView } from '@codemirror/view';
import { JSDOM } from 'jsdom';
import { parsePythonClasses, linkPythonClasses } from '../python-class-graph.js';
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const source = { 'src/main.ts': "const emoji = '😀'; render();", 'src/lib.ts': 'export function render() {}' };

async function panel(testContext, fetch, { dock, paneSizes, platform, navigation, terminal = false, desktopPaths, existingWorkbenchPane, shortcuts } = {}) {
  let dictionary = {};
  const t = (key, vars = {}) => Object.entries(vars).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, value), dictionary[key] ?? key);
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true, url: 'https://harness.test/' });
  if (terminal) Object.defineProperty(dom.window.crypto, "randomUUID", { value: undefined });
  if (platform !== undefined) Object.defineProperty(dom.window.navigator, 'platform', { value: platform });
  if (dock !== undefined) dom.window.localStorage.setItem('dsh.git-control.debugDock', dock);
  if (paneSizes !== undefined) dom.window.localStorage.setItem('dsh.git-control.paneSizes', typeof paneSizes === 'string' ? paneSizes : JSON.stringify(paneSizes));
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  // React DOM determines input-event support at module load, after the browser environment exists.
  const { createRoot } = await import('react-dom/client');
  const { createPortal } = await import('react-dom');
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  dom.window.Range.prototype.getClientRects = () => [];
  dom.window.Range.prototype.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });
  const resizeObservers = new Set();
  dom.window.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(element) { assert.ok(element instanceof dom.window.Element, 'ResizeObserver receives a mounted DOM element'); resizeObservers.add(this); }
    disconnect() { resizeObservers.delete(this); }
  };
  let plugin, Panel;
  const terminalCounts = { loads: 0, creates: 0, mounts: 0, closes: 0 };
  const terminalKeys = new Set();
  const terminalService = terminal ? {
    view: (sessionId, key, contentId) => {
      assert.equal(sessionId, 'own'); assert.equal(key, contentId); assert.ok(!terminalKeys.has(key));
      terminalKeys.add(key); terminalCounts.creates++;
      const state = { phase: 'connected', writable: true };
      return { state: { getSnapshot: () => state, subscribe: () => () => {} },
      mount: () => { terminalCounts.mounts++; return () => { terminalCounts.mounts--; }; }, write() {}, connect() {}, refresh() {} }; },
    close: (sessionId, key, contentId) => {
      assert.equal(sessionId, 'own'); assert.equal(key, contentId); assert.ok(terminalKeys.delete(key));
      terminalCounts.closes++;
    },
  } : undefined;
  const requireClient = name => name === 'react-dom' ? { createPortal } : React;
  requireClient.async = async () => { terminalCounts.loads++; return { mountTerminal: parent => { parent.textContent = 'retained terminal output'; return { update() {}, visible() {}, dispose() {} }; } }; };
  let onScreen = 'own', closeCount = 0;
  const opened = [], originals = [], openedSessions = [];
  const tabSignal = new AbortController();
  const tabInfo = { tab: { id: 'resource-tab', visible: true, signal: tabSignal.signal, actions: {
    openTab: (kind, options) => opened.push({ kind, options }), close: () => { closeCount++; },
  } } };
  dom.window.__ModuleLoader__ = { load: spec => { plugin = spec.factory(requireClient); } };
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    MutationObserver: dom.window.MutationObserver, Node: dom.window.Node, Window: dom.window.Window,
    getComputedStyle: dom.window.getComputedStyle, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), setTimeout, clearTimeout,
    fetch, AbortController, URL, URLSearchParams, structuredClone, console,
  });
  plugin.apply({
    effect: fn => fn(), locale: { register: (namespace, dictionaries) => { dictionary = dictionaries.zh; return () => {}; }, bind: () => t },
    webTerminals: terminalService, shortcuts, remote: { session: desktopPaths },
    uiWorkspace: { openSession: id => openedSessions.push(id) }, sidebarRightTabs: { register: () => () => {} },
    sidebarRight: { mounted: { getSnapshot: () => onScreen }, openResource: (address, options) => originals.push({ address, options }) },
    slots: { inject: (name, fn) => fn(), register: (spec, component) => { if (spec.name === 'sidebar.right.pane.tab') Panel = component; return () => {}; } },
  });
  const items = [{ workspaceId: 'demo', path: '/demo', title: 'Demo' }];
  const byId = { own: { id: 'own', cwd: '/demo' } };
  const container = dom.window.document.getElementById('root');
  let renderer = createRoot(container);
  const render = () => {
    tabInfo.tab.navigation = navigation;
    const props = { sessionId: 'own', t, useWorkspaces: select => select({ items }), useSessions: select => select({ byId }) };
    renderer.render(React.createElement(React.Fragment, null,
      existingWorkbenchPane ? React.createElement(Panel, { ...props, useTabInfo: () => ({
        panel: { id: existingWorkbenchPane }, tab: { id: 'existing-workbench', visible: false, navigation: { address: 'sidebar://git', revision: 0 } },
      }) }) : null,
      React.createElement(Panel, { ...props, useTabInfo: navigation ? () => tabInfo : undefined })));
  };
  await act(async () => { render(); });
  const reopen = async () => { await act(async () => renderer.unmount()); renderer = createRoot(container); await act(async () => render()); };
  testContext.after(async () => { await act(async () => renderer.unmount()); dom.window.close(); delete globalThis.window; delete globalThis.document; });
  const button = key => { const label = t(key); return [...container.querySelectorAll('button')].find(node => node.getAttribute('aria-label') === label || node.textContent === label || [...node.querySelectorAll('span')].some(span => span.textContent === label)); };
  const click = async label => { const node = button(label); assert.ok(node, label); assert.notEqual(node.disabled, true, label); await act(async () => { node.click(); }); };
  const editor = () => EditorView.findFromDOM(container.querySelector('.cm-content'));
  const key = async (name, options = {}) => { await act(async () => { container.querySelector('.cm-content').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...options })); }); };
  const caret = async offset => { await act(async () => { editor().dispatch({ selection: { anchor: offset } }); }); };
  const menu = async (node, label) => {
    await act(async () => node.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })));
    const item = [...dom.window.document.querySelectorAll('[role=menuitem]')].find(item => item.textContent.startsWith(t(label)));
    assert.ok(item, label); await act(async () => item.click());
  };
  const resize = async () => act(async () => { for (const observer of [...resizeObservers]) observer.callback([]); });
  const navigate = async next => { navigation = next; await act(async () => render()); };
  return { container, button, click, t, editor, caret, key, menu, dom, reopen, resize, resizeObservers, navigate, opened, originals, openedSessions,
    terminalCounts, closeCount: () => closeCount, switchSession: id => { onScreen = id; } };
}

function server(override, requests = []) {
  return async (input, options = {}) => {
    const url = new URL(input, 'http://localhost');
    requests.push({ name: url.pathname, params: url.searchParams, signal: options.signal });
    const special = override?.(url, options); if (special) return special;
    let data;
    switch (url.pathname) {
      case '/api/git.status': data = { isRepo: true, capabilities: { workspaceRefresh: true }, branch: 'main', changes: [{ path: 'src/main.ts', displayPath: 'src/main.ts', letter: 'M', key: 'status.m', ins: 1, del: 1 }], shown: 1, total: 1 }; break;
      case '/api/git.log': data = { commits: [] }; break;
      case '/api/git.tree': data = { files: Object.keys(source) }; break;
      case '/api/git.source': data = { path: url.searchParams.get('path'), text: source[url.searchParams.get('path')], version: 'source-v1' }; break;
      case '/api/git.definition': data = { targets: [{ path: 'src/lib.ts', line: 0, character: 16 }], external: 0 }; break;
      case '/api/git.debug.status': data = { id: null, state: 'idle' }; break;
      case '/api/git.diff': data = { text: '@@ -1 +1 @@\n-old\n+new' }; break;
      default: throw new Error('unexpected request ' + input);
    }
    return { ok: true, json: async () => data };
  };
}

test('conversation documents open as workbench reading previews, reuse file tabs and retain the original preview for code', async context => {
  const requests = [];
  const documentSource = { 'docs/guide.md': '# Guide\n\n**Read beside the conversation.**', 'docs/next.md': '# Next guide' };
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return { ok: true, json: async () => ({ files: Object.keys(documentSource) }) };
    if (url.pathname === '/api/git.source') return { ok: true, json: async () => ({ path: url.searchParams.get('path'), text: documentSource[url.searchParams.get('path')], version: 'doc-v1' }) };
    if (url.pathname === '/api/changes.summary') return { ok: true, json: async () => ({ files: [{ path: 'src/main.ts' }, { path: '/demo/docs/guide.md' }] }) };
    if (url.pathname === '/api/changes.diff') return { ok: true, json: async () => ({ kind: 'text', after: true }) };
  }, requests), { navigation: { address: 'dsh-resource://changes-review/session/own/42/2', params: { index: 1 }, revision: 1 } });
  assert.equal(ui.opened.length, 1);
  assert.equal(ui.opened[0].kind, 'git');
  assert.equal(ui.opened[0].options.replaceTab, true);
  assert.equal(ui.opened[0].options.params.documentPreview.target.path, 'docs/guide.md');
  assert.equal(ui.closeCount(), 1);
  await ui.navigate({ address: 'sidebar://git', params: ui.opened[0].options.params, revision: 1 });
  assert.equal(ui.container.querySelector('.jb-document h1').textContent, 'Guide');
  assert.equal(ui.container.querySelector('.jb-document strong').textContent, 'Read beside the conversation.');
  await ui.navigate({ address: 'sidebar://git', params: { documentPreview: { ...ui.opened[0].options.params.documentPreview,
    target: { path: 'docs/next.md', line: 0, character: 0, documentMode: 'preview' } } }, revision: 2 });
  assert.equal(ui.container.querySelector('.jb-document h1').textContent, 'Next guide');
  const snapshot = { heading: ui.container.querySelector('.jb-document h1').textContent,
    tabs: [...ui.container.querySelectorAll('.jb-source-tabs [role=tab]')].map(node => node.getAttribute('aria-label')) };
  assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/document-routing.expected.json', import.meta.url), 'utf8')));
  await ui.navigate({ address: 'dsh-resource://changes-review/session/own/42/2', params: { index: 0 }, revision: 3 });
  assert.equal(ui.originals.length, 1);
  assert.equal(ui.originals[0].options.kind, 'changes-review');
  assert.equal(ui.originals[0].options.params.index, 0);
});

test('a conversation source link opens in the existing Workbench pane and closes its temporary preview', async context => {
  const ui = await panel(context, server(), {
    existingWorkbenchPane: 'workbench-pane',
    navigation: { address: 'dsh-resource://file/session/own/src/lib.ts', params: { line: 2 }, revision: 1 },
  });
  assert.equal(ui.opened.length, 1);
  assert.equal(ui.opened[0].options.paneId, 'workbench-pane');
  assert.equal(ui.opened[0].options.replaceTab, undefined);
  assert.equal(ui.opened[0].options.params.documentPreview.target.line, 1);
  assert.equal(ui.closeCount(), 1);
});

test('a definition jump focuses the existing file in a manually split editor', async context => {
  const requests = [];
  const ui = await panel(context, server(null, requests));
  await ui.click('src');
  await ui.click('main.ts');
  await ui.click('lib.ts');
  const group = id => ui.container.querySelector(`[data-editor-group=${id}]`);
  await ui.menu(group('primary').querySelector('[role=tab][aria-label="src/lib.ts"]'), 'files.splitRight');
  const secondary = EditorView.findFromDOM(group('secondary').querySelector('.cm-content'));
  const reads = requests.filter(request => request.name === '/api/git.source').length;
  await ui.caret(source['src/main.ts'].indexOf('render'));
  await ui.key('F12');
  assert.equal(group('primary').querySelector('[role=tab][aria-label="src/lib.ts"]'), null);
  assert.equal(EditorView.findFromDOM(group('secondary').querySelector('.cm-content')), secondary);
  assert.equal(secondary.state.selection.main.head, 16);
  assert.equal(ui.dom.window.document.activeElement, secondary.contentDOM);
  const back = group('secondary').querySelector('[aria-label="' + ui.t('files.back') + '"]');
  await act(async () => back.click());
  assert.equal(ui.editor().state.selection.main.head, source['src/main.ts'].indexOf('render'));
  assert.equal(ui.dom.window.document.activeElement, ui.editor().contentDOM);
  await ui.key(']', { ctrlKey: true });
  assert.equal(ui.dom.window.document.activeElement, secondary.contentDOM);
  assert.equal(secondary.state.selection.main.head, 16);
  assert.equal(requests.filter(request => request.name === '/api/git.source').length, reads);
});

test('TypeScript implementation navigation opens the selected method and returns to its declaration', async context => {
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.definition' && url.searchParams.get('kind') === 'implementation') {
      return Response.json({ implementation: true, targets: [{ path: 'src/lib.ts', line: 0, character: 16 }], external: 0 });
    }
  }, requests));
  await ui.click('src');
  await ui.click('main.ts');
  const origin = source['src/main.ts'].indexOf('render');
  await ui.caret(origin);
  await ui.menu(ui.container.querySelector('.cm-content'), 'files.implementation');
  const query = requests.find(request => request.name === '/api/git.definition').params;
  assert.equal(query.get('kind'), 'implementation');
  assert.equal(ui.editor().state.selection.main.head, 16);
  await ui.key('[', { ctrlKey: true });
  assert.equal(ui.editor().state.selection.main.head, Number(query.get('character')));
  await ui.caret(origin);
  await ui.key('F12', { ctrlKey: true });
  assert.equal(requests.filter(request => request.name === '/api/git.definition').at(-1).params.get('kind'), 'implementation');
  assert.equal(ui.editor().state.selection.main.head, 16);
});

test('the definition menu shows standard-library file names and keeps the full path in the title', async context => {
  const path = '/long/path/to/node_modules/typescript/lib/lib.es5.d.ts';
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.definition') return Response.json({ targets: [
      { path: 'dsh-library://first/lib.es5.d.ts', line: 14, character: 0, displayPath: path, external: true, standardLibrary: true },
      { path: 'dsh-library://next/lib.es2018.promise.d.ts', line: 21, character: 0, displayPath: path.replace('es5', 'es2018.promise'), external: true, standardLibrary: true },
    ], external: 0 });
  }));
  await ui.click('src');
  await ui.click('main.ts');
  await ui.caret(source['src/main.ts'].indexOf('render'));
  await ui.key('F12');
  const items = [...ui.dom.window.document.querySelectorAll('.jb-definition-menu [role=menuitem]')];
  assert.deepEqual(items.map(item => item.textContent), ['lib.es5.d.ts:15', 'lib.es2018.promise.d.ts:22']);
  assert.equal(items[0].title, ui.t('files.standardLibrary') + '\n' + path + ':15');
});

test('file links decode their own session path and a stale review cannot redirect a newer session', async context => {
  let release;
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/changes.summary') return new Promise(resolve => { release = resolve; });
  }), { navigation: { address: 'dsh-resource://file/session/own/docs/hello%20world.md', params: undefined, revision: 1 } });
  assert.equal(ui.opened[0].options.params.documentPreview.target.path, 'docs/hello world.md');
  await ui.navigate({ address: 'dsh-resource://changes-review/session/own/1/1', params: { index: 0 }, revision: 2 });
  ui.switchSession('other');
  await act(async () => release({ ok: true, json: async () => ({ files: [{ path: 'main.ts' }] }) }));
  assert.equal(ui.originals.length, 0);
  assert.equal(ui.opened.length, 1);
});

test('conversation code links open the workbench at the requested one-based line', async context => {
  const ui = await panel(context, server(), {
    navigation: { address: 'dsh-resource://file/session/own/src/model_contracts.py', params: { line: 77 }, revision: 1 },
  });
  const target = ui.opened[0].options.params.documentPreview.target;
  assert.equal(target.path, 'src/model_contracts.py');
  assert.equal(target.line, 76);
  assert.equal(target.documentMode, 'source');
  assert.equal(ui.originals.length, 0);
});

test('a newer document cancels a pending summary, and summary failures offer retry or the original preview', async context => {
  let release, fail = false;
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/changes.summary') return fail
      ? { ok: false, status: 410, json: async () => ({ error: 'summary expired' }) }
      : new Promise(resolve => { release = resolve; });
  }, requests), { navigation: { address: 'dsh-resource://changes-review/session/own/1/1', params: { index: 0 }, revision: 1 } });
  await ui.navigate({ address: 'dsh-resource://file/session/own/README.md', params: undefined, revision: 2 });
  assert.equal(requests.find(request => request.name === '/api/changes.summary').signal.aborted, true);
  await act(async () => release({ ok: true, json: async () => ({ files: [{ path: 'main.ts' }] }) }));
  assert.equal(ui.opened.length, 1); assert.equal(ui.originals.length, 0);
  fail = true;
  await ui.navigate({ address: 'dsh-resource://changes-review/session/own/2/1', params: { index: 0 }, revision: 3 });
  assert.ok(ui.container.querySelector('[role=alert]').textContent.includes('summary expired'));
  await ui.click('preview.retry');
  assert.equal(requests.filter(request => request.name === '/api/changes.summary').length, 3);
  await ui.click('preview.original');
  assert.equal(ui.originals[0].options.kind, 'changes-review');
});

test('the workbench toolbar wraps whole controls and keeps action labels on one line', async context => {
  const ui = await panel(context, server());
  const toolbar = ui.container.querySelector('.jb-toolbar');
  const style = ui.dom.window.getComputedStyle;
  assert.equal(style(toolbar).flexWrap, 'wrap');
  const buttons = Array.from(toolbar.querySelectorAll('.jb-review-btn'));
  assert.ok(buttons.length >= 2);
  for (const button of buttons) {
    assert.equal(style(button).whiteSpace, 'nowrap');
    assert.equal(style(button).flexShrink, '0');
  }
});

test('bottom icons switch one shared window, preserve terminal output and select debugging on a new breakpoint stop', async context => {
  let revision = 1;
  const session = () => ({ id: 'tool-window', name: 'Sample', state: 'paused', revision, pauseId: revision,
    frames: [{ id: 1, name: 'main', path: 'src/main.ts', line: 1, column: 1 }], scopes: [], output: '' });
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.debug.status') return { ok: true, json: async () => session() };
    if (url.pathname === '/api/git.debug.action') { assert.equal(JSON.parse(options.body).action, 'next'); revision++; return { ok: true, json: async () => session() }; }
  }), { terminal: true });
  const editor = ui.editor();
  assert.ok(editor);
  assert.deepEqual([...ui.container.querySelectorAll('.jb-tools-bar button')].map(button => button.getAttribute('aria-label')), ['查找', '变更', '历史', '记忆卡片', '调试', '终端']);
  assert.equal(ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool, 'debug');
  await ui.click('terminal.title');
  const screen = ui.container.querySelector('.jb-terminal-screen');
  assert.equal(screen.textContent, 'retained terminal output');
  assert.equal(ui.terminalCounts.creates, 1);
  for (const label of ['tabs.changes', 'tabs.log', 'debug.title', 'terminal.title']) {
    await ui.click(label);
    assert.equal(ui.container.querySelectorAll('.jb-tool-panel:not([hidden])').length, 1);
    assert.equal(ui.editor(), editor);
  }
  assert.equal(ui.container.querySelector('.jb-terminal-screen'), screen);
  assert.equal(ui.terminalCounts.creates, 1); assert.equal(ui.terminalCounts.mounts, 1);
  await ui.key('F8');
  assert.equal(ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool, 'debug');
  assert.equal(ui.container.querySelector('.jb-terminal-screen'), screen);
  await ui.click('debug.title');
  assert.equal(ui.container.querySelector('.jb-tools-window').hidden, true);
  assert.equal(ui.terminalCounts.closes, 0);
  const output = { tools: [...ui.container.querySelectorAll('.jb-tools-bar button')].map(button => ({ icon: Boolean(button.querySelector('svg')), label: button.getAttribute('aria-label') })),
    expanded: !ui.container.querySelector('.jb-tools-window').hidden, terminalCreates: ui.terminalCounts.creates };
  assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/bottom-tools.expected.json', import.meta.url), 'utf8')));
  await ui.click('terminal.title');
  await ui.click('terminal.new');
  assert.equal(ui.terminalCounts.creates, 2);
  assert.equal(ui.terminalCounts.mounts, 2);
  await ui.click('terminal.close');
  assert.equal(ui.terminalCounts.closes, 1);
  assert.equal(ui.container.querySelector('.jb-terminal-screen'), screen);
});

test('a permission failure keeps the .env draft available for a versioned retry', async context => {
  let disk = { text: 'VALUE=old\r\n', version: 'source-v1', writeVersion: 'fs-v1' };
  let denied = true;
  const ui = await panel(context, server((url, options) => {
    const path = url.searchParams.get('path');
    if (url.pathname === '/api/git.tree') return Response.json({ files: ['.env'] });
    if (url.pathname === '/api/git.source' && path === '.env') return Response.json({ path, ...disk });
    if (url.pathname !== '/api/git.source.save') return;
    assert.equal(path, '.env');
    assert.deepEqual(JSON.parse(options.body), { text: 'VALUE=new\r\n', version: disk.version, writeVersion: disk.writeVersion });
    if (denied) return Response.json({ code: 'SOURCE_SAVE_PERMISSION' }, { status: 403 });
    disk = { text: 'VALUE=new\r\n', version: 'source-v2', writeVersion: 'fs-v2' };
    return Response.json({ version: disk.version, writeVersion: disk.writeVersion });
  }));
  await ui.click('.env');
  const editor = ui.editor();
  await act(async () => editor.dispatch({ changes: { from: 6, to: 9, insert: 'new' } }));
  await ui.click('edit.save');
  assert.equal(ui.container.querySelector('.jb-inline-editor [role=alert]').textContent, ui.t('edit.permission'));
  assert.equal(ui.editor().state.doc.toString(), 'VALUE=new\n');
  assert.equal(disk.text, 'VALUE=old\r\n');
  denied = false;
  await ui.click('edit.save');
  assert.equal(ui.container.querySelector('.jb-inline-editor'), null);
  assert.equal(disk.text, 'VALUE=new\r\n');
});

test('file tree, source/diff, exact symbol position, definition and history work together', async context => {
  const requests = [];
  const ui = await panel(context, server(null, requests));
  await ui.click('src'); await ui.click('main.ts');
  assert.equal(ui.container.querySelector('.jb-source-panel button'), null);
  assert.equal(ui.container.querySelector('.jb-editor-title svg').getAttribute('width'), '16');
  await ui.caret(source['src/main.ts'].indexOf('render'));
  await ui.key('b', { ctrlKey: true });
  assert.ok([...ui.container.querySelectorAll('.jb-diffpath')].some(node => node.textContent === 'src/lib.ts'));
  const output = {
    path: ui.container.querySelector('.jb-diffpath').textContent,
    source: ui.editor().state.doc.toString(),
    status: ui.container.querySelector('.jb-editor-status').textContent,
    readOnly: ui.container.querySelector('.cm-content').getAttribute('aria-readonly'),
    navigationButtons: ui.container.querySelectorAll('.jb-source-panel button').length,
    highlighting: [...ui.container.querySelectorAll('.jb-syntax-keyword,.jb-syntax-function')].map(element => ({
      text: element.textContent, color: ui.dom.window.getComputedStyle(element).color,
    })),
  };
  assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/navigation.expected.json', import.meta.url), 'utf8')));
  const definition = requests.find(request => request.name === '/api/git.definition');
  assert.equal(definition.params.get('line'), '0');
  assert.equal(definition.params.get('character'), String(source['src/main.ts'].indexOf('render')));
  assert.equal(definition.params.get('version'), 'source-v1');
  await ui.key('[', { ctrlKey: true });
  assert.equal(ui.editor().state.selection.main.head, source['src/main.ts'].indexOf('render'));
  await ui.key(']', { ctrlKey: true });
  await ui.menu(ui.container.querySelector('.cm-content'), 'files.diff');
  assert.ok([...ui.container.querySelectorAll('.jb-dline-text')].some(node => node.textContent === '+new'));
  const diff = ui.container.querySelector('.jb-diffwrap[tabindex="0"]');
  assert.equal(ui.dom.window.document.activeElement, diff);
  await act(async () => diff.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'F4', bubbles: true, cancelable: true })));
  assert.ok(ui.container.querySelector('.cm-content'));
  await ui.click('tabs.changes'); await ui.click('tabs.changes');
  assert.ok([...ui.container.querySelectorAll('.jb-diffpath')].some(node => node.textContent === 'src/lib.ts'));
});

test('late definitions cannot replace a newer file selection', async context => {
  let release;
  const requests = [];
  const ui = await panel(context, server(url => url.pathname === '/api/git.definition' ? new Promise(resolve => { release = resolve; }) : null, requests));
  await ui.click('src'); await ui.click('main.ts');
  await ui.caret(source['src/main.ts'].indexOf('render'));
  await ui.key('b', { ctrlKey: true });
  await ui.click('lib.ts');
  assert.equal(requests.find(request => request.name === '/api/git.definition').signal.aborted, true);
  await act(async () => { release({ ok: true, json: async () => ({ targets: [{ path: 'src/main.ts', line: 0, character: 0 }], external: 0 }) }); });
  assert.ok([...ui.container.querySelectorAll('.jb-diffpath')].some(node => node.textContent === 'src/lib.ts'));
});

test('definition jumps retain file tabs, restore reading positions and close independently', async context => {
 const requests = [];
 const ui = await panel(context, server(null, requests));
 await ui.click('src'); await ui.click('main.ts');
 const editor = ui.editor();
 const tabs = () => [...ui.container.querySelectorAll('.jb-source-tabs [role=tab]')];
 const tab = path => tabs().find(node => node.getAttribute('aria-label') === path);
 const activate = async path => act(async () => tab(path).click());
 const origin = source['src/main.ts'].indexOf('render');
 await ui.caret(origin); await ui.key('F12');
 assert.deepEqual(tabs().map(node => node.getAttribute('aria-label')), ['src/main.ts', 'src/lib.ts']);
 assert.equal(ui.editor(), editor);
 await ui.caret(7);
 await activate('src/main.ts');
 assert.equal(ui.editor(), editor); assert.equal(editor.state.selection.main.head, origin);
 await activate('src/lib.ts');
 assert.equal(editor.state.selection.main.head, 7);
 await activate('src/main.ts'); await ui.key('F12');
 assert.equal(tabs().length, 2, 'jumping to an open file reuses its tab');
 assert.equal(editor.state.selection.main.head, 16, 'definition navigation selects its destination rather than a saved caret');
 const snapshot = { tabs: tabs().map(node => ({ path: node.getAttribute('aria-label'), selected: node.getAttribute('aria-selected') })),
  close: [...ui.container.querySelectorAll('.jb-source-tab-close')].map(node => node.getAttribute('aria-label')) };
 assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/source-tabs.expected.json', import.meta.url), 'utf8')));
 const title = ui.container.querySelector('.jb-diffpath').textContent;
 await act(async () => ui.container.querySelector('[aria-label="关闭 src/main.ts"]').click());
 assert.equal(tabs().length, 1); assert.equal(ui.container.querySelector('.jb-diffpath').textContent, title);
 await act(async () => ui.container.querySelector('[aria-label="关闭 src/lib.ts"]').click());
 assert.equal(tabs().length, 0); assert.equal(ui.container.querySelector('.cm-content'), null);
 assert.ok(ui.container.querySelector('.jb-detail').textContent.includes(ui.t('files.pick')));
 await ui.click('main.ts');
 assert.equal(tabs().length, 1); assert.equal(ui.editor().state.selection.main.head, 0);
});

test('file tab keyboard navigation and closing a pending tab cancel its late read', async context => {
 let release;
 const requests = [];
 const ui = await panel(context, server(url => url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/lib.ts'
  ? new Promise(resolve => { release = resolve; }) : null, requests));
 await ui.click('src'); await ui.click('main.ts'); await ui.click('lib.ts');
 const tabs = () => [...ui.container.querySelectorAll('.jb-source-tabs [role=tab]')];
 assert.equal(tabs().length, 2);
 await act(async () => ui.container.querySelector('[aria-label="关闭 src/lib.ts"]').click());
 assert.equal(requests.filter(request => request.name === '/api/git.source' && request.params.get('path') === 'src/lib.ts')[0].signal.aborted, true);
 await act(async () => release({ ok: true, json: async () => ({ path: 'src/lib.ts', text: 'late', version: 'late' }) }));
 assert.equal(tabs().length, 1); assert.equal(ui.editor().state.doc.toString(), source['src/main.ts']);
 await ui.click('lib.ts');
 await act(async () => release({ ok: true, json: async () => ({ path: 'src/lib.ts', text: source['src/lib.ts'], version: 'source-v1' }) }));
 await act(async () => {
  tabs()[1].focus(); tabs()[1].dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
 });
 assert.equal(tabs()[0].getAttribute('aria-selected'), 'true');
 assert.equal(ui.dom.window.document.activeElement, tabs()[0]);
 await act(async () => tabs()[0].dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })));
 assert.equal(tabs().length, 1); assert.equal(tabs()[0].getAttribute('aria-label'), 'src/lib.ts');
});

test('file tab menus close the clicked tab, keep it when closing others, and clear all previews', async context => {
 const ui = await panel(context, server());
 await ui.click('src'); await ui.click('main.ts'); await ui.caret(6); await ui.click('lib.ts');
 const tabs = () => [...ui.container.querySelectorAll('.jb-source-tabs [role=tab]')];
 const tab = path => tabs().find(node => node.getAttribute('aria-label') === path);
 const active = () => tabs().find(node => node.getAttribute('aria-selected') === 'true');
 await ui.menu(tab('src/main.ts'), 'files.tabCloseOthers');
 assert.deepEqual(tabs().map(node => node.getAttribute('aria-label')), ['src/main.ts']);
 assert.equal(ui.editor().state.selection.main.head, 6);
 assert.equal(ui.dom.window.document.activeElement, active());
 await act(async () => active().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })));
 const menu = ui.dom.window.document.querySelector('[role=menu]');
 assert.ok(menu);
 const items = [...menu.querySelectorAll('[role=menuitem]')];
 assert.deepEqual(items.map(node => node.querySelector('span').textContent), ['关闭', '关闭其他标签', '关闭全部标签', '向右分屏', '向下分屏']);
 assert.equal(items[1].disabled, true);
 await act(async () => items[0].dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
 assert.equal(ui.dom.window.document.querySelector('[role=menu]'), null);
 assert.equal(ui.dom.window.document.activeElement, active());
 await ui.click('lib.ts');
 await ui.menu(tab('src/main.ts'), 'files.tabClose');
 assert.equal(active().getAttribute('aria-label'), 'src/lib.ts');
 await ui.click('main.ts');
 await ui.menu(tab('src/lib.ts'), 'files.tabCloseAll');
 assert.equal(tabs().length, 0);
 assert.equal(ui.container.querySelector('.cm-content'), null);
 assert.equal(ui.container.querySelector('.jb-code-workspace').dataset.treeOnly, 'true');
 assert.ok(ui.dom.window.document.activeElement.matches('.jb-tree-toolbar input'));
 await ui.click('main.ts');
 assert.equal(ui.editor().state.selection.main.head, 0);
});

test('repeated same-file definition jumps reuse the source read and editor instance', async context => {
 const requests = [], text = Array.from({ length: 1000 }, (_, i) => `const item${i} = ${i};`).join('\n');
 let jumps = 0;
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: 'src/main.ts', text, version: 'long-source' }) });
  if (url.pathname === '/api/git.definition') return Promise.resolve({ ok: true, json: async () => ({ targets: [{ path: 'src/main.ts', line: (++jumps * 73) % 1000, character: 6 }], external: 0 }) });
 }, requests));
 await ui.click('src'); await ui.click('main.ts'); await ui.caret(6);
 let editor = ui.editor(), replacements = 0;
 for (let i = 0; i < 12; i++) {
  await ui.key('F12');
  if (ui.editor() !== editor) replacements++;
  editor = ui.editor();
 }
 const reads = requests.filter(request => request.name === '/api/git.source').length;
 context.diagnostic(JSON.stringify({ lines: 1000, jumps, sourceReads: reads, editorReplacements: replacements }));
 assert.equal(reads, 1);
 assert.equal(replacements, 0);
});

test('cross-file navigation retains source during loading, reuses the editor and discards cancelled reads', async context => {
 const pending = [], requests = [];
 let failMain = false, mainText = source['src/main.ts'];
 const ui = await panel(context, server((url, options) => {
  if (url.pathname !== '/api/git.source') return;
  if (url.searchParams.get('path') === 'src/lib.ts') return new Promise(resolve => pending.push({ resolve, signal: options.signal }));
  return Promise.resolve(failMain ? { ok: false, json: async () => ({ code: 'SOURCE_NOT_FILE', error: 'missing source' }) }
   : { ok: true, json: async () => ({ path: 'src/main.ts', text: mainText, version: 'current-main' }) });
 }, requests));
 await ui.click('src'); await ui.click('main.ts');
 const editor = ui.editor(), content = ui.container.querySelector('.cm-content');
 await ui.caret(10);
 await ui.click('lib.ts');
 assert.equal(ui.editor(), editor); assert.equal(editor.state.doc.toString(), mainText);
 assert.equal(editor.state.selection.main.head, 10, 'loading another file preserves the retained source position');
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/main.ts', 'retained code keeps its own title');
 assert.ok(ui.container.querySelector('.jb-source-notice').textContent.includes('src/lib.ts'));
 assert.equal(ui.container.querySelector('.jb-sourcebody').hasAttribute('inert'), true);
 assert.deepEqual({ displayedPath: ui.container.querySelector('.jb-diffpath').textContent,
  notice: ui.container.querySelector('.jb-source-notice').textContent, readOnly: content.getAttribute('aria-readonly'), blocked: ui.container.querySelector('.jb-sourcebody').hasAttribute('inert') },
  JSON.parse(readFileSync(new URL('./fixtures/navigation-pending.expected.json', import.meta.url), 'utf8')));
 await ui.click('main.ts');
 assert.equal(pending[0].signal.aborted, true);
 await act(async () => pending[0].resolve({ ok: true, json: async () => ({ path: 'src/lib.ts', text: 'late', version: 'late' }) }));
 assert.equal(editor.state.doc.toString(), mainText);
 await ui.click('lib.ts');
 await act(async () => pending[1].resolve({ ok: true, json: async () => ({ path: 'src/lib.ts', text: source['src/lib.ts'], version: 'lib-v1' }) }));
 assert.equal(ui.editor(), editor); assert.equal(ui.container.querySelector('.cm-content'), content);
 assert.equal(editor.state.doc.toString(), source['src/lib.ts']);
 assert.equal(ui.dom.window.document.activeElement, content);
 failMain = true; await ui.click('main.ts');
 assert.equal(ui.editor(), editor); assert.equal(editor.state.doc.toString(), source['src/lib.ts']);
 assert.ok(ui.container.querySelector('.jb-detail [role=alert]').textContent.includes('src/main.ts'));
 const count = requests.length; await ui.key('F9');
 assert.equal(requests.length, count, 'retained source cannot send actions for a different pending file');
 failMain = false; mainText = 'const refreshed = 42;'; await ui.click('main.ts');
 assert.equal(ui.editor(), editor); assert.equal(editor.state.doc.toString(), mainText);
 assert.equal(ui.container.querySelector('.jb-sourcebody').hasAttribute('inert'), false);
 mainText = 'const refreshed = 43;'; await ui.click('main.ts');
 assert.equal(ui.editor(), editor); assert.equal(editor.state.doc.toString(), mainText, 'explicitly reopening a file reads current contents');
});

test('unavailable language service is displayed without a guessed definition', async context => {
  const ui = await panel(context, server(url => url.pathname === '/api/git.definition' ? Promise.resolve({ ok: false, json: async () => ({ code: 'NAVIGATION_UNAVAILABLE', error: 'no provider' }) }) : null));
  await ui.click('src'); await ui.click('main.ts');
  await ui.caret(source['src/main.ts'].indexOf('render')); await ui.key('b', { ctrlKey: true });
  assert.equal(ui.container.querySelector('[role=status]').textContent, ui.t('files.unavailable'));
  assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/main.ts');
});

test('new-file diffs use the bounded source route', async context => {
  const requests = [];
  const ui = await panel(context, server(url => url.pathname === '/api/git.status'
    ? Promise.resolve({ ok: true, json: async () => ({ isRepo: true, branch: 'main', changes: [{ path: 'src/main.ts', untracked: true, letter: '?', key: 'status.untracked' }] }) }) : null, requests));
  await ui.click('src'); await ui.click('main.ts'); await ui.menu(ui.container.querySelector('.cm-content'), 'files.diff');
  assert.equal(requests.filter(request => request.name === '/api/git.source').length, 2);
  assert.equal(requests.some(request => request.name === '/api/git.diff'), false);
  assert.ok(ui.container.querySelector('.jb-dline-add .jb-dline-text').textContent.includes('const emoji'));
});

test('plain pointer input keeps source selectable while modifier-click follows the symbol', async context => {
  const requests = [];
  const ui = await panel(context, server(null, requests));
  await ui.click('src'); await ui.click('main.ts');
  const content = ui.container.querySelector('.cm-content');
  const offset = source['src/main.ts'].indexOf('render');
  // jsdom has no layout: supply only the coordinate-to-offset measurement.
  ui.editor().posAtCoords = () => offset;
  await act(async () => content.dispatchEvent(new ui.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0 })));
  assert.equal(requests.some(request => request.name === '/api/git.definition'), false);
  const before = ui.editor().state.doc.toString();
  await ui.key('x');
  assert.equal(ui.editor().state.doc.toString(), before);
  await act(async () => content.dispatchEvent(new ui.dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 0, metaKey: true })));
  assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/lib.ts');
});

test('line navigation reaches beyond the old page size without paging controls and rejects invalid input', async context => {
  const text = Array.from({ length: 500 }, (_, index) => `const line${index + 1} = ${index + 1};`).join('\n');
  const ui = await panel(context, server(url => url.pathname === '/api/git.source'
    ? Promise.resolve({ ok: true, json: async () => ({ path: url.searchParams.get('path'), text, version: 'large-source' }) }) : null));
  await ui.click('src'); await ui.click('main.ts');
  assert.equal(ui.editor().state.doc.lines, 500);
  assert.equal(ui.container.querySelector('.jb-source-panel button'), null);
  await ui.key('g', { ctrlKey: true });
  let form = ui.dom.window.document.querySelector('[role=dialog]');
  assert.ok(form);
  form.querySelector('input').value = '501';
  await act(async () => form.querySelector('input').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  assert.equal(form.querySelector('[role=alert]').textContent, ui.t('files.invalidLine'));
  form.querySelector('input').value = '500:3';
  await act(async () => form.querySelector('input').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
  assert.equal(ui.dom.window.document.querySelector('[role=dialog]'), null);
  const head = ui.editor().state.selection.main.head, line = ui.editor().state.doc.lineAt(head);
  assert.equal(line.number, 500); assert.equal(head - line.from, 2);
});

test('Enter sends selected code to the current conversation and keeps the editor mounted', async context => {
  const requests = [];
  const reads = [];
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/main.ts') {
      return Response.json({ path: 'src/main.ts', text: source['src/main.ts'], version: 'v1', writeVersion: 'write-v1' });
    }
    if (url.pathname !== '/api/git.dispatch') return;
    requests.push(JSON.parse(options.body));
    return Response.json({ ok: true, sessionId: 'own', created: false });
  }, reads));
  await ui.click('src');
  await ui.click('lib.ts');
  await ui.click('main.ts');
  const doc = ui.dom.window.document;
  const editor = ui.editor();
  const tabs = ui.container.querySelector('.jb-source-tabs');
  const draft = source['src/main.ts'] + ' // unsaved';
  await act(async () => editor.dispatch({ selection: { anchor: 0, head: 5 } }));
  const sourceReads = reads.filter(request => request.name === '/api/git.source').length;
  const trigger = doc.querySelector('.jb-question-trigger');
  assert.ok(trigger.matches('button.cm-tooltip.jb-question-trigger'));
  const rules = [...doc.styleSheets].flatMap(sheet => [...sheet.cssRules]);
  const colors = rules.find(rule => rule.selectorText === 'button.cm-tooltip.jb-question-trigger').style;
  assert.equal(colors.backgroundColor, 'var(--dsw-alias-bg-layer-1)');
  assert.equal(colors.color, 'var(--dsw-alias-label-primary)');
  await act(async () => trigger.click());
  const form = doc.querySelector('.jb-question');
  assert.ok(form);
  assert.equal(form.parentElement, doc.body);
  assert.equal(doc.activeElement, form.querySelector('textarea'));
  assert.equal(form.querySelector('[type=submit]').disabled, true);
  assert.equal(requests.length, 0);
  await act(async () => doc.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
  assert.equal(doc.querySelector('.jb-question'), null);
  assert.equal(requests.length, 0);
  await act(async () => {
    editor.focus();
    editor.dispatch({ selection: { anchor: 0, head: 5 } });
  });
  await ui.key('F10', { shiftKey: true });
  const askItem = [...doc.querySelectorAll('[role=menuitem]')].find(item => item.textContent === ui.t('question.open'));
  assert.ok(askItem);
  await act(async () => askItem.click());
  await act(async () => editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' // unsaved' }, userEvent: 'input.type' }));
  await act(async () => editor.dispatch({ selection: { anchor: 0, head: 5 } }));
  const reopened = doc.querySelector('.jb-question');
  const input = reopened.querySelector('textarea');
  await act(async () => {
    Object.getOwnPropertyDescriptor(ui.dom.window.HTMLTextAreaElement.prototype, 'value').set.call(input, '这个关键字什么意思？');
    input.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
  });
  assert.equal(reopened.querySelector('[type=submit]').disabled, false);
  const enter = options => {
    const event = new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  await act(async () => {
    assert.equal(enter({ shiftKey: true }), false);
    assert.equal(enter({ isComposing: true }), false);
    assert.equal(enter({ keyCode: 229 }), false);
  });
  assert.deepEqual(requests, []);
  ui.switchSession(undefined);
  await act(async () => assert.equal(enter(), true));
  assert.equal(doc.querySelector('.jb-question [role=alert]').textContent,
    ui.t('question.failed', { message: ui.t('question.noConversation') }));
  assert.deepEqual(requests, []);

  ui.switchSession('own');
  await act(async () => assert.equal(enter(), true));
  assert.deepEqual(requests, [{
    cwd: '/demo', sessionId: 'own', intent: 'question', locale: 'en', text: input.value,
    code: ['const'], target: { tag: ui.t('files.read'), path: 'src/main.ts' },
  }]);
  assert.deepEqual(ui.openedSessions, []);
  assert.deepEqual(ui.opened, []);
  assert.equal(doc.querySelector('.jb-question'), null);
  assert.equal(ui.container.contains(editor.dom), true);
  assert.equal(ui.editor(), editor);
  assert.equal(ui.container.querySelector('.jb-source-tabs'), tabs);
  assert.equal(ui.editor().state.doc.toString(), draft);
  assert.equal(reads.filter(request => request.name === '/api/git.source').length, sourceReads);
  assert.equal(ui.editor().state.selection.main.head, 5);
});

test('keyboard context menus close with Escape and stay outside clipped reader ancestors', async context => {
  const ui = await panel(context, server());
  await ui.click('src'); await ui.click('main.ts');
  await ui.key('F10', { shiftKey: true });
  const menu = ui.dom.window.document.querySelector('[role=menu]');
  assert.equal(menu.parentElement, ui.dom.window.document.body);
  assert.ok(Number.parseFloat(menu.style.left) >= 8);
  assert.equal(ui.dom.window.document.activeElement.getAttribute('role'), 'menuitem');
  await act(async () => menu.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  assert.equal(ui.dom.window.document.querySelector('[role=menu]'), null);
  assert.equal(ui.dom.window.document.activeElement, ui.container.querySelector('.cm-content'));
});

test('source editing updates TSDoc markup and leaves ordinary comments in the comment color', async context => {
  const text = '/**\n * - `system`: message role\n * @see {@link Role}\n */\n// Ordinary `text`\nconst role = "system";';
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return Response.json({ files: ['roles.ts'] });
    if (url.pathname === '/api/git.source') return Response.json({ path: 'roles.ts', text, version: 'source-v1', writeVersion: 'fs-v1' });
  }));
  await ui.click('roles.ts');
  const content = ui.container.querySelector('.cm-content');
  const byClass = name => Array.from(content.querySelectorAll(name), node => node.textContent);
  assert.deepEqual(byClass('.jb-markdown-code'), ['system']);
  assert.deepEqual(byClass('.jb-markdown-link'), ['Role']);
  assert.deepEqual(byClass('.jb-syntax-annotation'), ['@see', '@link']);
  const start = text.indexOf('system');
  await act(async () => ui.editor().dispatch({ changes: { from: start, to: start + 'system'.length, insert: 'user' } }));
  assert.deepEqual(byClass('.jb-markdown-code'), ['user']);
  assert.ok(byClass('.jb-syntax-comment').includes('// Ordinary `text`'));
});

test('ordinary hover shows a symbol signature and documentation and aborts when a file is replaced', async context => {
  const requests = [];
  let response = null, finish;
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.hover') {
      return response instanceof Response ? response : response ? Response.json(response) : new Promise(resolve => { finish = resolve; });
    }
  }, requests));
  await ui.click('src');
  await ui.click('main.ts');
  const view = ui.editor();
  const text = view.state.doc.toString(), offset = text.indexOf('render');
  const doc = ui.dom.window.document;
  view.posAtCoords = () => offset + 1;
  view.coordsAtPos = () => ({ left: 10, right: 12, top: 5, bottom: 20 });
  const hover = () => act(async () => {
    view.contentDOM.querySelector('.cm-line').dispatchEvent(new ui.dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 11, clientY: 10 }));
    await new Promise(resolve => setTimeout(resolve, 350));
  });
  const tooltip = () => doc.querySelector('.jb-symbol-hover');
  response = new Response('Not Found', { status: 404 });
  await hover();
  assert.equal(tooltip()?.textContent, ui.t('files.hoverReload'));
  await ui.key('Escape');
  response = { hover: { signature: 'function render(): void', documentation: 'Renders <the result>.',
    examples: ['```ts\nconst result = render();\n```'] } };
  await hover();
  assert.equal(tooltip()?.querySelector('pre')?.textContent, 'function render(): void');
  assert.equal(tooltip()?.querySelector('.jb-symbol-documentation')?.textContent, 'Renders <the result>.');
  assert.equal(tooltip().querySelector('the'), null);
  assert.equal(tooltip().querySelector('.jb-symbol-example-label').textContent, ui.t('files.hoverExample'));
  assert.equal(tooltip().querySelector('.jb-symbol-examples pre').textContent, 'const result = render();');
  assert.equal(tooltip().querySelector('a'), null);
  assert.equal(requests.find(request => request.name === '/api/git.hover').params.get('character'), String(offset));
  await ui.key('Escape');
  assert.equal(tooltip(), null);
  response = { hover: { signature: 'interface Promise<T>', documentation: 'Standard library comment.', standardLibrary: 'Promise' } };
  await hover();
  assert.match(tooltip().querySelector('.jb-symbol-documentation').textContent, /异步操作.*await/);
  assert.match(tooltip().querySelector('.jb-symbol-examples pre').textContent, /await Promise\.resolve\(42\)/);
  assert.equal(tooltip().querySelector('a').href, 'https://developer.mozilla.org/zh-CN/docs/Web/JavaScript/Reference/Global_Objects/Promise');
  await ui.key('Escape');
  response = null;
  await hover();
  const pending = requests.filter(request => request.name === '/api/git.hover').at(-1);
  await ui.click('lib.ts');
  assert.equal(pending.signal.aborted, true);
  await act(async () => finish(Response.json({ hover: { documentation: 'Stale content' } })));
  assert.equal(tooltip(), null);
});

test('the source gutter links inline changes, blame and line actions without toggling a breakpoint on right-click', async context => {
  const requests = [];
  const hash = 'a'.repeat(40);
  const changes = [
    { oldStart: 1, newStart: 1, removed: 1, added: 1, before: ['const n = 0;'], after: ['const n = 1;'], beforeEndsInNewline: true },
    { oldStart: 3, newStart: 3, removed: 0, added: 1, before: [], after: ['const bonus = 2;'] },
    { oldStart: 4, newStart: 5, removed: 1, added: 0, before: ['const gone = 3;'], after: [] },
  ];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.status') return Response.json({ isRepo: true, capabilities: { lineChanges: true, blame: true }, branch: 'main', changes: [] });
    if (url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/main.ts') {
      return Response.json({ path: 'src/main.ts', text: 'const n = 1;\nconsole.log(n);\nconst bonus = 2;\nconsole.log(bonus);\n', version: 'git-v1', writeVersion: 'write-v1' });
    }
    if (url.pathname === '/api/git.lineChanges') {
      const main = url.searchParams.get('path') === 'src/main.ts';
      return Response.json({ version: main ? 'git-v1' : 'source-v1', changes: main ? changes : [] });
    }
    if (url.pathname === '/api/git.blame') return Response.json({ version: 'git-v1', attribution: [
      { line: 1, count: 1, hash: null }, { line: 2, count: 1, hash, author: 'Fixture author', time: 1723500000, summary: 'Commit message' },
    ] });
    if (url.pathname === '/api/git.commit') return Response.json({ found: true, hash, short: hash.slice(0, 7), subject: 'Commit message', author: 'Fixture author', parents: [], files: [] });
  }, requests));
  await ui.click('src'); await ui.click('main.ts');
  const doc = ui.dom.window.document;
  const marks = () => [...doc.querySelectorAll('.jb-git-mark')];
  assert.deepEqual(marks().map(mark => mark.dataset.kind), ['modified', 'added', 'deleted']);
  assert.equal(marks().at(-1).dataset.edge, 'after');
  assert.equal(requests.find(request => request.name === '/api/git.lineChanges').params.get('version'), 'git-v1');
  await act(async () => marks()[0].click());
  const preview = doc.querySelector('.jb-git-preview');
  assert.ok(preview.closest('.cm-content'));
  assert.match(preview.querySelector('.jb-dline-del').textContent, /const n = 0/);
  assert.match(preview.querySelector('.jb-dline-add').textContent, /const n = 1/);
  await ui.click('gitLine.copyBefore');
  assert.equal(doc.querySelector('[role=dialog] textarea').value, 'const n = 0;\n');
  await ui.key('Escape');
  await ui.click('gitLine.next');
  assert.match(doc.querySelector('.jb-git-preview .jb-dline-add').textContent, /const bonus = 2/);
  await ui.key('Escape');
  assert.equal(doc.querySelector('.jb-git-preview'), null);
  const firstLine = () => [...doc.querySelectorAll('.cm-lineNumbers .cm-gutterElement')].find(row => row.textContent === '1');
  await ui.menu(firstLine(), 'gitLine.next');
  assert.equal(ui.editor().state.doc.lineAt(ui.editor().state.selection.main.head).number, 3);
  const breakpoint = doc.querySelector('.jb-breakpoints .jb-breakpoint');
  await act(async () => breakpoint.dispatchEvent(new ui.dom.window.MouseEvent('mousedown', { bubbles: true, button: 2 })));
  assert.equal(doc.querySelector('.jb-breakpoint-enabled'), null);
  await ui.menu(firstLine(), 'gitLine.copy');
  assert.equal(doc.querySelector('[role=dialog] input').value, 'src/main.ts:1');
  await ui.key('Escape');
  await ui.menu(firstLine(), 'line.bookmark');
  assert.ok(doc.querySelector('.jb-bookmark-gutter [title]'));
  await ui.menu(firstLine(), 'line.wrap');
  assert.ok(doc.querySelector('.cm-content.cm-lineWrapping'));
  await ui.menu(firstLine(), 'gitLine.showBlame');
  assert.equal(doc.querySelector('[data-uncommitted]').textContent, ui.t('gitLine.uncommitted'));
  await act(async () => doc.querySelector('[data-uncommitted]').click());
  assert.match(doc.querySelector('.jb-git-preview .jb-dline-del').textContent, /const n = 0/);
  await ui.key('Escape');
  await act(async () => doc.querySelector('.jb-blame-gutter [data-commit]').click());
  assert.equal(requests.find(request => request.name === '/api/git.commit').params.get('hash'), hash);
  await ui.click('lib.ts');
  assert.deepEqual(marks(), []);
  assert.equal(doc.querySelector('.jb-blame-gutter'), null);
  await ui.click('main.ts');
  assert.ok(doc.querySelector('.jb-bookmark-gutter [title]'));
  await act(async () => marks()[0].click());
  await ui.click('gitLine.restoreDraft');
  assert.match(ui.editor().state.doc.toString(), /^const n = 0;\nconsole\.log\(n\);/);
  assert.equal(requests.some(request => request.name === '/api/git.source.save'), false);
});

test('TypeScript keyword hover uses local examples and respects the token’s syntax', async context => {
  const text = [
    'import { original as alias } from "./data.js";',
    'import type { Model } from "./model.js";',
    'type Keys = keyof Model;',
    'const config = { id: "a" } satisfies Model;',
    'let value: unknown;',
    'type Lookup = Model[string];',
    'const obj = { keyof: 1 };',
    'typeof obj;',
  ].join('\n');
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return Response.json({ files: ['keywords.ts'] });
    if (url.pathname === '/api/git.source') return Response.json({ path: 'keywords.ts', text, version: 'source-v1' });
    if (url.pathname === '/api/git.hover') return Response.json({ hover: { documentation: 'Project property.' } });
  }, requests));
  await ui.click('keywords.ts');
  const view = ui.editor(), doc = ui.dom.window.document;
  view.coordsAtPos = () => ({ left: 10, right: 12, top: 5, bottom: 20 });
  const hover = async (token, after = 0) => {
    await ui.key('Escape');
    const offset = text.indexOf(token, after);
    assert.ok(offset >= 0);
    view.posAtCoords = () => offset + 1;
    await act(async () => {
      view.contentDOM.querySelector('.cm-line').dispatchEvent(new ui.dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 11, clientY: 10 }));
      await new Promise(resolve => setTimeout(resolve, 350));
    });
    return doc.querySelector('.jb-symbol-hover');
  };
  for (const [token, summary] of [['type', 'typeOnly'], ['keyof', 'keyof'], ['satisfies', 'satisfies'], ['unknown', 'unknown'], ['string', 'string']]) {
    const tip = await hover(token);
    assert.equal(tip.querySelector('.jb-symbol-documentation').textContent, ui.t('files.hoverKeyword.' + summary));
    assert.ok(tip.querySelector('.jb-symbol-examples pre').textContent.includes(token));
    assert.match(tip.querySelector('a').href, /^https:\/\/www\.typescriptlang\.org\/docs\/handbook\//);
  }
  assert.equal(await hover('as'), null);
  assert.equal(await hover('typeof'), null);
  assert.equal(requests.filter(request => request.name === '/api/git.hover').length, 0);
  const property = await hover('keyof', text.indexOf('const obj'));
  assert.equal(property.querySelector('.jb-symbol-documentation').textContent, 'Project property.');
  assert.equal(property.querySelector('a'), null);
});

test('Go, Java, Python, JavaScript and TypeScript share the read-only reader with syntax highlighting', async context => {
  const samples = [
    ['sample.go', 'package demo\n// Render is a function\ntype Shape struct { Size int }\nfunc (s Shape) Render() string { return "ok" }\nfunc main() { Render(); println(42) }', [
      ['package', 'keyword'], ['// Render is a function', 'comment'], ['Shape', 'type'], ['Size', 'property'], ['int', 'type'], ['Render', 'function', 1], ['Render', 'function', 2], ['"ok"', 'string'], ['42', 'number'],
    ]],
    ['Sample.java', '@Deprecated\nclass Shape {\n  // render is a method\n  public String render(int size) { return "ok"; }\n  int value = 42;\n}', [
      ['Deprecated', 'annotation'], ['class', 'keyword'], ['Shape', 'type'], ['// render is a method', 'comment'], ['String', 'type'], ['render', 'function', 1], ['"ok"', 'string'], ['42', 'number'],
    ]],
    ['sample.py', '@dataclass(frozen=True)\nclass Shape:\n    """render is documented here"""\n    size: int = 42\n    # render is a method\n    def render(self, values: list[Shape] | None) -> str:\n        return f"value: {self.size + 1}"\nrender()\n', [
      ['dataclass', 'annotation'], ['True', 'keyword'], ['class', 'keyword', 1], ['Shape', 'type'], ['"""render is documented here"""', 'string'], ['int', 'type'], ['42', 'number'], ['# render is a method', 'comment'], ['render', 'function', 2], ['list', 'type'], ['Shape', 'type', 1], ['None', 'keyword'], ['str', 'type'], ['value:', 'string'], ['size', 'property', 1], ['1', 'number'], ['render', 'function', 3],
    ]],
    ['sample.js', '// render is a function\nclass Shape {}\nfunction render(value) { return `size: ${value.size + 42}`; }\nrender("ok");', [
      ['// render is a function', 'comment'], ['class', 'keyword'], ['Shape', 'type'], ['function', 'keyword', 1], ['render', 'function', 1], ['size:', 'string'], ['size', 'property', 1], ['42', 'number'], ['render', 'function', 2], ['"ok"', 'string'],
    ]],
    ['sample.ts', 'interface Shape { size: number }\n// render is a function\nfunction render(shape: Shape): string { return "ok"; }\nconst value = 42; render({ size: value });', [
      ['interface', 'keyword'], ['Shape', 'type'], ['size', 'property'], ['number', 'type'], ['// render is a function', 'comment'], ['render', 'function', 1], ['Shape', 'type', 1], ['string', 'type'], ['"ok"', 'string'], ['42', 'number'], ['render', 'function', 2],
    ]],
  ];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: samples.map(item => item[0]) }) });
    if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: url.searchParams.get('path'), version: 'sample', text: samples.find(item => item[0] === url.searchParams.get('path'))[1] }) });
    return null;
  }));
  const palette = new Map();
  for (const [path, text, tokens] of samples) {
    await ui.click(path);
    assert.equal(ui.editor().state.doc.toString(), text);
    assert.equal(ui.container.querySelector('.cm-content').getAttribute('aria-readonly'), 'true');
    for (const [token, role, occurrence = 0] of tokens) {
      let offset = -1;
      for (let n = 0; n <= occurrence; n++) offset = text.indexOf(token, offset + 1);
      assert.notEqual(offset, -1, `${path}: ${token}`);
      const dom = ui.editor().domAtPos(offset + Math.floor(token.length / 2));
      const element = dom.node.nodeType === 3 ? dom.node.parentElement : dom.node;
      assert.ok(element.classList.contains('jb-syntax-' + role), `${path}: ${token} should be ${role}, got ${element.className}`);
      const color = ui.dom.window.getComputedStyle(element).color;
      assert.notEqual(color, ui.dom.window.getComputedStyle(ui.container.querySelector('.cm-editor')).color, `${path}: ${role} needs its own foreground`);
      if (palette.has(role)) assert.equal(color, palette.get(role), `${path}: consistent ${role} color`);
      palette.set(role, color);
    }
    assert.equal(ui.container.querySelector('.jb-source-panel button'), null);
  }
  const coreRoles = ['keyword', 'function', 'string', 'comment', 'number'];
  assert.equal(new Set(coreRoles.map(role => palette.get(role))).size, coreRoles.length, 'core syntax categories use distinct host tokens');
});

test('host theme changes preserve source position and reach code, menus and Git diffs', async context => {
  const ui = await panel(context, server());
  await ui.click('src'); await ui.click('main.ts');
  const view = ui.editor();
  const caret = source['src/main.ts'].indexOf('render');
  await ui.caret(caret);
  // JSDOM cannot resolve var() inside background shorthands; inspect their CSS declarations.
  const colors = (element, selector) => {
    const style = ui.dom.window.getComputedStyle(element);
    if (!selector) return { background: style.backgroundColor, foreground: style.color };
    assert.ok(element.matches(selector));
    const rule = [...ui.dom.window.document.styleSheets].flatMap(sheet => [...sheet.cssRules]).find(rule => rule.selectorText === selector);
    assert.ok(rule, selector);
    return { background: rule.style.background, foreground: style.color };
  };
  const output = {
    panel: colors(ui.container.querySelector('.jb-root'), '.jb-root'),
    editor: colors(ui.container.querySelector('.cm-editor')),
    gutter: colors(ui.container.querySelector('.cm-gutters')),
  };
  ui.dom.window.document.body.setAttribute('data-ds-dark-theme', '');
  ui.dom.window.document.body.style.setProperty('--dsw-alias-state-business-primary', 'rebeccapurple');
  assert.equal(ui.editor(), view); assert.equal(view.state.selection.main.head, caret);
  assert.equal(view.state.doc.toString(), source['src/main.ts']);
  await ui.key('F10', { shiftKey: true });
  const menu = ui.dom.window.document.querySelector('[role=menu]');
  assert.equal(menu.parentElement, ui.dom.window.document.body);
  output.menu = colors(menu, '.jb-editor-popup');
  await act(async () => menu.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
  await ui.menu(ui.container.querySelector('.cm-content'), 'files.diff');
  output.added = colors(ui.container.querySelector('.jb-dline-add .jb-dline-text'), '.jb-dline-add .jb-dline-text');
  output.deleted = colors(ui.container.querySelector('.jb-dline-del .jb-dline-text'), '.jb-dline-del .jb-dline-text');
  ui.dom.window.document.body.removeAttribute('data-ds-dark-theme');
  assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/theme.expected.json', import.meta.url), 'utf8')));
});

test('focused and unfocused source selections use document selection colors instead of the default light palette', async context => {
 const ui = await panel(context, server());
 await ui.click('src'); await ui.click('main.ts');
 const view = ui.editor();
 // JSDOM has no selection rectangles; use the real layer structure to inspect the CSS cascade.
 const layer = ui.container.querySelector('.cm-selectionLayer') ?? ui.dom.window.document.createElement('div');
 layer.className = 'cm-selectionLayer';
 if (!layer.parentElement) view.scrollDOM.append(layer);
 const marker = ui.dom.window.document.createElement('div'); marker.className = 'cm-selectionBackground'; layer.append(marker);
 const snapshot = {};
 for (const theme of ['dark', 'light']) {
  if (theme === 'dark') ui.dom.window.document.body.setAttribute('data-ds-dark-theme', '');
  else ui.dom.window.document.body.removeAttribute('data-ds-dark-theme');
  await act(async () => view.focus());
  snapshot[theme] = { focused: ui.dom.window.getComputedStyle(marker).backgroundColor };
  assert.equal(snapshot[theme].focused, 'var(--dsw-alias-bg-document-selection)');
  await act(async () => ui.container.querySelector('input[type=search]').focus());
  snapshot[theme].unfocused = ui.dom.window.getComputedStyle(marker).backgroundColor;
  assert.equal(snapshot[theme].unfocused, 'var(--dsw-alias-bg-document-selection)');
 }
 assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/source-selection.expected.json', import.meta.url), 'utf8')));
});

test('gutter breakpoints and debug shortcuts launch, step and disconnect through the workspace API', async context => {
  const actions = [];
  let active = false;
  let session = { id: 'debug-1', name: 'Launch JS', request: 'launch', state: 'paused', revision: 1, breakpoints: [{ path: 'src/main.ts', line: 1, verified: true }], frames: [{ id: 7, path: 'src/main.ts', name: 'main', line: 1, column: 1 }], scopes: [], output: 'ready\n' };
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.debug.configurations') return Promise.resolve({ ok: true, json: async () => ({ configurations: [{ name: 'Launch JS', request: 'launch' }, { name: 'Attach JS', request: 'attach' }] }) });
    if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => active ? session : { id: null, state: 'idle' } });
    if (url.pathname === '/api/git.debug.action') {
      const body = JSON.parse(options.body); actions.push(body);
      if (body.action === 'start') active = true;
      if (body.action === 'stop') active = false;
      if (body.action === 'next') session = { ...session, state: 'running', revision: 2, frames: [], scopes: [] };
      if (body.action === 'stop') session = { ...session, state: 'ended', revision: 3, frames: [], scopes: [] };
      if (body.action === 'start' && body.name === 'Attach JS') session = { ...session, state: 'running', revision: 4, request: 'attach', name: 'Attach JS' };
      return Promise.resolve({ ok: true, json: async () => session });
    }
  }));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(0);
  await ui.key('F9');
  assert.equal(ui.container.querySelectorAll('.jb-breakpoint-enabled').length, 1);
  const marked = () => ui.container.querySelector('.cm-line.jb-breakpoint-line');
  assert.equal(marked().textContent, ui.editor().state.doc.line(1).text);
  const tint = ui.dom.window.getComputedStyle(marked()).getPropertyValue('--jb-breakpoint-tint');
  assert.match(tint, /--dsw-alias-file-diff-deleted-marker\) 18%,\s*transparent/);
  await ui.key('F9');
  assert.equal(marked(), null);
  await ui.key('F9');
  await ui.key('F5');
  assert.deepEqual(actions[0].breakpoints, { 'src/main.ts': [1] });
  assert.equal(actions[0].name, 'Launch JS');
  assert.ok(ui.container.querySelector('.jb-debug-line'));
  assert.ok(marked().classList.contains('jb-debug-line'));
  assert.ok(ui.container.querySelector('.jb-breakpoint-verified'));
  assert.ok(ui.container.querySelector('.jb-debug-pane').textContent.includes('调用栈'));
  assert.deepEqual({
    name: ui.container.querySelector('.jb-debug-name').textContent,
    state: ui.container.querySelector('.jb-debug-heading>span:last-child').textContent,
    frame: ui.container.querySelector('[role=option][aria-selected=true]').getAttribute('aria-label'),
    links: ui.container.querySelectorAll('.jb-debug-pane a').length,
    marker: ui.container.querySelector('.jb-breakpoint-enabled').textContent,
    executionLine: Boolean(ui.container.querySelector('.jb-debug-line')),
  }, JSON.parse(readFileSync(new URL('./fixtures/debug.expected.json', import.meta.url), 'utf8')));
  await ui.key('F8'); assert.equal(actions.filter(row => !['scopes', 'variables'].includes(row.action)).at(-1).action, 'next');
  await ui.key('F5', { shiftKey: true }); assert.equal(actions.at(-1).action, 'stop');
  await ui.menu(ui.container.querySelector('.cm-content'), 'debug.attach');
  assert.equal(actions.at(-1).name, 'Attach JS');
  assert.equal(ui.container.querySelector('.jb-debug-line'), null);
  assert.ok(marked());
});

test('stack selection previews source and variables, survives output, and resets only for a new pause', async context => {
 const calls = [], reads = [];
 let resolvePoll, resolveCaller, callerPending = true;
 let session = { id: 'stack-1', name: 'Python', state: 'paused', revision: 1, pauseId: 1, breakpoints: [],
  frames: [{ id: 7, name: 'main', path: 'src/main.ts', line: 1, column: 1 }, { id: 8, name: 'caller', path: 'src/lib.ts', line: 1, column: 1 }, { id: 9, name: 'system', path: null, line: 1, column: 1 }],
  scopes: [{ name: 'Locals', variablesReference: 70 }], output: '' };
 let statuses = 0;
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.source') reads.push(url.searchParams.get('path'));
  if (url.pathname === '/api/git.debug.status') {
   statuses++;
   if (statuses > 1) return new Promise(resolve => { resolvePoll = data => resolve({ ok: true, json: async () => data }); });
   return Promise.resolve({ ok: true, json: async () => session });
  }
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); calls.push(body);
   if (body.action === 'scopes') {
    if (body.frameId === 8 && callerPending) return new Promise(resolve => { resolveCaller = () => resolve({ ok: true, json: async () => ({ scopes: [{ name: 'Locals', variablesReference: 80 }] }) }); });
    return Promise.resolve({ ok: true, json: async () => ({ scopes: [{ name: 'Locals', variablesReference: body.frameId * 10 }] }) });
   }
   if (body.action === 'variables') return Promise.resolve({ ok: true, json: async () => ({ variables: [{ name: 'value', value: String(body.reference), variablesReference: 0 }] }) });
   if (body.action === 'next') session = { ...session, revision: 3, pauseId: 2 };
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 const list = () => ui.container.querySelector('[role=listbox]');
 const rows = () => [...ui.container.querySelectorAll('.jb-stack-frame')];
 const selected = () => ui.container.querySelector('.jb-stack-frame[aria-selected=true]');
 const press = async (key, options = {}) => act(async () => list().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })));
 assert.ok(selected().textContent.includes('main')); assert.ok(ui.container.querySelector('.jb-debug-variables').textContent.includes('value: 70'));
 await act(async () => rows()[1].click());
 assert.ok(resolveCaller); assert.equal(ui.dom.window.document.activeElement, list());
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/lib.ts');
 assert.ok(ui.container.querySelector('.jb-debug-frame-line'));
 assert.equal(ui.container.querySelector('.jb-debug-current'), null);
 const readsBeforeExternal = reads.length;
 await press('End');
 assert.ok(selected().textContent.includes('system'));
 assert.ok(ui.container.querySelector('.jb-debug-variables').textContent.includes('value: 90'));
 assert.equal(reads.length, readsBeforeExternal);
 await act(async () => resolveCaller()); callerPending = false;
 assert.ok(ui.container.querySelector('.jb-debug-variables').textContent.includes('value: 90'), 'late scopes from a different frame are discarded');
 await press('Home'); await press('ArrowDown');
 assert.ok(selected().textContent.includes('caller'));
 assert.ok(ui.container.querySelector('.jb-debug-variables').textContent.includes('value: 80'));
 const variablesBeforeOutput = calls.filter(call => call.action === 'variables').length;
 await act(async () => resolvePoll({ ...session, revision: 2, output: 'background output\n' }));
 assert.ok(selected().textContent.includes('caller'));
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/lib.ts');
 assert.equal(calls.filter(call => call.action === 'variables').length, variablesBeforeOutput);
 await press('Enter');
 assert.equal(ui.dom.window.document.activeElement, ui.container.querySelector('.cm-content'));
 await act(async () => rows()[1].click()); await press('F8');
 assert.ok(calls.some(call => call.action === 'next'));
 assert.ok(selected().textContent.includes('main'), 'a new pause resets to the execution frame even when frame IDs are reused');
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/main.ts');
 await ui.menu(rows()[1], 'files.read');
 assert.equal(ui.dom.window.document.activeElement, ui.container.querySelector('.cm-content'));
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/lib.ts');
 await press('ArrowUp');
 assert.ok(selected().textContent.includes('main'));
 await press('F10', { shiftKey: true });
 const menu = ui.dom.window.document.querySelector('[role=menu]');
 assert.ok(menu.textContent.includes('继续运行')); assert.ok(menu.textContent.includes('单步跳过'));
 assert.equal(menu.parentElement, ui.dom.window.document.body);
 await act(async () => menu.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
 assert.equal(ui.dom.window.document.querySelector('[role=menu]'), null);
});

test('current-file launch and the Enter-submitted attach prompt do not require project configuration', async context => {
 const actions = [], paths = [];
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.configurations') {
   paths.push(url.searchParams.get('path'));
   return Promise.resolve({ ok: true, json: async () => ({ configurations: [{ name: 'src/main.ts', language: 'typescript', request: 'launch', currentFile: 'src/main.ts' }] }) });
  }
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); actions.push(body);
   return Promise.resolve({ ok: true, json: async () => ({ id: 'temporary', name: body.name ?? 'Attach', state: 'ended', revision: actions.length, frames: [], scopes: [] }) });
  }
 }));
 await ui.click('src'); await ui.click('main.ts'); await ui.caret(0);
 await ui.key('F9'); await ui.key('F5');
 assert.equal(actions[0].currentFile, 'src/main.ts');
 assert.deepEqual(actions[0].breakpoints, { 'src/main.ts': [1] });
 await ui.menu(ui.container.querySelector('.cm-content'), 'debug.attach');
 const dialog = ui.dom.window.document.querySelector('[role=dialog]');
 assert.ok(dialog); assert.equal(dialog.querySelectorAll('button').length, 0);
 assert.deepEqual({ title: dialog.getAttribute('aria-label'), labels: [...dialog.querySelectorAll('label')].map(label => label.firstChild.textContent),
  help: [...dialog.querySelectorAll('small')].map(node => node.textContent), buttons: dialog.querySelectorAll('button').length },
  JSON.parse(readFileSync(new URL('./fixtures/debug-attach.expected.json', import.meta.url), 'utf8')));
 const input = dialog.querySelector('input'); input.value = '65536';
 await act(async () => input.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
 assert.ok(dialog.querySelector('[role=alert]')); assert.equal(actions.length, 1);
 input.value = '9229';
 await act(async () => input.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
 assert.deepEqual(actions[1].attach, { language: 'javascript', kind: 'port', value: 9229 });
 assert.equal(ui.dom.window.document.querySelector('[role=dialog]'), null);
 assert.deepEqual(paths, ['src/main.ts', 'src/main.ts']);
 await ui.menu(ui.container.querySelector('.cm-content'), 'debug.attach');
 await act(async () => ui.dom.window.document.querySelector('input[name=target]').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
 assert.equal(ui.dom.window.document.querySelector('[role=dialog]'), null);
 assert.equal(actions.length, 2);
});

test('debug toolbar stays visible before launch and exposes state-appropriate controls after program exit', async context => {
 const actions = [];
 let session = null;
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.configurations') return Promise.resolve({ ok: true, json: async () => ({ configurations: [{ name: 'Demo', request: 'launch' }] }) });
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session ?? { id: null, state: 'idle' } });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); actions.push(body);
   if (body.action === 'start') session = { id: 'toolbar-' + actions.length, name: 'Demo', state: 'paused', revision: actions.length, pauseId: 1,
    frames: [{ id: 7, path: 'src/main.ts', name: 'main', line: 1, column: 1 }], scopes: [], breakpoints: [] };
   else if (body.action === 'continue') session = { ...session, state: 'running', revision: actions.length, frames: [] };
   else if (body.action === 'pause') session = { ...session, state: 'paused', revision: actions.length, pauseId: 2, frames: [{ id: 7, path: 'src/main.ts', name: 'main', line: 1, column: 1 }] };
   else if (body.action === 'stop') session = { ...session, state: 'ended', revision: actions.length, frames: [], output: 'finished\n' };
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 await ui.click('src'); await ui.click('main.ts');
 const button = action => ui.container.querySelector(`.jb-debug-toolbar [data-action=${action}]`);
 const snapshot = () => [...ui.container.querySelectorAll('.jb-debug-toolbar button')].map(node => ({ action: node.dataset.action, label: node.getAttribute('aria-label'), disabled: node.disabled }));
 const result = { idle: snapshot(), groups: [...ui.container.querySelectorAll('.jb-debug-action-group')].map(group => group.getAttribute('aria-label')),
  steppingIcons: Object.fromEntries(['next', 'stepIn', 'stepOut'].map(action => [action, [...button(action).querySelectorAll('svg path')].map(path => path.getAttribute('d'))])) };
 assert.ok(ui.container.querySelector('[role=toolbar]'));
 assert.ok(ui.container.querySelector('.jb-debug-hint').textContent.includes('断点'));
 await act(async () => button('run').click());
 assert.equal(actions.at(-1).action, 'start'); result.paused = snapshot();
 assert.equal(button('run').textContent, '继续运行');
 assert.equal(button('next').title, '单步跳过 · F8\nStep Over：执行当前行，不进入被调用函数');
 await act(async () => button('run').click());
 result.running = snapshot(); assert.equal(actions.at(-1).action, 'continue');
 assert.equal(button('pause').disabled, false); assert.equal(button('next').disabled, true);
 await act(async () => button('pause').click());
 assert.equal(actions.at(-1).action, 'pause');
 await act(async () => button('stop').click());
 result.ended = snapshot();
 assert.equal(button('run').disabled, false); assert.equal(button('next').disabled, true);
 assert.ok(ui.container.querySelector('.jb-debug-pane').textContent.includes('finished'));
 const count = actions.length;
 await ui.key('F8'); await ui.key('F7');
 assert.equal(actions.length, count, 'ended sessions do not receive further step requests');
 assert.deepEqual(result, JSON.parse(readFileSync(new URL('./fixtures/debug-toolbar.expected.json', import.meta.url), 'utf8')));
 await act(async () => button('run').click());
 assert.equal(actions.at(-1).action, 'start');
});

test('debug output displays each received update without splitting the text', async context => {
 const initial = { id: 'output', name: 'Program', state: 'running', revision: 1, waitForRevision: true, output: 'Ready\n', frames: [], scopes: [] };
 const first = Promise.withResolvers(), next = Promise.withResolvers(), last = Promise.withResolvers();
 const response = data => ({ ok: true, json: async () => data });
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname !== '/api/git.debug.status') return;
  if (!url.searchParams.has('after')) return Promise.resolve(response(initial));
  const after = url.searchParams.get('after');
  requests.push(after);
  if (after === '1') return first.promise;
  next.resolve();
  return last.promise;
 }));
 assert.deepEqual(requests, ['1']);
 const partial = initial.output + '北港分馆📚';
 await act(async () => first.resolve(response({ ...initial, revision: 2, output: partial })));
 const output = ui.container.querySelector('.jb-debug-output pre');
 assert.equal(output.textContent, partial);
 await act(async () => { await next.promise; });
 assert.deepEqual(requests, ['1', '2']);
 const result = partial + '周日开放时间为09:00至17:00。\n';
 await act(async () => last.resolve(response({ ...initial, revision: 3, state: 'ended', output: result })));
 assert.equal(output.textContent, result);
});

test('program output folds complete labeled JSON and keeps the original stream available', async context => {
 const initialOutput = 'Debugger attached.\nplain [1] of 2\ninvalid {"x":,}\n材料 {\n  "history": [\n    {"role":"user","text":"a } [ <script>"}\n';
 const completedOutput = initialOutput + '  ],\n  "id": 9007199254740993,\n  "id": 1,\n  "active": true,\n  "empty": null\n}\n[1,2]\n';
 const first = Promise.withResolvers(), second = Promise.withResolvers(), polling = Promise.withResolvers();
 const base = { id: 'structured-output', name: 'Program', state: 'running', waitForRevision: true, frames: [], scopes: [] };
 const ui = await panel(context, server(url => {
  if (url.pathname !== '/api/git.debug.status') return;
  const after = url.searchParams.get('after');
  if (after === '1') return first.promise;
  if (after === '2') { polling.resolve(); return second.promise; }
  return Response.json({ ...base, revision: 1, output: initialOutput });
 }));
 const output = ui.container.querySelector('.jb-debug-output');
 assert.equal(output.querySelector('pre').textContent, initialOutput);
 assert.equal(output.querySelector('.jb-debug-json-record'), null);
 await act(async () => {
  first.resolve(Response.json({ ...base, revision: 2, output: completedOutput }));
  await polling.promise;
 });
 const [object, array] = output.querySelectorAll('.jb-debug-json-record');
 assert.ok(object);
 assert.ok(array);
 assert.match(object.querySelector('summary').textContent, /材料/);
 assert.equal(output.querySelector('pre').textContent, 'Debugger attached.\nplain [1] of 2\ninvalid {"x":,}\n');
 assert.deepEqual([...object.querySelectorAll('[data-json-kind=number]')].map(node => node.textContent), ['9007199254740993', '1']);
 assert.deepEqual([...object.querySelectorAll('[data-json-kind=keyword]')].map(node => node.textContent), ['true', 'null']);
 const history = [...object.querySelectorAll('summary')].find(row => row.textContent.includes('"history"'));
 assert.equal(history.parentElement.open, false);
 await act(async () => {
  history.click();
  history.parentElement.dispatchEvent(new ui.dom.window.Event('toggle'));
 });
 assert.equal(history.parentElement.open, true);
 const entry = history.parentElement.querySelector('details');
 await act(async () => {
  entry.querySelector('summary').click();
  entry.dispatchEvent(new ui.dom.window.Event('toggle'));
 });
 assert.match(entry.textContent, /<script>/);
 assert.equal(entry.querySelector('script'), null);
 const finalOutput = completedOutput + '北港分馆📚';
 await act(async () => second.resolve(Response.json({ ...base, revision: 3, state: 'ended', output: finalOutput })));
 assert.equal(output.querySelector('.jb-debug-json-record'), object);
 assert.equal(history.parentElement.open, true);
 assert.equal([...output.querySelectorAll('pre')].at(-1).textContent, '北港分馆📚');
 const raw = output.querySelector('.jb-debug-output-raw');
 await act(async () => raw.click());
 assert.equal(output.open, true);
 assert.equal(raw.getAttribute('aria-pressed'), 'true');
 assert.equal(output.querySelector('pre').textContent, finalOutput);
 await act(async () => raw.click());
 assert.equal(output.querySelectorAll('.jb-debug-json-record').length, 2);
});

test('the three stepping buttons dispatch different DAP commands', async context => {
 const calls = [];
 let session = { id: 'steps', name: 'Python', state: 'paused', revision: 1, pauseId: 1, frames: [{ id: 7, name: 'main', path: 'src/main.ts', line: 1, column: 1 }], scopes: [], breakpoints: [] };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session });
  if (url.pathname === '/api/git.debug.action') {
   calls.push(JSON.parse(options.body).action);
   session = { ...session, revision: session.revision + 1, pauseId: session.pauseId + 1 };
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 for (const action of ['next', 'stepIn', 'stepOut']) {
  const button = ui.container.querySelector(`.jb-debug-toolbar [data-action=${action}]`);
  assert.equal(button.disabled, false);
  await act(async () => button.click());
 }
 assert.deepEqual(calls, ['next', 'stepIn', 'stepOut']);
});

test('a program ending before a step request is reconciled as ended without a false failure', async context => {
 let ended = false, statusReads = 0;
 const calls = [];
 const live = { id: 'exit-race', name: 'Python', state: 'paused', revision: 1, pauseId: 1, frames: [{ id: 7, name: 'main', path: 'src/main.ts', line: 1, column: 1 }], scopes: [], breakpoints: [] };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') {
   statusReads++;
   if (ended) return Promise.resolve({ ok: true, json: async () => ({ ...live, state: 'ended', revision: 2, frames: [], output: 'normal exit\n' }) });
   if (statusReads > 1) return new Promise(() => {});
   return Promise.resolve({ ok: true, json: async () => live });
  }
  if (url.pathname === '/api/git.debug.action') {
   calls.push(JSON.parse(options.body)); ended = true;
   return Promise.resolve({ ok: false, json: async () => ({ error: 'debug session has ended', code: 'DEBUG_SESSION_ENDED' }) });
  }
 }));
 await act(async () => ui.container.querySelector('.jb-debug-toolbar [data-action=next]').click());
 assert.equal(calls[0].action, 'next');
 assert.equal(ui.container.querySelector('.jb-debug-heading>span:last-child').textContent, '已结束');
 assert.equal(ui.container.querySelector('.jb-debug-pane [role=alert]'), null);
 assert.ok(ui.container.querySelector('.jb-debug-pane').textContent.includes('normal exit'));
 assert.equal(ui.container.querySelector('.jb-debug-toolbar [data-action=run]').disabled, false);
});

test('bottom tool switching preserves the editor, selected frame and expanded variables', async context => {
 const calls = [];
 const session = { id: 'layout', name: 'examples/06-job-coordination/user_code/base_job_coordination/main.py', state: 'paused', revision: 1, pauseId: 1,
  frames: [{ id: 1, name: 'main', path: 'src/main.ts', line: 1, column: 1 }, { id: 2, name: '<module>', path: 'src/lib.ts', line: 1, column: 1 }],
  scopes: [{ name: 'Locals', variablesReference: 10 }], output: 'Ready\n' };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); calls.push(body);
   if (body.action === 'scopes') return Promise.resolve({ ok: true, json: async () => ({ scopes: session.scopes }) });
   if (body.action === 'variables') return Promise.resolve({ ok: true, json: async () => ({ variables: body.reference === 10
    ? [{ name: 'service', type: 'InspectionService', value: '<InspectionService>', variablesReference: 11 }, { name: 'count', type: 'int', value: '3', variablesReference: 0 }, { name: 'message', type: 'str', value: "'ready'", variablesReference: 0 }]
    : [{ name: 'enabled', type: 'bool', value: 'True', variablesReference: 0 }] }) });
   throw new Error('Docking must not execute a debugger action: ' + body.action);
  }
 }));
 assert.equal(ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool, 'debug');
 assert.equal(ui.container.querySelector('.jb-debug-name').textContent, 'main.py');
 assert.equal(ui.container.querySelector('.jb-debug-name').title, session.name);
 await act(async () => ui.container.querySelectorAll('.jb-stack-frame')[1].click());
 const service = [...ui.container.querySelectorAll('.jb-variable-list details')].find(node => node.querySelector('.jb-variable-name')?.textContent === 'service');
 assert.ok(service); assert.equal(service.open, false);
 await act(async () => { service.open = true; service.dispatchEvent(new ui.dom.window.Event('toggle')); });
 assert.equal(ui.container.querySelector('.jb-variable-value[data-kind=constant]').textContent, 'True');
 await ui.caret(8);
 const editor = ui.editor(), variableReads = calls.filter(call => call.action === 'variables').length;
 const output = { activeTool: ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool, name: ui.container.querySelector('.jb-debug-name').textContent,
  location: ui.container.querySelector('.jb-stack-location-file').textContent,
  sections: [...ui.container.querySelectorAll('.jb-debug-section>summary')].map(node => node.textContent),
  variables: [...ui.container.querySelectorAll('.jb-variable-leaf .jb-variable-row')].map(node => ({ name: node.querySelector('.jb-variable-name').textContent, type: node.querySelector('.jb-variable-type').textContent, value: node.querySelector('.jb-variable-value').textContent, kind: node.querySelector('.jb-variable-value').dataset.kind })) };
 assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/debug-layout.expected.json', import.meta.url), 'utf8')));
 const path = ui.container.querySelector('.jb-stack-path');
 await act(async () => { path.open = true; });
 assert.equal(path.querySelector('div').textContent, 'src/lib.ts');
 await ui.click('tabs.log');
 assert.equal(ui.container.querySelector('[data-tool=debug].jb-tool-panel').hidden, true);
 await ui.click('debug.title');
 assert.equal(ui.editor(), editor); assert.equal(ui.editor().state.selection.main.head, 8);
 assert.equal(ui.container.querySelector('.jb-stack-frame[aria-selected=true]').textContent, '<module>lib.ts:1');
 assert.equal(ui.container.querySelector('.jb-variable-list details'), service); assert.equal(service.open, true);
 assert.equal(path.open, true);
 assert.equal(calls.filter(call => call.action === 'variables').length, variableReads);
 assert.equal(ui.container.querySelectorAll('.jb-tools-window:not([hidden])').length, 1);
});

test('shared tool height remains usable when storage is unavailable and old debug docking is ignored', async context => {
 const ui = await panel(context, server(), { dock: 'floating' });
 assert.equal(ui.container.querySelector('.jb-debug-dock'), null);
 await ui.click('src'); await ui.click('main.ts');
 const editor = ui.editor();
 Object.defineProperty(ui.dom.window, 'localStorage', { get() { throw new ui.dom.window.DOMException('Storage blocked', 'SecurityError'); } });
 await ui.click('tabs.changes');
 const divider = ui.container.querySelector('.jb-tools-divider');
 await act(async () => divider.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
 assert.equal(ui.container.querySelector('.jb-tools-window').style.height, '270px');
 assert.equal(ui.container.querySelector('.jb-tools-notice').textContent, '尺寸已调整，但浏览器存储不可用，仅对本次面板生效');
 assert.equal(ui.editor(), editor);
});

test('Markdown previews render metadata, document structure and fenced syntax while retaining the original source', async context => {
 const metadata = '---\r\ntitle: 示例项目\r\ntags: [Python, SSE]\r\nkind: concept\r\nsource: src/main.ts:2\r\nnote: "<img src=x>"\r\n---\r\n\r\n';
 const markdown = metadata + '# 项目说明\n\n**重点** 与 *说明*，以及 `value`。\n\n> 注意配置\n\n- [x] 已完成\n- [ ] 待处理\n\n| 文件 | 用途 |\n| --- | --- |\n| main.ts | 入口 |\n\n[阅读代码](src/main.ts) · [子文档](docs/guide.md#章节) · [章节](#项目说明)\n\n```python\ndef render():\n    return "ready"\n```\n\n```unknown\n<script>literal</script>\n```';
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: ['README.md', 'docs/guide.md', ...Object.keys(source)] }) });
  if (url.pathname === '/api/git.source' && url.searchParams.get('path').endsWith('.md')) return Promise.resolve({ ok: true, json: async () => ({ path: url.searchParams.get('path'), text: url.searchParams.get('path') === 'README.md' ? markdown : '# 章节\n\n说明', version: 'docs-v1' }) });
 }, requests));
 await ui.click('README.md');
 const article = () => ui.container.querySelector('.jb-document');
 const view = ui.editor();
 assert.equal(ui.container.querySelector('.jb-sourcebody').hidden, true);
 assert.equal(ui.dom.window.document.activeElement, article());
 const header = article().querySelector('.jb-document-metadata');
 assert.equal(header.querySelector('h1').textContent, '示例项目');
 assert.deepEqual([...header.querySelectorAll('.jb-card-tag')].map(node => node.textContent), ['Python', 'SSE']);
 assert.deepEqual([...header.querySelectorAll('dt,dd')].map(node => node.textContent), ['类型', 'concept', '来源', 'src/main.ts:2', 'note', '<img src=x>']);
 assert.equal(header.querySelector('img'), null);
 assert.ok(view.state.doc.toString().startsWith(metadata.replaceAll('\r\n', '\n')));
 assert.equal(article().querySelector('pre .jb-syntax-keyword').textContent, 'def');
 assert.equal(article().querySelector('pre .jb-syntax-function').textContent, 'render');
 assert.equal(article().querySelectorAll('pre')[1].textContent, '<script>literal</script>');
 const snapshot = { heading: article().querySelector('.jb-document-body h1').textContent, strong: article().querySelector('strong').textContent, emphasis: article().querySelector('em').textContent,
  inlineCode: article().querySelector('p code').textContent, quote: article().querySelector('blockquote').textContent.trim(),
  tasks: [...article().querySelectorAll('.jb-document-checkbox')].map(node => node.textContent), table: [...article().querySelectorAll('th,td')].map(node => node.textContent),
  code: { keyword: article().querySelector('.jb-syntax-keyword').textContent, color: ui.dom.window.getComputedStyle(article().querySelector('.jb-syntax-keyword')).color },
  status: ui.container.querySelector('.jb-editor-status').textContent };
 assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/document.expected.json', import.meta.url), 'utf8')));
 article().scrollTop = 180;
 await act(async () => [...article().querySelectorAll('a')].find(node => node.textContent === '阅读代码').click());
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/main.ts');
 await ui.key('[', { ctrlKey: true });
 assert.equal(article().scrollTop, 180);
 await ui.click('document.source'); await ui.caret(markdown.indexOf('value'));
 assert.equal(ui.editor(), view); assert.equal(ui.container.querySelector('.jb-document-seat').hidden, true);
 assert.ok(ui.container.querySelector('.jb-markdown-heading'));
 assert.ok(ui.container.querySelector('.jb-markdown-strong'));
 assert.ok(ui.container.querySelector('.jb-markdown-emphasis'));
 assert.ok(ui.container.querySelector('.jb-markdown-code'));
 assert.ok(ui.container.querySelector('.jb-markdown-url'));
 const caret = ui.editor().state.selection.main.head;
 await ui.click('src'); await ui.click('main.ts');
 await act(async () => ui.container.querySelector('[role=tab][aria-label="README.md"]').click());
 assert.equal(ui.container.querySelector('.jb-document-seat').hidden, true);
 assert.equal(ui.editor().state.selection.main.head, caret);
 await ui.click('document.preview');
 assert.equal(article().scrollTop, 180);
 const ids = [];
 const originalScroll = ui.dom.window.HTMLElement.prototype.scrollIntoView;
 ui.dom.window.HTMLElement.prototype.scrollIntoView = function () { ids.push(this.id); };
 await act(async () => [...article().querySelectorAll('a')].find(node => node.textContent === '子文档').click());
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'docs/guide.md');
 assert.ok(ids.includes('jb-doc-章节'));
 ui.dom.window.HTMLElement.prototype.scrollIntoView = originalScroll;
 assert.equal(requests.filter(row => row.name === '/api/git.definition').length, 0);
});

test('documents omit active HTML, prevent image requests and keep local links within the workspace', async context => {
 const text = '# 安全文档\n\n<script>window.bad = true</script>\n\n<img src="https://example.test/track" onerror="bad()">\n\n![示意图](https://example.test/image.png)\n\n[运行脚本](javascript:alert%281%29) [外链](https://example.test/docs) [越界](../../private.md)\n';
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: ['README.md'] }) });
  if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: 'README.md', version: 'doc', text }) });
 }, requests));
 await ui.click('README.md');
 const article = ui.container.querySelector('.jb-document');
 assert.equal(article.querySelector('script,img,iframe,style,svg,input'), null);
 assert.equal(article.querySelector('[onerror],[onclick]'), null);
 assert.equal(ui.dom.window.bad, undefined);
 assert.equal(article.querySelector('[href^="javascript:"]'), null);
 assert.equal(article.querySelector('.jb-document-image').textContent, '图片：示意图');
 const external = article.querySelector('[href="https://example.test/docs"]');
 assert.equal(external.target, '_blank'); assert.equal(external.rel, 'noopener noreferrer');
 const before = requests.length;
 await act(async () => [...article.querySelectorAll('a')].find(node => node.textContent === '越界').click());
 assert.equal(ui.container.querySelector('.jb-document-error').textContent, '无法在当前工作区内打开此链接');
 assert.equal(requests.length, before);
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'README.md');
});

test('configuration and build files use parsers for JSON, YAML, TOML, INI, shell and Makefile', async context => {
 const samples = [
  ['settings.json', '{"name":"demo","count":42,"enabled":true}', [['"name"','property'],['"demo"','string'],['42','number'],['true','keyword']]],
  ['cordis.yml', '# plugins\nname: "demo"\nport: 42\nenabled: true', [['# plugins','comment'],['name','property'],['"demo"','string']]],
  ['pyproject.toml', '# project\n[project]\nname = "demo"\ncount = 42\nenabled = true', [['# project','comment'],['name','property'],['"demo"','string'],['42','number'],['true','number']]],
  ['settings.ini', '; settings\n[service]\nname=demo', [['; settings','comment'],['name','property']]],
  ['run.sh', '# entry\nif true; then\n echo "ready"\nfi', [['# entry','comment'],['if','keyword'],['"ready"','string']]],
  ['Makefile', '# build\nbuild: src\n\techo ready\n', [['# build','comment'],['build:','type']]],
 ];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: samples.map(row => row[0]) }) });
  if (url.pathname === '/api/git.source') { const row = samples.find(row => row[0] === url.searchParams.get('path')); return Promise.resolve({ ok: true, json: async () => ({ path: row[0], text: row[1], version: 'config' }) }); }
 }));
 for (const [path,text,tokens] of samples) {
  await ui.click(path);
  assert.equal(ui.editor().state.doc.toString(), text);
  assert.equal(ui.container.querySelector('.cm-content').getAttribute('aria-readonly'), 'true');
  for (const [token,role] of tokens) {
   const offset = text.indexOf(token), dom = ui.editor().domAtPos(offset + Math.floor(token.length/2));
   const element = dom.node.nodeType === 3 ? dom.node.parentElement : dom.node;
   assert.ok(element.classList.contains('jb-syntax-' + role), `${path}: ${token} should be ${role}, got ${element.className}`);
  }
 }
});

test('document line links and malformed cross-document anchors retain a usable reader', async context => {
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: ['README.md', 'guide.md'] }) });
  if (url.pathname === '/api/git.source') {
   const path = url.searchParams.get('path');
   const text = path === 'README.md' ? '# Home\n\n[源码行](guide.md#L3) [坏锚点](guide.md#%E0%A4%A) [编码越界](..%2Fprivate.md) [无效行](guide.md#L0)' : '# Guide\n\nDetails\n\n[本页源码](#L3)';
   return Promise.resolve({ ok: true, json: async () => ({ path, text, version: 'line-links' }) });
  }
 }, requests));
 await ui.click('README.md');
 const link = label => [...ui.container.querySelectorAll('.jb-document a')].find(node => node.textContent === label);
 const before = requests.filter(row => row.name === '/api/git.source').length;
 for (const label of ['编码越界', '无效行']) {
  await act(async () => link(label).click());
  assert.equal(requests.filter(row => row.name === '/api/git.source').length, before);
  assert.ok(ui.container.querySelector('.jb-document-error'));
 }
 await act(async () => link('源码行').dispatchEvent(new ui.dom.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })));
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'guide.md');
 assert.equal(ui.container.querySelector('.jb-document-seat').hidden, true);
 assert.equal(ui.editor().state.doc.lineAt(ui.editor().state.selection.main.head).number, 3);
 await ui.click('document.preview');
 await act(async () => link('本页源码').click());
 assert.equal(ui.container.querySelector('.jb-document-seat').hidden, true);
 assert.equal(ui.editor().state.doc.lineAt(ui.editor().state.selection.main.head).number, 3);
 await ui.key('[', { ctrlKey: true });
 assert.equal(ui.container.querySelector('.jb-document-seat').hidden, false);
 await act(async () => ui.container.querySelector('.jb-document').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: '[', ctrlKey: true, bubbles: true, cancelable: true })));
 await act(async () => link('坏锚点').click());
 // An explicit document destination opens its reading preview even if its source was read earlier.
 await ui.click('document.preview');
 assert.equal(ui.container.querySelector('.jb-document h1').textContent, 'Guide');
 assert.equal(ui.container.querySelector('.jb-document-error').textContent, '无法在当前工作区内打开此链接');
 assert.ok(ui.container.querySelector('.jb-document-toolbar'));
});

function paneGeometry(ui) {
 const captured = new WeakMap();
 ui.dom.window.HTMLElement.prototype.setPointerCapture = function (id) { captured.set(this, id); };
 ui.dom.window.HTMLElement.prototype.hasPointerCapture = function (id) { return captured.get(this) === id; };
 ui.dom.window.HTMLElement.prototype.releasePointerCapture = function () { captured.delete(this); };
 let narrow = false;
 ui.dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
  const root = ui.container.querySelector('.jb-code-browser');
  const value = (name, fallback) => parseFloat(root?.style.getPropertyValue('--jb-' + name)) || fallback;
  const width = narrow ? 390 : 1200, height = 800;
  let w = 0, h = 0;
  if (this.classList.contains('jb-root') || this.classList.contains('jb-code-browser') || this.classList.contains('jb-code-workspace')) { w = width; h = height; }
  if (this.classList.contains('jb-tree')) { w = narrow ? width : Math.min(value('tree-width',340),width-246); h = narrow ? value('tree-height',180) : height; }
  if (this.classList.contains('jb-pane-divider')) { w = this.getAttribute('aria-orientation') === 'vertical' ? 6 : width; h = this.getAttribute('aria-orientation') === 'horizontal' ? 6 : height; }
  return { x:0,y:0,left:0,top:0,right:w,bottom:h,width:w,height:h,toJSON(){} };
 };
 return async () => {
  narrow = true;
  ui.container.querySelector('.jb-code-workspace').style.flexDirection = 'column';
  await ui.resize();
 };
}

test('file tree and shared tool resizing preserve the editor, cancel drags and persist only committed sizes', async context => {
 const ui = await panel(context, server());
 paneGeometry(ui);
 await ui.click('src'); await ui.click('main.ts'); await ui.caret(12); await ui.resize();
 const editor = ui.editor(), root = () => ui.container.querySelector('.jb-code-browser');
 const tree = () => ui.container.querySelector('[role=separator][data-pane=tree]');
 const tools = () => ui.container.querySelector('.jb-tools-divider');
 const fire = async (node,type,x,y=0) => act(async () => node.dispatchEvent(new ui.dom.window.PointerEvent(type,{pointerId:1,isPrimary:true,button:0,clientX:x,clientY:y,bubbles:true,cancelable:true})));
 const stored = () => JSON.parse(ui.dom.window.localStorage.getItem('dsh.git-control.paneSizes') ?? '{}');
 await fire(tree(),'pointerdown',340); await fire(tree(),'pointermove',260);
 assert.equal(root().style.getPropertyValue('--jb-tree-width'),'260px');
 assert.deepEqual(stored(),{});
 await fire(tree(),'pointerup',260); assert.equal(stored().treeWidth,260);
 await ui.click('tabs.changes');
 await fire(tools(),'pointerdown',0,400); await fire(tools(),'pointermove',0,320);
 assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),null);
 await fire(tools(),'pointerup',0,320);
 assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),'340');
 await fire(tools(),'pointerdown',0,400); await fire(tools(),'pointermove',0,200); await fire(tools(),'pointercancel',0,200);
 assert.equal(ui.container.querySelector('.jb-tools-window').style.height,'340px');
 await fire(tools(),'pointerdown',0,400); await fire(tools(),'pointermove',0,300);
 await act(async () => tools().dispatchEvent(new ui.dom.window.Event('lostpointercapture',{bubbles:true})));
 assert.equal(ui.container.querySelector('.jb-tools-window').style.height,'340px');
 assert.equal(ui.editor(),editor); assert.equal(ui.editor().state.selection.main.head,12);
 await ui.reopen();
 assert.equal(root().style.getPropertyValue('--jb-tree-width'),'260px');
 assert.equal(ui.container.querySelector('.jb-tools-window').style.height,'340px');
 await ui.click('src'); await ui.click('main.ts'); await ui.resize();
 await act(async () => tree().dispatchEvent(new ui.dom.window.MouseEvent('dblclick',{bubbles:true})));
 assert.equal(stored().treeWidth,undefined);
});

test('keyboard resizing shares one tool height while narrow layouts retain independent file-tree sizing', async context => {
 const ui = await panel(context, server(), {paneSizes:{treeWidth:300}});
 const narrow = paneGeometry(ui);
 await ui.click('src'); await ui.click('main.ts'); await ui.resize();
 const tree = () => ui.container.querySelector('[role=separator][data-pane=tree]');
 const tools = () => ui.container.querySelector('.jb-tools-divider');
 const press = async (node,key,options={}) => act(async () => node.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options})));
 const stored = () => JSON.parse(ui.dom.window.localStorage.getItem('dsh.git-control.paneSizes') ?? '{}');
 await press(tree(),'ArrowRight'); assert.equal(stored().treeWidth,310);
 await press(tree(),'ArrowRight',{shiftKey:true}); assert.equal(stored().treeWidth,350);
 await press(tree(),'Home'); assert.equal(stored().treeWidth,160);
 await press(tree(),'End'); assert.equal(Number(tree().getAttribute('aria-valuenow')),Number(tree().getAttribute('aria-valuemax')));
 const editor = ui.editor();
 await ui.click('debug.title'); await press(tools(),'ArrowUp');
 assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),'270');
 await ui.click('tabs.log'); assert.equal(ui.container.querySelector('.jb-tools-window').style.height,'270px');
 await press(tools(),'End'); assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),'480');
 await press(tools(),'Home'); assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),'120');
 await press(tools(),'Enter'); assert.equal(ui.dom.window.localStorage.getItem('dsh.workbench.toolHeight'),'260');
 await narrow(); await press(tree(),'ArrowDown'); assert.equal(stored().treeHeight,190);
 assert.equal(ui.editor(),editor);
 const output = [...ui.container.querySelectorAll('[role=separator]')].map(node=>({label:node.getAttribute('aria-label'),orientation:node.getAttribute('aria-orientation'),value:node.getAttribute('aria-valuenow')}));
 assert.deepEqual(output,JSON.parse(readFileSync(new URL('./fixtures/pane-layout.expected.json',import.meta.url),'utf8')));
});

test('invalid pane preferences fall back, and unavailable storage leaves resizing usable with visible feedback', async context => {
 const ui = await panel(context,server(),{paneSizes:{treeWidth:'large',debugWidth:-1,treeHeight:1e9,debugHeight:null}});
 paneGeometry(ui); await ui.click('src');await ui.click('main.ts');await ui.resize();
 const root=ui.container.querySelector('.jb-code-browser');
 assert.equal(root.style.getPropertyValue('--jb-tree-width'),''); assert.equal(root.style.getPropertyValue('--jb-debug-width'),'');
 Object.defineProperty(ui.dom.window,'localStorage',{get(){throw new ui.dom.window.DOMException('Blocked','SecurityError');}});
 await act(async()=>ui.container.querySelector('[role=separator][data-pane=tree]').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true})));
 assert.equal(root.style.getPropertyValue('--jb-tree-width'),'350px');
 assert.equal(ui.container.querySelector('.jb-layout-notice').textContent,'尺寸已调整，但浏览器存储不可用，仅对本次面板生效');
 assert.ok(ui.editor());
 await ui.reopen();
 assert.equal(ui.container.querySelector('.jb-code-browser').style.getPropertyValue('--jb-tree-width'),'');
});

test('a single identifier click highlights case-sensitive whole-word occurrences without definition requests', async context => {
 const text = 'def decide(view):\n    return view.result\n\nruntime(decide=decide, other=decide_next)\nDecide = None\n# decide\ntext = "decide"\n';
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ok:true,json:async()=>({files:['main.py','other.py']})});
  if (url.pathname === '/api/git.source') { const path=url.searchParams.get('path');return Promise.resolve({ok:true,json:async()=>({path,text:path==='main.py'?text:'value = 1\n',version:'matches'})}); }
 },requests));
 await ui.click('main.py');
 const view=ui.editor(), content=ui.container.querySelector('.cm-content');
 const offset=text.indexOf('decide')+2;
 view.posAtCoords=()=>offset;
 // JSDOM supplies no hit-testing; retain CodeMirror's native click/selection behavior with a measured offset.
 view.posAndSideAtCoords=()=>({pos:offset,assoc:1});
 await act(async()=>content.dispatchEvent(new ui.dom.window.MouseEvent('mousedown',{button:0,detail:1,bubbles:true,cancelable:true,clientX:20,clientY:20})));
 await act(async()=>ui.dom.window.document.dispatchEvent(new ui.dom.window.MouseEvent('mouseup',{button:0,bubbles:true,clientX:20,clientY:20})));
 assert.equal(view.state.selection.main.empty,true);
 assert.equal(view.state.selection.main.head,offset);
 const matches=()=>[...ui.container.querySelectorAll('.cm-selectionMatch')];
 assert.deepEqual(matches().map(node=>node.textContent),['decide','decide','decide','decide','decide']);
 assert.equal(ui.container.querySelector('.cm-selectionMatch-main').textContent,'decide');
 assert.equal(requests.filter(row=>row.name==='/api/git.definition').length,0);
 const output={word:ui.container.querySelector('.cm-selectionMatch-main').textContent,occurrences:matches().length,selectedText:view.state.sliceDoc(view.state.selection.main.from,view.state.selection.main.to),
  background:ui.dom.window.getComputedStyle(matches()[1]).backgroundColor,activeOutline:ui.dom.window.getComputedStyle(ui.container.querySelector('.cm-selectionMatch-main')).outline};
 assert.deepEqual(output,JSON.parse(readFileSync(new URL('./fixtures/occurrences.expected.json',import.meta.url),'utf8')));
 await ui.caret(text.indexOf('view')+1);
 assert.deepEqual(matches().map(node=>node.textContent),['view','view']);
 // A blank line clears the previous word's highlights.
 await ui.caret(text.indexOf('\n\n')+1);
 assert.equal(matches().length,0);
 await act(async()=>view.dispatch({selection:{anchor:text.indexOf('decide'),head:text.indexOf('decide')+3}}));
 assert.equal(matches().length,0,'partial selections do not match parts of identifiers');
 await act(async()=>view.dispatch({selection:{anchor:text.indexOf('decide'),head:text.indexOf('decide')+6}}));
 assert.equal(matches().length,4,'whole-word selection highlights the other occurrences');
 assert.equal(ui.container.querySelector('.cm-selectionMatch-main'),null);
 await ui.click('other.py');
 assert.equal(ui.editor(),view);assert.equal(ui.container.querySelector('.cm-selectionMatch-main')?.textContent,'value');
 assert.ok(matches().every(node=>node.textContent!=='decide'),'replacing source drops the previous file highlights');
});

test('occurrence highlighting follows both themes and works in Go, Java, Python, JS and TS',async context=>{
 const samples=[['main.go','package main\nfunc main() { value := 1; println(value) }'],['Main.java','class Main { int value=1; int read(){ return value; } }'],['main.py','value = 1\nprint(value)'],['main.js','const value = 1; log(value);'],['main.ts','const value: number = 1; log(value);']];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.tree')return Promise.resolve({ok:true,json:async()=>({files:samples.map(row=>row[0])})});
  if(url.pathname==='/api/git.source'){const row=samples.find(row=>row[0]===url.searchParams.get('path'));return Promise.resolve({ok:true,json:async()=>({path:row[0],text:row[1],version:'occurrences'})});}
 }));
 for(const [path,text] of samples){
  await ui.click(path);await ui.caret(text.indexOf('value')+2);
  for(const dark of [true,false]){
   if(dark)ui.dom.window.document.body.setAttribute('data-ds-dark-theme','');else ui.dom.window.document.body.removeAttribute('data-ds-dark-theme');
   const matches=[...ui.container.querySelectorAll('.cm-selectionMatch')];
   assert.equal(matches.length,2,path);assert.ok(matches.every(node=>node.textContent==='value'),path);
   assert.equal(ui.dom.window.getComputedStyle(matches[1]).backgroundColor,'var(--dsw-alias-bg-document-selection)');
   assert.equal(ui.dom.window.getComputedStyle(ui.container.querySelector('.cm-selectionMatch-main')).outline,'1px solid var(--dsw-alias-state-business-primary)');
  }
  assert.equal(ui.editor().state.doc.toString(),text);
 }
});

test('all breakpoints can be removed before launch and active removal waits for adapter confirmation', async context => {
 const actions = []; let live = false, failClear = true;
 let session = { id: 'clear', state: 'paused', revision: 1, pauseId: 1, name: 'Clear', frames: [{ id: 7, path: 'src/main.ts', name: 'main', line: 1, column: 1 }], scopes: [], breakpoints: [{ path: 'src/main.ts', line: 1, verified: true }] };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => live ? session : { id: null, state: 'idle' } });
  if (url.pathname === '/api/git.debug.configurations') return Promise.resolve({ ok: true, json: async () => ({ configurations: [{ name: 'Clear', request: 'launch' }] }) });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); actions.push(body);
   if (body.action === 'start') live = true;
   if (body.action === 'stop') session = { ...session, state: 'ended', revision: session.revision + 1, breakpoints: [{ path: 'src/main.ts', line: 1, verified: true }] };
   if (body.action === 'breakpoints') {
    if (failClear) return Promise.resolve({ ok: false, json: async () => ({ code: 'DEBUG_BREAKPOINTS_FAILED', error: 'adapter unavailable' }) });
    session = { ...session, revision: session.revision + 1, breakpoints: [] };
   }
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 await ui.click('src'); await ui.click('main.ts'); await ui.caret(0); await ui.key('F9');
 const clear = () => ui.container.querySelector('[data-action=clearBreakpoints]');
 assert.equal(clear().disabled, false);
 await act(async () => clear().click());
 assert.equal(actions.length, 0); assert.equal(ui.container.querySelectorAll('.jb-breakpoint-enabled').length, 0);
 await ui.key('F9'); await ui.key('F5');
 await act(async () => clear().click());
 assert.deepEqual(actions.at(-1).breakpoints, {});
 assert.equal(ui.container.querySelectorAll('.jb-breakpoint-enabled').length, 1, 'failed clearing retains the requested markers');
 assert.match(ui.container.querySelector('.jb-debug-pane [role=alert]').textContent, /尚未确认/);
 failClear = false;
 await act(async () => clear().click());
 assert.equal(ui.container.querySelectorAll('.jb-breakpoint-enabled').length, 0); assert.equal(clear().disabled, true);
 await ui.key('F9');
 await act(async () => ui.container.querySelector('[data-action=stop]').click());
 const count = actions.length;
 await act(async () => clear().click());
 assert.equal(actions.length, count, 'ended sessions clear local markers without contacting a stopped adapter');
 assert.equal(clear().disabled, true, 'historical adapter results do not keep the clear action enabled');
});

test('Alt F8 evaluates selected source explicitly in the selected frame and expands returned objects', async context => {
 const calls = []; let evaluated = false;
 const session = { id: 'eval', name: 'Evaluate', state: 'paused', revision: 1, pauseId: 3, frames: [7, 8].map(id => ({ id, path: 'src/main.ts', name: 'frame' + id, line: 1, column: 1 })), scopes: [], breakpoints: [] };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body); calls.push(body);
   if (body.action === 'evaluate') evaluated = true;
   const data = body.action === 'evaluate' ? { result: '{value: 42}', type: 'Object', variablesReference: 91 }
    : body.action === 'variables' ? { variables: [{ name: 'value', value: body.reference === 90 && !evaluated ? '41' : '42', type: 'number', variablesReference: 0 }] } : { scopes: [{ name: 'Locals', variablesReference: 90 }] };
   return Promise.resolve({ ok: true, json: async () => data });
  }
 }));
 await act(async () => ui.container.querySelectorAll('[role=option]')[1].click());
 assert.equal(ui.container.querySelector('.jb-debug-scopes .jb-variable-value').textContent, '41');
 await act(async () => ui.editor().dispatch({ selection: { anchor: 0, head: 5 } }));
 await ui.key('F8', { altKey: true });
 const doc = ui.dom.window.document, dialog = () => doc.querySelector('.jb-evaluate');
 assert.ok(dialog()); assert.equal(ui.container.contains(dialog()), false);
 const input = dialog().querySelector('textarea'); assert.equal(input.value, 'const'); assert.equal(doc.activeElement, input);
 assert.equal(calls.filter(call => call.action === 'evaluate').length, 0, 'opening never evaluates');
 await act(async () => {
  Object.getOwnPropertyDescriptor(ui.dom.window.HTMLTextAreaElement.prototype, 'value').set.call(input, 'state');
  input.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
 });
 assert.equal(calls.filter(call => call.action === 'evaluate').length, 0, 'editing never evaluates');
 await act(async () => input.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })));
 assert.equal(calls.filter(call => call.action === 'evaluate').length, 0);
 await act(async () => input.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
 const evaluate = calls.find(call => call.action === 'evaluate');
 assert.equal(evaluate.expression, 'state'); assert.equal(evaluate.frameId, 8); assert.equal(evaluate.pauseId, 3);
 assert.ok(dialog().textContent.includes('{value: 42}'));
 assert.equal(ui.container.querySelector('.jb-debug-scopes .jb-variable-value').textContent, '42', 'variables refresh after evaluation');
 const branch = dialog().querySelector('details');
 await act(async () => { branch.open = true; branch.dispatchEvent(new ui.dom.window.Event('toggle')); });
 assert.equal(dialog().querySelector('.jb-variable-leaf .jb-variable-value').textContent, '42');
 assert.equal(calls.at(-1).reference, 91); assert.equal(calls.at(-1).pauseId, 3);
 const snapshot = { title: dialog().getAttribute('aria-label'), frame: dialog().querySelector('.jb-evaluate-frame').textContent, expression: input.value,
  result: dialog().querySelector('.jb-evaluate-result').textContent, hint: [...dialog().querySelectorAll('small')].map(node => node.textContent) };
 assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/evaluation.expected.json', import.meta.url), 'utf8')));
 await act(async () => doc.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
 assert.equal(dialog(), null);
 await act(async () => ui.container.querySelector('[data-action=evaluate]').click());
 assert.equal(dialog().querySelector('textarea').value, 'const', 'toolbar uses the source selection');
 await act(async () => doc.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
 ui.editor().posAtCoords = () => 2;
 await ui.menu(ui.container.querySelector('.cm-content'), 'debug.evaluate');
 assert.equal(dialog().querySelector('textarea').value, 'const', 'context menu uses the source selection');
});

test('failed evaluation remains visible without retry and late results cannot replace a newer pause', async context => {
 let resolveEvaluation, calls = 0;
 let session = { id: 'late-eval', name: 'Evaluate', state: 'paused', revision: 1, pauseId: 1, frames: [{ id: 7, path: 'src/main.ts', name: 'main', line: 1, column: 1 }], scopes: [], breakpoints: [] };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body);
   if (body.action === 'evaluate') {
    calls++;
    if (calls === 1) return Promise.resolve({ ok: false, json: async () => ({ code: 'DEBUG_EVALUATION_FAILED', error: 'name not found' }) });
    return new Promise(resolve => { resolveEvaluation = resolve; });
   }
   if (body.action === 'next') session = { ...session, pauseId: 2, revision: 2 };
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 await ui.click('src'); await ui.click('main.ts');
 await act(async () => ui.editor().dispatch({ selection: { anchor: 0, head: 5 } }));
 await ui.key('F8', { altKey: true });
 const doc = ui.dom.window.document, dialog = () => doc.querySelector('.jb-evaluate');
 const enter = async () => act(async () => dialog().querySelector('textarea').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
 await enter(); assert.match(dialog().querySelector('[role=alert]').textContent, /可能已执行/); assert.equal(calls, 1);
 await enter(); await enter(); assert.equal(calls, 2, 'pending evaluation is submitted only once');
 await act(async () => ui.container.querySelector('[data-action=next]').click());
 assert.equal(dialog().querySelector('.jb-evaluate-result'), null);
 await act(async () => resolveEvaluation({ ok: true, json: async () => ({ result: 'STALE', variablesReference: 0 }) }));
 assert.equal(dialog().querySelector('.jb-evaluate-result'), null); assert.equal(calls, 2);
});

test('Python, Go, Java, JavaScript and TypeScript expose independent folding without editing source or toggling breakpoints', async context => {
 const files = {
  'src/fold.py': 'class Basket:\n    def total(self):\n        return 42\n\nBasket()\n',
  'src/fold.go': 'package main\nfunc total() int {\n  if true {\n    return 42\n  }\n  return 0\n}\n',
  'src/fold.java': 'class Basket {\n  int total() {\n    return 42;\n  }\n}\n',
  'src/fold.js': 'class Basket {\n  total() {\n    return 42;\n  }\n}\n',
  'src/fold.ts': 'class Basket {\n  total(): number {\n    return 42;\n  }\n}\n',
 };
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: Object.keys(files) }) });
  if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: url.searchParams.get('path'), text: files[url.searchParams.get('path')], version: 'fold-v1' }) });
 }));
 await ui.click('src');
 const snapshot = [];
 for (const [path, text] of Object.entries(files)) {
  await ui.click(path.slice(4));
  const view = ui.editor();
  const marker = ui.container.querySelector('.cm-foldGutter span[title="折叠代码"]');
  assert.ok(marker, path);
  const line = path.endsWith('.go') ? 2 : 1;
  const block = view.lineBlockAt(view.state.doc.line(line).from);
  marker.parentElement.getBoundingClientRect = () => ({ top: view.documentTop + block.top, bottom: view.documentTop + block.bottom });
  // JSDOM has no gutter geometry; bind this click to the indicated source line.
  const lineAtHeight = view.lineBlockAtHeight;
  view.lineBlockAtHeight = () => block;
  try { await act(async () => marker.click()); } finally { view.lineBlockAtHeight = lineAtHeight; }
  const placeholder = ui.container.querySelector('.cm-foldPlaceholder');
  assert.ok(placeholder, path);
  snapshot.push({ path, fold: marker.title, placeholder: placeholder.textContent, label: placeholder.getAttribute('aria-label'), unfold: placeholder.title });
  assert.equal(placeholder.getAttribute('aria-label'), ui.t('files.foldedCode'));
  assert.equal(ui.container.querySelector('.cm-content').getAttribute('aria-readonly'), 'true');
  assert.equal(ui.container.querySelectorAll('.jb-breakpoint-enabled').length, 0);
  assert.equal(view.state.doc.toString(), text);
  await act(async () => placeholder.click());
  assert.equal(ui.container.querySelector('.cm-foldPlaceholder'), null);
  assert.equal(ui.editor(), view);
 }
 assert.deepEqual(snapshot, JSON.parse(readFileSync(new URL('./fixtures/folding.expected.json', import.meta.url), 'utf8')));
});

test('folding survives file tabs, reveals hidden definition targets and discards stale folds after a source change', async context => {
 let changed = false;
 const text = 'class Basket {\n  total() {\n    return 42;\n  }\n}\n\nfunction extra() {\n  return 7;\n}\n';
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/main.ts') return Promise.resolve({ ok: true, json: async () => ({ path: 'src/main.ts', text: changed ? 'const replacement = 1;' : text, version: changed ? 'fold-v2' : 'fold-v1' }) });
  if (url.pathname === '/api/git.definition') return Promise.resolve({ ok: true, json: async () => ({ targets: [{ path: 'src/main.ts', line: 2, character: 4 }], external: 0 }) });
 }));
 await ui.click('src'); await ui.click('main.ts');
 const view = ui.editor();
 await ui.caret(0); await ui.key('{', { ctrlKey: true, shiftKey: true, keyCode: 219, code: 'BracketLeft' });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1);
 await ui.click('lib.ts');
 await act(async () => ui.container.querySelector('[role=tab][title="src/main.ts"]').click());
 assert.equal(ui.editor(), view);
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1);
 await ui.key('}', { ctrlKey: true, shiftKey: true, keyCode: 221, code: 'BracketRight' });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 0);
 await ui.caret(text.indexOf('total'));
 await ui.key('{', { ctrlKey: true, shiftKey: true, keyCode: 219, code: 'BracketLeft' });
 await ui.caret(0);
 await ui.key('{', { ctrlKey: true, shiftKey: true, keyCode: 219, code: 'BracketLeft' });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1);
 await ui.key('}', { ctrlKey: true, shiftKey: true, keyCode: 221, code: 'BracketRight' });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1, 'unfolding the class retains the nested method fold');
 await ui.key(']', { ctrlKey: true, altKey: true });
 await ui.key('[', { ctrlKey: true, altKey: true });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 2);
 await ui.key(']', { ctrlKey: true, altKey: true });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 0);
 await ui.key('[', { ctrlKey: true, altKey: true });
 await ui.click('lib.ts'); await ui.caret(source['src/lib.ts'].indexOf('render')); await ui.key('F12');
 assert.equal(ui.editor().state.doc.lineAt(ui.editor().state.selection.main.head).number, 3);
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1, 'definition opens the containing class and retains the unrelated function fold');
 await ui.click('lib.ts'); changed = true;
 await act(async () => ui.container.querySelector('[role=tab][title="src/main.ts"]').click());
 assert.equal(ui.editor().state.doc.toString(), 'const replacement = 1;');
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 0);
});

test('a newly paused debugger expands its hidden execution line and fold placeholders use host colors', async context => {
 const text = 'def total():\n    value = 42\n    return value\n\ndef other():\n    return 7\n';
 let session = { id: null, state: 'idle' };
 const ui = await panel(context, server((url, options) => {
  if (url.pathname === '/api/git.tree') return Promise.resolve({ ok: true, json: async () => ({ files: ['src/main.py'] }) });
  if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: 'src/main.py', text, version: 'fold-py-v1' }) });
  if (url.pathname === '/api/git.debug.status') return Promise.resolve({ ok: true, json: async () => session });
  if (url.pathname === '/api/git.debug.configurations') return Promise.resolve({ ok: true, json: async () => ({ configurations: [{ name: 'Folded', request: 'launch' }] }) });
  if (url.pathname === '/api/git.debug.action') {
   const body = JSON.parse(options.body);
   if (body.action === 'start') session = { id: 'fold-debug', name: 'Folded', state: 'paused', revision: 1, pauseId: 1, frames: [{ id: 7, path: 'src/main.py', name: 'total', line: 2, column: 1 }], scopes: [], breakpoints: [] };
   return Promise.resolve({ ok: true, json: async () => session });
  }
 }));
 await ui.click('src'); await ui.click('main.py');
 await ui.key('[', { ctrlKey: true, altKey: true });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 2);
 for (const dark of [true, false]) {
  ui.dom.window.document.body.toggleAttribute('data-ds-dark-theme', dark);
  const style = ui.dom.window.getComputedStyle(ui.container.querySelector('.cm-foldPlaceholder'));
  assert.equal(style.backgroundColor, 'var(--dsw-alias-bg-layer-1)');
  assert.equal(style.color, 'var(--dsw-alias-label-primary)');
 }
 await ui.key('F5');
 assert.ok(ui.container.querySelector('.jb-debug-line'));
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1);
 assert.ok(ui.container.querySelector('.cm-content').textContent.includes('value = 42'));
 assert.equal(ui.editor().state.doc.toString(), text);
});

test('macOS folding shortcuts remain distinct from navigation history', async context => {
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.source') return Promise.resolve({ ok: true, json: async () => ({ path: url.searchParams.get('path'), text: 'function total() {\n  return 42;\n}\n', version: 'fold-mac-v1' }) });
 }), { platform: 'MacIntel' });
 await ui.click('src'); await ui.click('main.ts');
 const back = ui.container.querySelector('.cm-content').textContent;
 await ui.key('[', { metaKey: true, altKey: true, keyCode: 219 });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 1);
 await ui.key(']', { metaKey: true, altKey: true, keyCode: 221 });
 assert.equal(ui.container.querySelectorAll('.cm-foldPlaceholder').length, 0);
 assert.equal(ui.container.querySelector('.cm-content').textContent, back);
});

test('image preview supports fit, actual size, zoom, SVG source and source tabs without creating an editor for binary data', async context => {
  const requests = [];
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>window.bad = true</script><path d="M0 0"/></svg>';
  const files = ['icon.png', 'logo.svg', ...Object.keys(source)];
  const ui = await panel(context, server(url => {
    const path = url.searchParams.get('path');
    if (url.pathname === '/api/git.tree') return { ok: true, json: async () => ({ files }) };
    if (url.pathname === '/api/git.source' && ['icon.png', 'logo.svg'].includes(path)) return { ok: true, json: async () => ({ kind: 'image', path, mime: path.endsWith('svg') ? 'image/svg+xml' : 'image/png', version: path, size: 1024,
      dataUrl: 'data:image/' + (path.endsWith('svg') ? 'svg+xml' : 'png') + ';base64,AA==', ...(path.endsWith('svg') ? { text: svg } : {}) }) };
  }, requests));
  await ui.click('icon.png');
  assert.equal(ui.container.querySelector('.cm-content'), null);
  const image = ui.container.querySelector('.jb-image-stage img');
  assert.match(image.src, /^data:image\/png;base64,/);
  Object.defineProperties(image, { naturalWidth: { value: 200 }, naturalHeight: { value: 100 } });
  await act(async () => image.dispatchEvent(new ui.dom.window.Event('load')));
  const dimensions = ui.container.querySelector('.jb-editor-status span').textContent;
  assert.ok(dimensions.includes('200 × 100'));
  await ui.click('image.actual'); assert.equal(image.style.width, '200px');
  await ui.click('image.zoomIn'); assert.equal(image.style.width, '250px');
  await ui.click('image.zoomOut'); assert.equal(image.style.width, '200px');
  await ui.click('image.fit'); assert.equal(ui.container.querySelector('.jb-image-stage').dataset.fit, 'true');
  assert.equal(image.style.width, '');
  await ui.click('logo.svg');
  assert.equal(ui.container.querySelector('.jb-image-reader script'), null);
  await ui.click('document.source'); assert.equal(ui.editor().state.doc.toString(), svg);
  await ui.click('image.preview'); assert.equal(ui.container.querySelector('.cm-content'), null);
  assert.equal(ui.dom.window.bad, undefined);
  await ui.click('src'); await ui.click('main.ts');
  assert.equal(ui.editor().state.doc.toString(), source['src/main.ts']);
  await ui.key('[', { ctrlKey: true });
  assert.equal(ui.container.querySelector('.jb-image-stage img').alt, 'logo.svg');
  await act(async () => ui.container.querySelector('.jb-image-stage').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: '[', ctrlKey: true, bubbles: true, cancelable: true })));
  assert.equal(ui.container.querySelector('.jb-image-stage img').alt, 'icon.png');
  const output = { dimensions, actions: [...ui.container.querySelectorAll('.jb-image-reader button')].map(node => node.textContent), status: ui.container.querySelector('.jb-editor-status').textContent };
  assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/image-preview.expected.json', import.meta.url), 'utf8')));
  assert.equal(requests.filter(request => request.name === '/api/git.definition').length, 0);
});

test('decode failures are visible, a new file clears them, and untracked image diffs retain the binary message', async context => {
  const ui = await panel(context, server(url => {
    const path = url.searchParams.get('path');
    if (url.pathname === '/api/git.status') return { ok: true, json: async () => ({ isRepo: true, branch: 'main', changes: [{ path: 'broken.png', displayPath: 'broken.png', letter: '?', untracked: true }], shown: 1, total: 1 }) };
    if (url.pathname === '/api/git.tree') return { ok: true, json: async () => ({ files: ['broken.png', 'other.png'] }) };
    if (url.pathname === '/api/git.source') return { ok: true, json: async () => ({ kind: 'image', path, mime: 'image/png', version: path, size: 5, dataUrl: 'data:image/png;base64,AA==' }) };
  }));
  await ui.click('broken.png');
  await act(async () => ui.container.querySelector('.jb-image-stage img').dispatchEvent(new ui.dom.window.Event('error')));
  assert.equal(ui.container.querySelector('[role=alert]').textContent, ui.t('image.failed'));
  await ui.click('other.png');
  assert.equal(ui.container.querySelector('[role=alert]'), null);
  assert.ok(ui.container.querySelector('.jb-image-stage img'));
  await ui.menu([...ui.container.querySelectorAll('.jb-filebutton')].find(node => node.textContent.includes('broken.png')), 'files.diff');
  assert.ok(ui.container.querySelector('.jb-diffempty').textContent.includes(ui.t('diff.binary')));
});

test('the tree opens directories and reveals files through the desktop service', async context => {
 const calls = [];
 const ui = await panel(context, server(), { desktopPaths: {
  canOpenWorkspacePath: async () => ({ ok: true, value: true }),
  openWorkspacePath: async request => { calls.push(request); return { ok: request.action === 'reveal' }; },
 } });
 await ui.menu(ui.button('src'), 'tree.openLocal');
 assert.equal(calls[0].path, '/demo/src');
 assert.equal(calls[0].action, undefined);
 assert.ok([...ui.container.querySelectorAll('[role=alert]')].some(row => row.textContent === ui.t('tree.openLocalFailed')));
 await ui.click('src');
 await ui.menu(ui.button('main.ts'), 'tree.revealLocal');
 assert.equal(calls[1].path, '/demo/src/main.ts');
 assert.equal(calls[1].action, 'reveal');
 assert.ok(!ui.container.textContent.includes(ui.t('tree.openLocalFailed')));
});

test('file and directory menus copy paths, support keyboard access and locate the current source', async context => {
 const ui = await panel(context, server(url => url.pathname === '/api/git.tree' ? { ok: true, json: async () => ({ files: [...Object.keys(source), 'src/nested/helper.py'] }) } : undefined));
 const doc = ui.dom.window.document, copied = [];
 Object.defineProperty(ui.dom.window.navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
 await ui.menu(ui.button('src'), 'tree.expand');
 assert.ok(ui.container.querySelector('.jb-tree [data-file-path="src/nested/helper.py"]'));
 await ui.click('main.ts');
 for (const key of ['tree.copyName','tree.copyRelative','tree.copyAbsolute']) await ui.menu(ui.button('main.ts'), key);
 assert.deepEqual(copied, ['main.ts','src/main.ts','/demo/src/main.ts']);
 await ui.menu(ui.button('src'), 'tree.collapse');
 assert.equal(ui.container.querySelector('.jb-tree [data-file-path="src/main.ts"]'), null);
 await ui.click('tree.locate');
 assert.equal(doc.activeElement.dataset.filePath, 'src/main.ts');
 const folder = ui.button('src'); folder.focus();
 await act(async () => folder.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })));
 assert.ok(doc.querySelector('[role=menu]'));
 assert.ok([...doc.querySelectorAll('[role=menuitem]')].some(row => row.textContent.includes(ui.t('tree.findDirectory'))));
 await act(async () => doc.activeElement.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
 await ui.menu(ui.button('src'), 'tree.findName');
 const filter = ui.container.querySelector('[aria-label="按文件名查找"]');
 assert.equal(filter.value, 'src/'); assert.equal(doc.activeElement, filter);
 await ui.click('tree.locate'); assert.equal(filter.value, ''); assert.equal(doc.activeElement.dataset.filePath, 'src/main.ts');
 Object.defineProperty(ui.dom.window.navigator, 'clipboard', { value: { writeText: async () => { throw new Error('denied'); } } });
 await ui.menu(ui.button('main.ts'), 'tree.copyAbsolute');
 const dialog = doc.querySelector('[role=dialog]'), manual = dialog.querySelector('input');
 assert.equal(manual.readOnly, true); assert.equal(manual.value, '/demo/src/main.ts');
 assert.equal(manual.selectionEnd - manual.selectionStart, manual.value.length);
 await act(async () => manual.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
 assert.equal(doc.querySelector('[role=dialog]'), null);
});

test('file Find uses a localized read-only search panel and directory Find opens scoped results in the shared bottom window', async context => {
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.search') return { ok: true, json: async () => ({ matches: [{ path: 'src/lib.ts', line: 1, character: 16, text: source['src/lib.ts'] }], limited: false, skipped: 0 }) };
 }, requests));
 await ui.click('src');
 await ui.menu(ui.button('main.ts'), 'tree.findFile');
 const search = ui.container.querySelector('.cm-search');
 assert.ok(search); assert.equal(search.querySelector('input[name=search]').getAttribute('placeholder'), '查找');
 assert.equal(search.querySelector('input[name=replace]'), null);
 assert.equal(ui.editor().state.readOnly, true);
 await ui.key('Escape');
 await ui.menu(ui.button('src'), 'tree.findDirectory');
 assert.equal(ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool, 'find');
 const input = ui.container.querySelector('.jb-search-form input[type=search]');
 const setter = Object.getOwnPropertyDescriptor(ui.dom.window.HTMLInputElement.prototype, 'value').set;
 await act(async () => { setter.call(input, 'render'); input.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true })); });
 await act(async () => input.form.dispatchEvent(new ui.dom.window.Event('submit', { bubbles: true, cancelable: true })));
 assert.equal(requests.find(row => row.name === '/api/git.search').params.get('scope'), 'src');
 await act(async () => ui.container.querySelector('.jb-search-result').click());
 assert.equal(ui.container.querySelector('.jb-diffpath').textContent, 'src/lib.ts');
 assert.equal(ui.editor().state.selection.main.head, 16);
 assert.equal(ui.editor().state.readOnly, true);
 const output = { scope: ui.container.querySelector('.jb-search-summary>span').textContent,
  result: ui.container.querySelector('.jb-search-location').textContent,
  source: ui.container.querySelector('.jb-diffpath').textContent, position: ui.container.querySelector('.jb-editor-status').textContent,
  readOnly: ui.editor().state.readOnly, visiblePanels: ui.container.querySelectorAll('.jb-tool-panel:not([hidden])').length,
  selectedTool: ui.container.querySelector('.jb-tool-toggle[aria-pressed=true]').dataset.tool };
 assert.deepEqual(output, JSON.parse(readFileSync(new URL('./fixtures/tree-search.expected.json', import.meta.url), 'utf8')));
});

test('editing a pending content search cancels it and ignores its eventual response', async context => {
 let release;
 const requests = [];
 const ui = await panel(context, server(url => {
  if (url.pathname === '/api/git.search') return new Promise(resolve => { release = resolve; });
 }, requests));
 await ui.click('tree.findDirectory');
 const input = ui.container.querySelector('.jb-search-form input[type=search]');
 const edit = async value => act(async () => {
  Object.getOwnPropertyDescriptor(ui.dom.window.HTMLInputElement.prototype, 'value').set.call(input, value);
  input.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
 });
 await edit('render');
 await act(async () => input.form.dispatchEvent(new ui.dom.window.Event('submit', { bubbles: true, cancelable: true })));
 await edit('changed');
 assert.equal(requests.find(row => row.name === '/api/git.search').signal.aborted, true);
 await act(async () => release({ ok: true, json: async () => ({ matches: [{ path: 'src/lib.ts', line: 1, character: 0, text: 'stale' }], limited: false, skipped: 0 }) }));
 assert.equal(ui.container.querySelector('.jb-search-result'), null);
});

async function inspectAtCaret(ui) {
 await ui.key('F10',{shiftKey:true});
 const item=[...ui.dom.window.document.querySelectorAll('[role=menuitem]')].find(item=>item.textContent===ui.t('debug.inspect'));
 assert.ok(item);assert.equal(item.disabled,false);await act(async()=>item.click());
 await act(async()=>{const deadline=Date.now()+2000;while(!ui.dom.window.document.querySelector('.jb-debug-hover')&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));});
}

test('paused variable hovers show typed values and expandable objects, follow frames and dismiss with Escape', async context => {
 const requests=[];
 const text='const path = args.config;\nconsole.log(path);';
 const session={id:'hover-session',name:'Sample',state:'paused',revision:1,pauseId:4,frames:[{id:10,name:'main',path:'src/main.ts',line:2,column:1},{id:11,name:'caller',path:'src/main.ts',line:1,column:1}],scopes:[],output:''};
 const ui=await panel(context,server((url,options)=>{
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text,version:'hover-v1'})};
  if(url.pathname==='/api/git.debug.status')return {ok:true,json:async()=>session};
  if(url.pathname==='/api/git.debug.action'){
   const body=JSON.parse(options.body);requests.push(body);
   const data=body.action==='inspect'?{variable:{name:body.expression,value:body.expression==='args'?'Namespace(config="demo.json")':'"/sample/frame-'+body.frameId+'.json"',type:body.expression==='args'?'Namespace':'str',variablesReference:body.expression==='args'?99:0},limited:false}
    :body.action==='variables'?{variables:[{name:'config',value:'"demo.json"',type:'str',variablesReference:0}]}:body.action==='next'?{...session,pauseId:5,revision:2}:{scopes:[]};
   return {ok:true,json:async()=>data};
  }
 }));
 const doc=ui.dom.window.document;
 await ui.caret(text.indexOf('path')+1);await inspectAtCaret(ui);
 const hover=()=>doc.querySelector('.jb-debug-hover-body');
 assert.ok(hover());assert.ok(hover().textContent.includes('"/sample/frame-10.json"'));
 assert.equal(doc.activeElement.closest('.jb-debug-hover'),null,'inspection does not steal focus');
 await ui.key('Escape');assert.equal(hover(),null);
 await act(async()=>ui.container.querySelector('[role=option][aria-selected=false]').click());
 await ui.caret(text.indexOf('path')+1);await inspectAtCaret(ui);
 assert.ok(hover().textContent.includes('"/sample/frame-11.json"'));
 await ui.key('Escape');
 await ui.caret(text.indexOf('args')+1);await inspectAtCaret(ui);
 await act(async()=>{const details=hover().querySelector('details');details.open=true;details.dispatchEvent(new ui.dom.window.Event('toggle'));});
 assert.ok(hover().textContent.includes('"demo.json"'));
 const output={label:hover().getAttribute('aria-label'),frame:hover().querySelector('.jb-debug-hover-frame').textContent,expression:hover().querySelector('.jb-variable-name').textContent,value:hover().querySelector('.jb-variable-value').textContent,child:hover().querySelector('.jb-variable-list .jb-variable-value').textContent,readOnly:ui.editor().state.readOnly};
 assert.deepEqual(output,JSON.parse(readFileSync(new URL('./fixtures/debug-hover.expected.json',import.meta.url),'utf8')));
 assert.deepEqual(requests.filter(row=>row.action==='inspect').map(row=>[row.frameId,row.pauseId,row.expression]),[[10,4,'path'],[11,4,'path'],[11,4,'args']]);
 assert.equal(requests.some(row=>row.action==='evaluate'),false);
 await act(async()=>hover().querySelector('summary').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'F8',bubbles:true,cancelable:true})));
 assert.equal(hover(),null);assert.ok(requests.some(row => row.action === 'next'));
 assert.equal(doc.activeElement,ui.container.querySelector('.cm-content'),'stepping from a hover returns focus to source');
 await ui.caret(text.indexOf('path')+4);await inspectAtCaret(ui);
 assert.ok(hover(),'inspection at the identifier end remains available');
 await ui.click('lib.ts');assert.equal(hover(),null);
});

test('continuing during a pending hover cancels the query and cannot display a late value', async context=>{
 let release,inspectionSignal;
 let session={id:'hover-late',name:'Sample',state:'paused',revision:1,pauseId:2,frames:[{id:1,name:'main',path:'src/main.ts',line:1,column:1}],scopes:[],output:''};
 const ui=await panel(context,server((url,options)=>{
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:'src/main.ts',text:'const path = 42;',version:'hover-late-v1'})};
  if(url.pathname==='/api/git.debug.status')return {ok:true,json:async()=>session};
  if(url.pathname==='/api/git.debug.action'){
   const body=JSON.parse(options.body);
   if(body.action==='inspect'){inspectionSignal=options.signal;return new Promise(resolve=>{release=resolve;});}
   if(body.action==='continue'){session={...session,state:'running',revision:2,frames:[]};return {ok:true,json:async()=>session};}
   return {ok:true,json:async()=>({scopes:[]})};
  }
 }));
 await ui.caret(7);await inspectAtCaret(ui);
 assert.ok(ui.dom.window.document.querySelector('.jb-debug-hover'));
 await ui.key('F5');
 assert.equal(inspectionSignal.aborted,true);
 await act(async()=>release({ok:true,json:async()=>({variable:{name:'path',value:'stale',variablesReference:0},limited:false})}));
 assert.equal(ui.dom.window.document.querySelector('.jb-debug-hover'),null);
});

test('pointer inspection stays open across movement and inline values clear when execution resumes', async context => {
 const text='const path = "demo.json";\nconsole.log(path);';
 let session={id:'inline',name:'Sample',state:'paused',revision:1,pauseId:1,frames:[{id:1,name:'main',path:'src/main.ts',line:2,column:1}],scopes:[{name:'Locals',variablesReference:1}],output:''};
 const ui=await panel(context,server((url,options)=>{
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:'src/main.ts',text,version:'inline-v1'})};
  if(url.pathname==='/api/git.debug.status')return {ok:true,json:async()=>session};
  if(url.pathname==='/api/git.debug.action'){
   const body=JSON.parse(options.body),variable={name:'path',value:'"demo.json"',type:'string',variablesReference:0};
   if(body.action==='continue')session={...session,state:'running',revision:2,frames:[],scopes:[]};
   return {ok:true,json:async()=>body.action==='variables'?{variables:[variable]}:body.action==='inspect'?{variable,limited:false}:session};
  }
 }));
 const doc=ui.dom.window.document,view=ui.editor();
 assert.deepEqual([...ui.container.querySelectorAll('.jb-debug-inline')].map(node=>node.textContent),JSON.parse(readFileSync(new URL('./fixtures/debug-inline.expected.json',import.meta.url),'utf8')));
 view.posAtCoords=()=>text.indexOf('path')+1;
 await act(async()=>{view.contentDOM.dispatchEvent(new ui.dom.window.MouseEvent('mousemove',{bubbles:true,clientX:10,clientY:10}));await new Promise(resolve=>setTimeout(resolve,250));});
 assert.ok(doc.querySelector('.jb-debug-hover'));
 await act(async()=>view.dom.dispatchEvent(new ui.dom.window.MouseEvent('mouseleave',{relatedTarget:doc.body})));
 assert.ok(doc.querySelector('.jb-debug-hover'),'moving through the gap to the popup keeps it open');
 await act(async()=>doc.body.dispatchEvent(new ui.dom.window.Event('pointerdown',{bubbles:true})));
 assert.equal(doc.querySelector('.jb-debug-hover'),null);
 await ui.key('F5');
 assert.equal(ui.container.querySelector('.jb-debug-inline'),null);
});

test('inline values inspect the selected caller frame and their types navigate from the original source token', async context => {
 const text='function caller(request: Request) {\n  request.run();\n}';
 const session={id:'inline-caller',name:'Sample',state:'paused',revision:1,pauseId:3,frames:[
  {id:1,name:'callee',path:'src/lib.ts',line:1,column:1},{id:2,name:'caller',path:'src/main.ts',line:2,column:1}
 ],scopes:[],output:''};
 const requests=[];
 const ui=await panel(context,server((url,options)=>{
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text,version:'inline-v1'})};
  if(url.pathname==='/api/git.debug.status')return {ok:true,json:async()=>session};
  if(url.pathname==='/api/git.debug.action'){
   const body=JSON.parse(options.body);requests.push(body);
   const data=body.action==='scopes' ? {scopes:[{name:'Locals',variablesReference:10}]}
    : {variables:body.reference===10 ? [{name:'request',value:'Request(payload=42)',type:'Request',variablesReference:20}]
      : [{name:'payload',value:'42',type:'number',variablesReference:0}]};
   return {ok:true,json:async()=>data};
  }
  if(url.pathname==='/api/git.definition'){
   requests.push(Object.fromEntries(url.searchParams));
   return {ok:true,json:async()=>({targets:[{path:'src/lib.ts',line:0,character:0}],external:0})};
  }
 }));
 const doc=ui.dom.window.document, hover=()=>doc.querySelector('.jb-debug-hover-body');
 await act(async()=>ui.container.querySelector('[role=option][aria-selected=false]').click());
 const annotation=()=>ui.container.querySelector('.jb-debug-inline');
 await act(async()=>annotation().querySelector('button').click());
 assert.match(hover().textContent,/caller.*payload.*42/);
 assert.equal(doc.activeElement,hover());
 assert.ok(requests.some(row=>row.action==='scopes'&&row.frameId===2));
 assert.ok(requests.some(row=>row.action==='variables'&&row.reference===20&&row.pauseId===3));
 assert.ok(!requests.some(row=>['inspect','evaluate'].includes(row.action)));
 await act(async()=>hover().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})));
 assert.equal(hover(),null);
 await act(async()=>annotation().querySelector('.jb-debug-inline-type').click());
 const query=requests.find(row=>row.kind==='type');
 assert.deepEqual([query.path,query.version,query.line,query.character],['src/main.ts','inline-v1','0','22']);
 assert.equal(ui.container.querySelector('.jb-editor-title .jb-diffpath').textContent,'src/lib.ts');
});

test('parameter hints use the live draft and the configured host shortcut', async context => {
  let command;
  const shortcuts = {
    runtime: 'desktop',
    catalog: { getSnapshot: () => [{ id: 'workbench.parameterInfo', modified: true, keys: ['⌘', 'Space'] }] },
    register(value) { command = value; return () => {}; },
  };
  const text = 'await createModel';
  const payloads = [];
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.source') return Response.json({ path: 'src/main.ts', text, version: 'source-v1', writeVersion: 'fs-v1' });
    if (url.pathname === '/api/git.signatureHelp') {
      payloads.push(JSON.parse(options.body));
      const argument = payloads.at(-1).text.endsWith(',') ? 1 : 0;
      return Response.json({ signature: {
        argument, prefix: 'createModel(', suffix: '): Promise<ModelPort>', separator: ', ',
        parameters: ['options: CreateModelOptions = {}', 'retries: number = 2'],
        parameterDocumentation: argument ? 'Maximum retries.' : 'Optional adapter configuration.',
        documentation: 'Create a model port.',
      } });
    }
  }), { platform: 'MacIntel', shortcuts });
  await ui.click('src');
  await ui.click('main.ts');
  assert.equal(command.id, 'workbench.parameterInfo');
  assert.equal(command.resolve({ target: ui.container.querySelector('.cm-content') }).status, 'pass');
  const pause = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 170)); });
  const type = async inserted => {
    const view = ui.editor(), from = view.state.doc.length;
    await act(async () => view.dispatch({ changes: { from, insert: inserted }, selection: { anchor: from + inserted.length }, userEvent: 'input.type' }));
    await pause();
  };
  const tooltip = () => ui.dom.window.document.querySelector('.jb-signature-help');
  await type('(');
  assert.equal(tooltip().querySelector('strong').textContent, 'options: CreateModelOptions = {}');
  assert.deepEqual(payloads.at(-1), { text: text + '(' });
  await type('{},');
  assert.equal(tooltip().querySelector('strong').textContent, 'retries: number = 2');
  await ui.key('Escape');
  assert.equal(tooltip(), null);
  const customized = command.resolve({ target: ui.container.querySelector('.cm-content') });
  assert.equal(customized.status, 'handled');
  await act(async () => customized.run());
  await pause();
  assert.match(tooltip().textContent, /Maximum retries/);
  await type(')');
  assert.equal(tooltip(), null);
});

test('the call sequence displays lifelines and opens the selected call site', async context => {
  const caller = { path: 'src/main.ts', version: 'source-v1', line: 0, character: 0, name: 'start' };
  const callee = { path: 'src/lib.ts', version: 'source-v1', line: 0, character: 16, name: 'render' };
  const site = { ...caller, character: 20 };
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.callSequence') {
      return Response.json({ sequence: { entry: caller, limited: false, steps: [
        { from: caller, to: callee, site, label: 'render', guarded: true, awaited: true, status: 'resolved', depth: 1 },
        { from: callee, to: null, site: callee, label: 'logger', participant: 'Console', status: 'external', depth: 2 },
      ] } });
    }
  }, requests));
  await ui.click('src');
  await ui.click('main.ts');
  await ui.menu(ui.container.querySelector('.cm-content'), 'sequence.title');
  const diagram = ui.container.querySelector('.jb-sequence-window');
  const scroll = diagram.querySelector('.jb-sequence-scroll');
  const grid = diagram.querySelector('.jb-sequence-grid');
  const wheel = ctrlKey => new ui.dom.window.WheelEvent('wheel', { ctrlKey, deltaY: -60, bubbles: true, cancelable: true });
  const scrollEvent = wheel(false);
  await act(async () => scroll.dispatchEvent(scrollEvent));
  assert.equal(scrollEvent.defaultPrevented, false);
  assert.equal(grid.style.zoom, '1');
  const pinch = wheel(true);
  await act(async () => scroll.dispatchEvent(pinch));
  assert.equal(pinch.defaultPrevented, true);
  assert.ok(Number(grid.style.zoom) > 1);
  await ui.click('classes.zoomReset');
  assert.equal(grid.style.zoom, '1');
  assert.deepEqual([...diagram.querySelectorAll('.jb-sequence-participant > span')].map(node => node.textContent), ['start', 'render', 'Console']);
  assert.equal(diagram.dataset.dock, 'bottom');
  const [first, second] = diagram.querySelectorAll('.jb-sequence-step button');
  assert.equal(first.textContent, 'render');
  assert.equal(second.textContent, 'logger');
  assert.deepEqual([...diagram.querySelectorAll('.jb-sequence-route button')].map(node => node.querySelector('span').textContent), ['start → render', 'render → Console']);
  assert.ok(diagram.querySelector('.jb-sequence-route small').textContent.includes('await'));
  assert.deepEqual([...diagram.querySelectorAll('.jb-sequence-step')].map(node => node.dataset.message), ['call', 'call', 'return']);
  assert.equal(diagram.querySelector('.jb-sequence-step[data-message=return]').dataset.direction, 'left');
  assert.equal(diagram.querySelectorAll('.jb-sequence-activation').length, 2);
  await act(async () => second.click());
  assert.equal(ui.editor().state.doc.toString(), source['src/lib.ts']);
  assert.equal(ui.editor().state.selection.main.head, 16);
  assert.equal(requests.filter(request => request.name === '/api/git.callSequence').length, 1);
  await ui.click('sequence.close');
  assert.equal(ui.container.querySelector('.jb-sequence-window'), null);
});

test('the call sequence ends at the caller when an async entry has no nested calls', async context => {
  const entry = { path: 'src/main.ts', version: 'source-v1', line: 0, character: 0, name: 'start' };
  let limited = false;
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.callSequence') {
      return Response.json({ sequence: { entry, invocation: { kind: 'async' }, limited, steps: [] } });
    }
  }));
  await ui.click('src');
  await ui.click('main.ts');
  const open = () => ui.menu(ui.container.querySelector('.cm-content'), 'sequence.title');
  await open();
  const diagram = () => ui.container.querySelector('.jb-sequence-window');
  assert.deepEqual([...diagram().querySelectorAll('.jb-sequence-participant > span')].map(node => node.textContent),
    [ui.t('sequence.caller'), 'start']);
  const messages = [...diagram().querySelectorAll('.jb-sequence-step')];
  assert.deepEqual(messages.map(node => node.dataset.message), ['call', 'return']);
  assert.equal(messages.at(-1).dataset.direction, 'left');
  assert.equal(messages.at(-1).dataset.entry, 'true');
  assert.equal(messages.at(-1).textContent, ui.t('sequence.promiseComplete'));
  assert.match(diagram().querySelector('.jb-sequence-route[data-message=return]').textContent, /start → /);
  await ui.click('sequence.close');
  limited = true;
  await open();
  assert.equal(diagram().querySelector('.jb-sequence-step[data-message=return]'), null);
});

test('the TypeScript relationship panel opens an interface and jumps to its factory implementation', async context => {
  const adapter = 'adapter.ts', implementation = 'provider.ts', transport = 'transport.ts', driver = 'driver.ts', other = 'other.ts', fixture = 'tests/adapter.spec.ts';
  const docs = {
    [adapter]: 'export interface ModelAdapter { encode(): string; }\n',
    [implementation]: 'export function createAdapter(): ModelAdapter { return { encode: () => "" }; }\n',
    [transport]: 'export interface Transport { send(): string; }\n',
    [driver]: 'export class Driver implements Transport { send() { return ""; } }\n',
    [other]: 'export function createOtherAdapter(): ModelAdapter { return { encode: () => "" }; }\n',
    [fixture]: 'export const fixtureAdapter: ModelAdapter = { encode: () => "" };\n',
  };
  const node = (path, name, kind) => ({ id: path, path, name, qualified: name, kind, line: 0, endLine: 0, character: docs[path].indexOf(name),
    version: 'test-v1', fields: [], methods: [], abstractMethods: [], overrides: [], unresolved: [] });
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return Response.json({ files: [adapter, implementation] });
    if (url.pathname === '/api/git.source') {
      const path = url.searchParams.get('path');
      return Response.json({ path, text: docs[path], version: 'test-v1' });
    }
    if (url.pathname === '/api/git.classes.typescript') {
      const includeTestsAndExamples = url.searchParams.get('includeTestsAndExamples') === '1';
      return Response.json({ language: 'typescript', includeTestsAndExamples,
        nodes: [node(adapter, 'ModelAdapter', 'interface'), node(implementation, 'createAdapter', 'factoryImplementation'), node(transport, 'Transport', 'interface'), node(driver, 'Driver', 'class'),
          node(other, 'createOtherAdapter', 'factoryImplementation'),
          ...(includeTestsAndExamples ? [node(fixture, 'fixtureAdapter', 'objectImplementation')] : [])],
        edges: [{ from: implementation, to: adapter, kind: 'implements' }, { from: implementation, to: transport, kind: 'dependency', parameters: ['transport'] }, { from: driver, to: transport, kind: 'implements' },
          { from: other, to: adapter, kind: 'implements' },
          ...(includeTestsAndExamples ? [{ from: fixture, to: adapter, kind: 'implements' }] : [])], skipped: [] });
    }
  }, requests));
  await ui.click(adapter);
  await ui.click('classes.title');
  const pane = ui.container.querySelector('.jb-class-window');
  assert.equal(pane.querySelector('header strong').textContent, ui.t('classes.languageTitle', { language: 'TypeScript' }));
  assert.equal(pane.querySelector('[data-kind=interface] .jb-class-name').textContent, 'ModelAdapter');
  assert.equal(pane.querySelector('[data-implements=true] title').textContent, ui.t('classes.implements'));
  assert.equal(pane.querySelector('[data-dependency=true] title').textContent, ui.t('classes.dependency') + ' · transport');
  const viewport = pane.querySelector('.jb-class-viewport');
  const canvas = pane.querySelector('.jb-class-canvas');
  const beforeZoom = canvas.style.transform;
  const pinch = new ui.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: -60, bubbles: true, cancelable: true });
  await act(async () => viewport.dispatchEvent(pinch));
  assert.equal(pinch.defaultPrevented, true);
  assert.notEqual(canvas.style.transform, beforeZoom);

  assert.ok([...pane.querySelectorAll('.jb-class-name')].some(button => button.textContent === 'Driver'));
  assert.equal(pane.querySelector('[data-kind=objectImplementation]'), null);
  const scope = pane.querySelector('input[type=checkbox]');
  await act(async () => scope.click());
  assert.equal(pane.querySelector('[data-kind=objectImplementation] .jb-class-name').textContent, 'fixtureAdapter');
  await act(async () => scope.click());
  assert.equal(pane.querySelector('[data-kind=objectImplementation]'), null);
  await ui.click('classes.tree');
  const tree = pane.querySelector('[role=tree]');
  const row = name => tree.querySelector('[role=treeitem][aria-label="' + name + '"]');
  await act(async () => row('Transport').querySelector('button').click());
  assert.equal(row('Transport').getAttribute('aria-expanded'), 'false');
  assert.equal(row('Driver'), null);
  assert.ok(row('ModelAdapter'), 'the parent interface remains visible');
  assert.ok(row('createAdapter'), 'the parent of the collapsed node remains visible');
  assert.ok(row('createOtherAdapter'), 'a sibling branch remains visible');
  const press = key => act(async () => tree.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })));
  await press('ArrowRight');
  assert.ok(row('Driver'), 'the keyboard reopens the same branch');
  await press('ArrowDown');
  assert.equal(row('Driver').getAttribute('aria-selected'), 'true');
  assert.ok(row('createOtherAdapter'), 'moving selection keeps the tree scope');
  assert.equal(requests.filter(request => request.name === '/api/git.classes.typescript').length, 3);
  await ui.click('classes.graph');
  const factory = pane.querySelector('[data-kind=factoryImplementation] .jb-class-name');
  await act(async () => factory.click());
  assert.equal(ui.editor().state.doc.toString(), docs[implementation]);
  assert.equal(pane.querySelector('[data-selected=true] .jb-class-name').textContent, 'createAdapter');
  assert.equal(requests.find(request => request.name === '/api/git.classes.typescript').params.get('path'), adapter);
});

test('Python class window displays declarations, navigates methods without an LSP and preserves its window when source changes', async context => {
 const nodes=[{id:'base',name:'Base',qualified:'Base',kind:'abstract',path:'base.py',line:0,character:6,version:'graph-v1',methods:[{name:'run',line:1,character:5}],abstractMethods:['run'],overrides:[],unresolved:[]},{id:'impl',name:'Impl',qualified:'Impl',kind:'class',path:'impl.py',line:0,character:6,version:'graph-v1',methods:[{name:'run',line:1,character:5}],abstractMethods:[],overrides:['run'],unresolved:[]}];
 let changed=false;
 const requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>({nodes,edges:[{from:'impl',to:'base'}],scanned:2,total:2,limited:false,skipped:[]})};
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:['base.py','impl.py']})};
  if(url.pathname==='/api/git.source'&&url.searchParams.get('path').endsWith('.py'))return {ok:true,json:async()=>({path:url.searchParams.get('path'),text:'class Impl:\n def run(self): pass\n',version:changed?'changed':'graph-v1'})};
 },requests));
 await ui.click('impl.py');await ui.click('classes.title');const doc=ui.dom.window.document, window=()=>doc.querySelector('.jb-class-window');
 assert.ok(window());assert.equal(window().dataset.dock,'right');assert.equal(window().querySelectorAll('.jb-class-card').length,2);
 const member=[...window().querySelectorAll('.jb-class-members button')].find(n=>n.textContent.includes('↥'));
 await act(async()=>member.click());assert.equal(ui.editor().state.selection.main.head,17);
 assert.ok(window(),'source navigation keeps relationships visible');
 changed=true;await act(async()=>member.click());assert.ok(window().textContent.includes(ui.t('classes.changed')));
 const dock=window().querySelector('select');await act(async()=>{dock.value='bottom';dock.dispatchEvent(new ui.dom.window.Event('change',{bubbles:true}));});
 assert.equal(window().dataset.dock,'bottom');
 const result={nodes:[...window().querySelectorAll('.jb-class-name')].map(n=>n.textContent),arrows:window().querySelectorAll('.jb-class-links g').length,dock:window().dataset.dock,readOnly:ui.editor().state.readOnly,usedLsp:requests.some(r=>r.name==='/api/git.definition')};
 assert.deepEqual(result,JSON.parse(readFileSync(new URL('./fixtures/class-graph.expected.json',import.meta.url),'utf8')));
 await act(async()=>window().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
 assert.equal(window(),null);
});

test('class window opens the public client, distinguishes factory associations and navigates their source with version checks', async context => {
 const files={
  'client.py':'"""Clients."""\nclass _Helper:\n def redirect(self): pass\n\nclass Client:\n def generate(self): pass\n',
  'contracts.py':'from typing import Protocol\nclass Port(Protocol):\n def generate(self): ...\n',
  'factory.py':'from contracts import Port\ndef create() -> Port:\n from client import Client\n return Client()\n',
 };
 const graph={...linkPythonClasses(Object.entries(files).map(([path,text])=>parsePythonClasses(path,text,'graph-v2'))),scanned:3,total:3,limited:false,skipped:[]};
 let changed=false;
 const requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>graph};
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:Object.keys(files)})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text:files[url.searchParams.get('path')]??'',version:changed?'changed':'graph-v2'})};
 },requests));
 await ui.click('client.py');await ui.click('classes.title');
 const doc=ui.dom.window.document,graphWindow=()=>doc.querySelector('.jb-class-window');
 assert.deepEqual([...graphWindow().querySelectorAll('.jb-class-name')].map(n=>n.textContent),['Client','Port']);
 assert.equal(graphWindow().querySelector('[data-selected=true]').getAttribute('aria-label'),'Client');
 assert.equal(graphWindow().querySelectorAll('g[data-factory=true]').length,1);
 const canvas=graphWindow().querySelector('.jb-class-viewport'),port=[...graphWindow().querySelectorAll('.jb-class-name')].find(node=>node.textContent==='Port');
 canvas.scrollLeft=35;canvas.scrollTop=17;
 await act(async()=>port.click());
 assert.equal(canvas.scrollLeft,35);assert.equal(canvas.scrollTop,17,'a visible card remains under the pointer for its second click');
 await act(async()=>graphWindow().querySelector('.jb-class-evidence summary').click());
 const evidence=graphWindow().querySelector('.jb-class-evidence button');
 assert.ok(evidence.textContent.includes('factory.py:4'));assert.ok(graphWindow().textContent.includes(ui.t('classes.factoryHint')));
 await act(async()=>evidence.click());
 assert.equal(ui.editor().state.doc.toString(),files['factory.py']);
 assert.equal(ui.editor().state.selection.main.head,files['factory.py'].lastIndexOf('Client()'));
 const result={nodes:[...graphWindow().querySelectorAll('.jb-class-name')].map(n=>n.textContent),factoryEdges:graphWindow().querySelectorAll('g[data-factory=true]').length,evidence:evidence.textContent,source:ui.editor().state.doc.lineAt(ui.editor().state.selection.main.head).number,usedLsp:requests.some(r=>r.name==='/api/git.definition')};
 assert.deepEqual(result,JSON.parse(readFileSync(new URL('./fixtures/class-factory.expected.json',import.meta.url),'utf8')));
 changed=true;await act(async()=>evidence.click());assert.ok(graphWindow().textContent.includes(ui.t('classes.changed')));
 await act(async()=>graphWindow().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
 changed=false;await ui.click('classes.title');
 assert.equal(graphWindow().querySelector('[data-selected=true]').getAttribute('aria-label'),'Port','factory files focus their annotated protocol');
 await act(async()=>graphWindow().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
 await ui.click('client.py');await ui.caret(files['client.py'].indexOf('redirect'));
 await ui.click('classes.title');
 assert.equal(graphWindow().querySelector('[data-selected=true]').getAttribute('aria-label'),'_Helper','toolbar uses the live caret rather than the original file target');
});

test('docked class diagrams share space with source, retain independent sizes and cancel drags on orientation changes', async context => {
 const text='"""Clients."""\nclass Client:\n def generate(self): pass\n';
 const graph={...linkPythonClasses([parsePythonClasses('client.py',text,'dock-v1')]),scanned:1,total:1,limited:false,skipped:[]};
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>graph};
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:['client.py']})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:'client.py',text,version:'dock-v1'})};
 }));
 paneGeometry(ui);
 const prototype=ui.dom.window.HTMLElement.prototype,original=prototype.getBoundingClientRect;
 let availableHeight=700;
 prototype.getBoundingClientRect=function(){
  const parent=ui.container.querySelector('.jb-reader-workspace'),vertical=parent&&ui.dom.window.getComputedStyle(parent).flexDirection!=='column';
  const root=ui.container.querySelector('.jb-code-browser'),size=(key,fallback)=>parseFloat(root.style.getPropertyValue('--jb-class-'+key))||fallback;
  let width=900,height=availableHeight;
  if(this.classList.contains('jb-class-window')){
   width=vertical?Math.min(size('width',360),614):900;
   height=vertical?availableHeight:Math.max(Math.min(160,availableHeight*.45),Math.min(size('height',300),availableHeight-Math.min(160,availableHeight*.6)-6));
  }else if(this.dataset.pane==='classes'){width=vertical?6:900;height=vertical?availableHeight:6;}
  else if(!this.classList.contains('jb-reader-workspace'))return original.call(this);
  return {x:0,y:0,left:0,top:0,right:width,bottom:height,width,height,toJSON(){}};
 };
 await ui.click('client.py');await ui.caret(text.indexOf('generate'));
 const editor=ui.editor();
 await ui.click('classes.title');await ui.resize();
 const pane=()=>ui.container.querySelector('.jb-class-window'),divider=()=>ui.container.querySelector('[data-pane=classes]'),root=()=>ui.container.querySelector('.jb-code-browser');
 const stored=()=>JSON.parse(ui.dom.window.localStorage.getItem('dsh.git-control.paneSizes')??'{}');
 const fire=async(type,x,y=0)=>act(async()=>divider().dispatchEvent(new ui.dom.window.PointerEvent(type,{pointerId:1,isPrimary:true,button:0,clientX:x,clientY:y,bubbles:true,cancelable:true})));
 assert.ok(pane().parentElement.contains(ui.container.querySelector('.jb-detail')),'source and diagram belong to the same split container');
 assert.equal(divider().getAttribute('aria-orientation'),'vertical');
 await fire('pointerdown',500);await fire('pointermove',400);
 assert.equal(root().style.getPropertyValue('--jb-class-width'),'460px');assert.equal(stored().classWidth,undefined);
 await fire('pointerup',400);assert.equal(stored().classWidth,460);
 await fire('pointerdown',500);await fire('pointermove',400);
 const dock=pane().querySelector('select');
 await act(async()=>{dock.value='bottom';dock.dispatchEvent(new ui.dom.window.Event('change',{bubbles:true}));});await ui.resize();
 assert.equal(root().style.getPropertyValue('--jb-class-width'),'460px','changing orientation cancels an unfinished drag');
 assert.equal(divider().getAttribute('aria-orientation'),'horizontal');
 await fire('pointerdown',0,300);await fire('pointermove',0,200);await fire('pointerup',0,200);
 assert.equal(stored().classHeight,400);assert.equal(stored().classWidth,460);
 availableHeight=240;await ui.resize();
 assert.equal(divider().getAttribute('aria-valuenow'),'108','a shorter host clamps the live height without overwriting the saved preference');
 assert.equal(stored().classHeight,400);
 assert.equal(ui.editor(),editor);assert.equal(editor.state.selection.main.head,text.indexOf('generate'));
 await act(async()=>pane().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})));
 assert.equal(pane(),null);assert.equal(divider(),null);assert.equal(ui.editor(),editor);
 await ui.click('classes.title');await ui.resize();
 await act(async()=>divider().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})));
 assert.equal(stored().classHeight,undefined);assert.equal(stored().classWidth,460);
});

test('class diagram fitting tracks available space while manual zoom retains its scale and bounded stage', async context => {
 const text='class Client: pass\n';
 const graph={...linkPythonClasses([parsePythonClasses('client.py',text,'fit-v1')]),scanned:1,total:1,limited:false,skipped:[]};
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>graph};
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:['client.py']})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:'client.py',text,version:'fit-v1'})};
 }));
 let width=320,height=200;
 for(const [key,value] of [['clientWidth',()=>width],['clientHeight',()=>height]]){
  const descriptor=Object.getOwnPropertyDescriptor(ui.dom.window.Element.prototype,key);
  Object.defineProperty(ui.dom.window.Element.prototype,key,{configurable:true,get(){return this.classList.contains('jb-class-viewport')?value():descriptor.get.call(this);}});
 }
 await ui.click('client.py');await ui.click('classes.title');
 const pane=()=>ui.container.querySelector('.jb-class-window'),stage=()=>pane().querySelector('.jb-class-stage');
 const press=label=>act(async()=>pane().querySelector('[aria-label="'+ui.t(label)+'"]').click());
 assert.equal(pane().querySelector('[aria-label="'+ui.t('classes.zoomReset')+'"]').textContent,'80%','opening preserves readable card text rather than shrinking a large graph into tiny labels');
 await press('classes.fit');assert.ok(parseFloat(stage().style.width)<=width);assert.ok(parseFloat(stage().style.height)<=height);
 await press('classes.zoomReset');assert.equal(pane().querySelector('[aria-label="'+ui.t('classes.zoomReset')+'"]').textContent,'100%');
 width=280;height=140;await ui.resize();
 assert.equal(pane().querySelector('[aria-label="'+ui.t('classes.zoomReset')+'"]').textContent,'100%','a resize does not override manual zoom');
 await press('classes.fit');assert.ok(parseFloat(stage().style.width)<=width);assert.ok(parseFloat(stage().style.height)<=height);
 assert.equal(pane().querySelector('[aria-label="'+ui.t('classes.fit')+'"]').getAttribute('aria-pressed'),'true');
});

test('editor height is restricted to the editor rather than its page-level tooltip host', async context => {
 const ui=await panel(context,server());
 await ui.click('src');await ui.click('main.ts');
 const view=ui.editor(),doc=ui.dom.window.document;
 const tooltipHost=[...doc.body.children].find(node=>node!==ui.container&&node.classList.contains(view.themeClasses.split(' ')[0]));
 assert.ok(tooltipHost,'external tooltips retain the editor theme');
 assert.equal(ui.dom.window.getComputedStyle(view.dom).height,'100%');
 assert.notEqual(ui.dom.window.getComputedStyle(tooltipHost).height,'100%','an empty tooltip container must not add a full page of height');
 await ui.reopen();assert.equal(tooltipHost.isConnected,false,'unmount removes the external tooltip container');
});

test('class hierarchy toggles with the diagram, expands methods and navigates by keyboard without remounting source', async context => {
 const files={'port.py':'from typing import Protocol\nclass Port(Protocol):\n def run(self): ...\n','client.py':'class Client:\n def run(self): pass\n','factory.py':'from port import Port\nfrom client import Client\ndef create() -> Port:\n return Client()\n'};
 const graph={...linkPythonClasses(Object.entries(files).map(([path,text])=>parsePythonClasses(path,text,'tree-v1'))),scanned:3,total:3,limited:false,skipped:[]},requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>graph};
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:Object.keys(files)})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text:files[url.searchParams.get('path')]??'',version:'tree-v1'})};
 },requests));
 await ui.click('client.py');const editor=ui.editor();await ui.click('classes.title');
 const pane=()=>ui.container.querySelector('.jb-class-window');
 const mode=async value=>act(async()=>[...pane().querySelectorAll('.jb-class-mode button')].find(node=>node.textContent===ui.t('classes.'+value)).click());
 await mode('tree');assert.equal(pane().querySelector('.jb-class-stage'),null);assert.equal(pane().querySelector('[role=treeitem][aria-label=Client]').getAttribute('aria-expanded'),'false');
 assert.ok(pane().querySelector('.jb-class-tree-badge').textContent.includes(ui.t('classes.factoryShort')));
 const tree=pane().querySelector('[role=tree]');
 const press=key=>act(async()=>tree.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true})));
 await press('ArrowRight');assert.equal(pane().querySelector('[role=treeitem][aria-label=Client]').getAttribute('aria-expanded'),'true');
 await press('ArrowDown');await press('Enter');assert.equal(ui.editor().state.selection.main.head,files['client.py'].indexOf('run'));
 const snapshot={rows:[...pane().querySelectorAll('[role=treeitem]')].map(row=>({label:row.getAttribute('aria-label'),level:row.getAttribute('aria-level')})),factory:pane().querySelector('.jb-class-tree-badge').textContent,editorRetained:ui.editor()===editor};
 assert.deepEqual(snapshot,JSON.parse(readFileSync(new URL('./fixtures/class-hierarchy.expected.json',import.meta.url),'utf8')));
 await mode('graph');assert.ok(pane().querySelector('.jb-class-stage'));await mode('tree');assert.equal(pane().querySelector('[aria-label=Client][role=treeitem]').getAttribute('aria-expanded'),'true');
 assert.equal(requests.filter(row=>row.name==='/api/git.classes').length,1,'switching presentations reuses the static index');
 await act(async()=>pane().dispatchEvent(new ui.dom.window.KeyboardEvent('keydown',{key:'Escape',bubbles:true})));await ui.click('classes.title');
 assert.ok(pane().querySelector('[role=tree]'),'the preferred presentation survives reopening');
});

test('library source tabs remain read-only, support further definitions and history, and explain expired references', async context => {
 const path='dsh-library://reference/client.pyi',displayPath='/environment/site-packages/example/client.pyi',text='class Client:\n def run(self): ...\n';
 let expired=false;
 const requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.definition')return {ok:true,json:async()=>({targets:[url.searchParams.get('path')===path?{path:'src/main.ts',line:0,character:0}:{path,displayPath,external:true,line:0,character:6}],external:0})};
  if(url.pathname==='/api/git.source'&&url.searchParams.get('path')===path)return expired?{ok:false,status:410,json:async()=>({code:'LIBRARY_SOURCE_EXPIRED',error:'expired'})}:{ok:true,json:async()=>({path,displayPath,external:true,text,version:'library-v1'})};
 },requests));
 await ui.click('src');await ui.click('main.ts');const editor=ui.editor();await ui.caret(6);await ui.key('F12');
 assert.equal(ui.editor(),editor);assert.equal(editor.state.readOnly,true);assert.equal(editor.state.doc.toString(),text);
 assert.ok(ui.container.querySelector('.jb-editor-status').textContent.includes(ui.t('files.library')));
 assert.equal(ui.container.querySelector('.jb-source-tab [aria-selected=true]').getAttribute('aria-label'),displayPath);
 const before=requests.length;await ui.key('F9');await ui.key('F5');
 assert.equal(requests.slice(before).some(row=>row.name.startsWith('/api/git.debug.')),false,'library browsing does not launch or set breakpoints');
 await ui.key('F12');assert.equal(ui.editor().state.doc.toString(),source['src/main.ts']);
 await ui.key('[',{ctrlKey:true});assert.equal(ui.editor().state.doc.toString(),text);
 await ui.key('[',{ctrlKey:true});expired=true;
 await act(async()=>ui.container.querySelector('[role=tab][aria-label="'+displayPath+'"]').click());
 assert.ok(ui.container.querySelector('[role=alert]').textContent.includes(ui.t('files.libraryExpired')));
});

test('class panel follows current file types, marks Python Beta and skips Python queries for unsupported files', async context => {
 const files={'index.js':'export const value = 1;\n','main.py':'class Client: pass\n','types.pyi':'class ProtocolType: ...\n'};
 const graph={...linkPythonClasses([parsePythonClasses('main.py',files['main.py'],'language-v1')]),scanned:1,total:1,limited:false,skipped:[]},requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:Object.keys(files)})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text:files[url.searchParams.get('path')],version:'language-v1'})};
  if(url.pathname==='/api/git.classes')return {ok:true,json:async()=>graph};
 },requests));
 const pane=()=>ui.container.querySelector('.jb-class-window'),count=()=>requests.filter(row=>row.name==='/api/git.classes').length;
 await ui.click('classes.title');assert.ok(pane().textContent.includes(ui.t('classes.mixedUnsupported')));assert.equal(count(),0);
 await ui.click('index.js');
 const javascript={title:pane().querySelector('header strong').textContent,message:pane().querySelector('[role=status]').textContent,scanCalls:count()};
 assert.equal(pane().querySelector('.jb-class-controls'),null);
 await ui.click('main.py');assert.equal(count(),1);assert.ok(pane().querySelector('.jb-class-card'));
 const python={title:pane().querySelector('header strong').textContent,beta:pane().querySelector('.jb-class-beta').textContent,scanCalls:count()};
 await ui.click('index.js');assert.equal(count(),1);assert.equal(pane().querySelector('.jb-class-card'),null);
 assert.deepEqual({javascript,python},JSON.parse(readFileSync(new URL('./fixtures/class-language.expected.json',import.meta.url),'utf8')));
 await ui.click('types.pyi');assert.equal(count(),2);assert.ok(pane().querySelector('.jb-class-beta'));
});

test('switching from Python to JavaScript cancels a pending class scan and ignores its late result', async context => {
 const text='class Client: pass\n',graph={...linkPythonClasses([parsePythonClasses('main.py',text,'late-v1')]),limited:false,skipped:[]};
 let complete;
 const requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.tree')return {ok:true,json:async()=>({files:['main.py','index.js']})};
  if(url.pathname==='/api/git.source')return {ok:true,json:async()=>({path:url.searchParams.get('path'),text:url.searchParams.get('path')==='main.py'?text:'const value = 1;',version:'late-v1'})};
  if(url.pathname==='/api/git.classes')return {ok:true,json:()=>new Promise(resolve=>{complete=resolve;})};
 },requests));
 await ui.click('main.py');await ui.click('classes.title');const request=requests.find(row=>row.name==='/api/git.classes');assert.ok(request);
 await ui.click('index.js');assert.equal(request.signal.aborted,true);
 await act(async()=>complete(graph));
 const pane=ui.container.querySelector('.jb-class-window');assert.equal(pane.querySelector('.jb-class-card'),null);assert.equal(pane.querySelector('header strong').textContent,'JavaScript 类关系');
});

test('history keeps changed files beside commits and opens only the selected historical file above without replacing source', async context => {
  const requests = [];
  const commit = { hash: 'a'.repeat(40), short: 'aaaaaaa', subject: 'Separate message fields', author: 'Demo', email: 'demo@example.test', date: '2026-11-09T12:00:00Z', parents: [] };
  const files = [{ path: 'src/main.ts', ins: 1, del: 1 }, { path: 'removed.py', ins: 0, del: 1 }];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.log') return { ok: true, json: async () => ({ commits: [commit] }) };
    if (url.pathname === '/api/git.commit') return { ok: true, json: async () => ({ ...commit, found: true, files, diff: '' }) };
    if (url.pathname === '/api/git.diff' && url.searchParams.has('commit')) return { ok: true, json: async () => ({ text: url.searchParams.get('path') === 'removed.py' ? '@@ -1 +0,0 @@\n-removed historical line' : '@@ -1 +1 @@\n-old historical value\n+new historical value' }) };
  }, requests));
  await ui.click('src'); await ui.click('main.ts');
  const editor = ui.editor(); await ui.caret(6);
  await ui.click('tabs.log');
  const row = ui.container.querySelector('.jb-logrow');
  await act(async () => row.dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  const history = ui.container.querySelector('.jb-log');
  assert.equal(history.firstElementChild.className, 'jb-log-list');
  assert.equal(history.lastElementChild.className, 'jb-logdetail');
  assert.equal(history.querySelector('.jb-diffbody'), null, 'history does not render an embedded patch');
  assert.equal(requests.find(request => request.name === '/api/git.commit').params.get('summary'), '1');
  assert.equal(requests.filter(request => request.name === '/api/git.diff').length, 0);
  await act(async () => history.querySelector('.jb-dfile').click());
  const preview = ui.container.querySelector('.jb-browser-seat .jb-commit-preview');
  assert.ok(preview.textContent.includes('new historical value'));
  const paired = preview.querySelector('.jb-dline-del').parentElement;
  assert.equal(paired.firstElementChild.textContent, '1-old historical value');
  assert.equal(paired.lastElementChild.textContent, '1+new historical value');
  assert.equal(ui.editor(), editor, 'working-tree editor remains mounted');
  assert.equal(ui.container.querySelector('.jb-editor-source').hidden, true);
  assert.equal(requests.find(request => request.name === '/api/git.diff').params.get('commit'), commit.hash);
  await ui.click('diff.split');
  assert.equal(preview.querySelector('.jb-split-diff'), null);
  await act(async () => history.querySelectorAll('.jb-dfile')[1].click());
  assert.ok(ui.container.querySelector('.jb-commit-preview').textContent.includes('removed historical line'));
  assert.equal(history.querySelectorAll('.jb-dfile')[1].getAttribute('aria-pressed'), 'true');
  await ui.click('log.closeDiff');
  assert.equal(ui.container.querySelector('.jb-editor-source').hidden, false);
  assert.equal(ui.editor(), editor);
  assert.equal(editor.state.selection.main.head, 6);
  assert.equal(requests.filter(request => request.name === '/api/git.source' && request.params.get('path') === 'removed.py').length, 0);
});

test('a delayed commit response cannot replace a newer selection and closing a diff cancels its read', async context => {
  const pending = new Map(), requests = [];
  const commits = ['a', 'b'].map(letter => ({ hash: letter.repeat(40), short: letter.repeat(7), subject: letter, author: 'Demo', date: '2026-11-09', parents: [] }));
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.log') return { ok: true, json: async () => ({ commits }) };
    if (url.pathname === '/api/git.commit') return new Promise(resolve => pending.set(url.searchParams.get('hash'), resolve));
    if (url.pathname === '/api/git.diff') return new Promise(resolve => pending.set('diff', resolve));
  }, requests));
  await ui.click('tabs.log');
  await act(async () => ui.container.querySelectorAll('.jb-logrow')[0].click());
  await act(async () => ui.container.querySelectorAll('.jb-logrow')[1].click());
  const response = commit => ({ ok: true, json: async () => ({ ...commit, found: true, files: [{ path: commit.subject + '.py', ins: 1, del: 0 }] }) });
  await act(async () => pending.get(commits[1].hash)(response(commits[1])));
  await act(async () => pending.get(commits[0].hash)(response(commits[0])));
  assert.equal(ui.container.querySelector('.jb-dfile').title, 'b.py');
  assert.equal(requests.find(request => request.name === '/api/git.commit').signal.aborted, true);
  await act(async () => ui.container.querySelector('.jb-dfile').click());
  await ui.click('log.closeDiff');
  assert.equal(requests.find(request => request.name === '/api/git.diff').signal.aborted, true);
  await act(async () => pending.get('diff')({ ok: true, json: async () => ({ text: '+stale' }) }));
  assert.equal(ui.container.querySelector('.jb-commit-preview'), null);
});

test('historical and working-tree diffs keep syntax colors in split and unified views', async context => {
  const commit = { hash: 'c'.repeat(40), short: 'ccccccc', subject: 'Update Python model', author: 'Demo', date: '2026-11-09', parents: [] };
  const patch = '@@ -1,2 +1,2 @@\n class Message:\n-    content = "before"\n+    content = "<after>"';
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.log') return { ok: true, json: async () => ({ commits: [commit] }) };
    if (url.pathname === '/api/git.commit') return { ok: true, json: async () => ({ ...commit, found: true, files: [{ path: 'src/message.py', ins: 1, del: 1 }] }) };
    if (url.pathname === '/api/git.diff') return { ok: true, json: async () => ({ text: patch }) };
  }));
  await ui.click('tabs.log'); await act(async () => ui.container.querySelector('.jb-logrow').click());
  await act(async () => ui.container.querySelector('.jb-dfile').click());
  const preview = ui.container.querySelector('.jb-commit-preview');
  assert.equal(preview.querySelector('.jb-syntax-keyword').textContent, 'class');
  assert.equal(preview.querySelector('.jb-dline-add .jb-syntax-string').textContent, '"<after>"');
  assert.equal(preview.querySelector('after'), null);
  await ui.click('diff.split');
  assert.equal(preview.querySelector('.jb-syntax-keyword').textContent, 'class');
  assert.equal(preview.querySelector('.jb-dline-del .jb-syntax-string').textContent, '"before"');
  assert.ok(ui.container.querySelector('style').textContent.includes('.jb-diffbody .jb-syntax-keyword{color:var(--shiki-token-keyword)}'));
});

test('AI actions appear only in the top toolbar and retain source, change and commit context', async context => {
  const sent = [], commit = { hash: 'd'.repeat(40), short: 'ddddddd', subject: 'Change model', author: 'Demo', date: '2026-11-09', parents: [] };
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.log') return { ok: true, json: async () => ({ commits: [commit] }) };
    if (url.pathname === '/api/git.commit') return { ok: true, json: async () => ({ ...commit, found: true, files: [{ path: 'src/main.ts', ins: 1, del: 1 }] }) };
    if (url.pathname === '/api/git.dispatch') { sent.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ ok: true, sessionId: 'explain' }) }; }
  }));
  const checkActions = () => {
    for (const key of ['review.button.task', 'review.button.explain']) {
      const buttons = [...ui.container.querySelectorAll('button')].filter(button => button.textContent === ui.t(key));
      assert.equal(buttons.length, 1, key);
      assert.equal(buttons[0].closest('.jb-toolbar'), ui.container.querySelector('.jb-toolbar'));
    }
  };
  const send = async () => {
    const input = ui.container.querySelector('.jb-review-input');
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(ui.dom.window.HTMLTextAreaElement.prototype, 'value').set.call(input, 'Explain this');
      input.dispatchEvent(new ui.dom.window.Event('input', { bubbles: true }));
    });
    await ui.click('review.send');
    await ui.click('review.cancel');
  };
  await ui.click('src'); await ui.click('main.ts'); checkActions();
  await ui.click('review.button.explain'); await send();
  assert.equal(sent.at(-1).target.path, 'src/main.ts');
  await ui.click('tabs.changes');
  await act(async () => ui.container.querySelector('[data-tool=changes] .jb-node[data-status=M]').click());
  checkActions(); await ui.click('review.button.task'); await send();
  assert.equal(sent.at(-1).target.path, 'src/main.ts');
  assert.equal(sent.at(-1).target.tag, ui.t('diff.unstaged'));
  await ui.click('tabs.log'); await act(async () => ui.container.querySelector('.jb-logrow').click());
  checkActions(); await ui.click('review.button.explain'); await send();
  assert.equal(sent.at(-1).target.path, commit.hash);
  await act(async () => ui.container.querySelector('.jb-dfile').click());
  checkActions(); await ui.click('review.button.task');
  await act(async () => ui.container.querySelector('.jb-commit-preview .jb-dline-add').click());
  await send();
  assert.equal(sent.at(-1).target.path, commit.hash);
  assert.deepEqual(sent.at(-1).code, ['+new']);
});

test('dragging tabs splits readers horizontally or vertically, preserves independent positions and merges them back', async context => {
  const requests = [], ui = await panel(context, server(null, requests));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(6); await ui.click('lib.ts'); await ui.caret(2);
  const group = id => ui.container.querySelector(`[data-editor-group=${id}]`);
  const editorFor = id => EditorView.findFromDOM(group(id).querySelector('.cm-content'));
  const primaryEditor = editorFor('primary');
  const transfer = { setData() {}, effectAllowed: '', dropEffect: '' };
  const fire = async (node, type, x = 0, y = 0) => act(async () => {
    const event = new ui.dom.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
    Object.defineProperty(event, 'dataTransfer', { value: transfer }); node.dispatchEvent(event);
  });
  group('primary').getBoundingClientRect = () => ({ left: 0, top: 0, width: 600, height: 400 });
  const mainTab = group('primary').querySelector('[role=tab][aria-label="src/main.ts"]').closest('.jb-source-tab');
  await fire(mainTab, 'dragstart'); await fire(group('primary'), 'dragover', 590, 200);
  assert.equal(group('primary').querySelector('.jb-editor-drop').dataset.side, 'right');
  await fire(group('primary'), 'drop', 590, 200);
  assert.ok(group('secondary')); assert.equal(ui.container.querySelector('.jb-editors-split').dataset.axis, 'x');
  assert.equal(editorFor('primary'), primaryEditor); assert.equal(primaryEditor.state.selection.main.head, 2);
  const secondaryEditor = editorFor('secondary'); assert.equal(secondaryEditor.state.selection.main.head, 6);
  assert.equal(requests.filter(request => request.name === '/api/git.debug.status').length, 1, 'both groups share one debugger');
  await act(async () => secondaryEditor.dispatch({ selection: { anchor: 10 } }));
  await ui.menu(group('secondary').querySelector('.jb-source-tab'), 'files.splitBelow');
  assert.equal(ui.container.querySelector('.jb-editors-split').dataset.axis, 'y');
  assert.equal(editorFor('secondary'), secondaryEditor); assert.equal(secondaryEditor.state.selection.main.head, 10);
  assert.ok(ui.container.querySelector('.jb-pane-divider[data-pane=editor]'));
  await fire(group('secondary').querySelector('.jb-source-tab'), 'dragstart');
  await fire(group('primary').querySelector('.jb-source-tabs'), 'drop', 300, 200);
  assert.equal(group('secondary'), null); assert.equal(ui.container.querySelectorAll('.cm-editor').length, 1);
  assert.equal(editorFor('primary'), primaryEditor); assert.equal(primaryEditor.state.selection.main.head, 10);
  assert.equal(group('primary').querySelectorAll('[role=tab]').length, 2);
});

test('workspace refresh resets navigation before rereading both editor groups without losing tabs or carets', async context => {
  let version = 1, finishRefresh, finishDefinition;
  const requests = [];
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.refresh') { assert.equal(options.method, 'POST'); return new Promise(resolve => { finishRefresh = () => { version = 2; resolve({ ok: true, json: async () => ({ ok: true, resetServices: 1 }) }); }; }); }
    if (url.pathname === '/api/git.definition') return new Promise(resolve => { finishDefinition = resolve; });
    if (url.pathname === '/api/git.source') return { ok: true, json: async () => ({ path: url.searchParams.get('path'), text: version === 1 ? source[url.searchParams.get('path')] : 'const refreshed = 123;\n', version: String(version) }) };
  }, requests));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(6); await ui.click('lib.ts');
  const libTab = ui.container.querySelector('[role=tab][aria-label="src/lib.ts"]');
  await ui.menu(libTab, 'files.splitRight');
  const group = name => ui.container.querySelector(`[data-editor-group=${name}]`);
  const primary = EditorView.findFromDOM(group('primary').querySelector('.cm-content'));
  const secondary = EditorView.findFromDOM(group('secondary').querySelector('.cm-content'));
  await act(async () => secondary.dispatch({ selection: { anchor: 5 } }));
  await act(async () => group('primary').querySelector('.cm-content').dispatchEvent(new ui.dom.window.KeyboardEvent('keydown', { key: 'F12', bubbles: true })));
  const oldDefinition = requests.find(request => request.name === '/api/git.definition');
  assert.ok(oldDefinition);
  const reads = requests.filter(request => request.name === '/api/git.source').length;
  await ui.click('repo.refresh');
  assert.equal(oldDefinition.signal.aborted, true);
  assert.equal(ui.button('repo.refresh').disabled, true);
  assert.equal(requests.filter(request => request.name === '/api/git.source').length, reads, 'do not read against the old service while reset is pending');
  await act(async () => finishDefinition({ ok: true, json: async () => ({ targets: [{ path: 'stale.ts', line: 0, character: 0 }], external: 0 }) }));
  await act(async () => finishRefresh());
  assert.equal(primary.state.doc.toString(), 'const refreshed = 123;\n');
  assert.equal(secondary.state.doc.toString(), 'const refreshed = 123;\n');
  assert.equal(EditorView.findFromDOM(group('primary').querySelector('.cm-content')), primary);
  assert.equal(EditorView.findFromDOM(group('secondary').querySelector('.cm-content')), secondary);
  assert.equal(primary.state.selection.main.head, 6); assert.equal(secondary.state.selection.main.head, 5);
  assert.equal(ui.container.querySelectorAll('.jb-source-tabs [role=tab]').length, 2);
  assert.equal(requests.some(request => request.name === '/api/git.source' && request.params.get('path') === 'stale.ts'), false);
  assert.equal(ui.button('repo.refresh').disabled, false);
});

test('a failed workspace reset preserves the reader, reports the error and can be retried', async context => {
  let fail = true;
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.refresh') return fail ? { ok: false, status: 500, json: async () => ({ error: 'reset failed' }) } : { ok: true, json: async () => ({ ok: true, resetServices: 0 }) };
  }));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(6);
  const editor = ui.editor(); await ui.click('repo.refresh');
  assert.equal(ui.editor(), editor); assert.equal(editor.state.selection.main.head, 6);
  assert.ok(ui.container.querySelector('[role=alert]').textContent.includes('reset failed'));
  fail = false; await ui.click('repo.refresh');
  assert.equal(ui.container.querySelector('[role=alert]'), null); assert.equal(ui.editor(), editor);
});

test('a missing refresh API still refreshes files and Git while identifying the unavailable navigation reset', async context => {
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.refresh') return { ok: false, status: 404, json: async () => { throw new SyntaxError('not JSON'); } };
  }));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(6);
  const editor = ui.editor(); await ui.click('repo.refresh');
  assert.equal(ui.container.querySelector('[role=alert]'), null);
  const message = ui.container.querySelector('[role=status]').textContent;
  assert.ok(message.includes('文件与 Git 已刷新')); assert.ok(message.includes('不支持重建导航缓存'));
  assert.ok(!message.includes('HTTP 404'));
  assert.equal(ui.editor(), editor); assert.equal(editor.state.selection.main.head, 6);
  assert.equal(ui.button('repo.refresh').disabled, false);
});

test('an older backend without refresh capabilities keeps basic refresh usable without calling a missing route', async context => {
  let version = 1;
  const requests = [];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.status') return { ok: true, json: async () => ({ isRepo: true, branch: 'main', changes: [], total: 0, shown: 0 }) };
    if (url.pathname === '/api/git.source') return { ok: true, json: async () => ({ path: url.searchParams.get('path'), version: String(version), text: version === 1 ? source[url.searchParams.get('path')] : 'const updated = 42;' }) };
    if (url.pathname === '/api/git.refresh') assert.fail('do not call an unadvertised capability');
  }, requests));
  await ui.click('src'); await ui.click('main.ts'); await ui.caret(6); const editor = ui.editor();
  version = 2; await ui.click('repo.refresh');
  assert.equal(ui.editor(), editor); assert.equal(editor.state.doc.toString(), 'const updated = 42;');
  assert.equal(editor.state.selection.main.head, 6);
  assert.equal(requests.some(request => request.name === '/api/git.refresh'), false);
  assert.equal(ui.container.querySelector('[role=alert]'), null);
  assert.ok(ui.container.querySelector('[role=status]').textContent.includes('不支持重建导航缓存'));
});

test('the file tree groups root folders first and sorts nested files and folders together', async context => {
  const files = [
    'examples/02-context/10-review.ts',
    'examples/02-context/02-tools/02-definition.ts',
    'examples/02-context/3-notes.ts',
    'examples/02-context/01-system.ts',
    'examples/02-context/02-tools/01-method.ts',
    '00-start.ts',
    '.editorconfig',
    '.dsh/cards/note.md',
    'src/main.ts',
  ];
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.tree') return Response.json({ files });
  }));
  const names = () => [...ui.container.querySelectorAll('.jb-tree .jb-filebutton .jb-filename')].map(row => row.textContent);
  const afterExamples = ['src', '00-start.ts', '.dsh', '.editorconfig'];
  assert.deepEqual(names(), ['examples', ...afterExamples]);
  await ui.click('examples');
  await ui.click('02-context');
  assert.deepEqual(names(), ['examples', '02-context', '01-system.ts', '02-tools', '3-notes.ts', '10-review.ts', ...afterExamples]);
  await ui.click('02-tools');
  assert.deepEqual(names(), ['examples', '02-context', '01-system.ts', '02-tools', '01-method.ts', '02-definition.ts', '3-notes.ts', '10-review.ts', ...afterExamples]);
});

test('file tree toggles ignored local configuration without changing the default listing', async context => {
 const requests=[];
 const ui=await panel(context,server(url=>{
  if(url.pathname==='/api/git.tree') return {ok:true,json:async()=>({files:url.searchParams.get('includeIgnored')==='1'?['config/harness.local.json','README.md']:['README.md']})};
 },requests));
 const toggle=()=>ui.container.querySelector('button[aria-label="'+ui.t('tree.showIgnored')+'"]');
 assert.equal(toggle().getAttribute('aria-pressed'),'false');
 await ui.click('tree.showIgnored');
 assert.equal(toggle().getAttribute('aria-pressed'),'true');
 assert.ok(ui.container.textContent.includes('config'));
 await ui.click('config');assert.ok(ui.container.textContent.includes('harness.local.json'));
 await ui.reopen();
 assert.equal(toggle().getAttribute('aria-pressed'),'true');
 await ui.click('tree.showIgnored');
 assert.equal(toggle().getAttribute('aria-pressed'),'false');
 assert.ok(!ui.container.textContent.includes('harness.local.json'));
});

test('a non-Git workspace starts with a full file tree and opens a preview on selection', async context => {
  const ui = await panel(context, server(url => {
    if (url.pathname === '/api/git.status') return { ok: true, json: async () => ({ isRepo: false }) };
    if (url.pathname === '/api/git.tree') return { ok: true, json: async () => ({ files: ['note.md'] }) };
    if (url.pathname === '/api/git.source') return { ok: true, json: async () => ({ path: 'note.md', text: '# Note', version: '1' }) };
  }));
  const workspace = () => ui.container.querySelector('.jb-code-workspace');
  assert.equal(workspace().dataset.treeOnly, 'true');
  await ui.click('note.md');
  assert.equal(workspace().dataset.treeOnly, 'false');
  assert.ok(ui.container.querySelector('.jb-source-tab'));
});

test('the source editor accepts input, saves in place, and retains a conflicting draft', async context => {
  let writes = 0, disk = 'first, second', revision = 'first';
  const ui = await panel(context, server((url, options) => {
    if (url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/main.ts') {
      return { ok: true, json: async () => ({ path: 'src/main.ts', text: disk, version: revision, writeVersion: revision }) };
    }
    if (url.pathname === '/api/git.source' && url.searchParams.get('path') === 'src/lib.ts') {
      return Response.json({ path: 'src/lib.ts', text: 'export const value = 1;', version: 'lib-v1', writeVersion: 'lib-v1' });
    }
    if (url.pathname === '/api/git.source.save') {
      const request = JSON.parse(options.body);
      if (++writes === 1) {
        assert.equal(request.writeVersion, 'first');
        disk = request.text;
        revision = 'saved';
        return { ok: true, json: async () => ({ version: revision, writeVersion: revision }) };
      }
      assert.equal(request.writeVersion, 'saved');
      disk = 'disk version';
      return { ok: false, status: 409, json: async () => ({ code: 'SOURCE_SAVE_CONFLICT', error: 'changed' }) };
    }
  }), { platform: 'Linux x86_64' });
  await ui.click('src');
  await ui.click('main.ts');
  let editor = ui.editor();
  assert.equal(editor.contentDOM.getAttribute('contenteditable'), 'true');
  await act(async () => editor.dispatch({ changes: { from: 5, to: 6 }, selection: { anchor: 5 } }));
  await act(async () => editor.dispatch({ changes: { from: 5, insert: ',' }, selection: { anchor: 6 } }));
  assert.equal(editor.state.doc.toString(), disk);
  assert.equal(editor.state.selection.main.head, 6);
  assert.equal(writes, 0);
  assert.equal(ui.container.querySelector('.jb-inline-editor'), null, 'restoring the original releases the draft');
  await ui.click('lib.ts');
  assert.equal(ui.editor().contentDOM.getAttribute('contenteditable'), 'true');
  await ui.click('main.ts');
  editor = ui.editor();

  await act(async () => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'saved change' } }));
  assert.equal(ui.editor(), editor);
  assert.ok(!editor.dom.closest('.jb-sourcebody').hasAttribute('inert'));
  await ui.key('s', { ctrlKey: true });
  assert.equal(disk, 'saved change');
  assert.equal(ui.editor(), editor);
  assert.equal(editor.state.doc.toString(), 'saved change');
  await act(async () => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'my draft' } }));
  await ui.click('edit.save');
  await ui.click('edit.latest');
  assert.equal(ui.container.querySelector('.jb-edit-latest').textContent, 'disk version');
  assert.equal(editor.state.doc.toString(), 'my draft');
  assert.equal(ui.container.querySelector('dialog'), null);
  await ui.click('lib.ts');
  assert.equal(ui.container.querySelector('.jb-inline-editor').hidden, true);
  await ui.click('main.ts');
  assert.equal(ui.container.querySelector('.jb-inline-editor').hidden, false);
  assert.equal(ui.editor().state.doc.toString(), 'my draft');
  await act(async () => ui.container.querySelector('.jb-source-tab[data-active=true] .jb-source-tab-close').click());
  assert.ok(ui.container.querySelector('.jb-inline-editor'));
  await ui.click('edit.discard');
  assert.equal(ui.container.querySelector('.jb-inline-editor'), null);
  assert.equal(writes, 2);
});
