import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';

process.env.API_KEY = process.env.API_KEY ?? 'test-api-key';
const { createApp } = await import('../src/app.js');
const { API_KEY } = await import('../src/infrastructure/config/index.js');

const repositoryDouble = (overrides = {}) => {
  const calls = { findBySku: [], findBySkus: [], upsert: [], add: [], sub: [], notify: [] };
  return {
    calls,
    async searchByTitleOrSku() { return []; },
    async findBySku(sku) {
      calls.findBySku.push(sku);
      return [{ _id: 'doc-1', stockItemId: 'item-1', sku, location: 'BODEGA', stock: 4 }];
    },
    async findBySkus(skus) {
      calls.findBySkus.push(skus);
      return skus.map(sku => ({ _id: `doc-${sku}`, stockItemId: `item-${sku}`, sku, location: 'BODEGA', stock: 1 }));
    },
    async upsertStock(input) {
      calls.upsert.push(input);
      return { _id: 'upserted', ...input };
    },
    async addStockByItemId(input) {
      calls.add.push(input);
      if (input.stockItemId === 'missing') {
        return null;
      }
      return { stockItemId: input.stockItemId, sku: 12, location: 'BODEGA', stock: 4 };
    },
    async subStockByItemId(input) {
      calls.sub.push(input);
      return { stockItemId: input.stockItemId, sku: 12, location: 'BODEGA', stock: 1 };
    },
    async processStockUpdateEvent() {
      throw new Error('legacy route must not use the V2 path');
    },
    ...overrides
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

const call = async (baseUrl, path, { method = 'GET', body, headers = {} } = {}) => {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'x-api-key': API_KEY,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
};

test('GET /api/stock/:sku keeps its mapped response shape', async () => {
  const repository = repositoryDouble();
  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await call(baseUrl, '/api/stock/123');
    assert.equal(status, 200);
    assert.deepEqual(body, [{ stockItemId: 'item-1', sku: 123, location: 'BODEGA', stock: 4 }]);
    assert.deepEqual(repository.calls.findBySku, [123]);
  });
});

test('GET /api/batch/sku keeps its comma-separated batch response', async () => {
  const repository = repositoryDouble();
  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await call(baseUrl, '/api/batch/sku?skus=111,%20222');
    assert.equal(status, 200);
    assert.deepEqual(body, [
      { stockItemId: 'item-111', sku: 111, location: 'BODEGA', stock: 1 },
      { stockItemId: 'item-222', sku: 222, location: 'BODEGA', stock: 1 }
    ]);
    assert.deepEqual(repository.calls.findBySkus, [[111, 222]]);
  });
});

test('POST /api/stock keeps the legacy upsert plus one notification', async () => {
  const repository = repositoryDouble();
  const notified = [];
  await withApp({ repository, notify: async (payload) => { notified.push(payload); } }, async (baseUrl) => {
    const { status, body } = await call(baseUrl, '/api/stock', {
      method: 'POST',
      body: { sku: 123, stock: 7, location: ' north ', stockItemId: ' item-7 ' }
    });
    assert.equal(status, 200);
    assert.deepEqual(body, { _id: 'upserted', sku: 123, stock: 7, location: 'north', stockItemId: 'item-7' });
    assert.deepEqual(repository.calls.upsert, [
      { sku: 123, stock: 7, location: 'north', stockItemId: 'item-7' }
    ]);
    assert.deepEqual(notified, [{ sku: 123, stock: 7, location: 'north' }]);
  });
});

test('POST /api/stock/trx/add keeps its response and 404', async () => {
  const repository = repositoryDouble();
  await withApp({ repository }, async (baseUrl) => {
    const added = await call(baseUrl, '/api/stock/trx/add', {
      method: 'POST',
      body: { stockItemId: 'item-1', stock: 3 }
    });
    assert.equal(added.status, 200);
    assert.equal(added.body.previousStock, 4);
    assert.equal(added.body.newStock, 7);
    assert.equal(added.body.movement, 'add');

    const missing = await call(baseUrl, '/api/stock/trx/add', {
      method: 'POST',
      body: { stockItemId: 'missing', stock: 1 }
    });
    assert.equal(missing.status, 404);
    assert.deepEqual(missing.body, { error: 'stockItemId no existe' });
  });
});

test('POST /api/stock/trx/sub keeps floor-at-zero and the applied quantity', async () => {
  const repository = repositoryDouble();
  await withApp({ repository }, async (baseUrl) => {
    const { status, body } = await call(baseUrl, '/api/stock/trx/sub', {
      method: 'POST',
      body: { stockItemId: 'item-1', stock: 5 }
    });
    assert.equal(status, 200);
    assert.equal(body.previousStock, 1);
    assert.equal(body.newStock, 0);
    assert.equal(body.appliedQty, 1);
    assert.equal(body.movement, 'sub');
  });
});

test('POST /api/stock keeps rejecting invalid bodies without touching the repository', async () => {
  const repository = repositoryDouble();
  await withApp({ repository }, async (baseUrl) => {
    const update = await call(baseUrl, '/api/stock', {
      method: 'POST',
      body: { sku: 123, stock: -1, location: 'BODEGA' }
    });
    assert.equal(update.status, 400);
    assert.deepEqual(update.body, { error: 'stock debe ser integer >= 0 requerido' });

    const halfHeaders = await call(baseUrl, '/api/stock', {
      method: 'POST',
      body: { sku: 123, stock: 1, location: 'BODEGA' },
      headers: { 'Idempotency-Key': 'event-1' }
    });
    assert.equal(halfHeaders.status, 400);
    assert.deepEqual(halfHeaders.body, {
      error: 'Idempotency-Key y X-Event-Revision deben enviarse juntos'
    });

    const movement = await call(baseUrl, '/api/stock/trx/add', {
      method: 'POST',
      body: { stockItemId: '', stock: 0 }
    });
    assert.equal(movement.status, 400);
    assert.deepEqual(movement.body, { error: 'stockItemId es requerido' });

    assert.deepEqual(repository.calls.upsert, []);
    assert.deepEqual(repository.calls.add, []);
  });
});
