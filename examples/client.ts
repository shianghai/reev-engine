/**
 * Reev Engine — Client Usage Examples
 *
 * Demonstrates how to consume the cursor-based scroll endpoint from a browser
 * or Node.js client.
 */

// ─── Cursor-Based Scroll (Paginating persisted results) ─────────────────────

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

export { fetchScrollPage, scrollAll };
