/** Optional line annotations for committed authorship and editor bookmarks. */
import { Compartment, StateEffect, StateField } from '@codemirror/state';
import { gutter, GutterMarker } from '@codemirror/view';

const blameUpdate = StateEffect.define(), bookmarkUpdate = StateEffect.define();
const blameField = StateField.define({
  create: () => [],
  update(ranges, transaction) {
    return transaction.effects.find(effect => effect.is(blameUpdate))?.value ?? (transaction.docChanged ? [] : ranges);
  },
});
const bookmarkField = StateField.define({
  create: () => [],
  update(points, transaction) {
    const lines = transaction.effects.find(effect => effect.is(bookmarkUpdate))?.value;
    if (lines) return lines.filter(line => line <= transaction.newDoc.lines).map(line => transaction.newDoc.line(line).from);
    return transaction.docChanged ? [...new Set(points.map(point => transaction.newDoc.lineAt(transaction.changes.mapPos(point, 1)).from))] : points;
  },
});

function attributionAt(ranges, line) {
  let low = 0, high = ranges.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ranges[middle].line + ranges[middle].count <= line) low = middle + 1;
    else high = middle;
  }
  const entry = ranges[low];
  return entry?.line <= line ? entry : null;
}

class LabelMarker extends GutterMarker {
  constructor(label, title, hash) { super(); this.label = label; this.title = title; this.hash = hash; }
  eq(other) { return this.label === other.label && this.title === other.title && this.hash === other.hash; }
  toDOM() {
    const label = document.createElement('span');
    label.textContent = this.label;
    label.title = this.title;
    if (this.hash) {
      label.dataset.commit = this.hash;
      label.dataset.shade = String(parseInt(this.hash.at(-1), 16) % 3);
    } else if (this.hash === null) label.dataset.uncommitted = 'true';
    return label;
  }
}

/** Mount independent optional gutters with file-local line positions.
 * @param actions - Localized labels, context menu and commit navigation.
 * @returns Extensions and operations for the active editor.
 */
export function createSourceAnnotations(actions) {
  const blame = new Compartment(), bookmarks = new Compartment();
  const blameGutter = gutter({ class: 'jb-blame-gutter', renderEmptyElements: true,
    lineMarker(view, row) {
      const entry = attributionAt(view.state.field(blameField), view.state.doc.lineAt(row.from).number);
      if (!entry) return null;
      const label = actions.blameLabel(entry);
      return new LabelMarker(label.text, label.title, entry.hash);
    },
    lineMarkerChange: update => update.startState.field(blameField) !== update.state.field(blameField),
    domEventHandlers: {
      contextmenu: actions.menu,
      click(view, line, event) {
        const hash = event.target.closest?.('[data-commit]')?.dataset.commit;
        if (hash) { actions.openCommit(hash); return true; }
        if (!event.target.closest?.('[data-uncommitted]')) return false;
        return actions.openUncommitted(view, view.state.doc.lineAt(line.from).number);
      },
    },
  });
  const bookmarkGutter = gutter({ class: 'jb-bookmark-gutter', renderEmptyElements: true,
    lineMarker(view, row) { return view.state.field(bookmarkField).includes(row.from) ? new LabelMarker('◆', actions.bookmarkLabel()) : null; },
    lineMarkerChange: update => update.startState.field(bookmarkField) !== update.state.field(bookmarkField),
    domEventHandlers: { contextmenu: actions.menu },
  });
  const set = (view, compartment, extension, effect, enabled) => {
    const effects = [effect];
    if (enabled !== (compartment.get(view.state) === extension)) effects.push(compartment.reconfigure(enabled ? extension : []));
    view.dispatch({ effects });
  };
  return {
    blameExtensions: [blameField, blame.of([])],
    bookmarkExtensions: [bookmarkField, bookmarks.of([])],
    blameAt: (view, line) => attributionAt(view.state.field(blameField), line),
    setBlame: (view, enabled, ranges) => set(view, blame, blameGutter, blameUpdate.of(ranges), enabled),
    bookmarks: state => state.field(bookmarkField).map(point => state.doc.lineAt(point).number),
    setBookmarks: (view, lines) => set(view, bookmarks, bookmarkGutter, bookmarkUpdate.of(lines), lines.length > 0),
  };
}
