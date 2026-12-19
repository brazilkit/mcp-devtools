import { useRef, useState } from 'react';
import { animate, createTimeline, stagger } from 'animejs';
import { Icon, LogoMark } from './icons.tsx';
import { MOTION, reducedMotion, reveal, useMotion } from './motion.ts';

const WRAP = 'mcp-devtools run -- npx -y your-mcp-server';
const HUB = ['mcp-devtools import --client cursor', 'mcp-devtools start', 'mcp-devtools use --client cursor'];

function Wire(): React.JSX.Element {
  return (
    <svg className="ob-wire" aria-hidden="true">
      <line x1="0" y1="1" x2="100%" y2="1" />
    </svg>
  );
}

/** First run: nothing is recorded yet, so the panel shows the one thing to do — put the proxy on the wire. */
export function Onboarding() {
  const ref = useRef<HTMLDivElement>(null);

  // The diagram assembles first and the explanation follows; the dashes keep travelling along the wires.
  useMotion(
    ref,
    (scope) => {
      if (reducedMotion()) {
        return;
      }
      reveal(
        createTimeline({ defaults: { ease: 'outExpo', duration: 700 } })
          .add('.ob-node', { y: [12, 0], opacity: [0, 1], delay: stagger(80) }, 0)
          .add('.ob-wire', { opacity: [0, 1], duration: 400, ease: 'out(2)' }, 260)
          .add('.ob-title', { y: [10, 0], opacity: [0, 1] }, 360)
          .add('.ob-lead', { y: [8, 0], opacity: [0, 1] }, 440)
          .add('.ob-card', { y: [12, 0], opacity: [0, 1], delay: stagger(80) }, 540)
          .add('.ob-foot', { opacity: [0, 1], duration: 500, ease: 'out(2)' }, 760),
      );
      animate('.ob-wire line', { strokeDashoffset: [0, -10], duration: MOTION.wireFlow.duration, ease: MOTION.wireFlow.ease, loop: true });
    },
    [],
  );

  return (
    <div className="ob" ref={ref}>
      <div className="ob-col">
        <div className="ob-dia" aria-hidden="true">
          <div className="ob-node">
            <span className="ob-node-top">
              <Icon name="monitor" />
              MCP client
            </span>
            <span className="ob-sub">Cursor · Claude Code · Zed</span>
          </div>
          <Wire />
          <div className="ob-node proxy">
            <span className="ob-node-top">
              <LogoMark size={18} className="ob-tap" />
              MCP DevTools
            </span>
            <span className="ob-sub">the proxy · records everything</span>
          </div>
          <Wire />
          <div className="ob-node">
            <span className="ob-node-top">
              <Icon name="server" />
              MCP server
            </span>
            <span className="ob-sub">your-mcp-server, stdio or HTTP</span>
          </div>
        </div>
        <h1 className="ob-title">Nothing recorded yet</h1>
        <p className="ob-lead">
          Put the proxy between an MCP client and its server. Every tool call, notification and log line shows up here, from every proxy on this machine.
        </p>
        <div className="ob-cards">
          <Card num="01" title="Wrap one server" desc="No config. Prefix the server command in your client's MCP config." lines={[WRAP]} />
          <Card num="02" title="Proxy everything through a hub" desc="Import a client's config once. Every server it lists goes through one hub." lines={HUB} />
        </div>
        <p className="ob-foot">Already recording elsewhere? This panel reads the same local database.</p>
      </div>
    </div>
  );
}

function Card({ num, title, desc, lines }: { num: string; title: string; desc: string; lines: string[] }) {
  const [done, setDone] = useState(false);
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      setDone(true);
      setTimeout(() => setDone(false), 1200);
    } catch {
      // Clipboard access may be denied; nothing to do.
    }
  };
  return (
    <section className="ob-card">
      <div className="ob-card-head">
        <span className="ob-num">{num}</span>
        <h2>{title}</h2>
      </div>
      <p className="ob-desc">{desc}</p>
      <pre className="ob-code">
        {lines.map((line) => (
          <code key={line} className="ob-line">
            <span className="prompt">$</span>
            {line}
          </code>
        ))}
      </pre>
      <div className="ob-copy-row">
        <span className="ob-copy-note">then make one tool call</span>
        <button className="btn" onClick={() => void copy()}>
          <Icon name={done ? 'check' : 'copy'} size={12} />
          {done ? 'Copied' : 'Copy'}
        </button>
      </div>
    </section>
  );
}
