import fs from "node:fs";

const GAMES_CHUNK_SIZE = 25;
const THUMB_CHUNK_SIZE = 50;
const DELAY_MS = 1000; // 1s between requests to stay under rate limits
const THUMB_TTL_MS = 24 * 60 * 60 * 1000; // Refresh thumbnails every 24 hours
const PEAK_CHECK_MS = 23 * 60 * 60 * 1000; // Look up recorded peaks about once a day
const HEADERS = {
  "Accept": "application/json",
  "User-Agent": "MystifinePortfolioBot/1.0",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithRetry(url, retries = 3) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(url, { headers: HEADERS });
    if (res.status === 429 || res.status >= 500) {
      if (attempt === retries) return res;
      const retryAfter = Number(res.headers.get("retry-after"));
      const waitMs = retryAfter > 0 ? retryAfter * 1000 : 5000 * 2 ** attempt;
      console.warn(`Got ${res.status} for ${url}; retrying in ${waitMs}ms...`);
      await sleep(waitMs);
      continue;
    }
    return res;
  }
}

async function fetchGamesChunk(ids) {
  const idsParam = encodeURIComponent(ids.join(","));
  const res = await fetchWithRetry(
    `https://games.roblox.com/v1/games?universeIds=${idsParam}`
  );

  // Roblox's games API sometimes returns 400 when >10 high-digit IDs are batched;
  // automatically split the chunk in half and retry.
  if (res.status === 400 && ids.length > 1) {
    const mid = Math.ceil(ids.length / 2);
    const left = await fetchGamesChunk(ids.slice(0, mid));
    await sleep(DELAY_MS);
    const right = await fetchGamesChunk(ids.slice(mid));
    return [...left, ...right];
  }

  if (!res.ok) {
    console.error(`Games API failed (${res.status}) for chunk of ${ids.length}`);
    return [];
  }

  const json = await res.json();
  return Array.isArray(json.data) ? json.data : [];
}

// 1. Load games.json and previous stats.json (for cached thumbnails & fallback)
const rawList = JSON.parse(fs.readFileSync("games.json", "utf8"));
const universeIds = rawList
  .map((item) => (typeof item === "object" ? item.universeId : item))
  .map((id) => String(id).trim())
  .filter(Boolean);

// A peak recorded elsewhere, from a RoVitals game page: { value, at } or null.
// Roblox's public API only has the current count. RoVitals samples busy games more often
// than this job runs, so it catches spikes we miss. Any failure is skipped: saved peaks stay.
const peakProblems = new Set();
async function fetchRecordedPeak(id, placeId, visits) {
  try {
    const res = await fetch(`https://rovitals.com/game/${placeId}`, {
      headers: { "Accept": "text/html", "User-Agent": "PortfolioStatsBot/1.0" },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      console.warn(`RoVitals: ${res.status} for ${id}; skipped.`);
      peakProblems.add(`HTTP ${res.status}${res.headers.get("cf-mitigated") ? " (bot check)" : ""}`);
      return null;
    }
    const match = (await res.text()).match(/observed peak, [^.]*? is ([\d,]+) on ([A-Z][a-z]+ \d{1,2}, \d{4})/);
    const value = match ? Number(match[1].replace(/,/g, "")) : 0;
    const at = match ? new Date(`${match[2]} 12:00 UTC`) : null;
    // Peaks never go down, so refuse a number that can't be right.
    if (!(value > 0) || value > visits || isNaN(at) || at > Date.now() + PEAK_CHECK_MS) {
      console.warn(`RoVitals: no usable peak for ${id}; skipped.`);
      peakProblems.add("no peak on the page");
      return null;
    }
    console.log(`RoVitals: ${id} peaked at ${value} on ${match[2]}.`);
    return { value, at: at.toISOString() };
  } catch (err) {
    console.warn(`RoVitals: ${err.message} for ${id}; skipped.`);
    peakProblems.add(err.message);
    return null;
  }
}

// Optional manual peak seeds: { "universeId": "...", "peakCcu": 12345, "peakCcuAt": "2026-11-29" } in games.json
// (e.g. the all-time peak from the Creator Dashboard, which the public API doesn't expose).
const manualPeaks = {};
for (const item of rawList) {
  if (item && typeof item === "object" && Number(item.peakCcu) > 0) {
    const at = new Date(`${item.peakCcuAt}T12:00:00Z`);
    manualPeaks[String(item.universeId).trim()] = {
      value: Number(item.peakCcu),
      at: isNaN(at) ? null : at.toISOString(),
    };
  }
}

if (universeIds.length === 0) {
  console.log("No universeIds in games.json; skipping.");
  process.exit(0);
}

const prevMap = {};
let prevPeakTotal = { value: 0, at: null };
let peakCheckedAt = 0;
if (fs.existsSync("stats.json")) {
  try {
    const prevJson = JSON.parse(fs.readFileSync("stats.json", "utf8"));
    for (const item of prevJson.data || []) {
      prevMap[String(item.id)] = item;
    }
    peakCheckedAt = Number(prevJson.peakCheckedAt) || 0;
    if (Number(prevJson.peakTotalPlaying) > 0) {
      prevPeakTotal = { value: Number(prevJson.peakTotalPlaying), at: prevJson.peakTotalPlayingAt || null };
    }
  } catch {
    console.warn("Could not parse existing stats.json; starting fresh.");
  }
}

// 2. Fetch live game stats in chunks
const freshGamesMap = {};
for (let i = 0; i < universeIds.length; i += GAMES_CHUNK_SIZE) {
  const chunk = universeIds.slice(i, i + GAMES_CHUNK_SIZE);
  const games = await fetchGamesChunk(chunk);
  for (const g of games) {
    freshGamesMap[String(g.id)] = g;
  }
  if (i + GAMES_CHUNK_SIZE < universeIds.length) {
    await sleep(DELAY_MS);
  }
}

// 3. Only fetch thumbnails for new games or thumbnails older than 24h
const now = Date.now();
const thumbCache = {};
const idsNeedingThumbs = [];

for (const id of universeIds) {
  const prev = prevMap[id];
  const isFresh =
    prev?.thumbnailUrl &&
    prev?.thumbnailUpdatedAt &&
    now - prev.thumbnailUpdatedAt < THUMB_TTL_MS;

  if (isFresh) {
    thumbCache[id] = {
      url: prev.thumbnailUrl,
      updatedAt: prev.thumbnailUpdatedAt,
    };
  } else {
    idsNeedingThumbs.push(id);
  }
}

for (let i = 0; i < idsNeedingThumbs.length; i += THUMB_CHUNK_SIZE) {
  const chunk = idsNeedingThumbs.slice(i, i + THUMB_CHUNK_SIZE);
  const idsParam = encodeURIComponent(chunk.join(","));
  const res = await fetchWithRetry(
    `https://thumbnails.roblox.com/v1/games/multiget/thumbnails?universeIds=${idsParam}&countPerUniverse=1&defaults=true&size=768x432&format=Png&isCircular=false`
  );

  if (res.ok) {
    const json = await res.json();
    for (const item of json.data || []) {
      const id = String(item.universeId);
      const url = item.thumbnails?.[0]?.imageUrl || null;
      thumbCache[id] = {
        url: url || prevMap[id]?.thumbnailUrl || null,
        updatedAt: url ? now : prevMap[id]?.thumbnailUpdatedAt || 0,
      };
    }
  } else {
    console.error(`Thumbnails API failed (${res.status}); keeping old thumbnails.`);
  }

  if (i + THUMB_CHUNK_SIZE < idsNeedingThumbs.length) {
    await sleep(DELAY_MS);
  }
}

// Look up recorded peaks once a day, and at once after a push (such as a new game in games.json)
const recordedPeaks = {};
if (now - peakCheckedAt >= PEAK_CHECK_MS || process.env.GITHUB_EVENT_NAME === "push") {
  peakCheckedAt = now;
  for (const id of universeIds) {
    const game = freshGamesMap[id] || prevMap[id];
    if (!game?.rootPlaceId) continue;
    recordedPeaks[id] = await fetchRecordedPeak(id, game.rootPlaceId, Number(game.visits) || 0);
    await sleep(DELAY_MS);
  }
  // Shown on the run's page in the Actions tab
  const found = Object.entries(recordedPeaks).filter(([, p]) => p).map(([id, p]) => `${id}: ${p.value}`);
  console.log(`::notice title=RoVitals peaks::${found.length} of ${universeIds.length} found. ${found.join(", ")} ${peakProblems.size ? `Skipped: ${[...peakProblems].join(", ")}` : ""}`);
}

// 4. Merge in games.json order, falling back to previous entry if a chunk failed
const merged = universeIds
  .map((id) => {
    const game = freshGamesMap[id] || prevMap[id];
    if (!game) return null;
    const thumb = thumbCache[id];
    const prev = prevMap[id];
    const isLive = Boolean(freshGamesMap[id]);
    const current = isLive ? Number(game.playing) || 0 : 0;
    // The highest peak wins and keeps its own date; on a tie the earlier entry stays.
    const { value: peakPlaying, at: peakPlayingAt } = [
      { value: Number(prev?.peakPlaying) || 0, at: prev?.peakPlayingAt ?? null },
      manualPeaks[id],
      recordedPeaks[id],
      { value: current, at: new Date(now).toISOString() },
    ].reduce((best, p) => (p && p.value > best.value ? p : best));
    return {
      ...game,
      thumbnailUrl: thumb?.url ?? prev?.thumbnailUrl ?? null,
      thumbnailUpdatedAt: thumb?.updatedAt ?? prev?.thumbnailUpdatedAt ?? 0,
      peakPlaying,
      peakPlayingAt,
    };
  })
  .filter(Boolean);

if (merged.length === 0) {
  throw new Error("No game data available; keeping existing stats.json.");
}

// 5. Portfolio-wide peak: highest combined concurrent players seen in one snapshot.
//    A single game's peak is also a valid lower bound for the combined peak.
const currentTotal = merged.reduce((sum, g) => sum + (freshGamesMap[String(g.id)] ? Number(g.playing) || 0 : 0), 0);
const maxSinglePeak = Math.max(0, ...merged.map((g) => g.peakPlaying || 0));
let peakTotalPlaying = prevPeakTotal.value;
let peakTotalPlayingAt = prevPeakTotal.at;
if (currentTotal > peakTotalPlaying) {
  peakTotalPlaying = currentTotal;
  peakTotalPlayingAt = new Date(now).toISOString();
}
if (maxSinglePeak > peakTotalPlaying) {
  peakTotalPlaying = maxSinglePeak;
  peakTotalPlayingAt = merged.find((g) => g.peakPlaying === maxSinglePeak)?.peakPlayingAt ?? null;
}

fs.writeFileSync(
  "stats.json",
  JSON.stringify(
    { updatedAt: new Date().toISOString(), peakTotalPlaying, peakTotalPlayingAt, peakCheckedAt, data: merged },
    null,
    2
  ) + "\n"
);
console.log(
  `Updated stats.json: ${merged.length} games (${idsNeedingThumbs.length} thumbnails refreshed).`
);