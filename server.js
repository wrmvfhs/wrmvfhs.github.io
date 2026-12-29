import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const SITE_DIR = path.join(__dirname, "_site");

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "24kb" }));

// Handle malformed JSON bodies cleanly
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    return res.status(400).json({ error: "Invalid JSON" });
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).json({ error: "Submission is too large" });
  }
  return next(err);
});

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
  cookieHeader.split(";").forEach((part) => {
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
  const isHttps = req.secure || forwardedProto === "https";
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

function requireAdmin(req, res, next) {
  if (!isAdminAuthenticated(req)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return next();
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Ratings endpoints
app.get("/api/ratings", (_req, res) => {
  const ratings = {};
  for (const slug of votesBySlug.keys()) {
    const stats = getSlugStats(slug);
    if (stats.count > 0) ratings[slug] = stats;
  }
  return res.json({ ratings });
});

app.get("/api/ratings/:slug", (req, res) => {
  const slug = req.params.slug;
  const stats = getSlugStats(slug);
  return res.json({ slug, avg: stats.avg, count: stats.count });
});

app.post("/api/vote", (req, res) => {
  const slug = String(req.body?.slug || "").trim();
  const rating = Number(req.body?.rating);
  if (!slug || slug.length > 120) {
    return res.status(400).json({ error: "Invalid slug" });
  }
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    return res.status(400).json({ error: "Rating must be 1 to 5" });
  }

  const cookies = parseCookies(req.headers.cookie);
  let voterToken = cookies.wr_vid;
  if (!voterToken) {
    voterToken = crypto.randomUUID();
    res.setHeader("Set-Cookie", `wr_vid=${encodeURIComponent(voterToken)}; ${getCookieOptions(req, 31536000)}`);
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
  return res.json({ slug, rating, avg: stats.avg ?? rating, count: stats.count || 1 });
});

// Contact form endpoint
app.post("/api/contact", async (req, res) => {
  if (String(req.body?.website || "").trim()) {
    return res.status(202).json({ ok: true });
  }
  const email = String(req.body?.email || "").trim();
  const message = String(req.body?.message || "").trim();
  if (!message || message.length > 5000) {
    return res.status(400).json({ error: "Please enter a message." });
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
        return res.status(502).json({ error: "Could not send your message." });
      }
      return res.json({ ok: true });
    } catch {
      return res.status(502).json({ error: "Could not send your message." });
    }
  }

  contactMessages.push({ email, message, created_at: Date.now() });
  return res.json({ ok: true });
});

// Duplicate report endpoint
app.post("/api/duplicates", (req, res) => {
  if (String(req.body?.website || "").trim()) {
    return res.status(202).json({ ok: true });
  }
  const slug = String(req.body?.slug || "").trim();
  const title = String(req.body?.title || "").trim();
  const originalUrl = String(req.body?.originalUrl || "").trim();
  const duplicateTitle = String(req.body?.duplicateTitle || req.body?.duplicateUrl || "").trim();
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(slug) || !duplicateTitle || duplicateTitle.length > 1500) {
    return res.status(400).json({ error: "Invalid duplicate report" });
  }

  adminSubmissions.push({
    id: crypto.randomUUID(),
    kind: "duplicate",
    slug,
    payload: { originalUrl, duplicateTitle, title },
    status: "pending",
    created_at: Date.now()
  });
  return res.json({ ok: true });
});

// Suggestions and new video submissions
function handleSubmission(req, res, isVideoSubmission) {
  if (String(req.body?.website || "").trim()) {
    return res.status(202).json({ ok: true });
  }
  const fields = req.body?.fields;
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
    return res.status(400).json({ error: "Invalid submission fields" });
  }
  if ("Year" in fields && !isValidYearValue(fields.Year)) {
    return res.status(400).json({ error: "Year must be ?, blank, or a 4-digit number." });
  }
  if ("Weight" in fields && !isValidWeightValue(fields.Weight)) {
    return res.status(400).json({ error: "Weight must be ?, blank, or a number from 0 to 999." });
  }

  const slug = isVideoSubmission ? null : String(req.body?.slug || "").trim();
  adminSubmissions.push({
    id: crypto.randomUUID(),
    kind: isVideoSubmission ? "new" : "edit",
    slug,
    payload: { fields, title: String(req.body?.title || "") },
    status: "pending",
    created_at: Date.now()
  });
  return res.json({ ok: true });
}

app.post("/api/suggestions", (req, res) => handleSubmission(req, res, false));
app.post("/api/video-submissions", (req, res) => handleSubmission(req, res, true));

// Admin authentication endpoints
app.post("/api/admin/login", (req, res) => {
  const username = String(req.body?.username || "");
  const password = String(req.body?.password || "");
  const admins = getConfiguredAdmins();
  if (admins.size === 0) {
    return res.status(503).json({ error: "Admin credentials are not configured." });
  }
  const expectedPassword = admins.get(username);
  if (!expectedPassword || !safeEqual(password, expectedPassword)) {
    return res.status(401).json({ error: "Invalid credentials" });
  }

  const token = crypto.randomUUID();
  const tokenHash = sha256Hex(`${process.env.ADMIN_SESSION_SECRET || ""}:${token}`);
  adminSessions.set(tokenHash, Date.now() + 86_400_000 * 7);
  res.setHeader("Set-Cookie", `wr_admin=${encodeURIComponent(token)}; ${getCookieOptions(req, 604800)}`);
  return res.json({ ok: true });
});

app.post("/api/admin/logout", (req, res) => {
  const cookies = parseCookies(req.headers.cookie);
  if (cookies.wr_admin) {
    const tokenHash = sha256Hex(`${process.env.ADMIN_SESSION_SECRET || ""}:${cookies.wr_admin}`);
    adminSessions.delete(tokenHash);
  }
  res.setHeader("Set-Cookie", `wr_admin=; ${getCookieOptions(req, 0)}`);
  return res.json({ ok: true });
});

app.get("/api/admin/session", requireAdmin, (_req, res) => {
  return res.json({ authenticated: true });
});

app.get("/api/admin/queue", requireAdmin, (_req, res) => {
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
  return res.json({ submissions, duplicates });
});

app.post("/api/admin/submissions/:id/accept", requireAdmin, (req, res) => {
  const row = adminSubmissions.find((item) => item.id === req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  const edited = req.body?.fields || {};
  if ("Year" in edited && !isValidYearValue(edited.Year)) {
    return res.status(400).json({ error: "Year must be ?, blank, or a 4-digit number." });
  }
  if ("Weight" in edited && !isValidWeightValue(edited.Weight)) {
    return res.status(400).json({ error: "Weight must be ?, blank, or a number from 0 to 999." });
  }
  row.status = "accepted";
  return res.json({ ok: true });
});

app.post("/api/admin/submissions/:id/reject", requireAdmin, (req, res) => {
  const row = adminSubmissions.find((item) => item.id === req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  row.status = "rejected";
  return res.json({ ok: true });
});

app.post("/api/admin/duplicates/:id/dismiss", requireAdmin, (req, res) => {
  const row = adminSubmissions.find((item) => item.id === req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  row.status = "resolved";
  return res.json({ ok: true });
});

app.post("/api/admin/videos/remove", requireAdmin, (req, res) => {
  const slug = String(req.body?.slug || "").trim();
  if (slug) removedSlugs.add(slug);
  return res.json({ ok: true });
});

// Unknown API route fallback
app.use("/api", (_req, res) => {
  return res.status(404).json({ error: "Not found" });
});

// Serve Eleventy static output
if (!fs.existsSync(SITE_DIR)) {
  console.warn("[server] _site directory not found; run 'npm run build' to generate static pages.");
}
app.use(express.static(SITE_DIR));

app.use((_req, res) => {
  res.status(404).send("Not found");
});

app.listen(PORT, HOST, () => {
  console.log(`Server listening on http://${HOST}:${PORT}`);
});
