import { StateEffect, StateField } from '@codemirror/state';
import { closeHoverTooltips, EditorView, showTooltip } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';

function argumentList(state) {
  const head = state.selection.main.head;
  for (let node = syntaxTree(state).resolveInner(head, -1); node; node = node.parent) {
    if (node.name === 'ArgList' && head > node.from && (head < node.to || node.lastChild?.name !== ')')) return node.from;
  }
  return null;
}

function signatureTooltip(view, at, signature, label, error) {
  return {
    pos: at, above: true, arrow: true,
    create() {
      const document = view.dom.ownerDocument;
      const dom = document.createElement('div');
      dom.className = 'jb-signature-help';
      dom.setAttribute('role', 'tooltip');
      dom.setAttribute('aria-label', label);
      if (error) { dom.textContent = error; return { dom }; }
      const code = document.createElement('code');
      code.append(signature.prefix);
      signature.parameters.forEach((parameter, index) => {
        if (index > 0) code.append(signature.separator);
        if (index !== signature.argument) { code.append(parameter); return; }
        const active = document.createElement('strong');
        active.textContent = parameter;
        code.append(active);
      });
      code.append(signature.suffix);
      dom.append(code);
      for (const text of new Set([signature.parameterDocumentation, signature.documentation])) {
        if (!text) continue;
        const paragraph = document.createElement('div');
        paragraph.className = 'jb-signature-doc';
        paragraph.textContent = text;
        dom.append(paragraph);
      }
      return { dom };
    },
  };
}

/** Parameter hints track a single editor document and cancel when its caret or source changes.
 * @param options - Signature query, document eligibility predicate and localized labels.
 * @returns The editor extensions and the manual show, close and cancel actions.
 */
export function createSignatureHelp({ eligible, query, positionAt, label, errorLabel, localShortcut }) {
  const effect = StateEffect.define();
  const field = StateField.define({
    create: () => null,
    update(value, transaction) {
      for (const item of transaction.effects) if (item.is(effect)) return item.value;
      if (!value || !(transaction.docChanged || transaction.selection)) return value;
      if (value.list === null || argumentList(transaction.state) !== transaction.changes.mapPos(value.list, -1)) return null;
      return { ...value, tooltip: { ...value.tooltip, pos: transaction.newSelection.main.head } };
    },
    provide: field => showTooltip.from(field, value => value?.tooltip ?? null),
  });
  let timer, pending;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    pending?.abort();
    pending = undefined;
  };
  const schedule = (view, manual, delay) => {
    cancel();
    const { doc, selection } = view.state, head = selection.main.head;
    const position = positionAt(view, head);
    timer = setTimeout(async () => {
      timer = undefined;
      if (!eligible()) return;
      const controller = new AbortController();
      pending = controller;
      let signature, error;
      try { signature = await query(position, doc.toString(), controller.signal); }
      catch (failure) { if (manual) error = errorLabel(failure); }
      if (pending === controller) pending = undefined;
      if (controller.signal.aborted || !eligible() || view.state.doc !== doc || view.state.selection.main.head !== head) return;
      const value = signature || error ? { list: argumentList(view.state), tooltip: signatureTooltip(view, head, signature, label, error) } : null;
      view.dispatch({ effects: value ? [closeHoverTooltips, effect.of(value)] : effect.of(null) });
    }, delay);
  };
  const close = view => {
    const active = Boolean(pending || timer !== undefined || view.state.field(field));
    cancel();
    if (view.state.field(field)) view.dispatch({ effects: effect.of(null) });
    return active;
  };
  const show = view => {
    if (!eligible()) return false;
    schedule(view, true, 0);
    return true;
  };
  const inContext = view => eligible() && !view.composing && view.state.selection.main.empty && argumentList(view.state) !== null;
  const extension = [
    field,
    EditorView.updateListener.of(update => {
      if (!(update.docChanged || update.selectionSet)) return;
      const { view, state, startState } = update;
      const active = pending || timer !== undefined || startState.field(field);
      cancel();
      if (!eligible() || view.composing || !state.selection.main.empty) return;
      const head = state.selection.main.head, previous = head > 0 ? state.sliceDoc(head - 1, head) : '';
      const typed = update.transactions.some(transaction => transaction.isUserEvent('input.type'));
      if (typed && (previous === '(' || previous === ',') || active && argumentList(state) !== null) schedule(view, false, 120);
    }),
    EditorView.domEventHandlers({
      blur: (_event, view) => { close(view); },
      keydown: (event, view) => {
        if (!localShortcut() || event.code !== 'KeyP' || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
          || event.isComposing || !inContext(view)) return false;
        event.stopPropagation();
        if (!event.repeat) show(view);
        return true;
      },
    }),
  ];
  return { extension, show, close, cancel, inContext };
}
