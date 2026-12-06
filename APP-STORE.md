# Xeque Global na App Store — o que falta (checklist)

O app já está pronto em forma de PWA + servidor portátil (esta pasta).
**Ele ainda NÃO está publicado na App Store.** Publicar na Apple tem
passos que só o Kaique pode fazer, porque envolvem conta, pagamento e
um Mac. Nada disso foi criado aqui, e nenhuma credencial foi usada.

## 1. O que já está pronto ✅

- App instalável (PWA): manifest, service worker, ícones 192/512 e
  Apple Touch Icon, tela cheia no celular.
- Servidor portátil no Render gratuito (`render.yaml`).
- Login com senha (hash), recuperação de senha, mostrar/ocultar senha.
- Política de Privacidade (`public/privacidade.html`) e Termos de Uso
  (`public/termos.html`) — a Apple exige os dois, com link público.
- Ícone do app e nome "Xeque Global".

## 2. O que só o Kaique pode fazer 🔑

| Item | Detalhe |
|---|---|
| Conta Apple Developer | US$ 99 por ano, em developer.apple.com, com o Apple ID dele. A Muse **não** cria essa conta em nome dele. |
| Um Mac com Xcode | Para gerar o projeto iOS e enviar o app. Sem Mac, dá para usar um serviço de build na nuvem (ex.: EAS Build), mas a conta Apple continua sendo dele. |
| Empacotar com Capacitor | `npx cap init` → `npx cap add ios` → `npx cap sync` → abrir no Xcode e enviar pelo App Store Connect. O `capacitor.config.json` desta pasta já aponta para o servidor do Render. |
| Conta de teste para a revisão | A Apple testa o app antes de aprovar: é preciso criar um usuário de teste (ex.: `teste@xequeglobal`) e colocar login e senha no App Store Connect. |
| Descrição, capturas de tela e categoria | Textos em português, capturas de tela do app no iPhone, categoria "Jogos" ou "Esportes". |
| Privacidade no App Store Connect | Preencher o formulário de privacidade da Apple (quais dados o app coleta — ver `public/privacidade.html`). |

## 3. Atenção: dinheiro dentro do app 💰

- **Torneio mensal com prêmio (R$ 100, inscrição R$ 1 a R$ 5):** a Apple
  exige que compras dentro do app usem o sistema dela (In-App Purchase),
  e ela fica com uma parte (15% a 30%). Não dá para cobrar inscrição
  por Pix ou cartão direto dentro do app iOS sem passar por ela.
- **Regra prática:** o torneio pago só pode ser vendido no iOS via
  In-App Purchase, ou o app precisa deixar claro que a inscrição é feita
  fora do app (no site). Isso precisa ser decidido antes de enviar.
- **Taxa de 10% da sobra** (ideia do Kaique): precisa estar escrita nas
  regras de cada torneio, de forma transparente, antes da inscrição.

## 4. Google Play Store (Android) 🤖

O Kaique também quer publicar no Google Play. O caminho é parecido, mas
com conta Google Play (US$ 25, pagamento único):

- **Não envie sua senha em chat.** Quando o app estiver pronto, a Muse
  vai pedir acesso por um fluxo seguro, e você passa seu login do Google
  por esse fluxo — nunca cole senha aqui na conversa.
- O mesmo app (PWA) pode ser empacotado para Android com Capacitor
  (`npx cap add android`) ou publicado como PWA na Play Store (via
  Bubblewrap/TWA), usando o mesmo servidor do Render.

## 5. Ordem sugerida

1. Testar o app com outra pessoa pelo link do Render (grátis).
2. Decidir o modelo do torneio pago (In-App Purchase ou inscrição fora do app).
3. Criar a conta Apple Developer (US$ 99/ano).
4. Empacotar com Capacitor num Mac e enviar para revisão.
5. Enquanto a Apple revisa (geralmente 1 a 3 dias), publicar no Google Play.
