import "dotenv/config";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import OpenAI from "openai";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.STATS_FILE || path.join(__dirname, "data", "champion-stats.json");

app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public")));

const apiLimiter = rateLimit({ windowMs: 60_000, limit: 25, standardHeaders: "draft-8", legacyHeaders: false });
app.use("/api", apiLimiter);
// Extra lightweight daily cap per IP. For a scaled public launch, move this to Redis.
const dailyUsage = new Map();
app.use("/api/analyze", (req, res, next) => {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const day = new Date().toISOString().slice(0, 10);
  const entry = dailyUsage.get(ip);
  const current = entry?.day === day ? entry.count : 0;
  if (current >= 30) return res.status(429).json({error:"Límite diario de análisis alcanzado para esta IP. Inténtalo mañana."});
  dailyUsage.set(ip, {day, count:current + 1});
  next();
});

const AnalyzeSchema = z.object({
  task: z.enum(["draft", "matchup", "build", "plan"]),
  role: z.enum(["Top","Jungle","Mid","ADC","Support"]).optional(),
  rank: z.string().max(40).default("All"),
  region: z.string().max(12).default("EUW"),
  style: z.string().max(100).optional(),
  ally: z.array(z.string().max(50)).max(5).default([]),
  enemy: z.array(z.string().max(50)).max(5).default([]),
  champion: z.string().max(50).optional(),
  opponent: z.string().max(50).optional(),
  threat: z.string().max(100).optional(),
  gameState: z.string().max(100).optional(),
  goal: z.string().max(150).optional(),
  extraContext: z.string().max(1500).optional()
});

async function readStats() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return { updatedAt: null, source: null, records: [] };
  }
}

function selectRelevantStats(db, input) {
  const role = input.role;
  const pool = Array.isArray(db.records) ? db.records : [];
  return pool.filter(r =>
    (!role || r.role === role) &&
    (!input.rank || input.rank === "All" || r.rank === input.rank || r.rank === "All") &&
    (!input.region || r.region === input.region || r.region === "All") &&
    (!input.champion || r.champion?.toLowerCase() === input.champion.toLowerCase()) &&
    (!input.opponent || !r.opponent || r.opponent.toLowerCase() === input.opponent.toLowerCase())
  ).slice(0, 100);
}

function summarizeStats(records) {
  if (!records.length) return {
    available: false,
    message: "No hay estadísticas agregadas verificadas para estos filtros. No calcular win rates ni declarar counters.",
    records: []
  };
  return {
    available: true,
    records: records.map(r => ({
      champion:r.champion, opponent:r.opponent ?? null, role:r.role,
      rank:r.rank, region:r.region, patch:r.patch,
      games:r.games, wins:r.wins,
      winRate: r.games ? Number((100*r.wins/r.games).toFixed(2)) : null,
      pickRate:r.pickRate ?? null, banRate:r.banRate ?? null,
      runes:r.runes ?? null, skillOrder:r.skillOrder ?? null,
      items:r.items ?? null, source:r.source, updatedAt:r.updatedAt
    }))
  };
}

app.get("/api/health", async (_req,res) => {
  const db = await readStats();
  res.json({
    ok:true,
    openaiConfigured:Boolean(process.env.OPENAI_API_KEY),
    riotConfigured:Boolean(process.env.RIOT_API_KEY),
    statsRecords:db.records?.length ?? 0,
    statsUpdatedAt:db.updatedAt,
    statsSource:db.source
  });
});

app.get("/api/champions", async (_req,res) => {
  try {
    const versions = await fetch("https://ddragon.leagueoflegends.com/api/versions.json").then(r => {
      if (!r.ok) throw new Error("Data Dragon versions unavailable");
      return r.json();
    });
    const version = versions[0];
    const payload = await fetch(`https://ddragon.leagueoflegends.com/cdn/${version}/data/es_ES/champion.json`).then(r => {
      if (!r.ok) throw new Error("Champion catalog unavailable");
      return r.json();
    });
    res.set("Cache-Control","public, max-age=3600");
    res.json({ version, champions:Object.values(payload.data).map(c=>({id:c.id,name:c.name,title:c.title,roles:c.tags,image:`https://ddragon.leagueoflegends.com/cdn/${version}/img/champion/${c.image.full}`})) });
  } catch (e) { res.status(502).json({error:"No se pudo consultar Data Dragon",detail:e.message}); }
});

app.post("/api/analyze", async (req,res) => {
  const parsed = AnalyzeSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({error:"Entrada no válida",details:parsed.error.flatten()});
  if (!process.env.OPENAI_API_KEY) return res.status(503).json({error:"OPENAI_API_KEY no está configurada en el servidor."});
  const input = parsed.data;
  const db = await readStats();
  const stats = summarizeStats(selectRelevantStats(db,input));

  const system = `Eres NEXUS AI, entrenador experto de League of Legends. Responde en español, de forma estructurada y accionable.
REGLAS DE EVIDENCIA:
- Usa las estadísticas adjuntas solo para el parche/rango/región/rol que indiquen.
- Nunca inventes win rates, pick rates, counters, runas, objetos ni tamaños de muestra.
- Si available=false, dilo claramente y separa conocimiento estratégico general de evidencia estadística.
- No llames "counter" a una impresión teórica. Distingue counter estadístico de ventaja de kit/estrategia.
- Si la muestra es pequeña, advierte la incertidumbre; como guía, menos de 50 partidas es débil y menos de 200 es limitada.
- No asumas que los datos del elo "All" equivalen al elo solicitado.
- Recomienda alternativas y explica qué cambia según ir por delante o por detrás.
- Para builds, no inventes nombres de objetos actuales si no están en los datos; puedes describir la función del objeto y marcarlo como pendiente de verificar.
- No afirmes que has consultado datos en directo si no se proporcionan.
Formato: Resumen ejecutivo, Evidencia disponible, Recomendación, Plan de ejecución, Riesgos/alternativas.`;

  const user = {
    request: input,
    aggregated_game_statistics: stats,
    dataset_metadata: { source:db.source ?? null, updatedAt:db.updatedAt ?? null },
    task_instructions: {
      draft:"Evalúa sinergia, daño físico/mágico/verdadero, frontline, engage, disengage, rango, escalado y condición de victoria. Sugiere el mejor pick solo si hay evidencia suficiente; de lo contrario, ofrece shortlist estratégica y declara la incertidumbre.",
      matchup:"Explica niveles 1-3, 4-6, cooldowns que respetar, trades, control de oleada, recalls, visión, amenaza de jungla y transición a mid game.",
      build:"Propón runas, orden de habilidades y objetos solo cuando estén respaldados por datos actuales. Explica opciones contra la amenaza indicada y cambios si vas por delante/detrás.",
      plan:"Crea plan de early/mid/late, objetivos, oleadas, visión, teamfights, side lane y condición de victoria adaptada al estado indicado."
    }
  };

  try {
    const client = new OpenAI({apiKey:process.env.OPENAI_API_KEY});
    const response = await client.responses.create({
      model: process.env.OPENAI_MODEL || "gpt-6-luna",
      instructions: system,
      input: JSON.stringify(user),
      max_output_tokens: 1800
    });
    res.json({
      answer: response.output_text || "El modelo no devolvió texto.",
      evidence: stats.available ? "aggregated_stats" : "strategy_only",
      statsCount: stats.records.length,
      statsSource: db.source ?? null,
      statsUpdatedAt: db.updatedAt ?? null,
      model: process.env.OPENAI_MODEL || "gpt-6-luna"
    });
  } catch (e) {
    console.error("OpenAI error:", e.message);
    res.status(502).json({error:"No se pudo completar el análisis con IA."});
  }
});

// Protected ingestion endpoint. Only import data you own or are licensed to use.
const StatRecord = z.object({
  champion:z.string().min(1).max(50),
  opponent:z.string().max(50).optional(),
  role:z.enum(["Top","Jungle","Mid","ADC","Support"]),
  rank:z.string().min(1).max(40),
  region:z.string().min(1).max(12),
  patch:z.string().min(1).max(20),
  games:z.number().int().min(0),
  wins:z.number().int().min(0),
  pickRate:z.number().min(0).max(100).optional(),
  banRate:z.number().min(0).max(100).optional(),
  runes:z.array(z.string()).optional(),
  skillOrder:z.string().optional(),
  items:z.array(z.string()).optional(),
  source:z.string().min(1).max(150),
  updatedAt:z.string().min(1)
});
app.post("/api/admin/stats/import", async (req,res) => {
  const token = req.header("x-admin-token");
  if (!process.env.ADMIN_IMPORT_TOKEN || token !== process.env.ADMIN_IMPORT_TOKEN)
    return res.status(401).json({error:"No autorizado"});
  const body = z.object({source:z.string().min(1),updatedAt:z.string().min(1),records:z.array(StatRecord).max(50000)}).safeParse(req.body);
  if (!body.success) return res.status(400).json({error:"Dataset inválido",details:body.error.flatten()});
  const {source,updatedAt,records} = body.data;
  if (records.some(r=>r.wins>r.games)) return res.status(400).json({error:"wins no puede superar games"});
  await fs.mkdir(path.dirname(DATA_FILE),{recursive:true});
  await fs.writeFile(DATA_FILE,JSON.stringify({source,updatedAt,records},null,2));
  res.json({ok:true,imported:records.length,source,updatedAt});
});
// ================================
// NEXUS AI - RIOT ACCOUNT + MATCH V5
// ================================

const RIOT_REGIONS = {
  europe: "https://europe.api.riotgames.com",
  americas: "https://americas.api.riotgames.com",
  asia: "https://asia.api.riotgames.com",
  sea: "https://sea.api.riotgames.com"
};

async function riotGet(url) {
  const apiKey = process.env.RIOT_API_KEY;

  if (!apiKey) {
    throw new Error("RIOT_API_KEY no está configurada en el servidor.");
  }

  const response = await fetch(url, {
    headers: {
      "X-Riot-Token": apiKey
    },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    const errors = {
      401: "Clave Riot no válida o caducada.",
      403: "Riot ha rechazado el acceso a este recurso.",
      404: "No se encontró la cuenta o la partida.",
      429: "Límite de peticiones Riot alcanzado. Espera un poco."
    };

    throw new Error(
      errors[response.status] ||
      `Error de Riot API: HTTP ${response.status}`
    );
  }

  return response.json();
}

// Consultar Riot ID y obtener PUUID
app.get("/api/riot/account", async (req, res) => {
  try {
    const gameName = String(req.query.gameName || "").trim();
    const tagLine = String(req.query.tagLine || "").trim();

    if (!gameName || !tagLine) {
      return res.status(400).json({
        error: "Indica gameName y tagLine. Ejemplo: jugador y EUW."
      });
    }

    const account = await riotGet(
      `${RIOT_REGIONS.europe}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`
    );

    res.json({
      ok: true,
      gameName: account.gameName,
      tagLine: account.tagLine,
      puuid: account.puuid
    });
  } catch (error) {
    console.error("Riot account error:", error.message);
    res.status(502).json({ error: error.message });
  }
});

// Consultar partidas recientes y sus detalles
app.get("/api/riot/matches", async (req, res) => {
  try {
    const gameName = String(req.query.gameName || "").trim();
    const tagLine = String(req.query.tagLine || "").trim();
    const region = String(req.query.region || "europe").toLowerCase();
    const count = Math.min(
      Math.max(Number.parseInt(req.query.count || "10", 10) || 10, 1),
      20
    );

    if (!gameName || !tagLine) {
      return res.status(400).json({
        error: "Indica gameName y tagLine."
      });
    }

    if (!RIOT_REGIONS[region]) {
      return res.status(400).json({
        error: "Región no válida. Usa europe, americas, asia o sea."
      });
    }

    // 1. Riot ID -> PUUID
    const account = await riotGet(
      `${RIOT_REGIONS.europe}/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`
    );

    // 2. PUUID -> lista de partidas
    const idsUrl = new URL(
      `${RIOT_REGIONS[region]}/lol/match/v5/matches/by-puuid/${encodeURIComponent(account.puuid)}/ids`
    );
    idsUrl.searchParams.set("start", "0");
    idsUrl.searchParams.set("count", String(count));

    const matchIds = await riotGet(idsUrl.toString());

    // 3. Obtener detalles de las partidas
    const matches = await Promise.all(
      matchIds.map(async (matchId) => {
        const match = await riotGet(
          `${RIOT_REGIONS[region]}/lol/match/v5/matches/${encodeURIComponent(matchId)}`
        );

        const info = match.info;
        const participant = info.participants.find(
          (player) => player.puuid === account.puuid
        );

        if (!participant) return null;

        return {
          matchId,
          gameMode: info.gameMode,
          gameType: info.gameType,
          queueId: info.queueId,
          gameCreation: info.gameCreation,
          gameDuration: info.gameDuration,
          champion: participant.championName,
          championId: participant.championId,
          position: participant.teamPosition,
          lane: participant.lane,
          win: participant.win,
          kills: participant.kills,
          deaths: participant.deaths,
          assists: participant.assists,
          kda: participant.deaths === 0
            ? participant.kills + participant.assists
            : Number(
                ((participant.kills + participant.assists) /
                  participant.deaths).toFixed(2)
              ),
          cs: participant.totalMinionsKilled +
              participant.neutralMinionsKilled,
          gold: participant.goldEarned,
          visionScore: participant.visionScore,
          items: [
            participant.item0,
            participant.item1,
            participant.item2,
            participant.item3,
            participant.item4,
            participant.item5
          ],
          perks: participant.perks?.styles || []
        };
      })
    );

    res.json({
      ok: true,
      account: {
        gameName: account.gameName,
        tagLine: account.tagLine
      },
      region,
      requested: count,
      returned: matches.filter(Boolean).length,
      matches: matches.filter(Boolean)
    });
  } catch (error) {
    console.error("Riot Match-V5 error:", error.message);
    res.status(502).json({ error: error.message });
  }
});
app.listen(PORT,()=>console.log(`NEXUS AI listening on http://localhost:${PORT}`));
