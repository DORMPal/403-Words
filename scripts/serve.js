// เซิร์ฟเวอร์สำหรับรันในเครื่อง / Docker / โฮสต์ Node ทั่วไป (บน Vercel ไม่ได้ใช้ไฟล์นี้)
const path = require('path');
const express = require('express');
const { handle } = require('../lib/handler');

function createApp() {
  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.post('/api/game', async (req, res) => {
    const { status, body } = await handle(req.body || {});
    res.set('Cache-Control', 'no-store').status(status).json(body);
  });
  app.use(express.static(path.join(__dirname, '..', 'public')));
  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  createApp().listen(PORT, () => console.log(`403 Words พร้อมเล่นที่ http://localhost:${PORT}`));
}
module.exports = { createApp };
