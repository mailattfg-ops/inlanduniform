const express = require('express');
const router = express.Router();
const setFabricDraftController = require('../controllers/setFabricDraftController');
const { authMiddleware } = require('../middleware/authMiddleware');

router.use(authMiddleware);

router.get('/', setFabricDraftController.listDrafts);
router.post('/', setFabricDraftController.createDraft);
router.put('/:id', setFabricDraftController.updateDraft);
router.delete('/:id', setFabricDraftController.deleteDraft);
router.post('/convert-to-quotation', setFabricDraftController.convertToQuotation);

module.exports = router;
