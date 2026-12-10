import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

// The auth middleware reads API_KEY when the config module loads, so the key
// must exist before src/app.js (and its imports) are loaded.
process.env.API_KEY = process.env.API_KEY ?? 'test-api-key';
const { createApp } = await import('../src/app.js');
const { API_KEY } = await import('../src/infrastructure/config/index.js');

const searchRepository = (rows) => {
  const calls = { searches: [], skuReads: [], writes: 0 };
  return {
    calls,
    async searchByTitleOrSku({ titleRegex, exactSku }) {
      calls.searches.push({ source: titleRegex.source, flags: titleRegex.flags, exactSku });
      return rows
        .filter(row => (exactSku !== null && Number(row.sku) === exactSku) || titleRegex.test(row.title))
        .map(row => ({ ...row }));
    },
    async findRowsBySkus(skus) {
      calls.skuReads.push([...skus]);
      return rows
        .filter(row => skus.includes(Number(row.sku)))
        .map(row => ({ ...row }));
    },
    async upsertStock() { calls.writes++; throw new Error('search route must be read-only'); },
    async processStockUpdateEvent() { calls.writes++; throw new Error('search route must be read-only'); },
    async addStockByItemId() { calls.writes++; throw new Error('search route must be read-only'); },
    async subStockByItemId() { calls.writes++; throw new Error('search route must be read-only'); }
  };
};

const withApp = async (options, run) => {
  const app = createApp(options);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
};

const search = async (baseUrl, query, { key = API_KEY } = {}) => {
  const headers = key === null ? {} : { 'x-api-key': key };
  const response = await fetch(`${baseUrl}/api/stock/search${query}`, { headers });
  return { status: response.status, body: await response.json() };
};

test('search rejects queries outside 2..64 trimmed characters without touching the repository', async () => {
  const repository = searchRepository([{ sku: 1, title: 'Arroz', location: 'BODEGA', stock: 1 }]);

  await withApp({ repository }, async (baseUrl) => {
    const invalid = [
      '',
      '?q=',
      '?q=a',
      '?q=%20a%20',
      `?q=${'a'.repeat(65)}`,
      '?q=a&q=b',
      // Only combining marks: it normalizes to nothing and would match every title.
      '?q=%CC%81%CC%81'
    ];
    for (const query of invalid) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 400, query);
      assert.deepEqual(body, { error: 'invalid_query' }, query);
    }
    assert.equal(repository.calls.searches.length, 0);

    // Boundaries 2 and 64 are accepted (trim included).
    for (const query of [`?q=${'a'.repeat(2)}`, `?q=%20${'a'.repeat(64)}%20`]) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 200, query);
      assert.deepEqual(body, { items: [] }, query);
    }
  });
});

test('search groups rows by sku, sums stock and keeps zero-stock rows', async () => {
  const repository = searchRepository([
    { sku: 111, title: 'Arroz Grado 1', location: 'TIENDA', stock: 0 },
    { sku: 111, title: 'Arroz Grado 1', location: 'BODEGA', stock: 3 },
    { sku: 222, title: 'Arroz Integral', location: 'BODEGA', stock: 5 },
    { sku: 222, title: 'Arroz Integral', location: 'TIENDA', stock: 2 },
    { sku: 444, title: 'Arroz Quebrado', location: 'BODEGA', stock: 0 },
    { sku: 333, title: 'Fideos', location: 'BODEGA', stock: 9 }
  ]);

  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await search(baseUrl, '?q=arroz');
    assert.equal(status, 200);
    assert.deepEqual(body, {
      items: [
        {
          sku: '111',
          title: 'Arroz Grado 1',
          total: 3,
          locations: [
            { location: 'BODEGA', stock: 3 },
            { location: 'TIENDA', stock: 0 }
          ]
        },
        {
          sku: '222',
          title: 'Arroz Integral',
          total: 7,
          locations: [
            { location: 'BODEGA', stock: 5 },
            { location: 'TIENDA', stock: 2 }
          ]
        },
        {
          sku: '444',
          title: 'Arroz Quebrado',
          total: 0,
          locations: [{ location: 'BODEGA', stock: 0 }]
        }
      ]
    });
    assert.equal(repository.calls.writes, 0);
  });
});

test('search matches title case- and accent-insensitively in both directions', async () => {
  const repository = searchRepository([
    { sku: 501, title: 'Café Molido 250g', location: 'BODEGA', stock: 4 },
    { sku: 502, title: 'cafe en grano', location: 'BODEGA', stock: 1 },
    { sku: 503, title: 'Té Verde', location: 'BODEGA', stock: 1 }
  ]);

  await withApp({ repository }, async (baseUrl) => {
    for (const query of ['?q=cafe', '?q=CAF%C3%89']) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 200, query);
      assert.deepEqual(
        body.items.map(item => item.sku).sort(),
        ['501', '502'],
        query
      );
    }

    const { body } = await search(baseUrl, '?q=te%20verde');
    assert.deepEqual(body.items.map(item => item.sku), ['503']);
  });
});

test('search escapes regex metacharacters in the query', async () => {
  const repository = searchRepository([
    { sku: 601, title: 'Tornillo 40.5 mm', location: 'BODEGA', stock: 2 },
    { sku: 602, title: 'Tornillo 4050 mm', location: 'BODEGA', stock: 2 },
    { sku: 603, title: 'Kit a+b', location: 'BODEGA', stock: 1 },
    { sku: 604, title: 'Kit aab', location: 'BODEGA', stock: 1 },
    { sku: 605, title: 'Plano m*', location: 'BODEGA', stock: 1 }
  ]);

  await withApp({ repository }, async (baseUrl) => {
    const cases = [
      ['?q=40.5', ['601']],
      ['?q=a%2Bb', ['603']],
      ['?q=m*', ['605']]
    ];
    for (const [query, expected] of cases) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 200, query);
      assert.deepEqual(body.items.map(item => item.sku), expected, query);
    }
  });
});

test('search orders exact numeric sku matches first and then by title', async () => {
  const repository = searchRepository([
    { sku: 405, title: 'Zapato Azul', location: 'BODEGA', stock: 1 },
    { sku: 888, title: 'Bolsa 405', location: 'BODEGA', stock: 1 },
    { sku: 999, title: 'Regla 405 mm', location: 'BODEGA', stock: 0 }
  ]);

  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await search(baseUrl, '?q=405');
    assert.equal(status, 200);
    assert.deepEqual(body.items.map(item => item.sku), ['405', '888', '999']);
    assert.equal(body.items[2].total, 0);
    assert.equal(repository.calls.searches[0].exactSku, 405);
  });
});

test('search default limit is 10 and the maximum is 20', async () => {
  const rows = Array.from({ length: 25 }, (_, index) => ({
    sku: 1000 + index,
    title: `Cafe ${String(index).padStart(2, '0')}`,
    location: 'BODEGA',
    stock: 1
  }));
  const repository = searchRepository(rows);

  await withApp({ repository }, async (baseUrl) => {
    const expectations = [
      ['?q=cafe', 10],
      ['?q=cafe&limit=5', 5],
      ['?q=cafe&limit=20', 20],
      ['?q=cafe&limit=100', 20]
    ];
    for (const [query, count] of expectations) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 200, query);
      assert.equal(body.items.length, count, query);
      assert.equal(body.items[0].sku, '1000', query);
    }

    // The extra read only asks for the limited SKUs, in response order.
    assert.deepEqual(repository.calls.skuReads[0], [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009]);
    assert.deepEqual(repository.calls.skuReads[1], [1000, 1001, 1002, 1003, 1004]);
    assert.deepEqual(repository.calls.skuReads[3].length, 20);
  });
});

test('search rejects an explicit limit that is not a positive integer', async () => {
  const repository = searchRepository([{ sku: 1, title: 'Arroz', location: 'BODEGA', stock: 1 }]);

  await withApp({ repository }, async (baseUrl) => {
    for (const query of ['?q=arroz&limit=abc', '?q=arroz&limit=0', '?q=arroz&limit=-1', '?q=arroz&limit=', '?q=arroz&limit=1.5', '?q=arroz&limit=1&limit=2']) {
      const { status, body } = await search(baseUrl, query);
      assert.equal(status, 400, query);
      assert.deepEqual(body, { error: 'invalid_query' }, query);
    }
    assert.equal(repository.calls.searches.length, 0);
    assert.equal(repository.calls.skuReads.length, 0);
  });
});

test('search totals cover every location row of a matching SKU', async () => {
  const repository = searchRepository([
    { sku: 11, title: 'Cafe molido', location: 'A', stock: 3, stockItemId: 'item-a' },
    { sku: 11, title: 'Producto sin titulo actualizado', location: 'B', stock: 7 },
    { sku: 12, title: 'Cafe en grano', location: 'A', stock: 2 }
  ]);

  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await search(baseUrl, '?q=cafe');
    assert.equal(status, 200);
    assert.deepEqual(body, {
      items: [
        {
          sku: '12',
          title: 'Cafe en grano',
          total: 2,
          locations: [{ location: 'A', stock: 2 }]
        },
        {
          sku: '11',
          title: 'Cafe molido',
          total: 10,
          locations: [
            { location: 'A', stock: 3, stockItemId: 'item-a' },
            { location: 'B', stock: 7 }
          ]
        }
      ]
    });
    // Only the matching SKUs are read, never the whole collection, in response order.
    assert.deepEqual(repository.calls.skuReads, [[12, 11]]);
  });
});

test('search skips the second read when nothing matches', async () => {
  const repository = searchRepository([{ sku: 1, title: 'Arroz', location: 'BODEGA', stock: 1 }]);

  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await search(baseUrl, '?q=fideos');
    assert.equal(status, 200);
    assert.deepEqual(body, { items: [] });
    assert.deepEqual(repository.calls.skuReads, []);
  });
});

test('search requires the api key', async () => {
  const repository = searchRepository([{ sku: 1, title: 'Arroz', location: 'BODEGA', stock: 1 }]);

  await withApp({ repository }, async (baseUrl) => {
    const missing = await search(baseUrl, '?q=arroz', { key: null });
    assert.equal(missing.status, 401);
    assert.deepEqual(missing.body, { error: 'API key missing' });

    const invalid = await search(baseUrl, '?q=arroz', { key: `${API_KEY}-other` });
    assert.equal(invalid.status, 403);
    assert.deepEqual(invalid.body, { error: 'API key invalid' });

    const ok = await search(baseUrl, '?q=arroz');
    assert.equal(ok.status, 200);
  });
});

test('search returns 500 when the repository fails', async () => {
  const repository = {
    async searchByTitleOrSku() {
      throw new Error('Mongo unavailable');
    }
  };

  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await search(baseUrl, '?q=arroz');
    assert.equal(status, 500);
    assert.deepEqual(body, { error: 'Error interno' });
  });
});
