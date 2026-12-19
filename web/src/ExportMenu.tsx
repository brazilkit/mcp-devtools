import { useState } from 'react';
import { exportUrl, type ExchangeQuery } from './api.ts';
import { useClickOutside } from './hooks.ts';

/** Export what the list currently shows, as a file that can be attached to an issue. */
export function ExportMenu({ query }: { query: ExchangeQuery }) {
  const [open, setOpen] = useState(false);
  const [redact, setRedact] = useState(true);
  const [includeReplays, setIncludeReplays] = useState(false);
  const [setRef] = useClickOutside(() => setOpen(false));

  const scoped: ExchangeQuery = { ...query, origin: includeReplays ? 'all' : 'live', limit: undefined, before: undefined };
  return (
    <div className="menu-wrap" ref={setRef}>
      <button className="btn" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu">
        Export ▾
      </button>
      {open && (
        <div className="menu" role="menu">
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
