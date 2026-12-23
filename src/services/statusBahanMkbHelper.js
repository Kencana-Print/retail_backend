// services/statusBahanMkbHelper.js (Retail)
// SALINAN READ ONLY dari MANKSI (services/ppic/statusBahanMkbHelper.js dan
// hitungStatusBahanSpk di services/garmen/realisasiBahanService.js), hanya jalur
// getStatusBahanByRef untuk Komitmen Kirim Kaosan. Pool Retail memakai schema
// default `retail`, jadi semua tabel MANKSI diberi prefix `kencanaprint.`.
// Ubah di MANKSI -> ubah di sini.
// Status Bahan per nomor SO / SPK lama. Prioritas: Realisasi > Permintaan > MKB.
const pool = require("../config/database");

const STATUS_BELUM_MKB = "MKB belum dibuat";
const STATUS_NON_BAHAN = "Non Bahan";
const STATUS_DIMINTA = "Diminta";
const STATUS_REALISASI_SEBAGIAN = "Realisasi sebagian";
const STATUS_SUDAH_REALISASI = "Sudah realisasi";

// Dua nilai: Ready / PO. Kondisi lain ditampilkan apa adanya.
const ringkasStatus = (ket) => {
  if (ket === "Stok ready") return "Ready";
  if (/sudah po|kedatangan partial/i.test(ket || "")) return "PO";
  return ket || "";
};

// Kunci pencarian MKB (mkb_spk_nomor) per SPK:
// SPK turunan SO -> hanya SO-nya (tanpa fallback memo / MAP).
// SPK tanpa so_ref -> nomor SPK sendiri, lalu memo.
const buatKunci = (spk, row) => {
  if (row && row.spk_so_ref) return [row.spk_so_ref];
  return [spk, row && row.spk_memo].filter(Boolean);
};

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const hitungStatusBahanSpk = async (daftarSpk) => {
  const hasil = new Map();
  if (daftarSpk.length === 0) return hasil;

  // MKB kadang tersimpan atas nomor SO asal (spk_so_ref)
  const [refRows] = await pool.query(
    `SELECT spk_nomor, spk_so_ref FROM kencanaprint.tspk WHERE spk_nomor IN (?)`,
    [daftarSpk],
  );
  const refPerSpk = new Map(
    refRows.filter((r) => r.spk_so_ref).map((r) => [r.spk_nomor, r.spk_so_ref]),
  );
  const kunciMkb = [...new Set([...daftarSpk, ...refPerSpk.values()])];

  const [[mkbRows], [realRows], [waivedRows]] = await Promise.all([
    pool.query(
      `SELECT h.mkb_spk_nomor AS Kunci, d.mkbd_bhn_kode AS Kode,
              SUM(d.mkbd_jumlah) AS Butuh
       FROM kencanaprint.tmkb_hdr h
       INNER JOIN kencanaprint.tmkb_dtl d ON d.mkbd_mkb_nomor = h.mkb_nomor
       WHERE h.mkb_spk_nomor IN (?)
       GROUP BY h.mkb_spk_nomor, d.mkbd_bhn_kode`,
      [kunciMkb],
    ),
    pool.query(
      `SELECT h.promin_spk_nomor AS Spk,
              IF(IFNULL(d.promind_kodem, '') = '', d.promind_bhn_kode, d.promind_kodem) AS Kode,
              SUM(d.promind_jumlah) AS Realisasi
       FROM kencanaprint.tproduksiminta_hdr h
       INNER JOIN kencanaprint.tproduksiminta_dtl d ON d.promind_promin_nomor = h.promin_nomor
       WHERE h.promin_spk_nomor IN (?) AND h.promin_aktif = 'Y'
       GROUP BY h.promin_spk_nomor,
                IF(IFNULL(d.promind_kodem, '') = '', d.promind_bhn_kode, d.promind_kodem)`,
      [daftarSpk],
    ),
    pool.query(
      `SELECT DISTINCT mh.min_spk_nomor AS Spk, md.mind_substitusi_untuk AS Kode
       FROM kencanaprint.tmintabahan_hdr mh
       INNER JOIN kencanaprint.tmintabahan_dtl md ON md.mind_nomor = mh.min_nomor
       WHERE mh.min_spk_nomor IN (?) AND IFNULL(md.mind_substitusi_untuk, '') <> ''`,
      [daftarSpk],
    ),
  ]);

  const mkbPerKunci = new Map();
  for (const m of mkbRows) {
    if (!mkbPerKunci.has(m.Kunci)) mkbPerKunci.set(m.Kunci, []);
    mkbPerKunci.get(m.Kunci).push(m);
  }
  const realPerSpk = new Map();
  for (const r of realRows) {
    if (!realPerSpk.has(r.Spk)) realPerSpk.set(r.Spk, new Map());
    realPerSpk.get(r.Spk).set(r.Kode, Number(r.Realisasi) || 0);
  }
  const waivedPerSpk = new Map();
  for (const w of waivedRows) {
    if (!waivedPerSpk.has(w.Spk)) waivedPerSpk.set(w.Spk, new Set());
    waivedPerSpk.get(w.Spk).add(w.Kode);
  }

  for (const spk of daftarSpk) {
    const butuhPerKode = new Map();
    for (const kunci of [spk, refPerSpk.get(spk)]) {
      for (const m of mkbPerKunci.get(kunci) ?? []) {
        butuhPerKode.set(
          m.Kode,
          (butuhPerKode.get(m.Kode) || 0) + Number(m.Butuh),
        );
      }
    }
    const real = realPerSpk.get(spk) ?? new Map();
    const waived = waivedPerSpk.get(spk) ?? new Set();

    let total = 0;
    let penuh = 0;
    let lebih = 0;
    let adaRealisasi = false;
    for (const [kode, butuh] of butuhPerKode) {
      if (waived.has(kode) || round2(butuh) <= 0) continue;
      total++;
      const sudah = real.get(kode) || 0;
      if (sudah > 0) adaRealisasi = true;
      if (round2(sudah) >= round2(butuh)) {
        penuh++;
        if (round2(sudah) > round2(butuh)) lebih++;
      }
    }

    let status = "BELUM";
    if (total === 0) status = "TANPA MKB";
    else if (penuh === total) status = "CLOSE";
    else if (adaRealisasi) status = "PROSES";

    let info =
      total === 0
        ? "MKB SPK ini tidak ditemukan"
        : `${penuh}/${total} bahan terpenuhi`;
    if (lebih > 0) info += `, ${lebih} bahan melebihi MKB`;
    hasil.set(spk, { status, info });
  }
  return hasil;
};

const getKeteranganMkb = async (mkbList) => {
  if (!mkbList.length) return {};
  const P = mkbList;
  const [rows] = await pool.query(
    `SELECT z.nomor AS nomor,
       IF((z.readyterima) >= z.butuh, 'Stok ready',
         IF(z.crs = z.item AND z.ready >= z.butuh, 'Stok ready',
           IF(z.crs0 = z.item AND (z.po1 + z.po2) = 0 AND z.terima = 0, 'Belum ready',
             IF(z.crs0 = z.item AND (z.po1 + z.po2) <> 0 AND z.terima = 0, 'Belum ready dan sudah po',
               IF(z.ready < z.butuh AND z.ready <> 0 AND (z.po1 + z.po2) = 0 AND z.terima = 0, 'Ready sebagian dan belum po',
                 IF(z.ready < z.butuh AND z.ready <> 0 AND (z.po1 + z.po2) <> 0 AND z.terima = 0, 'Ready sebagian dan sudah po',
                   IF(z.terima > 0 AND z.readyterima < z.butuh AND z.terima <> 0, 'Belum ready dan kedatangan partial',
                   '')
                 )
               )
             )
           )
         )
       ) AS ket
     FROM (
       SELECT a.nomor, a.butuh, a.ready, a.terima, a.readyterima,
              IFNULL(c.crs0, 0) AS crs0, IFNULL(c.crs, 0) AS crs, IFNULL(c.item, 0) AS item,
              IFNULL(p1.n, 0) AS po1, IFNULL(p2.n, 0) AS po2
       FROM (
         SELECT d.mkbd_mkb_nomor AS nomor,
                SUM(d.mkbd_jumlah) AS butuh,
                SUM(d.mkbd_jumlah_rs) AS ready,
                SUM(IF((IFNULL(tp.qty,0) + IFNULL(nn.qty,0) + IFNULL(lk.qty,0)) > d.mkbd_jumlah,
                       d.mkbd_jumlah,
                       (IFNULL(tp.qty,0) + IFNULL(nn.qty,0) + IFNULL(lk.qty,0)))) AS terima,
                SUM(IF((IFNULL(tp.qty,0) + IFNULL(nn.qty,0) + IFNULL(lk.qty,0) + d.mkbd_jumlah_rs) > d.mkbd_jumlah,
                       d.mkbd_jumlah,
                       (IFNULL(tp.qty,0) + IFNULL(nn.qty,0) + IFNULL(lk.qty,0) + d.mkbd_jumlah_rs))) AS readyterima
         FROM kencanaprint.tmkb_dtl d
         LEFT JOIN (
           SELECT p.pod_mkb_nomor AS mkb, p.pod_bhn_kode AS bhn, SUM(i.bpbd2_jumlah) AS qty
           FROM kencanaprint.tpo_dtl p
           LEFT JOIN kencanaprint.tbpb_dtl2 i ON i.bpbd2_po_nomor = p.pod_po_nomor AND i.bpbd2_nourut = p.pod_nourut
           WHERE p.pod_mkb_nomor IN (?)
           GROUP BY p.pod_mkb_nomor, p.pod_bhn_kode
         ) tp ON tp.mkb = d.mkbd_mkb_nomor AND tp.bhn = d.mkbd_bhn_kode
         LEFT JOIN (
           SELECT bpbd_mkb AS mkb, bpbd_bhn_kode AS bhn, bpbd_nourut AS urut, SUM(bpbd_jumlah) AS qty
           FROM kencanaprint.tbpb_dtl
           WHERE bpbd_mkb IN (?)
           GROUP BY bpbd_mkb, bpbd_bhn_kode, bpbd_nourut
         ) nn ON nn.mkb = d.mkbd_mkb_nomor AND nn.bhn = d.mkbd_bhn_kode AND nn.urut = d.mkbd_nourut
         LEFT JOIN (
           SELECT k.mkbd2_mkb_nomor AS mkb, k.mkbd2_nourut AS urut,
                  IF(MIN(k.mkbd2_qty) <= SUM(p.bpbd2_jumlah), MIN(k.mkbd2_qty), SUM(p.bpbd2_jumlah)) AS qty
           FROM kencanaprint.tbpb_dtl2 p
           INNER JOIN kencanaprint.tmkb_dtl2 k ON k.mkbd2_po_nomor = p.bpbd2_po_nomor AND k.mkbd2_pourut = p.bpbd2_nourut
           WHERE k.mkbd2_mkb_nomor IN (?)
           GROUP BY k.mkbd2_mkb_nomor, k.mkbd2_nourut
         ) lk ON lk.mkb = d.mkbd_mkb_nomor AND lk.urut = d.mkbd_nourut
         WHERE d.mkbd_mkb_nomor IN (?)
         GROUP BY d.mkbd_mkb_nomor
       ) a
       LEFT JOIN (
         SELECT mkbd_mkb_nomor AS nomor,
                COUNT(CASE WHEN mkbd_jumlah_rs = 0 THEN mkbd_jumlah END) AS crs0,
                COUNT(CASE WHEN mkbd_jumlah_rs <> 0 THEN mkbd_jumlah END) AS crs,
                COUNT(mkbd_jumlah) AS item
         FROM kencanaprint.tmkb_dtl
         WHERE mkbd_mkb_nomor IN (?)
         GROUP BY mkbd_mkb_nomor
       ) c ON c.nomor = a.nomor
       LEFT JOIN (
         SELECT pod_mkb_nomor AS nomor, COUNT(DISTINCT pod_po_nomor) AS n
         FROM kencanaprint.tpo_dtl WHERE pod_mkb_nomor IN (?)
         GROUP BY pod_mkb_nomor
       ) p1 ON p1.nomor = a.nomor
       LEFT JOIN (
         SELECT mkbd2_mkb_nomor AS nomor, COUNT(DISTINCT mkbd2_po_nomor) AS n
         FROM kencanaprint.tmkb_dtl2 WHERE mkbd2_mkb_nomor IN (?)
         GROUP BY mkbd2_mkb_nomor
       ) p2 ON p2.nomor = a.nomor
     ) z`,
    [P, P, P, P, P, P, P],
  );
  const map = {};
  for (const r of rows) map[r.nomor] = r.ket || "";
  return map;
};

// Status Bahan per nomor referensi baris Komitmen Kirim (SO / MAP / SPK lama).
// Prioritas: Realisasi > Permintaan > MKB. Realisasi dan Permintaan dibaca lewat
// SPK turunan SO (tspk.spk_so_ref); SPK lama memakai nomornya sendiri.
// { [ref]: { StatusBahan } }
const getStatusBahanByRef = async (refList) => {
  const refs = [...new Set((refList || []).filter(Boolean))];
  if (!refs.length) return {};

  const [[soRows], [turunanRows], [spkRows]] = await Promise.all([
    pool.query(
      `SELECT so_nomor, IFNULL(so_bahan, 'Y') AS so_bahan
       FROM kencanaprint.tsalesorder WHERE so_nomor IN (?)`,
      [refs],
    ),
    pool.query(
      `SELECT spk_nomor, spk_so_ref FROM kencanaprint.tspk
       WHERE spk_so_ref IN (?) AND spk_aktif = 'Y'`,
      [refs],
    ),
    pool.query(
      `SELECT spk_nomor, spk_so_ref, spk_memo FROM kencanaprint.tspk
       WHERE spk_nomor IN (?)`,
      [refs],
    ),
  ]);
  const soMap = {};
  for (const r of soRows) soMap[r.so_nomor] = r;
  const spkMap = {};
  for (const r of spkRows) spkMap[r.spk_nomor] = r;
  const turunanBySo = {};
  for (const r of turunanRows) {
    (turunanBySo[r.spk_so_ref] = turunanBySo[r.spk_so_ref] || []).push(
      r.spk_nomor,
    );
  }

  // Per ref: kunci MKB dan daftar SPK untuk Permintaan/Realisasi
  const info = {};
  const semuaKunci = new Set();
  const semuaSpk = new Set();
  for (const ref of refs) {
    const adaSo = Boolean(soMap[ref]);
    const kunci = !adaSo && spkMap[ref] ? buatKunci(ref, spkMap[ref]) : [ref];
    const spk = adaSo ? turunanBySo[ref] || [] : spkMap[ref] ? [ref] : [];
    info[ref] = { kunci, spk };
    kunci.forEach((k) => semuaKunci.add(k));
    spk.forEach((x) => semuaSpk.add(x));
  }

  const spkList = [...semuaSpk];
  const [[mkbRows], realisasiMap, mintaRows] = await Promise.all([
    pool.query(
      `SELECT mkb_spk_nomor AS kunci, mkb_nomor AS nomor
       FROM kencanaprint.tmkb_hdr
       WHERE mkb_spk_nomor IN (?)
       ORDER BY mkb_tanggal, date_create, mkb_nomor`,
      [[...semuaKunci]],
    ),
    spkList.length ? hitungStatusBahanSpk(spkList) : new Map(),
    spkList.length
      ? pool
          .query(
            `SELECT DISTINCT min_spk_nomor AS spk FROM kencanaprint.tmintabahan_hdr
             WHERE min_spk_nomor IN (?)`,
            [spkList],
          )
          .then(([r]) => r)
      : [],
  ]);
  const mkbByKunci = {};
  for (const r of mkbRows) mkbByKunci[r.kunci] = r.nomor; // terakhir menimpa
  const ketMap = await getKeteranganMkb([
    ...new Set(Object.values(mkbByKunci)),
  ]);
  const sudahDiminta = new Set(mintaRows.map((r) => r.spk));

  // Estimasi kedatangan = tanggal terjauh di tplanningspk (plan_datang <> 0),
  // sama dengan yang diinput di form MKB
  const [planRows] = await pool.query(
    `SELECT plan_spk AS kunci, DATE_FORMAT(MAX(plan_tanggal), '%Y-%m-%d') AS tgl
     FROM kencanaprint.tplanningspk
     WHERE plan_spk IN (?) AND plan_datang <> 0
     GROUP BY plan_spk`,
    [[...semuaKunci]],
  );
  const planByKunci = {};
  for (const r of planRows) planByKunci[r.kunci] = r.tgl;

  const result = {};
  for (const ref of refs) {
    const { kunci, spk } = info[ref];
    const st = spk.map((x) => realisasiMap.get(x)?.status);
    let status;
    if (st.length && st.every((x) => x === "CLOSE")) {
      status = STATUS_SUDAH_REALISASI;
    } else if (st.some((x) => x === "CLOSE" || x === "PROSES")) {
      status = STATUS_REALISASI_SEBAGIAN;
    } else if (spk.some((x) => sudahDiminta.has(x))) {
      status = STATUS_DIMINTA;
    } else {
      const mkb = mkbByKunci[kunci.find((k) => mkbByKunci[k])];
      if (mkb) status = ringkasStatus(ketMap[mkb]);
      else
        status =
          soMap[ref]?.so_bahan === "N" ? STATUS_NON_BAHAN : STATUS_BELUM_MKB;
    }
    const kMkb = kunci.find((k) => mkbByKunci[k]);
    result[ref] = {
      StatusBahan: status,
      EstimasiKedatangan:
        status === STATUS_SUDAH_REALISASI ? "" : planByKunci[kMkb] || "",
    };
  }
  return result;
};

module.exports = { getStatusBahanByRef };
