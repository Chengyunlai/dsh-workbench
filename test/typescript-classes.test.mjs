import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './support/host.mjs';
import { classGraphLayout, classGraphSelection } from '../class-graph-client.js';
import { classHierarchyRows } from '../class-hierarchy-client.js';

test('TypeScript class relationships connect aliased interfaces to classes and checked object factories', async t => {
  const h = await fixture(t);
  const contract = 'src/contract.ts';
  await writeFile(join(h.root, contract), 'export interface Base { run(): string }\nexport interface Adapter extends Base {}\n');
  await writeFile(join(h.root, 'src/implementations.ts'), [
    'import type { Adapter as Port } from "./contract.js";',
    'export class Concrete implements Port { run() { return "class"; } }',
    'export function makeAdapter(): Port {',
    '  const local = Object.freeze({ run() { return "factory"; } });',
    '  return local;',
    '}',
    'export const implementation = { run() { return "object"; } } satisfies Port;',
    'export function forward(value: Port): Port { return value; }',
    'export function castOnly(): Port { return {} as Port; }',
    'export function returnExisting(): Port { return implementation; }',
    'export const asserted: Port = {} as Port;',
  ].join('\n') + '\n');
  const result = await h.call('classes.typescript', { path: contract });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.language, 'typescript');
  const adapter = result.nodes.find(node => node.name === 'Adapter');
  const base = result.nodes.find(node => node.name === 'Base');
  assert.equal(adapter.kind, 'interface');
  assert.deepEqual(result.edges.find(edge => edge.from === adapter.id), { from: adapter.id, to: base.id });
  assert.deepEqual(result.edges.filter(edge => edge.to === adapter.id).map(edge => {
    const node = result.nodes.find(candidate => candidate.id === edge.from);
    return [node.name, node.kind, edge.kind];
  }).sort(), [
    ['Concrete', 'class', 'implements'],
    ['implementation', 'objectImplementation', 'implements'],
    ['makeAdapter', 'factoryImplementation', 'implements'],
  ]);
  assert.ok(result.nodes.every(node => !['forward', 'castOnly', 'returnExisting', 'asserted'].includes(node.name)));
  const factory = result.nodes.find(node => node.name === 'makeAdapter');
  assert.equal(factory.line, 2);
  assert.equal(factory.version, (await h.call('source', { path: factory.path })).version);
});

test('conditional factory objects surface the production factory and keep fixtures behind the scope option', async t => {
  const h = await fixture(t);
  const contract = 'src/model.ts';
  await writeFile(join(h.root, contract), 'export interface ModelPort { generate(): string; stream?(): string }\n');
  await writeFile(join(h.root, 'src/model-factory.ts'), [
    'import type { ModelPort } from "./model.js";',
    'export function createModelPort(useStream: boolean): ModelPort {',
    '  const generate = () => "result";',
    '  const stream = () => "chunk";',
    '  const port: ModelPort = useStream ? { generate, stream } : { generate };',
    '  return Object.freeze(port);',
    '}',
  ].join('\n'));
  await Promise.all(['tests', 'examples'].map(directory => mkdir(join(h.root, directory))));
  for (const [path, name] of [['tests/driver.ts', 'testPort'], ['examples/demo.ts', 'observedPort'], ['src/model.spec.ts', 'inlineFixture']]) {
    const specifier = path.startsWith('src/') ? './model.js' : '../src/model.js';
    await writeFile(join(h.root, path), `import type { ModelPort } from ${JSON.stringify(specifier)};\nexport const ${name}: ModelPort = { generate: () => 'fixture' };\n`);
  }
  await writeFile(join(h.root, 'tsconfig.json'), JSON.stringify({ compilerOptions: { module: 'NodeNext' }, include: ['src/**/*.ts', 'tests/**/*.ts', 'examples/**/*.ts'] }));

  const implementations = result => {
    assert.equal(result.status, 200, JSON.stringify(result));
    const model = result.nodes.find(node => node.name === 'ModelPort');
    return result.edges.filter(edge => edge.to === model.id).map(edge => result.nodes.find(node => node.id === edge.from).name);
  };
  const production = await h.call('classes.typescript', { path: contract });
  assert.equal(production.includeTestsAndExamples, false);
  assert.deepEqual(implementations(production), ['createModelPort']);
  const combined = await h.call('classes.typescript', { path: contract, includeTestsAndExamples: '1' });
  assert.equal(combined.includeTestsAndExamples, true);
  const [first, ...optional] = implementations(combined);
  assert.equal(first, 'createModelPort');
  assert.deepEqual(optional.sort(), ['inlineFixture', 'observedPort', 'testPort']);
});

test('a port factory leads to the interface it uses and that interface’s implementations', async t => {
  const h = await fixture(t);
  const path = 'src/composition.ts';
  await writeFile(join(h.root, path), [
    'export interface ModelPort { generate(): string }',
    'export interface ModelAdapter { encode(): string }',
    'interface Unused { tag: string }',
    'interface RuntimeConfig { wireFormat: string }',
    'export function createModelPort(adapter: ModelAdapter, unused: Unused): ModelPort {',
    '  const readLabel = (unused: number) => String(unused);',
    '  const generate = () => adapter.encode() + readLabel(0);',
    '  return Object.freeze({ generate });',
    '}',
    'export function makeAdapter(config: RuntimeConfig): ModelAdapter { return { encode: () => config.wireFormat }; }',
    'export class SecondAdapter implements ModelAdapter { encode() { return "second"; } }',
  ].join('\n'));
  const graph = await h.call('classes.typescript', { path });
  assert.equal(graph.status, 200, JSON.stringify(graph));
  const id = name => graph.nodes.find(node => node.name === name).id;
  const port = id('ModelPort'), factory = id('createModelPort'), adapter = id('ModelAdapter');
  assert.deepEqual(graph.edges.filter(edge => edge.from === factory), [
    { from: factory, to: port, kind: 'implements' },
    { from: factory, to: adapter, kind: 'dependency', parameters: ['adapter'] },
  ]);
  const selection = classGraphSelection(graph, port);
  assert.deepEqual(selection.nodes.map(node => node.name).sort(), ['ModelAdapter', 'ModelPort', 'SecondAdapter', 'createModelPort', 'makeAdapter']);
  const rows = classHierarchyRows(selection, new Map()).rows.filter(row => row.kind === 'class');
  assert.deepEqual(rows.map(row => [row.node.name, row.depth, row.edge?.kind]), [
    ['ModelPort', 0, undefined], ['createModelPort', 1, 'implements'], ['ModelAdapter', 2, 'dependency'],
    ['SecondAdapter', 3, 'implements'], ['makeAdapter', 3, 'implements'],
  ]);
  const layout = classGraphLayout(graph, port);
  const y = name => layout.nodes.find(node => node.name === name).y;
  assert.ok(y('ModelPort') < y('createModelPort') && y('createModelPort') < y('ModelAdapter') && y('ModelAdapter') < y('makeAdapter'));
  assert.ok(classGraphSelection(graph, adapter).nodes.some(node => node.name === 'RuntimeConfig'));
});
