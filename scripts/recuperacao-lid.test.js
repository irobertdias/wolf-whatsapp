"use strict";
const assert = require("assert");
(async () => {
  const ctx = { sessoes: {}, LocalAuth: class {}, supabase: {}, jobsRecuperacao: new Map(), jobAtivoPorCanal: new Map(), filaRecuperacao: [], ultimaMensagemAoVivoPorCanal: new Map(), processandoFilaRecuperacao: false, formatarNumero: numero => "+" + numero, normalizarNumero: valor => String(valor || "").replace(/\D/g, ""), sessaoWebjsSalva: () => true, limparLocksSessaoWebjs: () => {}, distribuirViaRoleta: async () => null, getConfigCanal: async () => null, criarSessaoWebjs: () => null };
  require("../src/services/recuperacao")(ctx);
  const lid = "119641313697969@lid";
  const client = {
    getContactById: async () => ({ id: { _serialized: lid, user: "119641313697969" }, pushname: "Netacha" }),
    getContactLidAndPhone: async ids => [{ lid: ids[0], pn: "558597827288@c.us" }],
    pupPage: { evaluate: async () => null },
  };
  const mensagem = { fromMe: false, from: lid, _data: { notifyName: "Netacha" } };
  const contato = await ctx.contatoRecuperadoWebjs(client, mensagem, new Map());
  assert.deepStrictEqual(contato, { numero: "558597827288", nome: "Netacha" });
  console.log("RECUPERACAO_LID_OK: LID convertido em telefone real sem descartar mensagem");
})().catch(error => { console.error(error); process.exit(1); });
