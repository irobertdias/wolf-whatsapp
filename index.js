// Entrada enxuta do backend Wolf WhatsApp.
// Cada responsabilidade fica em seu proprio modulo dentro de src/.
const ctx = require("./src/core/runtime");

require("./src/services/fluxos")(ctx);
require("./src/services/sessoes")(ctx);
require("./src/routes/conexoes-mensagens")(ctx);
require("./src/routes/webhook")(ctx);
require("./src/routes/waba")(ctx);
require("./src/routes/disparos")(ctx);
require("./src/routes/templates")(ctx);
require("./src/routes/voip")(ctx);

if (require.main === module) {
  require("./src/startup")(ctx);
}

module.exports = ctx;
