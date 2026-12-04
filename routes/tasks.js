const express = require('express');
const router = express.Router();
const taskController = require('../controllers/taskController');
const { authMiddleware } = require('../middleware/authMiddleware');

router.use(authMiddleware);

router.get('/', taskController.listTasks);
router.get('/assignable-staff', taskController.listAssignableStaff);
router.post('/', taskController.createTask);
router.delete('/history', taskController.clearHistory);
router.patch('/:id/toggle', taskController.toggleTask);
router.delete('/:id', taskController.deleteTask);

module.exports = router;
