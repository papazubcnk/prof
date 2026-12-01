// Buku tamu — Pengukuhan Profesor Universitas Bosowa.
// Vercel Serverless Function. Penyimpanan: Vercel KV (REST API).
// Env KV_REST_API_URL + KV_REST_API_TOKEN terisi otomatis saat database KV
// ditautkan ke proyek di dashboard Vercel.
//
// GET  /api/wishes -> { wishes: [{id, nama, instansi, hadir, ucapan, ts}, ...] } (terbaru dulu, maks 50)
// GET  /api/wishes?page=N&limit=M -> { wishes, total, page, pages, limit } (limit 1..50, default 20)
// POST /api/wishes -> { wish } (201). Batas: 5 kiriman per IP per 10 menit.

const KEY = "wishes";
const MAX_KEEP = 200;
const MAX_LIST = 50;
const RATE_LIMIT = 5;
const RATE_WINDOW_S = 600;

function send(res, status, obj) {
  res.status(status);
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(obj));
}

function kvReady() {
  return Boolean(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN);
}

async function kv(path, method) {
  const res = await fetch(process.env.KV_REST_API_URL + path, {
    method: method || "GET",
    headers: { Authorization: "Bearer " + process.env.KV_REST_API_TOKEN },
  });
  if (!res.ok) throw new Error("kv " + res.status);
  return res.json();
}

function cleanStr(v, max) {
  if (typeof v !== "string") return "";
  // buang karakter kontrol, kecuali baris baru & tab pada ucapan
  let s = "";
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if ((code === 10 || code === 9 || code >= 32) && code !== 127) s += v[i];
  }
  return s.trim().slice(0, max);
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      try { return JSON.parse(req.body); } catch (e) { return null; }
    }
    return req.body;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return null; }
}

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  const ip = Array.isArray(fwd) ? fwd[0] : (fwd || req.socket?.remoteAddress || "unknown");
  return String(ip).split(",")[0].trim();
}

// Kirim notifikasi Telegram tiap ada ucapan/konfirmasi kehadiran baru.
// Token + chat tujuan HANYA dari env var Vercel (TELEGRAM_BOT_TOKEN,
// TELEGRAM_CHAT_ID) — jangan pernah ditulis di repo ini (repo publik).
// Gagal kirim tidak boleh menggagalkan penyimpanan ucapan.
async function notifyTelegram(wish) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const lines = [
    "Ucapan baru di buku tamu pengukuhan:",
    "Nama: " + wish.nama,
    "Instansi: " + (wish.instansi || "-"),
    "Kehadiran: " + wish.hadir,
  ];
  if (wish.ucapan) lines.push("Ucapan: " + wish.ucapan);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("https://api.telegram.org/bot" + token + "/sendMessage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: lines.join("\n") }),
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    console.log("telegram_notify", res.status, data.ok === true ? "ok" : (data.description || "fail"));
  } catch (e) {
    console.log("telegram_notify error", String(e && e.message ? e.message : e));
  } finally {
    clearTimeout(timer);
  }
}

async function rateLimited(ip) {
  const key = "rl:" + ip.replace(/[^0-9a-zA-Z.:-]/g, "_");
  const data = await kv("/incr/" + encodeURIComponent(key), "POST");
  const n = Number(data.result) || 0;
  if (n === 1) {
    try { await kv("/expire/" + encodeURIComponent(key) + "/" + RATE_WINDOW_S, "POST"); } catch (e) {}
  }
  return n > RATE_LIMIT;
}

module.exports = async (req, res) => {
  try {
    if (req.method === "GET") {
      if (!kvReady()) return send(res, 503, { error: "guestbook_unavailable" });
      // Paginasi: ?page=N&limit=M (limit 1..50, default 20). Tanpa parameter,
      // perilaku lama tetap: 50 ucapan terbaru, tanpa info halaman.
      var q = {};
      try { q = Object.fromEntries(new URL(req.url || "/", "http://localhost").searchParams); } catch (e) {}
      if (q.page !== undefined || q.limit !== undefined) {
        var limit = Math.min(50, Math.max(1, parseInt(q.limit, 10) || 20));
        var page = Math.max(1, parseInt(q.page, 10) || 1);
        var totalData = await kv("/llen/" + KEY);
        var total = Number(totalData.result) || 0;
        var pages = Math.max(1, Math.ceil(total / limit));
        if (page > pages) page = pages;
        var start = (page - 1) * limit;
        var pageData = await kv("/lrange/" + KEY + "/" + start + "/" + (start + limit - 1));
        var pageWishes = (pageData.result || [])
          .map((item) => {
            try { return JSON.parse(item); } catch (e) { return null; }
          })
          .filter(Boolean);
        return send(res, 200, { wishes: pageWishes, total: total, page: page, pages: pages, limit: limit });
      }
      const data = await kv("/lrange/" + KEY + "/0/" + (MAX_LIST - 1));
      const wishes = (data.result || [])
        .map((item) => {
          try { return JSON.parse(item); } catch (e) { return null; }
        })
        .filter(Boolean);
      return send(res, 200, { wishes });
    }

    if (req.method === "POST") {
      if (!kvReady()) return send(res, 503, { error: "guestbook_unavailable" });
      const body = await readBody(req);
      if (!body || typeof body !== "object") {
        return send(res, 400, { error: "bad_body" });
      }
      const nama = cleanStr(body.nama, 100);
      const instansi = cleanStr(body.instansi, 120);
      const hadir = body.hadir === "Berhalangan hadir" ? "Berhalangan hadir" : "Hadir";
      const ucapan = cleanStr(body.ucapan, 500);
      if (!nama) return send(res, 400, { error: "nama_required" });
      if (!instansi) return send(res, 400, { error: "instansi_required" });
      if (!ucapan) return send(res, 400, { error: "ucapan_required" });

      if (await rateLimited(clientIp(req))) {
        return send(res, 429, { error: "too_many" });
      }

      const wish = {
        id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
        nama,
        instansi,
        hadir,
        ucapan,
        ts: Date.now(),
      };
      await kv("/lpush/" + KEY + "/" + encodeURIComponent(JSON.stringify(wish)), "POST");
      try { await kv("/ltrim/" + KEY + "/0/" + (MAX_KEEP - 1), "POST"); } catch (e) {}
      // WAJIB ditunggu (await): di serverless, pekerjaan yang tidak
      // ditunggu bisa terpotong begitu respons dikirim. notifyTelegram
      // sudah punya timeout 8 dtk + try/catch sendiri, jadi gagal kirim
      // tidak pernah mengubah respons 201.
      await notifyTelegram(wish);
      return send(res, 201, { wish });
    }

    res.setHeader("Allow", "GET, POST");
    return send(res, 405, { error: "method_not_allowed" });
  } catch (err) {
    return send(res, 503, { error: "guestbook_unavailable" });
  }
};
