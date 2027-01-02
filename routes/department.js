const express = require("express");
const router = express.Router();
const departmentController = require("../controllers/departmentController");
const {
  authMiddleware,
  checkPermission,
} = require("../middleware/authMiddleware");

router.use(authMiddleware);

// Department management (formerly classes)
router.get("/", departmentController.getDepartments);
router.post(
  "/",
  checkPermission([
    "manage_classes",
    "school",
    "manage_schools",
    "manage_departments",
  ]),
  departmentController.createDepartment,
);
router.put(
  "/reorder",
  checkPermission([
    "manage_classes",
    "school",
    "manage_schools",
    "manage_departments",
    "manage_system",
  ]),
  departmentController.reorderDepartments,
);
router.put(
  "/assign-group",
  checkPermission([
    "manage_classes",
    "school",
    "manage_schools",
    "manage_departments",
    "manage_system",
  ]),
  departmentController.assignDepartmentGroup,
);
router.put(
  "/:id",
  checkPermission([
    "manage_classes",
    "school",
    "manage_schools",
    "manage_departments",
  ]),
  departmentController.updateDepartment,
);
router.delete(
  "/:id",
  checkPermission([
    "manage_classes",
    "school",
    "manage_schools",
    "manage_departments",
  ]),
  departmentController.deleteDepartment,
);

module.exports = router;
