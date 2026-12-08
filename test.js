// Teste local do Xeque Global (app): roda com `npm test` (o servidor precisa
// estar rodando em outra aba com `npm start`, ou use PORT=3000).
// Cobre: saúde, registro/login, fila + partida entre 2 jogadores, lances,
// Elo, treino, torneio, ao vivo, migração e recuperação de senha.
// A fórmula do Elo é importada do servidor (o listen só roda como programa
// principal, por isso importar aqui não sobe outro servidor).
import { eloDelta, eloDrawDelta, eloK, eloLoss, ensureStateTable, loadStateFromPool, saveStateToPool, createHourlyTournaments, settleHourlyTournaments, hourStartMs, nextHourMs, HOURLY_TOURNAMENTS, evaluateFen, classifyLoss, accuracyFor, analyzeGame, parsePgnGame, onlineCounts, touchPresence, ONLINE_WINDOW_MS, lichessDailyToPuzzle, getLichessDailyPuzzle, ARENA_DURATION_MS, arenaResultPoints, arenaStandings, pairArenaGames, settleArenas, botChooseMove, botChooseMoveLocal, botWeakMove, materialScoreFen, SF_CONFIG, BOT_LEVELS, normalizeBotLevel, botLevelLabel, stockfishBestMove, stockfishEval, analyzeGameStockfish, winProbCp, classifyWpLoss, lightBestMove, categoryForTimeControl, ratingDeltas, bestRating, migrateLegacyRatings, titleFor, variantWin, kingSquare, pickQueueOpponent, analysisCacheKey, disableStockfishForTest, enableStockfishForTest, gameFens, getOtherLiveTournaments, clearOtherLiveCacheForTest, getWorldChampionship, clearWorldCacheForTest, worldScoreFromResults, worldNextGameText, WORLD_CACHE_MS, chatRateOk, pruneChatMessages, PUZZLES, validatePuzzleSolution, playPuzzleMove, rushPointsForSolve, streakDifficulty, coordinatesScore, createTrainingSession, finishTrainingSession, trainingSessionPublic, endgameStatusAfterMove, RUSH_DURATION_MS, RUSH_MAX_MISTAKES, ENDGAME_MAX_MOVES, COORDINATES_DURATIONS, ENDGAME_TYPES, pruneOldTournaments, TOURNAMENT_CLEANUP_MS } from "./server.js";
import { Chess } from "chess.js";
import fs from "node:fs";
import WebSocket from "ws";
const BASE = process.env.BASE || "http://localhost:3000";
// O que está gravado no disco (data.json, quando não há DATABASE_URL) —
// é o que um servidor reiniciado carregaria. Ler o ficheiro de novo é a
// prova de que o ranking foi mesmo salvo, e não só mudado na memória.
const savedState = () => JSON.parse(fs.readFileSync(new URL("./data.json", import.meta.url), "utf8"));
const diskPlayer = (name) => savedState().players.find((p) => p.name === name);
const diskGame = (id) => savedState().games.find((g) => g.id === id);
const results = [];
function check(name, ok, detail = "") { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); }
async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: "Bearer " + opts.token } : {}) }, ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j;
}
const post = (p, b, token) => api(p, { method: "POST", body: JSON.stringify(b || {}), token });
// Partida ativa de um jogador no lobby (myGameId); null se não está a jogar.
const dbGamesLive = (lobby) => (lobby.myGameId ? { gameId: lobby.myGameId } : null);
const tag = Date.now().toString(36);
const u1 = "TesteA" + tag, u2 = "TesteB" + tag;
let t1, t2, gameId;
try {
  const h = await api("/api/health");
  check("saúde /api/health", h.ok === true, `jogadores=${h.players}`);
  check("persistência: /api/health diz onde grava (postgres com DATABASE_URL, senão data.json)", h.storage === "postgres" || h.storage === "data.json", `storage=${h.storage}`);

  // Banco de dados (Postgres): o estado inteiro vive numa só linha
  // xeque_state (id=1, data jsonb). Não há Postgres real neste ambiente,
  // por isso o round-trip é verificado com um pool simulado que executa
  // o mesmo SQL (CREATE TABLE / SELECT / INSERT ... ON CONFLICT).
  class FakePool {
    constructor() { this.rows = new Map(); }
    async query(text, params) {
      if (text.includes("CREATE TABLE")) return { rows: [] };
      if (text.includes("SELECT data FROM xeque_state")) {
        const d = this.rows.get(1);
        return { rows: d === undefined ? [] : [{ data: d }] };
      }
      if (text.includes("INSERT INTO xeque_state")) {
        this.rows.set(1, JSON.parse(params[0]));
        return { rows: [] };
      }
      throw new Error("query inesperada no FakePool: " + text);
    }
  }
  const fakeState = {
    players: [{ id: 1, name: "Kaique", rating: 2500, wins: 3, draws: 1, losses: 0, country: "Brasil" }, { id: 2, name: "Ana", rating: 1240, wins: 1, draws: 1, losses: 2, country: "Brasil" }],
    games: [{ id: 1, whiteId: 1, blackId: 2, result: "1-0", whiteDelta: 5, blackDelta: -5 }],
    tournaments: [{ id: 1, name: "Torneio Mensal", players: [1, 2], status: "inscricoes" }],
    challenges: [], botGames: [], recoveryCodes: [], sessions: {}, linkedAccounts: [], personalPuzzles: [], puzzleSolves: [], queue: [],
    nextPlayerId: 3, nextGameId: 2, nextQueueId: 1, nextTournamentId: 2, nextChallengeId: 1, nextBotGameId: 1,
  };
  const fakePool = new FakePool();
  await ensureStateTable(fakePool);
  check("banco: tabela vazia devolve null na primeira vez", (await loadStateFromPool(fakePool)) === null);
  await saveStateToPool(fakePool, fakeState);
  const loadedState = await loadStateFromPool(fakePool);
  check("banco: save/load não perde players, Elo, vitórias/empates/derrotas, jogos e torneios", JSON.stringify(loadedState) === JSON.stringify(fakeState), `players=${loadedState?.players?.length} jogos=${loadedState?.games?.length} torneios=${loadedState?.tournaments?.length}`);
  fakeState.players[0].rating = 2510; fakeState.players[0].wins = 4;
  await saveStateToPool(fakePool, fakeState);
  const loadedState2 = await loadStateFromPool(fakePool);
  check("banco: upsert atualiza a mesma linha (não duplica o estado)", loadedState2.players[0].rating === 2510 && loadedState2.players[0].wins === 4 && loadedState2.players.length === 2, `Elo=${loadedState2.players[0].rating} ${loadedState2.players[0].wins}V`);

  // Matemática do Elo — K da FIDE por jogador: K=40 para jogador novo (menos
  // de 30 partidas), depois K=20 com Elo < 2400 e K=10 com Elo >= 2400.
  // Cada lado usa o seu K, por isso ganho e perda não precisam ser iguais.
  check("Elo K: jogador novo tem K=40 até 30 partidas", eloK(1200, 0) === 40 && eloK(1200, 29) === 40 && eloK(2500, 29) === 40);
  check("Elo K: depois de 30 partidas, K=20 com Elo < 2400 e K=10 com Elo >= 2400", eloK(1200, 30) === 20 && eloK(2399, 100) === 20 && eloK(2400, 100) === 10 && eloK(2500, 100) === 10);
  check("Elo: jogador novo (K=40) vencendo um igual ganha +20", eloDelta(1500, 1500, 40) === 20);
  check("Elo: jogador de 2500 (K=10) vencendo um igual ganha +5", eloDelta(2500, 2500, 10) === 5);
  check("Elo: 2500 (K=10) vence 1200 = +1 (quase nada, era o esperado)", eloDelta(2500, 1200, 10) === 1, `+${eloDelta(2500, 1200, 10)}`);
  check("Elo: 1200 novo (K=40) vence 2500 = +40 para o fraco", eloDelta(1200, 2500, 40) === 40, `+${eloDelta(1200, 2500, 40)}`);
  check("Elo: 2500 (K=10) perdendo para 1200 perde no máximo 10", eloLoss(2500, 1200, 10) === -10);
  check("Elo: 1800 (K=20) vence 1600 = +5; 1600 (K=20) vence 1800 = +15", eloDelta(1800, 1600, 20) === 5 && eloDelta(1600, 1800, 20) === 15, `+${eloDelta(1800, 1600, 20)} / +${eloDelta(1600, 1800, 20)}`);

  // Análise de partida (avaliação leve própria: material + posição, 1
  // lance + capturas, sem motor externo).
  const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  check("análise: posição inicial vale 0 e 1.e4 é bom para as brancas", evaluateFen(START_FEN) === 0 && evaluateFen("rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1") > 0);
  check("análise: xeque-mate no tabuleiro vale ±100000", evaluateFen("rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3") === -100000);
  check("análise: classificação por perda (melhor/bom/imprecisão/erro/erro grave)", classifyLoss(0).key === "best" && classifyLoss(20).key === "good" && classifyLoss(60).key === "inaccuracy" && classifyLoss(150).key === "mistake" && classifyLoss(300).key === "blunder");
  check("análise: precisão 100% sem perda, 50% com perda média de 100 cp, nula sem lances", accuracyFor([0, 0, 0]) === 100 && accuracyFor([100, 100]) === 50 && accuracyFor([]) === null);
  const scholar = analyzeGame(START_FEN, ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"]);
  check("análise: mate do pastor — Nf6 é erro grave (deixa mate em 1) e Qxf7# é o melhor lance", scholar.moves.length === 7 && scholar.moves[5].classification === "blunder" && scholar.moves[6].classification === "best" && scholar.moves[6].evalCp >= 90000, `Nf6=${scholar.moves[5].classification} Qxf7#=${scholar.moves[6].classification}`);
  // A avaliação leve é de 1 lance: com a escala em centipawns ela vê
  // Bc4 como erro (prefere Qxf7+ a ganhar peão no imediato), por isso
  // a precisão das brancas fica em 78% — alta na mesma face às pretas.
  check("análise: mate do pastor — brancas com precisão alta, pretas com precisão baixa", scholar.whiteAccuracy >= 70 && scholar.blackAccuracy < 50, `brancas=${scholar.whiteAccuracy}% pretas=${scholar.blackAccuracy}%`);
  const fools = analyzeGame(START_FEN, ["f3", "e5", "g4", "Qh4#"]);
  check("análise: mate do louco — g4 é erro grave e Qh4# é o melhor lance", fools.moves[2].classification === "blunder" && fools.moves[3].classification === "best");
  check("análise: cada lance traz avaliação e FEN para rever a partida", scholar.moves.every((m) => typeof m.evalCp === "number" && typeof m.fen === "string" && m.fen.includes(" ")) && scholar.initialFen === START_FEN && typeof scholar.initialEval === "number");
  const pgnGame = parsePgnGame('[White "Ana"]\n[Black "Beto"]\n[Result "1-0"]\n[Opening "Mate do pastor"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0');
  check("migração: PGN vira lances + FENs (sem mostrar o PGN bruto)", !!pgnGame && pgnGame.moves.length === 7 && pgnGame.fens.length === 8 && pgnGame.white === "Ana" && pgnGame.black === "Beto" && pgnGame.result === "1-0" && !("pgn" in pgnGame), `lances=${pgnGame?.moves.length}`);
  const ddForte = eloDrawDelta(2500, 1200, 10, 40), ddFraco = eloDrawDelta(1200, 2500, 40, 10);
  check("Elo: empate 2500 (K=10) x 1200 (K=40) — o forte perde 5 e o fraco ganha 20", ddForte.da === -5 && ddForte.db === 20 && ddFraco.da === 20 && ddFraco.db === -5, `forte ${ddForte.da} / fraco ${ddForte.db}`);
  check("Elo: empate entre iguais não muda nada", eloDrawDelta(1500, 1500, 40, 40).da === 0 && eloDrawDelta(1500, 1500, 40, 40).db === 0);

  const r1 = await post("/api/register", { username: u1, password: "senha123", country: "Brasil" });
  t1 = r1.token; check("registro jogador 1", r1.profile.name === u1 && r1.profile.rating === 1200);
  const r2 = await post("/api/register", { username: u2, password: "senha123", country: "Brasil" });
  t2 = r2.token; check("registro jogador 2", r2.profile.rating === 1200);
  const bad = await post("/api/login", { username: u1, password: "errada" }).then(() => false).catch(() => true);
  check("login com senha errada é recusado", bad);
  const noAcct = await post("/api/login", { username: "Ninguem" + tag, password: "qualquer" }).then(() => "").catch((e) => e.message);
  check("login de conta inexistente avisa que a conta não existe (não erro genérico)", noAcct.includes("não existe neste servidor") && noAcct.includes("crie a conta novamente"));
  // Jogadores online: quem chama a API com token conta como online; cada
  // jogador conta uma só vez, mesmo com várias abas; o visitante (sem
  // conta) conta à parte. Sem atividade por 2 minutos, sai da conta.
  const onlineBefore = (await api("/api/health")).online;
  const guestsBefore = (await api("/api/health")).onlineGuests;
  await api("/api/lobby", { token: t1 });
  await api("/api/lobby", { token: t2 });
  const onlineAfter = await api("/api/health");
  check("online: dois jogadores ligados contam 2", onlineAfter.online === onlineBefore + 2 && onlineAfter.onlineGuests === guestsBefore, `online=${onlineAfter.online} (antes ${onlineBefore})`);
  await api("/api/lobby", { token: t1 }); // segunda aba do mesmo jogador
  const onlineDup = (await api("/api/health")).online;
  check("online: o mesmo jogador em duas abas conta só 1", onlineDup === onlineBefore + 2, `online=${onlineDup}`);
  const lobbyOnline = await api("/api/lobby", { token: t1 });
  check("online: /api/lobby devolve onlineCount igual ao /api/health", lobbyOnline.onlineCount === onlineDup && lobbyOnline.onlineGuests === guestsBefore, `lobby=${lobbyOnline.onlineCount}`);
  const guestOnlineId = "g-" + tag + "online1";
  await api(`/api/lobby?guestId=${guestOnlineId}`);
  const onlineGuest = await api("/api/health");
  check("online: visitante conta à parte (onlineGuests +1, jogadores sem mudar)", onlineGuest.onlineGuests === guestsBefore + 1 && onlineGuest.online === onlineBefore + 2, `visitantes=${onlineGuest.onlineGuests} jogadores=${onlineGuest.online}`);
  // WebSocket: dois jogadores novos (sem nenhuma chamada REST) contam só
  // pela ligação, e a segunda ligação do mesmo jogador não duplica.
  const rOn3 = await post("/api/register", { username: "OnlineC" + tag, password: "senha123" });
  const rOn4 = await post("/api/register", { username: "OnlineD" + tag, password: "senha123" });
  const wsBase = BASE.replace(/^http/, "ws") + "/ws";
  const openWs = (token) => new Promise((resolve, reject) => { const ws = new WebSocket(wsBase); ws.on("open", () => { ws.send(JSON.stringify({ type: "presence", token })); resolve(ws); }); ws.on("error", reject); });
  const wsA = await openWs(rOn3.token), wsB = await openWs(rOn4.token);
  await new Promise((r) => setTimeout(r, 300));
  const onlineWs = (await api("/api/health")).online;
  check("online: dois jogadores ligados por WebSocket contam 2", onlineWs === onlineBefore + 4, `online=${onlineWs} (antes ${onlineBefore})`);
  const wsA2 = await openWs(rOn3.token); // segunda aba do mesmo jogador
  await new Promise((r) => setTimeout(r, 300));
  const onlineWsDup = (await api("/api/health")).online;
  check("online: o mesmo jogador com dois WebSockets conta só 1", onlineWsDup === onlineBefore + 4, `online=${onlineWsDup}`);
  wsA.close(); wsB.close(); wsA2.close();
  // Expirar: sem esperar 2 minutos de verdade — o relógio simulado prova
  // que a atividade velha sai da conta (funções puras sobre o mapa).
  touchPresence(999001, null, 1000);
  touchPresence(null, "g-fake-guest-999", 1000);
  check("online: atividade recente conta (jogador e visitante)", onlineCounts(1000).players === 1 && onlineCounts(1000).guests === 1);
  check("online: depois de 2 minutos sem atividade o número cai", onlineCounts(1000 + ONLINE_WINDOW_MS + 1).players === 0 && onlineCounts(1000 + ONLINE_WINDOW_MS + 1).guests === 0, `janela=${ONLINE_WINDOW_MS}ms`);

  const founder = await post("/api/register", { username: "KaiqueTeste" + tag, password: "senha123" });
  check("conta nova Kaique é jogador normal: começa com 1200 Elo, sem título", founder.profile.rating === 1200 && !founder.profile.title, `Elo=${founder.profile.rating}`);
  const restoreOther = await post("/api/founder/restore", {}, t1).then(() => false).catch(() => true);
  check("outra conta não consegue restaurar o fundador", restoreOther);
  const restored = await post("/api/founder/restore", {}, founder.token);
  check("restaurar fundador põe 2500 Elo e o título XGM", restored.profile.rating === 2500 && restored.profile.title?.abbr === "XGM" && restored.profile.title?.founder === true, `Elo=${restored.profile.rating}`);

  const q1 = await post("/api/queue", { timeControl: "5+0" }, t1);
  check("jogador 1 entra na fila", q1.status === "queued");
  const q2 = await post("/api/queue", { timeControl: "5+0" }, t2);
  check("jogador 2 casa partida (matchmaking)", q2.status === "matched" && q2.gameId, `jogo=${q2.gameId}`);
  gameId = q2.gameId;
  let g = (await api(`/api/game?id=${gameId}`, { token: t1 })).game;
  check("partida criada com relógio 5+0", g.status === "active" && g.whiteMs === 300000);
  const whiteToken = g.white.id === r1.profile.id ? t1 : t2;
  const blackToken = whiteToken === t1 ? t2 : t1;
  const m1 = await post("/api/move", { gameId, from: "e2", to: "e4" }, whiteToken);
  check("lance e2-e4 aceito", m1.game.moves.includes("e4"));
  const m2 = await post("/api/move", { gameId, from: "e7", to: "e5" }, blackToken);
  check("lance e7-e5 aceito", m2.game.moves.includes("e5"));
  const illegal = await post("/api/move", { gameId, from: "e4", to: "e6" }, whiteToken).then(() => false).catch(() => true);
  check("lance ilegal recusado", illegal);
  const res = await post("/api/resign", { gameId }, blackToken);
  check("desistência encerra a partida", res.game.status === "finished" && res.game.result === "1-0");
  const lobby = await api("/api/lobby", { token: t1 });
  const elo1 = lobby.leaderboard.find((p) => p.name === u1)?.rating;
  check("Elo atualizado no ranking após a partida (vencedor sobe, perdedor desce)", elo1 !== 1200, `Elo ${u1}=${elo1} (quem desistiu perde Elo)`);
  // Delta de Elo guardado na partida: dois jogadores novos (K=40) com 1200,
  // vencedor +20, perdedor -20.
  check("fim da partida guarda o delta de Elo e o Elo de antes (vencedor +20, perdedor -20)", res.game.whiteDelta === 20 && res.game.blackDelta === -20 && res.game.whiteEloBefore === 1200 && res.game.blackEloBefore === 1200, `whiteDelta=${res.game.whiteDelta} blackDelta=${res.game.blackDelta}`);
  const lbWhite = lobby.leaderboard.find((p) => p.id === res.game.white.id);
  const lbBlack = lobby.leaderboard.find((p) => p.id === res.game.black.id);
  check("vitória soma 1 vitória ao vencedor e 1 derrota ao perdedor no ranking", lbWhite?.wins === 1 && lbWhite?.rating === 1220 && lbBlack?.losses === 1 && lbBlack?.rating === 1180, `brancas ${lbWhite?.rating} ${lbWhite?.wins}V · pretas ${lbBlack?.rating} ${lbBlack?.losses}D`);
  const recent1 = lobby.myRecent.find((x) => x.id === gameId);
  check("partidas recentes mostram o delta de Elo da partida", recent1?.delta === (recent1?.myColor === "w" ? 20 : -20) && recent1?.eloBefore === 1200 && recent1?.eloAfter === 1200 + recent1.delta, `delta=${recent1?.delta} Elo ${recent1?.eloBefore} → ${recent1?.eloAfter}`);
  // Ranking salvo a cada partida: o fim da partida grava logo no disco
  // (Elo, vitórias/empates/derrotas e delta), não só na memória — o
  // data.json lido de novo é o que um servidor reiniciado carregaria.
  const dResW = diskPlayer(lbWhite.name), dResB = diskPlayer(lbBlack.name), dgRes = diskGame(gameId);
  check("ranking salvo: após a desistência, o disco tem o mesmo Elo Blitz e V/D do ranking", dResW?.ratings?.blitz === lbWhite.rating && dResW?.wins === lbWhite.wins && dResB?.ratings?.blitz === lbBlack.rating && dResB?.losses === lbBlack.losses, `disco blitz ${dResW?.ratings?.blitz} ${dResW?.wins}V · ${dResB?.ratings?.blitz} ${dResB?.losses}D`);
  check("ranking salvo: após a desistência, o disco tem o delta de Elo guardado na partida", dgRes?.status === "finished" && dgRes?.whiteDelta === res.game.whiteDelta && dgRes?.blackDelta === res.game.blackDelta, `whiteDelta=${dgRes?.whiteDelta} blackDelta=${dgRes?.blackDelta}`);
  const eloBeforeDouble = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  const resignAgain = await post("/api/resign", { gameId }, blackToken).then(() => false).catch(() => true);
  const drawAgain = await post("/api/draw-respond", { gameId, accept: true }, whiteToken).then(() => false).catch(() => true);
  const eloAfterDouble = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  check("Elo não é aplicado duas vezes: desistir/aceitar empate de novo numa partida terminada é recusado e o Elo não muda", resignAgain && drawAgain && eloBeforeDouble === eloAfterDouble, `Elo ${eloBeforeDouble} → ${eloAfterDouble}`);

  // Desafio direto (convite por nome de usuário)
  const noUser = await post("/api/challenge", { username: "Ninguem" + tag, timeControl: "3+2" }, t1).then(() => false).catch(() => true);
  check("desafio para usuário inexistente é recusado", noUser);
  const selfCh = await post("/api/challenge", { username: u1, timeControl: "3+2" }, t1).then(() => false).catch(() => true);
  check("desafio para si mesmo é recusado", selfCh);
  const ch = await post("/api/challenge", { username: u2, timeControl: "3+2", variant: "padrao" }, t1);
  check("desafio direto criado (pendente)", !!ch.challenge?.id && ch.challenge.status === "pending");
  const inc = await api("/api/challenges", { token: t2 });
  check("desafiado vê o desafio recebido", inc.incoming.some((c) => c.id === ch.challenge.id && c.fromName === u1));
  const out = await api("/api/challenges", { token: t1 });
  check("desafiante vê o desafio enviado", out.outgoing.some((c) => c.id === ch.challenge.id));
  const cancel = await post("/api/challenge/cancel", { challengeId: ch.challenge.id }, t1);
  check("desafiante pode cancelar o desafio", cancel.ok === true);
  const ch2 = await post("/api/challenge", { username: u2, timeControl: "3+2", variant: "padrao" }, t1);
  const dec = await post("/api/challenge/respond", { challengeId: ch2.challenge.id, accept: false }, t2);
  check("desafiado pode recusar o desafio", dec.status === "declined");
  const ch3 = await post("/api/challenge", { username: u2, timeControl: "3+2", variant: "padrao" }, t1);
  const acc = await post("/api/challenge/respond", { challengeId: ch3.challenge.id, accept: true }, t2);
  check("aceitar o desafio cria a partida", !!acc.gameId);
  const cg = (await api(`/api/game?id=${acc.gameId}`, { token: t1 })).game;
  check("quem desafia joga de brancas", cg.white.id === r1.profile.id && cg.status === "active");
  // Empate por acordo na partida do desafio: draws++ para os dois e delta guardado.
  await post("/api/draw-offer", { gameId: acc.gameId }, t1);
  const drawRes = await post("/api/draw-respond", { gameId: acc.gameId, accept: true }, t2);
  check("empate por acordo encerra a partida", drawRes.game.status === "finished" && drawRes.game.result === "1/2-1/2");
  check("empate guarda o delta de Elo dos dois lados", drawRes.game.whiteDelta != null && drawRes.game.blackDelta != null && Math.abs(drawRes.game.whiteDelta + drawRes.game.blackDelta) <= 1, `whiteDelta=${drawRes.game.whiteDelta} blackDelta=${drawRes.game.blackDelta}`);
  const lbDraw = await api("/api/lobby", { token: t1 });
  check("empate soma 1 empate aos dois jogadores no ranking", lbDraw.leaderboard.find((p) => p.name === u1)?.draws === 1 && lbDraw.leaderboard.find((p) => p.name === u2)?.draws === 1);
  const me1 = await api("/api/me", { token: t1 });
  check("perfil mostra vitórias, empates, derrotas e Elo (1V ou 1D + 1E após vitória/derrota e empate)", me1.profile.draws === 1 && (me1.profile.wins + me1.profile.losses) === 1 && me1.profile.rating !== 1200, `${me1.profile.wins}V ${me1.profile.draws}E ${me1.profile.losses}D · Elo ${me1.profile.rating}`);
  const recentDraw = lbDraw.myRecent.find((x) => x.id === acc.gameId);
  check("partidas recentes mostram o delta do empate (desafiante é brancas)", recentDraw?.myColor === "w" && recentDraw?.delta === drawRes.game.whiteDelta, `delta=${recentDraw?.delta}`);
  const dDraw1 = diskPlayer(u1), dDraw2 = diskPlayer(u2), dgDraw = diskGame(acc.gameId);
  check("ranking salvo: após o empate, o disco tem 1 empate para os dois e o delta na partida", dDraw1?.draws === 1 && dDraw2?.draws === 1 && dgDraw?.status === "finished" && dgDraw?.result === "1/2-1/2" && dgDraw?.whiteDelta === drawRes.game.whiteDelta && dgDraw?.blackDelta === drawRes.game.blackDelta, `empates=${dDraw1?.draws}/${dDraw2?.draws} delta=${dgDraw?.whiteDelta}/${dgDraw?.blackDelta}`);

  // Chat global: conversar e jogar juntos.
  check("chat: anti-spam é 1 mensagem a cada 2 segundos (função pura)", chatRateOk(0, 1999) === false && chatRateOk(0, 2000) === true && chatRateOk(1000, 3000) === true);
  check("chat: guardar só as últimas 100 mensagens (função pura)", pruneChatMessages(Array.from({ length: 105 }, (_, i) => ({ id: i + 1 }))).length === 100);
  const chatEmpty = await api("/api/chat", { token: t1 });
  check("chat: GET /api/chat devolve a lista de mensagens", Array.isArray(chatEmpty.messages));
  const chatNoAuth = await api("/api/chat").then(() => false).catch(() => true);
  check("chat: sem login não lê o chat", chatNoAuth);
  const chatPostNoAuth = await post("/api/chat", { text: "olá" }).then(() => false).catch(() => true);
  check("chat: sem login não escreve no chat", chatPostNoAuth);
  const chatEmptyMsg = await post("/api/chat", { text: "   " }, t1).then(() => false).catch(() => true);
  check("chat: mensagem vazia é recusada", chatEmptyMsg);
  const chatLong = await post("/api/chat", { text: "x".repeat(501) }, t1).then(() => false).catch(() => true);
  check("chat: mensagem com mais de 500 caracteres é recusada", chatLong);
  const chatSent = await post("/api/chat", { text: "Olá, pessoal! Alguém para um Blitz 3+0?" }, t1);
  check("chat: jogador logado envia mensagem (com nome, Elo e hora)", !!chatSent.message?.id && chatSent.message?.name === u1 && typeof chatSent.message?.rating === "number" && !!chatSent.message?.createdAt, `nome=${chatSent.message?.name}`);
  const chatSpam = await post("/api/chat", { text: "de novo logo" }, t1).then(() => false).catch((e) => /Espere/.test(e.message));
  check("chat: segunda mensagem logo a seguir é barrada pelo anti-spam", chatSpam);
  await new Promise((r) => setTimeout(r, 2100));
  const chatSent2 = await post("/api/chat", { text: "Agora posso falar de novo." }, t1);
  check("chat: depois de 2 segundos pode enviar de novo", !!chatSent2.message?.id);
  const chatList = await api("/api/chat", { token: t2 });
  check("chat: outro jogador lê as mensagens (últimas 100)", chatList.messages.some((m) => m.text.includes("Blitz")) && chatList.messages.length <= 100, `mensagens=${chatList.messages.length}`);
  check("chat: a mensagem guardada no disco sobrevive a reinício (data.json)", (savedState().chatMessages || []).some((m) => m.text.includes("Blitz")));
  // WebSocket: quem está ligado recebe a mensagem nova em tempo real.
  const chatWs = await openWs(t2);
  const chatWsMsg = new Promise((resolve) => { chatWs.on("message", (raw) => { try { const m = JSON.parse(String(raw)); if (m.type === "chat") resolve(true); } catch {} }); setTimeout(() => resolve(false), 5000); });
  await new Promise((r) => setTimeout(r, 2100));
  await post("/api/chat", { text: "Mensagem ao vivo pelo WebSocket!" }, t1);
  check("chat: WebSocket avisa quem está ligado quando chega mensagem nova", await chatWsMsg);
  chatWs.close();
  // Desafiar a partir do chat: a mensagem traz o nome e o Elo de quem
  // escreveu, e o desafio direto por esse nome funciona.
  await post("/api/chat", { text: "Opa! Topo um Blitz 3+0." }, t2);
  const chatList2 = await api("/api/chat", { token: t1 });
  const chatMsgFrom = chatList2.messages.find((m) => m.name === u2);
  check("chat: a mensagem mostra quem escreveu (nome e Elo)", !!chatMsgFrom && typeof chatMsgFrom.rating === "number", `de=${chatMsgFrom?.name}`);
  const chFromChat = await post("/api/challenge", { username: chatMsgFrom.name, timeControl: "3+0", variant: "padrao" }, t1);
  check("chat: dá para desafiar o jogador da mensagem (desafio direto pelo nome)", !!chFromChat.challenge?.id && chFromChat.challenge.toName === u2);
  await post("/api/challenge/cancel", { challengeId: chFromChat.challenge.id }, t1);
  // A página tem a aba do chat global.
  const chatHome = await fetch(BASE + "/").then((r) => r.text());
  check("chat: a página tem a aba 💬 Chat global com campo e botão de enviar", chatHome.includes("💬 Chat global") && chatHome.includes('id="chatInput"') && chatHome.includes('id="chatSend"') && chatHome.includes("data-chat-challenge"));

  // Xeque-mate (mate do louco) numa partida de desafio: o fim por mate
  // também grava logo o ranking no disco.
  const mateW = (await api("/api/me", { token: t1 })).profile, mateB = (await api("/api/me", { token: t2 })).profile;
  const chM = await post("/api/challenge", { username: u2, timeControl: "3+2", variant: "padrao" }, t1);
  const accM = await post("/api/challenge/respond", { challengeId: chM.challenge.id, accept: true }, t2);
  await post("/api/move", { gameId: accM.gameId, from: "f2", to: "f3" }, t1);
  await post("/api/move", { gameId: accM.gameId, from: "e7", to: "e5" }, t2);
  await post("/api/move", { gameId: accM.gameId, from: "g2", to: "g4" }, t1);
  const mateRes = await post("/api/move", { gameId: accM.gameId, from: "d8", to: "h4" }, t2);
  check("xeque-mate encerra a partida (mate do louco, pretas vencem)", mateRes.game.status === "finished" && mateRes.game.result === "0-1" && mateRes.game.endReason === "checkmate", `resultado=${mateRes.game.result} motivo=${mateRes.game.endReason}`);
  const expWin = eloDelta(mateB.ratings.blitz, mateW.ratings.blitz, eloK(mateB.ratings.blitz, mateB.ratingGames.blitz));
  const expLoss = eloLoss(mateW.ratings.blitz, mateB.ratings.blitz, eloK(mateW.ratings.blitz, mateW.ratingGames.blitz));
  const dMateW = diskPlayer(u1), dMateB = diskPlayer(u2), dgMate = diskGame(accM.gameId);
  check("ranking salvo: após o xeque-mate, o disco tem o Elo Blitz novo e 1D/1V de cada lado", dMateW?.ratings?.blitz === mateW.ratings.blitz + expLoss && dMateW?.losses === mateW.losses + 1 && dMateB?.ratings?.blitz === mateB.ratings.blitz + expWin && dMateB?.wins === mateB.wins + 1, `disco blitz ${u1}=${dMateW?.ratings?.blitz} ${dMateW?.losses}D · ${u2}=${dMateB?.ratings?.blitz} ${dMateB?.wins}V`);
  check("ranking salvo: após o xeque-mate, o disco tem o delta guardado na partida", dgMate?.status === "finished" && dgMate?.endReason === "checkmate" && dgMate?.whiteDelta === expLoss && dgMate?.blackDelta === expWin, `whiteDelta=${dgMate?.whiteDelta} blackDelta=${dgMate?.blackDelta}`);

  // Xeque e xeque-mate no estado da partida: é a partir destes campos
  // que o cliente mostra o aviso de xeque e a tela de "Xeque-mate!".
  check("xeque-mate: o estado expõe inCheck/isCheckmate e indica o vencedor (pretas)", mateRes.game.inCheck === true && mateRes.game.isCheckmate === true && mateRes.game.result === "0-1", `inCheck=${mateRes.game.inCheck} mate=${mateRes.game.isCheckmate}`);
  const mateRead = (await api(`/api/game?id=${accM.gameId}`, { token: t1 })).game;
  check("xeque-mate: GET /api/game também expõe inCheck/isCheckmate", mateRead.inCheck === true && mateRead.isCheckmate === true && mateRead.status === "finished");
  // Xeque sem mate (1.e4 e5 2.Dh5 Cc6 3.Dxf7+): o rei fica em xeque mas
  // a partida continua — o aviso de xeque aparece sem a tela de mate.
  // (Sem o bispo em c4, Dxf7+ não é mate: o rei pode comer a dama.)
  const chC = await post("/api/challenge", { username: u2, timeControl: "3+2", variant: "padrao" }, t1);
  const accC = await post("/api/challenge/respond", { challengeId: chC.challenge.id, accept: true }, t2);
  await post("/api/move", { gameId: accC.gameId, from: "e2", to: "e4" }, t1);
  await post("/api/move", { gameId: accC.gameId, from: "e7", to: "e5" }, t2);
  await post("/api/move", { gameId: accC.gameId, from: "d1", to: "h5" }, t1);
  await post("/api/move", { gameId: accC.gameId, from: "b8", to: "c6" }, t2);
  const checkRes = await post("/api/move", { gameId: accC.gameId, from: "h5", to: "f7" }, t1);
  check("xeque sem mate: Qxf7+ deixa o rei em xeque e a partida continua", checkRes.game.status === "active" && checkRes.game.inCheck === true && checkRes.game.isCheckmate === false, `lance=${checkRes.game.moves.at(-1)} inCheck=${checkRes.game.inCheck}`);
  // Fecha a partida do teste (rei come a dama e brancas desistem), para
  // os testes seguintes poderem pôr os mesmos jogadores na fila.
  await post("/api/move", { gameId: accC.gameId, from: "e8", to: "f7" }, t2);
  const checkEnd = await post("/api/resign", { gameId: accC.gameId }, t1);
  check("xeque sem mate: após o xeque a partida continua e pode terminar (desistência)", checkEnd.game.status === "finished" && checkEnd.game.result === "0-1");

  // Fim por tempo (bandeira): era o caso que não gravava o ranking. A
  // bandeira só é descoberta quando alguém lê a partida (GET /api/game ou
  // /api/lobby), um caminho de leitura que nunca gravava — o Elo e o V/D
  // viviam só na memória e perdiam-se no reinício. Agora o fim da partida
  // grava logo no disco, por isso a leitura que descobre a bandeira já
  // deixa o ranking salvo.
  const u3 = "TempoA" + tag, u4 = "TempoB" + tag;
  const r3 = await post("/api/register", { username: u3, password: "senha123" });
  const t3 = r3.token;
  const r4 = await post("/api/register", { username: u4, password: "senha123" });
  const t4 = r4.token;
  const chT = await post("/api/challenge", { username: u4, timeControl: "1+0", variant: "padrao" }, t3);
  const accT = await post("/api/challenge/respond", { challengeId: chT.challenge.id, accept: true }, t4);
  await post("/api/move", { gameId: accT.gameId, from: "e2", to: "e4" }, t3);
  // Bullet 1+0: as pretas têm 60 s a partir deste lance. Esperar a bandeira cair.
  await new Promise((r) => setTimeout(r, 62000));
  const timeoutGame = (await api(`/api/game?id=${accT.gameId}`, { token: t3 })).game;
  check("fim por tempo: a bandeira das pretas cai e as brancas vencem (descoberto ao ler a partida)", timeoutGame.status === "finished" && timeoutGame.result === "1-0" && timeoutGame.endReason === "timeout", `resultado=${timeoutGame.result} motivo=${timeoutGame.endReason}`);
  const dT3 = diskPlayer(u3), dT4 = diskPlayer(u4), dgT = diskGame(accT.gameId);
  check("ranking salvo: após o fim por tempo, o disco tem o Elo Bullet novo (1220/1180) e 1V/1D", dT3?.ratings?.bullet === 1220 && dT3?.wins === 1 && dT4?.ratings?.bullet === 1180 && dT4?.losses === 1, `disco bullet ${u3}=${dT3?.ratings?.bullet} ${dT3?.wins}V · ${u4}=${dT4?.ratings?.bullet} ${dT4?.losses}D`);
  check("ranking salvo: após o fim por tempo, o disco tem o delta guardado na partida", dgT?.status === "finished" && dgT?.endReason === "timeout" && dgT?.whiteDelta === 20 && dgT?.blackDelta === -20, `whiteDelta=${dgT?.whiteDelta} blackDelta=${dgT?.blackDelta}`);
  const lbTimeout = await api("/api/me", { token: t3 });
  const lbTimeout4 = await api("/api/me", { token: t4 });
  check("ranking salvo: após o fim por tempo, o ranking mostra o Elo novo", lbTimeout.profile.rating === 1220 && lbTimeout4.profile.rating === 1180);
  const moveAfterTimeout = await post("/api/move", { gameId: accT.gameId, from: "e7", to: "e5" }, t4).then(() => false).catch(() => true);
  const eloAfterTimeout = (await api("/api/me", { token: t3 })).profile.rating;
  check("fim por tempo não é aplicado duas vezes: lance depois do fim é recusado e o Elo não muda", moveAfterTimeout && eloAfterTimeout === 1220, `Elo=${eloAfterTimeout}`);

  // K da FIDE de ponta a ponta: 2500 (restaurado, jogador novo, K=40) x 1200 novo.
  // Sem piso de fundador: quem perde, perde Elo de verdade.
  const forte = await post("/api/register", { username: "KaiqueForte" + tag, password: "senha123" });
  const tForte = forte.token;
  check("conta nova KaiqueForte começa como jogador normal (1200 Elo)", forte.profile.rating === 1200 && !forte.profile.title);
  const forteRestored = await post("/api/founder/restore", {}, tForte);
  check("restaurar fundador põe o forte com 2500 Elo e XGM", forteRestored.profile.rating === 2500 && forteRestored.profile.title?.abbr === "XGM");
  const fraco = await post("/api/register", { username: "Fraco" + tag, password: "senha123" });
  const tFraco = fraco.token;
  const chF1 = await post("/api/challenge", { username: "Fraco" + tag, timeControl: "3+2", variant: "padrao" }, tForte);
  const accF1 = await post("/api/challenge/respond", { challengeId: chF1.challenge.id, accept: true }, tFraco);
  const resF1 = await post("/api/resign", { gameId: accF1.gameId }, tForte);
  check("1200 novo vence 2500: fraco ganha +40 e o forte perde 40 (sem piso de fundador)", resF1.game.blackDelta === eloDelta(1200, 2500, 40) && resF1.game.whiteDelta === eloLoss(2500, 1200, 40), `whiteDelta=${resF1.game.whiteDelta} blackDelta=${resF1.game.blackDelta}`);
  const lbF1 = await api("/api/lobby", { token: tFraco });
  check("fraco sobe para 1240 e o forte cai para 2460", lbF1.leaderboard.find((p) => p.name === "Fraco" + tag)?.rating === 1240 && lbF1.leaderboard.find((p) => p.name === "KaiqueForte" + tag)?.rating === 2460);
  const chF2 = await post("/api/challenge", { username: "Fraco" + tag, timeControl: "3+2", variant: "padrao" }, tForte);
  const accF2 = await post("/api/challenge/respond", { challengeId: chF2.challenge.id, accept: true }, tFraco);
  await post("/api/draw-offer", { gameId: accF2.gameId }, tForte);
  const drawF2 = await post("/api/draw-respond", { gameId: accF2.gameId, accept: true }, tFraco);
  const ddF2 = eloDrawDelta(2460, 1240, 40, 40);
  check("empate 2460 x 1240: o forte perde Elo e o fraco ganha (K=40 dos dois)", drawF2.game.whiteDelta === ddF2.da && drawF2.game.blackDelta === ddF2.db && drawF2.game.status === "finished", `whiteDelta=${drawF2.game.whiteDelta} blackDelta=${drawF2.game.blackDelta}`);

  // Sem relógio (tempo livre): fila, desafio e torneio aceitam "none",
  // a partida nasce sem relógio e nenhum lance sofre bandeira de tempo.
  const lobbyTc = await api("/api/lobby", { token: t1 });
  check("sem relógio: 'Sem relógio' aparece na lista de ritmos", lobbyTc.timeControls.some((t) => t.key === "none" && t.label === "Sem relógio"));
  const noneBefore1 = (await api("/api/me", { token: t1 })).profile;
  const noneBefore2 = (await api("/api/me", { token: t2 })).profile;
  const nq1 = await post("/api/queue", { timeControl: "none" }, t1);
  check("jogador 1 entra na fila sem relógio", nq1.status === "queued");
  const nq2 = await post("/api/queue", { timeControl: "none" }, t2);
  check("fila sem relógio casa a partida", nq2.status === "matched" && nq2.gameId, `jogo=${nq2.gameId}`);
  const ng = (await api(`/api/game?id=${nq2.gameId}`, { token: t1 })).game;
  check("partida sem relógio nasce sem relógio (whiteMs/blackMs nulos)", ng.timeControl === "none" && ng.whiteMs === null && ng.blackMs === null);
  const nw = ng.white.id === r1.profile.id ? t1 : t2;
  const nb2 = nw === t1 ? t2 : t1;
  await post("/api/move", { gameId: nq2.gameId, from: "e2", to: "e4" }, nw);
  await post("/api/move", { gameId: nq2.gameId, from: "e7", to: "e5" }, nb2);
  const ng2 = (await api(`/api/game?id=${nq2.gameId}`, { token: t1 })).game;
  check("partida sem relógio continua ativa após lances, sem bandeira de tempo", ng2.status === "active" && ng2.whiteMs === null && ng2.blackMs === null && ng2.moves.length === 2);
  await post("/api/resign", { gameId: nq2.gameId }, nb2);
  const noneAfter1 = (await api("/api/me", { token: t1 })).profile;
  const noneAfter2 = (await api("/api/me", { token: t2 })).profile;
  const ngEnd = (await api(`/api/game?id=${nq2.gameId}`, { token: t1 })).game;
  check("sem relógio: partida sem relógio não muda Elo nenhum (só V/D)", JSON.stringify(noneAfter1.ratings) === JSON.stringify(noneBefore1.ratings) && noneAfter1.rating === noneBefore1.rating && JSON.stringify(noneAfter2.ratings) === JSON.stringify(noneBefore2.ratings) && (noneAfter1.wins + noneAfter1.losses) === (noneBefore1.wins + noneBefore1.losses) + 1, `A blitz=${noneAfter1.ratings.blitz} · B blitz=${noneAfter2.ratings.blitz}`);
  check("sem relógio: fim da partida sem relógio guarda delta null (sem Elo)", ngEnd.whiteDelta === null && ngEnd.blackDelta === null && ngEnd.whiteEloBefore === null, `delta=${ngEnd.whiteDelta}`);
  const chNone = await post("/api/challenge", { username: u2, timeControl: "none", variant: "padrao" }, t1);
  const accNone = await post("/api/challenge/respond", { challengeId: chNone.challenge.id, accept: true }, t2);
  const cgNone = (await api(`/api/game?id=${accNone.gameId}`, { token: t1 })).game;
  check("desafio direto sem relógio cria partida sem relógio", cgNone.timeControl === "none" && cgNone.whiteMs === null);
  await post("/api/resign", { gameId: accNone.gameId }, t1);
  const tourNone = await post("/api/tournaments", { name: "Teste Sem Relógio", format: "suico", variant: "padrao", timeControl: "none", spots: 4 }, t1);
  check("torneio sem relógio é criado", !!tourNone.tournament?.id && tourNone.tournament.timeControl === "none");

  const tr = await api("/api/training", { token: t1 });
  check("treino: 5 problemas do dia locais + acervo de 32 (o do Lichess vai à frente quando o Lichess responde)", tr.catalog.length === 32 && tr.daily.filter((p) => !p.source).length === 5, `diários=${tr.daily.length} locais=${tr.daily.filter((p) => !p.source).length}`);
  const learn = await api("/api/learn");
  check("aprender a jogar: 6 peças + 7 aberturas", learn.pieces.length === 6 && learn.openings.length === 7);
  const hint = await api(`/api/puzzle-hint?puzzleId=mate-pastor&moveIndex=0`);
  check("dica de problema", hint.pieceLabel === "Dama" || !!hint.from);
  // A dica tem de dizer origem E destino: só a origem não serve, a peça
  // já está lá (o "Espeto de torre" dizia só "mova Torre da casa e1").
  // A dama já está em h5 no FEN do problema (a posição é após 3...Nc6).
  check("dica: mate do pastor diz 'Dama de h5 para f7'", hint.from === "h5" && hint.to === "f7" && hint.pieceLabel === "Dama", `de ${hint.from} para ${hint.to}`);
  const hintEspeto = await api(`/api/puzzle-hint?puzzleId=espeto-torre&moveIndex=0`);
  check("dica: espeto de torre diz 'Torre de a5 para e5' (Te5+, ganha a dama)", hintEspeto.from === "a5" && hintEspeto.to === "e5" && hintEspeto.pieceLabel === "Torre", `de ${hintEspeto.from} para ${hintEspeto.to}`);
  const hintGarfo = await api(`/api/puzzle-hint?puzzleId=garfo-cavalo&moveIndex=0`);
  check("dica: garfo de cavalo diz 'Cavalo de e6 para c7'", hintGarfo.from === "e6" && hintGarfo.to === "c7" && hintGarfo.pieceLabel === "Cavalo", `de ${hintGarfo.from} para ${hintGarfo.to}`);

  // Problema do dia do Lichess (só a API oficial e pública, sem login).
  // Resposta real do /api/puzzle/daily: FEN da posição + solução em UCI.
  const lichessSample = {
    game: { id: "2rAPoLfe", pgn: "e4 d5 exd5 Qxd5 Nc3 Qa5 Nf3 Nf6 d3 Bf5 Be2 e6 O-O Bd6 Bd2 Bg4 Nd4", clock: "10+5" },
    puzzle: { id: "DWjND", rating: 2045, plays: 47032, solution: ["a5e5", "g2g3", "e5d4"], themes: ["opening", "short", "advantage"], fen: "rn2k2r/ppp2ppp/3bpn2/q7/3N2b1/2NP4/PPPBBPPP/R2Q1RK1 b kq - 1 1", initialPly: 16 },
  };
  const lp = lichessDailyToPuzzle(lichessSample, "2026-12-06");
  check("lichess: resposta do /api/puzzle/daily vira problema do site (FEN + solução em SAN)", !!lp && lp.id === "lichess-daily-2026-12-06" && lp.title === "Problema do dia — Lichess" && lp.source === "Lichess" && lp.fen === lichessSample.puzzle.fen && JSON.stringify(lp.solution) === JSON.stringify(["Qe5", "g3", "Qxd4"]), `solução=${lp?.solution?.join(" ")}`);
  const lpNoFen = lichessDailyToPuzzle({ game: lichessSample.game, puzzle: { ...lichessSample.puzzle, fen: undefined } }, "2026-12-06");
  check("lichess: sem FEN na resposta, usa a posição final do PGN", !!lpNoFen && lpNoFen.fen.split(" ").slice(0, 4).join(" ") === lichessSample.puzzle.fen.split(" ").slice(0, 4).join(" "));
  check("lichess: resposta sem solução é recusada", lichessDailyToPuzzle({ game: { pgn: "e4 e5" }, puzzle: { solution: [] } }, "2026-12-06") === null);
  // Cache: busca uma vez por dia; no dia seguinte busca de novo; se o
  // Lichess falha, volta null (os problemas locais continuam).
  let lichessCalls = 0;
  const fakeFetch = async () => { lichessCalls++; return lichessSample; };
  const lp1 = await getLichessDailyPuzzle("2026-12-06", fakeFetch);
  const lp2 = await getLichessDailyPuzzle("2026-12-06", fakeFetch);
  check("lichess: busca uma vez por dia e guarda em cache", lichessCalls === 1 && lp1?.id === lp2?.id, `chamadas=${lichessCalls}`);
  const lp3 = await getLichessDailyPuzzle("2026-12-07", fakeFetch);
  check("lichess: no dia seguinte busca de novo", lichessCalls === 2 && lp3?.id === "lichess-daily-2026-12-07", `chamadas=${lichessCalls}`);
  const lpFail = await getLichessDailyPuzzle("2026-12-08", async () => { throw new Error("Lichess fora do ar"); });
  check("lichess: se o Lichess falha, volta null (fallback para os locais)", lpFail === null);
  // Ao vivo: o Treino mostra o problema do dia do Lichess com a origem
  // marcada, e a dica funciona como nos problemas locais. Se o Lichess
  // estiver fora do ar, os 5 locais continuam.
  const trLichess = await api("/api/training", { token: t1 });
  const lpLive = trLichess.daily.find((p) => p.source === "Lichess");
  if (lpLive) {
    check("lichess: problema do dia aparece no Treino com origem marcada", lpLive.id === `lichess-daily-${trLichess.dateKey}` && lpLive.title === "Problema do dia — Lichess", `id=${lpLive.id}`);
    const hintLp = await api(`/api/puzzle-hint?puzzleId=${lpLive.id}&moveIndex=0`);
    check("lichess: dica do problema do dia funciona como nos locais", !!hintLp.from && !!hintLp.to && hintLp.pieceLabel, `dica ${hintLp.from}→${hintLp.to}`);
  } else {
    check("lichess: se o Lichess falha, os problemas diários locais continuam (5)", trLichess.daily.length === 5, `diários=${trLichess.daily.length}`);
  }

  const tour = await post("/api/tournaments", { name: "Teste Mensal", format: "suico", variant: "padrao", timeControl: "3+2", spots: 4 }, t1);
  check("torneio criado (Suíço, 4 vagas)", !!tour.tournament?.id);
  await post("/api/tournaments/join", { tournamentId: tour.tournament.id }, t2);
  const tours = await api("/api/tournaments");
  check("torneio listado", tours.tournaments.some((t) => t.id === tour.tournament.id));
  // Ranking salvo a cada partida de torneio: ao encher, o torneio começa;
  // a partida termina por desistência e o disco tem de ter o resultado, o
  // ponto do vencedor no torneio e o Elo/V/D dos dois jogadores.
  const u5 = "TorneioA" + tag, u6 = "TorneioB" + tag;
  const r5 = await post("/api/register", { username: u5, password: "senha123" });
  const t5 = r5.token;
  const r6 = await post("/api/register", { username: u6, password: "senha123" });
  const t6 = r6.token;
  await post("/api/tournaments/join", { tournamentId: tour.tournament.id }, t5);
  await post("/api/tournaments/join", { tournamentId: tour.tournament.id }, t6);
  const tourLobby = await api("/api/lobby", { token: t1 });
  const tourGameId = tourLobby.myGameId;
  check("torneio começa quando enche (4 vagas) e o jogador tem partida", !!tourGameId, `jogo=${tourGameId}`);
  const tourGame = (await api(`/api/game?id=${tourGameId}`, { token: t1 })).game;
  const tourWinnerId = tourGame.white.id === r1.profile.id ? tourGame.black.id : tourGame.white.id;
  const tourTokens = { [r1.profile.id]: t1, [r2.profile.id]: t2, [r5.profile.id]: t5, [r6.profile.id]: t6 };
  const tourWinnerBefore = (await api("/api/me", { token: tourTokens[tourWinnerId] })).profile;
  const tourLoserBefore = (await api("/api/me", { token: t1 })).profile;
  const tourRes = await post("/api/resign", { gameId: tourGameId }, t1);
  check("partida de torneio termina por desistência", tourRes.game.status === "finished" && tourRes.game.tournamentId === tour.tournament.id, `resultado=${tourRes.game.result}`);
  const dTour = savedState();
  const dgTour = dTour.games.find((g) => g.id === tourGameId);
  const dTourT = dTour.tournaments.find((x) => x.id === tour.tournament.id);
  const dTourWinner = dTour.players.find((p) => p.id === tourWinnerId);
  const dTourLoser = dTour.players.find((p) => p.id === r1.profile.id);
  check("ranking salvo: após a partida de torneio, o disco tem o Elo Blitz e V/D dos dois jogadores", dTourWinner?.ratings?.blitz === tourWinnerBefore.ratings.blitz + eloDelta(tourWinnerBefore.ratings.blitz, tourLoserBefore.ratings.blitz, eloK(tourWinnerBefore.ratings.blitz, tourWinnerBefore.ratingGames.blitz)) && dTourLoser?.losses === tourLoserBefore.losses + 1, `vencedor blitz=${dTourWinner?.ratings?.blitz} perdedor=${dTourLoser?.ratings?.blitz} ${dTourLoser?.losses}D`);
  check("ranking salvo: após a partida de torneio, o disco tem o resultado, o delta e 1 ponto do vencedor no torneio", dgTour?.status === "finished" && dgTour?.tournamentId === tour.tournament.id && dgTour?.whiteDelta != null && dTourT?.standings?.[tourWinnerId] === 1, `pontos=${dTourT?.standings?.[tourWinnerId]} delta=${dgTour?.whiteDelta}/${dgTour?.blackDelta}`);
  // Terminar o torneio (3 rodadas no Suíço) para não deixar partidas
  // ativas que atrapalhem os testes seguintes: a fila casa com quem já
  // tem partida ativa, por isso uma partida de torneio por terminar
  // faria a fila devolver essa partida em vez de criar uma nova.
  for (let i = 0; i < 8; i++) {
    const st = (await api("/api/tournaments")).tournaments.find((x) => x.id === tour.tournament.id);
    if (!st || st.status === "encerrado") break;
    for (const tok of [t1, t2, t5, t6]) {
      const lb = await api("/api/lobby", { token: tok });
      if (lb.myGameId) {
        const g = (await api(`/api/game?id=${lb.myGameId}`, { token: tok })).game;
        if (g?.tournamentId === tour.tournament.id && g.status === "active") await post("/api/resign", { gameId: lb.myGameId }, tok);
      }
    }
  }
  const tourEnd = (await api("/api/tournaments")).tournaments.find((x) => x.id === tour.tournament.id);
  check("torneio termina (3 rodadas) sem deixar partidas ativas", tourEnd?.status === "encerrado" && !!tourEnd?.championName, `campeão=${tourEnd?.championName}`);

  // Torneios automáticos de hora em hora: 7 torneios (Bullet 1+0, Blitz
  // 3+0, Blitz 3+2, Blitz 5+0, Rápidas 10+5, Chess960 Blitz 3+2,
  // Australiana Blitz 5+0), Suíço, 8 vagas, a cada hora cheia — e mais 1
  // arena automática por hora (Blitz 3+0, 60 min, 16 vagas).
  const hourSpecs = HOURLY_TOURNAMENTS.map((s) => s.timeControl + "/" + s.variant).sort().join(",");
  check("hora em hora: 7 torneios com os ritmos certos (inclui Blitz 3+0, o que mais jogam)", HOURLY_TOURNAMENTS.length === 7 && hourSpecs === "1+0/padrao,10+5/padrao,3+0/padrao,3+2/chess960,3+2/padrao,5+0/australiana,5+0/padrao", hourSpecs);
  const fakeHourly = { players: [1, 2, 3, 4, 5, 6, 7, 8].map((id) => ({ id, rating: 1200 + id * 10 })), games: [], tournaments: [], nextTournamentId: 1, nextGameId: 1 };
  const hourStart = nextHourMs(Date.now());
  check("hora em hora: cria 7 torneios Suíço, 8 vagas, + 1 arena 60 min, 16 vagas, com início na próxima hora cheia", createHourlyTournaments(fakeHourly, hourStart) === 8 && fakeHourly.tournaments.length === 8 && fakeHourly.tournaments.slice(0, 7).every((t) => t.format === "suico" && t.spots === 8 && t.status === "inscricoes" && t.startsAt === hourStart && t.auto === true) && fakeHourly.tournaments[7].format === "arena" && fakeHourly.tournaments[7].spots === 16 && fakeHourly.tournaments[7].timeControl === "3+0" && fakeHourly.tournaments[7].endsAt === hourStart + ARENA_DURATION_MS && fakeHourly.tournaments[7].durationMs === ARENA_DURATION_MS);
  check("hora em hora: criar duas vezes para a mesma hora não duplica", createHourlyTournaments(fakeHourly, hourStart) === 0 && fakeHourly.tournaments.length === 8);
  check("hora em hora: hora diferente cria outros 8", createHourlyTournaments(fakeHourly, hourStart + 3600000) === 8 && fakeHourly.tournaments.length === 16);
  const fakeSettle = { players: [1, 2, 3, 4, 5, 6].map((id) => ({ id, rating: 1300 })), games: [], tournaments: [], nextTournamentId: 1, nextGameId: 1 };
  const pastHour = hourStartMs(Date.now());
  createHourlyTournaments(fakeSettle, pastHour);
  fakeSettle.tournaments[0].players = [1, 2, 3, 4]; fakeSettle.tournaments[0].standings = { 1: 0, 2: 0, 3: 0, 4: 0 };
  fakeSettle.tournaments[1].players = [1, 2]; fakeSettle.tournaments[1].standings = { 1: 0, 2: 0 };
  fakeSettle.tournaments[7].players = [5, 6]; fakeSettle.tournaments[7].standings = { 5: 0, 6: 0 };
  fakeSettle.tournaments.push({ id: 99, name: "Manual", format: "suico", variant: "padrao", timeControl: "5+0", spots: 8, players: [1, 2], creatorId: 1, status: "inscricoes", standings: { 1: 0, 2: 0 }, history: {}, currentRound: 0, pairings: [], championId: null, startsAt: pastHour, createdAt: Date.now() });
  const settled = settleHourlyTournaments(fakeSettle, Date.now());
  check("hora em hora: com 4+ jogadores o torneio começa na hora cheia (2 partidas)", settled.started === 2 && fakeSettle.tournaments[0].status === "em-andamento" && fakeSettle.tournaments[0].pairings.length === 2 && fakeSettle.games.length === 3, `iniciados=${settled.started}`);
  check("hora em hora: a arena começa na hora cheia com só 2 jogadores (1 partida)", fakeSettle.tournaments[7].status === "em-andamento" && fakeSettle.tournaments[7].pairings.length === 1 && fakeSettle.tournaments[7].endsAt === pastHour + ARENA_DURATION_MS, `arena=${fakeSettle.tournaments[7].status}`);
  check("hora em hora: com menos de 4 o torneio daquela hora é cancelado", settled.cancelled === 6 && fakeSettle.tournaments.slice(1, 7).every((t) => t.status === "cancelado"), `cancelados=${settled.cancelled}`);
  check("hora em hora: torneio manual não é afetado (nem começa, nem cancela)", fakeSettle.tournaments[8].status === "inscricoes");
  const toursHourly = await api("/api/tournaments");
  // Só contam os com inscrições abertas: os de horas passadas já foram
  // começados ou cancelados, por isso a contagem não depende da hora em
  // que a corrida de testes começou.
  const autoHourly = toursHourly.tournaments.filter((t) => t.auto && t.status === "inscricoes");
  const autoStarts = [...new Set(autoHourly.map((t) => t.startsAt))];
  check("hora em hora: o servidor cria os 7 torneios + 1 arena da próxima hora (ao vivo)", autoHourly.length === 8 && autoHourly.filter((t) => t.format === "suico").length === 7 && autoHourly.filter((t) => t.format === "arena").length === 1 && autoHourly.every((t) => t.status === "inscricoes"), `auto=${autoHourly.length}`);
  check("hora em hora: os 8 começam juntos numa hora cheia futura", autoStarts.length === 1 && autoStarts[0] % 3600000 === 0 && autoStarts[0] > Date.now() && autoStarts[0] <= Date.now() + 3600000, `início=${autoStarts[0] ? new Date(autoStarts[0]).toISOString() : "?"}`);
  check("hora em hora: os 8 têm os ritmos/variantes certos (inclui Blitz 3+0 e a arena 3+0)", autoHourly.map((t) => t.timeControl + "/" + t.variant).sort().join(",") === "1+0/padrao,10+5/padrao,3+0/padrao,3+0/padrao,3+2/chess960,3+2/padrao,5+0/australiana,5+0/padrao");
  const hourlyJoin = await post("/api/tournaments/join", { tournamentId: autoHourly[0].id }, t2);
  check("hora em hora: dá para se inscrever num torneio de hora em hora", hourlyJoin.tournament.players.includes(r2.profile.id));

  // Limpeza de torneios terminados (de 2 em 2 horas): apaga os que já
  // acabaram há pelo menos 2h (encerrado/cancelado) com as inscrições e
  // as partidas terminadas; nunca apaga torneio em andamento, aberto
  // para inscrição, que ainda vai começar, acabado há pouco tempo, nem
  // com partida ainda a decorrer.
  check("limpeza: intervalo de 2 em 2 horas", TOURNAMENT_CLEANUP_MS === 2 * 3600000);
  const nowPrune = Date.now();
  const fakePrune = {
    tournaments: [
      { id: 1, name: "Encerrado há 3h", format: "suico", status: "encerrado", players: [1, 2], finishedAt: nowPrune - 3 * 3600000, createdAt: nowPrune - 4 * 3600000 },
      { id: 2, name: "Cancelado há 3h", format: "suico", status: "cancelado", players: [1], finishedAt: nowPrune - 3 * 3600000, createdAt: nowPrune - 4 * 3600000 },
      { id: 3, name: "Em andamento", format: "suico", status: "em-andamento", players: [1, 2], createdAt: nowPrune - 3600000 },
      { id: 4, name: "Inscrições abertas", format: "suico", status: "inscricoes", players: [1], startsAt: nowPrune + 3600000, createdAt: nowPrune - 60000 },
      { id: 5, name: "Encerrado há 10 min", format: "arena", status: "encerrado", players: [1, 2], endsAt: nowPrune - 600000, finishedAt: nowPrune - 600000, createdAt: nowPrune - 3600000 },
      { id: 6, name: "Arena encerrada c/ partida ativa", format: "arena", status: "encerrado", players: [1, 2], finishedAt: nowPrune - 3 * 3600000, createdAt: nowPrune - 4 * 3600000 },
      { id: 7, name: "Encerrado sem datas", format: "suico", status: "encerrado", players: [1] },
    ],
    games: [
      { id: 11, tournamentId: 1, status: "finished" },
      { id: 12, tournamentId: 2, status: "finished" },
      { id: 13, tournamentId: 3, status: "finished" },
      { id: 14, tournamentId: 6, status: "active" },
      { id: 15, tournamentId: null, status: "finished" },
    ],
  };
  check("limpeza: torneio finalizado e cancelado há 2h+ são apagados com as inscrições e as partidas deles", pruneOldTournaments(fakePrune, nowPrune) === 2 && fakePrune.tournaments.length === 5 && !fakePrune.tournaments.some((t) => t.id === 1 || t.id === 2) && !fakePrune.games.some((g) => g.id === 11 || g.id === 12), `apagados=2 restam=${fakePrune.tournaments.length}`);
  check("limpeza: torneio em andamento e com inscrições abertas são mantidos", fakePrune.tournaments.some((t) => t.id === 3) && fakePrune.tournaments.some((t) => t.id === 4) && fakePrune.games.some((g) => g.id === 13));
  check("limpeza: torneio encerrado há pouco tempo e sem data de fim são mantidos", fakePrune.tournaments.some((t) => t.id === 5) && fakePrune.tournaments.some((t) => t.id === 7));
  check("limpeza: torneio com partida ainda a decorrer é mantido com a partida", fakePrune.tournaments.some((t) => t.id === 6) && fakePrune.games.some((g) => g.id === 14));
  check("limpeza: partida fora de torneio não é tocada", fakePrune.games.some((g) => g.id === 15));
  check("limpeza: nada para apagar devolve 0 e não muda nada", pruneOldTournaments(fakePrune, nowPrune) === 0 && fakePrune.tournaments.length === 5);
  check("limpeza: torneio cancelado na hora cheia fica com a hora do fim registada", fakeSettle.tournaments.slice(1, 7).every((t) => t.finishedAt != null));
  const lobbyTc2 = await api("/api/lobby", { token: t1 });
  check("ritmo novo: Blitz 3+0 na lista de ritmos (o que mais jogam)", lobbyTc2.timeControls.some((t) => t.key === "3+0" && t.label === "Blitz 3+0"));

  // Arena (estilo Lichess): 60 min, entra-se a qualquer momento, várias
  // partidas seguidas, vitória 2 pontos, empate 1, derrota 0, pontos a
  // dobrar (4) a partir de 2 vitórias seguidas, classificação por
  // pontos (desempate por vitórias), pausa/sair/voltar, pódio no fim.
  check("arena: duração fixa de 60 minutos", ARENA_DURATION_MS === 3600000);
  check("arena: pontos — vitória 2, empate 1, derrota 0", arenaResultPoints("1-0", 0, 0).whitePoints === 2 && arenaResultPoints("1-0", 0, 0).blackPoints === 0 && arenaResultPoints("1/2-1/2", 0, 0).whitePoints === 1 && arenaResultPoints("1/2-1/2", 0, 0).blackPoints === 1 && arenaResultPoints("0-1", 0, 0).blackPoints === 2 && arenaResultPoints("0-1", 0, 0).whitePoints === 0);
  check("arena: sequência — 2 vitórias seguidas dão 4 pontos (dobro)", arenaResultPoints("1-0", 1, 0).whitePoints === 4 && arenaResultPoints("0-1", 0, 1).blackPoints === 4 && arenaResultPoints("1-0", 0, 0).whitePoints === 2, `1ª=${arenaResultPoints("1-0", 0, 0).whitePoints} 2ª=${arenaResultPoints("1-0", 1, 0).whitePoints}`);
  check("arena: empate quebra a sequência", arenaResultPoints("1/2-1/2", 2, 0).whiteStreak === 0 && arenaResultPoints("1/2-1/2", 0, 2).blackStreak === 0);
  const fakeArena = { players: [1, 2, 3, 4].map((id) => ({ id, rating: 1200 })), games: [], tournaments: [], nextTournamentId: 1, nextGameId: 1 };
  const arenaT = { id: 1, format: "arena", variant: "padrao", timeControl: "3+0", spots: 16, players: [1, 2, 3, 4], status: "em-andamento", standings: { 1: 0, 2: 0, 3: 0, 4: 0 }, history: {}, pairings: [], arenaStats: {}, paused: {}, endsAt: Date.now() + ARENA_DURATION_MS };
  fakeArena.tournaments.push(arenaT);
  check("arena: pareamento contínuo — 4 livres viram 2 partidas logo", pairArenaGames(arenaT, fakeArena) === 2 && fakeArena.games.length === 2 && arenaT.pairings.length === 2);
  check("arena: com todos ocupados não emparelha mais ninguém", pairArenaGames(arenaT, fakeArena) === 0);
  arenaT.players.push(5); fakeArena.players.push({ id: 5, rating: 1200 }); arenaT.standings[5] = 0;
  check("arena: jogador ímpar fica sem par até alguém ficar livre", pairArenaGames(arenaT, fakeArena) === 0);
  fakeArena.games[0].status = "finished";
  check("arena: ao terminar uma partida, os livres emparelham logo (continuidade)", pairArenaGames(arenaT, fakeArena) === 1 && fakeArena.games.length === 3);
  check("arena: classificação por pontos, desempate por vitórias", JSON.stringify(arenaStandings({ players: [1, 2, 3], standings: { 1: 2, 2: 2, 3: 4 }, arenaStats: { 1: { wins: 1, streak: 1 }, 2: { wins: 0, streak: 0 }, 3: { wins: 2, streak: 2 } } }).map((s) => s.id)) === "[3,1,2]");
  const endedArena = { players: [1, 2], standings: { 1: 6, 2: 2 }, arenaStats: { 1: { wins: 3, streak: 0 }, 2: { wins: 1, streak: 0 } }, format: "arena", status: "em-andamento", endsAt: Date.now() - 1000 };
  const settleFake = { players: [{ id: 1, rating: 1200 }, { id: 2, rating: 1200 }], games: [], tournaments: [endedArena] };
  check("arena: ao acabar o tempo, fecha com pódio (campeão é quem tem mais pontos)", settleArenas(settleFake, Date.now()) === true && endedArena.status === "encerrado" && endedArena.championId === 1);
  const runningArena = { players: [1, 2], standings: { 1: 0, 2: 0 }, arenaStats: {}, format: "arena", status: "em-andamento", endsAt: Date.now() + ARENA_DURATION_MS, history: {}, pairings: [] };
  const settleFake2 = { players: [{ id: 1, rating: 1200 }, { id: 2, rating: 1200 }], games: [], tournaments: [runningArena], nextGameId: 1 };
  check("arena: settle emparelha livres da arena a decorrer", settleArenas(settleFake2, Date.now()) === true && settleFake2.games.length === 1);

  // Arena ao vivo: criar, começar, jogar, ver pontos e sequência,
  // pausar/voltar, entrar a meio, sair, e o pódio no fim.
  const aU = ["ArenaA", "ArenaB", "ArenaC", "ArenaD"].map((n) => n + tag);
  const aR = [], aT = [];
  for (const n of aU) { const r = await post("/api/register", { name: n, password: "segredo123" }); aR.push(r); aT.push(r.token); }
  const tokById = Object.fromEntries(aR.map((r) => [r.profile.id, r.token]));
  const a1 = aR[0].profile.id, a2 = aR[1].profile.id, a3 = aR[2].profile.id, a4 = aR[3].profile.id;
  const arenaCreate = await post("/api/tournaments", { name: "Arena Teste " + tag, format: "arena", variant: "padrao", timeControl: "3+0", spots: 16 }, aT[0]);
  check("arena: criar arena (formato novo, 60 min, 16 vagas)", arenaCreate.tournament.format === "arena" && arenaCreate.tournament.durationMs === ARENA_DURATION_MS && arenaCreate.tournament.endsAt === null && arenaCreate.tournament.players.includes(a1));
  const arenaId = arenaCreate.tournament.id;
  for (const tok of [aT[1], aT[2], aT[3]]) await post("/api/tournaments/join", { tournamentId: arenaId }, tok);
  const arenaStart = await post("/api/tournaments/start", { tournamentId: arenaId }, aT[0]);
  check("arena: começa com 2+ jogadores e emparelha logo 2 partidas", arenaStart.tournament.status === "em-andamento" && arenaStart.tournament.pairings.length === 2 && arenaStart.tournament.endsAt > Date.now() && arenaStart.tournament.endsAt <= Date.now() + ARENA_DURATION_MS);
  const arenaView = (await api("/api/tournaments")).tournaments.find((x) => x.id === arenaId);
  check("arena: GET /api/tournaments mostra emparelhamentos com nomes e classificação com vitórias", arenaView.pairings.length === 2 && arenaView.pairings.every((p) => p.whiteName && p.blackName && p.gameId) && arenaView.standings.length === 4 && arenaView.standings.every((s) => "wins" in s && "streak" in s));
  const lobbyA1 = await api("/api/lobby", { token: aT[0] });
  const gAb = dbGamesLive(lobbyA1, a1);
  check("arena: jogador emparelhado tem partida ativa no lobby", !!gAb);
  // A1 ganha a sua partida (o adversário desiste) e fica logo com outra.
  const gAbId = gAb.gameId;
  const gAbState = (await api(`/api/game?id=${gAbId}`, { token: aT[0] })).game;
  const loserTok = gAbState.white.id === a1 ? tokById[gAbState.black.id] : tokById[gAbState.white.id];
  await post("/api/resign", { gameId: gAbId }, loserTok);
  const arenaAfterWin = (await api("/api/tournaments")).tournaments.find((x) => x.id === arenaId);
  const stA1 = arenaAfterWin.standings.find((s) => s.name === aU[0]);
  check("arena: vitória vale 2 pontos e 1 vitória na classificação", stA1.points === 2 && stA1.wins === 1 && stA1.streak === 1, `pts=${stA1.points} V=${stA1.wins}`);
  const lobbyA1b = await api("/api/lobby", { token: aT[0] });
  check("arena: depois de ganhar, fica logo com outra partida (pareamento contínuo)", !!dbGamesLive(lobbyA1b, a1));
  // A1 ganha a segunda seguida: 4 pontos (dobro) e sequência 2.
  const g2 = dbGamesLive(lobbyA1b, a1);
  const g2State = (await api(`/api/game?id=${g2.gameId}`, { token: aT[0] })).game;
  const loser2 = g2State.white.id === a1 ? tokById[g2State.black.id] : tokById[g2State.white.id];
  await post("/api/resign", { gameId: g2.gameId }, loser2);
  const arenaAfterWin2 = (await api("/api/tournaments")).tournaments.find((x) => x.id === arenaId);
  const stA1b = arenaAfterWin2.standings.find((s) => s.name === aU[0]);
  check("arena: 2ª vitória seguida vale 4 pontos (total 6) e sequência 2", stA1b.points === 6 && stA1b.wins === 2 && stA1b.streak === 2, `pts=${stA1b.points} V=${stA1b.wins} seq=${stA1b.streak}`);
  // Pausar: numa arena de 3, um fica livre — é esse que pausa e volta.
  const bU = ["ArenaE", "ArenaF", "ArenaG"].map((n) => n + tag);
  const bR = [], bT = [];
  for (const n of bU) { const r = await post("/api/register", { name: n, password: "segredo123" }); bR.push(r); bT.push(r.token); }
  const bTokById = Object.fromEntries(bR.map((r) => [r.profile.id, r.token]));
  const b1 = bR[0].profile.id, b2 = bR[1].profile.id, b3 = bR[2].profile.id;
  const arena2Create = await post("/api/tournaments", { name: "Arena Pausa " + tag, format: "arena", variant: "padrao", timeControl: "3+0", spots: 16 }, bT[0]);
  const arena2Id = arena2Create.tournament.id;
  for (const tok of [bT[1], bT[2]]) await post("/api/tournaments/join", { tournamentId: arena2Id }, tok);
  const arena2Start = await post("/api/tournaments/start", { tournamentId: arena2Id }, bT[0]);
  check("arena: arena de 3 começa com 1 partida (um fica livre)", arena2Start.tournament.pairings.length === 1);
  const inGameIds = new Set(arena2Start.tournament.pairings.flatMap((p) => [p.whiteId, p.blackId]));
  const freeId = [b1, b2, b3].find((id) => !inGameIds.has(id));
  const freeTok = bTokById[freeId];
  await post("/api/tournaments/pause", { tournamentId: arena2Id, paused: true }, freeTok);
  const pausedView = (await api("/api/tournaments", { token: freeTok })).tournaments.find((x) => x.id === arena2Id);
  check("arena: pausar tira o jogador do emparelhamento (só 1 partida ativa)", pausedView.pairings.length === 1 && pausedView.myPaused === true, `partidas=${pausedView.pairings.length}`);
  const lobbyFree = await api("/api/lobby", { token: freeTok });
  check("arena: jogador em pausa não tem partida ativa", !dbGamesLive(lobbyFree));
  // Termina a partida dos outros dois: quem está em pausa continua sem par.
  const gArenaOther = pausedView.pairings[0];
  const gArenaOtherState = (await api(`/api/game?id=${gArenaOther.gameId}`, { token: bT[0] })).game;
  await post("/api/resign", { gameId: gArenaOther.gameId }, bTokById[gArenaOtherState.white.id]);
  const lobbyFreeB = await api("/api/lobby", { token: freeTok });
  check("arena: em pausa, mesmo com jogadores livres, não é emparelhado", !dbGamesLive(lobbyFreeB));
  const resumed = await post("/api/tournaments/pause", { tournamentId: arena2Id, paused: false }, freeTok);
  check("arena: voltar a jogar tira a pausa", !resumed.tournament.paused?.[freeId]);
  // Sair: um 4º jogador entra a meio e fica logo com partida (com o
  // jogador livre); com partida ativa não pode sair; depois de a
  // terminar (com o adversário em pausa, fica sem par) já pode sair.
  const b4r = await post("/api/register", { name: "ArenaH" + tag, password: "segredo123" });
  const b4 = b4r.profile.id, b4Tok = b4r.token;
  await post("/api/tournaments/join", { tournamentId: arena2Id }, b4Tok);
  const arena2Mid = (await api("/api/tournaments")).tournaments.find((x) => x.id === arena2Id);
  check("arena: entrar a meio (enquanto dura) é possível", arena2Mid.players.includes(b4));
  const lobbyB4 = await api("/api/lobby", { token: b4Tok });
  check("arena: quem entra a meio é emparelhado logo", !!dbGamesLive(lobbyB4));
  const leaveBusy = await post("/api/tournaments/leave", { tournamentId: arena2Id }, b4Tok).catch((e) => e);
  check("arena: com partida ativa não se sai (termina primeiro)", leaveBusy instanceof Error);
  await post("/api/tournaments/pause", { tournamentId: arena2Id, paused: true }, freeTok);
  const gB4 = dbGamesLive(lobbyB4);
  await post("/api/resign", { gameId: gB4.gameId }, b4Tok);
  const left = await post("/api/tournaments/leave", { tournamentId: arena2Id }, b4Tok);
  check("arena: sair tira o jogador e apaga os pontos dele", !left.tournament.players.includes(b4) && !(b4 in left.tournament.standings));
  const leftAgain = await post("/api/tournaments/leave", { tournamentId: arena2Id }, b4Tok).catch((e) => e);
  check("arena: quem já saiu não sai outra vez", leftAgain instanceof Error);
  const pausedNonArena = await post("/api/tournaments/pause", { tournamentId: tour.tournament.id, paused: true }, t1).catch((e) => e);
  check("arena: pausar só existe na arena (torneio Suíço recusa)", pausedNonArena instanceof Error);
  const arenaHome = await fetch(BASE + "/").then((r) => r.text());
  check("arena: aba Torneios tem a opção Arena (60 min) e explica os pontos", arenaHome.includes("Arena (60 min)") && arenaHome.includes("pontos em dobro") && arenaHome.includes("7 torneios automáticos + 1 arena"));
  check("xeque/xeque-mate: a tela da partida tem o aviso de xeque e a tela de fim por mate", arenaHome.includes("check-banner") && arenaHome.includes("Seu rei está em xeque") && arenaHome.includes("Você deu xeque no rei adversário") && arenaHome.includes("mate-banner") && arenaHome.includes("♔ Xeque-mate!") && arenaHome.includes("Você venceu por xeque-mate!"));

  // Pontinhos de destino: /api/legal diz quais destinos são capturas.
  const capQ1 = await post("/api/queue", { timeControl: "5+0" }, t1);
  const capQ2 = await post("/api/queue", { timeControl: "5+0" }, t2);
  const capGameId = capQ2.gameId;
  const capGame = (await api(`/api/game?id=${capGameId}`, { token: t1 })).game;
  const capW = capGame.white.id === r1.profile.id ? t1 : t2;
  const capB = capW === t1 ? t2 : t1;
  await post("/api/move", { gameId: capGameId, from: "e2", to: "e4" }, capW);
  await post("/api/move", { gameId: capGameId, from: "d7", to: "d5" }, capB);
  const capLegal = await api(`/api/legal?id=${capGameId}&from=e4`);
  check("pontinhos: /api/legal marca a captura em d5 e o avanço e5 como casa vazia", capLegal.moves.includes("e5") && capLegal.moves.includes("d5") && capLegal.captures.includes("d5") && !capLegal.captures.includes("e5"), `moves=${capLegal.moves} captures=${capLegal.captures}`);
  await post("/api/resign", { gameId: capGameId }, capW);

  const live = await api("/api/live");
  // O placar vem da transmissão do Lichess, por isso o teste confere as
  // contas (cada partida terminada soma exatamente 1 ponto), não o placar
  // de hoje — o Mundial continua depois do teste.
  check("ao vivo: placar do Mundial soma 1 ponto por partida terminada", live.world.score.Gukesh + live.world.score.Sindarov === live.world.gamesPlayed && Array.isArray(live.world.results) && live.world.results.length === live.world.gamesPlayed, `placar=${live.world.score.Gukesh}x${live.world.score.Sindarov} partidas=${live.world.gamesPlayed}`);
  check("ao vivo: Mundial tem próxima partida (ou match encerrado) e links da transmissão", typeof live.world.nextGame === "string" && live.world.nextGame.length > 0 && (live.world.broadcastUrl || "").includes("lichess.org/broadcast"));

  const don = await api("/api/donations");
  check("doações: endpoint devolve chave Pix em formato UUID e valores R$2/5/10/25", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(don.pixKey || "") && JSON.stringify(don.amounts) === JSON.stringify([2, 5, 10, 25]));
  const home = await fetch(BASE + "/").then((r) => r.text());
  check("ritmo: aba Jogar tem grade de cartões de ritmo (tempo grande, ritmo embaixo), cartão selecionado em amarelo e clique guarda a escolha", home.includes('tc-grid') && home.includes('data-tc=') && home.includes('tc-card') && home.includes('.tc-card.sel') && home.includes('#f7c948') && home.includes('tcCardParts') && home.includes("saveSel('tc',selTc)") && home.includes('timeControl:selTc') && !home.includes('id="tcSel"'));
  check("ritmo: grade cobre os 11 ritmos (Bullet 1+0/2+1, Blitz 3+0/3+2/5+0/5+3, Rápidas 10+5/15+10, Clássico 30+20/60+30 e Sem relógio)", ["'1+0'","'2+1'","'3+0'","'3+2'","'5+0'","'5+3'","'10+5'","'15+10'","'30+20'","'60+30'"].every(k=>home.includes(k+':')) && home.includes("key==='none'") && home.includes('Sem relógio'));
  check("ritmo: escolha do ritmo/variante continua guardada ao recriar a tela (não volta para Bullet)", home.includes("selTc===t.key") && home.includes("varSel") && home.includes("onchange") && home.includes("Doações") && home.includes("pixKey"));
  check("tabuleiro: a cada 500ms só o relógio é atualizado por texto (tickClocks), sem recriar o tabuleiro", home.includes("tickClocks") && home.includes("setInterval(()=>{if((gameId||botGameId)&&game)tickClocks();},500)") && !home.includes("renderGame($('#app'));},500)"));
  check("pontinhos: destinos mostram bolinha na casa vazia e anel na captura, sem colorir a casa", home.includes('.sq.legal::after') && home.includes('.sq.legal.capture::after') && home.includes('border-radius:50%') && !home.includes('.sq.legal{box-shadow'));
  check("pontinhos: cliente separa capturas dos lances legais (legalCaptures)", home.includes('legalCaptures') && home.includes('captures||[]') && home.includes("capture':''"));
  check("lance otimista: o lance aparece na hora (applyMoveLocal) e a leitura não repõe o tabuleiro enquanto o lance viaja (pendingMove)", home.includes('applyMoveLocal') && home.includes('pendingMove') && home.includes("if(!gameId||pendingMove)return") && home.includes('lastGameSig=gameSig(game)'));
  check("lance otimista: cobre captura, en passant, roque e promoção no FEN local", home.includes('en passant') && home.includes('roque') && home.includes("promotion.toUpperCase()"));
  check("atualização ágil: WebSocket volta a ligar se cair (onclose) e o jogo continua a atualizar sem redesenho por segundo", home.includes('ws.onclose') && home.includes('connectWS()') && home.includes('tickClocks'));
  check("hora em hora: aba Torneios tem secção própria com contagem decrescente para o próximo início", home.includes('Torneios de hora em hora') && home.includes('hourlyCountdown') && home.includes('fmtCountdown') && home.includes('Próximo início em'));
  check("hora em hora: torneio automático mostra a hora de início e não tem botão de começar (começa sozinho)", home.includes('começa às') && home.includes("t.auto?'':"));
  check("análise: botão 'Analisar partida' no fim de jogo e nas partidas recentes", home.includes('Analisar partida') && home.includes('data-analyze') && home.includes('analyzeBtn'));
  check("análise: tela de revisão com tabuleiro, lista de lances, avaliação e precisão", home.includes('renderReview') && home.includes('evalbar') && home.includes('de precisão') && home.includes('cls-blunder') && home.includes('review.ply'));
  check("migração: buscar dados mostra as partidas para rever no tabuleiro (sem despejo de JSON/PGN)", home.includes('Rever partida') && home.includes('Partidas recentes') && !home.includes('JSON.stringify(r,null,2)'));
  check("dica: o cliente mostra origem e destino ('mova Torre de e1 para e5')", home.includes('Dica: mova ${r.pieceLabel} de ${r.from} para ${r.to}.'));
  check("online: aba Jogar mostra quantos jogadores estão online, bem visível no topo", home.includes('class="online"') && home.includes('jogadores online') && home.includes('lobby.onlineCount') && home.includes("type:'presence'"));
  check("lichess: Treino mostra a origem do problema (via Lichess) na lista e no problema aberto", home.includes('via ${esc(p.source)}') && home.includes('via ${esc(puzzle.source)}'));
  check("seleção: atualização só redesenha com lance novo e nunca apaga a seleção do jogador", home.includes("gameSig") && home.includes("validateSelection") && home.includes("lastGameSig"));
  check("lobby: não recria a tela enquanto o jogador digita ou escolhe num campo", home.includes("interacting") && home.includes("activeElement"));
  check("sem relógio: opção 'Sem relógio' na página inicial", home.includes("Sem relógio"));
  const sw = await fetch(BASE + "/sw.js").then((r) => r.text());
  check("service worker: cache v2 e index.html network-first (nunca serve versão velha)", sw.includes("xeque-global-v2") && sw.includes("network-first") && sw.includes('url.pathname === "/index.html"'));
  check("tela de login: sem card de Doações (só aviso do plano gratuito), aba 💚 Doações continua após o login", !home.includes("Ajuda a manter o Xeque Global no ar") && home.includes("plano gratuito") && home.includes("crie a conta novamente") && home.includes("doacoes") && home.includes("Copiar chave Pix") && home.includes("Valores sugeridos"));
  const authSrc = home.slice(home.indexOf("function renderAuth"), home.indexOf("async function loadTraining"));
  const authSemFundador = authSrc.replace("Fundador: Kaique Josué Souza Ferreira", "");
  check("tela de login: só a linha do fundador, sem descrições — sem Elo, título ou biografia", home.includes("<h1>♞ Xeque Global</h1>") && authSrc.includes("Fundador: Kaique Josué Souza Ferreira") && !/criador|fundador|criado por|responsável|biografia|conquista|GM_Kaique|2500|volta com/i.test(authSemFundador));
  // Google (SEO): título e descrição em português, Open Graph, canonical
  // e o espaço comentado para a meta tag de verificação do Search Console.
  check("google: título, descrição, keywords, canonical e Open Graph/Twitter no head", home.includes("<title>Xeque Global — Xadrez online grátis") && home.includes('name="description"') && home.includes("xadrez online grátis") && home.includes('name="keywords"') && home.includes('<link rel="canonical" href="https://xeque-global.onrender.com/"') && home.includes('property="og:title"') && home.includes('property="og:type" content="website"') && home.includes('property="og:url" content="https://xeque-global.onrender.com/"') && home.includes('name="twitter:card"') && home.includes("google-site-verification"));
  const robotsRes = await fetch(BASE + "/robots.txt");
  const robots = await robotsRes.text();
  check("google: robots.txt permite tudo e aponta o sitemap", robotsRes.ok && robotsRes.headers.get("content-type")?.includes("text/plain") && robots.includes("User-agent: *") && robots.includes("Allow: /") && robots.includes("Sitemap: https://xeque-global.onrender.com/sitemap.xml"));
  const smRes = await fetch(BASE + "/sitemap.xml");
  const sm = await smRes.text();
  check("google: sitemap.xml com as páginas públicas (/, privacidade, termos)", smRes.ok && smRes.headers.get("content-type")?.includes("xml") && sm.includes("<loc>https://xeque-global.onrender.com/</loc>") && sm.includes("<loc>https://xeque-global.onrender.com/privacidade.html</loc>") && sm.includes("<loc>https://xeque-global.onrender.com/termos.html</loc>") && sm.includes("<lastmod>2026-12-06</lastmod>"));
  check("partida criada na fila usa o ritmo escolhido (Blitz 5+0)", g.timeControl === "5+0");
  check("fim da partida: a página mostra 'Você ganhou/perdeu +N Elo' com Elo antes → depois e o delta nas recentes", home.includes("Você ganhou +") && home.includes("Você perdeu") && home.includes("whiteDelta") && home.includes("Elo ${before} → ${after}") && home.includes("g.delta") && home.includes("' Elo'"));
  const q31 = await post("/api/queue", { timeControl: "3+2" }, t1);
  check("jogador 1 entra na fila Blitz 3+2", q31.status === "queued");
  const q32 = await post("/api/queue", { timeControl: "3+2" }, t2);
  check("fila 3+2 casa a partida com o ritmo 3+2 (não volta para Bullet 1+0)", q32.status === "matched" && q32.gameId);
  const g32 = (await api(`/api/game?id=${q32.gameId}`, { token: t1 })).game;
  check("partida 3+2 criada com relógio 3+2", g32.timeControl === "3+2" && g32.whiteMs === 180000);
  await post("/api/resign", { gameId: q32.gameId }, t1);

  // Jogar contra o computador (treino, sem Elo)
  const eloBeforeBot = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  const botW = await post("/api/bot/new", { level: 1, color: "w", timeControl: "none" }, t1);
  check("computador Nível 1, jogador de brancas, sem relógio", botW.botGame?.status === "active" && botW.botGame.myColor === "w" && botW.botGame.timeControl === "none");
  const botM1 = await post("/api/bot/move", { botGameId: botW.botGame.id, from: "e2", to: "e4" }, t1);
  check("computador Nível 1 responde após e2-e4", botM1.botGame.moves.length === 2 && botM1.botGame.moves[0] === "e4" && botM1.botGame.status === "active");
  check("jogo contra o computador expõe inCheck/isCheckmate (posição inicial, sem xeque)", botW.botGame.inCheck === false && botW.botGame.isCheckmate === false);
  const botM = await post("/api/bot/new", { level: 4, color: "w", timeControl: "none" }, t1);
  const botM2 = await post("/api/bot/move", { botGameId: botM.botGame.id, from: "d2", to: "d4" }, t1);
  check("computador Nível 4 responde após d2-d4", botM2.botGame.moves.length === 2 && botM2.botGame.status === "active");
  const botH = await post("/api/bot/new", { level: 8, color: "w", timeControl: "none" }, t1);
  const botH2 = await post("/api/bot/move", { botGameId: botH.botGame.id, from: "e2", to: "e4" }, t1);
  check("computador Nível 8 responde após e2-e4", botH2.botGame.moves.length === 2 && botH2.botGame.status === "active");
  // A escolha de nível é respeitada: o estado traz o número e o rótulo.
  check("computador: nível 8 escolhido vem no estado (level 8, rótulo Nível 8 · Mestre)", botH.botGame.level === 8 && botH.botGame.levelLabel === "Nível 8 · Mestre", `level=${botH.botGame.level} label=${botH.botGame.levelLabel}`);
  const botL5 = await post("/api/bot/new", { level: 5, color: "w", timeControl: "none" }, t1);
  check("computador: nível 5 escolhido vem no estado (Nível 5 · Avançado)", botL5.botGame.level === 5 && botL5.botGame.levelLabel === "Nível 5 · Avançado", `level=${botL5.botGame.level} label=${botL5.botGame.levelLabel}`);
  const botAlias = await post("/api/bot/new", { level: "facil", color: "w", timeControl: "none" }, t1);
  check("computador: nome antigo 'facil' ainda funciona e vira nível 1", botAlias.botGame.level === 1 && botAlias.botGame.levelLabel === "Nível 1 · Iniciante", `level=${botAlias.botGame.level}`);
  const botBad = await post("/api/bot/new", { level: "banana", color: "w", timeControl: "none" }, t1);
  check("computador: nível inválido cai no nível 4 (meio da escada)", botBad.botGame.level === 4, `level=${botBad.botGame.level}`);
  const botB = await post("/api/bot/new", { level: 4, color: "b", timeControl: "none" }, t1);
  check("jogador de pretas: computador (brancas) já jogou primeiro", botB.botGame.myColor === "b" && botB.botGame.moves.length === 1);
  const botR = await post("/api/bot/resign", { botGameId: botW.botGame.id }, t1);
  check("desistir contra o computador encerra a partida", botR.botGame.status === "finished" && botR.botGame.endReason === "resign");
  const eloAfterBot = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  check("partida contra o computador não muda o Elo do ranking", eloAfterBot === eloBeforeBot, `Elo antes=${eloBeforeBot} depois=${eloAfterBot}`);

  // Regressão: o lance do jogador contra o computador não era feito — o
  // cliente pedia /api/legal?id=null (gameId é null no jogo bot) e recebia
  // moves: [], então nenhuma casa de destino era aceita e o lance nunca
  // era enviado. Agora /api/legal aceita botGameId.
  const botL = await post("/api/bot/new", { level: 4, color: "w", timeControl: "none" }, t1);
  const legalE2 = await api(`/api/legal?botGameId=${botL.botGame.id}&from=e2`);
  check("computador: /api/legal com botGameId devolve e3/e4 para o peão e2", legalE2.moves.includes("e3") && legalE2.moves.includes("e4") && legalE2.moves.length === 2, `lances=${legalE2.moves.join(",")}`);
  const legalEmpty = await api(`/api/legal?botGameId=${botL.botGame.id}&from=e4`);
  check("computador: /api/legal com botGameId não devolve lances de casa vazia", legalEmpty.moves.length === 0);
  // Fluxo completo como o cliente faz: lances legais -> lance -> resposta do computador.
  const botL2 = await post("/api/bot/move", { botGameId: botL.botGame.id, from: "e2", to: "e4" }, t1);
  check("computador: fluxo legal->lance faz o jogador jogar e o computador responder", botL2.botGame.moves.length === 2 && botL2.botGame.moves[0] === "e4");
  // Jogador de pretas: lances legais do peão e7 depois do primeiro lance do computador.
  const botLB = await post("/api/bot/new", { level: 4, color: "b", timeControl: "none" }, t1);
  const legalE7 = await api(`/api/legal?botGameId=${botLB.botGame.id}&from=e7`);
  check("computador: jogador de pretas tem lances legais em e7 após o computador jogar", legalE7.moves.includes("e5") && legalE7.moves.includes("e6"), `lances=${legalE7.moves.join(",")}`);
  const botLB2 = await post("/api/bot/move", { botGameId: botLB.botGame.id, from: "e7", to: "e5" }, t1);
  check("computador: jogador de pretas joga e7-e5 e o computador responde", botLB2.botGame.moves.length === 3);
  // Com relógio e cor aleatória.
  const botLC = await post("/api/bot/new", { level: 8, color: "random", timeControl: "3+2" }, t1);
  const fromSq = botLC.botGame.myColor === "w" ? "e2" : "e7";
  const legalC = await api(`/api/legal?botGameId=${botLC.botGame.id}&from=${fromSq}`);
  check("computador: com relógio 3+2 e cor aleatória, há lances legais", legalC.moves.length >= 2, `cor=${botLC.botGame.myColor} lances=${legalC.moves.join(",")}`);
  const botLC2 = await post("/api/bot/move", { botGameId: botLC.botGame.id, from: fromSq, to: legalC.moves[legalC.moves.length - 1] }, t1);
  check("computador: com relógio, o lance é feito e o computador responde", botLC2.botGame.moves.length === (botLC.botGame.myColor === "w" ? 2 : 3) && botLC2.botGame.status === "active");

  // Computador joga de brancas em todos os níveis: joga primeiro e
  // responde a cada lance do jogador de pretas.
  for (const lvl of [1, 4, 8]) {
    const bB = await post("/api/bot/new", { level: lvl, color: "b", timeControl: "none" }, t1);
    const firstOk = bB.botGame.myColor === "b" && bB.botGame.moves.length === 1;
    const bB2 = await post("/api/bot/move", { botGameId: bB.botGame.id, from: "e7", to: "e5" }, t1);
    check(`computador ${botLevelLabel(lvl)}, jogador de pretas: computador joga primeiro e responde a e7-e5`, firstOk && bB2.botGame.moves.length === 3 && bB2.botGame.status === "active", `lances=${bB2.botGame.moves.join(",")}`);
  }
  // Computador Nível 4, jogador de pretas, com relógio 3+2.
  const botMB = await post("/api/bot/new", { level: 4, color: "b", timeControl: "3+2" }, t1);
  // Depois do primeiro lance do computador (brancas), o relógio branco
  // tem 180000 + 2000 de incremento = 182000; o preto ainda tem 180000.
  check("computador Nível 4, jogador de pretas com relógio 3+2: computador joga primeiro", botMB.botGame.moves.length === 1 && botMB.botGame.whiteMs === 182000 && botMB.botGame.blackMs <= 180000 && botMB.botGame.blackMs > 179000, `lances=${botMB.botGame.moves.join(",")} relógios=${botMB.botGame.whiteMs}/${botMB.botGame.blackMs}`);
  const botMB2 = await post("/api/bot/move", { botGameId: botMB.botGame.id, from: "e7", to: "e5" }, t1);
  check("computador Nível 4, jogador de pretas com relógio: responde após e7-e5", botMB2.botGame.moves.length === 3 && botMB2.botGame.status === "active");
  // Computador Nível 4, jogador de brancas: responde a cada lance numa
  // sequência de lances (lances legais pedidos como o cliente faz).
  const botSeq = await post("/api/bot/new", { level: 4, color: "w", timeControl: "none" }, t1);
  let seqMoves = 0;
  for (const from of ["e2", "g1", "d2", "b1"]) {
    const lg = await api(`/api/legal?botGameId=${botSeq.botGame.id}&from=${from}`);
    if (!lg.moves.length) continue;
    const mv = await post("/api/bot/move", { botGameId: botSeq.botGame.id, from, to: lg.moves[lg.moves.length - 1] }, t1);
    seqMoves = mv.botGame.moves.length;
    if (mv.botGame.status !== "active") break;
  }
  const seqEnd = await api(`/api/bot/game?id=${botSeq.botGame.id}`, { token: t1 });
  check("computador Nível 4: responde a cada lance do jogador numa sequência de 4 lances", seqMoves >= 8 && (seqEnd.botGame.turn === "w" || seqEnd.botGame.status === "finished"), `lances=${seqMoves} vez=${seqEnd.botGame.turn}`);

  // Stockfish de verdade (JM: foco no jogo contra o computador) — os 3
  // níveis usam o Stockfish 16 com força limitada; sem ele, o motor
  // próprio assume. O estado da partida traz fens/lastMove para o
  // painel de notação e a animação; o /api/legal fora da vez serve o
  // pré-lance.
  const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
  const legalUci = (fen, mv) => { const c = new Chess(fen); return c.moves({ verbose: true }).some((m) => m.from === mv.from && m.to === mv.to); };
  const sfStart = await stockfishBestMove(START, { skill: 20, depth: 8 });
  check("Stockfish: responde com lance legal na posição inicial", !!sfStart && legalUci(START, sfStart), `lance=${sfStart?.from}${sfStart?.to}`);
  for (const lvl of [1, 4, 8]) {
    const mv = await botChooseMove(START, lvl);
    check(`Stockfish: nível ${lvl} devolve lance legal na posição inicial`, !!mv && legalUci(START, mv), `lance=${mv?.from}${mv?.to}`);
  }
  // Mate em 1: só o nível 8 tem de o encontrar sempre (os níveis
  // baixos podem falhar — é mesmo essa a diferença de força).
  const scholarFen = "r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 0 3";
  const mateMove = await botChooseMove(scholarFen, 8, { random: () => 0.99 });
  const mateChess = new Chess(scholarFen); const matePlayed = mateChess.move({ from: mateMove.from, to: mateMove.to, promotion: mateMove.promotion || "q" });
  check("Stockfish nível 8: acha o mate em 1 (Qxf7#) no mate do pastor", matePlayed.san === "Qxf7#" && mateChess.isCheckmate(), `lance=${matePlayed.san}`);
  // Dama pendurada: o nível 8 come a dama (Torre d1 x d8).
  const hangingFen = "3q3k/8/5K2/8/8/8/8/3R4 w - - 0 1";
  const hangMove = await botChooseMove(hangingFen, 8, { random: () => 0.99 });
  check("Stockfish nível 8: come a dama pendurada em d8 (Txd8)", hangMove.from === "d1" && hangMove.to === "d8", `lance=${hangMove.from}${hangMove.to}`);
  // 8 níveis (estilo Lichess): skill 0→20, profundidade a subir e
  // erros a descer de nível para nível.
  check("8 níveis: skills 0,2,5,8,11,14,17,20, profundidades 3,4,5,7,8,10,12,14 e erros 50%,35%,25%,15%,8%,4%,1%,0%", [0, 2, 5, 8, 11, 14, 17, 20].every((s, i) => SF_CONFIG[i + 1].skill === s) && [3, 4, 5, 7, 8, 10, 12, 14].every((d, i) => SF_CONFIG[i + 1].depth === d) && [0.5, 0.35, 0.25, 0.15, 0.08, 0.04, 0.01, 0].every((e, i) => SF_CONFIG[i + 1].errorRate === e), JSON.stringify(SF_CONFIG));
  check("8 níveis: rótulos 1 · Iniciante … 8 · Mestre", BOT_LEVELS[1].label === "Nível 1 · Iniciante" && BOT_LEVELS[4].label === "Nível 4 · Intermediário" && BOT_LEVELS[8].label === "Nível 8 · Mestre" && Object.keys(BOT_LEVELS).length === 8);
  check("8 níveis: normalização aceita número, texto e nomes antigos (facil→1, medio→4, dificil→6, inválido→4)", normalizeBotLevel(5) === 5 && normalizeBotLevel("3") === 3 && normalizeBotLevel("facil") === 1 && normalizeBotLevel("medio") === 4 && normalizeBotLevel("dificil") === 6 && normalizeBotLevel("banana") === 4 && normalizeBotLevel(0) === 1 && normalizeBotLevel(9) === 8 && botLevelLabel(5) === "Nível 5 · Avançado");
  // Lance fraco: na posição da dama pendurada, o lance fraco NÃO come
  // a dama e perde pelo menos uma peça menor (300cp) em material,
  // depois da melhor resposta do adversário (a dama preta come a
  // torre). Mede-se em material puro em centipawns (peão=100 …
  // dama=900): a avaliação leve mistura material com tabelas de
  // posição e "perder a dama" nela dá só ~9 pontos na escala antiga,
  // por isso o limiar antigo de 120cp nunca disparava e o erro caía
  // sempre num lance aleatório.
  const weakHang = botWeakMove(hangingFen, () => 0);
  const weakChess = new Chess(hangingFen); const weakPlayed = weakChess.move({ from: weakHang.from, to: weakHang.to, promotion: weakHang.promotion || "q" });
  const matAfterBestReply = (fen) => { const c = new Chess(fen); let m = materialScoreFen(fen); for (const r of c.moves({ verbose: true })) { const c2 = new Chess(fen); c2.move(r); m = Math.min(m, materialScoreFen(c2.fen())); } return m; };
  const takeFen = (() => { const c = new Chess(hangingFen); c.move({ from: "d1", to: "d8" }); return c.fen(); })();
  const weakLoss = matAfterBestReply(takeFen) - matAfterBestReply(weakChess.fen());
  check("recalibragem: botWeakMove não come a dama pendurada e perde ≥300cp de material", !(weakHang.from === "d1" && weakHang.to === "d8") && weakLoss >= 300, `lance=${weakPlayed.san} perda=${weakLoss}`);
  // Camada de erros é determinística com random injetado: random 0
  // dispara o erro nos níveis 1-7 (o nível 8 não tem erros);
  // random 0.4 só o nível 1 erra (50%); random 0.1 dispara no
  // nível 4 (15%) mas não no nível 6 (4%).
  const errL7 = await botChooseMove(hangingFen, 7, { random: () => 0 });
  check("8 níveis: com erro forçado (random 0) o nível 7 não come a dama pendurada", !(errL7.from === "d1" && errL7.to === "d8"), `lance=${errL7.from}${errL7.to}`);
  const errL1 = await botChooseMove(hangingFen, 1, { random: () => 0.4 });
  check("8 níveis: random 0.4 dispara o erro no nível 1 (50%) — não come a dama", !(errL1.from === "d1" && errL1.to === "d8"), `lance=${errL1.from}${errL1.to}`);
  const errL4 = await botChooseMove(hangingFen, 4, { random: () => 0.1 });
  check("8 níveis: random 0.1 dispara o erro no nível 4 (15%) — não come a dama", !(errL4.from === "d1" && errL4.to === "d8"), `lance=${errL4.from}${errL4.to}`);
  const noErrL6 = await botChooseMove(hangingFen, 6, { random: () => 0.1 });
  check("8 níveis: random 0.1 não dispara o erro no nível 6 (4%) — come a dama", noErrL6.from === "d1" && noErrL6.to === "d8", `lance=${noErrL6.from}${noErrL6.to}`);
  const noErrL8 = await botChooseMove(hangingFen, 8, { random: () => 0 });
  check("8 níveis: nível 8 nunca erra (errorRate 0) — come a dama mesmo com random 0", noErrL8.from === "d1" && noErrL8.to === "d8", `lance=${noErrL8.from}${noErrL8.to}`);
  // Com erro forçado, o nível 1 também não acha o mate em 1.
  const mateL1 = await botChooseMove(scholarFen, 1, { random: () => 0 });
  const mateL1Chess = new Chess(scholarFen); const mateL1Played = mateL1Chess.move({ from: mateL1.from, to: mateL1.to, promotion: mateL1.promotion || "q" });
  check("8 níveis: com erro forçado o nível 1 não joga Qxf7# no mate do pastor", mateL1Played.san !== "Qxf7#", `lance=${mateL1Played.san}`);
  // Fallback: sem Stockfish, o motor próprio continua a jogar legal nos 8 níveis.
  disableStockfishForTest();
  for (const lvl of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const mv = await botChooseMove(START, lvl);
    check(`fallback sem Stockfish: nível ${lvl} continua com lance legal (motor próprio)`, !!mv && legalUci(START, mv), `lance=${mv?.from}${mv?.to}`);
  }
  const localMate = botChooseMoveLocal(scholarFen, 8);
  const lmChess = new Chess(scholarFen); const lmPlayed = lmChess.move({ from: localMate.from, to: localMate.to });
  check("fallback: o motor próprio nível 8 também acha o mate em 1", lmPlayed.san === "Qxf7#" && lmChess.isCheckmate());
  // Fallback nível 8 (busca 2 lances) também come a dama pendurada;
  // o nível 1 (aleatório) quase nunca come — é a escada do motor próprio.
  const localHang = botChooseMoveLocal(hangingFen, 8);
  check("fallback: o motor próprio nível 8 (2 lances) também come a dama pendurada", localHang.from === "d1" && localHang.to === "d8", `lance=${localHang.from}${localHang.to}`);
  let facilTakes = 0;
  for (let i = 0; i < 10; i++) { const m = botChooseMoveLocal(hangingFen, 1); if (m.from === "d1" && m.to === "d8") facilTakes++; }
  check("fallback: o motor próprio nível 1 (aleatório) quase nunca come a dama pendurada", facilTakes <= 2, `vezes=${facilTakes}/10`);
  // Simulação com o motor próprio: jogador ganancioso (1 lance) de
  // brancas contra o computador local de pretas.
  const matVal = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
  const materialDiff = (fen) => { const c = new Chess(fen); let d = 0; for (const row of c.board()) for (const sq of row) if (sq) d += (sq.color === "w" ? 1 : -1) * matVal[sq.type]; return d; };
  async function simVsBot(level, maxPlies, opts = {}) {
    const c = new Chess();
    let plies = 0;
    while (plies < maxPlies && !c.isGameOver()) {
      if (c.turn() === "w") {
        const mv = lightBestMove(c.fen());
        if (!mv) break;
        c.move({ from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
      } else {
        const mv = opts.local ? botChooseMoveLocal(c.fen(), level) : await botChooseMove(c.fen(), level, opts);
        if (!mv) break;
        c.move({ from: mv.from, to: mv.to, promotion: mv.promotion || "q" });
      }
      plies++;
    }
    return { diff: materialDiff(c.fen()), over: c.isGameOver(), winner: c.isCheckmate() ? (c.turn() === "w" ? "b" : "w") : null, plies };
  }
  const simLocalFacil = await simVsBot(1, 30, { local: true });
  check("fallback: jogador ganancioso esmaga o nível 1 local (≥3 pontos) ou vence em 30 lances", simLocalFacil.diff >= 3 || simLocalFacil.winner === "w", `vantagem=${simLocalFacil.diff} vencedor=${simLocalFacil.winner} lances=${simLocalFacil.plies}`);
  const simLocalDificil = await simVsBot(8, 30, { local: true });
  check("fallback: jogador ganancioso não abre vantagem contra o nível 8 local (2 lances)", simLocalDificil.diff <= 1 || simLocalDificil.winner === "b", `vantagem=${simLocalDificil.diff} vencedor=${simLocalDificil.winner} lances=${simLocalDificil.plies}`);
  enableStockfishForTest();
  // Simulação com o Stockfish: o nível 1 joga com erros de verdade
  // (random real), por isso o ganancioso tem de ganhar material; os
  // níveis 4 e 8 jogam sem erros (random 0.99) para medir a força
  // pura da skill — a camada de erros já foi provada acima.
  const simSfFacil = await simVsBot(1, 30);
  check("8 níveis: jogador ganancioso ganha material do nível 1 Stockfish (≥3 pontos) ou vence em 30 lances", simSfFacil.diff >= 3 || simSfFacil.winner === "w", `vantagem=${simSfFacil.diff} vencedor=${simSfFacil.winner} lances=${simSfFacil.plies}`);
  const simSfMedio = await simVsBot(4, 20, { random: () => 0.99 });
  check("8 níveis: jogador ganancioso não abre vantagem contra o nível 4 Stockfish (≤2 pontos) em 20 lances", simSfMedio.diff <= 2, `vantagem=${simSfMedio.diff} lances=${simSfMedio.plies}`);
  const simSfDificil = await simVsBot(8, 20, { random: () => 0.99 });
  check("8 níveis: jogador ganancioso não fica na frente contra o nível 8 Stockfish (ou perde) em 20 lances", simSfDificil.diff <= 0 || simSfDificil.winner === "b", `vantagem=${simSfDificil.diff} vencedor=${simSfDificil.winner} lances=${simSfDificil.plies}`);
  // A página tem o select com os 8 níveis e descreve a escada
  // (nível 1 dá para ganhar, nível 8 é o Stockfish no máximo).
  const idxHtml = fs.readFileSync(new URL("./public/index.html", import.meta.url), "utf-8");
  check("8 níveis: a página tem o select 1-8 e descreve a escada como no Lichess", idxHtml.includes("São 8 níveis, como no Lichess") && idxHtml.includes('value="1">1 · Iniciante') && idxHtml.includes('value="4" selected>4 · Intermediário') && idxHtml.includes('value="8">8 · Mestre') && idxHtml.includes("Nível 8 · Mestre — o Stockfish no máximo"));
  // Estado da partida traz FENs lance a lance e o último lance (painel de notação + animação).
  const botN = await post("/api/bot/new", { level: 4, color: "w", timeControl: "none" }, t1);
  const botN2 = await post("/api/bot/move", { botGameId: botN.botGame.id, from: "e2", to: "e4" }, t1);
  check("notação: o estado traz fens (posição inicial + cada lance) e lastMove", Array.isArray(botN2.botGame.fens) && botN2.botGame.fens.length === botN2.botGame.moves.length + 1 && botN2.botGame.fens[0] === START && botN2.botGame.lastMove?.san === botN2.botGame.moves[botN2.botGame.moves.length - 1], `fens=${botN2.botGame.fens?.length} lances=${botN2.botGame.moves.length}`);
  check("notação: gameFens repete a partida e dá o último lance", (() => { const g = gameFens(START, ["e4", "e5", "Nf3"]); return g.fens.length === 4 && g.lastMove.from === "g1" && g.lastMove.to === "f3"; })());
  // Pré-lance: /api/legal fora da vez devolve os lances da peça do jogador.
  const pq1 = await post("/api/queue", { timeControl: "none" }, t1);
  const pq2 = await post("/api/queue", { timeControl: "none" }, t2);
  check("pré-lance: fila sem relógio casa partida para o teste", pq2.status === "matched" && pq2.gameId);
  const pqGame = (await api(`/api/game?id=${pq2.gameId}`, { token: t1 })).game;
  const pqWhiteTok = pqGame.white.id === r1.profile.id ? t1 : t2;
  const pqBlackTok = pqWhiteTok === t1 ? t2 : t1;
  await post("/api/move", { gameId: pq2.gameId, from: "e2", to: "e4" }, pqWhiteTok);
  // Agora é a vez das pretas: as brancas, fora da vez, continuam a ver os lances do cavalo g1.
  const offTurn = await api(`/api/legal?id=${pq2.gameId}&from=g1`, { token: pqWhiteTok });
  check("pré-lance: fora da vez, /api/legal devolve os lances da peça do jogador (Ng1: f3/h3)", offTurn.moves.includes("f3") && offTurn.moves.includes("h3"), `lances=${offTurn.moves.join(",")}`);
  await post("/api/resign", { gameId: pq2.gameId }, pqWhiteTok);
  // Pré-lance no servidor: guardado fora da vez, jogado sozinho quando
  // a vez volta; ilegal descartado; dá para cancelar; o adversário não vê.
  const pm1 = await post("/api/queue", { timeControl: "none" }, t1);
  const pm2 = await post("/api/queue", { timeControl: "none" }, t2);
  check("pré-lance servidor: fila sem relógio casa partida para o teste", pm2.status === "matched" && pm2.gameId);
  const pmGame0 = (await api(`/api/game?id=${pm2.gameId}`, { token: t1 })).game;
  const pmWhiteTok = pmGame0.white.id === r1.profile.id ? t1 : t2;
  const pmBlackTok = pmWhiteTok === t1 ? t2 : t1;
  await post("/api/move", { gameId: pm2.gameId, from: "e2", to: "e4" }, pmWhiteTok);
  // Fora da vez, as brancas guardam Ng1-f3 no servidor.
  const pmSet = await post("/api/premove", { gameId: pm2.gameId, from: "g1", to: "f3" }, pmWhiteTok);
  check("pré-lance servidor: guardado fora da vez e visível no estado (myPremove)", pmSet.game.myPremove?.from === "g1" && pmSet.game.myPremove?.to === "f3", `premove=${JSON.stringify(pmSet.game.myPremove)}`);
  const pmHidden = (await api(`/api/game?id=${pm2.gameId}`, { token: pmBlackTok })).game;
  check("pré-lance servidor: o adversário não vê o pré-lance guardado", pmHidden.myPremove == null);
  // As pretas jogam e o pré-lance das brancas joga sozinho na mesma resposta.
  const pmAfter = await post("/api/move", { gameId: pm2.gameId, from: "e7", to: "e5" }, pmBlackTok);
  check("pré-lance servidor: jogado sozinho quando a vez volta (e7-e5 e Nf3 na mesma resposta)", pmAfter.game.moves.length === 3 && pmAfter.game.moves[2] === "Nf3" && pmAfter.game.turn === "b", `lances=${pmAfter.game.moves.join(",")}`);
  // Agora é a vez das pretas: as brancas, fora da vez, tentam lances inválidos.
  const pmBadDest = await post("/api/premove", { gameId: pm2.gameId, from: "b1", to: "b2" }, pmWhiteTok).then(() => false).catch(() => true);
  check("pré-lance servidor: destino ilegal fora da vez é recusado (Cb1-b2, casa do peão)", pmBadDest);
  const pmNotMine = await post("/api/premove", { gameId: pm2.gameId, from: "e5", to: "e4" }, pmWhiteTok).then(() => false).catch(() => true);
  check("pré-lance servidor: peça do adversário é recusada", pmNotMine);
  const pmSet2 = await post("/api/premove", { gameId: pm2.gameId, from: "b1", to: "c3" }, pmWhiteTok);
  check("pré-lance servidor: segundo pré-lance guardado (Cb1-c3)", pmSet2.game.myPremove?.to === "c3");
  const pmCancel = await post("/api/premove/cancel", { gameId: pm2.gameId }, pmWhiteTok);
  check("pré-lance servidor: cancelar limpa o pré-lance guardado", pmCancel.game.myPremove == null);
  const pmAfter2 = await post("/api/move", { gameId: pm2.gameId, from: "d7", to: "d5" }, pmBlackTok);
  check("pré-lance servidor: cancelado não é jogado quando a vez volta", pmAfter2.game.moves.length === 4 && pmAfter2.game.moves[3] === "d5" && pmAfter2.game.turn === "w", `lances=${pmAfter2.game.moves.join(",")}`);
  const pmOwnTurn = await post("/api/premove", { gameId: pm2.gameId, from: "d2", to: "d4" }, pmWhiteTok).then(() => false).catch(() => true);
  check("pré-lance servidor: na própria vez é recusado (jogue o lance normalmente)", pmOwnTurn);
  await post("/api/resign", { gameId: pm2.gameId }, pmWhiteTok);
  // Pré-lance que fica ilegal na posição nova é descartado (Ruy Lopez:
  // Bxc6 era legal, mas b7-b5 bloqueia a diagonal do bispo).
  const pd1 = await post("/api/queue", { timeControl: "none" }, t1);
  const pd2 = await post("/api/queue", { timeControl: "none" }, t2);
  check("pré-lance descarte: fila sem relógio casa partida para o teste", pd2.status === "matched" && pd2.gameId);
  const pdGame0 = (await api(`/api/game?id=${pd2.gameId}`, { token: t1 })).game;
  const pdWhiteTok = pdGame0.white.id === r1.profile.id ? t1 : t2;
  const pdBlackTok = pdWhiteTok === t1 ? t2 : t1;
  const ruy = [["e2", "e4"], ["e7", "e5"], ["g1", "f3"], ["b8", "c6"], ["f1", "b5"], ["a7", "a6"], ["b5", "a4"], ["g8", "f6"], ["d2", "d3"]];
  for (let i = 0; i < ruy.length; i++) {
    await post("/api/move", { gameId: pd2.gameId, from: ruy[i][0], to: ruy[i][1] }, i % 2 === 0 ? pdWhiteTok : pdBlackTok);
  }
  const pdSet = await post("/api/premove", { gameId: pd2.gameId, from: "a4", to: "c6" }, pdWhiteTok);
  check("pré-lance descarte: Bxc6 guardado fora da vez (legal agora)", pdSet.game.myPremove?.from === "a4" && pdSet.game.myPremove?.to === "c6");
  const pdAfter = await post("/api/move", { gameId: pd2.gameId, from: "b7", to: "b5" }, pdBlackTok);
  const pdWhiteAfter = (await api(`/api/game?id=${pd2.gameId}`, { token: pdWhiteTok })).game;
  check("pré-lance descarte: b7-b5 bloqueia o bispo e o pré-lance é descartado", pdAfter.game.moves.length === 10 && pdAfter.game.moves[9] === "b5" && pdAfter.game.turn === "w" && pdWhiteAfter.myPremove == null, `lances=${pdAfter.game.moves.join(",")}`);
  await post("/api/resign", { gameId: pd2.gameId }, pdWhiteTok);
  // Página: botão de pré-lance visível, peças brancas com contorno
  // forte e animação do lance por transform (mais fluida).
  check("página: botão de pré-lance (ligar/desligar) existe na tela da partida", home.includes("premoveBtn") && home.includes("Pré-lance:"));
  check("página: indicador de pré-lance guardado com botão de cancelar", home.includes("premoveCancel") && home.includes("joga sozinho quando for a sua vez"));
  check("página: peças brancas com contorno forte (destaque nas casas claras)", home.includes("0 0 5px rgba(0,0,0,.8)"));
  check("página: animação do lance por transform com easing (mais fluida)", home.includes("cubic-bezier(.25,.8,.3,1)") && home.includes("transition='transform .22s"));

  // Ranking: ponto verde de online e ritmo atual (partida ou fila).
  // Reutiliza jogadores já registados (u1–u5) para não passar dos 20
  // do ranking; o offline é uma conta criada agora que nunca entrou —
  // o registo em si não marca presença, só um pedido autenticado.
  const uOff = "RankOff" + tag;
  await post("/api/register", { username: uOff, password: "senha123", country: "Brasil" });
  const qRank = await post("/api/queue", { timeControl: "5+0" }, t3);
  check("ranking: jogador entra na fila 5+0 para o teste de ritmo", qRank.status === "queued");
  await api("/api/me", { token: t5 }); // u5 online, sem jogar
  await post("/api/queue", { timeControl: "3+0" }, t1);
  const qmRank = await post("/api/queue", { timeControl: "3+0" }, t2);
  check("ranking: fila 3+0 casa partida para o teste de ritmo", qmRank.status === "matched" && qmRank.gameId);
  const lbRank = (await api("/api/lobby", { token: t1 })).leaderboard;
  const rankByName = (n) => lbRank.find((p) => p.name === n);
  check("ranking: jogador na fila mostra online e o ritmo da fila (Blitz 5+0)", rankByName(u3)?.online === true && rankByName(u3)?.currentRhythm === "Blitz 5+0", `online=${rankByName(u3)?.online} ritmo=${rankByName(u3)?.currentRhythm}`);
  check("ranking: jogador em partida mostra online e o ritmo da partida (Blitz 3+0)", rankByName(u1)?.online === true && rankByName(u1)?.currentRhythm === "Blitz 3+0" && rankByName(u2)?.currentRhythm === "Blitz 3+0", `u1=${rankByName(u1)?.currentRhythm} u2=${rankByName(u2)?.currentRhythm}`);
  check("ranking: jogador online sem jogar mostra online e sem ritmo", rankByName(u5)?.online === true && rankByName(u5)?.currentRhythm === null, `online=${rankByName(u5)?.online} ritmo=${rankByName(u5)?.currentRhythm}`);
  check("ranking: jogador offline não tem ponto verde nem ritmo", rankByName(uOff)?.online === false && rankByName(uOff)?.currentRhythm === null, `online=${rankByName(uOff)?.online} ritmo=${rankByName(uOff)?.currentRhythm}`);
  check("ranking: a página mostra o ponto verde e o ritmo no ranking", home.includes("🟢") && home.includes("currentRhythm"));
  await post("/api/resign", { gameId: qmRank.gameId }, t1);
  await post("/api/leave-queue", {}, t3);

  // Paridade com a versão Muse (regra do Kaique: interface idêntica).
  // Abas com os mesmos rótulos e ordem da versão Muse, incluindo "Sair".
  check("paridade: abas iguais às da versão Muse (Jogar, Treino, Torneios, Ao Vivo, Migração, Doações, Perfil, Sair)", home.includes("♟ Jogar") && home.includes("🎯 Treino") && home.includes("🏆 Torneios") && home.includes("🔴 Ao Vivo") && home.includes("🔗 Migração") && home.includes("❤️ Doações") && home.includes("Perfil") && home.includes("Sair"));
  // Login: herói e marcadores iguais aos da versão Muse; a linha do
  // fundador continua só o nome e não há Pix no login.
  check("paridade: login tem o herói e os 4 marcadores da versão Muse", home.includes("Bem-vindo ao Xeque Global") && home.includes("Partidas ao vivo contra jogadores do Brasil e do mundo") && home.includes("Treino diário com problemas") && home.includes("Mundial ao vivo — acompanhe o Campeonato Mundial lance a lance"));
  // Saguão: título e selo "N na fila · M ao vivo" como na versão Muse.
  check("paridade: saguão tem o título e o selo de fila/ao vivo", home.includes("Saguão do Xeque Global") && home.includes("na fila") && home.includes("ao vivo"));
  // Ranking: título, cartões de titulações, progresso e editar perfil.
  check("paridade: ranking tem os cartões de titulações e o progresso de Elo", home.includes("Ranking global do Xeque Global") && home.includes("Titulações") && home.includes("Xeque Mestre Nacional") && home.includes("Xeque Grande Mestre") && home.includes("faltam") && home.includes("Editar meu perfil"));
  // Notação: painel "Lances" e botão "▶ Posição atual" como na versão Muse.
  check("paridade: painel de notação chama-se Lances e volta com Posição atual", home.includes("<b>Lances</b>") && home.includes("▶ Posição atual"));
  // Jogo contra o computador: cabeçalho com nível e ritmo + treino sem Elo.
  check("paridade: jogo contra o computador mostra nível, ritmo e treino sem Elo", home.includes("Contra o computador") && home.includes("Partida de treino — não vale Elo e não entra no ranking") && home.includes("São 8 níveis, como no Lichess") && home.includes("Nível 1 · Iniciante — erra bastante e entrega peças, dá para ganhar") && home.includes("Nível 8 · Mestre — o Stockfish no máximo"));
  // Ao Vivo (prioridade): o placar do Mundial é calculado sozinho da
  // transmissão do Lichess — os testes de unidade abaixo conferem o
  // cálculo com dados falsos; aqui só valem as contas (1 ponto por
  // partida terminada) e os links, para não depender do placar de hoje.
  const livePar = await api("/api/live", { token: t1 });
  check("paridade: Ao Vivo tem o placar calculado da transmissão (soma 1 ponto por partida)", livePar.world?.score?.Gukesh + livePar.world?.score?.Sindarov === livePar.world?.gamesPlayed && Array.isArray(livePar.world?.results) && livePar.world.results.length === livePar.world.gamesPlayed, `placar=${livePar.world?.score?.Gukesh}x${livePar.world?.score?.Sindarov} partidas=${livePar.world?.gamesPlayed}`);
  check("paridade: Ao Vivo tem só resultados válidos (1-0, 0-1 ou empate)", livePar.world.results.every((r) => ["1-0", "0-1", "1/2-1/2"].includes(r)), `resultados=${livePar.world?.results?.join(",")}`);
  check("paridade: Ao Vivo indica a próxima partida (ou o fim do match)", typeof livePar.world?.nextGame === "string" && /Partida \d+|Match encerrado|Desempate/.test(livePar.world.nextGame || ""), `proxima=${livePar.world?.nextGame}`);
  check("paridade: Ao Vivo tem os links da transmissão do Lichess e da FIDE", (livePar.world?.broadcastUrl || "").includes("lichess.org/broadcast") && (livePar.world?.fideUrl || "").includes("fide.com"));
  check("paridade: Ao Vivo lista outros torneios ao vivo (sem o Mundial)", Array.isArray(livePar.otherTournaments) && livePar.otherTournaments.length >= 1 && !livePar.otherTournaments.some((t) => (t.name || "").includes("World Chess Championship")) && livePar.otherTournaments.every((t) => t.name && t.url), `outros=${livePar.otherTournaments?.length}`);
  // O topo ao vivo do Lichess muda todos os dias (o London Chess Classic
  // saiu do ar em 2026-12-08); o teste aceita qualquer torneio conhecido
  // da lista dos últimos conhecidos, para não depender de um só evento.
  const conhecidos = ["London Chess Classic", "Campeonato Argentino", "Kazakhstan Chess Cup", "Campionato Italiano", "European Rapid"];
  check("paridade: outros torneios ao vivo incluem torneios conhecidos da transmissão", livePar.otherTournaments.some((t) => conhecidos.some((n) => (t.name || "").includes(n))));
  // Mapeamento da API de broadcasts (função pura, com dados falsos).
  clearOtherLiveCacheForTest();
  const fakeTop = await getOtherLiveTournaments(async () => ({ active: [{ tour: { slug: "fide-world-chess-championship-2026", name: "FIDE World Chess Championship 2026", url: "https://lichess.org/broadcast/x" }, round: { name: "Game 11" } }, { tour: { slug: "torneio-teste", name: "Torneio Teste", info: { location: "Lisboa" }, url: "https://lichess.org/broadcast/teste" }, round: { name: "Round 1" } }] }));
  check("paridade: getOtherLiveTournaments tira o Mundial e mapeia nome/rodada/local/URL", fakeTop.length === 1 && fakeTop[0].name === "Torneio Teste" && fakeTop[0].round === "Round 1" && fakeTop[0].location === "Lisboa");
  clearOtherLiveCacheForTest();
  const fallbackTop = await getOtherLiveTournaments(async () => { throw new Error("sem rede"); });
  check("paridade: sem rede, os outros torneios voltam à lista dos últimos conhecidos", fallbackTop.some((t) => (t.name || "").includes("London Chess Classic")));
  check("paridade: a página tem o cartão de outros torneios ao vivo", home.includes("Outros torneios ao vivo") && home.includes("Transmissão no Lichess") && home.includes("Site oficial da FIDE"));
  check("paridade: a página mostra a partida ao vivo e o aviso de placar desatualizado", home.includes("Ao vivo agora") && home.includes("pode estar desatualizado"));
  // Mundial automático: placar calculado da transmissão, com dados falsos.
  // 3 partidas terminadas (empate, Gukesh vence de brancas, Gukesh vence
  // de pretas) e a 4ª por jogar a 2026-12-10, 11h (Brasília), Sindarov
  // de brancas — placar Gukesh 2,5 x 0,5 Sindarov.
  check("ao vivo automático: worldScoreFromResults soma vitória e empate pelo lado certo", JSON.stringify(worldScoreFromResults([{ white: "Gukesh", black: "Sindarov", result: "1-0" }, { white: "Sindarov", black: "Gukesh", result: "0-1" }, { white: "Gukesh", black: "Sindarov", result: "1/2-1/2" }, { white: "Gukesh", black: "Sindarov", result: "*" }])) === JSON.stringify({ Gukesh: 2.5, Sindarov: 0.5 }));
  check("ao vivo automático: worldNextGameText formata data e hora de Brasília", worldNextGameText(13, Date.UTC(2026, 11, 10, 14, 0, 0), "Sindarov") === "Partida 13 — 2026-12-10, 11h (Brasília), Sindarov de brancas");
  const fakeWorldRounds = [
    { id: "r1", name: "Game 1", slug: "game-1", finished: true, startsAt: Date.UTC(2026, 10, 24, 14, 0, 0) },
    { id: "r2", name: "Game 2", slug: "game-2", finished: true, startsAt: Date.UTC(2026, 10, 25, 14, 0, 0) },
    { id: "r3", name: "Game 3", slug: "game-3", finished: true, startsAt: Date.UTC(2026, 10, 26, 14, 0, 0) },
    { id: "r4", name: "Game 4", slug: "game-4", finished: false, startsAt: Date.UTC(2026, 11, 10, 14, 0, 0) },
  ];
  const fakeWorldRoundJson = (name, status, fen = "") => ({ games: [{ name, status, fen, players: [] }] });
  const fakeWorldFetcher = (roundById) => async (url) => {
    if (url === "https://lichess.org/api/broadcast/qfkdt8mn") return { rounds: fakeWorldRounds };
    const m = url.match(/\/api\/broadcast\/-\/-\/(\w+)$/);
    if (m && roundById[m[1]]) return roundById[m[1]];
    throw new Error("url inesperada: " + url);
  };
  const fakeRoundsA = {
    r1: fakeWorldRoundJson("Sindarov, Javokhir - Gukesh D", "½-½"),
    r2: fakeWorldRoundJson("Gukesh D - Sindarov, Javokhir", "1-0"),
    r3: fakeWorldRoundJson("Sindarov, Javokhir - Gukesh D", "0-1"),
    r4: fakeWorldRoundJson("Sindarov, Javokhir - Gukesh D", "*"),
  };
  clearWorldCacheForTest();
  const worldA = await getWorldChampionship(fakeWorldFetcher(fakeRoundsA), Date.UTC(2026, 11, 9, 14, 0, 0));
  check("ao vivo automático: placar calculado dos resultados da transmissão (2,5 x 0,5, 3 partidas)", worldA.score.Gukesh === 2.5 && worldA.score.Sindarov === 0.5 && worldA.gamesPlayed === 3 && JSON.stringify(worldA.results) === JSON.stringify(["1/2-1/2", "1-0", "0-1"]) && worldA.stale === false, `placar=${worldA.score.Gukesh}x${worldA.score.Sindarov} resultados=${worldA.results?.join(",")}`);
  check("ao vivo automático: próxima partida vem da transmissão (data, hora e brancas)", worldA.nextGame === "Partida 4 — 2026-12-10, 11h (Brasília), Sindarov de brancas" && worldA.liveGame === null, `proxima=${worldA.nextGame}`);
  // A mesma transmissão, mas com a 4ª partida já começada: aparece ao
  // vivo, sem somar no placar, e não há próxima (só havia 4 rodadas).
  const fakeRoundsB = { ...fakeRoundsA, r4: fakeWorldRoundJson("Sindarov, Javokhir - Gukesh D", "*", "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2") };
  clearWorldCacheForTest();
  const worldB = await getWorldChampionship(fakeWorldFetcher(fakeRoundsB), Date.UTC(2026, 11, 10, 15, 0, 0));
  check("ao vivo automático: partida em andamento aparece como ao vivo (brancas e número)", worldB.liveGame?.n === 4 && worldB.liveGame?.white === "Sindarov" && worldB.liveGame?.black === "Gukesh" && worldB.gamesPlayed === 3 && worldB.score.Gukesh === 2.5, `aoVivo=${JSON.stringify(worldB.liveGame)}`);
  check("ao vivo automático: com a última partida ao vivo, não há próxima partida", worldB.nextGame === "Match encerrado", `proxima=${worldB.nextGame}`);
  // Sem rede, o placar guardado da versão entra com aviso de desatualizado.
  clearWorldCacheForTest();
  const worldC = await getWorldChampionship(async () => { throw new Error("sem rede"); }, Date.UTC(2026, 11, 9, 14, 0, 0));
  check("ao vivo automático: sem rede, usa o último placar conhecido com aviso", worldC.stale === true && worldC.score.Gukesh === 5 && worldC.score.Sindarov === 7 && worldC.gamesPlayed === 12 && worldC.results.length === 12, `placar=${worldC.score.Gukesh}x${worldC.score.Sindarov} stale=${worldC.stale}`);
  // Rodada marcada como terminada mas sem resultado: descarta a
  // atualização e volta ao último placar conhecido, com aviso.
  clearWorldCacheForTest();
  const worldD = await getWorldChampionship(fakeWorldFetcher({ ...fakeRoundsA, r3: fakeWorldRoundJson("Sindarov, Javokhir - Gukesh D", "*") }), Date.UTC(2026, 11, 9, 14, 0, 0));
  check("ao vivo automático: rodada terminada sem resultado não inventa placar", worldD.stale === true && worldD.score.Gukesh === 5 && worldD.score.Sindarov === 7, `placar=${worldD.score.Gukesh}x${worldD.score.Sindarov} stale=${worldD.stale}`);
  // Cache: a 2ª leitura não busca nada; depois de 5 min, busca só o
  // torneio e a rodada atual (os resultados guardados não voltam).
  clearWorldCacheForTest();
  let worldCalls = 0;
  const countingFetcher = async (url) => { worldCalls++; return fakeWorldFetcher(fakeRoundsA)(url); };
  const nowA = Date.UTC(2026, 11, 9, 14, 0, 0);
  await getWorldChampionship(countingFetcher, nowA);
  const callsFirst = worldCalls;
  await getWorldChampionship(countingFetcher, nowA);
  check("ao vivo automático: cache de 5 min não busca a transmissão de novo", worldCalls === callsFirst && callsFirst === 5, `buscas=${worldCalls}`);
  await getWorldChampionship(countingFetcher, nowA + WORLD_CACHE_MS + 1000);
  check("ao vivo automático: ao expirar o cache, só busca o torneio e a rodada atual", worldCalls === callsFirst + 2, `buscas=${worldCalls} (antes ${callsFirst})`);
  clearWorldCacheForTest();
  // Perfil: editar nome e país (conta logada), como na versão Muse.
  const profBefore = (await api("/api/me", { token: t1 })).profile;
  const profEdit = await post("/api/profile", { name: profBefore.name, country: "Portugal" }, t1);
  check("paridade: perfil logado edita o país", profEdit.profile?.country === "Portugal");
  const profDup = await post("/api/profile", { name: u2, country: "Portugal" }, t1).then(() => false).catch(() => true);
  check("paridade: perfil não aceita nome de outro jogador", profDup);
  const profShort = await post("/api/profile", { name: "X", country: "Portugal" }, t1).then(() => false).catch(() => true);
  check("paridade: perfil não aceita nome com 1 letra", profShort);
  await post("/api/profile", { name: profBefore.name, country: "Brasil" }, t1);
  check("paridade: a página tem o formulário de editar perfil", home.includes("Editar perfil") && home.includes("Guardar perfil"));

  // Jogar sem cadastro (visitante): contra o computador sem conta nem
  // login, identificado só pelo guestId do aparelho. Sem criar jogador,
  // sem Elo e sem ranking — e o jogo de um visitante não pode ser mexido
  // por outro guestId.
  const guestId = "g-visitante-" + tag;
  const playersBeforeGuest = (await api("/api/health")).players;
  const noAuthBot = await post("/api/bot/new", { level: 1, color: "w", timeControl: "none" }).then(() => false).catch(() => true);
  check("visitante: criar jogo contra o computador sem login e sem guestId é recusado", noAuthBot);
  const gBot = await post("/api/bot/new", { level: 4, color: "w", timeControl: "none", guestId });
  check("visitante: cria jogo contra o computador só com o guestId, sem login", gBot.botGame?.status === "active" && gBot.botGame.myColor === "w");
  const gLegal = await api(`/api/legal?botGameId=${gBot.botGame.id}&from=e2`);
  check("visitante: lances legais do peão e2 no jogo sem cadastro", gLegal.moves.includes("e3") && gLegal.moves.includes("e4"));
  const gMove = await post("/api/bot/move", { botGameId: gBot.botGame.id, from: "e2", to: "e4", guestId });
  check("visitante: joga e2-e4 e o computador responde, sem login", gMove.botGame.moves.length === 2 && gMove.botGame.moves[0] === "e4" && gMove.botGame.status === "active");
  const gGet = await api(`/api/bot/game?id=${gBot.botGame.id}&guestId=${guestId}`);
  check("visitante: vê o próprio jogo contra o computador com o guestId", gGet.botGame?.id === gBot.botGame.id);
  const gOther = await post("/api/bot/move", { botGameId: gBot.botGame.id, from: "d2", to: "d4", guestId: "g-outro-" + tag }).then(() => false).catch(() => true);
  check("visitante: outro guestId não pode jogar no jogo de um visitante", gOther);
  const gBlack = await post("/api/bot/new", { level: 1, color: "b", timeControl: "none", guestId });
  check("visitante de pretas: computador joga primeiro", gBlack.botGame.myColor === "b" && gBlack.botGame.moves.length === 1);
  const gResign = await post("/api/bot/resign", { botGameId: gBot.botGame.id, guestId });
  check("visitante: desistir encerra a partida contra o computador", gResign.botGame.status === "finished" && gResign.botGame.endReason === "resign");
  const playersAfterGuest = (await api("/api/health")).players;
  check("visitante: jogar sem cadastro não cria conta nem entra no ranking", playersAfterGuest === playersBeforeGuest, `jogadores antes=${playersBeforeGuest} depois=${playersAfterGuest}`);
  check("visitante: a tela de login tem o botão 'Jogar sem cadastro' e a tela de visitante tem o convite para criar conta", home.includes("Jogar sem cadastro") && home.includes("guestBtn") && home.includes("renderGuest") && home.includes("Criar conta grátis") && home.includes("xg-guest-mode"));

  // Análise de partida: mate do pastor jogado de verdade, via fila.
  const anQ1 = await post("/api/queue", { timeControl: "5+0" }, t1);
  const anQ2 = await post("/api/queue", { timeControl: "5+0" }, t2);
  const anGameId = anQ2.gameId;
  const anGame = (await api(`/api/game?id=${anGameId}`, { token: t1 })).game;
  const anW = anGame.white.id === r1.profile.id ? t1 : t2;
  const anB = anW === t1 ? t2 : t1;
  const anMoves = [["e2", "e4"], ["e7", "e5"], ["d1", "h5"], ["b8", "c6"], ["f1", "c4"], ["g8", "f6"], ["h5", "f7"]];
  for (let i = 0; i < anMoves.length; i++) await post("/api/move", { gameId: anGameId, from: anMoves[i][0], to: anMoves[i][1] }, i % 2 === 0 ? anW : anB);
  const anEnd = (await api(`/api/game?id=${anGameId}`, { token: t1 })).game;
  check("análise: mate do pastor termina a partida por xeque-mate", anEnd.status === "finished" && anEnd.result === "1-0");
  const an = await api(`/api/analysis?gameId=${anGameId}`);
  check("análise: 7 lances classificados, o último é o melhor lance e há um erro grave", an.moves.length === 7 && an.moves[6].classification === "best" && an.moves.some((m) => m.classification === "blunder"));
  check("análise: precisão das brancas maior que a das pretas", an.whiteAccuracy > an.blackAccuracy, `brancas=${an.whiteAccuracy}% pretas=${an.blackAccuracy}%`);
  check("análise: cada lance traz avaliação e FEN para rever a partida", an.moves.every((m) => typeof m.evalCp === "number" && typeof m.fen === "string" && m.fen.includes(" ")) && typeof an.initialEval === "number" && an.initialFen.includes(" "));
  const anBot = await post("/api/bot/new", { level: 1, color: "w", timeControl: "none" }, t1);
  await post("/api/bot/move", { botGameId: anBot.botGame.id, from: "e2", to: "e4" }, t1);
  const anBotA = await api(`/api/analysis?botGameId=${anBot.botGame.id}`);
  check("análise: jogo contra o computador também pode ser analisado", anBotA.kind === "bot" && anBotA.moves.length === 2 && anBotA.whiteAccuracy != null);
  const anMig = await api("/api/migrate/lichess?username=KaiqueMG");
  check("migração: partidas recentes vêm com lances e FENs para rever no tabuleiro (sem PGN bruto)", Array.isArray(anMig.games) && !anMig.games.some((g) => "pgn" in g) && anMig.games.every((g) => g.moves.length > 0 && g.fens.length === g.moves.length + 1), `partidas=${anMig.games.length}`);

  // Tabuleiro virado para quem joga de pretas (o treinador jogou de
  // pretas e via as peças brancas embaixo): renderGame vira o tabuleiro
  // quando myColor é 'b' — vale para partida online e contra o computador;
  // quem só assiste vê do lado das brancas. As coordenadas acompanham a
  // virada e o relógio do jogador fica embaixo.
  check("tabuleiro: jogador de pretas vê o tabuleiro virado (pretas embaixo, brancas em cima)", home.includes("const flipped = me === 'b'") && home.includes("'abcdefgh'[7 - c] + (r + 1)") && home.includes("sqAt(r,col)"));
  check("tabuleiro: coordenadas acompanham a virada (letras embaixo, números à esquerda)", home.includes("coord-f") && home.includes("coord-r") && home.includes("coordF") && home.includes("coordR"));
  check("tabuleiro: com a virada, o relógio do jogador fica embaixo (relógios trocam de lugar)", home.includes("clocksHtml") && home.includes("flipped ? clockWHtml + clockBHtml : clockBHtml + clockWHtml"));
  // Som nos lances (WebAudio, sem ficheiros externos) + botão liga/desliga.
  check("som: WebAudio sem ficheiros externos, com som de lance, captura e xeque", home.includes("AudioContext") && home.includes("playMoveSound") && home.includes("tone(440") && home.includes("tone(180") && home.includes("tone(520"));
  check("som: botão liga/desliga no jogo e escolha guardada no aparelho", home.includes("soundBtn") && home.includes("Som: ligado") && home.includes("Som: desligado") && home.includes("xg-sound"));
  check("som: toca quando chega um lance novo (do jogador, do oponente ou do computador)", home.includes("lastHeardMoves") && home.includes("playMoveSound(game.moves[game.moves.length-1])"));
  // O script inteiro da página tem de continuar com sintaxe válida depois
  // das mudanças (validação sem executar o código).

  // ===== LOTE A =====
  // Ratings por ritmo: categoria por ritmo, deltas por par, contas
  // existentes com 1200 em cada categoria.
  check("ritmo: categoria do ritmo (Bullet 1+0/2+1, Blitz 3+0/3+2/5+0/5+3, Rápidas 10+5/15+10, Clássico 30+20/60+30, sem relógio sem categoria)", categoryForTimeControl("1+0") === "bullet" && categoryForTimeControl("2+1") === "bullet" && categoryForTimeControl("3+0") === "blitz" && categoryForTimeControl("5+3") === "blitz" && categoryForTimeControl("10+5") === "rapidas" && categoryForTimeControl("15+10") === "rapidas" && categoryForTimeControl("30+20") === "classico" && categoryForTimeControl("60+30") === "classico" && categoryForTimeControl("none") === null);
  check("ritmo: ratingDeltas — vitória 1500x1500 dá +20/-20, empate entre iguais dá 0/0", ratingDeltas("1-0", 1500, 1500, 40, 40).white === 20 && ratingDeltas("1-0", 1500, 1500, 40, 40).black === -20 && ratingDeltas("1/2-1/2", 1500, 1500, 40, 40).white === 0 && ratingDeltas("0-1", 1500, 1500, 40, 40).white === -20);
  // 3-Check e Rei do Centro (funções puras, por cima do chess.js).
  check("variante: kingSquare acha o rei (e1 brancas, e8 pretas)", kingSquare(START_FEN, "w") === "e1" && kingSquare(START_FEN, "b") === "e8");
  const chkFen1 = "3Qk3/8/8/8/8/8/8/4K3 b - - 0 1"; // dama branca em d8 dá xeque no rei e8
  check("variante: 3-Check — o 3º xeque vence (1-0, three-check)", variantWin("3check", chkFen1, "w", { white: 2, black: 0 }).result === "1-0" && variantWin("3check", chkFen1, "w", { white: 2, black: 0 }).reason === "three-check");
  check("variante: 3-Check — o 2º xeque conta mas não vence (checks.white=2)", variantWin("3check", chkFen1, "w", { white: 1, black: 0 }).result === null && variantWin("3check", chkFen1, "w", { white: 1, black: 0 }).checks.white === 2);
  check("variante: 3-Check — lance sem xeque não conta nem vence", variantWin("3check", START_FEN, "w", { white: 2, black: 1 }).result === null && variantWin("3check", START_FEN, "w", { white: 2, black: 1 }).checks.white === 2);
  const kothFenWin = "8/8/8/8/4K3/8/8/4k3 b - - 0 1"; // rei branco em e4
  const kothFenNo = "8/8/8/8/8/4K3/8/4k3 b - - 0 1"; // rei branco em e3
  check("variante: Rei do Centro — rei branco em e4 vence (1-0, king-of-the-hill)", variantWin("koth", kothFenWin, "w", { white: 0, black: 0 }).result === "1-0" && variantWin("koth", kothFenWin, "w", { white: 0, black: 0 }).reason === "king-of-the-hill");
  check("variante: Rei do Centro — rei branco em e3 não vence", variantWin("koth", kothFenNo, "w", { white: 0, black: 0 }).result === null);
  check("variante: Rei do Centro — rei preto em d5 vence para as pretas (0-1)", variantWin("koth", "8/8/8/3k4/8/8/8/4K3 w - - 0 1", "b", { white: 0, black: 0 }).result === "0-1");
  // Emparelhamento da fila pelo rating da categoria (função pura).
  check("fila: emparelha com o rating da categoria mais próximo", pickQueueOpponent([{ playerId: 1, rating: 1500 }, { playerId: 2, rating: 1250 }, { playerId: 3, rating: 900 }], 1200).playerId === 2 && pickQueueOpponent([{ playerId: 1, rating: 1500 }, { playerId: 2, rating: 1250 }], 1400).playerId === 1 && pickQueueOpponent([], 1200) === null);
  // Análise Stockfish: probabilidade de vitória e classificação por pp.
  check("análise SF: probabilidade de vitória — 0 cp é 50%, +1000 cp quase 100%, -1000 cp quase 0%", Math.abs(winProbCp(0) - 50) < 0.01 && winProbCp(1000) > 97 && winProbCp(-1000) < 3);
  check("análise SF: classificação por perda de pp (melhor/bom <5/imprecisão ≥5/erro ≥10/erro grave ≥15)", classifyWpLoss(0, true).key === "best" && classifyWpLoss(3, false).key === "good" && classifyWpLoss(5, false).key === "inaccuracy" && classifyWpLoss(10, false).key === "mistake" && classifyWpLoss(15, false).key === "blunder" && classifyWpLoss(40, false).key === "blunder");
  check("análise SF: melhor lance leve — mate do pastor é Qxf7# e dama pendurada é Txd8+", lightBestMove(scholarFen)?.san === "Qxf7#" && lightBestMove(hangingFen)?.san === "Rxd8+");
  check("análise: chave de cache difere por motor e por profundidade", analysisCacheKey("online", 1, ["e4"], 12, "stockfish") !== analysisCacheKey("online", 1, ["e4"], 12, "light") && analysisCacheKey("online", 1, ["e4"], 12, "stockfish") !== analysisCacheKey("online", 1, ["e4"], 8, "stockfish"));
  const sfEv = await stockfishEval(START_FEN, { depth: 6 });
  check("Stockfish: avaliação da posição inicial ~0 com melhor lance legal", Math.abs(sfEv.cp) < 100 && !!sfEv.bestMoveUci && legalUci(START_FEN, sfEv.bestMove), `cp=${sfEv.cp} melhor=${sfEv.bestMoveUci}`);
  // Profundidade 10: a 6 a avaliação de Qh5 oscila entre corridas
  // (brancas 50–59%) e o limiar de 60% falha sem o jogo ter mudado.
  const sfScholar = await analyzeGameStockfish(START_FEN, ["e4", "e5", "Qh5", "Nc6", "Bc4", "Nf6", "Qxf7#"], { depth: 10 });
  check("análise SF: mate do pastor — 7 lances, Nf6 é erro grave (o melhor era g6 ou Qe7, a defender f7) e Qxf7# é o melhor lance", sfScholar.engine === "stockfish" && sfScholar.moves.length === 7 && sfScholar.moves[5].classification === "blunder" && ["g6", "Qe7"].includes(sfScholar.moves[5].bestMove) && sfScholar.moves[6].classification === "best", `Nf6=${sfScholar.moves[5].classification} melhor=${sfScholar.moves[5].bestMove}`);
  // Limite 55% (e não 60%): a precisão das brancas oscila 59–61%
  // entre rodadas — a tabela de transposição do Stockfish carrega
  // entre buscas — e a intenção é só "bem maior que as pretas" (13%).
  check("análise SF: mate do pastor — brancas com precisão claramente maior que as pretas", sfScholar.whiteAccuracy >= 55 && sfScholar.whiteAccuracy > sfScholar.blackAccuracy && sfScholar.blackAccuracy < 50, `brancas=${sfScholar.whiteAccuracy}% pretas=${sfScholar.blackAccuracy}%`);
  check("análise SF: cada lance traz avaliação, melhor lance (SAN e UCI) e perda em pp", sfScholar.moves.every((m) => typeof m.evalCp === "number" && typeof m.bestMove === "string" && typeof m.bestMoveUci === "string" && typeof m.wpLoss === "number"));

  // Ratings por ritmo ao vivo: Blitz 3+0 mexe no Blitz e no global,
  // não no Bullet; Bullet 1+0 mexe no Bullet, não no Blitz.
  const cU1 = "CatA" + tag, cU2 = "CatB" + tag;
  const cR1 = await post("/api/register", { username: cU1, password: "senha123" });
  const cT1 = cR1.token;
  const cR2 = await post("/api/register", { username: cU2, password: "senha123" });
  const cT2 = cR2.token;
  const cMe0 = (await api("/api/me", { token: cT1 })).profile;
  check("ritmo: conta nova começa com 1200 em cada categoria (Bullet/Blitz/Rápidas/Clássico)", cMe0.ratings?.bullet === 1200 && cMe0.ratings?.blitz === 1200 && cMe0.ratings?.rapidas === 1200 && cMe0.ratings?.classico === 1200, `ratings=${JSON.stringify(cMe0.ratings)}`);
  const cCh1 = await post("/api/challenge", { username: cU2, timeControl: "3+0", variant: "padrao" }, cT1);
  const cAcc1 = await post("/api/challenge/respond", { challengeId: cCh1.challenge.id, accept: true }, cT2);
  const cG1 = (await api(`/api/game?id=${cAcc1.gameId}`, { token: cT1 })).game;
  check("ritmo: partida Blitz 3+0 tem categoria blitz e não é casual", cG1.category === "blitz" && cG1.casual === false, `categoria=${cG1.category}`);
  const cRes1 = await post("/api/resign", { gameId: cAcc1.gameId }, cT1);
  check("ritmo: fim da partida guarda o delta da categoria (brancas -20, pretas +20 no Blitz)", cRes1.game.whiteCatDelta === -20 && cRes1.game.blackCatDelta === 20 && cRes1.game.whiteCatRatingBefore === 1200, `catDelta=${cRes1.game.whiteCatDelta}/${cRes1.game.blackCatDelta}`);
  const cMe1 = (await api("/api/me", { token: cT1 })).profile;
  const cMe2 = (await api("/api/me", { token: cT2 })).profile;
  check("ritmo: Blitz 3+0 — perdedor cai no Blitz (1180) e o Global mostra o mais forte (1180, Blitz), Bullet fica 1200", cMe1.ratings.blitz === 1180 && cMe1.rating === 1180 && cMe1.bestCategory === "blitz" && cMe1.ratings.bullet === 1200 && cMe2.ratings.blitz === 1220 && cMe2.rating === 1220 && cMe2.bestCategory === "blitz", `A blitz=${cMe1.ratings.blitz} bullet=${cMe1.ratings.bullet} · B blitz=${cMe2.ratings.blitz}`);
  const cLb = await api("/api/lobby", { token: cT1 });
  check("ritmo: ranking tem abas por ritmo (Global, Bullet, Blitz, Rápidas, Clássico)", !!cLb.leaderboards && !!cLb.leaderboards.global && !!cLb.leaderboards.bullet && !!cLb.leaderboards.blitz && !!cLb.leaderboards.rapidas && !!cLb.leaderboards.classico, `abas=${Object.keys(cLb.leaderboards || {}).join(",")}`);
  check("ritmo: aba Blitz mostra o rating Blitz (1220) e a aba Global mostra o maior Elo (1220) com o ritmo certo (Blitz); o Bullet fica 1200", cLb.leaderboards.blitz.find((p) => p.name === cU2)?.rating === 1220 && cLb.leaderboards.blitz.find((p) => p.name === cU2)?.ratingCategory === "blitz" && cLb.leaderboards.global.find((p) => p.name === cU2)?.rating === 1220 && cLb.leaderboards.global.find((p) => p.name === cU2)?.ratingCategory === "blitz" && cMe2.ratings.bullet === 1200, `blitz=${cLb.leaderboards.blitz.find((p) => p.name === cU2)?.rating} bullet=${cMe2.ratings.bullet}`);
  const blitzSorted = cLb.leaderboards.blitz.every((p, i, arr) => i === 0 || arr[i - 1].rating >= p.rating);
  const globalSorted = cLb.leaderboards.global.every((p, i, arr) => i === 0 || arr[i - 1].rating >= p.rating);
  check("ritmo: Ranking de Blitz ordena pelo Elo Blitz (maior primeiro) e o Global pelo maior Elo", blitzSorted && globalSorted && cLb.leaderboards.blitz.find((p) => p.name === cU2)?.rating === 1220, `blitz ordenado=${blitzSorted} global ordenado=${globalSorted}`);
  check("variantes: /api/lobby lista as 5 variantes (inclui 3-Check e Rei do Centro)", Array.isArray(cLb.variants) && cLb.variants.some((v) => v.key === "3check") && cLb.variants.some((v) => v.key === "koth") && cLb.variants.length === 5, `variantes=${(cLb.variants || []).map((v) => v.key).join(",")}`);
  const cCh2 = await post("/api/challenge", { username: cU1, timeControl: "1+0", variant: "padrao" }, cT2);
  const cAcc2 = await post("/api/challenge/respond", { challengeId: cCh2.challenge.id, accept: true }, cT1);
  await post("/api/resign", { gameId: cAcc2.gameId }, cT2);
  const cMe1b = (await api("/api/me", { token: cT1 })).profile;
  const cMe2b = (await api("/api/me", { token: cT2 })).profile;
  check("ritmo: Bullet 1+0 — vencedor sobe no Bullet (1220) e o Blitz não muda (1180/1220)", cMe1b.ratings.bullet === 1220 && cMe1b.ratings.blitz === 1180 && cMe2b.ratings.bullet === 1180 && cMe2b.ratings.blitz === 1220, `A bullet=${cMe1b.ratings.bullet} blitz=${cMe1b.ratings.blitz} · B bullet=${cMe2b.ratings.bullet}`);

  // Migração do Elo por ritmo a partir do histórico: os Elos por ritmo
  // não foram preenchidos com o histórico — todo mundo ficou no 1200
  // inicial, mesmo com partidas jogadas (ex.: GM_Kaique 5V 0E 0D com
  // 1200 em Blitz, quando o Blitz dele é 1281; dropsaut67 5D com 1200,
  // quando o Blitz dele é 1119). A migração soma os deltas já gravados
  // em cada partida (whiteDelta/blackDelta) por jogador e por ritmo, a
  // partir de 1200.
  const migState = {
    players: [
      { id: 1, name: "KaiqueMig", ratings: { bullet: 1200, blitz: 1200, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 0, rapidas: 0, classico: 0 }, rating: 1200, wins: 5, draws: 0, losses: 0 },
      { id: 2, name: "DropsMig", ratings: { bullet: 1200, blitz: 1200, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 0, rapidas: 0, classico: 0 }, rating: 1200, wins: 0, draws: 0, losses: 5 },
      { id: 3, name: "SemJogosMig", ratings: { bullet: 1200, blitz: 1200, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 0, rapidas: 0, classico: 0 }, rating: 1800, wins: 0, draws: 0, losses: 0 },
    ],
    games: [20, 18, 16, 14, 13].map((d, i) => ({ id: i + 1, whiteId: 1, blackId: 2, status: "finished", result: "1-0", timeControl: "3+0", whiteDelta: d, blackDelta: -d, whiteCatDelta: null, blackCatDelta: null })),
  };
  migrateLegacyRatings(migState);
  check("migração: histórico de blitz soma os deltas — Kaique 1200+81=1281 Blitz, Drops 1119, Bullet fica 1200", migState.players[0].ratings.blitz === 1281 && migState.players[1].ratings.blitz === 1119 && migState.players[0].ratings.bullet === 1200 && migState.players[1].ratings.bullet === 1200, `Kaique blitz=${migState.players[0].ratings.blitz} · Drops blitz=${migState.players[1].ratings.blitz}`);
  check("migração: Elo global antigo é apagado e V/E/D não mudam", !("rating" in migState.players[0]) && !("rating" in migState.players[1]) && migState.players[0].wins === 5 && migState.players[1].losses === 5, `V=${migState.players[0].wins} D=${migState.players[1].losses}`);
  check("migração: sem partidas, o global antigo (1800) vira o ritmo mais jogado (Blitz)", migState.players[2].ratings.blitz === 1800 && migState.players[2].ratings.bullet === 1200, `blitz=${migState.players[2].ratings.blitz}`);
  check("migração: o maior Elo com o ritmo certo — Kaique é 1281 Blitz, Drops é 1119 Blitz", bestRating(migState.players[0]).rating === 1281 && bestRating(migState.players[0]).category === "blitz" && bestRating(migState.players[1]).rating === 1119 && bestRating(migState.players[1]).category === "blitz", `Kaique=${bestRating(migState.players[0]).rating} ${bestRating(migState.players[0]).category} · Drops=${bestRating(migState.players[1]).rating} ${bestRating(migState.players[1]).category}`);
  check("migração: o nº de partidas do ritmo também é reconstruído (5 jogos de blitz cada)", migState.players[0].ratingGames.blitz === 5 && migState.players[1].ratingGames.blitz === 5 && migState.players[0].ratingGames.bullet === 0, `jogos blitz=${migState.players[0].ratingGames.blitz}/${migState.players[1].ratingGames.blitz}`);
  check("migração: correr duas vezes não soma os deltas duas vezes", (() => { migrateLegacyRatings(migState); return migState.players[0].ratings.blitz === 1281 && migState.players[1].ratings.blitz === 1119; })(), `blitz=${migState.players[0].ratings.blitz}/${migState.players[1].ratings.blitz}`);
  const migLive = {
    players: [{ id: 1, name: "VivoMig", ratings: { bullet: 1200, blitz: 1220, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 1, rapidas: 0, classico: 0 }, rating: 1220, wins: 1, draws: 0, losses: 0 }],
    games: [{ id: 1, whiteId: 1, blackId: 2, status: "finished", result: "1-0", timeControl: "3+0", whiteDelta: 20, blackDelta: -20, whiteCatDelta: 20, blackCatDelta: -20 }],
  };
  migrateLegacyRatings(migLive);
  check("migração: partida que já atualizou o ritmo ao vivo não soma duas vezes", migLive.players[0].ratings.blitz === 1220, `blitz=${migLive.players[0].ratings.blitz}`);
  check("título: XGM é pelo Elo mais forte (Blitz 2500), mesmo com o resto a 1200 — e 2099 dá XMA, 1999 não dá título", titleFor(bestRating({ ratings: { bullet: 1200, blitz: 2500, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 40, rapidas: 0, classico: 0 } }).rating, "Qualquer")?.abbr === "XGM" && titleFor(bestRating({ ratings: { bullet: 1200, blitz: 2099, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 40, rapidas: 0, classico: 0 } }).rating, "Qualquer")?.abbr === "XMA" && titleFor(bestRating({ ratings: { bullet: 1200, blitz: 1999, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 40, rapidas: 0, classico: 0 } }).rating, "Qualquer") === null, `XGM com blitz 2500`);
  check("título: XMA a partir de 2000 de Elo mais forte (2000 dá XMA, 2100 dá XMN)", titleFor(bestRating({ ratings: { bullet: 1200, blitz: 2000, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 40, rapidas: 0, classico: 0 } }).rating, "Qualquer")?.abbr === "XMA" && titleFor(bestRating({ ratings: { bullet: 1200, blitz: 2100, rapidas: 1200, classico: 1200 }, ratingGames: { bullet: 0, blitz: 40, rapidas: 0, classico: 0 } }).rating, "Qualquer")?.abbr === "XMN", `XMA 2000 / XMN 2100`);
  check("paridade: ranking lista o título XMA 2000 nas Titulações", home.includes("['XMA','Xeque Mestre Amador',2000]"), `XMA na página`);

  // Partida casual na fila: não mexe em Elo nenhum nem em V/D, e fica
  // marcada como casual no histórico.
  const cEloA = (await api("/api/me", { token: cT1 })).profile, cEloB = (await api("/api/me", { token: cT2 })).profile;
  const cQ1 = await post("/api/queue", { timeControl: "5+0", casual: true }, cT1);
  check("casual: jogador 1 entra na fila casual", cQ1.status === "queued");
  const cQ2 = await post("/api/queue", { timeControl: "5+0", casual: true }, cT2);
  check("casual: fila casual casa a partida", cQ2.status === "matched" && cQ2.gameId, `jogo=${cQ2.gameId}`);
  const cG2 = (await api(`/api/game?id=${cQ2.gameId}`, { token: cT1 })).game;
  check("casual: partida da fila casual é marcada casual e mostra a regra (sem Elo)", cG2.casual === true && cG2.category === "blitz", `casual=${cG2.casual}`);
  const cRes2 = await post("/api/resign", { gameId: cQ2.gameId }, cT2);
  check("casual: desistência na partida casual não muda o Elo (delta 0)", cRes2.game.whiteDelta === 0 && cRes2.game.blackDelta === 0 && cRes2.game.whiteCatDelta === 0, `delta=${cRes2.game.whiteDelta}/${cRes2.game.blackDelta}`);
  const cEloA2 = (await api("/api/me", { token: cT1 })).profile, cEloB2 = (await api("/api/me", { token: cT2 })).profile;
  check("casual: após a partida casual, Elo mais forte e por ritmo não mudam para ninguém", cEloA2.rating === cEloA.rating && cEloA2.ratings.blitz === cEloA.ratings.blitz && cEloB2.rating === cEloB.rating && cEloB2.ratings.blitz === cEloB.ratings.blitz, `A ${cEloA.rating}→${cEloA2.rating} · B ${cEloB.rating}→${cEloB2.rating}`);
  check("casual: após a partida casual, vitórias/derrotas não mudam", cEloA2.wins === cEloA.wins && cEloA2.losses === cEloA.losses && cEloB2.wins === cEloB.wins && cEloB2.losses === cEloB.losses, `A ${cEloA.wins}V/${cEloA.losses}D → ${cEloA2.wins}V/${cEloA2.losses}D`);
  const cLb2 = await api("/api/lobby", { token: cT1 });
  check("casual: partidas recentes marcam a partida como casual", cLb2.myRecent.find((x) => x.id === cQ2.gameId)?.casual === true, `casual=${cLb2.myRecent.find((x) => x.id === cQ2.gameId)?.casual}`);
  // Fila casual não casa com fila valendo Elo (nem o contrário).
  const cQ3 = await post("/api/queue", { timeControl: "5+0" }, cT1);
  const cQ4 = await post("/api/queue", { timeControl: "5+0", casual: true }, cT2);
  check("casual: fila valendo Elo não casa com fila casual (os dois ficam à espera)", cQ3.status === "queued" && cQ4.status === "queued");
  await post("/api/leave-queue", {}, cT1);
  await post("/api/leave-queue", {}, cT2);
  // Desafio direto casual.
  const cChC = await post("/api/challenge", { username: cU2, timeControl: "3+2", variant: "padrao", casual: true }, cT1);
  check("casual: desafio direto casual é criado como casual", cChC.challenge?.casual === true);
  const cAccC = await post("/api/challenge/respond", { challengeId: cChC.challenge.id, accept: true }, cT2);
  const cGC = (await api(`/api/game?id=${cAccC.gameId}`, { token: cT1 })).game;
  check("casual: partida do desafio casual nasce casual", cGC.casual === true);
  await post("/api/resign", { gameId: cAccC.gameId }, cT1);
  const cEloA3 = (await api("/api/me", { token: cT1 })).profile;
  check("casual: desafio casual terminado não muda o Elo", cEloA3.rating === cEloA2.rating && cEloA3.ratings.blitz === cEloA2.ratings.blitz, `Elo=${cEloA3.rating}`);

  // 3-Check ao vivo: as pretas dão 3 xeques (Qh4+, Qe4+, Qxe2+) e vencem.
  const kU1 = "ChkA" + tag, kU2 = "ChkB" + tag;
  const kR1 = await post("/api/register", { username: kU1, password: "senha123" });
  const kT1 = kR1.token;
  const kR2 = await post("/api/register", { username: kU2, password: "senha123" });
  const kT2 = kR2.token;
  const kCh = await post("/api/challenge", { username: kU2, timeControl: "3+2", variant: "3check" }, kT1);
  const kAcc = await post("/api/challenge/respond", { challengeId: kCh.challenge.id, accept: true }, kT2);
  const kG0 = (await api(`/api/game?id=${kAcc.gameId}`, { token: kT1 })).game;
  check("3-Check: partida criada com a variante e a regra na tela", kG0.variant === "3check" && (kG0.variantRule || "").includes("3 vezes"), `regra=${kG0.variantRule}`);
  await post("/api/move", { gameId: kAcc.gameId, from: "f2", to: "f3" }, kT1);
  await post("/api/move", { gameId: kAcc.gameId, from: "e7", to: "e5" }, kT2);
  await post("/api/move", { gameId: kAcc.gameId, from: "e1", to: "f2" }, kT1);
  const kChk1 = await post("/api/move", { gameId: kAcc.gameId, from: "d8", to: "h4" }, kT2);
  check("3-Check: 1º xeque (Qh4+) conta 1 xeque para as pretas e a partida continua", kChk1.game.status === "active" && kChk1.game.inCheck === true && kChk1.game.checks?.black === 1 && kChk1.game.checks?.white === 0, `xeques=${JSON.stringify(kChk1.game.checks)}`);
  await post("/api/move", { gameId: kAcc.gameId, from: "f2", to: "e3" }, kT1);
  const kChk2 = await post("/api/move", { gameId: kAcc.gameId, from: "h4", to: "e4" }, kT2);
  check("3-Check: 2º xeque (Qe4+) conta 2 xeques para as pretas", kChk2.game.status === "active" && kChk2.game.checks?.black === 2, `xeques=${JSON.stringify(kChk2.game.checks)}`);
  await post("/api/move", { gameId: kAcc.gameId, from: "e3", to: "f2" }, kT1);
  const kChk3 = await post("/api/move", { gameId: kAcc.gameId, from: "e4", to: "e2" }, kT2);
  check("3-Check: 3º xeque (Qxe2+) vence a partida para as pretas (0-1, three-check)", kChk3.game.status === "finished" && kChk3.game.result === "0-1" && kChk3.game.endReason === "three-check" && kChk3.game.checks?.black === 3, `resultado=${kChk3.game.result} motivo=${kChk3.game.endReason}`);
  // Rei do Centro ao vivo: as brancas levam o rei a e4 e vencem.
  const oU1 = "KotA" + tag, oU2 = "KotB" + tag;
  const oR1 = await post("/api/register", { username: oU1, password: "senha123" });
  const oT1 = oR1.token;
  const oR2 = await post("/api/register", { username: oU2, password: "senha123" });
  const oT2 = oR2.token;
  const oCh = await post("/api/challenge", { username: oU2, timeControl: "3+2", variant: "koth" }, oT1);
  const oAcc = await post("/api/challenge/respond", { challengeId: oCh.challenge.id, accept: true }, oT2);
  const oG0 = (await api(`/api/game?id=${oAcc.gameId}`, { token: oT1 })).game;
  check("Rei do Centro: partida criada com a variante e a regra na tela", oG0.variant === "koth" && (oG0.variantRule || "").includes("d4, d5, e4 ou e5"), `regra=${oG0.variantRule}`);
  await post("/api/move", { gameId: oAcc.gameId, from: "d2", to: "d4" }, oT1);
  await post("/api/move", { gameId: oAcc.gameId, from: "d7", to: "d6" }, oT2);
  await post("/api/move", { gameId: oAcc.gameId, from: "e1", to: "d2" }, oT1);
  await post("/api/move", { gameId: oAcc.gameId, from: "e7", to: "e6" }, oT2);
  await post("/api/move", { gameId: oAcc.gameId, from: "d2", to: "d3" }, oT1);
  await post("/api/move", { gameId: oAcc.gameId, from: "f8", to: "e7" }, oT2);
  const oWin = await post("/api/move", { gameId: oAcc.gameId, from: "d3", to: "e4" }, oT1);
  check("Rei do Centro: rei branco em e4 vence a partida (1-0, king-of-the-hill)", oWin.game.status === "finished" && oWin.game.result === "1-0" && oWin.game.endReason === "king-of-the-hill", `resultado=${oWin.game.result} motivo=${oWin.game.endReason}`);
  // Variantes nos torneios e no jogo contra o computador.
  const vTour = await post("/api/tournaments", { name: "Teste 3-Check", format: "suico", variant: "3check", timeControl: "3+2", spots: 4 }, kT1);
  check("variantes: torneio 3-Check é criado", !!vTour.tournament?.id && vTour.tournament.variant === "3check");
  const vTourBad = await post("/api/tournaments", { name: "Teste Inválido", format: "suico", variant: "antichess", timeControl: "3+2", spots: 4 }, kT1).then(() => false).catch(() => true);
  check("variantes: torneio com variante inválida é recusado", vTourBad);
  const vBot = await post("/api/bot/new", { level: 1, color: "w", variant: "3check", timeControl: "none" }, kT1);
  check("variantes: jogo contra o computador 3-Check nasce com a variante e a regra", vBot.botGame?.variant === "3check" && (vBot.botGame?.variantRule || "").includes("3 vezes"), `regra=${vBot.botGame?.variantRule}`);
  const vBot2 = await post("/api/bot/move", { botGameId: vBot.botGame.id, from: "e2", to: "e4" }, kT1);
  check("variantes: jogo contra o computador 3-Check continua após e2-e4 (computador responde)", vBot2.botGame.moves.length === 2 && vBot2.botGame.status === "active");
  const vBotK = await post("/api/bot/new", { level: 1, color: "w", variant: "koth", timeControl: "none" }, kT1);
  check("variantes: jogo contra o computador Rei do Centro nasce com a variante", vBotK.botGame?.variant === "koth" && (vBotK.botGame?.variantRule || "").includes("d4, d5, e4 ou e5"));

  // POST /api/analyze (Stockfish real) na partida do mate do pastor.
  const anSF = await post("/api/analyze", { gameId: anGameId, depth: 6 });
  check("análise SF: POST /api/analyze devolve Stockfish com 7 lances e melhor lance por posição", anSF.engine === "stockfish" && anSF.moves.length === 7 && anSF.moves.every((m) => typeof m.bestMove === "string" && typeof m.bestMoveUci === "string"), `motor=${anSF.engine} lances=${anSF.moves.length}`);
  check("análise SF: Nf6 é erro grave (o melhor era g6 ou Qe7) e Qxf7# é o melhor lance", anSF.moves[5].classification === "blunder" && ["g6", "Qe7"].includes(anSF.moves[5].bestMove) && anSF.moves[6].classification === "best", `Nf6=${anSF.moves[5].classification} melhor=${anSF.moves[5].bestMove}`);
  check("análise SF: precisão das brancas maior que a das pretas (Stockfish)", anSF.whiteAccuracy > anSF.blackAccuracy, `brancas=${anSF.whiteAccuracy}% pretas=${anSF.blackAccuracy}%`);
  const anSF2 = await post("/api/analyze", { gameId: anGameId, depth: 6 });
  check("análise SF: segunda análise da mesma partida usa o cache (mesmo resultado, sem reanalisar)", anSF2.engine === "stockfish" && anSF2.moves.length === 7 && anSF2.moves[5].bestMove === anSF.moves[5].bestMove && anSF2.moves[5].classification === anSF.moves[5].classification);
  const anBotSF = await post("/api/analyze", { botGameId: anBot.botGame.id, depth: 6 });
  check("análise SF: jogo contra o computador também é analisado com Stockfish", anBotSF.kind === "bot" && anBotSF.engine === "stockfish" && anBotSF.moves.length === 2);
  // Fallback leve quando o Stockfish falha: continua com melhor lance.
  // O teste pede engine=light por HTTP — o disableStockfishForTest só
  // vale no processo local do teste, e o servidor é outro processo.
  const anLight = await post("/api/analyze", { gameId: anGameId, depth: 6, engine: "light" });
  check("análise: sem Stockfish, POST /api/analyze volta a análise leve com melhor lance", anLight.engine === "light" && anLight.moves.length === 7 && anLight.moves[6].bestMove === "Qxf7#", `motor=${anLight.engine} melhor=${anLight.moves[6].bestMove}`);
  const anLight2 = await post("/api/analyze", { gameId: anGameId, depth: 6, engine: "light" });
  check("análise: a análise leve também fica em cache por partida", anLight2.engine === "light" && anLight2.moves.length === 7 && anLight2.moves[6].bestMove === "Qxf7#");
  const homeA = await fetch(BASE + "/").then((r) => r.text());
  check("lote A: página tem opção casual na fila e no desafio, variantes 3-Check/Rei do Centro e abas de ranking por ritmo", homeA.includes('id="casualChk"') && homeA.includes('id="chCasual"') && homeA.includes("Partida casual (sem Elo)") && homeA.includes("3-Check") && homeA.includes("Rei do Centro") && homeA.includes("data-rank-cat=") && homeA.includes("'bullet','Bullet'") && homeA.includes("'blitz','Blitz'") && homeA.includes("'rapidas','Rápidas'") && homeA.includes("'classico','Clássico'"));
  check("lote A: página mostra a regra da variante e os xeques na partida, e o seletor de variante no computador", homeA.includes("variantRule") && homeA.includes("Xeques — Brancas") && homeA.includes('id="botVar"'));
  check("lote A: painel de análise tem melhor lance, gráfico de avaliação e Aprender com os erros", homeA.includes("melhor lance:") && homeA.includes("eval-chart") && homeA.includes("Gráfico de avaliação") && homeA.includes("Aprender com os erros") && homeA.includes("learnBtn") && homeA.includes("Tente de novo"));

  // ---- Lote B: 20 problemas novos, Puzzle Rush, Streak, Coordenadas, Finais ----
  // Acervo: 12 antigos + 20 novos, todos verificados com chess.js.
  check("lote B: acervo tem 32 problemas (12 antigos + 20 novos) com ids únicos", PUZZLES.length === 32 && new Set(PUZZLES.map((p) => p.id)).size === 32, `total=${PUZZLES.length}`);
  const badPuzzles = PUZZLES.map((p) => ({ id: p.id, ...validatePuzzleSolution(p) })).filter((r) => !r.ok);
  check("lote B: todos os 32 problemas passam na verificação chess.js (lance legal, mate quando é mate, captura quando é tática)", badPuzzles.length === 0, badPuzzles.length ? badPuzzles.map((b) => `${b.id}: ${b.errors.join("; ")}`).join(" | ") : "32/32 ok");
  check("lote B: os 20 novos cobrem mate em 1/2, garfos, espetos, cravadas e sacrifícios", ["mate-dama-d8", "mate-torre-a8", "mate-dama-e8", "mate-cavalo-f6", "mate-bispo-f7", "mate-dama-b6", "mate-dama-h6", "mate-torre-a8-2", "mate-dama-a6", "mate-promocao-b8", "garfo-cavalo-d6", "garfo-peao-e5", "garfo-cavalo-dama", "espeto-torre-a6", "espeto-bispo-b3", "cravada-cavalo-c6", "cravada-bispo-a6", "sac-bisbo-f7", "sac-torre-e8", "sac-torre-a8"].every((id) => PUZZLES.some((p) => p.id === id)));
  // Bug 2026-12-07 (Kaique: "os problemas novos não deixam mexer as
  // peças"): um problema NOVO resolve pelo mesmo endpoint que o tabuleiro
  // usa — prova que o servidor aceita o lance do problema novo.
  const newCat = PUZZLES.find((p) => p.id === "mate-dama-d8");
  const newCatChess = new Chess(newCat.fen);
  const newCatMv = newCatChess.move(newCat.solution[0]);
  const newCatSolve = await post("/api/puzzle-move", { puzzleId: newCat.id, moveIndex: 0, from: newCatMv.from, to: newCatMv.to }, t1);
  check("bug rush: problema NOVO do catálogo resolve pelo endpoint do tabuleiro (/api/puzzle-move, Qd8#)", newCatSolve.correct === true && newCatSolve.solved === true, `lance=${newCatMv.from}->${newCatMv.to}`);
  // Promoção visual (Kaique: "em vez de digitar a letra, mostra as imagens
  // das peças"): o prompt de letra sumiu; há um seletor com as 4 peças e
  // cancelamento, usado pelo jogo, pelo pré-lance e pelo treino/Rush.
  check("promoção visual: sem prompt de letra; seletor com as 4 peças (dama, torre, bispo, cavalo) e botão de cancelar", !homeA.includes("prompt('Promover") && homeA.includes("function askPromotion") && homeA.includes("data-promo=\"${p}\"") && homeA.includes("['q','r','b','n']") && homeA.includes("data-promo-cancel") && homeA.includes("Promover o peão para:"));
  check("promoção visual: doMove espera a escolha antes de enviar; pré-lance e treino/Rush enviam a promoção escolhida", homeA.includes("promotion=await askPromotion") && homeA.includes("doMove(pm.from,pm.to,pm.promotion)") && homeA.includes("post('/api/premove',{gameId,from,to,promotion})") && homeA.includes("post('/api/puzzle-move',{puzzleId:puzzle.id,moveIndex:puzzleMoveIndex,from,to,promotion})") && homeA.includes("post('/api/training/session/move',{sessionId:tSession.id,from,to,promotion})"));
  // Problema "Promoção e mate" (b8=Q+): a dama resolve; a torre não.
  const promoQ = await post("/api/puzzle-move", { puzzleId: "mate-promocao-b8", moveIndex: 0, from: "b7", to: "b8", promotion: "q" }, t1);
  check("promoção visual: problema de promoção resolve com dama (b8=Q+)", promoQ.correct === true && promoQ.playedSan === "b8=Q+", `san=${promoQ.playedSan}`);
  const promoR = await post("/api/puzzle-move", { puzzleId: "mate-promocao-b8", moveIndex: 0, from: "b7", to: "b8", promotion: "r" }, t1);
  check("promoção visual: problema de promoção não aceita torre (a solução é dama)", promoR.correct === false);
  const promoUnit = playPuzzleMove(PUZZLES.find((p) => p.id === "mate-promocao-b8"), 0, "b7", "b8", "q");
  check("promoção visual: playPuzzleMove com promoção 'q' é correto; sem promoção, o omisso é dama", promoUnit.correct === true && playPuzzleMove(PUZZLES.find((p) => p.id === "mate-promocao-b8"), 0, "b7", "b8").correct === true);
  // Pontuação do Rush (10 + 2 por acerto seguido), dificuldade do Streak
  // e pontos das Coordenadas (10 por acerto, -5 por erro, mínimo 0).
  check("lote B: Rush — 1º acerto vale 10, com 1 acerto seguido vale 12, com 4 vale 18", rushPointsForSolve(0) === 10 && rushPointsForSolve(1) === 12 && rushPointsForSolve(4) === 18);
  check("lote B: Streak — fácil com 0-2 acertos, médio com 3-5, difícil a partir de 6", streakDifficulty(0) === "facil" && streakDifficulty(2) === "facil" && streakDifficulty(3) === "medio" && streakDifficulty(5) === "medio" && streakDifficulty(6) === "dificil" && streakDifficulty(10) === "dificil");
  check("lote B: Coordenadas — 5 acertos e 1 erro valem 45; 0 acertos e 3 erros valem 0", coordinatesScore(5, 1) === 45 && coordinatesScore(0, 3) === 0 && coordinatesScore(1, 0) === 10 && COORDINATES_DURATIONS.join(",") === "30,60");
  check("lote B: fim de final — mate ganha, 50 lances empatam, 49 continuam", endgameStatusAfterMove({ isMate: true, playerMoves: 10 }) === "checkmate" && endgameStatusAfterMove({ isMate: false, playerMoves: 50 }) === "fifty" && endgameStatusAfterMove({ isMate: false, playerMoves: 49 }) === null && ENDGAME_MAX_MOVES === 50);
  const rushUnit = createTrainingSession(999, "rush");
  check("lote B: sessão Rush dura 3 minutos e embaralha os 32 problemas sem repetir", rushUnit.kind === "rush" && rushUnit.expiresAt - rushUnit.startedAt === RUSH_DURATION_MS && RUSH_DURATION_MS === 180000 && rushUnit.order.length === 32 && new Set(rushUnit.order).size === 32 && rushUnit.currentPuzzleId === rushUnit.order[0]);
  const streakUnit = createTrainingSession(999, "streak");
  check("lote B: sessão Streak não tem relógio e começa com um problema fácil", streakUnit.kind === "streak" && streakUnit.expiresAt === null && PUZZLES.find((p) => p.id === streakUnit.currentPuzzleId)?.difficulty === "facil");
  // Resolver um problema pela sessão: usa a solução do catálogo.
  const solvePuzzleViaSession = async (sessionId, puzzleId) => {
    const p = PUZZLES.find((x) => x.id === puzzleId);
    const c = new Chess(p.fen);
    let last = null;
    for (let i = 0; i < p.solution.length; i += 2) {
      const mv = c.move(p.solution[i]);
      last = await post("/api/training/session/move", { sessionId, from: mv.from, to: mv.to, promotion: mv.promotion || "q" }, t1);
      if (i + 1 < p.solution.length) c.move(p.solution[i + 1]);
    }
    return last;
  };
  // Um lance legal mas errado para o problema atual (moveIndex 0).
  const wrongMoveForSession = (sessionPuzzleId) => {
    const p = PUZZLES.find((x) => x.id === sessionPuzzleId);
    const c = new Chess(p.fen);
    const bad = c.moves({ verbose: true }).find((m) => m.san !== p.solution[0]);
    return bad ? { from: bad.from, to: bad.to, promotion: bad.promotion || "q" } : null;
  };
  const rushNoAuth = await post("/api/training/session/start", { kind: "rush" }).then(() => false).catch(() => true);
  check("lote B: Rush sem login é recusado (o recorde precisa de conta)", rushNoAuth);
  const rushStart = await post("/api/training/session/start", { kind: "rush" }, t1);
  check("lote B: Rush começa ativo com 3 minutos e um problema", rushStart.session?.kind === "rush" && rushStart.session?.status === "active" && rushStart.session?.remainingMs > 0 && rushStart.session?.remainingMs <= 180000 && !!rushStart.session?.puzzle?.fen, `restam=${rushStart.session?.remainingMs}ms`);
  const rushId = rushStart.session.id;
  const rushSolve1 = await solvePuzzleViaSession(rushId, rushStart.session.puzzle.id);
  check("lote B: Rush — resolver o 1º problema vale 10 pontos (solved 1, score 10)", rushSolve1.solved === true && rushSolve1.session.solved === 1 && rushSolve1.session.score === 10, `solved=${rushSolve1.session.solved} score=${rushSolve1.session.score}`);
  const rushBad = wrongMoveForSession(rushSolve1.session.puzzle.id);
  const rushWrong = await post("/api/training/session/move", { sessionId: rushId, ...rushBad }, t1);
  check("lote B: Rush — lance errado conta 1 erro e quebra a sequência (mistakes 1, streak 0)", rushWrong.correct === false && rushWrong.session.mistakes === 1 && rushWrong.session.streak === 0 && rushWrong.session.status === "active");
  const rushSolve2 = await solvePuzzleViaSession(rushId, rushWrong.session.puzzle.id);
  check("lote B: Rush — resolver depois do erro vale 10 (sequência recomeça)", rushSolve2.session.solved === 2 && rushSolve2.session.score === 20, `score=${rushSolve2.session.score}`);
  const rushSolve3 = await solvePuzzleViaSession(rushId, rushSolve2.session.puzzle.id);
  check("lote B: Rush — 2º acerto seguido vale 12 de bónus (score 32, solved 3)", rushSolve3.session.solved === 3 && rushSolve3.session.score === 32, `score=${rushSolve3.session.score}`);
  const rushWrong2 = await post("/api/training/session/move", { sessionId: rushId, ...wrongMoveForSession(rushSolve3.session.puzzle.id) }, t1);
  const rushWrong3 = await post("/api/training/session/move", { sessionId: rushId, ...wrongMoveForSession(rushWrong2.session.puzzle.id) }, t1);
  check("lote B: Rush — 3 erros acabam a sessão (mistakes 3, finished, motivo mistakes)", rushWrong3.session.mistakes === 3 && rushWrong3.session.status === "finished" && rushWrong3.session.endReason === "mistakes");
  const rushBest = (await api("/api/training", { token: t1 })).bestRush;
  check("lote B: Rush — melhor resultado fica guardado (3 problemas, 32 pontos)", rushBest?.solved === 3 && rushBest?.score === 32, `melhor=${JSON.stringify(rushBest)}`);
  const meBest = (await api("/api/me", { token: t1 })).profile;
  check("lote B: Rush — o perfil também mostra o melhor Rush", meBest.bestRush?.solved === 3 && meBest.bestRush?.score === 32);
  // Bug 2026-12-07: o Rush sorteia dos 32 problemas — garante que um
  // problema NOVO (dos 20 do Lote B, índices 12..31 do acervo) também
  // se resolve dentro da sessão, pelo endpoint do tabuleiro da sessão.
  let rushNewSession = null;
  for (let n = 0; n < 10 && !rushNewSession; n++) {
    const s = await post("/api/training/session/start", { kind: "rush" }, t1);
    if (PUZZLES.slice(12).some((p) => p.id === s.session.puzzle.id)) rushNewSession = s.session;
  }
  check("bug rush: o Rush sorteia problemas novos (dos 20 do Lote B)", !!rushNewSession, `problema=${rushNewSession?.puzzle?.id}`);
  if (rushNewSession) {
    const rushNewSolve = await solvePuzzleViaSession(rushNewSession.id, rushNewSession.puzzle.id);
    check("bug rush: problema NOVO resolve dentro do Rush (lance na sessão)", rushNewSolve.solved === true && rushNewSolve.session.solved >= 1, `problema=${rushNewSession.puzzle.id} solved=${rushNewSolve.session.solved}`);
  }
  const streakStart = await post("/api/training/session/start", { kind: "streak" }, t1);
  check("lote B: Streak começa sem relógio com um problema fácil", streakStart.session?.kind === "streak" && streakStart.session?.status === "active" && streakStart.session?.remainingMs === null && streakStart.session?.puzzle?.difficulty === "facil");
  const streakId = streakStart.session.id;
  const streakSolve1 = await solvePuzzleViaSession(streakId, streakStart.session.puzzle.id);
  check("lote B: Streak — 1 acerto seguido (streak 1, solved 1)", streakSolve1.session.streak === 1 && streakSolve1.session.solved === 1);
  const streakBest1 = (await api("/api/training", { token: t1 })).bestStreak;
  check("lote B: Streak — o recorde é atualizado a cada acerto (melhor 1)", streakBest1 === 1);
  const streakWrong = await post("/api/training/session/move", { sessionId: streakId, ...wrongMoveForSession(streakSolve1.session.puzzle.id) }, t1);
  check("lote B: Streak — o primeiro erro acaba logo o treino (finished, first-mistake)", streakWrong.correct === false && streakWrong.session.status === "finished" && streakWrong.session.endReason === "first-mistake");
  const streak2 = await post("/api/training/session/start", { kind: "streak" }, t1);
  const streak2Id = streak2.session.id;
  let streak2State = streak2.session;
  for (let n = 0; n < 3; n++) { const r = await solvePuzzleViaSession(streak2Id, streak2State.puzzle.id); streak2State = r.session; }
  check("lote B: Streak — 3 acertos seguidos e a dificuldade sobe para médio", streak2State.solved === 3 && streak2State.streak === 3 && streak2State.puzzle?.difficulty === "medio", `solved=${streak2State.solved} dificuldade=${streak2State.puzzle?.difficulty}`);
  const streak2Wrong = await post("/api/training/session/move", { sessionId: streak2Id, ...wrongMoveForSession(streak2State.puzzle.id) }, t1);
  check("lote B: Streak — recorde final fica guardado (melhor 3)", streak2Wrong.session.status === "finished" && (await api("/api/training", { token: t1 })).bestStreak === 3);
  const coordNoAuth = await post("/api/training/coordinates/score", { duration: 30, correct: 5, wrong: 1 }).then(() => false).catch(() => true);
  check("lote B: Coordenadas sem login não guardam recorde", coordNoAuth);
  const coordBad = await post("/api/training/coordinates/score", { duration: 25, correct: 5, wrong: 0 }, t1).then(() => false).catch(() => true);
  check("lote B: Coordenadas recusam duração inválida (só 30 ou 60 segundos)", coordBad);
  const coord1 = await post("/api/training/coordinates/score", { duration: 30, correct: 5, wrong: 1 }, t1);
  check("lote B: Coordenadas — 5 acertos e 1 erro em 30s valem 45 pontos e ficam como recorde", coord1.score === 45 && coord1.best?.score === 45 && coord1.best?.duration === 30, `pontos=${coord1.score}`);
  const coord2 = await post("/api/training/coordinates/score", { duration: 60, correct: 2, wrong: 10 }, t1);
  check("lote B: Coordenadas — 2 acertos e 10 erros valem 0 e não apagam o recorde (45)", coord2.score === 0 && coord2.best?.score === 45);
  const coordFake = await post("/api/training/coordinates/score", { duration: 30, correct: 1, wrong: 0, score: 999 }, t1);
  check("lote B: Coordenadas — pontuação inventada pelo cliente é ignorada (1 acerto vale 10, não 999)", coordFake.score === 10 && coordFake.best?.score === 45);
  // Finais: rei+torre vs rei e rei+dama vs rei contra o motor.
  const endRook = await post("/api/endgame/new", { type: "rook", level: "facil" }, t1);
  check("lote B: Finais — treino rei+torre vs rei nasce com o jogador de brancas e 50 lances", endRook.botGame?.endgameType === "rook" && endRook.botGame?.fen === ENDGAME_TYPES.rook.fen && endRook.botGame?.myColor === "w" && endRook.botGame?.endgameMoves === 0 && endRook.botGame?.endgameMovesLeft === 50 && endRook.botGame?.timeControl === "none" && endRook.botGame?.level === 1, `fen=${endRook.botGame?.fen} nível=${endRook.botGame?.level}`);
  const endHint = await api(`/api/endgame/hint?botGameId=${endRook.botGame.id}`, { token: t1 });
  const hintLegal = (() => { try { const c = new Chess(endRook.botGame.fen); const m = c.move({ from: endHint.from, to: endHint.to, promotion: endHint.promotion || "q" }); return m.san === endHint.san; } catch { return false; } })();
  check("lote B: Finais — a dica é um lance legal da posição (com a peça e o SAN)", !!endHint.from && !!endHint.to && !!endHint.san && hintLegal, `dica=${endHint.san} (${endHint.pieceLabel} ${endHint.from}→${endHint.to})`);
  const endMove1 = await post("/api/endgame/move", { botGameId: endRook.botGame.id, from: "a1", to: "a6" }, t1);
  check("lote B: Finais — Ta6 conta 1 lance (restam 49) e o computador responde", endMove1.botGame?.endgameMoves === 1 && endMove1.botGame?.endgameMovesLeft === 49 && endMove1.botGame?.moves.length === 2 && endMove1.botGame?.status === "active", `lances=${endMove1.botGame?.moves.length} estado=${endMove1.botGame?.status}`);
  const endQueen = await post("/api/endgame/new", { type: "queen", level: "medio" }, t1);
  check("lote B: Finais — treino rei+dama vs rei nasce com a posição certa", endQueen.botGame?.endgameType === "queen" && endQueen.botGame?.fen === ENDGAME_TYPES.queen.fen && endQueen.botGame?.endgameLabel === "Rei + dama vs rei" && endQueen.botGame?.level === 4, `nível=${endQueen.botGame?.level} (nome antigo 'medio' vira 4)`);
  const endL8 = await post("/api/endgame/new", { type: "rook", level: 8 }, t1);
  check("8 níveis: Finais — treino com nível 8 nasce com level 8 e rótulo Nível 8 · Mestre", endL8.botGame?.level === 8 && endL8.botGame?.levelLabel === "Nível 8 · Mestre", `nível=${endL8.botGame?.level}`);
  const endBadType = await post("/api/endgame/new", { type: "cavalo", level: "facil" }, t1);
  check("lote B: Finais — tipo inválido volta ao treino de torre", endBadType.botGame?.endgameType === "rook");
  const endResign = await post("/api/bot/resign", { botGameId: endQueen.botGame.id }, t1);
  check("lote B: Finais — desistir do treino de finais funciona (como no jogo contra o computador)", endResign.botGame?.status === "finished" && endResign.botGame?.endReason === "resign");
  check("lote B: página tem as abas de treino Rush, Streak, Coordenadas e Finais", home.includes("Puzzle Rush") && home.includes("Puzzle Streak") && home.includes("Coordenadas") && home.includes("Treino de finais") && home.includes("data-sub"));
  check("lote B: página tem o Rush/Streak com relógio, erros, pontos e recorde", home.includes("startSessionBtn") && home.includes("rushTimer") && home.includes("onSessionSquare") && home.includes("Seus recordes de treino") && home.includes("3 erros e acaba") && home.includes("primeiro erro"));
  // Bug 2026-12-07 (Kaique: "os problemas novos não deixam mexer as
  // peças"): o tabuleiro do Rush/Streak usa data-ssq, mas o clique lia
  // el.dataset.sq — sempre undefined, por isso nenhum lance chegava ao
  // servidor e as peças não se mexiam. O catálogo (data-psq) e as
  // Coordenadas (data-csq) já estavam certos; trava os três.
  check("bug rush: o clique no tabuleiro do Rush/Streak lê a casa certa (data-ssq -> dataset.ssq)", home.includes("onSessionSquare(el.dataset.ssq)") && !home.includes("onSessionSquare(el.dataset.sq)"));
  check("bug rush: cada tabuleiro de treino lê o seu próprio atributo (psq/ssq/csq)", home.includes("onPuzzleSquare(el.dataset.psq)") && home.includes("onCoordSquare(el.dataset.csq)") && home.includes("data-ssq=\"${sq}\""));
  check("lote B: página tem as Coordenadas com casas marcadas, tempo de 30/60s e pontos por acerto", home.includes("startCoordBtn") && home.includes("coordTimer") && home.includes("coord-all") && home.includes("coordDur") && home.includes("Clique na casa:") && home.includes("+10 pontos"));
  check("lote B: página tem os Finais com tipo/nivel, contador de 50 lances e dica do motor", home.includes("startEndBtn") && home.includes("endType") && home.includes("endgameMovesLeft") && home.includes("50 lances") && home.includes("hintEndBtn") && home.includes("endgame/hint") && home.includes("endgame/move"));
  check("lote B: página mostra o total do acervo com o tamanho real (32) e não fixo em 12", home.includes("training.catalog.length") && !home.includes("totalSolved}/12"));

  const scriptMatch = home.match(/<script>([\s\S]*)<\/script>/);
  let scriptOk = false; try { new Function(scriptMatch[1]); scriptOk = true; } catch (e) { scriptOk = false; }
  check("página: o script do jogo tem sintaxe válida (validação sem executar)", scriptOk);
  // Layout: no PC o tabuleiro era de 560px e obrigava a rolar para ver o
  // relógio; agora é menor e limitado pela altura da janela. No celular
  // o tamanho não mudou (até 420px).
  check("layout PC: tabuleiro menor no PC (máx. 460px, limitado pela altura da janela) para caber com os relógios sem rolar", home.includes("@media (min-width:768px){.board{width:max(320px,min(460px,calc(100vh - 330px)))}"));
  check("layout celular: tamanho do tabuleiro no celular não mudou (até 420px)", home.includes(".board{display:grid;grid-template-columns:repeat(8,1fr);grid-template-rows:repeat(8,1fr);width:min(100%,420px)"));

  const mig = await api("/api/migrate/lichess?username=KaiqueMG");
  check("migração Lichess KaiqueMG (API ou dado conhecido)", mig.username === "KaiqueMG", `fonte=${mig.source}`);
  const link = await post("/api/migrate/link", { platform: "lichess", username: "KaiqueMG" }, t1);
  check("vincular conta gera problemas personalizados", link.personalPuzzles >= 1);

  const code = await post("/api/recovery-code", {}, t1);
  check("código de recuperação gerado (6 dígitos, uso único)", /^\d{6}$/.test(code.code));
  const rec = await post("/api/recover", { username: u1, code: code.code, newPassword: "novaSenha123" });
  check("recuperação com código cria nova senha e entra", !!rec.token);
  const loginNew = await post("/api/login", { username: u1, password: "novaSenha123" });
  check("login com a nova senha funciona", !!loginNew.token);
  const reuse = await post("/api/recover", { username: u1, code: code.code, newPassword: "x" }).then(() => false).catch(() => true);
  check("reuso do código é recusado", reuse);
} catch (e) {
  check("execução do teste (erro inesperado)", false, e.message);
}
const fails = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - fails}/${results.length} testes passaram.`);
process.exit(fails ? 1 : 0);
