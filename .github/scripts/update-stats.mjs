import fs from "node:fs";

const CHUNK_SIZE = 10;
const DELAY_MS = 300;
const HEADERS = {
  "Accept": "application/json",
  "User-Agent": "MystifinePortfolioBot/1.0",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rawList = JSON.parse(fs.readFileSync("games.json", "utf8"));
const universeIds = rawList
  .map((item) => (typeof item === "object" ? item.universeId : item))
  .map((id) => String(id).trim())
  .filter(Boolean);

if (universeIds.length === 0) {
  console.log("No universeIds in games.json; skipping.");
  process.exit(0);
}

const allGames = [];
const thumbMap = {};

for (let i = 0; i < universeIds.length; i += CHUNK_SIZE) {
  const chunk = universeIds.slice(i, i + CHUNK_SIZE);
  const idsParam = encodeURIComponent(chunk.join(","));

  const gamesRes = await fetch(
    `https://games.roblox.com/v1/games?universeIds=${idsParam}`,
    { headers: HEADERS }
  );
  if (!gamesRes.ok) {
    throw new Error(`Games API failed (${gamesRes.status}): ${await gamesRes.text()}`);
  }
  const gamesJson = await gamesRes.json();
  if (!Array.isArray(gamesJson.data)) {
    throw new Error(`Unexpected games payload: ${JSON.stringify(gamesJson)}`);
  }
  allGames.push(...gamesJson.data);

  const thumbRes = await fetch(
    `https://thumbnails.roblox.com/v1/games/icons?universeIds=${idsParam}&returnPolicy=PlaceHolder&size=512x512&format=Png&isCircular=false`,
    { headers: HEADERS }
  );
  if (thumbRes.ok) {
    const thumbJson = await thumbRes.json();
    for (const t of thumbJson.data || []) {
      thumbMap[String(t.targetId)] = t.imageUrl || null;
    }
  }

  if (i + CHUNK_SIZE < universeIds.length) {
    await sleep(DELAY_MS);
  }
}

if (allGames.length === 0) {
  throw new Error("Roblox returned 0 games; keeping previous stats.json.");
}

const merged = allGames.map((game) => ({
  ...game,
  thumbnailUrl: thumbMap[String(game.id)] || null,
}));

fs.writeFileSync(
  "stats.json",
  JSON.stringify({ updatedAt: new Date().toISOString(), data: merged }, null, 2) + "\n"
);
console.log(`Updated stats.json with ${merged.length} experiences.`);