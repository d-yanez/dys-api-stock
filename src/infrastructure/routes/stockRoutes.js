// src/infrastructure/routes/stockRoutes.js

import { Router } from 'express';
import { createStockHandlers } from '../controllers/StockController.js';

/**
 * Builds the /api stock router. A repository (and notifier) can be injected for
 * tests; production passes nothing and gets the Mongo repository.
 */
export const createStockRoutes = ({ repository, notify } = {}) => {
  const handlers = createStockHandlers({ repository, notify });
  const router = Router();

  // Búsqueda por nombre de producto (debe declararse antes de /stock/:sku)
  router.get('/stock/search', handlers.search);

  // Consulta de un único SKU
  router.get('/stock/:sku', handlers.getBySku);

  // Consulta batch de SKUs
  router.get('/batch/sku', handlers.getBatch);

  // Creación / actualización de stock
  router.post('/stock', handlers.update);

  // Movimientos de inventario por stockItemId
  router.post('/stock/trx/add', handlers.trxAdd);
  router.post('/stock/trx/sub', handlers.trxSub);

  return router;
};
