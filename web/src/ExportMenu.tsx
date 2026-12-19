import { useEffect, useRef, useState } from 'react';
import { animate } from 'animejs';
import { exportUrl, type ExchangeQuery } from './api.ts';
import { useClickOutside } from './hooks.ts';
import { Icon } from './icons.tsx';
import { MOTION, reducedMotion, reveal, useMotion } from './motion.ts';

/** Export what the list currently shows, as a file that can be attached to an issue. */
export function ExportMenu({ query }: { query: ExchangeQuery }) {
  const [open, setOpen] = useState(false);
  const [redact, setRedact] = useState(true);
  const [includeReplays, setIncludeReplays] = useState(false);
  const [setRef] = useClickOutside(() => setOpen(false));
  const [menuEl, setMenuEl] = useState<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  // The menu springs open from its top-right corner, under the button that opened it.
  useMotion(
    menuEl,
    (scope) => {
      if (!reducedMotion()) {
        reveal(animate(scope.root, { opacity: [0, 1], scale: [0.96, 1], y: [-4, 0], ease: MOTION.menuPop }));
      }
    },
    [],
  );

  // Escape closes the menu first and leaves whatever is behind it open.
  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopImmediatePropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const scoped: ExchangeQuery = { ...query, origin: includeReplays ? 'all' : 'live', limit: undefined, before: undefined };
  return (
    <div className="menu-wrap" ref={setRef}>
      <button className="btn" ref={trigger} onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu">
        <Icon name="download" size={13} />
        Export
        <Icon name="chevron-down" size={12} />
      </button>
      {open && (
        <div className="menu" role="menu" ref={setMenuEl}>
          <p className="help">Downloads whatever matches the current filters.</p>
          <label className="check">
            <input type="checkbox" checked={redact} onChange={(e) => setRedact(e.target.checked)} />
            Redact secrets (API keys, tokens, passwords)
          </label>
          <label className="check">
            <input type="checkbox" checked={includeReplays} onChange={(e) => setIncludeReplays(e.target.checked)} />
            Include replays
          </label>
          <div className="menu-actions">
            <a className="btn" role="menuitem" href={exportUrl(scoped, 'json', { redact })} download>
              JSON
            </a>
            <a className="btn" role="menuitem" href={exportUrl(scoped, 'markdown', { redact })} download>
              Markdown
            </a>
          </div>
        </div>
      )}
    </div>
  );
}
