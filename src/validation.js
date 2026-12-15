'use strict';

const config = require('./config');

const INT_RE = /^(0|[1-9][0-9]*)$/;
const PG_INT4_MAX = 2147483647;

function fail(field, message) {
  return { ok: false, error: { code: 'VALIDATION_ERROR', field, message } };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseIntInRange(raw, { field, min, max, fromString, message }) {
  let num;
  if (fromString) {
    if (typeof raw !== 'string' || !INT_RE.test(raw)) return fail(field, message);
    num = Number(raw);
  } else {
    if (typeof raw !== 'number') return fail(field, message);
    num = raw;
  }

  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return fail(field, message);
  }
  return { ok: true, value: num };
}

function validatePositiveIntParam(rawValue, field) {
  return parseIntInRange(rawValue, {
    field,
    min: 1,
    max: PG_INT4_MAX,
    fromString: true,
    message: `Field "${field}" must be a positive 32-bit integer.`,
  });
}

function validateCreateLoanBody(body) {
  if (!isPlainObject(body)) {
    return fail('body', 'Field "body" must be a JSON object.');
  }

  for (const field of ['memberId', 'copyId']) {
    if (!Object.hasOwn(body, field) || body[field] == null) {
      return fail(field, `Field "${field}" is required.`);
    }
  }

  const member = parseIntInRange(body.memberId, {
    field: 'memberId',
    min: 1,
    max: PG_INT4_MAX,
    fromString: false,
    message: 'Field "memberId" must be a positive 32-bit integer.',
  });
  if (!member.ok) return member;

  const copy = parseIntInRange(body.copyId, {
    field: 'copyId',
    min: 1,
    max: PG_INT4_MAX,
    fromString: false,
    message: 'Field "copyId" must be a positive 32-bit integer.',
  });
  if (!copy.ok) return copy;

  let dueDays = config.defaultDueDays;
  if (Object.hasOwn(body, 'dueDays') && body.dueDays !== undefined) {
    const due = parseIntInRange(body.dueDays, {
      field: 'dueDays',
      min: 1,
      max: config.maxDueDays,
      fromString: false,
      message: `Field "dueDays" must be an integer between 1 and ${config.maxDueDays}.`,
    });
    if (!due.ok) return due;
    dueDays = due.value;
  }

  return { ok: true, value: { memberId: member.value, copyId: copy.value, dueDays } };
}

function validatePaginationQuery(query) {
  if (!isPlainObject(query)) {
    return fail('query', 'Field "query" must be valid query parameters.');
  }

  let limit = config.defaultListLimit;
  if (Object.hasOwn(query, 'limit')) {
    const parsed = parseIntInRange(query.limit, {
      field: 'limit',
      min: 1,
      max: config.maxListLimit,
      fromString: true,
      message: `Field "limit" must be an integer between 1 and ${config.maxListLimit}.`,
    });
    if (!parsed.ok) return parsed;
    limit = parsed.value;
  }

  let offset = 0;
  if (Object.hasOwn(query, 'offset')) {
    const parsed = parseIntInRange(query.offset, {
      field: 'offset',
      min: 0,
      max: PG_INT4_MAX,
      fromString: true,
      message: 'Field "offset" must be a non-negative integer.',
    });
    if (!parsed.ok) return parsed;
    offset = parsed.value;
  }

  return { ok: true, value: { limit, offset } };
}

module.exports = {
  validatePositiveIntParam,
  validateCreateLoanBody,
  validatePaginationQuery,
};
