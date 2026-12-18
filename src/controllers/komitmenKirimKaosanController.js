const komitmenKirimKaosanService = require("../services/komitmenKirimKaosanService");

// Tab/sub yang salah = kesalahan input (400), bukan kegagalan server (500)
const adalahInputSalah = (error) => /tidak dikenal/i.test(error.message);

const getBrowse = async (req, res) => {
  try {
    const { tab, sub, startDate, endDate, page, limit } = req.query;
    const data = await komitmenKirimKaosanService.getBrowse({
      tab,
      sub,
      startDate,
      endDate,
      page,
      limit,
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getBrowse Komitmen Kirim Kaosan:", error);
    res
      .status(adalahInputSalah(error) ? 400 : 500)
      .json({ success: false, message: error.message });
  }
};

const getRekapPerWeek = async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const data = await komitmenKirimKaosanService.getRekapPerWeek({
      startDate,
      endDate,
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error("Error in getRekapPerWeek Komitmen Kirim Kaosan:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = { getBrowse, getRekapPerWeek };
