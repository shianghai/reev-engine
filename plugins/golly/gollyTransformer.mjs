/**
 * Golly transformer — groups raw product items by unique device,
 * collects variant options (colors, conditions, sellers) under each device.
 *
 * Input:  raw items from Golly API (data.items)
 * Output: one entry per unique device with a `variants` map keyed by distinguishing option
 *
 * Example output item:
 * {
 *   title: "iPhone 15 Pro Max 256GB",
 *   image_url: "...",
 *   variants: {
 *     "Black - Amazon": { price: 999, original_price: 1099, currency: "USD", ... },
 *     "White - eBay":   { price: 950, original_price: 1099, currency: "USD", ... }
 *   }
 * }
 */

// Common color names to detect and strip from titles for grouping
const COLOR_PATTERN = /\b(black|white|silver|gold|gray|grey|blue|red|green|purple|pink|orange|yellow|navy|coral|graphite|midnight|starlight|sierra|alpine|cream|lavender|mint|titanium|natural|space\s*gr[ae]y|rose\s*gold|deep\s*purple|product\s*red)\b/gi;

/**
 * Normalise a title to a "base product" key by stripping color tokens and extra whitespace.
 */
function normaliseTitle(title) {
  return title
    .replace(COLOR_PATTERN, '')
    .replace(/[,\-–—]\s*$/g, '')   // trailing punctuation left after stripping
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Extract the first color mention from a title. Returns null if none found.
 */
function extractColor(title) {
  const match = title.match(COLOR_PATTERN);
  if (!match) return null;
  // Capitalise first letter
  const raw = match[0].trim();
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

/**
 * Build a variant key that distinguishes this item from others in the same group.
 */
function variantKey(item, color) {
  const parts = [];
  if (color) parts.push(color);
  if (item.condition) parts.push(item.condition);

  const platform = item.platform?.name;
  if (platform) parts.push(platform);

  // Fallback: use seller name to differentiate
  if (parts.length === 0 && item.seller_name) parts.push(item.seller_name);
  // Ultimate fallback
  if (parts.length === 0) parts.push(item.external_id ?? 'default');

  return parts.join(' - ');
}

/**
 * Resolve a nested value using a dot-path array (e.g. ['platform', 'name']).
 */
function resolve(obj, pathParts) {
  let cur = obj;
  for (const p of pathParts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

export default function transform(items) {
  const groups = new Map();

  for (const item of items) {
    const rawTitle = item.title ?? '';
    const color = extractColor(rawTitle);
    const baseTitle = normaliseTitle(rawTitle) || rawTitle;

    if (!groups.has(baseTitle)) {
      groups.set(baseTitle, {
        title: baseTitle,
        image_url: item.image_url ?? null,
        url: item.product_url ?? null,
        rating: item.rating ?? null,
        review_count: item.review_count ?? null,
        variants: {},
      });
    }

    const group = groups.get(baseTitle);
    const key = variantKey(item, color);

    group.variants[key] = {
      price: item.price ?? null,
      original_price: item.original_price ?? null,
      currency: item.currency ?? null,
      discount_percent: item.discount_percent ?? null,
      condition: item.condition ?? null,
      seller_name: item.seller_name ?? null,
      is_free_shipping: item.is_free_shipping ?? null,
      external_id: item.external_id ?? null,
      url: item.product_url ?? null,
      image_url: item.image_url ?? null,
      platform_name: resolve(item, ['platform', 'name']) ?? null,
      platform_logo_url: resolve(item, ['platform', 'logo_url']) ?? null,
      warehouse_arrival: resolve(item, ['get_it_by', 'warehouse_arrival', 'display_text']) ?? null,
      customer_delivery: resolve(item, ['get_it_by', 'customer_delivery', 'display_text']) ?? null,
    };

    // Use the best rating/review from the group
    if (item.rating != null && (group.rating == null || item.rating > group.rating)) {
      group.rating = item.rating;
    }
    if (item.review_count != null && (group.review_count == null || item.review_count > group.review_count)) {
      group.review_count = item.review_count;
    }
  }

  return Array.from(groups.values());
}
