import fs from "node:fs";

const GAMES_CHUNK_SIZE = 25;
const THUMB_CHUNK_SIZE = 50;
const DELAY_MS = 1000; // 1s between requests to stay under rate limits
const THUMB_TTL_MS = 24 * 60 * 60 * 1000; // Refresh thumbnails every 24 hours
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

// Optional manual peak seeds: { "universeId": "...", "peakCcu": 12345 } in games.json
// (e.g. the all-time peak from the Creator Dashboard, which the public API doesn't expose).
const manualPeaks = {};
for (const item of rawList) {
  if (item && typeof item === "object" && Number(item.peakCcu) > 0) {
    manualPeaks[String(item.universeId).trim()] = Number(item.peakCcu);
  }
}

if (universeIds.length === 0) {
  console.log("No universeIds in games.json; skipping.");
  process.exit(0);
}

const prevMap = {};
let prevPeakTotal = { value: 0, at: null };
if (fs.existsSync("stats.json")) {
  try {
    const prevJson = JSON.parse(fs.readFileSync("stats.json", "utf8"));
    for (const item of prevJson.data || []) {
      prevMap[String(item.id)] = item;
    }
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

// 4. Merge in games.json order, falling back to previous entry if a chunk failed
const merged = universeIds
  .map((id) => {
    const game = freshGamesMap[id] || prevMap[id];
    if (!game) return null;
    const thumb = thumbCache[id];
    const prev = prevMap[id];
    const isLive = Boolean(freshGamesMap[id]);
    const current = isLive ? Number(game.playing) || 0 : 0;
    const prevPeak = Number(prev?.peakPlaying) || 0;
    const manualPeak = manualPeaks[id] || 0;
    const peakPlaying = Math.max(prevPeak, manualPeak, current);
    const peakPlayingAt =
      current >= peakPlaying && current > prevPeak && current >= manualPeak
        ? new Date(now).toISOString()
        : prev?.peakPlayingAt ?? null;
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
  peakTotalPlayingAt = merged.find((g) => g.peakPlaying === maxSinglePeak)?.peakPlayingAt ?? peakTotalPlayingAt;
}

fs.writeFileSync(
  "stats.json",
  JSON.stringify(
    { updatedAt: new Date().toISOString(), peakTotalPlaying, peakTotalPlayingAt, data: merged },
    null,
    2
  ) + "\n"
);
console.log(
  `Updated stats.json: ${merged.length} games (${idsNeedingThumbs.length} thumbnails refreshed).`
);