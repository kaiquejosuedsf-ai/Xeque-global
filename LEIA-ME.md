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
`data.json` que é apagado a cada atualização do site. Para o teste
está ótimo; para o app de verdade, use o banco de dados da seção 2
abaixo — com ele, nada se perde nas atualizações.

## 2. Banco de dados de verdade (Postgres no Neon, grátis)

Sem banco, cada atualização do site no Render apaga as contas, o Elo,
as vitórias/empates/derrotas, as partidas e os torneios. Com o banco,
tudo fica gravado e sobrevive às atualizações.

O banco é o **Neon** (Postgres na nuvem, plano free): 1 GB por projeto,
100 CU-hours por mês, sem limite de tempo e sem cartão de crédito. O
banco dorme após 5 minutos sem uso e acorda sozinho na próxima
consulta. Você precisa criar a conta — a Muse não cria conta no Neon
no seu nome.

1. Abra **neon.tech** e crie a conta com o seu login do Google.
2. Crie um projeto novo (escolha a região mais perto, por exemplo
   US East). Dê o nome que quiser, por exemplo `xeque-global`.
3. Na tela do projeto, copie a **connection string** (começa com
   `postgres://...` e tem `sslmode=require` no fim). Ela é a senha do
   banco: **nunca mande ela em chat** nem cole em nenhum arquivo.
4. No Render, abra o serviço `xeque-global` → **Environment** →
   **Add Environment Variable**: chave `DATABASE_URL`, valor = a
   connection string que você copiou. Salve — o Render reinicia o
   site sozinho com o banco ligado.
5. Pronto: a partir daí o site grava tudo no Postgres (tabela
   `xeque_state`, uma só linha com o estado inteiro). Dá para ver
   em que modo o site está em `https://xeque-global.onrender.com/api/health`,
   no campo `storage`: `"postgres"` ou `"data.json"`.

Sem a `DATABASE_URL`, o site continua a funcionar do jeito de antes,
só com o `data.json` (efémero). Na primeira vez que o site liga com o
banco vazio, ele importa o `data.json` local, se existir — no Render
o arquivo já começa vazio, por isso depois de ligar o banco cada
jogador precisa criar a conta uma vez; depois disso, a conta fica
gravada para sempre.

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
npm test         # roda os 90 testes automáticos
```

Para testar com 2 jogadores no computador, abra o site em 2 navegadores
(ou numa aba anônima): crie 2 contas, entre na fila no mesmo ritmo e jogue.

## 3. Como funciona o login (e se esquecer a senha)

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

## 4. Levar para a App Store (iPhone)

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

## 5. Google Play Store (Android)

Você também quer publicar no Google Play. Quando o app estiver pronto
para enviar, **a Muse vai pedir o acesso por um fluxo seguro** e você
passa seu login do Google por esse fluxo. **Não envie sua senha em chat**
— nem aqui, nem em nenhuma conversa.

## 6. O que tem no app

- Jogar online: lobby, fila, relógio, Elo, ranking e títulos
  (XMA 2000, XMN 2100, XCM 2200, XM 2300, XMI 2400, XGM 2500; Kaique, fundador, 2500).
- Ritmos: Bullet, Blitz, Rápidas e Clássico. Variantes: Padrão, Chess960
  e Australiana.
- Treino: problemas do dia, acervo, Aprender a Jogar e Aberturas.
- Torneios: Suíço, Mata-mata e Todos contra todos.
- Ao Vivo: Mundial FIDE 2026 (Gukesh x Sindarov) e partidas do app.
- Migrar: vincular Lichess (KaiqueMG) e Chess.com (ShikamaruNara100,
  GMKaiqueMG) só com o nome de usuário — sem senha de lá. O Xeque Global
  não é afiliado ao Lichess nem ao Chess.com.

## 7. Arquivos importantes

| Arquivo | Para quê |
|---|---|
| `server.js` | O servidor do app (Node.js + WebSocket) |
| `public/index.html` | O app que aparece no celular |
| `public/manifest.webmanifest` | Faz o app ser instalável |
| `render.yaml` | Deploy no Render gratuito (declara a variável `DATABASE_URL`, que você preenche no painel do Render — ver seção 2) |
| `capacitor.config.json` | Empacotar para iOS/Android |
| `test.js` | Testes automáticos |
| `APP-STORE.md` | Checklist da App Store e do Google Play |
| `public/robots.txt` | Diz ao Google o que pode indexar; aponta o sitemap |
| `public/sitemap.xml` | Lista das páginas públicas para o Google |

## 8. Cadastrar o site no Google (Search Console, grátis)

O site já está preparado: título e descrição em português, Open Graph,
`robots.txt` e `sitemap.xml`. Falta só o Kaique registar o site no
Google Search Console (é o painel do Google que diz se o site aparece
nas buscas). A Muse não consegue fazer isso no lugar dele, porque
precisa do login Google dele.

1. Abra https://search.google.com/search-console e entre com o seu
   Google (kaiquejosuedsf@gmail.com).
2. Clique em **Adicionar propriedade** (ou "Add property") e escolha
   **Prefixo do URL**. Digite exatamente:
   `https://xeque-global.onrender.com/` e confirme.
3. O Google vai pedir para provar que o site é seu. Escolha a opção
   **Tag HTML** (meta tag). Ele vai dar um código parecido com
   `<meta name="google-site-verification" content="CÓDIGO">`.
4. Copie essa meta tag e cole no `public/index.html`, no lugar do
   comentário que diz "Verificação do Google Search Console" (logo
   abaixo do título da página). Suba a mudança para o GitHub — o
   Render atualiza o site sozinho em alguns minutos.
5. Volte ao Search Console e clique em **Verificar**. Se der certo,
   o Google confirma que o site é seu.
6. No menu do Search Console, abra **Sitemaps** e envie
   `https://xeque-global.onrender.com/sitemap.xml`.
7. Para acelerar, abra **Inspecionar URL**, digite
   `https://xeque-global.onrender.com/` e clique em
   **Solicitar indexação**.

Depois disso, o Google leva de algumas horas a alguns dias para
mostrar o site nas buscas por "Xeque Global" e "xadrez online".
O site continua aberto para todo mundo mesmo antes de aparecer no
Google: qualquer pessoa entra pelo link e cria a conta dentro do site.
