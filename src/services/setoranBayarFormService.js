const pool = require("../config/database");
const { format } = require("date-fns");

const generateNewShNumber = async (cabang, tanggal) => {
  const date = new Date(tanggal);
  const prefix = `${cabang}.STR.${format(date, "yyMM")}.`;
  const query = `
    SELECT IFNULL(MAX(RIGHT(sh_nomor, 4)), 0) + 1 AS next_num
    FROM tsetor_hdr 
    WHERE sh_nomor LIKE ?;
    `;
  const [rows] = await pool.query(query, [`${prefix}%`]);
  const nextNumber = rows[0].next_num.toString().padStart(4, "0");
  return `${prefix}${nextNumber}`;
};

/**
 * Menghitung nilai minimal DP 30% dari total sebuah SO.
 * Diadaptasi dari fungsi getmindp di Delphi.
 */
const calculateMinDp = async (nomorSo) => {
  if (!nomorSo) return 0;

  // --- 1. Hitung total nominal SO (bruto - diskon + ppn + biaya kirim) ---
  const queryTotal = `
    SELECT 
        ROUND(
            SUM(dd.sod_jumlah * (dd.sod_harga - dd.sod_diskon)) 
            - hh.so_disc 
            + (hh.so_ppn / 100 * (SUM(dd.sod_jumlah * (dd.sod_harga - dd.sod_diskon)) - hh.so_disc)) 
            + hh.so_bkrm
        ) AS nominal
    FROM tso_dtl dd
    LEFT JOIN tso_hdr hh ON hh.so_nomor = dd.sod_so_nomor
    WHERE hh.so_nomor = ?
    GROUP BY hh.so_nomor;
  `;

  const [totalRows] = await pool.query(queryTotal, [nomorSo]);
  const nominal = totalRows.length > 0 ? Number(totalRows[0].nominal) : 0;
  if (!nominal) return 0;

  // --- 2. Deteksi apakah SO punya Custom Order atau DTF ---
  const queryFlags = `
    SELECT 
      SUM(CASE WHEN dd.sod_custom = 'Y' THEN 1 ELSE 0 END) AS hasCustom,
      SUM(CASE WHEN IFNULL(dd.sod_sd_nomor, '') <> '' THEN 1 ELSE 0 END) AS hasDtf
    FROM tso_dtl dd
    WHERE dd.sod_so_nomor = ?;
  `;

  const [flagRows] = await pool.query(queryFlags, [nomorSo]);
  const hasCustom = Number(flagRows[0].hasCustom || 0) > 0;
  const hasDtf = Number(flagRows[0].hasDtf || 0) > 0;

  const containsCustomOrDtf = hasCustom || hasDtf;

  // --- 3. Tentukan persentase DP ---
  const percent = containsCustomOrDtf ? 0.5 : 0.3;

  // --- 4. Kembalikan minimal DP ---
  return percent * nominal;
};

// Cabang yang boleh menambah nomor invoice pada setoran yang sudah diposting Finance.
const CABANG_BOLEH_TAMBAH_INVOICE_TERPOSTING = ["KPR"];

const tambahInvoiceSetoranTerposting = async (
  connection,
  nomor,
  items,
  user,
) => {
  const [hdrRows] = await connection.query(
    `SELECT sh_nomor, sh_cus_kode, sh_cab, sh_jenis, sh_ket, sh_nominal
     FROM tsetor_hdr WHERE sh_nomor = ? FOR UPDATE`,
    [nomor],
  );
  if (hdrRows.length === 0) throw new Error("Data Setoran tidak ditemukan.");
  const setor = hdrRows[0];

  if (
    !CABANG_BOLEH_TAMBAH_INVOICE_TERPOSTING.includes(user.cabang) ||
    setor.sh_cab !== user.cabang
  ) {
    throw new Error("Pembayaran ini sudah di-Posting oleh Finance.");
  }

  const [existing] = await connection.query(
    `SELECT sd_inv, sd_bayar, sd_nourut FROM tsetor_dtl WHERE sd_sh_nomor = ?`,
    [nomor],
  );
  const invoiceLama = new Set(existing.map((r) => r.sd_inv));
  const totalLama = existing.reduce(
    (sum, r) => sum + Number(r.sd_bayar || 0),
    0,
  );
  const nourutMax = existing.reduce(
    (max, r) => Math.max(max, Number(r.sd_nourut || 0)),
    0,
  );

  const baru = (items || []).filter(
    (i) => i.invoice && Number(i.bayar || 0) > 0 && !invoiceLama.has(i.invoice),
  );
  if (baru.length === 0) {
    throw new Error(
      "Tidak ada invoice baru yang ditambahkan. Isi nominal Bayar pada invoice baru.",
    );
  }
  if (new Set(baru.map((i) => i.invoice)).size !== baru.length) {
    throw new Error("Ada nomor invoice yang dobel di daftar.");
  }

  const totalBaru = baru.reduce((sum, i) => sum + Number(i.bayar), 0);
  if (totalLama + totalBaru > Number(setor.sh_nominal)) {
    const fmt = (n) => new Intl.NumberFormat("id-ID").format(n);
    throw new Error(
      `Total alokasi (Rp ${fmt(totalLama + totalBaru)}) melebihi nominal setoran (Rp ${fmt(setor.sh_nominal)}).`,
    );
  }

  let uraian = "Pembayaran GIRO";
  if (Number(setor.sh_jenis) === 0) uraian = "Pembayaran TUNAI";
  else if (Number(setor.sh_jenis) === 1)
    uraian = String(setor.sh_ket || "")
      .toUpperCase()
      .includes("PEMBAYARAN QRIS")
      ? "Pembayaran QRIS"
      : "Pembayaran TRANSFER";

  const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");
  const idrec = `${user.cabang}SH${timestamp}`;
  const detailValues = [];
  const piutangValues = [];

  for (let idx = 0; idx < baru.length; idx++) {
    const item = baru[idx];
    const bayar = Number(item.bayar);

    if (!String(item.invoice).includes("INV")) {
      throw new Error(
        `${item.invoice}: pada setoran terposting hanya invoice (INV) yang bisa ditambahkan.`,
      );
    }

    const [invRows] = await connection.query(
      `SELECT h.ph_nomor,
              (h.ph_nominal - IFNULL((SELECT SUM(d.pd_kredit) FROM tpiutang_dtl d WHERE d.pd_ph_nomor = h.ph_nomor), 0)) AS sisa
       FROM tpiutang_hdr h
       WHERE h.ph_inv_nomor = ? AND h.ph_cus_kode = ? AND h.ph_cab = ?
       FOR UPDATE`,
      [item.invoice, setor.sh_cus_kode, setor.sh_cab],
    );
    if (invRows.length === 0) {
      throw new Error(
        `Invoice ${item.invoice} tidak ditemukan untuk customer setoran ini.`,
      );
    }
    if (bayar > Number(invRows[0].sisa)) {
      throw new Error(
        `Bayar invoice ${item.invoice} melebihi sisa piutang (Rp ${new Intl.NumberFormat("id-ID").format(invRows[0].sisa)}).`,
      );
    }

    const tglBayar = item.tglBayar || format(new Date(), "yyyy-MM-dd");
    const angsurId = `${user.cabang}SD${timestamp}${idx}`;

    detailValues.push([
      idrec,
      nomor,
      tglBayar,
      item.invoice,
      bayar,
      item.keterangan || "",
      angsurId,
      nourutMax + idx + 1,
    ]);
    piutangValues.push([
      invRows[0].ph_nomor,
      tglBayar,
      uraian,
      bayar,
      nomor,
      angsurId,
      "N",
    ]);
  }

  await connection.query(
    `INSERT INTO tsetor_dtl (sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut) VALUES ?;`,
    [detailValues],
  );
  await connection.query(
    `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur, pd_bk) VALUES ?;`,
    [piutangValues],
  );
  await connection.query(
    `UPDATE tsetor_hdr SET user_modified = ?, date_modified = NOW() WHERE sh_nomor = ?`,
    [user.kode, nomor],
  );
};

const saveData = async (payload, user) => {
  const { header, items, isNew } = payload;

  // --- VALIDASI TANGGAL SERVER ---
  const serverDate = format(new Date(), "yyyy-MM-dd");
  const inputDate = format(new Date(header.tanggal), "yyyy-MM-dd");

  if (inputDate !== serverDate && isNew) {
    throw new Error(
      `Gagal Simpan: Tanggal Setoran (${inputDate}) tidak sesuai dengan tanggal server (${serverDate}).`,
    );
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // Setoran yang sudah diposting Finance: jalur terbatas (tambah invoice saja).
    if (!isNew) {
      const [postedRows] = await connection.query(
        `SELECT COUNT(*) AS jml FROM finance.tjurnal WHERE jur_nomor = ?`,
        [header.nomor],
      );
      if (Number(postedRows[0].jml) > 0) {
        await tambahInvoiceSetoranTerposting(
          connection,
          header.nomor,
          items,
          user,
        );
        await connection.commit();
        return {
          message: `Invoice berhasil ditambahkan ke setoran ${header.nomor}.`,
          nomor: header.nomor,
        };
      }
    }

    // =========================================================
    // [BARU] AMBIL SESI KASIR AKTIF
    // =========================================================
    const [sesiRows] = await connection.query(
      "SELECT sesi_id FROM tkasir_sesi WHERE cabang = ? AND status IN ('OPEN', 'PAUSED') ORDER BY waktu_buka DESC LIMIT 1",
      [user.cabang],
    );
    const activeSesiId = sesiRows.length > 0 ? sesiRows[0].sesi_id : null;
    // =========================================================

    // --- VALIDASI ---
    if (!header.customer?.kode && !isNew)
      throw new Error("Customer harus diisi.");
    if (!header.nominal) throw new Error("Nominal setoran harus diisi.");
    if (["TRANSFER", "QRIS"].includes(header.jenisSetor) && !header.akun?.kode)
      throw new Error("Akun bank / QRIS harus diisi.");
    if (header.jenisSetor === "GIRO" && !header.nomorGiro)
      throw new Error("No. Giro harus diisi.");
    if (header.sisa < 0)
      throw new Error("Sisa pembayaran minus. Cek kembali alokasi pembayaran.");

    if (header.nomorSo) {
      const minDp = await calculateMinDp(header.nomorSo);
      if (header.nominal < minDp) {
        const formattedMinDp = new Intl.NumberFormat("id-ID").format(minDp);
        throw new Error(
          `Setoran DP SO ${header.nomorSo} tidak boleh kurang dari Rp ${formattedMinDp}`,
        );
      }
    }

    let shNomor = header.nomor;
    const timestamp = format(new Date(), "yyyyMMddHHmmssSSS");
    const idrec = `${user.cabang}SH${timestamp}`;

    // MAPPING JENIS SETORAN
    // QRIS di-set ke 1, tapi nanti kita manipulasi di keterangan agar terbaca "PEMBAYARAN QRIS"
    const jenisMap = { TUNAI: 0, TRANSFER: 1, GIRO: 2, QRIS: 1 };

    let finalKeterangan = header.keterangan || "";
    if (
      header.jenisSetor === "QRIS" &&
      !finalKeterangan.toUpperCase().includes("PEMBAYARAN QRIS")
    ) {
      finalKeterangan = finalKeterangan
        ? `PEMBAYARAN QRIS | ${finalKeterangan}`
        : "PEMBAYARAN QRIS";
    }

    const safeDate = (val) =>
      val === "" || val === undefined || val === null ? null : val;

    // [BARU] Paksa null-kan field yang tidak relevan dengan jenis setoran,
    // apapun yang dikirim frontend (guard terakhir di backend, bukan cuma
    // mengandalkan form frontend selalu bersih reset field saat ganti jenis).
    const isTransferLike = ["TRANSFER", "QRIS"].includes(header.jenisSetor);
    const isGiro = header.jenisSetor === "GIRO";

    const akunKode = isTransferLike ? header.akun?.kode || null : null;
    const akunRekening = isTransferLike ? header.akun?.rekening || null : null;
    const tglTransfer = isTransferLike
      ? safeDate(header.tanggalTransfer)
      : null;
    const nomorGiro = isGiro ? header.nomorGiro || null : null;
    const tglGiro = isGiro ? safeDate(header.tanggalGiro) : null;
    const tglTempoGiro = isGiro ? safeDate(header.tanggalJatuhTempo) : null;

    if (isNew) {
      // ===== MODE BARU (INSERT) =====
      shNomor = await generateNewShNumber(user.cabang, header.tanggal);

      const headerSql = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal,
          sh_akun, sh_norek, sh_tgltransfer, sh_giro, sh_tglgiro, sh_tempogiro,
          sh_ket, sh_so_nomor, sh_cab, sh_sesi_id, user_create, date_create
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW());
      `;

      await connection.query(headerSql, [
        idrec,
        shNomor,
        header.customer.kode,
        header.tanggal,
        jenisMap[header.jenisSetor],
        header.nominal,
        akunKode,
        akunRekening,
        tglTransfer,
        nomorGiro,
        tglGiro,
        tglTempoGiro,
        finalKeterangan,
        header.nomorSo || "",
        user.cabang,
        activeSesiId,
        user.kode,
      ]);

      if (header.nomorSo) {
        await connection.query(
          `UPDATE tsetor_hdr SET sh_so_nomor = ? WHERE sh_nomor = ?`,
          [header.nomorSo, shNomor],
        );
      }
    } else {
      // ===== MODE EDIT (UPDATE & CLEANUP) =====

      // Update Header
      const updateHeaderSql = `
        UPDATE tsetor_hdr SET 
          sh_jenis = ?, sh_nominal = ?, sh_akun = ?, sh_norek = ?, sh_tgltransfer = ?, 
          sh_giro = ?, sh_tglgiro = ?, sh_tempogiro = ?, sh_ket = ?, user_modified = ?, date_modified = NOW()
        WHERE sh_nomor = ?
      `;
      await connection.query(updateHeaderSql, [
        jenisMap[header.jenisSetor],
        header.nominal,
        akunKode,
        akunRekening,
        tglTransfer,
        nomorGiro,
        tglGiro,
        tglTempoGiro,
        finalKeterangan,
        user.kode,
        shNomor,
      ]);

      // CLEANUP 1: Hapus Setoran DTL lama (Kecuali DP LINK)
      await connection.query(
        `DELETE FROM tsetor_dtl WHERE sd_sh_nomor = ? AND sd_ket NOT LIKE 'DP LINK DARI INV'`,
        [shNomor],
      );

      // CLEANUP 2: Hapus Piutang DTL lama
      // Penting: Hapus berdasarkan referensi Setor (pd_ket = sh_nomor) ATAU uraian lama
      await connection.query(`DELETE FROM tpiutang_dtl WHERE pd_ket = ?`, [
        shNomor,
      ]);
    }

    // --- INSERT DETAIL BARU ---
    const validItems = items.filter(
      (item) => item.invoice && (item.bayar || 0) > 0,
    );

    if (validItems.length > 0) {
      const detailSql = `INSERT INTO tsetor_dtl (sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut) VALUES ?;`;
      const piutangDetailSql = `INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur, pd_bk) VALUES ?;`;

      const detailValues = [];
      const piutangValues = [];

      validItems.forEach((item, index) => {
        const angsurId = `${user.cabang}SD${format(new Date(), "yyyyMMddHHmmssSSS")}${index}`;

        // Push ke tsetor_dtl
        detailValues.push([
          idrec,
          shNomor,
          item.tglBayar,
          item.invoice,
          item.bayar,
          item.keterangan,
          angsurId,
          index + 1,
        ]);

        // Push ke tpiutang_dtl
        const uraian =
          header.jenisSetor === "QRIS"
            ? "Pembayaran QRIS"
            : `Pembayaran ${header.jenisSetor}`;

        if (item.invoice.includes("INV")) {
          // Pelunasan Invoice Biasa
          piutangValues.push([
            `${header.customer.kode}${item.invoice}`,
            item.tglBayar,
            uraian,
            item.bayar,
            shNomor,
            angsurId,
            "N",
          ]);
        } else if (item.invoice.includes(".BK")) {
          // Pelunasan Biaya Kirim
          piutangValues.push([
            item.invoice,
            item.tglBayar,
            `Pembayaran BK ${header.jenisSetor}`,
            item.bayar,
            shNomor,
            angsurId,
            "Y",
          ]);
        }
      });

      if (detailValues.length > 0)
        await connection.query(detailSql, [detailValues]);
      if (piutangValues.length > 0)
        await connection.query(piutangDetailSql, [piutangValues]);
    }

    // Aktivasi SO Jika Memenuhi DP
    if (header.nomorSo) {
      await activateSoIfDpEnough(connection, header.nomorSo, shNomor, user);
    }

    await connection.commit();
    return { message: `Setoran ${shNomor} berhasil disimpan.`, nomor: shNomor };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const searchUnpaidInvoices = async (
  term,
  page,
  itemsPerPage,
  customerKode,
  user,
) => {
  const offset = (page - 1) * itemsPerPage;
  const searchTerm = `%${term || ""}%`;

  const subQuery = `
    SELECT 
        h.ph_inv_nomor AS invoice,
        h.ph_tanggal AS tanggal,
        h.ph_top AS top,
        DATE_ADD(h.ph_tanggal, INTERVAL h.ph_top DAY) as jatuhTempo,
        h.ph_nominal AS nominal,
        IFNULL((SELECT SUM(d.pd_kredit) FROM tpiutang_dtl d WHERE d.pd_ph_nomor = h.ph_nomor), 0) AS terbayar
    FROM tpiutang_hdr h
    WHERE h.ph_cus_kode = ? AND h.ph_cab = ?
    `;
  const baseFrom = `FROM (${subQuery}) AS x`;
  const whereClause = `WHERE (x.nominal - x.terbayar) > 0 AND x.invoice LIKE ?`;

  const countQuery = `SELECT COUNT(*) as total ${baseFrom} ${whereClause}`;
  const [countRows] = await pool.query(countQuery, [
    customerKode,
    user.cabang,
    searchTerm,
  ]);
  const total = countRows[0].total;

  const dataQuery = `
    SELECT x.*, (x.nominal - x.terbayar) as sisa
    ${baseFrom} ${whereClause}
    ORDER BY x.tanggal DESC
    LIMIT ? OFFSET ?;
    `;
  const [items] = await pool.query(dataQuery, [
    customerKode,
    user.cabang,
    searchTerm,
    itemsPerPage,
    offset,
  ]);
  return { items, total };
};

const loadForEdit = async (nomor, user) => {
  // 1. Ambil data header
  const headerQuery = `
    SELECT 
        h.sh_nomor AS nomor,
        h.sh_tanggal AS tanggal,
        h.sh_cus_kode AS customer_kode,
        c.cus_nama AS customer_nama,
        c.cus_alamat AS customer_alamat,
        c.cus_kota AS customer_kota,
        c.cus_telp AS customer_telp,
        CASE 
            WHEN h.sh_jenis = 0 THEN "TUNAI"
            WHEN h.sh_jenis = 1 AND UPPER(h.sh_ket) LIKE "%PEMBAYARAN QRIS%" THEN "QRIS"
            WHEN h.sh_jenis = 1 THEN "TRANSFER"
            ELSE "GIRO"
        END AS jenisSetor,
        h.sh_nominal AS nominal,
        h.sh_ket AS keterangan,
        h.sh_akun AS akun_kode,
        r.rek_nama AS akun_nama,
        r.rek_rekening AS akun_rekening,
        h.sh_tgltransfer AS tanggalTransfer,
        h.sh_giro AS nomorGiro,
        h.sh_tglgiro AS tanggalGiro,
        h.sh_tempogiro AS tanggalJatuhTempo,
        h.sh_so_nomor AS nomorSo,
        (SELECT COUNT(*) FROM finance.tjurnal WHERE jur_nomor = h.sh_nomor) > 0 AS isPosted
    FROM tsetor_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.sh_cus_kode
    LEFT JOIN finance.trekening r ON r.rek_kode = h.sh_akun
    WHERE h.sh_nomor = ? AND h.sh_cab = ?;
    `;
  const [headerRows] = await pool.query(headerQuery, [nomor, user.cabang]);
  if (headerRows.length === 0)
    throw new Error(
      "Data Setoran tidak ditemukan atau bukan milik cabang Anda.",
    );

  // 2. Ambil data detail
  const itemsQuery = `
    SELECT 
        d.sd_inv AS invoice,
        d.sd_tanggal AS tglBayar,
        p.ph_tanggal AS tanggal,
        p.ph_top AS top,
        DATE_ADD(p.ph_tanggal, INTERVAL p.ph_top DAY) as jatuhTempo,
        p.ph_nominal AS nominal,
        IFNULL((SELECT SUM(pd.pd_kredit) FROM tpiutang_dtl pd WHERE pd.pd_ph_nomor = p.ph_nomor), 0) AS terbayar,
        (p.ph_nominal - IFNULL((SELECT SUM(pd.pd_kredit) FROM tpiutang_dtl pd WHERE pd.pd_ph_nomor = p.ph_nomor), 0)) AS sisa,
        d.sd_bayar AS bayar,
        d.sd_angsur AS angsur,
        d.sd_ket AS keterangan
    FROM tsetor_dtl d
    LEFT JOIN tpiutang_hdr p ON p.ph_inv_nomor = d.sd_inv
    WHERE d.sd_sh_nomor = ?;
    `;
  const [items] = await pool.query(itemsQuery, [nomor]);

  return { header: headerRows[0], items };
};

/**
 * Mengubah angka menjadi format teks Rupiah.
 * Contoh: 12345 -> "dua belas ribu tiga ratus empat puluh lima"
 */
function terbilang(n) {
  if (n === null || n === undefined || isNaN(n)) return "Nol";
  n = Math.floor(Math.abs(n));

  const ang = [
    "",
    "satu",
    "dua",
    "tiga",
    "empat",
    "lima",
    "enam",
    "tujuh",
    "delapan",
    "sembilan",
    "sepuluh",
    "sebelas",
  ];

  const terbilangRecursive = (num) => {
    if (num < 12) return ang[num];
    if (num < 20) return terbilangRecursive(num - 10) + " belas";
    if (num < 100)
      return (
        (ang[Math.floor(num / 10)] || "") +
        " puluh " +
        terbilangRecursive(num % 10)
      );
    if (num < 200) return "seratus " + terbilangRecursive(num - 100);
    if (num < 1000)
      return (
        terbilangRecursive(Math.floor(num / 100)) +
        " ratus " +
        terbilangRecursive(num % 100)
      );
    if (num < 2000) return "seribu " + terbilangRecursive(num - 1000);
    if (num < 1000000)
      return (
        terbilangRecursive(Math.floor(num / 1000)) +
        " ribu " +
        terbilangRecursive(num % 1000)
      );
    if (num < 1000000000)
      return (
        terbilangRecursive(Math.floor(num / 1000000)) +
        " juta " +
        terbilangRecursive(n % 1000000)
      );
    return "angka terlalu besar";
  };

  return terbilangRecursive(n).replace(/\s+/g, " ").trim();
}

const capitalize = (s) =>
  s ? s.charAt(0).toUpperCase() + s.slice(1).toLowerCase() : "";

const getPrintData = async (nomor) => {
  // 1. Query untuk mengambil data header
  const headerQuery = `
    SELECT 
        h.sh_nomor, h.sh_tanggal, h.sh_nominal, h.sh_ket, h.sh_jenis,
        h.sh_akun, IFNULL(r.rek_nama, '') AS rek_nama, IFNULL(h.sh_norek, '') AS sh_norek, h.sh_tgltransfer,
        h.sh_giro, h.sh_tglgiro, h.sh_tempogiro,
        h.user_create, DATE_FORMAT(h.date_create, "%d-%m-%Y %T") AS created,
        c.cus_nama, c.cus_alamat, c.cus_kota, c.cus_telp,
        src.gdg_inv_nama AS perush_nama,
        src.gdg_inv_alamat AS perush_alamat,
        src.gdg_inv_telp AS perush_telp
    FROM tsetor_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.sh_cus_kode
    LEFT JOIN finance.trekening r ON r.rek_kode = h.sh_akun
    LEFT JOIN tgudang src ON src.gdg_kode = h.sh_cab
    WHERE h.sh_nomor = ?;
    `;
  const [headerRows] = await pool.query(headerQuery, [nomor]);
  if (headerRows.length === 0) {
    throw new Error("Data setoran tidak ditemukan.");
  }
  const header = headerRows[0];

  // Tambahkan 'terbilang' ke objek header, sama seperti di soForm
  const nominal = parseFloat(header.sh_nominal);
  if (!isNaN(nominal)) {
    header.terbilang = capitalize(terbilang(nominal)) + " Rupiah";
  } else {
    header.terbilang = "Nominal tidak valid";
  }

  // 2. Query untuk mengambil data detail
  const detailQuery = `
    SELECT 
      d.sd_inv,
      IFNULL(i.inv_nomor_so, h.sh_so_nomor) AS so,
      d.sd_bayar,
      d.sd_ket
    FROM tsetor_dtl d
    LEFT JOIN tinv_hdr i ON i.inv_nomor = d.sd_inv
    LEFT JOIN tsetor_hdr h ON h.sh_nomor = d.sd_sh_nomor
    WHERE d.sd_sh_nomor = ?
    ORDER BY d.sd_nourut;
  `;
  const [details] = await pool.query(detailQuery, [nomor]);

  // 3. Gabungkan header dan detail
  return { header, details };
};

const getExportDetails = async (filters) => {
  const { startDate, endDate, cabang } = filters;
  const query = `
    SELECT 
        h.sh_nomor AS 'Nomor Setoran',
        h.sh_tanggal AS 'Tanggal Setoran',
        c.cus_nama AS 'Customer',
        d.sd_tanggal AS 'Tgl Bayar',
        d.sd_inv AS 'Invoice',
        ph.ph_tanggal AS 'Tgl Invoice',
        d.sd_bayar AS 'Bayar',
        d.sd_ket AS 'Keterangan'
    FROM tsetor_hdr h
    JOIN tsetor_dtl d ON h.sh_nomor = d.sd_sh_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = h.sh_cus_kode
    LEFT JOIN tpiutang_dtl pd ON pd.pd_sd_angsur = d.sd_angsur AND d.sd_angsur <> ""
    LEFT JOIN tpiutang_hdr ph ON ph.ph_nomor = pd.pd_ph_nomor
    WHERE h.sh_cab = ?
        AND h.sh_tanggal BETWEEN ? AND ?
    ORDER BY h.sh_nomor, d.sd_nourut;
    `;
  const [rows] = await pool.query(query, [cabang, startDate, endDate]);
  return rows;
};

const searchSoForSetoran = async ({
  customer,
  cabang,
  term,
  page,
  itemsPerPage,
}) => {
  const offset = (page - 1) * itemsPerPage;
  const search = `%${term || ""}%`;

  const query = `
    SELECT 
      h.so_nomor AS Nomor,
      h.so_tanggal AS Tanggal,
      h.so_cus_kode AS KdCus,
      c.cus_nama AS Customer
    FROM tso_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    LEFT JOIN tinv_hdr i ON i.inv_nomor_so = h.so_nomor
    WHERE h.so_cus_kode = ?
      AND h.so_cab = ?
      AND i.inv_nomor_so IS NULL
      AND (h.so_nomor LIKE ? OR c.cus_nama LIKE ?)
    ORDER BY h.so_tanggal DESC
    LIMIT ? OFFSET ?
  `;

  const countQuery = `
    SELECT COUNT(*) AS total
    FROM tso_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    LEFT JOIN tinv_hdr i ON i.inv_nomor_so = h.so_nomor
    WHERE h.so_cus_kode = ?
      AND h.so_cab = ?
      AND i.inv_nomor_so IS NULL
      AND (h.so_nomor LIKE ? OR c.cus_nama LIKE ?)
  `;

  const [rows] = await pool.query(query, [
    customer,
    cabang,
    search,
    search,
    itemsPerPage,
    offset,
  ]);

  const [countRows] = await pool.query(countQuery, [
    customer,
    cabang,
    search,
    search,
  ]);

  return {
    items: rows,
    total: countRows[0].total,
  };
};

const getSoDetails = async (nomorSo, user) => {
  const connection = await pool.getConnection();
  try {
    // Ambil header SO
    const q = `
      SELECT so_nomor AS nomor, so_tanggal AS tanggal, so_cus_kode AS cus_kode,
             so_cus_level AS cus_level, so_cab AS cabang, so_aktif
      FROM tso_hdr
      WHERE so_nomor = ?
      LIMIT 1
    `;
    const [rows] = await connection.query(q, [nomorSo]);
    if (rows.length === 0) return null;
    const so = rows[0];

    // Ambil customer
    let customer = { kode: "", nama: "", alamat: "", kota: "", telp: "" };
    if (so.cus_kode) {
      const [crows] = await connection.query(
        `
        SELECT cus_kode, cus_nama, cus_alamat, cus_kota, cus_telp
        FROM tcustomer WHERE cus_kode = ?
      `,
        [so.cus_kode],
      );

      if (crows.length > 0) {
        customer = {
          kode: crows[0].cus_kode,
          nama: crows[0].cus_nama,
          alamat: crows[0].cus_alamat || "",
          kota: crows[0].cus_kota || "",
          telp: crows[0].cus_telp || "",
        };
      }
    }

    // --- CEK CUSTOM atau DTF ---
    const [customRows] = await connection.query(
      `SELECT COUNT(*) AS cnt FROM tso_dtl WHERE sod_so_nomor = ? AND sod_custom = 'Y'`,
      [nomorSo],
    );
    const containsCustom = customRows[0].cnt > 0;

    const [dtfRows] = await connection.query(
      `SELECT COUNT(*) AS cnt FROM tso_dtl WHERE sod_so_nomor = ? AND IFNULL(sod_sd_nomor,'') <> ''`,
      [nomorSo],
    );
    const containsDtf = dtfRows[0].cnt > 0;

    const containsCustomOrDtf = containsCustom || containsDtf;
    const minimalPercent = containsCustomOrDtf ? 50 : 30;

    // --- Hitung total nominal SO untuk DP
    const minimalDpTotal = await calculateMinDp(nomorSo); // Sudah 30% dari total SO
    const minimalDp = containsCustomOrDtf
      ? minimalDpTotal * (50 / 30)
      : minimalDpTotal;

    // --- Total DP yg sudah dibayar
    const [dpRows] = await connection.query(
      `
      SELECT IFNULL(SUM(sh_nominal), 0) AS totalDp
      FROM tsetor_hdr
      WHERE sh_so_nomor = ?
    `,
      [nomorSo],
    );

    const totalDp = Number(dpRows[0].totalDp || 0);

    // --- Kekurangan DP (yg harus dibayarkan)
    const sisaMinimalDp = Math.max(0, minimalDp - totalDp);

    // Cek apakah sudah menjadi invoice
    const [invRows] = await connection.query(
      `
      SELECT inv_nomor FROM tinv_hdr WHERE inv_nomor_so = ? LIMIT 1
    `,
      [nomorSo],
    );

    const isInvoiced = invRows.length > 0;

    return {
      nomor: so.nomor,
      tanggal: so.tanggal,
      customer,
      minimalDp, // Total DP mandatory
      minimalPercent, // 30 atau 50
      totalDp, // DP yang sudah dibayar
      sisaMinimalDp, // Kekurangan DP
      containsCustom,
      containsDtf,
      containsCustomOrDtf,
      isInvoiced,
      soAktif: so.so_aktif,
      cabang: so.cabang,
    };
  } finally {
    connection.release();
  }
};

const getInvoicesFromSo = async (nomorSo) => {
  const connection = await pool.getConnection();
  try {
    const q = `
      SELECT 
        h.inv_nomor AS invoice,
        h.inv_tanggal AS tanggal,
        h.inv_top AS top,
        DATE_ADD(h.inv_tanggal, INTERVAL h.inv_top DAY) AS jatuhTempo,
        h.inv_total AS nominal,
        IFNULL(h.inv_terbayar, 0) AS terbayar,
        (h.inv_total - IFNULL(h.inv_terbayar, 0)) AS sisa
      FROM tinv_hdr h
      WHERE h.inv_nomor_so = ?
      ORDER BY h.inv_nomor ASC
    `;

    const [rows] = await connection.query(q, [nomorSo]);
    return rows;
  } finally {
    connection.release();
  }
};

/**
 * Mengaktifkan SO jika total DP memenuhi minimal DP.
 */
const activateSoIfDpEnough = async (connection, nomorSo, shNomor, user) => {
  if (!nomorSo) return;

  // 1. Hitung total DP yang sudah dibayarkan berdasarkan header setoran.
  const dpQuery = `
    SELECT IFNULL(SUM(sh_nominal), 0) AS totalDp
    FROM tsetor_hdr
    WHERE sh_so_nomor = ?;
  `;
  const [dpRows] = await connection.query(dpQuery, [nomorSo]);
  const totalDp = Number(dpRows[0].totalDp || 0);

  // 2. Hitung minimal DP (30% total SO)
  const minimalDp = await calculateMinDp(nomorSo);

  // 3. Ambil status SO saat ini
  const [soRows] = await connection.query(
    `SELECT so_aktif, so_cab FROM tso_hdr WHERE so_nomor = ? LIMIT 1`,
    [nomorSo],
  );
  if (soRows.length === 0) return;

  const currentStatus = soRows[0].so_aktif;

  // SO KPR yang pasif karena menunggu/ditolak ACC limit piutang tidak boleh aktif lewat DP.
  // Hanya ACC Manager (otorisasi SO_KPR berstatus Y) yang boleh mengaktifkannya.
  if (currentStatus !== "Y" && soRows[0].so_cab === "KPR") {
    const [kprAuth] = await connection.query(
      `SELECT o_status FROM totorisasi
        WHERE o_transaksi = ? AND o_jenis = 'SO_KPR'
        ORDER BY o_created DESC LIMIT 1`,
      [nomorSo],
    );
    if (kprAuth.length === 0 || kprAuth[0].o_status !== "Y") return;
  }

  // 4. Jika total DP memenuhi dan SO masih belum aktif → aktifkan
  if (totalDp >= minimalDp && currentStatus !== "Y") {
    await connection.query(
      `
      UPDATE tso_hdr
      SET 
        so_aktif = 'Y',
        so_nodp = ?,       -- nomor setoran DP terakhir
        so_accdp = ?,      -- user yang ACC DP
        so_dp = ?          -- total DP yang sudah dibayar
      WHERE so_nomor = ?;
      `,
      [shNomor, user.kode, totalDp, nomorSo],
    );
  }
};

const searchUnpaidBiayaKirim = async (customerKode, user) => {
  const query = `
    SELECT x.Nomor AS invoice, x.Tanggal AS tanggal, x.Nominal AS nominal, 
           x.Bayar AS terbayar, (x.Nominal - x.Bayar) AS sisa
    FROM (
      SELECT 
        k.bk_nomor AS Nomor, k.bk_tanggal AS Tanggal, k.bk_nominal AS Nominal,
        IFNULL((SELECT SUM(p.pd_kredit) FROM tpiutang_dtl p WHERE p.pd_ph_nomor = k.bk_nomor), 0) AS Bayar
      FROM tbiayakirim k
      LEFT JOIN tinv_hdr h ON h.inv_nomor = k.bk_inv_nomor
      WHERE h.inv_cus_kode = ? AND k.bk_cab = ?
    ) x 
    WHERE (x.Nominal - x.Bayar) > 0
    ORDER BY x.Tanggal DESC
  `;
  const [rows] = await pool.query(query, [customerKode, user.cabang]);
  return rows;
};

module.exports = {
  saveData,
  searchUnpaidInvoices,
  loadForEdit,
  getPrintData,
  getExportDetails,
  searchSoForSetoran,
  getSoDetails,
  getInvoicesFromSo,
  activateSoIfDpEnough,
  searchUnpaidBiayaKirim,
};
