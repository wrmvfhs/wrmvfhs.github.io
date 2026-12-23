import csv
import html
import json
import os
import random
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request

RAW_CSV_PATH = "_data/raw_wr.csv"
CACHE_CSV_PATH = "_data/wr_cache.csv"
OUT_CSV_PATH = "_data/wr.csv"

BAD_TITLES = {"", "-", "- youtube", "youtube", "before you continue to youtube"}


def clean_title(raw: str | None) -> str:
    if not raw:
        return ""
    text = html.unescape(str(raw)).strip()
    if text.endswith(" - YouTube"):
        text = text[: -len(" - YouTube")].strip()
    if text.lower() in BAD_TITLES:
        return ""
    return text


def clean_year(raw: str | None) -> str:
    if not raw:
        return ""
    text = str(raw).strip()
    m = re.search(r"\b(19\d{2}|20\d{2})\b", text)
    return m.group(1) if m else ""


def extract_yt_id(url: str) -> str | None:
    if not url:
        return None
    m = re.search(r"(?:v=|youtu\.be/|/embed/|/shorts/)([A-Za-z0-9_-]{11})", url)
    return m.group(1) if m else None


def parse_timestamp_seconds(raw_ts: str | None) -> int | None:
    if not raw_ts:
        return None
    s = raw_ts.strip().lower()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    m = re.fullmatch(r"(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?", s)
    if m and any(m.groups()):
        hours = int(m.group(1) or 0)
        minutes = int(m.group(2) or 0)
        seconds = int(m.group(3) or 0)
        return hours * 3600 + minutes * 60 + seconds
    return None


def extract_timestamp_seconds_from_url(url: str) -> int | None:
    if not url:
        return None
    parsed = urllib.parse.urlparse(url.strip())
    query_params = urllib.parse.parse_qs(parsed.query)

    ts_raw = None
    for key in ("t", "start"):
        if key in query_params and query_params[key]:
            ts_raw = query_params[key][0]
            break

    if not ts_raw and parsed.fragment:
        frag_params = urllib.parse.parse_qs(parsed.fragment)
        if "t" in frag_params and frag_params["t"]:
            ts_raw = frag_params["t"][0]

    if not ts_raw:
        m = re.search(r"[?&#](?:t|start)=([0-9hms]+)", url, re.IGNORECASE)
        if m:
            ts_raw = m.group(1)

    return parse_timestamp_seconds(ts_raw)


def video_signature(url: str) -> str:
    clean_url = (url or "").strip()
    yt_id = extract_yt_id(clean_url)
    if yt_id:
        secs = extract_timestamp_seconds_from_url(clean_url)
        return f"{yt_id}:{secs}" if secs is not None else yt_id
    return clean_url


def build_base_slug(url: str, fallback_index: int) -> str:
    yt_id = extract_yt_id(url)
    if yt_id:
        secs = extract_timestamp_seconds_from_url(url)
        return f"{yt_id}-{secs}" if secs is not None and secs >= 0 else yt_id
    return f"item-{fallback_index}"


def fetch_title_oembed(yt_id: str) -> str:
    watch_url = f"https://www.youtube.com/watch?v={yt_id}"
    oembed_url = (
        "https://www.youtube.com/oembed?url="
        + urllib.parse.quote(watch_url, safe="")
        + "&format=json"
    )
    try:
        req = urllib.request.Request(oembed_url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            return clean_title(data.get("title"))
    except Exception:
        return ""


def fetch_title_innertube(yt_id: str) -> str:
    endpoint = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"
    clients = [
        (
            {
                "clientName": "ANDROID",
                "clientVersion": "19.09.37",
                "androidSdkVersion": 34,
                "hl": "en",
                "gl": "US",
            },
            "com.google.android.youtube/19.09.37 (Linux; U; Android 14) gzip",
        ),
        (
            {
                "clientName": "WEB",
                "clientVersion": "2.20260101.00.00",
                "hl": "en",
                "gl": "US",
            },
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        ),
    ]

    for context_client, ua in clients:
        payload = json.dumps(
            {
                "videoId": yt_id,
                "context": {"client": context_client},
            }
        ).encode("utf-8")
        try:
            req = urllib.request.Request(
                endpoint,
                data=payload,
                headers={
                    "Content-Type": "application/json",
                    "User-Agent": ua,
                    "X-Goog-Api-Format-Version": "2",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            title = clean_title((data.get("videoDetails") or {}).get("title"))
            if title:
                return title
        except Exception:
            continue
    return ""


def fetch_title_watch_page(yt_id: str) -> str:
    watch_url = f"https://www.youtube.com/watch?v={yt_id}"
    try:
        req = urllib.request.Request(
            watch_url,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                "Accept-Language": "en-US,en;q=0.9",
            },
        )
        with urllib.request.urlopen(req, timeout=12) as resp:
            page_html = resp.read().decode("utf-8", errors="ignore")

        m_player = re.search(
            r"ytInitialPlayerResponse\s*=\s*(\{.+?\})\s*;\s*(?:var|const|let|<\/script>)",
            page_html,
            re.DOTALL,
        )
        if m_player:
            try:
                player_json = json.loads(m_player.group(1))
                title = clean_title(
                    (player_json.get("videoDetails") or {}).get("title")
                )
                if title:
                    return title
            except Exception:
                pass

        for pattern in [
            r'<meta[^>]+property=["\']og:title["\'][^>]+content=["\'](.*?)["\']',
            r'<meta[^>]+name=["\']title["\'][^>]+content=["\'](.*?)["\']',
        ]:
            m_meta = re.search(pattern, page_html, re.IGNORECASE | re.DOTALL)
            if m_meta:
                title = clean_title(m_meta.group(1))
                if title:
                    return title

        m_title = re.search(
            r"<title[^>]*>(.*?)</title>", page_html, re.IGNORECASE | re.DOTALL
        )
        if m_title:
            return clean_title(m_title.group(1))
    except Exception:
        pass
    return ""


def fetch_title(yt_id: str) -> str:
    for fn in (fetch_title_oembed, fetch_title_innertube, fetch_title_watch_page):
        title = fn(yt_id)
        if title:
            return title
    return ""


def format_quality_label(height: int | None) -> str:
    if not height or height <= 0:
        return ""
    if height >= 2160:
        return f"4K ({height}p)"
    return f"{height}p"


def fetch_ytdlp_info(yt_id: str) -> dict:
    url = f"https://www.youtube.com/watch?v={yt_id}"
    try:
        proc = subprocess.run(
            [sys.executable, "-m", "yt_dlp", "--dump-single-json", "--no-warnings", url],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode != 0 or not proc.stdout:
            return {}
        return json.loads(proc.stdout)
    except Exception:
        return {}


def extract_quality_from_info(info: dict) -> str:
    heights = []
    for fmt in info.get("formats") or []:
        vcodec = fmt.get("vcodec")
        h = fmt.get("height")
        if vcodec and vcodec != "none" and isinstance(h, (int, float)) and h > 0:
            heights.append(int(h))
    if heights:
        return format_quality_label(max(heights))
    h_top = info.get("height")
    if isinstance(h_top, (int, float)) and h_top > 0:
        return format_quality_label(int(h_top))
    return ""


def extract_year_from_info(info: dict) -> str:
    for key in ("upload_date", "release_date"):
        val = info.get(key)
        if isinstance(val, str) and len(val) >= 4:
            year = clean_year(val[:4])
            if year:
                return year
    release_year = info.get("release_year")
    if isinstance(release_year, int):
        return clean_year(str(release_year))
    return ""


def fetch_quality_ytdlp(yt_id: str) -> str:
    info = fetch_ytdlp_info(yt_id)
    return extract_quality_from_info(info) if info else ""


def fetch_year_ytdlp(yt_id: str) -> str:
    info = fetch_ytdlp_info(yt_id)
    return extract_year_from_info(info) if info else ""


def load_cache_rows(path: str) -> list[dict[str, str]]:
    if not os.path.exists(path):
        return []
    with open(path, "r", encoding="utf-8-sig", newline="") as f:
        return [dict(r) for r in csv.DictReader(f)]


def run_git(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", *args],
        capture_output=True,
        text=True,
    )


def push_outputs_to_github(paths: list[str], commit_message: str) -> None:
    inside = run_git(["rev-parse", "--is-inside-work-tree"])
    if inside.returncode != 0 or inside.stdout.strip() != "true":
        raise RuntimeError(
            "Cannot push CSV outputs because this folder is not a Git repository. "
            "Clone the repository and run the script from that clone."
        )

    existing_paths = [p for p in paths if os.path.exists(p)]
    if not existing_paths:
        raise RuntimeError("Cannot push CSV outputs: no output files were found.")

    add_proc = run_git(["add", "--", *existing_paths])
    if add_proc.returncode != 0:
        raise RuntimeError(f"git add failed: {add_proc.stderr.strip()}")

    diff_proc = run_git(["diff", "--cached", "--quiet", "--", *existing_paths])
    if diff_proc.returncode == 0:
        print("No CSV changes to commit; skipping git push.")
        return
    if diff_proc.returncode != 1:
        raise RuntimeError(f"git diff failed: {diff_proc.stderr.strip()}")

    commit_proc = run_git(["commit", "-m", commit_message, "--", *existing_paths])
    if commit_proc.returncode != 0:
        raise RuntimeError(f"git commit failed: {commit_proc.stderr.strip()}")

    push_proc = run_git(["push"])
    if push_proc.returncode != 0:
        raise RuntimeError(
            "git push failed. Check that your local clone uses SSH keys or a "
            f"configured credential helper.\n{push_proc.stderr.strip()}"
        )

    print(f"Pushed {', '.join(existing_paths)} to GitHub.")


def main():
    if not os.path.exists(RAW_CSV_PATH):
        raise FileNotFoundError(
            f"Missing {RAW_CSV_PATH}. Export your CryptPad CSV to {RAW_CSV_PATH} first."
        )

    # Load existing cache CSV, or seed from existing _data/wr.csv on first run
    seed_rows = load_cache_rows(CACHE_CSV_PATH)
    if not seed_rows and os.path.exists(OUT_CSV_PATH):
        seed_rows = load_cache_rows(OUT_CSV_PATH)

    by_sig: dict[str, dict[str, str]] = {}
    by_yt_id: dict[str, dict[str, str]] = {}
    for r in seed_rows:
        url = (r.get("Video") or "").strip()
        sig = (r.get("signature") or "").strip() or video_signature(url)
        yt_id = extract_yt_id(url)
        entry = {
            "signature": sig,
            "Video": url,
            "slug": (r.get("slug") or "").strip(),
            "Video Title": clean_title(r.get("Video Title")),
            "Quality": (r.get("Quality") or "").strip(),
            "Year": clean_year(r.get("Year")),
        }
        if sig and sig not in by_sig:
            by_sig[sig] = entry
        if yt_id and yt_id not in by_yt_id:
            by_yt_id[yt_id] = entry

    with open(RAW_CSV_PATH, "r", encoding="utf-8-sig", newline="") as f:
        reader = csv.DictReader(f)
        raw_fieldnames = list(reader.fieldnames or [])
        raw_rows = [dict(r) for r in reader]

    # Collect unique video IDs that still lack a title, quality, or year
    title_by_id: dict[str, str] = {}
    quality_by_id: dict[str, str] = {}
    year_by_id: dict[str, str] = {}
    for entry in list(by_yt_id.values()) + list(by_sig.values()):
        yt_id = extract_yt_id(entry.get("Video", ""))
        if not yt_id:
            continue
        if entry.get("Video Title") and yt_id not in title_by_id:
            title_by_id[yt_id] = entry["Video Title"]
        if entry.get("Quality") and yt_id not in quality_by_id:
            quality_by_id[yt_id] = entry["Quality"]
        if entry.get("Year") and yt_id not in year_by_id:
            year_by_id[yt_id] = entry["Year"]

    unique_ids: list[str] = []
    seen_ids: set[str] = set()
    for row in raw_rows:
        yt_id = extract_yt_id(row.get("Video", ""))
        if yt_id and yt_id not in seen_ids:
            seen_ids.add(yt_id)
            unique_ids.append(yt_id)

    missing_titles = [yt_id for yt_id in unique_ids if not title_by_id.get(yt_id)]
    missing_qualities = [yt_id for yt_id in unique_ids if not quality_by_id.get(yt_id)]
    missing_years = [yt_id for yt_id in unique_ids if not year_by_id.get(yt_id)]
    print(
        f"Raw rows: {len(raw_rows)} | Unique videos: {len(unique_ids)} | "
        f"New titles to fetch: {len(missing_titles)} | "
        f"New qualities to fetch: {len(missing_qualities)} | "
        f"New years to fetch: {len(missing_years)}"
    )

    for idx, yt_id in enumerate(missing_titles, 1):
        t = fetch_title(yt_id)
        if t:
            title_by_id[yt_id] = t
        print(f"[Title {idx}/{len(missing_titles)}] {yt_id} -> {t or 'unavailable'}")
        if idx < len(missing_titles):
            time.sleep(random.uniform(0.3, 0.7))

    ytdlp_needed = list(dict.fromkeys(missing_qualities + missing_years))
    for idx, yt_id in enumerate(ytdlp_needed, 1):
        info = fetch_ytdlp_info(yt_id)
        if yt_id in missing_qualities:
            q = extract_quality_from_info(info) if info else ""
            if q:
                quality_by_id[yt_id] = q
            print(f"[Quality] {yt_id} -> {q or 'unavailable'}")
        if yt_id in missing_years:
            y = extract_year_from_info(info) if info else ""
            if y:
                year_by_id[yt_id] = y
            print(f"[Year] {yt_id} -> {y or 'unavailable'}")
        if idx < len(ytdlp_needed):
            time.sleep(random.uniform(0.3, 0.7))

    out_fieldnames = list(raw_fieldnames)
    for col in ("slug", "Video Title", "Quality", "Year"):
        if col not in out_fieldnames:
            out_fieldnames.append(col)

    seen_slugs: set[str] = set()
    enriched_rows: list[dict[str, str]] = []
    cache_records: list[dict[str, str]] = []
    seen_cache_sigs: set[str] = set()

    for idx, row in enumerate(raw_rows, 1):
        url = (row.get("Video") or "").strip()
        sig = video_signature(url)
        yt_id = extract_yt_id(url)
        cached = by_sig.get(sig) or (by_yt_id.get(yt_id) if yt_id else None) or {}

        preferred_slug = (cached.get("slug") or row.get("slug") or "").strip()
        base = preferred_slug or build_base_slug(url, idx)
        candidate = base
        counter = 2
        while candidate in seen_slugs:
            candidate = f"{base}-{counter}"
            counter += 1
        slug = candidate
        seen_slugs.add(slug)

        title = (
            clean_title(row.get("Video Title"))
            or (title_by_id.get(yt_id) if yt_id else "")
            or cached.get("Video Title")
            or ""
        )
        quality = (
            (row.get("Quality") or "").strip()
            or (quality_by_id.get(yt_id) if yt_id else "")
            or cached.get("Quality")
            or ""
        )
        year = (
            clean_year(row.get("Year"))
            or (year_by_id.get(yt_id) if yt_id else "")
            or cached.get("Year")
            or ""
        )

        merged = dict(row)
        merged["slug"] = slug
        merged["Video Title"] = title
        merged["Quality"] = quality
        merged["Year"] = year
        enriched_rows.append(merged)

        if sig and sig not in seen_cache_sigs:
            seen_cache_sigs.add(sig)
            cache_records.append(
                {
                    "signature": sig,
                    "Video": url,
                    "slug": slug,
                    "Video Title": title,
                    "Quality": quality,
                    "Year": year,
                }
            )

    with open(CACHE_CSV_PATH, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(
            f, fieldnames=["signature", "Video", "slug", "Video Title", "Quality", "Year"]
        )
        writer.writeheader()
        writer.writerows(cache_records)

    with open(OUT_CSV_PATH, "w", encoding="utf-8", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=out_fieldnames)
        writer.writeheader()
        writer.writerows(enriched_rows)

    print(
        f"Wrote {len(cache_records)} cached entries to {CACHE_CSV_PATH} "
        f"and {len(enriched_rows)} rows to {OUT_CSV_PATH}."
    )

    push_outputs_to_github(
        [RAW_CSV_PATH, OUT_CSV_PATH, CACHE_CSV_PATH],
        "Update enriched wr.csv",
    )


if __name__ == "__main__":
    main()
