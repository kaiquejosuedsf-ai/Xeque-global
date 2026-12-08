# Xeque Global — APP portátil (PWA + servidor próprio)

Versão do Xeque Global em forma de app, pronta para testar no celular,
subir no Render gratuito e, depois, empacotar para a App Store.

## O que tem aqui

- **App instalável (PWA):** `public/manifest.webmanifest`, `public/sw.js` e
  ícones (`public/icons/`). No celular, "Adicionar à tela inicial" abre o
  app em tela cheia, como um app normal.
- **Servidor próprio (Node.js + WebSocket):** `server.js` — sem SDK do Muse.
  Serve o app, a API REST (`/api/*`) e o WebSocket ao vivo (`/ws`).
  Dependências: só `chess.js` (regras) e `ws` (WebSocket).
- **Login com senha:** cadastro, login, logout, troca de senha e recuperação
  por código de uso único (gerado no Perfil). Senha guardada só como hash
  PBKDF2 + sal — nunca em texto claro. Conta antiga sem senha pode ser
  protegida sem perder Elo. Botão de mostrar/ocultar senha (👁️) em todos
  os campos de senha. O login sempre responde: mostra "Entrando…" e erro
  claro quando a senha está errada.
- **Jogo:** regras completas (roque, en passant, promoção, xeque-mate,
  afogamento, repetição, 50 lances, material insuficiente), relógio com
  incremento, empate, desistência, revanche, assistir partidas ao vivo.
  Ritmos: Bullet 1+0 e 2+1, Blitz 3+2, 5+0 e 5+3, Rápidas 10+5 e 15+10,
  Clássico 30+20 e 60+30. Variantes: Padrão, Chess960 e Australiana
  (peça capturada vai para o bolso e pode ser largada numa casa vazia).
- **Elo e títulos:** base 1200, K=32. Títulos: XMA 2000, XMN 2100, XCM 2200, XM 2300,
  XMI 2400, XGM 2500. Kaique, fundador, começa com 2500 e nunca cai abaixo
  disso. A palavra "Honorário" não aparece nos títulos.
- **Treino:** 5 problemas do dia + acervo de 12, com dica e progresso salvo.
  Subabas: Problemas, Aprender a Jogar (movimento de cada peça + regras
  especiais) e Aberturas (7 lições com lances, ideias e armadilhas).
- **Torneios:** criar com formato (Suíço, Mata-mata, Todos contra todos),
  variante, ritmo e 4 a 16 vagas. Começa sozinho quando lota ou pelo
  criador. No mata-mata, o empate elimina quem jogou de brancas.
- **Ao Vivo:** Mundial FIDE 2026 — Gukesh x Sindarov, com o placar calculado sozinho da transmissão oficial do Lichess (a partida em andamento aparece como ao vivo; sem rede, mostra o último placar conhecido com aviso).
- **Migração:** vincular Lichess e Chess.com só com o nome de usuário,
  pelas APIs públicas oficiais, sem senha de lá. Aviso de que o Xeque
  Global não é afiliado a nenhuma das duas, e que a migração não transfere
  a conta nem o rating oficial. Gera problemas personalizados a partir das
  fraquezas de abertura.
- **Privacidade e Termos:** `public/privacidade.html` e `public/termos.html`
  (exigidos pela App Store).

## Testar no computador

```bash
npm install
npm start        # abre http://localhost:3000
npm test         # 25 testes automáticos (precisa do servidor rodando)
```

## Estrutura

```
app/
├── server.js              # servidor + API + WebSocket
├── test.js                # testes automáticos (25 testes)
├── package.json           # dependências: chess.js + ws
├── render.yaml            # deploy no Render gratuito (Blueprint)
├── capacitor.config.json  # empacotamento para iOS (Capacitor)
├── LEIA-ME.md             # passo a passo em português simples
├── APP-STORE.md           # checklist para publicar na App Store
├── public/
│   ├── index.html         # o app (todas as abas)
│   ├── manifest.webmanifest
│   ├── sw.js              # service worker da PWA
│   ├── icons/             # ícones 192, 512 e Apple Touch
│   ├── privacidade.html
│   └── termos.html
└── data.json              # dados (criado ao rodar; efêmero no Render free)
```

## Limites do plano gratuito do Render

- $0, sem cartão. Dorme após 15 minutos sem uso; acorda em ~1 minuto.
- O `data.json` vive no disco efêmero: se o serviço reiniciar, perfis,
  partidas e ranking podem ser apagados. Para dados permanentes, o passo
  seguinte é um banco externo (PostgreSQL gratuito do Render, que expira
  em 30 dias) ou o plano pago de $7/mês, sempre ligado.
