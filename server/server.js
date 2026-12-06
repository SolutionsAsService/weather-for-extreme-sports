// Outrider server: serves ../site and a small logbook API backed by PostgreSQL (DATABASE_URL).
// The table is created on first use, so there is no migration step.
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const SITE = path.join(__dirname, "..", "site");
const PORT = Number(process.env.PORT || 3000);
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".json": "application/json" };
const SPORTS = new Set(["mtb", "climb", "para", "kite", "paddle", "run"]);

let pool = null;
let ready = null;
function db() {
  if (!process.env.DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
      ssl: process.env.DATABASE_SSL === "require" ? { rejectUnauthorized: false } : undefined });
    pool.on("error", () => {});
  }
  return pool;
}
function ensure() {
  const p = db();
  if (!p) return Promise.reject(new Error("DATABASE_URL is not set"));
  if (!ready) {
    ready = p.query(`CREATE TABLE IF NOT EXISTS readings (
      id BIGSERIAL PRIMARY KEY, logged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      place TEXT NOT NULL, lat DOUBLE PRECISION, lon DOUBLE PRECISION, sport TEXT NOT NULL, verdict TEXT NOT NULL,
      temp_f REAL, feels_f REAL, wind_mph REAL, gust_mph REAL, rain_pct REAL, note TEXT NOT NULL DEFAULT '')`)
      .then(() => p.query("CREATE INDEX IF NOT EXISTS readings_logged_at ON readings (logged_at DESC)"))
      .catch((e) => { ready = null; throw e; });
  }
  return ready;
}
function target() {
  try { const u = new URL(process.env.DATABASE_URL); return `${u.hostname}:${u.port || 5432}`; } catch (_) { return null; }
}
const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(body)); };
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
const text = (v, max) => String(v == null ? "" : v).replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);

async function health() {
  const t0 = Date.now();
  try {
    await ensure();
    const r = await db().query("SELECT version() AS v, now() AS now, (SELECT count(*) FROM readings) AS n, current_database() AS d");
    const row = r.rows[0];
    return { code: 200, body: { status: "healthy", database: "connected", engine: String(row.v).split(" on ")[0], rows: Number(row.n), roundTripMs: Date.now() - t0, serverTime: row.now } };
  } catch (e) {
    return { code: 503, body: { status: "degraded", database: process.env.DATABASE_URL ? "unreachable" : "not configured", message: String(e.message || e).slice(0, 160), target: target(), roundTripMs: Date.now() - t0 } };
  }
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 8192) throw new Error("too large"); chunks.push(c); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function api(req, res, url) {
  if (url.pathname === "/api/health") { const h = await health(); return json(res, h.code, h.body); }
  if (url.pathname === "/api/readings" && req.method === "GET") {
    try {
      await ensure();
      const list = await db().query("SELECT id, logged_at, place, sport, verdict, temp_f, feels_f, wind_mph, gust_mph, rain_pct, note FROM readings ORDER BY id DESC LIMIT 12");
      const st = await db().query("SELECT count(*)::int AS total, count(*) FILTER (WHERE verdict='go')::int AS go, count(*) FILTER (WHERE verdict='marginal')::int AS marginal, count(*) FILTER (WHERE verdict='nogo')::int AS nogo, count(DISTINCT place)::int AS places, round(avg(wind_mph)::numeric,1)::float AS avg_wind FROM readings");
      return json(res, 200, { readings: list.rows, stats: st.rows[0] });
    } catch (e) { return json(res, 503, { error: "database unavailable" }); }
  }
  if (url.pathname === "/api/readings" && req.method === "POST") {
    let b;
    try { b = await readBody(req); } catch (_) { return json(res, 400, { error: "bad request" }); }
    const place = text(b.place, 80), sport = text(b.sport, 12), verdict = text(b.verdict, 10);
    if (!place || !SPORTS.has(sport) || !["go", "marginal", "nogo"].includes(verdict)) return json(res, 400, { error: "place, sport and verdict are required" });
    try {
      await ensure();
      const r = await db().query(
        "INSERT INTO readings (place, lat, lon, sport, verdict, temp_f, feels_f, wind_mph, gust_mph, rain_pct, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id, logged_at",
        [place, num(b.lat, -90, 90), num(b.lon, -180, 180), sport, verdict, num(b.temp, -100, 160), num(b.feels, -100, 160), num(b.wind, 0, 250), num(b.gust, 0, 300), num(b.rain, 0, 100), text(b.note, 140)]);
      return json(res, 201, { saved: true, id: Number(r.rows[0].id), loggedAt: r.rows[0].logged_at });
    } catch (e) { return json(res, 503, { error: "database unavailable" }); }
  }
  return json(res, 404, { error: "not found" });
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith("/")) p += "index.html";
  const file = path.join(SITE, path.normalize(p));
  if (!file.startsWith(SITE)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) {
      return fs.readFile(path.join(SITE, "404.html"), (e2, nf) => { res.writeHead(404, { "content-type": TYPES[".html"] }); res.end(nf || "Not found"); });
    }
    res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream", "cache-control": "public, max-age=300" });
    res.end(buf);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname.startsWith("/api/")) return api(req, res, url).catch(() => json(res, 500, { error: "server error" }));
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  serveStatic(req, res, url);
}).listen(PORT, () => {
  console.log(`outrider listening on ${PORT}`);
  health().then((h) => console.log("database check:", JSON.stringify(h.body)));
});
