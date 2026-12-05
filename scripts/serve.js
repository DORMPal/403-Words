// เปิดหน้าเว็บในเครื่อง (ไฟล์ static ล้วน — ตัวเกมทำงานในเบราว์เซอร์ของหัวห้อง)
const path = require('path');
const express = require('express');

const app = express();
app.use(express.static(path.join(__dirname, '..', 'public')));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`403 Words พร้อมเล่นที่ http://localhost:${PORT}`));
