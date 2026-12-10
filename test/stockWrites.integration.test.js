import test from 'node:test';
import assert from 'node:assert/strict';

// Runtime proof of the Mongoose 9 / mongodb 7 write paths and the title search against a real
// MongoDB. Opt-in, and only ever on the isolated validation database; it removes its own rows.
const uri = process.env.MONGODB_URI;
const allowedDatabase = process.env.MONGODB_DB_NAME === 'inventoryErpDB_p1_validation';
const skipReason = !uri
  ? 'MONGODB_URI is not set; integration is opt-in'
  : (!allowedDatabase ? 'MONGODB_DB_NAME must exactly equal inventoryErpDB_p1_validation' : false);

test('stock writes and title search behave the same on mongoose 9', { skip: skipReason }, async () => {
  const { default: mongoose } = await import('mongoose');
  const { default: StockMongoRepository } = await import('../src/infrastructure/repositories/StockMongoRepository.js');
  const { StockItemModel } = await import('../src/infrastructure/models/StockItem.js');
  const { searchStock } = await import('../src/useCases/stockUseCases.js');
  const runId = `${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const sku = Number(`9${Date.now()}`.slice(-9));
  const location = `W9-${runId}`.toUpperCase();
  const stockItemId = `w9-${runId}`;
  const title = `Muñeca Prueba Integración ${runId}`;

  await mongoose.connect(uri, { dbName: 'inventoryErpDB_p1_validation' });
  try {
    await StockItemModel.init();
    const repository = new StockMongoRepository();

    // upsertStock creates the row and returns the document after the write.
    const created = await repository.upsertStock({ sku, stock: 5, location, stockItemId });
    assert.equal(created.stock, 5);
    await StockItemModel.updateOne({ sku, location }, { $set: { title } });

    // addStockByItemId returns the document before the increment.
    const beforeAdd = await repository.addStockByItemId({ stockItemId, qty: 3, now: new Date() });
    assert.equal(beforeAdd.stock, 5);
    assert.equal((await StockItemModel.findOne({ stockItemId }).lean()).stock, 8);

    // subStockByItemId runs the update pipeline, returns the previous document and floors at 0.
    const beforeSub = await repository.subStockByItemId({ stockItemId, qty: 2, now: new Date() });
    assert.equal(beforeSub.stock, 8);
    assert.equal((await StockItemModel.findOne({ stockItemId }).lean()).stock, 6);
    await repository.subStockByItemId({ stockItemId, qty: 50, now: new Date() });
    assert.equal((await StockItemModel.findOne({ stockItemId }).lean()).stock, 0);

    // Unknown item ids change nothing and return null.
    assert.equal(await repository.addStockByItemId({ stockItemId: `${stockItemId}-missing`, qty: 1, now: new Date() }), null);

    // Title search: accent and case insensitive, zero stock kept, exact numeric SKU matched.
    const search = searchStock(repository);
    const byTitle = await search({ q: `MUNECA PRUEBA INTEGRACION ${runId}` });
    assert.equal(byTitle.items.length, 1);
    assert.equal(byTitle.items[0].sku, String(sku));
    assert.equal(byTitle.items[0].total, 0);
    const bySku = await search({ q: String(sku) });
    assert.equal(bySku.items[0].sku, String(sku));
  } finally {
    await StockItemModel.deleteMany({ sku, location });
    await mongoose.disconnect();
  }
});
