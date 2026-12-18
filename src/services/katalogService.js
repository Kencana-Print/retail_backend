const pool = require("../config/database");
const path = require("path");
const fs = require("fs");
const sharp = require("sharp"); // Pastikan npm install sharp

const KATALOG_DIR = path.join(process.cwd(), "public", "images", "katalog");
const KATALOG_URL_PREFIX = "/images/katalog/";
const MAX_SLOT = 6;

// Hapus file fisik hanya jika sudah tidak dipakai slot/barang mana pun.
// Nama file diambil dengan path.basename supaya tidak bisa keluar dari folder katalog.
const removeFileIfUnused = async (imageUrl) => {
  if (!imageUrl || !imageUrl.startsWith(KATALOG_URL_PREFIX)) return;

  const [[used]] = await pool.query(
    `SELECT
       (SELECT COUNT(*) FROM tbarangdc_images WHERE img_url = ?) +
       (SELECT COUNT(*) FROM tbarangdc WHERE brg_gambar_url = ?) AS total`,
    [imageUrl, imageUrl],
  );
  if (Number(used.total) > 0) return;

  try {
    await fs.promises.unlink(path.join(KATALOG_DIR, path.basename(imageUrl)));
  } catch (err) {
    // File sudah tidak ada: aman. Error lain cukup dicatat, jangan gagalkan request.
    if (err.code !== "ENOENT") {
      console.error("Gagal hapus file katalog:", imageUrl, err.message);
    }
  }
};

// Samakan tbarangdc.brg_gambar_url dengan gambar pertama di galeri (atau NULL bila kosong).
// Harus dipanggil setiap kali galeri berubah, bukan hanya saat slot 1 yang berubah:
// kalau tidak, kolom ini bisa terus menunjuk ke gambar yang sudah dihapus.
const syncThumbnail = async (db, kodeBarang) => {
  const [nextRows] = await db.query(
    "SELECT img_url FROM tbarangdc_images WHERE img_brg_kode = ? ORDER BY img_index ASC LIMIT 1",
    [kodeBarang],
  );
  const nextUrl = nextRows.length > 0 ? nextRows[0].img_url : null;
  await db.query("UPDATE tbarangdc SET brg_gambar_url = ? WHERE brg_kode = ?", [
    nextUrl,
    kodeBarang,
  ]);
};

const getGalleryByKode = async (kodeBarang) => {
  const [rows] = await pool.query(
    "SELECT img_url, img_index FROM tbarangdc_images WHERE img_brg_kode = ? ORDER BY img_index ASC",
    [kodeBarang],
  );
  if (rows.length > 0) return rows;

  // Barang lama: gambar hanya ada di tbarangdc.brg_gambar_url (belum masuk galeri).
  // Tampilkan sebagai slot 1 supaya bisa diganti/dihapus dari panel admin.
  const [legacy] = await pool.query(
    "SELECT brg_gambar_url FROM tbarangdc WHERE brg_kode = ?",
    [kodeBarang],
  );
  const legacyUrl = legacy.length > 0 ? legacy[0].brg_gambar_url : null;
  return legacyUrl ? [{ img_url: legacyUrl, img_index: 1 }] : [];
};

const processGambarProduk = async (tempFilePath, kodeBarang, index) => {
  const slot = Number(index);
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) {
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    throw new Error(`Slot gambar harus 1 sampai ${MAX_SLOT}.`);
  }

  if (!fs.existsSync(KATALOG_DIR))
    fs.mkdirSync(KATALOG_DIR, { recursive: true });

  // Nama file UNIK per upload (ada timestamp). Sebelumnya KODE_slot.jpg selalu sama,
  // sehingga URL tidak berubah dan browser/CDN terus menampilkan gambar lama.
  const safeKode = kodeBarang.replace(/[^a-zA-Z0-9-]/g, "_");
  const finalFileName = `${safeKode}_${slot}_${Date.now()}.jpg`;
  const finalPath = path.join(KATALOG_DIR, finalFileName);
  const imageUrl = `${KATALOG_URL_PREFIX}${finalFileName}`;

  try {
    const [oldRows] = await pool.query(
      "SELECT img_url FROM tbarangdc_images WHERE img_brg_kode = ? AND img_index = ?",
      [kodeBarang, slot],
    );
    const oldUrl = oldRows.length > 0 ? oldRows[0].img_url : null;

    await sharp(tempFilePath)
      .rotate() // hormati orientasi EXIF (foto dari HP)
      .resize(500, 500, {
        fit: "cover",
        background: { r: 255, g: 255, b: 255 },
      })
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .toFormat("jpeg")
      .jpeg({ quality: 85 })
      .toFile(finalPath);

    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);

    // 1. Simpan/Update ke tabel galeri
    await pool.query(
      `
      INSERT INTO tbarangdc_images (img_brg_kode, img_url, img_index)
      VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE img_url = VALUES(img_url)
    `,
      [kodeBarang, imageUrl, slot],
    );

    // 2. Slot 1 = foto utama di tbarangdc (dipakai query lama)
    if (slot === 1) {
      await pool.query(
        "UPDATE tbarangdc SET brg_gambar_url = ? WHERE brg_kode = ?",
        [imageUrl, kodeBarang],
      );
    }

    // 3. File lama dibuang setelah DB beres (kalau gagal, gambar lama tetap utuh)
    if (oldUrl && oldUrl !== imageUrl) await removeFileIfUnused(oldUrl);

    return imageUrl;
  } catch (error) {
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
    throw error;
  }
};

const updateUrutanKatalog = async (urutanList) => {
  if (!urutanList || urutanList.length === 0) return;

  const connection = await pool.getConnection();
  try {
    // Bangun query UPDATE tunggal yang sangat panjang
    // UPDATE tbarangdc SET brg_urutan_tampil = CASE brg_kode WHEN 'A' THEN 1 WHEN 'B' THEN 2 END WHERE brg_kode IN ('A', 'B')

    let query = "UPDATE tbarangdc SET brg_urutan_tampil = CASE brg_kode ";
    const values = [];
    const ids = [];

    urutanList.forEach((item) => {
      query += "WHEN ? THEN ? ";
      values.push(item.kode, item.urutan);
      ids.push(item.kode);
    });

    query += "END WHERE brg_kode IN (?)";
    values.push(ids);

    await connection.query(query, values);
  } catch (err) {
    console.error("Gagal bulk update urutan:", err);
    throw new Error("Gagal update database urutan.");
  } finally {
    connection.release();
  }
};

const deleteGambarProduk = async (kodeBarang, index) => {
  const slot = Number(index);

  const [rows] = await pool.query(
    "SELECT img_url FROM tbarangdc_images WHERE img_brg_kode = ? AND img_index = ?",
    [kodeBarang, slot],
  );
  let oldUrl = rows.length > 0 ? rows[0].img_url : null;

  // DB dulu, file fisik belakangan: kalau file gagal dihapus, data tetap konsisten.
  if (rows.length > 0) {
    await pool.query(
      "DELETE FROM tbarangdc_images WHERE img_brg_kode = ? AND img_index = ?",
      [kodeBarang, slot],
    );
  }

  // Barang lama: gambar hanya ada di tbarangdc.brg_gambar_url (tanpa baris galeri).
  // Menghapus slot 1 berarti membersihkan kolom itu juga.
  if (!oldUrl && slot === 1) {
    const [legacy] = await pool.query(
      "SELECT brg_gambar_url FROM tbarangdc WHERE brg_kode = ?",
      [kodeBarang],
    );
    oldUrl = legacy.length > 0 ? legacy[0].brg_gambar_url : null;
  }

  if (rows.length > 0 || slot === 1) await syncThumbnail(pool, kodeBarang);

  if (oldUrl) await removeFileIfUnused(oldUrl);
};

const swapGambarProduk = async (kodeBarang, indexA, indexB) => {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    // 1. Pindahkan A ke tempat penampungan sementara (index 999)
    await connection.query(
      "UPDATE tbarangdc_images SET img_index = 999 WHERE img_brg_kode = ? AND img_index = ?",
      [kodeBarang, indexA],
    );
    // 2. Pindahkan B ke posisi A
    await connection.query(
      "UPDATE tbarangdc_images SET img_index = ? WHERE img_brg_kode = ? AND img_index = ?",
      [indexA, kodeBarang, indexB],
    );
    // 3. Pindahkan A (dari 999) ke posisi B
    await connection.query(
      "UPDATE tbarangdc_images SET img_index = ? WHERE img_brg_kode = ? AND img_index = 999",
      [indexB, kodeBarang],
    );

    await syncThumbnail(connection, kodeBarang);

    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
};

module.exports = {
  getGalleryByKode,
  processGambarProduk,
  updateUrutanKatalog,
  deleteGambarProduk,
  swapGambarProduk,
};
