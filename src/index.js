// [BARU] Safety net — cegah crash diam-diam tanpa log yang jelas.
// Taruh di paling atas file entry point, sebelum require lain.
process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION]", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION]", reason);
});

const fs = require("fs");

const _renameSync = fs.renameSync;
fs.renameSync = (src, dest) => {
  try {
    _renameSync(src, dest);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(src, dest);
    fs.unlinkSync(src);
  }
};

const _rename = fs.rename;
fs.rename = (src, dest, cb) => {
  _rename(src, dest, (err) => {
    if (!err || err.code !== "EXDEV") return cb(err);
    fs.copyFile(src, dest, (e2) => (e2 ? cb(e2) : fs.unlink(src, cb)));
  });
};

const _pRename = fs.promises.rename;
fs.promises.rename = async (src, dest) => {
  try {
    await _pRename(src, dest);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    await fs.promises.copyFile(src, dest);
    await fs.promises.unlink(src);
  }
};

const express = require("express");
const cors = require("cors");
const cookieParser = require("cookie-parser");
const clientCertAuth = require("./middleware/clientCertAuth");
const path = require("path");
const cron = require("node-cron");
const terimaSjService = require("./services/terimaSjService");
const terimaReturService = require("./services/terimaReturService");
const mintaBarangFormService = require("./services/mintaBarangFormService");
const bufferPanelService = require("./services/bufferPanelService");
const { initTypoCorrector } = require("./config/typoCorrector");
require("dotenv/config"); // Memuat variabel dari .env
// === Global Rounding Policy ===
global.ROUNDING_POLICY = process.env.ROUNDING_POLICY || "ROUND_1";
console.log("Rounding Policy:", global.ROUNDING_POLICY);

// Impor file rute
const dashboardRoutes = require("./routes/dashboardRoutes");
const aiRoutes = require("./routes/aiRoutes");
const healthRoutes = require("./routes/healthRoutes");
const auditRoutes = require("./routes/auditRoutes");
const userActivityRoutes = require("./routes/userActivityRoutes");
const katalogRoutes = require("./routes/katalogRoutes");
const salesCounterRoutes = require("./routes/salesCounterRoute");
const historyUpdateRoutes = require("./routes/historyUpdateRoutes");
const memoInternalRoutes = require("./routes/memoInternalRoutes");
const versionRoutes = require("./routes/versionRoutes");
const bufferStockRoutes = require("./routes/bufferStockRoutes");
const bufferPanelRoutes = require("./routes/bufferPanelRoutes");
const dataProcessRoutes = require("./routes/dataProcessRoutes");
const userRoutes = require("./routes/userRoutes");
const authRoutes = require("./routes/authRoutes");
const customerRoutes = require("./routes/customerRoutes");
const memberRoutes = require("./routes/memberRoutes");
const supplierRoutes = require("./routes/supplierRoutes");
const barcodeRoutes = require("./routes/barcodeRoutes");
const barcodeFormRoutes = require("./routes/barcodeFormRoutes");
const offerRoutes = require("./routes/offerRoutes");
const offerFormRoutes = require("./routes/offerFormRoutes");
const warehouseRoutes = require("./routes/warehouseRoutes");
const authPinRoutes = require("./routes/authPinRoutes");
const priceProposalRoutes = require("./routes/priceProposalRoutes");
const priceProposalFormRoutes = require("./routes/priceProposalFormRoutes");
const settingHargaRoutes = require("./routes/settingHargaRoutes");
const soDtfRoutes = require("./routes/soDtfRoutes");
const soDtfFormRoutes = require("./routes/soDtfFormRoutes");
const lhkSoDtfRoutes = require("./routes/lhkSoDtfRoutes");
const lhkSoDtfFormRoutes = require("./routes/lhkSoDtfFormRoutes");
const DasborDtfRoutes = require("./routes/dasborDtfRoutes");
const DasborBordirRoutes = require("./routes/dasborBordirRoutes");
const soDtfStokRoutes = require("./routes/SoDtfStokRoutes");
const soDtfStokFormRoutes = require("./routes/soDtfStokFormRoutes");
const lhkSoDtfStokRoutes = require("./routes/lhkSoDtfStokRoutes");
const lhkSoDtfStokFormRoutes = require("./routes/lhkSoDtfStokFormRoutes");
const soRoutes = require("./routes/soRoutes");
const soFormRoutes = require("./routes/soFormRoutes");
const spkRoutes = require("./routes/spkRoutes");
const mutasiOutRoutes = require("./routes/mutasiOutRoutes");
const mutasiOutFormRoutes = require("./routes/mutasiOutFormRoutes");
const mintaBarangRoutes = require("./routes/mintaBarangRoutes");
const mintaBarangFormRoutes = require("./routes/mintaBarangFormRoutes");
const packingListRoutes = require("./routes/packingListRoutes");
const packingListFormRoutes = require("./routes/packingListFormRoutes");
const suratJalanRoutes = require("./routes/suratJalanRoutes");
const suratJalanFormRoutes = require("./routes/suratJalanFormRoutes");
const manifestKirimRoutes = require("./routes/manifestKirimRoutes");
const terimaSjRoutes = require("./routes/terimaSjRoutes");
const terimaSjFormRoutes = require("./routes/terimaSjFormRoutes");
const mutasiInRoutes = require("./routes/mutasiInRoutes");
const mutasiInFormRoutes = require("./routes/mutasiInFormRoutes");
const mutasiStokRoutes = require("./routes/mutasiStokRoutes");
const mutasiStokFormRoutes = require("./routes/mutasiStokFormRoutes");
const setoranBayarRoutes = require("./routes/setoranBayarRoutes");
const setoranBayarFormRoutes = require("./routes/setoranBayarFormRoutes");
const fskRoutes = require("./routes/fskRoutes");
const fskFormRoutes = require("./routes/fskFormRoutes");
const invoiceRoutes = require("./routes/invoiceRoutes");
const invoiceFormRoutes = require("./routes/invoiceFormRoutes");
const biayaKirimRoutes = require("./routes/biayaKirimRoutes");
const biayaKirimFormRoutes = require("./routes/biayaKirimFormRoutes");
const hrdRoutes = require("./routes/hrdRoutes");
const pelunasanInvoiceRoutes = require("./routes/pelunasanInvoiceRoutes");
const pesananOnlineFormRoutes = require("./routes/pesananOnlineFormRoutes");
const pesananOnlineRoutes = require("./routes/pesananOnlineRoutes");
const mutasiKirimRoutes = require("./routes/mutasiKirimRoutes");
const mutasiKirimFormRoutes = require("./routes/mutasiKirimFormRoutes");
const mutasiTerimaRoutes = require("./routes/mutasiTerimaRoutes");
const mutasiTerimaFormRoutes = require("./routes/mutasiTerimaFormRoutes");
const koreksiStokRoutes = require("./routes/koreksiStokRoutes");
const koreksiStokFormRoutes = require("./routes/koreksiStokFormRoutes");
const returJualRoutes = require("./routes/returJualRoutes");
const returJualFormRoutes = require("./routes/returJualFormRoutes");
const returDcRoutes = require("./routes/returDcRoutes");
const returDcFormRoutes = require("./routes/returDcFormRoutes");
const terimaReturRoutes = require("./routes/terimaReturRoutes");
const terimaReturFormRoutes = require("./routes/terimaReturFormRoutes");
const kartuPiutangRoutes = require("./routes/kartuPiutangRoutes");
const pengajuanBarcodeRoutes = require("./routes/pengajuanBarcodeRoutes");
const pengajuanBarcodeFormRoutes = require("./routes/pengajuanBarcodeFormRoutes");
const jenisKainRoutes = require("./routes/jenisKainRoutes");
const warnaKainRoutes = require("./routes/warnaKainRoutes");
const lenganRoutes = require("./routes/lenganRoutes");
const barangDcRoutes = require("./routes/barangDcRoutes");
const barangDcFormRoutes = require("./routes/barangDcFormRoutes");
const priceListRoutes = require("./routes/priceListRoutes");
const promoRoutes = require("./routes/promoRoutes");
const promoFormRoutes = require("./routes/promoFormRoutes");
const terimaStbjRoutes = require("./routes/terimaStbjRoutes");
const terimaStbjFormRoutes = require("./routes/terimaStbjFormRoutes");
const tolakStbjFormRoutes = require("./routes/tolakStbjFormRoutes");
const terimaRepairRoutes = require("./routes/terimaRepairRoutes");
const terimaRepairFormRoutes = require("./routes/terimaRepairFormRoutes");
const ambilBarangRoutes = require("./routes/ambilBarangRoutes");
const ambilBarangFormRoutes = require("./routes/ambilBarangFormRoutes");
const proformaRoutes = require("./routes/proformaRoutes");
const proformaFormRoutes = require("./routes/proformaFormRoutes");
const laporanStokRoutes = require("./routes/laporanStokRoutes");
const laporanMutasiStokRoutes = require("./routes/laporanMutasiStokRoutes");
const laporanKartuStokRoutes = require("./routes/laporanKartuStokRoutes");
const laporanListOtorisasiRoutes = require("./routes/laporanListOtorisasiRoutes");
const laporanInvoiceRoutes = require("./routes/laporanInvoiceRoutes");
const laporanPenjualanJasaRoutes = require("./routes/laporanPenjualanJasaRoutes");
const potonganRoutes = require("./routes/potonganRoutes");
const potonganFormRoutes = require("./routes/potonganFormRoutes");
const refundRoutes = require("./routes/refundRoutes");
const refundFormRoutes = require("./routes/refundFormRoutes");
const qckeGarmenRoutes = require("./routes/qckeGarmenRoutes");
const qckeGarmenFormRoutes = require("./routes/qckeGarmenFormRoutes");
const stokOpnameSettingRoutes = require("./routes/stokOpnameSettingRoutes");
const hitungStokRoutes = require("./routes/hitungStokRoutes");
const lokasiOpnameRoutes = require("./routes/lokasiOpnameRoutes");
const hitungStokFormRoutes = require("./routes/hitungStokFormRoutes");
const hitungStokLokasiRoutes = require("./routes/hitungStokLokasiRoutes");
const hitungStokOperatorRoutes = require("./routes/hitungStokOperatorRoutes");
const cekSelisihRoutes = require("./routes/cekSelisihRoutes");
const prosesStokOpnameRoutes = require("./routes/prosesStokOpnameRoutes");
const prosesStokOpnameFormRoutes = require("./routes/prosesStokOpnameFormRoutes");
const paretoRoutes = require("./routes/paretoRoutes");
const laporanPenjualanPivotRoutes = require("./routes/laporanPenjualanPivotRoutes");
const salesTargetRoutes = require("./routes/salesTargetRoutes");
const monitoringAchievementRoutes = require("./routes/monitoringAchievementRoutes");
const laporanStokPivotRoutes = require("./routes/laporanStokPivotRoutes");
const laporanStokStagnanRoutes = require("./routes/laporanStokStagnanRoutes");
const laporanDeadStokRoutes = require("./routes/laporanDeadStokRoutes");
const laporanSaldoKasirRoutes = require("./routes/laporanSaldoKasirRoutes");
const mutasiAntarGudangRoutes = require("./routes/mutasiAntarGudangRoutes");
const mutasiAntarGudangFormRoutes = require("./routes/mutasiAntarGudangFormRoutes");
const pengajuanProduksiRoutes = require("./routes/pengajuanProduksiRoutes");
const pengajuanProduksiFormRoutes = require("./routes/pengajuanProduksiFormRoutes");
const approvePengajuanProduksiRoutes = require("./routes/approvePengajuanProduksiRoutes");
const approvePengajuanProduksiFormRoutes = require("./routes/approvePengajuanProduksiFormRoutes");
const barangExternalRoutes = require("./routes/barangExternalRoutes");
const barangExternalFormRoutes = require("./routes/barangExternalFormRoutes");
const poKaosanRoutes = require("./routes/poKaosanRoutes");
const poKaosanFormRoutes = require("./routes/poKaosanFormRoutes");
const bpbKaosanRoutes = require("./routes/bpbKaosanRoutes");
const bpbKaosanFormRoutes = require("./routes/bpbKaosanFormRoutes");
const laporanHppKosongRoutes = require("./routes/laporanHppKosongRoutes");
const klerekRoutes = require("./routes/klerekRoutes");
const peminjamanRoutes = require("./routes/peminjamanRoutes");
const peminjamanFormRoutes = require("./routes/peminjamanFormRoutes");
const pengembalianFormRoutes = require("./routes/pengembalianFormRoutes");
const laporanStokMinusRoutes = require("./routes/laporanStokMinusRoutes");
const laporanStokBahanRoutes = require("./routes/laporanStokBahanRoutes");
const whatsappRoutes = require("./routes/whatsappRoutes");
const pettyCashRoutes = require("./routes/pettyCashRoutes");
const pettyCashFormRoutes = require("./routes/pettyCashFormRoutes");
const pettyCashReportRoutes = require("./routes/pettyCashReportRoutes");
const komplainRoute = require("./routes/komplainRoutes");
const komplainFormRoute = require("./routes/komplainFormRoutes");
const mintaAccesoriesRoutes = require("./routes/mintaAccesoriesRoutes");
const mintaAccesoriesFormRoutes = require("./routes/mintaAccesoriesFormRoutes");
const dasborSpkRoutes = require("./routes/dasborSpkRoutes");
const mutasiWorkshopRoutes = require("./routes/mutasiWorkshopRoutes");
const mutasiWorkshipFormRoutes = require("./routes/mutasiWorkshopFormRoutes");
const terimaWorkshopRoutes = require("./routes/terimaWorkshopRoutes");
const terimaWorkshopFormRoutes = require("./routes/terimaWorkshopFormRoutes");
const sjWorkshopRoutes = require("./routes/sjWorkshopRoutes");
const sjWorkshopFormRoutes = require("./routes/sjWorkshopFormRoutes");
const soDtfTrialRoutes = require("./routes/soDtfTrialRoutes");
const soDtfTrialFormRoutes = require("./routes/soDtfTrialFormRoutes");
const dtfMachineLogRoutes = require("./routes/dtfMachineLogRoutes");
const cashierSessionRoute = require("./routes/cashierSessionRoutes");
const lostOrderRoutes = require("./routes/lostOrderRoutes");
const laporanLostOrderRoutes = require("./routes/laporanLostOrderRoutes");
const customerVisitRoutes = require("./routes/customerVisitRoutes");
const approvalMobileRoutes = require("./routes/approvalMobileRoutes");
const perencanaanProduksiRoutes = require("./routes/perencanaanProduksiRoutes");
const laporanProduktivitasRoutes = require("./routes/laporanProduktivitasRoutes");
const soManksiViewRoutes = require("./routes/soManksiViewRoutes");
const komitmenKirimKaosanRoutes = require("./routes/komitmenKirimKaosanRoutes");

const app = express();
// Di belakang nginx (1 hop): req.ip = IP asli pengunjung, bukan 127.0.0.1
app.set("trust proxy", 1);
const port = process.env.PORT || 8000;
const allowedOrigins = [
  "http://localhost:5173", // vite dev server
  "http://103.94.238.252",
  "https://retail.kaosanofficial.com",
  "http://192.168.1.191:5173",
  "https://103.94.238.252",
  "https://tracking.kaosanofficial.com",
  "https://katalog.kaosanofficial.com",
  "https://rtl.kaosanofficial.com",
  "https://trk.kaosanofficial.com",
  "https://ktg.kaosanofficial.com",
];
const imageFolderPath = path.join(__dirname, "public", "images");
const memoFolderPath = require("./services/memoInternalService").MEMO_DIR;
const requiredDirs = [
  path.join(__dirname, "temp"),
  path.join(__dirname, "public"),
  path.join(__dirname, "public", "images"),
  path.join(__dirname, "public", "memos"),
];

// Middleware
app.use(
  cors({
    origin: function (origin, callback) {
      // allow requests with no origin (like curl or mobile apps)
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      } else {
        return callback(new Error("Not allowed by CORS"));
      }
    },
    methods: "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    allowedHeaders: "Content-Type, Authorization",
    exposedHeaders: "Content-Disposition",
    credentials: true,
  }),
);
// Jalur publik tanpa login: body maksimal 16kb. Harus SEBELUM parser global 50mb,
// karena request yang body-nya sudah terbaca dilewati parser berikutnya.
app.use(
  "/api/so/public",
  express.json({ limit: "16kb" }),
  express.urlencoded({ extended: false, limit: "16kb" }),
);
// Error dari CORS/parser di jalur publik: jawab singkat, jangan bocorkan stack trace
app.use("/api/so/public", (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err && err.message === "Not allowed by CORS") {
    return res.status(403).json({ message: "Origin tidak diizinkan." });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ message: "Data terlalu besar." });
  }
  return res.status(400).json({ message: "Data yang dikirim tidak valid." });
});
app.use(express.json({ limit: "50mb" }));
app.use(cookieParser());
app.use(
  express.urlencoded({
    limit: "50mb",
    extended: true,
    parameterLimit: 50000,
  }),
);
app.use("/images", express.static(imageFolderPath));
app.use(
  "/images",
  express.static(path.join(process.cwd(), "public", "images")),
);
app.use(
  "/uploads",
  express.static(path.join(process.cwd(), "public", "uploads")),
);
app.use(
  "/api/uploads",
  express.static(path.join(process.cwd(), "public", "uploads")),
);
// app.use("/memos", (req, res, next) => {
//   console.log(`[DEBUG MEMO] Mencari file: ${req.url}`);
//   console.log(`[DEBUG MEMO] Path Fisik: ${path.join(memoFolderPath, req.url)}`);

//   // Cek apakah filenya benar-benar ada di disk saat direquest
//   const fullPath = path.join(memoFolderPath, req.url);
//   if (fs.existsSync(fullPath)) {
//     console.log("✅ File ditemukan di disk!");
//   } else {
//     console.error("❌ File TIDAK ditemukan di disk!");
//   }
//   next();
// });
// app.use(
//   "/memos",
//   express.static(memoFolderPath, {
//     setHeaders: (res, filePath) => {
//       // Cek jika file yang direquest adalah PDF
//       if (path.extname(filePath).toLowerCase() === ".pdf") {
//         // Paksa browser untuk menampilkan file, bukan mengunduh
//         res.setHeader("Content-Type", "application/pdf");
//         res.setHeader("Content-Disposition", "inline");
//       }
//     },
//   }),
// );
// app.use("/api/memos", (req, res, next) => {
//   console.log(`[DEBUG API MEMO] Request masuk ke: /api/memos${req.url}`);
//   next();
// });

// app.use(
//   "/api/memos",
//   express.static(memoFolderPath, {
//     setHeaders: (res, filePath) => {
//       if (path.extname(filePath).toLowerCase() === ".pdf") {
//         res.setHeader("Content-Type", "application/pdf");
//         res.setHeader("Content-Disposition", "inline");
//       }
//     },
//   }),
// );
app.disable("etag");
requiredDirs.forEach((dir) => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log("Created directory:", dir);
  }
});
app.use((req, res, next) => {
  // NONAKTIFKAN X-Frame-Options agar bisa di-embed oleh frontend yang beda port
  // res.setHeader("X-Frame-Options", "SAMEORIGIN");

  // Ubah CSP agar mengizinkan frontend untuk melakukan embed file PDF
  const allowedEmbedOrigins = allowedOrigins.join(" ");
  res.setHeader(
    "Content-Security-Policy",
    `frame-ancestors 'self' ${allowedEmbedOrigins}`,
  );

  next();
});

// Stream PDF memo (dipakai pdf.js di dialog Memo Internal)
app.get("/api/memos/stream/:filename", (req, res) => {
  const safeFilename = path.basename(req.params.filename);
  const filePath = path.join(memoFolderPath, safeFilename);

  if (!fs.existsSync(filePath)) {
    console.error(`[MEMO] File tidak ditemukan: ${filePath}`);
    res.setHeader("Cache-Control", "no-store");
    return res.status(404).json({ message: "File memo tidak ditemukan." });
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${safeFilename}"`);
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
});
// cron.schedule(
//   "5 0 * * *",
//   async () => {
//     console.log("--- [CRON] Memulai Eksekusi Otomatis Sistem ---");

//     // Eksekusi Terima SJ
//     try {
//       console.log("[CRON] Menjalankan Auto-Receive SJ...");
//       await terimaSjService.autoReceiveSj();
//       console.log("✅ [CRON] Auto-Receive SJ Selesai.");
//     } catch (error) {
//       console.error("❌ [CRON] Error pada Auto-Receive SJ:", error.message);
//     }

//     // Eksekusi Terima Retur
//     try {
//       console.log("[CRON] Menjalankan Auto-Receive Retur...");
//       await terimaReturService.autoReceiveRetur();
//       console.log("✅ [CRON] Auto-Receive Retur Selesai.");
//     } catch (error) {
//       console.error("❌ [CRON] Error pada Auto-Receive Retur:", error.message);
//     }

//     console.log("--- [CRON] Seluruh Tugas Rutin Selesai ---");
//   },
//   {
//     scheduled: true,
//     timezone: "Asia/Jakarta", // Memastikan berjalan jam 00:05 WIB
//   },
// );

// Cron hanya boleh jalan di SATU server. Isi DISABLE_CRON=true di .env server yang tidak boleh menjalankannya.
if (process.env.DISABLE_CRON === "true") {
  console.log("[CRON] DISABLE_CRON=true, semua cron di proses ini dimatikan.");
} else {
  cron.schedule(
    "0 6 * * *",
    async () => {
      console.log("--- [CRON] Memulai Automasi Minta Barang ---");
      try {
        // Karena ini dijalankan sistem, kita buat user "Palsu"
        const systemUser = { kode: "SYSTEM", cabang: "KDC" };

        const result =
          await mintaBarangFormService.generateAutomasiMintaBarang(systemUser);
        console.log(
          `✅ [CRON] Automasi Minta Barang Selesai: ${result.message}`,
        );
      } catch (error) {
        console.error(
          `❌ [CRON] Error Automasi Minta Barang: ${error.message}`,
        );
      }
    },
    {
      scheduled: true,
      timezone: "Asia/Jakarta", // Memastikan berjalan jam 06:00 WIB
    },
  );

  // "0 0 1 * *" berarti berjalan tiap jam 00:00 tanggal 1 setiap bulan
  cron.schedule(
    "0 0 1 * *",
    async () => {
      console.log(`[CRON] Memulai kalkulasi otomatis Buffer Stok Bulanan...`);
      try {
        await bufferPanelService.generateMonthlyLog();
        console.log(`[CRON] Berhasil melakukan update dan log Buffer Stok.`);
      } catch (error) {
        console.error(`[CRON] Gagal generate Buffer Stok:`, error);
      }
    },
    {
      scheduled: true,
      timezone: "Asia/Jakarta", // (tepat 00:00 WIB)
    },
  );
}

// Menggunakan Rute
app.use("/api/auth", clientCertAuth, authRoutes);
app.use("/api/dashboard", clientCertAuth, dashboardRoutes);
app.use("/api/ai", clientCertAuth, aiRoutes);
app.use("/api/health-check", clientCertAuth, healthRoutes);
app.use("/api/audit-logs", clientCertAuth, auditRoutes);
app.use("/api/activity", clientCertAuth, userActivityRoutes);
app.use("/api/katalog", clientCertAuth, katalogRoutes);
app.use("/api/sales-counters", clientCertAuth, salesCounterRoutes);
app.use("/api/history-updates", clientCertAuth, historyUpdateRoutes);
app.use("/api/memo-internal", clientCertAuth, memoInternalRoutes);
app.use("/api/version", clientCertAuth, versionRoutes);
app.use("/api/buffer-stock", clientCertAuth, bufferStockRoutes);
app.use("/api/buffer-panel", clientCertAuth, bufferPanelRoutes);
app.use("/api/data-process", clientCertAuth, dataProcessRoutes);
app.use("/api/users", clientCertAuth, userRoutes);
app.use("/api/customers", clientCertAuth, customerRoutes);
app.use("/api/members", clientCertAuth, memberRoutes);
app.use("/api/suppliers", clientCertAuth, supplierRoutes);
app.use("/api/sales-counters", clientCertAuth, salesCounterRoutes);
app.use("/api/barcodes", clientCertAuth, barcodeRoutes);
app.use("/api/barcode-form", clientCertAuth, barcodeFormRoutes);
app.use("/api/offers", clientCertAuth, offerRoutes);
app.use("/api/offer-form", clientCertAuth, offerFormRoutes);
app.use("/api/warehouses", clientCertAuth, warehouseRoutes);
app.use("/api/auth-pin", clientCertAuth, authPinRoutes);
app.use("/api/price-proposals", clientCertAuth, priceProposalRoutes);
app.use("/api/price-proposal-form", clientCertAuth, priceProposalFormRoutes);
app.use("/api/setting-harga", clientCertAuth, settingHargaRoutes);
app.use("/api/so-dtf", clientCertAuth, soDtfRoutes);
app.use("/api/so-dtf-form", clientCertAuth, soDtfFormRoutes);
app.use("/api/lhk-so-dtf", clientCertAuth, lhkSoDtfRoutes);
app.use("/api/lhk-so-dtf-form", clientCertAuth, lhkSoDtfFormRoutes);
app.use("/api/dasbor-dtf", clientCertAuth, DasborDtfRoutes);
app.use("/api/dasbor-bordir", clientCertAuth, DasborBordirRoutes);
app.use("/api/so-dtf-stok", clientCertAuth, soDtfStokRoutes);
app.use("/api/so-dtf-stok-form", clientCertAuth, soDtfStokFormRoutes);
app.use("/api/lhk-so-dtf-stok", clientCertAuth, lhkSoDtfStokRoutes);
app.use("/api/lhk-so-dtf-stok-form", clientCertAuth, lhkSoDtfStokFormRoutes);
app.use("/api/so", clientCertAuth, soRoutes);
app.use("/api/so-form", clientCertAuth, soFormRoutes);
app.use("/api/spk-form", clientCertAuth, spkRoutes);
app.use("/api/mutasi-out", clientCertAuth, mutasiOutRoutes);
app.use("/api/mutasi-out-form", clientCertAuth, mutasiOutFormRoutes);
app.use("/api/minta-barang", clientCertAuth, mintaBarangRoutes);
app.use("/api/minta-barang-form", clientCertAuth, mintaBarangFormRoutes);
app.use("/api/packing-list", clientCertAuth, packingListRoutes);
app.use("/api/packing-list-form", clientCertAuth, packingListFormRoutes);
app.use("/api/surat-jalan", clientCertAuth, suratJalanRoutes);
app.use("/api/surat-jalan-form", clientCertAuth, suratJalanFormRoutes);
app.use("/api/manifest-kirim", clientCertAuth, manifestKirimRoutes);
app.use("/api/terima-sj", clientCertAuth, terimaSjRoutes);
app.use("/api/terima-sj-form", clientCertAuth, terimaSjFormRoutes);
app.use("/api/mutasi-in", clientCertAuth, mutasiInRoutes);
app.use("/api/mutasi-in-form", clientCertAuth, mutasiInFormRoutes);
app.use("/api/mutasi-stok", clientCertAuth, mutasiStokRoutes);
app.use("/api/mutasi-stok-form", clientCertAuth, mutasiStokFormRoutes);
app.use("/api/setoran-bayar", clientCertAuth, setoranBayarRoutes);
app.use("/api/setoran-bayar-form", clientCertAuth, setoranBayarFormRoutes);
app.use("/api/fsk", clientCertAuth, fskRoutes);
app.use("/api/fsk-form", clientCertAuth, fskFormRoutes);
app.use("/api/invoices", clientCertAuth, invoiceRoutes);
app.use("/api/invoice-form", clientCertAuth, invoiceFormRoutes);
app.use("/api/biaya-kirim", clientCertAuth, biayaKirimRoutes);
app.use("/api/biaya-kirim-form", clientCertAuth, biayaKirimFormRoutes);
app.use("/api/hrd", clientCertAuth, hrdRoutes);
app.use("/api/pelunasan-invoice", clientCertAuth, pelunasanInvoiceRoutes);
app.use("/api/pesanan-online", clientCertAuth, pesananOnlineRoutes);
app.use("/api/pesanan-online-form", clientCertAuth, pesananOnlineFormRoutes);
app.use("/api/mutasi-kirim", clientCertAuth, mutasiKirimRoutes);
app.use("/api/mutasi-kirim-form", clientCertAuth, mutasiKirimFormRoutes);
app.use("/api/mutasi-terima", clientCertAuth, mutasiTerimaRoutes);
app.use("/api/mutasi-terima-form", clientCertAuth, mutasiTerimaFormRoutes);
app.use("/api/koreksi-stok", clientCertAuth, koreksiStokRoutes);
app.use("/api/koreksi-stok-form", clientCertAuth, koreksiStokFormRoutes);
app.use("/api/retur-jual", clientCertAuth, returJualRoutes);
app.use("/api/retur-jual-form", clientCertAuth, returJualFormRoutes);
app.use("/api/retur-dc", clientCertAuth, returDcRoutes);
app.use("/api/retur-dc-form", clientCertAuth, returDcFormRoutes);
app.use("/api/terima-retur", clientCertAuth, terimaReturRoutes);
app.use("/api/terima-retur-form", clientCertAuth, terimaReturFormRoutes);
app.use("/api/kartu-piutang", clientCertAuth, kartuPiutangRoutes);
app.use("/api/pengajuan-barcode", clientCertAuth, pengajuanBarcodeRoutes);
app.use(
  "/api/pengajuan-barcode-form",
  clientCertAuth,
  pengajuanBarcodeFormRoutes,
);
app.use("/api/jenis-kain", clientCertAuth, jenisKainRoutes);
app.use("/api/warna-kain", clientCertAuth, warnaKainRoutes);
app.use("/api/lengan", clientCertAuth, lenganRoutes);
app.use("/api/barang-dc", clientCertAuth, barangDcRoutes);
app.use("/api/barang-dc-form", clientCertAuth, barangDcFormRoutes);
app.use("/api/price-list", clientCertAuth, priceListRoutes);
app.use("/api/promo", clientCertAuth, promoRoutes);
app.use("/api/promo-form", clientCertAuth, promoFormRoutes);
app.use("/api/terima-stbj", clientCertAuth, terimaStbjRoutes);
app.use("/api/terima-stbj-form", clientCertAuth, terimaStbjFormRoutes);
app.use("/api/tolak-stbj-form", clientCertAuth, tolakStbjFormRoutes);
app.use("/api/terima-repair", clientCertAuth, terimaRepairRoutes);
app.use("/api/terima-repair-form", clientCertAuth, terimaRepairFormRoutes);
app.use("/api/ambil-barang", clientCertAuth, ambilBarangRoutes);
app.use("/api/ambil-barang-form", clientCertAuth, ambilBarangFormRoutes);
app.use("/api/proforma", clientCertAuth, proformaRoutes);
app.use("/api/proforma-form", clientCertAuth, proformaFormRoutes);
app.use("/api/laporan-stok", clientCertAuth, laporanStokRoutes);
app.use("/api/laporan-mutasi-stok", clientCertAuth, laporanMutasiStokRoutes);
app.use("/api/laporan-invoice", clientCertAuth, laporanInvoiceRoutes);
app.use(
  "/api/laporan-penjualan-jasa",
  clientCertAuth,
  laporanPenjualanJasaRoutes,
);
app.use("/api/laporan-kartu-stok", clientCertAuth, laporanKartuStokRoutes);
app.use("/api/laporan-stok-bahan", clientCertAuth, laporanStokBahanRoutes);
app.use(
  "/api/laporan-list-otorisasi",
  clientCertAuth,
  laporanListOtorisasiRoutes,
);
app.use("/api/potongan", clientCertAuth, potonganRoutes);
app.use("/api/potongan-form", clientCertAuth, potonganFormRoutes);
app.use("/api/refund", clientCertAuth, refundRoutes);
app.use("/api/refund-form", clientCertAuth, refundFormRoutes);
app.use("/api/qc-ke-garmen", clientCertAuth, qckeGarmenRoutes);
app.use("/api/qc-ke-garmen-form", clientCertAuth, qckeGarmenFormRoutes);
app.use(
  "/api/stok-opname/setting-tanggal",
  clientCertAuth,
  stokOpnameSettingRoutes,
);
app.use("/api/hitung-stok", clientCertAuth, hitungStokRoutes);
app.use("/api/lokasi-opname", clientCertAuth, lokasiOpnameRoutes);
app.use("/api/hitung-stok-form", clientCertAuth, hitungStokFormRoutes);
app.use("/api/hitung-stok-lokasi", clientCertAuth, hitungStokLokasiRoutes);
app.use("/api/hitung-stok-operator", clientCertAuth, hitungStokOperatorRoutes);
app.use("/api/cek-selisih", clientCertAuth, cekSelisihRoutes);
app.use("/api/proses-stok-opname", clientCertAuth, prosesStokOpnameRoutes);
app.use(
  "/api/proses-stok-opname-form",
  clientCertAuth,
  prosesStokOpnameFormRoutes,
);
app.use("/api/pareto", clientCertAuth, paretoRoutes);
app.use("/api/laporan-penjualan-pivot", laporanPenjualanPivotRoutes);
app.use("/api/sales-vs-target", clientCertAuth, salesTargetRoutes);
app.use(
  "/api/monitoring-achievement",
  clientCertAuth,
  monitoringAchievementRoutes,
);
app.use("/api/laporan-stok-pivot", clientCertAuth, laporanStokPivotRoutes);
app.use("/api/laporan-stok-stagnan", clientCertAuth, laporanStokStagnanRoutes);
app.use("/api/laporan-dead-stok", clientCertAuth, laporanDeadStokRoutes);
app.use("/api/laporan-saldo-kasir", clientCertAuth, laporanSaldoKasirRoutes);
app.use("/api/mutasi-antar-gudang", clientCertAuth, mutasiAntarGudangRoutes);
app.use(
  "/api/mutasi-antar-gudang-form",
  clientCertAuth,
  mutasiAntarGudangFormRoutes,
);
app.use("/api/pengajuan-produksi", clientCertAuth, pengajuanProduksiRoutes);
app.use(
  "/api/pengajuan-produksi-form",
  clientCertAuth,
  pengajuanProduksiFormRoutes,
);
app.use(
  "/api/approve-pengajuan-produksi",
  clientCertAuth,
  approvePengajuanProduksiRoutes,
);
app.use(
  "/api/approve-pengajuan-form",
  clientCertAuth,
  approvePengajuanProduksiFormRoutes,
);
app.use("/api/barang-external", clientCertAuth, barangExternalRoutes);
app.use("/api/barang-external-form", clientCertAuth, barangExternalFormRoutes);
app.use("/api/po-kaosan", clientCertAuth, poKaosanRoutes);
app.use("/api/po-kaosan-form", clientCertAuth, poKaosanFormRoutes);
app.use("/api/bpb-kaosan", clientCertAuth, bpbKaosanRoutes);
app.use("/api/bpb-kaosan-form", clientCertAuth, bpbKaosanFormRoutes);
app.use("/api/laporan-hpp-kosong", clientCertAuth, laporanHppKosongRoutes);
app.use("/api/klerek", clientCertAuth, klerekRoutes);
app.use("/api/peminjaman-barang", clientCertAuth, peminjamanRoutes);
app.use("/api/peminjaman-barang-form", clientCertAuth, peminjamanFormRoutes);
app.use(
  "/api/pengembalian-barang-form",
  clientCertAuth,
  pengembalianFormRoutes,
);
app.use("/api/laporan-stok-minus", clientCertAuth, laporanStokMinusRoutes);
app.use("/api/whatsapp", clientCertAuth, whatsappRoutes);
app.use("/api/petty-cash", clientCertAuth, pettyCashRoutes);
app.use("/api/petty-cash-form", clientCertAuth, pettyCashFormRoutes);
app.use("/api/petty-cash-report", clientCertAuth, pettyCashReportRoutes);
app.use("/api/komplain", clientCertAuth, komplainRoute);
app.use("/api/komplain-form", clientCertAuth, komplainFormRoute);
app.use("/api/minta-accesories", clientCertAuth, mintaAccesoriesRoutes);
app.use(
  "/api/minta-accesories-form",
  clientCertAuth,
  mintaAccesoriesFormRoutes,
);
app.use("/api/dasbor-spk", clientCertAuth, dasborSpkRoutes);
app.use("/api/mutasi-workshop", clientCertAuth, mutasiWorkshopRoutes);
app.use("/api/mutasi-workshop-form", clientCertAuth, mutasiWorkshipFormRoutes);
app.use("/api/terima-workshop", clientCertAuth, terimaWorkshopRoutes);
app.use("/api/terima-workshop-form", clientCertAuth, terimaWorkshopFormRoutes);
app.use(
  "/api/operasional/workshop/sj-workshop",
  clientCertAuth,
  sjWorkshopRoutes,
);
app.use(
  "/api/operasional/workshop/sj-workshop-form",
  clientCertAuth,
  sjWorkshopFormRoutes,
);
app.use("/api/so-dtf-trial-form", clientCertAuth, soDtfTrialFormRoutes);
app.use("/api/so-dtf-trial", clientCertAuth, soDtfTrialRoutes);
app.use("/api/dtf-machine-log", clientCertAuth, dtfMachineLogRoutes);
app.use("/api/cashier-session", clientCertAuth, cashierSessionRoute);
app.use("/api/lost-order", clientCertAuth, lostOrderRoutes);
app.use("/api/laporan/lost-order", clientCertAuth, laporanLostOrderRoutes);
app.use("/api/customer-visit", clientCertAuth, customerVisitRoutes);
app.use("/api/tools/approval-mobile", clientCertAuth, approvalMobileRoutes);
app.use("/api/dc-planning", clientCertAuth, perencanaanProduksiRoutes);
app.use("/api/so-manksi", clientCertAuth, soManksiViewRoutes);
app.use(
  "/api/komitmen-kirim-kaosan",
  clientCertAuth,
  komitmenKirimKaosanRoutes,
);
app.use(
  "/api/laporan-produktivitas",
  clientCertAuth,
  laporanProduktivitasRoutes,
);

// Menjalankan Server
app.listen(port, "127.0.0.1", async () => {
  console.log(`⚡️[server]: Server berjalan di http://localhost:${port}`);

  // Load master data untuk AI (Fuzzy Matching) saat server pertama kali hidup
  await initTypoCorrector();
});
