const express = require("express");
const router = express.Router();
const katalogController = require("../controllers/katalogController");
const {
  verifyToken,
  checkPermission,
} = require("../middleware/authMiddleware");
const upload = require("../middleware/uploadMiddleware");

const MENU_ID = "256"; // Admin Katalog (/gudang-dc/master-data/admin-katalog)

// Error multer (file kebesaran, tipe salah) dijawab JSON 400 agar pesannya terbaca di frontend
const uploadSingle = (req, res, next) => {
  upload.single("image")(req, res, (err) => {
    if (!err) return next();
    const message =
      err.code === "LIMIT_FILE_SIZE"
        ? "Ukuran file melebihi 2 MB."
        : err.message;
    return res.status(400).json({ message });
  });
};

router.get(
  "/list",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  katalogController.getKatalogList,
);

router.get(
  "/gallery/:kodeBarang",
  verifyToken,
  checkPermission(MENU_ID, "view"),
  katalogController.getGalleryByKode,
);

// POST: Upload gambar produk
router.post(
  "/upload/:kodeBarang",
  verifyToken,
  checkPermission(MENU_ID, "edit"),
  uploadSingle,
  katalogController.uploadGambarProduk,
);

// PUT: Update urutan massal
router.put(
  "/update-urutan",
  verifyToken,
  checkPermission(MENU_ID, "edit"),
  katalogController.updateUrutanMassal,
);

router.delete(
  "/gallery/:kodeBarang/:index",
  verifyToken,
  checkPermission(MENU_ID, "edit"),
  katalogController.deleteGambarProduk,
);

router.put(
  "/gallery/swap/:kodeBarang/:indexA/:indexB",
  verifyToken,
  checkPermission(MENU_ID, "edit"),
  katalogController.swapGambarProduk,
);

module.exports = router;
