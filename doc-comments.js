/** Parse documentation markup only inside block comments recognized by the source grammar. */
import { markdownLanguage } from '@codemirror/lang-markdown';
import { parseMixed } from '@lezer/common';
import { styleTags, tags } from '@lezer/highlight';

function parseDocTag(context, next, from) {
  const inline = next === 123 && context.char(from + 1) === 64;
  if (!inline && next !== 64) return -1;
  if (!inline) {
    for (let before = from - 1; before >= context.offset; before--) {
      const char = context.char(before);
      if (char === 10) break;
      if (char !== 32 && char !== 9) return -1;
    }
  }
  const start = inline ? from + 1 : from;
  const match = /^@([a-z][\w-]*)(?=[\s}]|$)/i.exec(context.slice(start, context.end));
  if (!match) return -1;
  const tagEnd = start + match[0].length;
  if (!inline) return context.addElement(context.elt('DocTag', start, tagEnd));

  let depth = 1;
  for (let to = tagEnd; to < context.end && context.char(to) !== 10; to++) {
    const char = context.char(to);
    if (char === 92) { to++; continue; }
    if (char === 123) {
      if (context.char(to + 1) === 64) return -1;
      depth++;
    }
    if (char === 125) depth--;
    if (depth !== 0) continue;
    const children = [context.elt('DocTag', start, tagEnd)];
    const contentStart = context.skipSpace(tagEnd);
    if (contentStart < to && match[1] === 'code') {
      children.push(context.elt('DocCode', contentStart, to));
    } else if (contentStart < to && ['link', 'linkplain'].includes(match[1])) {
      const reference = /^[^\s|]+/.exec(context.slice(contentStart, to));
      if (reference) children.push(context.elt('DocReference', contentStart, contentStart + reference[0].length));
    }
    return context.addElement(context.elt('DocInline', from, to + 1, children));
  }
  return -1;
}

const documentation = markdownLanguage.parser.configure({
  props: [styleTags({ 'Document/...': tags.comment })],
  defineNodes: ['DocInline', { name: 'DocTag', style: tags.annotation },
    { name: 'DocCode', style: tags.monospace }, { name: 'DocReference', style: tags.link }],
  parseInline: [{ name: 'DocumentationTag', parse: parseDocTag }],
});

/** Mount documentation markup without changing source offsets or consuming the comment delimiters. */
export const documentationComments = parseMixed((node, input) => {
  if (node.name !== 'BlockComment' || input.read(node.from, node.from + 3) !== '/**') return null;
  const from = node.from + 3;
  const end = input.read(node.to - 2, node.to) === '*/' ? node.to - 2 : node.to;
  if (from >= end) return null;
  const lines = input.read(from, end).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const overlay = [];
  let position = from;
  for (const [index, line] of lines.entries()) {
    const prefix = (index === 0 ? /^[ \t]?/ : /^[ \t]*\*[ \t]?/).exec(line)?.[0].length ?? 0;
    const next = position + line.length;
    if (position + prefix < next) overlay.push({ from: position + prefix, to: next });
    position = next;
  }
  return overlay.length ? { parser: documentation, overlay } : null;
});
