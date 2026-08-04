"use strict";
const assert = require("assert");
(async () => {
  const chatId = "5511999999999@c.us";
  const outraId = "5521888888888@c.us";
  const criarMsg = (id, corpo) => ({ id: { _serialized: id + "_MSG", remote: { _serialized: id }, fromMe: false }, t: 1722300000, type: "chat", body: corpo, isNotification: false });
  const mensagensGlobais = [criarMsg(chatId, "mensagem correta"), criarMsg(outraId, "mensagem errada")];
  const chatVazio = { msgs: { getModelsArray: () => [] } };
  const colecoes = { Chat: { get: () => chatVazio, find: async () => chatVazio }, Msg: { getModelsArray: () => mensagensGlobais } };
  global.window = {
    WWebJS: { getChat: async () => chatVazio, getMessageModel: msg => ({ id: { _serialized: msg.id._serialized, fromMe: false }, _data: { id: { _serialized: msg.id._serialized }, t: msg.t }, body: msg.body, type: msg.type, timestamp: msg.t, fromMe: false, from: msg.id.remote._serialized, to: "", hasMedia: false }) },
    require: nome => {
      if (nome === "WAWebCollections") return colecoes;
      if (nome === "WAWebChatLoadMessages") return { loadEarlierMsgs: async () => [] };
      if (nome === "WAWebWidFactory") return { createWid: id => id };
      throw new Error("modulo inesperado: " + nome);
    },
  };
  const ctx = { sessoes: {}, LocalAuth: class {}, supabase: {}, jobsRecuperacao: new Map(), jobAtivoPorCanal: new Map(), filaRecuperacao: [], ultimaMensagemAoVivoPorCanal: new Map(), processandoFilaRecuperacao: false, formatarNumero: String, normalizarNumero: String, sessaoWebjsSalva: () => true, limparLocksSessaoWebjs: () => {}, distribuirViaRoleta: async () => null, getConfigCanal: async () => null, criarSessaoWebjs: () => null };
  require("../src/services/recuperacao")(ctx);
  const client = { pupPage: { evaluate: (fn, ...args) => fn(...args) } };
  const resultado = await ctx.buscarMensagensRecuperacaoDireto(client, chatId, 250);
  assert.strictEqual(resultado.length, 1);
  assert.strictEqual(resultado[0].body, "mensagem correta");
  assert.strictEqual(resultado[0].from, chatId);
  delete global.window;
  console.log("RECUPERACAO_MENSAGENS_DIRETAS_OK: chat vazio recuperado pela coleção global sem misturar JIDs");
})().catch(error => { delete global.window; console.error(error); process.exit(1); });
