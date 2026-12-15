'use strict';

function sendError(res, status, code, message, field) {
  return res.status(status).json({
    error: field ? { code, field, message } : { code, message },
  });
}

function notFoundHandler(req, res) {
  return sendError(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found.`);
}

function errorHandler(err, _req, res, _next) {
  if (res.headersSent) return;

  if (
    err &&
    (err.type === 'entity.parse.failed' ||
      (err instanceof SyntaxError && err.status === 400))
  ) {
    return sendError(res, 400, 'INVALID_JSON', 'Field "body" must be valid JSON.', 'body');
  }

  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return sendError(
      res,
      413,
      'PAYLOAD_TOO_LARGE',
      'Field "body" exceeds the maximum allowed payload size.',
      'body'
    );
  }

  if (
    err &&
    (err.type === 'encoding.unsupported' ||
      err.type === 'charset.unsupported' ||
      err.status === 415)
  ) {
    return sendError(
      res,
      415,
      'UNSUPPORTED_MEDIA_TYPE',
      'Field "body" uses an unsupported content encoding or charset.',
      'body'
    );
  }

  if (err instanceof URIError) {
    return sendError(
      res,
      400,
      'VALIDATION_ERROR',
      'Field "path" contains invalid URL encoding.',
      'path'
    );
  }

  const status = err && (err.status || err.statusCode);
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return sendError(
      res,
      status,
      'BAD_REQUEST',
      'Request could not be processed due to malformed input.',
      'body'
    );
  }

  return sendError(res, 500, 'INTERNAL_ERROR', 'An unexpected internal error occurred.');
}

module.exports = { notFoundHandler, errorHandler };
