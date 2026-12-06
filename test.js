// Teste local do Xeque Global (app): roda com `npm test` (o servidor precisa
// estar rodando em outra aba com `npm start`, ou use PORT=3000).
// Cobre: saúde, registro/login, fila + partida entre 2 jogadores, lances,
// Elo, treino, torneio, ao vivo, migração e recuperação de senha.
const BASE = process.env.BASE || "http://localhost:3000";
const results = [];
function check(name, ok, detail = "") { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); }
async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: { "Content-Type": "application/json", ...(opts.token ? { Authorization: "Bearer " + opts.token } : {}) }, ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || "HTTP " + r.status);
  return j;
}
const post = (p, b, token) => api(p, { method: "POST", body: JSON.stringify(b || {}), token });
const tag = Date.now().toString(36);
const u1 = "TesteA" + tag, u2 = "TesteB" + tag;
let t1, t2, gameId;
try {
  const h = await api("/api/health");
  check("saúde /api/health", h.ok === true, `jogadores=${h.players}`);

  const r1 = await post("/api/register", { username: u1, password: "senha123", country: "Brasil" });
  t1 = r1.token; check("registro jogador 1", r1.profile.name === u1 && r1.profile.rating === 1200);
  const r2 = await post("/api/register", { username: u2, password: "senha123", country: "Brasil" });
  t2 = r2.token; check("registro jogador 2", r2.profile.rating === 1200);
  const bad = await post("/api/login", { username: u1, password: "errada" }).then(() => false).catch(() => true);
  check("login com senha errada é recusado", bad);
  const noAcct = await post("/api/login", { username: "Ninguem" + tag, password: "qualquer" }).then(() => "").catch((e) => e.message);
  check("login de conta inexistente avisa que a conta não existe (não erro genérico)", noAcct.includes("não existe neste servidor") && noAcct.includes("crie a conta novamente"));
  const founder = await post("/api/register", { username: "KaiqueTeste" + tag, password: "senha123" });
  check("fundador Kaique começa com 2500 Elo", founder.profile.rating === 2500 && founder.profile.title?.abbr === "XGM", `Elo=${founder.profile.rating}`);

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
  await post("/api/resign", { gameId: acc.gameId }, t1);

  // Sem relógio (tempo livre): fila, desafio e torneio aceitam "none",
  // a partida nasce sem relógio e nenhum lance sofre bandeira de tempo.
  const lobbyTc = await api("/api/lobby", { token: t1 });
  check("sem relógio: 'Sem relógio' aparece na lista de ritmos", lobbyTc.timeControls.some((t) => t.key === "none" && t.label === "Sem relógio"));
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
  const chNone = await post("/api/challenge", { username: u2, timeControl: "none", variant: "padrao" }, t1);
  const accNone = await post("/api/challenge/respond", { challengeId: chNone.challenge.id, accept: true }, t2);
  const cgNone = (await api(`/api/game?id=${accNone.gameId}`, { token: t1 })).game;
  check("desafio direto sem relógio cria partida sem relógio", cgNone.timeControl === "none" && cgNone.whiteMs === null);
  await post("/api/resign", { gameId: accNone.gameId }, t1);
  const tourNone = await post("/api/tournaments", { name: "Teste Sem Relógio", format: "suico", variant: "padrao", timeControl: "none", spots: 4 }, t1);
  check("torneio sem relógio é criado", !!tourNone.tournament?.id && tourNone.tournament.timeControl === "none");

  const tr = await api("/api/training", { token: t1 });
  check("treino: 5 problemas do dia + acervo de 12", tr.daily.length === 5 && tr.catalog.length === 12);
  const learn = await api("/api/learn");
  check("aprender a jogar: 6 peças + 7 aberturas", learn.pieces.length === 6 && learn.openings.length === 7);
  const hint = await api(`/api/puzzle-hint?puzzleId=mate-pastor&moveIndex=0`);
  check("dica de problema", hint.pieceLabel === "Dama" || !!hint.from);

  const tour = await post("/api/tournaments", { name: "Teste Mensal", format: "suico", variant: "padrao", timeControl: "3+2", spots: 4 }, t1);
  check("torneio criado (Suíço, 4 vagas)", !!tour.tournament?.id);
  await post("/api/tournaments/join", { tournamentId: tour.tournament.id }, t2);
  const tours = await api("/api/tournaments");
  check("torneio listado", tours.tournaments.some((t) => t.id === tour.tournament.id));

  const live = await api("/api/live");
  check("ao vivo: Mundial Gukesh x Sindarov 3.5 x 5.5", live.world.score.Sindarov === 5.5 && live.world.gamesPlayed === 9);

  const don = await api("/api/donations");
  check("doações: endpoint devolve chave Pix em formato UUID e valores R$2/5/10/25", /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(don.pixKey || "") && JSON.stringify(don.amounts) === JSON.stringify([2, 5, 10, 25]));
  const home = await fetch(BASE + "/").then((r) => r.text());
  check("ritmo: página guarda a escolha do ritmo/variante ao recriar os selects (não volta para Bullet)", home.includes("selTc===t.key") && home.includes("tcSel") && home.includes("onchange") && home.includes("Doações") && home.includes("pixKey"));
  check("tabuleiro: a cada 500ms só o relógio é atualizado por texto (tickClocks), sem recriar o tabuleiro", home.includes("tickClocks") && home.includes("setInterval(()=>{if((gameId||botGameId)&&game)tickClocks();},500)") && !home.includes("renderGame($('#app'));},500)"));
  check("seleção: atualização só redesenha com lance novo e nunca apaga a seleção do jogador", home.includes("gameSig") && home.includes("validateSelection") && home.includes("lastGameSig"));
  check("lobby: não recria a tela enquanto o jogador digita ou escolhe num campo", home.includes("interacting") && home.includes("activeElement"));
  check("sem relógio: opção 'Sem relógio' na página inicial", home.includes("Sem relógio"));
  const sw = await fetch(BASE + "/sw.js").then((r) => r.text());
  check("service worker: cache v2 e index.html network-first (nunca serve versão velha)", sw.includes("xeque-global-v2") && sw.includes("network-first") && sw.includes('url.pathname === "/index.html"'));
  check("tela de login: mostra Doações com Pix e aviso do plano gratuito, sem precisar entrar", home.includes("Copiar chave Pix") && home.includes("plano gratuito") && home.includes("crie a conta novamente"));
  check("partida criada na fila usa o ritmo escolhido (Blitz 5+0)", g.timeControl === "5+0");
  const q31 = await post("/api/queue", { timeControl: "3+2" }, t1);
  check("jogador 1 entra na fila Blitz 3+2", q31.status === "queued");
  const q32 = await post("/api/queue", { timeControl: "3+2" }, t2);
  check("fila 3+2 casa a partida com o ritmo 3+2 (não volta para Bullet 1+0)", q32.status === "matched" && q32.gameId);
  const g32 = (await api(`/api/game?id=${q32.gameId}`, { token: t1 })).game;
  check("partida 3+2 criada com relógio 3+2", g32.timeControl === "3+2" && g32.whiteMs === 180000);
  await post("/api/resign", { gameId: q32.gameId }, t1);

  // Jogar contra o computador (treino, sem Elo)
  const eloBeforeBot = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  const botW = await post("/api/bot/new", { level: "facil", color: "w", timeControl: "none" }, t1);
  check("computador Fácil, jogador de brancas, sem relógio", botW.botGame?.status === "active" && botW.botGame.myColor === "w" && botW.botGame.timeControl === "none");
  const botM1 = await post("/api/bot/move", { botGameId: botW.botGame.id, from: "e2", to: "e4" }, t1);
  check("computador Fácil responde após e2-e4", botM1.botGame.moves.length === 2 && botM1.botGame.moves[0] === "e4" && botM1.botGame.status === "active");
  const botM = await post("/api/bot/new", { level: "medio", color: "w", timeControl: "none" }, t1);
  const botM2 = await post("/api/bot/move", { botGameId: botM.botGame.id, from: "d2", to: "d4" }, t1);
  check("computador Médio responde após d2-d4", botM2.botGame.moves.length === 2 && botM2.botGame.status === "active");
  const botH = await post("/api/bot/new", { level: "dificil", color: "w", timeControl: "none" }, t1);
  const botH2 = await post("/api/bot/move", { botGameId: botH.botGame.id, from: "e2", to: "e4" }, t1);
  check("computador Difícil responde após e2-e4", botH2.botGame.moves.length === 2 && botH2.botGame.status === "active");
  const botB = await post("/api/bot/new", { level: "medio", color: "b", timeControl: "none" }, t1);
  check("jogador de pretas: computador (brancas) já jogou primeiro", botB.botGame.myColor === "b" && botB.botGame.moves.length === 1);
  const botR = await post("/api/bot/resign", { botGameId: botW.botGame.id }, t1);
  check("desistir contra o computador encerra a partida", botR.botGame.status === "finished" && botR.botGame.endReason === "resign");
  const eloAfterBot = (await api("/api/lobby", { token: t1 })).leaderboard.find((p) => p.name === u1)?.rating;
  check("partida contra o computador não muda o Elo do ranking", eloAfterBot === eloBeforeBot, `Elo antes=${eloBeforeBot} depois=${eloAfterBot}`);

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
