const pool = require("../config/database");
const {
  startOfMonth,
  endOfMonth,
  format,
  subDays,
  subMonths,
  subYears,
  subWeeks,
} = require("date-fns");
const monitoringAchievementService = require("./monitoringAchievementService");
const { STATUS_LABEL: PH_STATUS_LABEL } = require("./priceProposalService");

const monthShortNames = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "Mei",
  "Jun",
  "Jul",
  "Agu",
  "Sep",
  "Okt",
  "Nov",
  "Des",
];

// Fungsi untuk mengambil statistik penjualan & transaksi hari ini
const getTodayStats = async (user, cabangOverride = null) => {
  const today = format(new Date(), "yyyy-MM-dd");
  const isKDC = user.cabang === "KDC";
  const excludePattern = "^K[0-9]{2}\\.(SD|BR|PM|DP|TG|PL|SB)\\.";

  // [BARU] targetCabang: cabang yang jadi acuan filter query.
  // - Non-KDC: selalu cabangnya sendiri (perilaku lama, tidak berubah).
  // - KDC + cabangOverride diisi (dipakai AI tool): filter ke 1 cabang itu.
  // - KDC tanpa override (perilaku lama dashboard): null → mode agregat semua cabang.
  const targetCabang = !isKDC ? user.cabang : cabangOverride || null;

  let branchFilter = "";
  let params;

  if (targetCabang) {
    branchFilter = "AND h.inv_cab = ?";
    params = [excludePattern, today, today, targetCabang];
  } else {
    branchFilter = "";
    params = [excludePattern, today, today];
  }

  // 1. QUERY UTAMA (Total Agregat)
  const queryTotal = `
    SELECT
      COUNT(DISTINCT h.inv_nomor) AS todayTransactions,
      
      -- Total Nominal (Omset): Hitung SEMUA (termasuk Jasa/Custom)
      SUM(
          (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) 
           FROM tinv_dtl dd 
           WHERE dd.invd_inv_nomor = h.inv_nomor) 
          - h.inv_disc 
          + (h.inv_ppn / 100 * (
              (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) 
               FROM tinv_dtl dd 
               WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc
            ))
          + h.inv_bkrm
      ) AS todaySales,

      -- Total Qty (Barang): Filter Jasa & Custom
      IFNULL(SUM(
        (
          SELECT SUM(dd.invd_jumlah) 
          FROM tinv_dtl dd 
          WHERE dd.invd_inv_nomor = h.inv_nomor
            AND dd.invd_kode NOT LIKE 'JASA%' 
            AND dd.invd_kode NOT REGEXP ?
        )
      ), 0) AS todayQty

    FROM tinv_hdr h
    WHERE h.inv_sts_pro = 0 
      AND h.inv_tanggal BETWEEN ? AND ?
      ${branchFilter};
  `;

  const [rows] = await pool.query(queryTotal, params);
  let result = rows[0];

  // 2. QUERY TAMBAHAN: BREAKDOWN PER CABANG (Hanya jika KDC)
  if (isKDC && !targetCabang) {
    // Gunakan logika matematika yang SAMA PERSIS dengan query utama
    // tapi dikelompokkan (GROUP BY) berdasarkan Cabang.
    const queryBreakdown = `
        SELECT 
            IFNULL(g.gdg_nama, h.inv_cab) AS nama,
            SUM(
                (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) 
                 FROM tinv_dtl dd 
                 WHERE dd.invd_inv_nomor = h.inv_nomor) 
                - h.inv_disc 
                + (h.inv_ppn / 100 * (
                    (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) 
                     FROM tinv_dtl dd 
                     WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc
                  ))
                + h.inv_bkrm
            ) AS omset
        FROM tinv_hdr h
        LEFT JOIN tgudang g ON h.inv_cab = g.gdg_kode
        WHERE h.inv_sts_pro = 0 
          AND h.inv_tanggal BETWEEN ? AND ?
        GROUP BY h.inv_cab, g.gdg_nama
        ORDER BY omset DESC;
    `;

    try {
      // Parameternya cukup tanggal saja (start & end)
      const [breakdownRows] = await pool.query(queryBreakdown, [today, today]);
      result.salesBreakdown = breakdownRows; // [FIX] Pastikan nama property konsisten
    } catch (err) {
      console.error("Gagal load sales breakdown:", err);
      result.salesBreakdown = [];
    }
  } else {
    result.salesBreakdown = [];
  }

  return result;
};

// Fungsi untuk mengambil data grafik penjualan
const getSalesChartData = async (filters, user) => {
  // 1. Ambil 'groupBy' dari filters, default-nya 'day'
  const { startDate, endDate, cabang, groupBy = "day" } = filters;
  let params = [startDate, endDate];
  let branchFilter = "";

  // Logika filter cabang tidak berubah
  if (user.cabang === "KDC" && cabang && cabang !== "ALL") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
  } else if (user.cabang !== "KDC") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
  }

  // 2. Tentukan format tanggal dan klausa GROUP BY secara dinamis
  let dateSelect, groupByClause;
  switch (groupBy) {
    case "week":
      dateSelect =
        "STR_TO_DATE(CONCAT(YEAR(h.inv_tanggal), WEEK(h.inv_tanggal, 1), ' Monday'), '%X%V %W') AS tanggal";
      groupByClause = "GROUP BY YEAR(h.inv_tanggal), WEEK(h.inv_tanggal, 1)";
      break;
    case "month":
      dateSelect = "DATE_FORMAT(h.inv_tanggal, '%Y-%m-01') AS tanggal"; // Grup per bulan
      groupByClause = "GROUP BY YEAR(h.inv_tanggal), MONTH(h.inv_tanggal)";
      break;
    default: // 'day'
      dateSelect = "DATE(h.inv_tanggal) AS tanggal"; // Grup per hari
      groupByClause = "GROUP BY DATE(h.inv_tanggal)";
      break;
  }

  const query = `
        SELECT 
            ${dateSelect},
            SUM(
                 (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc + 
                (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
            ) AS total
        FROM tinv_hdr h
        WHERE h.inv_sts_pro = 0 AND h.inv_tanggal BETWEEN ? AND ?
        ${branchFilter}
        ${groupByClause}
        ORDER BY tanggal;
    `;
  const [rows] = await pool.query(query, params);
  return rows;
};

const getCabangOptions = async (user) => {
  let query = "";
  let params = [];
  if (user.cabang === "KDC") {
    query = `
            SELECT 'ALL' AS kode, 'Semua Cabang' AS nama
            UNION ALL
            SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang ORDER BY kode;
        `;
  } else {
    query = `SELECT gdg_kode AS kode, gdg_nama AS nama FROM tgudang WHERE gdg_kode = ?`;
    params.push(user.cabang);
  }
  const [rows] = await pool.query(query, params);
  return rows;
};

const getRecentTransactions = async (user) => {
  let branchFilter = "AND h.inv_cab = ?";
  let params = [user.cabang];

  if (user.cabang === "KDC") {
    branchFilter = ""; // KDC bisa melihat semua
    params = [];
  }

  // Query untuk mengambil 5 invoice terakhir
  const query = `
        SELECT 
            h.inv_nomor AS id,
            c.cus_nama AS customer,
            (
                (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc + 
                (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
            ) AS amount,
            DATE_FORMAT(h.date_create, '%H:%i') AS time
        FROM tinv_hdr h
        LEFT JOIN tcustomer c ON h.inv_cus_kode = c.cus_kode
        WHERE h.inv_sts_pro = 0 ${branchFilter}
        ORDER BY h.date_create DESC
        LIMIT 5;
    `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getPendingActions = async (user) => {
  const allTimeDate = "2020-01-01";

  // Helper: Jika user KDC (Pusat), abaikan filter. Jika Cabang, pasang filter.
  // params akan diisi [tanggal, cabang] atau [tanggal] saja.
  const params =
    user.cabang === "KDC" ? [allTimeDate] : [allTimeDate, user.cabang];

  // Helper untuk membuat WHERE clause dinamis berdasarkan kolom cabang tabel terkait
  const getBranchFilter = (colName) => {
    if (user.cabang === "KDC") return "";
    return `AND ${colName} = ?`;
  };

  // --- 1. PENAWARAN (tpenawaran_hdr -> pen_cab) ---
  const penawaranQuery = `
        SELECT COUNT(*) as count 
        FROM tpenawaran_hdr h
        WHERE h.pen_tanggal >= ? 
          AND NOT EXISTS (SELECT 1 FROM tso_hdr so WHERE so.so_pen_nomor = h.pen_nomor)
          AND (h.pen_alasan IS NULL OR h.pen_alasan = '')
          ${getBranchFilter("h.pen_cab")}; 
    `;

  // --- 2. PENGAJUAN HARGA (tpengajuanharga -> ph_cab) ---
  const pengajuanQuery = `
        SELECT COUNT(*) as count 
        FROM tpengajuanharga h
        WHERE h.ph_tanggal >= ?
          AND (h.ph_apv IS NULL OR h.ph_apv = '')
          ${getBranchFilter("h.ph_cab")};
    `;

  // --- 3. SO OPEN (tso_hdr -> so_cab) ---
  const soOpenQuery = `
      SELECT COUNT(*) as count FROM (
          SELECT 
              (CASE
                  -- Jika so_close bukan 0, otomatis dianggap DICLOSE
                  WHEN y.sts <> 0 THEN "DICLOSE"
                  WHEN y.StatusKirim = "TERKIRIM" THEN "CLOSE"
                  WHEN y.StatusKirim = "BELUM" AND y.keluar = 0 AND y.minta = "" AND y.pesan = 0 THEN "OPEN"
                  ELSE "PROSES"
              END) AS StatusFinal
          FROM (
              SELECT x.*,
                  IF(x.QtyInv = 0, "BELUM", IF(x.QtyInv >= x.QtySO, "TERKIRIM", "SEBAGIAN")) AS StatusKirim,
                  IFNULL((SELECT SUM(m.mst_stok_out) FROM tmasterstok m WHERE m.mst_noreferensi IN (SELECT o.mo_nomor FROM tmutasiout_hdr o WHERE o.mo_so_nomor = x.Nomor)), 0) AS keluar,
                  IFNULL((SELECT m.mt_nomor FROM tmintabarang_hdr m WHERE m.mt_so = x.Nomor LIMIT 1), "") AS minta,
                  IFNULL((SELECT SUM(m.mst_stok_in - m.mst_stok_out) FROM tmasterstokso m WHERE m.mst_aktif = "Y" AND m.mst_nomor_so = x.Nomor), 0) AS pesan
              FROM (
                  SELECT 
                      h.so_nomor AS Nomor, h.so_close AS sts,
                      IFNULL((SELECT SUM(dd.sod_jumlah) FROM tso_dtl dd WHERE dd.sod_so_nomor = h.so_nomor), 0) AS QtySO,
                      IFNULL((SELECT SUM(dd.invd_jumlah) FROM tinv_hdr hh JOIN tinv_dtl dd ON dd.invd_inv_nomor = hh.inv_nomor WHERE hh.inv_sts_pro = 0 AND hh.inv_nomor_so = h.so_nomor), 0) AS QtyInv
                  FROM tso_hdr h
                  WHERE h.so_tanggal >= ? 
                    AND h.so_aktif = 'Y' 
                    AND h.so_close = 0 
                    
                    AND h.so_nomor NOT IN (
                        SELECT DISTINCT inv_nomor_so 
                        FROM tinv_hdr 
                        WHERE inv_nomor_so IS NOT NULL AND inv_nomor_so <> ''
                    )
                    ${getBranchFilter("h.so_cab")}
              ) x
          ) y
      ) z
      WHERE z.StatusFinal = 'OPEN';
  `;

  // --- 4. SISA PIUTANG (tpiutang_hdr -> ph_cab / ph_kecab) ---
  // PENTING: Cek tabel tpiutang_hdr. Jika error, ganti 'u.ph_cab' jadi 'u.ph_kecab'
  const invoiceQuery = `
        SELECT COUNT(*) AS count
        FROM tpiutang_hdr u
        LEFT JOIN (
            SELECT pd_ph_nomor, SUM(pd_debet) AS debet, SUM(pd_kredit) AS kredit 
            FROM tpiutang_dtl GROUP BY pd_ph_nomor
        ) v ON v.pd_ph_nomor = u.ph_nomor
        WHERE u.ph_tanggal >= ? 
          AND (IFNULL(v.debet, 0) - IFNULL(v.kredit, 0)) > 100 
          ${getBranchFilter("u.ph_cab")}; 
    `;

  // --- 5. SO DTF (tsodtf_hdr -> sd_cab) ---
  const soDtfOpenQuery = `
        SELECT COUNT(*) as count 
        FROM tsodtf_hdr h
        WHERE h.sd_stok = "" 
          AND h.sd_tanggal >= ? 
          -- TAMBAHKAN FILTER INI: Abaikan yang sudah di-close
          AND h.sd_closing <> 'Y' 
          AND NOT EXISTS (SELECT 1 FROM tinv_dtl dd WHERE dd.invd_sd_nomor = h.sd_nomor)
          ${getBranchFilter("h.sd_cab")};
    `;

  try {
    const [
      [penawaranResult],
      [pengajuanResult],
      [soOpenResult],
      [invoiceResult],
      [soDtfOpenResult],
    ] = await Promise.all([
      pool.query(penawaranQuery, params),
      pool.query(pengajuanQuery, params),
      pool.query(soOpenQuery, params),
      pool.query(invoiceQuery, params),
      pool.query(soDtfOpenQuery, params),
    ]);

    return {
      penawaran_open: penawaranResult[0] ? penawaranResult[0].count : 0,
      pengajuan_harga_pending: pengajuanResult[0]
        ? pengajuanResult[0].count
        : 0,
      so_open: soOpenResult[0] ? soOpenResult[0].count : 0,
      invoice_belum_lunas: invoiceResult[0] ? invoiceResult[0].count : 0,
      so_dtf_open: soDtfOpenResult[0] ? soDtfOpenResult[0].count : 0,
    };
  } catch (error) {
    console.error("Error getPendingActions:", error);
    throw error;
  }
};

const getTopSellingProducts = async (
  user,
  branchFilter = "",
  dateRange = null,
  search = "",
  exclude = "",
) => {
  const startDate =
    dateRange?.startDate || format(startOfMonth(new Date()), "yyyy-MM-dd");
  const endDate =
    dateRange?.endDate || format(endOfMonth(new Date()), "yyyy-MM-dd");

  let targetCabang = null;

  // LOGIKA PENENTUAN CABANG
  if (user.cabang === "KDC") {
    // Jika KDC, cek apakah ada filter dari frontend?
    if (branchFilter && branchFilter !== "ALL") {
      targetCabang = branchFilter;
    }
    // Jika filter kosong atau 'ALL', targetCabang tetap null (ambil semua)
  } else {
    // Jika bukan KDC, paksa pakai cabang user sendiri
    targetCabang = user.cabang;
  }

  // QUERY UTAMA
  let query = `
        SELECT 
            d.invd_kode AS KODE,
            TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS NAMA,
            d.invd_ukuran AS UKURAN, -- Tambahkan Ukuran agar lebih spesifik (opsional, tapi bagus untuk display)
            SUM(d.invd_jumlah) AS TOTAL
        FROM tinv_hdr h
        INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
        INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
        WHERE h.inv_sts_pro = 0 
          AND h.inv_tanggal BETWEEN ? AND ?
          AND a.brg_logstok = "Y"
    `;

  const params = [startDate, endDate];

  // TERAPKAN FILTER CABANG JIKA ADA
  if (targetCabang) {
    query += ` AND h.inv_cab = ? `;
    params.push(targetCabang);
  }

  if (search) {
    query += ` AND TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) LIKE ? `;
    params.push(`%${search}%`);
  }

  if (exclude) {
    query += ` AND TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) NOT LIKE ? `;
    params.push(`%${exclude}%`);
  }

  // GROUPING & SORTING
  query += `
        GROUP BY d.invd_kode, NAMA, d.invd_ukuran
        ORDER BY TOTAL DESC
        LIMIT 30; 
    `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getSalesTargetSummary = async (
  user,
  cabangOverride = null,
  dateRange = null,
) => {
  // [BARU] Terima cabang & rentang tanggal opsional (mis. "target Jember
  // Januari 2026"). Target (kpi.ttarget_kaosan) tetap per BULAN — kalau
  // dateRange bukan 1 bulan penuh, target/ach tetap pakai target bulan
  // tempat startDate berada (sama seperti pola getBranchPerformance).
  const now = new Date();
  let startDate, endDate, tahun, bulan;

  if (dateRange && dateRange.startDate && dateRange.endDate) {
    startDate = dateRange.startDate;
    endDate = dateRange.endDate;
    const refDate = new Date(startDate);
    tahun = refDate.getFullYear();
    bulan = refDate.getMonth() + 1;
  } else {
    tahun = now.getFullYear();
    bulan = now.getMonth() + 1;
    startDate = format(new Date(tahun, bulan - 1, 1), "yyyy-MM-dd");
    endDate = format(now, "yyyy-MM-dd");
  }

  // Cabang eksplisit menang; kalau tidak ada dan user bukan KDC, otomatis
  // pakai cabang sendiri (perilaku lama tidak berubah). KDC tanpa cabang
  // spesifik = gabungan semua cabang (perilaku lama juga tidak berubah).
  const effectiveCabang =
    cabangOverride || (user.cabang !== "KDC" ? user.cabang : null);

  let targetCabangSql = "";
  let branchFilterSql = "";
  const params = [];

  // Placeholder target (muncul lebih dulu secara TEKSTUAL di query, di
  // dalam SELECT — jadi harus di-push lebih dulu di params juga)
  params.push(tahun, bulan);
  if (effectiveCabang) {
    targetCabangSql = "AND t.kode_gudang = ?";
    params.push(effectiveCabang);
  }

  // Placeholder penjualan (muncul di WHERE, setelah SELECT secara tekstual)
  params.push(startDate, endDate);
  if (effectiveCabang) {
    branchFilterSql = "AND h.inv_cab = ?";
    params.push(effectiveCabang);
  }

  const query = `
        SELECT 
            IFNULL(SUM(
                (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc
            ), 0) AS nominal,
            IFNULL((
                SELECT SUM(t.target_omset) 
                FROM kpi.ttarget_kaosan t 
                WHERE t.tahun = ? AND t.bulan = ? ${targetCabangSql}
            ), 0) AS target
        FROM tinv_hdr h
        WHERE h.inv_sts_pro = 0 AND h.inv_tanggal BETWEEN ? AND ?
        ${branchFilterSql};
    `;

  const [rows] = await pool.query(query, params);
  return rows[0];
};

/**
 * Mengambil 3 cabang performa terbaik dan terburuk
 * berdasarkan pencapaian target bulan ini.
 */
const getBranchPerformance = async (user, dateRange = null) => {
  // Fitur ini hanya relevan untuk KDC (Head Office)
  if (user.cabang !== "KDC") {
    return [];
  }

  // [BARU] Terima rentang tanggal opsional (mis. "minggu lalu"). Target
  // (kpi.ttarget_kaosan) cuma tersimpan per BULAN, jadi target/ach tetap
  // pakai target bulan tempat startDate berada — akurat untuk ranking
  // OMSET di rentang manapun, tapi persentase pencapaian jadi kurang presisi
  // kalau rentangnya bukan 1 bulan penuh (dijelaskan lagi di formatter AI).
  const now = new Date();
  let startDate, endDate, tahun, bulan;

  if (dateRange && dateRange.startDate && dateRange.endDate) {
    startDate = dateRange.startDate;
    endDate = dateRange.endDate;
    const refDate = new Date(startDate);
    tahun = refDate.getFullYear();
    bulan = refDate.getMonth() + 1;
  } else {
    tahun = now.getFullYear();
    bulan = now.getMonth() + 1;
    startDate = format(new Date(tahun, bulan - 1, 1), "yyyy-MM-dd");
    endDate = format(now, "yyyy-MM-dd");
  }

  const query = `
    WITH MonthlySales AS (
      SELECT 
        cabang, 
        SUM(nominal) AS nominal 
        FROM v_sales_harian
      WHERE tanggal BETWEEN ? AND ?
      GROUP BY cabang
    ),
    MonthlyTargets AS (
      SELECT 
        kode_gudang AS cabang, 
        SUM(target_omset) AS target
      FROM kpi.ttarget_kaosan
      WHERE tahun = ? AND bulan = ?
      GROUP BY cabang
    ),
    -- [PERBAIKAN] Hitung Retur Berdasarkan Jenis (Achievement Mode)
    MonthlyReturns AS (
      SELECT 
        rh.rj_cab AS cabang,
          SUM(
              CASE 
                        -- Tukar Barang: Selisih antara barang balik vs barang keluar baru
                        WHEN rh.rj_jenis = 'N' THEN (
                            SELECT GREATEST(0, 
                                IFNULL(SUM(rd.rjd_jumlah * (rd.rjd_harga - rd.rjd_diskon)), 0) - 
                                IFNULL((SELECT SUM(inv_rj_rp) FROM tinv_hdr WHERE inv_rj_nomor = rh.rj_nomor), 0)
                            )
                            FROM trj_dtl rd WHERE rd.rjd_nomor = rh.rj_nomor
                        )
                        -- Refund: Nominal uang yang benar-benar keluar ke customer
                        WHEN rh.rj_jenis = 'Y' THEN (
                            SELECT IFNULL(SUM(rfd_refund), 0) 
                            FROM trefund_dtl 
                            WHERE rfd_notrs = rh.rj_inv -- Link via No. Invoice Asal
                        )
                        ELSE 0
                    END
                ) AS total_retur
            FROM trj_hdr rh
            WHERE rh.rj_tanggal BETWEEN ? AND ?
            GROUP BY rh.rj_cab
        ),
        -- [BARU] Hitung Biaya Platform (Marketplace Fee)
        MonthlyFees AS (
            SELECT 
                inv_cab AS cabang,
                SUM(COALESCE(inv_mp_biaya_platform, 0)) AS total_fee
            FROM tinv_hdr
            WHERE inv_tanggal BETWEEN ? AND ?
            GROUP BY inv_cab
        )
        SELECT 
            g.gdg_kode AS kode_cabang,
            g.gdg_nama AS nama_cabang,
            
            -- Hitung Netto: Omset Kotor - Retur - Biaya Platform
            (
                COALESCE(ms.nominal, 0) 
                - COALESCE(mr.total_retur, 0)
                - COALESCE(mf.total_fee, 0) -- [BARU] Kurangi Fee
            ) AS nominal,
            
            COALESCE(mt.target, 0) AS target,
            
            -- Hitung Achievement (Update rumus dengan nominal netto)
            CASE 
                WHEN COALESCE(mt.target, 0) > 0 THEN 
                    (
                        (COALESCE(ms.nominal, 0) - COALESCE(mr.total_retur, 0) - COALESCE(mf.total_fee, 0)) 
                        / mt.target
                    ) * 100 
                ELSE 0 
            END AS ach
            
        FROM tgudang g
        LEFT JOIN MonthlySales ms ON g.gdg_kode = ms.cabang
        LEFT JOIN MonthlyTargets mt ON g.gdg_kode = mt.cabang
        LEFT JOIN MonthlyReturns mr ON g.gdg_kode = mr.cabang
        LEFT JOIN MonthlyFees mf ON g.gdg_kode = mf.cabang -- [BARU] Join Fee
        WHERE 
            (g.gdg_dc = 0 OR g.gdg_kode = 'KPR' OR g.gdg_kode = 'KON') 
            AND g.gdg_kode <> 'KDC'
        ORDER BY ach DESC;
    `;

  // [PENTING] Tambahkan parameter tahun & bulan untuk CTE MonthlyFees (Total 8 parameter)
  // Urutan sesuai posisi '?' di query: Sales(start,end) -> Target(tahun,bulan) -> Returns(start,end) -> Fees(start,end)
  const params = [
    startDate,
    endDate,
    tahun,
    bulan,
    startDate,
    endDate,
    startDate,
    endDate,
  ];

  try {
    const [rows] = await pool.query(query, params);
    return rows;
  } catch (error) {
    console.error("Error getBranchPerformance:", error);
    throw error;
  }
};

const getStagnantStockSummary = async (user) => {
  const thirtyDaysAgo = format(subDays(new Date(), 30), "yyyy-MM-dd");

  let branchFilter = "AND m.mst_cab = ?";
  let salesBranchFilter = "AND h.inv_cab = ?";
  let params = [thirtyDaysAgo];

  if (user.cabang === "KDC") {
    branchFilter = "";
    salesBranchFilter = "";
  } else {
    params.push(user.cabang, user.cabang);
  }

  const query = `
        WITH 
        -- 1. Dapatkan semua barang yang TERJUAL dalam 30 hari terakhir
        SoldRecently AS (
            SELECT DISTINCT
                d.invd_kode,
                d.invd_ukuran
            FROM tinv_hdr h
            JOIN tinv_dtl d ON h.inv_nomor = d.invd_inv_nomor
            WHERE h.inv_sts_pro = 0 AND h.inv_tanggal >= ?
            ${salesBranchFilter}
        ),
        -- 2. Dapatkan stok saat ini
        CurrentStock AS (
            SELECT 
                m.mst_brg_kode,
                m.mst_ukuran,
                SUM(m.mst_stok_in - m.mst_stok_out) AS Stok
            FROM tmasterstok m
            WHERE m.mst_aktif = 'Y' ${branchFilter}
            GROUP BY m.mst_brg_kode, m.mst_ukuran
            HAVING Stok > 0
        )
        -- 3. Hitung total nilai stok yang TIDAK ADA di daftar 'SoldRecently'
        SELECT 
            SUM(cs.Stok * IFNULL(b.brgd_hpp, 0)) AS totalStagnantValue
        FROM CurrentStock cs
        JOIN tbarangdc a ON cs.mst_brg_kode = a.brg_kode
        LEFT JOIN tbarangdc_dtl b ON cs.mst_brg_kode = b.brgd_kode AND cs.mst_ukuran = b.brgd_ukuran
        LEFT JOIN SoldRecently sr ON cs.mst_brg_kode = sr.invd_kode AND cs.mst_ukuran = sr.invd_ukuran
        WHERE 
            a.brg_logstok = 'Y'
            AND sr.invd_kode IS NULL; -- Ini adalah kuncinya: barang yang tidak terjual
    `;

  const [rows] = await pool.query(query, params);
  return rows[0]; // Akan mengembalikan { totalStagnantValue: ... }
};

/**
 * Distribusikan overpayment (retur/kredit yang melebihi piutang invoice
 * itu sendiri) ke invoice LAIN milik customer yang sama — sinkron dengan
 * logika yang sama persis dipakai di Browse Invoice. Tanpa ini,
 * overpayment di 1 invoice cuma di-floor ke 0 dan "menguap", padahal
 * seharusnya mengurangi piutang invoice lain milik customer yang sama
 * (termasuk di cabang lain, karena identitas customer sama).
 *
 * @param {Array<{cus_kode:string, tanggal:string|Date, saldo:number}>} rows
 * @returns {Array} rows yang sama, ditambah properti `sisaPiutang`
 */
const distributeOverpaymentByCustomer = (rows) => {
  const groupedByCustomer = {};
  rows.forEach((r) => {
    const key = r.cus_kode || "";
    if (!groupedByCustomer[key]) groupedByCustomer[key] = [];
    groupedByCustomer[key].push(r);
  });

  Object.values(groupedByCustomer).forEach((group) => {
    // FIFO: invoice terlama dilunasi duluan oleh kelebihan bayar
    group.sort((a, b) => new Date(a.tanggal) - new Date(b.tanggal));

    let totalOverpayment = 0;
    group.forEach((r) => {
      const raw = Number(r.saldo) || 0;
      if (raw < 0) {
        totalOverpayment += Math.abs(raw);
        r.sisaPiutang = 0;
      } else {
        r.sisaPiutang = raw;
      }
    });

    for (const r of group) {
      if (totalOverpayment <= 0) break;
      const raw = Number(r.saldo) || 0;
      if (raw > 0) {
        const potongan = Math.min(raw, totalOverpayment);
        r.sisaPiutang = raw - potongan;
        totalOverpayment -= potongan;
      }
    }
  });

  return rows;
};

/**
 * @description Menghitung total sisa piutang (net setelah overpayment
 * customer yang sama didistribusikan ke invoice lain miliknya).
 */
const getTotalSisaPiutang = async (user) => {
  let branchFilter = "AND u.ph_cab = ?";
  let params = [user.cabang];

  if (user.cabang === "KDC") {
    branchFilter = "AND u.ph_inv_nomor NOT LIKE 'KDC.INV.%'";
    params = [];
  }

  const query = `
    SELECT
      u.ph_nomor,
      h.inv_cus_kode AS cus_kode,
      h.inv_tanggal AS tanggal,
      (IFNULL(v.debet, 0) - IFNULL(v.kredit, 0)) AS saldo
    FROM tpiutang_hdr u
    LEFT JOIN (
        SELECT pd_ph_nomor, 
               SUM(pd_debet) AS debet, 
               SUM(pd_kredit) AS kredit 
        FROM tpiutang_dtl 
        GROUP BY pd_ph_nomor
    ) v ON v.pd_ph_nomor = u.ph_nomor
    LEFT JOIN tinv_hdr h ON h.inv_nomor = u.ph_inv_nomor
    WHERE 1=1 ${branchFilter};
  `;

  const [rows] = await pool.query(query, params);
  distributeOverpaymentByCustomer(rows);

  const totalSisaPiutang = rows.reduce(
    (acc, r) => acc + (Number(r.sisaPiutang) || 0),
    0,
  );

  return { totalSisaPiutang };
};

/**
 * @description Sisa piutang per cabang (HANYA UNTUK KDC). Overpayment
 * customer didistribusikan secara GLOBAL (lintas cabang) baru dijumlah
 * per cabang, supaya sinkron dengan Browse Invoice.
 */
const getPiutangPerCabang = async (user, cabangFilter = null) => {
  if (user.cabang !== "KDC") return [];

  let filterSql = "";
  const params = [];
  if (cabangFilter && cabangFilter !== "ALL") {
    filterSql = "AND u.ph_cab = ?";
    params.push(cabangFilter);
  }

  const query = `
    SELECT 
      u.ph_cab AS cabang_kode,
      g.gdg_nama AS cabang_nama,
      h.inv_cus_kode AS cus_kode,
      h.inv_tanggal AS tanggal,
      (IFNULL(v.debet, 0) - IFNULL(v.kredit, 0)) AS saldo
    FROM tpiutang_hdr u
    LEFT JOIN (
        SELECT pd_ph_nomor, 
               SUM(pd_debet) AS debet, 
               SUM(pd_kredit) AS kredit 
        FROM tpiutang_dtl 
        GROUP BY pd_ph_nomor
    ) v ON v.pd_ph_nomor = u.ph_nomor
    LEFT JOIN tgudang g ON g.gdg_kode = u.ph_cab
    LEFT JOIN tinv_hdr h ON h.inv_nomor = u.ph_inv_nomor
    WHERE u.ph_inv_nomor NOT LIKE 'KDC.INV.%'
      ${filterSql}
  `;

  const [rows] = await pool.query(query, params);
  distributeOverpaymentByCustomer(rows);

  const grouped = {};
  rows.forEach((r) => {
    const sisa = Number(r.sisaPiutang) || 0;
    if (sisa < 500) return; // ambang tampilan sama seperti sebelumnya
    const key = r.cabang_kode || "";
    if (!grouped[key]) {
      grouped[key] = {
        cabang_kode: r.cabang_kode,
        cabang_nama: r.cabang_nama,
        sisa_piutang: 0,
      };
    }
    grouped[key].sisa_piutang += sisa;
  });

  return Object.values(grouped).sort((a, b) => b.sisa_piutang - a.sisa_piutang);
};

/**
 * @description Invoice yang masih punya sisa piutang untuk store
 * tertentu — sudah net overpayment per customer, sinkron Browse Invoice.
 */
const getPiutangPerInvoice = async (user, targetCabang) => {
  let invoiceFilter = "";
  let params = [];

  if (user.cabang === "KDC") {
    if (targetCabang && targetCabang !== "ALL") {
      invoiceFilter = "AND u.ph_inv_nomor LIKE ?";
      params.push(`${targetCabang}.INV.%`);
    } else {
      invoiceFilter = "AND u.ph_inv_nomor NOT LIKE 'KDC.INV.%'";
    }
  } else {
    invoiceFilter = "AND u.ph_inv_nomor LIKE ?";
    params.push(`${user.cabang}.INV.%`);
  }

  const query = `
        SELECT 
            u.ph_inv_nomor AS invoice,
            DATE_FORMAT(h.inv_tanggal, '%Y-%m-%d') AS tanggal,
            h.inv_cus_kode AS cus_kode,
            c.cus_nama AS customer_nama,
            IFNULL(v.debet - v.kredit, 0) AS saldo
        FROM tpiutang_hdr u
        LEFT JOIN (
            SELECT pd_ph_nomor, 
                   SUM(pd_debet) AS debet, 
                   SUM(pd_kredit) AS kredit 
            FROM tpiutang_dtl 
            GROUP BY pd_ph_nomor
        ) v ON v.pd_ph_nomor = u.ph_nomor
        LEFT JOIN tinv_hdr h ON h.inv_nomor = u.ph_inv_nomor
        LEFT JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
        WHERE 1=1
          ${invoiceFilter}
    `;

  const [rows] = await pool.query(query, params);
  distributeOverpaymentByCustomer(rows);

  return rows
    .filter((r) => Number(r.sisaPiutang) >= 500)
    .map((r) => ({
      invoice: r.invoice,
      tanggal: r.tanggal,
      customer_nama: r.customer_nama,
      sisa_piutang: r.sisaPiutang,
    }))
    .sort((a, b) => b.sisa_piutang - a.sisa_piutang);
};

const getTotalStock = async (user) => {
  let branchFilter = "AND m.mst_cab = ?";
  let params = [];

  // Filter cabang untuk K03
  if (user.cabang && user.cabang !== "KDC") {
    params.push(user.cabang);
  } else {
    branchFilter = "";
  }

  const excludePattern = "^K[0-9]{2}\\.(SD|BR|PM|DP|TG|PL|SB)\\.";

  // [KUNCI PERBAIKAN]: Pisahkan SUM antara RAK dan BOOKING
  const totalQuery = `
    SELECT
      -- 1. STOK RAK (Murni fisik hasil opname & koreksi SOK)
      SUM(IFNULL(s.stok_rak, 0)) AS totalStock,
      
      -- 2. STOK PESANAN (Uang muka/booking yang menggantung di SO)
      SUM(IFNULL(s.stok_booking, 0)) AS totalReserved
    FROM (
      SELECT 
        m.mst_brg_kode, 
        m.mst_ukuran, 
        SUM(CASE WHEN m.sumber = 'RAK' THEN (m.mst_stok_in - m.mst_stok_out) ELSE 0 END) AS stok_rak,
        SUM(CASE WHEN m.sumber = 'SO' THEN (m.mst_stok_in - m.mst_stok_out) ELSE 0 END) AS stok_booking
      FROM (
        -- Tabel Fisik (Yang kita koreksi pakai SOK kemarin)
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif, 'RAK' as sumber 
        FROM tmasterstok
        UNION ALL
        -- Tabel Pesanan (Penyebab angka jadi gendut kalau SO-nya gak beres)
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif, 'SO' as sumber 
        FROM tmasterstokso
      ) m
      WHERE m.mst_aktif = 'Y' 
        ${branchFilter}
        AND m.mst_brg_kode NOT LIKE 'JASA%'
        AND m.mst_brg_kode NOT REGEXP ?     
      GROUP BY m.mst_brg_kode, m.mst_ukuran, m.mst_cab
    ) s;
  `;

  // Query In/Out harian (Tetap sama)
  let todayIn = 0;
  let todayOut = 0;
  if (user.cabang !== "KDC") {
    const today = format(new Date(), "yyyy-MM-dd");
    const dailyQuery = `
        SELECT SUM(mst_stok_in) as stokIn, SUM(mst_stok_out) as stokOut
        FROM tmasterstok WHERE mst_aktif = 'Y' AND mst_cab = ? AND mst_tanggal = ?
        AND mst_brg_kode NOT LIKE 'JASA%' AND mst_brg_kode NOT REGEXP ?
    `;
    const [dailyRows] = await pool.query(dailyQuery, [
      user.cabang,
      today,
      excludePattern,
    ]);
    if (dailyRows.length > 0) {
      todayIn = Number(dailyRows[0].stokIn || 0);
      todayOut = Number(dailyRows[0].stokOut || 0);
    }
  }

  const [rows] = await pool.query(totalQuery, [...params, excludePattern]);

  return {
    // Balikkan totalStock HANYA yang ada di RAK (Fisik) agar angka Dashboard K03 normal kembali
    totalStock: Number(rows[0]?.totalStock || 0),
    reservedStock: Number(rows[0]?.totalReserved || 0),
    todayStokIn: todayIn,
    todayStokOut: todayOut,
  };
};

const getStockPerCabang = async () => {
  const query = `
    WITH open_so AS (
      SELECT Nomor, so_cab FROM (
        SELECT y.Nomor, y.so_cab,
          CASE
            WHEN y.sts <> 0 THEN 'DICLOSE'
            WHEN y.StatusKirim = 'TERKIRIM' THEN 'CLOSE'
            WHEN y.StatusKirim = 'BELUM' AND y.keluar = 0 AND y.minta = '' AND y.pesan = 0 THEN 'OPEN'
            ELSE 'PROSES'
          END AS StatusFinal
        FROM (
          SELECT x.*,
            IF(x.QtyInv = 0, 'BELUM', IF(x.QtyInv >= x.QtySO, 'TERKIRIM', 'SEBAGIAN')) AS StatusKirim,
            IFNULL((SELECT SUM(m.mst_stok_out) FROM tmasterstok m
                    WHERE m.mst_noreferensi IN (SELECT o.mo_nomor FROM tmutasiout_hdr o WHERE o.mo_so_nomor = x.Nomor)), 0) AS keluar,
            IFNULL((SELECT mt_nomor FROM tmintabarang_hdr WHERE mt_so = x.Nomor LIMIT 1), '') AS minta,
            IFNULL((SELECT SUM(mst_stok_in - mst_stok_out) FROM tmasterstokso
                    WHERE mst_aktif = 'Y' AND mst_nomor_so = x.Nomor), 0) AS pesan
          FROM (
            SELECT h.so_nomor AS Nomor, h.so_cab, h.so_close AS sts,
              IFNULL((SELECT SUM(dd.sod_jumlah) FROM tso_dtl dd WHERE dd.sod_so_nomor = h.so_nomor), 0) AS QtySO,
              IFNULL((SELECT SUM(dd.invd_jumlah) FROM tinv_hdr hh
                      JOIN tinv_dtl dd ON dd.invd_inv_nomor = hh.inv_nomor
                      WHERE hh.inv_sts_pro = 0 AND hh.inv_nomor_so = h.so_nomor), 0) AS QtyInv
            FROM tso_hdr h
            WHERE h.so_close = 0 AND h.so_aktif = 'Y'
          ) x
        ) y
      ) z WHERE z.StatusFinal = 'OPEN'
    ),
    booked AS (
      SELECT os.so_cab AS cab, d.sod_kode AS kode, d.sod_ukuran AS ukuran,
             SUM(d.sod_jumlah - IFNULL(d.sod_scanned, 0)) AS qty
        FROM open_so os
        JOIN tso_dtl d ON d.sod_so_nomor = os.Nomor
       WHERE d.sod_jumlah > IFNULL(d.sod_scanned, 0)
       GROUP BY os.so_cab, d.sod_kode, d.sod_ukuran
    ),
    rak AS (
      SELECT mst_cab, mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS stok
        FROM tmasterstok
       WHERE mst_aktif = 'Y'
       GROUP BY mst_cab, mst_brg_kode, mst_ukuran
    )
    SELECT
      IFNULL(r.mst_cab, 'UNKNOWN') AS kode_cabang,
      COALESCE(g.gdg_nama, IFNULL(r.mst_cab, '-')) AS nama_cabang,
      SUM(r.stok) AS stokRak,
      SUM(IFNULL(b.qty, 0)) AS stokDipesan,
      SUM(r.stok - IFNULL(b.qty, 0)) AS totalStock
    FROM rak r
    JOIN tbarangdc a ON a.brg_kode = r.mst_brg_kode
                    AND a.brg_aktif = 0 AND a.brg_logstok = 'Y'
    LEFT JOIN booked b ON b.cab = r.mst_cab AND b.kode = r.mst_brg_kode AND b.ukuran = r.mst_ukuran
    LEFT JOIN tgudang g ON g.gdg_kode = r.mst_cab
    GROUP BY r.mst_cab, g.gdg_nama
    ORDER BY totalStock DESC;
  `;
  const [rows] = await pool.query(query);
  return rows.map((r) => ({
    ...r,
    stokRak: Number(r.stokRak || 0),
    stokDipesan: Number(r.stokDipesan || 0),
    totalStock: Number(r.totalStock || 0),
  }));
};

const getItemSalesTrend = async (user, filters = {}) => {
  const { isExport = false, cabang = "ALL" } = filters;

  if (user.cabang !== "KDC") return [];

  let branchFilter = "";
  let params = [];

  // 1. Logika Filter Cabang
  if (cabang && cabang !== "ALL") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
  }

  // 2. [FITUR DINAMIS] Tentukan syarat jumlah toko
  // Jika ALL: harus laku di > 1 toko (Tren Global)
  // Jika Cabang Spesifik: cukup >= 1 (Tren Lokal Cabang tsb)
  const havingCondition =
    cabang === "ALL"
      ? "HAVING store_count_now > 1"
      : "HAVING store_count_now >= 1";

  const query = `
    SELECT 
        a.brg_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        COUNT(DISTINCT CASE WHEN month_diff = 0 THEN h.inv_cab END) AS store_count_now,
        
        -- TAHUN INI
        COALESCE(SUM(CASE WHEN month_diff = 0 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 0 THEN h.inv_cab END), 0), 0) AS avg_now,
        COALESCE(SUM(CASE WHEN month_diff = 1 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 1 THEN h.inv_cab END), 0), 0) AS avg_min_1,
        COALESCE(SUM(CASE WHEN month_diff = 2 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 2 THEN h.inv_cab END), 0), 0) AS avg_min_2,
        COALESCE(SUM(CASE WHEN month_diff = 3 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 3 THEN h.inv_cab END), 0), 0) AS avg_min_3,

        -- TAHUN LALU
        COALESCE(SUM(CASE WHEN month_diff = 12 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 12 THEN h.inv_cab END), 0), 0) AS avg_ly_now,
        COALESCE(SUM(CASE WHEN month_diff = 11 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 11 THEN h.inv_cab END), 0), 0) AS avg_ly_plus_1,
        COALESCE(SUM(CASE WHEN month_diff = 10 THEN d.invd_jumlah ELSE 0 END) / NULLIF(COUNT(DISTINCT CASE WHEN month_diff = 10 THEN h.inv_cab END), 0), 0) AS avg_ly_plus_2

    FROM tinv_hdr h
    JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN (
        SELECT inv_nomor, 
        PERIOD_DIFF(DATE_FORMAT(NOW(), '%Y%m'), DATE_FORMAT(inv_tanggal, '%Y%m')) as month_diff
        FROM tinv_hdr
    ) diff ON diff.inv_nomor = h.inv_nomor
    WHERE h.inv_sts_pro = 0 
      AND a.brg_warna NOT LIKE '%STICKER%' 
      AND a.brg_jeniskaos NOT LIKE '%STIKER%'
      AND a.brg_jeniskaos NOT LIKE '%DTF%'
      AND a.brg_aktif = 0
      AND diff.month_diff IN (0, 1, 2, 3, 10, 11, 12)
      ${branchFilter}
    GROUP BY a.brg_kode, nama
    ${havingCondition} -- [FIX] Masukkan kondisi dinamis di sini
    ORDER BY avg_now DESC
    ${isExport ? "" : "LIMIT 10"};
  `;

  // [PENTING] Kirim variabel 'params' agar filter '?' di SQL terisi
  const [rows] = await pool.query(query, params);
  return rows;
};

const getStockAlerts = async (user) => {
  const cabang = user.cabang;

  // 1. Cek Surat Jalan (SJ) dari DC yang belum diterima
  const querySj = `
    SELECT COUNT(*) AS total 
    FROM tdc_sj_hdr 
    WHERE sj_kecab = ? 
      AND (sj_noterima IS NULL OR sj_noterima = '') 
      AND sj_tanggal >= DATE_SUB(NOW(), INTERVAL 3 MONTH)
  `;

  // 2. Cek Mutasi Kiriman dari Store Lain yang belum diterima
  const queryMutasi = `
    SELECT COUNT(*) AS total 
    FROM tmsk_hdr 
    WHERE msk_kecab = ? 
      AND (msk_noterima IS NULL OR msk_noterima = '')
      AND msk_tanggal >= DATE_SUB(NOW(), INTERVAL 3 MONTH)
  `;

  // 3. [UPDATE] Cek Retur yang perlu diproses
  let queryRetur = "";
  let paramsRetur = [];

  if (cabang === "KDC") {
    // UNTUK DC: Hitung semua retur dari toko yang BELUM diterima oleh DC
    queryRetur = `
      SELECT COUNT(*) AS total
      FROM trbdc_hdr
      WHERE (rb_noterima IS NULL OR rb_noterima = '')
        AND rb_tanggal >= DATE_SUB(NOW(), INTERVAL 3 MONTH)
    `;
  } else {
    // UNTUK STORE: Hitung retur miliknya sendiri yang belum di-acc DC
    queryRetur = `
      SELECT COUNT(*) AS total
      FROM trbdc_hdr
      WHERE rb_cab = ?
        AND (rb_noterima IS NULL OR rb_noterima = '')
        AND rb_tanggal >= DATE_SUB(NOW(), INTERVAL 3 MONTH)
    `;
    paramsRetur.push(cabang);
  }

  // 4. [BARU] Cek Peminjaman Overdue (> 14 hari belum kembali)
  // KDC bisa melihat semua cabang, Store hanya cabangnya sendiri
  let queryPinjam = "";
  let paramsPinjam = [];

  if (cabang === "KDC") {
    queryPinjam = `
      SELECT COUNT(*) AS total 
      FROM tpeminjaman_hdr 
      WHERE pj_status_kembali = 'N' 
        AND DATEDIFF(NOW(), pj_tanggal) > 14
    `;
  } else {
    queryPinjam = `
      SELECT COUNT(*) AS total 
      FROM tpeminjaman_hdr 
      WHERE pj_cab = ? 
        AND pj_status_kembali = 'N' 
        AND DATEDIFF(NOW(), pj_tanggal) > 14
    `;
    paramsPinjam.push(cabang);
  }

  // 5. [BARU] Cek Memo Internal yang diupload hari ini
  const queryMemo = `
  SELECT 
    COUNT(*) AS total, 
    MAX(mi_date_upload) AS latest_date -- Ambil tanggal upload terakhir
  FROM tmemo_internal
`;

  // 6. [BARU] Cek Invoice Jatuh Tempo (Lewat TOP)
  let queryPiutangOverdue = "";
  let paramsPiutangOverdue = [];

  if (cabang === "KDC") {
    // Mode KDC: Sargable filter date + Batasan 6 bulan
    queryPiutangOverdue = `
      SELECT COUNT(*) AS total
      FROM (
        SELECT u.ph_nomor
        FROM tpiutang_hdr u
        JOIN tpiutang_dtl d ON u.ph_nomor = d.pd_ph_nomor
        WHERE u.ph_tanggal >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
          AND u.ph_tanggal < DATE_SUB(CURDATE(), INTERVAL u.ph_top DAY)
        GROUP BY u.ph_nomor
        HAVING SUM(d.pd_debet) - SUM(d.pd_kredit) > 100
      ) AS overdue_invoices
    `;
  } else {
    // Mode Cabang
    queryPiutangOverdue = `
      SELECT COUNT(*) AS total
      FROM (
        SELECT u.ph_nomor
        FROM tpiutang_hdr u
        JOIN tpiutang_dtl d ON u.ph_nomor = d.pd_ph_nomor
        WHERE u.ph_cab = ?
          AND u.ph_tanggal >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
          AND u.ph_tanggal < DATE_SUB(CURDATE(), INTERVAL u.ph_top DAY)
        GROUP BY u.ph_nomor
        HAVING SUM(d.pd_debet) - SUM(d.pd_kredit) > 100
      ) AS overdue_invoices
    `;
    paramsPiutangOverdue.push(cabang);
  }

  // Jalankan Query secara paralel
  const [rowsSj, rowsMutasi, rowsRetur, rowsPinjam, rowsMemo, rowsPiutang] =
    await Promise.all([
      pool.query(querySj, [cabang]),
      pool.query(queryMutasi, [cabang]),
      pool.query(queryRetur, paramsRetur),
      pool.query(queryPinjam, paramsPinjam),
      pool.query(queryMemo),
      pool.query(queryPiutangOverdue, paramsPiutangOverdue),
    ]);

  return {
    sj_pending: rowsSj[0][0].total || 0,
    mutasi_pending: rowsMutasi[0][0].total || 0,
    retur_pending: rowsRetur[0][0].total || 0,
    pinjam_overdue: rowsPinjam[0][0].total || 0,
    new_memo_count: rowsMemo[0][0].total || 0,
    latest_memo_date: rowsMemo[0][0].latest_date || null,
    piutang_overdue: rowsPiutang[0][0].total || 0,
  };
};

// Cabang yang tidak ikut dihitung di dashboard Stok Kosong & Fast Moving
// KON = Store Online, KF1 = Store Sale, K04 = Reszo
const STOK_KOSONG_EXCLUDE_CABANG = ["KON", "KF1", "K04"];
const STOK_KOSONG_EXCLUDE_CABANG_SQL = STOK_KOSONG_EXCLUDE_CABANG.map(
  (c) => `'${c}'`,
).join(", ");
// Kategori barang pesanan (tbarangdc.brg_ktgp) -> KONFIRMASI nilainya
const KATEGORI_PESANAN = "PESANAN";

const getStokKosongReguler = async (
  user,
  searchTerm = "",
  targetCabang = "",
  isExport = false,
  page = 1,
  limit = 50,
) => {
  // Jika user adalah KDC dan tidak ada target, paksa default jadi 'ALL'
  let branchToCheck =
    user.cabang === "KDC" ? targetCabang || "ALL" : user.cabang;

  const offset = (Math.max(1, parseInt(page)) - 1) * parseInt(limit);
  const limitClause = isExport ? "" : "LIMIT ? OFFSET ?";

  // OPTIMASI 1: Jangan gunakan LIKE '%...%' jika user tidak mengetik pencarian
  let searchCondition = "";
  let searchParams = [];
  if (searchTerm && searchTerm.trim() !== "") {
    // [FIX] Pecah jadi kata per kata, wajibkan SEMUA kata ketemu (posisi
    // bebas) di nama barang — toleran kalau AI menyusun kata kunci dengan
    // urutan sedikit beda dari urutan field asli, atau ada kata terlewat.
    const keywords = searchTerm.trim().split(/\s+/).filter(Boolean);
    const namaCondPerWord = keywords
      .map(
        () =>
          `TRIM(CONCAT(IFNULL(a.brg_jeniskaos,''), ' ', IFNULL(a.brg_tipe,''), ' ', IFNULL(a.brg_lengan,''), ' ', IFNULL(a.brg_jeniskain,''), ' ', IFNULL(a.brg_warna,''))) LIKE ?`,
      )
      .join(" AND ");

    searchCondition = `AND (
      (b.brgd_kode LIKE ? OR b.brgd_barcode LIKE ?)
      OR (${namaCondPerWord})
    )`;
    const exactPattern = `%${searchTerm.trim()}%`;
    const wordPatterns = keywords.map((k) => `%${k}%`);
    searchParams = [exactPattern, exactPattern, ...wordPatterns];
  }

  let query = "";
  let finalParams = [];

  if (branchToCheck === "ALL") {
    // --- MODE PECAH PER TOKO (ALL) ---
    query = `
      WITH ActiveStores AS (
          SELECT gdg_kode, gdg_nama FROM tgudang
          WHERE gdg_dc = 0 AND gdg_kode NOT IN (${STOK_KOSONG_EXCLUDE_CABANG_SQL})
      ),
      MasterItems AS (
          SELECT 
              b.brgd_kode AS kode,
              b.brgd_barcode AS barcode,
              TRIM(CONCAT(IFNULL(a.brg_jeniskaos,''), ' ', IFNULL(a.brg_tipe,''), ' ', IFNULL(a.brg_lengan,''), ' ', IFNULL(a.brg_jeniskain,''), ' ', IFNULL(a.brg_warna,''))) AS nama_barang,
              b.brgd_ukuran AS ukuran
          FROM tbarangdc a
          JOIN tbarangdc_dtl b ON a.brg_kode = b.brgd_kode
          WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y' AND a.brg_ktgp = 'REGULER'
            AND b.brgd_ukuran IN ('S', 'M', 'L', 'XL', '2XL')
            ${searchCondition}
      ),
      -- OPTIMASI 2: Hitung Total Stok ke dalam tabel virtual terlebih dahulu
      AggregatedStock AS (
          SELECT mst_cab, mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS stok_akhir
          FROM tmasterstok
          WHERE mst_aktif = 'Y' AND mst_cab IN (SELECT gdg_kode FROM ActiveStores)
          GROUP BY mst_cab, mst_brg_kode, mst_ukuran
      )
      SELECT 
          s.gdg_nama AS nama_cabang,
          mi.kode,
          mi.barcode,
          mi.nama_barang,
          mi.ukuran,
          IFNULL(agg.stok_akhir, 0) AS stok_akhir
      FROM ActiveStores s
      CROSS JOIN MasterItems mi 
      LEFT JOIN AggregatedStock agg ON mi.kode = agg.mst_brg_kode 
          AND mi.ukuran = agg.mst_ukuran 
          AND s.gdg_kode = agg.mst_cab
      WHERE IFNULL(agg.stok_akhir, 0) <= 0
      ORDER BY mi.nama_barang, mi.ukuran, s.gdg_kode
      ${limitClause};
    `;
    finalParams = [...searchParams];
  } else {
    // --- MODE SINGLE CABANG ---
    query = `
      WITH TargetStore AS (
          SELECT gdg_kode, gdg_nama FROM tgudang
          WHERE gdg_kode = ? AND gdg_dc = 0 AND gdg_kode NOT IN (${STOK_KOSONG_EXCLUDE_CABANG_SQL})
      ),
      MasterItems AS (
          SELECT 
              b.brgd_kode AS kode,
              b.brgd_barcode AS barcode,
              TRIM(CONCAT(IFNULL(a.brg_jeniskaos,''), ' ', IFNULL(a.brg_tipe,''), ' ', IFNULL(a.brg_lengan,''), ' ', IFNULL(a.brg_jeniskain,''), ' ', IFNULL(a.brg_warna,''))) AS nama_barang,
              b.brgd_ukuran AS ukuran
          FROM tbarangdc a
          JOIN tbarangdc_dtl b ON a.brg_kode = b.brgd_kode
          WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y' AND a.brg_ktgp = 'REGULER'
            AND b.brgd_ukuran IN ('S', 'M', 'L', 'XL', '2XL')
            ${searchCondition}
      ),
      -- OPTIMASI 2: Hitung Total Stok ke dalam tabel virtual terlebih dahulu (Khusus 1 Cabang)
      AggregatedStock AS (
          SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) AS stok_akhir
          FROM tmasterstok
          WHERE mst_aktif = 'Y' AND mst_cab = ?
          GROUP BY mst_brg_kode, mst_ukuran
      )
      SELECT 
          (SELECT gdg_nama FROM TargetStore) AS nama_cabang,
          mi.kode,
          mi.barcode,
          mi.nama_barang,
          mi.ukuran,
          IFNULL(agg.stok_akhir, 0) AS stok_akhir
      FROM MasterItems mi
      LEFT JOIN AggregatedStock agg ON mi.kode = agg.mst_brg_kode 
          AND mi.ukuran = agg.mst_ukuran 
      WHERE IFNULL(agg.stok_akhir, 0) <= 0
      ORDER BY mi.nama_barang, mi.ukuran
      ${limitClause};
    `;
    finalParams = [branchToCheck, ...searchParams, branchToCheck];
  }

  // Jika bukan export, masukkan parameter limit & offset ke SQL
  if (!isExport) {
    finalParams.push(parseInt(limit), parseInt(offset));
  }

  const [allRows] = await pool.query(query, finalParams);
  return { data: allRows, totalCount: allRows.length };
};

const getParetoStockHealth = async (req, res) => {
  const { gudang } = req.query;
  const connection = await pool.getConnection();

  try {
    const now = new Date();
    const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
    const startDateStr = firstDay.toISOString().split("T")[0];

    // Cek apakah request datang untuk KDC
    const isPusat = gudang === "KDC";

    let stokFilter = "";
    let salesFilter = "";
    let bufferFilter = "";
    let params = [startDateStr];

    if (isPusat) {
      // Jika KDC: Pareto dari Global Sales, Buffer dari Total Seluruh Toko, Stok dari KDC
      salesFilter = "";
      stokFilter = "AND m.mst_cab = 'KDC'";
      bufferFilter = "IN (SELECT gdg_kode FROM tgudang WHERE gdg_dc = 0)";
    } else {
      // Jika Toko: Sales, Buffer, dan Stok murni milik toko tersebut
      salesFilter = "AND h.inv_cab = ?";
      stokFilter = "AND m.mst_cab = ?";
      bufferFilter = "= ?";
      params.push(gudang); // Untuk Sales
    }

    // Tambah parameter untuk filter Buffer dan Stok (jika bukan KDC)
    if (!isPusat) params.push(gudang);
    if (!isPusat) params.push(gudang);

    const query = `
      SELECT 
        SUM(IFNULL(s.stok, 0)) AS total_actual_stock,
        SUM(IFNULL(buf.total_buffer, 0)) AS base_buffer_pareto,
        COUNT(DISTINCT a.brg_kode) AS count_pareto_sku,
        (SELECT COUNT(gdg_kode) FROM tgudang WHERE gdg_dc = 0) AS active_store_count
      FROM tbarangdc a
      
      -- Filter Pareto / Demand (Barang Laku Bulan Ini)
      INNER JOIN (
          SELECT DISTINCT d.invd_kode, d.invd_ukuran
          FROM tinv_dtl d
          JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
          WHERE h.inv_sts_pro = 0 
            AND h.inv_tanggal >= ? 
            ${salesFilter} 
      ) pareto ON a.brg_kode = pareto.invd_kode

      -- Hitung Target Buffer Masing-Masing Cabang
      LEFT JOIN (
          SELECT brgd_kode, brgd_ukuran, SUM(brgd_min) as total_buffer
          FROM tbarangdc_dtl2
          WHERE brgd_min > 0 AND brgd_cab ${bufferFilter}
          GROUP BY brgd_kode, brgd_ukuran
      ) buf ON a.brg_kode = buf.brgd_kode AND pareto.invd_ukuran = buf.brgd_ukuran

      -- Hitung Stok Fisik Murni
      LEFT JOIN (
          SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) as stok
          FROM tmasterstok m WHERE m.mst_aktif = 'Y' ${stokFilter}
          GROUP BY mst_brg_kode, mst_ukuran
      ) s ON a.brg_kode = s.mst_brg_kode AND pareto.invd_ukuran = s.mst_ukuran

      -- Jangan hitung barang yang bersifat cetak langsung/Jasa
      WHERE a.brg_aktif = 0 
        AND a.brg_logstok = 'Y'
        AND a.brg_warna NOT LIKE '%STICKER%'
        AND a.brg_warna NOT LIKE '%STIKER%'
        AND a.brg_jeniskaos NOT LIKE '%DTF%'
        AND a.brg_kode NOT LIKE 'JASA%';
    `;

    const [rows] = await connection.query(query, params);
    const result = rows[0];

    const actual = Number(result.total_actual_stock) || 0;
    // Karena buf.total_buffer sudah merupakan SUM dari semua cabang (saat isPusat),
    // kita tidak perlu lagi mengalikannya dengan storeCount.
    const finalTargetBuffer = Number(result.base_buffer_pareto) || 0;
    const count = Number(result.count_pareto_sku) || 0;
    const storeCount = Number(result.active_store_count) || 1;

    let healthScore = 0;
    if (finalTargetBuffer > 0) {
      healthScore = (actual / finalTargetBuffer) * 100;
    } else if (actual > 0) {
      healthScore = 100;
    }

    res.json({
      score: healthScore.toFixed(1),
      actual_stock: actual,
      buffer_stock: finalTargetBuffer,
      sku_count: count,
      is_pusat: isPusat,
      store_count: storeCount,
    });
  } catch (error) {
    console.error("Error getParetoStockHealth:", error);
    res.status(500).json({ message: "Terjadi kesalahan." });
  } finally {
    connection.release();
  }
};

const getParetoDetails = async (req, res) => {
  const { gudang } = req.query;
  const connection = await pool.getConnection();

  try {
    const now = new Date();
    const firstDay = new Date(now.getFullYear(), now.getMonth(), 1);
    const startDateStr = firstDay.toISOString().split("T")[0];

    const isPusat = gudang === "KDC";

    let stokFilter = "";
    let salesFilter = "";
    let bufferFilter = "";
    let params = [startDateStr];

    if (isPusat) {
      salesFilter = "";
      stokFilter = "AND m.mst_cab = 'KDC'";
      bufferFilter = "IN (SELECT gdg_kode FROM tgudang WHERE gdg_dc = 0)";
    } else {
      salesFilter = "AND h.inv_cab = ?";
      stokFilter = "AND m.mst_cab = ?";
      bufferFilter = "= ?";
      params.push(gudang);
    }

    if (!isPusat) params.push(gudang);
    if (!isPusat) params.push(gudang);

    // 1. QUERY UTAMA: List Barang Pareto
    const queryItems = `
      SELECT 
        a.brg_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        pareto.invd_ukuran AS ukuran,
        IFNULL(s.stok, 0) AS stok_aktual,
        IFNULL(buf.total_buffer, 0) AS buffer_base,
        pareto.qty_sold AS penjualan_bulan_ini
      FROM tbarangdc a
      INNER JOIN (
          SELECT d.invd_kode, d.invd_ukuran, SUM(d.invd_jumlah) as qty_sold
          FROM tinv_dtl d
          JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
          WHERE h.inv_sts_pro = 0 AND h.inv_tanggal >= ? ${salesFilter}
          GROUP BY d.invd_kode, d.invd_ukuran
      ) pareto ON a.brg_kode = pareto.invd_kode
      LEFT JOIN (
          SELECT brgd_kode, brgd_ukuran, SUM(brgd_min) as total_buffer
          FROM tbarangdc_dtl2
          WHERE brgd_min > 0 AND brgd_cab ${bufferFilter}
          GROUP BY brgd_kode, brgd_ukuran
      ) buf ON a.brg_kode = buf.brgd_kode AND pareto.invd_ukuran = buf.brgd_ukuran
      LEFT JOIN (
          SELECT mst_brg_kode, mst_ukuran, SUM(mst_stok_in - mst_stok_out) as stok
          FROM tmasterstok m WHERE m.mst_aktif = 'Y' ${stokFilter}
          GROUP BY mst_brg_kode, mst_ukuran
      ) s ON a.brg_kode = s.mst_brg_kode AND pareto.invd_ukuran = s.mst_ukuran
      WHERE a.brg_aktif = 0 
        AND a.brg_logstok = 'Y'
        AND a.brg_warna NOT LIKE '%STICKER%'
        AND a.brg_warna NOT LIKE '%STIKER%'
        AND a.brg_jeniskaos NOT LIKE '%DTF%'
        AND a.brg_kode NOT LIKE 'JASA%'
      ORDER BY pareto.qty_sold DESC;
    `;

    const [items] = await connection.query(queryItems, params);

    // 2. QUERY TAMBAHAN: Detail Stok & Buffer Per Cabang (Untuk Expanded KDC)
    let branchDetails = [];
    if (items.length > 0 && isPusat) {
      const queryBreakdown = `
          SELECT 
            m.mst_cab AS cabang_kode,
            g.gdg_nama AS cabang_nama,
            m.mst_brg_kode AS kode,
            m.mst_ukuran AS ukuran,
            SUM(m.mst_stok_in - m.mst_stok_out) AS stok,
            IFNULL(b2.brgd_min, 0) AS target_toko
          FROM tmasterstok m
          LEFT JOIN tgudang g ON m.mst_cab = g.gdg_kode
          LEFT JOIN tbarangdc_dtl2 b2 ON b2.brgd_kode = m.mst_brg_kode 
               AND b2.brgd_ukuran = m.mst_ukuran AND b2.brgd_cab = m.mst_cab
          WHERE m.mst_aktif = 'Y' AND g.gdg_dc = 0
          GROUP BY m.mst_cab, m.mst_brg_kode, m.mst_ukuran, g.gdg_nama, b2.brgd_min
       `;
      const [details] = await connection.query(queryBreakdown);
      branchDetails = details;
    }

    // 3. Gabungkan Data (Merge)
    const result = items.map((row, index) => {
      const target = row.buffer_base; // Sudah utuh (total sum)

      let status = "AMAN";
      let color = "success";
      if (target > 0) {
        const ratio = (row.stok_aktual / target) * 100;
        if (ratio < 100) {
          status = "KRITIS";
          color = "error";
        } else if (ratio > 300) {
          status = "OVER";
          color = "warning";
        }
      } else if (row.stok_aktual <= 0) {
        status = "KRITIS";
        color = "error";
      }

      // Rincian cabang
      const itemBranches = isPusat
        ? branchDetails
            .filter((d) => d.kode === row.kode && d.ukuran === row.ukuran)
            .map((b) => ({
              nama: b.cabang_nama,
              stok: Number(b.stok),
              target_toko: Number(b.target_toko),
              status:
                Number(b.stok) < Number(b.target_toko)
                  ? "KRITIS"
                  : Number(b.stok) > Number(b.target_toko) * 3
                    ? "OVER"
                    : "AMAN",
            }))
        : [];

      // Sort yang kritis ke atas
      itemBranches.sort((a, b) => (a.status === "KRITIS" ? -1 : 1));

      return {
        rank: index + 1,
        kode: row.kode,
        nama: row.nama,
        ukuran: row.ukuran,
        stok: Number(row.stok_aktual),
        target: target,
        sales: Number(row.penjualan_bulan_ini),
        status,
        color,
        branches: itemBranches,
      };
    });

    res.json(result);
  } catch (error) {
    console.error("Error getParetoDetails:", error);
    res.status(500).json({ message: "Gagal mengambil detail pareto" });
  } finally {
    connection.release();
  }
};

// Fungsi mengambil jadwal kirim
const getShipmentSchedules = async (user) => {
  let branchFilter = "";
  let params = [];

  // Jika user Toko, hanya lihat jadwal untuk cabangnya sendiri
  if (user.cabang !== "KDC") {
    branchFilter = "WHERE j.cabang_tujuan = ?";
    params.push(user.cabang);
  }

  const query = `
        SELECT 
            j.id, 
            j.tanggal_kirim, 
            j.cabang_tujuan, 
            g.gdg_nama AS nama_cabang, 
            j.no_sj, 
            j.status, 
            j.keterangan 
        FROM tdashboard_jadwal_kirim j
        LEFT JOIN tgudang g ON j.cabang_tujuan = g.gdg_kode
        ${branchFilter}
        ORDER BY j.tanggal_kirim DESC, j.id DESC
        LIMIT 20;
    `;
  const [rows] = await pool.query(query, params);
  return rows;
};

// Fungsi menyimpan jadwal (Khusus KDC)
const saveShipmentSchedule = async (payload, user) => {
  const { tanggal_kirim, cabang_tujuan, keterangan, status } = payload;

  if (!tanggal_kirim || !cabang_tujuan) {
    throw new Error("Data tidak lengkap");
  }

  // Kita hapus created_at dari query karena DB akan mengisinya otomatis
  const query = `
        INSERT INTO tdashboard_jadwal_kirim 
        (tanggal_kirim, cabang_tujuan, keterangan, status, user_create)
        VALUES (?, ?, ?, ?, ?)
    `;

  const [result] = await pool.query(query, [
    tanggal_kirim,
    cabang_tujuan,
    keterangan || "",
    status || "Antri",
    user.kode, // Pastikan user.kode ini berisi username/id user
  ]);

  return { id: result.insertId, message: "Jadwal berhasil disimpan" };
};

const updateShipmentStatus = async (id, status) => {
  const query = `UPDATE tdashboard_jadwal_kirim SET status = ? WHERE id = ?`;
  await pool.query(query, [status, id]);
  return { message: "Status jadwal berhasil diperbarui" };
};

const getMasterJadwalRutin = async () => {
  const query = `SELECT * FROM tmaster_jadwal_rutin ORDER BY cabang_kode`;
  const [rows] = await pool.query(query);
  return rows;
};

const getCashflowSummary = async (user, targetDate = null) => {
  let finalDate =
    targetDate && targetDate !== "undefined" && targetDate !== ""
      ? targetDate
      : format(subDays(new Date(), 1), "yyyy-MM-dd");

  // Filter cabang
  let branchFilterInv =
    user.cabang !== "KDC"
      ? "AND LEFT(h.inv_nomor, 3) = ?"
      : "AND LEFT(h.inv_nomor, 3) <> 'KDC'";

  // [PERBAIKAN KUNCI 1] Sesuaikan nama alias 'h' untuk tabel header Petty Cash
  let branchFilterPc =
    user.cabang !== "KDC" ? "AND h.pc_cab = ?" : "AND h.pc_cab <> 'KDC'";

  let params = [finalDate];
  if (user.cabang !== "KDC") params.push(user.cabang);

  // 1. Query Invoice (Omset, HPP, Laba Kotor, Kas Aktual, Transaksi)
  const invQuery = `
    SELECT 
      IFNULL(SUM(ROUND(x.nominal)), 0) AS omset,
      IFNULL(SUM(ROUND(x.hpp)), 0) AS hpp,
      IFNULL(SUM(ROUND(x.nominal - x.hpp)), 0) AS laba_kotor,
      IFNULL(SUM(x.kas_masuk), 0) AS kas_aktual,
      COUNT(x.inv_nomor) AS jml_transaksi
    FROM (
      SELECT 
        h.inv_nomor,
        (
          SELECT (SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) - hh.inv_disc + (hh.inv_ppn / 100 * (SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) - hh.inv_disc)))
          FROM tinv_dtl dd LEFT JOIN tinv_hdr hh ON hh.inv_nomor = dd.invd_inv_nomor
          WHERE hh.inv_nomor = h.inv_nomor
        ) AS nominal,
        (
          SELECT SUM(dd.invd_jumlah * dd.invd_hpp)
          FROM tinv_dtl dd LEFT JOIN tinv_hdr hh ON hh.inv_nomor = dd.invd_inv_nomor
          WHERE hh.inv_nomor = h.inv_nomor
        ) AS hpp,
        -- Kas Masuk Riil: Tunai + Card/Transfer + DP (Tidak termasuk Piutang Murni)
        (h.inv_rptunai + h.inv_rpcard + h.inv_dp) AS kas_masuk
      FROM tinv_hdr h
      WHERE h.inv_sts_pro = 0 AND h.inv_tanggal = ? ${branchFilterInv}
    ) AS x
  `;
  const [invRows] = await pool.query(invQuery, params);

  // ========================================================================
  // [PERBAIKAN KUNCI 2] Query Petty Cash Akurat Harian
  // Kita jumlahkan dari tabel Detail (pcd_nominal) berdasarkan tanggal notanya
  // ========================================================================
  const pcQuery = `
    SELECT IFNULL(SUM(d.pcd_nominal), 0) AS pengeluaran 
    FROM tpettycash_dtl d
    INNER JOIN tpettycash_hdr h ON h.pc_nomor = d.pcd_nomor
    WHERE h.pc_status NOT IN ('REJECTED') 
      AND DATE(d.pcd_tanggal) = DATE(?) 
      ${branchFilterPc}
  `;
  const [pcRows] = await pool.query(pcQuery, params);

  const omset = Number(invRows[0].omset);
  const hpp = Number(invRows[0].hpp);
  const labaKotor = Number(invRows[0].laba_kotor);
  const kasAktual = Number(invRows[0].kas_aktual);
  const jmlTransaksi = Number(invRows[0].jml_transaksi);

  // Ambil total pengeluaran dari detail nota harian
  const pengeluaran = Number(pcRows[0].pengeluaran);

  // 3. Kalkulasi Business Intelligenconst sqlinsertce
  const labaBersih = labaKotor - pengeluaran;
  const margin = omset > 0 ? (labaKotor / omset) * 100 : 0;
  const basketSize = jmlTransaksi > 0 ? omset / jmlTransaksi : 0;

  return {
    omset,
    hpp,
    labaKotor,
    margin: Number(margin.toFixed(2)),
    pengeluaran,
    labaBersih,
    kasAktual,
    jmlTransaksi,
    basketSize: Math.round(basketSize),
  };
};

/**
 * Mengambil informasi spesifik cabang (Place ID Google Maps)
 */
const getBranchInfo = async (cabang) => {
  const query = `
    SELECT gdg_kode, gdg_nama, gdg_inv_nama, gdg_place_id, gdg_lat, gdg_long
    FROM tgudang 
    WHERE gdg_kode = ?
  `;

  const [rows] = await pool.query(query, [cabang]);
  return (
    rows[0] || {
      gdg_nama: null,
      gdg_inv_nama: null,
      gdg_place_id: null,
      gdg_lat: null,
      gdg_long: null,
    }
  );
};

// --- JADWAL BORDIR ---
const getBordirSchedules = async (filters = {}) => {
  const startDate =
    filters.startDate || format(subDays(new Date(), 7), "yyyy-MM-dd");
  const endDate = filters.endDate || format(new Date(), "yyyy-MM-dd");

  const query = `
    SELECT 
      h.sd_nomor    AS so_nomor,
      h.sd_tanggal  AS tanggal_so,
      h.sd_nama     AS customer,

      IFNULL((
        SELECT SUM(d.sdd_jumlah) 
        FROM tsodtf_dtl d 
        WHERE d.sdd_nomor = h.sd_nomor
      ), 0) AS jumlah_kaos,

      -- Qty sudah diterima workshop
      -- mw_so_dtf di tmutasi_workshop_hdr berisi nomor SO DTF (bisa multiple, pisah koma)
      -- Cari MWK yang mw_so_dtf mengandung nomor SO DTF ini,
      -- lalu cek apakah sudah ada penerimaan (mw_noterima terisi)
      IFNULL((
        SELECT SUM(wd.mwtd_jumlah)
        FROM tmutasi_workshop_hdr mwh
        JOIN tmwt_hdr twh ON twh.mwt_nokirim = mwh.mw_nomor
        JOIN tmwt_dtl wd  ON wd.mwtd_nomor   = twh.mwt_nomor
        WHERE FIND_IN_SET(h.sd_nomor, REPLACE(mwh.mw_so_dtf, ' ', ''))
          AND mwh.mw_noterima IS NOT NULL
          AND mwh.mw_noterima <> ''
      ), 0) AS masuk_workshop,

      b.tgl_pengerjaan,
      b.deadline,
      CASE 
        WHEN EXISTS (SELECT 1 FROM tdtf WHERE sodtf = h.sd_nomor) THEN 'Ready'
        ELSE IFNULL(b.status, 'Antri') 
      END AS status,
      b.alasan_pending
    FROM tsodtf_hdr h
    LEFT JOIN tdashboard_bordir b ON h.sd_nomor = b.so_nomor
    WHERE h.sd_nomor LIKE '%.BR.%'
      AND h.sd_tanggal BETWEEN ? AND ?
    ORDER BY h.sd_tanggal DESC, h.sd_nomor DESC
  `;

  const [rows] = await pool.query(query, [startDate, endDate]);
  return rows;
};

const updateBordirSchedule = async (payload, user) => {
  const { so_nomor, tgl_pengerjaan, deadline, status, alasan_pending } =
    payload;

  // Pastikan status yang dikirim bukan 'Ready' (karena Ready otomatis dari LHK)
  const finalStatus = status === "Ready" ? "Antri" : status || "Antri";

  const query = `
    INSERT INTO tdashboard_bordir (so_nomor, tgl_pengerjaan, deadline, status, alasan_pending, updated_by, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NOW())
    ON DUPLICATE KEY UPDATE
      tgl_pengerjaan = VALUES(tgl_pengerjaan),
      deadline = VALUES(deadline),
      status = VALUES(status),
      alasan_pending = VALUES(alasan_pending),
      updated_by = VALUES(updated_by),
      updated_at = NOW()
  `;

  await pool.query(query, [
    so_nomor,
    tgl_pengerjaan || null,
    deadline || null,
    finalStatus,
    alasan_pending || "",
    user.kode,
  ]);

  return { message: "Status antrian bordir berhasil diperbarui." };
};

// =========================================================================
// FITUR 1: Analitik Penjualan Rendah (< 20 pcs) PER STORE
// =========================================================================
const getLowStockSales = async (user, filters = {}) => {
  const { period = "3m", cabang = "ALL", isExport = false } = filters;

  let startDate;
  const endDate = format(new Date(), "yyyy-MM-dd");

  switch (period) {
    case "6m":
      startDate = format(subMonths(new Date(), 6), "yyyy-MM-dd");
      break;
    case "1y":
      startDate = format(subYears(new Date(), 1), "yyyy-MM-dd");
      break;
    case "3m":
    default:
      startDate = format(subMonths(new Date(), 3), "yyyy-MM-dd");
      break;
  }

  let branchFilter = "";
  let params = [startDate, endDate];

  if (user.cabang !== "KDC") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
  }

  const limitClause = isExport ? "" : "LIMIT 50";

  // LOGIKA BARU:
  // 1. Hitung total terjual
  // 2. Filter HAVING total_terjual < 20
  // 3. ORDER ASC (dari yang paling kecil / ga laku)
  // 4. Subquery stok untuk nampilin stok saat ini (tanpa jadi patokan filter)

  const query = `
    SELECT 
        h.inv_cab AS cabang_kode,
        IFNULL(g.gdg_nama, h.inv_cab) AS cabang_nama,
        d.invd_kode AS kode,
        TRIM(CONCAT(IFNULL(a.brg_jeniskaos,''), " ", IFNULL(a.brg_tipe,''), " ", IFNULL(a.brg_lengan,''), " ", IFNULL(a.brg_jeniskain,''), " ", IFNULL(a.brg_warna,''))) AS nama,
        d.invd_ukuran AS ukuran,
        IFNULL((
            SELECT SUM(m.mst_stok_in - m.mst_stok_out) 
            FROM tmasterstok m 
            WHERE m.mst_aktif = 'Y' 
              AND m.mst_cab = h.inv_cab 
              AND m.mst_brg_kode = d.invd_kode 
              AND m.mst_ukuran = d.invd_ukuran
        ), 0) AS stok_sekarang,
        SUM(d.invd_jumlah) AS total_terjual
    FROM tinv_hdr h
    JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN tgudang g ON g.gdg_kode = h.inv_cab
    WHERE h.inv_sts_pro = 0 
      AND h.inv_tanggal BETWEEN ? AND ?
      -- Filter agar murni barang jualan (Singkirkan Jasa & Stiker)
      AND a.brg_ktgp NOT IN ('JASA', 'BONUS', 'TANPA KATEGORI')
      AND d.invd_kode NOT LIKE 'JASA%'
      AND a.brg_warna NOT LIKE '%STICKER%'
      AND a.brg_jeniskaos NOT LIKE '%STIKER%'
      ${branchFilter}
    GROUP BY h.inv_cab, cabang_nama, d.invd_kode, nama, d.invd_ukuran
    HAVING total_terjual < 20
    ORDER BY total_terjual ASC, nama ASC
    ${limitClause}
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

// =========================================================================
// FITUR BARU 2: Analitik Penjualan Barang Sesional (New Arrival) PER STORE
// =========================================================================
const getSeasonalSales = async (user, filters = {}) => {
  // [FIX] Tambahkan parameter page dan limit
  const {
    period = "1m",
    cabang = "ALL",
    isExport = false,
    page = 1,
    limit = 10,
  } = filters;

  let startDate;
  const endDate = format(new Date(), "yyyy-MM-dd");

  switch (period) {
    case "1w":
      startDate = format(subWeeks(new Date(), 1), "yyyy-MM-dd");
      break;
    case "2w":
      startDate = format(subWeeks(new Date(), 2), "yyyy-MM-dd");
      break;
    case "2m":
      startDate = format(subMonths(new Date(), 2), "yyyy-MM-dd");
      break;
    case "1m":
    default:
      startDate = format(subMonths(new Date(), 1), "yyyy-MM-dd");
      break;
  }

  let branchFilter = "";
  let params = [startDate, endDate];

  if (user.cabang !== "KDC") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
  }

  // [FIX PAGINATION] Logika perhitungan halaman
  const pageNum = Number(page) || 1;
  const limitNum = Number(limit) || 10;
  const offset = (pageNum - 1) * limitNum;

  const limitClause = isExport ? "" : `LIMIT ${limitNum} OFFSET ${offset}`;

  const query = `
    SELECT 
        h.inv_cab AS cabang_kode,
        IFNULL(g.gdg_nama, h.inv_cab) AS cabang_nama,
        d.invd_kode AS kode,
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        d.invd_ukuran AS ukuran,
        SUM(d.invd_jumlah) AS total_terjual
    FROM tinv_hdr h
    JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
    JOIN tbarangdc a ON a.brg_kode = d.invd_kode
    LEFT JOIN tgudang g ON g.gdg_kode = h.inv_cab
    WHERE h.inv_sts_pro = 0 
      AND h.inv_tanggal BETWEEN ? AND ?
      AND a.brg_ktgp IN ('SESIONAL', 'SESSIONAL')
      ${branchFilter}
    GROUP BY h.inv_cab, cabang_nama, d.invd_kode, nama, d.invd_ukuran
    ORDER BY total_terjual DESC
    ${limitClause}
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

/**
 * @description Mengambil agenda dateline SO dan rincian item custom (DTF)
 */
const getAgendaDateline = async (user) => {
  let filterSo = "AND h.so_cab = ?";
  let params = [user.cabang];

  if (user.cabang === "KDC") {
    filterSo = "";
    params = [];
  }

  let query = `
    SELECT 
        'SO' as tipe, 
        h.so_nomor as nomor, 
        DATE_FORMAT(h.so_dateline, '%Y-%m-%d') as dateline, 
        c.cus_nama as customer,
        
        0 AS is_completed,
        
        -- Cek scan ready
        IFNULL((
            SELECT IF(SUM(sod_jumlah) > 0 AND SUM(sod_scanned) >= SUM(sod_jumlah), 1, 0)
            FROM tso_dtl
            WHERE sod_so_nomor = h.so_nomor
        ), 0) AS is_scan_ready,

        -- Ambil rincian DTF
        GROUP_CONCAT(
            DISTINCT CASE 
                WHEN d.sod_custom_nama IS NOT NULL AND d.sod_custom_nama != '' THEN d.sod_custom_nama
                WHEN d.sod_sd_nomor IS NOT NULL AND d.sod_sd_nomor != '' THEN f.sd_nama
                ELSE NULL
            END 
            SEPARATOR ', '
        ) AS rincian_dtf

    FROM tso_hdr h 
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    LEFT JOIN tso_dtl d ON d.sod_so_nomor = h.so_nomor AND d.sod_custom = 'Y'
    LEFT JOIN tsodtf_hdr f ON f.sd_nomor = d.sod_sd_nomor

    WHERE h.so_close = 0 
      AND h.so_dateline IS NOT NULL 
      -- [SOLUSI 1] Batasi agenda maksimal 6 bulan terakhir agar tabel sementara sangat kecil
      AND h.so_dateline >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
      AND h.so_cab <> 'KPR'
      ${filterSo}
      AND NOT EXISTS (SELECT 1 FROM tinv_hdr WHERE inv_nomor_so = h.so_nomor AND inv_sts_pro = 0)
    
    GROUP BY h.so_nomor, h.so_dateline, c.cus_nama
  `;

  if (user.cabang === "KDC") {
    query += `
      UNION ALL
      SELECT 
        'SPK' as tipe,
        spk_nomor as nomor,
        DATE_FORMAT(spk_dateline, '%Y-%m-%d') as dateline,
        CONCAT('[', IFNULL(spk_cabkaos, 'UMUM'), '] ', spk_nama) as customer,
        
        -- [SOLUSI 2] Ganti menjadi 0 statis (karena sudah difilter di NOT EXISTS bawah)
        0 AS is_completed,
        
        0 AS is_scan_ready,
        
        CASE
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tstbj_dtl WHERE stbjd_spk_nomor = spk_nomor) THEN 'Dikirim ke DC (STBJ)'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmutasiproduksi_hdr WHERE mph_spk_nomor = spk_nomor AND mph_gdgasal = 'GP013') THEN 'Barang Jadi (Koli)'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmutasiproduksi_hdr WHERE mph_spk_nomor = spk_nomor AND mph_gdgasal = 'GP004') THEN 'Proses Lipat'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmutasiproduksi_hdr WHERE mph_spk_nomor = spk_nomor AND mph_gdgasal = 'GP003') THEN 'Proses Jahit'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmutasiproduksi_hdr WHERE mph_spk_nomor = spk_nomor AND mph_gdgasal = 'GP002') THEN 'Proses Cetak'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmutasiproduksi_hdr WHERE mph_spk_nomor = spk_nomor AND mph_gdgasal = 'GP001') THEN 'Proses Potong'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tproduksiminta_hdr WHERE promin_spk_nomor = spk_nomor) THEN 'Bahan Dikeluarkan'
            WHEN EXISTS(SELECT 1 FROM kencanaprint.tmintabahan_hdr WHERE min_spk_nomor = spk_nomor) THEN 'Permintaan Bahan'
            ELSE 'Menunggu Produksi'
        END AS rincian_dtf
      FROM kencanaprint.tspk
      WHERE spk_divisi = 3 
        AND spk_close = 0 
        AND spk_dateline IS NOT NULL 
        -- [SOLUSI 1] Batasi agenda maksimal 6 bulan terakhir
        AND spk_dateline >= DATE_SUB(CURDATE(), INTERVAL 6 MONTH)
        AND NOT EXISTS (SELECT 1 FROM tdc_stbj_dtl WHERE tsd_spk_nomor = spk_nomor)
    `;
  }

  // [SOLUSI 3] Bungkus query UNION sebelum di-ORDER BY
  // agar MySQL menyusun tabel sementara secara optimal
  const finalQuery = `
    SELECT * FROM (
      ${query}
    ) AS final_agenda
    ORDER BY dateline ASC
  `;

  const [rows] = await pool.query(finalQuery, params);
  return rows;
};

const getDeadStockSummary = async (user, filters = {}) => {
  const { cabang = "ALL" } = filters;

  let branchFilter = "";
  let params = [];

  if (user.cabang !== "KDC") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(cabang);
  }

  // Ambil data stok dengan usia (dari last terima STBJ — prioritas global per
  // SKU, sama seperti laporan dead stock; SJ toko sebagai fallback)
  const query = `
    SELECT 
      IFNULL(
        FLOOR(DATEDIFF(CURDATE(), b_stbj.last_tstbj) / 30),
        IFNULL(
          FLOOR(DATEDIFF(CURDATE(), b_sj.last_tstbj) / 30),
          IFNULL(FLOOR(DATEDIFF(CURDATE(), a.date_create) / 30), 999)
        )
      ) AS umur_bulan,
      SUM(x.stok) AS stok,
      SUM(x.stok * IFNULL(dtl.brgd_hpp, 0)) AS nilai
    FROM (
      SELECT mst_brg_kode, mst_ukuran, mst_cab,
        SUM(mst_stok_in - mst_stok_out) AS stok
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif 
        FROM tmasterstok
        UNION ALL
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif 
        FROM tmasterstokso
      ) m
      WHERE m.mst_aktif = 'Y' ${branchFilter}
      GROUP BY mst_brg_kode, mst_ukuran, mst_cab
      HAVING stok > 0
    ) x
    LEFT JOIN tbarangdc a ON a.brg_kode = x.mst_brg_kode
    LEFT JOIN tbarangdc_dtl dtl ON dtl.brgd_kode = x.mst_brg_kode 
      AND dtl.brgd_ukuran = x.mst_ukuran
    -- Sumber UTAMA (semua cabang): STBJ terakhir untuk SKU ini, global
    -- (bukan per cabang) — STBJ hanya terjadi di KDC saat produksi masuk
    LEFT JOIN (
      SELECT tsd_kode AS kode, tsd_ukuran AS ukuran,
            MAX(ts_tanggal) AS last_tstbj
      FROM tdc_stbj_hdr
      INNER JOIN tdc_stbj_dtl ON tsd_nomor = ts_nomor
      GROUP BY 1, 2
    ) b_stbj ON b_stbj.kode = x.mst_brg_kode
      AND b_stbj.ukuran = x.mst_ukuran
    -- Sumber FALLBACK (khusus toko): dipakai hanya kalau SKU ini belum
    -- pernah punya catatan STBJ sama sekali
    LEFT JOIN (
      SELECT LEFT(tjd_nomor, 3) AS cab, 
            tjd_kode AS kode, 
            tjd_ukuran AS ukuran,
            MAX(tj_tanggal) AS last_tstbj
      FROM ttrm_sj_hdr
      INNER JOIN ttrm_sj_dtl ON tjd_nomor = tj_nomor
      GROUP BY 1, 2, 3
    ) b_sj ON b_sj.cab = x.mst_cab
      AND b_sj.kode = x.mst_brg_kode
      AND b_sj.ukuran = x.mst_ukuran
    WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y'
      AND a.brg_warna NOT LIKE '%STICKER%'
      AND a.brg_warna NOT LIKE '%STIKER%'
      AND a.brg_warna NOT LIKE '%DTF%'
      AND a.brg_kode NOT LIKE 'JASA%'
    GROUP BY umur_bulan
  `;

  const [rows] = await pool.query(query, params);

  // Klasifikasi ke 4 tier
  const result = {
    fm: 0,
    std: 0,
    sm: 0,
    ds: 0,
    nilaiFm: 0,
    nilaiStd: 0,
    nilaySm: 0,
    nilaiDs: 0,
    total: 0,
    nilaiTotal: 0,
  };

  rows.forEach((r) => {
    const bln = Number(r.umur_bulan);
    const stok = Number(r.stok);
    const nilai = Number(r.nilai);
    result.total += stok;
    result.nilaiTotal += nilai;
    if (bln <= 6) {
      result.fm += stok;
      result.nilaiFm += nilai;
    } else if (bln <= 18) {
      result.std += stok;
      result.nilaiStd += nilai;
    } else if (bln <= 36) {
      result.sm += stok;
      result.nilaySm += nilai;
    } else {
      result.ds += stok;
      result.nilaiDs += nilai;
    }
  });

  return result;
};

const getDeadStockChart = async (user, filters = {}) => {
  const { cabang = "ALL" } = filters;

  let branchFilter = "";
  let params = [];

  if (user.cabang !== "KDC") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(cabang);
  }

  const query = `
    SELECT 
      kategori,
      SUM(CASE WHEN umur_bulan <= 6  THEN stok ELSE 0 END) AS fm,
      SUM(CASE WHEN umur_bulan > 6  AND umur_bulan <= 18 THEN stok ELSE 0 END) AS std,
      SUM(CASE WHEN umur_bulan > 18 AND umur_bulan <= 36 THEN stok ELSE 0 END) AS sm,
      SUM(CASE WHEN umur_bulan > 36 THEN stok ELSE 0 END) AS ds
    FROM (
      SELECT
        IFNULL(NULLIF(TRIM(a.brg_jeniskain), ''), 'LAIN-LAIN') AS kategori,
        IFNULL(
          FLOOR(DATEDIFF(CURDATE(), b_stbj.last_tstbj) / 30),
          IFNULL(
            FLOOR(DATEDIFF(CURDATE(), b_sj.last_tstbj) / 30),
            IFNULL(FLOOR(DATEDIFF(CURDATE(), a.date_create) / 30), 999)
          )
        ) AS umur_bulan,
        x.stok
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_cab,
          SUM(mst_stok_in - mst_stok_out) AS stok
        FROM (
          SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif 
          FROM tmasterstok
          UNION ALL
          SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif 
          FROM tmasterstokso
        ) m
        WHERE m.mst_aktif = 'Y' ${branchFilter}
        GROUP BY mst_brg_kode, mst_ukuran, mst_cab
        HAVING SUM(mst_stok_in - mst_stok_out) > 0
      ) x
      LEFT JOIN tbarangdc a ON a.brg_kode = x.mst_brg_kode
      LEFT JOIN (
        SELECT tsd_kode AS kode, tsd_ukuran AS ukuran,
              MAX(ts_tanggal) AS last_tstbj
        FROM tdc_stbj_hdr
        INNER JOIN tdc_stbj_dtl ON tsd_nomor = ts_nomor
        GROUP BY 1, 2
      ) b_stbj ON b_stbj.kode = x.mst_brg_kode
        AND b_stbj.ukuran = x.mst_ukuran
      LEFT JOIN (
        SELECT LEFT(tjd_nomor, 3) AS cab, 
              tjd_kode AS kode, 
              tjd_ukuran AS ukuran,
              MAX(tj_tanggal) AS last_tstbj
        FROM ttrm_sj_hdr
        INNER JOIN ttrm_sj_dtl ON tjd_nomor = tj_nomor
        GROUP BY 1, 2, 3
      ) b_sj ON b_sj.cab = x.mst_cab
        AND b_sj.kode = x.mst_brg_kode
        AND b_sj.ukuran = x.mst_ukuran
      WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y'
        AND a.brg_warna NOT LIKE '%STICKER%'
        AND a.brg_warna NOT LIKE '%STIKER%'
        AND a.brg_warna NOT LIKE '%DTF%'
        AND a.brg_kode NOT LIKE 'JASA%'
    ) base
    GROUP BY kategori
    ORDER BY SUM(stok) DESC
    LIMIT 10
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDeadStockSalesPie = async (user, filters = {}) => {
  const { cabang = "ALL" } = filters;

  let branchFilter = "";
  let salesBranchFilter = "";
  let params = [];
  let salesParams = [];

  if (user.cabang !== "KDC") {
    branchFilter = "AND m.mst_cab = ?";
    salesBranchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
    salesParams.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND m.mst_cab = ?";
    salesBranchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
    salesParams.push(cabang);
  }

  const query = `
    SELECT
      SUM(CASE WHEN sls.total_terjual > 0 THEN x.stok ELSE 0 END) AS stok_terjual,
      SUM(CASE WHEN sls.total_terjual IS NULL OR sls.total_terjual = 0 THEN x.stok ELSE 0 END) AS stok_tidak_terjual,
      SUM(CASE WHEN sls.total_terjual > 0 THEN sls.total_terjual ELSE 0 END) AS qty_terjual,
      COUNT(DISTINCT CASE WHEN sls.total_terjual > 0 THEN CONCAT(x.mst_brg_kode, '-', x.mst_ukuran) END) AS sku_bergerak,
      COUNT(DISTINCT CONCAT(x.mst_brg_kode, '-', x.mst_ukuran)) AS sku_total
    FROM (
      SELECT mst_brg_kode, mst_ukuran, mst_cab,
        SUM(mst_stok_in - mst_stok_out) AS stok
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstok
        UNION ALL
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstokso
      ) m
      WHERE m.mst_aktif = 'Y' ${branchFilter}
      GROUP BY mst_brg_kode, mst_ukuran, mst_cab
      HAVING SUM(mst_stok_in - mst_stok_out) > 0
    ) x
    LEFT JOIN tbarangdc a ON a.brg_kode = x.mst_brg_kode
    LEFT JOIN (
      SELECT tsd_kode AS kode, tsd_ukuran AS ukuran,
        MAX(ts_tanggal) AS last_tstbj
      FROM tdc_stbj_hdr
      INNER JOIN tdc_stbj_dtl ON tsd_nomor = ts_nomor
      GROUP BY 1, 2
    ) b_stbj ON b_stbj.kode = x.mst_brg_kode
      AND b_stbj.ukuran = x.mst_ukuran
    LEFT JOIN (
      SELECT LEFT(tjd_nomor, 3) AS cab, tjd_kode AS kode, tjd_ukuran AS ukuran,
        MAX(tj_tanggal) AS last_tstbj
      FROM ttrm_sj_hdr
      INNER JOIN ttrm_sj_dtl ON tjd_nomor = tj_nomor
      GROUP BY 1, 2, 3
    ) b_sj ON b_sj.cab = x.mst_cab
      AND b_sj.kode = x.mst_brg_kode
      AND b_sj.ukuran = x.mst_ukuran
    LEFT JOIN (
      SELECT d.invd_kode, d.invd_ukuran,
        SUM(d.invd_jumlah) AS total_terjual
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)
        ${salesBranchFilter}
      GROUP BY d.invd_kode, d.invd_ukuran
    ) sls ON sls.invd_kode = x.mst_brg_kode
      AND sls.invd_ukuran = x.mst_ukuran
    WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y'
      AND a.brg_warna NOT LIKE '%STICKER%'
      AND a.brg_warna NOT LIKE '%STIKER%'
      AND a.brg_warna NOT LIKE '%DTF%'
      AND IFNULL(
        FLOOR(DATEDIFF(CURDATE(), b_stbj.last_tstbj) / 30),
        IFNULL(FLOOR(DATEDIFF(CURDATE(), b_sj.last_tstbj) / 30), 999)
      ) > 36
  `;

  const allParams = [...params, ...salesParams];
  const [rows] = await pool.query(query, allParams);
  return rows[0] || {};
};

const getDeadStockSalesDetail = async (user, filters = {}) => {
  const { cabang = "ALL", tipe = "bergerak" } = filters;

  let branchFilter = "";
  let salesBranchFilter = "";
  let params = [];
  let salesParams = [];

  if (user.cabang !== "KDC") {
    branchFilter = "AND m.mst_cab = ?";
    salesBranchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
    salesParams.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND m.mst_cab = ?";
    salesBranchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
    salesParams.push(cabang);
  }

  const havingClause =
    tipe === "bergerak" ? "WHERE total_terjual > 0" : "WHERE total_terjual = 0";

  const query = `
  SELECT * FROM (
    SELECT
      x.mst_brg_kode AS kode,
      TRIM(CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna)) AS nama,
      x.mst_ukuran AS ukuran,
      a.brg_jeniskain AS jenis_kain,
      x.mst_cab AS cabang,
      x.stok,
      IFNULL(
        FLOOR(DATEDIFF(CURDATE(), b_stbj.last_tstbj) / 30),
        IFNULL(
          FLOOR(DATEDIFF(CURDATE(), b_sj.last_tstbj) / 30),
          IFNULL(FLOOR(DATEDIFF(CURDATE(), a.date_create) / 30), 999)
        )
      ) AS umur_bulan,
      IFNULL(b_stbj.last_tstbj, b_sj.last_tstbj) AS last_tstbj,
      IFNULL(sls.total_terjual, 0) AS total_terjual,
      IFNULL(dtl.brgd_hpp, 0) AS hpp,
      x.stok * IFNULL(dtl.brgd_hpp, 0) AS nilai_stok
    FROM (
      SELECT mst_brg_kode, mst_ukuran, mst_cab,
        SUM(mst_stok_in - mst_stok_out) AS stok
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstok
        UNION ALL
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstokso
      ) m
      WHERE m.mst_aktif = 'Y' ${branchFilter}
      GROUP BY mst_brg_kode, mst_ukuran, mst_cab
      HAVING SUM(mst_stok_in - mst_stok_out) > 0
    ) x
    LEFT JOIN tbarangdc a ON a.brg_kode = x.mst_brg_kode
    LEFT JOIN tbarangdc_dtl dtl ON dtl.brgd_kode = x.mst_brg_kode
      AND dtl.brgd_ukuran = x.mst_ukuran
    LEFT JOIN (
      SELECT tsd_kode AS kode, tsd_ukuran AS ukuran,
        MAX(ts_tanggal) AS last_tstbj
      FROM tdc_stbj_hdr
      INNER JOIN tdc_stbj_dtl ON tsd_nomor = ts_nomor
      GROUP BY 1, 2
    ) b_stbj ON b_stbj.kode = x.mst_brg_kode
      AND b_stbj.ukuran = x.mst_ukuran
    LEFT JOIN (
      SELECT LEFT(tjd_nomor, 3) AS cab, tjd_kode AS kode, tjd_ukuran AS ukuran,
        MAX(tj_tanggal) AS last_tstbj
      FROM ttrm_sj_hdr
      INNER JOIN ttrm_sj_dtl ON tjd_nomor = tj_nomor
      GROUP BY 1, 2, 3
    ) b_sj ON b_sj.cab = x.mst_cab
      AND b_sj.kode = x.mst_brg_kode
      AND b_sj.ukuran = x.mst_ukuran
    LEFT JOIN (
      SELECT d.invd_kode, d.invd_ukuran,
        SUM(d.invd_jumlah) AS total_terjual
      FROM tinv_dtl d
      JOIN tinv_hdr h ON h.inv_nomor = d.invd_inv_nomor
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal >= DATE_SUB(CURDATE(), INTERVAL 12 MONTH)
        ${salesBranchFilter}
      GROUP BY d.invd_kode, d.invd_ukuran
    ) sls ON sls.invd_kode = x.mst_brg_kode
      AND sls.invd_ukuran = x.mst_ukuran
    WHERE a.brg_aktif = 0 AND a.brg_logstok = 'Y'
      AND a.brg_warna NOT LIKE '%STICKER%'
      AND a.brg_warna NOT LIKE '%STIKER%'
      AND a.brg_warna NOT LIKE '%DTF%'
      AND a.brg_kode NOT LIKE 'JASA%'
      AND IFNULL(
        FLOOR(DATEDIFF(CURDATE(), b_stbj.last_tstbj) / 30),
        IFNULL(FLOOR(DATEDIFF(CURDATE(), b_sj.last_tstbj) / 30), 999)
      ) > 24
  ) hasil
  ${havingClause}
  ORDER BY nilai_stok DESC
`;

  const allParams = [...params, ...salesParams];
  const [rows] = await pool.query(query, allParams);
  return rows;
};

const getSpkPendingApproval = async (filters = {}) => {
  const { startDate, endDate } = filters;

  const start = startDate || format(subDays(new Date(), 7), "yyyy-MM-dd");
  const end = endDate || format(new Date(), "yyyy-MM-dd");

  const query = `
    SELECT 
      h.spk_nomor,
      DATE_FORMAT(h.spk_tanggal, '%Y-%m-%d') AS spk_tanggal,
      h.spk_nama AS nama_desain,
      h.spk_jumlah AS jumlah,
      IFNULL(g.gdg_nama, IFNULL(u.user_cab, h.spk_cabkaos)) AS cabang,
      h.spk_statuskerja AS status_kerja, 
      h.spk_ketpending AS ket_pending,
      h.user_create,
      DATE_FORMAT(h.spk_dateline, '%Y-%m-%d') AS spk_dateline,
      h.spk_keterangan,
      h.spk_cmo
    FROM kencanaprint.tspk h
    LEFT JOIN tuser u ON u.user_kode = h.user_create
    LEFT JOIN tgudang g ON g.gdg_kode = IFNULL(u.user_cab, h.spk_cabkaos)
    WHERE h.spk_divisi = 3
      AND h.spk_close = 0
      AND h.spk_alokasi <> 'Y'
      AND h.user_create NOT IN ('ADIN', 'LUTFI')
      AND TRIM(IFNULL(h.spk_cmo, '')) = ''
      AND DATE(h.spk_tanggal) BETWEEN ? AND ?
    ORDER BY h.spk_tanggal DESC, h.spk_nomor DESC
  `;

  const [rows] = await pool.query(query, [start, end]);
  return rows;
};

const getAutoMintaAnalytics = async (user, filters = {}) => {
  const { cabang = "ALL", startDate, endDate } = filters;

  // Default filter 1 bulan terakhir jika tidak dikirim dari frontend
  const start = startDate || format(startOfMonth(new Date()), "yyyy-MM-dd");
  const end = endDate || format(endOfMonth(new Date()), "yyyy-MM-dd");

  let branchFilter = "";
  let params = [start, end];

  if (user.cabang !== "KDC") {
    branchFilter = "AND mt_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND mt_cab = ?";
    params.push(cabang);
  }

  // Menggunakan CTE (WITH) agar query dieksekusi secara bulk dan SANGAT CEPAT
  const query = `
    WITH TargetHeaders AS (
        SELECT mt_nomor, mt_cab
        FROM tmintabarang_hdr
        WHERE mt_otomatis = 'Y' 
          AND DATE(mt_tanggal) BETWEEN ? AND ?
          ${branchFilter}
    ),
    ReqQty AS (
        SELECT h.mt_cab, SUM(d.mtd_jumlah) as qty_minta
        FROM TargetHeaders h
        JOIN tmintabarang_dtl d ON h.mt_nomor = d.mtd_nomor
        GROUP BY h.mt_cab
    ),
    PackedQty AS (
        SELECT h.mt_cab, SUM(pld.pld_jumlah) as qty_packed
        FROM TargetHeaders h
        JOIN tpacking_list_hdr plh ON plh.pl_mt_nomor = h.mt_nomor
        JOIN tpacking_list_dtl pld ON pld.pld_nomor = plh.pl_nomor
        GROUP BY h.mt_cab
    ),
    TargetSJ AS (
        SELECT 
            h.mt_cab,
            COALESCE(NULLIF(pl.pl_sj_nomor, ''), sj.sj_nomor) AS final_sj_nomor
        FROM TargetHeaders h
        LEFT JOIN tpacking_list_hdr pl ON pl.pl_mt_nomor = h.mt_nomor
        LEFT JOIN tdc_sj_hdr sj ON sj.sj_mt_nomor = h.mt_nomor
    ),
    SentQty AS (
        SELECT t.mt_cab, SUM(sjd.sjd_jumlah) AS qty_sent
        FROM TargetSJ t
        JOIN tdc_sj_dtl sjd ON sjd.sjd_nomor = t.final_sj_nomor
        WHERE t.final_sj_nomor IS NOT NULL AND t.final_sj_nomor != ''
        GROUP BY t.mt_cab
    )
    SELECT 
        th.mt_cab AS kode_cabang,
        g.gdg_nama AS nama_cabang,
        IFNULL(rq.qty_minta, 0) AS qty_minta,
        IFNULL(pq.qty_packed, 0) AS qty_packed,
        IFNULL(sq.qty_sent, 0) AS qty_sent
    FROM (SELECT DISTINCT mt_cab FROM TargetHeaders) th
    LEFT JOIN tgudang g ON g.gdg_kode = th.mt_cab
    LEFT JOIN ReqQty rq ON rq.mt_cab = th.mt_cab
    LEFT JOIN PackedQty pq ON pq.mt_cab = th.mt_cab
    LEFT JOIN SentQty sq ON sq.mt_cab = th.mt_cab
    ORDER BY th.mt_cab ASC;
  `;

  const [rows] = await pool.query(query, params);

  // Kalkulasi Rasio Efisiensi Pemenuhan di Sisi Node.js
  const processedData = rows.map((row) => {
    const qtyMinta = Number(row.qty_minta) || 0;
    const qtyPacked = Number(row.qty_packed) || 0;
    const qtySent = Number(row.qty_sent) || 0;

    return {
      ...row,
      ratio_packing:
        qtyMinta > 0 ? Number(((qtyPacked / qtyMinta) * 100).toFixed(1)) : 0,
      ratio_sj:
        qtyMinta > 0 ? Number(((qtySent / qtyMinta) * 100).toFixed(1)) : 0,
    };
  });

  return processedData;
};

// =========================================================================
// FITUR BARU: Lihat Stok Real Toko (Fisik - Pesanan) -> Infinite Scroll & Smart Search
// =========================================================================
const getRealStockList = async (user, filters = {}) => {
  // Tangkap parameter page dan limit untuk infinite scroll (default: page 1, limit 50)
  const {
    cabang = "ALL",
    search = "",
    exclude = "",
    ukuran = "",
    page = 1,
    limit = 50,
    countOnly = false,
  } = filters;
  const isCountOnly = countOnly === true || countOnly === "true";
  let branchFilter = "";
  let params = [];

  // 1. Penentuan Filter Cabang
  if (user.cabang !== "KDC") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND m.mst_cab = ?";
    params.push(cabang);
  }

  // 2. Filter Pencarian Cerdas (Smart Search Tokenization)
  const tokens = (search || "")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  let searchFilter = "";

  if (tokens.length > 0) {
    searchFilter += " AND (";
    const likeParts = [];

    for (const t of tokens) {
      likeParts.push(`
        (
          a.brg_kode LIKE ?
          OR TRIM(CONCAT(
            IFNULL(a.brg_jeniskaos,''), ' ', 
            IFNULL(a.brg_tipe,''), ' ', 
            IFNULL(a.brg_lengan,''), ' ', 
            IFNULL(a.brg_jeniskain,''), ' ', 
            IFNULL(a.brg_warna,'')
          )) LIKE ?
        )
      `);

      const likeVal = `%${t}%`;
      // Push 2 parameter untuk setiap token (1 untuk kode, 1 untuk nama lengkap)
      params.push(likeVal, likeVal);
    }

    // Semua potongan kata (token) wajib match
    searchFilter += likeParts.join(" AND ");
    searchFilter += ")";
  }
  // [BARU] Filter ukuran spesifik — dipisah dari searchFilter karena ukuran
  // bukan bagian dari nama barang gabungan (jeniskaos+tipe+lengan+jeniskain+warna),
  // dia field kolom tersendiri (mst_ukuran). Kalau digabung ke search, query
  // LIKE tidak akan pernah match apapun.
  let ukuranFilter = "";
  if (ukuran && ukuran.trim() !== "") {
    ukuranFilter = "AND m.mst_ukuran = ?";
    params.push(ukuran.trim().toUpperCase());
  }

  let excludeFilter = "";
  if (exclude && exclude.trim() !== "") {
    excludeFilter = ` AND TRIM(CONCAT(
      IFNULL(a.brg_jeniskaos,''), ' ', 
      IFNULL(a.brg_tipe,''), ' ', 
      IFNULL(a.brg_lengan,''), ' ', 
      IFNULL(a.brg_jeniskain,''), ' ', 
      IFNULL(a.brg_warna,'')
    )) NOT LIKE ? `;
    params.push(`%${exclude.trim()}%`);
  }

  // Mode hitung saja: tidak perlu open_so / so_summary / otw_summary
  if (isCountOnly) {
    const countQuery = `
      SELECT COUNT(*) AS total
      FROM (
        SELECT
          SUM(CASE WHEN m.sumber='RAK' THEN (m.mst_stok_in-m.mst_stok_out) ELSE 0 END) AS stok_fisik,
          SUM(CASE WHEN m.sumber='SO' THEN (m.mst_stok_in-m.mst_stok_out) ELSE 0 END) AS stok_pesanan
        FROM (
          SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, 'RAK' AS sumber
          FROM tmasterstok WHERE mst_aktif='Y'
          UNION ALL
          SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, 'SO' AS sumber
          FROM tmasterstokso WHERE mst_aktif='Y'
        ) m
        JOIN tbarangdc a ON a.brg_kode = m.mst_brg_kode
        WHERE 1=1
          ${branchFilter}
          ${searchFilter}
          ${ukuranFilter}
          ${excludeFilter}
          AND a.brg_aktif = 0
          AND a.brg_logstok = 'Y'
          AND a.brg_kode NOT LIKE 'JASA%'
        GROUP BY m.mst_cab, a.brg_kode, m.mst_ukuran
        HAVING (stok_fisik - stok_pesanan) < 0
           AND (stok_fisik > 0 OR stok_pesanan > 0)
      ) x
    `;
    const [countRows] = await pool.query(countQuery, params);
    return { count: Number(countRows[0]?.total ?? 0) };
  }

  // 3. Setup Kalkulasi Offset untuk Pagination/Infinite Scroll
  const pageNum = parseInt(page) || 1;
  const limitNum = parseInt(limit) || 50;
  const offset = (pageNum - 1) * limitNum;

  // 4. Query Pengambilan Stok Real (Dioptimalkan Tingkat Lanjut)
  const query = `
    -- 1. BASE FILTER: Saring data utama terlebih dahulu
    WITH base_filtered AS (
      SELECT 
        m.mst_cab, 
        a.brg_kode, 
        TRIM(CONCAT(a.brg_jeniskaos, " ", a.brg_tipe, " ", a.brg_lengan, " ", a.brg_jeniskain, " ", a.brg_warna)) AS nama,
        m.mst_ukuran,
        SUM(CASE WHEN m.sumber='RAK' THEN (m.mst_stok_in-m.mst_stok_out) ELSE 0 END) AS stok_fisik,
        SUM(CASE WHEN m.sumber='SO' THEN (m.mst_stok_in-m.mst_stok_out) ELSE 0 END) AS stok_pesanan
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, 'RAK' AS sumber 
        FROM tmasterstok WHERE mst_aktif='Y'
        UNION ALL
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, 'SO' AS sumber 
        FROM tmasterstokso WHERE mst_aktif='Y'
      ) m
      JOIN tbarangdc a ON a.brg_kode = m.mst_brg_kode
      WHERE 1=1
        ${branchFilter}
        ${searchFilter}
        ${ukuranFilter}
        ${excludeFilter}
        AND a.brg_aktif = 0
        AND a.brg_logstok = 'Y'
        AND a.brg_kode NOT LIKE 'JASA%'
      GROUP BY 
        m.mst_cab, a.brg_kode, nama, m.mst_ukuran
    ),

    -- 2. OPEN SO: [PERBAIKAN] Diganti menggunakan NOT EXISTS agar eksekusi instan
    open_so AS (
      SELECT h.so_nomor AS Nomor
      FROM tso_hdr h
      WHERE h.so_close = 0 
        AND h.so_aktif = 'Y'
        -- Tidak ada Invoice
        AND NOT EXISTS (SELECT 1 FROM tinv_hdr i WHERE i.inv_nomor_so = h.so_nomor AND i.inv_sts_pro = 0)
        -- Tidak ada Minta Barang
        AND NOT EXISTS (SELECT 1 FROM tmintabarang_hdr mt WHERE mt.mt_so = h.so_nomor)
        -- Tidak ada Pesan (Master Stok SO) yg mengubah stok
        AND NOT EXISTS (SELECT 1 FROM tmasterstokso ms WHERE ms.mst_nomor_so = h.so_nomor AND ms.mst_aktif = 'Y' AND (ms.mst_stok_in - ms.mst_stok_out) > 0)
        -- Tidak ada Mutasi Keluar
        AND NOT EXISTS (
          SELECT 1 FROM tmutasiout_hdr mo 
          JOIN tmasterstok m ON m.mst_noreferensi = mo.mo_nomor 
          WHERE mo.mo_so_nomor = h.so_nomor AND m.mst_stok_out > 0
        )
    ),
    
    -- 3. SO SUMMARY
    so_summary AS (
      SELECT
        h.so_cab, d.sod_kode, d.sod_ukuran,
        SUM(d.sod_jumlah - IFNULL(d.sod_scanned,0)) AS pesanan_proses,
        GROUP_CONCAT(
          CONCAT(h.so_nomor, ' (', IFNULL(c.cus_nama,'-'), ') - ', (d.sod_jumlah - IFNULL(d.sod_scanned,0)), ' pcs')
          ORDER BY h.so_nomor SEPARATOR '<br>'
        ) AS detail_pesanan_proses
      FROM open_so os
      JOIN tso_hdr h ON h.so_nomor = os.Nomor
      JOIN tso_dtl d ON d.sod_so_nomor = h.so_nomor
      JOIN base_filtered bf ON bf.mst_cab = h.so_cab AND bf.brg_kode = d.sod_kode AND bf.mst_ukuran = d.sod_ukuran
      LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
      WHERE d.sod_jumlah > IFNULL(d.sod_scanned,0)
      GROUP BY h.so_cab, d.sod_kode, d.sod_ukuran
    ),

    -- 4. OTW SUMMARY: [PERBAIKAN] INNER JOIN base_filtered diselipkan ke dalam 
    -- masing-masing blok UNION agar tidak membaca seluruh riwayat mutasi
    otw_summary AS (
      SELECT cabang, kode, ukuran, SUM(qty) AS sudah_minta,
        GROUP_CONCAT(CONCAT(sumber, ' : ', nomor, ' - ', qty, ' pcs') SEPARATOR '<br>') AS detail_sudah_minta
      FROM (
        SELECT h.mt_cab AS cabang, d.mtd_kode AS kode, d.mtd_ukuran AS ukuran, h.mt_nomor AS nomor, SUM(d.mtd_jumlah) AS qty, 'Minta Barang' AS sumber
        FROM tmintabarang_hdr h 
        JOIN tmintabarang_dtl d ON d.mtd_nomor = h.mt_nomor 
        JOIN base_filtered bf ON bf.mst_cab = h.mt_cab AND bf.brg_kode = d.mtd_kode AND bf.mst_ukuran = d.mtd_ukuran
        WHERE h.mt_closing='N' AND h.mt_close='N' 
        GROUP BY h.mt_cab, d.mtd_kode, d.mtd_ukuran, h.mt_nomor
        
        UNION ALL
        
        SELECT h.pl_cab_tujuan, d.pld_kode, d.pld_ukuran, h.pl_nomor, SUM(d.pld_jumlah), 'Packing List'
        FROM tpacking_list_hdr h 
        JOIN tpacking_list_dtl d ON d.pld_nomor = h.pl_nomor 
        JOIN base_filtered bf ON bf.mst_cab = h.pl_cab_tujuan AND bf.brg_kode = d.pld_kode AND bf.mst_ukuran = d.pld_ukuran
        WHERE h.pl_status='O' 
        GROUP BY h.pl_cab_tujuan, d.pld_kode, d.pld_ukuran, h.pl_nomor
        
        UNION ALL
        
        SELECT h.sj_kecab, d.sjd_kode, d.sjd_ukuran, h.sj_nomor, SUM(d.sjd_jumlah), 'Surat Jalan'
        FROM tdc_sj_hdr h 
        JOIN tdc_sj_dtl d ON d.sjd_nomor = h.sj_nomor 
        JOIN base_filtered bf ON bf.mst_cab = h.sj_kecab AND bf.brg_kode = d.sjd_kode AND bf.mst_ukuran = d.sjd_ukuran
        WHERE h.sj_noterima='' 
        GROUP BY h.sj_kecab, d.sjd_kode, d.sjd_ukuran, h.sj_nomor
      ) x
      GROUP BY cabang, kode, ukuran
    )

    -- 5. FINAL SELECT
    SELECT 
      bf.mst_cab AS cabang,
      bf.brg_kode AS kode,
      bf.nama,
      bf.mst_ukuran AS ukuran,
      bf.stok_fisik,
      bf.stok_pesanan,
      IFNULL(so.pesanan_proses, 0) AS pesanan_proses,
      IFNULL(otw.sudah_minta, 0) AS sudah_minta,
      IFNULL(otw.detail_sudah_minta, '') AS detail_sudah_minta,
      IFNULL(so.detail_pesanan_proses, '') AS detail_pesanan_proses,
      (bf.stok_fisik - bf.stok_pesanan) AS stok_real
    FROM base_filtered bf
    LEFT JOIN so_summary so 
      ON so.so_cab = bf.mst_cab AND so.sod_kode = bf.brg_kode AND so.sod_ukuran = bf.mst_ukuran
    LEFT JOIN otw_summary otw 
      ON otw.cabang = bf.mst_cab AND otw.kode = bf.brg_kode AND otw.ukuran = bf.mst_ukuran
    HAVING 
      stok_fisik > 0 OR stok_pesanan > 0 OR pesanan_proses > 0
    ORDER BY 
      stok_real ASC, bf.nama ASC
    LIMIT ? OFFSET ?
  `;

  // 5. Push parameter untuk Limit dan Offset di urutan paling akhir
  params.push(limitNum, offset);

  const [rows] = await pool.query(query, params);
  return rows;
};

// =========================================================================
// FITUR BARU: Lookup harga dasar barang (brgd_harga) — untuk AI Assistant
// Harga TIDAK di-scope per cabang, karena brgd_harga di tbarangdc_dtl
// bersifat global per SKU (bukan per gudang) — beda dari stok yang memang
// per cabang.
// =========================================================================
const getProductPrice = async (searchTerm, exclude = "") => {
  const tokens = (searchTerm || "")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (tokens.length === 0) {
    return { error: "Kata kunci pencarian barang wajib diisi." };
  }

  let searchFilter = "";
  const params = [];

  tokens.forEach((t) => {
    searchFilter += ` AND (
      a.brg_kode LIKE ?
      OR TRIM(CONCAT(
        IFNULL(a.brg_jeniskaos,''), ' ',
        IFNULL(a.brg_tipe,''), ' ',
        IFNULL(a.brg_lengan,''), ' ',
        IFNULL(a.brg_jeniskain,''), ' ',
        IFNULL(a.brg_warna,'')
      )) LIKE ?
    ) `;
    const like = `%${t}%`;
    params.push(like, like);
  });

  let excludeFilter = "";
  if (exclude && exclude.trim() !== "") {
    excludeFilter = ` AND TRIM(CONCAT(
      IFNULL(a.brg_jeniskaos,''), ' ',
      IFNULL(a.brg_tipe,''), ' ',
      IFNULL(a.brg_lengan,''), ' ',
      IFNULL(a.brg_jeniskain,''), ' ',
      IFNULL(a.brg_warna,'')
    )) NOT LIKE ? `;
    params.push(`%${exclude.trim()}%`);
  }

  const query = `
    SELECT 
      a.brg_kode AS kode,
      TRIM(CONCAT(
        IFNULL(a.brg_jeniskaos,''), ' ',
        IFNULL(a.brg_tipe,''), ' ',
        IFNULL(a.brg_lengan,''), ' ',
        IFNULL(a.brg_jeniskain,''), ' ',
        IFNULL(a.brg_warna,'')
      )) AS nama,
      b.brgd_ukuran AS ukuran,
      b.brgd_harga AS harga
    FROM tbarangdc a
    JOIN tbarangdc_dtl b ON b.brgd_kode = a.brg_kode
    WHERE a.brg_aktif = 0 
      AND a.brg_logstok = 'Y'
      AND a.brg_kode NOT LIKE 'JASA%'
      ${searchFilter}
      ${excludeFilter}
    ORDER BY nama, b.brgd_ukuran
    LIMIT 30;
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

// =========================================================================
// FITUR BARU: Stok Kosong dari Barang Fast Moving
// (Barang yang terakhir diterima ≤6 bulan lalu, tapi stok sekarang 0/habis)
// =========================================================================
const getStokKosongFastMoving = async (user, filters = {}) => {
  const { cabang = "ALL", page = 1, limit = 50, exportAll = false } = filters;

  let branchFilterStok = "";
  let branchFilterRecv = "";
  const params = [];

  if (user.cabang !== "KDC") {
    branchFilterStok = "AND m.mst_cab = ?";
    branchFilterRecv = "AND b.cab = ?";
    params.push(user.cabang, user.cabang);
  } else if (cabang !== "ALL") {
    branchFilterStok = "AND m.mst_cab = ?";
    branchFilterRecv = "AND b.cab = ?";
    params.push(cabang, cabang);
  }

  // [BARU] Tambah LIMIT/OFFSET kecuali saat export (ambil semua)
  let paginationSql = "";
  if (!exportAll) {
    const offset = (Number(page) - 1) * Number(limit);
    paginationSql = `LIMIT ${Number(limit)} OFFSET ${offset}`;
    params.push(); // tidak perlu push apapun, LIMIT/OFFSET langsung di-inject sebagai number aman
  }

  const query = `
    WITH received AS (
      SELECT LEFT(tjd_nomor, 3) AS cab,
             tjd_kode AS kode,
             tjd_ukuran AS ukuran,
             MAX(tj_tanggal) AS last_tstbj
      FROM ttrm_sj_hdr
      INNER JOIN ttrm_sj_dtl ON tjd_nomor = tj_nomor
      GROUP BY 1, 2, 3

      UNION ALL

      SELECT 'KDC' AS cab,
             tsd_kode AS kode,
             tsd_ukuran AS ukuran,
             MAX(ts_tanggal) AS last_tstbj
      FROM tdc_stbj_hdr
      INNER JOIN tdc_stbj_dtl ON tsd_nomor = ts_nomor
      GROUP BY 1, 2, 3
    ),
    current_stock AS (
      SELECT mst_brg_kode, mst_ukuran, mst_cab,
        SUM(mst_stok_in - mst_stok_out) AS stok
      FROM (
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstok
        UNION ALL
        SELECT mst_brg_kode, mst_ukuran, mst_stok_in, mst_stok_out, mst_cab, mst_aktif
        FROM tmasterstokso
      ) m
      WHERE m.mst_aktif = 'Y' ${branchFilterStok}
      GROUP BY mst_brg_kode, mst_ukuran, mst_cab
    )
    SELECT
      b.cab AS cabang,
      IFNULL(g.gdg_nama, b.cab) AS nama_cabang,
      b.kode,
      TRIM(CONCAT(a.brg_jeniskaos,' ',a.brg_tipe,' ',a.brg_lengan,' ',a.brg_jeniskain,' ',a.brg_warna)) AS nama,
      b.ukuran,
      b.last_tstbj,
      FLOOR(DATEDIFF(CURDATE(), b.last_tstbj) / 30) AS umur_bulan,
      IFNULL(cs.stok, 0) AS stok_sekarang
    FROM received b
    LEFT JOIN current_stock cs
      ON cs.mst_brg_kode = b.kode
      AND cs.mst_ukuran = b.ukuran
      AND cs.mst_cab = b.cab
    LEFT JOIN tbarangdc a ON a.brg_kode = b.kode
    LEFT JOIN tgudang g ON g.gdg_kode = b.cab
    WHERE FLOOR(DATEDIFF(CURDATE(), b.last_tstbj) / 30) <= 6
      AND IFNULL(cs.stok, 0) <= 0
      AND a.brg_aktif = 0
      AND a.brg_logstok = 'Y'
      AND a.brg_warna NOT LIKE '%STICKER%'
      AND a.brg_warna NOT LIKE '%STIKER%'
        AND a.brg_kode NOT LIKE 'JASA%'
        AND IFNULL(a.brg_ktgp, '') <> '${KATEGORI_PESANAN}'
        AND b.cab NOT IN (${STOK_KOSONG_EXCLUDE_CABANG_SQL})
        ${branchFilterRecv}
    ORDER BY b.last_tstbj DESC
    ${paginationSql}
  `;

  const [rows] = await pool.query(query, params);
  return rows;
};

const getDaftarWarna = async () => {
  try {
    // Ambil semua warna dan urutkan sesuai abjad
    const query = `SELECT warna FROM twarna ORDER BY warna ASC`;

    // Sesuaikan 'db.query' dengan koneksi database yang Kakak gunakan (misal pool.query)
    const [rows] = await pool.query(query);

    // Extract hanya nilai warnanya menjadi array string
    return rows.map((r) => r.warna);
  } catch (error) {
    console.error("[DB ERROR] Gagal mengambil daftar warna:", error.message);
    return []; // Fallback ke array kosong jika database error
  }
};

// =========================================================================
// FITUR BARU: Deteksi Invoice Backlog (SO lama yang baru di-invoice)
// Berguna untuk menjelaskan lonjakan omset yang SEBENARNYA bukan dari
// penjualan baru, tapi dari SO lama yang barangnya sudah diambil customer
// sejak lama, cuma invoice-nya baru diterbitkan belakangan (keterlambatan
// admin/proses). Tanpa ini, tool seperti get_top_selling_products akan
// salah kesan seolah barang tersebut benar-benar "laris" di periode itu.
// =========================================================================
const getInvoiceBacklogAnalysis = async (user, filters = {}) => {
  const { cabang = "ALL", startDate, endDate, lagThresholdDays = 3 } = filters;

  const start = startDate || format(subDays(new Date(), 1), "yyyy-MM-dd");
  const end = endDate || format(new Date(), "yyyy-MM-dd");

  let branchFilter = "";
  let params = [start, end];

  if (user.cabang !== "KDC") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(user.cabang);
  } else if (cabang !== "ALL") {
    branchFilter = "AND h.inv_cab = ?";
    params.push(cabang);
  }

  // Nominal pakai formula yang sama persis dengan query lain di file ini
  // (omset - diskon + ppn), supaya angkanya konsisten dengan laporan lain.
  const backlogQuery = `
    SELECT 
      h.inv_nomor,
      DATE_FORMAT(h.inv_tanggal, '%Y-%m-%d') AS tgl_invoice,
      h.inv_nomor_so,
      DATE_FORMAT(so.so_tanggal, '%Y-%m-%d') AS tgl_so_asli,
      DATEDIFF(h.inv_tanggal, so.so_tanggal) AS lag_hari,
      (
        (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc + 
        (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
      ) AS nominal
    FROM tinv_hdr h
    JOIN tso_hdr so ON so.so_nomor = h.inv_nomor_so
    WHERE h.inv_sts_pro = 0 
      AND h.inv_tanggal BETWEEN ? AND ?
      AND h.inv_nomor_so IS NOT NULL AND h.inv_nomor_so <> ''
      ${branchFilter}
    HAVING lag_hari >= ?
    ORDER BY lag_hari DESC
    LIMIT 30;
  `;
  const [backlogRows] = await pool.query(backlogQuery, [
    ...params,
    lagThresholdDays,
  ]);

  // Total omset periode itu (buat hitung persentase kontribusi backlog)
  const totalQuery = `
    SELECT SUM(
        (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc + 
        (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
    ) AS totalOmset
    FROM tinv_hdr h
    WHERE h.inv_sts_pro = 0 AND h.inv_tanggal BETWEEN ? AND ? ${branchFilter};
  `;
  const [totalRows] = await pool.query(totalQuery, params);

  const totalOmsetPeriode = Number(totalRows[0]?.totalOmset || 0);
  const totalBacklogNominal = backlogRows.reduce(
    (acc, r) => acc + Number(r.nominal || 0),
    0,
  );
  const backlogPercentage =
    totalOmsetPeriode > 0
      ? Number(((totalBacklogNominal / totalOmsetPeriode) * 100).toFixed(1))
      : 0;
  const avgLagDays =
    backlogRows.length > 0
      ? Math.round(
          backlogRows.reduce((acc, r) => acc + Number(r.lag_hari), 0) /
            backlogRows.length,
        )
      : 0;

  return {
    totalOmsetPeriode,
    totalBacklogNominal,
    backlogPercentage,
    jumlahInvoiceBacklog: backlogRows.length,
    avgLagDays,
    detail: backlogRows,
  };
};

/**
 * PRODUKSI TERLAMBAT: SELURUH SPK Kaosan (divisi 3, MO selain LUTFI/ADIN,
 * belum close) yang deadline-nya sudah lewat. Populasi (Y) = seluruh SPK
 * Kaosan yang masih terbuka (belum close), tanpa syarat harus sudah
 * berasal dari SO tertentu — lebih luas dari versi sebelumnya.
 * Nominal diambil dari Pengajuan Harga kalau SPK ini berasal dari SO yang
 * link ke PH (SO Kaosan selalu link ke PH); SPK PPIC turunan ikut memakai
 * nilai dari SO asalnya (spk_so_ref).
 */
const getProduksiTerlambat = async (cabangFilter = null, periode = null) => {
  const cabangCondition = cabangFilter ? "AND ph.ph_cab = ?" : "";
  const cabangParam = cabangFilter ? [cabangFilter] : [];

  // [BARU] Filter opsional berdasarkan tanggal SPK dibuat (bukan tanggal
  // dateline) — supaya bisa lihat "dari SPK yang dibuat bulan X, berapa
  // yang SAMPAI HARI INI masih terlambat". Kondisi terlambat itu sendiri
  // (spk_dateline < CURDATE()) tetap terhadap HARI INI, tidak ikut geser
  // ke periode — karena "terlambat" secara definisi selalu relatif ke
  // waktu sekarang, bukan ke masa lalu.
  const periodeCondition = periode ? "AND sk.spk_tanggal BETWEEN ? AND ?" : "";
  const periodeParam = periode ? [periode.startDate, periode.endDate] : [];

  const query = `
    WITH spk_kaosan AS (
      SELECT
        spk_nomor, spk_nama, spk_tanggal, spk_dateline, spk_close,
        spk_is_so, spk_so_ref, user_create,
        IF(spk_is_so = 0, spk_so_ref, spk_nomor) AS so_ref_nomor
      FROM kencanaprint.tspk
      WHERE spk_divisi = 3
        AND spk_close = 0
        AND user_create NOT IN ('LUTFI', 'ADIN')
      UNION ALL
      SELECT
        so_nomor AS spk_nomor, so_nama AS spk_nama, so_tanggal AS spk_tanggal,
        so_dateline AS spk_dateline, so_close AS spk_close,
        1 AS spk_is_so, NULL AS spk_so_ref, user_create,
        so_nomor AS so_ref_nomor
      FROM kencanaprint.tsalesorder
      WHERE so_divisi = 3
        AND so_close = 0
        AND user_create NOT IN ('LUTFI', 'ADIN')
    ),
    nilai_ph AS (
      SELECT
        ph.ph_ref_so_spk AS so_nomor,
        ph.ph_cab,
        SUM(d.sod_jumlah * (d.sod_harga - IFNULL(d.sod_diskon, 0))) AS nilai
      FROM tpengajuanharga ph
      INNER JOIN tso_dtl d ON d.sod_ph_nomor = ph.ph_nomor
      WHERE ph.ph_ref_so_spk IS NOT NULL AND ph.ph_ref_so_spk <> ''
      GROUP BY ph.ph_ref_so_spk, ph.ph_cab
    ),
    grouped AS (
      SELECT
        sk.so_ref_nomor,
        MAX(sk.spk_nama) AS nama,
        MIN(sk.spk_tanggal) AS tanggal,
        MAX(sk.spk_dateline) AS dateline,
        MAX(DATEDIFF(CURDATE(), sk.spk_dateline)) AS telatHari
      FROM spk_kaosan sk
      WHERE sk.spk_dateline IS NOT NULL
        AND sk.spk_dateline < CURDATE()
        ${periodeCondition}
      GROUP BY sk.so_ref_nomor
    )
    SELECT
      g.so_ref_nomor AS nomor,
      g.nama,
      DATE_FORMAT(g.tanggal, '%Y-%m-%d') AS tanggal,
      DATE_FORMAT(g.dateline, '%Y-%m-%d') AS dateline,
      g.telatHari,
      IFNULL(ph.nilai, 0) AS nilai,
      ph.ph_cab AS cabangPh
    FROM grouped g
    INNER JOIN nilai_ph ph ON ph.so_nomor = g.so_ref_nomor
    WHERE 1 = 1
      ${cabangCondition}
    ORDER BY g.telatHari DESC;
  `;

  const [rows] = await pool.query(query, [...periodeParam, ...cabangParam]);
  return rows;
};

/**
 * Populasi total (Y) untuk card: seluruh SPK Kaosan yang masih terbuka
 * (belum close), tanpa syarat deadline — dipakai sebagai pembanding
 * jumlah yang sudah telat.
 */
const getTotalSpkKaosanTerbuka = async (
  cabangFilter = null,
  periode = null,
) => {
  const periodeCondition = periode ? "AND spk_tanggal BETWEEN ? AND ?" : "";
  const periodeConditionSo = periode ? "AND so_tanggal BETWEEN ? AND ?" : "";
  const periodeParam = periode ? [periode.startDate, periode.endDate] : [];

  const query = `
    SELECT COUNT(*) AS total FROM (
      SELECT spk_nomor
      FROM kencanaprint.tspk
      WHERE spk_divisi = 3
        AND spk_close = 0
        AND user_create NOT IN ('LUTFI', 'ADIN')
        ${periodeCondition}
      UNION ALL
      SELECT so_nomor AS spk_nomor
      FROM kencanaprint.tsalesorder
      WHERE so_divisi = 3
        AND so_close = 0
        AND user_create NOT IN ('LUTFI', 'ADIN')
        ${periodeConditionSo}
    ) x;
  `;
  // periodeParam dipakai 2x (satu untuk tspk, satu untuk tsalesorder)
  const params = periode ? [...periodeParam, ...periodeParam] : [];
  const [rows] = await pool.query(query, params);
  return Number(rows[0]?.total || 0);
};

/**
 * Versi ringkas untuk card "Produksi Terlambat" di summary dashboard.
 */
const getProduksiTerlambatSummary = async (user, periode = null) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;

  const [rows, totalTerbuka] = await Promise.all([
    getProduksiTerlambat(effectiveCabang, periode),
    getTotalSpkKaosanTerbuka(effectiveCabang, periode),
  ]);

  const totalCount = rows.length;
  const totalNilai = rows.reduce((acc, r) => acc + Number(r.nilai || 0), 0);
  const percent = totalTerbuka > 0 ? (totalCount / totalTerbuka) * 100 : 0;

  let status = "baik";
  if (percent > 50) status = "kritis";
  else if (percent > 25) status = "perhatian";

  return {
    key: "produksi_terlambat",
    title: "Produksi Terlambat",
    icon: "mdi-clock-alert-outline",
    current: totalCount,
    total: totalTerbuka,
    nominal: totalNilai,
    percent: Math.min(100, percent),
    status,
    detail: rows,
  };
};

const SP_NOMINAL_SQL = `(
    (SELECT SUM(dd.sod_jumlah * (dd.sod_harga - dd.sod_diskon)) FROM tso_dtl dd WHERE dd.sod_so_nomor = h.so_nomor)
    - h.so_disc
    + (h.so_ppn / 100 * ((SELECT SUM(dd.sod_jumlah * (dd.sod_harga - dd.sod_diskon)) FROM tso_dtl dd WHERE dd.sod_so_nomor = h.so_nomor) - h.so_disc))
    + h.so_bkrm
  )`;

const SP_NOT_INVOICED_SQL = `NOT EXISTS (
    SELECT 1 FROM tinv_hdr i WHERE i.inv_nomor_so = h.so_nomor AND i.inv_sts_pro = 0
  )`;

const SP_READY_QTY_SQL = `IFNULL((
    SELECT SUM(m.mst_stok_in - m.mst_stok_out)
    FROM tmasterstokso m
    WHERE m.mst_aktif = 'Y'
      AND m.mst_nomor_so = h.so_nomor
      AND m.mst_brg_kode = d.sod_kode
      AND m.mst_ukuran = d.sod_ukuran
  ), 0)`;

const SP_HAS_UNREADY_ITEM_SQL = `EXISTS (
    SELECT 1 FROM tso_dtl d
    WHERE d.sod_so_nomor = h.so_nomor
      AND d.sod_jumlah > ${SP_READY_QTY_SQL}
  )`;

const SP_HAS_ITEMS_SQL = `EXISTS (SELECT 1 FROM tso_dtl d3 WHERE d3.sod_so_nomor = h.so_nomor)`;

// Definisi kondisi WHERE tambahan per card — dipakai baik untuk hitung
// jumlah (getSuratPesananWorkSummary) maupun ambil daftar nomor (detail)
const SP_CARD_WHERE = {
  sp_belum_invoice: `AND ${SP_NOT_INVOICED_SQL}`,
  sp_belum_ready: `AND ${SP_NOT_INVOICED_SQL} AND ${SP_HAS_UNREADY_ITEM_SQL}`,
  sp_over_deadline: `AND h.so_dateline IS NOT NULL AND h.so_dateline < CURDATE() AND ${SP_NOT_INVOICED_SQL}`,
  sp_belum_dp: `AND ${SP_NOT_INVOICED_SQL} AND IFNULL(h.so_dp, 0) <= 0`,
  sp_siap_belum_diambil: `AND ${SP_NOT_INVOICED_SQL} AND ${SP_HAS_ITEMS_SQL} AND NOT ${SP_HAS_UNREADY_ITEM_SQL}`,
  sp_belum_lunas: `AND ${SP_NOT_INVOICED_SQL} AND IFNULL(h.so_dp, 0) > 0 AND IFNULL(h.so_dp, 0) < ${SP_NOMINAL_SQL}`,
};

const resolvePeriodeRange = (periode = {}) => {
  const now = new Date();
  const tahun = periode.tahun ? Number(periode.tahun) : now.getFullYear();
  const bulan = periode.bulan ? Number(periode.bulan) : now.getMonth() + 1;
  const startDate = format(
    startOfMonth(new Date(tahun, bulan - 1, 1)),
    "yyyy-MM-dd",
  );
  const endDate = format(
    endOfMonth(new Date(tahun, bulan - 1, 1)),
    "yyyy-MM-dd",
  );
  return { tahun, bulan, startDate, endDate };
};

/**
 * SURAT PESANAN WORK SUMMARY: 6 card status Surat Pesanan sesuai definisi
 * bisnis (bukan getPendingActions yang lama — definisinya berbeda).
 * KDC lihat semua cabang, Store cuma cabangnya sendiri (pola sama seperti
 * fungsi dashboard lain).
 */
const getSuratPesananWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.so_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const periodeWhere = "AND h.so_tanggal BETWEEN ? AND ?";
  const periodeParam = [startDate, endDate];

  const wrap = (whereExtra) => `
    SELECT COUNT(*) AS jumlah, IFNULL(SUM(nominal), 0) AS total
    FROM (
      SELECT h.so_nomor, ${SP_NOMINAL_SQL} AS nominal
      FROM tso_hdr h
      WHERE h.so_aktif = 'Y'
        ${periodeWhere}
        ${whereExtra}
        ${branchFilter}
    ) x
  `;

  const wrapSisaKurang = (whereExtra) => `
    SELECT COUNT(*) AS jumlah, IFNULL(SUM(sisa), 0) AS total
    FROM (
      SELECT h.so_nomor, (${SP_NOMINAL_SQL} - IFNULL(h.so_dp, 0)) AS sisa
      FROM tso_hdr h
      WHERE h.so_aktif = 'Y'
        ${periodeWhere}
        ${whereExtra}
        ${branchFilter}
    ) x
  `;

  // [BARU] total pembanding sekarang = SEMUA SO yang dibuat bulan itu,
  // bukan lagi "belum invoice". Pakai whereExtra kosong.
  const totalBulanQuery = wrap("");

  const belumInvoiceQuery = wrap(SP_CARD_WHERE.sp_belum_invoice);
  const belumReadyQuery = wrap(SP_CARD_WHERE.sp_belum_ready);
  const overDeadlineQuery = wrap(SP_CARD_WHERE.sp_over_deadline);
  const belumDpQuery = wrap(SP_CARD_WHERE.sp_belum_dp);
  const siapBelumDiambilQuery = wrap(SP_CARD_WHERE.sp_siap_belum_diambil);
  const belumLunasQuery = wrapSisaKurang(SP_CARD_WHERE.sp_belum_lunas);

  const params = [...periodeParam, ...branchParam];

  const [
    [totalBulanRows],
    [belumInvoiceRows],
    [belumReadyRows],
    [overDeadlineRows],
    [belumDpRows],
    [belumLunasRows],
    [siapBelumDiambilRows],
  ] = await Promise.all([
    pool.query(totalBulanQuery, params),
    pool.query(belumInvoiceQuery, params),
    pool.query(belumReadyQuery, params),
    pool.query(overDeadlineQuery, params),
    pool.query(belumDpQuery, params),
    pool.query(belumLunasQuery, params),
    pool.query(siapBelumDiambilQuery, params),
  ]);

  const totalBulan = Number(totalBulanRows[0]?.jumlah || 0);

  // buildNeutralCard DIHAPUS — semua card sekarang pakai buildComparedCard
  const buildComparedCard = (key, title, icon, row, totalPembanding) => {
    const jumlah = Number(row[0]?.jumlah || 0);
    const total = Number(row[0]?.total || 0);
    const percent = totalPembanding > 0 ? (jumlah / totalPembanding) * 100 : 0;

    let status = "baik";
    if (percent > 50) status = "kritis";
    else if (percent > 25) status = "perhatian";

    return {
      key,
      title,
      icon,
      current: jumlah,
      total: totalPembanding,
      nominal: total,
      percent: Math.min(100, percent),
      status,
      type: "so-detail",
    };
  };

  return [
    buildComparedCard(
      "sp_belum_invoice",
      "Surat Pesanan Belum Invoice",
      "mdi-receipt-text-remove-outline",
      belumInvoiceRows,
      totalBulan,
    ),
    buildComparedCard(
      "sp_belum_ready",
      "Surat Pesanan Belum Ready",
      "mdi-package-variant-closed-remove",
      belumReadyRows,
      totalBulan,
    ),
    buildComparedCard(
      "sp_over_deadline",
      "Surat Pesanan Over Deadline",
      "mdi-clock-alert-outline",
      overDeadlineRows,
      totalBulan,
    ),
    buildComparedCard(
      "sp_belum_dp",
      "Surat Pesanan Belum DP",
      "mdi-cash-remove",
      belumDpRows,
      totalBulan,
    ),
    buildComparedCard(
      "sp_siap_belum_diambil",
      "Barang Siap Belum Diambil",
      "mdi-package-variant-closed-check",
      siapBelumDiambilRows,
      totalBulan,
    ),
    buildComparedCard(
      "sp_belum_lunas",
      "Surat Pesanan Belum Lunas",
      "mdi-cash-clock",
      belumLunasRows,
      totalBulan,
    ),
  ];
};

/**
 * Daftar nomor SO untuk 1 card Surat Pesanan (dipanggil saat dialog
 * detail dibuka dari Work Summary Dashboard). Dibatasi LIMIT 200 supaya
 * tidak membebani kalau jumlahnya ribuan — cukup untuk operasional
 * harian (yang paling perlu perhatian biasanya di urutan atas).
 */
const getSuratPesananDetailList = async (
  key,
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.so_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const offset = (Number(page) - 1) * Number(limit);

  const whereExtra = SP_CARD_WHERE[key];
  if (!whereExtra) throw new Error(`Card key tidak dikenal: ${key}`);

  const nominalSelectSql =
    key === "sp_belum_lunas"
      ? `(${SP_NOMINAL_SQL} - IFNULL(h.so_dp, 0))`
      : SP_NOMINAL_SQL;

  const query = `
    SELECT
      h.so_nomor AS nomor,
      DATE_FORMAT(h.so_tanggal, '%Y-%m-%d') AS tanggal,
      DATE_FORMAT(h.so_dateline, '%Y-%m-%d') AS dateline,
      c.cus_nama AS customer,
      ${nominalSelectSql} AS nominal
    FROM tso_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.so_cus_kode
    WHERE h.so_aktif = 'Y'
      AND h.so_tanggal BETWEEN ? AND ?
      ${whereExtra}
      ${branchFilter}
    ORDER BY h.so_tanggal DESC
    LIMIT ? OFFSET ?;
  `;
  const [rows] = await pool.query(query, [
    startDate,
    endDate,
    ...branchParam,
    Number(limit),
    offset,
  ]);
  return rows;
};

/**
 * TARGET ACHIEVEMENT SUMMARY untuk hero card Work Summary Dashboard.
 * KDC: agregat semua toko + breakdown per toko (untuk hover dialog).
 * Store: cuma cabangnya sendiri, breakdown kosong.
 * Growth dibandingkan bulan lalu, trend 6 bulan terakhir untuk chart.
 */
const getTargetAchievementSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || "ALL" : user.cabang;
  const isViewingAll =
    isKDC && (!user.cabangOverride || user.cabangOverride === "ALL");

  // [BARU] Pakai bulan/tahun dari periode kalau ada, fallback ke sekarang
  const now = new Date();
  const tahun = periode.tahun ? Number(periode.tahun) : now.getFullYear();
  const bulan = periode.bulan ? Number(periode.bulan) : now.getMonth() + 1;

  const trendMonths = [];
  for (let i = 5; i >= 0; i--) {
    let t = bulan - i;
    let y = tahun;
    while (t <= 0) {
      t += 12;
      y -= 1;
    }
    trendMonths.push({ tahun: y, bulan: t });
  }

  let currentRows = [];
  let prevMonthRows = [];
  const trendData = [];

  for (let idx = 0; idx < trendMonths.length; idx++) {
    const m = trendMonths[idx];
    const rows = await monitoringAchievementService.getMonthlyData({
      tahun: m.tahun,
      bulan: m.bulan,
      cabang: effectiveCabang, // BARU — pakai cabang efektif, bisa "ALL" atau kode spesifik
    });

    if (idx === trendMonths.length - 1) currentRows = rows;
    if (idx === trendMonths.length - 2) prevMonthRows = rows;

    const totalNominal = rows.reduce(
      (acc, r) => acc + Number(r.nominal || 0),
      0,
    );
    const totalTarget = rows.reduce((acc, r) => acc + Number(r.target || 0), 0);

    trendData.push({
      tahun: m.tahun,
      bulan: m.bulan,
      label: monthShortNames[m.bulan - 1],
      nominal: totalNominal,
      target: totalTarget,
      ach: totalTarget > 0 ? (totalNominal / totalTarget) * 100 : 0,
    });
  }

  const currentPoint = trendData[trendData.length - 1];
  const prevPoint = trendData[trendData.length - 2];

  const growthPercent =
    prevPoint && prevPoint.nominal > 0
      ? ((currentPoint.nominal - prevPoint.nominal) / prevPoint.nominal) * 100
      : 0;

  const prevNominalMap = {};
  prevMonthRows.forEach((r) => {
    prevNominalMap[r.kode_cabang] = Number(r.nominal || 0);
  });

  const perStore = currentRows
    .filter((r) => r.kode_cabang !== "KDC")
    .map((r) => {
      const nominal = Number(r.nominal || 0);
      const prevNominal = prevNominalMap[r.kode_cabang] || 0;
      const storeGrowth =
        prevNominal > 0
          ? ((nominal - prevNominal) / prevNominal) * 100
          : nominal > 0
            ? 100
            : 0;

      return {
        kode_cabang: r.kode_cabang,
        nama_cabang: r.nama_cabang,
        nominal,
        target: Number(r.target || 0),
        ach: Number(r.ach || 0),
        prevNominal,
        growthPercent: storeGrowth,
      };
    })
    .sort((a, b) => b.growthPercent - a.growthPercent);

  // BARU — label & flag breakdown menyesuaikan apakah sedang lihat "Semua Toko" atau 1 cabang spesifik
  const cabangLabel = isViewingAll
    ? "Semua Toko"
    : currentRows[0]?.nama_cabang || effectiveCabang;

  return {
    isKDC,
    isViewingAll, // BARU — dipakai frontend untuk tentukan tampilkan breakdown hover atau tidak
    cabangLabel,
    periodeLabel: `${monthShortNames[bulan - 1]} ${tahun}`,
    tahun,
    bulan,
    nominal: currentPoint.nominal,
    target: currentPoint.target,
    ach: currentPoint.ach,
    growthPercent,
    perStore: isViewingAll ? perStore : [], // BARU — breakdown cuma relevan kalau lihat semua
    trend: trendData,
  };
};

const KELOMPOK_CLOSE_DEF = [
  { kode: "HARGA", label: "Pertimbangan Harga" },
  { kode: "KEPASTIAN", label: "Tidak Ada Kepastian" },
  { kode: "DUPLIKAT", label: "Duplikat / Revisi Penawaran" },
  { kode: "TRANSAKSI", label: "Sudah Diproses Transaksi" },
  { kode: "KENDALA", label: "Kendala Pesanan" },
];
const KELOMPOK_CLOSE_NONE = { kode: "NONE", label: "Belum dikelompokkan" };

/**
 * PENAWARAN BELUM FOLLOW UP > 3 HARI: penawaran aktif (belum jadi SO,
 * belum di-close/alasan kosong) yang usianya sudah lebih dari 3 hari.
 * Referensi: soFormService.searchAvailablePenawaran (kondisi "penawaran
 * yang masih bisa ditarik jadi SO").
 */
const getPenawaranWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.pen_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const periodeWhere = "AND h.pen_tanggal BETWEEN ? AND ?";
  const periodeParam = [startDate, endDate];

  const PEN_AKTIF_SQL = `
    h.pen_alasan = ""
    AND NOT EXISTS (SELECT 1 FROM tso_hdr so WHERE so.so_pen_nomor = h.pen_nomor)
  `;

  // Closing = ditutup MANUAL oleh SC (pen_alasan terisi), bukan jadi SO
  const PEN_CLOSING_MANUAL_SQL = `h.pen_alasan <> ""`;

  const nominalPenSql = `(
      (SELECT SUM(dd.pend_jumlah * (dd.pend_harga - dd.pend_diskon)) FROM tpenawaran_dtl dd WHERE dd.pend_nomor = h.pen_nomor)
      - h.pen_disc
      + (h.pen_ppn / 100 * ((SELECT SUM(dd.pend_jumlah * (dd.pend_harga - dd.pend_diskon)) FROM tpenawaran_dtl dd WHERE dd.pend_nomor = h.pen_nomor) - h.pen_disc))
      + h.pen_bkrm
    )`;

  const wrap = (whereExtra) => `
    SELECT COUNT(*) AS jumlah, IFNULL(SUM(nominal), 0) AS total
    FROM (
      SELECT h.pen_nomor, ${nominalPenSql} AS nominal
      FROM tpenawaran_hdr h
      WHERE 1=1
        ${periodeWhere}
        ${whereExtra ? `AND ${whereExtra}` : ""}
        ${branchFilter}
    ) x
  `;

  const params = [...periodeParam, ...branchParam];

  const totalBulanQuery = wrap("1=1");
  const belumFollowUpQuery = wrap(
    `${PEN_AKTIF_SQL} AND h.pen_tanggal <= DATE_SUB(NOW(), INTERVAL 3 DAY)`,
  );
  const closingQuery = wrap(PEN_CLOSING_MANUAL_SQL);
  const kelompokQuery = `
    SELECT IFNULL(NULLIF(h.pen_kelompok_close, ''), 'NONE') AS kode, COUNT(*) AS jumlah
    FROM tpenawaran_hdr h
    WHERE 1=1
      ${periodeWhere}
      AND ${PEN_CLOSING_MANUAL_SQL}
      ${branchFilter}
    GROUP BY kode
  `;

  const [[totalBulanRows], [belumFollowUpRows], [closingRows], [kelompokRows]] =
    await Promise.all([
      pool.query(totalBulanQuery, params),
      pool.query(belumFollowUpQuery, params),
      pool.query(closingQuery, params),
      pool.query(kelompokQuery, params),
    ]);

  const totalBulan = Number(totalBulanRows[0]?.jumlah || 0);

  const buildComparedCard = (key, title, icon, row, totalPembanding) => {
    const jumlah = Number(row[0]?.jumlah || 0);
    const total = Number(row[0]?.total || 0);
    const percent = totalPembanding > 0 ? (jumlah / totalPembanding) * 100 : 0;

    let status = "baik";
    if (percent > 50) status = "kritis";
    else if (percent > 25) status = "perhatian";

    return {
      key,
      title,
      icon,
      current: jumlah,
      total: totalPembanding,
      nominal: total,
      percent: Math.min(100, percent),
      status,
      type: "penawaran-detail",
    };
  };

  // Sebaran alasan close per kelompok (hanya informasi, tanpa status)
  const totalClosing = Number(closingRows[0]?.jumlah || 0);
  const jumlahPerKode = new Map(
    kelompokRows.map((r) => [r.kode, Number(r.jumlah)]),
  );
  const kelompok = [...KELOMPOK_CLOSE_DEF, KELOMPOK_CLOSE_NONE]
    .map((k) => {
      const jumlah = jumlahPerKode.get(k.kode) || 0;
      return {
        kode: k.kode,
        label: k.label,
        jumlah,
        percent:
          totalClosing > 0
            ? Math.round((jumlah / totalClosing) * 1000) / 10
            : 0,
      };
    })
    .filter((k) => k.kode !== KELOMPOK_CLOSE_NONE.kode || k.jumlah > 0);

  return [
    buildComparedCard(
      "penawaran_belum_follow_up",
      "Penawaran Belum Follow Up",
      "mdi-phone-alert-outline",
      belumFollowUpRows,
      totalBulan,
    ),
    buildComparedCard(
      "penawaran_closing",
      "Closing Penawaran (Manual)",
      "mdi-close-circle-outline",
      closingRows,
      totalBulan,
    ),
    {
      key: "penawaran_close_kelompok",
      title: "Alasan Close Penawaran",
      icon: "mdi-format-list-group",
      current: totalClosing,
      total: totalBulan,
      percent: null,
      status: "netral",
      type: "penawaran-kelompok",
      kelompok,
    },
  ];
};

const getPenawaranDetailList = async (
  key,
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.pen_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const offset = (Number(page) - 1) * Number(limit);

  const PEN_AKTIF_SQL = `
    h.pen_alasan = ""
    AND NOT EXISTS (SELECT 1 FROM tso_hdr so WHERE so.so_pen_nomor = h.pen_nomor)
  `;

  const nominalPenSql = `(
      (SELECT SUM(dd.pend_jumlah * (dd.pend_harga - dd.pend_diskon)) FROM tpenawaran_dtl dd WHERE dd.pend_nomor = h.pen_nomor)
      - h.pen_disc
      + (h.pen_ppn / 100 * ((SELECT SUM(dd.pend_jumlah * (dd.pend_harga - dd.pend_diskon)) FROM tpenawaran_dtl dd WHERE dd.pend_nomor = h.pen_nomor) - h.pen_disc))
      + h.pen_bkrm
    )`;

  // Closing: semua, atau satu kelompok (penawaran_close_<KODE>)
  const kodeKelompok = key.startsWith("penawaran_close_")
    ? key.slice("penawaran_close_".length)
    : null;
  const kelompokValid = [...KELOMPOK_CLOSE_DEF, KELOMPOK_CLOSE_NONE].some(
    (k) => k.kode === kodeKelompok,
  );

  let whereExtra;
  const kelompokParam = [];
  if (key === "penawaran_belum_follow_up") {
    whereExtra = `${PEN_AKTIF_SQL} AND h.pen_tanggal <= DATE_SUB(NOW(), INTERVAL 3 DAY)`;
  } else if (kelompokValid && kodeKelompok === KELOMPOK_CLOSE_NONE.kode) {
    whereExtra = `h.pen_alasan <> "" AND IFNULL(h.pen_kelompok_close, '') = ''`;
  } else if (kelompokValid) {
    whereExtra = `h.pen_alasan <> "" AND h.pen_kelompok_close = ?`;
    kelompokParam.push(kodeKelompok);
  } else {
    whereExtra = `h.pen_alasan <> ""`; // penawaran_closing & penawaran_close_kelompok
  }

  const query = `
    SELECT
      h.pen_nomor AS nomor,
      DATE_FORMAT(h.pen_tanggal, '%Y-%m-%d') AS tanggal,
      c.cus_nama AS customer,
      h.pen_alasan AS alasan,
      h.pen_catatan_close AS catatan,
      ${nominalPenSql} AS nominal
    FROM tpenawaran_hdr h
    LEFT JOIN tcustomer c ON c.cus_kode = h.pen_cus_kode
    WHERE h.pen_tanggal BETWEEN ? AND ?
      AND ${whereExtra}
      ${branchFilter}
    ORDER BY h.pen_tanggal DESC
    LIMIT ? OFFSET ?;
  `;
  const [rows] = await pool.query(query, [
    startDate,
    endDate,
    ...kelompokParam,
    ...branchParam,
    Number(limit),
    offset,
  ]);

  // Alasan (dan catatan bila ada) ditampilkan di label customer
  return rows.map((r) => {
    const tambahan = [r.alasan, r.catatan ? `(${r.catatan})` : ""]
      .filter(Boolean)
      .join(" ");
    return {
      nomor: r.nomor,
      tanggal: r.tanggal,
      customer: tambahan ? `${r.customer} • ${tambahan}` : r.customer,
      nominal: r.nominal,
    };
  });
};

/**
 * PERMINTAAN BARANG STORE BELUM DIPROSES: Minta Barang manual (bukan
 * auto-replenishment) yang masih aktif (belum closing) dan belum
 * dibuatkan Packing List oleh DC. Populasi (Y) = seluruh Minta Barang
 * manual yang masih aktif (baik sudah maupun belum ada packing list),
 * dihitung dalam pcs & nominal — bukan jumlah dokumen.
 */
const getMintaBarangWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.mt_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const periodeWhere = "AND h.mt_tanggal BETWEEN ? AND ?";
  const periodeParam = [startDate, endDate];

  const MT_MANUAL_SQL = `h.mt_otomatis = 'N'`;
  const MT_BELUM_PL_SQL = `
    h.mt_nomor NOT IN (SELECT pl_mt_nomor FROM tpacking_list_hdr WHERE pl_mt_nomor <> '')
  `;

  const wrap = (whereExtra) => `
    SELECT
      COUNT(DISTINCT h.mt_nomor) AS dokumen,
      IFNULL(SUM(d.mtd_jumlah), 0) AS pcs,
      IFNULL(SUM(d.mtd_jumlah * IFNULL(b.brgd_harga, 0)), 0) AS nominal
    FROM tmintabarang_hdr h
    JOIN tmintabarang_dtl d ON d.mtd_nomor = h.mt_nomor
    LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.mtd_kode AND b.brgd_ukuran = d.mtd_ukuran
    WHERE ${MT_MANUAL_SQL}
      ${periodeWhere}
      ${whereExtra}
      ${branchFilter}
  `;

  const params = [...periodeParam, ...branchParam];

  // [BARU] total = SEMUA minta barang manual dibuat bulan itu (bukan cuma yang masih aktif)
  const totalBulanQuery = wrap("");
  const belumDiprosesQuery = wrap(
    `AND h.mt_closing = 'N' AND ${MT_BELUM_PL_SQL}`,
  );

  const [[totalBulanRows], [belumDiprosesRows]] = await Promise.all([
    pool.query(totalBulanQuery, params),
    pool.query(belumDiprosesQuery, params),
  ]);

  const totalDokumenBulan = Number(totalBulanRows[0]?.dokumen || 0);
  const totalPcsBulan = Number(totalBulanRows[0]?.pcs || 0);
  const dokumenBelumDiproses = Number(belumDiprosesRows[0]?.dokumen || 0);
  const pcsBelumDiproses = Number(belumDiprosesRows[0]?.pcs || 0);
  const nominalBelumDiproses = Number(belumDiprosesRows[0]?.nominal || 0);

  const percent =
    totalDokumenBulan > 0
      ? (dokumenBelumDiproses / totalDokumenBulan) * 100
      : 0;
  let status = "baik";
  if (percent > 30) status = "kritis";
  else if (percent > 10) status = "perhatian";

  return [
    {
      key: "minta_barang_belum_diproses",
      title: "Permintaan Barang Belum Diproses",
      icon: "mdi-truck-fast-outline",
      current: dokumenBelumDiproses,
      total: totalDokumenBulan,
      nominal: nominalBelumDiproses,
      percent: Math.min(100, percent),
      status,
      type: "minta-barang-detail",
      extra: { label: "pcs", current: pcsBelumDiproses, total: totalPcsBulan },
    },
  ];
};

/**
 * Daftar dokumen Minta Barang manual yang belum diproses — untuk dialog
 * detail. Menampilkan per DOKUMEN (bukan per pcs), dengan total qty &
 * nominal per dokumen supaya user bisa lihat mana yang perlu dikejar DC.
 */
const getMintaBarangDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const branchFilter = isKDC && !user.cabangOverride ? "" : "AND h.mt_cab = ?";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const offset = (Number(page) - 1) * Number(limit);

  const query = `
    SELECT
      h.mt_nomor AS nomor,
      DATE_FORMAT(h.mt_tanggal, '%Y-%m-%d') AS tanggal,
      g.gdg_nama AS customer,
      SUM(d.mtd_jumlah) AS qtyPcs,
      SUM(d.mtd_jumlah * IFNULL(b.brgd_harga, 0)) AS nominal
    FROM tmintabarang_hdr h
    JOIN tmintabarang_dtl d ON d.mtd_nomor = h.mt_nomor
    LEFT JOIN tbarangdc_dtl b ON b.brgd_kode = d.mtd_kode AND b.brgd_ukuran = d.mtd_ukuran
    LEFT JOIN tgudang g ON g.gdg_kode = h.mt_cab
    WHERE h.mt_otomatis = 'N'
      AND h.mt_closing = 'N'
      AND h.mt_tanggal BETWEEN ? AND ?
      AND h.mt_nomor NOT IN (SELECT pl_mt_nomor FROM tpacking_list_hdr WHERE pl_mt_nomor <> '')
      ${branchFilter}
    GROUP BY h.mt_nomor, h.mt_tanggal, g.gdg_nama
    ORDER BY h.mt_tanggal DESC
    LIMIT ? OFFSET ?;
  `;
  const [rows] = await pool.query(query, [
    startDate,
    endDate,
    ...branchParam,
    Number(limit),
    offset,
  ]);

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: `${r.customer || r.nomor} • ${Number(r.qtyPcs).toLocaleString("id-ID")} pcs`,
    nominal: Number(r.nominal || 0),
  }));
};

/**
 * Helper filter cabang customer — mengikuti pola persis
 * customerService.getAllCustomers: KPR pakai flag franchise, KDC lihat
 * semua, cabang lain match prefix kode customer (3 huruf pertama).
 */
const getCustomerBranchFilter = (cabang) => {
  if (!cabang) return { sql: "", params: [] };
  const branch = cabang.toUpperCase();
  if (branch === "KPR") {
    return { sql: "AND c.cus_franchise = 'Y'", params: [] };
  }
  return { sql: "AND LEFT(c.cus_kode, 3) = ?", params: [branch] };
};

/**
 * CUSTOMER BARU BULAN INI: customer yang date_create-nya jatuh di bulan
 * berjalan. Neutral — tanpa pembanding, karena "customer baru" tidak
 * punya populasi total yang relevan untuk dijadikan rasio.
 */
const getCustomerBaruWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchFilter = getCustomerBranchFilter(effectiveCabang);
  const { startDate, endDate } = resolvePeriodeRange(periode);

  const baruQuery = `
    SELECT COUNT(*) AS jumlah
    FROM tcustomer c
    WHERE c.date_create BETWEEN ? AND ?
      ${branchFilter.sql}
  `;
  // [BARU] total pembanding = SELURUH customer (tanpa batas tanggal),
  // sesuai instruksi — bukan "total dokumen bulan itu" seperti card lain.
  const totalCustomerQuery = `
    SELECT COUNT(*) AS jumlah
    FROM tcustomer c
    WHERE 1=1
      ${branchFilter.sql}
  `;

  const [[baruRows], [totalRows]] = await Promise.all([
    pool.query(baruQuery, [startDate, endDate, ...branchFilter.params]),
    pool.query(totalCustomerQuery, branchFilter.params),
  ]);

  const jumlah = Number(baruRows[0]?.jumlah || 0);
  const totalCustomer = Number(totalRows[0]?.jumlah || 0);
  const percent = totalCustomer > 0 ? (jumlah / totalCustomer) * 100 : 0;

  return {
    key: "customer_baru",
    title: "Customer Baru Bulan Ini",
    icon: "mdi-account-plus-outline",
    current: jumlah,
    total: totalCustomer,
    nominal: undefined,
    percent: Math.min(100, percent),
    status: "baik", // makin banyak customer baru dari total, makin baik — tidak perlu ambang kritis
    type: "customer-detail",
  };
};

/**
 * Daftar customer baru bulan ini — untuk dialog detail. Cukup kode &
 * nama customer (sesuai definisi bisnis), tanpa nominal.
 */
const getCustomerBaruDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchFilter = getCustomerBranchFilter(effectiveCabang);
  const offset = (Number(page) - 1) * Number(limit);

  // [FIX] Pakai resolvePeriodeRange, bukan lagi startOfMonth(new Date())
  // yang selalu bulan berjalan — supaya konsisten dengan filter bulan
  // yang sudah dipilih di dashboard (sama seperti card lain).
  const { startDate, endDate } = resolvePeriodeRange(periode);

  const query = `
    SELECT
      c.cus_kode AS nomor,
      DATE_FORMAT(c.date_create, '%Y-%m-%d') AS tanggal,
      c.cus_nama AS customer
    FROM tcustomer c
    WHERE c.date_create BETWEEN ? AND ?
      ${branchFilter.sql}
    ORDER BY c.date_create DESC
    LIMIT ? OFFSET ?;
  `;
  const [rows] = await pool.query(query, [
    startDate,
    endDate,
    ...branchFilter.params,
    Number(limit),
    offset,
  ]);
  return rows;
};

/**
 * REPEAT ORDER BULAN INI: customer (BUKAN "RETAIL" generik) yang closing
 * (invoice) lebih dari 1 kali di bulan berjalan. Cabang ditentukan dari
 * inv_cab pada invoice-nya sendiri (bukan prefix kode customer), karena
 * sebagian customer masih pakai format kode lama (K-XXXXX) tanpa prefix
 * cabang. Pembanding (Y) = total customer non-Retail pada cabang yang
 * sama (dari invoice), atau semua customer kalau KDC.
 */
const getRepeatOrderWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const invBranchFilter = effectiveCabang ? "AND h.inv_cab = ?" : "";
  const invBranchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);

  const repeatQuery = `
    SELECT COUNT(*) AS jumlah, IFNULL(SUM(nominal), 0) AS total
    FROM (
      SELECT h.inv_cus_kode,
        SUM(
          (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor)
          - h.inv_disc
          + (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
          + h.inv_bkrm
        ) AS nominal
      FROM tinv_hdr h
      INNER JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
      WHERE h.inv_sts_pro = 0
        AND h.inv_tanggal BETWEEN ? AND ?
        AND c.cus_nama NOT LIKE 'RETAIL%'
        ${invBranchFilter}
      GROUP BY h.inv_cus_kode
      HAVING COUNT(DISTINCT h.inv_nomor) > 1
    ) x
  `;

  // [BARU] total pembanding = customer unik (non-Retail) yang transaksi
  // di bulan itu (bukan lagi all-time), supaya konsisten "per bulan"
  const totalCustomerQuery = `
    SELECT COUNT(DISTINCT h.inv_cus_kode) AS jumlah
    FROM tinv_hdr h
    INNER JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
    WHERE h.inv_sts_pro = 0
      AND h.inv_tanggal BETWEEN ? AND ?
      AND c.cus_nama NOT LIKE 'RETAIL%'
      ${invBranchFilter}
  `;

  const [[repeatRows], [totalRows]] = await Promise.all([
    pool.query(repeatQuery, [startDate, endDate, ...invBranchParam]),
    pool.query(totalCustomerQuery, [startDate, endDate, ...invBranchParam]),
  ]);

  const jumlah = Number(repeatRows[0]?.jumlah || 0);
  const totalNominal = Number(repeatRows[0]?.total || 0);
  const totalCustomer = Number(totalRows[0]?.jumlah || 0);
  const percent = totalCustomer > 0 ? (jumlah / totalCustomer) * 100 : 0;

  let status = "baik";
  if (percent < 5) status = "kritis";
  else if (percent < 15) status = "perhatian";

  return {
    key: "repeat_order",
    title: "Repeat Order Bulan Ini",
    icon: "mdi-account-sync-outline",
    current: jumlah,
    total: totalCustomer,
    nominal: totalNominal,
    percent: Math.min(100, percent),
    status,
    type: "customer-detail",
  };
};

/**
 * Daftar customer repeat order — kode, nama, jumlah order, dan nominal
 * total transaksinya (exclude "RETAIL").
 */
const getRepeatOrderDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const offset = (Number(page) - 1) * Number(limit);

  const invBranchFilter = effectiveCabang ? "AND h.inv_cab = ?" : "";
  const invBranchParam = effectiveCabang ? [effectiveCabang] : [];

  const { startDate, endDate } = resolvePeriodeRange(periode);

  const query = `
    SELECT
      c.cus_kode AS nomor,
      c.cus_nama AS customer,
      COUNT(DISTINCT h.inv_nomor) AS jumlahOrder,
      SUM(
        (SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor)
        - h.inv_disc
        + (h.inv_ppn / 100 * ((SELECT SUM(dd.invd_jumlah * (dd.invd_harga - dd.invd_diskon)) FROM tinv_dtl dd WHERE dd.invd_inv_nomor = h.inv_nomor) - h.inv_disc))
        + h.inv_bkrm
      ) AS nominal
    FROM tinv_hdr h
    INNER JOIN tcustomer c ON c.cus_kode = h.inv_cus_kode
    WHERE h.inv_sts_pro = 0
      AND h.inv_tanggal BETWEEN ? AND ?
      AND c.cus_nama NOT LIKE 'RETAIL%'
      ${invBranchFilter}
    GROUP BY c.cus_kode, c.cus_nama
    HAVING COUNT(DISTINCT h.inv_nomor) > 1
    ORDER BY nominal DESC
    LIMIT ? OFFSET ?;
  `;
  const [rows] = await pool.query(query, [
    startDate,
    endDate,
    ...invBranchParam,
    Number(limit),
    offset,
  ]);

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: undefined,
    customer: `${r.customer} • ${r.jumlahOrder}x order`,
    nominal: Number(r.nominal || 0),
  }));
};

// =========================================================================
// PENGAJUAN HARGA OPEN
// Status efektif meniru getPriceProposals (priceProposalService): status
// kosong/DRAFT yang sudah punya approval lama dianggap LEGACY_APPROVED.
// OPEN = masih berjalan, dari DRAFT sampai READY_STORE.
// =========================================================================
const PH_STATUS_EFEKTIF_SQL = `CASE
    WHEN (h.ph_status IS NULL OR h.ph_status = 'DRAFT')
      AND h.ph_apv IS NOT NULL AND h.ph_apv <> ''
    THEN 'LEGACY_APPROVED'
    ELSE IFNULL(h.ph_status, 'DRAFT')
  END`;

const PH_OPEN_STATUSES = [
  "DRAFT",
  "ACC_CUSTOMER",
  "ACC_FINANCE",
  "MENUNGGU_DC",
  "ACC_DC",
  "PRODUKSI",
  "BARANG_DITERIMA_DC",
  "READY_STORE",
];
// Konstanta internal (bukan input user), aman di-inline ke SQL
const PH_OPEN_IN_SQL = PH_OPEN_STATUSES.map((s) => `'${s}'`).join(",");

const statusDariRasio = (percent) =>
  percent > 50 ? "kritis" : percent > 25 ? "perhatian" : "baik";

const getPengajuanHargaWorkSummary = async (user, periode = {}) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchFilter = effectiveCabang ? "AND h.ph_cab = ?" : "";
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);

  const [rows] = await pool.query(
    `SELECT
       COUNT(*) AS total,
       IFNULL(SUM(CASE WHEN ${PH_STATUS_EFEKTIF_SQL} IN (${PH_OPEN_IN_SQL}) THEN 1 ELSE 0 END), 0) AS jumlah_open
     FROM tpengajuanharga h
     WHERE h.ph_tanggal BETWEEN ? AND ?
       ${branchFilter}`,
    [startDate, endDate, ...branchParam],
  );

  const total = Number(rows[0]?.total || 0);
  const jumlahOpen = Number(rows[0]?.jumlah_open || 0);
  const percent = total > 0 ? (jumlahOpen / total) * 100 : 0;

  return {
    key: "pengajuan_harga_open",
    title: "Pengajuan Harga Open",
    icon: "mdi-tag-text-outline",
    current: jumlahOpen,
    total,
    nominal: undefined,
    percent: Math.min(100, percent),
    status: statusDariRasio(percent),
    type: "ph-detail",
  };
};

// Terlama di atas: yang paling lama menggantung paling perlu dikejar
const getPengajuanHargaDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const isKDC = user.cabang === "KDC";
  const effectiveCabang = isKDC ? user.cabangOverride || null : user.cabang;
  const branchFilter = effectiveCabang ? "AND h.ph_cab = ?" : "";
  const branchParam = effectiveCabang ? [effectiveCabang] : [];
  const { startDate, endDate } = resolvePeriodeRange(periode);
  const offset = (Number(page) - 1) * Number(limit);

  const [rows] = await pool.query(
    `SELECT
       h.ph_nomor AS nomor,
       DATE_FORMAT(h.ph_tanggal, '%Y-%m-%d') AS tanggal,
       c.cus_nama AS customer,
       ${PH_STATUS_EFEKTIF_SQL} AS status
     FROM tpengajuanharga h
     LEFT JOIN tcustomer c ON c.cus_kode = h.ph_kd_cus
     WHERE h.ph_tanggal BETWEEN ? AND ?
       AND ${PH_STATUS_EFEKTIF_SQL} IN (${PH_OPEN_IN_SQL})
       ${branchFilter}
     ORDER BY h.ph_tanggal ASC, h.ph_nomor ASC
     LIMIT ? OFFSET ?`,
    [startDate, endDate, ...branchParam, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: r.customer || "-",
    status: PH_STATUS_LABEL[r.status] || r.status,
  }));
};

// =========================================================================
// STOK MINUS (real time, tidak ikut filter bulan)
// Stok = SUM(masuk - keluar) per barang + ukuran + gudang dari tmasterstok
// (rak), sama dengan Laporan Stok Minus tapi tanpa batas tanggal.
// User KDC tanpa pilihan cabang = semua gudang.
// =========================================================================
const STOK_MINUS_BATAS_KRITIS = 10; // > 10 item = kritis, 1-10 = perlu perhatian
const STOK_MINUS_PREVIEW_LIMIT = 5;
const STOK_MINUS_TTL_MS = 60 * 1000;

const STOK_MINUS_SELECT_SQL = `
  x.mst_brg_kode AS kode,
  TRIM(CONCAT(
    IFNULL(a.brg_jeniskaos,''), ' ', IFNULL(a.brg_tipe,''), ' ',
    IFNULL(a.brg_lengan,''), ' ', IFNULL(a.brg_jeniskain,''), ' ',
    IFNULL(a.brg_warna,'')
  )) AS nama,
  x.mst_ukuran AS ukuran,
  IFNULL(g.gdg_nama, x.mst_cab) AS cabang,
  x.stok AS qty`;

const stokMinusFromSql = (branchFilter) => `
  FROM (
    SELECT mst_brg_kode, mst_ukuran, mst_cab,
           SUM(mst_stok_in - mst_stok_out) AS stok
    FROM tmasterstok
    WHERE mst_aktif = 'Y' ${branchFilter}
    GROUP BY mst_brg_kode, mst_ukuran, mst_cab
    HAVING SUM(mst_stok_in - mst_stok_out) < 0
  ) x
  JOIN tbarangdc a ON a.brg_kode = x.mst_brg_kode AND a.brg_logstok = 'Y'
  LEFT JOIN tgudang g ON g.gdg_kode = x.mst_cab`;

const resolveStokMinusCabang = (user) =>
  user.cabang === "KDC" ? user.cabangOverride || null : user.cabang;

const queryStokMinus = async (cabang) => {
  const branchFilter = cabang ? "AND mst_cab = ?" : "";
  const params = cabang ? [cabang] : [];

  // Window function: total item & total pcs dihitung dari SELURUH hasil,
  // walau yang dikembalikan hanya N baris teratas
  const [rows] = await pool.query(
    `SELECT ${STOK_MINUS_SELECT_SQL},
            COUNT(*) OVER () AS total_item,
            SUM(x.stok) OVER () AS total_pcs
     ${stokMinusFromSql(branchFilter)}
     ORDER BY x.stok ASC, x.mst_brg_kode ASC, x.mst_ukuran ASC
     LIMIT ${STOK_MINUS_PREVIEW_LIMIT}`,
    params,
  );

  return {
    jumlah: Number(rows[0]?.total_item || 0),
    pcs: Number(rows[0]?.total_pcs || 0),
    preview: rows.map((r) => ({
      kode: r.kode,
      nama: r.nama,
      ukuran: r.ukuran,
      cabang: r.cabang,
      qty: Number(r.qty),
    })),
  };
};

// Cache 60 detik per cabang (promise-nya yang disimpan, jadi request
// serentak dan polling 30 detik tidak menembak query berat berulang)
const stokMinusCache = new Map();
const getStokMinusSnapshot = (cabang) => {
  const key = cabang || "ALL";
  const hit = stokMinusCache.get(key);
  if (hit && Date.now() - hit.at < STOK_MINUS_TTL_MS) return hit.promise;

  const promise = queryStokMinus(cabang).catch((err) => {
    stokMinusCache.delete(key);
    throw err;
  });
  stokMinusCache.set(key, { at: Date.now(), promise });
  return promise;
};

const getStokMinusWorkSummary = async (user) => {
  const snapshot = await getStokMinusSnapshot(resolveStokMinusCabang(user));

  let status = "baik";
  if (snapshot.jumlah > STOK_MINUS_BATAS_KRITIS) status = "kritis";
  else if (snapshot.jumlah > 0) status = "perhatian";

  return {
    key: "stok_minus",
    title: "Stok Minus",
    icon: "mdi-package-variant-remove",
    current: snapshot.jumlah,
    total: null,
    percent: null,
    status,
    type: "stok-detail",
    pcsMinus: snapshot.pcs,
    preview: snapshot.preview,
  };
};

// Detail dibuat live (tanpa cache) karena dialog dibuka atas aksi user
const getStokMinusDetailList = async (user, page = 1, limit = 30) => {
  const cabang = resolveStokMinusCabang(user);
  const branchFilter = cabang ? "AND mst_cab = ?" : "";
  const params = cabang ? [cabang] : [];
  const offset = (Number(page) - 1) * Number(limit);

  const [rows] = await pool.query(
    `SELECT ${STOK_MINUS_SELECT_SQL}
     ${stokMinusFromSql(branchFilter)}
     ORDER BY x.stok ASC, x.mst_brg_kode ASC, x.mst_ukuran ASC, x.mst_cab ASC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.kode,
    customer: r.nama,
    ukuran: r.ukuran,
    cabang: r.cabang,
    qty: Number(r.qty),
  }));
};

// =========================================================================
// CARD TOTAL TANPA PEMBANDING (PET DTF, Retur, Refund) + PEMINJAMAN
// Rentang tanggal setengah terbuka (>= awal, < akhir + 1 hari): benar untuk
// kolom DATE maupun DATETIME. BETWEEN dengan tanggal saja memotong transaksi
// di hari terakhir bulan.
// =========================================================================
const resolveCardCabang = (user) =>
  user.cabang === "KDC" ? user.cabangOverride || null : user.cabang;

const rentangSql = (kolom) =>
  `${kolom} >= ? AND ${kolom} < DATE_ADD(?, INTERVAL 1 DAY)`;

const buildCardTotal = ({
  key,
  title,
  current,
  unit,
  fractionDigits = 0,
  type,
  nominal,
}) => ({
  key,
  title,
  current,
  total: null,
  percent: null,
  status: "netral",
  type,
  unit,
  fractionDigits,
  ...(nominal ? { nominal } : {}),
});

// ---- PET DTF: realisasi panjang (tdtf, jenis order SD) -------------------
// Panjang diambil sekali per nomor LHK (MAX), sama dengan Lap. LHK
// (lhkSoDtfService.getLhkList). Cabang = cabang pengerja LHK (d.cab).
const PET_DTF_JENIS_ORDER = "SD";

const petDtfFilter = (user, periode) => {
  const cabang = resolveCardCabang(user);
  const { startDate, endDate } = resolvePeriodeRange(periode);
  return {
    where: `d.jo_kode = ? AND ${rentangSql("d.tanggal")} ${cabang ? "AND d.cab = ?" : ""}`,
    params: [
      PET_DTF_JENIS_ORDER,
      startDate,
      endDate,
      ...(cabang ? [cabang] : []),
    ],
  };
};

// Daftar tanggal 'yyyy-MM-dd' dari awal sampai akhir rentang (aritmetika UTC, bebas geseran zona waktu)
const hariDalamRentang = (startDate, endDate) => {
  const [y1, m1, d1] = startDate.split("-").map(Number);
  const [y2, m2, d2] = endDate.split("-").map(Number);
  const akhir = Date.UTC(y2, m2 - 1, d2);
  const hasil = [];
  for (let t = Date.UTC(y1, m1 - 1, d1); t <= akhir; t += 86400000) {
    hasil.push(new Date(t).toISOString().slice(0, 10));
  }
  return hasil;
};

const getPetDtfWorkSummary = async (user, periode = {}) => {
  const { where, params } = petDtfFilter(user, periode);
  const { startDate, endDate } = resolvePeriodeRange(periode);

  // Satu query: total, jumlah LHK, dan pemakaian per hari
  const [rows] = await pool.query(
    `SELECT DATE_FORMAT(x.hari, '%Y-%m-%d') AS tanggal,
            SUM(x.panjang) / 100 AS meter,
            COUNT(*) AS jumlah_lhk
     FROM (
       SELECT d.lhk_nomor, DATE(MIN(d.tanggal)) AS hari, MAX(d.panjang) AS panjang
       FROM tdtf d
       WHERE ${where}
       GROUP BY d.lhk_nomor
     ) x
     GROUP BY x.hari
     ORDER BY x.hari`,
    params,
  );

  const perHari = new Map(rows.map((r) => [r.tanggal, Number(r.meter) || 0]));
  const harian = hariDalamRentang(startDate, endDate).map((tanggal) => ({
    tanggal,
    meter: Math.round((perHari.get(tanggal) || 0) * 100) / 100,
  }));
  const totalMeter = rows.reduce((acc, r) => acc + (Number(r.meter) || 0), 0);
  const jumlahLhk = rows.reduce(
    (acc, r) => acc + (Number(r.jumlah_lhk) || 0),
    0,
  );

  return {
    ...buildCardTotal({
      key: "pet_dtf_panjang",
      title: "Pemakaian PET DTF",
      current: Math.round(totalMeter * 100) / 100,
      unit: "m",
      fractionDigits: 1,
      type: "pet-detail",
    }),
    jumlahLhk,
    harian,
  };
};

const getPetDtfDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const { where, params } = petDtfFilter(user, periode);
  const offset = (Number(page) - 1) * Number(limit);

  const [rows] = await pool.query(
    `SELECT d.lhk_nomor AS nomor,
            DATE_FORMAT(MIN(d.tanggal), '%Y-%m-%d') AS tanggal,
            MAX(IFNULL(g.gdg_nama, d.cab)) AS store,
            MAX(d.panjang) / 100 AS panjang
     FROM tdtf d
     LEFT JOIN tgudang g ON g.gdg_kode = d.cab
     WHERE ${where}
     GROUP BY d.lhk_nomor
     ORDER BY MIN(d.tanggal) DESC, d.lhk_nomor DESC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: r.store,
    qty: Number(r.panjang) || 0,
  }));
};

// ---- Retur: jumlah dokumen trj_hdr (semua jenis) --------------------------
const returFilter = (user, periode) => {
  const cabang = resolveCardCabang(user);
  const { startDate, endDate } = resolvePeriodeRange(periode);
  return {
    where: `${rentangSql("h.rj_tanggal")} ${cabang ? "AND h.rj_cab = ?" : ""}`,
    params: [startDate, endDate, ...(cabang ? [cabang] : [])],
  };
};

// Rumus nominal sama dengan returJualService.getList (setelah diskon dan PPN)
const RETUR_NOMINAL_SQL = `(
  SELECT ROUND(SUM(d.rjd_jumlah * (d.rjd_harga - d.rjd_diskon)) - h.rj_disc
         + (h.rj_ppn / 100 * (SUM(d.rjd_jumlah * (d.rjd_harga - d.rjd_diskon)) - h.rj_disc)))
  FROM trj_dtl d WHERE d.rjd_nomor = h.rj_nomor
)`;

const getReturWorkSummary = async (user, periode = {}) => {
  const { where, params } = returFilter(user, periode);
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS jumlah, IFNULL(SUM(x.nominal), 0) AS nominal
     FROM (
       SELECT ${RETUR_NOMINAL_SQL} AS nominal
       FROM trj_hdr h
       WHERE ${where}
     ) x`,
    params,
  );

  return buildCardTotal({
    key: "retur_jual",
    title: "Jumlah Retur",
    current: Number(rows[0]?.jumlah || 0),
    unit: "dokumen",
    type: "retur-detail",
    nominal: Number(rows[0]?.nominal || 0),
  });
};

const getReturDetailList = async (user, periode = {}, page = 1, limit = 30) => {
  const { where, params } = returFilter(user, periode);
  const offset = (Number(page) - 1) * Number(limit);

  const [rows] = await pool.query(
    `SELECT h.rj_nomor AS nomor,
            DATE_FORMAT(h.rj_tanggal, '%Y-%m-%d') AS tanggal,
            c.cus_nama AS customer,
            ${RETUR_NOMINAL_SQL} AS nominal
     FROM trj_hdr h
     LEFT JOIN tcustomer c ON c.cus_kode = h.rj_cus_kode
     WHERE ${where}
     ORDER BY h.rj_tanggal DESC, h.rj_nomor DESC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: r.customer || "-",
    nominal: Number(r.nominal) || 0,
  }));
};

// ---- Refund: jumlah dokumen trefund_hdr berstatus APPROVE -----------------
// Cabang dari 3 huruf awal nomor refund (sama dengan refundService).
const refundFilter = (user, periode) => {
  const cabang = resolveCardCabang(user);
  const { startDate, endDate } = resolvePeriodeRange(periode);
  return {
    where: `h.rf_status = 'APPROVE' AND ${rentangSql("h.rf_tanggal")} ${
      cabang ? "AND LEFT(h.rf_nomor, 3) = ?" : ""
    }`,
    params: [startDate, endDate, ...(cabang ? [cabang] : [])],
  };
};

const getRefundWorkSummary = async (user, periode = {}) => {
  const { where, params } = refundFilter(user, periode);
  const [rows] = await pool.query(
    `SELECT COUNT(DISTINCT h.rf_nomor) AS jumlah,
            IFNULL(SUM(d.rfd_refund), 0) AS nominal
     FROM trefund_hdr h
     LEFT JOIN trefund_dtl d ON d.rfd_nomor = h.rf_nomor
     WHERE ${where}`,
    params,
  );

  return buildCardTotal({
    key: "refund_approve",
    title: "Jumlah Refund",
    current: Number(rows[0]?.jumlah || 0),
    unit: "dokumen",
    type: "refund-detail",
    nominal: Number(rows[0]?.nominal || 0),
  });
};

const getRefundDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const { where, params } = refundFilter(user, periode);
  const offset = (Number(page) - 1) * Number(limit);

  // Nominal = total rfd_refund (kolom "Nominal Approval" di export refund)
  const [rows] = await pool.query(
    `SELECT h.rf_nomor AS nomor,
            DATE_FORMAT(h.rf_tanggal, '%Y-%m-%d') AS tanggal,
            GROUP_CONCAT(DISTINCT c.cus_nama ORDER BY c.cus_nama SEPARATOR ', ') AS customer,
            IFNULL(SUM(d.rfd_refund), 0) AS nominal
     FROM trefund_hdr h
     LEFT JOIN trefund_dtl d ON d.rfd_nomor = h.rf_nomor
     LEFT JOIN tcustomer c ON c.cus_kode = d.rfd_cus_kode
     WHERE ${where}
     GROUP BY h.rf_nomor, h.rf_tanggal
     ORDER BY h.rf_tanggal DESC, h.rf_nomor DESC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: r.customer || "-",
    nominal: Number(r.nominal) || 0,
  }));
};

// ---- Peminjaman: belum kembali dan lewat batas, dari peminjaman bulan ini --
// Kondisi sama dengan notifikasi peminjaman overdue di beranda
// (pj_status_kembali = 'N' dan lebih dari 14 hari sejak tanggal pinjam).
const PEMINJAMAN_BATAS_HARI = 14;
const PEMINJAMAN_TERLAMBAT_SQL = `h.pj_status_kembali = 'N' AND DATEDIFF(CURDATE(), h.pj_tanggal) > ${PEMINJAMAN_BATAS_HARI}`;

const peminjamanFilter = (user, periode) => {
  const cabang = resolveCardCabang(user);
  const { startDate, endDate } = resolvePeriodeRange(periode);
  return {
    where: `${rentangSql("h.pj_tanggal")} ${cabang ? "AND h.pj_cab = ?" : ""}`,
    params: [startDate, endDate, ...(cabang ? [cabang] : [])],
  };
};

const getPeminjamanWorkSummary = async (user, periode = {}) => {
  const { where, params } = peminjamanFilter(user, periode);
  const [rows] = await pool.query(
    `SELECT COUNT(*) AS total,
            IFNULL(SUM(CASE WHEN ${PEMINJAMAN_TERLAMBAT_SQL} THEN 1 ELSE 0 END), 0) AS jumlah_terlambat
     FROM tpeminjaman_hdr h
     WHERE ${where}`,
    params,
  );

  const total = Number(rows[0]?.total || 0);
  const terlambat = Number(rows[0]?.jumlah_terlambat || 0);
  const percent = total > 0 ? (terlambat / total) * 100 : 0;

  return {
    key: "peminjaman_belum_kembali",
    title: "Peminjaman Belum Kembali",
    current: terlambat,
    total,
    percent: Math.min(100, percent),
    status: statusDariRasio(percent),
    type: "pinjam-detail",
  };
};

// Terlama di atas: yang paling lama menggantung paling perlu dikejar
const getPeminjamanDetailList = async (
  user,
  periode = {},
  page = 1,
  limit = 30,
) => {
  const { where, params } = peminjamanFilter(user, periode);
  const offset = (Number(page) - 1) * Number(limit);

  const [rows] = await pool.query(
    `SELECT h.pj_nomor AS nomor,
            DATE_FORMAT(h.pj_tanggal, '%Y-%m-%d') AS tanggal,
            CONCAT_WS(' - ', h.pj_cab, h.pj_nama) AS peminjam,
            DATEDIFF(CURDATE(), h.pj_tanggal) - ${PEMINJAMAN_BATAS_HARI} AS terlambat
     FROM tpeminjaman_hdr h
     WHERE ${where} AND ${PEMINJAMAN_TERLAMBAT_SQL}
     ORDER BY h.pj_tanggal ASC, h.pj_nomor ASC
     LIMIT ? OFFSET ?`,
    [...params, Number(limit), offset],
  );

  return rows.map((r) => ({
    nomor: r.nomor,
    tanggal: r.tanggal,
    customer: r.peminjam || "-",
    qty: Number(r.terlambat) || 0,
  }));
};

// =========================================================================
// INFO RUMUS PER CARD (tampil di popover ikon (i)).
// Ambang di sini WAJIB sinkron dengan ambang di fungsi builder masing-masing.
// =========================================================================
const AMBANG_RASIO_STANDAR =
  "Baik sampai 25%, Perlu perhatian di atas 25%, Kritis di atas 50%.";
const CATATAN_NOMINAL_SP =
  "Nominal = nilai SP setelah diskon, PPN, dan ongkos kirim.";

const CARD_FORMULA = {
  sp_belum_invoice: {
    definisi: "Surat Pesanan aktif bulan ini yang belum dibuatkan invoice.",
    rumus: "SP belum invoice ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: CATATAN_NOMINAL_SP,
  },
  sp_belum_ready: {
    definisi:
      "SP bulan ini yang belum diinvoice dan masih punya item yang jumlahnya lebih besar dari stok pesanan yang sudah disiapkan.",
    rumus: "SP belum ready ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: CATATAN_NOMINAL_SP,
  },
  sp_over_deadline: {
    definisi:
      "SP bulan ini yang tanggal deadline-nya sudah lewat dan belum diinvoice.",
    rumus: "SP over deadline ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: CATATAN_NOMINAL_SP,
  },
  sp_belum_dp: {
    definisi: "SP bulan ini yang belum diinvoice dan belum ada DP sama sekali.",
    rumus: "SP belum DP ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: CATATAN_NOMINAL_SP,
  },
  sp_siap_belum_diambil: {
    definisi:
      "SP bulan ini yang seluruh itemnya sudah ready di stok pesanan, tetapi belum diinvoice (belum diambil customer).",
    rumus: "SP siap belum diambil ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: CATATAN_NOMINAL_SP,
  },
  sp_belum_lunas: {
    definisi:
      "SP bulan ini yang belum diinvoice, sudah ada DP, tetapi DP masih lebih kecil dari nilai SP.",
    rumus: "SP belum lunas ÷ semua SP aktif bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan: "Nominal = sisa yang belum dibayar (nilai SP dikurangi DP).",
  },
  penawaran_belum_follow_up: {
    definisi:
      "Penawaran bulan ini yang belum jadi SP, belum ditutup, dan sudah lebih dari 3 hari sejak dibuat.",
    rumus: "Penawaran belum follow up ÷ semua penawaran bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
  },
  penawaran_closing: {
    definisi:
      "Penawaran bulan ini yang ditutup manual oleh SC (alasan penutupan terisi).",
    rumus: "Penawaran ditutup manual ÷ semua penawaran bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan:
      "Bukan penawaran yang berhasil jadi SP, melainkan yang tidak dilanjutkan.",
  },
  penawaran_close_kelompok: {
    definisi:
      "Sebaran penawaran bulan ini yang ditutup manual, dikelompokkan menurut kelompok alasan yang dipilih SC.",
    rumus: "Jumlah per kelompok ÷ total penawaran ditutup manual × 100%",
    ambang: "Hanya informasi, tidak ada status.",
    catatan:
      "Penawaran yang ditutup sebelum fitur kelompok ada tampil sebagai Belum dikelompokkan.",
  },
  pengajuan_harga_open: {
    definisi:
      "Pengajuan harga bulan ini yang masih berjalan, dari status Draft sampai Ready di Store.",
    rumus: "PH open ÷ semua PH yang dibuat bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan:
      "Tidak dihitung sebagai open: Closed, Ditolak, Dibatalkan, dan data lama tanpa status.",
  },
  minta_barang_belum_diproses: {
    definisi:
      "Permintaan barang manual dari store bulan ini yang belum ditutup dan belum dibuatkan Packing List oleh DC.",
    rumus:
      "Dokumen belum diproses ÷ semua dokumen permintaan manual bulan ini × 100%",
    ambang: "Baik sampai 10%, Perlu perhatian di atas 10%, Kritis di atas 30%.",
    catatan:
      "Permintaan otomatis tidak dihitung. Nominal = jumlah pcs × harga dasar barang.",
  },
  customer_baru: {
    definisi: "Customer yang didaftarkan pada bulan terpilih.",
    rumus: "Customer baru ÷ seluruh customer (semua waktu) × 100%",
    ambang: "Hanya informasi, tidak ada status kritis.",
  },
  repeat_order: {
    definisi:
      "Customer (selain RETAIL) yang punya lebih dari 1 invoice pada bulan terpilih.",
    rumus:
      "Customer repeat ÷ customer non-RETAIL yang bertransaksi bulan ini × 100%",
    ambang:
      "Makin tinggi makin baik: Baik mulai 15%, Perlu perhatian 5% sampai di bawah 15%, Kritis di bawah 5%.",
  },
  produksi_terlambat: {
    definisi:
      "SO/SPK Kaosan yang dibuat bulan ini, belum selesai, dan tanggal deadline-nya sudah lewat.",
    rumus: "SO terlambat ÷ semua SPK dan SO Kaosan yang masih terbuka × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan:
      "Hanya yang terhubung ke Pengajuan Harga. Terlambat dihitung terhadap hari ini.",
  },
  stok_minus: {
    definisi:
      "Kombinasi barang, ukuran, dan gudang yang stok akhirnya di bawah nol.",
    rumus:
      "Stok = total masuk − total keluar; dihitung bila hasilnya kurang dari 0",
    ambang: `Baik: 0 item. Perlu perhatian: 1 sampai ${STOK_MINUS_BATAS_KRITIS} item. Kritis: lebih dari ${STOK_MINUS_BATAS_KRITIS} item.`,
    catatan:
      "Real time, tidak mengikuti filter bulan; disegarkan maksimal tiap 60 detik. Hanya barang yang stoknya dicatat, tidak termasuk stok pesanan.",
  },
  pet_dtf_panjang: {
    definisi:
      "Total panjang PET DTF yang terpakai pada LHK jenis order SD di bulan terpilih, dalam meter.",
    rumus: "Jumlah panjang tiap nomor LHK (jenis order SD) ÷ 100",
    ambang: "Hanya informasi, tidak ada status.",
    catatan:
      "Panjang di LHK dicatat dalam cm, lalu dikonversi ke meter di sini. Diambil sekali per nomor LHK dan sudah termasuk buangan. Cabang mengikuti cabang pengerja LHK.",
  },
  retur_jual: {
    definisi: "Jumlah dokumen retur jual yang dibuat di bulan terpilih.",
    rumus:
      "Jumlah dokumen retur (tukar barang, retur online, dan pengembalian)",
    ambang: "Hanya informasi, tidak ada status.",
    catatan: "Satu dokumen dihitung satu, berapa pun jumlah barangnya.",
  },
  refund_approve: {
    definisi:
      "Jumlah dokumen refund yang sudah disetujui (status APPROVE) dengan tanggal di bulan terpilih.",
    rumus: "Jumlah dokumen refund berstatus APPROVE",
    ambang: "Hanya informasi, tidak ada status.",
    catatan:
      "Refund yang menunggu ACC, ditolak, atau dibatalkan tidak dihitung. Cabang diambil dari 3 huruf awal nomor refund.",
  },
  peminjaman_belum_kembali: {
    definisi:
      "Peminjaman barang bulan ini yang belum kembali dan sudah lewat batas 14 hari sejak tanggal pinjam.",
    rumus:
      "Peminjaman belum kembali dan lewat 14 hari ÷ semua peminjaman bulan ini × 100%",
    ambang: AMBANG_RASIO_STANDAR,
    catatan:
      "Hanya peminjaman yang dibuat di bulan terpilih: pinjaman bulan lalu yang masih menggantung tidak ikut, dan pinjaman akhir bulan belum sempat lewat tempo.",
  },
};

/**
 * WORK SUMMARY DASHBOARD: agregat semua card "Summary Hasil Pekerjaan".
 * Bertahap — card lain (Mockup, Random Stok, Permintaan Barang, Omzet
 * Barang Jadi) menyusul setelah skema tabelnya jelas.
 */
const getWorkSummary = async (user, periode = {}) => {
  const resolvedPeriode = resolvePeriodeRange(periode);

  // Urutan di sini = urutan card dalam tiap grup di dashboard
  const sources = [
    ["Surat Pesanan", () => getSuratPesananWorkSummary(user, periode)],
    ["Penawaran", () => getPenawaranWorkSummary(user, periode)],
    ["Pengajuan Harga", () => getPengajuanHargaWorkSummary(user, periode)],
    ["Retur", () => getReturWorkSummary(user, periode)],
    ["Refund", () => getRefundWorkSummary(user, periode)],
    ["Peminjaman", () => getPeminjamanWorkSummary(user, periode)],
    ["Minta Barang", () => getMintaBarangWorkSummary(user, periode)],
    ["Customer Baru", () => getCustomerBaruWorkSummary(user, periode)],
    ["Repeat Order", () => getRepeatOrderWorkSummary(user, periode)],
    [
      "Produksi Terlambat",
      () => getProduksiTerlambatSummary(user, resolvedPeriode),
    ],
    ["PET DTF", () => getPetDtfWorkSummary(user, periode)],
    ["Stok Minus", () => getStokMinusWorkSummary(user)],
  ];

  const results = await Promise.allSettled(sources.map(([, run]) => run()));

  const cards = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") {
      cards.push(...[].concat(result.value));
    } else {
      console.error(
        `Gagal load card ${sources[i][0]}:`,
        result.reason?.message || result.reason,
      );
    }
  });

  return cards.map((card) => ({
    ...card,
    formula: CARD_FORMULA[card.key] ?? null,
  }));
};

module.exports = {
  getTodayStats,
  getSalesChartData,
  getCabangOptions,
  getRecentTransactions,
  getPendingActions,
  getTopSellingProducts,
  getSalesTargetSummary,
  getBranchPerformance,
  getStagnantStockSummary,
  getTotalSisaPiutang,
  getPiutangPerCabang,
  getPiutangPerInvoice,
  getTotalStock,
  getStockPerCabang,
  getItemSalesTrend,
  getStockAlerts,
  getStokKosongReguler,
  getParetoStockHealth,
  getParetoDetails,
  getShipmentSchedules,
  saveShipmentSchedule,
  updateShipmentStatus,
  getMasterJadwalRutin,
  getCashflowSummary,
  getBranchInfo,
  getBordirSchedules,
  updateBordirSchedule,
  getLowStockSales,
  getSeasonalSales,
  getAgendaDateline,
  getDeadStockSummary,
  getDeadStockChart,
  getDeadStockSalesPie,
  getDeadStockSalesDetail,
  getSpkPendingApproval,
  getAutoMintaAnalytics,
  getRealStockList,
  getProductPrice,
  getStokKosongFastMoving,
  getDaftarWarna,
  getInvoiceBacklogAnalysis,
  getProduksiTerlambat,
  getProduksiTerlambatSummary,
  getTargetAchievementSummary,
  getSuratPesananDetailList,
  resolvePeriodeRange,
  getPenawaranWorkSummary,
  getPenawaranDetailList,
  getMintaBarangWorkSummary,
  getMintaBarangDetailList,
  getCustomerBaruWorkSummary,
  getCustomerBaruDetailList,
  getRepeatOrderWorkSummary,
  getRepeatOrderDetailList,
  getPetDtfWorkSummary,
  getPetDtfDetailList,
  getReturWorkSummary,
  getReturDetailList,
  getRefundWorkSummary,
  getRefundDetailList,
  getPeminjamanWorkSummary,
  getPeminjamanDetailList,
  getWorkSummary,
  getPengajuanHargaWorkSummary,
  getPengajuanHargaDetailList,
  getStokMinusWorkSummary,
  getStokMinusDetailList,
};
