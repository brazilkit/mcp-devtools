import type { ExchangeRow } from './api.ts';
import { formatBytes } from './format.ts';
import { CopyButton, JsonTree } from './JsonTree.tsx';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseBody(text: string | null): { ok: true; json: unknown } | { ok: false } | null {
  if (text === null) {
    return null;
  }
  try {
    return { ok: true, json: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function requestParams(exchange: ExchangeRow): unknown {
  const parsed = parseBody(exchange.request);
  return parsed?.ok && isRecord(parsed.json) ? parsed.json.params : undefined;
}

function TruncatedNote({ bytes, side }: { bytes: number; side: 'request' | 'response' }) {
  return (
    <div className="note">
      The {side} body was cut before storing: it is {formatBytes(bytes)} in total. Increase <code>maxBodyBytes</code> in the
      config to keep more of it.
    </div>
  );
}

export function RequestView({ exchange, toolSchema }: { exchange: ExchangeRow; toolSchema: Record<string, unknown> | null }) {
  const parsed = parseBody(exchange.request);
  if (!parsed) {
    return <div className="empty small">No request body.</div>;
  }
  if (!parsed.ok) {
    return (
      <>
        <TruncatedNote bytes={exchange.requestBytes} side="request" />
        <RawText text={exchange.request} />
      </>
    );
  }
  return (
    <>
      {(exchange.truncated & 1) !== 0 && <TruncatedNote bytes={exchange.requestBytes} side="request" />}
      <JsonTree value={parsed.json} />
      {toolSchema && (
        <details className="schema">
          <summary>Input schema of {exchange.tool ?? 'this tool'}</summary>
          <JsonTree value={toolSchema} defaultDepth={4} />
        </details>
      )}
    </>
  );
}

function RawText({ text }: { text: string }) {
  return (
    <pre className="raw">
      <CopyButton text={text} />
      {text}
    </pre>
  );
}

function TextBlock({ text }: { text: string }) {
  return (
    <pre className="text-block">
      <CopyButton text={text} />
      {text}
    </pre>
  );
}

/** Renders MCP content blocks the way a person would read them. */
export function ContentBlocks({ content }: { content: unknown[] }) {
  return (
    <div className="blocks">
      {content.map((block, i) => {
        if (!isRecord(block)) {
          return <JsonTree key={i} value={block} name={String(i)} />;
        }
        switch (block.type) {
          case 'text':
            return typeof block.text === 'string' ? <TextBlock key={i} text={block.text} /> : <JsonTree key={i} value={block} />;
          case 'image':
          case 'audio': {
            const src = `data:${String(block.mimeType ?? 'application/octet-stream')};base64,${String(block.data ?? '')}`;
            const size = formatBytes(Math.floor((String(block.data ?? '').length * 3) / 4));
            return (
              <figure key={i} className="media">
                {block.type === 'image' ? (
                  <a href={src} target="_blank" rel="noreferrer">
                    <img src={src} alt={`${String(block.mimeType ?? 'image')} (${size})`} />
                  </a>
                ) : (
                  <audio controls src={src} />
                )}
                <figcaption>
                  {String(block.type)} · {String(block.mimeType ?? '')} · {size}
                </figcaption>
              </figure>
            );
          }
          case 'resource': {
            const resource = isRecord(block.resource) ? block.resource : {};
            const text = typeof resource.text === 'string' ? resource.text : null;
            return (
              <div key={i} className="resource">
                <div className="resource-head">
                  resource · <code>{String(resource.uri ?? '(no uri)')}</code>
                  {typeof resource.mimeType === 'string' && <span className="muted"> · {resource.mimeType}</span>}
                </div>
                {text !== null ? <TextBlock text={text} /> : <JsonTree value={resource} />}
              </div>
            );
          }
          default:
            return <JsonTree key={i} value={block} name={String(i)} />;
        }
      })}
    </div>
  );
}

export function ResponseView({ exchange }: { exchange: ExchangeRow }) {
  if (exchange.response === null) {
    return (
      <div className="empty small">
        {exchange.status === 'pending' ? 'Waiting for the server to answer…' : 'No response was recorded.'}
      </div>
    );
  }
  const parsed = parseBody(exchange.response);
  if (!parsed || !parsed.ok) {
    return (
      <>
        <TruncatedNote bytes={exchange.responseBytes ?? 0} side="response" />
        <RawText text={exchange.response} />
      </>
    );
  }
  const truncated = (exchange.truncated & 2) !== 0;
  if (!isRecord(parsed.json)) {
    return <JsonTree value={parsed.json} />;
  }
  if ('error' in parsed.json) {
    return (
      <>
        <div className="callout error">
          <strong>JSON-RPC error</strong>
          <JsonTree value={parsed.json.error} />
        </div>
      </>
    );
  }
  const result = parsed.json.result;
  const isFlagged = isRecord(result) && result.isError === true;
  if (isRecord(result) && Array.isArray(result.content)) {
    return (
      <>
        {isFlagged && (
          <div className="callout error">
            <strong>The tool reported an error</strong> (isError)
          </div>
        )}
        <ContentBlocks content={result.content} />
        {result.structuredContent !== undefined && (
          <details className="schema" open>
            <summary>structuredContent</summary>
            <JsonTree value={result.structuredContent} />
          </details>
        )}
        {truncated && <div className="note">The stored response was truncated.</div>}
      </>
    );
  }
  return (
    <>
      {truncated && <div className="note">The stored response was truncated.</div>}
      <JsonTree value={result} name="result" />
    </>
  );
}

export function RawView({ exchange }: { exchange: ExchangeRow }) {
  return (
    <div className="raw-grid">
      <section>
        <h4>Request · {formatBytes(exchange.requestBytes)}</h4>
        <RawText text={exchange.request} />
      </section>
      <section>
        <h4>Response {exchange.responseBytes !== null ? `· ${formatBytes(exchange.responseBytes)}` : ''}</h4>
        {exchange.response === null ? <div className="empty small">No response.</div> : <RawText text={exchange.response} />}
      </section>
    </div>
  );
}
