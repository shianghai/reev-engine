/**
 * Reev Engine — Client Usage Examples
 *
 * Demonstrates how to consume the SSE streaming endpoint and the
 * cursor-based scroll endpoint from a browser or Node.js client.
 */

// ─── 1. SSE Streaming Search (Browser) ──────────────────────────────────────
//
// Uses the native EventSource API to receive results in real time.
// Call `close()` on the returned EventSource to abort the search.

function streamSearch(query: string, callbacks: {
    onStarted?: (data: { searchId: string; query: string; totalTasks: number }) => void;
    onData?: (data: { apiName: string; endPointName: string; items: unknown[] }) => void;
    onError?: (data: { apiName: string; endPointName: string; error: string }) => void;
    onComplete?: (data: { searchId: string; totalTasks: number; errorCount: number }) => void;
}): EventSource {
    const url = `/api/search/stream?q=${encodeURIComponent(query)}`;
    const source = new EventSource(url);

    source.addEventListener('started', (e) => {
        callbacks.onStarted?.(JSON.parse((e as MessageEvent).data));
    });

    source.addEventListener('data', (e) => {
        callbacks.onData?.(JSON.parse((e as MessageEvent).data));
    });

    source.addEventListener('error', (e) => {
        // SSE spec: if event has data, it's an application-level error
        if ((e as MessageEvent).data) {
            callbacks.onError?.(JSON.parse((e as MessageEvent).data));
        }
    });

    source.addEventListener('complete', (e) => {
        callbacks.onComplete?.(JSON.parse((e as MessageEvent).data));
        source.close(); // Server ends the stream, but close on our side too
    });

    return source;
}

// Usage:
//
//   const source = streamSearch('the matrix', {
//       onStarted: ({ searchId, totalTasks }) =>
//           console.log(`Search ${searchId} started with ${totalTasks} tasks`),
//       onData: ({ apiName, items }) =>
//           console.log(`${apiName}: ${items.length} results`),
//       onError: ({ apiName, error }) =>
//           console.error(`${apiName} error: ${error}`),
//       onComplete: ({ totalTasks, errorCount }) =>
//           console.log(`Done. ${totalTasks} tasks, ${errorCount} errors`),
//   });
//
//   // Abort the search at any time:
//   source.close();

// ─── 2. SSE Streaming Search with AbortController (fetch-based) ─────────────
//
// For environments that don't have EventSource or need more control.

async function streamSearchFetch(
    query: string,
    signal: AbortSignal,
    onEvent: (event: string, data: unknown) => void,
): Promise<void> {
    const url = `/api/search/stream?q=${encodeURIComponent(query)}`;
    const response = await fetch(url, { signal });

    if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${await response.text()}`);
    }

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!; // Keep incomplete line in buffer

        let currentEvent = '';
        for (const line of lines) {
            if (line.startsWith('event: ')) {
                currentEvent = line.slice(7);
            } else if (line.startsWith('data: ') && currentEvent) {
                onEvent(currentEvent, JSON.parse(line.slice(6)));
                currentEvent = '';
            }
        }
    }
}

// Usage:
//
//   const controller = new AbortController();
//
//   streamSearchFetch('the matrix', controller.signal, (event, data) => {
//       console.log(event, data);
//   }).catch(err => {
//       if (err.name !== 'AbortError') console.error(err);
//   });
//
//   // Abort:
//   controller.abort();

// ─── 3. Cursor-Based Scroll (Paginating persisted results) ──────────────────

interface ScrollPage<T> {
    query: string;
    items: T[];
    nextCursor: string | null;
    hasMore: boolean;
}

async function fetchScrollPage<T = unknown>(
    query: string,
    cursor?: string | null,
    pageSize = 20,
): Promise<ScrollPage<T>> {
    const params = new URLSearchParams({ q: query, pageSize: String(pageSize) });
    if (cursor) params.set('cursor', cursor);

    const response = await fetch(`/api/search/scroll?${params}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
}

async function* scrollAll<T = unknown>(
    query: string,
    pageSize = 20,
): AsyncGenerator<T[], void, unknown> {
    let cursor: string | null | undefined;

    do {
        const page = await fetchScrollPage<T>(query, cursor, pageSize);
        if (page.items.length > 0) yield page.items;
        cursor = page.nextCursor;
    } while (cursor);
}

// Usage:
//
//   // Single page:
//   const page1 = await fetchScrollPage('the matrix');
//   console.log(page1.items, page1.nextCursor, page1.hasMore);
//
//   // Next page:
//   const page2 = await fetchScrollPage('the matrix', page1.nextCursor);
//
//   // Iterate all pages:
//   for await (const items of scrollAll('the matrix')) {
//       console.log(`Got ${items.length} items`);
//   }

export { streamSearch, streamSearchFetch, fetchScrollPage, scrollAll };
