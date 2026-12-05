// Vercel Serverless Function: POST /api/game
const { handle } = require('../lib/handler');

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'POST only' });
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  const { status, body: json } = await handle(body || {});
  res.status(status).json(json);
};
