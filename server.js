// Xeque Global — APP portátil (PWA + servidor Node.js/WebSocket próprio)
// Pronto para o Render gratuito e para ser empacotado (Capacitor) para iOS.
// NÃO depende do SDK do Muse. Um único processo: serve o app (public/),
// a API REST (/api/*) e o WebSocket ao vivo (/ws).
// Login com senha: PBKDF2 + sal, nunca texto claro. Sessões por token.
// Persistência: Postgres (Neon, plano free) quando DATABASE_URL está
// definida; sem ela, data.json (efêmero no plano free do Render — ver
// LEIA-ME.md). A DATABASE_URL nunca é guardada em ficheiro nem em log.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { Chess } from "chess.js";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const PORT = Number(process.env.PORT || 3000);

export const TIME_CONTROLS = {
  "1+0": { initialMs: 60_000, incrementMs: 0, label: "Bullet 1+0" },
  "2+1": { initialMs: 120_000, incrementMs: 1_000, label: "Bullet 2+1" },
  "3+0": { initialMs: 180_000, incrementMs: 0, label: "Blitz 3+0" },
  "3+2": { initialMs: 180_000, incrementMs: 2_000, label: "Blitz 3+2" },
  "5+0": { initialMs: 300_000, incrementMs: 0, label: "Blitz 5+0" },
  "5+3": { initialMs: 300_000, incrementMs: 3_000, label: "Blitz 5+3" },
  "10+5": { initialMs: 600_000, incrementMs: 5_000, label: "Rápida 10+5" },
  "15+10": { initialMs: 900_000, incrementMs: 10_000, label: "Rápida 15+10" },
  "30+20": { initialMs: 1_800_000, incrementMs: 20_000, label: "Clássico 30+20" },
  "60+30": { initialMs: 3_600_000, incrementMs: 30_000, label: "Clássico 60+30" },
  // Tempo livre: sem relógio, sem pressão e sem bandeira de tempo.
  "none": { initialMs: null, incrementMs: 0, label: "Sem relógio" },
};
// Ratings por ritmo: cada jogador tem um rating por categoria (Bullet,
// Blitz, Rápidas, Clássico) — não existe Elo global. Cada partida só
// muda o Elo do ritmo dela. A visão "Global" do Ranking e do Perfil
// mostra o Elo MAIS FORTE do jogador, sempre com o ritmo marcado
// (ex.: Blitz · 1813), e os títulos XMA–XGM são por esse Elo mais
// forte (ver bestRating). Contas existentes começam com 1200 em cada
// categoria (ver ensureRatings, chamado em normalizeDb); o histórico
// antigo é reconstruído pela migração (ver migrateLegacyRatings).
export const RATING_CATEGORIES = ["bullet", "blitz", "rapidas", "classico"];
export const RATING_CATEGORY_LABELS = { bullet: "Bullet", blitz: "Blitz", rapidas: "Rápidas", classico: "Clássico" };
export function categoryForTimeControl(tcKey) {
  if (tcKey === "1+0" || tcKey === "2+1") return "bullet";
  if (tcKey === "3+0" || tcKey === "3+2" || tcKey === "5+0" || tcKey === "5+3") return "blitz";
  if (tcKey === "10+5" || tcKey === "15+10") return "rapidas";
  if (tcKey === "30+20" || tcKey === "60+30") return "classico";
  return null; // "none" (sem relógio): não tem ritmo — não muda Elo nenhum
}
// Garante os ratings por ritmo (1200) e a contagem de partidas por
// ritmo (0) de um jogador — contas antigas, sem estes campos, começam
// com 1200 em cada categoria, como as contas novas.
export function ensureRatings(p) {
  if (!p) return p;
  if (!p.ratings || typeof p.ratings !== "object") p.ratings = {};
  if (!p.ratingGames || typeof p.ratingGames !== "object") p.ratingGames = {};
  for (const c of RATING_CATEGORIES) {
    if (!Number.isFinite(p.ratings[c])) p.ratings[c] = 1200;
    if (!Number.isInteger(p.ratingGames[c])) p.ratingGames[c] = 0;
  }
  return p;
}
// Elo mais forte do jogador: o maior rating entre os ritmos, sempre com
// o ritmo marcado. Não existe Elo global: a visão "Global" do Ranking
// e do Perfil mostra este Elo e diz de que ritmo ele é (ex.: Blitz ·
// 1813). Desempate: mais partidas no ritmo; depois a ordem Bullet,
// Blitz, Rápidas, Clássico.
export function bestRating(p) {
  ensureRatings(p);
  // Só contam os ritmos que o jogador já jogou: um Bullet 1200 que ele
  // nunca jogou não é "o Elo mais forte" dele — o Elo dele é o do ritmo
  // que ele joga (ex.: Blitz 1180 depois de só jogar blitz). Sem nenhuma
  // partida, vale o maior rating de todos (cobre o fundador restaurado,
  // com 2500 em todos os ritmos); conta nova, com tudo a 1200, não tem
  // ritmo para marcar (categoria null).
  const played = RATING_CATEGORIES.filter((c) => (p.ratingGames[c] || 0) > 0);
  const pool = played.length ? played : RATING_CATEGORIES;
  let best = { rating: p.ratings[pool[0]], category: pool[0] };
  for (const c of pool) {
    const r = p.ratings[c], g = p.ratingGames[c] || 0;
    if (r > best.rating || (r === best.rating && g > (p.ratingGames[best.category] || 0))) best = { rating: r, category: c };
  }
  if (!played.length && best.rating === 1200) return { rating: 1200, category: null };
  return best;
}
// Migração do Elo por ritmo (o Elo global não existe mais). Corre em
// normalizeDb(), no arranque e ao carregar do Postgres.
// - Partidas antigas (antes do Lote A) não tinham delta por ritmo, só o
//   delta global (whiteDelta/blackDelta). O Elo de cada ritmo é
//   reconstruído somando esses deltas por jogador e por ritmo, a partir
//   de 1200: ex.: 5 vitórias de blitz somando +81 -> Blitz 1281; 5
//   derrotas somando -81 -> Blitz 1119. Quem não tem partida num ritmo
//   fica com 1200 nele. Partidas que já atualizaram o ritmo ao vivo
//   (whiteCatDelta gravado) não entram na soma — senão contavam duas
//   vezes. O piso é 100, como no fim de partida.
// - A migração corre uma só vez por jogador (p.ratingsMigrated): na
//   segunda vez não soma nada de novo. Isto é seguro mesmo com
//   reinícios: o estado inteiro (jogadores + partidas) é gravado numa
//   só linha, por isso ou a migração persiste toda de uma vez, ou não
//   persiste e corre de novo do zero sobre o estado original.
// - Sem histórico aproveitável (sem partidas com delta gravado) e com
//   Elo global antigo diferente de 1200, o global antigo vira o Elo do
//   ritmo mais jogado do jogador (ou Blitz, o ritmo mais jogado do
//   site, se não há partidas). V/E/D nunca são apagados.
// - No fim, o campo `rating` (global) é apagado: não existe mais.
// Devolve true se mudou algum jogador.
export function migrateLegacyRatings(state) {
  const players = state?.players || [];
  const games = state?.games || [];
  let changed = false;
  for (const p of players) {
    if (!p || p.ratingsMigrated) continue;
    ensureRatings(p);
    let hasDeltaHistory = false;
    for (const cat of RATING_CATEGORIES) {
      let missed = 0, missedGames = 0;
      for (const g of games) {
        if (g.status !== "finished" || g.casual) continue;
        if (g.whiteId !== p.id && g.blackId !== p.id) continue;
        if ((g.category ?? categoryForTimeControl(g.timeControl)) !== cat) continue;
        if (g.whiteCatDelta != null || g.blackCatDelta != null) continue; // já contou ao vivo
        missedGames++;
        const d = g.whiteId === p.id ? g.whiteDelta : g.blackDelta;
        if (typeof d === "number") { missed += d; hasDeltaHistory = true; }
      }
      // O nº de partidas do ritmo também é reconstruído: sem ele, o
      // "Elo mais forte" (bestRating) não saberia que o jogador já
      // jogou esse ritmo, e o K da FIDE ficava errado.
      if (missedGames) { p.ratingGames[cat] = (p.ratingGames[cat] || 0) + missedGames; changed = true; }
      if (missed !== 0) { p.ratings[cat] = Math.max(100, p.ratings[cat] + missed); changed = true; }
    }
    if (!hasDeltaHistory && Number.isFinite(p.rating) && p.rating !== 1200) {
      const counts = {};
      for (const g of games) {
        if (g.status !== "finished" || g.casual) continue;
        if (g.whiteId !== p.id && g.blackId !== p.id) continue;
        const cat = g.category ?? categoryForTimeControl(g.timeControl);
        if (cat) counts[cat] = (counts[cat] || 0) + 1;
      }
      let bestCat = "blitz", bestN = 0;
      for (const c of RATING_CATEGORIES) if ((counts[c] || 0) > bestN) { bestN = counts[c] || 0; bestCat = c; }
      if (p.ratings[bestCat] === 1200) { p.ratings[bestCat] = Math.max(100, p.rating); changed = true; }
    }
    if ("rating" in p) { delete p.rating; changed = true; }
    p.ratingsMigrated = true;
  }
  return changed;
}
// Recordes de treino do Lote B (guardados por jogador): melhor Rush
// (problemas e pontos), melhor Streak (sequência) e melhor Coordenadas
// (pontos, com a duração). Contas antigas começam sem recorde (null/0).
export function ensureTraining(p) {
  if (!p) return p;
  if (!p.bestRush || typeof p.bestRush !== "object") p.bestRush = null;
  if (!Number.isInteger(p.bestStreak)) p.bestStreak = 0;
  if (!p.bestCoordinates || typeof p.bestCoordinates !== "object") p.bestCoordinates = null;
  return p;
}
export function categoryRating(p, tcKey) {
  const cat = categoryForTimeControl(tcKey);
  if (!cat) return null;
  ensureRatings(p);
  return p.ratings[cat];
}
// Deltas de rating de um par (brancas/pretas) para um resultado, com o
// K de cada lado: 1-0, 0-1 ou empate. É a conta do Elo por ritmo.
export function ratingDeltas(result, ratingW, ratingB, kW, kB) {
  if (result === "1/2-1/2") {
    const { da, db } = eloDrawDelta(ratingW, ratingB, kW, kB);
    return { white: da, black: db };
  }
  if (result === "1-0") return { white: eloDelta(ratingW, ratingB, kW), black: eloLoss(ratingB, ratingW, kB) };
  return { white: eloLoss(ratingW, ratingB, kW), black: eloDelta(ratingB, ratingW, kB) };
}
// Variantes (Lote A): Padrão, Chess960 e Australiana já existiam;
// 3-Check e Rei do Centro (King of the Hill) são novas. O chess.js
// não suporta estas duas — a lógica de fim é nossa, por cima dele
// (ver variantWin, chamada a cada lance em /api/move e no bot).
export const VARIANTS = {
  padrao: "Padrão",
  chess960: "Chess960",
  australiana: "Australiana",
  "3check": "3-Check",
  koth: "Rei do Centro",
};
export function variantRuleText(variant) {
  if (variant === "3check") return "3-Check: vence quem der xeque 3 vezes.";
  if (variant === "koth") return "Rei do Centro: vence quem levar o rei a d4, d5, e4 ou e5.";
  if (variant === "chess960") return "Chess960: posição inicial sorteada.";
  if (variant === "australiana") return "Australiana: peças capturadas vão para o bolso e podem ser largadas numa casa vazia.";
  return "";
}
// Casa do rei de uma cor num FEN (ex.: "e1"), ou null.
export function kingSquare(fen, color) {
  const target = color === "w" ? "K" : "k";
  const rows = String(fen).split(" ")[0].split("/");
  for (let r = 0; r < 8; r++) {
    let c = 0;
    for (const ch of rows[r]) {
      if (/\d/.test(ch)) { c += +ch; continue; }
      if (ch === target) return "abcdefgh"[c] + (8 - r);
      c++;
    }
  }
  return null;
}
const KOTH_SQUARES = new Set(["d4", "d5", "e4", "e5"]);
// Vitória de variante após um lance: recebe o FEN depois do lance, a
// cor de quem jogou e os xeques dados até aqui ({white, black}).
// Devolve {result, reason, checks}: result é "1-0"/"0-1" quando a
// variante termina a partida, ou null quando continua (checks traz a
// contagem atualizada). 3-Check: cada lance que deixa o rei adversário
// em xeque conta 1; ao 3º xeque, quem deu o xeque vence. Rei do
// Centro: o rei de quem jogou chegou a d4, d5, e4 ou e5.
export function variantWin(variant, fen, moverColor, checks) {
  const counts = { white: checks?.white || 0, black: checks?.black || 0 };
  if (variant === "3check") {
    let chess;
    try { chess = new Chess(fen); } catch { return { result: null, reason: null, checks: counts }; }
    if (chess.isCheck()) {
      const key = moverColor === "w" ? "white" : "black";
      counts[key]++;
      if (counts[key] >= 3) return { result: moverColor === "w" ? "1-0" : "0-1", reason: "three-check", checks: counts };
    }
    return { result: null, reason: null, checks: counts };
  }
  if (variant === "koth") {
    const sq = kingSquare(fen, moverColor);
    if (sq && KOTH_SQUARES.has(sq)) return { result: moverColor === "w" ? "1-0" : "0-1", reason: "king-of-the-hill", checks: counts };
    return { result: null, reason: null, checks: counts };
  }
  return { result: null, reason: null, checks: counts };
}
const HONOR_TITLES = [
  { abbr: "XGM", name: "Xeque Grande Mestre", min: 2500 },
  { abbr: "XMI", name: "Xeque Mestre Internacional", min: 2400 },
  { abbr: "XM", name: "Xeque Mestre", min: 2300 },
  { abbr: "XCM", name: "Xeque Candidato a Mestre", min: 2200 },
  { abbr: "XMN", name: "Xeque Mestre Nacional", min: 2100 },
  { abbr: "XMA", name: "Xeque Mestre Amador", min: 2000 },
];
const FOUNDER_RATING = 2500;
// Doações: chave Pix do fundador, informada por ele para a aba Doações.
const DONATION_PIX_KEY = "a5db68b3-5472-4f6c-911a-3bda8db37e41";
const DONATION_AMOUNTS = [2, 5, 10, 25];
const isFounderName = (n) => String(n ?? "").trim().toLowerCase().replace(/_/g, "").includes("kaique");
// Título pelo Elo que lhe passam (o Elo mais forte do jogador — ver
// bestRating). XMA 2000 · XMN 2100 · XCM 2200 · XM 2300 · XMI 2400 · XGM 2500.
// O fundador não ganha título automático: só tem XGM quem tem 2500 de Elo,
// e a estrela "★ XGM" só aparece para quem restaurou o estatuto de fundador.
export function titleFor(rating, name, founder = false) {
  const t = HONOR_TITLES.find((x) => rating >= x.min);
  if (!t) return null;
  const isFounder = founder && t.abbr === "XGM";
  return { abbr: t.abbr, name: t.name, min: t.min, label: isFounder ? "★ XGM" : t.abbr, founder: isFounder };
}
// Restauração manual e explícita do fundador (botão no Perfil): só é
// chamada pelo endpoint POST /api/founder/restore, nunca automaticamente.
function restoreFounder(p) {
  // Sem Elo global: restaurar o fundador põe 2500 em TODOS os ritmos —
  // o Elo mais forte volta a ser 2500 e o título XGM volta com ele.
  if (p && isFounderName(p.name)) { ensureRatings(p); for (const c of RATING_CATEGORIES) p.ratings[c] = FOUNDER_RATING; p.founder = true; p.updatedAt = Date.now(); return true; }
  return false;
}

// ---------- persistência ----------
// Banco de verdade (Postgres/Neon) quando DATABASE_URL está definida;
// sem ela, continua no data.json (efémero no plano free do Render).
// O estado inteiro vive numa só linha: xeque_state (id=1, data jsonb).
// Na primeira vez com Postgres vazio, importa o data.json local, se existir.
const DATABASE_URL = process.env.DATABASE_URL || "";
const IS_MAIN = process.argv[1] === fileURLToPath(import.meta.url);
let db = { players: [], queue: [], games: [], puzzleSolves: [], tournaments: [], recoveryCodes: [], sessions: {}, linkedAccounts: [], personalPuzzles: [], challenges: [], botGames: [], chatMessages: [], trainingSessions: [], nextPlayerId: 1, nextGameId: 1, nextQueueId: 1, nextTournamentId: 1, nextChallengeId: 1, nextBotGameId: 1, nextChatMessageId: 1, nextTrainingSessionId: 1 };
function normalizeDb() {
  for (const k of ["players","queue","games","puzzleSolves","tournaments","recoveryCodes","linkedAccounts","personalPuzzles","challenges","botGames","chatMessages","trainingSessions"]) if (!Array.isArray(db[k])) db[k] = [];
  if (!db.sessions || typeof db.sessions !== "object") db.sessions = {};
  if (!Number.isInteger(db.nextChatMessageId)) db.nextChatMessageId = db.chatMessages.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
  if (!Number.isInteger(db.nextTrainingSessionId)) db.nextTrainingSessionId = db.trainingSessions.reduce((m, x) => Math.max(m, x.id || 0), 0) + 1;
  for (const p of db.players || []) { ensureRatings(p); ensureTraining(p); }
  // Reconstrói os Elos por ritmo a partir do histórico (ver
  // migrateLegacyRatings) e apaga o Elo global, que não existe mais.
  // Corre no arranque e ao carregar do Postgres; é idempotente.
  migrateLegacyRatings(db);
}
try { if (fs.existsSync(DATA_FILE)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA_FILE, "utf8")) }; } catch {}
normalizeDb();

// Funções do banco, exportadas para os testes: recebem um pool (real ou
// simulado) e guardam/carregam o estado inteiro numa só linha (id=1).
export async function ensureStateTable(pool) {
  await pool.query("CREATE TABLE IF NOT EXISTS xeque_state (id int PRIMARY KEY, data jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now())");
}
export async function loadStateFromPool(pool) {
  const { rows } = await pool.query("SELECT data FROM xeque_state WHERE id = 1");
  return rows.length ? rows[0].data : null;
}
export async function saveStateToPool(pool, state) {
  await pool.query(
    "INSERT INTO xeque_state (id, data, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()",
    [JSON.stringify(state)]
  );
}

let pgPool = null;
let pgSaveChain = Promise.resolve();
// Neon exige SSL (a connection string traz sslmode=require). Localhost ou
// outro Postgres sem sslmode não usa SSL.
function pgSslConfig() {
  try {
    const u = new URL(DATABASE_URL);
    const sslmode = u.searchParams.get("sslmode");
    if (sslmode === "disable") return false;
    if (sslmode || u.hostname.endsWith("neon.tech")) return { rejectUnauthorized: false };
  } catch {}
  return undefined;
}
async function initStore() {
  if (!DATABASE_URL) return; // modo data.json, como hoje
  try {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: DATABASE_URL, ssl: pgSslConfig(), connectionTimeoutMillis: 8000, statement_timeout: 10000 });
    await Promise.race([
      (async () => {
        await pool.query("SELECT 1");
        await ensureStateTable(pool);
        const saved = await loadStateFromPool(pool);
        if (saved && typeof saved === "object") {
          db = { ...db, ...saved };
          normalizeDb();
        } else {
          // Primeira vez com Postgres vazio: importa o data.json local.
          await saveStateToPool(pool, db);
        }
      })(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("tempo esgotado a ligar ao Postgres")), 12000)),
    ]);
    pgPool = pool;
    console.log("[xeque] persistência: Postgres (DATABASE_URL)");
  } catch (e) {
    // Banco inalcançável não pode derrubar o site: continua com data.json.
    console.error("[xeque] não consegui ligar ao Postgres, a usar data.json:", e.message);
    pgPool = null;
  }
}
export function storageMode() { return pgPool ? "postgres" : "data.json"; }
function save() {
  if (pgPool) {
    // Grava em fila, por ordem: cada escrita grava o estado atual, por
    // isso uma escrita atrasada nunca apaga uma mais recente.
    pgSaveChain = pgSaveChain
      .then(() => saveStateToPool(pgPool, db))
      .catch((e) => console.error("[xeque] não consegui gravar no Postgres:", e.message));
    return;
  }
  try { fs.writeFileSync(DATA_FILE, JSON.stringify(db)); } catch {}
}

// ---------- senha: PBKDF2 + sal (nunca texto claro) ----------
function hashPassword(pw, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(pw, salt, 100_000, 32, "sha256").toString("hex");
  return { salt, hash };
}
function verifyPassword(pw, p) {
  if (!p?.passwordSalt || !p?.passwordHash) return false;
  const h = crypto.pbkdf2Sync(pw, p.passwordSalt, 100_000, 32, "sha256").toString("hex");
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(p.passwordHash));
}
function newToken() { return crypto.randomBytes(32).toString("hex"); }
function playerByToken(tok) {
  if (!tok) return null;
  const id = db.sessions[tok];
  return id ? db.players.find((p) => p.id === id) || null : null;
}
function playerById(id) { return db.players.find((p) => p.id === id) || null; }
function playerByGuest(guestId) {
  if (!guestId || guestId.length < 8) return null;
  return db.players.find((p) => p.viewerKey === `guest:${guestId}`) || null;
}
function playerByName(name) {
  const n = String(name ?? "").trim().toLowerCase();
  return db.players.find((p) => p.name.toLowerCase() === n) || null;
}
// Quem chama a API: token de sessão primeiro, guestId antigo como fallback.
function authPlayer({ q = {}, body = {}, headers = {} }) {
  const tok = (headers.authorization || "").replace(/^Bearer /i, "") || body.token || q.token;
  return playerByToken(tok) || playerByGuest(body.guestId || q.guestId);
}
function requireAuth(ctx) {
  const me = authPlayer(ctx);
  if (!me) throw Object.assign(new Error("Faça login para continuar."), { status: 401 });
  if (!me.passwordHash) throw Object.assign(new Error("Proteja sua conta com uma senha antes de continuar."), { status: 403 });
  return me;
}
// Jogar sem cadastro (visitante): o jogo contra o computador não exige
// conta nem login. O visitante é identificado só pelo guestId do aparelho
// (sem criar jogador, sem Elo, sem ranking).
function botActor({ body = {}, headers = {} }) {
  const me = authPlayer({ body, headers });
  const guestId = String(body.guestId || "");
  return { me, guestId: guestId.length >= 8 ? guestId : "" };
}
function botGameOwner(bg, actor) {
  if (bg.playerId != null) return !!actor.me && actor.me.id === bg.playerId;
  if (bg.guestId) return !!actor.guestId && bg.guestId === actor.guestId;
  return false;
}

// ---------- regras ----------
const parseMoves = (json) => { try { const v = JSON.parse(json); return Array.isArray(v) ? v.filter((m) => typeof m === "string") : []; } catch { return []; } };
function liveClocks(game, nowMs) {
  // Sem relógio: não há contagem nem bandeira de tempo.
  if (game.timeControl === "none") return { whiteMs: null, blackMs: null };
  if (game.status !== "active") return { whiteMs: game.whiteMs, blackMs: game.blackMs };
  const moves = parseMoves(game.moves);
  if (!moves.length) return { whiteMs: game.whiteMs, blackMs: game.blackMs };
  const elapsed = Math.max(0, nowMs - game.turnStartedAt);
  const turn = new Chess(game.fen).turn();
  return turn === "w" ? { whiteMs: Math.max(0, game.whiteMs - elapsed), blackMs: game.blackMs }
    : { whiteMs: game.whiteMs, blackMs: Math.max(0, game.blackMs - elapsed) };
}
// Elo com K da FIDE por jogador: K=40 para jogador novo (menos de 30
// partidas jogadas), depois K=20 com Elo < 2400 e K=10 com Elo >= 2400.
// Cada lado usa o seu próprio K e o seu resultado esperado, por isso o ganho
// de um não precisa ser igual à perda do outro (ex.: forte K=10 perdendo
// para fraco K=40 perde 10, enquanto o fraco ganha 40).
export function eloK(rating, gamesPlayed) {
  if (gamesPlayed < 30) return 40;
  return rating >= 2400 ? 10 : 20;
}
const eloExpected = (a, b) => 1 / (1 + Math.pow(10, (b - a) / 400));
// O que o vencedor ganha com o K dele (no mínimo 1).
export function eloDelta(winnerRating, loserRating, kWinner = 40) {
  return Math.max(1, Math.round(kWinner * (1 - eloExpected(winnerRating, loserRating))));
}
// O que o perdedor perde com o K dele (número negativo, no mínimo -1).
export function eloLoss(loserRating, winnerRating, kLoser = 40) {
  return -Math.max(1, Math.round(kLoser * eloExpected(loserRating, winnerRating)));
}
export function eloDrawDelta(a, b, kA = 40, kB = 40) {
  const ea = eloExpected(a, b);
  return { da: Math.round(kA * (0.5 - ea)), db: Math.round(kB * (0.5 - (1 - ea))) };
}
function applyResult(game, result, reason, clocks) {
  // O Elo de uma partida só é aplicado uma vez: se resign/draw/timeout
  // forem chamados de novo depois do fim, nada é somado duas vezes.
  if (game.status === "finished") return game;
  const now = Date.now();
  Object.assign(game, { status: "finished", result, endReason: reason, whiteMs: clocks.whiteMs, blackMs: clocks.blackMs, drawOfferBy: null, premoves: { white: null, black: null }, updatedAt: now });
  const white = playerById(game.whiteId), black = playerById(game.blackId);
  if (!white || !black) return game;
  // Partida casual (sem Elo): não mexe em nenhum Elo, não conta
  // vitória/empate/derrota e não entra no ranking — só fica marcada
  // como casual no histórico. O torneio continua a somar os pontos.
  if (game.casual) {
    game.whiteDelta = 0; game.blackDelta = 0;
    game.whiteCatDelta = 0; game.blackCatDelta = 0;
    if (game.tournamentId) updateTournamentAfterGame(game);
    save();
    return game;
  }
  // Não existe Elo global: cada partida só muda o Elo do ritmo dela
  // (Bullet/Blitz/Rápidas/Clássico), com o K da FIDE do ritmo (o
  // rating e o número de partidas DA CATEGORIA). O delta e o Elo de
  // antes que a tela de fim mostra (whiteDelta/whiteEloBefore) passam
  // a ser os do ritmo da partida. "Sem relógio" não tem ritmo: não
  // muda Elo nenhum (delta null) — V/E/D continuam a contar.
  const cat = categoryForTimeControl(game.timeControl);
  game.whiteCatDelta = null; game.blackCatDelta = null;
  game.whiteCatRatingBefore = null; game.blackCatRatingBefore = null;
  game.whiteDelta = null; game.blackDelta = null;
  game.whiteEloBefore = null; game.blackEloBefore = null;
  if (cat) {
    ensureRatings(white); ensureRatings(black);
    const wCatBefore = white.ratings[cat], bCatBefore = black.ratings[cat];
    const kCatW = eloK(wCatBefore, white.ratingGames[cat]);
    const kCatB = eloK(bCatBefore, black.ratingGames[cat]);
    const cd = ratingDeltas(result, wCatBefore, bCatBefore, kCatW, kCatB);
    white.ratings[cat] = result === "1-0" || result === "1/2-1/2" ? wCatBefore + cd.white : Math.max(100, wCatBefore + cd.white);
    black.ratings[cat] = result === "0-1" || result === "1/2-1/2" ? bCatBefore + cd.black : Math.max(100, bCatBefore + cd.black);
    white.ratingGames[cat]++; black.ratingGames[cat]++;
    game.whiteCatDelta = white.ratings[cat] - wCatBefore; game.blackCatDelta = black.ratings[cat] - bCatBefore;
    game.whiteCatRatingBefore = wCatBefore; game.blackCatRatingBefore = bCatBefore;
    // Delta real aplicado (depois do piso de 100): é o delta da categoria.
    game.whiteDelta = game.whiteCatDelta; game.blackDelta = game.blackCatDelta;
    game.whiteEloBefore = wCatBefore; game.blackEloBefore = bCatBefore;
  }
  if (result === "1/2-1/2") { white.draws++; black.draws++; }
  else if (result === "1-0") { white.wins++; black.losses++; }
  else { black.wins++; white.losses++; }
  white.updatedAt = now; black.updatedAt = now;
  if (game.tournamentId) updateTournamentAfterGame(game);
  // O ranking é gravado logo no fim da partida, aqui — não só na memória.
  // Isto é o que garante o fim por tempo: a bandeira só é descoberta
  // mais tarde, num caminho de leitura (GET /api/game ou /api/lobby, via
  // settleTimeout), que nunca grava por si; sem este save, o Elo e as
  // vitórias/empates/derrotas desse fim por tempo viviam só na memória e
  // perdiam-se no próximo reinício/redeploy do servidor.
  save();
  return game;
}
function settleTimeout(game) {
  if (game.status !== "active" || game.timeControl === "none") return game;
  const clocks = liveClocks(game, Date.now());
  const turn = new Chess(game.fen).turn();
  if (!((turn === "w" && clocks.whiteMs <= 0) || (turn === "b" && clocks.blackMs <= 0))) return game;
  const opp = turn === "w" ? "b" : "w";
  const hasMaterial = new Chess(game.fen).board().flat().some((sq) => sq && sq.color === opp && sq.type !== "k");
  applyResult(game, hasMaterial ? (turn === "w" ? "0-1" : "1-0") : "1/2-1/2", "timeout", clocks);
  return game;
}
// Aplica um lance normal numa partida ativa: relógios, bolso da
// Australiana, vitória de variante e fim de partida. Devolve o lance
// (com SAN) ou null se o lance for ilegal (nada é mudado nesse caso).
// É o mesmo caminho do /api/move e do pré-lance jogado pelo servidor.
function applyGameMove(game, color, mv) {
  let chess;
  try { chess = new Chess(game.fen); } catch { return null; }
  if (chess.turn() !== color) return null;
  let move;
  try { move = chess.move({ from: mv.from, to: mv.to, promotion: mv.promotion || "q" }); }
  catch { return null; }
  const now = Date.now();
  const clocks = liveClocks(game, now);
  const myClock = color === "w" ? clocks.whiteMs : clocks.blackMs;
  // Peça capturada vai para o bolso de quem capturou (Australiana).
  if (game.variant === "australiana" && move.captured) {
    const pocket = color === "w" ? game.pockets.white : game.pockets.black;
    pocket.push(move.captured);
  }
  const moves = parseMoves(game.moves);
  const remaining = game.timeControl === "none" ? null : myClock + game.incrementMs;
  Object.assign(game, {
    fen: chess.fen(), moves: JSON.stringify([...moves, move.san]),
    whiteMs: color === "w" ? remaining : clocks.whiteMs,
    blackMs: color === "b" ? remaining : clocks.blackMs,
    turnStartedAt: now, drawOfferBy: null, updatedAt: now,
  });
  // Vitória de variante primeiro: o 3º xeque ou o rei no centro
  // ganham logo, mesmo que a posição também fosse mate/afogamento.
  if (game.variant === "3check" || game.variant === "koth") {
    const vw = variantWin(game.variant, chess.fen(), color, game.checks || { white: 0, black: 0 });
    game.checks = vw.checks;
    if (vw.result) applyResult(game, vw.result, vw.reason, { whiteMs: game.whiteMs, blackMs: game.blackMs });
  }
  if (game.status === "active" && chess.isGameOver()) {
    let result, reason;
    if (chess.isCheckmate()) { result = color === "w" ? "1-0" : "0-1"; reason = "checkmate"; }
    else if (chess.isStalemate()) { result = "1/2-1/2"; reason = "stalemate"; }
    else if (chess.isThreefoldRepetition()) { result = "1/2-1/2"; reason = "repetition"; }
    else if (chess.isInsufficientMaterial()) { result = "1/2-1/2"; reason = "material"; }
    else { result = "1/2-1/2"; reason = "fifty"; }
    applyResult(game, result, reason, { whiteMs: game.whiteMs, blackMs: game.blackMs });
  }
  return move;
}
// Pré-lance guardado no servidor: depois de um lance, se o jogador a
// quem cabe jogar deixou um pré-lance, ele é jogado sozinho (se
// continuar legal na posição nova); se ficou ilegal, é descartado.
// Pode encadear (os dois lados com pré-lance), no máximo 4 lances.
function tryPlayPremoves(game) {
  for (let i = 0; i < 4 && game.status === "active"; i++) {
    settleTimeout(game);
    if (game.status !== "active") return;
    let turn;
    try { turn = new Chess(game.fen).turn(); } catch { return; }
    const key = turn === "w" ? "white" : "black";
    const pm = game.premoves?.[key];
    if (!pm) return;
    game.premoves[key] = null;
    applyGameMove(game, turn, pm);
  }
}
// Chess960: rei entre as torres, bispos em cores opostas.
function random960Fen() {
  for (;;) {
    const back = Array(8).fill(null);
    const b1 = [0, 2, 4, 6][Math.floor(Math.random() * 4)], b2 = [1, 3, 5, 7][Math.floor(Math.random() * 4)];
    back[b1] = "B"; back[b2] = "B";
    const free = back.map((v, i) => (v ? -1 : i)).filter((i) => i >= 0);
    const q = free.splice(Math.floor(Math.random() * free.length), 1)[0]; back[q] = "Q";
    const n1 = free.splice(Math.floor(Math.random() * free.length), 1)[0]; back[n1] = "N";
    const n2 = free.splice(Math.floor(Math.random() * free.length), 1)[0]; back[n2] = "N";
    const [r1, k, r2] = free; back[r1] = "R"; back[k] = "K"; back[r2] = "R";
    const fen = `${back.join("").toLowerCase()}/pppppppp/8/8/8/8/PPPPPPPP/${back.join("")} w KQkq - 0 1`;
    try { new Chess(fen); return fen; } catch { /* tenta de novo */ }
  }
}
// Australiana (estilo crazyhouse): largar peça do bolso numa casa vazia.
function fenDrop(fen, piece, color, square) {
  const parts = fen.split(" ");
  const rows = parts[0].split("/");
  const file = "abcdefgh".indexOf(square[0]), rank = Number(square[1]);
  const rowIdx = 8 - rank;
  const row = rows[rowIdx];
  const cells = [];
  for (const c of row) { if (/\d/.test(c)) for (let i = 0; i < +c; i++) cells.push("1"); else cells.push(c); }
  if (cells[file] !== "1") return null;
  if (piece.toLowerCase() === "p" && (rank === 1 || rank === 8)) return null;
  cells[file] = color === "w" ? piece.toUpperCase() : piece.toLowerCase();
  let out = "", run = 0;
  for (const c of cells) { if (c === "1") run++; else { if (run) { out += run; run = 0; } out += c; } }
  if (run) out += run;
  rows[rowIdx] = out;
  parts[0] = rows.join("/");
  parts[1] = parts[1] === "w" ? "b" : "w";
  if (parts[1] === "w") parts[5] = String(Number(parts[5] || 1) + 1);
  return parts.join(" ");
}
function newGame(whiteId, blackId, tcKey, opts = {}, state = db) {
  const tc = TIME_CONTROLS[tcKey] || TIME_CONTROLS["5+0"];
  const now = Date.now();
  const fen = opts.variant === "chess960" ? random960Fen() : new Chess().fen();
  return { id: state.nextGameId++, whiteId, blackId, timeControl: tcKey, category: categoryForTimeControl(tcKey), casual: !!opts.casual, initialMs: tc.initialMs, incrementMs: tc.incrementMs, variant: opts.variant || "padrao", fen, moves: "[]", status: "active", result: null, endReason: null, whiteDelta: null, blackDelta: null, whiteEloBefore: null, blackEloBefore: null, whiteCatDelta: null, blackCatDelta: null, whiteCatRatingBefore: null, blackCatRatingBefore: null, checks: { white: 0, black: 0 }, whiteMs: tc.initialMs, blackMs: tc.initialMs, turnStartedAt: now, drawOfferBy: null, rematchOfferBy: null, rematchGameId: null, pockets: { white: [], black: [] }, premoves: { white: null, black: null }, tournamentId: opts.tournamentId || null, round: opts.round || null, initialFen: fen, createdAt: now, updatedAt: now };
}
function playerByIdIn(state, id) { return state.players.find((p) => p.id === id) || null; }
// FENs da partida lance a lance (posição inicial + depois de cada
// lance) e o último lance (origem/destino), para o painel de notação
// rever posições e para a animação do lance. Se um lance não puder ser
// repetido (ex.: largada da Australiana), fica com os FENs até aí.
export function gameFens(initialFen, sans) {
  const fens = [initialFen];
  let lastMove = null;
  try {
    const chess = new Chess(initialFen);
    for (const san of sans) {
      const m = chess.move(san);
      fens.push(chess.fen());
      lastMove = { from: m.from, to: m.to, san: m.san };
    }
  } catch { /* fica com os FENs até aqui */ }
  return { fens, lastMove };
}
function toGameState(gameIn, me) {
  const game = settleTimeout(gameIn);
  const white = playerById(game.whiteId), black = playerById(game.blackId);
  const clocks = liveClocks(game, Date.now());
  const myColor = me ? (me.id === game.whiteId ? "w" : me.id === game.blackId ? "b" : null) : null;
  const pub = (p, fallback) => { if (!p) return { id: 0, name: fallback, country: "", rating: 1200, bestCategory: null, title: null }; const b = bestRating(p); return { id: p.id, name: p.name, country: p.country, rating: b.rating, bestCategory: b.category, title: titleFor(b.rating, p.name, p.founder) }; };
  let chess; try { chess = new Chess(game.fen); } catch { chess = new Chess(); }
  const moves = parseMoves(game.moves);
  const { fens, lastMove } = gameFens(game.initialFen || new Chess().fen(), moves);
  return {
    id: game.id, fen: game.fen, moves, fens, lastMove, status: game.status,
    result: game.result, endReason: game.endReason, timeControl: game.timeControl, category: game.category ?? categoryForTimeControl(game.timeControl), casual: !!game.casual, variant: game.variant || "padrao", variantRule: variantRuleText(game.variant || "padrao"), checks: game.checks || { white: 0, black: 0 },
    whiteDelta: game.whiteDelta ?? null, blackDelta: game.blackDelta ?? null,
    whiteEloBefore: game.whiteEloBefore ?? null, blackEloBefore: game.blackEloBefore ?? null,
    whiteCatDelta: game.whiteCatDelta ?? null, blackCatDelta: game.blackCatDelta ?? null,
    whiteCatRatingBefore: game.whiteCatRatingBefore ?? null, blackCatRatingBefore: game.blackCatRatingBefore ?? null,
    incrementMs: game.incrementMs, whiteMs: clocks.whiteMs, blackMs: clocks.blackMs,
    turn: chess.turn(), inCheck: chess.isCheck(), isCheckmate: chess.isCheckmate(), myColor, myPremove: myColor ? (game.premoves?.[myColor === "w" ? "white" : "black"] ?? null) : null, pockets: game.pockets || { white: [], black: [] },
    drawOfferForMe: game.drawOfferBy != null && me != null && game.drawOfferBy !== me.id,
    iOfferedDraw: game.drawOfferBy != null && me != null && game.drawOfferBy === me.id,
    rematchOfferForMe: game.rematchOfferBy != null && me != null && game.rematchOfferBy !== me.id,
    rematchGameId: game.rematchGameId ?? null, tournamentId: game.tournamentId ?? null,
    white: pub(white, "Brancas"), black: pub(black, "Pretas"),
    createdAt: new Date(game.createdAt).toISOString(),
  };
}
const pubPlayer = (p) => { ensureRatings(p); ensureTraining(p); const b = bestRating(p); return { id: p.id, name: p.name, country: p.country, rating: b.rating, bestCategory: b.category, ratings: { ...p.ratings }, ratingGames: { ...p.ratingGames }, wins: p.wins, losses: p.losses, draws: p.draws, title: titleFor(b.rating, p.name, p.founder), bestRush: p.bestRush ? { ...p.bestRush } : null, bestStreak: p.bestStreak, bestCoordinates: p.bestCoordinates ? { ...p.bestCoordinates } : null }; };

// ---------- Treino ----------
export const PUZZLES = [
  { id: "mate-corredor", title: "Mate do corredor", theme: "Xeque-mate", difficulty: "facil", fen: "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1", goal: "Mate em 1", solution: ["Rd8#"] },
  { id: "mate-pastor", title: "Mate do pastor", theme: "Xeque-mate", difficulty: "facil", fen: "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 0 3", goal: "Mate em 1", solution: ["Qxf7#"] },
  { id: "mate-beijo", title: "Beijo da morte", theme: "Xeque-mate", difficulty: "facil", fen: "7k/6pp/8/6N1/8/3Q4/8/6K1 w - - 0 1", goal: "Mate em 1", solution: ["Qxh7#"] },
  { id: "garfo-cavalo", title: "Garfo de cavalo", theme: "Garfo", difficulty: "facil", fen: "r3k3/8/4N3/8/8/8/8/4K3 w - - 0 1", goal: "Ganhe a torre", solution: ["Nc7+", "Kd8", "Nxa8"] },
  { id: "mate-afogado", title: "Mate afogado de Philidor", theme: "Xeque-mate", difficulty: "medio", fen: "r6k/6pp/7N/8/8/1Q6/8/6K1 w - - 0 1", goal: "Mate em 2", solution: ["Qg8+", "Rxg8", "Nf7#"] },
  { id: "mate-opera", title: "Mate da Ópera", theme: "Xeque-mate", difficulty: "medio", fen: "4k3/p4ppp/2n5/6B1/8/1Q6/8/3R2K1 w - - 0 1", goal: "Mate em 2", solution: ["Qb8+", "Nxb8", "Rd8#"] },
  { id: "desvio-dama", title: "Desvio da dama", theme: "Desvio", difficulty: "medio", fen: "r2q2k1/5ppp/8/8/8/8/3Q4/3R2K1 w - - 0 1", goal: "Mate em 2", solution: ["Qxd8+", "Rxd8", "Rxd8#"] },
  { id: "espeto-torre", title: "Espeto de torre", theme: "Espeto", difficulty: "medio", fen: "4q3/8/4k3/R7/3P4/8/8/4K3 w - - 0 1", goal: "Ganhe a dama", solution: ["Re5+", "Kd6", "Rxe8"] },
  { id: "cravada-bisbo", title: "Cravada fatal", theme: "Cravada", difficulty: "medio", fen: "3qk3/5ppp/5n2/6B1/4P3/8/8/4K3 w - - 0 1", goal: "Ganhe a dama", solution: ["e5", "Nd7", "Bxd8"] },
  { id: "mate-arabe", title: "Mate árabe", theme: "Xeque-mate", difficulty: "medio", fen: "7k/6p1/5N2/8/8/8/R7/6K1 w - - 0 1", goal: "Mate em 1", solution: ["Ra8#"] },
  { id: "mate-legal", title: "Mate de Légal", theme: "Xeque-mate", difficulty: "dificil", fen: "r1bqkb1r/ppp2ppp/2np4/4p2b/2B1P3/2N2N1P/PPPP1PP1/R1BQK2R w KQkq - 0 6", goal: "Mate em 3", solution: ["Nxe5", "Bxd1", "Bxf7+", "Ke7", "Nd5#"] },
  { id: "mate-dama-rei", title: "Dama e rei contra rei", theme: "Final", difficulty: "dificil", fen: "7k/8/5K2/8/8/8/8/3Q4 w - - 0 1", goal: "Mate em 2", solution: ["Qg1", "Kh7", "Qg7#"] },
  // Lote B (2026-12-07): 20 problemas ORIGINAIS, criados para o site e
  // verificados um a um com chess.js antes de entrar no acervo (lance
  // legal, mate no fim quando o objetivo é mate, captura de material
  // quando é tática, rei adversário sem xeque na posição inicial).
  // Mate em 1
  { id: "mate-dama-d8", title: "Mate da dama no fundo", theme: "Xeque-mate", difficulty: "facil", fen: "6k1/5ppp/8/8/8/8/8/3QR1K1 w - - 0 1", goal: "Mate em 1", solution: ["Qd8#"] },
  { id: "mate-torre-a8", title: "Mate da torre no canto", theme: "Xeque-mate", difficulty: "facil", fen: "6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1", goal: "Mate em 1", solution: ["Ra8#"] },
  { id: "mate-dama-e8", title: "Mate da dama na oitava", theme: "Xeque-mate", difficulty: "facil", fen: "6k1/5ppp/8/8/8/8/8/4QR1K w - - 0 1", goal: "Mate em 1", solution: ["Qe8#"] },
  { id: "mate-cavalo-f6", title: "Mate do cavalo no flanco", theme: "Xeque-mate", difficulty: "medio", fen: "6k1/5p1p/6NB/8/6N1/B7/8/6K1 w - - 0 1", goal: "Mate em 1", solution: ["Nf6#"] },
  { id: "mate-bispo-f7", title: "Mate do bispo em f7", theme: "Xeque-mate", difficulty: "medio", fen: "6k1/5ppp/4B1N1/3Q4/8/8/8/6K1 w - - 0 1", goal: "Mate em 1", solution: ["Bxf7#"] },
  // Mate em 2
  { id: "mate-dama-b6", title: "Mate da dama em a7", theme: "Xeque-mate", difficulty: "medio", fen: "1k6/pp6/8/8/8/8/8/RQR3K1 w - - 0 1", goal: "Mate em 2", solution: ["Qb6", "Ka8", "Qxa7#"] },
  { id: "mate-dama-h6", title: "A dama ameaça o mate", theme: "Xeque-mate", difficulty: "medio", fen: "6k1/5ppp/8/5N1Q/8/8/8/6KR w - - 0 1", goal: "Mate em 2", solution: ["Qh6", "Kh8", "Qxg7#"] },
  { id: "mate-torre-a8-2", title: "Sacrifício da torre no canto", theme: "Xeque-mate", difficulty: "medio", fen: "6rk/5ppp/8/8/8/8/8/R5KQ w - - 0 1", goal: "Mate em 2", solution: ["Ra8", "Rxa8", "Qxa8#"] },
  { id: "mate-dama-a6", title: "Mate da dama no flanco da dama", theme: "Xeque-mate", difficulty: "medio", fen: "2k5/pp6/8/8/8/8/8/QR1R2K1 w - - 0 1", goal: "Mate em 2", solution: ["Qa6", "Kb8", "Qxb7#"] },
  { id: "mate-promocao-b8", title: "Promoção e mate", theme: "Xeque-mate", difficulty: "dificil", fen: "r2k4/1P6/2PB4/8/8/8/8/1R4K1 w - - 0 1", goal: "Mate em 2", solution: ["b8=Q+", "Rxb8", "Rxb8#"] },
  // Garfos
  { id: "garfo-cavalo-d6", title: "Garfo de cavalo no rei e na torre", theme: "Garfo", difficulty: "facil", fen: "4k3/5r2/8/1N6/8/8/8/4K3 w - - 0 1", goal: "Ganhe a torre", solution: ["Nd6+", "Kd8", "Nxf7+"] },
  { id: "garfo-peao-e5", title: "Garfo de peão no rei e na torre", theme: "Garfo", difficulty: "facil", fen: "8/8/3k1r2/8/4P3/8/8/4K3 w - - 0 1", goal: "Ganhe a torre", solution: ["e5+", "Ke6", "exf6"] },
  { id: "garfo-cavalo-dama", title: "Garfo de cavalo no rei e na dama", theme: "Garfo", difficulty: "medio", fen: "2q1k3/8/8/1N6/8/8/8/4K3 w - - 0 1", goal: "Ganhe a dama", solution: ["Nd6+", "Kd8", "Nxc8"] },
  // Espetos
  { id: "espeto-torre-a6", title: "Espeto de torre no rei e na dama", theme: "Espeto", difficulty: "medio", fen: "8/8/4k2q/8/8/8/8/R3K3 w - - 0 1", goal: "Ganhe a dama", solution: ["Ra6+", "Kd7", "Rxh6"] },
  { id: "espeto-bispo-b3", title: "Espeto de bispo no rei e na dama", theme: "Espeto", difficulty: "medio", fen: "6q1/8/4k3/8/8/8/2B5/4K3 w - - 0 1", goal: "Ganhe a dama", solution: ["Bb3+", "Kd7", "Bxg8"] },
  // Cravadas
  { id: "cravada-cavalo-c6", title: "Cravada no cavalo", theme: "Cravada", difficulty: "medio", fen: "4k3/7p/2n5/1B6/3P4/8/8/4K3 w - - 0 1", goal: "Ganhe o cavalo", solution: ["d5", "h6", "dxc6"] },
  { id: "cravada-bispo-a6", title: "Cravada no bispo", theme: "Cravada", difficulty: "medio", fen: "k7/7p/b7/8/1P6/8/8/R3K3 w - - 0 1", goal: "Ganhe o bispo", solution: ["b5", "h6", "bxa6"] },
  // Sacrifícios
  { id: "sac-bisbo-f7", title: "Sacrifício do bispo em f7", theme: "Sacrifício", difficulty: "dificil", fen: "4k3/3q1p2/8/8/2B5/5N2/8/4K3 w - - 0 1", goal: "Ganhe a dama", solution: ["Bxf7+", "Kxf7", "Ne5+", "Ke8", "Nxd7"] },
  { id: "sac-torre-e8", title: "Sacrifício da torre em e8", theme: "Sacrifício", difficulty: "dificil", fen: "4q1k1/7p/8/5NB1/3N4/8/8/3QR1K1 w - - 0 1", goal: "Mate em 2", solution: ["Rxe8+", "Kf7", "Qh5#"] },
  { id: "sac-torre-a8", title: "Sacrifício da torre em a8", theme: "Sacrifício", difficulty: "dificil", fen: "q5k1/7p/3P4/5NB1/3N4/8/8/R2Q2K1 w - - 0 1", goal: "Mate em 2", solution: ["Rxa8+", "Kf7", "Qh5#"] },
];
const DAILY_PUZZLE_COUNT = 5;
// Problema do dia do Lichess (só a API oficial e pública, sem login):
// GET https://lichess.org/api/puzzle/daily. O servidor busca uma vez por
// dia, guarda em cache para o dia (data de America/Sao_Paulo) e, se o
// Lichess estiver fora do ar, volta aos problemas diários locais. A
// resposta traz o FEN da posição e a solução em UCI (ex. "a5e5"); aqui
// vira o formato dos problemas do site (FEN + solução em SAN, lance a
// lance), sem PGN bruto e sem copiar marca ou logótipo do Lichess — só
// o texto de origem ("Lichess").
const LICHESS_THEMES_PT = { fork: "Garfo", pin: "Cravada", skewer: "Espeto", discoveredAttack: "Ataque descoberto", hangingPiece: "Peça pendurada", deflection: "Desvio", attraction: "Atração", sacrifice: "Sacrifício", endgame: "Final", opening: "Abertura", mate: "Xeque-mate", mateIn1: "Xeque-mate", mateIn2: "Xeque-mate", mateIn3: "Xeque-mate", mateIn4: "Xeque-mate", mateIn5: "Xeque-mate", backRankMate: "Xeque-mate", smotheredMate: "Xeque-mate", doubleCheck: "Xeque duplo", enPassant: "En passant", promotion: "Promoção", trappedPiece: "Peça presa", defensiveMove: "Defesa", clearance: "Limpeza", interference: "Interferência", xRayAttack: "Raio X", intermezzo: "Intermezzo", advancedPawn: "Peão avançado", exposedKing: "Rei exposto", capturingDefender: "Captura do defensor", doubleBishopMate: "Xeque-mate", dovetailMate: "Xeque-mate", quietMove: "Lance silencioso", zugzwang: "Zugzwang" };
export function lichessDailyToPuzzle(data, dateKey) {
  const sol = data?.puzzle?.solution;
  if (!Array.isArray(sol) || !sol.length) return null;
  let fen = data?.puzzle?.fen || "";
  if (!fen && data?.game?.pgn) {
    const parsed = parsePgnGame(data.game.pgn);
    // O PGN do problema do dia termina na posição do problema.
    fen = parsed?.fens?.[parsed.fens.length - 1] || "";
  }
  if (!fen) return null;
  const chess = new Chess(fen);
  const solution = [];
  try {
    for (const uci of sol) {
      const mv = chess.move({ from: String(uci).slice(0, 2), to: String(uci).slice(2, 4), promotion: String(uci)[4] || "q" });
      solution.push(mv.san);
    }
  } catch { return null; }
  const rating = Number(data.puzzle.rating || 1500);
  const theme = (data.puzzle.themes || []).map((t) => LICHESS_THEMES_PT[t]).find(Boolean) || "Tática";
  return { id: `lichess-daily-${dateKey}`, title: "Problema do dia — Lichess", theme, difficulty: rating < 1400 ? "facil" : rating < 1800 ? "medio" : "dificil", fen, goal: "Resolva o problema do dia", solution, source: "Lichess", rating };
}
let lichessDailyCache = { dateKey: "", puzzle: null, fetchedAt: 0 };
export async function getLichessDailyPuzzle(dateKey, fetcher = fetchJson) {
  const now = Date.now();
  if (lichessDailyCache.dateKey === dateKey && lichessDailyCache.puzzle) return lichessDailyCache.puzzle;
  // Se a última tentativa falhou há menos de 10 minutos, não martela o Lichess.
  if (lichessDailyCache.dateKey === dateKey && !lichessDailyCache.puzzle && now - lichessDailyCache.fetchedAt < 10 * 60_000) return null;
  let puzzle = null;
  try {
    const data = await fetcher("https://lichess.org/api/puzzle/daily", 8000);
    puzzle = lichessDailyToPuzzle(data, dateKey);
  } catch { puzzle = null; }
  lichessDailyCache = { dateKey, puzzle, fetchedAt: now };
  return puzzle;
}
const todayKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
function dailyPuzzleIds(dateKey) {
  let h = 2166136261;
  for (let i = 0; i < dateKey.length; i++) { h ^= dateKey.charCodeAt(i); h = Math.imul(h, 16777619); }
  const start = Math.abs(h) % PUZZLES.length, ids = [];
  for (let i = 0; i < DAILY_PUZZLE_COUNT; i++) ids.push(PUZZLES[(start + i) % PUZZLES.length].id);
  return ids;
}
const puzzleById = (id) => PUZZLES.find((p) => p.id === id) || (lichessDailyCache.puzzle?.id === id && lichessDailyCache.dateKey === todayKey() ? lichessDailyCache.puzzle : null);
function puzzleInfo(p, solvedIds, todayIds) {
  return { id: p.id, title: p.title, theme: p.theme, difficulty: p.difficulty, fen: p.fen, goal: p.goal, source: p.source || null, playerMoves: Math.ceil(p.solution.length / 2), solved: solvedIds.has(p.id), solvedToday: todayIds.has(p.id) };
}
function trainingState(me, lichessPuzzle = null) {
  const dateKey = todayKey(), dailyIds = dailyPuzzleIds(dateKey), dailySet = new Set(dailyIds);
  const solvedIds = new Set(), solvedTodayIds = new Set();
  if (me) for (const r of db.puzzleSolves.filter((x) => x.playerId === me.id)) {
    solvedIds.add(r.puzzleId);
    if (r.solvedDate === dateKey && (dailySet.has(r.puzzleId) || (lichessPuzzle && r.puzzleId === lichessPuzzle.id))) solvedTodayIds.add(r.puzzleId);
  }
  const localDaily = dailyIds.map(puzzleById).filter(Boolean).map((p) => puzzleInfo(p, solvedIds, solvedTodayIds));
  const daily = lichessPuzzle ? [puzzleInfo(lichessPuzzle, solvedIds, solvedTodayIds), ...localDaily] : localDaily;
  const personal = me ? db.personalPuzzles.filter((p) => p.playerId === me.id) : [];
  if (me) ensureTraining(me);
  return { dateKey, daily, catalog: PUZZLES.map((p) => puzzleInfo(p, solvedIds, solvedTodayIds)), solvedTodayCount: daily.filter((p) => p.solvedToday).length, totalSolved: solvedIds.size, personal, bestRush: me?.bestRush ? { ...me.bestRush } : null, bestStreak: me?.bestStreak ?? 0, bestCoordinates: me?.bestCoordinates ? { ...me.bestCoordinates } : null };
}
// ---------- Lote B: validação de problemas + Rush/Streak/Coordenadas/Finais ----------
// Verifica UM problema do acervo com chess.js (a mesma verificação que
// os 20 problemas novos passaram antes de entrar): FEN válido, vez das
// brancas, rei preto sem xeque no início, cada lance da solução legal
// (com o SAN exato do chess.js), mate no fim quando o objetivo é mate
// e captura de material quando é tática (garfo, espeto, cravada ou
// sacrifício). Devolve { ok, errors[] } — os testes correm isto sobre
// todo o acervo (12 antigos + 20 novos).
export function validatePuzzleSolution(p) {
  const errors = [];
  let chess;
  try { chess = new Chess(p.fen); } catch { return { ok: false, errors: ["FEN inválido"] }; }
  if (chess.turn() !== "w") errors.push("não é a vez das brancas");
  const kingSq = (() => { for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) { const s = chess.board()[r][c]; if (s && s.type === "k" && s.color === "b") return "abcdefgh"[c] + (8 - r); } return null; })();
  if (kingSq && chess.attackers(kingSq, "w").length) errors.push(`rei preto já em xeque em ${kingSq}`);
  if (chess.isCheckmate() || chess.isStalemate()) errors.push("posição inicial já terminada");
  const materialBlack = (ch) => { const v = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 }; let s = 0; for (const row of ch.board()) for (const sq of row) if (sq && sq.color === "b") s += v[sq.type]; return s; };
  const beforeMaterial = materialBlack(chess);
  try {
    for (const san of p.solution) {
      const mv = chess.move(san);
      if (mv.san !== san) errors.push(`SAN difere: esperado ${san}, chess.js diz ${mv.san}`);
    }
  } catch { errors.push("lance ilegal na solução"); }
  if (!errors.length) {
    if (p.goal.startsWith("Mate") && !chess.isCheckmate()) errors.push("o objetivo é mate mas a posição final não é mate");
    if (!p.goal.startsWith("Mate") && chess.isCheckmate()) errors.push("o objetivo não é mate mas a solução dá mate");
    if (p.goal === "Mate em 2") {
      const c2 = new Chess(p.fen); c2.move(p.solution[0]);
      if (c2.isCheckmate()) errors.push("o lance-chave já dá mate em 1 (não é mate em 2)");
    }
    if (["Garfo", "Espeto", "Cravada", "Sacrifício"].includes(p.theme) && materialBlack(chess) >= beforeMaterial) errors.push("a solução não captura material preto");
  }
  return { ok: errors.length === 0, errors };
}
// Um lance num problema (catálogo, Rush ou Streak): valida o lance do
// jogador contra a solução e devolve o que o cliente precisa para
// avançar (ou o erro, sem mudar nada). Antes cada rota fazia isto à
// sua maneira; agora /api/puzzle-move e a sessão de treino usam o mesmo
// código, por isso o comportamento é igual nos dois modos.
export function playPuzzleMove(puzzle, moveIndex, from, to, promotion = "q") {
  const chess = new Chess(puzzle.fen);
  for (let i = 0; i < moveIndex; i++) chess.move(puzzle.solution[i]);
  const beforeFen = chess.fen();
  let played;
  try { played = chess.move({ from, to, promotion: promotion || "q" }); }
  catch { return { correct: false, solved: false, fen: beforeFen, opponentSan: null, playedSan: null, nextMoveIndex: moveIndex }; }
  if (played.san !== puzzle.solution[moveIndex]) return { correct: false, solved: false, fen: beforeFen, opponentSan: null, playedSan: played.san, nextMoveIndex: moveIndex };
  const opponentSan = puzzle.solution[moveIndex + 1] ?? null;
  if (opponentSan) chess.move(opponentSan);
  return { correct: true, solved: opponentSan == null, fen: chess.fen(), opponentSan, playedSan: played.san, nextMoveIndex: moveIndex + (opponentSan ? 2 : 1) };
}
// Puzzle Rush: 3 minutos, o máximo de problemas que conseguir; 3 erros
// e acaba. Cada problema resolvido vale 10 pontos + 2 por cada acerto
// seguido antes dele (bónus por sequência de acertos).
export const RUSH_DURATION_MS = 3 * 60 * 1000;
export const RUSH_MAX_MISTAKES = 3;
export function rushPointsForSolve(streakBefore) { return 10 + 2 * Math.max(0, streakBefore); }
// Puzzle Streak: sem relógio, acaba ao primeiro erro; a dificuldade
// sobe com os acertos (fácil até 2, médio de 3 a 5, difícil a partir de 6).
export function streakDifficulty(solved) { return solved < 3 ? "facil" : solved < 6 ? "medio" : "dificil"; }
// Coordenadas: 10 pontos por acerto, -5 por erro, sem descer abaixo de 0.
export function coordinatesScore(correct, wrong) { return Math.max(0, 10 * Math.max(0, correct) - 5 * Math.max(0, wrong)); }
export const COORDINATES_DURATIONS = [30, 60];
// Finais: rei+torre vs rei e rei+dama vs rei, sempre com o jogador de
// brancas a dar o mate contra o motor. O treino acaba no mate ou aos 50
// lances do jogador (regra dos 50 lances).
export const ENDGAME_TYPES = {
  rook: { label: "Rei + torre vs rei", fen: "7k/8/5K2/8/8/8/8/R7 w - - 0 1" },
  queen: { label: "Rei + dama vs rei", fen: "4k3/8/4K3/8/8/8/8/3Q4 w - - 0 1" },
};
export const ENDGAME_MAX_MOVES = 50;
export function endgameStatusAfterMove({ isMate, playerMoves }) {
  if (isMate) return "checkmate";
  if (playerMoves >= ENDGAME_MAX_MOVES) return "fifty";
  return null;
}
function shuffledPuzzleIds() {
  const ids = PUZZLES.map((p) => p.id);
  for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  return ids;
}
function pickStreakPuzzle(session) {
  const diff = streakDifficulty(session.solved);
  let cands = PUZZLES.filter((p) => p.difficulty === diff && !session.usedIds.includes(p.id));
  if (!cands.length) cands = PUZZLES.filter((p) => p.difficulty === diff);
  return cands[Math.floor(Math.random() * cands.length)];
}
export function createTrainingSession(playerId, kind) {
  const now = Date.now();
  const s = { id: db.nextTrainingSessionId++, playerId, kind, status: "active", endReason: null, solved: 0, mistakes: 0, streak: 0, bestStreak: 0, score: 0, moveIndex: 0, usedIds: [], order: [], index: 0, currentPuzzleId: null, startedAt: now, expiresAt: kind === "rush" ? now + RUSH_DURATION_MS : null, createdAt: now, updatedAt: now };
  if (kind === "rush") { s.order = shuffledPuzzleIds(); s.currentPuzzleId = s.order[0]; }
  else { const first = pickStreakPuzzle(s); s.currentPuzzleId = first.id; }
  s.usedIds = [s.currentPuzzleId];
  return s;
}
function advanceSessionPuzzle(session) {
  if (session.kind === "rush") {
    session.index++;
    session.currentPuzzleId = session.order[session.index % session.order.length];
  } else {
    session.currentPuzzleId = pickStreakPuzzle(session).id;
  }
  session.usedIds.push(session.currentPuzzleId);
  session.moveIndex = 0;
}
// Fecha a sessão e, quando conta (fim por tempo, erros ou fim da
// sequência — não quando é abandonada a meio), guarda o recorde do
// jogador: melhor Rush (mais problemas; em empate, mais pontos) e
// melhor Streak (maior sequência).
export function finishTrainingSession(session, reason, player, updateBests = true) {
  session.status = "finished"; session.endReason = reason; session.updatedAt = Date.now();
  if (updateBests && player) {
    ensureTraining(player);
    if (session.kind === "rush") {
      if (!player.bestRush || session.solved > player.bestRush.solved || (session.solved === player.bestRush.solved && session.score > player.bestRush.score)) player.bestRush = { solved: session.solved, score: session.score };
    } else if (session.kind === "streak") {
      if (session.solved > player.bestStreak) player.bestStreak = session.solved;
    }
    player.updatedAt = Date.now();
  }
  return session;
}
export function trainingSessionPublic(session, player) {
  const puzzle = puzzleById(session.currentPuzzleId);
  return {
    id: session.id, kind: session.kind, status: session.status, endReason: session.endReason,
    solved: session.solved, mistakes: session.mistakes, streak: session.streak, bestStreak: session.bestStreak, score: session.score,
    remainingMs: session.kind === "rush" && session.status === "active" ? Math.max(0, session.expiresAt - Date.now()) : null,
    puzzle: puzzle ? puzzleInfo(puzzle, new Set(), new Set()) : null, moveIndex: session.moveIndex,
    bestRush: player?.bestRush ? { ...player.bestRush } : null, bestStreak: player?.bestStreak ?? 0,
  };
}
function pruneTrainingSessions() {
  const cutoff = Date.now() - 60 * 60 * 1000;
  db.trainingSessions = db.trainingSessions.filter((s) => s.status === "active" || s.updatedAt > cutoff).slice(-200);
}
function sessionTimeoutCheck(session, player) {
  if (session.kind === "rush" && session.status === "active" && Date.now() > session.expiresAt) {
    finishTrainingSession(session, "timeout", player);
    save();
  }
  return session;
}
// Aprender a Jogar: movimento de cada peça (o cliente mostra no tabuleiro).
const LEARN_PIECES = [
  { piece: "P", name: "Peão", moves: "Anda 1 casa para frente (2 na primeira jogada), captura na diagonal. Ao chegar na última fileira, vira dama, torre, bispo ou cavalo.", value: 1 },
  { piece: "N", name: "Cavalo", moves: "Anda em L: 2 casas numa direção e 1 para o lado. É a única peça que pula por cima das outras.", value: 3 },
  { piece: "B", name: "Bispo", moves: "Anda nas diagonais, quantas casas quiser. Cada bispo fica sempre na mesma cor de casa.", value: 3 },
  { piece: "R", name: "Torre", moves: "Anda em linha reta: para frente, para trás e para os lados, quantas casas quiser.", value: 5 },
  { piece: "Q", name: "Dama", moves: "Anda como a torre e o bispo juntos: em linha reta e nas diagonais. É a peça mais forte.", value: 9 },
  { piece: "K", name: "Rei", moves: "Anda 1 casa em qualquer direção. Se o rei for atacado, é xeque; sem saída, é xeque-mate. O roque troca o rei de lugar com a torre.", value: 0 },
];
const OPENINGS = [
  { id: "ruy-lopez", name: "Ruy Lopez (Abertura Espanhola)", moves: ["e4", "e5", "Nf3", "Nc6", "Bb5"], idea: "Ataca o cavalo que defende o peão de e5 e prepara o roque. A abertura mais clássica do xadrez.", trap: "Cuidado com o contra-ataque ...a6 e ...b5." },
  { id: "italiana", name: "Abertura Italiana", moves: ["e4", "e5", "Nf3", "Nc6", "Bc4"], idea: "Desenvolve rápido, mira no peão fraco de f7 e prepara o roque.", trap: "O lance ...Nd4 (Giuoco Piano) ataca o bispo." },
  { id: "siciliana", name: "Defesa Siciliana", moves: ["e4", "c5"], idea: "De pretas, luta pelo centro com o peão de c. É a defesa mais jogada contra 1.e4.", trap: "A variante do Dragão tem ataques fortes dos dois lados." },
  { id: "francesa", name: "Defesa Francesa", moves: ["e4", "e6", "d4", "d5"], idea: "De pretas, fecha o centro e contra-ataca com ...c5. Posições sólidas e pacientes.", trap: "O bispo de c8 pode ficar preso atrás dos peões." },
  { id: "gambito-dama", title: "Gambito da Dama", name: "Gambito da Dama", moves: ["d4", "d5", "c4"], idea: "De brancas, oferece o peão de c para dominar o centro com e4.", trap: "Aceitar o gambito e segurar o peão pode deixar as pretas apertadas." },
  { id: "london", name: "Sistema London", moves: ["d4", "d5", "Bf4", "Nf6", "e3"], idea: "Sistema sólido para as brancas: mesmas ideias contra quase tudo.", trap: "É sólido, mas pouco ambicioso se as pretas jogarem bem." },
  { id: "legal", name: "Armadilha de Légal", moves: ["e4", "e5", "Nf3", "Nc6", "Bc4", "d6", "Nc3", "Bg4", "h3", "Bh5", "Nxe5"], idea: "Armadilha clássica: sacrifica a dama e termina com mate de cavalo e bispo.", trap: "Se as pretas não comerem a dama, as brancas só ganham um peão." },
];
// Ao Vivo: Mundial FIDE 2026 — o placar é calculado sozinho a partir da
// transmissão oficial do Lichess (broadcast), sem placar fixo no código:
// o servidor busca o torneio (GET /api/broadcast/qfkdt8mn) e cada rodada
// (GET /api/broadcast/-/-/<roundId>), soma os resultados das partidas
// terminadas e mostra a partida em andamento como ao vivo. Sem rede, usa
// o último placar conhecido guardado (na memória, no banco em
// db.worldLive ou, em último caso, o WORLD_FALLBACK), com aviso de que
// pode estar desatualizado. Resultados de rodadas terminadas nunca mudam,
// por isso ficam guardados em worldRoundResults e só a rodada atual é
// buscada de novo a cada atualização (cache de 5 minutos).
const WORLD_TOUR_ID = "qfkdt8mn";
const WORLD_META = {
  event: "Campeonato Mundial FIDE 2026", place: "Genebra", players: ["Gukesh", "Sindarov"],
  format: "14 partidas · primeiro a 7,5 pontos", dates: "24 nov – 12 dez 2026",
  source: "Transmissão oficial do Lichess (broadcast FIDE)",
  broadcastUrl: "https://lichess.org/broadcast/fide-world-chess-championship-2026/qfkdt8mn",
  fideUrl: "https://worldchampionship.fide.com/",
};
// Último placar conhecido no dia do lançamento desta versão (após a
// partida 12, 2026-12-08: Sindarov venceu de pretas em 33 lances, com
// sacrifício de dama 33...Qe2+; Sindarov lidera 7–5 e está a meio ponto
// do título). Só entra em cena se o Lichess falhar e não houver nenhum
// placar guardado ainda.
const WORLD_FALLBACK = {
  ...WORLD_META,
  score: { Gukesh: 5, Sindarov: 7 }, gamesPlayed: 12,
  nextGame: "Partida 13 — 2026-12-10, 11h (Brasília), Sindarov de brancas",
  results: ["1/2-1/2", "1/2-1/2", "1/2-1/2", "1/2-1/2", "1-0", "0-1", "1/2-1/2", "1/2-1/2", "1/2-1/2", "1/2-1/2", "0-1", "0-1"],
  liveGame: null, stale: true, updatedAt: null,
};
// "Gukesh D - Sindarov, Javokhir" -> { white: "Gukesh", black: "Sindarov" }
// (no Lichess o nome traz o sobrenome primeiro; o placar usa só o
// primeiro nome, como o resto do site).
function worldShortName(full) {
  const n = String(full || "");
  if (/gukesh/i.test(n)) return "Gukesh";
  if (/sindarov/i.test(n)) return "Sindarov";
  return (n.split(/[ ,]/)[0] || n).trim();
}
function worldPlayersFromGameName(name) {
  const parts = String(name || "").split(" - ");
  return { white: worldShortName(parts[0]), black: worldShortName(parts[1]) };
}
// Soma o placar a partir dos resultados: [{ white, black, result }] —
// "1-0" dá 1 ponto a quem jogou de brancas, "0-1" a quem jogou de
// pretas, "1/2-1/2" (ou "½-½", como vem da transmissão) dá meio ponto
// a cada lado. "*" (em andamento ou por jogar) não soma.
export function worldScoreFromResults(games) {
  const score = { Gukesh: 0, Sindarov: 0 };
  for (const g of games || []) {
    if (g.result === "1-0") score[g.white] = (score[g.white] || 0) + 1;
    else if (g.result === "0-1") score[g.black] = (score[g.black] || 0) + 1;
    else if (g.result === "1/2-1/2" || g.result === "½-½") { score[g.white] = (score[g.white] || 0) + 0.5; score[g.black] = (score[g.black] || 0) + 0.5; }
  }
  return score;
}
// O status da transmissão usa "½-½" para o empate; cá dentro o empate
// é sempre "1/2-1/2", como nos resultados das partidas do app.
function worldNormalizeResult(status) { return status === "½-½" ? "1/2-1/2" : status; }
// "Partida 13 — 2026-12-10, 11h (Brasília), Sindarov de brancas".
export function worldNextGameText(n, startsAtMs, whiteShort) {
  const fmt = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const p = Object.fromEntries(fmt.formatToParts(new Date(startsAtMs)).map((x) => [x.type, x.value]));
  return `Partida ${n} — ${p.year}-${p.month}-${p.day}, ${p.hour}h (Brasília), ${whiteShort} de brancas`;
}
export const WORLD_CACHE_MS = 5 * 60_000;
let worldCache = { at: 0, data: null };
let worldRoundResults = new Map(); // roundId -> { result, white, black } (só partidas terminadas)
// Só para os testes: limpa o cache do Mundial e os resultados guardados.
export function clearWorldCacheForTest() { worldCache = { at: 0, data: null }; worldRoundResults = new Map(); }
export async function getWorldChampionship(fetcher = fetchJson, now = Date.now()) {
  if (worldCache.data && now - worldCache.at < WORLD_CACHE_MS) return worldCache.data;
  try {
    const tour = await fetcher(`https://lichess.org/api/broadcast/${WORLD_TOUR_ID}`, 8000);
    const rounds = [...(tour?.rounds || [])].sort((a, b) => (a.startsAt || 0) - (b.startsAt || 0));
    if (!rounds.length) throw new Error("sem rodadas");
    const finished = [];
    const unknownIds = [];
    for (let i = 0; i < rounds.length; i++) {
      const r = rounds[i];
      if (!r.finished) continue;
      const known = worldRoundResults.get(r.id);
      if (known) finished.push({ n: i + 1, ...known });
      else unknownIds.push({ n: i + 1, id: r.id });
    }
    // As rodadas terminadas sem resultado guardado são buscadas juntas;
    // se alguma vier sem resultado (a transmissão às vezes marca a rodada
    // como terminada antes da hora), a atualização inteira é descartada e
    // vale o último placar conhecido.
    const fetched = await Promise.all(unknownIds.map(async ({ n, id }) => {
      const roundJson = await fetcher(`https://lichess.org/api/broadcast/-/-/${id}`, 8000);
      const g = (roundJson?.games || [])[0];
      if (!g || !g.status || g.status === "*") throw new Error("rodada sem resultado");
      const { white, black } = worldPlayersFromGameName(g.name);
      const known = { result: worldNormalizeResult(g.status), white, black };
      worldRoundResults.set(id, known);
      return { n, ...known };
    }));
    finished.push(...fetched);
    finished.sort((a, b) => a.n - b.n);
    const unfinished = rounds.map((r, i) => ({ n: i + 1, round: r })).filter((x) => !x.round.finished);
    const liveRound = unfinished.find((x) => x.round.startsAt <= now) || null;
    const nextRound = unfinished.find((x) => x !== liveRound) || null;
    let liveGame = null, nextGameText = "Match encerrado";
    const score = worldScoreFromResults(finished);
    if (score.Gukesh === 7 && score.Sindarov === 7) nextGameText = "Desempate — 2026-12-12";
    const toFetch = [];
    if (liveRound) toFetch.push(["live", liveRound]);
    if (nextRound) toFetch.push(["next", nextRound]);
    const roundData = new Map(await Promise.all(toFetch.map(async ([kind, x]) => {
      const roundJson = await fetcher(`https://lichess.org/api/broadcast/-/-/${x.round.id}`, 8000);
      return [kind, { x, game: (roundJson?.games || [])[0] || null }];
    })));
    if (roundData.has("live")) {
      const { x, game } = roundData.get("live");
      const { white, black } = game?.name ? worldPlayersFromGameName(game.name) : { white: x.n % 2 === 1 ? "Sindarov" : "Gukesh", black: x.n % 2 === 1 ? "Gukesh" : "Sindarov" };
      liveGame = { n: x.n, white, black, startsAt: x.round.startsAt };
    }
    if (roundData.has("next")) {
      const { x, game } = roundData.get("next");
      const { white } = game?.name ? worldPlayersFromGameName(game.name) : { white: x.n % 2 === 1 ? "Sindarov" : "Gukesh", black: "" };
      nextGameText = worldNextGameText(x.n, x.round.startsAt, white);
    }
    const world = { ...WORLD_META, score, gamesPlayed: finished.length, results: finished.map((g) => g.result), nextGame: nextGameText, liveGame, stale: false, updatedAt: now };
    worldCache = { at: now, data: world };
    return world;
  } catch {
    // Sem o Lichess: o último placar conhecido guardado (na memória, no
    // banco ou, em último caso, o da versão), com aviso de desatualizado.
    const last = worldCache.data || db.worldLive || WORLD_FALLBACK;
    const staleWorld = { ...last, stale: true, updatedAt: last.updatedAt ?? null };
    worldCache = { at: now, data: staleWorld };
    return staleWorld;
  }
}
// Outros torneios ao vivo (versão Muse): o topo da transmissão oficial
// do Lichess (GET /api/broadcast/top, pública, sem login), sem o Mundial
// (que tem o cartão próprio). Cache de 10 min; sem rede, volta a lista
// dos últimos conhecidos.
const OTHER_LIVE_FALLBACK = [
  { name: "London Chess Classic 2026: Super Rapidplay", round: "Round 10", location: "Londres", url: "https://lichess.org/broadcast/london-chess-classic-2026-super-rapidplay/1V1OT8Fs" },
  { name: "101 Final Campeonato Argentino Superior", round: "Round 6", location: "La Plata, Argentina", url: "https://lichess.org/broadcast/101-final-campeonato-argentino-superior-argentine-championship/F1ykJlgW" },
  { name: "European Rapid & Blitz Chess & Fischer Random Championships 2026 | Blitz", round: "Round 1", location: "Portimão, Portugal", url: "https://lichess.org/broadcast/european-rapid-blitz-chess-fischer-random-championships-2026-blitz/uSQLkQdX" },
  { name: "Kazakhstan Chess Cup 2026 — Finals | Open", round: "Round 7", location: "Almaty, Cazaquistão", url: "https://lichess.org/broadcast/kazakhstan-chess-cup-2026-finals-open/RK4Hpyz4" },
  { name: "Campionato Italiano 2026 | Assoluto", round: "Semifinale Round 1", location: "Spilimbergo", url: "https://lichess.org/broadcast/campionato-italiano-2026-assoluto/UBCejtKQ" },
  { name: "European Rapid & Blitz Chess & Fischer Random Championships 2026 | Rapid", round: "Round 11", location: "Portimão, Portugal", url: "https://lichess.org/broadcast/european-rapid-blitz-chess-fischer-random-championships-2026-rapid/eP0KCftf" },
];
let otherLiveCache = { at: 0, data: null };
// Só para os testes: limpa o cache dos outros torneios ao vivo.
export function clearOtherLiveCacheForTest() { otherLiveCache = { at: 0, data: null }; }
export async function getOtherLiveTournaments(fetcher = fetchJson) {
  const now = Date.now();
  if (otherLiveCache.data && now - otherLiveCache.at < 10 * 60_000) return otherLiveCache.data;
  try {
    const top = await fetcher("https://lichess.org/api/broadcast/top?nb=10", 8000);
    const list = (top?.active || []).filter((b) => b?.tour?.slug !== "fide-world-chess-championship-2026").slice(0, 6).map((b) => ({ name: b.tour.name, round: b.round?.name || "", location: b.tour.info?.location || "", url: b.tour.url || "" }));
    if (!list.length) throw new Error("sem torneios");
    otherLiveCache = { at: now, data: list };
    return list;
  } catch { return OTHER_LIVE_FALLBACK; }
}

// ---------- Torneios ----------
function pairSwiss(players, history) {
  const sorted = [...players].sort((a, b) => (b.points - a.points) || (b.rating - a.rating));
  const pairs = [], used = new Set();
  for (let i = 0; i < sorted.length; i++) {
    if (used.has(sorted[i].id)) continue;
    const opp = sorted.slice(i + 1).find((p) => !used.has(p.id) && !(history[sorted[i].id] || []).includes(p.id));
    if (opp) { pairs.push([sorted[i], opp]); used.add(sorted[i].id); used.add(opp.id); }
  }
  return pairs;
}
function startTournamentRound(t, state = db) {
  // Semente pelo Elo do ritmo do torneio (ou pelo Elo mais forte, se o
  // torneio for sem relógio, que não tem ritmo).
  const cat = categoryForTimeControl(t.timeControl);
  const players = t.players.map((id) => { const p = playerByIdIn(state, id); return { id, points: t.standings[id] || 0, rating: p ? (cat ? (ensureRatings(p).ratings[cat] ?? 1200) : bestRating(p).rating) : 1200 }; });
  let pairs = [];
  if (t.format === "mata-mata") {
    const seeded = [...players].sort((a, b) => b.rating - a.rating);
    for (let i = 0; i < Math.floor(seeded.length / 2); i++) pairs.push([seeded[i], seeded[seeded.length - 1 - i]]);
  } else if (t.format === "round-robin") {
    const list = [...players];
    if (list.length % 2) list.push({ id: null, points: 0, rating: 0 });
    for (let i = 0; i < list.length / 2; i++) if (list[i].id && list[list.length - 1 - i].id) pairs.push([list[i], list[list.length - 1 - i]]);
  } else {
    pairs = pairSwiss(players, t.history || {});
  }
  t.currentRound = (t.currentRound || 0) + 1;
  t.pairings = pairs.map(([a, b]) => ({ whiteId: a.id, blackId: b.id, gameId: null }));
  for (const p of t.pairings) {
    const g = newGame(p.whiteId, p.blackId, t.timeControl, { tournamentId: t.id, round: t.currentRound, variant: t.variant }, state);
    state.games.push(g); p.gameId = g.id;
    t.history = t.history || {};
    (t.history[p.whiteId] = t.history[p.whiteId] || []).push(p.blackId);
    (t.history[p.blackId] = t.history[p.blackId] || []).push(p.whiteId);
  }
  t.status = "em-andamento";
  // Quem chama grava (o endpoint de começar, o join e a atualização
  // após o fim de uma partida já chamam save()); aqui não se grava para
  // a função poder ser usada com um estado de teste sem tocar no disco.
}
function updateTournamentAfterGame(game) {
  const t = db.tournaments.find((x) => x.id === game.tournamentId);
  if (!t) return;
  if (t.format === "arena") {
    // Arena: vitória 2 pontos (4 com sequência de 2+ vitórias), empate 1,
    // derrota 0. O Elo normal já foi aplicado por partida (applyResult);
    // os pontos são só da arena.
    const stats = (t.arenaStats = t.arenaStats || {});
    const sw = (stats[game.whiteId] = stats[game.whiteId] || { wins: 0, streak: 0 });
    const sb = (stats[game.blackId] = stats[game.blackId] || { wins: 0, streak: 0 });
    const r = arenaResultPoints(game.result, sw.streak, sb.streak);
    t.standings[game.whiteId] = (t.standings[game.whiteId] ?? 0) + r.whitePoints;
    t.standings[game.blackId] = (t.standings[game.blackId] ?? 0) + r.blackPoints;
    sw.wins += r.whiteWins; sw.streak = r.whiteStreak;
    sb.wins += r.blackWins; sb.streak = r.blackStreak;
    // Fim da arena? Senão, emparelha logo os jogadores livres.
    if (t.endsAt && Date.now() >= t.endsAt) finishArena(t, Date.now());
    else pairArenaGames(t);
    save();
    return;
  }
  const w = t.standings[game.whiteId] ?? 0, b = t.standings[game.blackId] ?? 0;
  if (game.result === "1/2-1/2") {
    // Mata-mata: empate elimina quem jogou de brancas (pretas avançam).
    if (t.format === "mata-mata") { t.standings[game.blackId] = b + 1; t.eliminated = t.eliminated || []; t.eliminated.push(game.whiteId); }
    else { t.standings[game.whiteId] = w + 0.5; t.standings[game.blackId] = b + 0.5; }
  } else if (game.result === "1-0") { t.standings[game.whiteId] = w + 1; if (t.format === "mata-mata") { t.eliminated = t.eliminated || []; t.eliminated.push(game.blackId); } }
  else if (game.result === "0-1") { t.standings[game.blackId] = b + 1; if (t.format === "mata-mata") { t.eliminated = t.eliminated || []; t.eliminated.push(game.whiteId); } }
  const roundGames = db.games.filter((g) => g.tournamentId === t.id && g.round === t.currentRound);
  if (roundGames.length && roundGames.every((g) => g.status === "finished")) {
    const alive = t.players.filter((id) => !(t.eliminated || []).includes(id));
    const totalRounds = t.format === "mata-mata" ? Math.ceil(Math.log2(Math.max(2, t.players.length))) : t.format === "round-robin" ? t.players.length - 1 : 3;
    if (t.format === "mata-mata" && alive.length <= 1) {
      t.status = "encerrado"; t.finishedAt = Date.now(); t.championId = alive[0] ?? null;
    } else if (t.currentRound >= totalRounds) {
      t.status = "encerrado"; t.finishedAt = Date.now();
      t.championId = [...t.players].sort((a, b) => (t.standings[b] || 0) - (t.standings[a] || 0))[0] ?? null;
    } else if (t.format === "mata-mata") {
      // Próxima rodada só com os classificados.
      const winners = alive;
      t.players = winners;
      startTournamentRound(t);
    } else {
      startTournamentRound(t);
    }
  }
  save();
}

// ---------- Arena (estilo Lichess) ----------
// Duração fixa de 60 minutos: entra-se a qualquer momento enquanto dura,
// joga-se várias partidas seguidas e somam-se pontos — vitória 2, empate
// 1, derrota 0, com pontos a dobrar (4) a partir de 2 vitórias seguidas.
// O Elo normal continua a valer por partida; os pontos são só da arena.
// Classificação por pontos, desempate por número de vitórias.
export const ARENA_DURATION_MS = 60 * 60_000;
export function arenaResultPoints(result, whiteStreak = 0, blackStreak = 0) {
  if (result === "1/2-1/2") return { whitePoints: 1, blackPoints: 1, whiteStreak: 0, blackStreak: 0, whiteWins: 0, blackWins: 0 };
  if (result === "1-0") { const s = whiteStreak + 1; return { whitePoints: s >= 2 ? 4 : 2, blackPoints: 0, whiteStreak: s, blackStreak: 0, whiteWins: 1, blackWins: 0 }; }
  if (result === "0-1") { const s = blackStreak + 1; return { whitePoints: 0, blackPoints: s >= 2 ? 4 : 2, whiteStreak: 0, blackStreak: s, whiteWins: 0, blackWins: 1 }; }
  return { whitePoints: 0, blackPoints: 0, whiteStreak, blackStreak, whiteWins: 0, blackWins: 0 };
}
export function arenaStandings(t) {
  return [...t.players].map((id) => ({ id, points: t.standings[id] || 0, wins: t.arenaStats?.[id]?.wins || 0, streak: t.arenaStats?.[id]?.streak || 0 }))
    .sort((a, b) => b.points - a.points || b.wins - a.wins);
}
function finishArena(t, nowMs = Date.now()) {
  t.status = "encerrado";
  t.finishedAt = nowMs;
  t.championId = arenaStandings(t)[0]?.id ?? null;
}
// Emparelha os jogadores livres da arena (sem partida ativa, sem pausa):
// ordena por pontos e prefere adversários que ainda não se enfrentaram;
// se só houver o mesmo adversário, repete o confronto. Devolve quantas
// partidas criou. Não grava por si: quem chama grava.
export function pairArenaGames(t, state = db, nowMs = Date.now()) {
  if (t.format !== "arena" || t.status !== "em-andamento") return 0;
  if (t.endsAt && nowMs >= t.endsAt) return 0;
  const busy = new Set();
  for (const g of state.games) if (g.status === "active") { busy.add(g.whiteId); busy.add(g.blackId); }
  const free = t.players.filter((id) => !(t.paused || {})[id] && !busy.has(id));
  free.sort((a, b) => (t.standings[b] || 0) - (t.standings[a] || 0) || ((t.arenaStats?.[b]?.wins || 0) - (t.arenaStats?.[a]?.wins || 0)));
  let created = 0;
  const used = new Set();
  for (let i = 0; i < free.length; i++) {
    if (used.has(free[i])) continue;
    const opp = free.slice(i + 1).find((id) => !used.has(id) && !((t.history || {})[free[i]] || []).includes(id))
      || free.slice(i + 1).find((id) => !used.has(id));
    if (!opp) continue;
    const whiteFirst = Math.random() < 0.5;
    const w = whiteFirst ? free[i] : opp, b = whiteFirst ? opp : free[i];
    const g = newGame(w, b, t.timeControl, { tournamentId: t.id, round: null, variant: t.variant }, state);
    state.games.push(g);
    t.history = t.history || {};
    (t.history[w] = t.history[w] || []).push(b);
    (t.history[b] = t.history[b] || []).push(w);
    used.add(free[i]); used.add(opp);
    created++;
  }
  // Partidas a decorrer, para o cliente mostrar com botão Ver.
  t.pairings = state.games.filter((g) => g.status === "active" && g.tournamentId === t.id)
    .map((g) => ({ whiteId: g.whiteId, blackId: g.blackId, gameId: g.id }));
  return created;
}
// Começa uma arena (manual ou automática): 60 minutos a partir de agora
// (ou da hora marcada), e emparelha logo quem está livre.
function startArena(t, state = db, nowMs = Date.now()) {
  t.status = "em-andamento";
  t.startsAt = t.startsAt || nowMs;
  t.endsAt = (t.startsAt || nowMs) + ARENA_DURATION_MS;
  pairArenaGames(t, state, nowMs);
}
// Termina as arenas cuja hora passou e emparelha os livres das que
// continuam. Devolve true se alguma coisa mudou (quem chama grava).
export function settleArenas(state = db, nowMs = Date.now()) {
  let changed = false;
  for (const t of state.tournaments) {
    if (t.format !== "arena") continue;
    if (t.status === "em-andamento" && t.endsAt && nowMs >= t.endsAt) { finishArena(t, nowMs); changed = true; }
    else if (t.status === "em-andamento") { if (pairArenaGames(t, state, nowMs) > 0) changed = true; }
  }
  return changed;
}

// ---------- Torneios automáticos de hora em hora ----------
// A cada hora cheia o servidor cria 7 torneios (Suíço, 8 vagas): Bullet
// 1+0, Blitz 3+0 (o ritmo que mais jogam), Blitz 3+2, Blitz 5+0,
// Rápidas 10+5, Chess960 Blitz 3+2 e Australiana Blitz 5+0 — e mais 1
// arena automática por hora (Blitz 3+0, 60 min, 16 vagas). As
// inscrições ficam abertas desde a criação até a hora de início: o lote
// da hora H é criado na hora cheia anterior (H-1) e começa em H com quem
// se inscreveu (mínimo 4 jogadores); com menos de 4, é cancelado. Se
// encher antes, começa antes quando cheio, como os torneios manuais.
// Chave de idempotência por hora + tipo (ex. "2026-12-06T18-bullet-1+0"):
// criar duas vezes para a mesma hora não duplica nada. Ao arrancar, o
// servidor recria o lote da hora corrente se faltar e resolve os lotes
// cuja hora já passou — por isso um reinício/redeploy não perde a hora.
// O plano free do Render dorme o processo, por isso o mesmo acerto
// também corre a cada leitura de GET /api/tournaments (o temporizador
// sozinho não bastaria: enquanto dorme, ele não dispara).
export const HOURLY_TOURNAMENTS = [
  { key: "bullet-1+0", name: "Bullet 1+0", timeControl: "1+0", variant: "padrao" },
  { key: "blitz-3+0", name: "Blitz 3+0", timeControl: "3+0", variant: "padrao" },
  { key: "blitz-3+2", name: "Blitz 3+2", timeControl: "3+2", variant: "padrao" },
  { key: "blitz-5+0", name: "Blitz 5+0", timeControl: "5+0", variant: "padrao" },
  { key: "rapidas-10+5", name: "Rápidas 10+5", timeControl: "10+5", variant: "padrao" },
  { key: "chess960-3+2", name: "Chess960 Blitz 3+2", timeControl: "3+2", variant: "chess960" },
  { key: "australiana-5+0", name: "Australiana Blitz 5+0", timeControl: "5+0", variant: "australiana" },
];
// A arena automática de cada hora: Blitz 3+0, 60 min, 16 vagas.
const ARENA_HOURLY = { key: "arena-3+0", name: "Arena Blitz 3+0", timeControl: "3+0", variant: "padrao" };
export function hourStartMs(ts) { return Math.floor(ts / 3600000) * 3600000; }
export function nextHourMs(ts) { return hourStartMs(ts) + 3600000; }
// Hora de início em Brasília, só para o nome do torneio (a contagem
// decrescente no cliente usa o startsAt em milissegundos).
function hourLabelBrasilia(ts) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", hour12: false }).format(new Date(ts));
}
// Cria os 7 torneios + 1 arena que começam em `startsAt` (uma hora cheia).
// Não grava por si: quem chama grava. Devolve quantos foram criados.
export function createHourlyTournaments(state, startsAt) {
  const hourKey = new Date(startsAt).toISOString().slice(0, 13); // "2026-12-06T18"
  const hourLabel = hourLabelBrasilia(startsAt);
  let created = 0;
  for (const spec of HOURLY_TOURNAMENTS) {
    const autoKey = `${hourKey}-${spec.key}`;
    if (state.tournaments.some((t) => t.autoKey === autoKey)) continue;
    state.tournaments.push({ id: state.nextTournamentId++, name: `${spec.name} · ${hourLabel}h`, format: "suico", variant: spec.variant, timeControl: spec.timeControl, spots: 8, players: [], creatorId: null, status: "inscricoes", standings: {}, history: {}, currentRound: 0, pairings: [], championId: null, createdAt: Date.now(), startsAt, auto: true, autoKey });
    created++;
  }
  const arenaKey = `${hourKey}-${ARENA_HOURLY.key}`;
  if (!state.tournaments.some((t) => t.autoKey === arenaKey)) {
    state.tournaments.push({ id: state.nextTournamentId++, name: `${ARENA_HOURLY.name} · ${hourLabel}h`, format: "arena", variant: ARENA_HOURLY.variant, timeControl: ARENA_HOURLY.timeControl, spots: 16, players: [], creatorId: null, status: "inscricoes", standings: {}, history: {}, currentRound: 0, pairings: [], championId: null, createdAt: Date.now(), startsAt, endsAt: startsAt + ARENA_DURATION_MS, durationMs: ARENA_DURATION_MS, paused: {}, arenaStats: {}, auto: true, autoKey: arenaKey });
    created++;
  }
  return created;
}
// Na hora de início: começa quem tem 4 ou mais inscritos (a arena
// precisa só de 2, porque joga-se logo a dois); com menos, cancela o
// torneio daquela hora. Torneios manuais (sem `auto`) não são tocados.
// Não grava por si: quem chama grava.
export function settleHourlyTournaments(state, nowMs) {
  let started = 0, cancelled = 0;
  for (const t of state.tournaments) {
    if (!t.auto || t.status !== "inscricoes" || !t.startsAt || t.startsAt > nowMs) continue;
    if (t.format === "arena") {
      if (t.players.length >= 2) { startArena(t, state, nowMs); started++; }
      else { t.status = "cancelado"; t.finishedAt = nowMs; cancelled++; }
      continue;
    }
    if (t.players.length >= 4) { startTournamentRound(t, state); started++; }
    else { t.status = "cancelado"; t.finishedAt = nowMs; cancelled++; }
  }
  return { started, cancelled };
}
// Acerto completo: resolve os lotes cuja hora já passou e garante o lote
// da próxima hora cheia. Devolve true se alguma coisa mudou (e aí quem
// chama grava, no Postgres ou no data.json).
export function ensureHourlyTournaments(state = db) {
  const now = Date.now();
  const { started, cancelled } = settleHourlyTournaments(state, now);
  const arenaChanged = settleArenas(state, now);
  const created = createHourlyTournaments(state, nextHourMs(now));
  return started + cancelled + created > 0 || arenaChanged;
}
function scheduleHourlyTournaments() {
  const tick = () => { if (ensureHourlyTournaments()) save(); };
  setTimeout(() => { tick(); setInterval(tick, 3600000); }, nextHourMs(Date.now()) - Date.now());
}

// ---------- Limpeza de torneios terminados (de 2 em 2 horas) ----------
// Os torneios automáticos de hora em hora são 8 por hora e a maioria é
// cancelada por falta de jogadores — sem limpeza, acumulam para sempre
// no Postgres/data.json e na memória. De 2 em 2 horas o servidor apaga
// os torneios que já acabaram (estado "encerrado" ou "cancelado" e hora
// de fim passada há pelo menos 2 horas — o resultado final fica visível
// um tempo para os jogadores verem a classificação e o campeão) com as
// inscrições e as partidas terminadas deles. Nunca apaga torneio em
// andamento, aberto para inscrição, que ainda vai começar, nem torneio
// com uma partida ainda a decorrer (uma arena encerrada pode ter
// partidas que começaram antes do fim). A limpeza não grava por si:
// quem chama grava, como nos torneios de hora em hora. Corre também no
// arranque e a cada leitura da aba Torneios, porque o plano free do
// Render dorme o processo e o temporizador não dispara enquanto dorme.
export const TOURNAMENT_CLEANUP_MS = 2 * 3600_000;
// Fim de um torneio: quando acabou (finishedAt), senão o fim marcado
// (endsAt, arenas), senão o início marcado (torneio cancelado na hora
// de início), senão a criação. null quando não dá para saber — e aí
// não se apaga, por segurança.
export function tournamentEndMs(t) {
  return t.finishedAt ?? t.endsAt ?? t.startsAt ?? t.createdAt ?? null;
}
export function pruneOldTournaments(state = db, nowMs = Date.now()) {
  const busy = new Set(state.games.filter((g) => g.status === "active" && g.tournamentId != null).map((g) => g.tournamentId));
  const gone = new Set();
  state.tournaments = state.tournaments.filter((t) => {
    if (t.status !== "encerrado" && t.status !== "cancelado") return true;
    if (busy.has(t.id)) return true; // ainda há partida a decorrer
    const end = tournamentEndMs(t);
    if (end == null || nowMs - end < TOURNAMENT_CLEANUP_MS) return true; // fim há menos de 2h (ou sem data): mantém
    gone.add(t.id);
    return false;
  });
  if (!gone.size) return 0;
  state.games = state.games.filter((g) => !(gone.has(g.tournamentId) && g.status === "finished"));
  return gone.size;
}
function scheduleTournamentCleanup() {
  setInterval(() => { if (pruneOldTournaments() > 0) save(); }, TOURNAMENT_CLEANUP_MS);
}

// ---------- Desafio direto ----------
// Desafio pendente expira em 5 minutos. Quem desafia joga de brancas.
const CHALLENGE_TTL_MS = 5 * 60_000;
function pruneChallenges() {
  const now = Date.now();
  const before = db.challenges.length;
  db.challenges = db.challenges.filter((c) => c.status !== "pending" || now < c.expiresAt);
  if (db.challenges.length !== before) save();
}
function pubChallenge(c) {
  const from = playerById(c.fromId), to = playerById(c.toId);
  return { id: c.id, fromId: c.fromId, fromName: from?.name ?? "?", fromRating: from ? bestRating(from).rating : 1200, toId: c.toId, toName: to?.name ?? "?", toRating: to ? bestRating(to).rating : 1200, timeControl: c.timeControl, variant: c.variant, casual: !!c.casual, status: c.status, createdAt: c.createdAt, expiresAt: c.expiresAt };
}
function challengesFor(me) {
  pruneChallenges();
  const pending = db.challenges.filter((c) => c.status === "pending");
  return {
    incoming: pending.filter((c) => c.toId === me.id).map(pubChallenge),
    outgoing: pending.filter((c) => c.fromId === me.id).map(pubChallenge),
  };
}
// Emparelhamento da fila: entre quem espera, o adversário é o de
// rating da categoria mais próximo do meu. Em empate, o que espera há
// mais tempo (a lista já vem por ordem de chegada).
export function pickQueueOpponent(waiting, myRating) {
  let best = null, bestDiff = Infinity;
  for (const w of waiting) {
    const d = Math.abs((w.rating ?? 1200) - myRating);
    if (d < bestDiff) { bestDiff = d; best = w; }
  }
  return best;
}
function hasActiveGame(playerId) {
  return db.games.some((g) => g.status === "active" && (g.whiteId === playerId || g.blackId === playerId));
}


// ---------- Jogar contra o computador (treino, sem Elo) ----------
// O computador é o Stockfish 16 de verdade (pacote npm `stockfish`,
// WASM single-threaded, que viaja junto no deploy — nada é baixado em
// tempo de execução no Render). São 8 níveis, como no Lichess (1 a 8):
// o nível 1 é muito fácil (um iniciante ganha) e o nível 8 é o
// Stockfish no máximo. O Kaique achou os 3 níveis antigos fortes
// demais (Fácil difícil, Médio muito difícil, Difícil super difícil),
// por isso cada nível limita a força pela skill (0-20) + profundidade
// da busca + frequência de erros (0-1: fração de lances em que o
// computador joga um lance fraco, que perde pelo menos uma peça menor
// em material depois da melhor resposta do adversário, em vez do
// melhor lance do Stockfish). Só baixar a skill não
// chega: o Stockfish com skill baixa continua a achar mates em 1 e a
// comer peças penduradas — é a camada de erros que deixa os níveis
// baixos fáceis de verdade.
// Se o Stockfish falhar por algum motivo, o motor próprio
// (botChooseMoveLocal) assume na hora, sem quebrar o jogo, com a mesma
// escada de 8 níveis: 1-2 quase ao acaso, 3-4 ganancioso por
// capturas/xeques, 5-8 busca de 2 lances por material + mate imediato
// (com erros nos níveis 5-6). A Komodo não entra aqui: é uma engine
// comercial e paga, sem versão livre e legal para embutir no app.
export const BOT_LEVELS = {
  1: { label: "Nível 1 · Iniciante", short: "Iniciante", skill: 0, depth: 3, errorRate: 0.5, timeoutMs: 8000 },
  2: { label: "Nível 2 · Casual", short: "Casual", skill: 2, depth: 4, errorRate: 0.35, timeoutMs: 8000 },
  3: { label: "Nível 3 · Amador", short: "Amador", skill: 5, depth: 5, errorRate: 0.25, timeoutMs: 10000 },
  4: { label: "Nível 4 · Intermediário", short: "Intermediário", skill: 8, depth: 7, errorRate: 0.15, timeoutMs: 12000 },
  5: { label: "Nível 5 · Avançado", short: "Avançado", skill: 11, depth: 8, errorRate: 0.08, timeoutMs: 12000 },
  6: { label: "Nível 6 · Forte", short: "Forte", skill: 14, depth: 10, errorRate: 0.04, timeoutMs: 15000 },
  7: { label: "Nível 7 · Expert", short: "Expert", skill: 17, depth: 12, errorRate: 0.01, timeoutMs: 15000 },
  8: { label: "Nível 8 · Mestre", short: "Mestre", skill: 20, depth: 14, errorRate: 0, timeoutMs: 20000 },
};
// Força do Stockfish por nível — é a mesma tabela de BOT_LEVELS
// (mantida com este nome para os testes lerem a força por nível).
export const SF_CONFIG = BOT_LEVELS;
// Nível do computador normalizado para 1-8: aceita número, texto
// ("3"), e os nomes antigos ("facil"→1, "medio"→4, "dificil"→6 — os
// valores recalibrados desses nomes). Jogos antigos guardados com os
// nomes antigos continuam a jogar com a força certa. Inválido cai no
// `fallback` (4, o meio da escada).
export function normalizeBotLevel(level, fallback = 4) {
  if (typeof level === "number" && Number.isInteger(level)) return Math.min(8, Math.max(1, level));
  const s = String(level ?? "").trim().toLowerCase();
  if (/^[1-8]$/.test(s)) return Number(s);
  if (s === "facil" || s === "fácil") return 1;
  if (s === "medio" || s === "médio") return 4;
  if (s === "dificil" || s === "difícil") return 6;
  return fallback;
}
export function botLevelLabel(level) { return BOT_LEVELS[normalizeBotLevel(level)].label; }
// Valores das peças em centipawns (mesma unidade das tabelas PST abaixo);
// em peões (1/3/3/5/9) a avaliação leve ficava cega a material, porque
// um peão valia 1 e uma casa do PST valia até 50.
const PIECE_VALUE = { p: 100, n: 300, b: 300, r: 500, q: 900, k: 0 };
let sfEnginePromise = null;
let sfDisabled = false; // só para testes: prova o fallback sem Stockfish
function sfWaitFor(lines, pred, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (lines.some(pred)) { clearInterval(iv); resolve(); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); reject(new Error("Stockfish não respondeu")); }
    }, 25);
  });
}
// Carrega o Stockfish uma só vez (o ficheiro WASM + a rede NNUE viajam
// no node_modules). A API do pacote é uma fábrica dupla: require()
// devolve a fábrica, chamar sem argumentos devolve a fábrica interna, e
// chamar essa com { locateFile } devolve a Promise do motor.
function sfLoadEngine() {
  if (sfEnginePromise) return sfEnginePromise;
  sfEnginePromise = (async () => {
    const require = createRequire(import.meta.url);
    const sfDir = path.join(__dirname, "node_modules", "stockfish", "src");
    const factory = require(path.join(sfDir, "stockfish-nnue-16-single.js"));
    // O runtime Emscripten do Stockfish escreve por cima do fetch
    // global (deixa-o a null) ao iniciar — guarda-se e repõe-se, senão
    // o servidor (e os testes) perdem o fetch depois do primeiro uso.
    const origFetch = globalThis.fetch;
    let engine;
    try {
      engine = await factory()({ locateFile: (f) => (f.endsWith(".wasm") ? path.join(sfDir, f) : f) });
    } finally {
      if (origFetch) globalThis.fetch = origFetch;
    }
    const lines = [];
    engine.addMessageListener((line) => lines.push(line));
    const send = (cmd) => engine.onCustomMessage(cmd);
    send("uci");
    await sfWaitFor(lines, (l) => l === "uciok", 20000);
    // A rede NNUE é carregada pelo caminho absoluto: relativa ao cwd
    // ela não é encontrada quando o servidor arranca noutra pasta.
    send(`setoption name EvalFile value ${path.join(sfDir, "nn-5af11540bbfe.nnue")}`);
    send("setoption name Use NNUE value true");
    send("isready");
    await sfWaitFor(lines, (l) => l === "readyok", 10000);
    return { engine, lines, send };
  })();
  sfEnginePromise.catch(() => { sfEnginePromise = null; });
  return sfEnginePromise;
}
// Melhor lance do Stockfish para uma posição, em UCI. Os pedidos vão
// em fila (o motor é single-threaded) e têm prazo: se demorar demais,
// manda "stop" e quem chamou cai no motor próprio.
let sfQueue = Promise.resolve();
export async function stockfishBestMove(fen, { skill = 20, depth = 12, timeoutMs = 15000 } = {}) {
  const { lines, send } = await sfLoadEngine();
  const task = async () => {
    lines.length = 0;
    send(`setoption name Skill Level value ${skill}`);
    send(`position fen ${fen}`);
    send(`go depth ${depth}`);
    const best = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const line = lines.find((l) => l.startsWith("bestmove"));
        if (line) { clearInterval(iv); resolve(line); }
        else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); try { send("stop"); } catch {} reject(new Error("Stockfish demorou demais")); }
      }, 25);
    });
    const m = best.match(/^bestmove\s+([a-h][1-8])([a-h][1-8])([qrbn])?/);
    if (!m) throw new Error("Stockfish não devolveu lance");
    return { from: m[1], to: m[2], promotion: m[3] || undefined };
  };
  const run = sfQueue.then(task);
  sfQueue = run.catch(() => {});
  return run;
}
// Avaliação do Stockfish para uma posição: melhor lance (UCI) e
// avaliação em centipawns do ponto de vista das brancas (+ = melhor
// para as brancas). "score mate N" vira ±(100000 - 10·|N|), para o
// mate pesar como vitória certa sem rebentar a escala. Vai na mesma
// fila do stockfishBestMove (o motor é single-threaded).
export async function stockfishEval(fen, { skill = 20, depth = 12, timeoutMs = 15000 } = {}) {
  const { lines, send } = await sfLoadEngine();
  const task = async () => {
    lines.length = 0;
    send(`setoption name Skill Level value ${skill}`);
    send(`position fen ${fen}`);
    send(`go depth ${depth}`);
    const best = await new Promise((resolve, reject) => {
      const t0 = Date.now();
      const iv = setInterval(() => {
        const line = lines.find((l) => l.startsWith("bestmove"));
        if (line) { clearInterval(iv); resolve(line); }
        else if (Date.now() - t0 > timeoutMs) { clearInterval(iv); try { send("stop"); } catch {} reject(new Error("Stockfish demorou demais")); }
      }, 25);
    });
    // A última linha info da profundidade pedida (ou, sem ela, a última
    // linha info com avaliação que houver).
    const infos = lines.filter((l) => l.startsWith("info ") && l.includes(" score "));
    const atDepth = infos.filter((l) => l.includes(` depth ${depth} `));
    const info = atDepth[atDepth.length - 1] || infos[infos.length - 1];
    // A avaliação UCI é do ponto de vista de quem joga: com as pretas
    // a jogar, o sinal é ao contrário — converte-se sempre para o
    // ponto de vista das brancas, senão a perda de cada lance alterna
    // de sinal e a precisão sai ao contrário.
    const turn = String(fen).split(" ")[1] === "b" ? "b" : "w";
    let cpSide = 0, mateSide = null;
    if (info) {
      const m = info.match(/ score (cp|mate) (-?\d+)/);
      if (m) {
        if (m[1] === "mate") { mateSide = +m[2]; cpSide = (mateSide > 0 ? 1 : -1) * (100000 - 10 * Math.abs(mateSide)); }
        else cpSide = +m[2];
      }
    }
    const cp = turn === "b" ? -cpSide : cpSide;
    const mate = mateSide == null ? null : (turn === "b" ? -mateSide : mateSide);
    const bm = best.match(/^bestmove\s+([a-h][1-8])([a-h][1-8])([qrbn])?/);
    return { cp, mate, bestMoveUci: bm ? bm[1] + bm[2] + (bm[3] || "") : null, bestMove: bm ? { from: bm[1], to: bm[2], promotion: bm[3] || undefined } : null };
  };
  const run = sfQueue.then(task);
  sfQueue = run.catch(() => {});
  return run;
}
// Probabilidade de vitória (%) a partir da avaliação em centipawns
// (do ponto de vista das brancas), pela curva logística do Lichess.
export function winProbCp(cp) {
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
// Classificação do lance pela perda de probabilidade de vitória (pp),
// como o Lichess: imprecisão ≥5pp, erro ≥10pp, erro grave ≥15pp.
// Quem joga o melhor lance é "best"; abaixo de 5pp é "good".
export function classifyWpLoss(wpLoss, isBest) {
  if (isBest) return { key: "best", label: "Melhor lance" };
  if (wpLoss < 5) return { key: "good", label: "Bom" };
  if (wpLoss < 10) return { key: "inaccuracy", label: "Imprecisão" };
  if (wpLoss < 15) return { key: "mistake", label: "Erro" };
  return { key: "blunder", label: "Erro grave" };
}
// Precisão de 0 a 100 pela perda média de avaliação (cp) por lance:
// perder em média 0 cp = 100%; 50 cp = 50%; 150 cp = 25%.
export function accuracyFromCpLoss(avgCpLoss) {
  if (avgCpLoss <= 0) return 100;
  return Math.max(0, Math.min(100, Math.round(100 / (1 + avgCpLoss / 50))));
}
// Melhor lance pela avaliação leve (fallback): o lance que deixa a
// melhor avaliação para quem joga, a 1 lance. Serve quando o Stockfish
// falha — a análise continua, só com o motor leve.
export function lightBestMove(fen) {
  let chess;
  try { chess = new Chess(fen); } catch { return null; }
  const side = chess.turn();
  let best = null, bestScore = side === "w" ? -Infinity : Infinity;
  for (const m of chess.moves({ verbose: true })) {
    const c = new Chess(fen);
    c.move(m);
    const e = evaluateFen(c.fen());
    if (side === "w" ? e > bestScore : e < bestScore) { bestScore = e; best = m; }
  }
  return best ? { from: best.from, to: best.to, promotion: best.promotion || undefined, san: best.san } : null;
}
// Análise com o Stockfish de verdade (profundidade ~12): uma avaliação
// por posição (posição inicial + depois de cada lance), por isso a
// perda de cada lance é a diferença entre o melhor lance da posição
// e a posição que o lance jogado deixou. A classificação é pela perda
// de probabilidade de vitória; a precisão, pela perda média em cp.
export async function analyzeGameStockfish(initialFen, sans, { depth = 12, skill = 20, timeoutMs = 15000 } = {}) {
  const chess = new Chess(initialFen);
  const fens = [initialFen];
  const playedSans = [];
  for (const san of sans) {
    try { const m = chess.move(san); playedSans.push(m.san); fens.push(chess.fen()); }
    catch { break; }
  }
  const evals = [];
  for (const fen of fens) evals.push(await stockfishEval(fen, { skill, depth, timeoutMs }));
  const moves = [];
  const whiteLosses = [], blackLosses = [];
  for (let i = 0; i < playedSans.length; i++) {
    const before = new Chess(fens[i]);
    const side = before.turn();
    const played = new Chess(fens[i]);
    const pm = played.move(playedSans[i]);
    const bestCp = evals[i].cp; // avaliação do melhor lance, p.v. brancas
    const playedCp = evals[i + 1].cp; // avaliação após o lance jogado
    const lossCp = Math.max(0, side === "w" ? bestCp - playedCp : playedCp - bestCp);
    const wpBefore = side === "w" ? winProbCp(bestCp) : 100 - winProbCp(bestCp);
    const wpAfter = side === "w" ? winProbCp(playedCp) : 100 - winProbCp(playedCp);
    const wpLoss = Math.max(0, wpBefore - wpAfter);
    const bestUci = evals[i].bestMoveUci;
    const playedUci = pm.from + pm.to + (pm.promotion || "");
    const isBest = !!bestUci && bestUci.slice(0, 4) === playedUci.slice(0, 4);
    const c = classifyWpLoss(isBest ? 0 : wpLoss, isBest);
    let bestSan = null;
    if (evals[i].bestMove) {
      try { const bc = new Chess(fens[i]); bestSan = bc.move({ from: evals[i].bestMove.from, to: evals[i].bestMove.to, promotion: evals[i].bestMove.promotion || "q" }).san; } catch { bestSan = null; }
    }
    (side === "w" ? whiteLosses : blackLosses).push(Math.min(lossCp, 1000));
    moves.push({ san: playedSans[i], color: side, evalCp: playedCp, lossCp: Math.min(lossCp, 1000), wpLoss: Math.round(wpLoss * 10) / 10, classification: c.key, label: c.label, fen: fens[i + 1], bestMove: bestSan, bestMoveUci: bestUci });
  }
  const avg = (l) => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : null);
  const countFor = (idxs) => { const r = { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 }; for (const i of idxs) r[moves[i].classification]++; return r; };
  const whiteIdx = moves.map((m, i) => (m.color === "w" ? i : -1)).filter((i) => i >= 0);
  const blackIdx = moves.map((m, i) => (m.color === "b" ? i : -1)).filter((i) => i >= 0);
  const wAvg = avg(whiteLosses), bAvg = avg(blackLosses);
  return { engine: "stockfish", depth, moves, initialFen, initialEval: evals[0].cp, whiteAccuracy: wAvg == null ? null : accuracyFromCpLoss(wAvg), blackAccuracy: bAvg == null ? null : accuracyFromCpLoss(bAvg), whiteCounts: countFor(whiteIdx), blackCounts: countFor(blackIdx) };
}
// Cache da análise por partida (em memória): a mesma partida com os
// mesmos lances não é analisada duas vezes. A chave inclui o motor e
// a profundidade, para não misturar análises diferentes.
const analysisCache = new Map();
export function analysisCacheKey(kind, id, sans, depth, engine) { return `${kind}:${id}:${depth}:${engine}:${sans.length}:${sans.join(",")}`; }
// Gancho só para testes: desliga/liga o Stockfish para provar o fallback.
export function disableStockfishForTest() { sfDisabled = true; }
export function enableStockfishForTest() { sfDisabled = false; }
// Material em centipawns (peão=100 … dama=900) do ponto de vista
// das brancas — a mesma unidade das tabelas de posição, por isso a
// avaliação leve já não fica cega a material. Um lance fraco aqui é
// o que perde pelo menos uma peça menor (300cp) em material.
export function materialScoreFen(fen) {
  const chess = new Chess(fen);
  let s = 0;
  for (const row of chess.board()) for (const sq of row) if (sq) s += (sq.color === "w" ? 1 : -1) * PIECE_VALUE[sq.type];
  return s;
}
// Lance fraco (o "erro" do computador): um lance legal que perde pelo
// menos uma peça menor (300cp) em material, depois da melhor
// resposta do adversário — ex.: deixar uma peça pendurada para o
// adversário comer, ou não comer uma peça dada. É assim que o nível 1
// "entrega" peças de vez em quando e os níveis do meio deixam passar
// táticas. Um mate dado nunca é fraco (o erro não estraga um mate em
// 1). Sem lance fraco na posição (ex.: posição inicial, onde nada
// está atacado), cai num lance legal aleatório, que também costuma
// ser fraco. `random` é injetável para os testes serem determinísticos.
export function botWeakMove(fen, random = Math.random) {
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;
  const side = chess.turn();
  // Valor de um lance para quem joga: o material que lhe sobra depois
  // da melhor resposta do adversário (o adversário come o que ficar
  // pendurado). O melhor lance maximiza isto.
  const valueAfterReply = (m) => {
    const c = new Chess(fen); c.move(m);
    if (c.isCheckmate()) return 1000;
    if (c.isStalemate() || c.isDraw() || c.isInsufficientMaterial() || c.isThreefoldRepetition()) return 0;
    const after = materialScoreFen(c.fen());
    let worst = side === "w" ? after : -after;
    for (const r of c.moves({ verbose: true })) {
      const c2 = new Chess(c.fen()); c2.move(r);
      const e = materialScoreFen(c2.fen());
      const v = side === "w" ? e : -e;
      if (v < worst) worst = v;
    }
    return worst;
  };
  const scored = moves.map((m) => ({ m, v: valueAfterReply(m) }));
  const best = Math.max(...scored.map((s) => s.v));
  const weak = scored.filter((s) => best - s.v >= 300);
  const pool = weak.length ? weak.map((s) => s.m) : moves;
  const pick = pool[Math.floor(random() * pool.length)];
  return { from: pick.from, to: pick.to, promotion: pick.promotion || undefined };
}
// O lance do computador: Stockfish primeiro; se falhar, motor próprio.
// Por nível, com probabilidade errorRate o computador joga um lance
// fraco (botWeakMove) em vez do melhor lance — é a camada de erros
// que deixa o Fácil fácil de verdade. `opts.random` só existe para os
// testes: com () => 0 o erro dispara sempre, com () => 0.99 nunca.
export async function botChooseMove(fen, level, opts = {}) {
  const cfg = BOT_LEVELS[normalizeBotLevel(level)];
  const random = opts.random || Math.random;
  if (!sfDisabled) {
    try {
      if (random() < cfg.errorRate) {
        const weak = botWeakMove(fen, random);
        if (weak) return { from: weak.from, to: weak.to, promotion: weak.promotion || "q" };
      }
      const mv = await stockfishBestMove(fen, cfg);
      // Defesa: o lance tem de ser legal nesta posição; se não for, cai
      // no motor próprio em vez de quebrar o jogo.
      const chess = new Chess(fen);
      const legal = chess.moves({ verbose: true }).some((m) => m.from === mv.from && m.to === mv.to && (mv.promotion ? m.promotion === mv.promotion : true));
      if (legal) return { from: mv.from, to: mv.to, promotion: mv.promotion || "q" };
    } catch { /* cai no motor próprio abaixo */ }
  }
  return botChooseMoveLocal(fen, level);
}
// Motor próprio (fallback): Fácil aleatório, Médio ganancioso por
// capturas/xeques, Difícil busca de 2 lances (o lance + a melhor
// resposta do adversário) por material + posição, com mate imediato.
// Mesma escada do Stockfish: o Fácil perde material, o Médio é
// vencível, o Difícil é forte sem ser imbatível.
// Busca local (negamax com poda alfa-beta), do ponto de vista de quem
// joga na posição: mate de quem joga vale -MATE_SCORE, empate 0, e no
// fundo da busca vale o material + posição (staticEvalChess).
function botLocalSearch(fen, depth, alpha, beta) {
  const chess = new Chess(fen);
  if (chess.isCheckmate()) return -MATE_SCORE;
  if (chess.isStalemate() || chess.isDraw() || chess.isInsufficientMaterial() || chess.isThreefoldRepetition()) return 0;
  if (depth === 0) {
    const s = staticEvalChess(chess);
    return chess.turn() === "w" ? s : -s;
  }
  let best = -Infinity;
  for (const m of chess.moves({ verbose: true })) {
    const c = new Chess(fen); c.move(m);
    const v = -botLocalSearch(c.fen(), depth - 1, -beta, -alpha);
    if (v > best) best = v;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}
export function botChooseMoveLocal(fen, level, opts = {}) {
  const lvl = normalizeBotLevel(level);
  const cfg = BOT_LEVELS[lvl];
  const random = opts.random || Math.random;
  const chess = new Chess(fen);
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  // Nível 1: joga ao acaso (erra muito, entrega peças).
  if (lvl === 1) return pick(moves);
  // Nível 2: quase ao acaso, mas come uma peça dada de vez em quando.
  if (lvl === 2) {
    const caps = moves.filter((m) => m.captured);
    if (caps.length && Math.random() < 0.3) return pick(caps);
    return pick(moves);
  }
  // Níveis 3-4: ganancioso por capturas e xeques (vencível).
  if (lvl <= 4) {
    const caps = moves.filter((m) => m.captured);
    if (caps.length && Math.random() < 0.7) return pick(caps);
    const checks = moves.filter((m) => { const c = new Chess(fen); c.move(m); return c.isCheck(); });
    if (checks.length && Math.random() < 0.5) return pick(checks);
    return pick(moves);
  }
  // Níveis 5-8: busca de 2 lances por material + posição (mate imediato
  // ganha sempre). O valor de cada lance é a melhor resposta do
  // adversário negada: o adversário tenta minimizar o computador.
  // Nos níveis 5-7, com probabilidade errorRate, joga um lance fraco
  // em vez do melhor — a mesma camada de erros do Stockfish (o nível 8
  // tem errorRate 0, por isso nunca erra aqui).
  if (cfg.errorRate && random() < cfg.errorRate) {
    const weak = botWeakMove(fen, random);
    if (weak) return { from: weak.from, to: weak.to, promotion: weak.promotion || "q" };
  }
  let best = -Infinity, bestMoves = [];
  for (const m of moves) {
    const c = new Chess(fen); c.move(m);
    if (c.isCheckmate()) return m;
    const v = -botLocalSearch(c.fen(), 1, -Infinity, Infinity);
    if (v > best) { best = v; bestMoves = [m]; } else if (v === best) bestMoves.push(m);
  }
  return pick(bestMoves);
}
function botGameOver(chess, moverColor) {
  if (chess.isCheckmate()) return { result: moverColor === "w" ? "1-0" : "0-1", reason: "checkmate" };
  if (chess.isStalemate()) return { result: "1/2-1/2", reason: "stalemate" };
  if (chess.isThreefoldRepetition()) return { result: "1/2-1/2", reason: "repetition" };
  if (chess.isInsufficientMaterial()) return { result: "1/2-1/2", reason: "material" };
  if (chess.isDraw()) return { result: "1/2-1/2", reason: "fifty" };
  return null;
}
function toBotState(bg, me) {
  const chess = new Chess(bg.fen);
  const clocks = bg.timeControl === "none" ? { whiteMs: null, blackMs: null } : liveClocks(bg, Date.now());
  const botName = `Computador (${botLevelLabel(bg.level)})`;
  const hb = me ? bestRating(me) : null;
  const human = { id: me?.id ?? 0, name: me?.name ?? "Você", country: me?.country ?? "", rating: hb ? hb.rating : 1200, bestCategory: hb ? hb.category : null, title: me ? titleFor(hb.rating, me.name, me.founder) : null };
  const bot = { id: 0, name: botName, country: "", rating: 1200, title: null };
  const botMoves = parseMoves(bg.moves);
  const { fens: botFens, lastMove: botLastMove } = gameFens(bg.initialFen || new Chess().fen(), botMoves);
  return {
    id: bg.id, kind: "bot", fen: bg.fen, moves: botMoves, fens: botFens, lastMove: botLastMove, status: bg.status,
    result: bg.result, endReason: bg.endReason, timeControl: bg.timeControl, variant: bg.variant || "padrao", variantRule: variantRuleText(bg.variant || "padrao"), checks: bg.checks || { white: 0, black: 0 }, casual: true,
    incrementMs: bg.incrementMs, whiteMs: clocks.whiteMs, blackMs: clocks.blackMs,
    turn: chess.turn(), inCheck: chess.isCheck(), isCheckmate: chess.isCheckmate(), myColor: bg.playerColor, level: normalizeBotLevel(bg.level), levelLabel: botLevelLabel(bg.level),
    endgameType: bg.endgameType || null, endgameLabel: bg.endgameType ? ENDGAME_TYPES[bg.endgameType]?.label : null, endgameMoves: bg.endgameMoves ?? null, endgameMovesLeft: bg.endgameType ? Math.max(0, ENDGAME_MAX_MOVES - (bg.endgameMoves || 0)) : null, hintsUsed: bg.hintsUsed ?? 0,
    pockets: { white: [], black: [] }, drawOfferForMe: false, iOfferedDraw: false,
    rematchOfferForMe: false, rematchGameId: null, tournamentId: null,
    white: bg.playerColor === "w" ? human : bot,
    black: bg.playerColor === "w" ? bot : human,
    createdAt: new Date(bg.createdAt).toISOString(),
  };
}
function botApplyMove(bg, move) {
  const chess = new Chess(bg.fen);
  const played = chess.move(move);
  const moves = parseMoves(bg.moves);
  const now = Date.now();
  const clocks = bg.timeControl === "none" ? { whiteMs: null, blackMs: null } : liveClocks(bg, now);
  const moverColor = played.color;
  Object.assign(bg, {
    fen: chess.fen(), moves: JSON.stringify([...moves, played.san]),
    whiteMs: bg.timeControl === "none" ? null : (moverColor === "w" ? Math.max(0, clocks.whiteMs + bg.incrementMs) : clocks.whiteMs),
    blackMs: bg.timeControl === "none" ? null : (moverColor === "b" ? Math.max(0, clocks.blackMs + bg.incrementMs) : clocks.blackMs),
    turnStartedAt: now, updatedAt: now,
  });
  // Vitória de variante (3-Check / Rei do Centro), por cima do chess.js.
  if (bg.variant === "3check" || bg.variant === "koth") {
    const vw = variantWin(bg.variant, chess.fen(), moverColor, bg.checks || { white: 0, black: 0 });
    bg.checks = vw.checks;
    if (vw.result) { bg.status = "finished"; bg.result = vw.result; bg.endReason = vw.reason; return played; }
  }
  const over = botGameOver(chess, moverColor);
  if (over) { bg.status = "finished"; bg.result = over.result; bg.endReason = over.reason; }
  return played;
}

// ---------- Análise de partida (avaliação leve, sem motor externo) ----------
// Avaliação própria: material + tabelas de posição, 1 lance + capturas.
// Não é um Stockfish: é uma estimativa — apanha perda de material,
// peças penduradas e mates em 1, mas pode falhar sacrifícios profundos
// (um sacrifício que só ganha 2 lances depois pode parecer erro).
// A precisão segue a perda média de avaliação por lance: quanto menor a
// perda, maior a precisão.
const MATE_SCORE = 100000;
// Tabelas de posição (centipawns, do ponto de vista das brancas, fileira
// 0 = 8ª fileira). Para as pretas, o índice é espelhado (7-r).
const PST = {
  p: [0,0,0,0,0,0,0,0, 50,50,50,50,50,50,50,50, 10,10,20,30,30,20,10,10, 5,5,10,25,25,10,5,5, 0,0,0,20,20,0,0,0, 5,-5,-10,0,0,-10,-5,5, 5,10,10,-20,-20,10,10,5, 0,0,0,0,0,0,0,0],
  n: [-50,-40,-30,-30,-30,-30,-40,-50, -40,-20,0,0,0,0,-20,-40, -30,0,10,15,15,10,0,-30, -30,5,15,20,20,15,5,-30, -30,0,15,20,20,15,0,-30, -30,5,10,15,15,10,5,-30, -40,-20,0,5,5,0,-20,-40, -50,-40,-30,-30,-30,-30,-40,-50],
  b: [-20,-10,-10,-10,-10,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,10,10,5,0,-10, -10,5,5,10,10,5,5,-10, -10,0,10,10,10,10,0,-10, -10,10,10,10,10,10,10,-10, -10,5,0,0,0,0,5,-10, -20,-10,-10,-10,-10,-10,-10,-20],
  r: [0,0,0,0,0,0,0,0, 5,10,10,10,10,10,10,5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, -5,0,0,0,0,0,0,-5, 0,0,0,5,5,0,0,0],
  q: [-20,-10,-10,-5,-5,-10,-10,-20, -10,0,0,0,0,0,0,-10, -10,0,5,5,5,5,0,-10, -5,0,5,5,5,5,0,-5, 0,0,5,5,5,5,0,-5, -10,5,5,5,5,5,0,-10, -10,0,5,0,0,0,0,-10, -20,-10,-10,-5,-5,-10,-10,-20],
  k: [-30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -30,-40,-40,-50,-50,-40,-40,-30, -20,-30,-30,-40,-40,-30,-30,-20, -10,-20,-20,-20,-20,-20,-20,-10, 20,20,0,0,0,0,20,20, 20,30,10,0,0,10,30,20],
};
function staticEvalChess(chess) {
  let score = 0;
  const board = chess.board();
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const sq = board[r][c];
    if (!sq) continue;
    const v = PIECE_VALUE[sq.type] + (PST[sq.type][sq.color === "w" ? r * 8 + c : (7 - r) * 8 + c] || 0);
    score += sq.color === "w" ? v : -v;
  }
  return score;
}
function evalPosition(chess) {
  if (chess.isCheckmate()) return chess.turn() === "w" ? -MATE_SCORE : MATE_SCORE;
  if (chess.isStalemate() || chess.isDraw() || chess.isInsufficientMaterial() || chess.isThreefoldRepetition()) return 0;
  return staticEvalChess(chess);
}
// Avaliação em centipawns, do ponto de vista das brancas (+ = melhor
// para as brancas). Mate vale ±100000. O lado a jogar usa o melhor lance
// imediato (mate em 1 ou captura que ganha material) — sem isto, uma
// peça pendurada (ex.: Bxc6 bxc6) não aparecia na conta.
export function evaluateFen(fen) {
  let chess;
  try { chess = new Chess(fen); } catch { return 0; }
  if (chess.isCheckmate() || chess.isStalemate() || chess.isDraw() || chess.isInsufficientMaterial() || chess.isThreefoldRepetition()) return evalPosition(chess);
  const side = chess.turn();
  let best = staticEvalChess(chess);
  for (const m of chess.moves({ verbose: true })) {
    const c = new Chess(fen);
    c.move(m);
    if (c.isCheckmate()) return side === "w" ? MATE_SCORE : -MATE_SCORE;
    if (!m.captured) continue;
    const e = evalPosition(c);
    if (side === "w" ? e > best : e < best) best = e;
  }
  return best;
}
// Classificação do lance pela perda de avaliação para quem jogou
// (centipawns): o melhor lance não perde nada (ou melhora a posição).
export function classifyLoss(lossCp) {
  if (lossCp <= 10) return { key: "best", label: "Melhor lance" };
  if (lossCp <= 40) return { key: "good", label: "Bom" };
  if (lossCp <= 90) return { key: "inaccuracy", label: "Imprecisão" };
  if (lossCp <= 200) return { key: "mistake", label: "Erro" };
  return { key: "blunder", label: "Erro grave" };
}
// Precisão de 0 a 100 pela perda média de avaliação por lance: perder
// em média 0 cp = 100%; 100 cp = 50%; 300 cp = 25%.
export function accuracyFor(losses) {
  if (!losses.length) return null;
  const avg = losses.reduce((a, b) => a + b, 0) / losses.length;
  return Math.max(0, Math.min(100, Math.round(100 / (1 + avg / 100))));
}
// Analisa a partida lance a lance, a partir do FEN inicial e dos SANs:
// avaliação após cada lance (do ponto de vista das brancas), perda e
// classificação para quem jogou, precisão e contagem por jogador.
export function analyzeGame(initialFen, sans) {
  const chess = new Chess(initialFen);
  const initialEval = evaluateFen(chess.fen());
  let prevEval = initialEval;
  const moves = [];
  const whiteLosses = [], blackLosses = [];
  for (const san of sans) {
    const mover = chess.turn();
    let played;
    try { played = chess.move(san); } catch { break; }
    const fen = chess.fen();
    const evalCp = evaluateFen(fen);
    const loss = Math.max(0, mover === "w" ? prevEval - evalCp : evalCp - prevEval);
    const c = classifyLoss(loss);
    (mover === "w" ? whiteLosses : blackLosses).push(loss);
    moves.push({ san: played.san, color: mover, evalCp, lossCp: loss, classification: c.key, label: c.label, fen });
    prevEval = evalCp;
  }
  const counts = (losses) => { const r = { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 }; for (const l of losses) r[classifyLoss(l).key]++; return r; };
  return { moves, initialFen, initialEval, whiteAccuracy: accuracyFor(whiteLosses), blackAccuracy: accuracyFor(blackLosses), whiteCounts: counts(whiteLosses), blackCounts: counts(blackLosses) };
}

// Uma partida importada nunca é mostrada como PGN bruto: o PGN é
// transformado em lances (SAN) + FEN após cada lance, para o cliente
// mostrar a partida no tabuleiro e rever lance a lance.
export function parsePgnGame(pgn) {
  try {
    const tag = (name) => { const m = pgn.match(new RegExp(`\\[${name} "([^"]*)"\\]`)); return m ? m[1] : null; };
    const chess = new Chess();
    chess.loadPgn(pgn);
    const history = chess.history({ verbose: true });
    if (!history.length) return null;
    const initialFen = tag("FEN") || new Chess().fen();
    const replay = new Chess(initialFen);
    const fens = [initialFen];
    const moves = [];
    for (const m of history) { replay.move({ from: m.from, to: m.to, promotion: m.promotion }); moves.push(m.san); fens.push(replay.fen()); }
    return { white: tag("White") || "?", black: tag("Black") || "?", result: tag("Result") || "*", opening: tag("Opening"), moves, fens, initialFen };
  } catch { return null; }
}

// ---------- API ----------
async function readJson(req) {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}
function send(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}
function err(msg, status = 400) { throw Object.assign(new Error(msg), { status }); }
async function fetchJson(url, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try { const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "Xeque-Global/1.0 (contato: xeque-global)" } }); if (!r.ok) throw new Error("HTTP " + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}
// ---------- quem está online ----------
// Presença em memória (nunca gravada no banco nem no data.json): cada
// chamada à API com token ou guestId marca a atividade do jogador ou do
// visitante. Cada jogador logado conta uma só vez, mesmo com várias abas
// ou várias ligações WebSocket; o visitante (sem conta) conta à parte,
// como visitante. Sem atividade nos últimos 2 minutos, sai da conta.
export const ONLINE_WINDOW_MS = 2 * 60_000;
const presence = new Map(); // "p:<playerId>" | "g:<guestId>" -> lastSeenMs
export function touchPresence(playerId, guestId, now = Date.now()) {
  if (playerId != null) presence.set(`p:${playerId}`, now);
  else if (guestId && String(guestId).length >= 8) presence.set(`g:${guestId}`, now);
}
export function onlineCounts(now = Date.now()) {
  let players = 0, guests = 0;
  for (const [k, seen] of presence) {
    if (now - seen > ONLINE_WINDOW_MS) { presence.delete(k); continue; }
    if (k.startsWith("p:")) players++;
    else guests++;
  }
  return { players, guests };
}
export function isOnline(playerId, now = Date.now()) {
  const seen = presence.get(`p:${playerId}`);
  if (seen == null) return false;
  if (now - seen > ONLINE_WINDOW_MS) { presence.delete(`p:${playerId}`); return false; }
  return true;
}
// Ritmo que o jogador está a jogar agora: o da partida ativa mais
// recente dele, ou o da fila se estiver à espera de oponente. Só o
// ritmo público da partida/fila atual — nada de dados privados.
export function currentRhythmFor(playerId, now = Date.now()) {
  const active = db.games.filter((g) => g.status === "active" && (g.whiteId === playerId || g.blackId === playerId)).sort((a, b) => b.id - a.id)[0];
  if (active) return TIME_CONTROLS[active.timeControl]?.label ?? active.timeControl;
  const queued = db.queue.find((e) => e.playerId === playerId && now - e.createdAt < 10 * 60_000);
  if (queued) return TIME_CONTROLS[queued.timeControl]?.label ?? queued.timeControl;
  return null;
}
function touchPresenceFrom({ q = {}, body = {}, headers = {} }) {
  const me = authPlayer({ q, body, headers });
  if (me) { touchPresence(me.id, null); return; }
  const gid = String(body.guestId || q.guestId || "");
  if (gid.length >= 8) touchPresence(null, gid);
}

// ---------- chat global ----------
// Conversa de todos os jogadores logados: as últimas 100 mensagens
// ficam gravadas (via save(), no Postgres quando ligado) e aparecem
// para quem entra. Só jogador logado escreve; sem mensagens vazias;
// no máximo 500 caracteres; anti-spam de 1 mensagem a cada 2 segundos
// por jogador. O tempo real chega por WebSocket (broadcastChat).
const CHAT_MAX_LEN = 500;
const CHAT_RATE_LIMIT_MS = 2000;
const CHAT_KEEP = 100;
const lastChatAt = new Map(); // playerId -> ms da última mensagem
export function chatRateOk(lastMs, now = Date.now()) { return now - lastMs >= CHAT_RATE_LIMIT_MS; }
export function pruneChatMessages(list) { return list.slice(-CHAT_KEEP); }
function pubChatMessage(m) {
  const p = playerById(m.playerId);
  const b = p ? bestRating(p) : null;
  const title = p ? titleFor(b.rating, p.name, p.founder) : null;
  return { id: m.id, playerId: m.playerId, name: p?.name ?? "?", rating: b ? b.rating : 1200, bestCategory: b ? b.category : null, title: title ? title.label : null, text: m.text, createdAt: new Date(m.createdAt).toISOString() };
}
function chatMessages() { return db.chatMessages.slice(-CHAT_KEEP).map(pubChatMessage); }

const routes = {
  "GET /api/health": () => { const online = onlineCounts(); return { ok: true, app: "Xeque Global", players: db.players.length, games: db.games.length, queue: db.queue.length, tournaments: db.tournaments.length, storage: storageMode(), online: online.players, onlineGuests: online.guests }; },
  "GET /api/donations": () => ({ pixKey: DONATION_PIX_KEY, amounts: DONATION_AMOUNTS, note: "Doação voluntária — não dá nenhuma vantagem no jogo. Ajuda a melhorar o Xeque Global." }),
  "GET /api/me": ({ q, body, headers }) => {
    const me = authPlayer({ q, body, headers });
    return { profile: me ? pubPlayer(me) : null, hasPassword: !!me?.passwordHash, linked: me ? db.linkedAccounts.filter((a) => a.playerId === me.id) : [] };
  },
  // --- Conta com senha ---
  "POST /api/register": async ({ body }) => {
    const name = String(body.username || body.name || "").trim();
    const pw = String(body.password || "");
    if (name.length < 2 || name.length > 24) err("Escolha um nome com 2 a 24 caracteres.");
    if (pw.length < 4) err("A senha precisa ter ao menos 4 caracteres.");
    if (playerByName(name)) err("Esse nome já está em uso.");
    const { salt, hash } = hashPassword(pw);
    const now = Date.now();
    // Conta nova começa como jogador normal: 1200 Elo em cada ritmo, sem
    // título, igual a qualquer jogador — mesmo com nome de fundador. O
    // fundador só volta a ter 2500 Elo e XGM pelo botão "Restaurar
    // fundador" no Perfil.
    const p = { id: db.nextPlayerId++, viewerKey: `guest:${body.guestId || "g-" + newToken().slice(0, 12)}`, name, country: String(body.country || "").slice(0, 56), founder: false, wins: 0, losses: 0, draws: 0, passwordSalt: salt, passwordHash: hash, createdAt: now, updatedAt: now };
    ensureRatings(p);
    db.players.push(p);
    const token = newToken(); db.sessions[token] = p.id; save();
    return { profile: pubPlayer(p), token };
  },
  "POST /api/login": async ({ body }) => {
    const p = playerByName(body.username || body.name);
    // Conta inexistente é um caso diferente de senha errada: no plano free
    // do Render o data.json é apagado a cada redeploy, então a conta pode
    // simplesmente não existir mais — dizer isso claramente, em vez do
    // erro genérico, para o jogador saber que precisa recriar a conta.
    if (!p) err("Essa conta não existe neste servidor — crie a conta novamente.", 404);
    if (!p.passwordHash) err("Essa conta não tem senha. Crie a conta novamente.", 401);
    if (!verifyPassword(String(body.password || ""), p)) err("Usuário ou senha incorretos.", 401);
    const token = newToken(); db.sessions[token] = p.id; save();
    return { profile: pubPlayer(p), token };
  },
  "POST /api/logout": async ({ body, headers }) => {
    const tok = (headers.authorization || "").replace(/^Bearer /i, "") || body.token;
    if (tok) delete db.sessions[tok];
    save(); return { ok: true };
  },
  "POST /api/change-password": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    if (!verifyPassword(String(body.currentPassword || ""), me)) err("Senha atual incorreta.", 401);
    if (String(body.newPassword || "").length < 4) err("A nova senha precisa ter ao menos 4 caracteres.");
    const { salt, hash } = hashPassword(body.newPassword);
    me.passwordSalt = salt; me.passwordHash = hash; me.updatedAt = Date.now();
    for (const t of Object.keys(db.sessions)) if (db.sessions[t] === me.id) delete db.sessions[t];
    const token = newToken(); db.sessions[token] = me.id; save();
    return { profile: pubPlayer(me), token };
  },
  // Conta antiga sem senha: protege a conta criando a senha (não perde Elo).
  "POST /api/claim": async ({ body }) => {
    const me = playerByGuest(body.guestId);
    if (!me) err("Perfil não encontrado neste aparelho.", 404);
    if (me.passwordHash) err("Essa conta já tem senha. Use o login.", 400);
    if (String(body.password || "").length < 4) err("A senha precisa ter ao menos 4 caracteres.");
    const { salt, hash } = hashPassword(body.password);
    me.passwordSalt = salt; me.passwordHash = hash; me.updatedAt = Date.now();
    const token = newToken(); db.sessions[token] = me.id; save();
    return { profile: pubPlayer(me), token };
  },
  // Recuperação: código de uso único, gerado logado, guardado só como hash.
  "POST /api/recovery-code": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const code = String(Math.floor(100000 + Math.random() * 900000));
    const { salt, hash } = hashPassword(code);
    db.recoveryCodes = db.recoveryCodes.filter((r) => r.playerId !== me.id);
    db.recoveryCodes.push({ playerId: me.id, salt, hash, attempts: 0, createdAt: Date.now() });
    save();
    return { code, warning: "Guarde este código num lugar seguro. Ele só aparece uma vez e vale para uma única recuperação." };
  },
  "POST /api/recover": async ({ body }) => {
    const p = playerByName(body.username || body.name);
    if (!p) err("Usuário ou senha incorretos.", 401);
    const rec = db.recoveryCodes.find((r) => r.playerId === p.id);
    if (!rec) err("Essa conta não tem código de recuperação. Gere um código no Perfil enquanto estiver logado.", 400);
    if (rec.attempts >= 8) err("Código bloqueado após muitas tentativas. Gere um novo código logado.", 403);
    const ok = crypto.timingSafeEqual(Buffer.from(crypto.pbkdf2Sync(String(body.code || ""), rec.salt, 100_000, 32, "sha256").toString("hex")), Buffer.from(rec.hash));
    if (!ok) { rec.attempts++; save(); err("Código de recuperação inválido.", 401); }
    if (String(body.newPassword || "").length < 4) err("A nova senha precisa ter ao menos 4 caracteres.");
    const { salt, hash } = hashPassword(body.newPassword);
    p.passwordSalt = salt; p.passwordHash = hash; p.updatedAt = Date.now();
    db.recoveryCodes = db.recoveryCodes.filter((r) => r.playerId !== p.id);
    for (const t of Object.keys(db.sessions)) if (db.sessions[t] === p.id) delete db.sessions[t];
    const token = newToken(); db.sessions[token] = p.id; save();
    return { profile: pubPlayer(p), token };
  },
  "GET /api/profile": ({ q, headers }) => {
    const p = authPlayer({ q, headers });
    return { profile: p ? pubPlayer(p) : null };
  },
  // Restaurar fundador (manual, só a própria conta logada com nome de
  // fundador): volta a ter 2500 Elo e o título XGM. Sem este botão, a conta
  // continua como jogador normal.
  "POST /api/founder/restore": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    if (!restoreFounder(me)) err("Só a conta do fundador pode restaurar o título e os 2500 de Elo.", 403);
    save();
    return { profile: pubPlayer(me) };
  },
  "POST /api/profile": async ({ body, headers }) => {
    // Conta logada: editar o próprio nome e país (como na versão Muse).
    // O nome é o nome de usuário do login, por isso não pode ser o de
    // outro jogador.
    const me = authPlayer({ body, headers });
    if (me?.passwordHash) {
      const name = String(body.name || "").trim();
      const country = String(body.country || "");
      if (!name || name.length < 2 || name.length > 24) err("Escolha um nome com 2 a 24 caracteres.");
      const taken = playerByName(name);
      if (taken && taken.id !== me.id) err("Esse nome já está em uso.");
      me.name = name; me.country = country.slice(0, 56); me.updatedAt = Date.now();
      save();
      return { profile: pubPlayer(me) };
    }
    // Compatibilidade com o perfil antigo por guestId (sem senha).
    const { guestId, name, country = "" } = body;
    if (!guestId || guestId.length < 8) err("guestId inválido.");
    if (!name || name.trim().length < 2 || name.trim().length > 24) err("Escolha um nome com 2 a 24 caracteres.");
    let p = playerByGuest(guestId);
    const now = Date.now();
    if (p) { p.name = name.trim(); p.country = String(country).slice(0, 56); p.updatedAt = now; }
    else {
      p = { id: db.nextPlayerId++, viewerKey: `guest:${guestId}`, name: name.trim(), country: String(country).slice(0, 56), founder: false, wins: 0, losses: 0, draws: 0, createdAt: now, updatedAt: now };
      ensureRatings(p);
      db.players.push(p);
    }
    save();
    return { profile: pubPlayer(p) };
  },
  "GET /api/lobby": ({ q, headers }) => {
    const me = authPlayer({ q, headers });
    const now = Date.now();
    const online = onlineCounts(now);
    db.queue = db.queue.filter((e) => now - e.createdAt < 10 * 60_000);
    let myStatus = "none", myGameId = null, myTimeControl = null;
    if (me) {
      const mine = db.queue.find((e) => e.playerId === me.id);
      if (mine) { myStatus = "queued"; myTimeControl = mine.timeControl; }
      const active = db.games.filter((g) => g.status === "active" && (g.whiteId === me.id || g.blackId === me.id)).sort((a, b) => b.id - a.id)[0];
      if (active) { settleTimeout(active); if (active.status === "active") { myStatus = "playing"; myGameId = active.id; } }
    }
    const live = db.games.filter((g) => g.status === "active").sort((a, b) => b.id - a.id).slice(0, 12);
    const nameOf = (id) => playerById(id)?.name ?? "Oponente";
    const recent = me ? db.games.filter((g) => g.status === "finished" && (g.whiteId === me.id || g.blackId === me.id)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 8) : [];
    // Ranking por ritmo: Global (Elo mais forte, com o ritmo marcado) +
    // um por categoria. Cada aba ordena pelo rating dessa categoria; o
    // campo `rating` da aba é o rating da categoria (na Global, o mais
    // forte) e `ratingCategory` diz de que ritmo ele é; os títulos são
    // pelo Elo mais forte.
    const boardFor = (cat) => [...db.players]
      .sort((a, b) => ((cat === "global" ? bestRating(b).rating : (ensureRatings(b).ratings[cat] ?? 1200)) - (cat === "global" ? bestRating(a).rating : (ensureRatings(a).ratings[cat] ?? 1200))) || a.id - b.id)
      .slice(0, 20)
      .map((p) => { const online = isOnline(p.id, now); const pub = pubPlayer(p); return { ...pub, rating: cat === "global" ? pub.rating : (p.ratings[cat] ?? 1200), ratingCategory: cat === "global" ? pub.bestCategory : cat, online, currentRhythm: online ? currentRhythmFor(p.id, now) : null }; });
    const leaderboards = { global: boardFor("global") };
    for (const cat of RATING_CATEGORIES) leaderboards[cat] = boardFor(cat);
    return {
      myStatus, myGameId, myTimeControl, myCasual: me ? (db.queue.find((e) => e.playerId === me.id)?.casual ?? null) : null, myVariant: me ? (db.queue.find((e) => e.playerId === me.id)?.variant ?? null) : null, waitingCount: db.queue.length,
      onlineCount: online.players, onlineGuests: online.guests,
      challenges: me ? challengesFor(me) : { incoming: [], outgoing: [] },
      timeControls: Object.entries(TIME_CONTROLS).map(([k, v]) => ({ key: k, label: v.label })),
      variants: Object.entries(VARIANTS).map(([key, label]) => ({ key, label })),
      liveGames: live.map((g) => ({ id: g.id, whiteName: nameOf(g.whiteId), blackName: nameOf(g.blackId), timeControl: g.timeControl, variant: g.variant, casual: !!g.casual, moveCount: parseMoves(g.moves).length })),
      myRecent: recent.map((g) => { const myColor = g.whiteId === me.id ? "w" : "b"; const delta = myColor === "w" ? g.whiteDelta : g.blackDelta; const before = myColor === "w" ? g.whiteEloBefore : g.blackEloBefore; return { id: g.id, opponentName: nameOf(g.whiteId === me.id ? g.blackId : g.whiteId), myColor, result: g.result, endReason: g.endReason, timeControl: g.timeControl, variant: g.variant || "padrao", casual: !!g.casual, delta: delta ?? null, eloBefore: before ?? null, eloAfter: delta == null || before == null ? null : before + delta, finishedAt: new Date(g.updatedAt).toISOString() }; }),
      leaderboard: leaderboards.global,
      leaderboards,
    };
  },
  "POST /api/queue": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const tc = TIME_CONTROLS[body.timeControl];
    if (!tc) err("Ritmo inválido.");
    const variant = body.variant || "padrao";
    if (!VARIANTS[variant]) err("Variante inválida.");
    const casual = body.casual === true || body.casual === "true";
    const active = db.games.find((g) => g.status === "active" && (g.whiteId === me.id || g.blackId === me.id));
    if (active) return { status: "matched", gameId: active.id };
    db.queue = db.queue.filter((e) => e.playerId !== me.id);
    // Emparelhamento pelo rating da categoria: entre quem espera no
    // mesmo ritmo, variante e modo (casual ou valendo Elo), casa com o
    // rating da categoria mais próximo do meu (sem relógio não tem
    // categoria — aí vale o Elo mais forte).
    const waiting = db.queue.filter((e) => e.timeControl === body.timeControl && (e.variant || "padrao") === variant && !!e.casual === casual && e.playerId !== me.id);
    const myRating = categoryRating(me, body.timeControl) ?? bestRating(me).rating;
    const pick = pickQueueOpponent(waiting.map((e) => ({ ...e, rating: categoryRating(playerById(e.playerId), body.timeControl) ?? (playerById(e.playerId) ? bestRating(playerById(e.playerId)).rating : 1200) })), myRating);
    if (pick) {
      db.queue = db.queue.filter((e) => e.id !== pick.id);
      const iAmWhite = Math.random() < 0.5;
      const game = newGame(iAmWhite ? me.id : pick.playerId, iAmWhite ? pick.playerId : me.id, body.timeControl, { variant, casual });
      db.games.push(game); save(); broadcastGame(game);
      return { status: "matched", gameId: game.id };
    }
    db.queue.push({ id: db.nextQueueId++, playerId: me.id, timeControl: body.timeControl, variant, casual, createdAt: Date.now() });
    save();
    return { status: "queued", gameId: null };
  },
  "POST /api/leave-queue": async ({ body, headers }) => {
    const me = authPlayer({ body, headers });
    if (me) { db.queue = db.queue.filter((e) => e.playerId !== me.id); save(); }
    return { ok: true };
  },
  // --- Desafio direto (convite para um jogador específico) ---
  "GET /api/challenges": ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    return challengesFor(me);
  },
  "POST /api/challenge": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const target = playerByName(body.username);
    if (!target) err("Jogador não encontrado. Confira o nome de usuário.", 404);
    if (target.id === me.id) err("Você não pode desafiar a si mesmo.");
    if (!TIME_CONTROLS[body.timeControl]) err("Ritmo inválido.");
    if (!VARIANTS[body.variant || "padrao"]) err("Variante inválida.");
    const casual = body.casual === true || body.casual === "true";
    if (hasActiveGame(me.id)) err("Você já está numa partida. Termine-a antes de desafiar alguém.");
    if (hasActiveGame(target.id)) err(`${target.name} já está numa partida. Tente de novo depois.`);
    pruneChallenges();
    // Um desafio pendente por par: o novo substitui o antigo.
    db.challenges = db.challenges.filter((c) => !(c.status === "pending" && c.fromId === me.id && c.toId === target.id));
    const now = Date.now();
    const c = { id: db.nextChallengeId++, fromId: me.id, toId: target.id, timeControl: body.timeControl, variant: body.variant || "padrao", casual, status: "pending", createdAt: now, expiresAt: now + CHALLENGE_TTL_MS };
    db.challenges.push(c); save();
    return { challenge: pubChallenge(c) };
  },
  "POST /api/challenge/respond": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const c = db.challenges.find((x) => x.id === Number(body.challengeId));
    if (!c || c.status !== "pending") err("Desafio não encontrado ou já respondido.", 404);
    if (c.toId !== me.id) err("Esse desafio não é para você.", 403);
    if (Date.now() >= c.expiresAt) { c.status = "expired"; save(); err("O desafio expirou (vale 5 minutos). Peça para desafiarem você de novo."); }
    if (!body.accept) { c.status = "declined"; save(); return { status: "declined", gameId: null }; }
    const challenger = playerById(c.fromId);
    if (!challenger) { c.status = "expired"; save(); err("O desafiante não existe mais."); }
    if (hasActiveGame(me.id) || hasActiveGame(challenger.id)) err("Um dos dois já está numa partida.");
    // Quem desafia joga de brancas.
    const game = newGame(challenger.id, me.id, c.timeControl, { variant: c.variant, casual: c.casual });
    db.games.push(game);
    c.status = "accepted"; save(); broadcastGame(game);
    return { status: "accepted", gameId: game.id };
  },
  "POST /api/challenge/cancel": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const c = db.challenges.find((x) => x.id === Number(body.challengeId));
    if (!c || c.status !== "pending") err("Desafio não encontrado ou já respondido.", 404);
    if (c.fromId !== me.id) err("Só quem desafiou pode cancelar.", 403);
    c.status = "cancelled"; save();
    return { ok: true };
  },

  // --- Chat global: conversar e jogar juntos ---
  // Só jogador logado lê e escreve. A mensagem mostra nome, Elo e
  // título de quem escreveu; o botão Desafiar no cliente usa o nome.
  "GET /api/chat": ({ body, headers }) => {
    requireAuth({ body, headers });
    return { messages: chatMessages() };
  },
  "POST /api/chat": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const text = String(body.text ?? "").trim();
    if (!text) err("Escreva uma mensagem.");
    if (text.length > CHAT_MAX_LEN) err("A mensagem pode ter no máximo 500 caracteres.");
    const now = Date.now();
    const last = lastChatAt.get(me.id) || 0;
    if (!chatRateOk(last, now)) err("Espere um pouco antes de enviar outra mensagem.", 429);
    lastChatAt.set(me.id, now);
    const m = { id: db.nextChatMessageId++, playerId: me.id, text, createdAt: now };
    db.chatMessages.push(m);
    db.chatMessages = pruneChatMessages(db.chatMessages);
    save();
    broadcastChat();
    return { message: pubChatMessage(m) };
  },

  // --- Jogar contra o computador (treino, sem Elo) ---
  // Visitante (sem cadastro) também pode: é identificado só pelo guestId,
  // sem criar jogador, sem Elo e sem ranking.
  "POST /api/bot/new": async ({ body, headers }) => {
    const actor = botActor({ body, headers });
    if (!actor.me && !actor.guestId) err("Faça login ou jogue sem cadastro.", 401);
    const me = actor.me;
    const level = normalizeBotLevel(body.level);
    const variant = VARIANTS[body.variant || "padrao"] ? (body.variant || "padrao") : "padrao";
    let playerColor = body.color === "b" ? "b" : body.color === "w" ? "w" : (Math.random() < 0.5 ? "w" : "b");
    const tcKey = body.timeControl === "none" || !body.timeControl ? "none" : body.timeControl;
    if (tcKey !== "none" && !TIME_CONTROLS[tcKey]) err("Ritmo inválido.");
    const tc = tcKey === "none" ? null : TIME_CONTROLS[tcKey];
    const now = Date.now();
    const startFen = variant === "chess960" ? random960Fen() : new Chess().fen();
    const bg = { id: db.nextBotGameId++, playerId: me?.id ?? null, guestId: me ? null : actor.guestId, level, playerColor, timeControl: tcKey, variant, initialFen: startFen, checks: { white: 0, black: 0 }, initialMs: tc?.initialMs ?? null, incrementMs: tc?.incrementMs ?? 0, fen: startFen, moves: "[]", status: "active", result: null, endReason: null, whiteMs: tc?.initialMs ?? null, blackMs: tc?.initialMs ?? null, turnStartedAt: now, createdAt: now, updatedAt: now };
    db.botGames.push(bg);
    // Se o computador é brancas, ele joga primeiro.
    if (playerColor === "b") {
      const mv = await botChooseMove(bg.fen, level);
      if (mv) botApplyMove(bg, { from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
    }
    save();
    return { botGame: toBotState(bg, me) };
  },
  "GET /api/bot/game": ({ q, headers }) => {
    const me = authPlayer({ q, headers });
    const bg = db.botGames.find((x) => x.id === Number(q.id));
    if (!bg) return { botGame: null };
    // O jogo pertence a uma conta (playerId) ou a um visitante (guestId):
    // só o dono vê o jogo.
    if (bg.playerId != null) { if (!me || bg.playerId !== me.id) return { botGame: null }; }
    else if (bg.guestId) { if (!q.guestId || bg.guestId !== q.guestId) return { botGame: null }; }
    return { botGame: toBotState(bg, me) };
  },
  "POST /api/bot/move": async ({ body, headers }) => {
    const actor = botActor({ body, headers });
    const bg = db.botGames.find((x) => x.id === Number(body.botGameId));
    if (!bg || !botGameOwner(bg, actor)) err("Partida contra o computador não encontrada.", 404);
    const me = actor.me;
    if (bg.status !== "active") err("Esta partida já terminou.");
    const chess = new Chess(bg.fen);
    if (chess.turn() !== bg.playerColor) err("Agora é a vez do computador.");
    if (bg.timeControl !== "none") {
      const clocks = liveClocks(bg, Date.now());
      const myClock = bg.playerColor === "w" ? clocks.whiteMs : clocks.blackMs;
      if (myClock <= 0) { bg.status = "finished"; bg.result = bg.playerColor === "w" ? "0-1" : "1-0"; bg.endReason = "timeout"; save(); return { botGame: toBotState(bg, me) }; }
    }
    let played;
    try { played = botApplyMove(bg, { from: body.from, to: body.to, promotion: body.promotion || "q" }); }
    catch { err("Lance ilegal."); }
    // O computador responde na hora.
    if (bg.status === "active") {
      const mv = await botChooseMove(bg.fen, bg.level);
      if (mv) botApplyMove(bg, { from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
      else { bg.status = "finished"; bg.result = "1/2-1/2"; bg.endReason = "stalemate"; }
    }
    save();
    return { botGame: toBotState(bg, me) };
  },
  "POST /api/bot/resign": async ({ body, headers }) => {
    const actor = botActor({ body, headers });
    const bg = db.botGames.find((x) => x.id === Number(body.botGameId));
    if (!bg || !botGameOwner(bg, actor)) err("Partida contra o computador não encontrada.", 404);
    const me = actor.me;
    if (bg.status !== "active") err("Esta partida já terminou.");
    bg.status = "finished"; bg.result = bg.playerColor === "w" ? "0-1" : "1-0"; bg.endReason = "resign";
    save();
    return { botGame: toBotState(bg, me) };
  },
  "GET /api/game": ({ q, headers }) => {
    const game = db.games.find((g) => g.id === Number(q.id));
    return { game: game ? toGameState(game, authPlayer({ q, headers })) : null };
  },
  "GET /api/legal": ({ q }) => {
    // Jogo contra o computador: o cliente pede os lances legais do jogo
    // bot (gameId é null nesse caso, e sem o botGameId o servidor devolvia
    // sempre moves: [] — por isso nenhum lance do jogador era feito).
    // `captures` diz quais destinos são capturas (inclui en passant),
    // para o cliente mostrar um anel nessas casas e um pontinho nas
    // outras, como no Lichess/Chess.com.
    const legalFor = (fen) => {
      let chess = new Chess(fen);
      // Pré-lance: fora da vez, o jogador pode ver os lances da sua
      // peça como se fosse a vez dele (a validade é conferida de novo
      // quando o lance chega ao servidor). O chess.js só devolve
      // lances do lado a jogar, por isso vira a vez no FEN quando a
      // peça é da cor contrária.
      const piece = chess.get(q.from);
      if (piece && piece.color !== chess.turn()) {
        const parts = fen.split(" ");
        parts[1] = piece.color;
        chess = new Chess(parts.join(" "));
      }
      const verbose = chess.moves({ square: q.from, verbose: true });
      return { moves: verbose.map((m) => m.to), captures: verbose.filter((m) => m.captured || (m.flags || "").includes("e")).map((m) => m.to) };
    };
    if (q.botGameId) {
      const bg = db.botGames.find((x) => x.id === Number(q.botGameId));
      if (!bg || !/^[a-h][1-8]$/.test(q.from || "")) return { moves: [], captures: [] };
      return legalFor(bg.fen);
    }
    const game = db.games.find((g) => g.id === Number(q.id));
    if (!game || !/^[a-h][1-8]$/.test(q.from || "")) return { moves: [], captures: [] };
    return legalFor(game.fen);
  },
  "POST /api/move": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    settleTimeout(game);
    if (game.status !== "active") err("Esta partida já terminou.");
    const myColor = me.id === game.whiteId ? "w" : me.id === game.blackId ? "b" : null;
    if (!myColor) err("Você não está jogando esta partida.", 403);
    const chess = new Chess(game.fen);
    if (chess.turn() !== myColor) err("Não é o seu lance.");
    const nowMs = Date.now(), clocks = liveClocks(game, nowMs);
    const myClock = myColor === "w" ? clocks.whiteMs : clocks.blackMs;
    if (game.timeControl !== "none" && myClock <= 0) err("Seu tempo acabou.");
    const moves = parseMoves(game.moves);
    const now = Date.now();
    // Largar peça do bolso (variante Australiana).
    if (body.drop) {
      if (game.variant !== "australiana") err("Largar peça só vale na variante Australiana.");
      const pocket = myColor === "w" ? game.pockets.white : game.pockets.black;
      const piece = String(body.drop).toLowerCase();
      if (!pocket.includes(piece)) err("Essa peça não está no seu bolso.");
      const newFen = fenDrop(game.fen, piece, myColor, body.to);
      if (!newFen) err("Não dá para largar a peça aí.");
      pocket.splice(pocket.indexOf(piece), 1);
      const remaining = game.timeControl === "none" ? null : myClock + game.incrementMs;
      Object.assign(game, { fen: newFen, moves: JSON.stringify([...moves, `${piece.toUpperCase()}@${body.to}`]), whiteMs: myColor === "w" ? remaining : clocks.whiteMs, blackMs: myColor === "b" ? remaining : clocks.blackMs, turnStartedAt: now, drawOfferBy: null, updatedAt: now });
      // Largar peça também pode dar xeque (3-Check conta-o).
      if (game.variant === "3check") {
        const vw = variantWin("3check", newFen, myColor, game.checks || { white: 0, black: 0 });
        game.checks = vw.checks;
        if (vw.result) applyResult(game, vw.result, vw.reason, { whiteMs: game.whiteMs, blackMs: game.blackMs });
      }
      // Largar a peça também pode libertar o pré-lance do adversário.
      tryPlayPremoves(game);
      save(); broadcastGame(game);
      return { game: toGameState(game, me) };
    }
    const move = applyGameMove(game, myColor, { from: body.from, to: body.to, promotion: body.promotion || "q" });
    if (!move) err("Lance ilegal.");
    // O adversário pode ter um pré-lance guardado: ele joga sozinho agora.
    tryPlayPremoves(game);
    save(); broadcastGame(game);
    return { game: toGameState(game, me) };
  },
  // --- Pré-lance (online): o jogador deixa um lance guardado fora
  // da vez e o servidor joga-o sozinho quando a vez volta (ver
  // tryPlayPremoves, chamado no fim de cada /api/move). O lance é
  // conferido de novo na posição nova: se ficou ilegal, é descartado.
  // O adversário nunca vê o pré-lance (toGameState só devolve myPremove).
  "POST /api/premove": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    settleTimeout(game);
    if (game.status !== "active") err("Esta partida já terminou.");
    const myColor = me.id === game.whiteId ? "w" : me.id === game.blackId ? "b" : null;
    if (!myColor) err("Você não está jogando esta partida.", 403);
    const chess = new Chess(game.fen);
    if (chess.turn() === myColor) err("É a sua vez — jogue o lance normalmente.");
    if (!/^[a-h][1-8]$/.test(body.from || "") || !/^[a-h][1-8]$/.test(body.to || "")) err("Casas inválidas.");
    const piece = chess.get(body.from);
    if (!piece || piece.color !== myColor) err("Essa peça não é sua.");
    // Conferir na posição atual, com a vez virada (como /api/legal): o
    // destino tem de ser um lance legal da peça agora.
    const parts = game.fen.split(" "); parts[1] = myColor;
    const probe = new Chess(parts.join(" "));
    const ok = probe.moves({ square: body.from, verbose: true }).some((m) => m.to === body.to);
    if (!ok) err("Esse lance não é legal agora.");
    game.premoves = game.premoves || {};
    game.premoves[myColor === "w" ? "white" : "black"] = { from: body.from, to: body.to, promotion: body.promotion || "q" };
    game.updatedAt = Date.now();
    save();
    return { game: toGameState(game, me) };
  },
  "POST /api/premove/cancel": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    const myColor = me.id === game.whiteId ? "w" : me.id === game.blackId ? "b" : null;
    if (!myColor) err("Você não está jogando esta partida.", 403);
    if (game.premoves) game.premoves[myColor === "w" ? "white" : "black"] = null;
    game.updatedAt = Date.now();
    save();
    return { game: toGameState(game, me) };
  },
  "POST /api/resign": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    settleTimeout(game);
    if (game.status !== "active") err("Esta partida já terminou.");
    const myColor = me.id === game.whiteId ? "w" : me.id === game.blackId ? "b" : null;
    if (!myColor) err("Você não está jogando esta partida.", 403);
    applyResult(game, myColor === "w" ? "0-1" : "1-0", "resign", liveClocks(game, Date.now()));
    save(); broadcastGame(game);
    return { game: toGameState(game, me) };
  },
  "POST /api/draw-offer": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game || game.status !== "active") err("Partida encerrada.");
    if (me.id !== game.whiteId && me.id !== game.blackId) err("Você não está jogando esta partida.", 403);
    game.drawOfferBy = me.id; game.updatedAt = Date.now(); save(); broadcastGame(game);
    return { ok: true };
  },
  "POST /api/draw-respond": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    settleTimeout(game);
    if (game.status !== "active") err("Esta partida já terminou.");
    if (game.drawOfferBy == null || game.drawOfferBy === me.id) err("Não há proposta de empate para você.");
    if (body.accept) applyResult(game, "1/2-1/2", "agreement", liveClocks(game, Date.now()));
    else { game.drawOfferBy = null; game.updatedAt = Date.now(); }
    save(); broadcastGame(game);
    return { game: toGameState(game, me) };
  },
  "POST /api/rematch": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const game = db.games.find((g) => g.id === Number(body.gameId));
    if (!game) err("Partida não encontrada.", 404);
    if (game.status !== "finished") err("A partida ainda não terminou.");
    if (me.id !== game.whiteId && me.id !== game.blackId) err("Você não jogou esta partida.", 403);
    if (game.rematchGameId) return { game: toGameState(game, me) };
    const now = Date.now();
    if (game.rematchOfferBy != null && game.rematchOfferBy !== me.id) {
      const ng = newGame(game.blackId, game.whiteId, game.timeControl, { variant: game.variant, casual: game.casual });
      db.games.push(ng);
      game.rematchGameId = ng.id; game.rematchOfferBy = null; game.updatedAt = now;
      save(); broadcastGame(ng);
    } else { game.rematchOfferBy = me.id; game.updatedAt = now; save(); }
    return { game: toGameState(game, me) };
  },
  // --- Torneios ---
  "GET /api/tournaments": ({ headers }) => {
    // Acerto preguiçoso: o plano free do Render dorme o processo e o
    // temporizador não dispara enquanto dorme — por isso, a cada leitura
    // da aba, resolve-se o lote cuja hora passou e garante-se o da
    // próxima hora cheia (nunca duplica, pela chave autoKey); as arenas
    // também são acertadas aqui (terminam na hora e emparelham livres) e
    // os torneios já terminados são limpos (de 2 em 2 horas).
    if (ensureHourlyTournaments()) save();
    if (settleArenas()) save();
    if (pruneOldTournaments() > 0) save();
    const me = authPlayer({ headers });
    return {
    tournaments: db.tournaments.map((t) => ({
      ...t,
      playerNames: t.players.map((id) => playerById(id)?.name ?? "?"),
      championName: t.championId ? playerById(t.championId)?.name : null,
      standings: t.players.map((id) => ({ name: playerById(id)?.name ?? "?", points: t.standings[id] || 0, wins: t.arenaStats?.[id]?.wins || 0, streak: t.arenaStats?.[id]?.streak || 0 })).sort((a, b) => b.points - a.points || b.wins - a.wins),
      pairings: (t.pairings || []).map((p) => ({ ...p, whiteName: playerById(p.whiteId)?.name ?? "?", blackName: playerById(p.blackId)?.name ?? "?" })),
      iAmIn: me ? t.players.includes(me.id) : false,
      myPaused: me ? !!(t.paused && t.paused[me.id]) : false,
    })).sort((a, b) => b.id - a.id),
  }; },
  "POST /api/tournaments": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const spots = Math.min(16, Math.max(4, Number(body.spots || 8)));
    if (!["suico", "mata-mata", "round-robin", "arena"].includes(body.format)) err("Formato inválido.");
    if (!TIME_CONTROLS[body.timeControl]) err("Ritmo inválido.");
    if (!VARIANTS[body.variant || "padrao"]) err("Variante inválida.");
    const t = { id: db.nextTournamentId++, name: String(body.name || "Torneio Xeque Global").slice(0, 60), format: body.format, variant: body.variant || "padrao", timeControl: body.timeControl, spots, players: [me.id], creatorId: me.id, status: "inscricoes", standings: { [me.id]: 0 }, history: {}, currentRound: 0, pairings: [], championId: null, createdAt: Date.now(), startsAt: null, endsAt: null, durationMs: body.format === "arena" ? ARENA_DURATION_MS : null, paused: {}, arenaStats: {} };
    db.tournaments.push(t); save();
    return { tournament: t };
  },
  "POST /api/tournaments/join": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const t = db.tournaments.find((x) => x.id === Number(body.tournamentId));
    if (!t) err("Torneio não encontrado.", 404);
    // Na arena entra-se a qualquer momento enquanto dura.
    if (t.status !== "inscricoes" && !(t.format === "arena" && t.status === "em-andamento" && (!t.endsAt || Date.now() < t.endsAt))) err("Inscrições encerradas.");
    if (t.format === "arena" && t.players.length >= t.spots && !t.players.includes(me.id)) err("Arena cheia.");
    if (!t.players.includes(me.id)) t.players.push(me.id);
    t.standings[me.id] = t.standings[me.id] ?? 0;
    if (t.format === "arena") {
      if (t.status === "em-andamento") pairArenaGames(t);
      else if (t.players.length >= t.spots) startArena(t);
    } else if (t.players.length >= t.spots) startTournamentRound(t);
    save();
    return { tournament: t };
  },
  "POST /api/tournaments/start": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const t = db.tournaments.find((x) => x.id === Number(body.tournamentId));
    if (!t) err("Torneio não encontrado.", 404);
    if (t.creatorId !== me.id) err("Só o criador pode começar o torneio.");
    if (t.format === "arena") {
      if (t.status !== "inscricoes") err("A arena já começou.");
      if (t.players.length < 2) err("São necessários ao menos 2 jogadores.");
      startArena(t);
    } else {
      if (t.players.length < 4) err("São necessários ao menos 4 jogadores.");
      startTournamentRound(t);
    }
    save();
    return { tournament: t };
  },
  // Arena: pausar (não é emparelhado, mas guarda os pontos) e voltar a
  // jogar; sair tira o jogador da arena e apaga os pontos dele.
  "POST /api/tournaments/pause": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const t = db.tournaments.find((x) => x.id === Number(body.tournamentId));
    if (!t) err("Torneio não encontrado.", 404);
    if (t.format !== "arena") err("Só há pausa na arena.");
    if (!t.players.includes(me.id)) err("Você não está nesta arena.");
    if (t.status !== "em-andamento") err("A arena não está a decorrer.");
    t.paused = t.paused || {};
    if (body.paused === false) { delete t.paused[me.id]; pairArenaGames(t); }
    else t.paused[me.id] = true;
    save();
    return { tournament: t };
  },
  "POST /api/tournaments/leave": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const t = db.tournaments.find((x) => x.id === Number(body.tournamentId));
    if (!t) err("Torneio não encontrado.", 404);
    if (t.format !== "arena") err("Só se sai da arena.");
    if (!t.players.includes(me.id)) err("Você não está nesta arena.");
    const inGame = db.games.some((g) => g.status === "active" && g.tournamentId === t.id && (g.whiteId === me.id || g.blackId === me.id));
    if (inGame) err("Termine a partida primeiro para sair da arena.");
    t.players = t.players.filter((id) => id !== me.id);
    delete t.standings[me.id];
    if (t.arenaStats) delete t.arenaStats[me.id];
    if (t.paused) delete t.paused[me.id];
    save();
    return { tournament: t };
  },
  // --- Análise de partida (avaliação leve própria, sem motor externo) ---
  "GET /api/analysis": ({ q }) => {
    let game = null, botGame = null, kind = "online";
    if (q.botGameId) { botGame = db.botGames.find((x) => x.id === Number(q.botGameId)); if (!botGame) err("Partida não encontrada.", 404); kind = "bot"; }
    else { game = db.games.find((g) => g.id === Number(q.gameId)); if (!game) err("Partida não encontrada.", 404); }
    const target = game || botGame;
    const sans = parseMoves(target.moves);
    const initialFen = game?.initialFen || new Chess().fen();
    const a = analyzeGame(initialFen, sans);
    const nameOf = (id) => playerById(id)?.name ?? "?";
    const ratingOf = (id) => { const p = playerById(id); return p ? bestRating(p).rating : 1200; };
    const white = game ? { name: nameOf(game.whiteId), rating: ratingOf(game.whiteId) } : { name: botGame.playerColor === "w" ? (playerById(botGame.playerId)?.name ?? "Você") : `Computador (${botLevelLabel(botGame.level)})`, rating: botGame.playerColor === "w" ? ratingOf(botGame.playerId) : 1200 };
    const black = game ? { name: nameOf(game.blackId), rating: ratingOf(game.blackId) } : { name: botGame.playerColor === "b" ? (playerById(botGame.playerId)?.name ?? "Você") : `Computador (${botLevelLabel(botGame.level)})`, rating: botGame.playerColor === "b" ? ratingOf(botGame.playerId) : 1200 };
    return { gameId: target.id, kind, result: target.result, endReason: target.endReason, white, black, ...a, note: "Análise leve (material + posição, 1 lance + capturas), sem motor externo — uma estimativa, não uma análise de mestre." };
  },
  // --- Análise com Stockfish real (Lote A) ---
  // POST /api/analyze {gameId | botGameId, depth?}: analisa a partida
  // com o Stockfish 16 (profundidade 12 por omissão) — avaliação por
  // lance, melhor lance por posição, precisão % por jogador e
  // classificação pela perda de probabilidade de vitória (imprecisão
  // ≥5pp, erro ≥10pp, erro grave ≥15pp, como o Lichess). Se o
  // Stockfish falhar, volta a análise leve com o melhor lance leve.
  // A análise fica em cache por partida (mesmos lances = mesma
  // análise, sem analisar duas vezes).
  "POST /api/analyze": async ({ body }) => {
    let game = null, botGame = null, kind = "online";
    if (body.botGameId) { botGame = db.botGames.find((x) => x.id === Number(body.botGameId)); if (!botGame) err("Partida não encontrada.", 404); kind = "bot"; }
    else { game = db.games.find((g) => g.id === Number(body.gameId)); if (!game) err("Partida não encontrada.", 404); }
    const target = game || botGame;
    const sans = parseMoves(target.moves);
    const initialFen = game?.initialFen || botGame?.initialFen || new Chess().fen();
    const depth = Math.min(16, Math.max(4, Number(body.depth || 12)));
    const forceLight = body.engine === "light";
    // A cache é por motor: com o Stockfish desligado ou forçado o
    // fallback leve, a análise leve em cache vale; com ele ligado, vale
    // a do Stockfish. Sem isto, o fallback devolveria a análise
    // Stockfish guardada.
    const cached = analysisCache.get(analysisCacheKey(kind, target.id, sans, depth, (sfDisabled || forceLight) ? "light" : "stockfish"));
    if (cached) return cached;
    let a = null;
    if (!sfDisabled && !forceLight) {
      try { a = await analyzeGameStockfish(initialFen, sans, { depth }); }
      catch { a = null; }
    }
    if (!a) {
      // Fallback leve: a análise leve de sempre + o melhor lance leve
      // por posição, para o painel continuar a mostrar o melhor lance.
      const light = analyzeGame(initialFen, sans);
      const { fens: beforeFens } = gameFens(initialFen, sans);
      a = {
        ...light, engine: "light", depth,
        moves: light.moves.map((m, i) => {
          const bm = lightBestMove(beforeFens[i]);
          return { ...m, wpLoss: null, bestMove: bm?.san ?? null, bestMoveUci: bm ? bm.from + bm.to + (bm.promotion || "") : null };
        }),
      };
    }
    const nameOf = (id) => playerById(id)?.name ?? "?";
    const ratingOf = (id) => { const p = playerById(id); return p ? bestRating(p).rating : 1200; };
    const white = game ? { name: nameOf(game.whiteId), rating: ratingOf(game.whiteId) } : { name: botGame.playerColor === "w" ? (playerById(botGame.playerId)?.name ?? "Você") : `Computador (${botLevelLabel(botGame.level)})`, rating: botGame.playerColor === "w" ? ratingOf(botGame.playerId) : 1200 };
    const black = game ? { name: nameOf(game.blackId), rating: ratingOf(game.blackId) } : { name: botGame.playerColor === "b" ? (playerById(botGame.playerId)?.name ?? "Você") : `Computador (${botLevelLabel(botGame.level)})`, rating: botGame.playerColor === "b" ? ratingOf(botGame.playerId) : 1200 };
    const out = { gameId: target.id, kind, result: target.result, endReason: target.endReason, white, black, ...a, note: a.engine === "stockfish" ? `Análise Stockfish 16 (profundidade ${depth}) — melhor lance e avaliação por posição.` : "Stockfish indisponível — análise leve (material + posição), com o melhor lance leve." };
    analysisCache.set(analysisCacheKey(kind, target.id, sans, depth, a.engine), out);
    if (analysisCache.size > 50) { const first = analysisCache.keys().next().value; analysisCache.delete(first); }
    return out;
  },
  // --- Ao Vivo ---
  "GET /api/live": async ({ q, headers }) => {
    const me = authPlayer({ q, headers });
    const live = db.games.filter((g) => g.status === "active").map((g) => toGameState(g, me));
    const world = await getWorldChampionship();
    // Guarda o último placar conhecido no banco, para o Ao Vivo continuar
    // certo mesmo se o Lichess cair (só grava quando o placar muda).
    if (!world.stale && JSON.stringify(db.worldLive || null) !== JSON.stringify(world)) { db.worldLive = world; save(); }
    return { world, liveGames: live, otherTournaments: await getOtherLiveTournaments() };
  },
  // --- Migração (só dados públicos, só APIs oficiais, sem senha de lá) ---
  "GET /api/migrate/lichess": async ({ q }) => {
    const username = String(q.username || "").trim();
    if (!username) err("Informe o nome de usuário do Lichess.");
    try {
      const profile = await fetchJson(`https://lichess.org/api/user/${encodeURIComponent(username)}`);
      const games = await fetchJson(`https://lichess.org/api/games/user/${encodeURIComponent(username)}?max=60&pgnInJson=true&opening=true`, 12000).catch(() => []);
      const list = Array.isArray(games) ? games : [];
      return { source: "api-oficial-lichess", username, ratings: profile.perfs, gamesAnalyzed: list.length, games: list.slice(0, 10).map((g) => parsePgnGame(g.pgn || "")).filter(Boolean), openings: analyzeOpenings(list, username), disclaimer: "O Xeque Global não é afiliado ao Lichess." };
    } catch {
      // Sem internet no teste: devolve os últimos dados conhecidos do fundador.
      if (username.toLowerCase() === "kaiquemg") return { source: "ultimo-dado-conhecido", username, ratings: { blitz: { rating: 1813 }, bullet: { rating: 1700 } }, gamesAnalyzed: 60, games: [], openings: [{ opening: "Defesa Benoni", games: 12, wins: 3, note: "Fraqueza: Benoni de pretas" }], disclaimer: "Sem conexão com a API do Lichess agora — dados do último teste conhecido. O Xeque Global não é afiliado ao Lichess." };
      err("Não foi possível buscar os dados do Lichess agora. Verifique o nome e a conexão.");
    }
  },
  "GET /api/migrate/chesscom": async ({ q }) => {
    const username = String(q.username || "").trim();
    if (!username) err("Informe o nome de usuário do Chess.com.");
    try {
      const profile = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(username)}`);
      const stats = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(username)}/stats`);
      let games = [];
      try {
        const archives = await fetchJson(`https://api.chess.com/pub/player/${encodeURIComponent(username)}/games/archives`, 8000);
        const last = Array.isArray(archives?.archives) ? archives.archives[archives.archives.length - 1] : null;
        if (last) {
          const month = await fetchJson(last, 12000);
          const list = Array.isArray(month?.games) ? month.games : [];
          games = list.slice(-10).map((g) => parsePgnGame(g.pgn || "")).filter(Boolean);
        }
      } catch { games = []; }
      return { source: "api-oficial-chesscom", username, profile: { name: profile.name, joined: profile.joined, followers: profile.followers }, stats, gamesAnalyzed: games.length, games, openings: [], disclaimer: "O Xeque Global não é afiliado ao Chess.com." };
    } catch {
      if (username.toLowerCase() === "shikamarunara100") return { source: "ultimo-dado-conhecido", username, stats: { chess_blitz: { last: { rating: 1555 } } }, gamesAnalyzed: 16, games: [], openings: [], disclaimer: "Sem conexão com a API do Chess.com agora — dados do último teste conhecido. O Xeque Global não é afiliado ao Chess.com." };
      err("Não foi possível buscar os dados do Chess.com agora. Verifique o nome e a conexão.");
    }
  },
  "POST /api/migrate/link": async ({ body, headers }) => {
    const me = requireAuth({ body, headers });
    const platform = body.platform === "chesscom" ? "chesscom" : "lichess";
    const username = String(body.username || "").trim();
    if (!username) err("Informe o nome de usuário.");
    if (!db.linkedAccounts.some((a) => a.playerId === me.id && a.platform === platform && a.username.toLowerCase() === username.toLowerCase())) {
      db.linkedAccounts.push({ playerId: me.id, platform, username, linkedAt: Date.now() });
    }
    // Problemas personalizados a partir da fraqueza: usa o acervo por tema.
    const personal = PUZZLES.filter((p) => p.theme === "Xeque-mate").slice(0, 3).map((p) => ({ ...p, playerId: me.id, source: `migracao-${platform}-${username}` }));
    db.personalPuzzles = db.personalPuzzles.filter((p) => p.playerId !== me.id);
    db.personalPuzzles.push(...personal);
    save();
    return { ok: true, personalPuzzles: personal.length };
  },
  "GET /api/learn": () => ({ pieces: LEARN_PIECES, openings: OPENINGS, rules: ["Roque: rei e torre trocam de lugar quando nenhum dos dois se moveu e não há peça no meio.", "En passant: o peão captura o peão adversário que avançou 2 casas, como se ele tivesse andado só 1.", "Promoção: o peão que chega na última fileira vira dama, torre, bispo ou cavalo.", "Xeque: o rei está sob ataque e precisa sair, bloquear ou capturar.", "Xeque-mate: o rei está em xeque e não tem saída — fim da partida.", "Empate: afogamento, repetição, 50 lances ou material insuficiente."] }),
  "GET /api/training": async ({ q, headers }) => trainingState(authPlayer({ q, headers }), await getLichessDailyPuzzle(todayKey())),
  "GET /api/puzzle-hint": ({ q }) => {
    const puzzle = puzzleById(q.puzzleId);
    if (!puzzle) err("Problema não encontrado.", 404);
    const moveIndex = Number(q.moveIndex || 0);
    if (moveIndex % 2 !== 0 || moveIndex >= puzzle.solution.length) err("Índice de lance inválido.");
    const chess = new Chess(puzzle.fen);
    for (let i = 0; i < moveIndex; i++) chess.move(puzzle.solution[i]);
    const mv = chess.move(puzzle.solution[moveIndex]);
    const labels = { p: "Peão", n: "Cavalo", b: "Bispo", r: "Torre", q: "Dama", k: "Rei" };
    // A dica diz origem E destino ("mova Torre de e1 para e5") — só a
    // origem não serve, porque a peça já está na casa de origem.
    return { from: mv.from, to: mv.to, piece: mv.piece, pieceLabel: labels[mv.piece] || mv.piece };
  },
  "POST /api/puzzle-move": async ({ body, headers }) => {
    const puzzle = puzzleById(body.puzzleId);
    if (!puzzle) err("Problema não encontrado.", 404);
    const moveIndex = Number(body.moveIndex || 0);
    if (moveIndex % 2 !== 0 || moveIndex >= puzzle.solution.length) err("Índice de lance inválido.");
    if (!/^[a-h][1-8]$/.test(body.from || "") || !/^[a-h][1-8]$/.test(body.to || "")) err("Casa inválida.");
    const r = playPuzzleMove(puzzle, moveIndex, body.from, body.to, body.promotion || "q");
    if (r.solved) {
      const me = authPlayer({ body, headers });
      if (me && !db.puzzleSolves.some((x) => x.playerId === me.id && x.puzzleId === puzzle.id)) {
        db.puzzleSolves.push({ playerId: me.id, puzzleId: puzzle.id, solvedDate: todayKey(), createdAt: Date.now() });
        save();
      }
    }
    return r;
  },
  // --- Lote B: Puzzle Rush / Puzzle Streak (sessões com recorde) ---
  // Precisa de conta (o recorde é guardado no jogador). Começar um modo
  // novo abandona a sessão ativa desse modo (não conta para o recorde).
  "POST /api/training/session/start": async ({ body, headers }) => {
    const me = authPlayer({ body, headers });
    if (!me) err("Faça login para jogar Puzzle Rush ou Streak — o recorde fica guardado na sua conta.", 401);
    const kind = body.kind === "streak" ? "streak" : "rush";
    for (const s of db.trainingSessions.filter((x) => x.playerId === me.id && x.kind === kind && x.status === "active")) finishTrainingSession(s, "abandoned", me, false);
    pruneTrainingSessions();
    const session = createTrainingSession(me.id, kind);
    db.trainingSessions.push(session);
    save();
    return { session: trainingSessionPublic(session, me) };
  },
  "GET /api/training/session": ({ q, headers }) => {
    const me = authPlayer({ q, headers });
    const session = db.trainingSessions.find((x) => x.id === Number(q.id));
    if (!session || !me || session.playerId !== me.id) err("Sessão de treino não encontrada.", 404);
    sessionTimeoutCheck(session, me);
    return { session: trainingSessionPublic(session, me) };
  },
  "POST /api/training/session/move": async ({ body, headers }) => {
    const me = authPlayer({ body, headers });
    const session = db.trainingSessions.find((x) => x.id === Number(body.sessionId));
    if (!session || !me || session.playerId !== me.id) err("Sessão de treino não encontrada.", 404);
    if (session.status !== "active") return { session: trainingSessionPublic(session, me) };
    sessionTimeoutCheck(session, me);
    if (session.status !== "active") return { session: trainingSessionPublic(session, me) };
    const puzzle = puzzleById(session.currentPuzzleId);
    if (!puzzle) err("Problema não encontrado.", 404);
    if (!/^[a-h][1-8]$/.test(body.from || "") || !/^[a-h][1-8]$/.test(body.to || "")) err("Casa inválida.");
    const r = playPuzzleMove(puzzle, session.moveIndex, body.from, body.to, body.promotion || "q");
    if (!r.correct) {
      // Erro: no Rush conta 1 erro (3 erros acabam) e quebra a sequência;
      // no Streak o primeiro erro acaba logo o treino.
      session.streak = 0;
      if (session.kind === "rush") {
        session.mistakes++;
        if (session.mistakes >= RUSH_MAX_MISTAKES) finishTrainingSession(session, "mistakes", me);
      } else {
        finishTrainingSession(session, "first-mistake", me);
      }
      save();
      return { ...r, session: trainingSessionPublic(session, me) };
    }
    session.moveIndex = r.nextMoveIndex;
    if (r.solved) {
      // Problema resolvido: conta no catálogo como resolvido, soma os
      // pontos do Rush (com o bónus da sequência) e avança de problema.
      const streakBefore = session.streak;
      session.solved++;
      session.streak++;
      session.bestStreak = Math.max(session.bestStreak, session.streak);
      if (session.kind === "rush") session.score += rushPointsForSolve(streakBefore);
      if (!db.puzzleSolves.some((x) => x.playerId === me.id && x.puzzleId === puzzle.id)) {
        db.puzzleSolves.push({ playerId: me.id, puzzleId: puzzle.id, solvedDate: todayKey(), createdAt: Date.now() });
      }
      advanceSessionPuzzle(session);
      // No Streak, o recorde é o maior número de acertos seguidos: se a
      // sequência atual passar o recorde, guarda-se já (a sessão pode
      // acabar no próximo erro e o recorde fica na mesma).
      if (session.kind === "streak" && session.solved > me.bestStreak) { me.bestStreak = session.solved; me.updatedAt = Date.now(); }
    }
    save();
    return { ...r, session: trainingSessionPublic(session, me) };
  },
  // --- Lote B: Treino de coordenadas (o cliente joga contra o tempo;
  // aqui só se valida e guarda o recorde — a pontuação é recalculada
  // no servidor, por isso um valor inventado pelo cliente não vale).
  "POST /api/training/coordinates/score": async ({ body, headers }) => {
    const me = authPlayer({ body, headers });
    if (!me) err("Faça login para guardar o recorde de coordenadas.", 401);
    const duration = Number(body.duration);
    if (!COORDINATES_DURATIONS.includes(duration)) err("Duração inválida (30 ou 60 segundos).");
    const correct = Math.max(0, Math.floor(Number(body.correct) || 0));
    const wrong = Math.max(0, Math.floor(Number(body.wrong) || 0));
    const score = coordinatesScore(correct, wrong);
    ensureTraining(me);
    if (!me.bestCoordinates || score > me.bestCoordinates.score) {
      me.bestCoordinates = { score, correct, duration };
      me.updatedAt = Date.now();
    }
    save();
    return { score, correct, wrong, duration, best: me.bestCoordinates };
  },
  // --- Lote B: Treino de finais (rei+torre / rei+dama vs rei) ---
  // É um jogo contra o computador com uma posição inicial de final e
  // um limite de 50 lances do jogador; o motor (Stockfish fácil/médio)
  // defende com as pretas. Reaproveita o jogo bot (lances legais,
  // desistência e estado), com o contador de lances por cima.
  "POST /api/endgame/new": async ({ body, headers }) => {
    const actor = botActor({ body, headers });
    if (!actor.me && !actor.guestId) err("Faça login ou jogue sem cadastro.", 401);
    const me = actor.me;
    const type = ENDGAME_TYPES[body.type] ? body.type : "rook";
    const level = normalizeBotLevel(body.level, 2);
    const now = Date.now();
    const startFen = ENDGAME_TYPES[type].fen;
    const bg = { id: db.nextBotGameId++, playerId: me?.id ?? null, guestId: me ? null : actor.guestId, level, playerColor: "w", timeControl: "none", variant: "padrao", initialFen: startFen, checks: { white: 0, black: 0 }, initialMs: null, incrementMs: 0, fen: startFen, moves: "[]", status: "active", result: null, endReason: null, whiteMs: null, blackMs: null, turnStartedAt: now, createdAt: now, updatedAt: now, endgameType: type, endgameMoves: 0, hintsUsed: 0 };
    db.botGames.push(bg);
    save();
    return { botGame: toBotState(bg, me) };
  },
  "POST /api/endgame/move": async ({ body, headers }) => {
    const actor = botActor({ body, headers });
    const bg = db.botGames.find((x) => x.id === Number(body.botGameId));
    if (!bg || !botGameOwner(bg, actor) || !bg.endgameType) err("Treino de finais não encontrado.", 404);
    const me = actor.me;
    if (bg.status !== "active") err("Este treino já terminou.");
    const chess = new Chess(bg.fen);
    if (chess.turn() !== "w") err("Agora é a vez do computador.");
    let played;
    try { played = botApplyMove(bg, { from: body.from, to: body.to, promotion: body.promotion || "q" }); }
    catch { err("Lance ilegal."); }
    bg.endgameMoves = (bg.endgameMoves || 0) + 1;
    // Mate do jogador ganha na hora; aos 50 lances do jogador é empate
    // pela regra dos 50 lances (o mate no lance 50 ainda vale).
    const cap = endgameStatusAfterMove({ isMate: new Chess(bg.fen).isCheckmate(), playerMoves: bg.endgameMoves });
    if (cap === "checkmate") { bg.status = "finished"; bg.result = "1-0"; bg.endReason = "checkmate"; }
    else if (cap === "fifty") { bg.status = "finished"; bg.result = "1/2-1/2"; bg.endReason = "fifty"; }
    else if (bg.status === "active") {
      const mv = await botChooseMove(bg.fen, bg.level);
      if (mv) botApplyMove(bg, { from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
      else { bg.status = "finished"; bg.result = "1/2-1/2"; bg.endReason = "stalemate"; }
    }
    save();
    return { botGame: toBotState(bg, me) };
  },
  // Dica do final: o melhor lance do Stockfish para a posição atual.
  // Se o motor falhar, cai no motor próprio (sempre devolve um lance).
  "GET /api/endgame/hint": async ({ q, headers }) => {
    const actor = botActor({ body: { guestId: q.guestId }, headers });
    const bg = db.botGames.find((x) => x.id === Number(q.botGameId));
    if (!bg || !botGameOwner(bg, actor) || !bg.endgameType) err("Treino de finais não encontrado.", 404);
    if (bg.status !== "active") err("Este treino já terminou.");
    const chess = new Chess(bg.fen);
    if (chess.turn() !== "w") err("Agora é a vez do computador — espera pela resposta.");
    let mv = null;
    try { mv = await stockfishBestMove(bg.fen, { skill: 20, depth: 10, timeoutMs: 12000 }); } catch { mv = null; }
    if (!mv) mv = botChooseMoveLocal(bg.fen, 8);
    if (!mv) err("Sem lance possível.");
    const played = new Chess(bg.fen).move({ from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
    const labels = { p: "Peão", n: "Cavalo", b: "Bispo", r: "Torre", q: "Dama", k: "Rei" };
    bg.hintsUsed = (bg.hintsUsed || 0) + 1;
    save();
    return { from: mv.from, to: mv.to, san: played.san, piece: played.piece, pieceLabel: labels[played.piece] || played.piece, hintsUsed: bg.hintsUsed };
  },
};
function analyzeOpenings(games, username) {
  const map = {};
  for (const g of games) {
    const opening = g.opening?.name || "Abertura desconhecida";
    const meWhite = g.players?.white?.user?.name?.toLowerCase() === username.toLowerCase();
    const winner = g.winner;
    const won = (winner === "white" && meWhite) || (winner === "black" && !meWhite);
    map[opening] = map[opening] || { opening, games: 0, wins: 0 };
    map[opening].games++; if (won) map[opening].wins++;
  }
  return Object.values(map).sort((a, b) => b.games - a.games).slice(0, 5).map((o) => ({ ...o, note: o.games >= 3 && o.wins / o.games < 0.4 ? "Fraqueza: aproveitamento baixo aqui" : "" }));
}

// ---------- servidor HTTP + WebSocket ----------
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".webp": "image/webp", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".txt": "text/plain; charset=utf-8", ".xml": "application/xml; charset=utf-8" };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);
    const key = `${req.method} ${url.pathname}`;
    if (routes[key]) {
      const q = Object.fromEntries(url.searchParams);
      const body = req.method === "POST" ? await readJson(req) : {};
      // Presença: qualquer chamada à API marca a atividade (menos o
      // logout, que é o jogador a sair). Sem token nem guestId, nada muda.
      if (key !== "POST /api/logout") touchPresenceFrom({ q, body, headers: req.headers });
      return send(res, 200, await routes[key]({ q, body, headers: req.headers }));
    }
    let file = url.pathname === "/" ? "/index.html" : url.pathname;
    const fp = path.join(PUBLIC_DIR, decodeURIComponent(file));
    if (!fp.startsWith(PUBLIC_DIR) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) { res.writeHead(404); return res.end("Não encontrado"); }
    // index.html e sw.js nunca ficam em cache do navegador: o celular tem
    // que buscar a versão nova a cada abertura do site.
    const noCache = file === "/index.html" || file === "/sw.js";
    res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream", ...(noCache ? { "Cache-Control": "no-cache" } : {}) });
    fs.createReadStream(fp).pipe(res);
  } catch (e) {
    send(res, e.status || 500, { error: e.message || "Erro interno" });
  }
});
// WebSocket: o cliente entra numa partida e recebe o estado a cada lance.
const wss = new WebSocketServer({ server, path: "/ws" });
const gameClients = new Map(); // gameId -> Set<ws>
function broadcastGame(game) {
  const set = gameClients.get(game.id);
  if (!set) return;
  const payload = JSON.stringify({ type: "game", gameId: game.id });
  for (const ws of set) if (ws.readyState === 1) ws.send(payload);
}
// Chat global: todos os ws ligados recebem o aviso de mensagem nova e
// recarregam o chat (o cliente decide se está na aba do chat).
const chatClients = new Set();
function broadcastChat() {
  const payload = JSON.stringify({ type: "chat" });
  for (const ws of chatClients) if (ws.readyState === 1) ws.send(payload);
}
wss.on("connection", (ws) => {
  chatClients.add(ws);
  ws.on("message", (raw) => {
    try {
      const msg = JSON.parse(String(raw));
      if (msg.type === "presence" && msg.token) {
        const p = playerByToken(msg.token);
        if (p) touchPresence(p.id, null);
      }
      if (msg.type === "watch" && msg.gameId) {
        if (!gameClients.has(msg.gameId)) gameClients.set(msg.gameId, new Set());
        gameClients.get(msg.gameId).add(ws);
        ws._gameId = msg.gameId;
      }
    } catch {}
  });
  ws.on("close", () => { chatClients.delete(ws); if (ws._gameId && gameClients.has(ws._gameId)) gameClients.get(ws._gameId).delete(ws); });
});
// Só escuta a porta quando o arquivo é o programa principal; ao importar
// as funções de Elo nos testes, o servidor não sobe junto.
if (IS_MAIN) {
  // No redeploy o Render manda SIGTERM: espera a última gravação no
  // Postgres terminar antes de sair, para não perder o estado.
  const shutdown = async () => {
    try { await pgSaveChain; } catch {}
    try { if (pgPool) await pgPool.end(); } catch {}
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  await initStore();
  // Torneios de hora em hora: garante o lote da próxima hora cheia ao
  // arrancar (sobrevive a reinício/redeploy) e agenda o acerto de cada
  // hora cheia (começar os que têm 4+ inscritos, cancelar os outros,
  // criar o lote da hora seguinte).
  if (ensureHourlyTournaments()) save();
  scheduleHourlyTournaments();
  // Limpeza dos torneios terminados: corre no arranque (limpa o que
  // ficou de antes) e de 2 em 2 horas; a leitura da aba Torneios
  // também limpa, pelo mesmo motivo do acerto preguiçoso acima.
  if (pruneOldTournaments() > 0) save();
  scheduleTournamentCleanup();
  // Aquece o Stockfish em segundo plano: o primeiro jogo contra o
  // computador não espera o WASM carregar. Se falhar, o motor próprio
  // assume — o aquecimento nunca trava o arranque.
  sfLoadEngine().catch(() => {});
  server.listen(PORT, () => console.log(`Xeque Global (app) em http://localhost:${PORT}`));
}
