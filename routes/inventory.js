const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');
const { storeImages } = require('../utils/imageStorage'); // embedded pictures -> Supabase Storage links
const { authMiddleware, checkPermission } = require('../middleware/authMiddleware');

// All inventory routes require auth
router.use(authMiddleware);

// Admin-only permission check helper for mutations
const requireAdmin = checkPermission(['manage_system']);

// Fabrics
router.get('/fabrics', inventoryController.fabrics.list);
router.post('/fabrics', requireAdmin, storeImages('fabrics'), inventoryController.fabrics.create);
router.put('/fabrics/:id', requireAdmin, storeImages('fabrics'), inventoryController.fabrics.update);
router.delete('/fabrics/:id', requireAdmin, storeImages('fabrics'), inventoryController.fabrics.delete);

// Buttons
router.get('/buttons', inventoryController.buttons.list);
router.post('/buttons', requireAdmin, storeImages('buttons'), inventoryController.buttons.create);
router.put('/buttons/:id', requireAdmin, storeImages('buttons'), inventoryController.buttons.update);
router.delete('/buttons/:id', requireAdmin, storeImages('buttons'), inventoryController.buttons.delete);

// Threads
router.get('/threads', inventoryController.threads.list);
router.post('/threads', requireAdmin, storeImages('threads'), inventoryController.threads.create);
router.put('/threads/:id', requireAdmin, storeImages('threads'), inventoryController.threads.update);
router.delete('/threads/:id', requireAdmin, storeImages('threads'), inventoryController.threads.delete);

// Trim Categories (Dynamic Trims Master)
router.get('/trim-categories', inventoryController.trimCategories.list);
router.post('/trim-categories', requireAdmin, inventoryController.trimCategories.create);
router.put('/trim-categories/:id', requireAdmin, inventoryController.trimCategories.update);
router.delete('/trim-categories/:id', requireAdmin, inventoryController.trimCategories.delete);

// Accessory Categories (Dynamic Accessories Master - editable & customizable like trims)
router.get('/accessory-categories', inventoryController.accessoryCategories.list);
router.post('/accessory-categories', inventoryController.accessoryCategories.create);
router.put('/accessory-categories/:id', inventoryController.accessoryCategories.update);
router.delete('/accessory-categories/:id', inventoryController.accessoryCategories.delete);

// Unified Trims Catalog & Items
router.get('/trims', inventoryController.trims.list);
router.post('/trims', requireAdmin, storeImages('trims'), inventoryController.trims.create);
router.put('/trims/:id', requireAdmin, storeImages('trims'), inventoryController.trims.update);
router.delete('/trims/:id', requireAdmin, storeImages('trims'), inventoryController.trims.delete);



// PRD M7.6 & M12.5 Barcode / Item Lookup for Invoicing & Counter Sales
router.get('/lookup', inventoryController.lookupItem);

// Stock & Thresholds
router.get('/stock', inventoryController.stocks.list);
router.post('/stock/adjust', requireAdmin, inventoryController.stocks.adjust);

// Purchase Orders
router.get('/purchase-orders', inventoryController.purchaseOrders.list);
router.get('/purchase-orders/:id', inventoryController.purchaseOrders.getDetails);
router.post('/purchase-orders', requireAdmin, inventoryController.purchaseOrders.create);
router.put('/purchase-orders/:id/status', requireAdmin, inventoryController.purchaseOrders.updateStatus);

module.exports = router;
