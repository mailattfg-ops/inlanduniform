const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const docVerifyController = require('../controllers/docVerifyController');

router.get('/sign', authMiddleware, docVerifyController.getSignUrl);
router.get('/:type/:id', docVerifyController.verifyAndFetchDocument);

module.exports = router;
