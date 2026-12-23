const pool = require("../config/database");
const { getStatusBahanByRef } = require("./statusBahanMkbHelper");

// ── Komitmen Kirim Kaosan (P04, divisi 3) — SALINAN READ ONLY dari MANKSI ──
// Pool Retail memakai schema default `retail`: tabel retail ditulis TANPA prefix,
// tabel MANKSI ditulis dengan prefix `kencanaprint.`.
// Aturan status/Konseling/Qty Jadi harus sama dengan MANKSI
// (penjadwalanPpicService.getKaosanBrowse). Ubah di sana → ubah di sini.
const KAOSAN_CAB = "P04";
const KAOSAN_DIVISI = 3;
const KAOSAN_MULAI = "2026-12-07"; // Senin pertama header Kaosan; sebelum ini = "SO Lama"
const KAOSAN_LAMA_DARI = "2025-01-01";
const KAOSAN_GUDANG_STBJ = "WH003";
const TAB_VALID = ["RETAIL", "DC"];
const SUB_VALID = [
  "SEMUA",
  "BELUM_PLANNING",
  "PERLU_RESCHEDULE",
  "MONITORING_KONSELING",
  "MONITORING_PLANNING",
  "SELESAI",
  "SO_LAMA",
];

const hariIniJakarta = () =>
  new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jakarta" });

const geserHari = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

const selisihHari = (a, b) =>
  Math.round(
    (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000,
  );

// Sabtu penutup minggu (Senin-Sabtu) dari tanggal tersebut
const sabtuMinggu = (ymd) => {
  const dow = new Date(`${ymd}T00:00:00Z`).getUTCDay(); // 0 = Minggu
  return geserHari(ymd, dow === 0 ? -1 : 6 - dow);
};

// Status diturunkan dari tanggal + Qty Jadi, tidak disimpan.
// Lewat tanggal planning tanpa reschedule tetap di PERLU_RESCHEDULE.
const tentukanStatusKaosan = (r, hari) => {
  if (r.Closed || r.QtyJadi >= r.QtyPesan) return "SELESAI";
  if (r.AlasanKonseling) return "KONSELING";
  if (r.Lama) return "SO_LAMA";
  if (!r.TglPlanning) return "BELUM_PLANNING";
  if (r.TglReschedule) return r.TglReschedule < hari ? "KONSELING" : "BERJALAN";
  return r.TglPlanning >= hari ? "BERJALAN" : "PERLU_RESCHEDULE";
};

const geserBulan = (ymd, n) => {
  const [y, m, d] = ymd.split("-").map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
};

// Sesuaikan 1:1 dengan helper di MANKSI (penjadwalanPpicService.js)
const sqlCmoApproved = (alias, prefix) =>
  `TRIM(IFNULL(${alias}.${prefix}_cmo, '')) <> '' AND ${alias}.${prefix}_cmo_tanggal IS NOT NULL AND ${alias}.${prefix}_cmo_tanggal <> '0000-00-00 00:00:00'`;

const isSpkLama2025 = (r) =>
  !!r.Lama && r.Sumber === "SPK" && String(r.TglSpk || "").startsWith("2025-");

const isBypassKonseling = (r, hari) => {
  if (isSpkLama2025(r) && r.SisaKurang >= 50) return "SPK_2025_SISA_BESAR";
  if (
    String(r.TglSpk || "").startsWith("2026-") &&
    r.TglSpk < geserBulan(hari, -6)
  )
    return "SPK_2026_OVER_6_BULAN";
  return null;
};

const PERIODE_OK = (s) =>
  typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

// Langkah 1-6 getKaosanBrowse (MANKSI): ambil baris + Qty Jadi + Status + Konseling.
// denganLama=false → lewati SO Lama/SPK Lama (rekap tidak butuh, dan query-nya berat).
// tglMulai/tglAkhir (opsional) membatasi header lewat pjw_tgl1 di SQL.
const ambilBaris = async ({
  tab,
  hari,
  denganLama = true,
  tglMulai = null,
  tglAkhir = null,
  closedStart = null,
  closedEnd = null,
}) => {
  const isRetail = tab === "RETAIL" ? 1 : 0;

  const filterPeriode = [];
  const paramPeriode = [];
  if (tglMulai) {
    filterPeriode.push("h.pjw_tgl1 >= ?");
    paramPeriode.push(tglMulai);
  }
  if (tglAkhir) {
    filterPeriode.push("h.pjw_tgl1 <= ?");
    paramPeriode.push(tglAkhir);
  }
  const sqlPeriode = filterPeriode.length
    ? ` AND ${filterPeriode.join(" AND ")}`
    : "";

  // 1) Baris yang sudah ada di header mingguan Kaosan
  const [inHdr] = await pool.query(
    `SELECT d.pjwd_id AS PjwdId, h.pjw_nomor AS PjwNomor,
            DATE_FORMAT(h.pjw_tgl1, '%Y-%m-%d') AS PjwTgl1,
            DATE_FORMAT(h.pjw_tgl2, '%Y-%m-%d') AS PjwTgl2,
            d.pjwd_so_nomor AS Nomor,
            IF(so.so_nomor IS NOT NULL, 'SO', 'SPK') AS Sumber,
            COALESCE(so.so_nama, spkl.spk_nama, '') AS Nama,
            DATE_FORMAT(COALESCE(so.so_tanggal, spkl.spk_tanggal), '%Y-%m-%d') AS Tanggal,
            DATE_FORMAT(COALESCE(so.so_dateline, spkl.spk_dateline), '%Y-%m-%d') AS Dateline,
            DATE_FORMAT(COALESCE(spkso.spk_tanggal, spkl.spk_tanggal), '%Y-%m-%d') AS TglSpk,
            COALESCE(so.so_jumlah, spkl.spk_jumlah, 0) AS QtyPesan,
            COALESCE(spkso.spk_nomor, spkl.spk_nomor) AS SpkRef,
            IFNULL(so.so_close, 0) AS SoClose,
            IFNULL(COALESCE(spkso.spk_close, spkl.spk_close), 0) AS SpkClose,
            NULLIF(DATE_FORMAT(COALESCE(spkso.spk_tanggal_closed, spkl.spk_tanggal_closed), '%Y-%m-%d'), '0000-00-00') AS TglClosedSpk,
            d.pjwd_rencana AS Rencana,
            IFNULL(d.pjwd_qty_jadi_awal, 0) AS QtyJadiAwal,
            DATE_FORMAT(COALESCE(d.pjwd_tgl_planning, d.pjwd_tgl_kesepakatan), '%Y-%m-%d') AS TglPlanning,
            DATE_FORMAT(d.pjwd_tgl_reschedule, '%Y-%m-%d') AS TglReschedule,
            NULLIF(LEFT(TRIM(COALESCE(so.so_invdc, spkl.spk_invdc)), 3), '') AS AsalStoreKode,
            g.gdg_nama AS AsalStoreNama
     FROM kencanaprint.tpenjadwalan_ppic_dtl d
     INNER JOIN kencanaprint.tpenjadwalan_ppic_hdr h ON h.pjw_nomor = d.pjwd_pjw_nomor
     LEFT JOIN kencanaprint.tsalesorder so ON so.so_nomor = d.pjwd_so_nomor
     LEFT JOIN kencanaprint.tspk spkso
       ON so.so_nomor IS NOT NULL
       AND spkso.spk_so_ref = CONVERT(d.pjwd_so_nomor USING latin1)
     LEFT JOIN kencanaprint.tspk spkl
       ON so.so_nomor IS NULL
       AND spkl.spk_nomor = CONVERT(d.pjwd_so_nomor USING latin1)
     LEFT JOIN tgudang g
       ON g.gdg_kode = NULLIF(LEFT(TRIM(COALESCE(so.so_invdc, spkl.spk_invdc)), 3), '')
     WHERE h.pjw_cab = ? AND h.pjw_divisi = ?
       AND d.pjwd_tipe <> 'MAP' AND d.pjwd_so_nomor IS NOT NULL
       AND (IF(IFNULL(COALESCE(so.so_invdc, spkl.spk_invdc), '') <> '', 1, 0)) = ?
       AND (
         (so.so_nomor IS NOT NULL AND ${sqlCmoApproved("so", "so")})
         OR (so.so_nomor IS NULL AND spkl.spk_nomor IS NOT NULL AND ${sqlCmoApproved("spkl", "spk")})
       )${sqlPeriode}`,
    [KAOSAN_CAB, KAOSAN_DIVISI, isRetail, ...paramPeriode],
  );

  // 1b) Baris riwayat yang di-reschedule keluar dari periode asal
  const filterPeriodeAsal = [];
  const paramPeriodeAsal = [];
  if (tglMulai) {
    filterPeriodeAsal.push("ha.pjw_tgl1 >= ?");
    paramPeriodeAsal.push(tglMulai);
  }
  if (tglAkhir) {
    filterPeriodeAsal.push("ha.pjw_tgl1 <= ?");
    paramPeriodeAsal.push(tglAkhir);
  }
  const sqlPeriodeAsal = filterPeriodeAsal.length
    ? ` AND ${filterPeriodeAsal.join(" AND ")}`
    : "";

  const [reschKeluar] = await pool.query(
    `SELECT d.pjwd_id AS PjwdId,
            l.kes_header_asal AS PjwNomor,
            DATE_FORMAT(ha.pjw_tgl1, '%Y-%m-%d') AS PjwTgl1,
            DATE_FORMAT(ha.pjw_tgl2, '%Y-%m-%d') AS PjwTgl2,
            l.kes_header_tujuan AS HeaderTujuan,
            DATE_FORMAT(ht.pjw_tgl1, '%Y-%m-%d') AS PjwTgl1Tujuan,
            DATE_FORMAT(ht.pjw_tgl2, '%Y-%m-%d') AS PjwTgl2Tujuan,
            l.kes_alasan AS AlasanReschedule,
            d.pjwd_so_nomor AS Nomor,
            IF(so.so_nomor IS NOT NULL, 'SO', 'SPK') AS Sumber,
            COALESCE(so.so_nama, spkl.spk_nama, '') AS Nama,
            DATE_FORMAT(COALESCE(so.so_tanggal, spkl.spk_tanggal), '%Y-%m-%d') AS Tanggal,
            DATE_FORMAT(COALESCE(so.so_dateline, spkl.spk_dateline), '%Y-%m-%d') AS Dateline,
            DATE_FORMAT(COALESCE(spkso.spk_tanggal, spkl.spk_tanggal), '%Y-%m-%d') AS TglSpk,
            COALESCE(so.so_jumlah, spkl.spk_jumlah, 0) AS QtyPesan,
            COALESCE(spkso.spk_nomor, spkl.spk_nomor) AS SpkRef,
            0 AS SoClose,
            0 AS SpkClose,
            NULL AS TglClosedSpk,
            COALESCE(l.kes_rencana, 0) AS Rencana,
            COALESCE(l.kes_qty_jadi_awal, 0) AS QtyJadiAwal,
            COALESCE(l.kes_qty_jadi, 0) AS QtyJadiSnapshot,
            DATE_FORMAT(l.kes_tgl_planning, '%Y-%m-%d') AS TglPlanning,
            DATE_FORMAT(l.kes_tgl_baru, '%Y-%m-%d') AS TglReschedule,
            NULLIF(LEFT(TRIM(COALESCE(so.so_invdc, spkl.spk_invdc)), 3), '') AS AsalStoreKode,
            g.gdg_nama AS AsalStoreNama
     FROM kencanaprint.tpenjadwalan_ppic_kes_log l
     INNER JOIN (
       SELECT MAX(l2.kes_id) AS max_id
       FROM kencanaprint.tpenjadwalan_ppic_kes_log l2
       WHERE l2.kes_jenis IN ('RESCHEDULE', 'UBAH_RESCHEDULE')
         AND l2.kes_header_asal IS NOT NULL
         AND l2.kes_header_tujuan IS NOT NULL
         AND l2.kes_header_asal <> l2.kes_header_tujuan
       GROUP BY l2.kes_header_asal, l2.kes_so_nomor
     ) latest ON latest.max_id = l.kes_id
     INNER JOIN kencanaprint.tpenjadwalan_ppic_dtl d ON d.pjwd_id = l.kes_pjwd_id
     INNER JOIN kencanaprint.tpenjadwalan_ppic_hdr ha ON ha.pjw_nomor = l.kes_header_asal
     LEFT JOIN kencanaprint.tpenjadwalan_ppic_hdr ht ON ht.pjw_nomor = l.kes_header_tujuan
     LEFT JOIN kencanaprint.tsalesorder so ON so.so_nomor = d.pjwd_so_nomor
     LEFT JOIN kencanaprint.tspk spkso
       ON so.so_nomor IS NOT NULL
       AND spkso.spk_so_ref = CONVERT(d.pjwd_so_nomor USING latin1)
     LEFT JOIN kencanaprint.tspk spkl
       ON so.so_nomor IS NULL
       AND spkl.spk_nomor = CONVERT(d.pjwd_so_nomor USING latin1)
     LEFT JOIN tgudang g
       ON g.gdg_kode = NULLIF(LEFT(TRIM(COALESCE(so.so_invdc, spkl.spk_invdc)), 3), '')
     WHERE ha.pjw_cab = ? AND ha.pjw_divisi = ?
       AND l.kes_header_asal <> d.pjwd_pjw_nomor
       AND d.pjwd_tipe <> 'MAP' AND d.pjwd_so_nomor IS NOT NULL
       AND (IF(IFNULL(COALESCE(so.so_invdc, spkl.spk_invdc), '') <> '', 1, 0)) = ?
       AND (
         (so.so_nomor IS NOT NULL AND ${sqlCmoApproved("so", "so")})
         OR (so.so_nomor IS NULL AND spkl.spk_nomor IS NOT NULL AND ${sqlCmoApproved("spkl", "spk")})
       )${sqlPeriodeAsal}`,
    [KAOSAN_CAB, KAOSAN_DIVISI, isRetail, ...paramPeriodeAsal],
  );

  let soLama = [];
  let spkLama = [];
  if (denganLama) {
    const filterClosedPeriode =
      PERIODE_OK(closedStart) && PERIODE_OK(closedEnd);

    // 2) SO lama: belum ada di header mana pun, dateline sebelum header Kaosan dimulai
    [soLama] = await pool.query(
      `SELECT so.so_nomor AS Nomor, 'SO' AS Sumber, so.so_nama AS Nama,
              DATE_FORMAT(so.so_tanggal, '%Y-%m-%d') AS Tanggal,
              DATE_FORMAT(so.so_dateline, '%Y-%m-%d') AS Dateline,
              DATE_FORMAT(spk.spk_tanggal, '%Y-%m-%d') AS TglSpk,
              so.so_jumlah AS QtyPesan, spk.spk_nomor AS SpkRef,
              IFNULL(so.so_close, 0) AS SoClose,
              IFNULL(spk.spk_close, 0) AS SpkClose,
              NULLIF(DATE_FORMAT(spk.spk_tanggal_closed, '%Y-%m-%d'), '0000-00-00') AS TglClosedSpk,
              NULLIF(LEFT(TRIM(so.so_invdc), 3), '') AS AsalStoreKode,
              g.gdg_nama AS AsalStoreNama
       FROM kencanaprint.tsalesorder so
       LEFT JOIN kencanaprint.tspk spk ON spk.spk_so_ref = CONVERT(so.so_nomor USING latin1)
       LEFT JOIN tgudang g
         ON g.gdg_kode = NULLIF(LEFT(TRIM(so.so_invdc), 3), '')
       WHERE so.so_cab = ? AND so.so_divisi = ? AND so.so_aktif = 'Y'
         AND so.so_dateline >= ? AND so.so_dateline < ?
         AND (IF(IFNULL(so.so_invdc, '') <> '', 1, 0)) = ?
         AND (
           (IFNULL(so.so_close, 0) = 0
             AND IFNULL(spk.spk_close, 0) = 0
             AND (spk.spk_tanggal_closed IS NULL OR spk.spk_tanggal_closed = '0000-00-00'))
           ${
             filterClosedPeriode
               ? `OR (COALESCE(NULLIF(spk.spk_tanggal_closed, '0000-00-00'), so.so_dateline) BETWEEN ? AND ?)`
               : ""
           }
         )
         AND ${sqlCmoApproved("so", "so")}
         AND NOT EXISTS (
           SELECT 1 FROM kencanaprint.tpenjadwalan_ppic_dtl x WHERE x.pjwd_so_nomor = so.so_nomor)`,
      [
        KAOSAN_CAB,
        KAOSAN_DIVISI,
        KAOSAN_LAMA_DARI,
        KAOSAN_MULAI,
        isRetail,
        ...(filterClosedPeriode ? [closedStart, closedEnd] : []),
      ],
    );

    // 3) SPK lama (tanpa SO, tanpa prefix "SPK-"): unit-nya SPK itu sendiri
    [spkLama] = await pool.query(
      `SELECT p.spk_nomor AS Nomor, 'SPK' AS Sumber, p.spk_nama AS Nama,
              DATE_FORMAT(p.spk_tanggal, '%Y-%m-%d') AS Tanggal,
              DATE_FORMAT(p.spk_dateline, '%Y-%m-%d') AS Dateline,
              DATE_FORMAT(p.spk_tanggal, '%Y-%m-%d') AS TglSpk,
              p.spk_jumlah AS QtyPesan, p.spk_nomor AS SpkRef,
              0 AS SoClose,
              IFNULL(p.spk_close, 0) AS SpkClose,
              NULLIF(DATE_FORMAT(p.spk_tanggal_closed, '%Y-%m-%d'), '0000-00-00') AS TglClosedSpk,
              NULLIF(LEFT(TRIM(p.spk_invdc), 3), '') AS AsalStoreKode,
              g.gdg_nama AS AsalStoreNama
       FROM kencanaprint.tspk p
       LEFT JOIN tgudang g
         ON g.gdg_kode = NULLIF(LEFT(TRIM(p.spk_invdc), 3), '')
       WHERE LEFT(p.spk_nomor, 4) <> 'SPK-'
         AND EXISTS (SELECT 1 FROM kencanaprint.tspk_dc c WHERE c.spkd_nomor = p.spk_nomor)
         AND p.spk_dateline >= ? AND p.spk_dateline < ?
         AND (IF(IFNULL(p.spk_invdc, '') <> '', 1, 0)) = ?
         AND (
           (IFNULL(p.spk_close, 0) = 0
             AND (p.spk_tanggal_closed IS NULL OR p.spk_tanggal_closed = '0000-00-00'))
           ${
             filterClosedPeriode
               ? `OR (COALESCE(NULLIF(p.spk_tanggal_closed, '0000-00-00'), p.spk_dateline) BETWEEN ? AND ?)`
               : ""
           }
         )
         AND ${sqlCmoApproved("p", "spk")}
         AND NOT EXISTS (
           SELECT 1 FROM kencanaprint.tpenjadwalan_ppic_dtl x
           WHERE x.pjwd_so_nomor = CONVERT(p.spk_nomor USING utf8mb4))`,
      [
        KAOSAN_LAMA_DARI,
        KAOSAN_MULAI,
        isRetail,
        ...(filterClosedPeriode ? [closedStart, closedEnd] : []),
      ],
    );
  }

  // Satu SO satu SPK; buang duplikat bila ada SPK ganda pada satu baris detail
  const unik = new Map();
  for (const r of inHdr) if (!unik.has(r.PjwdId)) unik.set(r.PjwdId, r);

  const unikResch = new Map();
  for (const r of reschKeluar) {
    const key = `${r.PjwdId}|${r.PjwNomor}`;
    if (!unikResch.has(key)) unikResch.set(key, r);
  }

  const rows = [
    ...[...unik.values()].map((r) => ({
      ...r,
      Lama: false,
      IsRescheduleKeluar: false,
      RowKey: `${r.PjwdId}|${r.PjwNomor}`,
    })),
    ...[...unikResch.values()].map((r) => ({
      ...r,
      Lama: false,
      IsRescheduleKeluar: true,
      RowKey: `RS|${r.PjwdId}|${r.PjwNomor}`,
    })),
    ...soLama.map((r) => ({
      ...r,
      Lama: true,
      IsRescheduleKeluar: false,
      RowKey: `LAMA|${r.Nomor}`,
    })),
    ...spkLama.map((r) => ({
      ...r,
      Lama: true,
      IsRescheduleKeluar: false,
      RowKey: `LAMA|${r.Nomor}`,
    })),
  ];

  // 4) Qty Jadi: kumulatif STBJ gudang WH003 per SPK
  const refs = [
    ...new Set(
      rows
        .filter((r) => !r.IsRescheduleKeluar && r.SpkRef)
        .map((r) => r.SpkRef),
    ),
  ];
  const stbj = {};
  if (refs.length) {
    const [stbjRows] = await pool.query(
      `SELECT td.stbjd_spk_nomor AS ref, SUM(td.stbjd_jumlah) AS jadi,
              DATE_FORMAT(MAX(th.stbj_tanggal), '%Y-%m-%d') AS tglTerakhir
       FROM kencanaprint.tstbj_dtl td
       INNER JOIN kencanaprint.tstbj_hdr th ON th.stbj_nomor = td.stbjd_stbj_nomor
       WHERE th.stbj_gdg_kode = ? AND td.stbjd_spk_nomor IN (?)
       GROUP BY td.stbjd_spk_nomor`,
      [KAOSAN_GUDANG_STBJ, refs],
    );
    stbjRows.forEach((r) => (stbj[r.ref] = r));
  }

  // 5) Snapshot konseling (bila sudah ada) + jumlah catatan (ikut ambil r.Lama)
  const nomorSemua = [
    ...new Set(rows.filter((r) => !r.IsRescheduleKeluar).map((r) => r.Nomor)),
  ];
  const konseling = {};
  if (nomorSemua.length) {
    const [kRows] = await pool.query(
      `SELECT k.pkn_so_nomor AS nomor,
              DATE_FORMAT(k.pkn_tgl_masuk, '%Y-%m-%d') AS tglMasuk,
              k.pkn_qty_jadi AS qtyJadi, k.pkn_umur_so_hari AS umurSo,
              k.pkn_status AS status,
              DATE_FORMAT(k.pkn_tgl_close, '%Y-%m-%d') AS tglClose,
              (SELECT COUNT(*) FROM kencanaprint.tpenjadwalan_ppic_konseling_cat c
               WHERE c.pkc_pkn_id = k.pkn_id) AS jmlCatatan
       FROM kencanaprint.tpenjadwalan_ppic_konseling k
       WHERE k.pkn_so_nomor IN (?)`,
      [nomorSemua],
    );
    kRows.forEach((r) => (konseling[r.nomor] = r));
  }

  // 6) Kolom turunan
  for (const r of rows) {
    const j = stbj[r.SpkRef];
    r.QtyPesan = Number(r.QtyPesan) || 0;
    r.QtyJadi = r.IsRescheduleKeluar
      ? Number(r.QtyJadiSnapshot) || 0
      : Number(j?.jadi) || 0;
    r.SisaKurang = Math.max(r.QtyPesan - r.QtyJadi, 0);
    r.Rencana = Number(r.Rencana) || 0;
    r.QtyJadiAwal = Number(r.QtyJadiAwal) || 0;
    r.QtySelesaiMinggu =
      !r.Lama && r.Rencana > 0
        ? Math.min(r.Rencana, Math.max(r.QtyJadi - r.QtyJadiAwal, 0))
        : 0;
    r.PersenCapaian =
      !r.Lama && r.Rencana > 0
        ? Math.round((r.QtySelesaiMinggu / r.Rencana) * 1000) / 10
        : 0;
    r.Closed = r.IsRescheduleKeluar
      ? false
      : Number(r.SoClose) === 1 || Number(r.SpkClose) === 1 || !!r.TglClosedSpk;
    r.StatusProgres =
      r.QtyJadi <= 0
        ? "BELUM_MULAI"
        : r.QtyJadi >= r.QtyPesan
          ? "SELESAI"
          : "SEBAGIAN";
    delete r.SoClose;
    delete r.SpkClose;
    delete r.QtyJadiSnapshot;

    if (r.IsRescheduleKeluar) {
      r.AlasanKonseling = null;
      r.BisaAjukanClose = false;
      r.Status = "DI_RESCHEDULE";
      r.AdaKonseling = false;
      continue;
    }

    const alasanBypass =
      !r.Closed && r.QtyJadi < r.QtyPesan ? isBypassKonseling(r, hari) : null;
    r.AlasanKonseling = alasanBypass;
    r.BisaAjukanClose =
      isSpkLama2025(r) &&
      !r.Closed &&
      r.QtyJadi < r.QtyPesan &&
      r.SisaKurang < 50;

    r.Status = tentukanStatusKaosan(r, hari);
    if (r.Status === "KONSELING" && !r.AlasanKonseling && r.TglReschedule) {
      r.AlasanKonseling = "RESCHEDULE_LEWAT";
    }

    const k = konseling[r.Nomor];
    r.AdaKonseling = !!k;
    if (r.Status === "KONSELING" || k) {
      const masuk =
        k?.tglMasuk ||
        (r.TglReschedule && r.TglReschedule < hari && !alasanBypass
          ? geserHari(r.TglReschedule, 1)
          : hari);
      const akhir =
        k?.tglClose || (r.Status === "SELESAI" ? j?.tglTerakhir || hari : hari);
      r.Konseling = {
        TglMasuk: masuk,
        QtyJadiMasuk: k ? Number(k.qtyJadi) : r.QtyJadi,
        UmurSoMasuk: k
          ? Number(k.umurSo)
          : r.Tanggal
            ? Math.max(selisihHari(r.Tanggal, masuk), 0)
            : 0,
        UmurKonseling: Math.max(selisihHari(masuk, akhir), 0),
        Status:
          k?.status === "CLOSE"
            ? "CLOSE"
            : r.Status === "SELESAI"
              ? "SELESAI"
              : "OPEN",
        TglClose: k?.tglClose || null,
        JumlahCatatan: Number(k?.jmlCatatan) || 0,
        Snapshot: !!k,
      };
    }
  }
  return rows;
};

// Kolom khusus tab DC: Pareto 5 besar (30 hari, semua cabang) + Stok Riil DC.
// Tabel retail (tinv_*, tbarangdc, tmasterstok, tpacking_list_*) tanpa prefix.
const tambahkanKolomDc = async (rows, hari) => {
  const kunci = (kode, ukuran) =>
    `${String(kode).trim()}|${String(ukuran || "")
      .trim()
      .toUpperCase()}`;

  const item = {}; // nomor -> { kunci: { kode, ukuran, qtyOrder } }
  const tambah = (nomor, kode, ukuran, qty) => {
    if (!kode) return;
    const k = kunci(kode, ukuran);
    const per = (item[nomor] = item[nomor] || {});
    per[k] = per[k] || {
      kode: String(kode).trim(),
      ukuran: String(ukuran || "").trim(),
      qtyOrder: 0,
    };
    per[k].qtyOrder += Number(qty) || 0;
  };
  const soNomor = rows.filter((r) => r.Sumber === "SO").map((r) => r.Nomor);
  const spkNomor = rows.filter((r) => r.Sumber === "SPK").map((r) => r.Nomor);
  if (soNomor.length) {
    const [a] = await pool.query(
      `SELECT sok_so_nomor AS nomor, sok_kode AS kode, sok_ukuran AS ukuran, sok_qtyorder AS qty
       FROM kencanaprint.tsalesorder_kaosan WHERE sok_so_nomor IN (?)`,
      [soNomor],
    );
    a.forEach((x) => tambah(x.nomor, x.kode, x.ukuran, x.qty));
  }
  if (spkNomor.length) {
    const [b] = await pool.query(
      `SELECT spkd_nomor AS nomor, spkd_kode AS kode, spkd_ukuran AS ukuran, spkd_qtyorder AS qty
       FROM kencanaprint.tspk_dc WHERE spkd_nomor IN (?)`,
      [spkNomor],
    );
    b.forEach((x) => tambah(x.nomor, x.kode, x.ukuran, x.qty));
  }

  // Pareto: 5 kode barang terlaris 30 hari terakhir, semua cabang retail
  const [paretoRows] = await pool.query(
    `SELECT a.brg_kode AS kode,
            MAX(TRIM(CONCAT_WS(' ', a.brg_jeniskaos, a.brg_tipe, a.brg_lengan, a.brg_jeniskain, a.brg_warna))) AS nama,
            SUM(d.invd_jumlah) AS qty
     FROM tinv_hdr h
     INNER JOIN tinv_dtl d ON d.invd_inv_nomor = h.inv_nomor
     INNER JOIN tbarangdc a ON a.brg_kode = d.invd_kode
     WHERE h.inv_sts_pro = 0 AND h.inv_tanggal BETWEEN ? AND ?
       AND a.brg_logstok = 'Y' AND a.brg_kode <> '2500053'
     GROUP BY a.brg_kode
     ORDER BY qty DESC, a.brg_kode ASC
     LIMIT 5`,
    [geserHari(hari, -30), hari],
  );
  const pareto = paretoRows.map((p) => ({
    kode: p.kode,
    nama: p.nama || "",
    qty: Number(p.qty) || 0,
  }));
  const top5 = new Set(pareto.map((p) => p.kode));

  const kodeSemua = [
    ...new Set(
      Object.values(item).flatMap((per) =>
        Object.values(per).map((i) => i.kode),
      ),
    ),
  ];
  const stok = {};
  const beredar = {};
  const info = {};
  if (kodeSemua.length) {
    // Stok KDC (mst_aktif = 'Y') dikurangi packing list beredar (belum jadi Surat Jalan)
    const [st] = await pool.query(
      `SELECT mst_brg_kode AS kode, mst_ukuran AS ukuran,
              SUM(mst_stok_in - mst_stok_out) AS qty
       FROM tmasterstok
       WHERE mst_cab = 'KDC' AND mst_aktif = 'Y' AND mst_brg_kode IN (?)
       GROUP BY mst_brg_kode, mst_ukuran`,
      [kodeSemua],
    );
    st.forEach((x) => (stok[kunci(x.kode, x.ukuran)] = Number(x.qty) || 0));

    const [pl] = await pool.query(
      `SELECT d.pld_kode AS kode, d.pld_ukuran AS ukuran, SUM(d.pld_jumlah) AS qty
       FROM tpacking_list_dtl d
       INNER JOIN tpacking_list_hdr h ON h.pl_nomor = d.pld_nomor
       WHERE h.pl_status = 'O' AND IFNULL(h.pl_sj_nomor, '') = ''
         AND d.pld_kode IN (?)
       GROUP BY d.pld_kode, d.pld_ukuran`,
      [kodeSemua],
    );
    pl.forEach((x) => (beredar[kunci(x.kode, x.ukuran)] = Number(x.qty) || 0));

    // Warna dan bahan kain dari master barang DC
    const [br] = await pool.query(
      `SELECT brg_kode AS kode, brg_warna AS warna, brg_jeniskain AS bahan
       FROM tbarangdc WHERE brg_kode IN (?)`,
      [kodeSemua],
    );
    br.forEach((x) => (info[String(x.kode).trim()] = x));
  }

  for (const r of rows) {
    const daftar = Object.entries(item[r.Nomor] || {}).map(([k, i]) => {
      const s = stok[k] || 0;
      const b = beredar[k] || 0;
      return {
        ...i,
        warna: info[i.kode]?.warna || "",
        bahan: info[i.kode]?.bahan || "",
        stok: s,
        beredar: b,
        riil: Math.max(s - b, 0),
        pareto: top5.has(i.kode),
      };
    });
    r.ItemDc = daftar;
    r.StokRiilDc = daftar.reduce((t, i) => t + i.riil, 0);
    r.Pareto = daftar.some((i) => i.pareto);
  }
  return pareto;
};

// Definisi CMO untuk beban kapasitas: sama dengan MANKSI (cukup nama user
// di kolom {prefix}_cmo, tanpa syarat {prefix}_cmo_tanggal).
const sqlCmoBeban = (alias, prefix) =>
  `(NULLIF(TRIM(${alias}.${prefix}_cmo), '') IS NOT NULL)`;

// Kapasitas minggu Kaosan dan beban gabungan Retail + DC. SALINAN dari MANKSI
// (penjadwalanPpicService.hitungKapasitasKaosan). Beban = rencana x SMV
// Kaosan: baris aktif yang sudah punya tanggal planning + baris yang di-reschedule
// keluar (snapshot kes_rencana, beku). Gagal tidak boleh menggagalkan browse.
const hitungKapasitasKaosan = async (periode) => {
  const hasil = {};
  if (!periode.length) return hasil;
  try {
    const [kapRows] = await pool.query(
      `SELECT DATE_FORMAT(kap_tgl1, '%Y-%m-%d') AS TglAwal,
              DATE_FORMAT(kap_tgl2, '%Y-%m-%d') AS TglAkhir,
              ROUND(kap_hari * kap_jam * kap_operator * 60) AS KapasitasMenit
       FROM kencanaprint.tkapasitas_mingguan
       WHERE kap_cab = ? AND kap_divisi = ?
       ORDER BY kap_tgl1 DESC`,
      [KAOSAN_CAB, KAOSAN_DIVISI],
    );
    const cari = (tgl) =>
      kapRows.find((k) => k.TglAwal <= tgl && tgl <= k.TglAkhir) || null;

    const [smvRows] = await pool.query(
      `SELECT smv_jo_kode AS jo, smv_menit AS menit
       FROM kencanaprint.tsmv_jenisorder
       WHERE smv_cab = ? AND smv_divisi = ?`,
      [KAOSAN_CAB, KAOSAN_DIVISI],
    );
    const smv = {};
    for (const r of smvRows) {
      smv[String(r.jo).toUpperCase()] =
        r.menit === null ? null : Number(r.menit);
    }

    const nomorList = periode.map((p) => p.nomor);
    const [aktif] = await pool.query(
      `SELECT d.pjwd_pjw_nomor AS nomor,
              UPPER(COALESCE(so.so_jo_kode, spkl.spk_jo_kode)) AS jo,
              SUM(d.pjwd_rencana) AS rencana
       FROM kencanaprint.tpenjadwalan_ppic_dtl d
       LEFT JOIN kencanaprint.tsalesorder so ON so.so_nomor = d.pjwd_so_nomor
       LEFT JOIN kencanaprint.tspk spkl
         ON so.so_nomor IS NULL
         AND spkl.spk_nomor = CONVERT(d.pjwd_so_nomor USING latin1)
       WHERE d.pjwd_pjw_nomor IN (?)
         AND d.pjwd_tipe <> 'MAP' AND d.pjwd_so_nomor IS NOT NULL
         AND COALESCE(d.pjwd_tgl_planning, d.pjwd_tgl_kesepakatan) IS NOT NULL
         AND (
           (so.so_nomor IS NOT NULL AND ${sqlCmoBeban("so", "so")})
           OR (so.so_nomor IS NULL AND spkl.spk_nomor IS NOT NULL AND ${sqlCmoBeban("spkl", "spk")})
         )
       GROUP BY d.pjwd_pjw_nomor, jo`,
      [nomorList],
    );
    const [keluar] = await pool.query(
      `SELECT l.kes_header_asal AS nomor,
              UPPER(COALESCE(so.so_jo_kode, spkl.spk_jo_kode)) AS jo,
              SUM(COALESCE(l.kes_rencana, 0)) AS rencana
       FROM kencanaprint.tpenjadwalan_ppic_kes_log l
       INNER JOIN (
         SELECT MAX(l2.kes_id) AS max_id
         FROM kencanaprint.tpenjadwalan_ppic_kes_log l2
         WHERE l2.kes_jenis IN ('RESCHEDULE', 'UBAH_RESCHEDULE')
           AND l2.kes_header_asal IS NOT NULL
           AND l2.kes_header_tujuan IS NOT NULL
           AND l2.kes_header_asal <> l2.kes_header_tujuan
         GROUP BY l2.kes_header_asal, l2.kes_so_nomor
       ) latest ON latest.max_id = l.kes_id
       INNER JOIN kencanaprint.tpenjadwalan_ppic_dtl d ON d.pjwd_id = l.kes_pjwd_id
       LEFT JOIN kencanaprint.tsalesorder so ON so.so_nomor = d.pjwd_so_nomor
       LEFT JOIN kencanaprint.tspk spkl
         ON so.so_nomor IS NULL
         AND spkl.spk_nomor = CONVERT(d.pjwd_so_nomor USING latin1)
       WHERE l.kes_header_asal IN (?)
         AND l.kes_header_asal <> d.pjwd_pjw_nomor
         AND d.pjwd_tipe <> 'MAP' AND d.pjwd_so_nomor IS NOT NULL
         AND (
           (so.so_nomor IS NOT NULL AND ${sqlCmoBeban("so", "so")})
           OR (so.so_nomor IS NULL AND spkl.spk_nomor IS NOT NULL AND ${sqlCmoBeban("spkl", "spk")})
         )
       GROUP BY l.kes_header_asal, jo`,
      [nomorList],
    );

    const beban = {};
    for (const n of nomorList) beban[n] = { menit: 0, tanpaSmv: 0 };
    for (const r of [...aktif, ...keluar]) {
      if (!beban[r.nomor]) continue;
      const pcs = Number(r.rencana) || 0;
      const menit = r.jo ? smv[r.jo] : null;
      if (menit === null || menit === undefined) beban[r.nomor].tanpaSmv += pcs;
      else beban[r.nomor].menit += pcs * menit;
    }

    for (const p of periode) {
      const k = cari(p.tgl1);
      const kapasitas = k ? Number(k.KapasitasMenit) : 0;
      const b = beban[p.nomor];
      // SMV kosong semua -> persen tidak bermakna (bukan 0%)
      const adaSmv = b.menit > 0 || b.tanpaSmv === 0;
      hasil[p.nomor] = {
        kapasitasMenit: kapasitas > 0 ? kapasitas : null,
        bebanMenit: Math.round(b.menit * 100) / 100,
        persen:
          kapasitas > 0 && adaSmv
            ? Math.round((b.menit / kapasitas) * 1000) / 10
            : null,
        tanpaSmvPcs: b.tanpaSmv,
      };
    }
  } catch (e) {
    console.error("Kapasitas Komitmen Kirim Kaosan gagal:", e.message);
  }
  return hasil;
};

// Browse Komitmen Kirim Kaosan (read only, tanpa Aksi)
const getBrowse = async ({
  tab = "DC",
  sub = "SEMUA",
  startDate = null,
  endDate = null,
  page = null,
  limit = null,
} = {}) => {
  const tabUp = String(tab).toUpperCase();
  if (!TAB_VALID.includes(tabUp)) throw new Error("Tab tidak dikenal.");
  if (!SUB_VALID.includes(sub)) throw new Error("Sub-tab tidak dikenal.");
  const hari = hariIniJakarta();
  const rows = await ambilBaris({
    tab: tabUp,
    hari,
    closedStart: startDate,
    closedEnd: endDate,
  });

  // Sub-tab "kerja" tidak dibatasi periode agar pekerjaan minggu lalu
  // yang belum selesai tetap terlihat.
  const dalamPeriode = (r) =>
    (!startDate || r.PjwTgl1 >= startDate) &&
    (!endDate || r.PjwTgl1 <= endDate);
  const dalamPeriodeSelesai = (r) => {
    const tgl = r.Lama ? r.TglClosedSpk || r.Dateline : r.PjwTgl1;
    return (!startDate || tgl >= startDate) && (!endDate || tgl <= endDate);
  };
  const anggota = {
    SEMUA: (r) => !r.Lama && dalamPeriode(r),
    BELUM_PLANNING: (r) => !r.Lama && r.Status === "BELUM_PLANNING",
    PERLU_RESCHEDULE: (r) => !r.Lama && r.Status === "PERLU_RESCHEDULE",
    MONITORING_KONSELING: (r) => r.Status === "KONSELING" || r.AdaKonseling,
    MONITORING_PLANNING: (r) =>
      !r.Lama &&
      (r.Status === "BERJALAN" ||
        r.Status === "PERLU_RESCHEDULE" ||
        (((r.Status === "SELESAI" && !!r.TglPlanning) ||
          r.Status === "DI_RESCHEDULE") &&
          dalamPeriode(r))),
    SELESAI: (r) => r.Status === "SELESAI" && dalamPeriodeSelesai(r),
    SO_LAMA: (r) => r.Lama && r.Status === "SO_LAMA" && !r.Closed,
  };

  const counts = {};
  for (const [k, fn] of Object.entries(anggota))
    counts[k] = rows.filter(fn).length;

  const urut = (a, b) =>
    String(a.PjwTgl1 || a.Dateline).localeCompare(
      String(b.PjwTgl1 || b.Dateline),
    ) ||
    String(a.Tanggal).localeCompare(String(b.Tanggal)) ||
    String(a.Nomor).localeCompare(String(b.Nomor));

  const hasilSemua = rows.filter(anggota[sub]).sort(urut);

  let hasil = hasilSemua;
  let groups = [];
  let totalGroups = 0;

  if (sub === "MONITORING_PLANNING") {
    // Total target & capaian per minggu dihitung dari semua baris planned di header tsb
    // (termasuk yang sudah selesai/close) agar % minggu tidak turun saat SO rampung.
    const rekapMinggu = new Map();
    for (const r of rows) {
      if (
        r.Lama ||
        !r.PjwNomor ||
        (!r.TglPlanning && r.Status !== "DI_RESCHEDULE")
      )
        continue;
      const g = rekapMinggu.get(r.PjwNomor) || {
        totalRencana: 0,
        totalSelesaiMinggu: 0,
        totalQtyJadiAwal: 0,
      };
      g.totalRencana += r.Rencana;
      g.totalSelesaiMinggu += r.QtySelesaiMinggu;
      g.totalQtyJadiAwal += r.QtyJadiAwal;
      rekapMinggu.set(r.PjwNomor, g);
    }

    const mapGroup = new Map();
    for (const r of hasilSemua) {
      if (!mapGroup.has(r.PjwNomor)) {
        const rekap = rekapMinggu.get(r.PjwNomor) || {
          totalRencana: 0,
          totalSelesaiMinggu: 0,
          totalQtyJadiAwal: 0,
        };
        mapGroup.set(r.PjwNomor, {
          PjwNomor: r.PjwNomor,
          PjwTgl1: r.PjwTgl1,
          PjwTgl2: r.PjwTgl2,
          JumlahItem: 0,
          JumlahBerjalan: 0,
          JumlahPerluReschedule: 0,
          JumlahSelesai: 0,
          JumlahDiReschedule: 0,
          TotalPesan: 0,
          TotalRencana: rekap.totalRencana,
          TotalQtyJadiAwal: rekap.totalQtyJadiAwal,
          TotalSelesaiMinggu: rekap.totalSelesaiMinggu,
          TotalQtyJadi: 0,
          TotalSisa: 0,
          PersenCapaian:
            rekap.totalRencana > 0
              ? Math.round(
                  (rekap.totalSelesaiMinggu / rekap.totalRencana) * 1000,
                ) / 10
              : 0,
          Items: [],
        });
      }
      const g = mapGroup.get(r.PjwNomor);
      g.JumlahItem += 1;
      if (r.Status === "BERJALAN") g.JumlahBerjalan += 1;
      if (r.Status === "PERLU_RESCHEDULE") g.JumlahPerluReschedule += 1;
      if (r.Status === "SELESAI") g.JumlahSelesai += 1;
      if (r.Status === "DI_RESCHEDULE") g.JumlahDiReschedule += 1;
      g.TotalPesan += r.QtyPesan;
      g.TotalQtyJadi += r.QtyJadi;
      g.TotalSisa += r.SisaKurang;
      g.Items.push(r);
    }

    const semuaGroup = [...mapGroup.values()];
    totalGroups = semuaGroup.length;
    const p = Number(page);
    const l = Number(limit);
    groups = p > 0 && l > 0 ? semuaGroup.slice((p - 1) * l, p * l) : semuaGroup;
    hasil = groups.flatMap((g) => g.Items);

    // Kapasitas per minggu (gabungan Retail + DC); hanya grup yang dikembalikan
    const kap = await hitungKapasitasKaosan(
      groups.map((g) => ({ nomor: g.PjwNomor, tgl1: g.PjwTgl1 })),
    );
    for (const g of groups) {
      const k = kap[g.PjwNomor];
      g.KapasitasMenit = k?.kapasitasMenit ?? null;
      g.BebanMenit = k?.bebanMenit ?? null;
      g.KapasitasPersen = k?.persen ?? null;
      g.KapasitasTanpaSmv = k?.tanpaSmvPcs ?? 0;
    }
  }

  // Status Bahan (Realisasi > Permintaan > MKB), sama dengan MANKSI. Hanya
  // baris yang dikembalikan; baris DI_RESCHEDULE (snapshot) dikosongkan.
  try {
    const refs = [
      ...new Set(
        hasil
          .filter((r) => !r.IsRescheduleKeluar && r.Nomor)
          .map((r) => r.Nomor),
      ),
    ];
    const sb = await getStatusBahanByRef(refs);
    for (const r of hasil) {
      const x = r.IsRescheduleKeluar ? null : sb[r.Nomor];
      r.StatusBahan = x?.StatusBahan || "";
      r.EstimasiKedatangan = x?.EstimasiKedatangan || "";
    }
  } catch (e) {
    console.error("Status Bahan Komitmen Kirim Kaosan gagal:", e.message);
  }

  const pareto = tabUp === "DC" ? await tambahkanKolomDc(hasil, hari) : [];
  return {
    Hari: hari,
    Counts: counts,
    Pareto: pareto,
    Rows: hasil,
    ...(sub === "MONITORING_PLANNING"
      ? { Groups: groups, TotalGroups: totalGroups }
      : {}),
  };
};

// Rekap Planning per Week (dashboard). Satuan = SO (SPK lama = SPK itu sendiri).
// Selesai = LEAST(Rencana, GREATEST(QtyJadi - baseline, 0)); baseline NULL dibaca 0.
const getRekapPerWeek = async ({ startDate = null, endDate = null } = {}) => {
  const hari = hariIniJakarta();
  const tglMulai = PERIODE_OK(startDate) ? startDate : null;
  const tglAkhir = PERIODE_OK(endDate) ? endDate : null;

  const rekapTab = async (tab) => {
    const rows = await ambilBaris({
      tab,
      hari,
      denganLama: false,
      tglMulai,
      tglAkhir,
    });
    const perMinggu = new Map();
    for (const r of rows) {
      if (r.Lama || (!r.TglPlanning && r.Status !== "DI_RESCHEDULE")) continue;
      const rencana = Number(r.Rencana) || 0;
      const awal = Number(r.QtyJadiAwal) || 0;
      const selesai = Math.min(rencana, Math.max(r.QtyJadi - awal, 0));
      const baris = {
        Nomor: r.Nomor,
        Sumber: r.Sumber,
        SpkRef: r.SpkRef || null,
        Nama: r.Nama,
        TglPlanning: r.TglPlanning,
        TglReschedule: r.TglReschedule || null,
        Status: r.Status,
        Rencana: rencana,
        Selesai: selesai,
        Belum: rencana - selesai,
        Persen: rencana > 0 ? Math.round((selesai / rencana) * 1000) / 10 : 0,
      };
      let w = perMinggu.get(r.PjwNomor);
      if (!w) {
        w = {
          PjwNomor: r.PjwNomor,
          Tgl1: r.PjwTgl1,
          Tgl2: r.PjwTgl2,
          JumlahSo: 0,
          TotalPlanning: 0,
          Selesai: 0,
          Belum: 0,
          Persen: 0,
          Rows: [],
        };
        perMinggu.set(r.PjwNomor, w);
      }
      w.JumlahSo += 1;
      w.TotalPlanning += rencana;
      w.Selesai += selesai;
      w.Belum += rencana - selesai;
      w.Rows.push(baris);
    }
    const hasil = [...perMinggu.values()].sort((a, b) =>
      a.Tgl1.localeCompare(b.Tgl1),
    );
    for (const w of hasil) {
      w.Persen =
        w.TotalPlanning > 0
          ? Math.round((w.Selesai / w.TotalPlanning) * 1000) / 10
          : 0;
      w.Rows.sort((a, b) => a.Nomor.localeCompare(b.Nomor));
    }
    return hasil;
  };

  const [retail, dc] = await Promise.all([rekapTab("RETAIL"), rekapTab("DC")]);
  return { Hari: hari, Retail: retail, Dc: dc };
};

module.exports = {
  getBrowse,
  getRekapPerWeek,
};
