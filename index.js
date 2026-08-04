// Inicializador enxuto do backend Wolf WhatsApp.
const ctx = require("./src/config/env");
require("./src/config/http.js")(ctx);
require("./src/config/supabase.js")(ctx);
require("./src/shared/estado.js")(ctx);
require("./src/shared/erros.js")(ctx);
require("./src/shared/numeros.js")(ctx);
require("./src/shared/identidade-cliente.js")(ctx);
require("./src/services/audio.js")(ctx);
require("./src/services/mensagens.js")(ctx);
require("./src/services/ia.js")(ctx);
require("./src/services/fluxo-ia-extensoes-config.js")(ctx);
require("./src/services/fluxo-ia-multimidia.js")(ctx);
require("./src/services/fluxo-documentos.js")(ctx);
require("./src/routes/fluxos.js")(ctx);
require("./src/services/assinatura-wolf.js")(ctx);
require("./src/services/assinatura-wolf-envelopes.js")(ctx);
require("./src/services/fluxo-ia-multimidia-bridge.js")(ctx);
require("./src/services/fluxo-ia-biblioteca.js")(ctx);
require("./src/services/fluxo-ia-normalizadores.js")(ctx);
require("./src/services/fluxo-ia-validacao-documentos.js")(ctx);
require("./src/services/fluxo-crm-continuacao.js")(ctx);
require("./src/services/fluxo-ia-retomada.js")(ctx);
require("./src/services/fluxo-ia-followups.js")(ctx);
require("./src/services/fluxo-ia-consulta-guard.js")(ctx);
require("./src/services/fluxo-ia-fila.js")(ctx);
require("./src/services/webjs-manager.js")(ctx);
require("./src/services/recuperacao.js")(ctx);
require("./src/services/waba-client.js")(ctx);
require("./src/jobs/templates-sync.js")(ctx);
require("./src/routes/templates.js")(ctx);
require("./src/routes/canais.js")(ctx);
require("./src/routes/mensagens.js")(ctx);
require("./src/routes/midias.js")(ctx);
require("./src/routes/validar-numeros.js")(ctx); // 🆕 higienização de lista (checa WhatsApp sem enviar mensagem)
require("./src/routes/webhook.js")(ctx);
require("./src/jobs/canais-heartbeat.js")(ctx);
require("./src/jobs/disparos-worker.js")(ctx);
require("./src/jobs/crm-automacoes-worker.js")(ctx);
require("./src/jobs/fluxo-ia-followups-worker.js")(ctx);
require("./src/routes/disparos.js")(ctx);
require("./src/routes/voip.js")(ctx);

if (require.main === module) {
  require("./src/startup")(ctx);
}

module.exports = ctx;