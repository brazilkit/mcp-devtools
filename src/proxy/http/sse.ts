export interface SseEvent {
  event: string;
  data: string;
  id: string | null;
}

function parseBlock(block: string): SseEvent | null {
  let event = '';
  const data: string[] = [];
  let id: string | null = null;
  for (const line of block.split('\n')) {
    if (line === '' || line.startsWith(':')) {
      continue;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      data.push(value);
    } else if (field === 'id') {
      id = value;
    }
  }
  if (data.length === 0) {
    return null;
  }
  return { event, data: data.join('\n'), id };
}

/**
 * Incrementally parse a `text/event-stream` body. Cancelling the stream (or
 * aborting `signal`) ends iteration and releases the connection.
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent, void, void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completed = false;
  const abort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      // CR, LF and CRLF are all line terminators; a trailing CR is one by itself.
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n|\r/g, '\n');
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const event = parseBlock(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (event) {
          yield event;
        }
        end = buffer.indexOf('\n\n');
      }
    }
    const tail = buffer + decoder.decode();
    if (tail.trim().length > 0) {
      const event = parseBlock(tail);
      if (event) {
        yield event;
      }
    }
  } finally {
    signal?.removeEventListener('abort', abort);
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}
