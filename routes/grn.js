const express = require('express');
const router = express.Router();
const grnController = require('../controllers/grnController');
const { authMiddleware, checkPermission } = require('../middleware/authMiddleware');

router.use(authMiddleware);

const allowPurchase = checkPermission([
  'manage_system',
  'manage_inventory',
  'manage_purchase_orders',
  'manage_purchase_bills',
]);

const allowAccounts = checkPermission([
  'manage_system',
  'manage_invoices',
  'manage_payments',
  'manage_expenses',
  'approve_grn',
]);

// Branch lump/packet/roll stock batches
router.get('/branch-batches', grnController.listBranchBatches);
router.get('/next-number', grnController.getNextNumber);

// GRN CRUD & workflow
router.get('/', grnController.list);
router.get('/:id', grnController.getDetails);
router.post('/', allowPurchase, grnController.create);
router.put('/:id', grnController.update);
router.post('/:id/submit', allowPurchase, grnController.submit);
router.post('/:id/purchase-tally', allowPurchase, grnController.purchaseTally);
router.post('/:id/purchase-approve', allowPurchase, grnController.purchaseTally);
router.post('/:id/reject', allowAccounts, grnController.reject);
router.post('/:id/approve', allowAccounts, grnController.approve);

module.exports = router;
