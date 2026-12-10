import { pathToFileURL } from 'node:url';
import express from 'express';
import logger from './infrastructure/config/logger.js';
import { connectDB } from './infrastructure/config/database.js';
import { MONGODB_URI, PORT } from './infrastructure/config/index.js';

import apiKeyAuth from './infrastructure/middleware/apiKeyAuth.js';
import { createStockRoutes } from './infrastructure/routes/stockRoutes.js';

/**
 * Builds the Express app without connecting to MongoDB or listening, so tests
 * can mount the real routes and middleware with an injected repository.
 */
export const createApp = ({ repository, notify } = {}) => {
  const app = express();

  // Middlewares
  app.use(express.json());
  app.use((req, res, next) => {
    logger.info(`${req.method} ${req.url}`, { location: 'middleware.request' });
    next();
  });

  // Validación de API Key para todas las rutas /api
  app.use('/api', apiKeyAuth, createStockRoutes({ repository, notify }));

  return app;
};

const isMainModule = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) {
  // Conexión a MongoDB
  connectDB(MONGODB_URI);

  // Inicio del servidor
  createApp().listen(Number(PORT), () => {
    logger.info(`Servidor arrancado en puerto ${PORT}`, { location: 'app.listen' });
  });
}
