const fs = require("fs");
const path = require("path");
const pool = require("../config/database");
const { format } = require("date-fns");

const generateIdRec = (cab, type) => {
  const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");
  const random = Math.floor(Math.random() * 1000)
    .toString()
    .padStart(3, "0");
  return `${cab}${type}${timestamp}${random}`;
};

const generateNomor = async (cab, conn) => {
  // FORMAT BARU: CABANG.PC.YYMM.
  const prefix = `${cab}.PC.${format(new Date(), "yyMM")}.`;

  const [rows] = await conn.query(
    "SELECT MAX(pc_nomor) as last FROM tpettycash_hdr WHERE pc_nomor LIKE ?",
    [prefix + "%"],
  );
  const lastNo = rows[0].last ? parseInt(rows[0].last.split(".").pop()) : 0;
  return prefix + (lastNo + 1).toString().padStart(4, "0");
};

// --- RUMUS SALDO BERJALAN ---
// Modal Awal (Misal 1 Juta) + Semua Pemasukan (Debet) - Semua Pengeluaran (Kredit)
const getCurrentSaldo = async (cabang, excludeNomor, conn) => {
  const db = conn || pool;

  // [SETTING MODAL AWAL DISINI]
  const modalAwal = cabang === "K03" ? 500000 : 1000000;

  const query = `
    SELECT 
      ? + 
      IFNULL(SUM(CASE WHEN mut_tipe = 'DEBET' THEN mut_nominal ELSE 0 END), 0) - 
      IFNULL(SUM(CASE WHEN mut_tipe = 'KREDIT' THEN mut_nominal ELSE 0 END), 0) AS saldo_aktif
    FROM tpettycash_mutasi 
    WHERE mut_cabang = ? AND mut_nomor_bukti != ?
  `;
  // Masukkan modalAwal sebagai parameter pertama
  const [rows] = await db.query(query, [modalAwal, cabang, excludeNomor || ""]);
  return parseFloat(rows[0].saldo_aktif);
};

const errorForbidden = (message) => {
  const err = new Error(message);
  err.status = 403;
  return err;
};

// Status yang masih boleh diubah toko. Asumsi: REJECTED boleh diperbaiki lalu diajukan ulang.
const STATUS_BISA_DIUBAH = ["DRAFT", "REJECTED"];

// Harus sama dengan kategoriOptions di PettyCashCreateView.vue
const KATEGORI_VALID = [
  "BIAYA POS DAN PENGIRIMAN",
  "BIAYA JAMUAN TAMU",
  "BIAYA PERLENGKAPAN KANTOR/TOKO",
  "BIAYA PERJALANAN DINAS",
  "BIAYA PERBAIKAN DAN PERAWATAN",
  "BIAYA SOSIAL KEMASYARAKATAN",
  "BIAYA KEBERSIHAN DAN RUMAH TANGGA",
  "BIAYA KONSUMSI KANTOR/PANTRY",
];

const isKategoriPengiriman = (kategori) =>
  String(kategori || "")
    .toUpperCase()
    .includes("PENGIRIMAN");

// Dokumen hanya boleh diakses cabang pemiliknya atau pusat (KDC)
const assertAksesDokumen = async (nomor, user) => {
  const [rows] = await pool.query(
    "SELECT pc_cab FROM tpettycash_hdr WHERE pc_nomor = ?",
    [nomor],
  );
  if (rows.length === 0) throw new Error("Data tidak ditemukan");
  if (user.cabang !== "KDC" && user.cabang !== rows[0].pc_cab) {
    throw errorForbidden(
      `Anda tidak berhak mengakses dokumen milik cabang ${rows[0].pc_cab}.`,
    );
  }
};

// Validasi per baris: kategori wajib sah, dan baris kategori Pengiriman wajib
// mereferensikan invoice atau mutasi kirim milik cabang user.
// Dicek sebelum ada yang ditulis ke DB / dipindah file.
const validateReferensiPengiriman = async (conn, details, cabang) => {
  for (let i = 0; i < details.length; i++) {
    const item = details[i];
    const baris = i + 1;

    if (!KATEGORI_VALID.includes(item.kategori)) {
      throw new Error(`Baris ${baris}: kategori biaya wajib dipilih.`);
    }
    if (!isKategoriPengiriman(item.kategori)) continue;

    const nomorRef = String(item.refNomor || "").trim();
    if (!item.refJenis || !nomorRef) {
      throw new Error(
        `Baris ${baris}: kategori Pengiriman wajib mereferensikan nomor invoice atau mutasi kirim.`,
      );
    }

    let sql;
    if (item.refJenis === "INVOICE") {
      sql =
        "SELECT 1 FROM tinv_hdr WHERE inv_nomor = ? AND inv_cab = ? AND inv_sts_pro <> 2 LIMIT 1";
    } else if (item.refJenis === "MUTASI_TERIMA") {
      sql =
        "SELECT 1 FROM tmst_hdr WHERE mst_nomor = ? AND mst_cab = ? LIMIT 1";
    } else if (item.refJenis === "MUTASI_KIRIM") {
      // Legacy: dokumen lama yang sudah mereferensikan mutasi kirim tetap bisa disimpan ulang
      sql =
        "SELECT 1 FROM tmsk_hdr WHERE msk_nomor = ? AND msk_cab = ? LIMIT 1";
    } else {
      throw new Error(`Baris ${baris}: jenis referensi tidak valid.`);
    }

    const [rows] = await conn.query(sql, [nomorRef, cabang]);
    if (rows.length === 0) {
      throw new Error(
        `Baris ${baris}: ${nomorRef} tidak ditemukan di cabang ${cabang}.`,
      );
    }
  }
};

const saveData = async (data, files, user) => {
  const { header, details, isEditMode } = data;

  const parsedHeader = JSON.parse(header);
  const parsedDetails = JSON.parse(details);

  // FormData mengirim boolean sebagai string; "false" bernilai truthy kalau tidak dinormalisasi
  const isEdit = String(isEditMode) === "true" && !!parsedHeader.nomor;

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    let nomor = isEdit ? parsedHeader.nomor : "";
    let modalTersimpan = 0;

    // Mode edit: dokumen harus milik cabang user (tidak ada pengecualian KDC,
    // karena saldo dihitung dari cabang user yang menyimpan)
    if (isEdit) {
      const [existing] = await connection.query(
        "SELECT pc_cab, pc_modal, pc_status FROM tpettycash_hdr WHERE pc_nomor = ? FOR UPDATE",
        [nomor],
      );
      if (existing.length === 0) {
        throw new Error("Laporan Petty Cash tidak ditemukan.");
      }
      if (existing[0].pc_cab !== user.cabang) {
        throw errorForbidden(
          `Anda tidak berhak mengubah laporan milik cabang ${existing[0].pc_cab}.`,
        );
      }
      const status = existing[0].pc_status || "DRAFT";
      if (!STATUS_BISA_DIUBAH.includes(status)) {
        throw new Error(`Laporan berstatus ${status}, tidak bisa diubah.`);
      }
      modalTersimpan = parseFloat(existing[0].pc_modal || 0);
    }

    await validateReferensiPengiriman(connection, parsedDetails, user.cabang);

    // Hitung saldo dengan MENGABAIKAN mutasi dokumen ini
    let saldoBerjalan = await getCurrentSaldo(user.cabang, nomor, connection);

    // Hormati override limit manual di database saat Edit
    if (isEdit && modalTersimpan > saldoBerjalan) {
      saldoBerjalan = modalTersimpan;
    }

    // Total dihitung dari detail di server, bukan dari angka kiriman client
    if (!Array.isArray(parsedDetails) || parsedDetails.length === 0) {
      throw new Error("Minimal harus ada 1 transaksi pengeluaran.");
    }
    let nominalTerpakai = 0;
    parsedDetails.forEach((item, i) => {
      const nominal = Number(item.nominal);
      if (!Number.isFinite(nominal) || nominal <= 0) {
        throw new Error(`Baris ${i + 1}: nominal harus lebih dari 0.`);
      }
      nominalTerpakai += nominal;
    });

    const sisaSaldoSetelahIni = saldoBerjalan - nominalTerpakai;
    if (sisaSaldoSetelahIni < 0) {
      throw new Error(
        "Saldo PC tidak boleh minus! Total pengeluaran melebihi Modal.",
      );
    }

    const [sesiRows] = await connection.query(
      "SELECT sesi_id FROM tkasir_sesi WHERE cabang = ? AND status IN ('OPEN', 'PAUSED') ORDER BY waktu_buka DESC LIMIT 1",
      [user.cabang],
    );
    const activeSesiId = sesiRows.length > 0 ? sesiRows[0].sesi_id : null;

    if (!isEdit) {
      nomor = await generateNomor(user.cabang, connection);
      const idrecHdr = generateIdRec(user.cabang, "PCH");

      const sqlHdr = `
        INSERT INTO tpettycash_hdr (
          pc_idrec, pc_nomor, pc_tanggal, pc_cab, pc_sesi_id, pc_modal, 
          pc_total_terpakai, pc_saldo, pc_status, pc_ket, user_create, date_create
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, NOW())`;

      await connection.query(sqlHdr, [
        idrecHdr,
        nomor,
        parsedHeader.tanggal,
        user.cabang,
        activeSesiId,
        saldoBerjalan,
        nominalTerpakai,
        sisaSaldoSetelahIni,
        parsedHeader.keterangan,
        user.kode,
      ]);

      await connection.query(
        `INSERT INTO tpettycash_mutasi (mut_cabang, mut_tanggal, mut_nomor_bukti, mut_tipe, mut_nominal, mut_keterangan) VALUES (?, ?, ?, 'KREDIT', ?, ?)`,
        [
          user.cabang,
          parsedHeader.tanggal,
          nomor,
          nominalTerpakai,
          parsedHeader.keterangan || "Pengeluaran PC",
        ],
      );
    } else {
      const sqlHdr = `UPDATE tpettycash_hdr SET pc_tanggal = ?, pc_modal = ?, pc_total_terpakai = ?, pc_saldo = ?, pc_ket = ?, user_modified = ?, date_modified = NOW() WHERE pc_nomor = ?`;
      await connection.query(sqlHdr, [
        parsedHeader.tanggal,
        saldoBerjalan,
        nominalTerpakai,
        sisaSaldoSetelahIni,
        parsedHeader.keterangan,
        user.kode,
        nomor,
      ]);

      await connection.query("DELETE FROM tpettycash_dtl WHERE pcd_nomor = ?", [
        nomor,
      ]);

      await connection.query(
        "UPDATE tpettycash_mutasi SET mut_nominal = ?, mut_tanggal = ?, mut_keterangan = ? WHERE mut_nomor_bukti = ? AND mut_tipe = 'KREDIT'",
        [
          nominalTerpakai,
          parsedHeader.tanggal,
          parsedHeader.keterangan || "Pengeluaran PC",
          nomor,
        ],
      );
    }

    const finalDir = path.join(process.cwd(), "public/uploads/pettycash");
    if (!fs.existsSync(finalDir)) {
      fs.mkdirSync(finalDir, { recursive: true });
    }

    let urut = 1;
    for (const item of parsedDetails) {
      let fileNames = item.existingFiles || [];

      const prefixKey = `file_${item.index}_`;
      const newFiles = files
        ? files.filter((f) => f.fieldname.startsWith(prefixKey))
        : [];

      for (const uploadedFile of newFiles) {
        const ext = path.extname(uploadedFile.originalname);
        const finalFileName = `NOTA-${Date.now()}-${Math.round(Math.random() * 1e9)}${ext}`;
        const finalPath = path.join(finalDir, finalFileName);

        if (fs.existsSync(uploadedFile.path)) {
          fs.renameSync(uploadedFile.path, finalPath);
          fileNames.push(finalFileName);
        }
      }

      const finalFilesString =
        fileNames.length > 0 ? fileNames.join(",") : null;

      // Referensi hanya disimpan untuk kategori Pengiriman
      const pengiriman = isKategoriPengiriman(item.kategori);
      const refJenis = pengiriman ? item.refJenis : null;
      const refNomor = pengiriman ? String(item.refNomor).trim() : null;

      const idrecDtl = generateIdRec(user.cabang, "PCD");
      const sqlDtl = `
        INSERT INTO tpettycash_dtl 
        (pcd_idrec, pcd_nomor, pcd_tanggal, pcd_pcv, pcd_keterangan, pcd_no_transaksi, pcd_ref_jenis, pcd_ref_nomor, pcd_kategori, pcd_nominal, pcd_file, pcd_nourut)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `;
      await connection.query(sqlDtl, [
        idrecDtl,
        nomor,
        item.tanggal,
        item.pcv,
        item.keterangan,
        item.no_transaksi || null,
        refJenis,
        refNomor,
        item.kategori,
        item.nominal,
        finalFilesString,
        urut,
      ]);
      urut++;
    }

    await connection.commit();
    return { message: "Laporan Petty Cash berhasil disimpan.", nomor };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getDetail = async (nomor) => {
  const [headerRows] = await pool.query(
    "SELECT * FROM tpettycash_hdr WHERE pc_nomor = ?",
    [nomor],
  );
  if (headerRows.length === 0) throw new Error("Data tidak ditemukan");

  const headerData = headerRows[0];

  // [SETTING MODAL AWAL DISINI]
  const modalAwal = headerData.pc_cab === "K03" ? 500000 : 1000000;

  // ====================================================================
  // [SIHIR AUTO-HEAL] PENYEMBUHAN DATABASE OTOMATIS SAAT DIBUKA!
  // ====================================================================
  const querySaldo = `
    SELECT ? + 
      IFNULL(SUM(CASE WHEN mut_tipe = 'DEBET' THEN mut_nominal ELSE 0 END), 0) - 
      IFNULL(SUM(CASE WHEN mut_tipe = 'KREDIT' THEN mut_nominal ELSE 0 END), 0) AS saldo_murni
    FROM tpettycash_mutasi 
    WHERE mut_cabang = ? AND mut_nomor_bukti != ?
  `;

  // Masukkan modalAwal sebagai parameter pertama
  const [saldoRows] = await pool.query(querySaldo, [
    modalAwal,
    headerData.pc_cab,
    nomor,
  ]);
  let realModal = parseFloat(saldoRows[0].saldo_murni);

  // [PERBAIKAN KUNCI]: Hormati input manual dari database!
  // Jika pc_modal di database LEBIH BESAR dari perhitungan mutasi murni,
  // berarti ada limit store yang lebih besar / disuntik manual. Jangan ditimpa!
  const dbModal = parseFloat(headerData.pc_modal || 0);
  if (dbModal > realModal) {
    realModal = dbModal;
  }

  const [dtlRows] = await pool.query(
    "SELECT SUM(pcd_nominal) as total_terpakai FROM tpettycash_dtl WHERE pcd_nomor = ?",
    [nomor],
  );
  const totalTerpakai = parseFloat(dtlRows[0].total_terpakai || 0);
  const newSaldo = realModal - totalTerpakai;

  // Timpa nilai corrupt dengan nilai asli yang benar untuk dikirim ke layar
  headerData.pc_modal = realModal;
  headerData.pc_total_terpakai = totalTerpakai;
  headerData.pc_saldo = newSaldo;

  // JALANKAN UPDATE KE DATABASE!
  await pool.query(
    "UPDATE tpettycash_hdr SET pc_modal = ?, pc_total_terpakai = ?, pc_saldo = ? WHERE pc_nomor = ?",
    [realModal, totalTerpakai, newSaldo, nomor],
  );

  const [detailRows] = await pool.query(
    `SELECT 
      pcd_idrec,
      pcd_tanggal, 
      pcd_pcv, 
      pcd_kategori, 
      pcd_keterangan, 
      pcd_no_transaksi,
      pcd_ref_jenis,
      pcd_ref_nomor,
      pcd_nominal,
      pcd_nominal, 
      pcd_file 
    FROM tpettycash_dtl 
    WHERE pcd_nomor = ? 
    ORDER BY pcd_tanggal ASC, pcd_pcv ASC`,
    [nomor],
  );

  return { header: headerData, details: detailRows };
};

const approveClaim = async (nomor, userKode) => {
  const sql = `
    UPDATE tpettycash_hdr 
    SET pc_status = 'APPROVED', user_modified = ?, date_modified = NOW() 
    WHERE pc_nomor = ? AND pc_status = 'SUBMITTED'
  `;
  const [result] = await pool.query(sql, [userKode, nomor]);
  if (result.affectedRows === 0)
    throw new Error(
      "Gagal Approve. Data tidak ditemukan atau status bukan SUBMITTED.",
    );
  return { message: `Klaim ${nomor} telah disetujui.` };
};

const rejectClaim = async (nomor, userKode, alasan) => {
  const sql = `
    UPDATE tpettycash_hdr 
    SET pc_status = 'REJECTED', pc_ket_finance = ?, user_modified = ?, date_modified = NOW() 
    WHERE pc_nomor = ? AND pc_status = 'SUBMITTED'
  `;
  const [result] = await pool.query(sql, [alasan, userKode, nomor]);
  if (result.affectedRows === 0)
    throw new Error(
      "Gagal Reject. Data tidak ditemukan atau status bukan SUBMITTED.",
    );
  return { message: `Klaim ${nomor} telah ditolak.` };
};

const getPrintData = async (nomor) => {
  const query = `
    SELECT 
      h.pc_nomor, 
      h.pc_tanggal, 
      h.pc_cab,
      h.pc_ket,
      h.pc_modal,
      h.pc_total_terpakai,
      h.pc_saldo,
      h.pc_status,
      h.user_create,
      DATE_FORMAT(h.date_create, '%d-%m-%Y %H:%i:%s') AS created,
      g.gdg_nama,
      g.gdg_inv_nama,
      g.gdg_inv_alamat,
      g.gdg_inv_kota,
      g.gdg_inv_telp,
      d.pcd_tanggal,
      d.pcd_pcv,
      d.pcd_kategori,
      d.pcd_keterangan,
      d.pcd_nominal,
      d.pcd_file
    FROM tpettycash_hdr h
    LEFT JOIN tpettycash_dtl d ON d.pcd_nomor = h.pc_nomor
    LEFT JOIN tgudang g ON g.gdg_kode = h.pc_cab
    WHERE h.pc_nomor = ?;
  `;

  const [rows] = await pool.query(query, [nomor]);
  if (rows.length === 0) throw new Error("Data klaim tidak ditemukan.");

  const header = {
    nomor: rows[0].pc_nomor,
    tanggal: rows[0].pc_tanggal,
    cabang: rows[0].pc_cab,
    namaCabang: rows[0].gdg_nama,
    keterangan: rows[0].pc_ket,
    modal: rows[0].pc_modal,
    terpakai: rows[0].pc_total_terpakai,
    saldo: rows[0].pc_saldo,
    status: rows[0].pc_status,
    created: rows[0].created,
    user_create: rows[0].user_create,
    // Info Perusahaan dari Cabang terkait
    perush_nama: rows[0].gdg_inv_nama || "PT. KAOSAN JAYA ABADI",
    perush_alamat: `${rows[0].gdg_inv_alamat || ""}, ${rows[0].gdg_inv_kota || ""}`,
    perush_telp: rows[0].gdg_inv_telp,
  };

  const details = rows
    .filter((r) => r.pcd_pcv)
    .map((r) => ({
      tanggal: r.pcd_tanggal,
      pcv: r.pcd_pcv,
      kategori: r.pcd_kategori,
      keterangan: r.pcd_keterangan,
      nominal: r.pcd_nominal,
      file: r.pcd_file,
    }));

  return { header, details };
};

// Lookup referensi untuk kategori Pengiriman: terkunci ke cabang user.
// Modal memfilter di sisi client, jadi dibatasi 500 data terbaru.
const lookupInvoice = async (cabang) => {
  const [rows] = await pool.query(
    `SELECT h.inv_nomor AS Nomor, h.inv_tanggal AS Tanggal, h.inv_nomor_so AS NomorSo,
            h.inv_cus_kode AS KdCus, c.cus_nama AS Customer
     FROM tinv_hdr h
     LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
     WHERE h.inv_cab = ? AND h.inv_sts_pro <> 2
     ORDER BY h.inv_tanggal DESC, h.inv_nomor DESC
     LIMIT 500`,
    [cabang],
  );
  return rows;
};

const lookupMutasiTerima = async (cabang) => {
  const [rows] = await pool.query(
    `SELECT t.mst_nomor AS nomor, t.mst_tanggal AS tanggal,
            h.msk_nomor AS nomorKirim, h.msk_cab AS storeAsal,
            g.gdg_nama AS namaStoreAsal, h.msk_ket AS keterangan
     FROM tmst_hdr t
     INNER JOIN tmsk_hdr h ON h.msk_noterima = t.mst_nomor
     LEFT JOIN tgudang g ON g.gdg_kode = h.msk_cab
     WHERE t.mst_cab = ?
     ORDER BY t.mst_tanggal DESC, t.mst_nomor DESC
     LIMIT 500`,
    [cabang],
  );
  return rows;
};

module.exports = {
  saveData,
  getDetail,
  approveClaim,
  rejectClaim,
  getPrintData,
  getCurrentSaldo,
  assertAksesDokumen,
  lookupInvoice,
  lookupMutasiTerima,
};
