const express = require('express');
const multer = require('multer');
const { randomUUID } = require('node:crypto');
const { PipelineError } = require('./errors');
function createApp({ pipeline, maxImageBytes }) {
  const app = express();
  app.disable('x-powered-by');
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: maxImageBytes, files: 2, fields: 1, parts: 3, fieldSize: 100 } });
  app.get('/health', (_req, res) => res.json({ status: 'ok' }));
  app.post('/api/extractions', (req, res, next) => {
    req.attemptId = req.get('Idempotency-Key') || randomUUID();
    res.set('Idempotency-Key', req.attemptId);
    next();
  }, upload.fields([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }]), async (req, res) => {
    if (Object.keys(req.body || {}).some(k => k !== 'scanId')) throw new PipelineError('unknown_form_field', 400);
    const result = await pipeline({ files: req.files, attemptId: req.attemptId, scanId: req.body?.scanId });
    res.status(result.persistenceStatus === 'stored' ? 201 : 200).json(result);
  });
  app.use((error, req, res, _next) => {
    let status = error.status || 503;
    let code = error instanceof PipelineError ? error.code : 'pipeline_unavailable';
    if (error instanceof multer.MulterError) { status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400; code = error.code.toLowerCase(); }
    // Do not leak SQL, credentials, provider output or raw image data.
    res.status(status).json({ error: code, ...(req.attemptId ? { attemptId: req.attemptId } : {}) });
  });
  return app;
}
module.exports = { createApp };
