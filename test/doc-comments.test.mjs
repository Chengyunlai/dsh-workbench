import test from 'node:test';
import assert from 'node:assert/strict';
import { highlightSourceLines } from '../source-editor.js';

test('documentation markup is highlighted within JS, TS and Java block comments', () => {
  const source = [
    '/** Use `system` and **prose** with {@link Message | the message}.',
    ' * @param value - The input',
    ' * ```ts',
    ' * @decorator',
    ' * ```',
    ' */',
    '/* Not documentation: `hidden` */',
    'const string = "/** @ignored `hidden` */";',
  ].join('\n');
  for (const path of ['source.ts', 'source.js']) {
    const lines = highlightSourceLines(source, path);
    assert.match(lines[0], /jb-markdown-code">system<\/span>/);
    assert.match(lines[0], /jb-markdown-strong">prose<\/span>/);
    assert.match(lines[0], /jb-markdown-link">Message<\/span>/);
    assert.match(lines[1], /jb-syntax-annotation">@param<\/span>/);
    assert.match(lines[3], /jb-markdown-code">@decorator<\/span>/);
    assert.doesNotMatch(lines.slice(6).join('\n'), /jb-markdown-|jb-syntax-annotation/);
  }
  const [java] = highlightSourceLines('/** {@link #run()} sees {@code if (a < b) { run(); }}. */', 'Example.java');
  assert.match(java, /jb-markdown-link">#run\(\)<\/span>/);
  assert.match(java, /jb-markdown-code">if \(a &lt; b\) \{ run\(\); \}<\/span>/);
});

test('documentation parsing preserves comment margins and highlights the following source', () => {
  const source = '/**\n * - `system`\n * - `user`\n */\nconst text = 42;';
  const lines = highlightSourceLines(source, 'source.ts');
  assert.match(lines[1], /jb-syntax-comment"> \* <\/span>.*jb-markdown-code">system<\/span>/);
  assert.match(lines[2], /jb-syntax-comment"> \* <\/span>.*jb-markdown-code">user<\/span>/);
  assert.match(lines[3], /jb-syntax-comment"> \*\/<\/span>/);
  assert.match(lines[4], /jb-syntax-keyword">const<\/span>/);
  const [empty] = highlightSourceLines('/**/', 'source.ts');
  assert.equal(empty, '<span class="jb-syntax-comment">/**/</span>');
});
