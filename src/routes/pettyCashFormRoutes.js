const express = require("express");
const router = express.Router();
const pettyCashFormController = require("../controllers/pettyCashFormController");
const { verifyToken } = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");

// upload.any() karena field name dinamis (file_0_0, file_1_0, dst)
router.post(
  "/save",
  verifyToken,
  upload.any(),
  pettyCashFormController.saveData,
);

// Route statis di atas :nomor
router.get("/saldo", verifyToken, pettyCashFormController.getSaldoStore);
router.get(
  "/lookup/invoice",
  verifyToken,
  pettyCashFormController.lookupInvoice,
);
router.get(
  "/lookup/mutasi-terima",
  verifyToken,
  pettyCashFormController.lookupMutasiTerima,
);
router.get(
  "/klaim-detail/:pck_nomor",
  verifyToken,
  pettyCashFormController.getDetailKlaimFinance,
);
router.get("/print/:nomor", verifyToken, pettyCashFormController.getPrintData);
router.get("/:nomor", verifyToken, pettyCashFormController.getDetail);
router.put("/approve/:nomor", verifyToken, pettyCashFormController.approve);
router.put("/reject/:nomor", verifyToken, pettyCashFormController.reject);

module.exports = router;
