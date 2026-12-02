const express = require('express');
const router = express.Router();
const productController = require('../controllers/productController');
const { authMiddleware, checkPermission } = require('../middleware/authMiddleware');
const { storeImages } = require('../utils/imageStorage');
const pictures = storeImages('products'); // embedded pictures -> Supabase Storage links

router.use(authMiddleware);

router.get('/', productController.listProducts);
router.get('/next-design-number', productController.getNextDesignNumber);
router.post('/', checkPermission('manage_system'), pictures, productController.createProduct);
router.put('/:id', checkPermission('manage_system'), pictures, productController.updateProduct);
router.delete('/:id', checkPermission('manage_system'), pictures, productController.deleteProduct);

router.get('/:id/variants', productController.getProductVariants);
router.post('/:id/variants', checkPermission('manage_system'), pictures, productController.createProductVariant);

module.exports = router;
