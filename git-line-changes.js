/** Compare the opened source revision with Git history and project line attribution onto it. */
import { diffLines } from 'diff';
import { MAX_SOURCE_BYTES, readWorkspaceSource } from './navigation.js';

const PREVIEW_LINES = 60;
const PREVIEW_LINE_LENGTH = 4096;
const MAX_CHANGE_RANGES = 2048;
const normalizeLines = text => text.replace(/\r\n?/g, '\n');

function addPreview(change, side, value, count) {
  const lines = value.split('\n', Math.min(count, PREVIEW_LINES));
  change[side] = lines.map(line => line.slice(0, PREVIEW_LINE_LENGTH));
  change.truncated ||= lines.length < count || lines.some(line => line.length > PREVIEW_LINE_LENGTH);
}

function changedRanges(before, after) {
  const parts = diffLines(normalizeLines(before), normalizeLines(after), { timeout: 100 });
  if (!parts) throw Object.assign(new Error('line comparison exceeded its time budget'), { code: 'LINE_CHANGES_LIMIT', status: 422 });
  const changes = [];
  let oldStart = 1, newStart = 1, change;
  for (const part of parts) {
    if (part.added || part.removed) {
      if (!change) {
        if (changes.length === MAX_CHANGE_RANGES) throw Object.assign(new Error('too many changed regions'), { code: 'LINE_CHANGES_LIMIT', status: 422 });
        change = { oldStart, newStart, removed: 0, added: 0, before: [], after: [], truncated: false };
        changes.push(change);
      }
      if (part.removed) {
        change.removed = part.count;
        change.beforeEndsInNewline = part.value.endsWith('\n');
        addPreview(change, 'before', part.value, part.count);
      } else {
        change.added = part.count;
        addPreview(change, 'after', part.value, part.count);
      }
    } else change = undefined;
    if (!part.added) oldStart += part.count;
    if (!part.removed) newStart += part.count;
  }
  return changes;
}

function incrementalBlame(text) {
  const metadata = new Map(), ranges = [];
  let range = null;
  for (const line of text.split('\n')) {
    const header = /^([\da-f]{40}|[\da-f]{64}) \d+ (\d+) (\d+)$/.exec(line);
    if (header) {
      const hash = header[1];
      if (!metadata.has(hash)) metadata.set(hash, {});
      range = { hash, line: Number(header[2]), count: Number(header[3]) };
    } else if (range) {
      const fields = metadata.get(range.hash);
      if (line.startsWith('author ')) fields.author = line.slice(7);
      else if (line.startsWith('author-time ')) fields.time = Number(line.slice(12));
      else if (line.startsWith('summary ')) fields.summary = line.slice(8);
      else if (line.startsWith('filename ')) { ranges.push({ ...range, ...fields }); range = null; }
    }
  }
  return ranges.sort((a, b) => a.line - b.line);
}

function projectBlame(history, changes, lines) {
  const result = [];
  let oldLine = 1, newLine = 1, index = 0;
  const copy = length => {
    let remaining = length;
    while (remaining > 0) {
      while (history[index] && oldLine >= history[index].line + history[index].count) index++;
      const entry = history[index];
      if (!entry || entry.line > oldLine) throw Object.assign(new Error('incomplete blame ranges'), { code: 'GIT_BLAME_INCOMPLETE', status: 502 });
      const count = Math.min(remaining, entry.line + entry.count - oldLine);
      result.push({ ...entry, line: newLine, count });
      oldLine += count; newLine += count; remaining -= count;
    }
  };
  for (const change of changes) {
    copy(change.oldStart - oldLine);
    if (change.added) result.push({ hash: null, line: newLine, count: change.added });
    oldLine += change.removed;
    newLine += change.added;
  }
  copy(lines - newLine + 1);
  return result;
}

/** Create version-checked, read-only handlers for editor changes and Git blame.
 * @param dependencies - Registered workspace/path validation, Git runner and JSON response writer.
 * @returns Source-relative change ranges and commit attribution for the saved file.
 */
export function createGitLineReview({ requireWorkspacePath, requireRelativePath, runGit, json }) {
  const read = async (ctx, request, signal) => {
    const query = new URL(request.url).searchParams;
    const cwd = query.get('cwd') ?? '';
    await requireWorkspacePath(ctx, cwd, signal);
    const path = requireRelativePath(query.get('path'));
    const source = await readWorkspaceSource(ctx, cwd, path, signal);
    if (source.version !== query.get('version')) {
      throw Object.assign(new Error('source changed on disk'), { code: 'SOURCE_CHANGED', status: 409 });
    }
    const revision = await runGit(ctx, cwd, ['rev-parse', '--is-inside-work-tree', '--verify', '--quiet', 'HEAD'], { allowed: [0, 1, 128], signal });
    const [insideWorkTree, head] = revision.stdout.trimEnd().split('\n');
    if (insideWorkTree !== 'true') return { source };
    const tree = head ? (await runGit(ctx, cwd, ['--literal-pathspecs', 'ls-tree', '-z', head, '--', path], { signal })).stdout : '';
    if (!tree) {
      const files = await runGit(ctx, cwd, ['--literal-pathspecs', 'ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', path], { signal });
      return { source, ...(files.stdout.split('\0').includes(path) ? { before: '' } : {}) };
    }
    const entry = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(tree);
    if (!entry || tree.slice(entry[0].length) !== path + '\0') return { source };
    const baseline = await runGit(ctx, cwd, ['cat-file', 'blob', entry[1]], { maxBytes: MAX_SOURCE_BYTES, signal });
    return { source, cwd, path, head, ...(baseline.stdout.includes('\0') ? {} : { before: baseline.stdout }) };
  };
  return {
    changes: async (ctx, request, signal) => {
      const { source, before } = await read(ctx, request, signal);
      return json({ version: source.version, changes: before === undefined ? [] : changedRanges(before, source.text) });
    },
    blame: async (ctx, request, signal) => {
      const { source, before, cwd, path, head } = await read(ctx, request, signal);
      const text = normalizeLines(source.text);
      const lines = text.split('\n').length - (text === '' || text.endsWith('\n') ? 1 : 0);
      const result = attribution => json({ version: source.version, attribution });
      if (before === undefined || !lines) return result([]);
      if (!head || before === '') return result([{ hash: null, line: 1, count: lines }]);
      const history = await runGit(ctx, cwd, ['--literal-pathspecs', 'blame', '--incremental', '--no-textconv', head, '--', path], { signal });
      return result(projectBlame(incrementalBlame(history.stdout), changedRanges(before, text), lines));
    },
  };
}
