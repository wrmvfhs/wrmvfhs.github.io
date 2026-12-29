import crypto from "crypto";
import fs from "fs";
import http from "http";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const SITE_DIR = path.resolve(__dirname, "_site");
const MAX_BODY_BYTES = 24 * 1024;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2"
};

// In-memory state replacing Cloudflare D1 / GitHub Worker writes
const votesBySlug = new Map(); // slug -> Map<voterHash, rating>
const adminSubmissions = []; // { id, kind, slug, payload, status, created_at }
const adminSessions = new Map(); // tokenHash -> expiresAt
const contactMessages = []; // { email, message, created_at }
const removedSlugs = new Set();

function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input)).digest("hex");
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  String(cookieHeader).split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) return;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  });
  return out;
}

function getCookieOptions(req, maxAgeSeconds) {
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const isHttps = Boolean(req.socket?.encrypted) || forwardedProto === "https";
  const attrs = ["Path=/", `Max-Age=${maxAgeSeconds}`, "HttpOnly"];
  if (isHttps) {
    attrs.push("SameSite=None", "Secure");
  } else {
    attrs.push("SameSite=Lax");
  }
  return attrs.join("; ");
}

function getConfiguredAdmins() {
  const admins = new Map();
  if (process.env.ADMIN_USERS_JSON) {
    try {
      const parsed = JSON.parse(process.env.ADMIN_USERS_JSON);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [user, pass] of Object.entries(parsed)) {
          if (typeof user === "string" && typeof pass === "string" && user.length > 0 && pass.length > 0) {
            admins.set(user, pass);
          }
        }
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  if (process.env.ADMIN_USER && process.env.ADMIN_PASSWORD) {
    admins.set(process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);
  }
  return admins;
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

function getSlugStats(slug) {
  const map = votesBySlug.get(slug);
  if (!map || map.size === 0) return { avg: null, count: 0 };
  let sum = 0;
  for (const val of map.values()) sum += val;
  const count = map.size;
  const avg = Math.round((sum / count) * 10) / 10;
  return { avg, count };
}

function isAdminAuthenticated(req) {
  const cookies = parseCookies(req.headers.cookie);
  const token = cookies.wr_admin;
  if (!token) return false;
  const tokenHash = sha256Hex(`${process.env.ADMIN_SESSION_SECRET || ""}:${token}`);
  const expiresAt = adminSessions.get(tokenHash);
  if (!expiresAt || expiresAt <= Date.now()) {
    adminSessions.delete(tokenHash);
    return false;
  }
  return true;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        settled = true;
        reject({ status: 413, error: "Submission is too large" });
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject({ status: 400, error: "Invalid JSON" });
      }
    });

    req.on("error", () => {
      if (settled) return;
      settled = true;
      reject({ status: 400, error: "Invalid request body" });
    });
  });
}

async function handleApi(req, res, pathname) {
  const method = req.method || "GET";

  if (method === "GET" && pathname === "/api/ratings") {
    const ratings = {};
    for (const slug of votesBySlug.keys()) {
      const stats = getSlugStats(slug);
      if (stats.count > 0) ratings[slug] = stats;
    }
    return sendJson(res, 200, { ratings });
  }

  if (method === "GET" && pathname.startsWith("/api/ratings/")) {
    let slug;
    try {
      slug = decodeURIComponent(pathname.slice("/api/ratings/".length));
    } catch {
      return sendJson(res, 400, { error: "Invalid slug" });
    }
    const stats = getSlugStats(slug);
    return sendJson(res, 200, { slug, avg: stats.avg, count: stats.count });
  }

  if (method === "POST" && pathname === "/api/vote") {
    const body = await readJsonBody(req);
    const slug = String(body?.slug || "").trim();
    const rating = Number(body?.rating);
    if (!slug || slug.length > 120) {
      return sendJson(res, 400, { error: "Invalid slug" });
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return sendJson(res, 400, { error: "Rating must be 1 to 5" });
    }

    const cookies = parseCookies(req.headers.cookie);
    let voterToken = cookies.wr_vid;
    const extraHeaders = {};
    if (!voterToken) {
      voterToken = crypto.randomUUID();
      extraHeaders["Set-Cookie"] = `wr_vid=${encodeURIComponent(voterToken)}; ${getCookieOptions(req, 31536000)}`;
    }

    const salt = process.env.VOTE_SALT || "wr-default-salt";
    const voterHash = sha256Hex(`${salt}:${voterToken}`);
    let map = votesBySlug.get(slug);
    if (!map) {
      map = new Map();
      votesBySlug.set(slug, map);
    }
    map.set(voterHash, rating);

    const stats = getSlugStats(slug);
    return sendJson(res, 200, { slug, rating, avg: stats.avg ?? rating, count: stats.count || 1 }, extraHeaders);
  }

  if (method === "POST" && pathname === "/api/contact") {
    const body = await readJsonBody(req);
    if (String(body?.website || "").trim()) {
      return sendJson(res, 202, { ok: true });
    }
    const email = String(body?.email || "").trim();
    const message = String(body?.message || "").trim();
    if (!message || message.length > 5000) {
      return sendJson(res, 400, { error: "Please enter a message." });
    }

    if (process.env.RESEND_API_KEY && process.env.SUGGESTION_TO && process.env.SUGGESTION_FROM) {
      try {
        const emailResponse = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: process.env.SUGGESTION_FROM,
            to: [process.env.SUGGESTION_TO],
            subject: "New contact message",
            text: ["New contact form message", `Reply-to: ${email || "(none)"}`, "", message].join("\n")
          })
        });
        if (!emailResponse.ok) {
          return sendJson(res, 502, { error: "Could not send your message." });
        }
        return sendJson(res, 200, { ok: true });
      } catch {
        return sendJson(res, 502, { error: "Could not send your message." });
      }
    }

    contactMessages.push({ email, message, created_at: Date.now() });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && pathname === "/api/duplicates") {
    const body = await readJsonBody(req);
    if (String(body?.website || "").trim()) {
      return sendJson(res, 202, { ok: true });
    }
    const slug = String(body?.slug || "").trim();
    const title = String(body?.title || "").trim();
    const originalUrl = String(body?.originalUrl || "").trim();
    const duplicateTitle = String(body?.duplicateTitle || body?.duplicateUrl || "").trim();
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(slug) || !duplicateTitle || duplicateTitle.length > 1500) {
      return sendJson(res, 400, { error: "Invalid duplicate report" });
    }

    adminSubmissions.push({
      id: crypto.randomUUID(),
      kind: "duplicate",
      slug,
      payload: { originalUrl, duplicateTitle, title },
      status: "pending",
      created_at: Date.now()
    });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && (pathname === "/api/suggestions" || pathname === "/api/video-submissions")) {
    const isVideoSubmission = pathname === "/api/video-submissions";
    const body = await readJsonBody(req);
    if (String(body?.website || "").trim()) {
      return sendJson(res, 202, { ok: true });
    }
    const fields = body?.fields;
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
      return sendJson(res, 400, { error: "Invalid submission fields" });
    }
    if ("Year" in fields && !isValidYearValue(fields.Year)) {
      return sendJson(res, 400, { error: "Year must be ?, blank, or a 4-digit number." });
    }
    if ("Weight" in fields && !isValidWeightValue(fields.Weight)) {
      return sendJson(res, 400, { error: "Weight must be ?, blank, or a number from 0 to 999." });
    }

    const slug = isVideoSubmission ? null : String(body?.slug || "").trim();
    adminSubmissions.push({
      id: crypto.randomUUID(),
      kind: isVideoSubmission ? "new" : "edit",
      slug,
      payload: { fields, title: String(body?.title || "") },
      status: "pending",
      created_at: Date.now()
    });
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && pathname === "/api/admin/login") {
    const body = await readJsonBody(req);
    const username = String(body?.username || "");
    const password = String(body?.password || "");
    const admins = getConfiguredAdmins();
    if (admins.size === 0) {
      return sendJson(res, 503, { error: "Admin credentials are not configured." });
    }
    const expectedPassword = admins.get(username);
    if (!expectedPassword || !safeEqual(password, expectedPassword)) {
      return sendJson(res, 401, { error: "Invalid credentials" });
    }

    const token = crypto.randomUUID();
    const tokenHash = sha256Hex(`${process.env.ADMIN_SESSION_SECRET || ""}:${token}`);
    adminSessions.set(tokenHash, Date.now() + 86_400_000 * 7);
    return sendJson(
      res,
      200,
      { ok: true },
      { "Set-Cookie": `wr_admin=${encodeURIComponent(token)}; ${getCookieOptions(req, 604800)}` }
    );
  }

  if (method === "POST" && pathname === "/api/admin/logout") {
    const cookies = parseCookies(req.headers.cookie);
    if (cookies.wr_admin) {
      const tokenHash = sha256Hex(`${process.env.ADMIN_SESSION_SECRET || ""}:${cookies.wr_admin}`);
      adminSessions.delete(tokenHash);
    }
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": `wr_admin=; ${getCookieOptions(req, 0)}` });
  }

  if (pathname.startsWith("/api/admin/")) {
    if (!isAdminAuthenticated(req)) {
      return sendJson(res, 401, { error: "Unauthorized" });
    }
  }

  if (method === "GET" && pathname === "/api/admin/session") {
    return sendJson(res, 200, { authenticated: true });
  }

  if (method === "GET" && pathname === "/api/admin/queue") {
    const submissions = [];
    const duplicates = [];
    for (const row of adminSubmissions) {
      if (row.status !== "pending") continue;
      if (row.kind === "duplicate") {
        duplicates.push({
          id: row.id,
          slug: row.slug,
          title: row.payload.title || "",
          duplicateTitle: row.payload.duplicateTitle || row.payload.duplicateUrl || ""
        });
      } else {
        submissions.push({
          id: row.id,
          kind: row.kind,
          slug: row.slug,
          fields: row.payload.fields || {}
        });
      }
    }
    return sendJson(res, 200, { submissions, duplicates });
  }

  const acceptMatch = pathname.match(/^\/api\/admin\/submissions\/([^/]+)\/accept$/);
  if (method === "POST" && acceptMatch) {
    const id = decodeURIComponent(acceptMatch[1]);
    const row = adminSubmissions.find((item) => item.id === id);
    if (!row) return sendJson(res, 404, { error: "Not found" });
    const body = await readJsonBody(req);
    const edited = body?.fields || {};
    if ("Year" in edited && !isValidYearValue(edited.Year)) {
      return sendJson(res, 400, { error: "Year must be ?, blank, or a 4-digit number." });
    }
    if ("Weight" in edited && !isValidWeightValue(edited.Weight)) {
      return sendJson(res, 400, { error: "Weight must be ?, blank, or a number from 0 to 999." });
    }
    row.status = "accepted";
    return sendJson(res, 200, { ok: true });
  }

  const rejectMatch = pathname.match(/^\/api\/admin\/submissions\/([^/]+)\/reject$/);
  if (method === "POST" && rejectMatch) {
    const id = decodeURIComponent(rejectMatch[1]);
    const row = adminSubmissions.find((item) => item.id === id);
    if (!row) return sendJson(res, 404, { error: "Not found" });
    row.status = "rejected";
    return sendJson(res, 200, { ok: true });
  }

  const dismissMatch = pathname.match(/^\/api\/admin\/duplicates\/([^/]+)\/dismiss$/);
  if (method === "POST" && dismissMatch) {
    const id = decodeURIComponent(dismissMatch[1]);
    const row = adminSubmissions.find((item) => item.id === id);
    if (!row) return sendJson(res, 404, { error: "Not found" });
    row.status = "resolved";
    return sendJson(res, 200, { ok: true });
  }

  if (method === "POST" && pathname === "/api/admin/videos/remove") {
    const body = await readJsonBody(req);
    const slug = String(body?.slug || "").trim();
    if (slug) removedSlugs.add(slug);
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: "Not found" });
}

function serveStatic(req, res, pathname, search) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Bad request");
    return;
  }

  const resolved = path.resolve(SITE_DIR, `.${decoded}`);
  if (resolved !== SITE_DIR && !resolved.startsWith(SITE_DIR + path.sep)) {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return;
  }

  fs.stat(resolved, (err, stat) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    if (stat.isDirectory()) {
      if (!pathname.endsWith("/")) {
        res.writeHead(301, { Location: `${pathname}/${search}` });
        res.end();
        return;
      }
      const indexFile = path.join(resolved, "index.html");
      fs.stat(indexFile, (indexErr, indexStat) => {
        if (indexErr || !indexStat.isFile()) {
          res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        sendFile(req, res, indexFile, indexStat.size);
      });
      return;
    }

    if (!stat.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }

    sendFile(req, res, resolved, stat.size);
  });
}

function sendFile(req, res, filePath, size) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": size
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  const pathname = url.pathname;

  if (pathname === "/api" || pathname.startsWith("/api/")) {
    try {
      await handleApi(req, res, pathname);
    } catch (err) {
      const status = err && typeof err.status === "number" ? err.status : 500;
      const error = err && typeof err.error === "string" ? err.error : "Internal server error";
      if (!res.headersSent) {
        sendJson(res, status, { error });
      }
    }
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method not allowed");
    return;
  }

  serveStatic(req, res, pathname, url.search);
});

if (!fs.existsSync(SITE_DIR)) {
  console.warn("[server] _site directory not found; run 'npm run build' to generate static pages.");
}

server.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
