import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fixture } from './support/host.mjs';

const exec = promisify(execFile);
const git = (cwd, ...args) => exec('git', args, { cwd });
const ranges = async (h, path, cwd = h.root) => {
  const source = await h.call('source', { cwd, path });
  assert.equal(source.status, 200, JSON.stringify(source));
  const result = await h.call('lineChanges', { cwd, path, version: source.version });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.version, source.version);
  return result.changes;
};

test('line changes use current line numbers for both staged and unstaged changes in a registered subdirectory', async t => {
  const h = await fixture(t);
  const path = 'src/[region].ts';
  const file = join(h.root, path);
  const base = 'top\nold\nkeep1\ndrop\nkeep2\nbottom\ndrop-last\n';
  await writeFile(file, base);
  await git(h.root, '--literal-pathspecs', 'add', '--', path);
  await git(h.root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'baseline');
  const staged = base.replace('old', 'staged');
  await writeFile(file, staged);
  await git(h.root, '--literal-pathspecs', 'add', '--', path);
  const indexBefore = (await git(h.root, 'ls-files', '--stage')).stdout;
  await writeFile(file, 'top\nstaged\nkeep1\nkeep2\ninserted\nbottom\n');
  assert.deepEqual(await ranges(h, '[region].ts', join(h.root, 'src')), [
    { oldStart: 2, newStart: 2, removed: 1, added: 1, before: ['old'], after: ['staged'], truncated: false, beforeEndsInNewline: true },
    { oldStart: 4, newStart: 4, removed: 1, added: 0, before: ['drop'], after: [], truncated: false, beforeEndsInNewline: true },
    { oldStart: 6, newStart: 5, removed: 0, added: 1, before: [], after: ['inserted'], truncated: false },
    { oldStart: 7, newStart: 7, removed: 1, added: 0, before: ['drop-last'], after: [], truncated: false, beforeEndsInNewline: true },
  ]);
  assert.equal((await git(h.root, 'ls-files', '--stage')).stdout, indexBefore);
  assert.equal((await h.call('lineChanges', { path, version: 'stale' })).code, 'SOURCE_CHANGED');
  await writeFile(file, base.replaceAll('\n', '\r\n'));
  assert.deepEqual(await ranges(h, path), []);
});

test('Git blame follows committed rows across working-tree insertions and deletions', async t => {
  const h = await fixture(t);
  const file = join(h.root, 'src', '[blame].ts');
  const path = 'src/[blame].ts';
  await writeFile(file, 'alpha\nbeta\ngamma\ndelta\n');
  await git(h.root, '--literal-pathspecs', 'add', '--', path);
  await git(h.root, '-c', 'user.name=First author', '-c', 'user.email=first@example.test', 'commit', '-qm', 'initial lines');
  const first = (await git(h.root, 'rev-parse', 'HEAD')).stdout.trim();
  await writeFile(file, 'alpha\nbeta\nchanged gamma\ndelta\n');
  await git(h.root, '--literal-pathspecs', 'add', '--', path);
  await git(h.root, '-c', 'user.name=Second author', '-c', 'user.email=second@example.test', 'commit', '-qm', 'update gamma');
  const second = (await git(h.root, 'rev-parse', 'HEAD')).stdout.trim();
  await writeFile(file, 'new start\nalpha\nchanged gamma\ndelta\n');
  const cwd = join(h.root, 'src');
  const { version } = await h.call('source', { cwd, path: '[blame].ts' });
  const result = await h.call('blame', { cwd, path: '[blame].ts', version });
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.equal(result.version, version);
  assert.deepEqual(result.attribution.map(({ line, count, hash, author, summary }) => [line, count, hash, author, summary]), [
    [1, 1, null, undefined, undefined],
    [2, 1, first, 'First author', 'initial lines'],
    [3, 1, second, 'Second author', 'update gamma'],
    [4, 1, first, 'First author', 'initial lines'],
  ]);
  assert.equal((await h.call('blame', { cwd, path: '[blame].ts', version: 'stale' })).code, 'SOURCE_CHANGED');
  const fresh = await h.call('source', { path: 'new.js' });
  assert.deepEqual((await h.call('blame', { path: 'new.js', version: fresh.version })).attribution, [{ hash: null, line: 1, count: 2 }]);
});

test('line changes mark staged and untracked files in an unborn repository and omit ignored files', async t => {
  const h = await fixture(t);
  const staged = await ranges(h, 'src/shapes.ts');
  const untracked = await ranges(h, 'new.js');
  assert.equal(staged[0]?.newStart, 1);
  assert.equal(staged[0]?.added, 2);
  assert.equal(untracked[0]?.removed, 0);
  assert.deepEqual(untracked[0]?.after, ['function hello() {}', 'hello();']);
  assert.deepEqual(await ranges(h, 'ignored.txt'), []);
});
