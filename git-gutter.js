/** Place Git change ranges alongside the matching CodeMirror lines. */
import { Compartment, StateEffect, StateField } from '@codemirror/state';
import { gutter, GutterMarker } from '@codemirror/view';

const update = StateEffect.define();
const changesField = StateField.define({
  create: () => [],
  update(changes, transaction) {
    return transaction.effects.find(effect => effect.is(update))?.value ?? (transaction.docChanged ? [] : changes);
  },
});

function changesAt(changes, number) {
  let low = 0, high = changes.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (changes[middle].end < number) low = middle + 1;
    else high = middle;
  }
  const visible = [];
  for (let i = low; changes[i]?.line <= number; i++) visible.push(changes[i]);
  return visible;
}

class ChangeMarker extends GutterMarker {
  constructor(changes, describe) { super(); this.changes = changes; this.describe = describe; }
  eq(other) { return this.changes.length === other.changes.length && this.changes.every((change, i) => change === other.changes[i]); }
  toDOM() {
    const row = document.createElement('span');
    row.className = 'jb-git-marks';
    for (const change of this.changes) {
      const marker = document.createElement('span');
      marker.className = 'jb-git-mark';
      marker.dataset.change = String(change.index);
      marker.dataset.kind = change.kind;
      marker.dataset.edge = change.edge;
      marker.title = this.describe(change.kind);
      row.append(marker);
    }
    return row;
  }
}

/** Mount a gutter whose ranges are valid only for the current document text.
 * @param actions - Gutter menu and preview handlers plus localized marker titles.
 * @returns Editor extensions, range access and a setter for saved-source changes.
 */
export function createGitGutter(actions) {
  const compartment = new Compartment();
  const extension = gutter({ class: 'jb-git-gutter', renderEmptyElements: true,
    lineMarker(view, line) {
      const changes = changesAt(view.state.field(changesField), view.state.doc.lineAt(line.from).number);
      return changes.length ? new ChangeMarker(changes, actions.describe) : null;
    },
    lineMarkerChange: update => update.startState.field(changesField) !== update.state.field(changesField),
    domEventHandlers: {
      contextmenu: actions.menu,
      click(view, line, event) {
        const marker = event.target.closest?.('.jb-git-mark');
        if (!marker) return false;
        const change = view.state.field(changesField)[Number(marker.dataset.change)];
        if (!change) return false;
        event.preventDefault();
        actions.open(change);
        return true;
      },
    },
  });
  return {
    extensions: [changesField, compartment.of([])],
    changes: view => view.state.field(changesField),
    at: (view, line) => changesAt(view.state.field(changesField), line),
    set(view, enabled, changes) {
      const doc = view.state.doc;
      const lastLine = Math.max(1, doc.lines - (doc.line(doc.lines).length ? 0 : 1));
      const ranges = changes.map((change, index) => {
        const line = change.added ? change.newStart : Math.min(change.newStart, lastLine);
        return { ...change, index, line, end: line + Math.max(0, change.added - 1),
          kind: change.added ? change.removed ? 'modified' : 'added' : 'deleted',
          edge: change.newStart > lastLine ? 'after' : 'before' };
      });
      const effects = [update.of(ranges)];
      const configured = compartment.get(view.state) === extension;
      if (enabled !== configured) effects.push(compartment.reconfigure(enabled ? extension : []));
      view.dispatch({ effects });
    },
  };
}
