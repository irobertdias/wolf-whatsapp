"use strict";

const assert = require("assert");

let clientesCriados = 0;
let inicializacoes = 0;
let injectAtivos = 0;
let injectMaximos = 0;

class ClientMock {
  constructor() { this.eventos = {}; clientesCriados++; }
  on(nome, fn) { this.eventos[nome] = fn; }
  async inject() {
    injectAtivos++;
    injectMaximos = Math.max(injectMaximos, injectAtivos);
    await new Promise(resolve => setTimeout(resolve, 10));
    injectAtivos--;
  }
  async initialize() {
    inicializacoes++;
    await Promise.all([this.inject(), this.inject()]);
  }
  async destroy() {}
}

(async () => {
  const sessoes = {};
  const ctx = {
    sessoes, Client: ClientMock, LocalAuth: class {}, qrcode: { toDataURL: async () => "qr" },
    fs: require("fs"), path: require("path"), AUDIOS_DIR: ".", supabase: {},
    ultimaMensagemAoVivoPorCanal: new Map(), CHROMIUM_PATH: "chromium",
    formatarNumero: String, normalizarNumero: String, numeroValido: () => true,
    sessaoWebjsSalva: () => true, transcreverAudio: async () => null,
    obterApiKeyTranscricao: async () => null, salvarMensagem: async () => null,
    getConfigCanal: async () => null, responderComIA: async () => null,
    responderComTypebot: async () => [], enviarRespostaWebjs: async () => true,
    executarFluxo: async () => null, verificarBloqueioManualBot: async () => ({ bloqueado: false }),
    criarErroBotBloqueado: () => new Error("bloqueado"), atualizarStatusCanal: async () => null,
    autoReconnectUltimaTentativa: {}, reconectarCanalSilencioso: async () => null,
  };
  require("../src/services/webjs-manager")(ctx);
  const config = { canalId: 25, workspaceId: "abccompany", nome: "MEL", modo: "ia" };
  const primeira = ctx.criarSessaoWebjs(config);
  const segunda = ctx.criarSessaoWebjs({ ...config, prompt: "atualizado" });
  assert.strictEqual(primeira, segunda, "criou duas sessoes durante a mesma inicializacao");
  assert.strictEqual(clientesCriados, 1, "criou dois Clients para o mesmo canal");
  await primeira.inicializacaoPromise;
  assert.strictEqual(inicializacoes, 1, "initialize executou mais de uma vez");
  assert.strictEqual(injectMaximos, 1, "inject executou em paralelo e pode duplicar bindings");
  assert.strictEqual(primeira.configIA.prompt, "atualizado", "configuracao nova nao foi aplicada na sessao reutilizada");
  console.log("WEBJS_INSTANCIA_UNICA_OK: dedupe, initialize unico e inject serial validados");
})().catch(error => { console.error(error); process.exit(1); });
