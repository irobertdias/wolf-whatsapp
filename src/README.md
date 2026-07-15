# Estrutura do backend Wolf WhatsApp

O `index.js` apenas carrega os módulos na ordem correta. As URLs públicas permaneceram iguais.

- `core/runtime.js`: Express, Supabase, estado compartilhado, utilitários e envio base.
- `services/fluxos.js`: motor de fluxos e execução dos blocos.
- `services/sessoes.js`: criação e eventos das sessões WebJS e WABA.
- `routes/conexoes-mensagens.js`: conexão, recuperação, atendimento, envio e mídias.
- `routes/webhook.js`: webhook oficial da Meta.
- `routes/waba.js`: registro, status e testes da API oficial.
- `routes/disparos.js`: criação, processamento, pausa, retomada e agendamento.
- `routes/templates.js`: modelos WABA e sincronização com a Meta.
- `routes/voip.js`: conexões e chamadas VoIP.
- `startup.js`: carregamento dos canais e início do servidor.

Os módulos compartilham o contexto criado em `core/runtime.js`. Ao criar uma nova rota ou serviço, registre-o no `index.js` antes de `startup.js`.

Antes de implantar, execute `node --check` no `index.js` e em todos os arquivos JavaScript de `src`.
