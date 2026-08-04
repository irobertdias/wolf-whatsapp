module.exports = function carregar_audio(ctx) {
  let {
    fs,
    path
  } = ctx;

// ═══════════════════════════════════════════════════════════════════════
// Quando cliente manda áudio, fluxo/IA/typebot não conseguem processar.
// Esta função baixa o arquivo de áudio salvo, manda pra Whisper API e
// devolve a transcrição em PT-BR.
//
// Requer: OPENAI_API_KEY no .env (chave da OpenAI — a mesma do GPT)
// Custo: ~$0.006 por minuto de áudio (~R$ 0,03/min)
// Devolve: string com transcrição, ou "" se falhar/sem chave/áudio inválido
async function obterApiKeyTranscricao(config = {}) {
  if (config.apiKey) return String(config.apiKey);
  const fluxoId = Number(config.fluxoId || config.fluxo_id || 0);
  const workspaceId = String(config.workspaceId || config.workspace_id || "").trim();
  if (fluxoId > 0 && workspaceId) {
    try {
      const { data, error } = await ctx.supabase.from("fluxos")
        .select("nos")
        .eq("id", fluxoId)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      if (error) throw error;
      const noComChave = (Array.isArray(data?.nos) ? data.nos : []).find(no => {
        const tipo = String(no?.tipo || no?.type || "");
        const dados = no?.dados || no?.data || {};
        return tipo === "fluxo_ia" && String(dados.apiKey || "").trim();
      });
      const chaveFluxo = noComChave?.dados?.apiKey || noComChave?.data?.apiKey || "";
      if (chaveFluxo) return String(chaveFluxo);
    } catch (erro) {
      console.error("[Audio] Erro ao buscar chave do fluxo do workspace:", erro.message);
    }
  }
  return String(process.env.OPENAI_API_KEY || "");
}

async function transcreverAudio(filepath, apiKey) {
  if (!apiKey) {
    console.warn("⚠️ [Whisper] Sem apiKey — pulando transcrição");
    return "";
  }
  try {
    if (!fs.existsSync(filepath)) {
      console.warn(`⚠️ [Whisper] Arquivo não existe: ${filepath}`);
      return "";
    }
    // Lê arquivo como buffer e cria Blob (Node 18+ tem File/Blob/FormData nativos)
    const fileBuffer = fs.readFileSync(filepath);
    const fileBlob = new Blob([fileBuffer]);
    const filename = path.basename(filepath);

    const fd = new FormData();
    fd.append("file", fileBlob, filename);
    fd.append("model", "whisper-1");
    fd.append("language", "pt"); // português — força reconhecimento PT-BR
    fd.append("response_format", "json");

    const resp = await fetch("https://api.openai.com/v1/audio/transcriptions", {
      method: "POST",
      headers: { "Authorization": `Bearer ${apiKey}` },
      body: fd
    });

    if (!resp.ok) {
      const errText = await resp.text();
      console.error(`❌ [Whisper] API ${resp.status}: ${errText.substring(0, 200)}`);
      return "";
    }

    const data = await resp.json();
    const texto = (data?.text || "").trim();
    if (!texto) console.warn("⚠️ [Whisper] Resposta vazia da API");
    return texto;
  } catch (err) {
    console.error("❌ [Whisper] Erro:", err.message);
    return "";
  }
}

// 🆕 ═══════════════════════════════════════════════════════════════════════
// DEDUPE DE WEBHOOK META — cache em memória de wamids já processados
// ═══════════════════════════════════════════════════════════════════════
// A verificação no banco NÃO resolve race condition entre 2 webhooks
// paralelos: ambos passam pelo SELECT antes de qualquer um INSERT.
// Solução atômica: Set em memória + TTL. Operações .has() e .add() do Set
// são síncronas (atomic dentro do event loop do Node.js), então não há
// janela de race possível.
const wamidsProcessados = new Set();
const WAMID_TTL_MS = 5 * 60 * 1000; // 5 minutos — bem mais que qualquer retry da Meta

  Object.assign(ctx, {
    obterApiKeyTranscricao,
    transcreverAudio,
    wamidsProcessados,
    WAMID_TTL_MS
  });
  return ctx;
};
