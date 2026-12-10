import test from 'node:test';
import assert from 'node:assert/strict';
import StockMongoRepository, {
  isRetryableTransactionError
} from '../src/infrastructure/repositories/StockMongoRepository.js';

const event = Object.freeze({
  source: 'sheets',
  eventKey: 'event-11',
  revision: 11,
  sku: 12,
  stock: 7,
  location: 'WEST',
  payloadHash: 'hash-11'
});

const query = (value) => ({
  session() {
    return this;
  },
  async lean() {
    return typeof value === 'function' ? value() : value;
  }
});

const sessionFactory = (runWithTransaction) => {
  const sessions = [];
  return {
    sessions,
    mongoose: {
      async startSession() {
        const session = {
          async withTransaction(work) {
            return runWithTransaction(work, sessions.length);
          },
          async endSession() {}
        };
        sessions.push(session);
        return session;
      }
    }
  };
};

const modelsWith = ({ receipt = null, cursor = null } = {}) => ({
  StockUpdateEventModel: {
    findOne: () => query(receipt),
    async create() {}
  },
  StockSourceCursorModel: {
    findOne: () => query(cursor),
    async create() {},
    async updateOne() {}
  },
  StockItemModel: {
    findOne: () => query({ sku: event.sku, stock: 7, location: event.location }),
    findOneAndUpdate: () => query({ sku: event.sku, stock: event.stock, location: event.location })
  }
});

const repositoryWith = (mongoose, models) => new StockMongoRepository({ mongoose, ...models });

test('unsupported transactions propagate without a non-transactional fallback', async () => {
  const unsupported = new Error('Transaction numbers are only allowed on a replica set member');
  let writes = 0;
  const { mongoose, sessions } = sessionFactory(async () => {
    throw unsupported;
  });
  const models = modelsWith();
  models.StockItemModel.findOneAndUpdate = () => {
    writes += 1;
    return query({});
  };

  await assert.rejects(repositoryWith(mongoose, models).processStockUpdateEvent(event), unsupported);
  assert.equal(sessions.length, 1);
  assert.equal(writes, 0);
});

test('a reused event key with the same payload but a different revision is a conflict', async () => {
  const { mongoose } = sessionFactory(work => work());
  const models = modelsWith({
    receipt: {
      revision: event.revision - 1,
      payloadHash: event.payloadHash,
      response: { eventStatus: 'applied' }
    }
  });

  await assert.rejects(
    repositoryWith(mongoose, models).processStockUpdateEvent(event),
    error => error.code === 'STOCK_EVENT_CONFLICT'
  );
});

test('equal revision with a different event key is a conflict', async () => {
  const { mongoose } = sessionFactory(work => work());
  const models = modelsWith({
    cursor: {
      revision: event.revision,
      eventKey: 'another-event',
      payloadHash: event.payloadHash,
      response: { eventStatus: 'applied' }
    }
  });

  await assert.rejects(
    repositoryWith(mongoose, models).processStockUpdateEvent(event),
    error => error.code === 'STOCK_EVENT_CONFLICT'
  );
});

test('unknown commit result fails closed and is not retried as a whole transaction', async () => {
  // Telegram is outside MongoDB and has no idempotency contract. If withTransaction
  // cannot resolve its own commit retry, replaying here could suppress a notification.
  const uncertain = Object.assign(new Error('commit outcome is unknown'), {
    hasErrorLabel: label => label === 'UnknownTransactionCommitResult'
  });
  let transactionRuns = 0;
  const { mongoose, sessions } = sessionFactory(async work => {
    transactionRuns += 1;
    await work();
    throw uncertain;
  });

  await assert.rejects(
    repositoryWith(mongoose, modelsWith()).processStockUpdateEvent(event),
    uncertain
  );
  assert.equal(transactionRuns, 1);
  assert.equal(sessions.length, 1);
  assert.equal(isRetryableTransactionError(uncertain), false);
  assert.equal(isRetryableTransactionError({
    code: 112,
    hasErrorLabel: () => true
  }), false);
});

test('a duplicate receipt write is bounded-retried and reclassified as a replay', async () => {
  const storedResponse = { sku: event.sku, stock: event.stock, eventStatus: 'applied' };
  let attempt = 0;
  let receiptWrites = 0;
  let stockWrites = 0;
  const { mongoose, sessions } = sessionFactory(async work => {
    attempt += 1;
    return work();
  });
  const models = modelsWith();
  models.StockUpdateEventModel.findOne = () => query(
    attempt === 1 ? null : {
      revision: event.revision,
      payloadHash: event.payloadHash,
      response: storedResponse
    }
  );
  models.StockUpdateEventModel.create = async () => {
    receiptWrites += 1;
    throw Object.assign(new Error('duplicate key'), { code: 11000 });
  };
  models.StockItemModel.findOneAndUpdate = () => {
    stockWrites += 1;
    return query(storedResponse);
  };

  const result = await repositoryWith(mongoose, models).processStockUpdateEvent(event);

  assert.deepEqual(result, { response: storedResponse, shouldNotify: false });
  assert.equal(sessions.length, 2);
  assert.equal(receiptWrites, 1);
  assert.equal(stockWrites, 1);
});

test('transient pre-commit conflicts stop after the bounded retry limit', async () => {
  const transient = Object.assign(new Error('write conflict'), {
    hasErrorLabel: label => label === 'TransientTransactionError'
  });
  let transactionRuns = 0;
  const { mongoose, sessions } = sessionFactory(async () => {
    transactionRuns += 1;
    throw transient;
  });

  await assert.rejects(
    repositoryWith(mongoose, modelsWith()).processStockUpdateEvent(event),
    transient
  );
  assert.equal(transactionRuns, 3);
  assert.equal(sessions.length, 3);
  assert.equal(isRetryableTransactionError(transient), true);
});

const searchModelDouble = (rows) => {
  const calls = [];
  const filters = [];
  const writes = [];
  const chain = {
    select(projection) { calls.push(['select', projection]); return chain; },
    sort(spec) { calls.push(['sort', spec]); return chain; },
    maxTimeMS(ms) { calls.push(['maxTimeMS', ms]); return chain; },
    async lean() { calls.push(['lean']); return rows; }
  };
  const model = {
    find(filter) { filters.push(filter); return chain; },
    findOne() { writes.push('findOne'); throw new Error('search must be read-only'); },
    findOneAndUpdate() { writes.push('findOneAndUpdate'); throw new Error('search must be read-only'); },
    updateOne() { writes.push('updateOne'); throw new Error('search must be read-only'); },
    deleteMany() { writes.push('deleteMany'); throw new Error('search must be read-only'); }
  };
  const repository = new StockMongoRepository({
    mongoose: {},
    StockItemModel: model,
    StockUpdateEventModel: {},
    StockSourceCursorModel: {}
  });
  return { repository, calls, filters, writes };
};

test('the first search read is read-only, bounded to 3s and scoped to title plus exact sku', async () => {
  const returned = [{ sku: 5, title: 'Café Molido', location: 'BODEGA' }];
  const { repository, calls, filters, writes } = searchModelDouble(returned);
  const titleRegex = /caf[eé]/i;

  const result = await repository.searchByTitleOrSku({ titleRegex, exactSku: 405 });

  assert.deepEqual(result, returned);
  assert.deepEqual(filters, [{ $or: [{ sku: 405 }, { title: { $regex: titleRegex } }] }]);
  assert.deepEqual(calls, [
    ['select', { _id: 0, sku: 1, title: 1, location: 1 }],
    ['sort', { sku: 1, location: 1 }],
    ['maxTimeMS', 3000],
    ['lean']
  ]);
  assert.deepEqual(writes, []);

  await repository.searchByTitleOrSku({ titleRegex, exactSku: null });
  assert.deepEqual(filters[1], { title: { $regex: titleRegex } });
});

test('the second search read fetches every row of the requested skus, read-only and bounded to 3s', async () => {
  const returned = [
    { sku: 5, title: 'Café Molido', stock: 1, location: 'BODEGA', stockItemId: 'item-1' },
    { sku: 5, title: 'Café Molido', stock: 0, location: 'TIENDA' }
  ];
  const { repository, calls, filters, writes } = searchModelDouble(returned);

  const result = await repository.findRowsBySkus([5, 6]);

  assert.deepEqual(result, returned);
  assert.deepEqual(filters, [{ sku: { $in: [5, 6] } }]);
  assert.deepEqual(calls, [
    ['select', { _id: 0, sku: 1, title: 1, stock: 1, location: 1, stockItemId: 1 }],
    ['sort', { sku: 1, location: 1 }],
    ['maxTimeMS', 3000],
    ['lean']
  ]);
  assert.deepEqual(writes, []);
});

test('findOneAndUpdate calls pin the Mongoose 9 options for pipeline updates and returnDocument', async () => {
  const now = new Date('2026-12-10T00:00:00.000Z');
  const captured = [];
  const { mongoose, sessions } = sessionFactory(work => work());
  const models = modelsWith();
  models.StockItemModel.findOneAndUpdate = (filter, update, options) => {
    captured.push({ filter, update, options });
    return query({ sku: event.sku, stock: event.stock, location: event.location });
  };
  const repository = repositoryWith(mongoose, models);

  await repository.upsertStock({ sku: 7, stock: 2, location: 'BODEGA' });
  await repository.addStockByItemId({ stockItemId: 'item-1', qty: 3, now });
  await repository.subStockByItemId({ stockItemId: 'item-1', qty: 3, now });
  await repository.processStockUpdateEvent(event);

  assert.equal(captured.length, 4);
  assert.deepEqual(captured[0].options, { upsert: true, returnDocument: 'after' });
  assert.deepEqual(captured[1].options, { returnDocument: 'before' });
  // Mongoose 9 throws on update pipelines unless the call opts in explicitly.
  assert.deepEqual(captured[2].options, { returnDocument: 'before', updatePipeline: true });
  assert.ok(Array.isArray(captured[2].update), 'the subtraction keeps the aggregation pipeline form');
  assert.deepEqual(captured[2].update, [
    { $set: { stock: { $max: [0, { $subtract: ['$stock', 3] }] }, lastUpdate: now } }
  ]);
  assert.equal(captured[3].options.upsert, true);
  assert.equal(captured[3].options.returnDocument, 'after');
  assert.equal(typeof captured[3].options.session, 'object');
  assert.equal(sessions.length, 1);
});
