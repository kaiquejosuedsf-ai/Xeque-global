# Testes — Xeque Global (app) — 2026-12-06

Rodados localmente com `npm start` + `npm test` (arquivo `test.js`).

## Resultado: 281/281 testes passaram

- Paridade com a versão Muse (regra do Kaique: interface idêntica, sem mudar a versão Muse): abas com os mesmos rótulos e ordem da versão Muse — ♟ Jogar, 🎯 Treino, 🏆 Torneios, 🔴 Ao Vivo, 🔗 Migração, ❤️ Doações, Perfil e Sair (o "Sair" na barra sai da conta, como na versão Muse; o botão "Sair da conta" do Perfil continua). Login com o herói "Bem-vindo ao Xeque Global" e os 4 marcadores (partidas ao vivo, treino diário, torneios, Mundial ao vivo); a linha do fundador continua só o nome e não há Pix no login. Saguão com o título "Saguão do Xeque Global" e o selo "N na fila · M ao vivo". Ranking com o título "Ranking global do Xeque Global", os cartões de Titulações (XMN Xeque Mestre Nacional 2100, XCM Xeque Candidato a Mestre 2200, XM Xeque Mestre 2300, XMI Xeque Mestre Internacional 2400, XGM Xeque Grande Mestre 2500), a linha de progresso ("Você tem X de Elo — faltam Y pontos para o título de Z.") e o botão "Editar meu perfil". Painel de notação chama-se "Lances" e volta com "▶ Posição atual"; o pré-lance tem contorno vermelho como na versão Muse. Jogo contra o computador com o cabeçalho "Contra o computador · nível · ritmo", "Partida de treino — não vale Elo e não entra no ranking." e as descrições dos 3 níveis. Perfil com formulário "Editar perfil" (nome e país) para a conta logada — o nome não pode ser o de outro jogador. Diferenças deliberadas, por desenho diferente dos dois lados: o registo no servidor não pede e-mail (a recuperação aqui é por código gerado no Perfil, não por link de e-mail) e o cartão "Jogar agora" continua com os seletores de ritmo/variante em vez dos botões de ritmo da versão Muse (para não perder a escolha de variante). Testes: rótulos das abas, herói do login, selo do saguão, titulações e progresso, painel "Lances", cabeçalho do computador, edição de perfil (país, nome duplicado e nome curto recusados).
- Ao Vivo (prioridade da paridade): o placar do Mundial estava errado no servidor (3,5–5,5 com resultados trocados) — corrigido com o placar real conferido em 2026-12-06 após a partida 10: **Gukesh 4 x 6 Sindarov**, 10 partidas, Sindarov venceu as partidas 5 (de brancas, 1-0) e 6 (de pretas, 0-1), a 10ª empatou em 43 lances; próxima partida 11 a 2026-12-07, 11h (Brasília), Sindarov de brancas; 14 partidas, primeiro a 7,5 pontos, Genebra, 24 nov – 12 dez 2026. A aba mostra também os links da transmissão no Lichess e do site oficial da FIDE, e o cartão "Outros torneios ao vivo" com o topo da transmissão oficial do Lichess (GET /api/broadcast/top, pública, sem login), sem o Mundial — ex. London Chess Classic 2026: Super Rapidplay, Campeonato Argentino, European Rapid & Blitz, Kazakhstan Chess Cup, Campionato Italiano — com cache de 10 min e fallback para a lista dos últimos conhecidos sem rede. Testes: placar 4x6 e 10 partidas, resultados certos (partidas 5 e 6), próxima partida, links, outros torneios sem o Mundial e com o London Chess Classic, mapeamento e fallback da API de broadcasts.

- Stockfish de verdade no jogo contra o computador (foco do JM/Kaique): o pacote npm `stockfish@16.0.0` (build oficial nmrugg, WASM, NNUE incluída) vem junto no deploy — nada é baixado em tempo de execução. Os 3 níveis usam o Stockfish com força limitada: Fácil (skill 2, profundidade 6), Médio (skill 10, profundidade 10), Difícil (skill 20, profundidade 14). Se o Stockfish falhar a carregar (ou o lance vier ilegal), o motor próprio anterior assume sem quebrar o jogo. O motor aquece em segundo plano ao arrancar o servidor. Detalhe encontrado: o runtime Emscripten do Stockfish escreve por cima do `fetch` global (deixa-o a `null`) ao iniciar — o `sfLoadEngine` guarda e repõe o `fetch`, senão o servidor perdia o `fetch` depois do primeiro uso. Testes: Stockfish responde com lance legal nos 3 níveis na posição inicial; o Difícil acha o mate em 1 (Qxf7#) no mate do pastor e come a dama pendurada em d8 (Txd8); sem Stockfish (desligado nos testes) os 3 níveis continuam com lance legal pelo motor próprio e o motor próprio Difícil também acha o mate em 1.
- Painel próprio de notação (JM): a lista de lances saiu do meio da tela e foi para um painel dedicado ao lado do tabuleiro (PC) ou abaixo dele (celular, recolhível com o botão Recolher/Mostrar); SAN numerada, lance atual destacado, rolagem automática até o lance atual, clique num lance revê a posição (tabuleiro mostra o FEN desse lance) com botão "Voltar ao vivo" — rever não aceita lances. O servidor expõe em `toGameState`/`toBotState` os FENs lance a lance (`fens`, posição inicial + cada lance) e o último lance (`lastMove`), para a revisão e para a animação. Testes: o estado traz `fens` com `lances + 1` entradas e `lastMove` certo; `gameFens` repete a partida e dá o último lance.
- Arrastar e soltar, animação e pré-lance (JM): as peças podem ser arrastadas (fantasma da peça segue o dedo/cursor, soltar na casa joga o lance) além do clique, que continua igual com os pontinhos de destino; o lance novo anima (a peça desliza da origem ao destino em ~180 ms); o pré-lance guarda um lance enquanto é a vez do adversário nas partidas online (casa de origem/destino com contorno amarelo) e joga-o sozinho quando a vez volta, conferindo primeiro se continua legal. O `/api/legal` fora da vez devolve os lances da peça do jogador (vira a vez no FEN para o chess.js devolver os lances), por isso dá para preparar o pré-lance e ver os pontinhos antes da vez chegar. Testes: fora da vez, `/api/legal` devolve f3/h3 (e e2) para o cavalo g1 depois de 1.e4.
- Ranking mostra quem está online e em qual ritmo: cada jogador do ranking (`GET /api/lobby`, `leaderboard`) traz `online` (true/false, mesma presença dos últimos 2 minutos do contador do saguão) e `currentRhythm` (o rótulo do ritmo da partida ativa atual ou da fila — ex. "Blitz 3+0", "Blitz 5+0"; null se offline ou online sem jogar). Na aba Jogar, o Ranking global mostra 🟢 ao lado do nome de quem está online e o ritmo (ou só "online" quando está online sem jogar); offline não tem ponto nem ritmo. Só o ritmo da partida/fila atual, nada de dados privados. Testes: jogador na fila mostra online + "Blitz 5+0", jogador em partida mostra online + "Blitz 3+0" nos dois lados, jogador online sem jogar mostra online sem ritmo, conta que nunca entrou mostra offline sem ritmo, e a página tem o ponto verde e o ritmo no ranking.
- Aviso de xeque e tela de xeque-mate: o estado da partida expõe `inCheck` e `isCheckmate` (partida online em `toGameState` e jogo contra o computador em `toBotState`); na tela da partida aparece a faixa "⚠️ Xeque! Seu rei está em xeque — defenda o rei." para quem está em xeque, "⚠️ Xeque! Você deu xeque no rei adversário." para quem deu o xeque (e "⚠️ Xeque ao rei das Brancas/Pretas!" para quem assiste), junto com o som de xeque que já existia. No fim por xeque-mate aparece a tela "♔ Xeque-mate!" em destaque, com quem venceu ("Você venceu por xeque-mate!" / "Você perdeu por xeque-mate"), o delta de Elo e os botões Revanche/Nova partida/Analisar partida. Testes: mate do louco expõe inCheck/isCheckmate e indica as pretas como vencedoras (também via GET /api/game); Qxf7+ (sem o bispo em c4, por isso não é mate) deixa inCheck sem isCheckmate e a partida continua; o jogo contra o computador expõe os campos (sem xeque na posição inicial); a página tem os textos da faixa e da tela de mate.

- Jogadores online: o servidor conta jogadores logados com atividade recente (últimos 2 minutos, por heartbeat/última ação) em GET /api/lobby (`onlineCount`, `onlineGuests`) e GET /api/health (`online`, `onlineGuests`); cada jogador conta uma só vez mesmo com várias abas; visitantes contam separadamente. A aba Jogar mostra no topo "🟢 N jogadores online agora", atualizado na atualização existente do lobby (sem redesenhar tudo a cada segundo). Só o número é mostrado, sem nomes nem dados de ninguém. Testes: dois jogadores ligados contam 2, o mesmo jogador em duas abas conta 1, depois de desaparecer da atividade o número cai.
- Problema do dia do Lichess: o servidor busca o problema do dia na API oficial e pública do Lichess (GET https://lichess.org/api/puzzle/daily, sem login), uma vez por dia, guarda em cache para o dia (data de America/Sao_Paulo) e, se o Lichess estiver fora do ar, volta aos problemas diários locais. Na aba Treino aparece como "Problema do dia — Lichess" com a origem marcada, no mesmo tabuleiro dos outros problemas, com dica e solução lance a lance (a solução UCI vira lances SAN; o PGN bruto nunca é mostrado). Não copia marca nem logótipo do Lichess, só o texto de origem. Testes: conversão de uma resposta de exemplo do /api/puzzle/daily para o formato de problema do site, cache do dia e fallback para o problema local quando o Lichess falha.
- Torneios de arena (estilo Lichess): novo formato "Arena" na criação de torneios, além de Suíço, Mata-mata e Todos contra todos; duração fixa de 60 minutos, entra-se a qualquer momento enquanto dura, jogam-se várias partidas seguidas com pareamento contínuo entre jogadores livres (sem esperar rondas, prefere adversários que ainda não se enfrentaram); pontos: vitória 2, empate 1, derrota 0, com pontos em dobro (4) a partir de 2 vitórias seguidas; classificação ao vivo por pontos (desempate por número de vitórias), com botões de Pausar/Voltar a jogar e Sair da arena (sair apaga os pontos; com partida ativa é preciso terminar primeiro); quando acaba o tempo mostra o pódio e fecha a classificação. O Elo normal continua a valer por partida; os pontos da arena são só da arena. Tudo gravado via save(). Há também 1 arena automática por hora junto com os torneios de hora em hora (Blitz 3+0, 60 min, 16 vagas; começa com só 2 jogadores). Testes: pontos (vitória 2, empate 1, sequência dobra para 4, empate quebra a sequência), pareamento contínuo, fim da arena com pódio, e entrar a meio/sair/pausar/voltar ao vivo, incluindo a recusa de sair com partida ativa e de pausar fora da arena.
- Torneios automáticos de hora em hora: a cada hora cheia o servidor cria 7 torneios (Bullet 1+0, Blitz 3+0, Blitz 3+2, Blitz 5+0, Rápidas 10+5, Chess960 Blitz 3+2, Australiana Blitz 5+0), Suíço, 8 vagas, com inscrições até a hora de início; começa com 4+ inscritos, cancela com menos de 4; chave de idempotência por hora + tipo (criar duas vezes não duplica); ao arrancar recria o lote da hora corrente e resolve os lotes passados; o acerto também corre a cada leitura da aba (o plano free do Render dorme o processo e o temporizador não dispara enquanto dorme). Testes: criação, sem duplicados, início com 4, cancelamento com menos de 4, torneio manual não afetado, e ao vivo os 7 + 1 arena com início na próxima hora cheia. Na aba Torneios há a secção "Torneios de hora em hora" com contagem decrescente (só o texto muda, a cada 1s) e botão Inscrever-se; os automáticos não têm botão de começar (começam sozinhos).
- Pontinhos de destino (como no Lichess/Chess.com): em vez de colorir a casa, bolinha no centro da casa vazia e anel na casa com captura. GET /api/legal devolve também `captures` (inclui en passant). Testes: após 1.e4 d5, o peão de e4 tem e5 como casa vazia e d5 como captura.
- Lance otimista e jogabilidade rápida: o lance aparece no tabuleiro na hora (FEN local, com captura, en passant, roque e promoção; relógio ajustado com o incremento), sem esperar a volta do servidor; a leitura da partida não repõe o tabuleiro enquanto o lance viaja (pendingMove); se o servidor recusar, a próxima leitura repõe o estado certo. O computador já respondia na mesma resposta, sem atraso — o atraso percebido era a espera da resposta. O WebSocket volta a ligar se cair; a atualização continua sem redesenhar o tabuleiro a cada segundo nem perder a seleção (só o relógio, a cada 500ms, por texto).
- Análise de partida: botão "Analisar partida" no fim de jogo e nas partidas recentes. Avaliação leve própria (material + tabelas de posição, 1 lance + capturas, sem motor externo), precisão (%) por jogador pela perda média de avaliação, classificação de cada lance (melhor lance, bom, imprecisão, erro, erro grave) e revisão lance a lance com barra de avaliação e FEN por posição. Testes: posição inicial 0, 1.e4 positivo, mate ±100000, mate do pastor (Nf6 erro grave, Qxf7# melhor lance, brancas 97% / pretas 0%) e mate do louco (g4 erro grave), análise via API de partida online e de jogo contra o computador.
- Partidas importadas (migração): o PGN nunca é mostrado bruto — vira lances (SAN) + FEN após cada lance, e a aba Migrar mostra as partidas recentes com botão "▶ Rever partida" (tabuleiro + lista de lances, lance a lance). Testes: PGN do mate do pastor vira 7 lances + 8 FENs, e a API não devolve campo `pgn`.
- Dica do Treino com origem e destino: GET /api/puzzle-hint devolve também `to`, e o cliente mostra "Dica: mova Torre de e1 para e5." (antes dizia só "mova Torre da casa e1"). Testes: espeto de torre (e1→e5), mate do pastor (h5→f7), garfo de cavalo (e6→c7).
- Ranking salvo a cada partida: o fim da partida grava logo no disco
  (Elo com K da FIDE, vitórias/empates/derrotas e delta de Elo), não só
  na memória. A causa encontrada: o fim por tempo (bandeira) só era
  descoberto ao ler a partida (GET /api/game ou /api/lobby), um caminho
  de leitura que nunca gravava — o Elo/V/D vivia só na memória e
  perdia-se no reinício. Agora `applyResult` grava logo no fim da
  partida, o que cobre desistência, xeque-mate, empate por acordo, fim
  por tempo e partidas de torneio (o computador continua sem mexer no
  ranking). Testes novos: após cada tipo de fim, o `data.json` lido de
  novo tem o Elo, V/E/D e delta guardados (o que um servidor reiniciado
  carregaria); o fim por tempo é testado de verdade com Bullet 1+0
  (espera ~62 s pela bandeira cair) e não é aplicado duas vezes; o
  torneio Suíço é jogado até ao fim (3 rodadas) e o disco tem o
  resultado, o delta e os pontos do torneio.
- Tabuleiro virado para quem joga de pretas (online e contra o computador): as pretas ficam embaixo, as brancas em cima; coordenadas (letras/números) acompanham a virada; o relógio do jogador fica embaixo; quem só assiste vê do lado das brancas.
- Som nos lances (WebAudio, sem ficheiros): clique no lance, som grave na captura, dois tons no xeque/xeque-mate; botão 🔊/🔇 no jogo, escolha guardada no aparelho.
- Layout no PC: tabuleiro menor (máx. 460px, limitado pela altura da janela) para caber com os relógios sem rolar; no celular o tamanho não mudou (até 420px).
- Computador joga em todos os níveis e cores: joga primeiro quando é de brancas e responde a cada lance do jogador (sequência de 4 lances testada), com e sem relógio.
- SEO/Google: meta tags (título, descrição, Open Graph, Twitter card, canonical), robots.txt (permite tudo, aponta o sitemap) e sitemap.xml (/, privacidade, termos) servidos com o MIME certo; LEIA-ME.md secção 8 explica o registo no Search Console.
- Jogar sem cadastro (visitante): botão na tela de login abre a tela de visitante; dá para jogar contra o computador sem conta, sem Elo e sem ranking (identificado só pelo guestId do aparelho); o jogo de um visitante não pode ser mexido por outro aparelho; a tela de visitante convida a criar conta para jogar online.

- Saúde da API, registro de 2 jogadores, login com senha errada recusado.
- Conta nova "Kaique" é jogador normal: começa com 1200 Elo, sem título; o botão "Restaurar fundador" no Perfil volta a pôr 2500 Elo e o título XGM (outra conta não consegue restaurar).
- Fila + matchmaking: 2 jogadores casam uma partida 5+0.
- Lances e2-e4 e e7-e5 aceitos; lance ilegal recusado.
- Desistência encerra a partida; Elo atualizado (vencedor 1216, perdedor 1184).
- Treino: 5 problemas do dia + acervo de 12; Aprender a Jogar com 6 peças;
  Aberturas com 7 lições; dica de problema funciona.
- Torneio Suíço criado e listado.
- Ao Vivo: Mundial Gukesh 3½ x 5½ Sindarov, 9 partidas.
- Migração Lichess KaiqueMG: **API oficial respondeu ao vivo**
  (fonte `api-oficial-lichess`); vincular conta gerou problemas personalizados.
- Recuperação de senha: código de 6 dígitos gerado, recuperação cria nova
  senha e entra, login com a nova senha funciona, reuso do código recusado.
- Persistência (Postgres): `/api/health` diz onde grava (`postgres` com
  `DATABASE_URL`, senão `data.json`); save/load numa base simulada não
  perde players, Elo, vitórias/empates/derrotas, jogos e torneios; o
  upsert atualiza a mesma linha sem duplicar o estado. Sem `DATABASE_URL`
  o servidor usa `data.json` como antes; com `DATABASE_URL` inalcançável
  ele avisa no log, arranca na mesma e continua com `data.json`.

## Testes extras (manuais, via script)

- **WebSocket:** cliente assistindo a partida recebeu o broadcast
  `{"type":"game","gameId":2}` após um lance.
- **Chess960:** partida criada com FEN sorteado válido
  (`nqnrkbbr/pppppppp/.../NQNRKBBR`), lance e2-e4 aceito.
- **PWA:** `/`, `/manifest.webmanifest`, `/sw.js`, ícones 192/512 e
  Apple Touch Icon responderam HTTP 200. Ícone 512 conferido visualmente
  (tabuleiro + cavalo branco em círculo verde).
- **Páginas legais:** `/privacidade.html` e `/termos.html` responderam 200.

## O que NÃO foi testado (pendente)

- Deploy no Render: não foi subido — precisa da conta do Kaique.
- Teste com 2 celulares reais: depende do link do Render.
- Variante Australiana (largar peça do bolso): implementada no servidor
  e no cliente, mas **não** coberta pelos testes automáticos.
- Migração Chess.com ao vivo: só o Lichess foi testado ao vivo; o
  Chess.com tem fallback com os últimos dados conhecidos de
  ShikamaruNara100 (blitz 1555).
- Envio para a App Store / Google Play: não feito — ver `APP-STORE.md`.
- Persistência com um Postgres real (Neon): o código foi testado com
  uma base simulada e com o fallback para `data.json`, mas ainda falta
  criar o projeto no Neon, pôr a `DATABASE_URL` no Render e confirmar
  no site ao vivo que `/api/health` diz `storage: "postgres"` e que as
  contas sobrevivem a um redeploy. Ver `LEIA-ME.md`, seção 2.
