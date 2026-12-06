# Xeque Global — LEIA-ME (app)

Passo a passo em português simples. O app está na pasta `app/`
dentro da meta "Global online chess site".

## 1. Testar no seu celular, com outra pessoa

Primeiro, o app precisa estar num link público. O jeito grátis é o Render:

### A. Subir no Render gratuito (você precisa criar a conta)

1. Crie uma conta no Render (render.com) com seu e-mail ou GitHub.
   A Muse não consegue criar essa conta no seu nome.
2. Suba esta pasta `app/` para um repositório no GitHub.
   (Se não souber como, peça ajuda: é só criar um repositório e
   enviar os arquivos desta pasta.)
3. No Render, clique em **New → Blueprint** e conecte o repositório.
   O arquivo `render.yaml` desta pasta já diz tudo: `npm install`
   e depois `npm start`.
4. Espere o deploy terminar e copie o link, que vai ser parecido com
   `https://xeque-global.onrender.com` (o nome exato aparece no painel).
5. Abra o link no seu celular e no celular da outra pessoa.
   Cada um cria a conta (nome + senha), entra na fila no mesmo ritmo
   e joga um contra o outro.

**Atenção:** no plano gratuito o servidor dorme após 15 minutos sem
uso. No primeiro acesso ele demora cerca de 1 minuto para acordar —
é normal, é só esperar. Os dados (contas, Elo) ficam num arquivo
`data.json` que pode ser apagado se o servidor reiniciar. Para o teste
está ótimo; para o app de verdade, o próximo passo é um banco de dados.

### B. Instalar como app no celular (PWA)

1. Abra o link do Render no navegador do celular.
2. No Android (Chrome): menu ⋮ → **Adicionar à tela inicial**.
   No iPhone (Safari): compartilhar → **Adicionar à Tela de Início**.
3. O ícone do Xeque Global aparece na tela inicial e abre em tela cheia,
   como um app normal.

### C. Testar no computador antes

```bash
npm install
npm start        # abre http://localhost:3000
npm test         # roda os 25 testes automáticos
```

Para testar com 2 jogadores no computador, abra o site em 2 navegadores
(ou numa aba anônima): crie 2 contas, entre na fila no mesmo ritmo e jogue.

## 2. Como funciona o login (e se esquecer a senha)

- Para entrar, use **nome de usuário + senha**.
- Tem um olhinho (👁️) em cada campo de senha para ver o que você digitou.
- Se o login não responder, ele agora sempre mostra uma mensagem:
  "Entrando…" enquanto confere, ou "Usuário ou senha incorretos".
- Esqueceu a senha? Na tela de login, toque em **Esqueci a senha**.
  Você vai precisar do **código de recuperação** — ele é gerado no
  Perfil, enquanto você está logado, e só vale uma vez. Gere o código
  agora e guarde num lugar seguro, antes de precisar dele.
- Conta antiga sem senha: na primeira vez, o app pede para você criar
  uma senha para proteger a conta. Seu Elo e seu perfil não se perdem.

## 3. Levar para a App Store (iPhone)

O app **ainda não está** na App Store. O passo a passo e o checklist
completo estão em `APP-STORE.md`. Resumo:

1. **Conta Apple Developer:** US$ 99 por ano, criada por você em
   developer.apple.com. A Muse não cria essa conta no seu nome.
2. **Empacotar:** o app web precisa virar um app iOS com Capacitor
   (o arquivo `capacitor.config.json` já está pronto). Isso precisa de
   um Mac com Xcode.
3. **Enviar para revisão:** no App Store Connect, com descrição,
   capturas de tela, política de privacidade e uma conta de teste.
4. **Torneio pago:** dentro do iPhone, a inscrição do torneio mensal
   precisa passar pelo sistema de compras da Apple (In-App Purchase).
   Decida isso antes de enviar (ver `APP-STORE.md`).

## 4. Google Play Store (Android)

Você também quer publicar no Google Play. Quando o app estiver pronto
para enviar, **a Muse vai pedir o acesso por um fluxo seguro** e você
passa seu login do Google por esse fluxo. **Não envie sua senha em chat**
— nem aqui, nem em nenhuma conversa.

## 5. O que tem no app

- Jogar online: lobby, fila, relógio, Elo, ranking e títulos
  (XMN 2100, XCM 2200, XM 2300, XMI 2400, XGM 2500; Kaique, fundador, 2500).
- Ritmos: Bullet, Blitz, Rápidas e Clássico. Variantes: Padrão, Chess960
  e Australiana.
- Treino: problemas do dia, acervo, Aprender a Jogar e Aberturas.
- Torneios: Suíço, Mata-mata e Todos contra todos.
- Ao Vivo: Mundial FIDE 2026 (Gukesh x Sindarov) e partidas do app.
- Migrar: vincular Lichess (KaiqueMG) e Chess.com (ShikamaruNara100,
  GMKaiqueMG) só com o nome de usuário — sem senha de lá. O Xeque Global
  não é afiliado ao Lichess nem ao Chess.com.

## 6. Arquivos importantes

| Arquivo | Para quê |
|---|---|
| `server.js` | O servidor do app (Node.js + WebSocket) |
| `public/index.html` | O app que aparece no celular |
| `public/manifest.webmanifest` | Faz o app ser instalável |
| `render.yaml` | Deploy no Render gratuito |
| `capacitor.config.json` | Empacotar para iOS/Android |
| `test.js` | Testes automáticos |
| `APP-STORE.md` | Checklist da App Store e do Google Play |
