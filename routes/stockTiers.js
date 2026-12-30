const express = require('express');
const router = express.Router();
const stockTierController = require('../controllers/stockTierController');
const { authMiddleware } = require('../middleware/authMiddleware');

router.get('/summary', authMiddleware, stockTierController.getStockSummary);
router.put('/markup-percent', authMiddleware, stockTierController.updateBranchMarkupPercent);
router.post('/adjust-open', authMiddleware, stockTierController.adjustOpenStock);
router.post('/reserve-deal', authMiddleware, stockTierController.reserveForDeal);
router.post('/release-allocation/:id', authMiddleware, stockTierController.releaseAllocation);
router.post('/commit-order-proforma', authMiddleware, stockTierController.commitForOrderProforma);

module.exports = router;
