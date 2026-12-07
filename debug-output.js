/** Render structured records inside a text-only debugger stream. */
import { jsonLanguage } from '@codemirror/lang-json';

const RECORD_LIMIT = 128;
const PAGE_SIZE = 100;
const closing = { '{': '}', '[': ']' };

function balancedEnd(output, start, budget) {
  const stack = [];
  let quoted = false;
  for (let index = start; index < output.length && budget.remaining > 0; index++) {
    budget.remaining--;
    const character = output[index];
    if (quoted) {
      if (character === '\\') index++;
      else if (character === '"') quoted = false;
      else if (character === '\n' || character === '\r') return -1;
    } else if (character === '"') {
      quoted = true;
    } else if (character === '{' || character === '[') {
      stack.push(closing[character]);
    } else if (character === '}' || character === ']') {
      if (stack.pop() !== character) return -1;
      if (!stack.length) return index + 1;
    }
  }
  return -2;
}

/** Identify complete, strict JSON objects or arrays ending a log line. */
function splitOutput(output) {
  const openers = /\{(?=[ \t\r\n]*["}])|\[(?=[ \t\r\n]*["\[\]{}\d\-tfn])/g;
  const lineEnd = /[ \t]*(?:\r?\n|$)/y;
  const blocks = [];
  // Bound repeated scanning of malformed or truncated records.
  const budget = { remaining: output.length * 3 };
  let plainStart = 0;
  let records = 0;
  for (let match; records < RECORD_LIMIT && budget.remaining > 0 && (match = openers.exec(output));) {
    const start = match.index;
    const end = balancedEnd(output, start, budget);
    if (end === -2) break;
    if (end < 0) continue;
    const source = output.slice(start, end);
    try { JSON.parse(source); }
    catch (error) { openers.lastIndex = end; continue; }
    openers.lastIndex = end;
    lineEnd.lastIndex = end;
    if (!lineEnd.test(output)) continue;
    const labelStart = Math.max(plainStart, output.lastIndexOf('\n', start - 1) + 1);
    if (labelStart > plainStart) blocks.push({ start: plainStart, text: output.slice(plainStart, labelStart) });
    blocks.push({ start, source, label: output.slice(labelStart, start).trim() });
    plainStart = lineEnd.lastIndex;
    records++;
  }
  if (plainStart < output.length) blocks.push({ start: plainStart, text: output.slice(plainStart) });
  return blocks;
}

const containers = new Set(['Object', 'Array']);
const colors = { String: 'string', Number: 'number', True: 'keyword', False: 'keyword', Null: 'keyword' };

function entriesOf(node, source) {
  const entries = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === 'Property') {
      entries.push({ name: source.slice(child.firstChild.from, child.firstChild.to), value: child.lastChild });
    } else if (node.name === 'Array' && child.name !== '[' && child.name !== ']' && child.name !== ',') {
      entries.push({ name: String(entries.length), value: child });
    }
  }
  return entries;
}

/** @returns The program output section, including its raw text view. */
export function createDebugOutput(React) {
  const h = React.createElement;
  const { useMemo, useState } = React;

  function JsonValue({ name, node, source, t, root = false }) {
    const [open, setOpen] = useState(root);
    const [limit, setLimit] = useState(PAGE_SIZE);
    const group = containers.has(node.name);
    const entries = useMemo(() => group ? entriesOf(node, source) : null, [group, node, source]);
    const key = name ? h('span', { className: 'jb-debug-json-key' }, name, root ? ' ' : ': ') : null;
    if (!group) {
      return h('div', { className: 'jb-debug-json-value' }, key,
        h('span', { 'data-json-kind': colors[node.name] }, source.slice(node.from, node.to)));
    }
    const brackets = node.name === 'Array' ? '[]' : '{}';
    const preview = brackets[0] + (entries.length ? '…' : '') + brackets[1];
    if (!entries.length) return h('div', { className: 'jb-debug-json-value' }, key, preview);
    return h('details', { open, className: 'jb-debug-json-group', onToggle: event => setOpen(event.currentTarget.open) },
      h('summary', null, key, h('span', { className: 'jb-debug-json-preview' }, preview, ' · ', entries.length)),
      open ? h('div', { className: 'jb-debug-json-children' },
        entries.slice(0, limit).map(({ name, value }) => h(JsonValue, { key: value.from, name, node: value, source, t })),
        entries.length > limit ? h('button', { type: 'button', className: 'jb-debug-json-button',
          onClick: () => setLimit(value => value + PAGE_SIZE) }, t('debug.jsonMore')) : null) : null);
  }

  function JsonRecord({ block, t }) {
    // Use the syntax tree to display exact literals, including large integers and repeated keys.
    const node = useMemo(() => jsonLanguage.parser.parse(block.source).topNode.firstChild, [block.source]);
    return h('div', { className: 'jb-debug-json-record' },
      h(JsonValue, { name: block.label, node, source: block.source, t, root: true }));
  }

  return function ProgramOutput({ output, t, action }) {
    const [raw, setRaw] = useState(false);
    const blocks = useMemo(() => splitOutput(output), [output]);
    const hasJson = blocks.some(block => block.source !== undefined);
    return h('details', { open: true, className: 'jb-debug-section jb-debug-output' },
      h('summary', null, t('debug.output'),
        action,
        hasJson ? h('button', { type: 'button', className: 'jb-debug-json-button jb-debug-output-raw', 'aria-pressed': raw,
          onClick: event => { event.preventDefault(); event.stopPropagation(); setRaw(value => !value); } }, t('debug.rawOutput')) : null),
      raw || !hasJson ? h('pre', null, output) : h('div', null, blocks.map(block =>
        block.text !== undefined ? h('pre', { key: 'text-' + block.start }, block.text)
          : h(JsonRecord, { key: block.start + ':' + block.source, block, t }))));
  };
}
