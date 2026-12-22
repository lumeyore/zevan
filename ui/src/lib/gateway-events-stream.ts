import type { GatewayEvent } from '@/lib/generated';
import { clearPageCache } from '@/lib/page-cache';

/** Open an allowlisted SSE stream and reconnect with exponential backoff */
export function createGatewayEventsSubscriber(
  openEventsStream: (signal: AbortSignal) => Promise<Response>,
) {
  return function subscribeGatewayEvents(
    onEvent: (event: GatewayEvent) => void,
    onStatus?: (connected: boolean) => void,
  ): () => void {
    const controller = new AbortController();
    let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let stopped = false;
    let retryDelay = 1000;
    const connectLoop = async () => {
      while (!stopped && !controller.signal.aborted) {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const resp = await openEventsStream(controller.signal);
          if (!resp.ok || !resp.body) {
            if (resp.status === 401) clearPageCache();
            onStatus?.(false);
            throw new Error(`SSE HTTP ${resp.status}`);
          }
          retryDelay = 1000;
          onStatus?.(true);
          reader = resp.body.getReader();
          activeReader = reader;
          const decoder = new TextDecoder('utf-8');
          let buffer = '';
          while (!stopped && !controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary !== -1) {
              const rawFrame = buffer.slice(0, boundary);
              buffer = buffer.slice(boundary + 2);
              const dataLines: string[] = [];
              for (const line of rawFrame.split('\n')) {
                if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
              }
              if (dataLines.length > 0) {
                try {
                  const parsed = JSON.parse(dataLines.join('\n')) as GatewayEvent;
                  if (parsed && typeof parsed.type === 'string') onEvent(parsed);
                } catch {
                  // Ignore non-JSON heartbeats or malformed frames
                }
              }
              boundary = buffer.indexOf('\n\n');
            }
          }
        } catch {
          if (stopped || controller.signal.aborted) break;
        } finally {
          if (reader) {
            if (activeReader === reader) activeReader = null;
            try {
              reader.releaseLock();
            } catch {}
          }
        }
        onStatus?.(false);
        if (stopped || controller.signal.aborted) break;
        await new Promise((resolve) => {
          const onAbort = () => {
            window.clearTimeout(timer);
            resolve(undefined);
          };
          const timer = window.setTimeout(() => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve(undefined);
          }, retryDelay);
          controller.signal.addEventListener('abort', onAbort, { once: true });
        });
        retryDelay = Math.min(retryDelay * 1.6, 10000);
      }
    };
    void connectLoop();
    return () => {
      stopped = true;
      controller.abort();
      void activeReader?.cancel().catch(() => {});
      onStatus?.(false);
    };
  };
}
