'use strict';

const express = require('express');
const {
  validatePositiveIntParam,
  validateCreateLoanBody,
  validatePaginationQuery,
} = require('../validation');

function sendError(res, status, code, message, field) {
  return res.status(status).json({
    error: field ? { code, field, message } : { code, message },
  });
}

function createLibraryRouter(store) {
  const router = express.Router();

  router.get('/members', async (req, res) => {
    const validation = validatePaginationQuery(req.query);
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const { limit, offset } = validation.value;
    const { members, total } = await store.listMembers({ limit, offset });
    return res.status(200).json({ members, total, limit, offset });
  });

  router.get('/members/:memberId/loans', async (req, res) => {
    const validation = validatePositiveIntParam(req.params.memberId, 'memberId');
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const result = await store.getMemberActiveLoans(validation.value);
    if (!result) {
      return sendError(res, 404, 'NOT_FOUND', `Member ${validation.value} was not found.`);
    }
    return res.status(200).json(result);
  });

  router.get('/books', async (req, res) => {
    const validation = validatePaginationQuery(req.query);
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const { limit, offset } = validation.value;
    const { books, total } = await store.listBooks({ limit, offset });
    return res.status(200).json({ books, total, limit, offset });
  });

  router.post('/loans', async (req, res) => {
    const validation = validateCreateLoanBody(req.body ?? {});
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const { memberId, copyId } = validation.value;
    const outcome = await store.createLoan(validation.value);

    if (outcome.status === 'MEMBER_NOT_FOUND') {
      return sendError(res, 404, 'NOT_FOUND', `Member ${memberId} was not found.`, 'memberId');
    }
    if (outcome.status === 'COPY_NOT_FOUND') {
      return sendError(res, 404, 'NOT_FOUND', `Copy ${copyId} was not found.`, 'copyId');
    }
    if (outcome.status === 'COPY_ALREADY_ON_LOAN') {
      return sendError(
        res,
        409,
        'COPY_ALREADY_ON_LOAN',
        `Copy ${copyId} is already on loan.`,
        'copyId'
      );
    }

    res.set('Location', `/loans/${outcome.loan.loanId}`);
    return res.status(201).json(outcome.loan);
  });

  router.post('/loans/:loanId/return', async (req, res) => {
    const validation = validatePositiveIntParam(req.params.loanId, 'loanId');
    if (!validation.ok) return res.status(400).json({ error: validation.error });

    const outcome = await store.returnLoan(validation.value);

    if (outcome.status === 'LOAN_NOT_FOUND') {
      return sendError(res, 404, 'NOT_FOUND', `Loan ${validation.value} was not found.`);
    }
    if (outcome.status === 'ALREADY_RETURNED') {
      return sendError(
        res,
        409,
        'ALREADY_RETURNED',
        `Loan ${validation.value} has already been returned.`
      );
    }

    return res.status(200).json(outcome.loan);
  });

  return router;
}

module.exports = { createLibraryRouter };
