import { createHash } from 'node:crypto';
import logger from '../infrastructure/config/logger.js';

export const getStockBySku = (repository) => async (sku) => {
  logger.info('UseCase: getStockBySku entrada', {
    location: 'getStockBySku',
    sku
  });
  const data = await repository.findBySku(Number(sku));
  logger.info('UseCase: getStockBySku salida', {
    location: 'getStockBySku',
    sku,
    records: data.length
  });
  return data;
};

export const getBatchStock = (repository) => async (skusParam) => {
  const skus = skusParam.split(',').map(s => Number(s.trim()));
  logger.info('UseCase: getBatchStock entrada', {
    location: 'getBatchStock',
    skus
  });
  const data = await repository.findBySkus(skus);
  logger.info('UseCase: getBatchStock salida', {
    location: 'getBatchStock',
    skus,
    records: data.length
  });
  return data;
};

// Búsqueda de productos (S28/C5): límites del contrato.
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 20;
const SEARCH_MIN_QUERY_LENGTH = 2;
const SEARCH_MAX_QUERY_LENGTH = 64;
// Combining diacritical marks (U+0300-U+036F) left after a base letter by NFD.
const COMBINING_MARKS = /[\u0300-\u036F]/g;
// Literal combining characters (not a \u escape): MongoDB evaluates $regex with PCRE2, which
// rejects JavaScript-only \u escapes (MongoServerError 51091).
const OPTIONAL_COMBINING_MARKS = `[${'\u0300'}-${'\u036f'}]*`;
const IS_LETTER = /\p{L}/u;

/**
 * Accent folds are expanded into regex character classes, and every letter also
 * accepts trailing combining marks. Together with the `i` flag and the NFD-stripped
 * query this matches precomposed and decomposed (NFD) titles alike, with no stored
 * normalization and no data migration.
 */
const ACCENT_FOLDS = ['aáàâäã', 'eéèëê', 'iíìîï', 'oóòôöõ', 'uúùûü', 'nñ', 'cç', 'yýÿ'];
const ACCENT_LOOKUP = new Map();
for (const fold of ACCENT_FOLDS) {
  for (const char of fold) {
    ACCENT_LOOKUP.set(char, fold);
  }
}

const escapeRegexChar = (char) => char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripCombiningMarks = (text) => text.normalize('NFD').replace(COMBINING_MARKS, '');

class StockSearchQueryError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StockSearchQueryError';
    this.code = 'INVALID_QUERY';
  }
}

/** Builds the escaped, accent-folded, composition-tolerant, case-insensitive title regex. */
export const buildTitleSearchRegex = (query) => {
  let source = '';
  for (const char of stripCombiningMarks(query).toLowerCase()) {
    const fold = ACCENT_LOOKUP.get(char);
    const base = fold === undefined ? escapeRegexChar(char) : `[${fold}]`;
    source += IS_LETTER.test(char) ? `${base}${OPTIONAL_COMBINING_MARKS}` : base;
  }
  return new RegExp(source, 'i');
};

const parseSearchQuery = (raw) => {
  if (typeof raw !== 'string') {
    throw new StockSearchQueryError('q debe ser un string de 2 a 64 caracteres');
  }

  const q = raw.trim();
  if (q.length < SEARCH_MIN_QUERY_LENGTH || q.length > SEARCH_MAX_QUERY_LENGTH) {
    throw new StockSearchQueryError('q debe tener entre 2 y 64 caracteres');
  }
  // A query made only of combining marks normalizes to nothing, which would match
  // every title; require the text that is actually matched to keep the minimum.
  if (stripCombiningMarks(q).length < SEARCH_MIN_QUERY_LENGTH) {
    throw new StockSearchQueryError('q debe tener entre 2 y 64 caracteres');
  }
  return q;
};

// Absent limit -> default; above the maximum -> capped; explicit but not a
// positive integer -> invalid_query (C5 corrected in L84).
const parseSearchLimit = (raw) => {
  if (raw === undefined) {
    return SEARCH_DEFAULT_LIMIT;
  }
  if (typeof raw !== 'string') {
    throw new StockSearchQueryError('limit debe ser un entero positivo');
  }

  const text = raw.trim();
  if (!/^\d+$/.test(text)) {
    throw new StockSearchQueryError('limit debe ser un entero positivo');
  }

  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new StockSearchQueryError('limit debe ser un entero positivo');
  }
  return Math.min(value, SEARCH_MAX_LIMIT);
};

const parseExactSku = (query) => {
  if (!/^\d+$/.test(query)) {
    return null;
  }

  const sku = Number(query);
  return Number.isSafeInteger(sku) ? sku : null;
};

// One entry per matching SKU, titled by its first matching row.
const collectSearchMatches = (rows) => {
  const matches = new Map();

  for (const row of rows) {
    const sku = Number(row.sku);
    if (!Number.isFinite(sku) || matches.has(sku)) {
      continue;
    }
    matches.set(sku, { sku, title: typeof row.title === 'string' ? row.title : '' });
  }

  return [...matches.values()];
};

const orderSearchMatches = (matches, exactSku) => matches.sort((a, b) => {
  const aExact = exactSku !== null && a.sku === exactSku;
  const bExact = exactSku !== null && b.sku === exactSku;
  if (aExact !== bExact) {
    return aExact ? -1 : 1;
  }

  const byTitle = a.title.localeCompare(b.title, 'es', { sensitivity: 'base' });
  return byTitle !== 0 ? byTitle : a.sku - b.sku;
});

// Totals cover every location row of the selected SKUs (C5), not only the rows
// whose title matched; the item title still comes from the matching row.
const groupSearchRows = (rows, titlesBySku) => {
  const groups = new Map();

  for (const row of rows) {
    const sku = Number(row.sku);
    if (!Number.isFinite(sku)) {
      continue;
    }

    const stock = Number(row.stock ?? 0);
    const normalizedStock = Number.isFinite(stock) ? stock : 0;
    let group = groups.get(sku);

    if (group === undefined) {
      group = {
        sku,
        title: titlesBySku.get(sku) ?? (typeof row.title === 'string' ? row.title : ''),
        total: 0,
        locations: []
      };
      groups.set(sku, group);
    }

    group.total += normalizedStock;
    const location = { location: row.location, stock: normalizedStock };
    if (typeof row.stockItemId === 'string' && row.stockItemId !== '') {
      location.stockItemId = row.stockItemId;
    }
    group.locations.push(location);
  }

  return [...groups.values()];
};

const searchResponseItem = (group) => ({
  sku: String(group.sku),
  title: group.title,
  total: group.total,
  locations: group.locations
    .slice()
    .sort((a, b) => String(a.location).localeCompare(String(b.location), 'es'))
});

/**
 * Read-only product search by title (accent/case-insensitive substring, tolerant
 * to Unicode composition) plus an exact SKU match when the query is numeric.
 * Ordered exact-SKU first then title, grouped by SKU.
 */
export const searchStock = (repository) => async ({ q, limit }) => {
  const query = parseSearchQuery(q);
  const maxItems = parseSearchLimit(limit);
  const exactSku = parseExactSku(query);
  const titleRegex = buildTitleSearchRegex(query);

  logger.info('UseCase: searchStock entrada', {
    location: 'searchStock',
    q: query,
    limit: maxItems,
    exactSku
  });

  const matches = await repository.searchByTitleOrSku({ titleRegex, exactSku });
  const ordered = orderSearchMatches(collectSearchMatches(matches), exactSku).slice(0, maxItems);
  const titlesBySku = new Map(ordered.map(match => [match.sku, match.title]));

  // Bounded second read: all rows of at most `maxItems` SKUs, one query.
  const rows = ordered.length === 0
    ? []
    : await repository.findRowsBySkus(ordered.map(match => match.sku));
  const groupsBySku = new Map(groupSearchRows(rows, titlesBySku).map(group => [group.sku, group]));
  const items = ordered
    .map(match => groupsBySku.get(match.sku))
    .filter(group => group !== undefined)
    .map(searchResponseItem);

  logger.info('UseCase: searchStock salida', {
    location: 'searchStock',
    q: query,
    matches: matches.length,
    records: rows.length,
    items: items.length
  });

  return items;
};

export const updateStock = (repository) => async ({ sku, stock, location, stockItemId }) => {
  logger.info('UseCase: updateStock entrada', {
    location: 'updateStock',
    sku,
    stock,
    location,
    stockItemId
  });
  const updated = await repository.upsertStock({ sku, stock, location, stockItemId });
  logger.info('UseCase: updateStock salida', {
    location: 'updateStock',
    sku,
    stock,
    location,
    stockItemId,
    updatedId: updated._id
  });
  return updated;
};

const semanticPayloadHash = ({ sku, stock, location, stockItemId }) => createHash('sha256')
  .update(JSON.stringify({
    sku,
    stock,
    location,
    stockItemId: stockItemId ?? null
  }))
  .digest('hex');

export const updateStockV2 = (repository) => async ({
  eventKey,
  revision,
  sku,
  stock,
  location,
  stockItemId
}) => {
  const canonical = {
    source: 'sheets',
    eventKey: eventKey.trim(),
    revision,
    sku: Number(sku),
    stock,
    location: location.trim().toUpperCase(),
    stockItemId: stockItemId === undefined ? undefined : stockItemId.trim()
  };

  return repository.processStockUpdateEvent({
    ...canonical,
    payloadHash: semanticPayloadHash(canonical)
  });
};

const buildTransactionResponse = ({ previous, movement, requestedQty, now }) => {
  const previousStock = Number(previous.stock ?? 0);
  const appliedQty = movement === 'sub'
    ? Math.min(previousStock, requestedQty)
    : requestedQty;
  const newStock = movement === 'sub'
    ? Math.max(0, previousStock - requestedQty)
    : previousStock + requestedQty;

  return {
    stockItemId: previous.stockItemId,
    sku: previous.sku,
    location: previous.location,
    previousStock,
    movement,
    requestedQty,
    appliedQty,
    newStock,
    lastUpdate: now.toISOString()
  };
};

export const addStockTransaction = (repository) => async ({ stockItemId, qty }) => {
  logger.info('UseCase: addStockTransaction entrada', {
    location: 'addStockTransaction',
    stockItemId,
    qty
  });

  // TODO: implementar idempotencyKey para deduplicar retries de clientes.
  const now = new Date();
  const previous = await repository.addStockByItemId({ stockItemId, qty, now });

  if (!previous) {
    logger.warn('UseCase: addStockTransaction stockItemId no encontrado', {
      location: 'addStockTransaction',
      stockItemId
    });
    return null;
  }

  const response = buildTransactionResponse({
    previous,
    movement: 'add',
    requestedQty: qty,
    now
  });

  logger.info('UseCase: addStockTransaction salida', {
    location: 'addStockTransaction',
    stockItemId,
    qty,
    previousStock: response.previousStock,
    newStock: response.newStock
  });

  return response;
};

export const subStockTransaction = (repository) => async ({ stockItemId, qty }) => {
  logger.info('UseCase: subStockTransaction entrada', {
    location: 'subStockTransaction',
    stockItemId,
    qty
  });

  // TODO: implementar idempotencyKey para deduplicar retries de clientes.
  const now = new Date();
  const previous = await repository.subStockByItemId({ stockItemId, qty, now });

  if (!previous) {
    logger.warn('UseCase: subStockTransaction stockItemId no encontrado', {
      location: 'subStockTransaction',
      stockItemId
    });
    return null;
  }

  const response = buildTransactionResponse({
    previous,
    movement: 'sub',
    requestedQty: qty,
    now
  });

  logger.info('UseCase: subStockTransaction salida', {
    location: 'subStockTransaction',
    stockItemId,
    qty,
    previousStock: response.previousStock,
    newStock: response.newStock,
    appliedQty: response.appliedQty
  });

  return response;
};
