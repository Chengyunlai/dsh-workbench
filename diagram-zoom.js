/** Create graph-local trackpad and touch zoom for the host React instance.
 * @param React - Host React exports.
 * @returns A hook that preserves the content point under each pinch.
 */
export function createDiagramZoom(React) {
  const { useLayoutEffect, useRef } = React;
  return function useDiagramZoom(viewport, content, scale, onScale, enabled, min) {
    const pending = useRef(null), current = useRef({ scale, onScale });
    useLayoutEffect(() => {
      current.current = { scale, onScale };
      const anchor = pending.current, element = viewport.current, canvas = content.current;
      pending.current = null;
      if (!anchor || !element || !canvas) return;
      const area = canvas.getBoundingClientRect();
      element.scrollLeft += area.left + anchor.x * scale - anchor.clientX;
      element.scrollTop += area.top + anchor.y * scale - anchor.clientY;
    });
    useLayoutEffect(() => {
      const element = viewport.current, canvas = content.current;
      if (!enabled || !element || !canvas) return;
      const touches = new Map();
      let safariScale = null;
      const position = event => {
        if (Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) return { x: event.clientX, y: event.clientY };
        const area = element.getBoundingClientRect();
        return { x: area.left + area.width / 2, y: area.top + area.height / 2 };
      };
      const zoomAt = (factor, from, to = from) => {
        const { scale, onScale } = current.current;
        const previous = pending.current?.scale ?? scale;
        const next = Math.max(min, Math.min(2, previous * factor));
        if (next === scale) {
          if (pending.current) onScale(next);
          pending.current = null;
          element.scrollLeft += from.x - to.x;
          element.scrollTop += from.y - to.y;
          return;
        }
        const area = canvas.getBoundingClientRect();
        pending.current = { scale: next, x: (from.x - area.left) / scale, y: (from.y - area.top) / scale, clientX: to.x, clientY: to.y };
        onScale(next);
      };
      const wheel = event => {
        if (!event.ctrlKey || !event.deltaY || !event.cancelable) return;
        event.preventDefault();
        event.stopPropagation();
        if (safariScale !== null) return;
        const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        zoomAt(Math.exp(-event.deltaY * units / 300), position(event));
      };
      const down = event => {
        if (event.pointerType === 'touch' && touches.size < 2) touches.set(event.pointerId, position(event));
      };
      const move = event => {
        const from = touches.get(event.pointerId);
        if (!from) return;
        const to = position(event);
        const distance = Math.hypot(to.x - from.x, to.y - from.y);
        if (touches.size === 1 && !element.hasPointerCapture(event.pointerId) && distance < 4) return;
        touches.set(event.pointerId, to);
        for (const id of touches.keys()) if (!element.hasPointerCapture(id)) element.setPointerCapture(id);
        if (touches.size === 1) {
          element.scrollLeft += from.x - to.x;
          element.scrollTop += from.y - to.y;
        } else {
          const stationary = [...touches].find(([id]) => id !== event.pointerId)[1];
          const before = Math.hypot(from.x - stationary.x, from.y - stationary.y);
          const after = Math.hypot(to.x - stationary.x, to.y - stationary.y);
          if (!before || !after) return;
          zoomAt(after / before, { x: (from.x + stationary.x) / 2, y: (from.y + stationary.y) / 2 },
            { x: (to.x + stationary.x) / 2, y: (to.y + stationary.y) / 2 });
        }
      };
      const up = event => { touches.delete(event.pointerId); };
      const lost = event => { if (event.target === element) up(event); };
      const gestureStart = event => {
        event.preventDefault();
        if (!touches.size) safariScale = 1;
      };
      const gestureChange = event => {
        event.preventDefault();
        if (safariScale === null || !event.scale) return;
        zoomAt(event.scale / safariScale, position(event));
        safariScale = event.scale;
      };
      const gestureEnd = () => { safariScale = null; };
      const events = {
        wheel, pointerdown: down, pointermove: move, pointerup: up, pointercancel: up, lostpointercapture: lost,
        gesturestart: gestureStart, gesturechange: gestureChange, gestureend: gestureEnd,
      };
      for (const [type, listener] of Object.entries(events)) element.addEventListener(type, listener, { passive: false });
      return () => {
        pending.current = null;
        for (const [type, listener] of Object.entries(events)) element.removeEventListener(type, listener);
      };
    }, [enabled, viewport, content, min]);
    return pending;
  };
}
