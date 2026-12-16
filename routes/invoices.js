const express = require("express");
const router = express.Router();
const invoiceController = require("../controllers/invoiceController");
const { authMiddleware } = require("../middleware/authMiddleware");

router.get("/", authMiddleware, invoiceController.listInvoices);
router.get("/:id", authMiddleware, invoiceController.getInvoiceById);
router.post(
  "/from-order",
  authMiddleware,
  invoiceController.createInvoiceFromOrder,
);
router.post(
  "/from-quotation",
  authMiddleware,
  invoiceController.createInvoiceFromOrder,
);
router.post("/", authMiddleware, invoiceController.createInvoice);
router.post(
  "/:id/convert-to-tax",
  authMiddleware,
  invoiceController.convertProformaToTaxInvoice,
);
router.put("/:id", authMiddleware, invoiceController.updateInvoice);
router.delete("/:id", authMiddleware, invoiceController.deleteInvoice);

module.exports = router;
