"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");

function ler(relativo) {
  return fs.readFileSync(path.join(root, relativo), "utf8");
}

function exigir(condicao, mensagem) {
  if (!condicao) throw new Error(mensagem);
}

function contem(texto, trecho, mensagem) {
  exigir(texto.includes(trecho), mensagem || `Trecho ausente: ${trecho}`);
}

function naoContem(texto, trecho, mensagem) {
  exigir(!texto.includes(trecho), mensagem || `Trecho proibido encontrado: ${trecho}`);
}

const index = ler("index.js");
const fluxos = ler("src/routes/fluxos.js");
const mensagens = ler("src/services/mensagens.js");
const webhook = ler("src/routes/webhook.js");
const webjs = ler("src/services/webjs-manager.js");
const retomada = ler("src/services/fluxo-ia-retomada.js");
const crm = ler("src/jobs/crm-automacoes-worker.js");
const identidade = ler("src/shared/identidade-cliente.js");
const fila = ler("src/services/fluxo-ia-fila.js");

contem(index, 'require("./src/shared/identidade-cliente.js")(ctx);', "Identidade compartilhada não foi carregada");
contem(index, 'require("./src/services/fluxo-ia-fila.js")(ctx);', "Fila por cliente não foi carregada");
exigir(
  index.indexOf("fluxo-ia-retomada.js") < index.indexOf("fluxo-ia-fila.js"),
  "A fila precisa envolver a retomada, e não o contrário"
);

contem(identidade, "normalizarNumeroCliente", "Normalização canônica de telefone ausente");
contem(identidade, "escolherSessaoCliente", "Escolha determinística de sessão ausente");
contem(fila, "fluxoIaFilas", "Fila serializada por cliente ausente");

contem(mensagens, "filasSalvarMensagem", "Persistência de mensagens ainda está sujeita a corrida");
contem(mensagens, "ctx.chaveCliente", "Persistência não usa a identidade canônica do cliente");
exigir(
  /atendente:\s*vendedor[\s\S]{0,360}bloqueado_ia:\s*false[\s\S]{0,160}bloqueado_fluxo:\s*false[\s\S]{0,160}bloqueado_typebot:\s*false/.test(mensagens),
  "Atribuir vendedor pela roleta nao pode equivaler ao clique manual em Parar BOT"
);

contem(webhook, "verificarBloqueioManualBot", "WABA não verifica o bloqueio manual do BOT");
contem(webhook, "await ctx.executarFluxo(", "WABA está ignorando os wrappers do motor");
contem(webjs, "verificarBloqueioManualBot", "WebJS não verifica o bloqueio manual do BOT");
contem(webjs, "await ctx.executarFluxo(", "WebJS está ignorando os wrappers do motor");

contem(
  fluxos,
  "async function finalizarSessaoFluxo(workspaceId, numero)",
  "O nucleo estavel de 17/07 perdeu a finalizacao de sessao"
);
contem(
  fluxos,
  "await finalizarSessaoFluxo(workspaceId, numero);",
  "O nucleo estavel de 17/07 deixou de finalizar a sessao"
);
naoContem(fluxos, "bloqueadoAte", "Foi reintroduzido bloqueio artificial de 24 horas");

contem(retomada, "mensagemCliente,", "Retomada não encaminha a mensagem real do cliente");
naoContem(
  retomada,
  "Quero continuar exatamente de onde paramos. Retome usando os dados",
  "Retomada ainda substitui a mensagem real por instrução sintética"
);
contem(retomada, "await reativarSessao(ctx, ativa, sessoes);", "Retomada não elimina sessões ativas duplicadas");

contem(crm, "await ctx.executarFluxo(", "Automação do CRM está ignorando o motor atual");
for (const campo of ["bloqueado_fluxo", "bloqueado_ia", "bloqueado_typebot", "bloqueado_ate"]) {
  contem(crm, `${campo}:`, `Automação do CRM não redefine ${campo}`);
}

console.log("FLUXO_ESTRUTURA_OK: identidade, fila, retomada, bloqueio manual e CRM validados");
