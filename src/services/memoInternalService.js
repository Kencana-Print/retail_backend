const pool = require("../config/database");
const fs = require("fs");
const path = require("path");

// Satu-satunya sumber path folder memo (dipakai upload dan stream PDF).
const MEMO_DIR = path.join(process.cwd(), "public", "memos");

const getAllMemos = async () => {
  const [rows] = await pool.query(
    "SELECT mi_id AS id, mi_judul AS title, mi_filename AS filename, DATE_FORMAT(mi_date_upload, '%d/%m/%Y') AS date FROM tmemo_internal ORDER BY mi_date_upload DESC",
  );
  // Tambahkan URL lengkap untuk iframe frontend
  return rows.map((r) => ({
    ...r,
    // Gunakan path relatif. Browser akan memanggil: http://localhost:5173/memos/...
    // Lalu diproxy oleh Vite ke http://localhost:8000/memos/...
    url: `/memos/${r.filename}`,
  }));
};

const uploadMemo = async (title, tempPath, filename, user) => {
  if (!fs.existsSync(MEMO_DIR)) fs.mkdirSync(MEMO_DIR, { recursive: true });

  const finalPath = path.join(MEMO_DIR, filename);

  try {
    fs.renameSync(tempPath, finalPath);
  } catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(tempPath, finalPath);
    fs.unlinkSync(tempPath);
  }

  const [result] = await pool.query(
    "INSERT INTO tmemo_internal (mi_judul, mi_filename, mi_user_upload) VALUES (?, ?, ?)",
    [title, filename, user.kode],
  );

  return { id: result.insertId, title };
};

module.exports = { getAllMemos, uploadMemo, MEMO_DIR };
