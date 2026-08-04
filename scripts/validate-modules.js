"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const indexPath = path.join(root, "index.js");
const indexSource = fs.readFileSync(indexPath, "utf8");
const originalSetInterval = global.setInterval;
const originalSetTimeout = global.setTimeout;

function timerStub() {
  return { unref() {}, ref() {} };
}

function fail(message) {
  throw new Error(message);
}

function moduleDependencies(modulePath) {
  const source = fs.readFileSync(modulePath, "utf8");
  const match = source.match(/\b(?:const|let|var)\s*\{([\s\S]*?)\}\s*=\s*ctx\s*;/);
  if (!match) return [];

  return match[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split(":")[0].trim())
    .filter((entry) => /^[A-Za-z_$][\w$]*$/.test(entry));
}

function expressRoutes(app) {
  const stack = (app.router && app.router.stack) || (app._router && app._router.stack) || [];
  return stack.filter((layer) => layer.route);
}

async function main() {
  global.setInterval = timerStub;
  global.setTimeout = timerStub;

  const ctx = require(path.join(root, "src", "config", "env.js"));
  const modules = [...indexSource.matchAll(/require\(["'](\.\/src\/[^"']+)["']\)\(ctx\)/g)]
    .map((match) => match[1])
    .filter((modulePath) => modulePath !== "./src/startup");

  if (modules.length !== 40) {
    fail(`index.js deveria carregar 40 módulos antes do startup; encontrou ${modules.length}`);
  }

  for (const relativeModule of modules) {
    const absoluteModule = path.resolve(root, relativeModule);
    const missing = moduleDependencies(absoluteModule).filter((name) => !(name in ctx));
    if (missing.length) {
      fail(`${relativeModule}: dependência(s) ainda não disponível(is) no ctx: ${missing.join(", ")}`);
    }

    const register = require(absoluteModule);
    if (typeof register !== "function") {
      fail(`${relativeModule}: o módulo não exporta uma função de registro`);
    }
    register(ctx);
  }

  const startupPath = path.join(root, "src", "startup.js");
  const startupMissing = moduleDependencies(startupPath).filter((name) => !(name in ctx));
  if (startupMissing.length) {
    fail(`./src/startup.js: dependência(s) ausente(s): ${startupMissing.join(", ")}`);
  }
  const originalListen = ctx.app.listen;
  ctx.app.listen = () => ({ close() {} });
  require(startupPath)(ctx);
  ctx.app.listen = originalListen;

  const expectedFunctions = [
    "criarSessaoWebjs",
    "criarSessaoWaba",
    "reconectarCanalSilencioso",
    "formatarErroMetaWaba",
    "processarDisparo",
    "processarDisparoWaba",
    "mapearStatusMeta",
    "restaurarCanaisWebjsNoBoot",
    "atualizarStatusCanal",
    "sincronizarCanalTemplates",
    "verificarAutomacoesCrm",
    "analisarMidiaFluxoIA",
    "executarFluxoComBibliotecaIA",
    "enviarMaterialBibliotecaIA",
  ];
  const missingFunctions = expectedFunctions.filter((name) => typeof ctx[name] !== "function");
  if (missingFunctions.length) {
    fail(`função(ões) principal(is) ausente(s): ${missingFunctions.join(", ")}`);
  }
  if (!(ctx.processadoresNoExtensoes instanceof Map)
    || !ctx.processadoresNoExtensoes.has("gerar_documento")
    || !ctx.processadoresNoExtensoes.has("validar_assinatura")
    || !ctx.processadoresNoExtensoes.has("assinatura_wolf")) {
    fail("módulos de documentos/assinatura não registraram os blocos no ponto genérico de extensões");
  }

  const authDir = path.join(root, ".wwebjs_auth");
  let sessoesWebjsDetectadas = 0;
  if (fs.existsSync(authDir)) {
    const canaisComSessao = fs.readdirSync(authDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("session-canal_"))
      .map((entry) => entry.name.slice("session-canal_".length));
    sessoesWebjsDetectadas = canaisComSessao.length;
    const sessoesNaoDetectadas = canaisComSessao.filter((canalId) => !ctx.sessaoWebjsSalva(canalId));
    if (sessoesNaoDetectadas.length) {
      fail(`sessão(ões) WebJS existente(s) não detectada(s): ${sessoesNaoDetectadas.join(", ")}`);
    }
  }

  console.log(`SESSOES_WEBJS_OK: ${sessoesWebjsDetectadas} sessão(ões) salva(s) detectada(s)`);

  const testCanalId = "__validacao_waba__";
  const testSession = ctx.criarSessaoWaba({
    canalId: testCanalId,
    workspaceId: "__validacao__",
    nome: "Validação local",
    numero: "5500000000000",
  });
  if (testSession !== ctx.sessoes[testCanalId] || testSession.tipo !== "waba") {
    fail("criarSessaoWaba não registrou a sessão no estado compartilhado");
  }
  delete ctx.sessoes[testCanalId];

  const routes = expressRoutes(ctx.app);
  if (routes.length !== 68) {
    fail(`quantidade de rotas incorreta: esperadas 68, encontradas ${routes.length}`);
  }


  execFileSync(process.execPath, [path.join(root, "scripts", "test-fluxo-ia-multimidia.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-biblioteca.test.js")], {
    cwd: root,
    stdio: "inherit",
  });


  execFileSync(process.execPath, [path.join(root, "scripts", "test-identidade-fila.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "test-estrutura-fluxo.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-followups.test.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "test-fluxo-ia-confirmacao.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-normalizadores.test.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "test-fluxo-ia-extensoes-isoladas.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "assinatura-wolf.test.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "assinatura-wolf-envelopes.test.js")], {
    cwd: root,
    stdio: "inherit",
  });

  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-validacao-documentos.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-documentos-clientes.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "corrigir-fluxo-24-rg.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-consulta-guard.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "bloqueio-pos-finalizacao.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-validator.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "corrigir-variaveis-internas-fluxo-ia.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-multimidia-bridge-concorrencia.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-followups-worker-reenvio.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-followups-fallthrough.test.js")], {
    cwd: root,
    stdio: "inherit",
  });
  execFileSync(process.execPath, [path.join(root, "scripts", "fluxo-ia-retomada.test.js")], {
    cwd: root,
    stdio: "inherit",
  });

  console.log(`VALIDACAO_OK: ${modules.length + 2} módulos, ${routes.length} rotas e dependências em ordem`);
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(`VALIDACAO_ERRO: ${error.stack || error}`);
    process.exit(1);
  })
  .finally(() => {
    global.setInterval = originalSetInterval;
    global.setTimeout = originalSetTimeout;
  });
