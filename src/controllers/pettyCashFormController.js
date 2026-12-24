const pettyCashFormService = require("../services/pettyCashFormService");
const pettyCashService = require("../services/pettyCashService");

const sendError = (res, error, fallbackStatus) =>
  res
    .status(error.status || fallbackStatus)
    .json({ message: error.message || "Terjadi kesalahan." });

// Approve/reject klaim hanya untuk pusat
const isPusat = (user) => user.cabang === "KDC";

const saveData = async (req, res) => {
  try {
    const result = await pettyCashFormService.saveData(
      req.body,
      req.files,
      req.user,
    );
    res.json(result);
  } catch (error) {
    console.error("Error save Petty Cash:", error);
    sendError(res, error, 500);
  }
};

const getDetailKlaimFinance = async (req, res) => {
  try {
    const { pck_nomor } = req.params;
    const data = await pettyCashService.getDetailKlaimFinance(pck_nomor);
    res.json(data);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getDetail = async (req, res) => {
  try {
    await pettyCashFormService.assertAksesDokumen(req.params.nomor, req.user);
    const data = await pettyCashFormService.getDetail(req.params.nomor);
    res.json(data);
  } catch (error) {
    sendError(res, error, 404);
  }
};

const approve = async (req, res) => {
  try {
    if (!isPusat(req.user)) {
      return res.status(403).json({
        message: "Approve klaim hanya bisa dilakukan oleh pusat (KDC).",
      });
    }
    const result = await pettyCashFormService.approveClaim(
      req.params.nomor,
      req.user.kode,
    );
    res.json(result);
  } catch (error) {
    sendError(res, error, 400);
  }
};

const reject = async (req, res) => {
  try {
    if (!isPusat(req.user)) {
      return res.status(403).json({
        message: "Reject klaim hanya bisa dilakukan oleh pusat (KDC).",
      });
    }
    const { alasan } = req.body;
    if (!alasan)
      return res.status(400).json({ message: "Alasan penolakan wajib diisi." });
    const result = await pettyCashFormService.rejectClaim(
      req.params.nomor,
      req.user.kode,
      alasan,
    );
    res.json(result);
  } catch (error) {
    sendError(res, error, 400);
  }
};

const getPrintData = async (req, res) => {
  try {
    await pettyCashFormService.assertAksesDokumen(req.params.nomor, req.user);
    const data = await pettyCashFormService.getPrintData(req.params.nomor);
    res.json(data);
  } catch (error) {
    sendError(res, error, 404);
  }
};

const getSaldoStore = async (req, res) => {
  try {
    const saldo = await pettyCashFormService.getCurrentSaldo(
      req.user.cabang,
      null,
    );
    res.json({ saldo });
  } catch (error) {
    console.error("Error getSaldoStore:", error);
    res
      .status(400)
      .json({ message: error.message || "Gagal mengambil saldo." });
  }
};

// Lookup referensi pengiriman: selalu terkunci ke cabang user
const lookupInvoice = async (req, res) => {
  try {
    res.json(await pettyCashFormService.lookupInvoice(req.user.cabang));
  } catch (error) {
    console.error("Error lookupInvoice Petty Cash:", error);
    sendError(res, error, 500);
  }
};

const lookupMutasiTerima = async (req, res) => {
  try {
    res.json(await pettyCashFormService.lookupMutasiTerima(req.user.cabang));
  } catch (error) {
    console.error("Error lookupMutasiTerima Petty Cash:", error);
    sendError(res, error, 500);
  }
};

module.exports = {
  saveData,
  getDetailKlaimFinance,
  getDetail,
  approve,
  reject,
  getPrintData,
  getSaldoStore,
  lookupInvoice,
  lookupMutasiTerima,
};
