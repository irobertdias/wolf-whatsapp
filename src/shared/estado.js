module.exports = function carregar_estado(ctx) {
  let {
    fs,
    execSync,
    supabase
  } = ctx;

// Recuperação de histórico sempre roda em baixa prioridade. Apenas um canal é
// lido por vez e qualquer mensagem ao vivo pausa o trabalho daquele canal.
const sessoes = {};
const jobsRecuperacao = new Map();
const jobAtivoPorCanal = new Map();
const filaRecuperacao = [];
const ultimaMensagemAoVivoPorCanal = new Map();
const operacoesWebjsEmAndamento = new Set();
let processandoFilaRecuperacao = false;

// O PM2 envia SIGINT/SIGTERM antes de reiniciar. Fechamos todos os navegadores
// em paralelo e usamos um prazo curto para o restart não ficar preso em um
// Chromium que já esteja travado.
let encerramentoEmAndamento = false;

async function encerrarParaReinicio(sinal) {
  if (encerramentoEmAndamento) return;
  encerramentoEmAndamento = true;
  const clientes = Object.values(sessoes)
    .filter(sessao => sessao?.tipo === "webjs" && sessao?.client)
    .map(sessao => sessao.client);

  console.log(`🧹 [${sinal}] Fechando ${clientes.length} sessão(ões) WebJS antes do reinício...`);
  const fechamento = Promise.allSettled(clientes.map(client => Promise.resolve().then(() => client.destroy())));
  await Promise.race([
    fechamento,
    new Promise(resolve => setTimeout(resolve, 1200)),
  ]);
  process.exit(0);
}

process.once("SIGINT", () => { encerrarParaReinicio("SIGINT").catch(() => process.exit(0)); });
process.once("SIGTERM", () => { encerrarParaReinicio("SIGTERM").catch(() => process.exit(0)); });

// ─── UTILITÁRIOS ─────────────────────────────────────────────────────────────

function matarChromium() {
  try { execSync("pkill -9 -f chromium || true", { stdio: "ignore" }); } catch (e) {}
  try { execSync("pkill -9 -f chrome || true", { stdio: "ignore" }); } catch (e) {}
}

function detectarChromium() {
  const candidatos = ["/snap/bin/chromium","/usr/bin/chromium-browser","/usr/bin/chromium","/usr/bin/google-chrome","/usr/bin/google-chrome-stable"];
  for (const c of candidatos) { try { if (fs.existsSync(c)) return c; } catch (e) {} }
  return "/usr/bin/chromium-browser";
}

const CHROMIUM_PATH = detectarChromium();
console.log(`🌐 Chromium detectado: ${CHROMIUM_PATH}`);

// 🆕 ═══════════════════════════════════════════════════════════════════════
// TRANSCRIÇÃO DE ÁUDIO — converte áudio do cliente em texto via OpenAI Whisper

async function validarCanalDoWorkspace(canalId, workspaceId) {
  if (!canalId || !workspaceId) return { ok: false, motivo: "canalId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("conexoes").select("id, workspace_id").eq("id", canalId).maybeSingle();
    if (!data) return { ok: false, motivo: "canal não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a canal ${canalId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "canal não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando canal: " + e.message }; }
}

async function validarTemplateDoWorkspace(templateId, workspaceId) {
  if (!templateId || !workspaceId) return { ok: false, motivo: "templateId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("templates_waba").select("id, workspace_id, canal_id, meta_template_name, meta_template_id, idioma, waba_id").eq("id", templateId).maybeSingle();
    if (!data) return { ok: false, motivo: "template não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a template ${templateId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "template não pertence a este workspace" };
    }
    return { ok: true, template: data };
  } catch (e) { return { ok: false, motivo: "erro validando template: " + e.message }; }
}

async function validarConexaoVoipDoWorkspace(conexaoId, workspaceId) {
  if (!conexaoId || !workspaceId) return { ok: false, motivo: "conexaoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("conexoes_voip").select("*").eq("id", conexaoId).maybeSingle();
    if (!data) return { ok: false, motivo: "conexão VOIP não encontrada" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a conexão VOIP ${conexaoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "conexão VOIP não pertence a este workspace" };
    }
    return { ok: true, conexao: data };
  } catch (e) { return { ok: false, motivo: "erro validando conexão VOIP: " + e.message }; }
}

async function validarDisparoDoWorkspace(disparoId, workspaceId) {
  if (!disparoId || !workspaceId) return { ok: false, motivo: "disparoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("disparos").select("id, workspace_id").eq("id", disparoId).maybeSingle();
    if (!data) return { ok: false, motivo: "disparo não encontrado" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a disparo ${disparoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "disparo não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando disparo: " + e.message }; }
}

async function validarLigacaoDoWorkspace(ligacaoId, workspaceId) {
  if (!ligacaoId || !workspaceId) return { ok: false, motivo: "ligacaoId e workspaceId obrigatórios" };
  try {
    const { data } = await supabase.from("ligacoes").select("id, workspace_id").eq("id", ligacaoId).maybeSingle();
    if (!data) return { ok: false, motivo: "ligação não encontrada" };
    if (String(data.workspace_id) !== String(workspaceId)) {
      console.warn(`🚨 [SEGURANÇA] Tentativa de acesso a ligação ${ligacaoId} (ws ${data.workspace_id}) por ${workspaceId} — bloqueado`);
      return { ok: false, motivo: "ligação não pertence a este workspace" };
    }
    return { ok: true };
  } catch (e) { return { ok: false, motivo: "erro validando ligação: " + e.message }; }
}

// ─── ROTAS BÁSICAS ───────────────────────────────────────────────────────────

  Object.assign(ctx, {
    sessoes,
    jobsRecuperacao,
    jobAtivoPorCanal,
    filaRecuperacao,
    ultimaMensagemAoVivoPorCanal,
    operacoesWebjsEmAndamento,
    processandoFilaRecuperacao,
    encerramentoEmAndamento,
    encerrarParaReinicio,
    matarChromium,
    detectarChromium,
    CHROMIUM_PATH,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    validarConexaoVoipDoWorkspace,
    validarDisparoDoWorkspace,
    validarLigacaoDoWorkspace
  });
  return ctx;
};
