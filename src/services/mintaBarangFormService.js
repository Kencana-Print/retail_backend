const pool = require("../config/database");
const { format } = require("date-fns");
const paretoService = require("./paretoService");
// Minta yang lebih tua dari ini dianggap tidak lagi "dalam proses" saat menghitung stok efektif
const MINTA_BATAS_HARI = 14;

// ===== Konfigurasi Prioritas Permintaan Otomatis =====
const KAIN_COMBED_24S = "COMBED 24S";
const KAIN_POLO_CVC = "POLO LACOS CVC";

// 5 warna pareto (sudah dinormalisasi: tanpa "#", uppercase)
const WARNA_PARETO = new Set([
  "HITAM",
  "PUTIH",
  "MARUN",
  "MAROON",
  "NAVY",
  "DONGKER",
  "NAVY/DONGKER",
  "MERAH CABE",
]);

// Lengan yang dianggap Panjang / Pendek / Anak untuk Combed 24s
const LENGAN_COMBED_24S = new Set([
  "PANJANG",
  "PENDEK",
  "PANJANG ANAK",
  "PENDEK ANAK",
]);

// Polo Lacos CVC Dewasa (tanpa ANAK)
const LENGAN_POLO_DEWASA = new Set([
  "PANJANG",
  "PENDEK",
  "KERAH PANJANG",
  "KERAH PENDEK",
]);

// Hanya brg_tipe ini yang masuk prioritas (DTF/BORDIR/SABLON tidak)
const TIPE_PRIORITAS = new Set(["POLOS"]);

// Ukuran yang dihitung untuk ranking Top 10 artikel
const SIZE_PARETO = ["S", "M", "L", "XL", "2XL"];
const PARETO_TOP_N = 10;

const normText = (v) =>
  String(v || "")
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase();

const normWarna = (v) =>
  normText(v)
    .replace(/^#/, "")
    .replace(/\s*\/\s*/g, "/")
    .trim();

// Urut abjad: jenis kain > lengan > warna > ukuran > kode
const compareAbjad = (a, b) =>
  a.jenisKain.localeCompare(b.jenisKain) ||
  a.lengan.localeCompare(b.lengan) ||
  a.warna.localeCompare(b.warna) ||
  a.ukuran.localeCompare(b.ukuran) ||
  a.kode.localeCompare(b.kode);

// Batas total qty per dokumen Minta Barang (berlaku semua cabang, termasuk KPR sejak 18 Des 2026;
// SO KPR yang lebih besar dipecah ke beberapa dokumen atas SO yang sama).
const MAKS_QTY_MINTA = 120;

const getSudah = async (connection, soNomor, kode, ukuran, excludeMtNomor) => {
  const query = `
    SELECT IFNULL(SUM(mtd_jumlah), 0) AS total 
    FROM tmintabarang_dtl
    JOIN tmintabarang_hdr ON mt_nomor = mtd_nomor
    WHERE mt_nomor <> ? AND mt_so = ? AND mtd_kode = ? AND mtd_ukuran = ?
  `;
  const [rows] = await connection.query(query, [
    excludeMtNomor || "",
    soNomor,
    kode,
    ukuran,
  ]);
  return rows[0].total;
};

// KPR: mulai tanggal ini permintaan barang wajib menunjuk nomor SO.
// Samakan dengan KPR_SO_MULAI_BERLAKU di soFormService.js, invoiceFormService.js, SoCreateView.vue
const KPR_SO_MULAI_BERLAKU = "2026-12-10";

// SO rujukan permintaan barang KPR harus milik cabangnya, aktif (lolos ACC limit), belum close
const getSoKprUntukMinta = async (db, soNomor, user) => {
  const [rows] = await db.query(
    `SELECT so_nomor, so_cus_kode, so_cab, so_aktif, so_close
       FROM tso_hdr WHERE so_nomor = ?`,
    [soNomor],
  );
  if (rows.length === 0) throw new Error(`SO ${soNomor} tidak ditemukan.`);
  const so = rows[0];
  if (so.so_cab !== user.cabang) {
    throw new Error(`SO ${soNomor} bukan milik cabang ${user.cabang}.`);
  }
  if (so.so_aktif !== "Y") {
    throw new Error(
      `SO ${soNomor} belum aktif (menunggu ACC limit piutang), belum bisa dibuatkan permintaan barang.`,
    );
  }
  if (Number(so.so_close) !== 0) {
    throw new Error(`SO ${soNomor} sudah ditutup.`);
  }
  return so;
};

// Barang yang diminta harus ada di SO, total qty minta (semua permintaan untuk SO ini)
// tidak boleh melebihi qty SO.
const validasiItemMintaKpr = async (db, soNomor, mtNomor, items) => {
  const [soRows] = await db.query(
    `SELECT sod_kode AS kode, sod_ukuran AS ukuran, SUM(sod_jumlah) AS qtyso
       FROM tso_dtl WHERE sod_so_nomor = ? GROUP BY sod_kode, sod_ukuran`,
    [soNomor],
  );
  const qtySoMap = new Map(
    soRows.map((r) => [`${r.kode}|${r.ukuran}`, Number(r.qtyso)]),
  );

  const [sudahRows] = await db.query(
    `SELECT mtd_kode AS kode, mtd_ukuran AS ukuran, SUM(mtd_jumlah) AS qty
       FROM tmintabarang_dtl
       JOIN tmintabarang_hdr ON mt_nomor = mtd_nomor
      WHERE mt_so = ? AND mt_nomor <> ?
      GROUP BY mtd_kode, mtd_ukuran`,
    [soNomor, mtNomor || ""],
  );
  const sudahMap = new Map(
    sudahRows.map((r) => [`${r.kode}|${r.ukuran}`, Number(r.qty)]),
  );

  const diminta = new Map();
  for (const it of items) {
    const key = `${it.kode}|${it.ukuran}`;
    diminta.set(key, (diminta.get(key) || 0) + (Number(it.jumlah) || 0));
  }

  for (const [key, qty] of diminta) {
    const [kode, ukuran] = key.split("|");
    if (!qtySoMap.has(key)) {
      throw new Error(
        `Barang ${kode} ukuran ${ukuran} tidak ada di SO ${soNomor}.`,
      );
    }
    const sisa = qtySoMap.get(key) - (sudahMap.get(key) || 0);
    if (qty > sisa) {
      throw new Error(
        `Barang ${kode} ukuran ${ukuran}: qty minta ${qty} melebihi sisa SO (${Math.max(0, sisa)}).`,
      );
    }
  }
};

const getSoDetailsForGrid = async (soNomor, user) => {
  const connection = await pool.getConnection();
  try {
    const isKpr = user.cabang === "KPR";
    if (isKpr) await getSoKprUntukMinta(connection, soNomor, user);
    const [rows] = await connection.query(
      `
      SELECT 
        d.sod_kode AS kode, 
        IFNULL(b.brgd_barcode, '') AS barcode,
        TRIM(CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna)) AS nama,
        d.sod_ukuran AS ukuran,

        IFNULL(b.brgd_min,0) AS stokmin,
        IFNULL(b.brgd_max,0) AS stokmax,

        -- STOK
        IFNULL((
          SELECT SUM(m.mst_stok_in - m.mst_stok_out)
          FROM tmasterstok m
          WHERE m.mst_aktif='Y'
            AND m.mst_cab=?
            AND m.mst_brg_kode=d.sod_kode
            AND m.mst_ukuran=d.sod_ukuran
        ),0) AS stok,

        -- SUDAH MINTA FORM INI DAN SEBELUMNYA BASED ON SO-NOMOR (INI YANG TEPAT)
        IFNULL((
          SELECT SUM(mtd.mtd_jumlah)
          FROM tmintabarang_hdr h2
          JOIN tmintabarang_dtl mtd ON mtd.mtd_nomor = h2.mt_nomor
          WHERE h2.mt_closing='N'
            AND h2.mt_so = d.sod_so_nomor
            AND mtd.mtd_kode = d.sod_kode
            AND mtd.mtd_ukuran = d.sod_ukuran
        ),0) AS sudahminta,

        -- SJ BELUM DITERIMA
        IFNULL((
          SELECT SUM(sjd.sjd_jumlah)
          FROM tdc_sj_hdr sh
          JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = sh.sj_nomor
          WHERE sh.sj_kecab=?
            AND sjd.sjd_kode=d.sod_kode
            AND sjd.sjd_ukuran=d.sod_ukuran
            AND sh.sj_noterima=''
        ), 0) AS sj,

        c.cus_kode,
        c.cus_nama,
        c.cus_alamat,
        d.sod_jumlah AS qtyso

      FROM tso_dtl d
      JOIN tso_hdr h ON d.sod_so_nomor = h.so_nomor
      LEFT JOIN tbarangdc a ON a.brg_kode = d.sod_kode
      LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.sod_kode AND b.brgd_ukuran = d.sod_ukuran
      LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
      WHERE h.so_nomor = ?
      `,
      [user.cabang, user.cabang, soNomor],
    );

    const customer =
      rows.length > 0
        ? {
            kode: rows[0].cus_kode,
            nama: rows[0].cus_nama,
            alamat: rows[0].cus_alamat,
          }
        : null;

    // KPR: qty awal diisi dari sisa SO tetapi total satu dokumen dijaga <= batas,
    // sisanya tinggal diminta lewat dokumen berikutnya atas SO yang sama.
    let sisaRuang = MAKS_QTY_MINTA;
    const items = rows.map((r) => {
      const mino = isKpr
        ? r.qtyso - r.sudahminta
        : r.stokmax - (r.stok + r.sudahminta + r.sj);
      const minoPositif = mino > 0 ? mino : 0;
      const jumlah = isKpr ? Math.min(minoPositif, sisaRuang) : minoPositif;
      if (isKpr) sisaRuang -= jumlah;
      return {
        ...r,
        mino: minoPositif,
        jumlah,
      };
    });

    return { items, customer };
  } finally {
    connection.release();
  }
};

const getProductDetailsForGrid = async (filters, user) => {
  const { kode, ukuran, barcode } = filters;
  const connection = await pool.getConnection();
  try {
    let query = `
        SELECT 
          b.brgd_kode AS kode,
          b.brgd_barcode AS barcode,
          IFNULL(TRIM(CONCAT(
            a.brg_jeniskaos, " ", a.brg_tipe, " ",
            a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna
          )), '') AS nama,
          b.brgd_ukuran AS ukuran,
          IFNULL(b.brgd_min, 0) AS stokmin,
          IFNULL(b.brgd_max, 0) AS stokmax,
          IFNULL((
            SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
            FROM tmasterstok m 
            WHERE m.mst_aktif="Y" AND m.mst_cab=? 
            AND m.mst_brg_kode=b.brgd_kode AND m.mst_ukuran=b.brgd_ukuran
          ), 0) AS stok,
          IFNULL((
            SELECT SUM(mtd.mtd_jumlah) 
            FROM tmintabarang_hdr mth 
            JOIN tmintabarang_dtl mtd ON mtd.mtd_nomor = mth.mt_nomor 
            WHERE mth.mt_closing='N' 
            AND mth.mt_cab = ?
            AND mtd.mtd_kode=b.brgd_kode 
            AND mtd.mtd_ukuran=b.brgd_ukuran 
            AND mth.mt_nomor NOT IN (
              SELECT sj_mt_nomor FROM tdc_sj_hdr WHERE sj_mt_nomor<>""
            )
          ), 0) AS sudahminta,
          IFNULL((
            SELECT SUM(sjd.sjd_jumlah) 
            FROM tdc_sj_hdr sjh 
            JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor=sjh.sj_nomor 
            WHERE sjh.sj_kecab=? AND sjh.sj_noterima='' 
              AND sjd.sjd_kode=b.brgd_kode 
              AND sjd.sjd_ukuran=b.brgd_ukuran
            ), 0) AS sj
          FROM tbarangdc_dtl b
          JOIN tbarangdc a ON a.brg_kode = b.brgd_kode
          WHERE a.brg_aktif = 0
      `;
    // Parameter untuk subquery di SELECT, perlu dipertahankan
    const params = [user.cabang, user.cabang, user.cabang];

    if (user.cabang === "K04") {
      query += ' AND a.brg_ktg <> ""';
    } else if (user.cabang === "K05") {
      query += ' AND a.brg_ktg = ""';
    }

    if (barcode) {
      query += ` AND b.brgd_barcode = ?`;
      params.push(barcode);
    } else {
      query += ` AND b.brgd_kode = ? AND b.brgd_ukuran = ?`;
      params.push(kode, ukuran);
    }

    const [rows] = await connection.query(query, params);
    if (rows.length === 0) {
      throw new Error(
        "Detail produk tidak ditemukan atau tidak valid untuk cabang ini.",
      );
    }

    // Kalkulasi mino dan jumlah tetap sama
    const product = rows[0];
    const mino =
      product.stokmax - (product.stok + product.sudahminta + product.sj);
    product.mino = mino > 0 ? mino : 0;
    product.jumlah = product.mino;

    return product;
  } finally {
    connection.release();
  }
};

const getBufferStokItems = async (user) => {
  const connection = await pool.getConnection();
  try {
    const cab = user.cabang;

    const query = `
      SELECT 
        y.Kode,
        y.Barcode,
        y.Nama,
        y.Ukuran,
        y.StokMinimal AS stokmin,
        y.StokMaximal AS stokmax,
        y.sudahminta,
        y.sj,
        y.Stok AS stok,
        (y.StokMaximal - (y.Stok + y.sudahminta + y.sj)) AS mino
      FROM (
        SELECT
          x.Kode,
          x.Barcode,
          x.Nama,
          x.Ukuran,
          x.StokMinimal,
          x.StokMaximal,

          /* sudah minta */
          IFNULL((
            SELECT SUM(mtd.mtd_jumlah)
            FROM tmintabarang_hdr mth
            JOIN tmintabarang_dtl mtd ON mtd.mtd_nomor = mth.mt_nomor
            WHERE mth.mt_closing = 'N'
              AND mth.mt_cab = ?
              AND mtd.mtd_kode = x.Kode
              AND mtd.mtd_ukuran = x.Ukuran
              AND mth.mt_nomor NOT IN (
                SELECT sj_mt_nomor FROM tdc_sj_hdr WHERE sj_mt_nomor <> ''
              )
          ), 0) AS sudahminta,

          /* stok DC */
          IFNULL((
            SELECT SUM(mst_stok_in - mst_stok_out)
            FROM tmasterstok
            WHERE mst_aktif = 'Y'
              AND mst_cab = ?
              AND mst_brg_kode = x.Kode
              AND mst_ukuran = x.Ukuran
          ), 0) AS Stok,

          /* SJ belum diterima */
          IFNULL((
            SELECT SUM(sjd_jumlah)
            FROM tdc_sj_hdr sjh
            LEFT JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = sjh.sj_nomor
            WHERE sjh.sj_kecab = ?
              AND sjh.sj_noterima = ''
              AND sjh.sj_mt_nomor = ''
              AND sjd.sjd_kode = x.Kode
              AND sjd.sjd_ukuran = x.Ukuran
          ), 0) AS sj

        FROM (
          SELECT
            a.brg_kode AS Kode,
            TRIM(CONCAT(
              a.brg_jeniskaos, ' ',
              a.brg_tipe, ' ',
              a.brg_lengan, ' ',
              a.brg_jeniskain, ' ',
              a.brg_warna
            )) AS Nama,
            b.brgd_ukuran AS Ukuran,
            b.brgd_barcode AS Barcode,
            IFNULL(b.brgd_min, 0) AS StokMinimal,
            IFNULL(b.brgd_max, 0) AS StokMaximal
          FROM tbarangdc a
          JOIN tbarangdc_dtl b ON b.brgd_kode = a.brg_kode
          WHERE a.brg_aktif = 0
            AND a.brg_logstok = "Y"
            AND b.brgd_min <> 0
            AND a.brg_ktgp = "REGULER"
            ${cab === "K04" ? 'AND a.brg_ktg <> ""' : 'AND a.brg_ktg = ""'}
        ) x
      ) y
      WHERE (y.StokMinimal - (y.Stok + y.sudahminta + y.sj)) > 0
      ORDER BY y.Nama, y.Ukuran;
    `;

    const [rows] = await connection.query(query, [cab, cab, cab]);

    // Hitung 'jumlah' dan 'minta' default
    const items = rows.map((r, idx) => ({
      id: idx + 1,
      minta: false,
      kode: r.Kode,
      nama: r.Nama,
      ukuran: r.Ukuran,
      stokmin: r.stokmin,
      stokmax: r.stokmax,
      stok: r.stok,
      sudahminta: r.sudahminta,
      sj: r.sj,
      mino: r.mino,
      jumlah: r.mino > 0 ? r.mino : 0,
      barcode: r.Barcode,
    }));

    return items;
  } finally {
    connection.release();
  }
};

/**
 * @description Menyimpan data Minta Barang (baru atau ubah).
 */
const save = async (data, user) => {
  const { header, items, isNew } = data;

  // [FIX 1] Hanya validasi tanggal hari ini jika data BARU
  if (isNew) {
    const serverDate = format(new Date(), "yyyy-MM-dd");
    // [FIX 2] Ambil 10 karakter pertama untuk menghindari pergeseran timezone (mundur sehari)
    const inputDate =
      typeof header.tanggal === "string"
        ? header.tanggal.substring(0, 10)
        : format(new Date(header.tanggal), "yyyy-MM-dd");

    if (inputDate !== serverDate) {
      throw new Error(
        `Gagal Simpan: Tanggal transaksi (${inputDate}) harus hari ini (${serverDate}).`,
      );
    }
  }

  const totalQty = items.reduce(
    (sum, item) => sum + (Number(item.jumlah) || 0),
    0,
  );

  // Batas per dokumen. Dokumen KPR lama (dibuat saat KPR belum dibatasi) yang sudah
  // lebih dari batas tetap boleh diubah selama totalnya tidak bertambah.
  let batasQty = MAKS_QTY_MINTA;
  if (user.cabang === "KPR" && !isNew) {
    const [lamaQty] = await pool.query(
      "SELECT IFNULL(SUM(mtd_jumlah), 0) AS total FROM tmintabarang_dtl WHERE mtd_nomor = ?",
      [header.nomor],
    );
    batasQty = Math.max(MAKS_QTY_MINTA, Number(lamaQty[0].total));
  }
  if (totalQty > batasQty) {
    throw new Error(
      user.cabang === "KPR"
        ? `Gagal Simpan: Total permintaan (${totalQty}) melebihi batas maksimal ${MAKS_QTY_MINTA} pcs per dokumen. Sisa SO diminta di dokumen berikutnya.`
        : `Gagal Simpan: Total permintaan (${totalQty}) melebihi batas maksimal ${MAKS_QTY_MINTA} pcs.`,
    );
  }

  // [KPR] Permintaan barang wajib menunjuk SO (dasar barang ready di Surat Pesanan)
  let soKpr = null;
  let perluCekSoKpr = false;
  if (user.cabang === "KPR") {
    if (!isNew) {
      const [lama] = await pool.query(
        "SELECT mt_so FROM tmintabarang_hdr WHERE mt_nomor = ?",
        [header.nomor],
      );
      if (
        lama.length > 0 &&
        lama[0].mt_so &&
        lama[0].mt_so !== header.soNomor
      ) {
        throw new Error(
          "No. Pesanan tidak boleh diubah atau dikosongkan pada permintaan yang sudah menunjuk SO.",
        );
      }
    }
    const wajibSo =
      isNew && format(new Date(), "yyyy-MM-dd") >= KPR_SO_MULAI_BERLAKU;
    if (header.soNomor || wajibSo) {
      if (!header.soNomor) {
        throw new Error(
          "Gagal Simpan: cabang KPR wajib memilih No. Pesanan (SO).",
        );
      }
      perluCekSoKpr = true;
    }
  }

  const connection = await pool.getConnection();
  await connection.beginTransaction();

  // Cek SO + sisa qty dilakukan DI DALAM transaksi dengan mengunci baris SO, supaya dua
  // simpanan bersamaan atas SO yang sama dicek berurutan (tidak sama-sama lolos).
  // Pesan bisnis diteruskan apa adanya, tidak ditutup oleh catch umum di bawah.
  if (perluCekSoKpr) {
    try {
      await connection.query(
        "SELECT so_nomor FROM tso_hdr WHERE so_nomor = ? FOR UPDATE",
        [header.soNomor],
      );
      soKpr = await getSoKprUntukMinta(connection, header.soNomor, user);
      await validasiItemMintaKpr(
        connection,
        header.soNomor,
        isNew ? "" : header.nomor,
        items.filter((i) => i.kode && (Number(i.jumlah) || 0) > 0),
      );
    } catch (err) {
      await connection.rollback();
      connection.release();
      throw err;
    }
  }

  try {
    let mtNomor = header.nomor;
    let idrec;

    const customerKode = soKpr
      ? String(soKpr.so_cus_kode)
      : header?.customer?.kode
        ? String(header.customer.kode)
        : "";

    if (isNew) {
      // Logika getmaxnomor dari Delphi
      const prefix = `${user.cabang}MT${format(
        new Date(header.tanggal),
        "yyMM",
      )}`;
      const [maxRows] = await connection.query(
        `SELECT IFNULL(MAX(RIGHT(mt_nomor, 4)), 0) as maxNum FROM tmintabarang_hdr WHERE LEFT(mt_nomor, 9) = ?`,
        [prefix],
      );
      const nextNum = parseInt(maxRows[0].maxNum, 10) + 1;
      mtNomor = `${prefix}${String(10000 + nextNum).slice(1)}`;
      idrec = `${user.cabang}MT${format(new Date(), "yyyyMMddHHmmssSSS")}`;

      const insertHeaderQuery = `
        INSERT INTO tmintabarang_hdr 
        (mt_idrec, mt_nomor, mt_tanggal, mt_so, mt_cus, mt_ket, mt_cab, user_create, date_create)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())  
      `;
      await connection.query(insertHeaderQuery, [
        idrec,
        mtNomor,
        header.tanggal,
        header.soNomor,
        customerKode,
        header.keterangan,
        user.cabang,
        user.kode,
      ]);
    } else {
      const [idrecRows] = await connection.query(
        "SELECT mt_idrec, mt_cab FROM tmintabarang_hdr WHERE mt_nomor = ?",
        [mtNomor],
      );
      if (idrecRows.length === 0)
        throw new Error("Nomor Minta Barang tidak ditemukan.");

      const docCabang = idrecRows[0].mt_cab;
      // Hak edit: pemilik cabang sendiri ATAU KDC
      if (user.cabang !== docCabang && user.cabang !== "KDC") {
        throw new Error(
          "Anda tidak memiliki akses untuk mengubah data Permintaan Barang cabang lain.",
        );
      }
      idrec = idrecRows[0].mt_idrec;

      const updateHeaderQuery = `
        UPDATE tmintabarang_hdr SET
          mt_tanggal=?,
          mt_so=?,
          mt_cus=?,
          mt_ket=?,
          user_modified=?,
          date_modified=NOW()
        WHERE mt_nomor=?
      `;
      await connection.query(updateHeaderQuery, [
        header.tanggal,
        header.soNomor,
        customerKode,
        header.keterangan,
        user.kode,
        mtNomor,
      ]);
    }

    // Pola "hapus-lalu-sisipkan" untuk detail
    await connection.query("DELETE FROM tmintabarang_dtl WHERE mtd_nomor = ?", [
      mtNomor,
    ]);

    const validItems = items.filter(
      (item) => item.kode && (item.jumlah || 0) > 0,
    );
    for (const item of validItems) {
      // 1. Insert ke tabel detail minta barang
      await connection.query(
        "INSERT INTO tmintabarang_dtl (mtd_idrec, mtd_nomor, mtd_kode, mtd_ukuran, mtd_jumlah) VALUES (?, ?, ?, ?, ?)",
        [idrec, mtNomor, item.kode, item.ukuran, item.jumlah],
      );

      // 2. [KODE BARU] Update status alokasi jika item ini berasal dari hasil convert modal
      if (item.alokasi_id) {
        await connection.query(
          "UPDATE tminta_alokasi SET status = 'PROCESSED' WHERE id = ?",
          [item.alokasi_id],
        );
      }
    }

    await connection.commit();
    return {
      message: `Permintaan Barang ${mtNomor} berhasil disimpan.`,
      nomor: mtNomor,
    };
  } catch (error) {
    await connection.rollback();
    console.error("Save Minta Barang Error:", error);
    throw new Error("Gagal menyimpan Permintaan Barang.");
  } finally {
    connection.release();
  }
};

const loadForEdit = async (nomor, user) => {
  const connection = await pool.getConnection();
  try {
    // 1. Cari dulu cabang pemilik dokumen ini secara independen dari user.cabang
    const [ownerRows] = await connection.query(
      "SELECT mt_cab FROM tmintabarang_hdr WHERE mt_nomor = ?",
      [nomor],
    );
    if (ownerRows.length === 0) {
      throw new Error("Data Permintaan Barang tidak ditemukan.");
    }
    const docCabang = ownerRows[0].mt_cab;

    // 2. Hak akses: pemilik cabang sendiri ATAU KDC boleh membuka
    if (user.cabang !== docCabang && user.cabang !== "KDC") {
      throw new Error(
        "Anda tidak memiliki akses untuk membuka data Permintaan Barang cabang lain.",
      );
    }

    // 3. Query detail — pakai docCabang (bukan user.cabang) untuk semua
    //    kalkulasi stok/sudahminta/sj, supaya tetap merepresentasikan
    //    kondisi gudang toko pemilik dokumen, sekalipun yang membuka
    //    adalah KDC
    const query = `
      SELECT 
        h.mt_nomor, h.mt_tanggal, h.mt_so, h.mt_cus, h.mt_ket, h.mt_cab,
        c.cus_nama, c.cus_alamat,
        d.mtd_kode, d.mtd_ukuran, d.mtd_jumlah,
        b.brgd_barcode, 
        IFNULL(b.brgd_min, 0) AS stokmin, 
        IFNULL(b.brgd_max, 0) AS stokmax,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        IFNULL((
          SELECT SUM(m.mst_stok_in - m.mst_stok_out) FROM tmasterstok m
          WHERE m.mst_aktif="Y" AND m.mst_cab=? AND m.mst_brg_kode=d.mtd_kode AND m.mst_ukuran=d.mtd_ukuran
        ), 0) AS stok,
        IFNULL((
          SELECT SUM(prev_mtd.mtd_jumlah) FROM tmintabarang_hdr prev_mth
          JOIN tmintabarang_dtl prev_mtd ON prev_mtd.mtd_nomor = prev_mth.mt_nomor
          WHERE prev_mth.mt_closing='N' AND prev_mth.mt_nomor <> ? AND prev_mth.mt_so = h.mt_so
            AND prev_mtd.mtd_kode = d.mtd_kode AND prev_mtd.mtd_ukuran = d.mtd_ukuran
        ), 0) AS sudahminta,
        IFNULL((
          SELECT SUM(sjd.sjd_jumlah) FROM tdc_sj_hdr sjh
          JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = sjh.sj_nomor
          WHERE sjh.sj_kecab=? AND sjh.sj_noterima='' 
            AND sjd.sjd_kode = d.mtd_kode AND sjd.sjd_ukuran = d.mtd_ukuran
        ), 0) AS sj
        FROM tmintabarang_hdr h
        LEFT JOIN tmintabarang_dtl d ON d.mtd_nomor = h.mt_nomor
        LEFT JOIN tbarangdc a ON a.brg_kode = d.mtd_kode
        LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.mtd_kode AND b.brgd_ukuran = d.mtd_ukuran
        LEFT JOIN tcustomer c ON c.cus_kode = h.mt_cus
        WHERE h.mt_nomor = ?
      `;
    const [rows] = await connection.query(query, [
      docCabang,
      nomor,
      docCabang,
      nomor,
    ]);
    if (rows.length === 0) {
      throw new Error("Data Permintaan Barang tidak ditemukan.");
    }

    // Proses dan format data untuk dikirim ke frontend
    const header = {
      nomor: rows[0].mt_nomor,
      tanggal: rows[0].mt_tanggal,
      soNomor: rows[0].mt_so,
      cabangKode: rows[0].mt_cab,
      customer: {
        kode: rows[0].mt_cus,
        nama: rows[0].cus_nama,
        alamat: rows[0].cus_alamat,
      },
      keterangan: rows[0].mt_ket,
    };

    const items = rows.map((row) => {
      const mino = row.stokmax - (row.stok + row.sudahminta + row.sj);
      return {
        kode: row.mtd_kode,
        nama: row.nama,
        ukuran: row.mtd_ukuran,
        stokmin: row.stokmin,
        stokmax: row.stokmax,
        sudahminta: row.sudahminta,
        sj: row.sj,
        stok: row.stok,
        mino: mino > 0 ? mino : 0,
        jumlah: row.mtd_jumlah,
        barcode: row.brgd_barcode,
      };
    });

    return { header, items };
  } finally {
    connection.release();
  }
};

const findByBarcode = async (barcode, cabang) => {
  const query = `
    SELECT
      d.brgd_barcode AS barcode,
      d.brgd_kode AS kode,
      TRIM(CONCAT(
        h.brg_jeniskaos, " ", h.brg_tipe, " ",
        h.brg_lengan, " ", h.brg_jeniskain, " ", h.brg_warna
      )) AS nama,
      d.brgd_ukuran AS ukuran,
      d.brgd_harga AS harga,

      IFNULL(d.brgd_min, 0) AS stokmin,
      IFNULL(d.brgd_max, 0) AS stokmax,

      -- STOK
      IFNULL((
        SELECT SUM(m.mst_stok_in - m.mst_stok_out)
        FROM tmasterstok m
        WHERE m.mst_aktif='Y'
          AND m.mst_cab=?
          AND m.mst_brg_kode=d.brgd_kode
          AND m.mst_ukuran=d.brgd_ukuran
      ), 0) AS stok,

      -- SUDAH MINTA FORM MINTA BARANG (Belum Closing)
      IFNULL((
        SELECT SUM(mtd.mtd_jumlah)
        FROM tmintabarang_hdr hdr
        JOIN tmintabarang_dtl mtd ON mtd.mtd_nomor = hdr.mt_nomor
        WHERE hdr.mt_closing='N'
          AND hdr.mt_cab=?
          AND mtd.mtd_kode=d.brgd_kode
          AND mtd.mtd_ukuran=d.brgd_ukuran
          AND hdr.mt_nomor NOT IN (
            SELECT sj_mt_nomor FROM tdc_sj_hdr WHERE sj_mt_nomor <> ""
          )
      ), 0) AS sudahminta,

      -- SJ Belum Diterima
      IFNULL((
        SELECT SUM(sjd.sjd_jumlah)
        FROM tdc_sj_hdr sjh
        JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = sjh.sj_nomor
        WHERE sjh.sj_kecab=?
          AND sjh.sj_noterima=''
          AND sjd.sjd_kode=d.brgd_kode
          AND sjd.sjd_ukuran=d.brgd_ukuran
      ), 0) AS sj

    FROM tbarangdc_dtl d
    LEFT JOIN tbarangdc h ON h.brg_kode=d.brgd_kode
    WHERE h.brg_aktif=0
      AND h.brg_logstok <> 'N'
      AND d.brgd_barcode = ?;
  `;

  const [rows] = await pool.query(query, [cabang, cabang, cabang, barcode]);
  if (!rows.length) throw new Error("Barcode tidak ditemukan.");

  const p = rows[0];

  // Hitung mino & jumlah
  const mino = p.stokmax - (p.stok + p.sudahminta + p.sj);
  p.mino = mino > 0 ? mino : 0;
  p.jumlah = p.mino;

  return p;
};

const lookupProducts = async (filters) => {
  const page = parseInt(filters.page, 10) || 1;
  const itemsPerPage = parseInt(filters.itemsPerPage, 10) || 10;
  const { term } = filters;
  const gudang = filters.gudang;

  const offset = (page - 1) * itemsPerPage;

  // ---------- BASE CLAUSE ----------
  let fromClause = `
    FROM tbarangdc a
    INNER JOIN tbarangdc_dtl b 
      ON a.brg_kode = b.brgd_kode
  `;

  let whereClause = `
    WHERE a.brg_aktif = 0
      AND a.brg_logstok = 'Y'
  `;

  // semua parameter query disimpan disini
  let params = [];

  // ---------- SMART MULTI-TOKEN SEARCH ----------
  const tokens = (term || "")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length > 0) {
    whereClause += " AND (";
    const parts = [];

    for (const t of tokens) {
      parts.push(`
        (
          a.brg_kode LIKE ?
          OR b.brgd_barcode LIKE ?
          OR TRIM(CONCAT(
            a.brg_jeniskaos, ' ',
            a.brg_tipe, ' ',
            a.brg_lengan, ' ',
            a.brg_jeniskain, ' ',
            a.brg_warna
          )) LIKE ?
        )
      `);

      const like = `%${t}%`;
      params.push(like, like, like);
    }

    // semua token wajib match
    whereClause += parts.join(" AND ");
    whereClause += ")";
  }

  // ---------- COUNT QUERY ----------
  const countQuery = `
    SELECT COUNT(*) AS total
    ${fromClause}
    ${whereClause}
  `;

  const [countRows] = await pool.query(countQuery, params);
  const total = countRows[0].total;

  // ---------- DATA QUERY ----------
  const dataQuery = `
    SELECT
      b.brgd_kode AS kode,
      b.brgd_barcode AS barcode,

      TRIM(CONCAT(
        a.brg_jeniskaos, ' ',
        a.brg_tipe, ' ',
        a.brg_lengan, ' ',
        a.brg_jeniskain, ' ',
        a.brg_warna
      )) AS nama,

      b.brgd_ukuran AS ukuran,
      b.brgd_harga AS harga,
      a.brg_ktg AS kategori,

      IFNULL((
        SELECT SUM(m.mst_stok_in - m.mst_stok_out)
        FROM tmasterstok m
        WHERE m.mst_aktif = 'Y'
          AND m.mst_cab = ?
          AND m.mst_brg_kode = b.brgd_kode
          AND m.mst_ukuran = b.brgd_ukuran
      ), 0) AS stok,

      CONCAT(b.brgd_kode, '-', b.brgd_ukuran) AS uniqueId

    ${fromClause}
    ${whereClause}

    ORDER BY nama, b.brgd_ukuran
    LIMIT ? OFFSET ?
  `;

  // param urutannya harus benar:
  // 1. gudang untuk stok
  // 2. semua params pencarian
  // 3. limit
  // 4. offset
  const dataParams = [gudang, ...params, itemsPerPage, offset];

  const [items] = await pool.query(dataQuery, dataParams);

  return { items, total };
};

const generateAutomasiMintaBarang = async (user, options = {}) => {
  // onlyCabang    : batasi proses ke 1 cabang saja (run manual)
  // ignoreSchedule: lewati cek jadwal kirim H-1 (hanya berlaku bila onlyCabang diisi)
  const { onlyCabang = null, ignoreSchedule = false } = options;

  let connection = null;
  try {
    const today = format(new Date(), "yyyy-MM-dd");

    // =========================================================================
    // 1. CEK DUPLIKASI HARIAN (per cabang bila onlyCabang diisi)
    // =========================================================================
    const [cekGenerate] = await pool.query(
      `SELECT 1 FROM tmintabarang_hdr
       WHERE DATE(date_create) = ? AND mt_otomatis = 'Y'
       ${onlyCabang ? "AND mt_cab = ?" : ""}
       LIMIT 1`,
      onlyCabang ? [today, onlyCabang] : [today],
    );
    if (cekGenerate.length > 0) {
      throw new Error(
        onlyCabang
          ? `Automasi Minta Barang untuk cabang ${onlyCabang} hari ini sudah pernah dijalankan.`
          : "Automasi Minta Barang untuk hari ini sudah pernah dijalankan.",
      );
    }

    // =========================================================================
    // 2. DETEKSI JADWAL KIRIM H-1
    // =========================================================================
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);

    // Ambil nama hari esok dalam format Indonesia & Huruf Besar
    const indonesianDays = [
      "MINGGU",
      "SENIN",
      "SELASA",
      "RABU",
      "KAMIS",
      "JUMAT",
      "SABTU",
    ];
    const tomorrowDayName = indonesianDays[tomorrow.getDay()];

    let activeCabangs = [];

    if (onlyCabang && ignoreSchedule) {
      // Run manual 1 cabang: abaikan jadwal kirim
      activeCabangs = [onlyCabang];
    } else {
      // Cek cabang mana saja yang jadwal kirimannya jatuh pada hari esok
      const [scheduledStores] = await pool.query(
        `
        SELECT cabang_kode 
        FROM tmaster_jadwal_rutin 
        WHERE (kiriman_1 = ? OR kiriman_2 = ?)
          AND cabang_kode IN ('K01', 'K02', 'K03', 'K05', 'K06', 'K07', 'K08', 'K09', 'K10', 'K11', 'K12', 'K13', 'K14', 'K15', 'K16', 'K17', 'K18', 'K19', 'K20', 'K21', 'K22', 'K23', 'K24', 'K25', 'K26', 'K27', 'K28', 'K29', 'K30')
      `,
        [tomorrowDayName, tomorrowDayName],
      );

      activeCabangs = scheduledStores
        .map((row) => row.cabang_kode)
        .filter((c) => !onlyCabang || c === onlyCabang);

      // Jika besok tidak ada jadwal kirim untuk cabang manapun, stop proses disini
      if (activeCabangs.length === 0) {
        return {
          message: `Hari ini tidak ada antrean. Besok (${tomorrowDayName}) tidak ada jadwal pengiriman untuk ${
            onlyCabang ? `cabang ${onlyCabang}` : "cabang manapun"
          }.`,
          jalur_hijau_docs: 0,
          jalur_kuning_items: 0,
        };
      }
    }

    // =========================================================================
    // G.5 FETCH TOP 10 SIZE PARETO PER CABANG (30 hari terakhir, kategori REGULER)
    // Ranking dilakukan di level (kode+ukuran), BUKAN level kode — karena DC
    // menyiapkan barang per size. limit di query di-set besar (bukan 10) supaya
    // semua barang REGULER yang terjual dalam periode ini terambil dulu, baru
    // di-flatten per size dan di-ranking ulang di JS.
    // Kategori dikunci 'REGULER' — supaya qty besar dari pesanan custom
    // customer (PESANAN/Custom/Stok non-reguler) tidak mengacaukan ranking
    // barang yang benar-benar laku reguler di toko.
    // =========================================================================
    const paretoEndDate = today;
    const paretoStartDateObj = new Date();
    paretoStartDateObj.setDate(paretoStartDateObj.getDate() - 30);
    const paretoStartDate = format(paretoStartDateObj, "yyyy-MM-dd");

    const SIZE_COLUMNS = [
      "XS",
      "S",
      "M",
      "L",
      "XL",
      "2XL",
      "3XL",
      "4XL",
      "5XL",
      "ALLSIZE",
      "OVERSIZE",
      "JUMBO",
    ];

    const paretoSetByCabang = {};
    for (const cab of activeCabangs) {
      const paretoRows = await paretoService.getList({
        startDate: paretoStartDate,
        endDate: paretoEndDate,
        cabang: cab,
        kategori: "REGULER",
        limit: 9999,
        search: "",
        isExport: false,
      });

      const artikelTotals = paretoRows
        .map((row) => ({
          kode: row.KODE,
          qty: SIZE_PARETO.reduce(
            (sum, col) => sum + (Number(row[col]) || 0),
            0,
          ),
        }))
        .filter((a) => a.qty > 0)
        .sort((a, b) => b.qty - a.qty)
        .slice(0, PARETO_TOP_N);

      const topKodeSet = new Set(artikelTotals.map((a) => a.kode));
      const topEntries = [];
      paretoRows.forEach((row) => {
        if (!topKodeSet.has(row.KODE)) return;
        SIZE_COLUMNS.forEach((col) => {
          if ((Number(row[col]) || 0) > 0) {
            topEntries.push(`${row.KODE}|${col}`);
          }
        });
      });

      paretoSetByCabang[cab] = new Set(topEntries);
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    // =========================================================================
    // 2.5 AUTO-CLOSE PERMINTAAN OTOMATIS LAMA YANG BELUM DIPROSES DC
    // =========================================================================
    const [closeResult] = await connection.query(
      `
      UPDATE tmintabarang_hdr 
      SET mt_closing = 'Y', mt_close = 'Y', mt_ket = CONCAT(mt_ket, ' [AUTO-CLOSED]'), user_modified = 'SYSTEM', date_modified = NOW()
      WHERE mt_otomatis = 'Y' 
        AND mt_closing = 'N' 
        AND mt_cab IN (?)
        AND mt_nomor NOT IN (SELECT pl_mt_nomor FROM tpacking_list_hdr WHERE pl_mt_nomor <> '')
    `,
      [activeCabangs],
    );
    console.log(
      `[CRON] Menutup ${closeResult.affectedRows} dokumen Minta Barang otomatis sebelumnya untuk cabang:`,
      activeCabangs,
    );

    // =========================================================================
    // 3. FETCH DATA MENTAH BERDASARKAN CABANG AKTIF
    // =========================================================================

    // A. Ambil Config Buffer Dtl2 hanya untuk cabang yang terjadwal besok
    const [storeBuffers] = await connection.query(
      `
      SELECT 
        b2.brgd_cab AS cabang, 
        b2.brgd_kode AS kode, 
        b2.brgd_ukuran AS ukuran, 
        b2.brgd_min AS stokmin, 
        b2.brgd_max AS stokmax
      FROM tbarangdc_dtl2 b2
      JOIN tbarangdc a ON a.brg_kode = b2.brgd_kode
      WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y' 
        AND b2.brgd_min > 0 
        AND b2.brgd_cab IN (?)
        AND a.brg_warna NOT LIKE '%STICKER%'
        AND IFNULL(TRIM(a.brg_jeniskaos), '') <> ''
    `,
      [activeCabangs],
    );

    // B. Ambil Stok Fisik Seluruh Toko (Dipersempit ke activeCabangs agar query lebih cepat)
    const [stokToko] = await connection.query(
      `
      SELECT mst_cab AS cabang, mst_brg_kode AS kode, mst_ukuran AS ukuran, SUM(mst_stok_in - mst_stok_out) AS stok
      FROM tmasterstok 
      WHERE mst_aktif = 'Y' AND mst_cab IN (?)
      GROUP BY mst_cab, mst_brg_kode, mst_ukuran
    `,
      [activeCabangs],
    );

    // [BARU] B1. Ambil Pesanan Ready (Telah di-set fisik ke SO)
    const [stokReady] = await connection.query(
      `
      SELECT mst_cab AS cabang, mst_brg_kode AS kode, mst_ukuran AS ukuran, SUM(mst_stok_in - mst_stok_out) AS qty
      FROM tmasterstokso
      WHERE mst_aktif = 'Y' AND mst_cab IN (?)
      GROUP BY mst_cab, mst_brg_kode, mst_ukuran
      HAVING qty > 0
    `,
      [activeCabangs],
    );

    // [BARU] B2. Ambil Pesanan Booked (SO Open Menggantung)
    const [stokBooked] = await connection.query(
      `
      WITH open_so AS (
        SELECT Nomor
        FROM (
          SELECT
            y.Nomor,
            CASE
              WHEN y.sts <> 0 THEN 'DICLOSE'
              WHEN y.StatusKirim = 'TERKIRIM' THEN 'CLOSE'
              WHEN y.StatusKirim = 'BELUM' AND y.keluar = 0 AND y.minta = '' AND y.pesan = 0 THEN 'OPEN'
              ELSE 'PROSES'
            END AS StatusFinal
          FROM (
            SELECT
              x.*,
              IF(x.QtyInv = 0, 'BELUM', IF(x.QtyInv >= x.QtySO, 'TERKIRIM', 'SEBAGIAN')) AS StatusKirim,
              IFNULL((
                SELECT SUM(m.mst_stok_out)
                FROM tmasterstok m
                WHERE m.mst_noreferensi IN (
                  SELECT o.mo_nomor FROM tmutasiout_hdr o WHERE o.mo_so_nomor = x.Nomor
                )
              ), 0) AS keluar,
              IFNULL((
                SELECT mt_nomor FROM tmintabarang_hdr WHERE mt_so = x.Nomor LIMIT 1
              ), '') AS minta,
              IFNULL((
                SELECT SUM(mst_stok_in - mst_stok_out)
                FROM tmasterstokso
                WHERE mst_aktif = 'Y' AND mst_nomor_so = x.Nomor
              ), 0) AS pesan
            FROM (
              SELECT
                h.so_nomor AS Nomor,
                h.so_close AS sts,
                IFNULL((SELECT SUM(dd.sod_jumlah) FROM tso_dtl dd WHERE dd.sod_so_nomor = h.so_nomor), 0) AS QtySO,
                IFNULL((
                  SELECT SUM(dd.invd_jumlah)
                  FROM tinv_hdr hh
                  JOIN tinv_dtl dd ON dd.invd_inv_nomor = hh.inv_nomor
                  WHERE hh.inv_sts_pro = 0 AND hh.inv_nomor_so = h.so_nomor
                ), 0) AS QtyInv
              FROM tso_hdr h
              WHERE h.so_close = 0 AND h.so_aktif = 'Y' AND h.so_cab IN (?)
            ) x
          ) y
        ) z
        WHERE z.StatusFinal = 'OPEN'
      )
      SELECT h.so_cab AS cabang, d.sod_kode AS kode, d.sod_ukuran AS ukuran, SUM(d.sod_jumlah - IFNULL(d.sod_scanned, 0)) AS qty
      FROM open_so os
      JOIN tso_hdr h ON h.so_nomor = os.Nomor
      JOIN tso_dtl d ON d.sod_so_nomor = os.Nomor
      WHERE d.sod_jumlah > IFNULL(d.sod_scanned, 0)
      GROUP BY h.so_cab, d.sod_kode, d.sod_ukuran
    `,
      [activeCabangs],
    );

    // C. Ambil Permintaan Gantung (hanya yang masih segar, maksimal MINTA_BATAS_HARI hari)
    const [sudahMinta] = await connection.query(
      `
      SELECT mth.mt_cab AS cabang, mtd.mtd_kode AS kode, mtd.mtd_ukuran AS ukuran, SUM(mtd.mtd_jumlah) AS qty
      FROM tmintabarang_hdr mth
      JOIN tmintabarang_dtl mtd ON mtd.mtd_nomor = mth.mt_nomor
      WHERE mth.mt_closing = 'N' AND mth.mt_nomor NOT IN (SELECT sj_mt_nomor FROM tdc_sj_hdr WHERE sj_mt_nomor <> '')
        AND mth.mt_cab IN (?)
        AND mth.mt_tanggal >= DATE_SUB(CURDATE(), INTERVAL ? DAY)
      GROUP BY mth.mt_cab, mtd.mtd_kode, mtd.mtd_ukuran
    `,
      [activeCabangs, MINTA_BATAS_HARI],
    );

    // D. Ambil Packing List Gantung
    const [plGantung] = await connection.query(
      `
      SELECT plh.pl_cab_tujuan AS cabang, pld.pld_kode AS kode, pld.pld_ukuran AS ukuran, SUM(pld.pld_jumlah) AS qty
      FROM tpacking_list_hdr plh
      JOIN tpacking_list_dtl pld ON pld.pld_nomor = plh.pl_nomor
      WHERE plh.pl_status = 'O' AND plh.pl_cab_tujuan IN (?)
      GROUP BY plh.pl_cab_tujuan, pld.pld_kode, pld.pld_ukuran
    `,
      [activeCabangs],
    );

    // E. Ambil Surat Jalan Gantung
    const [sjGantung] = await connection.query(
      `
      SELECT sjh.sj_kecab AS cabang, sjd.sjd_kode AS kode, sjd.sjd_ukuran AS ukuran, SUM(sjd.sjd_jumlah) AS qty
      FROM tdc_sj_hdr sjh
      JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = sjh.sj_nomor
      WHERE sjh.sj_noterima = '' AND sjh.sj_mt_nomor = '' AND sjh.sj_kecab IN (?)
      GROUP BY sjh.sj_kecab, sjd.sjd_kode, sjd.sjd_ukuran
    `,
      [activeCabangs],
    );

    // F. Ambil Stok DC (Pusat)
    const [stokDc] = await connection.query(`
      SELECT mst_brg_kode AS kode, mst_ukuran AS ukuran, SUM(mst_stok_in - mst_stok_out) AS stok
      FROM tmasterstok 
      WHERE mst_aktif = 'Y' AND mst_cab = 'KDC'
      GROUP BY mst_brg_kode, mst_ukuran
    `);

    // F2. Ambil seluruh PL open lintas cabang untuk mengurangi stok bebas KDC
    const [plOpenAll] = await connection.query(`
      SELECT pld.pld_kode AS kode, pld.pld_ukuran AS ukuran, SUM(pld.pld_jumlah) AS qty
      FROM tpacking_list_hdr plh
      JOIN tpacking_list_dtl pld ON pld.pld_nomor = plh.pl_nomor
      WHERE plh.pl_status = 'O'
      GROUP BY pld.pld_kode, pld.pld_ukuran
    `);

    // G. Ambil atribut barang untuk pengelompokan & prioritas (P1/P2)
    const [jenisKainData] = await connection.query(`
      SELECT
        brg_kode AS kode,
        brg_jeniskain AS jeniskain,
        brg_lengan AS lengan,
        brg_tipe AS tipe,
        brg_warna AS warna
      FROM tbarangdc
      WHERE brg_aktif = 0 AND brg_logstok = 'Y'
    `);

    // =========================================================================
    // 4. MAPPING HASH MAP
    // =========================================================================
    const makeKey = (c, k, u) => `${c}|${k}|${u}`;
    const makeKeyDc = (k, u) => `${k}|${u}`;

    const mapStokToko = new Map(
      stokToko.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.stok),
      ]),
    );
    // [BARU] Map Pesanan
    const mapReady = new Map(
      stokReady.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.qty),
      ]),
    );
    const mapBooked = new Map(
      stokBooked.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.qty),
      ]),
    );

    const mapMinta = new Map(
      sudahMinta.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.qty),
      ]),
    );
    const mapPl = new Map(
      plGantung.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.qty),
      ]),
    );
    const mapSj = new Map(
      sjGantung.map((r) => [
        makeKey(r.cabang, r.kode, r.ukuran),
        Number(r.qty),
      ]),
    );
    const mapPlOpenAll = new Map(
      plOpenAll.map((r) => [makeKeyDc(r.kode, r.ukuran), Number(r.qty)]),
    );
    const mapStokDc = new Map(
      stokDc.map((r) => {
        const key = makeKeyDc(r.kode, r.ukuran);
        return [key, Number(r.stok) - (mapPlOpenAll.get(key) || 0)];
      }),
    );
    const mapJenisKain = new Map(
      jenisKainData.map((r) => [
        r.kode,
        (r.jeniskain || "LAINNYA").trim().toUpperCase(),
      ]),
    );

    // Klasifikasi barang untuk prioritas Combed 24s & Polo Lacos CVC Dewasa
    const mapBarangInfo = new Map(
      jenisKainData.map((r) => {
        const jenisKain = normText(r.jeniskain) || "LAINNYA";
        const lengan = normText(r.lengan);
        const tipeOk = TIPE_PRIORITAS.has(normText(r.tipe));
        const inScope =
          tipeOk &&
          ((jenisKain === KAIN_COMBED_24S && LENGAN_COMBED_24S.has(lengan)) ||
            (jenisKain === KAIN_POLO_CVC && LENGAN_POLO_DEWASA.has(lengan)));
        return [
          r.kode,
          {
            jenisKain,
            lengan,
            warna: normWarna(r.warna),
            inScope,
            isWarnaPareto: WARNA_PARETO.has(normWarna(r.warna)),
          },
        ];
      }),
    );

    // =========================================================================
    // 5. HITUNG DEMAND DAN PISAHKAN JALUR PRIORITAS, NORMAL, & KOSONG
    // =========================================================================
    const autoMintaP1 = {}; // 5 warna pareto Combed 24s + Polo Lacos CVC Dewasa
    const autoMintaP2 = {}; // Combed 24s + Polo Dewasa Top 10 (di luar P1)
    const autoMintaP3 = {}; // Stok fisik toko < 1 (di luar P1 & P2)
    const autoMintaNormal = {}; // Sisanya, per jenis kain
    const autoMintaKosong = {}; // Stok DC kosong

    for (const buf of storeBuffers) {
      const k = makeKey(buf.cabang, buf.kode, buf.ukuran);

      // [PERBAIKAN PERHITUNGAN STOK]
      // Fisik Murni - Booked/Ready
      const stokFisikKotor = mapStokToko.get(k) || 0;
      const ready = mapReady.get(k) || 0;
      const booked = mapBooked.get(k) || 0;

      // Stok Real yang bisa dikurangkan. Pakai Math.max agar tidak minus bila data SO rancu
      const stokFisik = Math.max(0, stokFisikKotor - ready - booked);

      const minta = mapMinta.get(k) || 0;
      const pl = mapPl.get(k) || 0;
      const sj = mapSj.get(k) || 0;

      const stokEfektif = stokFisik + minta + pl + sj;

      // Hanya isi jika total stok (termasuk yang dlm perjalanan) di bawah Minimal Buffer
      if (stokEfektif < buf.stokmin && buf.stokmin > 0) {
        // [PERBAIKAN] MINO dihitung dari Buffer - Stok Efektif, bukan Stok Fisik saja
        // agar barang yang sedang dikirim tidak diminta lagi!
        const mino = buf.stokmin - stokEfektif;

        if (mino > 0) {
          const dcKey = makeKeyDc(buf.kode, buf.ukuran);
          const currentDcStock = mapStokDc.get(dcKey) || 0;
          const jenisKain = mapJenisKain.get(buf.kode) || "LAINNYA";

          const info = mapBarangInfo.get(buf.kode);

          const payload = {
            kode: buf.kode,
            ukuran: buf.ukuran,
            mino,
            cabang: buf.cabang,
            stokToko: stokFisik,
            jenisKain,
            lengan: info?.lengan || "",
            warna: info?.warna || "",
          };

          if (currentDcStock > 10) {
            const isTop10Pareto = paretoSetByCabang[buf.cabang]?.has(
              `${buf.kode}|${buf.ukuran}`,
            );

            if (info?.inScope && info.isWarnaPareto) {
              // P1: 5 warna pareto (Combed 24s & Polo Dewasa)
              if (!autoMintaP1[buf.cabang]) autoMintaP1[buf.cabang] = [];
              autoMintaP1[buf.cabang].push(payload);
            } else if (info?.inScope && isTop10Pareto) {
              // P2: Top 10 di luar 5 warna (Combed 24s & Polo Dewasa)
              if (!autoMintaP2[buf.cabang]) autoMintaP2[buf.cabang] = [];
              autoMintaP2[buf.cabang].push(payload);
            } else if (stokFisik < 1) {
              // P3: stok fisik toko habis (semua barang)
              if (!autoMintaP3[buf.cabang]) autoMintaP3[buf.cabang] = [];
              autoMintaP3[buf.cabang].push(payload);
            } else {
              // P4: sisanya, per jenis kain
              const groupKey = `${buf.cabang}|${jenisKain}`;
              if (!autoMintaNormal[groupKey]) autoMintaNormal[groupKey] = [];
              autoMintaNormal[groupKey].push(payload);
            }
          } else {
            // Stok DC <= 10: jalur STOK DC KOSONG
            if (!autoMintaKosong[buf.cabang]) autoMintaKosong[buf.cabang] = [];
            autoMintaKosong[buf.cabang].push(payload);
          }
        }
      }
    }

    // =========================================================================
    // 6. INSERT DATABASE
    // =========================================================================
    const maxNumberMap = {};
    const timestampRec = format(new Date(), "yyyyMMddHHmmssSSS");
    let autoDocsCount = 0;

    const getNextNomor = async (cabangTarget) => {
      const prefix = `${cabangTarget}MT${format(new Date(), "yyMM")}`;
      if (maxNumberMap[prefix] === undefined) {
        const [maxRows] = await connection.query(
          `SELECT IFNULL(MAX(RIGHT(mt_nomor, 4)), 0) as maxNum FROM tmintabarang_hdr WHERE LEFT(mt_nomor, 9) = ?`,
          [prefix],
        );
        maxNumberMap[prefix] = parseInt(maxRows[0].maxNum, 10);
      }
      maxNumberMap[prefix]++;
      const mtNomor = `${prefix}${String(10000 + maxNumberMap[prefix]).slice(1)}`;
      const idrec = `${cabangTarget}MT${timestampRec}${String(maxNumberMap[prefix]).slice(-3)}`;
      return { mtNomor, idrec };
    };

    // Fungsi Bantuan untuk Chunking & Insert (dengan opsi applyLimit)
    const processInsert = async (
      cabangTarget,
      keteranganTitle,
      itemsArray,
      applyLimit = true,
    ) => {
      // Urut abjad (jenis kain > lengan > warna > ukuran) untuk memudahkan penyiapan
      const sortedItems = [...itemsArray].sort(compareAbjad);

      const chunks = [];
      let currentChunk = [];
      let currentSum = 0;
      const MAX_QTY_PER_DOC = 120;

      for (const item of sortedItems) {
        let remainingQty = item.mino;

        while (remainingQty > 0) {
          // Jika limit diterapkan, hitung sisa kuota. Jika tidak (Infinity), sisa kuota selalu aman.
          let spaceLeft = applyLimit ? MAX_QTY_PER_DOC - currentSum : Infinity;

          if (spaceLeft === 0) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentSum = 0;
            spaceLeft = MAX_QTY_PER_DOC;
          }

          const qtyToTake = applyLimit
            ? Math.min(remainingQty, spaceLeft)
            : remainingQty;

          currentChunk.push({
            kode: item.kode,
            ukuran: item.ukuran,
            mino: qtyToTake,
          });

          currentSum += qtyToTake;
          remainingQty -= qtyToTake;
        }
      }
      if (currentChunk.length > 0) chunks.push(currentChunk);

      for (const chunk of chunks) {
        const { mtNomor, idrec } = await getNextNomor(cabangTarget);
        await connection.query(
          `INSERT INTO tmintabarang_hdr 
           (mt_idrec, mt_nomor, mt_tanggal, mt_so, mt_cus, mt_cab, mt_ket, mt_otomatis, user_create, date_create) 
           VALUES (?, ?, NOW(), '', '', ?, ?, 'Y', 'SYSTEM', NOW())`,
          [idrec, mtNomor, cabangTarget, keteranganTitle],
        );
        const dtlValues = chunk.map((c) => [
          idrec,
          mtNomor,
          c.kode,
          c.ukuran,
          c.mino,
        ]);
        await connection.query(
          `INSERT INTO tmintabarang_dtl (mtd_idrec, mtd_nomor, mtd_kode, mtd_ukuran, mtd_jumlah) VALUES ?`,
          [dtlValues],
        );
        autoDocsCount++;
      }
    };

    // --- 6A. PRIORITAS 1: 5 WARNA PARETO (LIMIT 120) ---
    for (const [cabang, items] of Object.entries(autoMintaP1)) {
      if (items.length > 0) {
        await processInsert(
          cabang,
          "AUTO REPLENISHMENT - PRIORITAS 1 (5 WARNA PARETO)",
          items,
          true,
        );
      }
    }

    // --- 6B. PRIORITAS 2: TOP 10 DI LUAR 5 WARNA (LIMIT 120) ---
    for (const [cabang, items] of Object.entries(autoMintaP2)) {
      if (items.length > 0) {
        await processInsert(
          cabang,
          "AUTO REPLENISHMENT - PRIORITAS 2 (TOP 10 COMBED 24S & POLO)",
          items,
          true,
        );
      }
    }

    // --- 6B2. PRIORITAS 3: STOK TOKO < 1 (LIMIT 120) ---
    for (const [cabang, items] of Object.entries(autoMintaP3)) {
      if (items.length > 0) {
        await processInsert(
          cabang,
          "AUTO REPLENISHMENT - PRIORITAS 3 (STOK TOKO < 1)",
          items,
          true,
        );
      }
    }

    // --- 6C. INSERT JALUR NORMAL (DENGAN LIMIT 120) ---
    for (const [groupKey, items] of Object.entries(autoMintaNormal)) {
      if (items.length > 0) {
        const [cabang, jenisKain] = groupKey.split("|");
        await processInsert(
          cabang,
          `AUTO REPLENISHMENT - ${jenisKain}`,
          items,
          true,
        );
      }
    }

    // --- 6D. INSERT JALUR KOSONG (TANPA LIMIT) ---
    for (const [cabang, items] of Object.entries(autoMintaKosong)) {
      if (items.length > 0) {
        await processInsert(
          cabang,
          "AUTO REPLENISHMENT - STOK DC KOSONG",
          items,
          false,
        );
      }
    }

    await connection.commit();

    return {
      message: `Berhasil! ${autoDocsCount} Dokumen Minta Barang di-generate untuk pengiriman esok hari (${tomorrowDayName}) pada cabang: ${activeCabangs.join(", ")}.`,
      jalur_hijau_docs: autoDocsCount,
      jalur_kuning_items: 0,
    };
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "[CRON] Rollback gagal (koneksi sudah putus):",
          rollbackError.message,
        );
      }
    }
    throw error;
  } finally {
    if (connection) connection.release();
  }
};

// A. Ambil data dengan JOIN ke tbarangdc agar nama barang muncul
const getPendingAlokasi = async (cabang) => {
  const query = `
    SELECT 
        a.id, a.tanggal, a.cabang, a.kode, a.ukuran, a.urgensi, a.qty_kebutuhan, a.qty_alokasi,
        TRIM(CONCAT(b.brg_jeniskaos, ' ', b.brg_tipe, ' ', b.brg_lengan, ' ', b.brg_jeniskain, ' ', b.brg_warna)) as nama
    FROM tminta_alokasi a
    JOIN tbarangdc b ON a.kode = b.brg_kode
    WHERE a.cabang = ? AND a.status = 'PENDING'
  `;
  const [rows] = await pool.query(query, [cabang]);
  return rows;
};

// ====================================================================
// FUNGSI BARU UNTUK CONVERT ALOKASI DI FORM CREATE
// ====================================================================
const getAlokasiDetailByIds = async (ids) => {
  const query = `
    SELECT 
        a.id as alokasi_id, a.kode, a.ukuran, a.qty_alokasi,
        TRIM(CONCAT(IFNULL(b.brg_jeniskaos, ''), ' ', IFNULL(b.brg_tipe, ''), ' ', IFNULL(b.brg_lengan, ''), ' ', IFNULL(b.brg_jeniskain, ''), ' ', IFNULL(b.brg_warna, ''))) as nama,
        (SELECT brgd_harga FROM tbarangdc_dtl WHERE brgd_kode = a.kode AND brgd_ukuran = a.ukuran LIMIT 1) as harga
    FROM tminta_alokasi a
    JOIN tbarangdc b ON a.kode = b.brg_kode
    WHERE a.id IN (?)
  `;
  const [rows] = await pool.query(query, [ids]);
  return rows;
};

module.exports = {
  getSoDetailsForGrid,
  getBufferStokItems,
  save,
  loadForEdit,
  getProductDetailsForGrid,
  findByBarcode,
  lookupProducts,
  generateAutomasiMintaBarang,
  getPendingAlokasi,
  getAlokasiDetailByIds,
};
