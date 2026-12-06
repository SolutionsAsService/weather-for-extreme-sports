// Outrider logbook: writes readings to PostgreSQL through /api/readings and shows the database's health.
// Where there is no server (a plain static host) the section says so and the rest of the site is unaffected.
(() => {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const dot = $("db-dot"), stateEl = $("db-state"), meta = $("db-meta"), btn = $("log-btn"), msg = $("log-msg"), rows = $("log-rows"), stats = $("log-stats");
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const NAMES = { go: "Go", marginal: "Marginal", nogo: "No-go" };
  let online = false;

  const get = async (url) => { const r = await fetch(url, { cache: "no-store" }); let b = null; try { b = await r.json(); } catch (_) {} return { ok: r.ok, status: r.status, body: b }; };

  async function health() {
    try {
      const r = await get("/api/health");
      if (r.body && r.body.status === "healthy") {
        online = true; dot.className = "db-dot ok";
        stateEl.textContent = "Database healthy";
        meta.textContent = `${r.body.engine} · ${r.body.roundTripMs} ms round trip · ${r.body.rows} reading${r.body.rows === 1 ? "" : "s"} stored`;
      } else if (r.body && r.body.status) {
        online = false; dot.className = "db-dot bad";
        stateEl.textContent = "Database " + (r.body.database || "degraded");
        meta.textContent = (r.body.message || "The server is up but the database is not answering.") + (r.body.target ? ` (tried ${r.body.target})` : "");
      } else throw new Error("no api");
    } catch (_) {
      online = false; dot.className = "db-dot off";
      stateEl.textContent = "Logbook offline";
      meta.textContent = "This copy of Outrider is served without its database server, so readings cannot be saved here.";
    }
    sync();
  }

  function sync() { btn.disabled = !online || !(window.Outrider && window.Outrider.current()); }

  async function list() {
    if (!online) { rows.innerHTML = `<tr><td colspan="6">No readings to show.</td></tr>`; stats.innerHTML = ""; return; }
    const r = await get("/api/readings");
    if (!r.ok || !r.body) { rows.innerHTML = `<tr><td colspan="6">Could not read the logbook.</td></tr>`; return; }
    const { readings, stats: s } = r.body;
    rows.innerHTML = readings.length ? readings.map((x) => {
      const d = new Date(x.logged_at);
      return `<tr><td>${d.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td><td>${esc(x.place)}</td><td>${esc(x.sport)}</td><td><span class="v v-${esc(x.verdict)}">${NAMES[x.verdict] || esc(x.verdict)}</span></td><td>${x.wind_mph == null ? "--" : Math.round(x.wind_mph) + " mph"}</td><td>${x.temp_f == null ? "--" : Math.round(x.temp_f) + "°F"}</td></tr>`;
    }).join("") : `<tr><td colspan="6">The logbook is empty. Log the first reading.</td></tr>`;
    stats.innerHTML = `<div><dt>Readings</dt><dd>${s.total}</dd></div><div><dt>Places</dt><dd>${s.places}</dd></div><div><dt>Go</dt><dd>${s.go}</dd></div><div><dt>Marginal</dt><dd>${s.marginal}</dd></div><div><dt>No-go</dt><dd>${s.nogo}</dd></div><div><dt>Avg wind</dt><dd>${s.avg_wind == null ? "--" : s.avg_wind + " mph"}</dd></div>`;
  }

  btn.addEventListener("click", async () => {
    const cur = window.Outrider && window.Outrider.current();
    if (!cur) return;
    btn.disabled = true; msg.textContent = "Saving…";
    try {
      const r = await fetch("/api/readings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ place: cur.place, lat: cur.lat, lon: cur.lon, sport: cur.sport, verdict: cur.verdict, temp: cur.temp, feels: cur.feels, wind: cur.wind, gust: cur.gust, rain: cur.rain, note: cur.why.join(", ") }) });
      const b = await r.json();
      msg.textContent = r.ok ? `Saved reading #${b.id}: ${cur.sportName} at ${cur.place} is ${NAMES[cur.verdict]}.` : "The database did not accept that reading.";
    } catch (_) { msg.textContent = "Could not reach the server."; }
    await health(); await list(); sync();
  });

  health().then(list);
  setInterval(sync, 1000);
  setInterval(health, 30000);
})();
