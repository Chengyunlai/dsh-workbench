/** Bottom terminal UI backed by the host's terminal controller; the emulator loads on explicit open. */
export function createTerminalDock(React, loadRuntime) {
  const { createElement: h, useState, useRef, useEffect, useLayoutEffect, useSyncExternalStore } = React;
  function Interrupt({ model, t }) {
    const writable = useSyncExternalStore(model.state.subscribe, () => model.state.getSnapshot().writable);
    return h('button', { type: 'button', disabled: !writable, onClick: () => model.write('\x03') }, t('terminal.interrupt'));
  }
  function Screen({ entry, runtime, shown, t }) {
    const parent = useRef(null), screen = useRef(null);
    const { model } = entry.terminal;
    const [state, setState] = useState(() => model.state.getSnapshot());
    useLayoutEffect(() => {
      screen.current = runtime.mountTerminal(parent.current, model, t('terminal.session', { number: entry.number }));
      const sync = () => { const next = model.state.getSnapshot(); screen.current.update(next); setState(next); };
      const unsubscribe = model.state.subscribe(sync), detach = model.mount();
      sync();
      return () => { unsubscribe(); detach(); screen.current.dispose(); screen.current = null; };
    }, [entry]);
    useEffect(() => { screen.current?.visible(shown); }, [shown]);
    const ended = state.info?.state === 'exited' || state.phase === 'closed';
    const failed = state.phase === 'failed' || state.phase === 'disconnected';
    return h(React.Fragment, null,
      h('div', { className: 'jb-terminal-screen', ref: parent, hidden: !shown }),
      shown && (ended || failed || state.error || state.issue) ? h('div', { className: 'jb-terminal-notice', role: failed || state.error || state.issue ? 'alert' : 'status' },
        t(ended ? 'terminal.exited' : state.issue === 'terminalLimit' ? 'terminal.limit' : 'terminal.failed'),
        !ended ? h('button', { type: 'button', onClick: () => { if (state.info) model.connect(); else void model.refresh(); } }, t('terminal.retry')) : null) : null,
      shown && !ended && !failed && !state.issue && ['idle', 'loading', 'creating', 'connecting'].includes(state.phase) ? h('div', { className: 'jb-terminal-notice', role: 'status' }, t('terminal.connecting')) : null,
      shown && state.phase === 'connected' && !state.writable ? h('button', { className: 'jb-terminal-notice', type: 'button', onClick: () => model.connect() }, t('terminal.control')) : null);
  }
  return function TerminalDock({ sessionId, cwd, available, active, onClose, create, release, t }) {
    const [selection, setSelection] = useState(null), [entries, setEntries] = useState([]);
    const [loading, setLoading] = useState(false), [error, setError] = useState(false);
    const owned = useRef([]), pending = useRef(null), runtime = useRef(null), sequence = useRef(0);
    useLayoutEffect(() => () => {
      pending.current = null;
      for (const entry of owned.current) release(entry.terminal);
      owned.current = [];
    }, []);
    useLayoutEffect(() => {
      if (available) return;
      pending.current = null;
      setLoading(false);
      setError(false);
    }, [available]);
    const open = async () => {
      if (!available || pending.current) return;
      const request = {};
      pending.current = request;
      setLoading(true); setError(false);
      try {
        const loaded = runtime.current ?? await loadRuntime();
        if (pending.current !== request) return;
        runtime.current = loaded;
        const terminal = create(sessionId);
        const entry = { terminal, number: ++sequence.current };
        owned.current = [...owned.current, entry];
        setEntries(owned.current);
        setSelection(entry.number);
      } catch (error) { if (pending.current === request) setError(true); }
      finally {
        if (pending.current === request) {
          pending.current = null;
          setLoading(false);
        }
      }
    };
    useEffect(() => { if (active && !owned.current.length) void open(); }, [active, available]);
    const close = () => {
      const index = owned.current.findIndex(entry => entry.number === selection);
      if (index !== -1) {
        release(owned.current[index].terminal);
        owned.current = owned.current.filter(entry => entry.number !== selection);
        setEntries(owned.current);
        setSelection((owned.current[index] ?? owned.current[index - 1])?.number ?? null);
      }
      if (owned.current.length) return;
      pending.current = null;
      setLoading(false);
      setError(false);
      onClose();
    };
    const selected = entries.find(entry => entry.number === selection);
    return h('section', { className: 'jb-terminal', 'aria-label': t('terminal.title') },
      h('div', { className: 'jb-terminal-bar' },
        entries.length ? h('select', { className: 'jb-select', value: selection, 'aria-label': t('terminal.select'),
          onChange: event => setSelection(Number(event.target.value)) },
        entries.map(entry => h('option', { key: entry.number, value: entry.number }, t('terminal.session', { number: entry.number })))) : null,
        h('span', { className: 'jb-terminal-path', title: cwd }, cwd?.split(/[\\/]/).at(-1) ?? ''),
        selected ? h(Interrupt, { model: selected.terminal.model, t }) : null,
        h('button', { type: 'button', disabled: !available || loading, onClick: open }, t('terminal.new')),
        selection !== null || loading ? h('button', { type: 'button', onClick: close }, t('terminal.close')) : null),
      !available && !entries.length ? h('div', { className: 'jb-terminal-notice' }, t('terminal.unavailable')) : null,
      error && active ? h('div', { className: 'jb-terminal-notice', role: 'alert' }, t('terminal.failed'), h('button', { type: 'button', onClick: () => void open() }, t('terminal.retry'))) : null,
      loading && active ? h('div', { className: 'jb-terminal-notice', role: 'status' }, t('terminal.connecting')) : null,
      entries.map(entry => h(Screen, { key: entry.number, entry, runtime: runtime.current, shown: active && selection === entry.number, t })));
  };
}
