const express = require('express');
const router = express.Router();
const hsnController = require('../controllers/hsnController');
const { authMiddleware } = require('../middleware/authMiddleware');

// Authenticated read access (available for quotations, product creation, POs, and accounts)
router.get('/', authMiddleware, hsnController.listHsn);

// Management routes
router.post('/', authMiddleware, hsnController.createHsn);
router.put('/:id', authMiddleware, hsnController.updateHsn);
router.delete('/:id', authMiddleware, hsnController.deleteHsn);

module.exports = router;
