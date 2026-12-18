const pool = require("../config/database");

// ── Tabel buffer per size ────────────────────────────────
const BUFFER_TABLE = {
  S: { small: 10, medium: 15, large: 20, xlarge: 30 },
  M: { small: 10, medium: 15, large: 20, xlarge: 30 },
  L: { small: 20, medium: 30, large: 40, xlarge: 60 },
  XL: { small: 20, medium: 30, large: 40, xlarge: 60 },
  "2XL": { small: 5, medium: 10, large: 15, xlarge: 20 },
  "3XL": { small: 5, medium: 10, large: 15, xlarge: 20 },
};

const VIRTUAL_NEW_STORE_KODE = "TOKO_BARU";
const EXCLUDED_BUFFER_CABANG = ["KF1", "SL1"];

const REGULER_ZERO_ON_NOSTOK_NAMA = [
  "EMBLEM BORDIR",
  "DTF METERAN",
  "STICKER DTF PREMIUM",
  "STICKER DTF",
];

const REGULER_STORE_LIST = [
  "K01",
  "K02",
  "K03",
  "K05",
  "K06",
  "K07",
  "K08",
  "K09",
  "K10",
  "K11",
  "K12",
];

const EXCLUDED_KODES_VIRTUAL_CABANG = ["2600050", "2600019"];

// Item buffer 1 bulan penuh (selain ini tetap * 0.5 sesuai aturan lama)
const FULL_MONTH_KAOS_WARNA = [
  "HITAM",
  "PUTIH",
  "NAVY",
  "DONGKER",
  "NAVY/DONGKER",
  "MARUN",
  "MAROON",
  "MERAH CABE",
];
const FULL_MONTH_POLO_WARNA = ["HITAM", "PUTIH"];

const normalisasiSpasi = (s) =>
  String(s || "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();

const isFullMonthBufferItem = (row) => {
  const jeniskaos = normalisasiSpasi(row.jeniskaos);
  const tipe = normalisasiSpasi(row.tipe);
  const lengan = normalisasiSpasi(row.lengan);
  const jeniskain = normalisasiSpasi(row.jeniskain);
  const warna = normalisasiSpasi(row.warna).replace(/\s*\/\s*/g, "/");

  // 1) 5 warna pareto Combed 24s (panjang & pendek, dewasa & anak)
  const isCombed24s = jeniskain.includes("COMBED 24S");
  const isPendekAtauPanjang =
    lengan.includes("PENDEK") || lengan.includes("PANJANG");
  if (
    isCombed24s &&
    isPendekAtauPanjang &&
    FULL_MONTH_KAOS_WARNA.includes(warna)
  ) {
    return true;
  }

  // 2) Polo Lacos CVC warna Hitam & Putih
  const isPoloLacosCvc =
    jeniskain.includes("CVC") &&
    (jeniskaos.includes("POLO") ||
      tipe.includes("POLO") ||
      jeniskain.includes("LACOS"));
  return isPoloLacosCvc && FULL_MONTH_POLO_WARNA.includes(warna);
};

const isReszoKode = (kode) => /^\d+$/.test(kode);

const getBufferValue = (ukuran, kategoriSales) => {
  const row = BUFFER_TABLE[ukuran] ?? {
    small: 5,
    medium: 10,
    large: 15,
    xlarge: 20,
  };
  return row[kategoriSales] ?? row.small;
};

const getSalesCategory = (avgPerBulan) => {
  if (avgPerBulan <= 0) return "small";
  if (avgPerBulan < 10) return "small";
  if (avgPerBulan < 15) return "medium";
  if (avgPerBulan < 20) return "large";
  return "xlarge";
};

// ── Helper Bulk Update KDC (menggantikan N+1 query UPDATE) ──
const bulkUpdateBufferKdc = async (connection, itemsArray, batchSize = 500) => {
  for (let i = 0; i < itemsArray.length; i += batchSize) {
    const batch = itemsArray.slice(i, i + batchSize);
    const minCases = [];
    const maxCases = [];
    const wherePairs = [];
    const params = [];

    for (const item of batch) {
      minCases.push("WHEN brgd_kode = ? AND brgd_ukuran = ? THEN ?");
      params.push(item.kode, item.ukuran, item.min);
    }
    for (const item of batch) {
      maxCases.push("WHEN brgd_kode = ? AND brgd_ukuran = ? THEN ?");
      params.push(item.kode, item.ukuran, item.max);
    }
    for (const item of batch) {
      wherePairs.push("(?, ?)");
      params.push(item.kode, item.ukuran);
    }

    const sql = `
      UPDATE tbarangdc_dtl
      SET
        brgd_mindc = CASE ${minCases.join(" ")} ELSE brgd_mindc END,
        brgd_maxdc = CASE ${maxCases.join(" ")} ELSE brgd_maxdc END
      WHERE (brgd_kode, brgd_ukuran) IN (${wherePairs.join(", ")})
    `;
    await connection.query(sql, params);
  }
};

// ── Ambil Daftar Cabang untuk Buffer Panel ────────────────
const getCabangList = async () => {
  const placeholders = EXCLUDED_BUFFER_CABANG.map(() => "?").join(",");
  const [rows] = await pool.query(
    `SELECT gdg_kode AS kode, gdg_nama AS nama 
     FROM tgudang 
     WHERE (gdg_dc = 0 OR gdg_kode IN ('KPR', 'KDC')) 
       AND gdg_kode NOT IN (${placeholders})
     ORDER BY gdg_kode`,
    EXCLUDED_BUFFER_CABANG,
  );

  rows.push({
    kode: VIRTUAL_NEW_STORE_KODE,
    nama: "Simulasi Toko Baru",
  });

  return rows;
};

// ── Ambil pareto per jenis (Paralel dengan Promise.all) ───
const getParetoKodes = async (cabang) => {
  const now = new Date();
  const startRef = new Date(now.getFullYear() - 1, now.getMonth(), 1);
  const endRef = new Date(now.getFullYear() - 1, now.getMonth() + 5, 0);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const startStr = fmt(startRef);
  const endStr = fmt(endRef);

  const [[pendek], [panjang], [polo]] = await Promise.all([
    pool.query(
      `
      SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS total
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      JOIN tbarangdc a ON a.brg_kode = d.invd_kode
      WHERE h.inv_tanggal BETWEEN ? AND ?
        AND h.inv_cab = ?
        AND UPPER(a.brg_lengan) LIKE '%PENDEK%'
        AND UPPER(a.brg_jeniskain) LIKE '%COMBED 24S%'
      GROUP BY d.invd_kode
      ORDER BY total DESC
      LIMIT 10
      `,
      [startStr, endStr, cabang],
    ),
    pool.query(
      `
      SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS total
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      JOIN tbarangdc a ON a.brg_kode = d.invd_kode
      WHERE h.inv_tanggal BETWEEN ? AND ?
        AND h.inv_cab = ?
        AND UPPER(a.brg_lengan) LIKE '%PANJANG%'
        AND UPPER(a.brg_jeniskain) LIKE '%COMBED 24S%'
      GROUP BY d.invd_kode
      ORDER BY total DESC
      LIMIT 10
      `,
      [startStr, endStr, cabang],
    ),
    pool.query(
      `
      SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS total
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      JOIN tbarangdc a ON a.brg_kode = d.invd_kode
      WHERE h.inv_tanggal BETWEEN ? AND ?
        AND h.inv_cab = ?
        AND (
          UPPER(a.brg_jeniskain) LIKE '%CVC%'
          AND (
            UPPER(a.brg_jeniskaos) LIKE '%POLO%'
            OR UPPER(a.brg_jeniskain) LIKE '%LACOS%'
          )
        )
      GROUP BY d.invd_kode
      ORDER BY total DESC
      LIMIT 5
      `,
      [startStr, endStr, cabang],
    ),
  ]);

  const pendekSet = new Set(pendek.map((r) => r.kode));
  const panjangSet = new Set(panjang.map((r) => r.kode));
  const poloSet = new Set(polo.map((r) => r.kode));

  return {
    paretoSet: new Set([...pendekSet, ...panjangSet, ...poloSet]),
    pendekSet,
    panjangSet,
    poloSet,
  };
};

// ── Top 10 barang terlaris GLOBAL ─────────────────────────
const getTop10GlobalPareto = async () => {
  const now = new Date();
  const startRef = new Date(now.getFullYear() - 1, now.getMonth(), 1);
  const endRef = new Date(now.getFullYear() - 1, now.getMonth() + 5, 0);
  const fmt = (d) => d.toISOString().slice(0, 10);

  const [rows] = await pool.query(
    `
    SELECT d.invd_kode AS kode, SUM(d.invd_jumlah) AS total
    FROM tinv_dtl d
    JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
    JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    WHERE h.inv_tanggal BETWEEN ? AND ?
      AND a.brg_ktgp = 'REGULER'
    GROUP BY d.invd_kode
    ORDER BY total DESC
    LIMIT 10
    `,
    [fmt(startRef), fmt(endRef)],
  );
  return new Set(rows.map((r) => r.kode));
};

// ── Helper: hitung avg/bulan penjualan per kode+ukuran ──
const getAvgSales = async (
  cabang,
  kodeList,
  startDate,
  endDate,
  jumlahBulan,
) => {
  if (!kodeList.length) return {};

  const placeholders = kodeList.map(() => "?").join(",");
  const [rows] = await pool.query(
    `
    SELECT d.invd_kode AS kode, d.invd_ukuran AS ukuran,
           SUM(d.invd_jumlah) AS total_terjual
    FROM tinv_dtl d
    JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
    WHERE h.inv_tanggal BETWEEN ? AND ?
      AND h.inv_cab = ?
      AND d.invd_kode IN (${placeholders})
    GROUP BY d.invd_kode, d.invd_ukuran
    `,
    [startDate, endDate, cabang, ...kodeList],
  );

  const result = {};
  for (const r of rows) {
    result[`${r.kode}||${r.ukuran}`] = Number(r.total_terjual) / jumlahBulan;
  }
  return result;
};

// ── Helper: skip JOIN tmasterstok jika requireStock === false (KPR & TOKO_BARU) ──
const getEligibleSkus = async (cabang, requireStock, excludeKodes = []) => {
  let excludeFilter = "";
  const params = [];

  if (requireStock) {
    params.push(cabang);
  }
  if (excludeKodes.length > 0) {
    excludeFilter = `AND b.brgd_kode NOT IN (${excludeKodes.map(() => "?").join(",")})`;
    params.push(...excludeKodes);
  }

  const stockJoin = requireStock
    ? `LEFT JOIN (
        SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS real_stok
        FROM tmasterstok
        WHERE mst_cab = ? AND mst_aktif = 'Y'
        GROUP BY mst_brg_kode, mst_ukuran
      ) st ON st.mst_brg_kode = b.brgd_kode AND st.mst_ukuran = b.brgd_ukuran`
    : "";

  const [skuRows] = await pool.query(
    `
    SELECT 
      b.brgd_kode AS kode,
      a.brg_jeniskaos AS jeniskaos,
      a.brg_tipe AS tipe,
      a.brg_lengan AS lengan,
      a.brg_jeniskain AS jeniskain,
      a.brg_warna AS warna,
      TRIM(REGEXP_REPLACE(
        CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna),
        '\\\\s+', ' '
      )) AS nama,
      b.brgd_ukuran AS ukuran,
      CASE 
        WHEN a.brg_ktgp = 'REGULER' THEN 'reg'
        WHEN a.brg_ktgp = 'SESIONAL' THEN 'sea'
        WHEN a.brg_ktgp = 'PESANAN' THEN 'ord'
        ELSE 'lainnya'
      END AS kategori_produk,
      ${requireStock ? "IFNULL(st.real_stok, 0)" : "0"} AS real_stok
    FROM tbarangdc a
    JOIN tbarangdc_dtl b ON a.brg_kode = b.brgd_kode
    ${stockJoin}
    WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y'
      AND a.brg_ktgp = 'REGULER' 
      AND b.brgd_ukuran NOT IN ('ALLSIZE', 'XS', '4XL', '5XL', '6XL', '7XL', '8XL', '9XL', '10XL', 'OVERSIZE', 'JUMBO') 
      ${excludeFilter}
    GROUP BY b.brgd_kode, b.brgd_ukuran
    ORDER BY nama, b.brgd_ukuran
    `,
    params,
  );
  return skuRows;
};

// ── Main: getPreviewData ─────────────────────────────────
const getPreviewData = async (cabang, options = {}) => {
  const { requireStock = true, excludeKodes = [] } = options;
  const now = new Date();

  const curYear = now.getFullYear();
  const curMonth = now.getMonth();

  const normalStart = new Date(curYear - 1, curMonth, 1);
  const normalEnd = new Date(curYear - 1, curMonth + 5, 0);

  const fallbackEnd = new Date(curYear, curMonth, 0);
  const fallbackStart = new Date(curYear, curMonth - 5, 1);

  const fmt = (d) => d.toISOString().slice(0, 10);
  const normalStartStr = fmt(normalStart);
  const normalEndStr = fmt(normalEnd);

  // Gabungkan histCheck + newStoreCheck dalam 1 query, dan jalankan paralel
  // dengan getEligibleSkus & getParetoKodes
  const [[[historyStats]], skuRowsRaw, paretoData] = await Promise.all([
    pool.query(
      `
      SELECT 
        COUNT(*) AS total_cnt,
        SUM(CASE WHEN inv_tanggal BETWEEN ? AND ? THEN 1 ELSE 0 END) AS last_year_cnt
      FROM tinv_hdr
      WHERE inv_cab = ?
      `,
      [normalStartStr, normalEndStr, cabang],
    ),
    getEligibleSkus(cabang, requireStock, excludeKodes),
    getParetoKodes(cabang),
  ]);

  const isNewStore = Number(historyStats.total_cnt || 0) === 0;
  const hasLastYearHistory = Number(historyStats.last_year_cnt || 0) > 0;
  const { paretoSet, pendekSet, panjangSet, poloSet } = paretoData;

  const isReszoExcludedCabang =
    cabang === "KPR" || cabang === VIRTUAL_NEW_STORE_KODE;
  const skuRows = isReszoExcludedCabang
    ? skuRowsRaw.filter((r) => !isReszoKode(r.kode))
    : skuRowsRaw;

  const allKodes = [...new Set(skuRows.map((r) => r.kode))];

  // Ambil avg penjualan 1 kali saja (paretoStart === normalStart sehingga
  // tidak perlu query ulang untuk paretoAvgMap, cukup * 1.2 dari avgMap)
  let avgMap = {};
  if (!isNewStore) {
    const startDate = hasLastYearHistory ? normalStartStr : fmt(fallbackStart);
    const endDate = hasLastYearHistory ? normalEndStr : fmt(fallbackEnd);
    avgMap = await getAvgSales(cabang, allKodes, startDate, endDate, 5);
  }

  const isRegulerStore = REGULER_STORE_LIST.includes(cabang);

  const result = skuRows.map((row) => {
    const key = `${row.kode}||${row.ukuran}`;
    const isPareto = paretoSet.has(row.kode);
    const rawAvg = avgMap[key];

    let avgPerBulan = 0;
    let dataSource = "normal";

    if (isNewStore) {
      avgPerBulan = 0;
      dataSource = "toko_baru";
    } else if (isPareto && hasLastYearHistory && rawAvg !== undefined) {
      avgPerBulan = rawAvg * 1.2;
      dataSource = avgPerBulan >= 10 ? "pareto" : "pareto_small";
    } else {
      avgPerBulan = rawAvg ?? 0;
      dataSource = hasLastYearHistory ? "tahun_lalu" : "fallback_5bln";
    }

    let salesKategori = null;
    let bufferValue = 0;

    if (isPareto) {
      if (avgPerBulan >= 10) {
        bufferValue = Math.ceil(avgPerBulan);
        salesKategori = null;
      } else {
        salesKategori = "small";
        bufferValue = getBufferValue(row.ukuran, "small");
      }
    } else {
      salesKategori = getSalesCategory(avgPerBulan);
      bufferValue = getBufferValue(row.ukuran, salesKategori);
    }

    const isFullMonth = isFullMonthBufferItem(row);
    if (!isFullMonth && bufferValue !== 5) {
      bufferValue = Math.round(bufferValue * 0.5);
    }

    const isStockZeroExemptItem = REGULER_ZERO_ON_NOSTOK_NAMA.some((n) =>
      (row.nama || "").toUpperCase().includes(n),
    );

    if (requireStock && isStockZeroExemptItem && Number(row.real_stok) === 0) {
      bufferValue = 0;
    }

    if (isRegulerStore && isReszoKode(row.kode)) {
      bufferValue = 0;
    }

    return {
      kode: row.kode,
      nama: row.nama,
      ukuran: row.ukuran,
      kategori: row.kategori_produk,
      avg_per_bulan: Math.round(avgPerBulan * 10) / 10,
      sales_kategori: salesKategori,
      is_pareto: isPareto,
      pareto_group: pendekSet.has(row.kode)
        ? "pendek"
        : panjangSet.has(row.kode)
          ? "panjang"
          : poloSet.has(row.kode)
            ? "polo"
            : null,
      data_source: dataSource,
      buffer: bufferValue,
      min: bufferValue,
      max: bufferValue * 2,
      rop: Math.round(bufferValue * 0.7),
      real_stok: row.real_stok,
      is_full_month: isFullMonth,
    };
  });

  return result;
};

// ── KDC version dengan pre-aggregated STBJ & timing log ──
const getPreviewDataKDC = async (
  kprDataOverride = null,
  newStoreDataOverride = null,
) => {
  const fetchKpr = async () => {
    if (kprDataOverride !== null) return kprDataOverride;
    const t0 = Date.now();
    try {
      const res = await getPreviewData("KPR", {
        requireStock: false,
        excludeKodes: EXCLUDED_KODES_VIRTUAL_CABANG,
      });
      console.log(
        `[BUFFER KDC] KPR selesai: ${Date.now() - t0}ms (${res.length} item)`,
      );
      return res;
    } catch (error) {
      console.error("[BUFFER KDC] Gagal ambil data KPR:", error.message);
      return [];
    }
  };

  const fetchNewStore = async () => {
    if (newStoreDataOverride !== null) return newStoreDataOverride;
    const t0 = Date.now();
    try {
      const res = await getPreviewDataNewStore();
      console.log(
        `[BUFFER KDC] TOKO_BARU selesai: ${Date.now() - t0}ms (${res.length} item)`,
      );
      return res;
    } catch (error) {
      console.error(
        "[BUFFER KDC] Gagal ambil data Simulasi Toko Baru:",
        error.message,
      );
      return [];
    }
  };

  const fetchKdcMain = async () => {
    const t0 = Date.now();

    // 1. Jalankan query master barang, total buffer toko, stok KDC, PL open, dan daftar SPK aktif secara paralel
    const [[baseRows], [d2Rows], [stokRows], [plRows], [openSpks]] =
      await Promise.all([
        pool.query(`
          SELECT 
            b.brgd_kode AS kode,
            b.brgd_ukuran AS ukuran,
            TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
            CASE 
              WHEN a.brg_ktgp = 'REGULER' THEN 'reg'
              WHEN a.brg_ktgp = 'SESIONAL' THEN 'sea'
              WHEN a.brg_ktgp = 'PESANAN' THEN 'ord'
              ELSE 'lainnya'
            END AS kategori
          FROM tbarangdc a
          JOIN tbarangdc_dtl b ON a.brg_kode = b.brgd_kode
          WHERE a.brg_aktif = 0 
            AND a.brg_logstok = 'Y'
            AND a.brg_ktgp = 'REGULER'
            AND UPPER(a.brg_warna) NOT LIKE '%STICKER%'
            AND UPPER(a.brg_warna) NOT LIKE '%EMBLEM%'
            AND b.brgd_ukuran NOT IN ('ALLSIZE', 'XS', '4XL', '5XL', '6XL', '7XL', '8XL', '9XL', '10XL', 'OVERSIZE', 'JUMBO') 
          GROUP BY b.brgd_kode, b.brgd_ukuran
          ORDER BY nama, b.brgd_ukuran
        `),
        pool.query(`
          SELECT brgd_kode AS kode, brgd_ukuran AS ukuran,
                 SUM(brgd_min) AS total_min, SUM(brgd_max) AS total_max
          FROM tbarangdc_dtl2
          GROUP BY brgd_kode, brgd_ukuran
        `),
        pool.query(`
          SELECT mst_brg_kode AS kode, mst_ukuran AS ukuran,
                 SUM(mst_stok_in - mst_stok_out) AS stok_kdc
          FROM tmasterstok
          WHERE mst_cab = 'KDC' AND mst_aktif = 'Y'
          GROUP BY mst_brg_kode, mst_ukuran
        `),
        pool.query(`
          SELECT pld.pld_kode AS kode, pld.pld_ukuran AS ukuran,
                 SUM(pld.pld_jumlah) AS stok_pl_open
          FROM tpacking_list_dtl pld
          JOIN tpacking_list_hdr plh ON pld.pld_nomor = plh.pl_nomor
          WHERE plh.pl_status = 'O'
          GROUP BY pld.pld_kode, pld.pld_ukuran
        `),
        pool.query(`
          SELECT spk_nomor
          FROM kencanaprint.tspk
          WHERE spk_aktif = 'Y'
            AND spk_close = 0
            AND spk_tanggal >= '2026-01-01'
            AND user_create IN ('ADIN', 'LUTFI')
        `),
      ]);

    // 2. Hitung SPK beredar HANYA untuk nomor SPK yang masih aktif (menghindari full scan tstbj_dtl)
    const spkMap = new Map();
    if (openSpks.length > 0) {
      const spkNomors = openSpks.map((s) => s.spk_nomor);
      const spkPlaceholders = spkNomors.map(() => "?").join(",");

      const [[spkdRows], [stbjRows]] = await Promise.all([
        pool.query(
          `
          SELECT spkd_nomor, spkd_kode, spkd_ukuran, SUM(spkd_qtyorder) AS qty_order
          FROM kencanaprint.tspk_dc
          WHERE spkd_nomor IN (${spkPlaceholders})
          GROUP BY spkd_nomor, spkd_kode, spkd_ukuran
          `,
          spkNomors,
        ),
        pool.query(
          `
          SELECT stbjd_spk_nomor, stbjd_size, SUM(stbjd_jumlah) AS total_stbj
          FROM kencanaprint.tstbj_dtl
          WHERE stbjd_spk_nomor IN (${spkPlaceholders})
          GROUP BY stbjd_spk_nomor, stbjd_size
          `,
          spkNomors,
        ),
      ]);

      const stbjMap = new Map();
      for (const s of stbjRows) {
        stbjMap.set(
          `${s.stbjd_spk_nomor}||${s.stbjd_size}`,
          Number(s.total_stbj || 0),
        );
      }

      for (const d of spkdRows) {
        const sudahStbj = stbjMap.get(`${d.spkd_nomor}||${d.spkd_ukuran}`) || 0;
        const sisa = Math.max(Number(d.qty_order || 0) - sudahStbj, 0);
        if (sisa > 0) {
          const itemKey = `${d.spkd_kode}||${d.spkd_ukuran}`;
          spkMap.set(itemKey, (spkMap.get(itemKey) || 0) + sisa);
        }
      }
    }

    // 3. Gabungkan di memori
    const d2Map = new Map(d2Rows.map((r) => [`${r.kode}||${r.ukuran}`, r]));
    const stokMap = new Map(
      stokRows.map((r) => [`${r.kode}||${r.ukuran}`, Number(r.stok_kdc || 0)]),
    );
    const plMap = new Map(
      plRows.map((r) => [
        `${r.kode}||${r.ukuran}`,
        Number(r.stok_pl_open || 0),
      ]),
    );

    const merged = baseRows.map((r) => {
      const key = `${r.kode}||${r.ukuran}`;
      const d2 = d2Map.get(key);
      return {
        kode: r.kode,
        ukuran: r.ukuran,
        nama: r.nama,
        kategori: r.kategori,
        total_min_toko: d2 ? Number(d2.total_min || 0) : 0,
        total_max_toko: d2 ? Number(d2.total_max || 0) : 0,
        real_stok: (stokMap.get(key) || 0) - (plMap.get(key) || 0),
        spk_beredar: spkMap.get(key) || 0,
      };
    });

    console.log(
      `[BUFFER KDC] Query Utama KDC selesai: ${Date.now() - t0}ms (${merged.length} item)`,
    );
    return merged;
  };

  const [kprData, newStoreData, rows] = await Promise.all([
    fetchKpr(),
    fetchNewStore(),
    fetchKdcMain(),
  ]);

  const kprMap = new Map();
  kprData.forEach((item) => kprMap.set(`${item.kode}||${item.ukuran}`, item));

  const newStoreMap = new Map();
  newStoreData.forEach((item) =>
    newStoreMap.set(`${item.kode}||${item.ukuran}`, item),
  );

  return rows.map((row) => {
    const key = `${row.kode}||${row.ukuran}`;
    const kpr = kprMap.get(key);
    const newStore = newStoreMap.get(key);

    const totalMinToko =
      Number(row.total_min_toko) +
      (kpr ? kpr.min : 0) +
      (newStore ? newStore.min : 0);
    const totalMaxToko =
      Number(row.total_max_toko) +
      (kpr ? kpr.max : 0) +
      (newStore ? newStore.max : 0);

    const mindc = Math.ceil(totalMinToko * 1);
    const maxdc = Math.ceil(totalMaxToko * 1);

    return {
      kode: row.kode,
      nama: row.nama,
      ukuran: row.ukuran,
      kategori: row.kategori,
      buffer: mindc,
      min: mindc,
      max: maxdc,
      real_stok: row.real_stok,
      spk_beredar: row.spk_beredar,
    };
  });
};

// ── Ambil daftar periode (bulan) yang punya histori log buffer ──
const getPeriodeOptions = async () => {
  const [rows] = await pool.query(`
    SELECT log_periode AS periode FROM tbuffer_log_toko
    UNION
    SELECT log_periode AS periode FROM tbuffer_log_kdc
    ORDER BY periode DESC
  `);
  return rows.map((r) => r.periode);
};

// ── Histori buffer TOKO untuk periode tertentu ─────────────
const getHistoricalBufferToko = async (cabang, periode) => {
  const [rows] = await pool.query(
    `
    SELECT 
      l.log_kode AS kode,
      l.log_ukuran AS ukuran,
      TRIM(CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna)) AS nama,
      l.log_min AS min,
      l.log_max AS max
    FROM tbuffer_log_toko l
    LEFT JOIN tbarangdc a ON a.brg_kode = l.log_kode
    WHERE l.log_cabang = ? AND l.log_periode = ?
    ORDER BY nama, l.log_ukuran
    `,
    [cabang, periode],
  );
  return rows.map((r) => ({
    kode: r.kode,
    nama: r.nama || r.kode,
    ukuran: r.ukuran,
    kategori: "reg",
    avg_per_bulan: null,
    sales_kategori: null,
    is_pareto: false,
    pareto_group: null,
    data_source: "histori",
    buffer: r.min,
    min: r.min,
    max: r.max,
    rop: Math.round(r.min * 0.7),
    real_stok: null,
  }));
};

// ── Histori buffer KDC untuk periode tertentu ──────────────
const getHistoricalBufferKdc = async (periode) => {
  const [rows] = await pool.query(
    `
    SELECT 
      l.log_kode AS kode,
      l.log_ukuran AS ukuran,
      TRIM(CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna)) AS nama,
      l.log_mindc AS min,
      l.log_maxdc AS max
    FROM tbuffer_log_kdc l
    LEFT JOIN tbarangdc a ON a.brg_kode = l.log_kode
    WHERE l.log_periode = ?
    ORDER BY nama, l.log_ukuran
    `,
    [periode],
  );
  return rows.map((r) => ({
    kode: r.kode,
    nama: r.nama || r.kode,
    ukuran: r.ukuran,
    kategori: "reg",
    buffer: r.min,
    min: r.min,
    max: r.max,
    real_stok: null,
    spk_beredar: null,
  }));
};

// ── Dispatcher tunggal ─────────────────────────────────────
const getPreviewForCabang = async (cabang, periode = null) => {
  if (periode) {
    if (cabang === "KPR" || cabang === VIRTUAL_NEW_STORE_KODE) {
      return [];
    }
    if (cabang === "KDC") {
      return await getHistoricalBufferKdc(periode);
    }
    return await getHistoricalBufferToko(cabang, periode);
  }

  if (cabang === "KDC") {
    return await getPreviewDataKDC();
  }
  if (cabang === "KPR") {
    return await getPreviewData(cabang, {
      requireStock: false,
      excludeKodes: EXCLUDED_KODES_VIRTUAL_CABANG,
    });
  }
  if (cabang === VIRTUAL_NEW_STORE_KODE) {
    return await getPreviewDataNewStore();
  }
  return await getPreviewData(cabang);
};

// ── Export All Store (Paralel & tanpa hitung ulang KPR/TOKO_BARU untuk KDC) ──
const getAllCabangPreviewData = async (periode = null) => {
  const cabangList = await getCabangList();

  // Jika mode histori, jalankan semua cabang secara paralel
  if (periode) {
    return Promise.all(
      cabangList.map(async (cab) => {
        try {
          const items = await getPreviewForCabang(cab.kode, periode);
          return { kode_cabang: cab.kode, nama_cabang: cab.nama, items };
        } catch (error) {
          console.error(
            `[EXPORT ALL] Gagal ambil data cabang ${cab.kode}:`,
            error.message,
          );
          return {
            kode_cabang: cab.kode,
            nama_cabang: cab.nama,
            items: [],
            error: error.message,
          };
        }
      }),
    );
  }

  // Mode live: hitung non-KDC secara paralel terlebih dahulu, lalu reuse KPR & TOKO_BARU untuk KDC
  const nonKdcCabangs = cabangList.filter((c) => c.kode !== "KDC");
  const nonKdcResults = await Promise.all(
    nonKdcCabangs.map(async (cab) => {
      try {
        const items = await getPreviewForCabang(cab.kode, null);
        return { kode_cabang: cab.kode, nama_cabang: cab.nama, items };
      } catch (error) {
        console.error(
          `[EXPORT ALL] Gagal ambil data cabang ${cab.kode}:`,
          error.message,
        );
        return {
          kode_cabang: cab.kode,
          nama_cabang: cab.nama,
          items: [],
          error: error.message,
        };
      }
    }),
  );

  const resultMap = new Map(nonKdcResults.map((r) => [r.kode_cabang, r]));
  const kprItems = resultMap.get("KPR")?.items ?? [];
  const newStoreItems = resultMap.get(VIRTUAL_NEW_STORE_KODE)?.items ?? [];

  const kdcCabang = cabangList.find((c) => c.kode === "KDC");
  if (kdcCabang) {
    try {
      const kdcItems = await getPreviewDataKDC(kprItems, newStoreItems);
      resultMap.set("KDC", {
        kode_cabang: kdcCabang.kode,
        nama_cabang: kdcCabang.nama,
        items: kdcItems,
      });
    } catch (error) {
      console.error(`[EXPORT ALL] Gagal ambil data cabang KDC:`, error.message);
      resultMap.set("KDC", {
        kode_cabang: kdcCabang.kode,
        nama_cabang: kdcCabang.nama,
        items: [],
        error: error.message,
      });
    }
  }

  // Kembalikan sesuai urutan cabangList asli
  return cabangList.map((cab) => resultMap.get(cab.kode));
};

// ── Preview buffer untuk Simulasi Toko Baru (Paralel) ─────
const getPreviewDataNewStore = async () => {
  const [skuRowsRaw, top10GlobalSet] = await Promise.all([
    getEligibleSkus(
      VIRTUAL_NEW_STORE_KODE,
      false,
      EXCLUDED_KODES_VIRTUAL_CABANG,
    ),
    getTop10GlobalPareto(),
  ]);

  const skuRows = skuRowsRaw.filter((r) => !isReszoKode(r.kode));

  return skuRows.map((row) => {
    const isTopPareto = top10GlobalSet.has(row.kode);
    const salesKategori = isTopPareto ? "large" : "small";

    const isFullMonth = isFullMonthBufferItem(row);
    let bufferValue = getBufferValue(row.ukuran, salesKategori);
    if (!isFullMonth && bufferValue !== 5) {
      bufferValue = Math.round(bufferValue * 0.5);
    }

    return {
      kode: row.kode,
      nama: row.nama,
      ukuran: row.ukuran,
      kategori: row.kategori_produk,
      avg_per_bulan: 0,
      sales_kategori: salesKategori,
      is_pareto: isTopPareto,
      pareto_group: isTopPareto ? "top10_global" : null,
      data_source: "toko_baru",
      buffer: bufferValue,
      min: bufferValue,
      max: bufferValue * 2,
      rop: Math.round(bufferValue * 0.7),
      real_stok: 0,
    };
  });
};

const getDetailSpkByItem = async (kode, ukuran) => {
  const [rows] = await pool.query(
    `
    SELECT spk_nomor, spk_nama, spk_tanggal, spk_dateline, qty_sisa AS spkd_qtyorder
    FROM (
      SELECT 
        spk.spk_nomor, 
        spk.spk_nama, 
        spk.spk_tanggal,
        spk.spk_dateline,
        (spkd.spkd_qtyorder - IFNULL(SUM(stb.stbjd_jumlah), 0)) AS qty_sisa
      FROM kencanaprint.tspk_dc spkd
      JOIN kencanaprint.tspk spk ON spk.spk_nomor = spkd.spkd_nomor
      JOIN tbarangdc a ON a.brg_kode = spkd.spkd_kode
      LEFT JOIN kencanaprint.tstbj_dtl stb ON stb.stbjd_spk_nomor = spkd.spkd_nomor 
            AND stb.stbjd_size = spkd.spkd_ukuran
      WHERE spkd.spkd_kode = ? 
        AND spkd.spkd_ukuran = ?
        AND spk.spk_aktif = 'Y'
        AND spk.spk_close = 0
        AND spk.spk_tanggal >= '2026-01-01'
        AND spk.user_create IN ('ADIN', 'LUTFI')
      GROUP BY spkd.spkd_nomor, spkd.spkd_ukuran
      HAVING qty_sisa > 0
    ) AS detail_spk
    ORDER BY spk_tanggal DESC
    `,
    [kode, ukuran],
  );
  return rows;
};

const getConfig = async (cabang) => {
  const [rows] = await pool.query(
    "SELECT * FROM tbuffer_config WHERE bfc_cab = ?",
    [cabang],
  );
  return rows[0] || null;
};

const saveConfig = async (cabang, cfg, user) => {
  const query = `
    INSERT INTO tbuffer_config (
      bfc_cab, bfc_lead_time, bfc_threshold, bfc_weight_terkini,
      bfc_sf_reg, bfc_al_reg, bfc_sf_sea, bfc_al_sea, bfc_sf_ord, bfc_al_ord,
      user_update, date_update
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
    ON DUPLICATE KEY UPDATE
      bfc_lead_time=VALUES(bfc_lead_time), bfc_threshold=VALUES(bfc_threshold),
      bfc_weight_terkini=VALUES(bfc_weight_terkini), bfc_sf_reg=VALUES(bfc_sf_reg),
      bfc_al_reg=VALUES(bfc_al_reg), bfc_sf_sea=VALUES(bfc_sf_sea),
      bfc_al_sea=VALUES(bfc_al_sea), bfc_sf_ord=VALUES(bfc_sf_ord),
      bfc_al_ord=VALUES(bfc_al_ord), user_update=VALUES(user_update), date_update=NOW()
  `;
  await pool.query(query, [
    cabang,
    cfg.leadTime,
    cfg.threshold,
    cfg.weightTerkini,
    cfg.sfReg,
    cfg.alReg,
    cfg.sfSea,
    cfg.alSea,
    cfg.sfOrd,
    cfg.alOrd,
    user,
  ]);
  return { message: "Parameter cabang berhasil disimpan." };
};

const saveCalculatedBuffer = async (cabang, itemsArray, userKode) => {
  if (cabang === "KPR" || cabang === VIRTUAL_NEW_STORE_KODE) {
    throw new Error(
      cabang === "KPR"
        ? "Cabang KPR tidak dapat dipasangi buffer stok sendiri. Penjualan KPR sudah otomatis diperhitungkan sebagai demand tambahan di buffer KDC."
        : "Simulasi Toko Baru hanya untuk preview — belum ada cabang fisiknya untuk dipasangi buffer.",
    );
  }

  if (EXCLUDED_BUFFER_CABANG.includes(cabang)) {
    throw new Error(
      `Cabang ${cabang} dikecualikan dari panel buffer karena mix barangnya berbeda dari toko reguler.`,
    );
  }

  if (!itemsArray || itemsArray.length === 0)
    return { message: "Tidak ada data untuk disimpan." };

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const batchSize = 1000;
    for (let i = 0; i < itemsArray.length; i += batchSize) {
      const batch = itemsArray.slice(i, i + batchSize);
      const values = batch.map((item) => [
        cabang,
        item.kode,
        item.ukuran,
        item.min,
        item.max,
        userKode || "SYS",
        new Date(),
      ]);

      const query = `
        INSERT INTO tbarangdc_dtl2 
          (brgd_cab, brgd_kode, brgd_ukuran, brgd_min, brgd_max, user_update, date_update) 
        VALUES ?
        ON DUPLICATE KEY UPDATE 
          brgd_min = VALUES(brgd_min),
          brgd_max = VALUES(brgd_max),
          user_update = VALUES(user_update),
          date_update = VALUES(date_update)
      `;

      await connection.query(query, [values]);
    }

    await connection.commit();
    return { message: "Buffer Stok per cabang berhasil diperbarui!" };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const saveCalculatedBufferKDC = async (itemsArray) => {
  if (!itemsArray || itemsArray.length === 0)
    return { message: "Tidak ada data KDC untuk disimpan." };

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    await connection.query(`
      UPDATE tbarangdc_dtl b
      JOIN tbarangdc a ON a.brg_kode = b.brgd_kode
      SET b.brgd_mindc = 0, b.brgd_maxdc = 0
      WHERE IFNULL(a.brg_ktgp, '') != 'REGULER'
    `);

    // Bulk update per 500 baris (menggantikan loop N+1 query)
    await bulkUpdateBufferKdc(connection, itemsArray, 500);

    await connection.commit();
    return {
      message:
        "Buffer Stok KDC Pusat berhasil diperbarui & data non-reguler dibersihkan!",
    };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const getStokPerCabang = async (kode, ukuran) => {
  const [rows] = await pool.query(
    `
    SELECT g.gdg_nama AS nama_cabang, g.gdg_kode AS kode_cabang,
           IFNULL(SUM(m.mst_stok_in - m.mst_stok_out), 0) AS stok
    FROM tgudang g
    LEFT JOIN tmasterstok m
      ON m.mst_brg_kode = ? AND m.mst_ukuran = ?
      AND m.mst_cab = g.gdg_kode AND m.mst_aktif = 'Y'
    GROUP BY g.gdg_kode, g.gdg_nama
    ORDER BY stok DESC
    `,
    [kode, ukuran],
  );
  return rows;
};

const getSesionalItems = async (cabang) => {
  const [rows] = await pool.query(
    `
    SELECT 
      a.brg_kode AS kode,
      TRIM(REGEXP_REPLACE(
        CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna),
        '\\\\s+', ' '
      )) AS nama,
      s.bsc_kategori AS sales_kategori
    FROM tbarangdc a
    LEFT JOIN tbuffer_sesional_config s
      ON s.bsc_kode = a.brg_kode
      AND s.bsc_cab = ?
    WHERE a.brg_aktif = 0
      AND a.brg_logstok = 'Y'
      AND a.brg_ktgp = 'SESIONAL'
    GROUP BY a.brg_kode, a.brg_jeniskaos, a.brg_tipe,
             a.brg_lengan, a.brg_jeniskain, a.brg_warna
    ORDER BY nama
    `,
    [cabang],
  );
  return rows;
};

const saveSesionalItems = async (cabang, items) => {
  const toSave = items.filter((i) => i.sales_kategori !== null);

  if (toSave.length === 0) {
    return { message: "Tidak ada perubahan yang disimpan." };
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const values = toSave.map((item) => [
      cabang,
      item.kode,
      "*",
      item.sales_kategori,
    ]);

    await connection.query(
      `
      INSERT INTO tbuffer_sesional_config (bsc_cab, bsc_kode, bsc_ukuran, bsc_kategori)
      VALUES ?
      ON DUPLICATE KEY UPDATE bsc_kategori = VALUES(bsc_kategori)
      `,
      [values],
    );

    await connection.commit();
    return { message: `${toSave.length} barang sesional berhasil disimpan.` };
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

const generateMonthlyLog = async () => {
  const now = new Date();
  const periode = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

  const excludePlaceholders = EXCLUDED_BUFFER_CABANG.map(() => "?").join(",");
  const [cabangRows] = await pool.query(
    `SELECT gdg_kode FROM tgudang 
     WHERE gdg_dc = 0 AND gdg_kode NOT IN ('KDC', 'KPR', ${excludePlaceholders})`,
    EXCLUDED_BUFFER_CABANG,
  );

  const results = { success: [], failed: [] };

  for (const cab of cabangRows) {
    const cabang = cab.gdg_kode;
    const startTime = Date.now();
    try {
      console.log(`[BUFFER CRON] Mulai proses cabang ${cabang}...`);
      const dataToko = await getPreviewData(cabang);

      if (dataToko && dataToko.length > 0) {
        const connection = await pool.getConnection();
        try {
          await connection.beginTransaction();

          const updateTokoValues = dataToko.map((item) => [
            cabang,
            item.kode,
            item.ukuran,
            item.min,
            item.max,
            "SYS-CRON",
            now,
          ]);
          await connection.query(
            `INSERT INTO tbarangdc_dtl2 (brgd_cab, brgd_kode, brgd_ukuran, brgd_min, brgd_max, user_update, date_update)
             VALUES ? 
             ON DUPLICATE KEY UPDATE 
               brgd_min=VALUES(brgd_min), brgd_max=VALUES(brgd_max), 
               user_update=VALUES(user_update), date_update=VALUES(date_update)`,
            [updateTokoValues],
          );

          const logTokoValues = dataToko.map((item) => [
            periode,
            cabang,
            item.kode,
            item.ukuran,
            item.min,
            item.max,
            now,
          ]);

          await connection.query(
            `DELETE FROM tbuffer_log_toko WHERE log_periode = ? AND log_cabang = ?`,
            [periode, cabang],
          );

          await connection.query(
            `INSERT INTO tbuffer_log_toko (log_periode, log_cabang, log_kode, log_ukuran, log_min, log_max, created_at)
             VALUES ?`,
            [logTokoValues],
          );

          await connection.commit();
          const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
          console.log(
            `[BUFFER CRON] ✅ Cabang ${cabang} selesai (${elapsed}s, ${dataToko.length} item).`,
          );
          results.success.push(cabang);
        } catch (err) {
          await connection.rollback();
          throw err;
        } finally {
          connection.release();
        }
      } else {
        console.log(`[BUFFER CRON] Cabang ${cabang} tidak ada data (skip).`);
      }
    } catch (error) {
      console.error(
        `[BUFFER CRON] ❌ Gagal proses cabang ${cabang}:`,
        error.message,
      );
      results.failed.push({ cabang, error: error.message });
    }
  }

  // Hitung demand KPR & Simulasi Toko Baru secara paralel
  const [kprData, newStoreData] = await Promise.all([
    (async () => {
      try {
        console.log(`[BUFFER CRON] Mulai hitung demand KPR (untuk KDC)...`);
        const res = await getPreviewData("KPR", {
          requireStock: false,
          excludeKodes: EXCLUDED_KODES_VIRTUAL_CABANG,
        });
        console.log(`[BUFFER CRON] Demand KPR: ${res.length} item.`);
        return res;
      } catch (error) {
        console.error(`[BUFFER CRON] Gagal hitung demand KPR:`, error.message);
        results.failed.push({
          cabang: "KPR (demand only)",
          error: error.message,
        });
        return [];
      }
    })(),
    (async () => {
      try {
        console.log(
          `[BUFFER CRON] Mulai hitung demand Simulasi Toko Baru (untuk KDC)...`,
        );
        const res = await getPreviewDataNewStore();
        console.log(
          `[BUFFER CRON] Demand Simulasi Toko Baru: ${res.length} item.`,
        );
        return res;
      } catch (error) {
        console.error(
          `[BUFFER CRON] Gagal hitung demand Simulasi Toko Baru:`,
          error.message,
        );
        results.failed.push({
          cabang: "TOKO_BARU (demand only)",
          error: error.message,
        });
        return [];
      }
    })(),
  ]);

  // KDC — transaksi terpisah dengan bulk update
  try {
    const dataKDC = await getPreviewDataKDC(kprData, newStoreData);
    if (dataKDC && dataKDC.length > 0) {
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();

        await connection.query(`
          UPDATE tbarangdc_dtl b
          JOIN tbarangdc a ON a.brg_kode = b.brgd_kode
          SET b.brgd_mindc = 0, b.brgd_maxdc = 0
          WHERE IFNULL(a.brg_ktgp, '') != 'REGULER'
        `);

        // Bulk update per 500 baris
        await bulkUpdateBufferKdc(connection, dataKDC, 500);

        const logKdcValues = dataKDC.map((item) => [
          periode,
          item.kode,
          item.ukuran,
          item.min,
          item.max,
          now,
        ]);

        await connection.query(
          `DELETE FROM tbuffer_log_kdc WHERE log_periode = ?`,
          [periode],
        );

        await connection.query(
          `INSERT INTO tbuffer_log_kdc (log_periode, log_kode, log_ukuran, log_mindc, log_maxdc, created_at) VALUES ?`,
          [logKdcValues],
        );

        await connection.commit();
        console.log(`[BUFFER CRON] ✅ KDC selesai (${dataKDC.length} item).`);
      } catch (err) {
        await connection.rollback();
        throw err;
      } finally {
        connection.release();
      }
    }
  } catch (error) {
    console.error(`[BUFFER CRON] ❌ Gagal proses KDC:`, error.message);
    results.failed.push({ cabang: "KDC", error: error.message });
  }

  console.log(
    `[BUFFER CRON] Selesai. Berhasil: ${results.success.length}, Gagal: ${results.failed.length}.`,
  );
  return {
    message: "Generate buffer log bulanan selesai dijalankan.",
    ...results,
  };
};

module.exports = {
  getCabangList,
  getPreviewData,
  getPreviewDataKDC,
  getPreviewDataNewStore,
  getPreviewForCabang,
  getPeriodeOptions,
  getAllCabangPreviewData,
  EXCLUDED_KODES_VIRTUAL_CABANG,
  EXCLUDED_BUFFER_CABANG,
  getDetailSpkByItem,
  getConfig,
  saveConfig,
  saveCalculatedBuffer,
  saveCalculatedBufferKDC,
  getStokPerCabang,
  getSesionalItems,
  saveSesionalItems,
  generateMonthlyLog,
};
