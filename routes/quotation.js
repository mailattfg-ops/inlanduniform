const express = require('express');
const router = express.Router();
const quotationController = require('../controllers/quotationController');
const quoteWorkflow = require('../controllers/quoteWorkflowController');
const { authMiddleware, checkPermission } = require('../middleware/authMiddleware');

// Public route to view/download proposal PDF
router.get('/:id/share', quotationController.getSharePDF);

// Email the proposal link to the customer (Brevo)
router.post('/:id/send-email', authMiddleware, checkPermission(['dispatch_proposals', 'manage_quotations', 'branch_sales']), quotationController.sendProposalEmail);
router.post('/:id/share-link', authMiddleware, checkPermission(['dispatch_proposals', 'manage_quotations', 'branch_sales']), quotationController.getShareLink);

// List quotations (anyone logged in can view)
router.get('/', authMiddleware, quotationController.listQuotations);

// Get group design combinations
router.get('/group-designs', authMiddleware, quotationController.listGroupDesignCombinations);

// Update group design combination
router.put('/group-designs/:id', authMiddleware, checkPermission(['manage_products']), quotationController.updateGroupDesignCombination);

// Get individual design numbers catalog
router.get('/design-numbers', authMiddleware, quotationController.listDesignNumbers);

// Update individual design number details
router.put('/design-numbers/:id', authMiddleware, checkPermission(['manage_products']), quotationController.updateDesignNumber);

// Preview or resolve design number based on product + fabrics + trims combination
router.post('/resolve-design-number', authMiddleware, quotationController.resolveDesignNumber);

// Previous Sales Orders & selective member measurement fetch for repeat orders
router.get('/previous-sales-orders', authMiddleware, quotationController.getPreviousSalesOrders);
router.get('/previous-sales-orders/:orderId/members', authMiddleware, quotationController.getPreviousSalesOrderMembers);


// Get single quotation details
router.get('/:id', authMiddleware, quotationController.getQuotationDetails);

// Create quotation (Branch Staff with branch_sales, Branch Manager with manage_quotations, Admin)
router.post('/', authMiddleware, checkPermission(['manage_quotations', 'branch_sales']), quotationController.createQuotation);

// Update quotation (if not locked, allowed for staff and managers)
router.put('/:id', authMiddleware, checkPermission(['manage_quotations', 'branch_sales']), quotationController.updateQuotation);

// Submit quotation to Branch Manager for approval (Marketing & Sales staff)
router.put('/:id/submit-to-bm', authMiddleware, checkPermission(['submit_quotations_bm', 'manage_quotations', 'branch_sales']), quotationController.submitToBranchManager);

// Branch Manager approves quotation
router.put('/:id/bm-approve', authMiddleware, checkPermission(['submit_quotations_ops', 'corporate_approver']), quotationController.bmApproveAndSubmitToOps);

// Branch Manager rejects quotation back to Draft for revisions
router.put('/:id/bm-reject', authMiddleware, checkPermission(['submit_quotations_ops', 'corporate_approver']), quotationController.bmRejectQuotation);

// After BM approval: salesperson sends to Ops; Ops approves or returns; then the salesperson sends to the customer
router.put('/:id/submit-to-ops', authMiddleware, checkPermission(['manage_quotations', 'branch_sales', 'submit_quotations_bm']), quoteWorkflow.submitToOps);
router.put('/:id/ops-approve', authMiddleware, quoteWorkflow.opsApprove);
router.put('/:id/ops-return', authMiddleware, quoteWorkflow.opsReturn);
router.put('/:id/mark-sent', authMiddleware, checkPermission(['manage_quotations', 'branch_sales', 'dispatch_proposals']), quoteWorkflow.markSent);

// Log follow-up activity on quotation
router.post('/:id/follow-up', authMiddleware, quotationController.logQuotationFollowUp);

// Sales Order Deal Lifecycle endpoints
router.put('/:id/deal-item-remarks', authMiddleware, quotationController.saveDealItemRemarks);
router.put('/:id/submit-so-draft', authMiddleware, quotationController.submitSoToBm);
router.put('/:id/bm-approve-so', authMiddleware, quotationController.bmApproveSo);
router.put('/:id/submit-so-corporate', authMiddleware, quotationController.submitSoToCorporate);
router.put('/:id/corporate-approve-so', authMiddleware, quotationController.corporateApproveSo);

// Delete quotation (Restricted strictly to managers/admins)
router.delete('/:id', authMiddleware, checkPermission(['manage_quotations']), quotationController.deleteQuotation);

// Calculate metrics for organization members & sizing live
router.get('/calculate/:orgId', authMiddleware, checkPermission(['manage_quotations', 'branch_sales', 'view_quotations']), quotationController.calculateOrgMeasurements);

module.exports = router;
