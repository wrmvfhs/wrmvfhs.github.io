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

function jsonResponse(data, status, origin, allowedOrigin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...corsHeaders(origin, allowedOrigin)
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

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  cookieHeader.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  });
  return out;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowedOrigin = env.ALLOWED_ORIGIN || "https://wrmvfhs.github.io";

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders(origin, allowedOrigin)
      });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // GET /ratings -> { ratings: { [slug]: { avg, count } } }
    if (request.method === "GET" && path === "/ratings") {
      const { results } = await env.DB.prepare(
        `SELECT slug, ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count
         FROM votes
         GROUP BY slug`
      ).all();

      const ratings = {};
      for (const row of results || []) {
        ratings[row.slug] = {
          avg: Number(row.avg),
          count: Number(row.count)
        };
      }
      return jsonResponse({ ratings }, 200, origin, allowedOrigin);
    }

    // GET /ratings/:slug
    if (request.method === "GET" && path.startsWith("/ratings/")) {
      const slug = decodeURIComponent(path.slice("/ratings/".length));
      const row = await env.DB.prepare(
        `SELECT ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count
         FROM votes
         WHERE slug = ?`
      )
        .bind(slug)
        .first();

      return jsonResponse(
        {
          slug,
          avg: row && row.count ? Number(row.avg) : null,
          count: row ? Number(row.count) : 0
        },
        200,
        origin,
        allowedOrigin
      );
    }

    // POST /suggestions -> email suggested item-page edits for review
    if (request.method === "POST" && (path === "/suggestions" || path === "/video-submissions")) {
      const isVideoSubmission = path === "/video-submissions";
      if (origin !== allowedOrigin) {
        return jsonResponse({ error: "Request origin is not allowed" }, 403, origin, allowedOrigin);
      }
      if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json")) {
        return jsonResponse({ error: "Content-Type must be application/json" }, 415, origin, allowedOrigin);
      }
      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 12_000) {
        return jsonResponse({ error: "Suggestion is too large" }, 413, origin, allowedOrigin);
      }

      let body;
      try {
        const reader = request.body?.getReader();
        if (!reader) {
          return jsonResponse({ error: "Invalid JSON" }, 400, origin, allowedOrigin);
        }
        const chunks = [];
        let totalBytes = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          totalBytes += value.byteLength;
          if (totalBytes > 12_000) {
            await reader.cancel();
            return jsonResponse({ error: "Suggestion is too large" }, 413, origin, allowedOrigin);
          }
          chunks.push(value);
        }
        const bytes = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        body = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400, origin, allowedOrigin);
      }

      if (String(body?.website || "").trim()) {
        return jsonResponse({ ok: true }, 202, origin, allowedOrigin);
      }

      if (isVideoSubmission) {
        const fields = body?.fields;
        const allowedFields = new Set([
          "School/Team",
          "State",
          "Video",
          "Win / Loss",
          "Pin?",
          "Last Period",
          "Year"
        ]);
        if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
          return jsonResponse({ error: "Invalid video submission" }, 400, origin, allowedOrigin);
        }

        const entries = Object.entries(fields);
        if (entries.length === 0 || entries.length > allowedFields.size) {
          return jsonResponse({ error: "Invalid video submission fields" }, 400, origin, allowedOrigin);
        }
        for (const [key, value] of entries) {
          if (!allowedFields.has(key) || typeof value !== "string" || value.length > 1500) {
            return jsonResponse({ error: "Invalid video submission field" }, 400, origin, allowedOrigin);
          }
        }

        const videoUrl = String(fields.Video || "").trim();
        let parsedVideoUrl;
        try {
          parsedVideoUrl = new URL(videoUrl);
        } catch {
          return jsonResponse({ error: "Invalid YouTube link" }, 400, origin, allowedOrigin);
        }
        const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtu.be"]);
        if (!["http:", "https:"].includes(parsedVideoUrl.protocol) || !youtubeHosts.has(parsedVideoUrl.hostname.toLowerCase())) {
          return jsonResponse({ error: "Invalid YouTube link" }, 400, origin, allowedOrigin);
        }

        if (!env.RESEND_API_KEY || !env.SUGGESTION_TO || !env.SUGGESTION_FROM) {
          return jsonResponse({ error: "Video submissions are not configured yet" }, 503, origin, allowedOrigin);
        }

        const ip = request.headers.get("CF-Connecting-IP") || "unknown";
        const salt = env.VOTE_SALT || "wr-default-salt";
        const ipHash = await sha256Hex(`${salt}:suggestions:${ip}`);
        const now = Date.now();
        await env.DB.prepare(
          `DELETE FROM suggestion_submissions WHERE created_at < ?`
        )
          .bind(now - 86_400_000)
          .run();

        const recent = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM suggestion_submissions
           WHERE ip_hash = ? AND created_at > ?`
        )
          .bind(ipHash, now - 600_000)
          .first();
        if (recent && Number(recent.cnt) >= 3) {
          return jsonResponse({ error: "Too many submissions. Please try again later." }, 429, origin, allowedOrigin);
        }

        await env.DB.prepare(
          `INSERT INTO suggestion_submissions (ip_hash, created_at) VALUES (?, ?)`
        )
          .bind(ipHash, now)
          .run();

        const emailText = [
          "New video submission",
          `Submitted from: ${allowedOrigin}/wr/submit/`,
          "",
          ...entries.flatMap(([key, value]) => [`${key}:`, value.trim().replace(/[\r\n]+/g, " ") || "(blank)", ""])
        ].join("\n");
        const emailResponse = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            "Authorization": `Bearer ${env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: env.SUGGESTION_FROM,
            to: [env.SUGGESTION_TO],
            subject: "New video submission",
            text: emailText
          })
        });

        if (!emailResponse.ok) {
          const detail = await emailResponse.text();
          console.error("Resend rejected a video submission email", emailResponse.status, detail);
          return jsonResponse({ error: "Could not submit the video. Please try again later." }, 502, origin, allowedOrigin);
        }

        return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
      }

      const slug = String(body?.slug || "").trim();
      const title = String(body?.title || "").trim();
      const fields = body?.fields;
      const allowedFields = new Set([
        "School/Team",
        "State",
        "Video",
        "Win / Loss",
        "Pin?",
        "Last Period",
        "Year",
        "Date Added",
        "Quality"
      ]);

      if (!/^[A-Za-z0-9_-]{1,120}$/.test(slug)) {
        return jsonResponse({ error: "Invalid item" }, 400, origin, allowedOrigin);
      }
      if (!title || title.length > 250 || /[\u0000-\u001f\u007f]/.test(title)) {
        return jsonResponse({ error: "Invalid item title" }, 400, origin, allowedOrigin);
      }
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) {
        return jsonResponse({ error: "Invalid suggested fields" }, 400, origin, allowedOrigin);
      }

      const entries = Object.entries(fields);
      if (entries.length === 0 || entries.length > allowedFields.size) {
        return jsonResponse({ error: "Invalid number of suggested fields" }, 400, origin, allowedOrigin);
      }
      for (const [key, value] of entries) {
        if (!allowedFields.has(key) || typeof value !== "string" || value.length > 1500) {
          return jsonResponse({ error: "Invalid suggested field value" }, 400, origin, allowedOrigin);
        }
      }

      if (!env.RESEND_API_KEY || !env.SUGGESTION_TO || !env.SUGGESTION_FROM) {
        return jsonResponse({ error: "Suggestion email is not configured yet" }, 503, origin, allowedOrigin);
      }

      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      const salt = env.VOTE_SALT || "wr-default-salt";
      const ipHash = await sha256Hex(`${salt}:suggestions:${ip}`);
      const now = Date.now();
      await env.DB.prepare(
        `DELETE FROM suggestion_submissions WHERE created_at < ?`
      )
        .bind(now - 86_400_000)
        .run();

      const recent = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM suggestion_submissions
         WHERE ip_hash = ? AND created_at > ?`
      )
        .bind(ipHash, now - 600_000)
        .first();
      if (recent && Number(recent.cnt) >= 3) {
        return jsonResponse({ error: "Too many suggestions. Please try again later." }, 429, origin, allowedOrigin);
      }

      await env.DB.prepare(
        `INSERT INTO suggestion_submissions (ip_hash, created_at) VALUES (?, ?)`
      )
        .bind(ipHash, now)
        .run();

      const emailText = [
        `Suggested changes for ${title}`,
        `Item: ${allowedOrigin}/wr/${encodeURIComponent(slug)}/`,
        `Slug: ${slug}`,
        "",
        ...entries.flatMap(([key, value]) => [`${key}:`, value || "(blank)", ""])
      ].join("\n");
      const emailResponse = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: env.SUGGESTION_FROM,
          to: [env.SUGGESTION_TO],
          subject: `Suggested changes: ${title}`,
          text: emailText
        })
      });

      if (!emailResponse.ok) {
        const detail = await emailResponse.text();
        console.error("Resend rejected a suggestion email", emailResponse.status, detail);
        return jsonResponse({ error: "Could not send your suggestion. Please try again later." }, 502, origin, allowedOrigin);
      }

      return jsonResponse({ ok: true }, 200, origin, allowedOrigin);
    }

    // POST /vote -> { slug, rating }
    if (request.method === "POST" && path === "/vote") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON" }, 400, origin, allowedOrigin);
      }

      const slug = String(body?.slug || "").trim();
      const rating = Number(body?.rating);

      if (!slug || slug.length > 120) {
        return jsonResponse({ error: "Invalid slug" }, 400, origin, allowedOrigin);
      }
      if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
        return jsonResponse({ error: "Rating must be 1 to 5" }, 400, origin, allowedOrigin);
      }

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
      // Combine cookie token with a daily-rotated IP+UA bucket for light deterrence
      const dayBucket = Math.floor(Date.now() / 86400000);
      const voterHash = await sha256Hex(`${salt}:${voterToken}:${ip}:${ua}:${dayBucket}`);

      // Basic per-voter burst guard (max 30 votes per rolling 10 min)
      const recent = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM votes WHERE voter_hash = ? AND created_at > ?`
      )
        .bind(voterHash, Date.now() - 600_000)
        .first();

      if (recent && Number(recent.cnt) >= 30) {
        return jsonResponse({ error: "Too many votes, slow down" }, 429, origin, allowedOrigin);
      }

      await env.DB.prepare(
        `INSERT INTO votes (slug, rating, voter_hash, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(slug, voter_hash) DO UPDATE SET
           rating = excluded.rating,
           created_at = excluded.created_at`
      )
        .bind(slug, rating, voterHash, Date.now())
        .run();

      const stats = await env.DB.prepare(
        `SELECT ROUND(AVG(rating), 1) AS avg, COUNT(*) AS count
         FROM votes
         WHERE slug = ?`
      )
        .bind(slug)
        .first();

      const headers = {
        "Content-Type": "application/json",
        ...corsHeaders(origin, allowedOrigin)
      };
      if (setCookie) {
        headers["Set-Cookie"] = setCookie;
      }

      return new Response(
        JSON.stringify({
          slug,
          rating,
          avg: stats ? Number(stats.avg) : rating,
          count: stats ? Number(stats.count) : 1
        }),
        { status: 200, headers }
      );
    }

    return jsonResponse({ error: "Not found" }, 404, origin, allowedOrigin);
  }
};
