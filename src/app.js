'use strict';

const express = require('express');
const { createLibraryRouter } = require('./routes/library');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');

function createApp(store) {
  const app = express();

  app.disable('x-powered-by');
  app.set('query parser', 'simple');

  app.use(express.json({ limit: '64kb', strict: false }));

  app.get('/health', (_req, res) => {
    return res.status(200).json({ status: 'ok' });
  });

  app.use('/', createLibraryRouter(store));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

module.exports = { createApp };
