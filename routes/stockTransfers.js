const express = require('express');
const router = express.Router();
const stockTransferController = require('../controllers/stockTransferController');
const { authMiddleware } = require('../middleware/authMiddleware');

router.get('/', authMiddleware, stockTransferController.listTransfers);
router.post('/', authMiddleware, stockTransferController.createAndDispatchTransfer);
router.post('/:id/receive', authMiddleware, stockTransferController.receiveTransfer);

module.exports = router;
