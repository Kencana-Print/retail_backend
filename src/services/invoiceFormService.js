const pool = require("../config/database");
const {
  format,
  lastDayOfMonth,
  differenceInDays,
  getDate,
  addMonths,
} = require("date-fns");
const { validate } = require("uuid");
const { applyRoundingPolicy } = require("../lib/numberUtils");

// SO DTF yang sudah LHK lewat mutasi produksi Bordir (GP014) -> QC Cetak (GP010).
// Penghubung: tsalesorder.so_invdc berisi nomor SO DTF Kaosan; SPK menunjuk ke SO MANKSI
// lewat tspk.spk_so_ref. Lolos kalau total qty mutasi >= qty SO DTF.
const LHK_BORDIR_SQL = `
  SELECT x.nomor_dtf
    FROM (
      SELECT TRIM(so.so_invdc) AS nomor_dtf, SUM(h.mph_jumlah) AS qty_mutasi
        FROM kencanaprint.tsalesorder so
        JOIN kencanaprint.tspk s ON s.spk_so_ref = so.so_nomor
        JOIN kencanaprint.tmutasiproduksi_hdr h ON h.mph_spk_nomor = s.spk_nomor
       WHERE TRIM(so.so_invdc) <> ''
         AND h.mph_gdgasal = 'GP014'
         AND h.mph_gdgtujuan = 'GP010'
       GROUP BY TRIM(so.so_invdc)
    ) x
    JOIN (
      SELECT sdd_nomor, SUM(sdd_jumlah) AS qty_dtf
        FROM tsodtf_dtl
       GROUP BY sdd_nomor
    ) q ON q.sdd_nomor = x.nomor_dtf
   WHERE x.qty_mutasi >= q.qty_dtf
`;

// helper: format ke MySQL DATETIME (yyyy-MM-dd HH:mm:ss)
const toSqlDateTime = (value) => {
  if (!value) return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  return format(d, "yyyy-MM-dd HH:mm:ss");
};

// helper: format ke MySQL DATE (yyyy-MM-dd)
const toSqlDate = (value) => {
  if (!value) return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  return format(d, "yyyy-MM-dd");
};

async function getSisaStokSO(connection, nomorSO, kodeBarang, ukuran) {
  const sql = `
      SELECT 
        COALESCE(SUM(mst_stok_in),0) - COALESCE(SUM(mst_stok_out),0) AS sisa
      FROM tmasterstokso
      WHERE mst_nomor_so = ?
        AND mst_brg_kode = ?
        AND mst_ukuran = ?
        AND mst_aktif = 'Y'
  `;
  const [rows] = await connection.query(sql, [nomorSO, kodeBarang, ukuran]);
  return Number(rows?.[0]?.sisa || 0);
}

// [BARU] Aturan diskon khusus PER CUSTOMER (di luar aturan umum getKprItemDiscount).
// Dipakai untuk customer franchise/prioritas yang punya kesepakatan sendiri,
// beda dari tiering diskon KPR umum.
const CUSTOMER_SPECIFIC_DISCOUNT_RULES = {
  "K-00011": {
    defaultDiscountPersen: 5, // semua item TANPA harga khusus otomatis kena ini
    noDiscountKeywords: ["PENDEK ANAK", "PANJANG ANAK"], // 0% — tidak ikut default 5% ataupun tiering umum
  },
};

const getCustomerSpecificDiscount = (cusKode, namaBarang) => {
  const rule = CUSTOMER_SPECIFIC_DISCOUNT_RULES[cusKode];
  if (!rule) return null; // tidak ada rule khusus, biarkan fallback ke getKprItemDiscount umum

  const nama = (namaBarang || "").toUpperCase();
  if (rule.noDiscountKeywords.some((k) => nama.includes(k))) {
    return 0;
  }
  return rule.defaultDiscountPersen;
};

// [BARU] Customer yang TIDAK BOLEH punya diskon faktur persen di header
// (inv_disc1). Diskon untuk customer ini WAJIB hanya di level item (invd_disc).
const CUSTOMERS_NO_HEADER_DISCOUNT = ["KPR00014"];

const isNoHeaderDiscountCustomer = (cusKode) =>
  CUSTOMERS_NO_HEADER_DISCOUNT.includes((cusKode || "").toUpperCase());

// --- HELPER DISKON PRIORITAS KPR ---
const getKprItemDiscount = (namaBarang, kategori, cusKode = "") => {
  const nama = (namaBarang || "").toUpperCase();
  const kat = (kategori || "").toUpperCase();

  // ==============================================================================
  // PRIORITAS 0: ITEM NEW ARRIVAL (Pengecualian khusus)
  // ==============================================================================
  if (
    nama.includes("KO POLOS OVERSIZED KANTONG VICTORY COTTON DARK GREY") ||
    nama.includes("LL POLOS PANJANG JAKET RUNNING BIRU MUDA") ||
    nama.includes("LL POLOS PANJANG JAKET RUNNING HITAM")
  ) {
    return 5;
  }

  // ==============================================================================
  // PRIORITAS 1: PENGECEKAN BAHAN SPESIFIK (Tidak peduli Reguler atau Sesional)
  // ==============================================================================

  if (nama.includes("KATUN AIR")) return 10;
  if (nama.includes("CARLOS")) return 5;
  if (nama.includes("DBF")) return 5;
  if (nama.includes("JERSEY")) return 5;
  if (nama.includes("SWEATER")) return 5;
  if (nama.includes("CROPTOP") || nama.includes("CROP ")) return 5;
  if (nama.includes("BATWING")) return 5;

  // ==============================================================================
  // PRIORITAS 2: PENGECEKAN KATEGORI / JENIS TERTENTU (15%, atau 12,5% khusus KPR00022)
  // ==============================================================================

  if (kat !== "SESIONAL" && kat !== "SESSIONAL") {
    const isEligible15 =
      (kat === "REGULER" &&
        nama.includes("COMBED") &&
        (nama.includes("24S") || nama.includes("30S"))) ||
      nama.includes("PENDEK ANAK") ||
      nama.includes("PANJANG ANAK") ||
      /\bANAK\b/.test(nama) ||
      nama.includes("TUNIK") ||
      nama.includes("HOODIE") ||
      /\bPOLO\b/.test(nama);

    if (isEligible15) {
      // [BARU] Customer K-00110 dapat rate khusus 10% HANYA untuk
      // Combed 24S dan Polo Lacos CVC — item lain yang masuk bucket 15%
      // (misal Combed 30S, Hoodie, Tunik, Anak) tetap 15% seperti biasa.
      if (cusKode === "K-00110") {
        const isCombed24s =
          kat === "REGULER" && nama.includes("COMBED") && nama.includes("24S");
        const isPoloLacosCvc =
          /\bPOLO\b/.test(nama) &&
          nama.includes("LACOS") &&
          nama.includes("CVC");
        if (isCombed24s || isPoloLacosCvc) return 10;
      }

      // [BARU] Customer KPR00022 dapat rate khusus 12,5% menggantikan 15% umum
      if (cusKode === "KPR00022") return 12.5;
      return 15;
    }
  }
  // ==============================================================================
  // PRIORITAS 3: DEFAULT SESIONAL
  // ==============================================================================
  if (kat === "SESIONAL" || kat === "SESSIONAL") return 10;

  return 0;
};

// [BARU] Satu titik keputusan diskon per item — dipakai baik saat load SJ
// pertama kali, MAUPUN saat customer diganti belakangan (recalc).
const computeItemDiscount = (cusKode, namaBarang, kategori, harga, cabang) => {
  const customDiscount = getCustomerSpecificDiscount(cusKode, namaBarang);
  if (customDiscount !== null) {
    return {
      disc: customDiscount,
      diskon: customDiscount > 0 ? (harga * customDiscount) / 100 : 0,
    };
  }

  if (cabang === "KPR") {
    const kprDiscountPersen = getKprItemDiscount(namaBarang, kategori, cusKode);
    if (kprDiscountPersen > 0) {
      return {
        disc: kprDiscountPersen,
        diskon: (harga * kprDiscountPersen) / 100,
      };
    }
  }

  return { disc: 0, diskon: 0 };
};

// [BARU] Hitung ulang diskon untuk sekumpulan item — dipanggil frontend
// setiap kali customer dipilih/diganti SETELAH grid sudah terisi dari SJ.
const recalcKprDiscountForItems = (cusKode, items, cabang) => {
  return items.map((item) => {
    const { disc, diskon } = computeItemDiscount(
      cusKode,
      item.nama,
      item.kategori,
      item.harga,
      cabang,
    );
    return { kode: item.kode, ukuran: item.ukuran, disc, diskon };
  });
};

// =========================================================================
// PROMO GRAND OPENING K12 — Free Item Tracker & Tier Diskon
// =========================================================================

// [BARU] Mirror dari frontend src/constants/promoConfig.ts (PROMO_GRAND_OPENING_K12).
// WAJIB disinkronkan manual kalau nilainya berubah — backend tidak baca file frontend.
const FREE_ITEM_PROMO_RULES = {
  "PRO-2025-004": {
    minBelanja: 40000,
  },
};

// [BARU] Mirror dari frontend promoConfig.ts (PROMO_ANNIVERSARY_B3G1).
// WAJIB disinkronkan manual kalau berubah.
const PROMO_B3G1 = {
  proNomor: "PRO-2026-023",
  cabang: [
    "K01",
    "K02",
    "K03",
    "K04",
    "K05",
    "K06",
    "K07",
    "K08",
    "K09",
    "K10",
    "K11",
    "K12",
    "K13",
  ],
  minPaidQty: 3,
  namaContains: "COMBED 24S",
  kategoriAllowed: ["REGULER", "SESIONAL"],
};

// [BARU] Mirror dari frontend promoConfig.ts (PROMO_KF1_SHORTPANT).
// WAJIB disinkronkan manual kalau berubah.
const PROMO_KF1 = {
  proNomor: "PRO-2026-024",
  cabang: "KF1",
  minBelanja: 100000,
  giftKodes: ["2600045", "2600046", "2600047"],
};

// [BARU] Mirror dari frontend promoConfig.ts (PROMO_KF1_STICKER). WAJIB disinkronkan manual.
const PROMO_KF1_STICKER = {
  proNomor: "PRO-2026-026",
  cabang: "KF1",
  stickerKode: "2500053",
  stickerUkuran: "A8",
};

// Mirror dari promoConfig.ts, harus sama persis
const KF1_STICKER_EXCLUDE_NAMA = [
  "KIDDIFY LEGGING",
  "KIDDIFY LONG 7/8 PANT",
  "KIDDIFY SHORT PANT",
];
const KF1_STICKER_KODES = ["2500053", "2500060"];

const B3G1_SIZE_ORDER = {
  XS: 1,
  S: 2,
  M: 3,
  L: 4,
  XL: 5,
  "2XL": 6,
  XXL: 6,
  "3XL": 7,
  XXXL: 7,
  "4XL": 8,
  XXXXL: 8,
  "5XL": 9,
  XXXXXL: 9,
};

const getB3g1SizeRank = (ukuran) => {
  const s = (ukuran || "").toUpperCase().trim();
  if (B3G1_SIZE_ORDER[s] !== undefined) return B3G1_SIZE_ORDER[s];
  const numeric = parseInt(s, 10);
  if (!isNaN(numeric)) return numeric + 100;
  return 999;
};

const isB3g1EligibleLine = (item) =>
  (item.nama || "").toUpperCase().includes(PROMO_B3G1.namaContains) &&
  PROMO_B3G1.kategoriAllowed.includes((item.kategori || "").toUpperCase());

/**
 * Validasi server-side Anniversary Buy 3 Get 1. Tidak memakai tracker/kuota:
 * tidak ada batas per customer, RETAIL boleh. Dipanggil dalam transaction saveData.
 */
const validateB3g1FreeGift = async (connection, items, cabang) => {
  const gifts = items.filter((i) => i.isFreeGift);
  if (gifts.length !== 1 || Number(gifts[0].jumlah) !== 1) {
    throw new Error(
      "Promo Buy 3 Get 1 hanya boleh 1 pcs hadiah gratis per transaksi.",
    );
  }

  if (!PROMO_B3G1.cabang.includes(cabang)) {
    throw new Error("Promo Buy 3 Get 1 tidak berlaku di cabang ini.");
  }

  const [promoRows] = await connection.query(
    `SELECT p.pro_nomor
       FROM tpromo p
       JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor
      WHERE p.pro_nomor = ? AND c.pc_cab = ?
        AND CURDATE() BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
      LIMIT 1`,
    [PROMO_B3G1.proNomor, cabang],
  );
  if (promoRows.length === 0) {
    throw new Error("Promo Buy 3 Get 1 tidak aktif untuk cabang/tanggal ini.");
  }

  if (!isB3g1EligibleLine(gifts[0])) {
    throw new Error("Hadiah gratis harus barang COMBED 24S.");
  }

  const paid = items.filter(
    (i) =>
      i.kode && !i.isFreeGift && Number(i.jumlah) > 0 && isB3g1EligibleLine(i),
  );
  const paidQty = paid.reduce((sum, i) => sum + Number(i.jumlah), 0);
  if (paidQty < PROMO_B3G1.minPaidQty) {
    throw new Error(
      `Hadiah Buy 3 Get 1 tidak valid: pembelian COMBED 24S baru ${paidQty} pcs (minimal ${PROMO_B3G1.minPaidQty} pcs).`,
    );
  }

  const smallest = paid.reduce((min, cur) =>
    getB3g1SizeRank(cur.ukuran) < getB3g1SizeRank(min.ukuran) ? cur : min,
  );
  const smallestUkuran = (smallest.ukuran || "").toUpperCase().trim();
  const giftUkuran = (gifts[0].ukuran || "").toUpperCase().trim();
  const giftRank = getB3g1SizeRank(giftUkuran);
  const smallestRank = getB3g1SizeRank(smallestUkuran);
  const sizeOk =
    giftRank === 999 || smallestRank === 999
      ? giftUkuran === smallestUkuran
      : giftRank <= smallestRank;
  if (!sizeOk) {
    throw new Error(
      `Ukuran hadiah Buy 3 Get 1 maksimal ${smallestUkuran} (ukuran terkecil yang dibeli), tidak boleh lebih besar.`,
    );
  }

  if (paid.some((i) => Number(i.diskonPersen) > 0 || Number(i.diskonRp) > 0)) {
    throw new Error(
      "Promo Buy 3 Get 1 tidak bisa digabung dengan Maps Review 5% atau Diskon Member.",
    );
  }
};

/**
 * Validasi server-side promo Kiddify KF1 (belanja min 100k free 1 Short Pant).
 * Tanpa tracker/kuota. Dipanggil dalam transaction saveData.
 */
const validateKf1FreeGift = async (
  connection,
  items,
  cabang,
  header,
  opsi = {},
) => {
  const gifts = items.filter((i) => i.isFreeGift);
  if (gifts.length !== 1 || Number(gifts[0].jumlah) !== 1) {
    throw new Error(
      "Promo Free Short Pant hanya boleh 1 pcs hadiah per transaksi.",
    );
  }

  if (cabang !== PROMO_KF1.cabang) {
    throw new Error("Promo Free Short Pant hanya berlaku di cabang KF1.");
  }

  // Hadiah yang sudah tercatat di SO tidak perlu dicek ulang masa promo dan stoknya
  // (SO lama tetap bisa diedit setelah promo berakhir; stok sudah dipesan)
  if (!opsi.hadiahSudahTercatat) {
    const [promoRows] = await connection.query(
      `SELECT p.pro_nomor
         FROM tpromo p
         JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor
        WHERE p.pro_nomor = ? AND c.pc_cab = ?
          AND CURDATE() BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
        LIMIT 1`,
      [PROMO_KF1.proNomor, cabang],
    );
    if (promoRows.length === 0) {
      throw new Error(
        "Promo Free Short Pant tidak aktif untuk cabang/tanggal ini.",
      );
    }
  }

  const gift = gifts[0];
  if (!PROMO_KF1.giftKodes.includes(String(gift.kode || "").trim())) {
    throw new Error(
      "Hadiah gratis harus Short Pant promo (kode 2600045 / 2600046 / 2600047).",
    );
  }
  if (Number(gift.harga) !== 0) {
    throw new Error("Harga hadiah Short Pant harus Rp0.");
  }

  const paid = items.filter(
    (i) => i.kode && !i.isFreeGift && Number(i.jumlah) > 0,
  );
  const subtotal = paid.reduce(
    (sum, i) => sum + (Number(i.harga) || 0) * (Number(i.jumlah) || 0),
    0,
  );
  if (subtotal < PROMO_KF1.minBelanja) {
    throw new Error(
      `Hadiah Short Pant tidak valid: total belanja Rp${subtotal.toLocaleString("id-ID")} (minimal Rp${PROMO_KF1.minBelanja.toLocaleString("id-ID")}).`,
    );
  }

  if (
    paid.some((i) => Number(i.diskonPersen) > 0 || Number(i.diskonRp) > 0) ||
    Number(header?.diskonPersen2) > 0
  ) {
    throw new Error(
      "Promo Free Short Pant tidak bisa digabung dengan Maps Review 5% atau Diskon Member.",
    );
  }

  if (!opsi.hadiahSudahTercatat) {
    // Stok hadiah harus ada (kode+ukuran yang sama dengan baris lain ikut dihitung)
    const [stokRows] = await connection.query(
      `SELECT IFNULL(SUM(mst_stok_in - mst_stok_out), 0) AS stok
         FROM tmasterstok
        WHERE mst_aktif = 'Y' AND mst_cab = ?
          AND mst_brg_kode = ? AND mst_ukuran = ?`,
      [cabang, gift.kode, gift.ukuran],
    );
    const qtyDiInvoice = items
      .filter((i) => i.kode === gift.kode && i.ukuran === gift.ukuran)
      .reduce((sum, i) => sum + Number(i.jumlah || 0), 0);
    if (Number(stokRows[0]?.stok || 0) < qtyDiInvoice) {
      throw new Error(
        `Stok hadiah Short Pant (${gift.kode} ukuran ${gift.ukuran}) tidak mencukupi.`,
      );
    }
  }
};

/**
 * Hadiah di invoice yang dibuat dari SO sudah divalidasi saat SO disimpan.
 * Di sini cukup pastikan baris hadiah memang tercatat sebagai hadiah gratis di SO tsb
 * (mencegah hadiah "siluman" ditambahkan ke invoice parsial).
 */
const validateGiftFromSo = async (connection, nomorSo, items) => {
  const gifts = items.filter((i) => i.isFreeGift);
  for (const gift of gifts) {
    if (Number(gift.harga) !== 0 || Number(gift.jumlah) > 1) {
      throw new Error("Hadiah gratis harus berharga Rp0 dan maksimal 1 pcs.");
    }
    const [rows] = await connection.query(
      `SELECT sod_idrec
         FROM tso_dtl
        WHERE sod_so_nomor = ? AND sod_kode = ? AND sod_ukuran = ?
          AND sod_is_free_gift = 'Y'
        LIMIT 1`,
      [nomorSo, gift.kode, gift.ukuran || ""],
    );
    if (rows.length === 0) {
      throw new Error(
        `Hadiah ${gift.kode} tidak tercatat sebagai hadiah gratis di SO ${nomorSo}.`,
      );
    }
  }
};

/**
 * Validasi server-side free Sticker DTF A8 (1 pcs per pcs kaos KIDDIFY PENDEK).
 * Baris sticker = kode 2500053 ukuran A8 harga 0. Tanpa baris itu, tidak ada yang divalidasi.
 */
const isKf1StickerEligibleLine = (item) => {
  if (!item.kode || item.isFreeGift) return false;
  if (KF1_STICKER_KODES.includes(String(item.kode).trim())) return false;
  const nama = (item.nama || "").toUpperCase();
  return !KF1_STICKER_EXCLUDE_NAMA.some((x) => nama.includes(x));
};

const validateKf1Sticker = async (connection, items, cabang) => {
  const stickers = items.filter(
    (i) =>
      !i.isFreeGift &&
      String(i.kode || "").trim() === PROMO_KF1_STICKER.stickerKode &&
      (i.ukuran || "").toUpperCase().trim() ===
        PROMO_KF1_STICKER.stickerUkuran &&
      Number(i.harga) === 0 &&
      Number(i.jumlah) > 0,
  );
  if (stickers.length === 0) return;

  if (cabang !== PROMO_KF1_STICKER.cabang) {
    throw new Error("Sticker DTF A8 gratis hanya berlaku di cabang KF1.");
  }

  const [promoRows] = await connection.query(
    `SELECT p.pro_nomor
       FROM tpromo p
       JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor
      WHERE p.pro_nomor = ? AND c.pc_cab = ?
        AND CURDATE() BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
      LIMIT 1`,
    [PROMO_KF1_STICKER.proNomor, cabang],
  );
  if (promoRows.length === 0) {
    throw new Error(
      "Promo Sticker DTF A8 gratis tidak aktif untuk cabang/tanggal ini.",
    );
  }

  const stickerQty = stickers.reduce((s, i) => s + Number(i.jumlah), 0);
  const eligibleQty = items
    .filter((i) => Number(i.jumlah) > 0 && isKf1StickerEligibleLine(i))
    .reduce((s, i) => s + Number(i.jumlah), 0);

  if (stickerQty > eligibleQty) {
    throw new Error(
      `Sticker DTF A8 gratis (${stickerQty} pcs) melebihi jumlah kaos yang dibeli (${eligibleQty} pcs). Celana (Legging, Long 7/8 Pant, Short Pant) tidak dihitung.`,
    );
  }
};

// [REVISI] Subtotal pemicu minimal belanja sekarang dari SEMUA barang di
// keranjang, tidak dibatasi kategori/nama tertentu — konsisten dengan
// aturan frontend (calcFreeGiftEligibleSubtotal di promoConfig.ts).
const calcFreeGiftEligibleSubtotal = (items) => {
  return items.reduce((sum, item) => {
    if (!item.kode || item.isFreeGift) return sum;
    return sum + (Number(item.harga) || 0) * (Number(item.jumlah) || 0);
  }, 0);
};
/**
 * Cek apakah customer masih berhak dapat item gratis untuk promo tertentu.
 * Dipakai frontend untuk menampilkan/menyembunyikan tombol "+ Tambah Hadiah Gratis".
 */
const checkFreeItemQuota = async (proNomor, cusKode) => {
  // [BARU] Cek nama customer, tolak jika RETAIL
  const [custRows] = await pool.query(
    `SELECT cus_nama FROM tcustomer WHERE cus_kode = ?`,
    [cusKode],
  );
  const custNama = (custRows[0]?.cus_nama || "").toUpperCase();
  if (custNama.includes("RETAIL")) {
    return { available: false, sisaKuota: 0, reason: "CUSTOMER_RETAIL" };
  }

  const [countRows] = await pool.query(
    `SELECT COUNT(*) AS jumlah FROM tpromo_free_item_tracker WHERE pft_pro_nomor = ?`,
    [proNomor],
  );
  const sisaKuota = 100 - Number(countRows[0].jumlah);

  if (sisaKuota <= 0) {
    return { available: false, sisaKuota: 0, reason: "KUOTA_HABIS" };
  }

  const [existingRows] = await pool.query(
    `SELECT pft_id FROM tpromo_free_item_tracker WHERE pft_pro_nomor = ? AND pft_cus_kode = ?`,
    [proNomor, cusKode],
  );

  if (existingRows.length > 0) {
    return { available: false, sisaKuota, reason: "CUSTOMER_SUDAH_DAPAT" };
  }

  return { available: true, sisaKuota, reason: null };
};

/**
 * Dipanggil DI DALAM transaction saveData (bukan endpoint terpisah), agar
 * atomic dengan penyimpanan invoice. FOR UPDATE mencegah race condition
 * saat mendekati kuota 100 dari beberapa kasir bersamaan.
 */
const reserveFreeItemSlot = async (
  connection,
  proNomor,
  cusKode,
  invoiceNomor,
  kodeBarangGratis,
  customerHp = "", // [BARU] opsional, untuk referensi/tampilan
  customerNama = "", // [BARU] opsional, untuk referensi/tampilan
  eligibleSubtotal = null, // [BARU] subtotal item eligible di keranjang, untuk cek minimal belanja
) => {
  if ((customerNama || "").toUpperCase().includes("RETAIL")) {
    throw new Error(
      "Customer RETAIL tidak berhak atas hadiah gratis promo ini.",
    );
  }

  // [BARU] Validasi minimal belanja server-side — pertahanan kedua,
  // backend tidak boleh percaya begitu saja gate yang sudah dilewati frontend.
  const rule = FREE_ITEM_PROMO_RULES[proNomor];
  if (rule && eligibleSubtotal !== null && eligibleSubtotal < rule.minBelanja) {
    throw new Error(
      `Syarat minimal belanja Rp${rule.minBelanja.toLocaleString("id-ID")} untuk hadiah gratis belum terpenuhi.`,
    );
  }

  const [countRows] = await connection.query(
    `SELECT COUNT(*) AS jumlah FROM tpromo_free_item_tracker WHERE pft_pro_nomor = ? FOR UPDATE`,
    [proNomor],
  );
  const jumlahTerpakai = Number(countRows[0].jumlah);

  if (jumlahTerpakai >= 100) {
    throw new Error("Kuota 100 hadiah gratis untuk promo ini sudah habis.");
  }

  const [existingRows] = await connection.query(
    `SELECT pft_id FROM tpromo_free_item_tracker WHERE pft_pro_nomor = ? AND pft_cus_kode = ? FOR UPDATE`,
    [proNomor, cusKode],
  );

  if (existingRows.length > 0) {
    throw new Error(
      "Customer ini sudah pernah mendapat hadiah gratis pada promo ini.",
    );
  }

  await connection.query(
    `INSERT INTO tpromo_free_item_tracker
      (pft_pro_nomor, pft_cus_kode, pft_customer_hp, pft_customer_nama, pft_urutan_ke, pft_transaksi_nomor, pft_kode_barang_gratis)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      proNomor,
      cusKode,
      customerHp || "",
      customerNama || "",
      jumlahTerpakai + 1,
      invoiceNomor,
      kodeBarangGratis,
    ],
  );

  return { urutanKe: jumlahTerpakai + 1 };
};

/**
 * Ambil aturan diskon bertingkat (tier) per promo — untuk Mekanisme A.
 */
const getTierDiskonByPromo = async (proNomor) => {
  const [rows] = await pool.query(
    `SELECT ptd_prioritas, ptd_tipe_match, ptd_kata_kunci, ptd_exclude_kata_kunci, ptd_persen, ptd_min_belanja
     FROM tpromo_tier_diskon
     WHERE ptd_pro_nomor = ?
     ORDER BY ptd_prioritas ASC`,
    [proNomor],
  );
  return rows;
};

// --- FUNGSI GENERATE NOMOR ---
const generateNewInvNumber = async (gudang, tanggal) => {
  const date = new Date(tanggal);
  const prefix = `${gudang}.INV.${format(date, "yyMM")}.`;
  const query = `
        SELECT IFNULL(MAX(RIGHT(inv_nomor, 4)), 0) + 1 AS next_num
        FROM tinv_hdr 
        WHERE inv_nomor LIKE ?;
    `;
  const [rows] = await pool.query(query, [`${prefix}%`]);
  const nextNumber = rows[0].next_num.toString().padStart(4, "0");
  return `${prefix}${nextNumber}`;
};

// --- FUNGSI LOOKUP ---
const searchSo = async (term, page, itemsPerPage, user) => {
  const offset = (page - 1) * itemsPerPage;
  const searchTerm = `%${term || ""}%`;
  const isKpr = user.cabang === "KPR";

  // Baris barang stok: bukan custom, bukan SD, bukan jasa/file
  const barisStok = `dd.sod_custom = 'N'
        AND IFNULL(dd.sod_sd_nomor, '') = ''
        AND dd.sod_kode NOT LIKE 'JASA%'
        AND dd.sod_kode NOT LIKE '%FILE%'
        AND IFNULL(ab.brg_logstok, '') <> 'J'`;

  // --- SUBQUERY UNTUK KALKULASI SYARAT INVOICE ---
  const subQuery = `
        SELECT 
            h.so_nomor AS Nomor, 
            h.so_tanggal AS Tanggal,
            h.so_cus_kode AS KdCus, 
            c.cus_nama AS Customer, 
            c.cus_alamat AS Alamat,
            c.cus_kota AS Kota,
            h.so_dipakai_dtf AS DipakaiDtf,
            
            -- 1. Total Qty Pesanan Keseluruhan
            IFNULL((SELECT SUM(dd.sod_jumlah) 
                    FROM tso_dtl dd 
                    WHERE dd.sod_so_nomor = h.so_nomor), 0) AS qtyso,

            -- 1.A Total Qty Pesanan Fisik (Wajib Mutasi: Bukan Custom, Bukan Jasa)
            IFNULL((SELECT SUM(dd.sod_jumlah) 
                    FROM tso_dtl dd 
                    WHERE dd.sod_so_nomor = h.so_nomor 
                      AND dd.sod_custom = 'N' 
                      AND dd.sod_kode NOT LIKE 'JASA%'), 0) AS qtyFisikWajibMutasi,
                    
            -- 2. Total Qty yang sudah di-Invoice (Belum lunas total)
            IFNULL((SELECT SUM(dd.invd_jumlah) 
                    FROM tinv_dtl dd 
                    JOIN tinv_hdr hh ON hh.inv_nomor = dd.invd_inv_nomor 
                    WHERE hh.inv_sts_pro = 0 
                    AND hh.inv_nomor_so = h.so_nomor), 0) AS qtyinv,
                    
           -- 3. Total Qty yang sudah di-Scan (Ready) + Mutasi In (Pusat)
            (
                IFNULL((SELECT SUM(dd.sod_scanned) 
                        FROM tso_dtl dd 
                        WHERE dd.sod_so_nomor = h.so_nomor), 0)
                +
                IFNULL((SELECT SUM(md.mid_jumlah) 
                        FROM tmutasiin_dtl md 
                        JOIN tmutasiin_hdr mh ON mh.mi_nomor = md.mid_nomor 
                        WHERE mh.mi_so_nomor = h.so_nomor), 0)
            ) AS qtyscanned,
                    
            -- 4. Total Mutasi Stok SO (Hanya menghitung barang fisik)
            IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
                    FROM tmasterstokso m 
                    WHERE m.mst_aktif = 'Y' 
                    AND m.mst_nomor_so = h.so_nomor), 0) AS qtymutated,
                    
            -- 5. Cek Total SO DTF yang terkait dengan SO ini
            IFNULL((SELECT COUNT(DISTINCT dd.sod_sd_nomor) 
                    FROM tso_dtl dd 
                    WHERE dd.sod_so_nomor = h.so_nomor 
                      AND dd.sod_sd_nomor IS NOT NULL 
                      AND dd.sod_sd_nomor != ''), 0) AS total_so_dtf,
                    
            -- 6. Cek LHK yang sudah dibuat (Harus match dengan jumlah SO DTF)
            IFNULL((SELECT COUNT(DISTINCT l.nomor_dtf)
                    FROM (
                      SELECT sodtf AS nomor_dtf FROM tdtf
                      UNION ALL
                      SELECT spk_nomor AS nomor_dtf FROM kencanaprint.tdtf
                      UNION ALL
                      ${LHK_BORDIR_SQL}
                    ) l
                    JOIN tso_dtl dd ON dd.sod_sd_nomor = l.nomor_dtf
                    WHERE dd.sod_so_nomor = h.so_nomor), 0) AS lhk_created

            ,
            -- 7. Qty barang stok di SO
            IFNULL((SELECT SUM(dd.sod_jumlah)
                    FROM tso_dtl dd
                    LEFT JOIN tbarangdc ab ON ab.brg_kode = dd.sod_kode
                    WHERE dd.sod_so_nomor = h.so_nomor AND ${barisStok}), 0) AS qtyBarangSO,

            -- 8. Qty barang stok yang sudah di-invoice
            IFNULL((SELECT SUM(id.invd_jumlah)
                    FROM tinv_dtl id
                    JOIN tinv_hdr ih ON ih.inv_nomor = id.invd_inv_nomor
                    LEFT JOIN tbarangdc ac ON ac.brg_kode = id.invd_kode
                    WHERE ih.inv_sts_pro = 0
                      AND ih.inv_nomor_so = h.so_nomor
                      AND IFNULL(id.invd_sd_nomor, '') = ''
                      AND id.invd_kode <> 'CUSTOM'
                      AND id.invd_kode NOT LIKE 'JASA%'
                      AND id.invd_kode NOT LIKE '%FILE%'
                      AND IFNULL(ac.brg_logstok, '') <> 'J'), 0) AS qtyBarangInv,

            -- 9. Jumlah baris barang stok yang sudah ada di stok pesanan
            IFNULL((SELECT COUNT(*)
                    FROM tso_dtl dd
                    LEFT JOIN tbarangdc ab ON ab.brg_kode = dd.sod_kode
                    WHERE dd.sod_so_nomor = h.so_nomor
                      AND ${barisStok}
                      AND IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out)
                                    FROM tmasterstokso m
                                   WHERE m.mst_aktif = 'Y'
                                     AND m.mst_cab = ${pool.escape(user.cabang)}
                                     AND m.mst_brg_kode = dd.sod_kode
                                     AND m.mst_ukuran = dd.sod_ukuran
                                     AND m.mst_nomor_so = dd.sod_so_nomor), 0) > 0), 0) AS qtyStokSiap
            
        FROM tso_hdr h
        LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
        WHERE h.so_aktif = "Y" 
          AND h.so_close = 0 
          AND h.so_cab = ?
          ${isKpr ? `AND h.so_tanggal >= ${pool.escape(KPR_SO_MULAI_BERLAKU)}` : ""}
    `;

  // --- FILTER UTAMA (Aturan Bisnis) ---
  // KPR tidak memakai stok pesanan; syarat "barang sudah siap" hanya untuk toko
  const syaratSiap = isKpr
    ? ""
    : `AND (x.qtyStokSiap > 0                           -- Ada barang stok yang sudah siap
               OR x.qtyBarangSO - x.qtyBarangInv <= 0)     -- Atau tinggal layanan`;

  const baseQuery = `
        FROM (${subQuery}) AS x 
        WHERE x.qtyinv < x.qtyso                           -- Belum sepenuhnya di-invoice
          ${syaratSiap}
    `;

  const searchWhere = `AND (x.Nomor LIKE ? OR x.Customer LIKE ?)`;

  // Parameter Query (Subquery params selalu di depan karena dieksekusi dulu)
  const countParams = [user.cabang];
  const dataParams = [user.cabang];

  if (term) {
    countParams.push(searchTerm, searchTerm);
    dataParams.push(searchTerm, searchTerm);
  }

  // Hitung Total Data (untuk pagination)
  const countQuery = `SELECT COUNT(*) AS total ${baseQuery} ${term ? searchWhere : ""}`;
  const [countRows] = await pool.query(countQuery, countParams);

  dataParams.push(itemsPerPage, offset);

  // Ambil Data Item
  const dataQuery = `
        SELECT 
            x.Nomor,
            x.Tanggal, 
            x.Customer,
            x.Alamat,
            x.Kota
        ${baseQuery} 
        ${term ? searchWhere : ""} 
        ORDER BY x.Nomor DESC 
        LIMIT ? OFFSET ?
    `;

  const [items] = await pool.query(dataQuery, dataParams);

  return { items, total: countRows[0].total };
};

const TOLERANSI_TOTAL_RP = 500; // selisih maksimal total layar vs server (pembulatan)

const CABANG_BEBAS_LHK = ["K01", "K03"];

// Pecah diskon SO penuh menjadi komponen base (P1/manual) dan Maps
const hitungSplitDiskonSo = ({
  diskonTotal,
  persenMaps,
  mapsAktif,
  brutoNetSo,
}) => {
  let base = diskonTotal;
  let maps = 0;
  if (mapsAktif && brutoNetSo > 0) {
    const p2 = persenMaps / 100;
    base = Math.round((diskonTotal - p2 * brutoNetSo) / (1 - p2));
    maps = Math.round(diskonTotal - base);
    if (base < 0) base = 0;
    if (maps < 0) maps = 0;
  }
  return { base, maps };
};

// Bagian diskon SO untuk satu invoice: proporsional terhadap net baris yang diambil,
// invoice terakhir (semua sisa qty habis) mengambil sisa diskon.
const hitungDiskonInvoice = ({
  diskonSo,
  diskonMapsSo,
  brutoNetSo,
  netDiambil,
  diskonTerpakai,
  isTerakhir,
}) => {
  const sisaDiskon = Math.max(0, diskonSo - diskonTerpakai);
  let total = isTerakhir
    ? sisaDiskon
    : brutoNetSo > 0
      ? Math.round((diskonSo * netDiambil) / brutoNetSo)
      : 0;
  total = Math.min(total, sisaDiskon);
  const maps = diskonSo > 0 ? Math.round((total * diskonMapsSo) / diskonSo) : 0;
  return { total, maps, base: total - maps };
};

// Alokasi sisa & qty siap tagih per baris SO. db = pool atau connection.
// items WAJIB urut sod_nourut dan punya: sodIdrec, qtySo, kode, ukuran_asli,
// isCustomRaw, logstok, noSoDtf, stokPesanan. Hasil ditulis ke item.qtyso (sisa),
// item.qtySiap, item.alasanTidakSiap.
const alokasiBarisSo = async (
  db,
  soNomor,
  items,
  excludeInv = "",
  lewatiLhk = false,
  bebasSiap = false,
) => {
  const [linkedRows] = await db.query(
    `SELECT d.invd_sod_idrec AS idrec, SUM(d.invd_jumlah) AS qty
       FROM tinv_dtl d
       JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_nomor_so = ? AND h.inv_sts_pro = 0 AND h.inv_nomor <> ?
        AND d.invd_sod_idrec <> ''
      GROUP BY d.invd_sod_idrec`,
    [soNomor, excludeInv],
  );
  // Invoice lama (belum punya penunjuk baris): dihitung per kode+ukuran
  const [legacyRows] = await db.query(
    `SELECT d.invd_kode AS kode, d.invd_ukuran AS ukuran, SUM(d.invd_jumlah) AS qty
       FROM tinv_dtl d
       JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_nomor_so = ? AND h.inv_sts_pro = 0 AND h.inv_nomor <> ?
        AND d.invd_sod_idrec = ''
      GROUP BY d.invd_kode, d.invd_ukuran`,
    [soNomor, excludeInv],
  );
  const [lhkRows] = await db.query(
    `SELECT DISTINCT l.nomor_dtf
       FROM (
         SELECT sodtf AS nomor_dtf FROM tdtf
         UNION ALL
         SELECT spk_nomor AS nomor_dtf FROM kencanaprint.tdtf
         UNION ALL
         ${LHK_BORDIR_SQL}
       ) l
       JOIN tso_dtl d ON d.sod_sd_nomor = l.nomor_dtf
      WHERE d.sod_so_nomor = ?`,
    [soNomor],
  );
  const [invAktifRows] = await db.query(
    `SELECT COUNT(*) AS n, IFNULL(SUM(inv_disc), 0) AS diskon
       FROM tinv_hdr
      WHERE inv_nomor_so = ? AND inv_sts_pro = 0 AND inv_nomor <> ?`,
    [soNomor, excludeInv],
  );

  const linkedMap = new Map(linkedRows.map((r) => [r.idrec, Number(r.qty)]));
  const legacyPool = new Map(
    legacyRows.map((r) => [`${r.kode}||${r.ukuran}`, Number(r.qty)]),
  );
  const lhkSet = new Set(lhkRows.map((r) => r.nomor_dtf));
  const stokPesananPool = new Map();

  for (const item of items) {
    const qtySo = Number(item.qtySo || 0);
    const key = `${item.kode}||${item.ukuran_asli}`;
    const kodeUp = String(item.kode || "").toUpperCase();
    const isCustom = item.isCustomRaw === "Y";
    // "Layanan": jasa, file, custom, dan baris sablon SO DTF (sod_custom bisa 'N' setelah SD terbentuk)
    const layanan =
      isCustom ||
      !!item.noSoDtf ||
      item.logstok === "J" ||
      kodeUp.startsWith("JASA") ||
      kodeUp.includes("FILE");

    const linked = linkedMap.get(item.sodIdrec) || 0;
    const legacyAvail = legacyPool.get(key) || 0;
    const legacyPakai = Math.min(legacyAvail, Math.max(0, qtySo - linked));
    legacyPool.set(key, legacyAvail - legacyPakai);
    const sisa = Math.max(0, qtySo - linked - legacyPakai);
    // KPR: qty tagih sebatas sisa SO (tanpa syarat stok pesanan/LHK/scan)
    if (bebasSiap) {
      item.isLayanan = layanan;
      item.qtyso = sisa;
      item.qtySiap = sisa;
      item.alasanTidakSiap = "";
      continue;
    }

    let siap = 0;
    let alasan = "";
    if (layanan) {
      siap = sisa;
      if (isCustom || item.noSoDtf) {
        if (!item.noSoDtf) {
          siap = 0;
          alasan = "Belum ada SO DTF";
        } else if (!lewatiLhk && !lhkSet.has(item.noSoDtf)) {
          siap = 0;
          alasan = "Belum LHK";
        }
      }
    } else {
      // Barang stok: siap hanya kalau sudah di stok pesanan (discan + dimutasi)
      if (!stokPesananPool.has(key)) {
        stokPesananPool.set(key, Math.max(0, Number(item.stokPesanan || 0)));
      }
      const pool = stokPesananPool.get(key);
      siap = Math.min(sisa, pool);
      stokPesananPool.set(key, pool - siap);
      if (siap < sisa) alasan = "Belum masuk stok pesanan";
    }

    item.isLayanan = layanan;
    item.qtyso = sisa;
    item.qtySiap = siap;
    item.alasanTidakSiap = alasan;
  }

  // Layanan baru siap kalau ada barang stok yang siap (selama masih ada barang yang belum ditagih)
  const adaBarangBelumDitagih = items.some((i) => !i.isLayanan && i.qtyso > 0);
  const adaBarangSiap = items.some((i) => !i.isLayanan && i.qtySiap > 0);
  if (adaBarangBelumDitagih && !adaBarangSiap) {
    for (const item of items) {
      if (item.isLayanan && item.qtySiap > 0) {
        item.qtySiap = 0;
        item.alasanTidakSiap = "Menunggu barang siap";
      }
    }
  }

  return {
    adaInvoiceAktif: Number(invAktifRows[0].n) > 0,
    diskonTerpakaiRp: Number(invAktifRows[0].diskon || 0),
    adaBarangBelumDitagih,
  };
};

const getSoDetailsForGrid = async (soNomor, user) => {
  let headerQuery, itemsQuery;
  let headerParams = [soNomor];
  let itemsParams = [user.cabang, soNomor, soNomor];

  // KPR: nomor SO memakai query SO biasa; nomor SJ (invoice lama) memakai query SJ
  const refKpr =
    user.cabang === "KPR" ? await getReferensiKpr(pool, soNomor) : null;
  const jalurSjKpr = user.cabang === "KPR" && refKpr?.jenis !== "SO";

  if (jalurSjKpr) {
    headerQuery = `
           SELECT 
            h.sj_nomor AS nomorSo, h.sj_tanggal AS tanggal,
            m.mt_cus AS kode, c.cus_nama AS nama, c.cus_alamat AS alamat, c.cus_kota AS kota, c.cus_telp AS telp,
            IFNULL(j.so_top, 0) AS top, DATE_ADD(h.sj_tanggal, INTERVAL IFNULL(j.so_top, 0) DAY) AS tanggalTempo,
            IFNULL(j.so_sc, "") AS salesCounter,
            IFNULL(j.so_disc, 0) AS diskonRp, IFNULL(j.so_disc1, 0) AS diskonPersen1, 
            IFNULL(j.so_ppn, 0) AS ppnPersen, IFNULL(j.so_bkrm, 0) AS biayaKirim,
            IFNULL(CONCAT(x.clh_level, " - ", x.level_nama), "") AS level
        FROM tdc_sj_hdr h
        LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
        LEFT JOIN tso_hdr j ON j.so_nomor = m.mt_so
        LEFT JOIN tcustomer c ON c.cus_kode = m.mt_cus
        LEFT JOIN (
            SELECT i.clh_cus_kode, i.clh_level, l.level_nama 
            FROM tcustomer_level_history i 
            LEFT JOIN tcustomer_level l ON l.level_kode = i.clh_level
            WHERE i.clh_cus_kode = m.mt_cus 
            ORDER BY i.clh_tanggal DESC 
            LIMIT 1
        ) x ON x.clh_cus_kode = c.cus_kode
        WHERE h.sj_kecab = ? AND h.sj_nomor = ?;
        `;
    headerParams.unshift(user.cabang); // Tambahkan cabang di awal parameter

    itemsQuery = `
            SELECT
                d.sjd_kode AS kode, b.brgd_barcode AS barcode,
                TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
                d.sjd_ukuran AS ukuran,
                d.sjd_jumlah AS qtyso,
                COALESCE(
                  i.sod_harga,
                  (SELECT hc.hc_harga FROM tbarangdc_harga_cabang hc
                    WHERE hc.hc_cab = ${pool.escape(user.cabang)} AND hc.hc_brg_kode = d.sjd_kode
                      AND hc.hc_ukuran = d.sjd_ukuran AND hc.hc_aktif = 1 LIMIT 1),
                  b.brgd_harga
                ) AS harga,
                IFNULL(i.sod_diskon, 0) AS diskonRp,
                IFNULL(i.sod_disc, 0) AS diskonPersen,
                i.sod_ph_nomor AS noPengajuanHarga,
                b.brgd_hpp AS hpp, a.brg_logstok AS logstok,
                IFNULL(
                  (SELECT SUM(m.mst_stok_in - m.mst_stok_out)
                  FROM tmasterstokso m
                  WHERE m.mst_aktif = 'Y'
                    AND m.mst_cab = ?
                    AND m.mst_brg_kode = d.sod_kode
                    AND m.mst_ukuran = d.sod_ukuran
                    AND m.mst_nomor_so = d.sod_so_nomor),  -- <-- TAMBAHKAN BARIS INI
                  0
                ) AS stok
            FROM tdc_sj_dtl d
            LEFT JOIN tdc_sj_hdr h ON d.sjd_nomor = h.sj_nomor
            LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
            LEFT JOIN tso_dtl i ON i.sod_so_nomor = m.mt_so AND i.sod_kode = d.sjd_kode AND i.sod_ukuran = d.sjd_ukuran
            LEFT JOIN tbarangdc a ON a.brg_kode = d.sjd_kode
            LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.sjd_kode AND b.brgd_ukuran = d.sjd_ukuran
            WHERE d.sjd_nomor = ?;
        `;
    itemsParams = [user.cabang, soNomor];
  } else {
    // Logika untuk cabang selain KPR (mengambil dari SO)
    headerQuery = `
            SELECT 
                h.so_nomor AS nomorSo, h.so_tanggal AS tanggal,
                h.so_dateline AS dateline,
                h.so_cus_kode AS kode, c.cus_nama AS nama, c.cus_alamat AS alamat, c.cus_kota AS kota, c.cus_telp AS telp,
                h.so_top AS top, DATE_ADD(h.so_tanggal, INTERVAL h.so_top DAY) AS tanggalTempo,
                h.so_sc AS salesCounter,
                h.so_disc AS diskonRp, h.so_disc1 AS diskonPersen1, h.so_disc2 AS diskonPersen2,
                h.so_pro_nomor,
                h.so_pro_nama,
                h.so_ppn AS ppnPersen, h.so_bkrm AS biayaKirim,
                CONCAT(h.so_cus_level, " - ", l.level_nama) AS level,
                h.so_jenisorder AS jenisOrderKode,
                jo.jo_nama AS jenisOrderNama,
                h.so_namadtf AS namaDtf,

                h.so_mp_nomor_pesanan AS mpNomorPesanan,
                h.so_mp_resi AS mpResi,
                h.so_is_marketplace AS isMarketplace
            FROM tso_hdr h
            LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
            LEFT JOIN tcustomer_level l ON l.level_kode = h.so_cus_level
            LEFT JOIN kencanaprint.tjenisorder jo ON jo.jo_kode = h.so_jenisorder
            WHERE h.so_nomor = ?;
        `;
    itemsQuery = `
            SELECT 
    d.sod_kode AS kode,
    b.brgd_barcode AS barcode,
    COALESCE(
        d.sod_custom_nama,
        f.sd_nama,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna))
    ) AS nama,
    d.sod_ukuran AS ukuran_asli,
    d.sod_ukuran AS ukuran_dtf,
    d.sod_custom_data AS custom_json,
    d.sod_harga AS harga,
    d.sod_diskon AS diskonRp,
    d.sod_disc AS diskonPersen,
    d.sod_ph_nomor AS noPengajuanHarga,
    d.sod_sd_nomor AS noSoDtf,
    d.sod_is_free_gift AS isFreeGiftRaw,
    a.brg_ktgp AS kategori,
    b.brgd_hpp AS hpp,
    a.brg_logstok AS logstok,
    -- [FIX 1] AMBIL STOK PESANAN (tmasterstokso)
        IFNULL(
          (SELECT SUM(m.mst_stok_in - m.mst_stok_out)
           FROM tmasterstokso m
           WHERE m.mst_aktif = 'Y'
             AND m.mst_cab = ?
             AND m.mst_brg_kode = d.sod_kode
             AND m.mst_ukuran = d.sod_ukuran
             AND m.mst_nomor_so = d.sod_so_nomor),
          0
        ) AS stokPesanan,

        -- [FIX 2] AMBIL STOK FISIK (tmasterstok) - Untuk referensi
        IFNULL(
          (SELECT SUM(f.mst_stok_in - f.mst_stok_out)
           FROM tmasterstok f
           WHERE f.mst_aktif = 'Y'
             AND f.mst_cab = ?
             AND f.mst_brg_kode = d.sod_kode
             AND f.mst_ukuran = d.sod_ukuran),
          0
        ) AS stokFisik,

        d.sod_idrec AS sodIdrec,
        d.sod_scanned AS sodScanned,
        d.sod_nourut AS nourut,
        d.sod_jumlah AS qtySo,
        d.sod_custom AS isCustomRaw
FROM tso_dtl d
    LEFT JOIN tbarangdc a 
        ON a.brg_kode = d.sod_kode
    LEFT JOIN tbarangdc_dtl b 
        ON b.brgd_kode = d.sod_kode AND b.brgd_ukuran = d.sod_ukuran

    LEFT JOIN tsodtf_hdr f 
        ON f.sd_nomor = d.sod_sd_nomor                -- nama dari SO-DTF

    WHERE d.sod_so_nomor = ?
    ORDER BY d.sod_nourut;
`;
    itemsParams = [user.cabang, user.cabang, soNomor];
  }

  const [headerRows] = await pool.query(headerQuery, headerParams);
  if (headerRows.length === 0)
    throw new Error("Data Header SO/SJ tidak ditemukan.");

  // Inisialisasi headerData dengan spread row pertama
  const headerData = { customer: {}, ...headerRows[0] };

  // 1. Masukkan data spesifik customer ke objek customer
  headerData.customer = {
    kode: headerRows[0].kode,
    nama: headerRows[0].nama,
    alamat: headerRows[0].alamat,
    kota: headerRows[0].kota,
    telp: headerRows[0].telp,
    level: headerRows[0].level,
    // JANGAN taruh data MP di sini
  };

  // 2. [FIX] Masukkan data Marketplace ke ROOT headerData
  headerData.mpNomorPesanan = headerRows[0].mpNomorPesanan || "";
  headerData.mpResi = headerRows[0].mpResi || "";
  headerData.isMarketplace = headerRows[0].isMarketplace === "Y";

  // 3. Data lain
  headerData.jenisOrderKode = headerRows[0].jenisOrderKode || null;
  headerData.jenisOrderNama = headerRows[0].jenisOrderNama || null;
  headerData.namaDtf = headerRows[0].namaDtf || null;

  headerData.so_pro_nomor = headerRows[0].so_pro_nomor || "";
  headerData.so_pro_nama = headerRows[0].so_pro_nama || "";

  const [items] = await pool.query(itemsQuery, itemsParams);
  const isKpr = jalurSjKpr;

  // ===== HITUNG SISA & QTY SIAP TAGIH PER BARIS SO =====
  let adaInvoiceAktif = false;
  let diskonTerpakaiRp = 0;

  if (!isKpr) {
    ({ adaInvoiceAktif, diskonTerpakaiRp } = await alokasiBarisSo(
      pool,
      soNomor,
      items,
      "",
      CABANG_BEBAS_LHK.includes(user.cabang),
      user.cabang === "KPR", // KPR (jalur SO): qty tagih = sisa SO
    ));
  }

  // =======================================================================
  // --- NOMINAL DISKON SO (PENUH) — BASIS SAMA DENGAN calculateTotals SoCreateView ---
  // bruto = SEMUA baris SO (qty penuh) x (harga - diskon item), termasuk jasa
  // =======================================================================
  const brutoNetSo = items.reduce((sum, item) => {
    const qty = isKpr ? Number(item.qtyso || 0) : Number(item.qtySo || 0);
    return sum + qty * (Number(item.harga || 0) - Number(item.diskonRp || 0));
  }, 0);

  const soDiskonTotal = Number(headerRows[0].diskonRp || 0); // so_disc (gabungan)
  const soDiskonP2 = Number(headerRows[0].diskonPersen2 || 0); // so_disc2
  const soNomorPromo = headerRows[0].so_pro_nomor || "";
  const mapsAktif = soNomorPromo.includes("PRO-2026-003") && soDiskonP2 > 0;

  const { base: diskonBaseRp, maps: diskonMapsRp } = hitungSplitDiskonSo({
    diskonTotal: soDiskonTotal,
    persenMaps: soDiskonP2,
    mapsAktif,
    brutoNetSo,
  });

  headerData.diskonBaseRp = diskonBaseRp; // diskon SO penuh (komponen P1/manual)
  headerData.diskonMapsRp = diskonMapsRp; // diskon SO penuh (komponen Maps)
  headerData.brutoNetSo = brutoNetSo;
  headerData.diskonTerpakaiRp = diskonTerpakaiRp; // total inv_disc invoice aktif SO ini
  headerData.adaInvoiceAktif = adaInvoiceAktif;
  // Biaya kirim hanya ditagih di invoice pertama
  if (!isKpr && adaInvoiceAktif) headerData.biayaKirim = 0;

  const dpQuery = `
        SELECT 
            h.sh_nomor AS nomor, 
            h.sh_tanggal AS tanggal,
            IF(h.sh_jenis=0, "TUNAI", IF(h.sh_jenis=1, "TRANSFER", "GIRO")) AS jenis,
            (h.sh_nominal - IFNULL((SELECT SUM(d.sd_bayar) FROM tsetor_dtl d WHERE d.sd_sh_nomor = h.sh_nomor), 0)) AS nominal
        FROM tsetor_hdr h
        WHERE h.sh_otomatis = "N" AND h.sh_so_nomor = ? HAVING nominal > 0;
    `;
  const [dps] = await pool.query(dpQuery, [soNomor]);

  return { header: headerData, items, dps };
};

const searchUnpaidDp = async (customerKode, user) => {
  const query = `
    SELECT 
      h.sh_nomor AS nomor, 
      IF(h.sh_jenis=0, "TUNAI", IF(h.sh_jenis=1, "TRANSFER", "GIRO")) AS jenis,
      (h.sh_nominal - IFNULL((SELECT SUM(d.sd_bayar) FROM tsetor_dtl d WHERE d.sd_sh_nomor = h.sh_nomor), 0)) AS nominal
    FROM tsetor_hdr h
    WHERE h.sh_cus_kode = ? 
      AND h.sh_cab = ?
      AND h.sh_is_locked = 'N' 
    HAVING nominal > 0;
  `;
  const [rows] = await pool.query(query, [customerKode, user.cabang]);
  return rows;
};

const loadForEdit = async (nomor, user) => {
  /* ============================
     1) Ambil HEADER (lengkap + member)
     ============================ */
  const headerQuery = `
    SELECT 
        h.*,
        c.cus_nama,
        c.cus_alamat,
        c.cus_kota,
        c.cus_telp,

        -- LEVEL CUSTOMER
        COALESCE(l.level_nama, '') AS level_nama,
        COALESCE(CONCAT(h.inv_cus_level, ' - ', l.level_nama), h.inv_cus_level, '') AS xLevel,

        -- SO
        o.so_tanggal,

        -- Gudang
        g.gdg_nama,

        /* === DATA MEMBER === */
        h.inv_mem_hp,
        h.inv_mem_nama,
        h.inv_mem_alamat,
        h.inv_mem_gender,
        h.inv_mem_usia,
        h.inv_mem_referensi,

        /* === PROMO INFO === */
        p.pro_judul AS namaPromo

    FROM tinv_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
    LEFT JOIN tcustomer_level l ON l.level_kode = h.inv_cus_level
    LEFT JOIN tso_hdr o ON o.so_nomor = h.inv_nomor_so
    LEFT JOIN tgudang g ON g.gdg_kode = h.inv_cab
    LEFT JOIN tpromo p ON p.pro_nomor = h.inv_pro_nomor -- Join ke promo
    WHERE h.inv_nomor = ?
  `;
  const [headerRows] = await pool.query(headerQuery, [nomor]);
  if (headerRows.length === 0) throw new Error("Data Invoice tidak ditemukan.");
  const header = headerRows[0];

  header.nomorPromo = header.inv_pro_nomor || "";
  header.namaPromo = header.namaPromo || "";

  const [fskCheckRows] = await pool.query(
    `SELECT 1 FROM tform_setorkasir_dtl WHERE fskd_inv = ? LIMIT 1`,
    [nomor],
  );
  const isLockedFsk = fskCheckRows.length > 0;

  /* ============================
     2) Ambil DETAILS
        Lengkap + harga asli, harga setelah diskon,
        promo lipat (logika sama seperti getDetails)
     ============================ */
  const itemsQuery = `
    SELECT 
        d.invd_kode,
        d.invd_ukuran,
        d.invd_jumlah,
        d.invd_harga,
        d.invd_disc,
        d.invd_diskon,
        d.invd_is_free_gift AS isFreeGiftRaw,
        d.invd_nourut,

        COALESCE(
            TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan,
                        ' ', a.brg_jeniskain, ' ', a.brg_warna)),
            f.sd_nama
        ) AS nama_barang,

        b.brgd_barcode AS barcode,
        a.brg_ktgp AS kategori,

        IFNULL((
            SELECT SUM(m.mst_stok_in - m.mst_stok_out)
            FROM tmasterstok m
            WHERE m.mst_aktif = 'Y'
              AND m.mst_cab = ?
              AND m.mst_brg_kode = d.invd_kode
              AND m.mst_ukuran = d.invd_ukuran
        ), 0) AS stok,

        IFNULL((
            SELECT SUM(m.mst_stok_in - m.mst_stok_out)
            FROM tmasterstokso m
            WHERE m.mst_aktif = 'Y'
              AND m.mst_cab = ?
              AND m.mst_brg_kode = d.invd_kode
              AND m.mst_ukuran = d.invd_ukuran
              AND m.mst_nomor_so = d.invd_kode
        ), 0) AS stokSO,

        IFNULL((
            SELECT SUM(dd.sod_jumlah)
            FROM tso_dtl dd
            WHERE dd.sod_so_nomor = h.inv_nomor_so
              AND dd.sod_kode = d.invd_kode
              AND dd.sod_ukuran = d.invd_ukuran
        ), 0) AS qtySO,

        (SELECT p.pro_lipat 
         FROM tpromo p 
         WHERE p.pro_nomor = h.inv_pro_nomor LIMIT 1) AS lipat,

       (
        SELECT COUNT(*) 
        FROM tinv_dtl t2
        WHERE t2.invd_inv_nomor = h.inv_nomor
          AND t2.invd_diskon > 0
          AND t2.invd_nourut < d.invd_nourut
      ) AS prevDiscountCount

    FROM tinv_hdr h
    LEFT JOIN (
      SELECT
        invd_inv_nomor, invd_kode, invd_ukuran,
        SUM(invd_jumlah) AS invd_jumlah,
        MAX(invd_harga) AS invd_harga,
        MAX(invd_disc) AS invd_disc,
        MAX(invd_diskon) AS invd_diskon,
        MAX(invd_is_free_gift) AS invd_is_free_gift,
        MIN(invd_nourut) AS invd_nourut
      FROM tinv_dtl
      WHERE invd_inv_nomor = ?
      GROUP BY invd_kode, invd_ukuran, invd_harga, invd_diskon
    ) d ON d.invd_inv_nomor = h.inv_nomor
    LEFT JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.invd_kode
    LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.invd_kode AND b.brgd_ukuran = d.invd_ukuran
    WHERE h.inv_nomor = ?
    ORDER BY d.invd_nourut
  `;
  const [rawItems] = await pool.query(itemsQuery, [
    user.cabang,
    user.cabang,
    nomor,
    nomor,
  ]);

  /* ============================
     3) NORMALISASI & HITUNG DISKON
     ============================ */
  const items = rawItems.map((row) => {
    const hargaAsli = Number(row.invd_harga || 0);
    const diskRp = Number(row.invd_diskon || 0);
    const discPersen = Number(row.invd_disc || 0);
    const qty = Number(row.invd_jumlah || 0);

    // Tentukan harga setelah diskon (untuk perhitungan total per baris)
    // Jika ada promo tidak kelipatan, cek prevDiscountCount
    let hargaSetelah = 0;
    if (row.lipat === "N" && row.prevDiscountCount > 0) {
      hargaSetelah = hargaAsli; // harga normal, diskon dibatalkan
    } else {
      // Diskon per unit = (Diskon Rp Langsung + (Harga * Persen/100))
      // Tapi biasanya di DB invd_diskon sudah fix Rp per unit
      hargaSetelah = applyRoundingPolicy(hargaAsli - diskRp);
    }

    return {
      kode: row.invd_kode,
      ukuran: row.invd_ukuran,
      jumlah: qty,

      barcode: row.barcode,
      stok: row.stok,
      stokSO: row.stokSO,
      qtySO: row.qtySO,

      nama_barang: row.nama_barang,
      kategori: row.kategori,

      hargaAsli,
      diskonRp: diskRp,
      diskonPersen: discPersen,
      harga: hargaSetelah,

      total: applyRoundingPolicy(hargaSetelah * qty),
      nourut: row.invd_nourut,

      terhitungPromo: (diskRp > 0 || discPersen > 0) && !!header.inv_pro_nomor,
      isFreeGift: row.isFreeGiftRaw === "Y",
    };
  });

  /* ============================
     4) Ambil data DP yang pernah dipakai
     ============================ */
  const dpQuery = `
    SELECT 
        h.sh_nomor AS nomor,
        h.sh_tanggal AS tanggal,
        CASE 
          WHEN h.sh_jenis = 0 THEN 'TUNAI'
          WHEN h.sh_jenis = 1 THEN 'TRANSFER'
          ELSE 'GIRO'
        END AS jenis,
        d.sd_bayar AS nominal
    FROM tsetor_dtl d
    JOIN tsetor_hdr h ON h.sh_nomor = d.sd_sh_nomor
    WHERE d.sd_inv = ? 
      AND d.sd_ket = 'DP LINK DARI INV'
  `;
  const [dps] = await pool.query(dpQuery, [nomor]);

  /* ============================
     RETURN
     ============================ */
  return { header, items, dps, isLockedFsk };
};

/**
 * BARU: cari unit by serial buat proses scan-jual langsung (walk-in,
 * tanpa SO). Validasi status harus DI_TOKO (showroom, siap dijual).
 */
const findUnitForSale = async (serial, gudang) => {
  const [unitRows] = await pool.query(
    `SELECT unit_serial, unit_kode, unit_ukuran, unit_status
     FROM tbarangdc_unit WHERE unit_serial = ?`,
    [serial],
  );
  if (unitRows.length === 0) {
    const err = new Error("QR tidak dikenali.");
    err.statusCode = 404;
    throw err;
  }
  const unit = unitRows[0];
  if (unit.unit_status !== "DI_TOKO") {
    throw new Error(
      `Unit ini berstatus '${unit.unit_status}', bukan stok showroom yang bisa dijual langsung.`,
    );
  }

  const [detail] = await pool.query(
    `SELECT
       TRIM(CONCAT(h.brg_jeniskaos," ",h.brg_tipe," ",h.brg_lengan," ",h.brg_jeniskain," ",h.brg_warna)) AS nama,
       d.brgd_barcode AS barcode, d.brgd_harga AS harga, d.brgd_hrg3 AS harga3, d.brgd_hpp AS hpp,
       h.brg_ktgp AS kategori
     FROM tbarangdc_dtl d
     LEFT JOIN tbarangdc h ON h.brg_kode = d.brgd_kode
     WHERE d.brgd_kode = ? AND d.brgd_ukuran = ?`,
    [unit.unit_kode, unit.unit_ukuran],
  );

  return {
    unitSerial: unit.unit_serial,
    kode: unit.unit_kode,
    ukuran: unit.unit_ukuran,
    nama: detail[0]?.nama || "",
    barcode: detail[0]?.barcode || "",
    harga: Number(detail[0]?.harga) || 0,
    harga3: Number(detail[0]?.harga3) || 0,
    hpp: Number(detail[0]?.hpp) || 0,
    kategori: detail[0]?.kategori || "",
  };
};

const saveData = async (payload, user) => {
  const connection = await pool.getConnection();
  try {
    // [BARU] 1. CEK IDEMPOTENCY (Mencegah Double Input)
    // Ambil idrec dari payload header (yang digenerate frontend)
    const frontendIdRec = payload.header.idrec;
    if (payload.isNew && frontendIdRec) {
      // Cek apakah idrec ini sudah ada di database?
      const [dupCheck] = await connection.query(
        "SELECT inv_nomor FROM tinv_hdr WHERE inv_idrec = ? LIMIT 1",
        [frontendIdRec],
      );

      if (dupCheck.length > 0) {
        // JIKA SUDAH ADA:
        // Jangan error, tapi kembalikan sukses palsu atau info bahwa sudah tersimpan.
        // Ini menangani kasus: Request 1 sukses tapi response lambat (timeout),
        // User klik lagi (Request 2). Request 2 harus tau kalau data sudah masuk.

        connection.release(); // Lepas koneksi karena kita return early
        return {
          message: `Invoice sudah tersimpan sebelumnya (Duplicate prevented).`,
          nomor: dupCheck[0].inv_nomor,
          isDuplicate: true, // Flag opsional buat frontend
        };
      }
    }

    await connection.beginTransaction();

    // =========================================================
    // [BARU] AMBIL SESI KASIR AKTIF
    // =========================================================
    const [sesiRows] = await connection.query(
      "SELECT sesi_id FROM tkasir_sesi WHERE cabang = ? AND status IN ('OPEN', 'PAUSED') ORDER BY waktu_buka DESC LIMIT 1",
      [user.cabang],
    );
    const activeSesiId = sesiRows.length > 0 ? sesiRows[0].sesi_id : null;

    // [TAMBAHAN GEMBOK - FIX UNTUK KPR & NON-STORE]
    // Deteksi apakah cabang adalah toko reguler (K01, K02, dst)
    const isStoreUser = /^K\d+/.test(user.cabang);

    // Hanya wajibkan Sesi Kasir jika dia adalah Toko Reguler
    if (isStoreUser && !activeSesiId) {
      throw new Error(
        "Gagal menyimpan transaksi: Sesi Kasir belum dibuka! Silakan Buka Shift terlebih dahulu.",
      );
    }
    // =========================================================

    const { header, items, dps, payment, isNew, pins, totals, tipeKunjungan } =
      payload;
    const nomorInv = header.nomor;

    // [BARU] ⬇️⬇️⬇️ TARUH DI SINI ⬇️⬇️⬇️
    // Paksa inv_disc1 = 0 untuk customer tertentu — diskon faktur
    // persen tidak boleh nempel di header, cukup di detail per item.
    const diskonPersen1ForHdr = isNoHeaderDiscountCustomer(header.customer.kode)
      ? 0
      : header.diskonPersen1 || 0;

    // [BARU] Logika Penggabungan ID Promo
    // Jika header.nomorPromo ada (Promo Bulanan), dan diskonPersen2 ada (Promo Maps), gabungkan ID-nya!
    let finalPromoID = header.nomorPromo || "";
    if (header.diskonPersen2 === 5) {
      if (finalPromoID && finalPromoID !== "PRO-2026-003") {
        finalPromoID = `${finalPromoID},PRO-2026-003`; // Gabungkan dengan koma
      } else {
        finalPromoID = "PRO-2026-003"; // Cuma ada promo Maps
      }
    }

    if (!isNew && nomorInv) {
      const [rows] = await pool.query(
        "SELECT 1 FROM tform_setorkasir_dtl WHERE fskd_inv = ? LIMIT 1",
        [nomorInv],
      );
      if (rows.length > 0) {
        throw new Error(
          `Invoice ${nomorInv} sudah masuk Form Setoran Kasir — tidak bisa diubah.`,
        );
      }
    }

    // Invoice parsial dari SO tidak boleh diubah detailnya (penunjuk baris SO akan putus)
    if (!isNew && header.nomor) {
      const [terhubung] = await connection.query(
        `SELECT 1 FROM tinv_dtl WHERE invd_inv_nomor = ? AND invd_sod_idrec <> '' LIMIT 1`,
        [header.nomor],
      );
      if (terhubung.length > 0) {
        throw new Error(
          "Invoice dari SO tidak bisa diubah setelah terbit. Gunakan retur jika ada koreksi.",
        );
      }
    }

    // KPR: tentukan jalur invoice. Nomor referensi bisa SO atau SJ.
    // SO bertanggal >= KPR_SO_MULAI_BERLAKU wajib ditagih lewat SO (SJ hanya penerimaan
    // barang). SJ lama (SO sebelum tanggal itu / tanpa SO) tetap lewat jalur SJ.
    let kprModeSo = false;
    if (isNew && header.gudang.kode === "KPR" && header.nomorSo) {
      const ref = await getReferensiKpr(connection, header.nomorSo);
      if (!ref) throw new Error(`Referensi ${header.nomorSo} tidak ditemukan.`);
      if (ref.jenis === "SO") {
        if (ref.soTanggal < KPR_SO_MULAI_BERLAKU) {
          throw new Error(
            `SO ${header.nomorSo} terbit sebelum ${KPR_SO_MULAI_BERLAKU}, tagih lewat SJ.`,
          );
        }
        kprModeSo = true;
      } else if (ref.soTanggal && ref.soTanggal >= KPR_SO_MULAI_BERLAKU) {
        throw new Error(
          `SJ ${header.nomorSo} milik SO bertanggal ${ref.soTanggal}, wajib ditagih lewat nomor SO.`,
        );
      }
    }

    // =========================================================
    // INVOICE DARI SO (PARSIAL): VALIDASI & HITUNG ULANG DI SERVER
    // =========================================================
    const isInvoiceDariSo =
      isNew &&
      !!header.nomorSo &&
      (header.gudang.kode !== "KPR" || kprModeSo) &&
      header.gudang.kode !== "KDC" &&
      !(header.isMarketplace === true || header.isMarketplace === "Y");

    if (isInvoiceDariSo) {
      const soNomor = header.nomorSo;
      const excludeInv = "";

      // Kunci SO agar dua invoice parsial tidak lolos bersamaan
      const [soHdrRows] = await connection.query(
        `SELECT so_disc, so_disc2, so_pro_nomor, so_ppn, so_bkrm, so_close, so_aktif, so_cab
           FROM tso_hdr WHERE so_nomor = ? FOR UPDATE`,
        [soNomor],
      );
      if (soHdrRows.length === 0)
        throw new Error(`SO ${soNomor} tidak ditemukan.`);
      const soHdr = soHdrRows[0];
      if (isNew && Number(soHdr.so_close) !== 0) {
        throw new Error(`SO ${soNomor} sudah ditutup.`);
      }
      if (kprModeSo && soHdr.so_cab !== "KPR") {
        throw new Error(`SO ${soNomor} bukan SO cabang KPR.`);
      }
      if (kprModeSo && soHdr.so_aktif !== "Y") {
        throw new Error(
          `SO ${soNomor} belum aktif (menunggu ACC limit piutang), belum bisa dijadikan invoice.`,
        );
      }

      // Invoice retail tidak boleh diubah setelah terbit
      if (!isNew) {
        throw new Error(
          "Invoice yang sudah terbit tidak bisa diubah. Gunakan retur jika ada koreksi.",
        );
      }

      const [soLines] = await connection.query(
        `SELECT d.sod_idrec AS sodIdrec, d.sod_kode AS kode, d.sod_ukuran AS ukuran_asli,
                d.sod_jumlah AS qtySo, d.sod_harga AS harga, d.sod_diskon AS diskonRp,
                d.sod_custom AS isCustomRaw, d.sod_sd_nomor AS noSoDtf, d.sod_scanned AS sodScanned,
                a.brg_logstok AS logstok,
                IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out)
                          FROM tmasterstokso m
                         WHERE m.mst_aktif = 'Y' AND m.mst_cab = ?
                           AND m.mst_brg_kode = d.sod_kode
                           AND m.mst_ukuran = d.sod_ukuran
                           AND m.mst_nomor_so = d.sod_so_nomor), 0) AS stokPesanan
           FROM tso_dtl d
           LEFT JOIN tbarangdc a ON a.brg_kode = d.sod_kode
          WHERE d.sod_so_nomor = ?
          ORDER BY d.sod_nourut`,
        [user.cabang, soNomor],
      );

      const { adaInvoiceAktif, diskonTerpakaiRp, adaBarangBelumDitagih } =
        await alokasiBarisSo(
          connection,
          soNomor,
          soLines,
          excludeInv,
          CABANG_BEBAS_LHK.includes(user.cabang),
          kprModeSo, // KPR: qty tagih = sisa SO
        );

      // Packaging (plastik/goodie bag/kardus) ditambah dari modal pembayaran,
      // bukan baris SO: dikeluarkan dulu dari pencocokan baris SO, dikembalikan di akhir blok
      const itemPackaging = [];
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].isPackaging === true) {
          itemPackaging.unshift(...items.splice(i, 1));
        }
      }

      // Buang baris qty 0 (SC tidak mengambil baris ini di invoice ini)
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kode && Number(items[i].jumlah || 0) <= 0)
          items.splice(i, 1);
      }

      const lineMap = new Map(soLines.map((l) => [l.sodIdrec, l]));
      const diambil = new Map();
      for (const it of items) {
        if (!it.kode) continue;
        const line = lineMap.get(it.sodIdrec);
        if (!line) {
          throw new Error(
            `Baris ${it.kode} ${it.ukuran || ""} tidak terhubung ke baris SO ${soNomor} ` +
              `(sodIdrec diterima: "${it.sodIdrec || "kosong"}"). Muat ulang SO lalu coba lagi.`,
          );
        }
        // Harga & diskon baris SO tidak boleh diubah dari layar; baris bernilai 0 boleh diisi manual
        const hargaSo = Number(line.harga || 0);
        it.harga = hargaSo !== 0 ? hargaSo : Math.max(0, Number(it.harga || 0));
        it.diskonRp = Number(line.diskonRp || 0);
        line.hargaPakai = it.harga;
        diambil.set(
          line.sodIdrec,
          (diambil.get(line.sodIdrec) || 0) + Number(it.jumlah),
        );
      }
      if (diambil.size === 0) throw new Error("Qty Invoice kosong semua.");

      // Invoice tidak boleh hanya berisi jasa/sablon selama masih ada barang yang belum ditagih
      if (isNew && adaBarangBelumDitagih) {
        const qtyBarang = soLines.reduce(
          (s, l) => s + (l.isLayanan ? 0 : diambil.get(l.sodIdrec) || 0),
          0,
        );
        if (qtyBarang <= 0) {
          throw new Error(
            "Invoice harus memuat minimal satu barang yang sudah siap. Jasa dan sablon tidak bisa ditagih sendiri.",
          );
        }
      }

      let netDiambil = 0;
      let semuaHabis = true;
      for (const line of soLines) {
        const qty = diambil.get(line.sodIdrec) || 0;
        // Invoice baru dibatasi stok pesanan/LHK; edit dibatasi sisa saja
        // (stok invoice itu sendiri sudah terpotong)
        const batas = line.qtySiap;
        if (qty > batas) {
          throw new Error(
            `Qty ${line.kode} ${line.ukuran_asli || ""} (${qty}) melebihi batas ${batas}` +
              `${line.alasanTidakSiap ? ` — ${line.alasanTidakSiap}` : ""}.`,
          );
        }
        if (qty < line.qtyso) semuaHabis = false;
        netDiambil +=
          qty *
          (applyRoundingPolicy(Number(line.hargaPakai ?? line.harga ?? 0)) -
            applyRoundingPolicy(Number(line.diskonRp || 0)));
      }

      const brutoNetSo = soLines.reduce(
        (s, l) =>
          s +
          Number(l.qtySo || 0) *
            (Number(l.harga || 0) - Number(l.diskonRp || 0)),
        0,
      );
      const diskonSo = Number(soHdr.so_disc || 0);
      const mapsAktif =
        String(soHdr.so_pro_nomor || "").includes("PRO-2026-003") &&
        Number(soHdr.so_disc2 || 0) > 0;
      const split = hitungSplitDiskonSo({
        diskonTotal: diskonSo,
        persenMaps: Number(soHdr.so_disc2 || 0),
        mapsAktif,
        brutoNetSo,
      });
      const diskonInv = hitungDiskonInvoice({
        diskonSo,
        diskonMapsSo: split.maps,
        brutoNetSo,
        netDiambil,
        diskonTerpakai: diskonTerpakaiRp,
        isTerakhir: semuaHabis,
      });

      const netto = Math.max(0, netDiambil - diskonInv.total);
      const ppn = netto * (Number(soHdr.so_ppn || 0) / 100);
      const biayaKirimSo = adaInvoiceAktif ? 0 : Number(soHdr.so_bkrm || 0); // hanya invoice pertama
      const grandServer = applyRoundingPolicy(netto + ppn + biayaKirimSo);
      const grandClient = applyRoundingPolicy(Number(totals.grandTotal || 0));

      if (Math.abs(grandServer - grandClient) > TOLERANSI_TOTAL_RP) {
        throw new Error(
          `Total invoice di layar (Rp ${grandClient}) berbeda dari hitungan server (Rp ${grandServer}). Muat ulang SO lalu coba lagi.`,
        );
      }

      totals.totalDiskonFaktur = diskonInv.total;
      totals.netto = netto;
      totals.grandTotal = grandServer;
      header.biayaKirim = biayaKirimSo;

      // DP: tidak boleh melebihi sisa DP di DB, dan total pemakaian tidak boleh melebihi tagihan
      let totalDpSah = 0;
      for (const dp of dps || []) {
        const [r] = await connection.query(
          `SELECT (h.sh_nominal - IFNULL((SELECT SUM(d.sd_bayar) FROM tsetor_dtl d
                                           WHERE d.sd_sh_nomor = h.sh_nomor), 0)) AS sisa
             FROM tsetor_hdr h WHERE h.sh_nomor = ?`,
          [dp.nomor],
        );
        dp.nominal = Math.max(
          0,
          Math.min(Number(dp.nominal || 0), Number(r[0]?.sisa || 0)),
        );
        totalDpSah += dp.nominal;
      }
      totals.totalDp = Math.min(totalDpSah, grandServer);

      // Kembalikan packaging ke daftar item supaya ikut tersimpan di tinv_dtl
      items.push(...itemPackaging);
    }

    const headerTanggal = toSqlDate(header.tanggal);
    const headerTanggalTime = toSqlDateTime(header.tanggal);
    const totalDiskonItem = Number(totals.totalDiskonItem || 0);
    const totalDiskonFaktur = Number(totals.totalDiskonFaktur || 0);
    const biayaKirim = Number(header.biayaKirim || 0);

    // If frontend provided netto/grandTotal, prefer them; otherwise compute
    const subTotalFromPayload = Number(totals.subTotal || 0);
    // compute subTotal from details if payload missing
    const computedSubTotal = applyRoundingPolicy(
      (items || []).reduce((s, it) => s + (Number(it.total) || 0), 0),
    );
    const subTotal = applyRoundingPolicy(
      subTotalFromPayload > 0 ? subTotalFromPayload : computedSubTotal,
    );

    const totalDiskon = totalDiskonFaktur;
    const netto =
      Number(totals.netto || 0) > 0
        ? Number(totals.netto)
        : Math.max(subTotal - totalDiskon, 0);
    const grandTotal = applyRoundingPolicy(
      Number(totals.grandTotal || 0) > 0
        ? Number(totals.grandTotal)
        : netto + biayaKirim - (Number(totals.totalDp || 0) || 0),
    );

    if (!header.customer.kode) throw new Error("Customer harus diisi.");
    if (!header.customer.level)
      throw new Error("Level customer belum di-setting.");
    const validItems = items.filter((i) => i.kode);
    if (validItems.length === 0) throw new Error("Detail barang harus diisi.");
    const totalQty = validItems.reduce(
      (sum, item) => sum + (item.jumlah || 0),
      0,
    );
    if (totalQty <= 0) throw new Error("Qty Invoice kosong semua.");

    const pundiAmal = Number(payment.pundiAmal || header.pundiAmal || 0);

    const dpDipakai = applyRoundingPolicy(Number(totals.totalDp || 0));

    // 1. Definisikan flag marketplace di awal agar mudah digunakan
    const isMarketplace =
      header.isMarketplace === true || header.isMarketplace === "Y";

    // Hitung total bayar asli (DP + Pembayaran baru)
    const totalBayarAsli =
      dpDipakai +
      Number(payment.tunai || 0) +
      Number(payment.transfer?.nominal || 0) +
      Number(payment.qris?.nominal || 0) +
      Number(payment.voucher?.nominal || 0) +
      Number(payment.retur?.nominal || 0) +
      Number(payment.diskonPembulatan || 0);

    // Cek apakah lunas terhadap Grand Total Final
    const isBelumLunas = totalBayarAsli < grandTotal;

    // =========================================================
    //  PERHITUNGAN LOGIC BAYAR (UPDATED UNTUK POTONG GAJI)
    // =========================================================

    // Cek Flag Potong Gaji dari Frontend
    const isPotongGaji = payment.jenis === "POTONG_GAJI";

    let bayarTunaiBersih = 0;
    let totalPaymentNonDp = 0;
    let invBayar = 0;
    let kembalianFinal = 0;

    // KPR: ACC Manager untuk invoice piutang diverifikasi server (ACC latar belakang)
    let kprAuthPiutangNomor = "";
    if (
      user.cabang === "KPR" &&
      isBelumLunas &&
      !isMarketplace &&
      !isPotongGaji
    ) {
      const approverPiutang = await verifyPiutangAuth(
        pins?.authPiutang,
        header.customer.kode,
        header.nomorSo,
        grandTotal - totalBayarAsli,
        user,
        connection,
      );
      if (!approverPiutang) {
        throw new Error(
          "Invoice piutang KPR belum mendapat ACC Manager (atau ACC sudah terpakai / nominalnya kurang). Minta ACC dari layar pembayaran, lalu simpan setelah disetujui.",
        );
      }
      payment.pinBelumLunas = approverPiutang; // dipakai log 'BELUM LUNAS' di bawah
      kprAuthPiutangNomor = String(pins.authPiutang);
    }

    // WAJIBKAN PIN OTORISASI jika belum lunas
    if (
      isBelumLunas &&
      !payment.pinBelumLunas &&
      !isMarketplace &&
      !isPotongGaji
    ) {
      throw new Error(
        `Invoice Belum Lunas (Sisa: Rp ${grandTotal - totalBayarAsli}). ` +
          `Penyimpanan invoice piutang wajib mendapatkan otorisasi Manager.`,
      );
    }

    // Lock customer dengan invoice belum lunas > 90 hari (khusus KPR)
    if (
      user.cabang === OVERDUE_LOCK_CABANG &&
      !isMarketplace &&
      !isPotongGaji
    ) {
      const odCustomerKode =
        typeof header.customer === "object"
          ? header.customer?.kode
          : header.customer;
      const odInvoices = await getOverdueInvoices(
        odCustomerKode,
        header.nomor,
        connection,
      );
      if (odInvoices.length > 0) {
        const odApprover = await verifyOverdueAuth(
          pins?.authOverdue,
          odCustomerKode,
          user,
          connection,
        );
        if (!odApprover) {
          const oldest = odInvoices[0];
          throw new Error(
            `Customer memiliki ${odInvoices.length} invoice belum lunas lebih dari ${OVERDUE_LOCK_DAYS} hari (tertua ${oldest.nomor}, umur ${oldest.umur} hari). Invoice hanya bisa disimpan dengan otorisasi Manager.`,
          );
        }
      }
    }

    if (isPotongGaji) {
      // [REVISI FIX] LOGIKA KHUSUS KARYAWAN POTONG GAJI

      // 1. Validasi Wajib
      if (!payment.nikKaryawan || !payment.namaKaryawan) {
        throw new Error(
          "NIK dan Nama Karyawan wajib diisi untuk transaksi Potong Gaji.",
        );
      }

      // 2. Mapping Data (Sesuai Request Revisi)
      // FINANCE: Butuh kode tetap 'K-01126' agar bisa ditarik program lama
      header.customer.kode = "K-01126";

      // HRD: Butuh NIK & Nama (Disimpan di kolom Member)
      header.memberHp = payment.nikKaryawan; // inv_mem_hp -> NIK
      header.memberNama = payment.namaKaryawan; // inv_mem_nama -> Nama Karyawan
      header.memberAlamat = "POTONG GAJI"; // inv_mem_alamat -> Marker

      // Reset field member lain agar aman
      header.memberGender = "";
      header.memberUsia = 0;
      header.memberReferensi = "INTERNAL";

      // 3. Hitung Keuangan (Hanya DP yg dianggap uang masuk)
      bayarTunaiBersih = 0;
      totalPaymentNonDp = 0;
      invBayar = dpDipakai; // Total uang masuk cuma DP (jika ada)
      kembalianFinal = 0; // Tidak ada kembalian

      // 4. Reset Pembayaran Lain (Mencegah data sampah masuk)
      payment.tunai = 0;
      payment.tunaiAfterChange = 0;
      payment.voucher = { nominal: 0, nomor: "" };
      payment.transfer = { nominal: 0 };
      payment.retur = { nominal: 0 };
    } else {
      // [LAMA] LOGIKA BAYAR NORMAL (UMUM)
      const bayarTotal = applyRoundingPolicy(
        dpDipakai +
          Number(payment.tunai || 0) +
          Number(payment.transfer?.nominal || 0) +
          Number(payment.qris?.nominal || 0) +
          Number(payment.voucher?.nominal || 0) +
          Number(payment.retur?.nominal || 0),
      );
      invBayar = bayarTotal;

      const kembalianBeforePundi = applyRoundingPolicy(
        Math.max(bayarTotal - grandTotal, 0),
      );
      kembalianFinal = applyRoundingPolicy(
        Math.max(kembalianBeforePundi - pundiAmal, 0),
      );

      if (header.nomorSo && header.nomorSo !== "") {
        bayarTunaiBersih = applyRoundingPolicy(
          Number(payment.tunaiAfterChange || 0),
        );
      } else {
        bayarTunaiBersih = applyRoundingPolicy(
          Math.max(Number(payment.tunai || 0) - kembalianBeforePundi, 0),
        );
      }

      totalPaymentNonDp =
        bayarTunaiBersih +
        (payment.voucher?.nominal || 0) +
        (payment.transfer?.nominal || 0) +
        (payment.retur?.nominal || 0);
    }

    // --- Generate Nomor Setoran (Tetap) ---
    let nomorSetoran = payment.transfer.nomorSetoran || "";
    if ((payment.transfer.nominal || 0) > 0 && !nomorSetoran) {
      nomorSetoran = await generateNewSetorNumber(
        connection,
        user.cabang,
        header.tanggal,
      );
    }

    let nomorSetoranQris = "";
    if ((payment.qris?.nominal || 0) > 0) {
      nomorSetoranQris = await generateNewSetorNumber(
        connection,
        user.cabang,
        header.tanggal,
      );

      // Jika tidak ada transfer, jadikan QRIS sebagai referensi utama di Header Invoice
      if (!nomorSetoran) {
        nomorSetoran = nomorSetoranQris;
      }
    }

    // =====================================================================
    // [UPDATE BARU] Generate Nomor Setoran untuk Tunai
    // =====================================================================
    let nomorSetoranTunai = "";

    // [PERBAIKAN] Cabang KDC tidak perlu generate Setoran Kasir untuk Tunai
    if (bayarTunaiBersih > 0 && user.cabang !== "KDC") {
      nomorSetoranTunai = await generateNewSetorNumber(
        connection,
        user.cabang,
        header.tanggal,
      );
      // Jadikan referensi nomor utama jika transfer/qris kosong
      if (!nomorSetoran) {
        nomorSetoran = nomorSetoranTunai;
      }
    }
    // =====================================================================

    // [BARU] Tentukan apakah transaksi ini bersifat Piutang
    const isPiutang = isBelumLunas || isPotongGaji || isMarketplace;

    // [BARU] LOGIKA PENENTUAN TOP OTOMATIS (Sesuai Cutoff Payroll HRD)
    let finalTop = 0;
    if (isPotongGaji) {
      const tanggalTransaksi = new Date(header.tanggal);
      const tanggalHariIni = getDate(tanggalTransaksi); // Mengambil angka tanggal (1-31)

      let tanggalJatuhTempoPayroll;

      // ATURAN CUTOFF: Tanggal 20
      if (tanggalHariIni <= 20) {
        // Jika belanja tgl 1-20, potong gaji akhir bulan INI
        tanggalJatuhTempoPayroll = lastDayOfMonth(tanggalTransaksi);
      } else {
        // Jika belanja tgl 21 ke atas, potong gaji akhir bulan DEPAN
        const bulanDepan = addMonths(tanggalTransaksi, 1);
        tanggalJatuhTempoPayroll = lastDayOfMonth(bulanDepan);
      }

      // Hitung selisih hari dari tanggal transaksi ke hari gajian
      finalTop = differenceInDays(tanggalJatuhTempoPayroll, tanggalTransaksi);

      // Safety check: pastikan tidak negatif
      if (finalTop < 0) finalTop = 0;
    } else if (isPiutang) {
      // --- [PERBAIKAN] Jika Piutang Umum, paksa TOP sesuai aturan cabang ---
      if (user.cabang === "KPR") {
        finalTop = 30;
      } else if (user.cabang === "KON") {
        finalTop = 7; // TOP Cabang Online (KON) = 7 Hari
      } else {
        finalTop = 14; // Default Piutang Cabang Lainnya = 14 Hari
      }
    } else {
      finalTop = 0;
    }

    const invNomor = isNew
      ? await generateNewInvNumber(header.gudang.kode, header.tanggal)
      : header.nomor;

    // [UPDATE] Logic Penentuan IDREC (Idempotency Support)
    // 1. Coba ambil dari header (yang digenerate Frontend)
    let idrec = header.idrec;

    // 2. Jika kosong (Frontend lupa kirim/Legacy), baru generate di Backend
    if (!idrec || String(idrec).trim() === "") {
      if (isNew) {
        // Fallback: Generate baru
        idrec = `${header.gudang.kode}INV${format(
          new Date(),
          "yyyyMMddHHmmssSSS",
        )}`;
      } else {
        // Edit Mode: Coba ambil dari Database dulu
        const [hdrRows] = await connection.query(
          "SELECT inv_idrec FROM tinv_hdr WHERE inv_nomor = ? LIMIT 1",
          [invNomor],
        );
        if (hdrRows && hdrRows.length > 0) {
          idrec = hdrRows[0].inv_idrec;
        } else {
          // Last Resort: Generate baru (Self-healing jika data lama korup)
          idrec = `${header.gudang.kode}INV${format(
            new Date(),
            "yyyyMMddHHmmssSSS",
          )}`;
        }
      }
    }
    const piutangNomor = `${header.customer.kode}${invNomor}`;

    // [BARU] Persiapan Data Marketplace
    // Pastikan header di payload memiliki properti ini
    const isMp = header.isMarketplace ? "Y" : "N";
    const mpNama = header.isMarketplace ? header.mpNama || "" : "";
    const mpNoPesanan = header.isMarketplace ? header.mpNomorPesanan || "" : "";
    const mpResi = header.isMarketplace ? header.mpResi || "" : "";
    const mpBiaya = header.isMarketplace
      ? Number(header.mpBiayaPlatform) || 0
      : 0;

    // =========================================================================
    // [BARU] CEK DUPLIKASI NO PESANAN MARKETPLACE
    // =========================================================================
    if (isNew && isMp === "Y" && mpNoPesanan) {
      const [mpCheck] = await connection.query(
        "SELECT inv_nomor FROM tinv_hdr WHERE inv_mp_nomor_pesanan = ? LIMIT 1",
        [mpNoPesanan],
      );

      if (mpCheck.length > 0) {
        connection.release();
        throw new Error(
          `Gagal: Nomor Pesanan Marketplace (${mpNoPesanan}) sudah pernah diinput pada Invoice ${mpCheck[0].inv_nomor}.`,
        );
      }
    }
    // =========================================================================

    const totalNonTunai =
      Number(payment.transfer?.nominal || 0) +
      Number(payment.qris?.nominal || 0);

    // 1. INSERT/UPDATE tinv_hdr
    if (isNew) {
      const invTanggal = toSqlDate(header.tanggal);
      const headerSql = `
        INSERT INTO tinv_hdr (
          inv_idrec, inv_nomor, inv_nomor_so, inv_tanggal,
          inv_cab, inv_sesi_id,
          inv_cus_kode, inv_cus_level, inv_ket, inv_sc,
          inv_top,
          inv_disc1, inv_disc2, inv_disc, inv_pro_nomor, inv_bkrm, inv_dp, inv_bayar, inv_pundiamal, inv_diskon_pembulatan,
          inv_rptunai, inv_novoucher, inv_rpvoucher, inv_rpcard, inv_nosetor,
          inv_kembali,
          inv_mem_hp, inv_mem_nama, inv_mem_alamat, inv_mem_gender, inv_mem_usia, inv_mem_referensi,
          inv_is_marketplace, inv_mp_nama, inv_mp_nomor_pesanan, inv_mp_resi, inv_mp_biaya_platform,
          inv_print,
          user_create, date_create
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?, ?, ?, ?, 
          ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW());
      `;

      await connection.query(headerSql, [
        idrec,
        invNomor,
        header.nomorSo,
        toSqlDate(header.tanggal),
        user.cabang,
        activeSesiId,
        header.customer.kode,
        String(header.customer.level || "")
          .trim()
          .charAt(0),
        header.keterangan,
        header.salesCounter,
        finalTop,

        // [PERBAIKAN] DISKON FAKTUR & PROMO
        diskonPersen1ForHdr, // inv_disc1 (0 khusus KPR00014)
        header.diskonPersen2 || 0, // inv_disc2
        totalDiskon, // inv_disc (Total Rupiah)
        finalPromoID, // inv_pro_nomor (Gabungan ID Promo)

        // biaya kirim, dp, pundi
        biayaKirim, // inv_bkrm
        dpDipakai, // inv_dp
        invBayar,
        pundiAmal,
        Number(payment.diskonPembulatan || 0),

        // pembayaran
        bayarTunaiBersih, // inv_rptunai
        payment.voucher?.nomor || "",
        Number(payment.voucher?.nominal || 0),
        totalNonTunai,
        nomorSetoran,
        kembalianFinal,

        // [FIX] Masukkan Data Member / Karyawan di sini
        header.memberHp || "", // NIK Karyawan masuk sini
        header.memberNama || "", // Nama Karyawan masuk sini
        header.memberAlamat || "", // 'POTONG GAJI' masuk sini
        header.memberGender || "",
        header.memberUsia || 0,
        header.memberReferensi || "",

        // [BARU] Values Marketplace
        isMp,
        mpNama,
        mpNoPesanan,
        mpResi,
        mpBiaya,

        1,
        user.kode,
      ]);
    } else {
      // update logic: make sure to update inv_disc, inv_subtotal, inv_netto and payment columns if editing
      const updateSql = `
        UPDATE tinv_hdr SET
          inv_nomor_so = ?, inv_tanggal = ?, inv_cab = ?, inv_cus_kode = ?, inv_cus_level = ?, inv_ket = ?, inv_sc = ?,
          inv_top = ?, inv_disc1 = ?, inv_disc2 = ?, inv_disc = ?, inv_pro_nomor = ?, inv_bkrm = ?, inv_dp = ?, inv_bayar = ?, inv_pundiamal = ?, inv_diskon_pembulatan = ?,
          inv_rptunai = ?, inv_novoucher = ?, inv_rpvoucher = ?, inv_rpcard = ?, inv_nosetor = ?,
          inv_kembali = ?,
          inv_mem_hp = ?, inv_mem_nama = ?, inv_mem_alamat = ?, 
          inv_mem_gender = ?, inv_mem_usia = ?, inv_mem_referensi = ?,
          -- [BARU] Update Marketplace
          inv_is_marketplace = ?, inv_mp_nama = ?, inv_mp_nomor_pesanan = ?, 
          inv_mp_resi = ?, inv_mp_biaya_platform = ?, inv_print = ?,
          user_modified = ?, date_modified = NOW()
        WHERE inv_nomor = ?
      `;
      await connection.query(updateSql, [
        header.nomorSo,
        toSqlDate(header.tanggal),
        user.cabang,
        header.customer.kode,
        String(header.customer.level || "")
          .trim()
          .charAt(0),
        header.keterangan,
        header.salesCounter,
        finalTop,
        diskonPersen1ForHdr, // [BARU] inv_disc1 (0 khusus KPR00014)
        header.diskonPersen2 || 0, // [BARU]
        totalDiskon,
        finalPromoID, // [BARU]
        biayaKirim,
        dpDipakai,
        invBayar,
        pundiAmal,
        Number(payment.diskonPembulatan || 0),

        bayarTunaiBersih,
        payment.voucher?.nomor || "",
        Number(payment.voucher?.nominal || 0),
        Number(payment.transfer?.nominal || 0),
        nomorSetoran,
        kembalianFinal,

        // [FIX] Data Member / Karyawan
        header.memberHp || "",
        header.memberNama || "",
        header.memberAlamat || "",
        header.memberGender || "",
        header.memberUsia || 0,
        header.memberReferensi || "",

        // [BARU] Values Marketplace
        isMp,
        mpNama,
        mpNoPesanan,
        mpResi,
        mpBiaya,

        1,

        user.kode,
        invNomor,
      ]);
    }

    // ========================================================================
    // [PERBAIKAN LOGIKA] CATAT KUNJUNGAN CUSTOMER (Mencegah Duplikasi)
    // ========================================================================
    if (
      tipeKunjungan &&
      (tipeKunjungan === "STORE" || tipeKunjungan === "WA")
    ) {
      try {
        const custKode = (header.customer.kode || "").toUpperCase();
        const custNama = (header.customer.nama || "").toUpperCase();
        const isRetail =
          custKode.includes("RETAIL") ||
          custNama.includes("RETAIL") ||
          custKode === "K-00395";

        let shouldInsert = true;

        // Jika BUKAN retail, lakukan validasi duplikat agar member reguler tidak terhitung double
        if (!isRetail) {
          const [existingVisit] = await connection.query(
            "SELECT 1 FROM tkunjungan_customer WHERE tanggal = ? AND cabang = ? AND cus_kode = ? LIMIT 1",
            [toSqlDate(header.tanggal), user.cabang, header.customer.kode],
          );
          if (existingVisit.length > 0) {
            shouldInsert = false; // Skip jika member sudah berkunjung hari ini
          }
        }

        if (shouldInsert) {
          await connection.query(
            `INSERT INTO tkunjungan_customer 
             (tanggal, cabang, cus_kode, tipe_kunjungan, sumber_dokumen, nomor_dokumen, user_create) 
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              toSqlDate(header.tanggal),
              user.cabang,
              header.customer.kode,
              tipeKunjungan,
              "INVOICE",
              invNomor,
              user.kode,
            ],
          );
        }
      } catch (visitError) {
        console.warn("Gagal mencatat kunjungan Invoice:", visitError.message);
      }
    }

    // =========================================
    // UPDATE INFO RETUR JUAL (JIKA ADA)
    // =========================================
    if (payment.retur?.nominal > 0 && payment.retur?.nomor) {
      await connection.query(
        `UPDATE tinv_hdr 
         SET inv_rj_nomor = ?, inv_rj_rp = ?
         WHERE inv_nomor = ?`,
        [payment.retur.nomor, Number(payment.retur.nominal || 0), invNomor],
      );
    }

    await connection.query("DELETE FROM tinv_dtl WHERE invd_inv_nomor = ?", [
      invNomor,
    ]);

    if (validItems.length > 0) {
      const detailSql = `
        INSERT INTO tinv_dtl (
          invd_idrec, invd_inv_nomor, invd_kode, invd_ukuran,
          invd_jumlah,
          invd_mstpesan, invd_mststok,
          invd_harga, invd_hpp, invd_disc, invd_diskon,
          invd_sd_nomor, invd_sod_idrec, invd_nourut, invd_is_free_gift, invd_unit_serial
        ) VALUES ?
      `;

      const detailValues = [];
      const soldSerials = [];
      const pesananTerpakai = new Map();
      let rowCounter = 0;

      for (let index = 0; index < validItems.length; index++) {
        const item = validItems[index];
        const jumlah = Number(item.jumlah || 0);
        const isKprOrKdc =
          header.gudang.kode === "KPR" || header.gudang.kode === "KDC";
        const hargaAsli = applyRoundingPolicy(Number(item.harga || 0));
        let diskonRp = 0;
        if (Number(item.diskonRp || 0) > 0) {
          diskonRp = applyRoundingPolicy(Number(item.diskonRp));
        } else if (Number(item.diskonPersen || 0) > 0) {
          diskonRp = applyRoundingPolicy(
            hargaAsli * (Number(item.diskonPersen) / 100),
          );
        }

        let hppAsli = Number(item.hpp || 0);
        if (hppAsli === 0) {
          const [brgRows] = await connection.query(
            "SELECT brgd_hpp FROM tbarangdc_dtl WHERE brgd_kode = ? AND brgd_ukuran = ? LIMIT 1",
            [item.kode, item.ukuran || ""],
          );
          if (brgRows.length > 0) hppAsli = Number(brgRows[0].brgd_hpp || 0);
        }

        let invd_mstpesan = 0;
        let invd_mststok = jumlah;

        if (
          (!isKprOrKdc || kprModeSo) &&
          header.nomorSo &&
          header.nomorSo !== ""
        ) {
          const keyPesan = `${item.kode}||${item.ukuran || ""}`;
          const sisaSO =
            (await getSisaStokSO(
              connection,
              header.nomorSo,
              item.kode,
              item.ukuran,
            )) - (pesananTerpakai.get(keyPesan) || 0);
          invd_mstpesan = Math.min(jumlah, Math.max(0, sisaSO));
          invd_mststok = jumlah - invd_mstpesan;
          pesananTerpakai.set(
            keyPesan,
            (pesananTerpakai.get(keyPesan) || 0) + invd_mstpesan,
          );
        } else {
          invd_mstpesan = 0;
          invd_mststok = jumlah;
        }

        // Kasus 1: baris sudah punya unitSerial eksplisit (scan
        // langsung, walk-in tanpa SO) — insert 1 baris, skip FIFO
        if (item.unitSerial) {
          const [unitCheck] = await connection.query(
            `SELECT unit_status FROM tbarangdc_unit WHERE unit_serial = ? FOR UPDATE`,
            [item.unitSerial],
          );
          const unitStatus = unitCheck[0]?.unit_status;
          const mstp = unitStatus === "RESERVED" ? 1 : 0;
          const mstt = unitStatus === "RESERVED" ? 0 : 1;
          rowCounter++;
          const invdIdrec = `${invNomor.replace(/\./g, "")}${String(rowCounter).padStart(3, "0")}`;
          detailValues.push([
            invdIdrec,
            invNomor,
            item.kode,
            item.ukuran || "",
            1,
            mstp,
            mstt,
            hargaAsli,
            hppAsli,
            Number(item.diskonPersen || 0),
            diskonRp,
            item.noSoDtf || "",
            item.sodIdrec || "",
            rowCounter,
            item.isFreeGift ? "Y" : "N",
            item.unitSerial,
          ]);
          soldSerials.push(item.unitSerial);
          continue;
        }

        // Kasus 2: Invoice dari SO/SJ (qty agregat) — FIFO-pick unit
        // dari 2 pool: RESERVED milik SO ini (untuk porsi mstpesan)
        // dan DI_TOKO showroom (untuk porsi mststok). Soft fallback:
        // sisa yang tidak ketemu unit-nya tetap masuk baris agregat.
        let pickedReserved = [];
        let pickedShowroom = [];

        if (invd_mstpesan > 0 && header.nomorSo) {
          const [rows] = await connection.query(
            `SELECT unit_serial FROM tbarangdc_unit
             WHERE unit_kode = ? AND unit_ukuran = ? AND unit_status = 'RESERVED' AND unit_so_nomor = ?
             ORDER BY date_create ASC, unit_serial ASC
             LIMIT ? FOR UPDATE`,
            [item.kode, item.ukuran, header.nomorSo, invd_mstpesan],
          );
          pickedReserved = rows.map((r) => r.unit_serial);
        }

        if (invd_mststok > 0) {
          const [rows] = await connection.query(
            `SELECT unit_serial FROM tbarangdc_unit
             WHERE unit_kode = ? AND unit_ukuran = ? AND unit_status = 'DI_TOKO' AND unit_lokasi_saat_ini = ?
             ORDER BY date_create ASC, unit_serial ASC
             LIMIT ? FOR UPDATE`,
            [item.kode, item.ukuran, header.gudang.kode, invd_mststok],
          );
          pickedShowroom = rows.map((r) => r.unit_serial);
        }

        for (const serial of pickedReserved) {
          rowCounter++;
          const invdIdrec = `${invNomor.replace(/\./g, "")}${String(rowCounter).padStart(3, "0")}`;
          detailValues.push([
            invdIdrec,
            invNomor,
            item.kode,
            item.ukuran || "",
            1,
            1,
            0,
            hargaAsli,
            hppAsli,
            Number(item.diskonPersen || 0),
            diskonRp,
            item.noSoDtf || "",
            item.sodIdrec || "",
            rowCounter,
            item.isFreeGift ? "Y" : "N",
            serial,
          ]);
          soldSerials.push(serial);
        }

        for (const serial of pickedShowroom) {
          rowCounter++;
          const invdIdrec = `${invNomor.replace(/\./g, "")}${String(rowCounter).padStart(3, "0")}`;
          detailValues.push([
            invdIdrec,
            invNomor,
            item.kode,
            item.ukuran || "",
            1,
            0,
            1,
            hargaAsli,
            hppAsli,
            Number(item.diskonPersen || 0),
            diskonRp,
            item.noSoDtf || "",
            item.sodIdrec || "",
            rowCounter,
            item.isFreeGift ? "Y" : "N",
            serial,
          ]);
          soldSerials.push(serial);
        }

        const remainderMstpesan = invd_mstpesan - pickedReserved.length;
        const remainderMststok = invd_mststok - pickedShowroom.length;
        const remainderJumlah = remainderMstpesan + remainderMststok;

        if (remainderJumlah > 0) {
          rowCounter++;
          const invdIdrec = `${invNomor.replace(/\./g, "")}${String(rowCounter).padStart(3, "0")}`;
          detailValues.push([
            invdIdrec,
            invNomor,
            item.kode,
            item.ukuran || "",
            remainderJumlah,
            remainderMstpesan,
            remainderMststok,
            hargaAsli,
            hppAsli,
            Number(item.diskonPersen || 0),
            diskonRp,
            item.noSoDtf || "",
            item.sodIdrec || "",
            rowCounter,
            item.isFreeGift ? "Y" : "N",
            null,
          ]);
        }
      }

      if (detailValues.length > 0) {
        await connection.query(detailSql, [detailValues]);
        // Kode barang PESANAN dari Pengajuan Harga otomatis PASIF kalau sudah
        // ada invoice final dan tidak ada sisa qty SO yang belum diinvoice.
        const kodeUntukDicek = [
          ...new Set(validItems.map((i) => i.kode).filter(Boolean)),
        ];
        if (kodeUntukDicek.length > 0) {
          await connection.query(
            `UPDATE tbarangdc b
              SET b.brg_aktif = 1
            WHERE b.brg_kode IN (?) AND b.brg_ktgp = 'PESANAN' AND b.brg_aktif = 0
              AND EXISTS (SELECT 1 FROM tpengajuanharga p WHERE p.ph_kode_barang_draft = b.brg_kode)
              AND (SELECT COUNT(DISTINCT p.ph_nomor) FROM tpengajuanharga p WHERE p.ph_kode_barang_draft = b.brg_kode) = 1
              AND EXISTS (SELECT 1 FROM tinv_dtl d JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
                           WHERE d.invd_kode = b.brg_kode AND h.inv_sts_pro = 0)
              AND NOT EXISTS (
                SELECT 1 FROM tso_dtl s JOIN tso_hdr o ON o.so_nomor = s.sod_so_nomor
                 WHERE s.sod_kode = b.brg_kode AND o.so_aktif = 'Y' AND o.so_close = 0
                 GROUP BY s.sod_so_nomor, s.sod_kode, s.sod_ukuran
                HAVING SUM(s.sod_jumlah) > IFNULL((
                         SELECT SUM(d.invd_jumlah)
                           FROM tinv_dtl d JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
                          WHERE h.inv_nomor_so = s.sod_so_nomor AND h.inv_sts_pro = 0
                            AND d.invd_kode = s.sod_kode AND d.invd_ukuran = s.sod_ukuran), 0))`,
            [kodeUntukDicek],
          );
        }
      }

      if (soldSerials.length > 0) {
        await connection.query(
          `UPDATE tbarangdc_unit SET unit_status = 'TERJUAL', unit_so_nomor = NULL,
             date_modified = NOW(), user_modified = ?
           WHERE unit_serial IN (?)`,
          [user.kode, soldSerials],
        );
      }
    }

    // =========================================================================
    // [BARU] PROMO GRAND OPENING K12 — Reserve slot item gratis (jika ada)
    // Dipanggil di sini (dalam transaction yang sama) agar atomic:
    // kalau invoice gagal simpan, slot tidak ikut "terbakar" (rollback otomatis).
    // =========================================================================
    const hasFreeGiftItem = validItems.some((item) => item.isFreeGift);

    if (hasFreeGiftItem && header.nomorSo) {
      // Invoice dari SO: hadiah sudah divalidasi saat SO disimpan
      await validateGiftFromSo(connection, header.nomorSo, validItems);
    } else if (hasFreeGiftItem) {
      const proNomorFreeItem = header.proNomorFreeItem || header.nomorPromo;
      if (!proNomorFreeItem) {
        throw new Error(
          "Item hadiah gratis terdeteksi tapi nomor promo tidak dikirim dari frontend.",
        );
      }

      if (proNomorFreeItem === PROMO_KF1.proNomor) {
        // Kiddify KF1 — Free Short Pant: validasi aturan saja, tanpa tracker/kuota
        await validateKf1FreeGift(
          connection,
          validItems,
          header.gudang?.kode,
          header,
        );
      } else if (proNomorFreeItem === PROMO_B3G1.proNomor) {
        // Anniversary Buy 3 Get 1 — hanya invoice langsung, validasi aturan saja
        if (header.nomorSo) {
          throw new Error(
            "Promo Buy 3 Get 1 hanya berlaku untuk invoice langsung, bukan dari Surat Pesanan.",
          );
        }
        await validateB3g1FreeGift(connection, validItems, header.gudang?.kode);
      } else {
        // Grand Opening K12 — tracker + kuota 100 + 1 per customer
        const rule = FREE_ITEM_PROMO_RULES[proNomorFreeItem];
        const freeGiftEligibleSubtotal = rule
          ? calcFreeGiftEligibleSubtotal(validItems)
          : null;

        for (const item of validItems) {
          if (!item.isFreeGift) continue;
          await reserveFreeItemSlot(
            connection,
            proNomorFreeItem,
            header.customer.kode,
            invNomor,
            item.kode,
            header.customer.telp || "",
            header.customer.nama || "",
            freeGiftEligibleSubtotal,
          );
        }
      }
    }

    // Free Sticker DTF A8 (promo Desember Kiddify) — validasi aturan saja
    await validateKf1Sticker(connection, validItems, header.gudang?.kode);

    // =========================================================================
    //  LOGIC PIUTANG (REVERT TO LEGACY DESKTOP STYLE)
    // =========================================================================
    // Konsep: Semua penjualan masuk buku piutang.
    // Jika tunai, langsung dicatat pelunasannya (Kredit) di detik yang sama.

    // 1. Bersihkan data lama (untuk mode edit)
    await connection.query("DELETE FROM tpiutang_hdr WHERE ph_inv_nomor = ?", [
      invNomor,
    ]);
    await connection.query("DELETE FROM tpiutang_hdr WHERE ph_nomor = ?", [
      piutangNomor,
    ]);
    await connection.query("DELETE FROM tpiutang_dtl WHERE pd_ph_nomor = ?", [
      piutangNomor,
    ]);

    const fullTagihan = applyRoundingPolicy(netto + biayaKirim); // Nilai Invoice
    const totalDpDipakai = dpDipakai;
    const totalBayarSemua = applyRoundingPolicy(
      totalPaymentNonDp +
        totalDpDipakai +
        Number(payment.diskonPembulatan || 0),
    );

    // Hitung Sisa Piutang (Saldo Akhir)
    const piutangFinal = applyRoundingPolicy(
      Math.max(fullTagihan - totalBayarSemua, 0),
    );

    // [RULE BARU] SELALU INSERT KE TPIUTANG_HDR
    // Nominal di Header adalah Total Nilai Invoice (Awal), bukan Sisa.
    // Ini agar history pencatatan konsisten "Pernah ada piutang sekian".

    // NOTE: Cek apakah di desktop lama kolom ph_nominal isinya 'Sisa' atau 'Total Awal'.
    // Berdasarkan contoh Anda: ph_nominal = 138000 (Padahal lunas).
    // Berarti ph_nominal = Total Tagihan (Awal).

    const nominalHeaderPiutang = fullTagihan; // Sesuai request: Insert sesuai nominal invoice

    const piutangHdrSql = `
        INSERT INTO tpiutang_hdr (
            ph_nomor, ph_tanggal, ph_cus_kode, ph_inv_nomor, 
            ph_top, ph_nominal, ph_cab
        ) VALUES (?, ?, ?, ?, ?, ?, ?);
    `;

    await connection.query(piutangHdrSql, [
      piutangNomor,
      toSqlDate(header.tanggal),
      header.customer.kode, // NIK atau Kode Customer
      invNomor,
      finalTop, // Jika tunai biasanya TOP 0
      nominalHeaderPiutang, // Insert Nominal Invoice (misal 138000)
      user.cabang, // Tambahan field cabang (biasanya ada di desktop lama)
    ]);

    // [RULE BARU] SIAPKAN DETAIL PIUTANG (KARTU PIUTANG)
    const piutangDtlValues = [];

    // --- A. POSISI DEBET (TAGIHAN) ---
    // Baris 1: Penjualan
    piutangDtlValues.push([
      `${user.cabang}INV${format(new Date(), "yyyyMMddHHmmssSSS")}`, // pd_sd_angsur (ID Unik)
      piutangNomor, // pd_ph_nomor
      toSqlDateTime(header.tanggal), // pd_tanggal
      "Penjualan", // pd_uraian
      Number(netto), // pd_debet
      0, // pd_kredit
      "", // pd_ket
    ]);

    // Baris 2: Biaya Kirim (Jika ada)
    if (biayaKirim > 0) {
      piutangDtlValues.push([
        `${user.cabang}KRM${format(new Date(), "yyyyMMddHHmmssSSS")}`,
        piutangNomor,
        toSqlDateTime(header.tanggal),
        "Biaya Kirim",
        Number(biayaKirim),
        0,
        "",
      ]);
    }

    // --- B. POSISI KREDIT (PEMBAYARAN) ---
    // Di sini kita catat pelunasannya agar Saldo Akhir menjadi 0 (jika lunas)

    // Khusus Potong Gaji: TIDAK ADA KREDIT (Karena memang ngutang)
    if (!isPotongGaji) {
      // 1. Bayar Tunai
      if (bayarTunaiBersih > 0) {
        piutangDtlValues.push([
          `${user.cabang}CASH${format(new Date(), "yyyyMMddHHmmssSSS")}`,
          piutangNomor,
          toSqlDateTime(header.tanggal),
          "Bayar Tunai Langsung",
          0,
          bayarTunaiBersih, // Masuk Kredit
          nomorSetoranTunai || "", // <--- [UPDATE] Masukkan nomor setoran tunai
        ]);
      }

      // 2. Bayar Voucher
      if ((payment.voucher?.nominal || 0) > 0) {
        piutangDtlValues.push([
          `${user.cabang}VOU${format(new Date(), "yyyyMMddHHmmssSSS")}`,
          piutangNomor,
          toSqlDateTime(header.tanggal),
          "Bayar Voucher",
          0,
          Number(payment.voucher.nominal || 0),
          payment.voucher.nomor || "",
        ]);
      }

      // 3. Bayar Retur
      if ((payment.retur?.nominal || 0) > 0) {
        piutangDtlValues.push([
          `${user.cabang}RJ${format(new Date(), "yyyyMMddHHmmssSSS")}`,
          piutangNomor,
          toSqlDateTime(header.tanggal),
          "Pembayaran Retur",
          0,
          Number(payment.retur.nominal || 0),
          payment.retur.nomor || "",
        ]);
      }

      // 4. Bayar Transfer/Card (Akan dihandle di blok khusus Transfer di bawah,
      // tapi pastikan insert ke tpiutang_dtl nya jalan)

      // Diskon pembulatan dianggap sebagai 'Kredit' agar saldo piutang berkurang
      if (Number(payment.diskonPembulatan || 0) > 0) {
        piutangDtlValues.push([
          `${user.cabang}RND${format(new Date(), "yyyyMMddHHmmssSSS")}`,
          piutangNomor,
          toSqlDateTime(header.tanggal),
          "Pembulatan (Diskon)",
          0, // pd_debet (0 karena ini pengurang tagihan)
          Number(payment.diskonPembulatan), // pd_kredit (mengurangi sisa piutang)
          "Diskon kurang bayar",
        ]);
      }
    }

    // Eksekusi Insert Detail (Batch)
    if (piutangDtlValues.length > 0) {
      const piutangDtlSql = `
        INSERT INTO tpiutang_dtl (
            pd_sd_angsur, pd_ph_nomor, pd_tanggal, pd_uraian, 
            pd_debet, pd_kredit, pd_ket
        ) VALUES ?;
      `;
      // Map ulang untuk memastikan urutan field benar
      const formattedValues = piutangDtlValues.map((v) => [
        v[0] || "MANUAL",
        v[1],
        v[2],
        v[3],
        v[4] || 0,
        v[5] || 0,
        v[6] || "",
      ]);
      await connection.query(piutangDtlSql, [formattedValues]);
    }

    // =====================================================
    // 6. PENAUTAN DP (DP LINK DARI INV) — FINAL PATCH
    // =====================================================
    {
      // 1) Ambil DP lama yang sudah pernah di-link ke invoice ini
      const [dpLama] = await connection.query(
        `
    SELECT sd.sd_sh_nomor AS nomor, sd.sd_bayar AS nominal
    FROM tsetor_dtl sd
    WHERE sd.sd_inv = ?
      AND sd.sd_ket = 'DP LINK DARI INV'
    `,
        [invNomor],
      );

      // 2) Gabungkan DP lama + DP baru dari frontend
      let dpList = [];
      if (dpLama.length > 0) {
        dpList = dpLama.map((d) => ({
          nomor: d.nomor,
          nominal: Number(d.nominal) || 0,
        }));
      }
      if (dps && dps.length > 0) {
        dpList = [
          ...dpList,
          ...dps.map((dp) => ({
            nomor: dp.nomor,
            nominal: Number(dp.nominal) || 0,
          })),
        ];
      }

      // Kalau setelah digabung tetap kosong, lewatin saja
      if (dpList.length === 0) {
        // tidak ada dp yang perlu di-link
      } else {
        // 3) Hapus link DP lama khusus invoice ini
        await connection.query(
          "DELETE FROM tsetor_dtl WHERE sd_inv = ? AND sd_ket = 'DP LINK DARI INV'",
          [invNomor],
        );
        await connection.query(
          "DELETE FROM tpiutang_dtl WHERE pd_ph_nomor = ? AND pd_uraian = 'DP'",
          [piutangNomor],
        );

        // 4) Tulis ulang semua DP
        let totalDpTerpakai = 0;

        for (const [index, dp] of dpList.entries()) {
          const sisaPiutangSaatIni = totals.grandTotal - totalDpTerpakai;
          if (sisaPiutangSaatIni <= 0) break;

          const dpYangDipakai = Math.min(dp.nominal, sisaPiutangSaatIni);
          if (dpYangDipakai <= 0) continue;

          totalDpTerpakai += dpYangDipakai;

          // Ambil idrec setoran DP yang asli
          const [setorHdr] = await connection.query(
            "SELECT sh_idrec FROM tsetor_hdr WHERE sh_nomor = ?",
            [dp.nomor],
          );
          if (setorHdr.length === 0) continue;

          const idrecSetoran = setorHdr[0].sh_idrec;
          const angsurId = `${user.cabang}DP${format(
            new Date(),
            "yyyyMMddHHmmssSSS",
          )}${index}`;

          // Insert ke tsetor_dtl untuk menandai DP sudah terpakai
          await connection.query(
            `
        INSERT INTO tsetor_dtl (
          sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur
        )
        VALUES (?, ?, ?, ?, ?, 'DP LINK DARI INV', ?)
        `,
            [
              idrecSetoran,
              dp.nomor,
              headerTanggalTime,
              invNomor,
              dpYangDipakai,
              angsurId,
            ],
          );

          // Insert ke tpiutang_dtl sebagai pembayaran DP
          await connection.query(
            `
        INSERT INTO tpiutang_dtl (
          pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur
        )
        VALUES (?, ?, 'DP', ?, ?, ?)
        `,
            [
              piutangNomor,
              headerTanggalTime,
              dpYangDipakai,
              dp.nomor,
              angsurId,
            ],
          );
        }
      }
    }

    // =====================================================================
    // [UPDATE BARU] Pembayaran via Tunai (Mencatat Form Setoran Kasir Tunai)
    // =====================================================================
    if (bayarTunaiBersih > 0 && nomorSetoranTunai) {
      // Gunakan akhiran 'T' untuk pembeda unik IDREC di ms yang sama
      const idrecTunai = `${user.cabang}SH${format(new Date(), "yyyyMMddHHmmssSSS")}T`;

      const tunaiHdrSql = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal,
          sh_otomatis, sh_ket, sh_cab, sh_sesi_id, user_create, date_create
        )
        VALUES (?, ?, ?, ?, 0, ?, 'Y', 'PEMBAYARAN TUNAI KASIR', ?, ?, ?, NOW());
      `;
      await connection.query(tunaiHdrSql, [
        idrecTunai,
        nomorSetoranTunai,
        header.customer.kode,
        toSqlDateTime(header.tanggal),
        bayarTunaiBersih, // sh_jenis = 0 (TUNAI)
        user.cabang,
        activeSesiId,
        user.kode,
      ]);

      const angsurIdTunai = `${user.cabang}CT${format(new Date(), "yyyyMMddHHmmssSSS")}`;
      const tunaiDtlSql = `
        INSERT INTO tsetor_dtl (sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut)
        VALUES (?, ?, ?, ?, ?, 'PEMBAYARAN TUNAI KASIR', ?, 1);
      `;
      await connection.query(tunaiDtlSql, [
        idrecTunai,
        nomorSetoranTunai,
        toSqlDateTime(header.tanggal),
        invNomor,
        bayarTunaiBersih,
        angsurIdTunai,
      ]);
    }
    // =====================================================================

    // Pembayaran via Card/Transfer (PEMBAYARAN DARI KASIR)
    if ((payment.transfer?.nominal || 0) > 0) {
      const nomorSetoranReal =
        payment.transfer.nomorSetoran ||
        (await generateNewSetorNumber(connection, user.cabang, header.tanggal));
      const idrecSetoran = `${user.cabang}SH${format(
        new Date(),
        "yyyyMMddHHmmssSSS",
      )}`;

      await connection.query("DELETE FROM tsetor_hdr WHERE sh_nomor = ?", [
        nomorSetoranReal,
      ]);

      const setorHdrSql = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, sh_jenis, sh_nominal, 
          sh_akun, sh_norek, sh_tgltransfer, sh_otomatis, sh_cab, sh_sesi_id, user_create, date_create
        )
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'Y', ?, ?, ?, NOW());
      `;
      await connection.query(setorHdrSql, [
        idrecSetoran,
        nomorSetoranReal,
        header.customer.kode,
        toSqlDateTime(header.tanggal),
        Number(payment.transfer.nominal || 0),
        payment.transfer.akun?.kode || "",
        payment.transfer.akun?.rekening || "",
        toSqlDateTime(payment.transfer.tanggal),
        user.cabang,
        activeSesiId,
        user.kode, // [BARU]
      ]);

      // Insert detail setoran
      const angsurId = `${user.cabang}KS${format(
        new Date(),
        "yyyyMMddHHmmssSSS",
      )}`;
      const setorDtlSql = `
        INSERT INTO tsetor_dtl (sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut)
        VALUES (?, ?, ?, ?, ?, 'PEMBAYARAN DARI KASIR', ?, 1);
      `;
      await connection.query(setorDtlSql, [
        idrecSetoran,
        nomorSetoranReal,
        toSqlDateTime(header.tanggal),
        invNomor,
        Number(payment.transfer.nominal || 0),
        angsurId,
      ]);

      const piutangCardSql = `
        INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur)
        VALUES (?, ?, 'Pembayaran Card', ?, ?, ?);
      `;
      await connection.query(piutangCardSql, [
        piutangNomor,
        toSqlDateTime(payment.transfer.tanggal),
        Number(payment.transfer.nominal || 0),
        nomorSetoranReal || "-",
        angsurId,
      ]);
    }

    if ((payment.qris?.nominal || 0) > 0) {
      const nomorSetoranQris = await generateNewSetorNumber(
        connection,
        user.cabang,
        header.tanggal,
      );
      const idrecQris = `${user.cabang}QR${format(new Date(), "yyyyMMddHHmmssSSS")}`;

      // 1. Insert ke Header Setoran (sh_jenis = 3 untuk QRIS)
      const qrisHdrSql = `
        INSERT INTO tsetor_hdr (
          sh_idrec, sh_nomor, sh_cus_kode, sh_tanggal, 
          sh_jenis, sh_nominal, sh_akun, sh_norek, sh_tgltransfer, sh_otomatis, 
          sh_ket, sh_cab, sh_sesi_id, user_create, date_create
        )
        VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, 'Y', 'PEMBAYARAN QRIS KASIR', ?, ?, ?, NOW());
      `;
      await connection.query(qrisHdrSql, [
        idrecQris,
        nomorSetoranQris,
        header.customer.kode,
        toSqlDateTime(header.tanggal),
        Number(payment.qris.nominal || 0),
        payment.qris.akun?.kode || "",
        payment.qris.akun?.rekening || "",
        toSqlDateTime(payment.qris.tanggal),
        user.cabang,
        activeSesiId,
        user.kode, // [BARU]
      ]);

      // Insert detail setoran
      const angsurIdQris = `${user.cabang}QS${format(new Date(), "yyyyMMddHHmmssSSS")}`;
      const qrisDtlSql = `
    INSERT INTO tsetor_dtl (sd_idrec, sd_sh_nomor, sd_tanggal, sd_inv, sd_bayar, sd_ket, sd_angsur, sd_nourut)
    VALUES (?, ?, ?, ?, ?, 'PEMBAYARAN QRIS KASIR', ?, 1);
  `;
      await connection.query(qrisDtlSql, [
        idrecQris,
        nomorSetoranQris,
        toSqlDateTime(header.tanggal),
        invNomor,
        Number(payment.qris.nominal || 0),
        angsurIdQris,
      ]);

      // Catat di Kartu Piutang (Kredit)
      const piutangQrisSql = `
    INSERT INTO tpiutang_dtl (pd_ph_nomor, pd_tanggal, pd_uraian, pd_kredit, pd_ket, pd_sd_angsur)
    VALUES (?, ?, 'Pembayaran QRIS', ?, ?, ?);
  `;
      await connection.query(piutangQrisSql, [
        piutangNomor,
        toSqlDateTime(payment.qris.tanggal),
        Number(payment.qris.nominal || 0),
        nomorSetoranQris,
        angsurIdQris,
      ]);
    }

    // (7) Logika untuk INSERT/UPDATE tmember (dari edthpExit)
    if (header.memberHp) {
      const memberSql = `
        INSERT INTO tmember (mem_hp, mem_nama, mem_alamat, mem_gender, mem_usia, mem_referensi, user_create, date_create)
        VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          mem_nama = VALUES(mem_nama),
          mem_alamat = VALUES(mem_alamat),
          mem_gender = VALUES(mem_gender),
          mem_usia = VALUES(mem_usia),
          mem_referensi = VALUES(mem_referensi),
          user_modified = ?,
          date_modified = NOW();
      `;
      // Gunakan properti yang sudah kita definisikan di header frontend
      await connection.query(memberSql, [
        header.memberHp,
        header.memberNama,
        header.memberAlamat,
        header.memberGender,
        header.memberUsia,
        header.memberReferensi,
        user.kode,
        user.kode,
      ]);
    }

    await connection.query(
      "DELETE FROM totorisasi WHERE o_transaksi = 'INVOICE' AND (o_nomor = ? OR o_nomor LIKE ?)",
      [invNomor, `${invNomor}%`],
    );

    const { pinDiskon1, pinDiskon2 } = payload.pins || {};
    const { pinBelumLunas } = payload.payment || {};

    // --- [UPDATE] LOGIC PENYIMPANAN LOG OTORISASI ---
    // Sekarang variabel pinDiskon1, pinDiskon2, pinBelumLunas berisi NAMA APPROVER

    // 1. Simpan Log untuk Diskon Faktur 1
    if (pinDiskon1) {
      const authLogSql = `
    INSERT INTO totorisasi 
    (o_nomor, o_transaksi, o_jenis, o_pin, o_approver, o_nominal, o_created, o_status) 
    VALUES (?, 'INVOICE', 'DISKON FAKTUR', '-', ?, ?, NOW(), 1);
  `;
      // [FIX] Gunakan suffix agar o_nomor unik jika ada lebih dari 1 otorisasi
      await connection.query(authLogSql, [
        `${invNomor}.D1`,
        pinDiskon1,
        header.diskonPersen1,
      ]);
    }

    // 2. Simpan Log untuk Diskon Faktur 2
    if (pinDiskon2) {
      const authLogSql = `
    INSERT INTO totorisasi 
    (o_nomor, o_transaksi, o_jenis, o_pin, o_approver, o_nominal, o_created, o_status) 
    VALUES (?, 'INVOICE', 'DISKON FAKTUR 2', '-', ?, ?, NOW(), 1);
  `;
      await connection.query(authLogSql, [
        `${invNomor}.D2`,
        pinDiskon2,
        header.diskonPersen2,
      ]);
    }

    // 3. Simpan Log untuk Invoice Belum Lunas (Piutang)
    if (pinBelumLunas) {
      const kurangBayar = applyRoundingPolicy(
        Math.max(grandTotal - invBayar, 0),
      );
      const authLogSql = `
        INSERT INTO totorisasi 
          (o_nomor, o_transaksi, o_jenis, o_barcode, o_created, o_pin, o_approver, o_nominal, o_status)
        VALUES (?, 'INVOICE', 'BELUM LUNAS', '', NOW(), '-', ?, ?, 1);
      `;
      // [FIX] Suffix .BL agar tidak bentrok dengan diskon
      await connection.query(authLogSql, [
        `${invNomor}.BL`,
        pinBelumLunas,
        kurangBayar,
      ]);
    }

    // ACC piutang KPR terpakai: tautkan ke nomor invoice (sekali pakai, ada jejak audit)
    if (kprAuthPiutangNomor) {
      await connection.query(
        `UPDATE totorisasi SET o_transaksi = ?
          WHERE o_nomor = ? AND o_jenis IN ('PIUTANG', 'LIMIT_PIUTANG')`,
        [invNomor, kprAuthPiutangNomor],
      );
    }

    // =========================================================================
    // [BARU] HUBUNGKAN NOMOR OTORISASI (AUTH) DENGAN NO. INVOICE RIIL
    // =========================================================================
    // Ambil nomor AUTH yang dikirim frontend (misal: K01.AUTH.2602.0001)
    const authNomorRef =
      header.nomorPromoAuth || header.nomorAuth || header.referensiAuth;

    if (authNomorRef && authNomorRef.includes("AUTH")) {
      // Update record otorisasi yang sudah ada agar link ke Invoice riil
      const updateAuthSql = `
        UPDATE totorisasi 
        SET o_transaksi = ? 
        WHERE o_nomor = ?
      `;
      await connection.query(updateAuthSql, [invNomor, authNomorRef]);
    }

    await handlePromotions(
      connection,
      { header, totals, user },
      invNomor,
      idrec,
    );

    if (header.nomorSo && header.nomorSo !== "" && !kprModeSo) {
      // [UPDATE] Catat nomor invoice ke tabel SJ agar otomatis "ter-close"
      const updateSjSql = `
        UPDATE tdc_sj_hdr 
        SET sj_nomor_inv = ?, 
            user_modified = ?, 
            date_modified = NOW() 
        WHERE sj_nomor = ?
    `;

      await connection.query(updateSjSql, [
        invNomor,
        user.kode,
        header.nomorSo,
      ]);
    }

    // Tutup pengajuan harga terkait, kalau SO asal Invoice ini punya item yang
    // berasal dari Pengajuan Harga. [FIX v2] SELALU query ulang ke tso_dtl
    // (sumber kebenaran, lokal, tanpa cross-db) berdasarkan header.nomorSo —
    // tidak lagi bergantung pada field noPengajuanHarga dari payload frontend,
    // yang ternyata tidak selalu lengkap terkirim per item.
    if (header.nomorSo && header.nomorSo !== "") {
      const [sodRows] = await connection.query(
        "SELECT DISTINCT sod_ph_nomor FROM tso_dtl WHERE sod_so_nomor = ? AND sod_ph_nomor IS NOT NULL AND sod_ph_nomor <> ''",
        [header.nomorSo],
      );

      for (const row of sodRows) {
        const phNomor = row.sod_ph_nomor;
        const [updResult] = await connection.query(
          `UPDATE tpengajuanharga
            SET ph_status = 'CLOSED', ph_status_updated = NOW(), ph_ref_invoice = ?
           WHERE ph_nomor = ? AND ph_status = 'READY_STORE'`,
          [invNomor, phNomor],
        );

        if (updResult.affectedRows > 0) {
          await connection.query(
            `INSERT INTO tpengajuanharga_status_log
              (phl_nomor, phl_status_from, phl_status_to, phl_user, phl_source_system, phl_ref_nomor, phl_keterangan)
             VALUES (?, 'READY_STORE', 'CLOSED', ?, 'KAOSAN', ?, ?)`,
            [
              phNomor,
              user.kode,
              invNomor,
              `Invoice ${invNomor} terbit, closing Pengajuan Harga`,
            ],
          );
        } else {
          console.warn(
            `[PH-SYNC] PH ${phNomor} tidak di-close (status saat ini bukan READY_STORE).`,
          );
        }
      }
    }

    await connection.commit();
    return {
      message: `Invoice ${invNomor} berhasil disimpan.`,
      nomor: invNomor,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getSalesCounters = async (user) => {
  const userCabang = user.cabang;

  // Query ini sekarang menggabungkan tsalescounter (t1) dengan tuser (t2)
  // dan memfilter berdasarkan user_cabang.
  const query = `
    SELECT t1.sc_kode 
    FROM tsalescounter t1
    JOIN tuser t2 ON t1.sc_kode = t2.user_kode 
    WHERE t1.sc_aktif = "Y" 
      AND t2.user_cab = ? 
    ORDER BY t1.sc_kode
  `;

  const [rows] = await pool.query(query, [userCabang]);
  return rows.map((row) => row.sc_kode);
};

const searchPromo = async (filters, user) => {
  const { term, tanggal } = filters;
  const searchTerm = `%${term || ""}%`;

  // Query ini diadaptasi dari Delphi 'edtproinvKeyDown'
  const query = `
    SELECT p.pro_nomor AS nomor, p.pro_judul AS namaPromo
      FROM tpromo p
      INNER JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor AND c.pc_cab = ?
      WHERE p.pro_f1 = "Y" 
        AND ? BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
        AND (p.pro_nomor LIKE ? OR p.pro_judul LIKE ?);
  `;
  const [rows] = await pool.query(query, [
    user.cabang,
    tanggal,
    searchTerm,
    searchTerm,
  ]);
  return rows;
};

const getMemberByHp = async (hp) => {
  const query =
    "SELECT mem_hp AS hp, mem_nama AS nama, mem_alamat AS alamat, mem_gender AS gender, mem_usia AS usia, mem_referensi AS referensi FROM tmember WHERE mem_hp = ?";
  const [rows] = await pool.query(query, [hp]);
  return rows[0];
};

const saveMember = async (payload, user) => {
  const { hp, nama, alamat, gender, usia, referensi } = payload;
  if (!hp || !nama) throw new Error("No. HP dan Nama tidak boleh kosong.");

  const query = `
    INSERT INTO tmember (mem_hp, mem_nama, mem_alamat, mem_gender, mem_usia, mem_referensi, user_create, date_create)
    VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
    ON DUPLICATE KEY UPDATE
      mem_nama = VALUES(mem_nama), mem_alamat = VALUES(mem_alamat),
      mem_gender = VALUES(mem_gender), mem_usia = VALUES(mem_usia),
      mem_referensi = VALUES(mem_referensi), user_modified = ?, date_modified = NOW();
  `;
  await pool.query(query, [
    hp,
    nama,
    alamat,
    gender,
    usia,
    referensi,
    user.kode,
    user.kode,
  ]);
  return { hp, nama };
};

const getDefaultCustomer = async (cabang) => {
  let query;
  let params;

  if (cabang === "KDC") {
    query = `SELECT cus_kode FROM tcustomer WHERE cus_kode = ?`;
    params = ["KDC00001"];
  } else {
    query = `
      SELECT cus_kode FROM tcustomer 
      WHERE cus_cab = ? AND (cus_nama LIKE '%RETAIL%' OR cus_nama LIKE 'RETAIL%')
      ORDER BY cus_kode LIMIT 1
    `;
    params = [cabang];
  }

  const [rows] = await pool.query(query, params);

  if (rows.length === 0) {
    return null;
  }

  const customerKode = rows[0].cus_kode;

  // Perbaiki query detail customer dengan JOIN yang benar
  const detailQuery = `
    SELECT 
      c.cus_kode AS kode, c.cus_nama AS nama, c.cus_alamat AS alamat, 
      c.cus_kota AS kota, c.cus_telp AS telp,
      x.clh_level AS level_kode, l.level_nama
    FROM tcustomer c
    LEFT JOIN tcustomer_level_history x 
      ON x.clh_cus_kode = c.cus_kode
    LEFT JOIN tcustomer_level l 
      ON l.level_kode = x.clh_level
    WHERE c.cus_kode = ?
    ORDER BY x.clh_tanggal DESC 
  `;

  const [customerRows] = await pool.query(detailQuery, [
    customerKode,
    customerKode,
  ]);

  return customerRows[0] || null;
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

// Helper function untuk memberi nilai bobot pada ukuran
const getSizeRank = (size) => {
  if (!size) return 999;

  const s = size.toString().toUpperCase().trim();

  // Mapping ukuran standar
  const ranks = {
    XS: 1,
    SS: 1,
    S: 2,
    M: 3,
    L: 4,
    XL: 5,
    XXL: 6,
    "2XL": 6,
    "3XL": 7,
    XXXL: 7,
    "4XL": 8,
    XXXXL: 8,
    "5XL": 9,
    XXXXXL: 9,
  };

  // Jika ukuran ada di map, kembalikan nilainya
  if (ranks[s]) return ranks[s];

  // Jika ukuran adalah angka (misal celana: 28, 29, 30), gunakan angkanya
  const numericSize = parseInt(s);
  if (!isNaN(numericSize)) return numericSize + 10; // Tambah offset biar ga tabrakan sama S/M/L

  // Jika tidak dikenal, taruh paling belakang
  return 999;
};

const getPrintData = async (nomor) => {
  const query = `
    SELECT 
      h.inv_nomor, h.inv_tanggal, h.inv_nomor_so, h.inv_top, h.inv_ket, h.inv_sc,
      h.inv_disc, h.inv_ppn, h.inv_bkrm, h.inv_dp, h.inv_pundiamal,
      h.inv_rptunai, h.inv_rpcard, h.inv_rpvoucher, h.inv_kembali, h.inv_bayar,
      h.inv_rj_rp, 
      h.inv_rj_nomor,
      h.inv_diskon_pembulatan, 
      DATE_ADD(h.inv_tanggal, INTERVAL h.inv_top DAY) AS tempo,
      c.cus_nama, c.cus_alamat, c.cus_kota, c.cus_telp,
      d.invd_kode, d.invd_ukuran, d.invd_jumlah, d.invd_harga, d.invd_diskon,
      f.sd_nomor AS dtf_nomor,           
      g.brg_jenis AS aksesoris_jenis,    
      COALESCE(
        NULLIF(TRIM(CONCAT(
          IFNULL(a.brg_jeniskaos,''), ' ',
          IFNULL(a.brg_tipe,''), ' ',
          IFNULL(a.brg_lengan,''), ' ',
          IFNULL(a.brg_jeniskain,''), ' ',
          IFNULL(a.brg_warna,'')
        )), ''),
        f.sd_nama,
        cso.so_namadtf,
        CASE 
          WHEN g.brg_jenis IN ('ACCESORIES','OBAT')
          THEN SUBSTRING_INDEX(g.brg_nama, ' ', 3)
          ELSE NULL
        END,
        d.invd_kode
      ) AS nama_barang,
      (d.invd_jumlah * (d.invd_harga - d.invd_diskon)) AS total,
      h.user_create, DATE_FORMAT(h.date_create, "%d-%m-%Y %T") AS created,
      src.gdg_inv_nama AS perush_nama,
      src.gdg_inv_alamat AS perush_alamat,
      src.gdg_inv_telp AS perush_telp,
      src.gdg_inv_instagram,
      src.gdg_inv_fb,
      src.gdg_akun,
      src.gdg_transferbank,
      src.gdg_inv_komplain
    FROM tinv_hdr h
    LEFT JOIN (
      -- BARU: agregasi balik per SKU — tinv_dtl sekarang bisa punya
      -- banyak baris per SKU (hasil FIFO-split saat serialisasi unit)
      SELECT
        invd_inv_nomor, invd_kode, invd_ukuran,
        SUM(invd_jumlah) AS invd_jumlah,
        MAX(invd_harga) AS invd_harga,
        MAX(invd_diskon) AS invd_diskon,
        MIN(invd_nourut) AS invd_nourut
      FROM tinv_dtl
      WHERE invd_inv_nomor = ?
      GROUP BY invd_kode, invd_ukuran, invd_harga, invd_diskon
    ) d ON d.invd_inv_nomor = h.inv_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
    LEFT JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.invd_kode
    LEFT JOIN tso_hdr cso
      ON cso.so_nomor = h.inv_nomor_so
      AND d.invd_kode = 'CUSTOM'
    LEFT JOIN kencanaprint.tgarmen_brg g ON g.brg_kode = d.invd_kode
    LEFT JOIN tgudang src ON src.gdg_kode = h.inv_cab
    WHERE h.inv_nomor = ?
    ORDER BY d.invd_nourut;
  `;

  const [rows] = await pool.query(query, [nomor, nomor]);
  if (rows.length === 0) throw new Error("Data Invoice tidak ditemukan.");

  const header = { ...rows[0] };

  // 1. Map Rows ke Object Detail
  const details = rows.map((row) => ({
    invd_kode: row.invd_kode,
    nama_barang: row.nama_barang,
    invd_ukuran: row.invd_ukuran,
    invd_jumlah: row.invd_jumlah,
    invd_harga: row.invd_harga,
    invd_diskon: row.invd_diskon,
    total: row.total, // Ini adalah Net Total per baris
    _kategoriUrutan:
      row.aksesoris_jenis === "ACCESORIES" || row.aksesoris_jenis === "OBAT"
        ? 2
        : row.invd_kode === "CUSTOM" || row.dtf_nomor
          ? 1
          : 0,
  }));

  // 2. LOGIKA SORTING JAVASCRIPT
  // Urutan utama: Kategori (Kaos > Custom/DTF > Packaging)
  // Urutan kedua: Nama Barang ASC
  // Urutan ketiga: Ukuran ASC (size rank)
  details.sort((a, b) => {
    if (a._kategoriUrutan !== b._kategoriUrutan) {
      return a._kategoriUrutan - b._kategoriUrutan;
    }

    const nameA = a.nama_barang.toUpperCase();
    const nameB = b.nama_barang.toUpperCase();
    if (nameA < nameB) return -1;
    if (nameA > nameB) return 1;

    const rankA = getSizeRank(a.invd_ukuran);
    const rankB = getSizeRank(b.invd_ukuran);
    return rankA - rankB;
  });

  // [BARU] Bersihkan field internal sebelum dikirim ke frontend
  details.forEach((d) => delete d._kategoriUrutan);

  // =============== FIX PEMBAYARAN ===============

  // 1. Ambil SEMUA setoran yang BENAR-BENAR TERPAKAI untuk invoice ini
  const [setorRows] = await pool.query(
    `SELECT SUM(sd_bayar) AS totalSetoran 
     FROM tsetor_dtl 
     WHERE sd_inv = ? AND sd_ket NOT LIKE '%PEMBAYARAN TUNAI KASIR%'`,
    [nomor],
  );
  const totalSetoran = applyRoundingPolicy(setorRows?.[0]?.totalSetoran || 0);

  // 2. Ambil khusus DP (Hanya untuk ditampilkan sebagai baris DP di struk)
  const [dpRows] = await pool.query(
    `SELECT SUM(sd_bayar) AS dpDipakai FROM tsetor_dtl WHERE sd_inv = ? AND sd_ket = 'DP LINK DARI INV'`,
    [nomor],
  );
  const dpDipakai = applyRoundingPolicy(dpRows?.[0]?.dpDipakai || 0);

  // === MENGHAPUS SISA SETORAN (sisaRows) ===
  // (Bagian sisaSetoran dihapus total agar tidak mendobelkan kembalian)

  // =============== SUMMARY CALC ===============
  const totalDiskonItem = details.reduce(
    (sum, it) =>
      sum + Number(it.invd_diskon || 0) * Number(it.invd_jumlah || 0),
    0,
  );

  const grossSubTotal = details.reduce(
    (sum, it) => sum + Number(it.invd_harga || 0) * Number(it.invd_jumlah || 0),
    0,
  );

  const diskonFaktur = Number(header.inv_disc || 0);
  const totalDiskonKeseluruhan = applyRoundingPolicy(
    totalDiskonItem + diskonFaktur,
  );

  const netto = applyRoundingPolicy(grossSubTotal - totalDiskonKeseluruhan);
  const ppn = applyRoundingPolicy(
    ((Number(header.inv_ppn) || 0) / 100) * netto,
  );
  const returJual = Number(header.inv_rj_rp || 0);
  const diskonPembulatan = Number(header.inv_diskon_pembulatan || 0);

  // Grand Total dipotong Retur Jual & Diskon Pembulatan
  const grandTotal = applyRoundingPolicy(
    netto + ppn + (header.inv_bkrm || 0) - returJual - diskonPembulatan,
  );

  const bayarTunai = Number(header.inv_rptunai || 0);
  const bayarVoucher = Number(header.inv_rpvoucher || 0);
  const pundiAmal = Number(header.inv_pundiamal || 0);

  // [PERBAIKAN KUNCI]
  // Telah Dibayar HANYA dihitung dari uang yang benar-benar terserap/diaplikasikan ke struk ini.
  // Tidak ada lagi penjumlahan "sisaSetoran".
  const totalTelahDibayar = bayarTunai + bayarVoucher + totalSetoran;

  const kembaliOtomatis = Math.max(
    totalTelahDibayar - grandTotal - pundiAmal,
    0,
  );
  const sisaPiutang = Math.max(grandTotal - totalTelahDibayar, 0);

  header.inv_dp = dpDipakai;
  header.inv_bayar = totalTelahDibayar;

  header.summary = {
    subTotal: grossSubTotal,
    diskon: totalDiskonKeseluruhan,
    diskonPembulatan: diskonPembulatan,
    netto,
    ppn,
    biayaKirim: header.inv_bkrm || 0,
    returJual: returJual,
    dp: dpDipakai,
    grandTotal,
    bayar: totalTelahDibayar,
    pundiAmal: pundiAmal,
    kembali: kembaliOtomatis,
    telahDibayar: totalTelahDibayar,
    sisaBayar: sisaPiutang,
    sisaPiutang: sisaPiutang,
  };

  header.terbilang =
    capitalize(terbilang(header.summary.grandTotal)) + " Rupiah";

  // Info invoice parsial (hanya invoice yang berasal dari SO)
  header.parsial = null;
  if (header.inv_nomor_so) {
    const [infoRows] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM tinv_hdr x
           WHERE x.inv_nomor_so = h.inv_nomor_so AND x.inv_sts_pro = 0
             AND x.date_create <= h.date_create) AS ke,
         (SELECT COUNT(*) FROM tinv_hdr x
           WHERE x.inv_nomor_so = h.inv_nomor_so AND x.inv_sts_pro = 0) AS jumlahInvoice
       FROM tinv_hdr h WHERE h.inv_nomor = ?`,
      [nomor],
    );

    // Baris SO dengan field yang sama seperti getSoDetailsForGrid,
    // supaya sisa dihitung dengan aturan yang sama persis.
    const [soRows] = await pool.query(
      `SELECT d.sod_idrec AS sodIdrec,
              d.sod_kode AS kode,
              d.sod_ukuran AS ukuran_asli,
              d.sod_jumlah AS qtySo,
              d.sod_custom AS isCustomRaw,
              d.sod_sd_nomor AS noSoDtf,
              d.sod_scanned AS sodScanned,
              a.brg_logstok AS logstok
         FROM tso_dtl d
         LEFT JOIN tbarangdc a ON a.brg_kode = d.sod_kode
        WHERE d.sod_so_nomor = ?
        ORDER BY d.sod_nourut`,
      [header.inv_nomor_so],
    );

    const info = infoRows[0];
    if (info && soRows.length > 0) {
      // excludeInv = "" -> semua invoice aktif dihitung (termasuk invoice ini)
      await alokasiBarisSo(pool, header.inv_nomor_so, soRows, "", true);
      const sisaQty = soRows.reduce((s, r) => s + Number(r.qtyso || 0), 0);

      if (Number(info.jumlahInvoice) > 1 || sisaQty > 0) {
        header.parsial = {
          ke: Number(info.ke),
          jumlahInvoice: Number(info.jumlahInvoice),
          sisaQty,
        };
      }
    }
  }

  return { header, details };
};

const generateKuponNumber = async (connection, cabang, tanggal) => {
  const date = new Date(tanggal);
  // Asumsi tidak dalam mode 'BAZAR' untuk penyederhanaan
  const prefix = `${cabang}${format(date, "yy")}`;
  const query = `
    SELECT IFNULL(MAX(RIGHT(invk_kupon, 5)), 0) + 1 AS next_num
    FROM tinv_kupon 
    WHERE invk_kupon LIKE ?;
  `;
  const [rows] = await connection.query(query, [`${prefix}%`]);
  const nextNumber = rows[0].next_num.toString().padStart(5, "0");

  return `${prefix}${nextNumber}`; // Contoh hasil: K012500001
};

const generateVoucherNumber = (invNomor, index) => {
  // Asumsi tidak dalam mode 'BAZAR'
  const rightPart = parseInt(invNomor.slice(-4));
  const middlePart = invNomor.substring(8, 12); // Mengambil bagian yymm

  if (index === 0) {
    return `V${middlePart}${rightPart}`; // Contoh hasil: V25091
  } else {
    return `V${middlePart}${rightPart}${index}`; // Contoh hasil: V250911
  }
};

const handlePromotions = async (
  connection,
  { header, totals, user },
  invNomor,
  idrec,
) => {
  // Hapus kupon lama jika ada (untuk mode edit)
  await connection.query("DELETE FROM tinv_kupon WHERE invk_inv_nomor = ?", [
    invNomor,
  ]);

  // 1. Ambil semua promo yang aktif untuk cabang dan tanggal ini
  const promoQuery = `
    SELECT p.*
    FROM tpromo p
    INNER JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor AND c.pc_cab = ?
    WHERE ? BETWEEN p.pro_tanggal1 AND p.pro_tanggal2;
  `;
  const [activePromos] = await connection.query(promoQuery, [
    user.cabang,
    header.tanggal,
  ]);

  if (activePromos.length === 0) return; // Tidak ada promo aktif

  const kuponToInsert = [];

  for (const promo of activePromos) {
    let qtyBonus = 0;

    if (
      promo.pro_nomor === "PRO-2025-006" ||
      promo.pro_nomor === "PRO-2025-007"
    ) {
      // Cek apakah total belanja memenuhi syarat
      if (totals.nettoSetelahDiskon >= promo.pro_totalrp) {
        // Cek apakah berlaku kelipatan
        qtyBonus =
          promo.pro_lipat === "Y"
            ? Math.floor(totals.nettoSetelahDiskon / promo.pro_totalrp)
            : 1;
      }

      if (qtyBonus > 0) {
        // Generate Kupon Undian
        for (let i = 0; i < qtyBonus; i++) {
          const kuponNomor = await generateKuponNumber(
            connection,
            user.cabang,
            header.tanggal,
          );
          kuponToInsert.push([
            idrec,
            invNomor,
            kuponNomor,
            promo.pro_nomor,
            `${promo.pro_ket} (${qtyBonus})`,
            promo.pro_note,
            "Y",
            0,
          ]);
        }
      }
    }

    // 2. Cek apakah syarat promo terpenuhi (berdasarkan total belanja)
    if (totals.nettoSetelahDiskon >= promo.pro_totalrp) {
      qtyBonus =
        promo.pro_lipat === "Y"
          ? Math.floor(totals.nettoSetelahDiskon / promo.pro_totalrp)
          : 1;
    }
    // (Bisa ditambahkan pengecekan lain seperti pro_jenis=2 untuk total qty)

    if (qtyBonus > 0) {
      // 3. Generate kupon/voucher jika syarat terpenuhi
      for (let i = 0; i < qtyBonus; i++) {
        let kuponNomor = "";
        if (promo.pro_generate === "K" && promo.pro_jenis_kupon === "UNDIAN") {
          // Generate Kupon
          kuponNomor = await generateKuponNumber(
            connection,
            user.cabang,
            header.tanggal,
          );
        } else if (promo.pro_generate === "V") {
          // Generate Voucher
          kuponNomor = generateVoucherNumber(invNomor, i);
        } else if (
          promo.pro_generate === "K" &&
          promo.pro_jenis_kupon === "BELANJA"
        ) {
          kuponNomor = generateVoucherNumber(invNomor, i); // Menggunakan format yang sama
        }

        if (kuponNomor) {
          kuponToInsert.push([
            idrec,
            invNomor,
            kuponNomor,
            promo.pro_nomor,
            promo.pro_ket,
            promo.pro_note,
            promo.pro_cetak_kupon,
            promo.pro_rpvoucher,
            qtyBonus,
          ]);
        }
      }
    }
  }

  // 4. Insert semua kupon/voucher yang baru dibuat ke database
  if (kuponToInsert.length > 0) {
    const kuponSql = `
    INSERT INTO tinv_kupon (invk_idrec, invk_inv_nomor, invk_kupon, invk_promo, invk_ket, invk_note, invk_cetak, invk_nominal, invk_qty) 
    VALUES ?`;
    await connection.query(kuponSql, [kuponToInsert]);
  }
};

const findByBarcode = async (barcode, gudang) => {
  // 1. Buat versi barcode yang sudah dibersihkan dari nol di depan
  // Contoh: "0023079300" menjadi "23079300"
  const cleanedBarcode = barcode.replace(/^0+/, "");

  const query = `
    SELECT
      d.brgd_barcode AS barcode,
      d.brgd_kode AS kode,
      TRIM(CONCAT(h.brg_jeniskaos, " ", h.brg_tipe, " ", h.brg_lengan, " ", h.brg_jeniskain, " ", h.brg_warna)) AS nama,
      d.brgd_ukuran AS ukuran,
      d.brgd_hrg3 AS harga3,
      d.brgd_hrg1 AS harga1,
      IF(? = 'KDC', d.brgd_hpp, COALESCE(
        (SELECT hc.hc_harga FROM tbarangdc_harga_cabang hc
          WHERE hc.hc_cab = ? AND hc.hc_brg_kode = d.brgd_kode
            AND hc.hc_ukuran = d.brgd_ukuran AND hc.hc_aktif = 1 LIMIT 1),
        d.brgd_harga)) AS harga,
      h.brg_ktgp AS kategori,
      h.brg_ktg AS ktg,
      d.brgd_hpp AS hpp,
      IFNULL((
        SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
        FROM tmasterstok m 
        WHERE m.mst_aktif = 'Y' 
          AND m.mst_cab = ? 
          AND m.mst_brg_kode = d.brgd_kode 
          AND m.mst_ukuran = d.brgd_ukuran
        ), 0) AS stok
    FROM tbarangdc_dtl d
    LEFT JOIN tbarangdc h ON h.brg_kode = d.brgd_kode
    WHERE h.brg_aktif = 0 
      AND h.brg_logstok <> 'N'
      -- 2. Modifikasi WHERE agar mengecek Barcode Asli ATAU Barcode Tanpa Nol
      AND (d.brgd_barcode = ? OR d.brgd_barcode = ?);
  `;

  // Masukkan parameter: [gudang_kdc, gudang_stok, barcode_asli, barcode_bersih]
  const [rows] = await pool.query(query, [
    gudang,
    gudang,
    gudang,
    barcode,
    cleanedBarcode,
  ]);

  if (rows.length === 0) {
    throw new Error("Barcode tidak ditemukan atau barang tidak aktif.");
  }
  return rows[0];
};

const searchProducts = async (filters, user) => {
  const { term, page, itemsPerPage, promoNomor } = filters;

  // Hitung Limit & Offset di JS
  const limitVal = parseInt(itemsPerPage) || 25;
  const offsetVal = (parseInt(page) - 1) * limitVal;

  // PARAMETER QUERY (dideklarasikan AWAL supaya bisa dipakai di mana saja)
  let params = [];

  // ---------- BASE QUERY ----------
  let baseFrom = ` FROM tbarangdc_dtl b 
                   INNER JOIN tbarangdc a 
                   ON a.brg_kode = b.brgd_kode `;

  let baseWhere = ` WHERE a.brg_aktif = 0 `;

  let promoFilterJoin = "";
  let hargaSelect =
    user.cabang === "KDC"
      ? "b.brgd_hpp AS harga"
      : `COALESCE(
           (SELECT hc.hc_harga FROM tbarangdc_harga_cabang hc
             WHERE hc.hc_cab = ${pool.escape(user.cabang)} AND hc.hc_brg_kode = b.brgd_kode
               AND hc.hc_ukuran = b.brgd_ukuran AND hc.hc_aktif = 1 LIMIT 1),
           b.brgd_harga) AS harga`;

  // ---------- PROMO ----------
  if (promoNomor === "PRO-2025-005") {
    promoFilterJoin = `
      INNER JOIN tpromo_barang pb 
        ON pb.pb_brg_kode = a.brg_kode 
       AND pb.pb_ukuran = b.brgd_ukuran
       AND pb.pb_nomor = ? 
    `;
    params.push(promoNomor);
    hargaSelect = "33333 AS harga";
  }

  // ---------- FILTER CABANG KHUSUS ----------
  if (user.cabang === "K04") {
    baseWhere += ` AND a.brg_ktg <> '' `;
  } else if (user.cabang === "K05") {
    baseWhere += ` AND a.brg_ktg = '' `;
  }

  // ---------- SMART SEARCH ----------
  const tokens = (term || "")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  let searchWhere = "";

  if (tokens.length > 0) {
    searchWhere += " AND (";
    const likeParts = [];

    for (const t of tokens) {
      likeParts.push(`
        (
          b.brgd_kode LIKE ?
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

      const likeVal = `%${t}%`;
      params.push(likeVal, likeVal, likeVal);
    }

    // semua token wajib match
    searchWhere += likeParts.join(" AND ");
    searchWhere += ")";
  }

  // ---------- QUERY TOTAL ----------
  const countQuery = `
    SELECT COUNT(*) AS total
    ${baseFrom}
    ${promoFilterJoin}
    ${baseWhere}
    ${searchWhere}
  `;

  const [countRows] = await pool.query(countQuery, params);

  // ---------- SUBQUERY STOK ----------
  const stokFisik = `
    (SELECT SUM(m.mst_stok_in - m.mst_stok_out)
       FROM tmasterstok m
      WHERE m.mst_aktif = 'Y'
        AND m.mst_cab = ?
        AND m.mst_brg_kode = b.brgd_kode
        AND m.mst_ukuran = b.brgd_ukuran)
  `;

  const stokPesanan = `
    (SELECT SUM(s.mst_stok_in - s.mst_stok_out)
       FROM tmasterstokso s
      WHERE s.mst_aktif = 'Y'
        AND s.mst_cab = ?
        AND s.mst_brg_kode = b.brgd_kode
        AND s.mst_ukuran = b.brgd_ukuran)
  `;

  const stokSubQuery = `(IFNULL(${stokFisik}, 0) + IFNULL(${stokPesanan}, 0))`;

  // 1. QUERY DATA UTAMA (Tanpa subquery stok)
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
      b.brgd_hrg3 AS harga3,
      b.brgd_hrg1 AS harga1,
      ${hargaSelect},
      a.brg_ktgp AS kategori,
      a.brg_ktg AS ktg
    ${baseFrom}
    ${promoFilterJoin}
    ${baseWhere}
    ${searchWhere}
    ORDER BY a.brg_kode, b.brgd_ukuran -- Ubah dari nama ke kode agar ringan
    LIMIT ${limitVal} OFFSET ${offsetVal}
  `;

  const [items] = await pool.query(dataQuery, params);

  // Jika tidak ada data, langsung return
  if (items.length === 0) {
    return { items: [], total: 0 };
  }

  // 2. AMBIL STOK HANYA UNTUK ITEM YANG TAMPIL
  // Kumpulkan kode dan ukuran dari 25 item tersebut
  const itemKeys = items
    .map((item) => `('${item.kode}', '${item.ukuran}')`)
    .join(",");

  const queryStokFisik = `
    SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) as qty 
    FROM tmasterstok 
    WHERE mst_aktif = 'Y' AND mst_cab = ? AND (mst_brg_kode, mst_ukuran) IN (${itemKeys})
    GROUP BY mst_brg_kode, mst_ukuran
  `;
  const [stokFisikData] = await pool.query(queryStokFisik, [user.cabang]);

  // Lakukan hal yang sama untuk tmasterstokso (Stok Pesanan)
  // ... (query mirip dengan di atas)

  // 3. GABUNGKAN DATA DI JAVASCRIPT
  // Buat map/dictionary agar pencarian cepat
  const stokMap = {};
  stokFisikData.forEach((s) => {
    stokMap[`${s.mst_brg_kode}_${s.mst_ukuran}`] = {
      fisik: Number(s.qty) || 0,
      pesanan: 0,
    };
  });
  // (Lakukan forEach juga untuk data pesanan dan tambahkan ke stokMap)

  // Mapping hasil akhir
  const finalItems = items.map((item) => {
    const key = `${item.kode}_${item.ukuran}`;
    const sFisik = stokMap[key]?.fisik || 0;
    const sPesanan = stokMap[key]?.pesanan || 0;
    return {
      ...item,
      stokFisik: sFisik,
      stokPesanan: sPesanan,
      stok: sFisik + sPesanan,
    };
  });

  return { items: finalItems, total: countRows[0].total };
};

/**
 * Data produk untuk Side Panel Cari Barang — dikelompokkan per kode
 * barang, dengan stok Store (cabang aktif user) DAN stok DC (KDC)
 * ditampilkan bersamaan per ukuran, plus flag Terlaris (30 hari terakhir),
 * Promo aktif per item, dan gambar produk (tbarangdc_images).
 */
const getProductPanelList = async (filters, user) => {
  const { term = "", kategori = "", page = 1, itemsPerPage = 20 } = filters;

  const limitVal = parseInt(itemsPerPage) || 20;
  const offsetVal = (parseInt(page) - 1) * limitVal;

  let baseWhere = ` WHERE a.brg_aktif = 0 AND (a.brg_logstok IN ('Y', 'J') OR a.brg_kode LIKE 'JASA%') AND IFNULL(a.brg_ktgp, '') <> 'PESANAN' `;
  const params = [];

  if (user.cabang === "K04") {
    baseWhere += ` AND a.brg_ktg <> '' `;
  } else if (user.cabang === "K05") {
    baseWhere += ` AND a.brg_ktg = '' `;
  }

  // "PROMO" dan "TERLARIS" tetap status turunan (subquery). Selain
  // itu, chip kategori sekarang berbasis JENIS KAIN (brg_jeniskain), bukan
  // lagi brg_ktgp (REGULER/PESANAN/dst) — SC lebih sering cari berdasar
  // bahan (COMBED 24S, POLO LACOS CVC, dll) daripada status barang.
  if (kategori === "PROMO") {
    baseWhere += ` AND a.brg_kode IN (
      SELECT DISTINCT pb.pb_brg_kode
      FROM tpromo_barang pb
      INNER JOIN tpromo p ON p.pro_nomor = pb.pb_nomor
      INNER JOIN tpromo_cabang pc ON pc.pc_nomor = p.pro_nomor AND pc.pc_cab = ?
      WHERE CURDATE() BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
    ) `;
    params.push(user.cabang);
  } else if (kategori === "TERLARIS") {
    // [DIPINDAH] Filter + urutan terlaris sekarang ditangani langsung di
    // kodeListQuery lewat INNER JOIN ke ranking qty, supaya hasil akhir
    // bisa diurutkan sesuai qty (bukan cuma difilter). Tidak menambah
    // baseWhere apa pun di sini.
  } else if (kategori && kategori !== "SEMUA") {
    baseWhere += ` AND a.brg_jeniskain = ? `;
    params.push(kategori);
  }

  const tokens = (term || "")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  let searchWhere = "";

  if (tokens.length > 0) {
    searchWhere += " AND (";
    const likeParts = [];
    for (const t of tokens) {
      likeParts.push(`
        (
          a.brg_kode LIKE ?
          OR TRIM(CONCAT(
            a.brg_jeniskaos, ' ',
            a.brg_tipe, ' ',
            a.brg_lengan, ' ',
            a.brg_jeniskain, ' ',
            a.brg_warna
          )) LIKE ?
        )
      `);
      const likeVal = `%${t}%`;
      params.push(likeVal, likeVal);
    }
    searchWhere += likeParts.join(" AND ");
    searchWhere += ")";
  }

  let countQuery;
  let countParams;

  if (kategori === "TERLARIS") {
    countQuery = `
      SELECT COUNT(*) AS total
      FROM tbarangdc a
      INNER JOIN (
        SELECT d.invd_kode AS kode
        FROM tinv_hdr h
        INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
        WHERE h.inv_sts_pro = 0
          AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
          AND LEFT(h.inv_nomor, 3) = ?
        GROUP BY d.invd_kode
      ) t ON t.kode = a.brg_kode
      ${baseWhere}
      ${searchWhere}
    `;
    countParams = [user.cabang, ...params];
  } else {
    countQuery = `
      SELECT COUNT(*) AS total FROM tbarangdc a
      ${baseWhere}
      ${searchWhere}
    `;
    countParams = params;
  }

  const [countRows] = await pool.query(countQuery, countParams);
  const total = countRows[0]?.total || 0;

  // [FIX] Saat kategori "TERLARIS" aktif, urutkan hasil sesuai ranking qty
  // terjual (paling laris duluan) — bukan alfabetis. Untuk kategori lain,
  // urutan nama tetap dipertahankan seperti semula.
  const orderByClause =
    kategori === "TERLARIS"
      ? `ORDER BY FIELD(a.brg_kode, ${(kodeList) => ""}) `
      : "ORDER BY nama";

  let kodeListQuery;
  let kodeListParams;

  if (kategori === "TERLARIS") {
    // Ambil urutan qty langsung dari subquery yang sama (top 50 terlaris),
    // lalu JOIN balik supaya urutan qty ikut terbawa ke hasil akhir.
    kodeListQuery = `
      SELECT
        a.brg_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS nama,
        a.brg_ktgp AS kategori,
        t.qty AS terlarisQty
      FROM tbarangdc a
      INNER JOIN (
        SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS qty
        FROM tinv_hdr h
        INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
        WHERE h.inv_sts_pro = 0
          AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
          AND LEFT(h.inv_nomor, 3) = ?
        GROUP BY d.invd_kode
      ) t ON t.kode = a.brg_kode
      ${baseWhere}
      ${searchWhere}
      ORDER BY t.qty DESC
      LIMIT ? OFFSET ?
    `;
    kodeListParams = [user.cabang, ...params, limitVal, offsetVal];
  } else {
    kodeListQuery = `
      SELECT
        a.brg_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS nama,
        a.brg_ktgp AS kategori
      FROM tbarangdc a
      ${baseWhere}
      ${searchWhere}
      ORDER BY nama
      LIMIT ? OFFSET ?
    `;
    kodeListParams = [...params, limitVal, offsetVal];
  }

  const [kodeRows] = await pool.query(kodeListQuery, kodeListParams);

  if (kodeRows.length === 0) return { items: [], total };

  const kodeList = kodeRows.map((r) => r.kode);

  const hargaSelect =
    user.cabang === "KDC"
      ? "b.brgd_hpp AS harga"
      : `COALESCE(
           (SELECT hc.hc_harga FROM tbarangdc_harga_cabang hc
             WHERE hc.hc_cab = ${pool.escape(user.cabang)} AND hc.hc_brg_kode = b.brgd_kode
               AND hc.hc_ukuran = b.brgd_ukuran AND hc.hc_aktif = 1 LIMIT 1),
           b.brgd_harga) AS harga`;

  // Filter "ukuran reguler" cuma dipakai untuk mempersempit ORDER
  // (biar S,M,L,XL urut rapi), TAPI tidak boleh MEMBUANG baris ukuran yang
  // di luar daftar itu (kode + celana pakai ukuran angka: 28/30/32, dst).
  // Solusinya: ambil SEMUA ukuran per kode, ORDER pakai FIELD (yang dikenal
  // di depan, sisanya menyusul apa adanya) — tidak ada WHERE ukuran sama sekali.
  const detailQuery = `
    SELECT
      b.brgd_kode AS kode,
      b.brgd_ukuran AS ukuran,
      b.brgd_barcode AS barcode,
      ${hargaSelect}
    FROM tbarangdc_dtl b
    WHERE b.brgd_kode IN (?)
    ORDER BY FIELD(b.brgd_ukuran, 'XS','S','M','L','XL','2XL','3XL','4XL','5XL') = 0,
             FIELD(b.brgd_ukuran, 'XS','S','M','L','XL','2XL','3XL','4XL','5XL'),
             b.brgd_ukuran + 0,
             b.brgd_ukuran
  `;
  const [detailRows] = await pool.query(detailQuery, [kodeList]);

  // ---------- STOK RAK STORE (Ready = fisik - SO reserved - SO booking) ----------
  // Formula sama dengan mode "store" di stockService.getRealTimeStock &
  // dashboardService.getRealStockList: barang yang sudah terikat SO (baik
  // yang sudah dialokasikan fisik ke tmasterstokso, MAUPUN yang masih
  // outstanding di SO terbuka tapi belum di-reserve) TIDAK dihitung sebagai
  // stok yang bisa dijual lagi.
  const [stokFisikStoreRows] = await pool.query(
    `SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS qty
     FROM tmasterstok
     WHERE mst_aktif = 'Y' AND mst_cab = ? AND mst_brg_kode IN (?)
     GROUP BY mst_brg_kode, mst_ukuran`,
    [user.cabang, kodeList],
  );

  // Reserved: sudah dialokasikan fisik ke SO tertentu (tmasterstokso)
  const [stokReservedStoreRows] = await pool.query(
    `SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS qty
     FROM tmasterstokso
     WHERE mst_aktif = 'Y' AND mst_cab = ? AND mst_brg_kode IN (?)
     GROUP BY mst_brg_kode, mst_ukuran`,
    [user.cabang, kodeList],
  );

  // Booked: qty SO yang masih terbuka (belum di-invoice/di-mutasi/direserve)
  // — reuse logic "open_so" yang sama persis dengan stockService.js
  const [stokBookedStoreRows] = await pool.query(
    `WITH open_so AS (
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
            WHERE h.so_close = 0 AND h.so_aktif = 'Y' AND h.so_cab = ?
          ) x
        ) y
      ) z
      WHERE z.StatusFinal = 'OPEN'
    )
    SELECT d.sod_kode AS mst_brg_kode, d.sod_ukuran AS mst_ukuran,
           SUM(d.sod_jumlah - IFNULL(d.sod_scanned, 0)) AS qty
    FROM open_so os
    JOIN tso_dtl d ON d.sod_so_nomor = os.Nomor
    WHERE d.sod_jumlah > IFNULL(d.sod_scanned, 0)
      AND d.sod_kode IN (?)
    GROUP BY d.sod_kode, d.sod_ukuran`,
    [user.cabang, kodeList],
  );

  // ---------- STOK DC (fisik murni, cabang KDC — tidak ada konsep booking) ----------
  const [stokFisikDcRows] = await pool.query(
    `SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS qty
     FROM tmasterstok
     WHERE mst_aktif = 'Y' AND mst_cab = 'KDC' AND mst_brg_kode IN (?)
     GROUP BY mst_brg_kode, mst_ukuran`,
    [kodeList],
  );

  // ---------- GABUNGKAN DI JS ----------
  const toMap = (rows) => {
    const map = new Map();
    rows.forEach((r) => {
      map.set(`${r.mst_brg_kode}_${r.mst_ukuran}`, Number(r.qty) || 0);
    });
    return map;
  };

  const fisikStoreMap = toMap(stokFisikStoreRows);
  const reservedStoreMap = toMap(stokReservedStoreRows);
  const bookedStoreMap = toMap(stokBookedStoreRows);
  const stokDcMap = toMap(stokFisikDcRows);

  // Stok Rak Ready = fisik - reserved - booked, tidak boleh minus
  const stokStoreMap = new Map();
  fisikStoreMap.forEach((fisikQty, key) => {
    const reserved = reservedStoreMap.get(key) || 0;
    const booked = bookedStoreMap.get(key) || 0;
    stokStoreMap.set(key, Math.max(0, fisikQty - reserved - booked));
  });

  // ---------- [BARU] TERLARIS (30 hari terakhir, cabang aktif user) ----------
  const [terlarisRows] = await pool.query(
    `SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS qty
     FROM tinv_hdr h
     INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
     WHERE h.inv_sts_pro = 0
       AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
       AND LEFT(h.inv_nomor, 3) = ?
       AND d.invd_kode IN (?)
     GROUP BY d.invd_kode
     ORDER BY qty DESC
     LIMIT 20`,
    [user.cabang, kodeList],
  );
  const terlarisSet = new Set(terlarisRows.map((r) => r.kode));

  // ---------- [BARU] PROMO AKTIF PER ITEM — sekarang termasuk nama & masa
  // berlaku, bukan cuma boolean. Kalau 1 barang ikut beberapa promo aktif
  // sekaligus, ambil yang masa berlakunya paling dekat berakhir (ORDER BY
  // pro_tanggal2 ASC), karena itu yang paling relevan untuk SC.
  const [promoRows] = await pool.query(
    `SELECT
       pb.pb_brg_kode AS kode,
       p.pro_nomor AS nomorPromo,
       p.pro_judul AS namaPromo,
       p.pro_tanggal1 AS tanggalMulai,
       p.pro_tanggal2 AS tanggalSelesai
     FROM tpromo_barang pb
     INNER JOIN tpromo p ON p.pro_nomor = pb.pb_nomor
     INNER JOIN tpromo_cabang pc ON pc.pc_nomor = p.pro_nomor AND pc.pc_cab = ?
     WHERE CURDATE() BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
       AND pb.pb_brg_kode IN (?)
     ORDER BY p.pro_tanggal2 ASC`,
    [user.cabang, kodeList],
  );
  // Ambil promo pertama per kode (query sudah terurut, jadi entri pertama
  // yang ketemu untuk tiap kode = yang paling dekat masa berlakunya habis)
  const promoInfoMap = new Map();
  promoRows.forEach((r) => {
    if (!promoInfoMap.has(r.kode)) {
      promoInfoMap.set(r.kode, {
        nomorPromo: r.nomorPromo,
        namaPromo: r.namaPromo,
        tanggalMulai: r.tanggalMulai,
        tanggalSelesai: r.tanggalSelesai,
      });
    }
  });
  const promoSet = new Set(promoInfoMap.keys());

  // ---------- [BARU] GAMBAR PRODUK (tbarangdc_images) — 1 gambar representatif
  // per kode, ambil index terkecil (slot 1 = foto utama, sama dengan pola
  // getGalleryByKode di gambarProdukService).
  const [imageRows] = await pool.query(
    `SELECT t.img_brg_kode AS kode, t.img_url AS gambar
     FROM tbarangdc_images t
     INNER JOIN (
       SELECT img_brg_kode, MIN(img_index) AS min_index
       FROM tbarangdc_images
       WHERE img_brg_kode IN (?)
       GROUP BY img_brg_kode
     ) m ON m.img_brg_kode = t.img_brg_kode AND m.min_index = t.img_index`,
    [kodeList],
  );
  const imageMap = new Map(imageRows.map((r) => [r.kode, r.gambar]));

  const detailByKode = new Map();
  detailRows.forEach((row) => {
    if (!detailByKode.has(row.kode)) detailByKode.set(row.kode, []);
    const key = `${row.kode}_${row.ukuran}`;
    detailByKode.get(row.kode).push({
      ukuran: row.ukuran,
      barcode: row.barcode,
      harga: Number(row.harga) || 0,
      stokStore: stokStoreMap.get(key) || 0,
      stokDc: stokDcMap.get(key) || 0,
    });
  });

  const items = kodeRows.map((r) => {
    const sizes = detailByKode.get(r.kode) || [];
    const hargaList = sizes.map((s) => s.harga).filter((h) => h > 0);
    const promoInfo = promoInfoMap.get(r.kode) || null;
    return {
      kode: r.kode,
      nama: r.nama,
      kategori: r.kategori,
      hargaMin: hargaList.length ? Math.min(...hargaList) : 0,
      hargaMax: hargaList.length ? Math.max(...hargaList) : 0,
      sizes,
      isTerlaris: terlarisSet.has(r.kode),
      isPromo: promoSet.has(r.kode),
      namaPromo: promoInfo?.namaPromo || null,
      promoBerlakuHingga: promoInfo?.tanggalSelesai || null,
      gambar: imageMap.get(r.kode) || null,
    };
  });

  return { items, total };
};

/**
 * [BARU] Daftar Jenis Kain untuk chip filter di panel produk, diurutkan
 * dari yang paling laris (qty terjual 30 hari terakhir, cabang aktif user).
 * Jenis kain yang tidak pernah terjual dalam 30 hari tetap disertakan di
 * akhir (urut alfabet) supaya tidak "hilang" dari daftar chip.
 */
const getJenisKainOptions = async (user) => {
  const [rows] = await pool.query(
    `SELECT
       a.brg_jeniskain AS jenisKain,
       IFNULL(sls.qty, 0) AS totalTerjual
     FROM (
       SELECT DISTINCT brg_jeniskain
       FROM tbarangdc
       WHERE brg_aktif = 0 AND brg_logstok = 'Y'
         AND brg_jeniskain IS NOT NULL AND brg_jeniskain <> ''
     ) a
     LEFT JOIN (
       SELECT bd.brg_jeniskain AS jeniskain, SUM(d.invd_jumlah) AS qty
       FROM tinv_hdr h
       INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
       INNER JOIN tbarangdc bd ON bd.brg_kode = d.invd_kode
       WHERE h.inv_sts_pro = 0
         AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)
         AND LEFT(h.inv_nomor, 3) = ?
       GROUP BY bd.brg_jeniskain
     ) sls ON sls.jeniskain = a.brg_jeniskain
     ORDER BY totalTerjual DESC, jenisKain ASC`,
    [user.cabang],
  );
  return rows.map((r) => r.jenisKain);
};

const generateNewSetorNumber = async (connection, cabang, tanggal) => {
  const date = new Date(tanggal);
  const prefix = `${cabang}.STR.${format(date, "yyMM")}.`;
  const query = `
    SELECT IFNULL(MAX(RIGHT(sh_nomor, 4)), 0) + 1 AS next_num
    FROM tsetor_hdr 
    WHERE sh_nomor LIKE ?;
  `;
  // Gunakan koneksi dari transaksi agar konsisten
  const [rows] = await connection.query(query, [`${prefix}%`]);
  const nextNumber = rows[0].next_num.toString().padStart(4, "0");
  return `${prefix}${nextNumber}`;
};

const getPrintDataKasir = async (nomor) => {
  const query = `
    SELECT 
        h.inv_nomor,
        h.inv_tanggal,
        h.inv_nomor_so,
        h.inv_top,
        h.inv_ket,
        h.inv_sc,
        h.inv_disc,
        h.inv_ppn,
        h.inv_bkrm,
        h.inv_dp,
        h.inv_bayar,
        h.inv_pundiamal,
        h.inv_rptunai,
        h.inv_rpcard,
        h.inv_rpvoucher,
        h.inv_kembali,

        DATE_ADD(h.inv_tanggal, INTERVAL h.inv_top DAY) AS tempo,

        c.cus_nama,
        c.cus_alamat,
        c.cus_kota,
        c.cus_telp,

        d.invd_kode,
        d.invd_ukuran,
        d.invd_jumlah,
        d.invd_harga,
        COALESCE(d.invd_diskon, 0) AS invd_diskon,

        d.invd_harga AS harga_asli,

        CASE
            WHEN (
              SELECT p.pro_lipat 
              FROM tpromo p 
              WHERE p.pro_nomor = h.inv_pro_nomor 
              LIMIT 1
            ) = 'N'
            AND (
              SELECT COUNT(*) 
              FROM tinv_dtl t2
              WHERE t2.invd_inv_nomor = h.inv_nomor
                AND t2.invd_diskon > 0
                AND t2.invd_nourut < d.invd_nourut
            ) > 0
            THEN d.invd_harga
            ELSE (d.invd_harga - d.invd_diskon)
        END AS harga_setelah_diskon,

                CASE
            WHEN (
              SELECT p.pro_lipat 
              FROM tpromo p 
              WHERE p.pro_nomor = h.inv_pro_nomor 
              LIMIT 1
            ) = 'N'
            AND (
              SELECT COUNT(*) 
              FROM tinv_dtl t2
              WHERE t2.invd_inv_nomor = h.inv_nomor
                AND t2.invd_diskon > 0
                AND t2.invd_nourut < d.invd_nourut
            ) > 0
            THEN 0
            ELSE (COALESCE(d.invd_diskon,0) * d.invd_jumlah)
        END AS total_diskon,

        CASE
            WHEN (
              SELECT p.pro_lipat 
              FROM tpromo p 
              WHERE p.pro_nomor = h.inv_pro_nomor 
              LIMIT 1
            ) = 'N'
            AND (
              SELECT COUNT(*) 
              FROM tinv_dtl t2
              WHERE t2.invd_inv_nomor = h.inv_nomor
                AND t2.invd_diskon > 0
                AND t2.invd_nourut < d.invd_nourut
            ) > 0
            THEN (d.invd_jumlah * d.invd_harga)
            ELSE (d.invd_jumlah * (d.invd_harga - d.invd_diskon))
        END AS total,

        COALESCE(
          NULLIF(TRIM(CONCAT(
            IFNULL(a.brg_jeniskaos,''), ' ',
            IFNULL(a.brg_tipe,''), ' ',
            IFNULL(a.brg_lengan,''), ' ',
            IFNULL(a.brg_jeniskain,''), ' ',
            IFNULL(a.brg_warna,'')
          )), ''),
          f.sd_nama,
          CASE 
            WHEN g.brg_jenis IN ('ACCESORIES','OBAT')
            THEN SUBSTRING_INDEX(g.brg_nama, ' ', 3)
            ELSE NULL
          END
        ) AS nama_barang,

        h.user_create,
        DATE_FORMAT(h.date_create, "%d-%m-%Y %T") AS created,
        src.gdg_inv_nama AS perush_nama,
        src.gdg_inv_alamat AS perush_alamat,
        src.gdg_inv_telp AS perush_telp,
        src.gdg_inv_instagram,
        src.gdg_inv_fb,
        src.gdg_akun,
        src.gdg_transferbank,
        src.gdg_inv_komplain

    FROM tinv_hdr h
    LEFT JOIN (
      SELECT
        invd_inv_nomor, invd_kode, invd_ukuran,
        SUM(invd_jumlah) AS invd_jumlah,
        MAX(invd_harga) AS invd_harga,
        MAX(invd_diskon) AS invd_diskon,
        MIN(invd_nourut) AS invd_nourut
      FROM tinv_dtl
      WHERE invd_inv_nomor = ?
      GROUP BY invd_kode, invd_ukuran, invd_harga, invd_diskon
    ) d ON d.invd_inv_nomor = h.inv_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
    LEFT JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.invd_kode
    LEFT JOIN kencanaprint.tgarmen_brg g ON g.brg_kode = d.invd_kode 
    LEFT JOIN tgudang src ON src.gdg_kode = h.inv_cab
    WHERE h.inv_nomor = ?
    ORDER BY d.invd_nourut;
  `;

  const [rows] = await pool.query(query, [nomor, nomor]);
  if (rows.length === 0) throw new Error("Data Invoice tidak ditemukan.");

  const header = { ...rows[0] };

  const details = rows.map((row) => ({
    invd_kode: row.invd_kode,
    nama_barang: row.nama_barang,
    invd_ukuran: row.invd_ukuran,
    invd_jumlah: row.invd_jumlah,
    harga_asli: row.harga_asli,
    harga_setelah_diskon: row.harga_setelah_diskon,
    invd_diskon: row.invd_diskon,
    total_diskon: row.total_diskon,
    total: row.total,
  }));

  // Hitung ulang summary untuk struk
  // Hitung berdasarkan total SETELAH diskon
  const subTotal = rows.reduce((sum, r) => {
    return sum + Number(r.harga_asli || 0) * Number(r.invd_jumlah || 0);
  }, 0);

  // Total diskon item
  const totalDiskonItem = applyRoundingPolicy(
    rows.reduce((sum, r) => sum + Number(r.total_diskon || 0), 0),
  );

  // Diskon faktur (kalau ada)
  const totalDiskonFaktur = Number(header.inv_disc) || 0;

  // Netto setelah diskon item + diskon faktur
  const netto = subTotal - totalDiskonItem - totalDiskonFaktur;

  // Biaya tambahan
  const biayaKirim = Number(header.inv_bkrm) || 0;
  const dp = Number(header.inv_dp) || 0;

  // Grand Total setelah diskon item + diskon faktur
  const grandTotal = applyRoundingPolicy(
    header.inv_rptunai + header.inv_rpcard + header.inv_rpvoucher,
  );

  // Bayar
  const bayar = applyRoundingPolicy(Number(header.inv_bayar || 0));

  // Pundi amal
  const pundiAmal = Number(header.inv_pundiamal) || 0;

  const kembali = applyRoundingPolicy(Number(header.inv_kembali || 0));

  const sisaBayar = grandTotal > bayar ? grandTotal - bayar : 0;

  header.summary = {
    subTotal,
    totalDiskonItem,
    diskonFaktur: totalDiskonFaktur,
    netto,
    biayaKirim,
    dp,
    grandTotal,
    bayar, // 🆕 total pembayaran customer
    pundiAmal,
    kembali, // final setelah donasi
    sisaBayar,
    inv_kembali: kembali,
  };

  header.summary.diskon = totalDiskonItem + totalDiskonFaktur;

  return { header, details };
};

const searchSoDtf = async (filters, user) => {
  const { term, customerKode } = filters;
  const searchTerm = `%${term || ""}%`;
  const userCabang = user.cabang;

  const CUTOFF_DATE = "2026-02-23";

  // Kita tidak lagi mem-filter (lock) data di WHERE.
  // Sebagai gantinya, kita pindahkan pengecekan LHK ke SELECT sebagai indikator 'isLhk'.
  let query = `
        SELECT 
            h.sd_nomor AS nomor, 
            h.sd_tanggal AS tanggal, 
            h.sd_nama AS namaDtf, 
            h.sd_ket AS keterangan,
            CASE 
                WHEN h.sd_cab = 'KPR' THEN 1
                WHEN h.sd_tanggal < '${CUTOFF_DATE}' THEN 1
                WHEN EXISTS (
                    SELECT 1 FROM tdtf WHERE sodtf = h.sd_nomor
                    UNION ALL
                    SELECT 1 FROM kencanaprint.tdtf WHERE spk_nomor = h.sd_nomor
                ) THEN 1
                WHEN h.sd_nomor IN (${LHK_BORDIR_SQL}) THEN 1
                ELSE 0 
            END AS isLhk
        FROM tsodtf_hdr h
        WHERE h.sd_stok = "" AND h.sd_alasan = "" 
          AND h.sd_cab = ?
          AND h.sd_cus_kode = ?
          -- Tambahkan pengecualian: KPR tidak dibatasi oleh status SO/INV
          AND (
              h.sd_cab = 'KPR' 
              OR h.sd_nomor NOT IN (
                  SELECT DISTINCT sod_sd_nomor FROM tso_dtl WHERE sod_sd_nomor <> ''
                  UNION ALL
                  SELECT DISTINCT invd_sd_nomor FROM tinv_dtl WHERE invd_sd_nomor <> ''
              )
          )
          AND (h.sd_nomor LIKE ? OR h.sd_nama LIKE ?)
        ORDER BY h.sd_nomor DESC;
    `;

  // Note: Variabel needsLhkFilter dihilangkan karena sekarang
  // semua cabang bisa melihat data baik yang sudah LHK maupun belum.

  const [rows] = await pool.query(query, [
    userCabang,
    customerKode,
    searchTerm,
    searchTerm,
  ]);
  return rows;
};

const getSoDtfDetails = async (nomor) => {
  // Query ini mengambil semua baris detail dari SO DTF terpilih
  const query = `
        SELECT 
            h.sd_nomor AS kode,
            h.sd_nama AS nama,
            d.sdd_ukuran AS ukuran,
            d.sdd_jumlah AS jumlah,
            d.sdd_harga AS harga
        FROM tsodtf_dtl d
        LEFT JOIN tsodtf_hdr h ON h.sd_nomor = d.sdd_nomor
        WHERE d.sdd_nomor = ?
        ORDER BY d.sdd_nourut;
    `;
  const [rows] = await pool.query(query, [nomor]);
  return rows;
};

const searchReturJual = async (filters, user) => {
  const { customerKode, invoiceNomor } = filters;

  // Query ini diadaptasi dari sqlbantuan di edtrjKeyDown Delphi
  const query = `
        SELECT x.Nomor, x.Tanggal, x.Nominal, (x.Nominal - x.Link) AS Sisa
        FROM (
            SELECT 
                h.rj_nomor AS Nomor,
                h.rj_tanggal AS Tanggal,
                h.rj_inv AS Invoice,
                (SELECT ROUND(SUM(d.rjd_jumlah*d.rjd_harga)-h.rj_disc+(h.rj_ppn/100*(SUM(d.rjd_jumlah*d.rjd_harga)-h.rj_disc))) FROM trj_dtl d WHERE d.rjd_nomor = h.rj_nomor) AS Nominal,
                IFNULL((SELECT SUM(p.pd_kredit) FROM tpiutang_dtl p WHERE p.pd_ket = h.rj_nomor AND p.pd_ph_nomor <> CONCAT(?,?)), 0) AS link
            FROM trj_hdr h
            WHERE h.rj_cab = ?
              AND h.rj_cus_kode = ?
              AND h.rj_inv <> ?
        ) x
        WHERE x.Link = 0 AND (x.Nominal - x.Link) > 0;
    `;
  const params = [
    customerKode,
    invoiceNomor,
    user.cabang,
    customerKode,
    invoiceNomor,
  ];
  const [rows] = await pool.query(query, params);
  return rows;
};

const saveSatisfaction = async ({ nomor, rating }) => {
  // Query untuk UPDATE tinv_hdr SET inv_puas = ? WHERE inv_nomor = ?
  await pool.query("UPDATE tinv_hdr SET inv_puas = ? WHERE inv_nomor = ?", [
    rating,
    nomor,
  ]);
  return { message: "Terima kasih atas masukan Anda." };
};

const getDiscountRule = async (customerKode) => {
  if (!customerKode) return null;

  // Ambil level terakhir yang aktif dari customer
  const query = `
        SELECT 
            h.clh_level AS level_kode,
            l.level_diskon AS diskon1,
            l.level_diskon2 AS diskon2,
            l.level_nominal AS nominal1,
            l.level_nominal2 AS nominal2
        FROM tcustomer_level_history h
        JOIN tcustomer_level l ON l.level_kode = h.clh_level
        WHERE h.clh_cus_kode = ?
        ORDER BY h.clh_tanggal DESC
        LIMIT 1;
    `;
  const [rows] = await pool.query(query, [customerKode]);
  return rows[0]; // Akan undefined jika tidak ada level
};

const getPromoBonusItems = async (promoNomor, user) => {
  // Query ini diadaptasi dari sqlbantuan di Tampilhadiah
  const query = `
        SELECT 
            p.bns_brg_kode AS kode,
            TRIM(CONCAT(a.brg_jeniskaos," ",a.brg_tipe," ",a.brg_lengan," ",a.brg_jeniskain," ",a.brg_warna)) AS nama,
            p.bns_brg_ukuran AS ukuran,
            IFNULL((
                SELECT SUM(m.mst_stok_in-m.mst_stok_out) FROM tmasterstok m
                WHERE m.mst_aktif="Y" AND m.mst_cab=? AND m.mst_brg_kode=p.bns_brg_kode AND m.mst_ukuran=p.bns_brg_ukuran
            ), 0) AS stok
        FROM tpromo_bonus p
        INNER JOIN tbarangdc a ON a.brg_kode = p.bns_brg_kode
        WHERE p.bns_nomor = ?;
    `;
  const [rows] = await pool.query(query, [user.cabang, promoNomor]);
  return rows;
};

const validateVoucher = async ({ voucherNo, invoiceNo }, user) => {
  // 1. Cek apakah voucher ada, aktif, dan milik cabang yang benar
  const voucherQuery = `
        SELECT invk_nominal FROM tinv_kupon 
        WHERE LEFT(invk_kupon, 1) = 'V' AND invk_aktif = 'Y' 
        AND invk_kupon = ? AND LEFT(invk_inv_nomor, 3) = ?;
    `;
  const [voucherRows] = await pool.query(voucherQuery, [
    voucherNo,
    user.cabang,
  ]);
  if (voucherRows.length === 0) {
    throw new Error("No. Voucher tidak ada atau tidak aktif.");
  }

  // 2. Cek apakah voucher sudah pernah dipakai di invoice lain
  const usageQuery = `
        SELECT inv_nomor FROM tinv_hdr 
        WHERE inv_novoucher = ? AND inv_nomor <> ? AND inv_cab = ?;
    `;
  const [usageRows] = await pool.query(usageQuery, [
    voucherNo,
    invoiceNo,
    user.cabang,
  ]);
  if (usageRows.length > 0) {
    throw new Error(
      `Voucher sudah dipakai di Invoice: ${usageRows[0].inv_nomor}`,
    );
  }

  return { nominal: voucherRows[0].invk_nominal };
};

const isEligibleByBasis = (r) => {
  const kat = String(r.kategori || "")
    .trim()
    .toUpperCase();
  const nama = String(r.nama || "").toUpperCase();

  // Basis KATEGORI = hanya barang REGULER (sama dengan label di master promo)
  if (r.pro_basis === "KATEGORI" && kat !== "REGULER") return false;

  const include = String(r.pro_include_kata || "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (include.length && !include.some((k) => nama.includes(k))) return false;

  const exclude = String(r.pro_exclude_kode || "")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (
    exclude.includes(
      String(r.kode || "")
        .trim()
        .toUpperCase(),
    )
  )
    return false;

  return true;
};

const getApplicableItemPromo = async ({ kode, ukuran, tanggal }, user) => {
  // Meniru logika "cek promo" di cljumlahPropertiesEditValueChanged
  const [rows] = await pool.query(
    `SELECT o.pb_brg_kode AS kode, o.pb_disc, o.pb_diskon,
            p.pro_nomor, p.pro_basis, p.pro_include_kata, p.pro_exclude_kode,
            a.brg_ktgp AS kategori,
            TRIM(CONCAT(a.brg_jeniskaos, ' ', a.brg_tipe, ' ', a.brg_lengan, ' ', a.brg_jeniskain, ' ', a.brg_warna)) AS nama
       FROM tpromo p
       INNER JOIN tpromo_cabang c ON c.pc_nomor = p.pro_nomor AND c.pc_cab = ?
       INNER JOIN tpromo_barang o ON o.pb_nomor = p.pro_nomor
       LEFT JOIN tbarangdc a ON a.brg_kode = o.pb_brg_kode
      WHERE ? BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
        AND p.pro_f1 = 'N'
        AND p.pro_jenis IN (3, 4) -- 'Lain-lain' (3) dan 'Diskon Item' (4)
        AND o.pb_brg_kode = ? AND o.pb_ukuran = ?
      ORDER BY (o.pb_diskon > 0) DESC, o.pb_disc DESC`,
    [user.cabang, tanggal, kode, ukuran],
  );
  const cocok = rows.find(isEligibleByBasis);
  return cocok
    ? { pb_disc: cocok.pb_disc, pb_diskon: cocok.pb_diskon }
    : undefined;
};

const checkPrintables = async (nomor) => {
  // Query ini menggabungkan logika cekkupon dan cekvoucher
  const query = `
        SELECT 
            (SELECT COUNT(*) FROM tinv_kupon WHERE invk_inv_nomor = ? AND LEFT(invk_kupon, 1) = 'K' AND invk_aktif = 'Y' AND invk_cetak = 'Y') > 0 AS needsPrintKupon,
            (SELECT COUNT(*) FROM tinv_kupon WHERE invk_inv_nomor = ? AND LEFT(invk_kupon, 1) = 'V' AND invk_aktif = 'Y' AND invk_cetak = 'Y') > 0 AS needsPrintVoucher;
    `;
  const [rows] = await pool.query(query, [nomor, nomor]);
  return rows[0];
};

const getKuponPrintData = async (nomorInvoice) => {
  // Query ini diadaptasi dari 'cetakkupon'
  const query = `
        SELECT 
            k.*, g.gdg_inv_nama,
            (SELECT h.inv_mem_hp FROM tinv_hdr h WHERE h.inv_nomor = k.invk_inv_nomor) AS hp,
            (SELECT h.inv_mem_nama FROM tinv_hdr h WHERE h.inv_nomor = k.invk_inv_nomor) AS namamember,
            DATE_FORMAT(p.pro_tanggal2, "%d-%m-%Y") AS berlaku
        FROM tinv_kupon k
        LEFT JOIN tpromo p ON p.pro_nomor = k.invk_promo
        LEFT JOIN tgudang g ON g.gdg_kode = LEFT(k.invk_inv_nomor, 3)
        WHERE k.invk_aktif = 'Y' AND LEFT(k.invk_kupon, 1) = 'K' AND k.invk_inv_nomor = ?;
    `;
  const [rows] = await pool.query(query, [nomorInvoice]);
  return rows; // Bisa ada lebih dari satu kupon per invoice
};

const getVoucherPrintData = async (nomorInvoice) => {
  // Query ini diadaptasi dari 'cetakvoucher'
  const query = `
        SELECT 
            k.*, p.*, g.gdg_inv_nama,
            (SELECT h.inv_mem_hp FROM tinv_hdr h WHERE h.inv_nomor = k.invk_inv_nomor) AS hp,
            (SELECT h.inv_mem_nama FROM tinv_hdr h WHERE h.inv_nomor = k.invk_inv_nomor) AS namamember,
            DATE_FORMAT(p.pro_tanggal2, "%d-%m-%Y") AS berlaku
        FROM tinv_kupon k
        LEFT JOIN tpromo p ON p.pro_nomor = k.invk_promo
        LEFT JOIN tgudang g ON g.gdg_kode = LEFT(k.invk_inv_nomor, 3)
        WHERE k.invk_aktif = 'Y' AND LEFT(k.invk_kupon, 1) = 'V' AND k.invk_inv_nomor = ?;
    `;
  const [rows] = await pool.query(query, [nomorInvoice]);
  return rows;
};

const getDataForSjPrint = async (nomorInvoice) => {
  const query = `
        SELECT 
            h.inv_nomor AS nomor_sj, 
            h.inv_tanggal AS tanggal,
            h.inv_ket AS keterangan,
            c.cus_nama AS customer_nama,
            c.cus_alamat AS customer_alamat,
            c.cus_telp AS customer_telp,
            d.invd_kode AS kode,
            d.invd_ukuran AS ukuran,
            d.invd_jumlah AS jumlah,
            COALESCE(
                TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)),
                f.sd_nama
            ) AS nama_barang,
            h.user_create,
            DATE_FORMAT(h.date_create, "%d-%m-%Y %H:%i:%s") AS created,
            src.gdg_inv_nama AS perush_nama,
            src.gdg_inv_alamat AS perush_alamat,
            src.gdg_inv_telp AS perush_telp
        FROM tinv_hdr h
        LEFT JOIN (
          SELECT
            invd_inv_nomor, invd_kode, invd_ukuran,
            SUM(invd_jumlah) AS invd_jumlah,
            MAX(invd_harga) AS invd_harga,
            MAX(invd_diskon) AS invd_diskon,
            MIN(invd_nourut) AS invd_nourut
          FROM tinv_dtl
          WHERE invd_inv_nomor = ?
          GROUP BY invd_kode, invd_ukuran, invd_harga, invd_diskon
        ) d ON d.invd_inv_nomor = h.inv_nomor
        LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
        LEFT JOIN tbarangdc a ON a.brg_kode = d.invd_kode
        LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.invd_kode
        LEFT JOIN tgudang src ON src.gdg_kode = h.inv_cab
        WHERE h.inv_nomor = ?
        ORDER BY d.invd_nourut;
    `;
  const [rows] = await pool.query(query, [nomorInvoice, nomorInvoice]);

  // Proses data menjadi format header dan details
  const header = { ...rows[0] };
  const details = rows.map((row) => ({
    kode: row.kode,
    nama_barang: row.nama_barang,
    ukuran: row.ukuran,
    jumlah: row.jumlah,
  }));

  return { header, details };
};

const getActivePromos = async (filters, user) => {
  const { tanggal, cabang } = filters;
  const [promos] = await pool.query(
    `
    SELECT 
      p.pro_nomor,
      p.pro_judul,
      p.pro_totalrp,
      p.pro_totalqty,
      p.pro_disrp,
      p.pro_dispersen,
      p.pro_lipat,
      p.pro_generate,
      p.pro_jenis,
      p.pro_f1,
      p.pro_tanggal1,
      p.pro_tanggal2,
      p.pro_basis,
      p.pro_exclude_kode,
      p.pro_include_kata,
      p.pro_mode_barang,
      p.pro_no_maps,
      p.pro_no_disc_member,
      p.pro_wajib_review,
      (
        SELECT JSON_ARRAYAGG(ple_level)
        FROM tpromo_level_exclude
        WHERE ple_nomor = p.pro_nomor
      ) AS level_exclude
    FROM tpromo p
    INNER JOIN tpromo_cabang c 
      ON c.pc_nomor = p.pro_nomor AND c.pc_cab = ?
    WHERE p.pro_f1 = "N"
      AND ? BETWEEN p.pro_tanggal1 AND p.pro_tanggal2
  `,
    [cabang, tanggal],
  );
  return promos.map((p) => ({
    ...p,
    level_exclude: p.level_exclude ? JSON.parse(p.level_exclude) : [],
    pro_no_maps: p.pro_no_maps === 1,
    pro_no_disc_member: p.pro_no_disc_member === 1,
    pro_wajib_review: p.pro_wajib_review === 1 ? "Y" : "N",
  }));
};

// Promo SL1 dinamis: daftar barang dihitung dari STOK SL1 yang masih berkode reguler.
// Golongan "REG" = 25% (PRO-2026-016), "KDC" = barang yang seluruh stok masuknya dari
// SJ KDC (PRO-2026-017, 10%). Persen diambil dari tpromo.pro_dispersen, bukan hardcode.
// Nomor promo HARUS sama dengan konstanta di backend mobile (packing_backend).
const PROMO_ASAL_SL1 = {
  "PRO-2026-016": "REG",
  "PRO-2026-017": "KDC",
};

// useAutoPromo (web) memanggil endpoint ini tiap item berubah, jadi hasilnya di-cache
const PROMO_SL1_CACHE_MS = 60 * 1000;
const promoSl1Cache = new Map(); // nomor promo -> { at, rows }
let sl1KlasifikasiCache = null; // { at, rows: [{ kode, ukuran, golongan }] }

// Klasifikasi stok SL1 per kode+ukuran. Hanya kode reguler (brg_kelompok kosong);
// barcode baru/grading (kelompok 'C') dan stiker ('S') tidak ikut dulu.
const getSl1Klasifikasi = async () => {
  if (
    sl1KlasifikasiCache &&
    Date.now() - sl1KlasifikasiCache.at < PROMO_SL1_CACHE_MS
  ) {
    return sl1KlasifikasiCache.rows;
  }

  const [rows] = await pool.query(
    `SELECT s.kode, s.ukuran,
            CASE
              WHEN EXISTS (
                     SELECT 1 FROM tmasterstok m2
                     WHERE m2.mst_cab = 'SL1' AND m2.mst_aktif = 'Y'
                       AND m2.mst_brg_kode = s.kode AND m2.mst_ukuran = s.ukuran
                       AND m2.mst_stok_in > 0 AND m2.mst_noreferensi LIKE '%.TJ.%'
                       AND EXISTS (SELECT 1 FROM tdc_sj_hdr sj2
                                    WHERE sj2.sj_noterima = m2.mst_noreferensi
                                      AND sj2.sj_cab = 'KDC')
                   )
               AND NOT EXISTS (
                     SELECT 1 FROM tmasterstok m3
                     WHERE m3.mst_cab = 'SL1' AND m3.mst_aktif = 'Y'
                       AND m3.mst_brg_kode = s.kode AND m3.mst_ukuran = s.ukuran
                       AND m3.mst_stok_in > 0
                       AND NOT (m3.mst_noreferensi LIKE '%.TJ.%'
                                AND EXISTS (SELECT 1 FROM tdc_sj_hdr sj3
                                             WHERE sj3.sj_noterima = m3.mst_noreferensi
                                               AND sj3.sj_cab = 'KDC'))
                   )
              THEN 'KDC'
              ELSE 'REG'
            END AS golongan
       FROM (
         SELECT m.mst_brg_kode AS kode, m.mst_ukuran AS ukuran
           FROM tmasterstok m
           JOIN tbarangdc a ON a.brg_kode = m.mst_brg_kode
          WHERE m.mst_cab = 'SL1' AND m.mst_aktif = 'Y'
            AND IFNULL(a.brg_kelompok, '') = ''
          GROUP BY m.mst_brg_kode, m.mst_ukuran
         HAVING SUM(m.mst_stok_in - m.mst_stok_out) > 0
       ) s`,
  );

  sl1KlasifikasiCache = { at: Date.now(), rows };
  return rows;
};

const getSl1DynamicPromoItems = async (nomorPromo, golongan) => {
  const cached = promoSl1Cache.get(nomorPromo);
  if (cached && Date.now() - cached.at < PROMO_SL1_CACHE_MS) {
    return cached.rows;
  }

  const [promoRows] = await pool.query(
    `SELECT pro_dispersen FROM tpromo WHERE pro_nomor = ?`,
    [nomorPromo],
  );
  // pro_dispersen dari DB berupa string "25.00"; useAutoPromo tidak mengonversinya
  const discPersen = Number(promoRows[0]?.pro_dispersen) || 0;

  const klasifikasi = await getSl1Klasifikasi();
  let rows = klasifikasi
    .filter((r) => r.golongan === golongan)
    .map((r) => ({
      kode: r.kode,
      ukuran: r.ukuran,
      discPersen,
      discRp: 0,
    }));

  // Daftar kosong dianggap "berlaku untuk semua barang" oleh useAutoPromo,
  // jadi kembalikan baris penanda supaya tidak bocor ke semua barang.
  if (rows.length === 0) {
    rows = [{ kode: "__NONE__", ukuran: "-", discPersen: 0, discRp: 0 }];
  }

  promoSl1Cache.set(nomorPromo, { at: Date.now(), rows });
  return rows;
};

const getPromoItems = async (nomorPromo) => {
  const asal = PROMO_ASAL_SL1[nomorPromo];
  if (asal) {
    return getSl1DynamicPromoItems(nomorPromo, asal);
  }

  const query = `
    SELECT 
      p.pb_brg_kode AS kode,
      p.pb_ukuran AS ukuran,
      p.pb_disc AS discPersen,
      p.pb_diskon AS discRp,
      TRIM(CONCAT(
        a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ",
        a.brg_jeniskain, " ", a.brg_warna
      )) AS nama
    FROM tpromo_barang p
    LEFT JOIN tbarangdc a ON p.pb_brg_kode = a.brg_kode
    WHERE p.pb_nomor = ?
  `;
  const [rows] = await pool.query(query, [nomorPromo]);
  return rows;
};

const getPromoHeader = async (nomorPromo) => {
  const q = `
    SELECT 
      pro_nomor,
      pro_judul,
      pro_tanggal1,
      pro_tanggal2,
      pro_jenis,
      pro_f1,
      pro_totalrp,
      pro_totalqty,
      pro_disrp,
      pro_dispersen AS pro_diskon,   -- <=== alias
      pro_rpvoucher,
      pro_lipat,
      pro_generate,
      pro_jenis_kupon,
      pro_cetak_kupon,
      pro_keterangan,
      pro_note
    FROM tpromo
    WHERE pro_nomor = ?
  `;
  const [rows] = await pool.query(q, [nomorPromo]);
  if (!rows[0]) return null;

  const r = rows[0];
  return {
    ...r,
    pro_totalrp: Number(r.pro_totalrp) || 0,
    pro_totalqty: Number(r.pro_totalqty) || 0,
    pro_disrp: Number(r.pro_disrp) || 0,
    pro_diskon: Number(r.pro_diskon ?? 0),
  };
};

const updateHeaderOnly = async (nomor, payload, user) => {
  const connection = await pool.getConnection();

  try {
    /* ===============================================
       CEK LOCK FSK — tidak boleh update jika sudah FSK
    ================================================ */
    const [lockRows] = await pool.query(
      `SELECT 1 FROM tform_setorkasir_dtl WHERE fskd_inv = ? LIMIT 1`,
      [nomor],
    );
    if (lockRows.length > 0) {
      throw new Error(
        `Invoice ${nomor} sudah masuk Form Setoran Kasir (FSK) — tidak bisa diubah.`,
      );
    }

    /* Lanjut proses normal */
    await connection.beginTransaction();

    const {
      customer,
      keterangan,
      salesCounter,
      top,
      tanggal,
      biayaKirim,
      diskonPersen1,
      diskonPersen2,
      diskonRp,
      ppnPersen,
      memberHp,
      memberNama,
      nomorPromo,
    } = payload;

    // Gabungkan promo ID untuk header only
    let finalPromoID = nomorPromo || "";
    if (diskonPersen2 === 5) {
      if (finalPromoID && finalPromoID !== "PRO-2026-003") {
        finalPromoID = `${finalPromoID},PRO-2026-003`;
      } else {
        finalPromoID = "PRO-2026-003";
      }
    }

    // Paksa inv_disc1 = 0 untuk customer tertentu
    const diskonPersen1ForHdr = isNoHeaderDiscountCustomer(customer)
      ? 0
      : diskonPersen1 || 0;

    const [dariSo] = await connection.query(
      `SELECT 1 FROM tinv_hdr
        WHERE inv_nomor = ? AND IFNULL(inv_nomor_so, '') <> '' LIMIT 1`,
      [nomor],
    );
    if (dariSo.length > 0) {
      throw new Error(
        `Invoice ${nomor} berasal dari SO dan tidak bisa diubah headernya.`,
      );
    }

    const sql = `
      UPDATE tinv_hdr SET 
        inv_cus_kode = ?,
        inv_ket = ?,
        inv_sc = ?,
        inv_top = ?,
        inv_tanggal = ?,
        inv_bkrm = ?,
        inv_disc1 = ?,
        inv_disc2 = ?, 
        inv_disc = ?,
        inv_pro_nomor = ?,
        inv_ppn = ?,
        inv_mem_hp = ?,
        inv_mem_nama = ?,
        user_modified = ?,
        date_modified = NOW()
      WHERE inv_nomor = ?
    `;

    await connection.query(sql, [
      customer,
      keterangan || "",
      salesCounter || "",
      top || 0,
      toSqlDate(tanggal),
      biayaKirim || 0,
      diskonPersen1ForHdr,
      diskonPersen2 || 0,
      diskonRp || 0,
      finalPromoID,
      ppnPersen || 0,
      memberHp || "",
      memberNama || "",
      user?.kode || "system",
      nomor,
    ]);

    await connection.commit();

    return {
      message: `Header invoice ${nomor} berhasil diperbarui.`,
      nomor,
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

/**
 * Mencari daftar SJ yang ditujukan ke cabang user (KPR)
 * dengan dukungan Pagination dan Pencarian
 */
const searchSj = async (filters, user) => {
  const { term, page = 1, itemsPerPage = 15 } = filters;
  const searchTerm = `%${term || ""}%`;

  const limit = parseInt(itemsPerPage);
  const offset = (parseInt(page) - 1) * limit;
  const paginationSql = limit === -1 ? "" : `LIMIT ${limit} OFFSET ${offset}`;

  // KPR: SJ dari SO bertanggal >= KPR_SO_MULAI_BERLAKU hanya penerimaan barang,
  // penagihannya lewat SO. Yang muncul hanya SJ lama (SO sebelum tanggal itu / tanpa SO).
  const syaratSoLama =
    user.cabang === "KPR"
      ? `AND (sx.so_nomor IS NULL OR sx.so_tanggal < ${pool.escape(KPR_SO_MULAI_BERLAKU)})`
      : "";

  const dataQuery = `
    SELECT 
      h.sj_nomor AS NoSJ, 
      h.sj_tanggal AS TglSJ, 
      h.sj_mt_nomor AS NoPermintaan, 
      h.sj_noterima AS NoTerimaSJ, 
      m.mt_so AS NoSO, 
      m.mt_cus AS KdCus, 
      c.cus_nama AS Customer, 
      c.cus_kota AS Kota
    FROM tdc_sj_hdr h
    LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = m.mt_cus
    LEFT JOIN tso_hdr sx ON sx.so_nomor = m.mt_so
    WHERE h.sj_kecab = ? 
      AND h.sj_nomor_inv = '' 
      ${syaratSoLama}
      AND (h.sj_nomor LIKE ? OR c.cus_nama LIKE ?)
    ORDER BY h.sj_tanggal DESC
    ${paginationSql} 
  `;

  const countQuery = `
    SELECT COUNT(*) as total
    FROM tdc_sj_hdr h
    LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
    LEFT JOIN tcustomer c ON c.cus_kode = m.mt_cus
    LEFT JOIN tso_hdr sx ON sx.so_nomor = m.mt_so
    WHERE h.sj_kecab = ? 
      AND h.sj_nomor_inv = ''
      ${syaratSoLama}
      AND (h.sj_nomor LIKE ? OR c.cus_nama LIKE ?)
  `;

  const params = [user.cabang, searchTerm, searchTerm];
  const [rows] = await pool.query(dataQuery, params);
  const [totalRows] = await pool.query(countQuery, params);

  return { items: rows, total: totalRows[0].total };
};

/**
 * Mengambil detail lengkap SJ untuk dimasukkan ke Grid Invoice
 */
/**
 * Mengambil detail lengkap SJ untuk dimasukkan ke Grid Invoice
 */
const getSjDetails = async (nomor, user, currentInvNomor = "") => {
  const connection = await pool.getConnection();
  try {
    // 1. Ambil Header SJ
    const headerQuery = `
      SELECT h.sj_nomor, h.sj_tanggal, h.sj_noterima, ifnull(m.mt_so,"") as noso, m.mt_cus,
        IFNULL(c.cus_nama,"") as customer, IFNULL(c.cus_alamat,"") as alamat, 
        IFNULL(c.cus_kota,"") as kota, IFNULL(c.cus_telp,"") as telp,
        ifnull(j.so_sc,"") as sc, ifnull(j.so_nodp,0) as nodp, ifnull(j.so_dp,0) as rpdp, 
        ifnull(j.so_top,0) as top, ifnull(j.so_disc,0) as so_disc, ifnull(j.so_disc1,0) as so_disc1, 
        ifnull(j.so_ppn,0) as ppn,
        c.cus_franchise, -- [BARU] buat referensi/audit, bukan filter wajib
        (SELECT clh_level FROM tcustomer_level_history WHERE clh_cus_kode=c.cus_kode ORDER BY clh_tanggal DESC LIMIT 1) as nlevel,
        (SELECT level_nama FROM tcustomer_level_history INNER JOIN tcustomer_level ON level_kode=clh_level 
         WHERE clh_cus_kode=c.cus_kode ORDER BY clh_tanggal DESC LIMIT 1) as clevel
      FROM tdc_sj_hdr h
      LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
      LEFT JOIN tcustomer c ON c.cus_kode = m.mt_cus
      LEFT JOIN tso_hdr j ON j.so_nomor = m.mt_so
      WHERE h.sj_nomor = ? AND h.sj_kecab = ?
    `;
    const [headerRows] = await connection.query(headerQuery, [
      nomor,
      user.cabang,
    ]);

    if (headerRows.length === 0)
      throw new Error("SJ tidak ditemukan atau bukan milik cabang Anda.");

    const header = headerRows[0];

    if (!header.sj_noterima || header.sj_noterima === "") {
      throw new Error(
        "SJ tersebut belum diterima. Silakan proses penerimaan SJ terlebih dahulu.",
      );
    }

    // 2. Ambil Items & Stok — [FIX] JOIN harga khusus customer (franchise)
    const itemsQuery = `
      SELECT d.sjd_kode as kode, d.sjd_ukuran as ukuran, d.sjd_jumlah,
        ifnull(trim(concat(a.brg_jeniskaos," ",a.brg_tipe," ",a.brg_lengan," ",a.brg_jeniskain," ",a.brg_warna)), f.sd_nama) as nama_barang,
        b.brgd_barcode as barcode, 
        -- [BARU] Kalau ada harga khusus utk customer ini, itu yang menang — final, sudah net
        COALESCE(
          chk.chk_harga,
          (SELECT hc.hc_harga FROM tbarangdc_harga_cabang hc
            WHERE hc.hc_cab = ${pool.escape(user.cabang)} AND hc.hc_brg_kode = d.sjd_kode
              AND hc.hc_ukuran = d.sjd_ukuran AND hc.hc_aktif = 1 LIMIT 1),
          b.brgd_harga
        ) AS harga,
        (chk.chk_harga IS NOT NULL) AS isHargaKhusus, -- [BARU]
        b.brgd_hpp AS hpp,     
        a.brg_ktgp as kategori,
        IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
                FROM tmasterstok m 
                WHERE m.mst_aktif="Y" 
                  AND m.mst_cab = ? 
                  AND m.mst_brg_kode = d.sjd_kode 
                  AND m.mst_ukuran = d.sjd_ukuran
                  AND m.mst_noreferensi <> ?), 0) as stok
      FROM tdc_sj_dtl d
      LEFT JOIN tbarangdc a ON a.brg_kode = d.sjd_kode
      LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.sjd_kode
      LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.sjd_kode AND b.brgd_ukuran = d.sjd_ukuran
      -- [BARU] Match harga khusus berdasar customer SJ ini + kode barang + ukuran
      LEFT JOIN tcustomer_harga_khusus chk 
        ON chk.chk_cus_kode = ? 
        AND chk.chk_brg_kode = d.sjd_kode 
        AND chk.chk_ukuran = d.sjd_ukuran 
        AND chk.chk_aktif = 1
      WHERE d.sjd_nomor = ?
    `;
    const [itemRows] = await connection.query(itemsQuery, [
      user.cabang,
      currentInvNomor,
      header.mt_cus, // [BARU] dipakai buat JOIN harga khusus
      nomor,
    ]);

    // 3. PROSES INJEKSI DISKON PER ITEM
    const processedItems = itemRows.map((item) => {
      item.disc = 0;
      item.diskon = 0;

      if (item.isHargaKhusus) {
        return item;
      }

      const { disc, diskon } = computeItemDiscount(
        header.mt_cus,
        item.nama_barang,
        item.kategori,
        item.harga,
        user.cabang,
      );
      item.disc = disc;
      item.diskon = diskon;

      return item;
    });

    return { header: headerRows[0], items: processedItems };
  } finally {
    connection.release();
  }
};
const OVERDUE_LOCK_DAYS = 90;
const OVERDUE_LOCK_CABANG = "KPR";

const getOverdueInvoices = async (
  customerKode,
  excludeNomor = "",
  executor = pool,
) => {
  if (!customerKode) return [];
  const [rows] = await executor.query(
    `SELECT h.ph_nomor AS nomor,
            h.ph_tanggal AS tanggal,
            DATEDIFF(CURDATE(), h.ph_tanggal) AS umur,
            h.ph_nominal AS nominal,
            h.ph_nominal - IFNULL(d.total_bayar, 0) AS sisa
     FROM tpiutang_hdr h
     LEFT JOIN (
       SELECT pd_ph_nomor, SUM(pd_kredit) AS total_bayar
       FROM tpiutang_dtl
       GROUP BY pd_ph_nomor
     ) d ON d.pd_ph_nomor = h.ph_nomor
     WHERE h.ph_cus_kode = ?
       AND h.ph_nomor <> ?
       AND h.ph_tanggal < DATE_SUB(CURDATE(), INTERVAL ? DAY)
       AND h.ph_nominal - IFNULL(d.total_bayar, 0) > 0
     ORDER BY h.ph_tanggal ASC, h.ph_nomor ASC`,
    [customerKode, excludeNomor || "", OVERDUE_LOCK_DAYS],
  );
  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    umur: Number(r.umur),
    nominal: Number(r.nominal),
    sisa: Number(r.sisa),
  }));
};

const OVERDUE_AUTH_JENIS = "OVERDUE_90";
const overdueTransaksi = (customerKode) => `OVERDUE ${customerKode}`;

const verifyOverdueAuth = async (
  authNomor,
  customerKode,
  user,
  executor = pool,
) => {
  if (!authNomor || !customerKode) return null;
  const [rows] = await executor.query(
    `SELECT o_approver
     FROM totorisasi
     WHERE o_nomor = ?
       AND o_jenis = ?
       AND o_status = 'Y'
       AND o_cab = ?
       AND o_requester = ?
       AND o_transaksi = ?
       AND DATE(o_approved_at) = CURDATE()`,
    [
      String(authNomor),
      OVERDUE_AUTH_JENIS,
      user.cabang,
      user.kode,
      overdueTransaksi(customerKode),
    ],
  );
  return rows.length > 0 ? rows[0].o_approver : null;
};

// =========================================================================
// KPR: invoice berbasis SO + ACC piutang latar belakang
// =========================================================================
// Harus sama dengan KPR_SO_MULAI_BERLAKU di soFormService.js
const KPR_SO_MULAI_BERLAKU = "2026-12-10";

const ymd = (v) =>
  v instanceof Date ? format(v, "yyyy-MM-dd") : String(v).slice(0, 10);

// Nomor referensi invoice KPR bisa nomor SO atau nomor SJ (tabel berbeda).
const getReferensiKpr = async (db, nomor) => {
  const [soRows] = await db.query(
    `SELECT so_tanggal FROM tso_hdr WHERE so_nomor = ? LIMIT 1`,
    [nomor],
  );
  if (soRows.length > 0) {
    return { jenis: "SO", soTanggal: ymd(soRows[0].so_tanggal) };
  }
  const [sjRows] = await db.query(
    `SELECT x.so_tanggal
       FROM tdc_sj_hdr h
       LEFT JOIN tmintabarang_hdr m ON m.mt_nomor = h.sj_mt_nomor
       LEFT JOIN tso_hdr x ON x.so_nomor = m.mt_so
      WHERE h.sj_nomor = ? LIMIT 1`,
    [nomor],
  );
  if (sjRows.length > 0) {
    return {
      jenis: "SJ",
      soTanggal: sjRows[0].so_tanggal ? ymd(sjRows[0].so_tanggal) : null,
    };
  }
  return null;
};

const piutangTransaksi = (customerKode, nomorRef) =>
  `PIUTANG ${customerKode} ${nomorRef || "-"}`;

// ACC piutang KPR: harus disetujui hari ini, oleh requester yang sama, untuk
// customer + referensi yang sama, dan belum terpakai invoice lain.
const verifyPiutangAuth = async (
  authNomor,
  customerKode,
  nomorRef,
  kurangBayar,
  user,
  executor = pool,
) => {
  if (!authNomor || !customerKode) return null;
  const [rows] = await executor.query(
    `SELECT o_approver, o_nominal
       FROM totorisasi
      WHERE o_nomor = ?
        AND o_jenis IN ('PIUTANG', 'LIMIT_PIUTANG')
        AND o_status = 'Y'
        AND o_cab = ?
        AND o_requester = ?
        AND o_transaksi = ?
        AND DATE(o_approved_at) = CURDATE()
      FOR UPDATE`,
    [
      String(authNomor),
      user.cabang,
      user.kode,
      piutangTransaksi(customerKode, nomorRef),
    ],
  );
  if (rows.length === 0) return null;
  // ACC hanya berlaku sampai nominal yang diajukan
  if (Number(rows[0].o_nominal || 0) + TOLERANSI_TOTAL_RP < kurangBayar) {
    return null;
  }
  return rows[0].o_approver;
};

/**
 * Menghitung total sisa piutang berjalan milik customer
 */
const getCustomerDebt = async (customerKode) => {
  const query = `
    SELECT IFNULL(SUM(h.ph_nominal - IFNULL(d.total_bayar, 0)), 0) as totalDebt
    FROM tpiutang_hdr h
    LEFT JOIN (
      SELECT pd_ph_nomor, SUM(pd_kredit) as total_bayar
      FROM tpiutang_dtl
      GROUP BY pd_ph_nomor
    ) d ON d.pd_ph_nomor = h.ph_nomor
    WHERE h.ph_cus_kode = ?
  `;

  const [rows] = await pool.query(query, [customerKode]);
  return rows[0].totalDebt;
};

const getPackagingOptions = async (cabang) => {
  const query = `
    SELECT 
      b.brg_kode    AS kode,
      b.brg_nama    AS nama,
      b.brg_jenis   AS jenis,
      b.brg_harga   AS harga,
      IFNULL((
        SELECT SUM(m.mst_stok_in - m.mst_stok_out)
        FROM retail.tmasterstok_bahan m
        WHERE m.mst_aktif = 'Y'
          AND m.mst_cab = ?
          AND m.mst_brg_kode = b.brg_kode
      ), 0) AS stok
    FROM kencanaprint.tgarmen_brg b
    WHERE b.brg_aktif = 'Y'
      AND b.brg_jenis = 'ACCESORIES'
      AND (
        b.brg_nama LIKE 'PLASTIK%'
        OR b.brg_nama LIKE 'GOODIE%'
        OR b.brg_nama LIKE 'KARDUS%'
      )
    ORDER BY b.brg_nama
  `;
  const [rows] = await pool.query(query, [cabang]);
  return rows;
};

/**
 * Rename file bukti ulasan Google Maps (promo wajib review) dari lokasi
 * temp multer ke folder permanen, dinamai sesuai nomor Invoice — pola sama
 * dengan renameProposalImage di priceProposalFormService / offerFormService.
 */
const renameReviewProofImage = async (tempFilePath, nomor) => {
  return new Promise((resolve, reject) => {
    const fs = require("fs");
    const path = require("path");
    if (!fs.existsSync(tempFilePath)) {
      console.error("Source file does not exist:", tempFilePath);
      return reject(new Error("File sumber tidak ditemukan."));
    }
    const finalFileName = `${nomor}${path.extname(tempFilePath)}`;
    const folderPath = path.join(
      process.cwd(),
      "public",
      "images",
      "review-proof",
    );
    try {
      fs.mkdirSync(folderPath, { recursive: true });
    } catch (mkdirError) {
      console.error("Error creating directory:", mkdirError);
      return reject(new Error("Gagal membuat direktori bukti ulasan."));
    }
    const finalPath = path.join(folderPath, finalFileName);
    fs.rename(tempFilePath, finalPath, (err) => {
      if (err) {
        fs.copyFile(tempFilePath, finalPath, (copyErr) => {
          if (copyErr) {
            console.error("Gagal copy file:", copyErr);
            return reject(
              new Error("Gagal memproses file bukti: " + copyErr.message),
            );
          }
          fs.unlink(tempFilePath, () => {});
          resolve(finalPath);
        });
      } else {
        resolve(finalPath);
      }
    });
  });
};

const getHargaKhususList = async (cusKode) => {
  const [rows] = await pool.query(
    `SELECT chk_brg_kode AS kode, chk_ukuran AS ukuran, chk_harga AS harga 
     FROM tcustomer_harga_khusus 
     WHERE chk_cus_kode = ? AND chk_aktif = 1`,
    [cusKode],
  );
  return rows;
};

module.exports = {
  searchSo,
  getSoDetailsForGrid,
  searchUnpaidDp,
  loadForEdit,
  saveData,
  getSalesCounters,
  searchPromo,
  getMemberByHp,
  saveMember,
  getDefaultCustomer,
  getPrintData,
  findByBarcode,
  searchProducts,
  getProductPanelList,
  getJenisKainOptions,
  getPrintDataKasir,
  searchSoDtf,
  getSoDtfDetails,
  searchReturJual,
  saveSatisfaction,
  getDiscountRule,
  getPromoBonusItems,
  validateVoucher,
  getApplicableItemPromo,
  checkPrintables,
  getKuponPrintData,
  getVoucherPrintData,
  getDataForSjPrint,
  getActivePromos,
  getPromoItems,
  getPromoHeader,
  updateHeaderOnly,
  searchSj,
  getSjDetails,
  getOverdueInvoices,
  OVERDUE_LOCK_CABANG,
  OVERDUE_LOCK_DAYS,
  getCustomerDebt,
  getPackagingOptions,
  checkFreeItemQuota,
  getTierDiskonByPromo,
  renameReviewProofImage,
  getHargaKhususList,
  recalcKprDiscountForItems,
  findUnitForSale,
  LHK_BORDIR_SQL,
  validateKf1FreeGift,
  PROMO_KF1,
};
