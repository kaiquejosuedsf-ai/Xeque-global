# Testes — Xeque Global (app) — 2026-12-06

Rodados localmente com `npm start` + `npm test` (arquivo `test.js`).

## Resultado: 25/25 testes passaram

- Saúde da API, registro de 2 jogadores, login com senha errada recusado.
- Fundador "Kaique" começa com 2500 Elo e título XGM.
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
- Persistência: `data.json` é efêmero no plano free do Render.
