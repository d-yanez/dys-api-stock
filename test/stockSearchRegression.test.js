import test from 'node:test';
import assert from 'node:assert/strict';
import StockMongoRepository from '../src/infrastructure/repositories/StockMongoRepository.js';
import { searchStock } from '../src/useCases/stockUseCases.js';

const row = (title, stock, location = 'A') => ({ sku: 11, title, stock, location });

const search = rows => searchStock(new StockMongoRepository({
  StockItemModel: {
    find(filter) {
      const matches = (f, r) => f.$or
        ? f.$or.some(part => matches(part, r))
        : f.title
          ? f.title.$regex.test(r.title)
          : Array.isArray(f.sku?.$in)
            ? f.sku.$in.includes(r.sku)
            : f.sku === r.sku;
      return {
        select() { return this; },
        sort() { return this; },
        maxTimeMS(ms) { assert.equal(ms, 3000); return this; },
        async lean() { return rows.filter(r => matches(filter, r)); }
      };
    }
  }
}));

test('C5 includes every location of a matching SKU', async () => {
  const items = await search([row('Cafe molido', 3), row('Producto sin titulo actualizado', 7, 'B')])({ q: 'cafe' });
  assert.equal(items[0].total, 10);
  assert.equal(items[0].locations.length, 2);
});

test('C5 accepts decomposed accents in query text', async () => {
  // \u0301 keeps the query in its decomposed (NFD) form, as a browser may send it.
  const items = await search([row('Café molido', 3)])({ q: 'cafe\u0301' });
  assert.deepEqual(items.map(item => item.sku), ['11']);
});

test('C5 ignores decomposed accents inside stored titles', async () => {
  // The stored title is decomposed (Azu + combining acute), the query is plain ASCII.
  const items = await search([row('Azu\u0301car blanca', 3)])({ q: 'azucar' });
  assert.deepEqual(items.map(item => item.sku), ['11']);
});

test('explicit malformed limit is rejected, not silently ignored', async () => {
  await assert.rejects(search([row('Cafe', 1)])({ q: 'cafe', limit: 'abc' }));
});

// MongoDB evaluates $regex with PCRE2, which rejects JavaScript-only \\u escapes
// (MongoServerError 51091, caught by the real-Mongo integration run). The pattern sent to the
// server must carry the literal characters instead.
test('C5 title pattern is PCRE2-compatible (no \\u escapes in the regex source)', async () => {
  let sentRegex = null;
  const capture = searchStock(new StockMongoRepository({
    StockItemModel: {
      find(filter) {
        const titlePart = (filter.$or || [filter]).find(part => part.title);
        if (titlePart) sentRegex = titlePart.title.$regex;
        return {
          select() { return this; },
          sort() { return this; },
          maxTimeMS() { return this; },
          async lean() { return []; }
        };
      }
    }
  }));
  await capture({ q: 'azucar' });
  assert.ok(sentRegex instanceof RegExp);
  assert.doesNotMatch(sentRegex.source, /\\u/);
  assert.match('Azúcar', sentRegex);
});
