import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture } from './support/host.mjs';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';

test('hover resolves the contextual TypeScript property and its documentation across files', async t => {
  const h = await fixture(t);
  const path = 'src/request.ts';
  await fs.writeFile(join(h.root, 'src', 'contract.ts'), 'export interface ModelRequest {\n  /** Complete conversation history. */\n  messages: string[];\n}\n');
  await fs.writeFile(join(h.root, path), "import type { ModelRequest } from './contract.js';\nconst request: ModelRequest = { messages: [] };\n");
  const source = await h.call('source', { path });
  const query = { path, line: '1', character: '32', version: source.version };
  const result = await h.call('hover', query);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.match(result.hover.signature, /messages: string\[\]/);
  assert.equal(result.hover.documentation, 'Complete conversation history.');
  assert.equal((await h.call('hover', { ...query, version: 'stale' })).code, 'SOURCE_CHANGED');
  assert.equal((await h.call('hover', { ...query, character: '999' })).code, 'INVALID_POSITION');
});

test('interface method navigation leads to its contextual factory implementation', async t => {
  const h = await fixture(t);
  const path = 'src/contracts.ts';
  await fs.writeFile(join(h.root, path), 'export interface ModelPort { generate(): string }\n');
  await fs.writeFile(join(h.root, 'src/port.ts'), "import type { ModelPort } from './contracts.js';\nexport function createPort(): ModelPort {\n  return { generate() { return 'output'; } };\n}\n");
  await fs.writeFile(join(h.root, 'src/port.test.ts'), "import type { ModelPort } from './contracts.js';\nexport const mock: ModelPort = { generate() { return 'test'; } };\n");
  const { version } = await h.call('source', { path });
  const position = { path, line: '0', character: '30', version };
  const expected = [{ path: 'src/port.ts', line: 2, character: 11 }];
  for (const kind of [undefined, 'implementation']) {
    const result = await h.call('definition', { ...position, ...(kind ? { kind } : {}) });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.implementation, true);
    assert.deepEqual(result.targets, expected);
  }
  const usage = await h.definition('src/port.ts', 1, 'ModelPort');
  assert.deepEqual(usage.targets, [{ path, line: 0, character: 17 }]);
  assert.equal(usage.implementation, undefined);
});

test('interface member navigation includes frozen factory methods even when the LSP finds only tests', async t => {
  let root;
  const h = await fixture(t, { query: async request => {
    const definition = request.operation === 'goToDefinition';
    assert.equal(request.operation, definition ? 'goToDefinition' : 'goToImplementation');
    const path = definition ? 'src/adapter.ts' : 'src/adapter.test.ts';
    return { kind: 'locations', locations: [{ uri: pathToFileURL(join(root, path)).href,
      range: { start: { line: 0, character: definition ? 27 : 0 }, end: { line: 0, character: definition ? 33 : 1 } } }] };
  } });
  root = h.root;
  const path = 'src/adapter.ts';
  const files = {
    'src/adapter.ts': 'export interface Adapter { decode(body: string): string }\n',
    'src/factory.ts': "import type { Adapter } from './adapter.js';\nexport function createAdapter(): Adapter {\n  return Object.freeze({ decode(body: string) { return body; } });\n}\n",
    'src/adapter.test.ts': "import type { Adapter } from './adapter.js';\nexport const mock: Adapter = { decode(body) { return body; } };\n",
    'src/decoy.ts': 'interface DifferentAdapter { decode(body: string): string }\nfunction decoy(): DifferentAdapter { return Object.freeze({ decode(body: string) { return body; } }); }\n',
  };
  for (const [name, text] of Object.entries(files)) await fs.writeFile(join(root, name), text);
  const { version } = await h.call('source', { path });
  const character = files[path].indexOf('decode');
  for (const kind of [undefined, 'implementation']) {
    const result = await h.call('definition', { path, version, line: 0, character, ...(kind ? { kind } : {}) });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.implementation, true);
    assert.deepEqual(result.targets, [{ path: 'src/factory.ts', line: 2, character: 25 }]);
  }
  const { nodes } = await h.call('classes.typescript', { path });
  const factory = nodes.find(node => node.name === 'createAdapter');
  assert.deepEqual(factory.methods.map(method => method.name), ['decode']);
});

test('signature help reads unsaved call arguments and shows defaults and documentation', async t => {
  const h = await fixture(t);
  const path = 'src/main.ts';
  const body = "import { createModel } from './model.js';\nawait createModel";
  await fs.writeFile(join(h.root, path), body);
  await fs.writeFile(join(h.root, 'src/model.ts'), [
    'type CreateModelOptions = { verbose?: boolean };',
    '/** Create a model port.',
    ' * @param options - Optional adapter configuration.',
    ' * @param retries - Maximum retries.',
    ' */',
    'export async function createModel(options: CreateModelOptions = {}, retries = 2) {}',
  ].join('\n'));
  const { version } = await h.call('source', { path });
  const hint = (suffix, base = version) => h.call('signatureHelp', {
    path, version: base, line: '1', character: String(('await createModel' + suffix).length),
  }, { method: 'POST', body: JSON.stringify({ text: body + suffix }) });
  const first = await hint('(');
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.signature.argument, 0);
  assert.deepEqual(first.signature.parameters, ['options: CreateModelOptions = {}', 'retries: number = 2']);
  assert.match(first.signature.parameterDocumentation, /Optional adapter configuration/);
  const second = await hint('({}, ');
  assert.equal(second.signature.argument, 1);
  assert.match(second.signature.parameterDocumentation, /Maximum retries/);
  assert.equal((await hint('({}, ', 'stale')).code, 'SOURCE_CHANGED');
  assert.equal((await h.call('source', { path })).text, body);
});

test('TypeScript call sequences follow resolved workspace implementations in call order', async t => {
  const h = await fixture(t);
  const entry = 'src/entry.ts', helper = 'src/helper.ts';
  await fs.writeFile(join(h.root, helper), "export function wrap(value: string) { return value; }\nexport function leaf() { return 'leaf'; }\n");
  const lines = [
    "import { wrap, leaf } from './helper.js';",
    'declare function dynamic(): boolean;',
    'function visit() { visit(); }',
    'export class Activity {',
    '  async run() {',
    '    if (dynamic()) await wrap(leaf());',
    '    visit();',
    '    console.log("done");',
    '  }',
    '}',
    'new Activity().run();',
  ];
  await fs.writeFile(join(h.root, entry), lines.join('\n'));
  const { version } = await h.call('source', { path: entry });
  const input = { path: entry, version, line: '10', character: String(lines[10].indexOf('run')) };
  const result = await h.call('callSequence', input);
  assert.equal(result.status, 200, JSON.stringify(result));
  const { sequence } = result;
  assert.equal(sequence.entry.name, 'run');
  assert.equal(sequence.entry.owner, 'Activity');
  assert.equal(sequence.entry.line, 4);
  assert.deepEqual(sequence.invocation, {
    kind: 'async', site: { path: entry, version, line: 10, character: 0 },
  });
  assert.equal(sequence.limited, false);
  assert.deepEqual(sequence.steps.map(step => [step.label, step.depth, step.status, step.awaited, step.guarded]), [
    ['dynamic', 1, 'declaration', false, false],
    ['leaf', 1, 'resolved', false, true],
    ['wrap', 1, 'resolved', true, true],
    ['visit', 1, 'resolved', false, false],
    ['visit', 2, 'recursive', false, false],
    ['console.log', 1, 'external', false, false],
  ]);
  assert.equal(sequence.steps[1].to.path, helper);
  assert.equal(sequence.steps[1].site.line, 5);
  assert.equal((await h.call('callSequence', { ...input, version: 'stale' })).code, 'SOURCE_CHANGED');
});

test('JavaScript call sequences expand inferred functions across modules and stop at dynamic calls', async t => {
  const h = await fixture(t);
  const path = 'src/root.js';
  await fs.writeFile(join(h.root, 'src', 'worker.js'), 'function tail() {}\nexport const work = () => tail();\n');
  await fs.writeFile(join(h.root, path), "import { work } from './worker.js';\nexport function start(callback) { work(); callback(); }\n");
  const { version } = await h.call('source', { path });
  const result = await h.call('callSequence', { path, version, line: '1', character: '17' });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual(result.sequence.invocation, { kind: 'sync' });
  assert.deepEqual(result.sequence.steps.map(step => [step.label, step.depth, step.status]), [
    ['work', 1, 'resolved'], ['tail', 2, 'resolved'], ['callback', 1, 'unresolved'],
  ]);
});

test('call sequences expand every matching frozen registry key and the installed JavaScript implementation', async t => {
  const h = await fixture(t);
  const entry = 'src/registry.ts';
  const lines = [
    "import { work } from 'sequence-library';",
    'function open() { work(); }',
    'function close() { Object.freeze({}); }',
    'const routes = Object.freeze({ open, close });',
    "export function run(key: 'open' | 'close') { routes[key](); }",
    'export function fixed() { routes.open(); }',
  ];
  await fs.writeFile(join(h.root, entry), lines.join('\n'));
  const library = join(h.root, 'node_modules', 'sequence-library');
  await fs.mkdir(library, { recursive: true });
  await fs.writeFile(join(library, 'package.json'), JSON.stringify({ name: 'sequence-library', main: './index.js', types: './index.d.ts' }));
  await fs.writeFile(join(library, 'index.d.ts'), 'export function work(): void;\n');
  await fs.writeFile(join(library, 'index.js'), "function end() {}\nfunction factory() { return () => end(); }\nconst tail = factory();\nexports.work = function work() { tail(); };\n");
  const { version } = await h.call('source', { path: entry });
  const call = await h.call('callSequence', { path: entry, version, line: '4', character: '16' });
  assert.equal(call.status, 200, JSON.stringify(call));
  assert.deepEqual(call.sequence.steps.filter(step => step.branch).map(step => [step.branch, step.to.name]), [['open', 'open'], ['close', 'close']]);
  const chain = call.sequence.steps.map(step => [step.label, step.depth, step.status]);
  assert.deepEqual(chain, [
    ['routes[key]', 1, 'resolved'], ['work', 2, 'resolved'], ['tail', 3, 'resolved'], ['end', 4, 'resolved'],
    ['routes[key]', 1, 'resolved'], ['Object.freeze', 2, 'external'],
  ]);
  const installed = call.sequence.steps[1].to;
  assert.match(installed.path, /^dsh-library:\/\//);
  assert.equal((await h.call('source', { path: installed.path })).version, installed.version);
  assert.equal(call.sequence.steps.at(-1).participant, 'Object');
});

test('hover prefers the host language service and rejects a response for a changed source', async t => {
  let entered, finish;
  const started = new Promise(resolve => { entered = resolve; });
  const h = await fixture(t, { query: request => {
    assert.equal(request.operation, 'hover');
    assert.equal(request.filePath, 'src/main.ts');
    entered();
    return new Promise(resolve => { finish = resolve; });
  } });
  const path = 'src/main.ts';
  const { version } = await h.call('source', { path });
  const pending = h.call('hover', { path, version, line: '0', character: '9' });
  await started;
  await fs.appendFile(join(h.root, path), '// Different source\n');
  finish({ kind: 'hover', hover: { contents: 'Stale documentation' } });
  assert.equal((await pending).code, 'SOURCE_CHANGED');
});

test('the compiler keeps separate Promise declarations and identifies standard-library files', async t => {
  const h = await fixture(t);
  const path = 'src/promise.ts';
  await fs.writeFile(join(h.root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022' } }));
  await fs.writeFile(join(h.root, path), 'export type Pending = Promise<string>;\n');
  const { version } = await h.call('source', { path });
  const result = await h.call('definition', { path, version, line: '0', character: '24' });
  assert.equal(result.status, 200);
  assert.ok(result.targets.length > 1);
  assert.ok(result.targets.every(target => target.standardLibrary && /lib\..*\.d\.ts$/.test(target.displayPath)));
});

test('hover identifies built-ins and preserves examples for same-named project symbols', async t => {
  const h = await fixture(t);
  const path = 'src/async.ts';
  const lines = [
    'export const result = Promise.all([1, 2]);',
    'export type Pending = Promise<number[]>;',
    'export function project() {',
    '  /** Project-level helper.',
    '   * @example',
    '   * ```ts',
    '   * Promise(10);',
    '   * ```',
    '   */',
    '  function Promise(n: number) { return n; }',
    '  return Promise(10);',
    '}',
  ];
  await fs.writeFile(join(h.root, path), lines.join('\n') + '\n');
  const { version } = await h.call('source', { path });
  const hover = async (line, name) => {
    const result = await h.call('hover', { path, version, line: String(line), character: String(lines[line].indexOf(name)) });
    assert.equal(result.status, 200, JSON.stringify(result));
    return result.hover;
  };
  assert.equal((await hover(0, 'Promise')).standardLibrary, 'Promise');
  assert.equal((await hover(0, 'all')).standardLibrary, 'PromiseConstructor.all');
  assert.equal((await hover(1, 'Promise')).standardLibrary, 'Promise');
  const project = await hover(10, 'Promise');
  assert.equal(project.standardLibrary, undefined);
  assert.equal(project.documentation, 'Project-level helper.');
  assert.deepEqual(project.examples, ['```ts\nPromise(10);\n```']);
});

test('saving an ignored .env file uses the registered workspace and rejects stale or denied writes', async t => {
  const h = await fixture(t);
  const path = '.env', file = join(h.root, path), outside = join(h.base, 'outside.txt');
  const original = '\uFEFFVALUE=old\r\n', edited = '\uFEFFVALUE=new\r\n';
  await fs.appendFile(join(h.root, '.gitignore'), '.env\n');
  await fs.writeFile(file, original);
  await fs.writeFile(outside, 'outside');
  await fs.symlink(outside, join(h.root, 'outside-link'));
  const version = async target => {
    const stat = await fs.stat(target, { bigint: true });
    return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  };
  const stat = h.ctx.fs.stat;
  h.ctx.fs.stat = async target => {
    const entry = await stat(target);
    return entry ? { ...entry, version: await version(target.targetKey) } : entry;
  };
  let mode = 'workspace-write', writeError;
  const get = h.ctx.get;
  h.ctx.get = name => name === 'sandboxPolicy' ? { resolve: () => ({ mode, workspaceRoot: join(h.base, 'host-default') }) } : get(name);
  h.ctx.fs.writeText = async (target, text, intent, signal, policy) => {
    if (policy.mode === 'read-only') throw Object.assign(new Error('sandbox denial'), { code: 'FS_SANDBOX_DENIED' });
    assert.deepEqual(policy, { mode: 'workspace-write', workspaceRoot: h.root });
    assert.equal(target.targetKey, file);
    assert.deepEqual(intent, { kind: 'replaceIfVersion', version: await version(file) });
    if (writeError) throw Object.assign(new Error('write failed'), { code: writeError });
    signal.throwIfAborted();
    await fs.writeFile(file, text);
    return { version: await version(file) };
  };
  assert.ok((await h.call('tree', { includeIgnored: '1' })).files.includes(path));
  const opened = await h.call('source', { path });
  assert.equal(opened.text, original);
  const save = (text, source = opened, params = {}) => h.call('source.save', { path, ...params }, {
    method: 'POST', body: JSON.stringify({ text, version: source.version, writeVersion: source.writeVersion }),
  });
  assert.equal((await save(edited, opened, { cwd: h.base })).status, 403);
  assert.equal((await save(edited, opened, { path: 'outside-link' })).code, 'SOURCE_OUTSIDE_WORKSPACE');
  assert.equal(await fs.readFile(outside, 'utf8'), 'outside');
  mode = 'read-only';
  assert.equal((await save(edited)).code, 'SOURCE_SAVE_DENIED');
  mode = 'workspace-write';
  writeError = 'FS_PERMISSION_DENIED';
  assert.equal((await save(edited)).code, 'SOURCE_SAVE_PERMISSION');
  writeError = 'FS_NOT_REGULAR_FILE';
  assert.equal((await save(edited)).code, 'SOURCE_SAVE_CONFLICT');
  assert.equal(await fs.readFile(file, 'utf8'), original);
  writeError = undefined;
  const saved = await save(edited);
  assert.equal(saved.status, 200);
  assert.equal(await fs.readFile(file, 'utf8'), edited);
  assert.equal((await save(original)).code, 'SOURCE_SAVE_CONFLICT');
  assert.equal((await save(original, saved)).status, 200);
});

test('tree includes tracked and new files plus ignored .dsh files within the current workspace', async t => {
  const h = await fixture(t);
  await fs.appendFile(join(h.root, '.gitignore'), '\n.dsh/\n');
  for (const directory of [h.root, join(h.root, 'src')]) {
    await fs.mkdir(join(directory, '.dsh/cards'), { recursive: true });
    await fs.writeFile(join(directory, '.dsh/cards/note.md'), '# Personal note\n');
  }
  const tree = await h.call('tree');
  assert.equal(tree.status, 200);
  assert.ok(tree.files.includes('src/shapes.ts'));
  assert.ok(tree.files.includes('new.js'));
  assert.ok(!tree.files.includes('ignored.txt'));
  assert.ok(tree.files.includes('.dsh/cards/note.md'));
  assert.ok(!tree.files.includes('src/.dsh/cards/note.md'));
  assert.equal((await h.call('source', { path: '.dsh/cards/note.md' })).text, '# Personal note\n');
  const sub = await h.call('tree', { cwd: join(h.root, 'src') });
  assert.deepEqual(sub.files, ['.dsh/cards/note.md', 'main.ts', 'shapes.ts']);
});

test('tree can show ignored local configuration without dependency caches or changing Git ignore rules', async t => {
 const h = await fixture(t);
 await fs.appendFile(join(h.root, '.gitignore'), '\nconfig/*.local.json\nnode_modules/\n.venv/\n');
 for (const dir of ['config','node_modules/pkg','.venv/lib']) await fs.mkdir(join(h.root, dir), { recursive: true });
 for (const path of ['config/harness.local.json','node_modules/pkg/index.js','.venv/lib/module.py']) await fs.writeFile(join(h.root,path), '{}');
 assert.ok(!(await h.call('tree')).files.includes('config/harness.local.json'));
 const shown = await h.call('tree', { includeIgnored: '1' });
 assert.ok(shown.files.includes('config/harness.local.json'));
 assert.ok(!shown.files.includes('node_modules/pkg/index.js'));
 assert.ok(!shown.files.includes('.venv/lib/module.py'));
 assert.ok(!(await h.call('tree')).files.includes('config/harness.local.json'));
});

test('show ignored lists files inside an ignored embedded repository', async t => {
 const h = await fixture(t);
 const nested = join(h.root, 'local-project');
 await fs.mkdir(nested);
 execFileSync('git', ['init', '-q', nested]);
 await fs.writeFile(join(nested, 'notes.md'), '# Local notes');
 await fs.appendFile(join(h.root, '.gitignore'), '\nlocal-project/\n');
 assert.ok(!(await h.call('tree')).files.includes('local-project/notes.md'));
 const shown = await h.call('tree', { includeIgnored: '1' });
 assert.ok(shown.files.includes('local-project/notes.md'));
 assert.equal((await h.call('source', { path: 'local-project/notes.md' })).text, '# Local notes');
});

test('real compiler resolves imported alias, type, local shadowing, UTF-16 columns and JavaScript', async t => {
  const h = await fixture(t);
  let result = await h.definition('src/main.ts', 2, 'draw');
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.engine, 'typescript');
  assert.deepEqual(result.targets, [{ path: 'src/shapes.ts', line: 1, character: 16 }]);
  result = await h.definition('src/main.ts', 1, 'Shape');
  assert.deepEqual(result.targets, [{ path: 'src/shapes.ts', line: 0, character: 17 }]);
  result = await h.definition('src/main.ts', 3, 'draw', 40);
  assert.deepEqual(result.targets, [{ path: 'src/main.ts', line: 3, character: 25 }]);
  result = await h.definition('new.js', 1, 'hello');
  assert.deepEqual(result.targets, [{ path: 'new.js', line: 0, character: 9 }]);
});

test('type navigation resolves the type of a variable in TypeScript and Python', async t => {
  const h = await fixture(t);
  const lookup = async (path, line, name) => {
    const source = await h.call('source', { path });
    return h.call('definition', { path, line, character: source.text.split('\n')[line].indexOf(name), version: source.version, kind: 'type' });
  };
  const ts = await lookup('src/main.ts', 1, 'shape');
  assert.deepEqual(ts.targets, [{ path: 'src/shapes.ts', line: 0, character: 17 }]);
  await fs.writeFile(join(h.root, 'model.py'), 'class ModelRequest:\n    pass\n');
  await fs.writeFile(join(h.root, 'client.py'), 'from model import ModelRequest\n\nclass Client:\n    def stream(self, request: ModelRequest):\n        return self, request\n');
  const request = await lookup('client.py', 4, 'request');
  assert.equal(request.status, 200, JSON.stringify(request));
  assert.deepEqual(request.targets, [{ path: 'model.py', line: 0, character: 6 }]);
  const self = await lookup('client.py', 4, 'self');
  assert.deepEqual(self.targets, [{ path: 'client.py', line: 2, character: 6 }]);
});

test('source rejects traversal, escaping symlinks, binary, oversized and missing files', async t => {
  const h = await fixture(t);
  await fs.writeFile(join(h.base, 'secret.ts'), 'private');
  await fs.symlink(join(h.base, 'secret.ts'), join(h.root, 'escape.ts'));
  await fs.writeFile(join(h.root, 'binary'), Buffer.from([0, 1]));
  await fs.writeFile(join(h.root, 'large'), 'x'.repeat(512 * 1024 + 1));
  for (const [path, expected] of [['../secret.ts', 400], ['escape.ts', 403], ['binary', 415], ['large', 413], ['missing', 404]]) {
    assert.equal((await h.call('source', { path })).status, expected, path);
  }
  assert.equal((await h.call('source', { cwd: h.base, path: 'secret.ts' })).status, 403);
});

test('stale source positions are rejected before provider invocation and unsupported languages are explicit', async t => {
  let calls = 0;
  const h = await fixture(t, { query: () => { calls++; } });
  const source = await h.call('source', { path: 'src/main.ts' });
  await fs.appendFile(join(h.root, 'src/main.ts'), '\n');
  const result = await h.call('definition', { path: 'src/main.ts', line: '0', character: '1', version: source.version });
  assert.equal(result.code, 'SOURCE_CHANGED'); assert.equal(calls, 0);
  const plain = await fixture(t);
  await fs.writeFile(join(plain.root, 'read.rs'), 'println!(1)');
  assert.equal((await plain.definition('read.rs', 0, 'println')).code, 'NAVIGATION_UNAVAILABLE');
});

test('LSP results are used without compiler fallback; external and escaping targets cannot be opened', async t => {
  let h;
  const lsp = { query: async request => {
    assert.equal(request.operation, 'goToDefinition');
    return { kind: 'locations', locations: [
      { uri: pathToFileURL(join(h.root, 'src/shapes.ts')).href, range: { start: { line: 0, character: 17 } } },
      { uri: pathToFileURL(join(h.base, 'secret.ts')).href, range: { start: { line: 0, character: 0 } } },
    ] };
  } };
  h = await fixture(t, lsp);
  const result = await h.definition('src/main.ts', 1, 'Shape');
  assert.equal(result.engine, 'lsp'); assert.equal(result.external, 1);
  assert.deepEqual(result.targets, [{ path: 'src/shapes.ts', line: 0, character: 17 }]);
});

test('library definitions open through workspace-scoped references and support further navigation without arbitrary path reads', async t => {
 let h, next;
 const lsp={query:async request=>{
  if(request.filePath.startsWith('/'))assert.equal(request.filePath,join(h.base,'library.pyi'));
  return {kind:'locations',locations:[{uri:next,range:{start:{line:0,character:6}}}]};
 }};
 h=await fixture(t,lsp);
 const library=join(h.base,'library.pyi');await fs.writeFile(library,'class Client: ...\n');next=pathToFileURL(library).href;
 const result=await h.definition('src/main.ts',1,'Shape');
 assert.equal(result.external,0);assert.equal(result.targets.length,1);
 const target=result.targets[0];assert.equal(target.external,true);assert.equal(target.displayPath,library);assert.match(target.path,/^dsh-library:\/\//);
 const source=await h.call('source',{path:target.path});assert.equal(source.text,'class Client: ...\n');assert.equal(source.external,true);
 assert.equal((await h.call('source',{path:library})).status,400);
 assert.equal((await h.call('source',{path:'dsh-library://unknown/library.pyi'})).code,'LIBRARY_SOURCE_EXPIRED');
 assert.equal((await h.call('source',{cwd:join(h.root,'src'),path:target.path})).code,'LIBRARY_SOURCE_EXPIRED');
 next=pathToFileURL(join(h.root,'src/shapes.ts')).href;
 const nested=await h.call('definition',{path:target.path,version:source.version,line:'0',character:'7'});
 assert.equal(nested.status,200);assert.equal(nested.targets[0].path,'src/shapes.ts');
 await h.dispose();assert.equal((await h.call('source',{path:target.path})).status,408);
});

test('library previews preserve size/encoding checks, reject changed symlinks and leave virtual or missing sources unavailable', async t => {
 let h,locations=[];
 h=await fixture(t,{query:async()=>({kind:'locations',locations})});
 const locate=path=>({uri:pathToFileURL(path).href,range:{start:{line:0,character:0}}});
 const first=join(h.base,'first.py'),second=join(h.base,'second.py'),link=join(h.base,'alias.py');
 await fs.writeFile(first,'class First: pass\n');await fs.writeFile(second,'class Second: pass\n');await fs.symlink(first,link);
 locations=[locate(link)];const result=await h.definition('src/main.ts',1,'Shape');
 await fs.unlink(link);await fs.symlink(second,link);
 assert.equal((await h.call('source',{path:result.targets[0].path})).code,'SOURCE_CHANGED');
 await fs.symlink(first,join(h.root,'escape.py'));locations=[locate(join(h.root,'escape.py'))];
 const escaped=await h.definition('src/main.ts',1,'Shape');assert.equal(escaped.targets.length,0);assert.equal(escaped.external,1);
 for(const [name,bytes,code] of [['binary.py',Buffer.from([0]),'SOURCE_BINARY'],['encoding.pyi',Buffer.from([255]),'SOURCE_ENCODING']]){
  const path=join(h.base,name);await fs.writeFile(path,bytes);locations=[locate(path)];
  const preview=await h.definition('src/main.ts',1,'Shape');assert.equal((await h.call('source',{path:preview.targets[0].path})).code,code);
 }
 const large=join(h.base,'large.py');await fs.writeFile(large,'x'.repeat(512*1024+1));
 locations=[locate(large),locate(join(h.base,'missing.py')),locate(join(h.base,'.env')),{uri:'jdt://contents/library/Client.class',range:{start:{line:0,character:0}}},{uri:'https://example.invalid/client.py',range:{start:{line:0,character:0}}}];
 const unavailable=await h.definition('src/main.ts',1,'Shape');assert.equal(unavailable.targets.length,0);assert.equal(unavailable.external,5);
});

test('library reference budgets evict old previews, reuse current targets and reject stale library queries', async t => {
 let locations=[],edit=false,h;
 h=await fixture(t,{query:async()=>{
  if(edit)await fs.appendFile(join(h.base,'a.py'),'# changed\n');
  return {kind:'locations',locations};
 }},{navigationMaxLibrarySources:1});
 const a=join(h.base,'a.py'),b=join(h.base,'b.py');await fs.writeFile(a,'class A: pass\n');await fs.writeFile(b,'class B: pass\n');
 const locate=path=>({uri:pathToFileURL(path).href,range:{start:{line:0,character:6}}});
 locations=[locate(a)];const first=await h.definition('src/main.ts',1,'Shape');
 const repeat=await h.definition('src/main.ts',1,'Shape');assert.equal(first.targets[0].path,repeat.targets[0].path);
 const source=await h.call('source',{path:first.targets[0].path});
 locations=[locate(b)];edit=true;
 const stale=await h.call('definition',{path:first.targets[0].path,version:source.version,line:'0',character:'6'});assert.equal(stale.code,'SOURCE_CHANGED');
 assert.equal((await h.call('source',{path:first.targets[0].path})).code,'LIBRARY_SOURCE_EXPIRED');
 edit=false;locations=[locate(a),locate(b)];const limited=await h.definition('src/main.ts',1,'Shape');
 assert.equal(limited.targets.length,1);assert.equal(limited.external,1);assert.equal((await h.call('source',{path:limited.targets[0].path})).status,200);
});

test('real TypeScript compiler opens standard-library declarations outside the project', async t => {
 const h=await fixture(t);await fs.writeFile(join(h.root,'array.ts'),"const values: Array<string> = [];\nvalues.push('x');\n");
 const result=await h.definition('array.ts',1,'push');
 assert.equal(result.status,200);assert.equal(result.external,0);assert.ok(result.targets.some(target=>target.external));
 const source=await h.call('source',{path:result.targets.find(target=>target.external).path});
 assert.equal(source.status,200);assert.ok(source.text.includes('interface Array<T>'));
});

test('plugin disposal cancels navigation and awaits the provider before completing', async t => {
  let enter, cancel, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const cancelled = new Promise(resolve => { cancel = resolve; });
  const finish = new Promise(resolve => { release = resolve; });
  const h = await fixture(t, { query: (request, signal) => {
    enter();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
      cancel(); finish.then(() => reject(signal.reason));
    }, { once: true }));
  } });
  const query = h.definition('src/main.ts', 1, 'Shape');
  await entered;
  let disposed = false;
  const disposal = h.dispose().then(() => { disposed = true; });
  await cancelled;
  assert.equal(disposed, false);
  release();
  await disposal;
  assert.equal((await query).status, 408);
});


test('compiler navigation supports both case-sensitive and case-insensitive filesystem hosts', { timeout: 15000 }, async t => {
  const h = await fixture(t);
  const source = await h.call('source', { path: 'src/main.ts' });
  for (const testCaseSensitive of [true, false]) {
    const worker = new Worker(new URL('../typescript-worker.js', import.meta.url), {
      execArgv: ['--import', new URL('./support/typescript-system.mjs', import.meta.url).href],
      workerData: { root: h.root, file: join(h.root, 'src/main.ts'), text: source.text, line: 2, character: source.text.split('\n')[2].indexOf('draw'), testCaseSensitive },
    });
    t.after(async () => { await worker.terminate(); });
    const exited = new Promise(resolve => worker.once('exit', resolve));
    const [result] = await once(worker, 'message');
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.ok(result.locations.some(item => item.uri.endsWith('/src/shapes.ts')));
    assert.equal(await exited, 0);
  }
});

test('a registered directory without Git can list and preview workspace files', async t => {
  const h = await fixture(t);
  const cwd = join(h.base, 'plain');
  await fs.mkdir(join(cwd, 'nested'), { recursive: true });
  await fs.writeFile(join(cwd, 'nested', 'note.md'), '# Note');
  await fs.symlink(h.root, join(cwd, 'outside'), 'junction');
  h.ctx.workspaceRegistry.list = async () => [{ path: cwd, id: 'plain' }];
  h.ctx.fs.listDir = async directory => Promise.all((await fs.readdir(directory.targetKey, { withFileTypes: true })).map(async entry => ({
    name: entry.name,
    type: entry.isFile() ? 'file' : 'directory',
    target: await h.ctx.fs.resolve(entry.name, { cwd: directory.targetKey }),
  })));
  assert.equal((await h.call('status', { cwd })).isRepo, false);
  assert.deepEqual(await h.call('tree', { cwd }), { status: 200, files: ['nested/note.md'] });
  assert.equal((await h.call('source', { cwd, path: 'nested/note.md' })).text, '# Note');
});

test('saving an existing text file preserves concurrent changes and uses a conditional host write', async t => {
  const h = await fixture(t);
  const path = 'src/main.ts', absolute = join(h.root, path);
  const stat = h.ctx.fs.stat;
  let revision = 'first', writes = 0, race = false;
  const get = h.ctx.get;
  h.ctx.get = name => name === 'sandboxPolicy'
    ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: h.base }) }
    : get(name);
  h.ctx.fs.stat = async target => ({ ...await stat(target), version: revision });
  h.ctx.fs.writeText = async (target, text, expected, _signal, policy) => {
    assert.deepEqual(policy, { mode: 'workspace-write', workspaceRoot: h.root });
    assert.equal(target.targetKey, absolute);
    assert.deepEqual(expected, { kind: 'replaceIfVersion', version: revision });
    if (race) {
      await fs.writeFile(absolute, 'concurrent change');
      throw Object.assign(new Error('changed'), { code: 'FS_STALE_VERSION' });
    }
    await fs.writeFile(absolute, text);
    writes++;
    revision = 'saved';
    return { version: revision };
  };
  const save = (base, text) => h.call('source.save', { path }, { method: 'POST', body: JSON.stringify({
    version: base.version, writeVersion: base.writeVersion, text,
  }) });
  const first = await h.call('source', { path });
  assert.equal((await save(first, 'new text\r\n')).writeVersion, 'saved');
  assert.equal(await fs.readFile(absolute, 'utf8'), 'new text\r\n');
  assert.equal((await save(first, 'old draft')).status, 409);
  const saved = await h.call('source', { path });
  race = true;
  assert.equal((await save(saved, 'new draft')).code, 'SOURCE_SAVE_CONFLICT');
  assert.equal(await fs.readFile(absolute, 'utf8'), 'concurrent change');
  assert.equal(writes, 1);
});
