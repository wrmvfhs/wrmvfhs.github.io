function corsHeaders(origin, allowedOrigin) {
  const allow = origin === allowedOrigin ? origin : allowedOrigin;
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResponse(data, status, origin, allowedOrigin, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin, allowedOrigin),
      ...extraHeaders
    }
  });
}

async function sha256Hex(input) {
  const buf = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function base64ToUtf8(b64) {
  const bin = atob(String(b64 || "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function encodeRepoPath(repoPath) {
  return String(repoPath || "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function getConfiguredAdmins(env) {
  const admins = new Map();
  if (env.ADMIN_USERS_JSON) {
    try {
      const parsed = JSON.parse(env.ADMIN_USERS_JSON);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [user, pass] of Object.entries(parsed)) {
          if (typeof user === "string" && typeof pass === "string" && user.length > 0) admins.set(user, pass);
        }
      }
    } catch {}
  }
  if (env.ADMIN_USER && typeof env.ADMIN_PASSWORD === "string") admins.set(env.ADMIN_USER, env.ADMIN_PASSWORD);
  return admins;
}

function parseCsvLine(line) {
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cur += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { cells.push(cur); cur = ""; }
    else cur += ch;
  }
  cells.push(cur);
  return cells;
}

function escapeCsvCell(val) {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim() !== "");
  const headers = parseCsvLine(lines[0] || "");
  const rows = lines.slice(1).map((line) => {
    const values = parseCsvLine(line);
    const row = {};
    headers.forEach((h, i) => { row[h] = values[i] ?? ""; });
    return row;
  });
  return { headers, rows };
}

function serializeCsv(headers, rows) {
  const out = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) out.push(headers.map((h) => escapeCsvCell(row[h] ?? "")).join(","));
  return `${out.join("\r\n")}\r\n`;
}

function extractYouTubeId(rawUrl) {
  const text = String(rawUrl || "").trim();
  if (!text) return "";
  try {
    const u = new URL(text);
    if (u.hostname.toLowerCase().includes("youtu.be")) return u.pathname.replace(/^\/+/, "").split("/")[0] || "";
    if (u.searchParams.get("v")) return u.searchParams.get("v").trim();
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.findIndex((p) => p === "shorts" || p === "embed" || p === "live");
    if (idx !== -1 && parts[idx + 1]) return parts[idx + 1];
  } catch {}
  const m = text.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([A-Za-z0-9_-]{6,})/);
  return m ? m[1] : "";
}

function formatTodayDate() {
  const now = new Date();
  return `${now.getUTCMonth() + 1}/${now.getUTCDate()}/${String(now.getUTCFullYear()).slice(-2)}`;
}

function isValidYearValue(val) {
  const s = String(val ?? "").trim();
  return s === "" || s === "?" || /^\d{4}$/.test(s);
}

function isValidWeightValue(val) {
  const s = String(val ?? "").trim();
  if (s === "" || s === "?") return true;
  if (!/^\d+$/.test(s)) return false;
  const n = Number(s);
  return n >= 0 && n <= 999;
}

async function readJsonBody(request, origin, allowedOrigin) {
  if (origin !== allowedOrigin) {
    return { errorResponse: jsonResponse({ error: "Request origin is not allowed" }, 403, origin, allowedOrigin) };
  }
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
    return { errorResponse: jsonResponse({ error: "Content-Type must be application/json" }, 415, origin, allowedOrigin) };
  }
  const raw = await request.text();
  if (raw.length > 24_000) {
    return { errorResponse: jsonResponse({ error: "Submission is too large" }, 413, origin, allowedOrigin) };
  }
  try {
    return { body: JSON.parse(raw) };
  } catch {
    return { errorResponse: jsonResponse({ error: "Invalid JSON" }, 400, origin, allowedOrigin) };
  }
}

async function enforceRateLimit(request, env, origin, allowedOrigin, requireEmailConfig = false) {
  if (requireEmailConfig && (!env.RESEND_API_KEY || !env.SUGGESTION_TO || !env.SUGGESTION_FROM)) {
    return jsonResponse({ error: "Contact emails are not configured yet" }, 503, origin, allowedOrigin);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const salt = env.VOTE_SALT || "wr-default-salt";
  const ipHash = await sha256Hex(`${salt}:suggestions:${ip}`);
  const now = Date.now();
  await env.DB.prepare(`DELETE FROM suggestion_submissions WHERE created_at < ?`).bind(now - 86_400_000).run();
  const recent = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt FROM suggestion_submissions WHERE ip_hash = ? AND created_at > ?`
  ).bind(ipHash, now - 600_000).first();
  if (recent && Number(recent.cnt) >= 3) {
    return jsonResponse({ error: "Too many submissions. Please try again later." }, 429, origin, allowedOrigin);
  }
  await env.DB.prepare(`INSERT INTO suggestion_submissions (ip_hash, created_at) VALUES (?, ?)`).bind(ipHash, now).run();
  return null;
}

async function sendResendEmail(env, subject, text) {
  return fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.SUGGESTION_FROM, to: [env.SUGGESTION_TO], subject, text })
  });
}

async function requireAdminSession(request, env) {
  const cookies = parseCookies(request.headers.get("Cookie"));
  const token = cookies.wr_admin;
  if (!token) return false;
  const tokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET || ""}:${token}`);
  const row = await env.DB.prepare(
    `SELECT token_hash FROM admin_sessions WHERE token_hash = ? AND expires_at > ?`
  ).bind(tokenHash, Date.now()).first();
  return Boolean(row);
}

async function fetchCsvFromGitHub(env) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || "main";
  const csvPath = env.CSV_PATH || "_data/wr.csv";
  if (!env.GITHUB_TOKEN || !owner || !repo) {
    throw new Error("GitHub integration is not configured on the Worker.");
  }
  const encodedPath = encodeRepoPath(csvPath);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`,
    {
      headers: {
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "User-Agent": "wr-ratings-worker"
      }
    }
  );
  if (!res.ok) throw new Error(`GitHub read failed (${res.status})`);
  const data = await res.json();
  return { sha: data.sha, content: base64ToUtf8(data.content || "") };
}

async function writeCsvToGitHub(env, content, sha, message) {
  const owner = env.GITHUB_OWNER;
  const repo = env.GITHUB_REPO;
  const branch = env.GITHUB_BRANCH || "main";
  const csvPath = env.CSV_PATH || "_data/wr.csv";
  const encodedPath = encodeRepoPath(csvPath);
  const res = await fetch(
    `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}`,
    {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${env.GITHUB_TOKEN}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "wr-ratings-worker"
      },
      body: JSON.stringify({ message, content: utf8ToBase64(content), sha, branch })
    }
  );
  if (!res.ok) throw new Error(`GitHub write failed (${res.status})`);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://wrmvfhs.github.io";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, allowedOrigin) });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (request.method === "GET" && path === "/ratings") {
      const { results } = await env.DB.prepare(
        `SELECT slug, ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count FROM votes GROUP BY slug`
      ).all();
      const ratings = {};
      for (const row of results || []) ratings[row.slug] = { avg: Number(row.avg), count: Number(row.count) };
      return jsonResponse({ ratings }, 200, origin, allowedOrigin);
    }

    if (request.method === "GET" && path.startsWith("/ratings/")) {
      const slug = decodeURIComponent(path.slice("/ratings/".length));
      const row = await env.DB.prepare(
        `SELECT ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count FROM votes WHERE slug = ?`
      ).bind(slug).first();
      return jsonResponse(
        { slug, avg: row && row.count ? Number(row.avg) : null, count: row ? Number(row.count) : 0 },
        200, origin, allowedOrigin
      );
    }

    if (request.method === "POST" && path === "/contact") {
      const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
      if (errorResponse) return errorResponse;
      if (String(body?.website || "").trim()) return jsonResponse({ ok: true }, 202, origin, allowedOrigin);
      const email = String(body?.email || "").trim();
      const message = String(body?.message || "").trim();
      if (!message || message.length > 5000) return jsonResponse({ error: "Please enter a message." }, 400, origin, allowedOrigin);
      const rateErr = await enforceRateLimit(request, env, origin, allowedOrigin, true);
      if (rateErr) return rateErr;
      const emailResponse = await sendResendEmail(
        env,
        "New contact message",
        ["New contact form message", `Reply-to: ${email || "(none)"}`, "", message].join("\n")
      );
      if (!emailResponse.ok) return jsonResponse({ error: "Could not send your message." }, 502, origin, allowedOrigin);
      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && path === "/duplicates") {
      const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
      if (errorResponse) return errorResponse;
      if (String(body?.website || "").trim()) return jsonResponse({ ok: true }, 202, origin, allowedOrigin);
      const slug = String(body?.slug || "").trim();
      const title = String(body?.title || "").trim();
      const originalUrl = String(body?.originalUrl || "").trim();
      const duplicateTitle = String(body?.duplicateTitle || body?.duplicateUrl || "").trim();
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(slug) || !duplicateTitle || duplicateTitle.length > 1500) {
        return jsonResponse({ error: "Invalid duplicate report" }, 400, origin, allowedOrigin);
      }
      const rateErr = await enforceRateLimit(request, env, origin, allowedOrigin, false);
      if (rateErr) return rateErr;
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO admin_submissions (id, kind, slug, payload_json, status, created_at) VALUES (?, 'duplicate', ?, ?, 'pending', ?)`
      ).bind(id, slug, JSON.stringify({ originalUrl, duplicateTitle, title }), Date.now()).run();
      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && (path === "/suggestions" || path === "/video-submissions")) {
      const isVideoSubmission = path === "/video-submissions";
      const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
      if (errorResponse) return errorResponse;
      if (String(body?.website || "").trim()) return jsonResponse({ ok: true }, 202, origin, allowedOrigin);
      const fields = body?.fields;
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        return jsonResponse({ error: "Invalid submission fields" }, 400, origin, allowedOrigin);
      }
      if ("Year" in fields && !isValidYearValue(fields.Year)) {
        return jsonResponse({ error: "Year must be ?, blank, or a 4-digit number." }, 400, origin, allowedOrigin);
      }
      if ("Weight" in fields && !isValidWeightValue(fields.Weight)) {
        return jsonResponse({ error: "Weight must be ?, blank, or a number from 0 to 999." }, 400, origin, allowedOrigin);
      }
      const rateErr = await enforceRateLimit(request, env, origin, allowedOrigin, false);
      if (rateErr) return rateErr;
      const slug = isVideoSubmission ? null : String(body?.slug || "").trim();
      const id = crypto.randomUUID();
      await env.DB.prepare(
        `INSERT INTO admin_submissions (id, kind, slug, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`
      ).bind(id, isVideoSubmission ? "new" : "edit", slug, JSON.stringify({ fields, title: body?.title || "" }), Date.now()).run();
      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && path === "/admin/login") {
      const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
      if (errorResponse) return errorResponse;
      const username = String(body?.username || "");
      const password = String(body?.password || "");
      const admins = getConfiguredAdmins(env);
      const expectedPassword = admins.get(username);
      if (!expectedPassword || password !== expectedPassword) {
        return jsonResponse({ error: "Invalid credentials" }, 401, origin, allowedOrigin);
      }
      const token = crypto.randomUUID();
      const tokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET || ""}:${token}`);
      const expiresAt = Date.now() + 86_400_000 * 7;
      await env.DB.prepare(`INSERT INTO admin_sessions (token_hash, expires_at) VALUES (?, ?)`).bind(tokenHash, expiresAt).run();
      return jsonResponse(
        { ok: true },
        200,
        origin,
        allowedOrigin,
        { "Set-Cookie": `wr_admin=${token}; Path=/; Max-Age=604800; SameSite=None; Secure; HttpOnly` }
      );
    }

    if (request.method === "POST" && path === "/admin/logout") {
      const cookies = parseCookies(request.headers.get("Cookie"));
      if (cookies.wr_admin) {
        const tokenHash = await sha256Hex(`${env.ADMIN_SESSION_SECRET || ""}:${cookies.wr_admin}`);
        await env.DB.prepare(`DELETE FROM admin_sessions WHERE token_hash = ?`).bind(tokenHash).run();
      }
      return jsonResponse(
        { ok: true },
        200,
        origin,
        allowedOrigin,
        { "Set-Cookie": "wr_admin=; Path=/; Max-Age=0; SameSite=None; Secure; HttpOnly" }
      );
    }

    if (path.startsWith("/admin/")) {
      if (!(await requireAdminSession(request, env))) {
        return jsonResponse({ error: "Unauthorized" }, 401, origin, allowedOrigin);
      }
    }

    if (request.method === "GET" && path === "/admin/session") {
      return jsonResponse({ authenticated: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "GET" && path === "/admin/queue") {
      const { results } = await env.DB.prepare(
        `SELECT id, kind, slug, payload_json FROM admin_submissions WHERE status = 'pending' ORDER BY created_at ASC`
      ).all();
      const submissions = [];
      const duplicates = [];
      for (const row of results || []) {
        const payload = JSON.parse(row.payload_json || "{}");
        if (row.kind === "duplicate") {
          duplicates.push({
            id: row.id,
            slug: row.slug,
            title: payload.title || "",
            duplicateTitle: payload.duplicateTitle || payload.duplicateUrl || ""
          });
        } else {
          submissions.push({ id: row.id, kind: row.kind, slug: row.slug, fields: payload.fields || {} });
        }
      }
      return jsonResponse({ submissions, duplicates }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && path.endsWith("/reject") && path.startsWith("/admin/submissions/")) {
      const id = path.slice("/admin/submissions/".length, -"/reject".length);
      await env.DB.prepare(`UPDATE admin_submissions SET status = 'rejected' WHERE id = ?`).bind(id).run();
      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && path.endsWith("/accept") && path.startsWith("/admin/submissions/")) {
      try {
        const id = path.slice("/admin/submissions/".length, -"/accept".length);
        const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
        if (errorResponse) return errorResponse;
        const subRow = await env.DB.prepare(`SELECT kind, slug, payload_json FROM admin_submissions WHERE id = ?`).bind(id).first();
        if (!subRow) return jsonResponse({ error: "Not found" }, 404, origin, allowedOrigin);

        const originalPayload = JSON.parse(subRow.payload_json || "{}");
        const origFields = originalPayload.fields || {};
        const edited = body?.fields || {};
        if ("Year" in edited && !isValidYearValue(edited.Year)) {
          return jsonResponse({ error: "Year must be ?, blank, or a 4-digit number." }, 400, origin, allowedOrigin);
        }
        if ("Weight" in edited && !isValidWeightValue(edited.Weight)) {
          return jsonResponse({ error: "Weight must be ?, blank, or a number from 0 to 999." }, 400, origin, allowedOrigin);
        }
        const { sha, content } = await fetchCsvFromGitHub(env);
        const { headers, rows } = parseCsv(content);
        for (const col of ["School/Team", "State", "Weight"]) {
          if (!headers.includes(col)) headers.push(col);
        }

        if (subRow.kind === "edit") {
          const target = rows.find((r) => r.slug === subRow.slug);
          if (!target) return jsonResponse({ error: "Row not found in wr.csv" }, 404, origin, allowedOrigin);
          target.Video = edited.Video ?? target.Video;
          if (edited["Video Title"] !== undefined) target["Video Title"] = edited["Video Title"];
          if (edited.Quality !== undefined) target.Quality = edited.Quality;
          target["Win / Loss"] = edited["Win / Loss"] ?? target["Win / Loss"];
          target["Pin?"] = edited["Pin?"] ?? target["Pin?"];
          if (edited["Last Period"] !== undefined) {
            if ("Last Period" in target) target["Last Period"] = edited["Last Period"];
            if ("Last Round" in target) target["Last Round"] = edited["Last Period"];
          }
          if (edited["School/Team"] !== undefined) target["School/Team"] = String(edited["School/Team"]).trim();
          if (edited.State !== undefined) target.State = String(edited.State).trim();
          if (edited.Weight !== undefined) target.Weight = String(edited.Weight).trim();
          target.Year = edited.Year ?? target.Year;
        } else {
          const ytId = extractYouTubeId(edited.Video || "");
          const slug = ytId || crypto.randomUUID().slice(0, 8);
          const newRow = {};
          for (const h of headers) newRow[h] = "?";
          newRow.slug = slug;
          newRow.Video = edited.Video || "";
          newRow["Video Title"] = edited["Video Title"] || "";
          newRow.Quality = edited.Quality || "";
          newRow["Win / Loss"] = edited["Win / Loss"] || "?";
          newRow["Pin?"] = edited["Pin?"] || "?";
          newRow["Last Period"] = edited["Last Period"] || "?";
          if ("Last Round" in newRow) newRow["Last Round"] = edited["Last Period"] || "?";
          newRow["School/Team"] = edited["School/Team"] !== undefined ? String(edited["School/Team"]).trim() : "";
          newRow.State = edited.State !== undefined ? String(edited.State).trim() : "";
          newRow.Weight = edited.Weight !== undefined ? String(edited.Weight).trim() : "";
          newRow.Year = edited.Year || "";
          newRow["Date Added"] = origFields["Date Added"] || formatTodayDate();
          rows.push(newRow);
        }

        await writeCsvToGitHub(env, serializeCsv(headers, rows), sha, `Admin accept ${subRow.kind}: ${id}`);
        await env.DB.prepare(`UPDATE admin_submissions SET status = 'accepted' WHERE id = ?`).bind(id).run();
        return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
      } catch (err) {
        return jsonResponse({ error: err?.message || "Could not accept submission." }, 500, origin, allowedOrigin);
      }
    }

    if (request.method === "POST" && path.endsWith("/dismiss") && path.startsWith("/admin/duplicates/")) {
      const id = path.slice("/admin/duplicates/".length, -"/dismiss".length);
      await env.DB.prepare(`UPDATE admin_submissions SET status = 'resolved' WHERE id = ?`).bind(id).run();
      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    if (request.method === "POST" && path === "/admin/videos/remove") {
      try {
        const { body, errorResponse } = await readJsonBody(request, origin, allowedOrigin);
        if (errorResponse) return errorResponse;
        const slug = String(body?.slug || "").trim();
        const videoUrl = String(body?.videoUrl || "").trim();
        const targetId = extractYouTubeId(videoUrl);
        const { sha, content } = await fetchCsvFromGitHub(env);
        const { headers, rows } = parseCsv(content);
        const remaining = rows.filter((r) => {
          if (slug && r.slug === slug) return false;
          if (videoUrl && (r.Video || "").trim() === videoUrl) return false;
          if (targetId && extractYouTubeId(r.Video) === targetId) return false;
          return true;
        });
        await writeCsvToGitHub(env, serializeCsv(headers, remaining), sha, `Admin remove video: ${slug || targetId}`);
        return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
      } catch (err) {
        return jsonResponse({ error: err?.message || "Could not remove video." }, 500, origin, allowedOrigin);
      }
    }

    if (request.method === "POST" && path === "/vote") {
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: "Invalid JSON" }, 400, origin, allowedOrigin); }
      const slug = String(body?.slug || "").trim();
      const rating = Number(body?.rating);
      if (!slug || slug.length > 120) return jsonResponse({ error: "Invalid slug" }, 400, origin, allowedOrigin);
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) return jsonResponse({ error: "Rating must be 1 to 5" }, 400, origin, allowedOrigin);
      const cookies = parseCookies(request.headers.get("Cookie"));
      let voterToken = cookies.wr_vid;
      let setCookie = null;
      if (!voterToken) {
        voterToken = crypto.randomUUID();
        setCookie = `wr_vid=${voterToken}; Path=/; Max-Age=31536000; SameSite=None; Secure; HttpOnly`;
      }
      const ip = request.headers.get("CF-Connecting-IP") || "";
      const ua = request.headers.get("User-Agent") || "";
      const salt = env.VOTE_SALT || "wr-default-salt";
      const dayBucket = Math.floor(Date.now() / 86400000);
      const voterHash = await sha256Hex(`${salt}:${voterToken}:${ip}:${ua}:${dayBucket}`);
      const recent = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM votes WHERE voter_hash = ? AND created_at > ?`).bind(voterHash, Date.now() - 600_000).first();
      if (recent && Number(recent.cnt) >= 30) return jsonResponse({ error: "Too many votes, slow down" }, 429, origin, allowedOrigin);
      await env.DB.prepare(
        `INSERT INTO votes (slug, rating, voter_hash, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(slug, voter_hash) DO UPDATE SET rating = excluded.rating, created_at = excluded.created_at`
      ).bind(slug, rating, voterHash, Date.now()).run();
      const stats = await env.DB.prepare(`SELECT ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count FROM votes WHERE slug = ?`).bind(slug).first();
      const extra = setCookie ? { "Set-Cookie": setCookie } : {};
      return jsonResponse({ slug, rating, avg: stats ? Number(stats.avg) : rating, count: stats ? Number(stats.count) : 1 }, 200, origin, allowedOrigin, extra);
    }

    return jsonResponse({ error: "Not found" }, 404, origin, allowedOrigin);
  }
};
