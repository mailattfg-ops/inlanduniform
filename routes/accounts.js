const express = require('express');
const router = express.Router();
const accountsController = require('../controllers/accountsController');
const { authMiddleware, checkPermission } = require('../middleware/authMiddleware');

router.use(authMiddleware);

const allowAccountsRead = checkPermission([
  'manage_system',
  'manage_invoices',
  'view_invoices',
  'manage_payments',
  'manage_expenses',
]);

const allowAccountsWrite = checkPermission([
  'manage_system',
  'manage_invoices',
  'manage_payments',
  'manage_expenses',
]);

// Chart of Accounts (Account Heads)
router.get('/heads', allowAccountsRead, accountsController.listHeads);
router.post('/heads', allowAccountsWrite, accountsController.createHead);
router.put('/heads/:id', allowAccountsWrite, accountsController.updateHead);
router.delete('/heads/:id', allowAccountsWrite, accountsController.deleteHead);
router.get('/heads/:id/ledger', allowAccountsRead, accountsController.getHeadLedger);
router.get('/ledger', allowAccountsRead, accountsController.getAggregateLedger);

// Journal Entries
router.get('/journals', allowAccountsRead, accountsController.listJournals);
router.post('/journals', allowAccountsWrite, accountsController.createManualJournal);

// Financial Reports
router.get('/reports/pnl', allowAccountsRead, accountsController.getProfitAndLoss);
router.get('/reports/balance-sheet', allowAccountsRead, accountsController.getBalanceSheet);
router.get('/reports/trial-balance', allowAccountsRead, accountsController.getTrialBalance);

module.exports = router;
