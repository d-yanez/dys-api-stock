import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { StockItemModel } from '../src/infrastructure/models/StockItem.js';
import { StockUpdateEventModel } from '../src/infrastructure/models/StockUpdateEvent.js';
import { StockSourceCursorModel } from '../src/infrastructure/models/StockSourceCursor.js';

const requireFromHere = createRequire(import.meta.url);
// mongodb is a dependency of mongoose, so resolve it from mongoose's own tree.
const requireFromMongoose = createRequire(requireFromHere.resolve('mongoose'));
const driver = requireFromMongoose('mongodb/package.json');

const versionAtLeast = (version, minimum) => {
  const current = version.split('.').map(Number);
  const floor = minimum.split('.').map(Number);

  for (let index = 0; index < floor.length; index++) {
    if ((current[index] ?? 0) !== (floor[index] ?? 0)) {
      return (current[index] ?? 0) > (floor[index] ?? 0);
    }
  }
  return true;
};

// Pins the dependency baseline this service was migrated to. The two mongodb
// advisories that failed `pnpm audit --audit-level high` are fixed in 7.8.0
// (critical GHSA-qmhq-mh7j-xr7c) and 6.22.0 (high GHSA-77w5-j825-v4qm), so the
// driver must stay on the 7.x line at or above 7.8.0.
test('mongoose 9 and its mongodb driver stay on the patched majors', () => {
  assert.match(mongoose.version, /^9\.\d+\.\d+$/);
  assert.doesNotMatch(driver.version, /-/, 'the driver must be a released version');
  assert.equal(driver.version.split('.')[0], '7');
  assert.ok(
    versionAtLeast(driver.version, '7.8.0'),
    `mongodb ${driver.version} must be >= 7.8.0`
  );
});

test('the declared Node engine covers the mongoose 9 / driver requirement', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const declared = pkg.engines?.node;

  assert.equal(declared, '>=20.19.0');
  assert.ok(versionAtLeast(driver.engines.node.replace(/[^\d.]/g, ''), '20.19.0'));
});

// The repository's retry classification reads `code` and `hasErrorLabel()`, and
// the database bootstrap only logs the error; pin those shapes against the
// installed driver so a new major fails here instead of in production.
test('the driver error surface used by the repository still exists', () => {
  const { MongoServerError, MongoNetworkError, MongoServerSelectionError } = mongoose.mongo;

  for (const errorClass of [MongoServerError, MongoNetworkError, MongoServerSelectionError]) {
    assert.equal(typeof errorClass, 'function');
  }

  const duplicateKey = new MongoServerError({ message: 'E11000 duplicate key', code: 11000 });
  assert.equal(duplicateKey.code, 11000);
  assert.equal(typeof duplicateKey.hasErrorLabel, 'function');
  assert.equal(duplicateKey.hasErrorLabel('TransientTransactionError'), false);
  duplicateKey.addErrorLabel('TransientTransactionError');
  assert.equal(duplicateKey.hasErrorLabel('TransientTransactionError'), true);
});

test('the model, query and session surface used by the repositories exists', () => {
  for (const Model of [StockItemModel, StockUpdateEventModel, StockSourceCursorModel]) {
    for (const method of ['find', 'findOne', 'findOneAndUpdate', 'updateOne', 'create', 'deleteMany', 'init']) {
      assert.equal(typeof Model[method], 'function', `${Model.modelName}.${method}`);
    }
    assert.ok(Array.isArray(Model.schema.indexes()));
  }

  const query = StockItemModel.find({ sku: 1 });
  for (const method of ['select', 'sort', 'maxTimeMS', 'lean', 'session']) {
    assert.equal(typeof query[method], 'function', `Query.${method}`);
  }

  assert.equal(typeof mongoose.startSession, 'function');
  assert.equal(typeof mongoose.connect, 'function');
  assert.equal(typeof mongoose.Schema.Types.Mixed, 'function');
});
