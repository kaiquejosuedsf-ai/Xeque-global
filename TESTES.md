# Testes — Xeque Global (app) — 2026-12-06

Rodados localmente com `npm start` + `npm test` (arquivo `test.js`).

## Resultado: 144/144 testes passaram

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
