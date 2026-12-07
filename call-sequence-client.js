import { createDiagramZoom } from './diagram-zoom.js';

const callerLane = Symbol('sequence caller');
const laneOf = location => [location.path, location.line, location.character].join('\0');
const destinationOf = step => step.to ? laneOf(step.to)
  : 'external\0' + (step.participant ?? step.label);

function sequenceRows(sequence, entryStep) {
  const messages = entryStep ? [{ step: entryStep, returning: false }] : [];
  const activations = [], frames = [];
  const finish = (depth, complete = true) => {
    while (frames.length && frames.at(-1).step.depth >= depth) {
      const { step, start, offset } = frames.pop();
      if (complete && (!step.asynchronous || step.awaited)) messages.push({ step, returning: true });
      activations.push({ lane: destinationOf(step), start, end: messages.length + 2, offset });
    }
  };
  const rootLane = laneOf(sequence.entry);
  for (const step of sequence.steps) {
    finish(step.depth);
    messages.push({ step, returning: false });
    if (step.status !== 'resolved') continue;
    const lane = destinationOf(step);
    const offset = Number(lane === rootLane) + frames.filter(frame => laneOf(frame.step.to) === lane).length;
    frames.push({ step, start: messages.length + 1, offset });
  }
  finish(1, !sequence.limited);
  if (entryStep && !sequence.limited) messages.push({ step: entryStep, returning: true });
  if (messages.length) activations.unshift({ lane: rootLane, start: 2, end: messages.length + 2, offset: 0 });
  return { messages, activations };
}

/** Create a docked call sequence using the host React instance.
 * @param React - Host React exports.
 * @param api - Authenticated JSON request helper.
 * @returns A read-only diagram with source navigation.
 */
export function createCallSequenceUI(React, api) {
  const h = React.createElement, { useEffect, useRef, useState } = React;
  const useDiagramZoom = createDiagramZoom(React);
  return function CallSequenceWindow({ cwd, seed, dock, onDock, onOpen, onClose, t }) {
    const controller = useRef(null), root = useRef(null), scroll = useRef(null), canvas = useRef(null);
    const [zoom, setZoom] = useState(1);
    const [request, setRequest] = useState(null), [error, setError] = useState(null);
    const query = new URLSearchParams({ cwd, path: seed.path, version: seed.version,
      line: String(seed.line), character: String(seed.character) }).toString();
    useEffect(() => {
      const pending = new AbortController();
      root.current?.focus();
      setError(null);
      api('/api/git.callSequence?' + query, { signal: pending.signal }).then(({ sequence }) => {
        if (!pending.signal.aborted) setRequest({ query, sequence });
      }).catch(error => {
        if (!pending.signal.aborted) setError({ query, message: error.code === 'SOURCE_CHANGED' ? t('classes.changed') : t('sequence.failed', { message: error.message }) });
      });
      return () => { pending.abort(); controller.current?.abort(); };
    }, [query]);
    const jump = async location => {
      controller.current?.abort();
      const pending = new AbortController();
      controller.current = pending;
      setError(null);
      try {
        const source = await api('/api/git.source?' + new URLSearchParams({ cwd, path: location.path }), { signal: pending.signal });
        if (pending.signal.aborted) return;
        if (source.version !== location.version) {
          setError({ query, message: t('classes.changed') });
          return;
        }
        onOpen({ path: location.path, line: location.line, character: location.character, focusSource: true });
      } catch (error) {
        if (!pending.signal.aborted) setError({ query, message: t('sequence.failed', { message: error.message }) });
      }
    };
    const sequence = request?.query === query ? request.sequence : undefined;
    const issue = error?.query === query ? error.message : null;
    const locations = new Map(), external = new Map();
    const addLocation = location => locations.set(laneOf(location), location);
    if (sequence) addLocation(sequence.entry);
    for (const step of sequence?.steps ?? []) {
      addLocation(step.from);
      if (step.to) addLocation(step.to);
      else external.set(destinationOf(step), step.participant ?? step.label);
    }
    const invocation = sequence?.invocation;
    const entryStep = invocation ? {
      entryKind: invocation.kind, from: { name: invocation.caller?.name ?? t('sequence.caller') }, to: sequence.entry,
      site: invocation.site ?? sequence.entry, label: invocation.kind === 'iterator' ? t('sequence.iterate') : sequence.entry.name,
      depth: 0, status: 'resolved', asynchronous: invocation.kind === 'async',
    } : null;
    const laneIds = [...(entryStep ? [callerLane] : []), ...locations.keys(), ...external.keys()];
    const gridColumn = lane => laneIds.indexOf(lane) * 2 + 3;
    const diagram = sequence ? sequenceRows(sequence, entryStep) : null;
    useDiagramZoom(scroll, canvas, zoom, setZoom, Boolean(diagram?.messages.length), .4);
    return h('section', { ref: root, tabIndex: -1, className: 'jb-class-window jb-sequence-window', 'data-dock': dock,
      role: 'region', 'aria-label': t('sequence.title'),
      onKeyDown: event => { if (event.key === 'Escape') { event.stopPropagation(); onClose(); } } },
      h('header', null,
        h('strong', null, t('sequence.title')),
        h('span', { className: 'jb-spacer' }),
        h('label', null, t('classes.dock'), ' ', h('select', { value: dock, onChange: event => onDock(event.target.value) },
          ...['right', 'bottom'].map(value => h('option', { key: value, value }, t('classes.' + value))))),
        h('button', { type: 'button', onClick: onClose, 'aria-label': t('sequence.close') }, '×')),
      h('div', { className: 'jb-class-hint' }, t('sequence.hint')),
      issue ? h('div', { className: 'jb-class-hint', role: 'alert' }, issue) : null,
      sequence === undefined && !issue ? h('div', { className: 'jb-class-hint', role: 'status' }, t('loading')) : null,
      sequence === null ? h('div', { className: 'jb-class-hint', role: 'status' }, t('sequence.noEntry')) : null,
      sequence ? h(React.Fragment, null,
        h('div', { className: 'jb-sequence-entry' },
          h('button', { type: 'button', title: sequence.entry.path + ':' + (sequence.entry.line + 1),
            disabled: sequence.entry.navigable === false, onClick: () => jump(sequence.entry) }, sequence.entry.name),
          diagram.messages.length ? h('div', { className: 'jb-sequence-zoom' },
            h('button', { type: 'button', 'aria-label': t('classes.zoomOut'), disabled: zoom <= .4, onClick: () => setZoom(value => Math.max(.4, value - .2)) }, '−'),
            h('button', { type: 'button', 'aria-label': t('classes.zoomReset'), onClick: () => setZoom(1) }, Math.round(zoom * 100) + '%'),
            h('button', { type: 'button', 'aria-label': t('classes.zoomIn'), disabled: zoom >= 2, onClick: () => setZoom(value => Math.min(2, value + .2)) }, '+')) : null),
        sequence.limited ? h('div', { className: 'jb-class-hint', role: 'status' }, t('sequence.limited')) : null,
        !diagram.messages.length ? h('div', { className: 'jb-class-hint', role: 'status' }, t('sequence.noCalls')) :
          h('div', { ref: scroll, className: 'jb-sequence-scroll', tabIndex: 0, 'aria-label': t('sequence.diagram') },
            h('div', { ref: canvas, className: 'jb-sequence-grid', style: { zoom,
              gridTemplateColumns: ['var(--jb-sequence-route-width)', '122px',
                ...laneIds.map((_, index) => index === 0 ? '1px' : '224px 1px'), '122px'].join(' '),
              gridTemplateRows: `68px repeat(${diagram.messages.length}, 60px)`,
            } },
              h('span', { className: 'jb-sequence-key' }, t('sequence.path')),
              ...laneIds.map((lane, index) => {
                const entry = lane === callerLane ? invocation.caller : locations.get(lane);
                const name = lane === callerLane ? entryStep.from.name : entry?.name ?? external.get(lane);
                const path = entry?.displayPath ?? entry?.path ?? (lane === callerLane ? invocation.site?.path : null);
                const file = path?.split(/[\\/]/).at(-1);
                return h('span', { key: 'lane:' + index, className: 'jb-sequence-lane', style: { gridColumn: gridColumn(lane) } },
                  h('span', { className: 'jb-sequence-participant', title: path },
                    h('span', null, entry?.owner ? entry.owner + '.' + name : name),
                    file ? h('small', null, file) : null));
              }),
              ...diagram.activations.map(({ lane, start, end, offset }, index) => h('span', {
                key: 'activation:' + index, className: 'jb-sequence-activation', 'aria-hidden': true,
                style: { gridColumn: gridColumn(lane), gridRow: `${start} / ${end}`, translate: `${offset * 9}px` },
              })),
              ...diagram.messages.flatMap(({ step, returning }, index) => {
                const caller = gridColumn(step.entryKind ? callerLane : laneOf(step.from)), callee = gridColumn(destinationOf(step));
                const start = returning ? callee : caller, end = returning ? caller : callee;
                const status = step.status === 'resolved' ? null : t('sequence.' + step.status);
                const flags = [step.awaited ? 'await' : step.asynchronous && 'async',
                  step.branch ? t('sequence.branch', { name: step.branch }) : step.guarded && t('sequence.guarded'), status].filter(Boolean);
                const target = step.to?.name ?? step.participant ?? step.label;
                const returnKey = step.entryKind === 'async' ? 'sequence.promiseComplete' : step.entryKind === 'iterator'
                  ? 'sequence.iteratorComplete' : 'sequence.return';
                const label = returning ? t(returnKey) : step.branch ? target : step.label;
                const details = (step.site.displayPath ?? step.site.path) + ':' + (step.site.line + 1);
                const arrow = start === end ? 'self' : start < end ? 'right' : 'left';
                const column = start === end ? `${start} / ${start + 2}` : `${Math.min(start, end)} / ${Math.max(start, end) + 1}`;
                const title = [step.from.name + ' → ' + target, details, ...flags].join(' · ');
                const row = index + 2;
                return [
                  h('div', { key: 'route:' + index, className: 'jb-sequence-route', style: { gridRow: row }, 'data-message': returning ? 'return' : 'call', 'data-entry': Boolean(step.entryKind) },
                    returning ? h('span', null, label + ' · ' + target + ' → ' + step.from.name) :
                      h('button', { type: 'button', title, 'aria-label': title, disabled: step.site.navigable === false, onClick: () => jump(step.site) },
                        h('span', null, step.from.name + ' → ' + target),
                        flags.length ? h('small', null, flags.join(' · ')) : null)),
                  h('div', { key: 'message:' + index, className: 'jb-sequence-step', style: { gridColumn: column, gridRow: row },
                    'data-direction': arrow, 'data-message': returning ? 'return' : 'call', 'data-depth': step.depth, 'data-entry': Boolean(step.entryKind) },
                    returning ? h('span', { className: 'jb-sequence-return', title: target }, label) :
                      h('button', { type: 'button', title, 'aria-label': title, disabled: step.site.navigable === false, onClick: () => jump(step.site) },
                        h('span', { className: 'jb-sequence-call' }, label))),
                ];
              })))) : null);
  };
}
