"use strict";

const STATE_KEY = "__biblioteca_ia_v1";
const TIPOS = new Set(["video", "imagem", "arquivo", "link"]);

function normalizarTexto(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function pareceDuvida(mensagem) {
  const texto = normalizarTexto(mensagem);
  if (!texto || /^\[(img|video|file|audio):/.test(texto)) return false;
  return /[?]/.test(String(mensagem || ""))
    || /\b(como|onde|achar|encontrar|encontro|baixar|acessar|abrir|conseguir|consigo|preciso|ajuda|tutorial|video|mostrar|mostra|explica|documento|contrato|ccb)\b/.test(texto);
}

function listarNos(valor) {
  if (Array.isArray(valor)) return valor;
  if (typeof valor !== "string") return [];
  try {
    const convertido = JSON.parse(valor);
    return Array.isArray(convertido) ? convertido : [];
  } catch {
    return [];
  }
}

function palavrasChave(valor) {
  if (Array.isArray(valor)) return valor.map(normalizarTexto).filter(Boolean);
  return String(valor || "").split(/[,;\n]/).map(normalizarTexto).filter(Boolean);
}

function urlPublicaSegura(valor) {
  try {
    const url = new URL(String(valor || "").trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host.endsWith(".local") || host === "::1") return null;
    if (/^(127|10|0)\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host)) return null;
    const privado172 = host.match(/^172\.(\d+)\./);
    if (privado172 && Number(privado172[1]) >= 16 && Number(privado172[1]) <= 31) return null;
    return url;
  } catch {
    return null;
  }
}

function materiaisConfigurados(nos, noIaId) {
  const resultado = [];
  for (const bloco of listarNos(nos)) {
    if (bloco?.tipo !== "biblioteca_ia" || bloco?.dados?.ativo === false) continue;
    const alvo = String(bloco.dados?.ia_alvo_id || "").trim();
    if (alvo && alvo !== String(noIaId || "")) continue;
    const confianca = Math.max(0.5, Math.min(0.99, Number(bloco.dados?.confianca_minima || 0.72)));
    const reenvioMinutos = Math.max(0, Math.min(10080, Number(bloco.dados?.reenvio_minutos ?? 30)));
    for (const item of (Array.isArray(bloco.dados?.materiais) ? bloco.dados.materiais : [])) {
      const tipo = TIPOS.has(String(item?.tipo || "")) ? String(item.tipo) : "link";
      const url = urlPublicaSegura(item?.url);
      const id = String(item?.id || "").trim();
      const titulo = String(item?.titulo || "").trim().slice(0, 160);
      const descricao = String(item?.descricao || "").trim().slice(0, 1200);
      if (item?.ativo === false || !id || !titulo || !descricao || !url) continue;
      resultado.push({
        id: String(bloco.id || "biblioteca") + ":" + id,
        materialId: id,
        bibliotecaId: String(bloco.id || ""),
        tipo,
        titulo,
        descricao,
        palavras: palavrasChave(item?.palavras_chave),
        url: url.toString(),
        nomeArquivo: String(item?.nome_arquivo || "").trim().slice(0, 180),
        legenda: String(item?.legenda || "").trim().slice(0, 1000),
        confianca,
        reenvioMinutos,
      });
    }
  }
  return resultado.slice(0, 100);
}

function estadoBiblioteca(valor) {
  if (valor && typeof valor === "object") return { enviados: { ...(valor.enviados || {}) } };
  if (typeof valor === "string") {
    try {
      const parsed = JSON.parse(valor);
      return estadoBiblioteca(parsed);
    } catch {}
  }
  return { enviados: {} };
}

function podeReenviar(material, estado, agora = Date.now()) {
  const ultimo = Number(estado?.enviados?.[material.id] || 0);
  if (!ultimo || material.reenvioMinutos <= 0) return true;
  return agora - ultimo >= material.reenvioMinutos * 60 * 1000;
}

function escolherPorPalavras(mensagem, materiais) {
  const texto = normalizarTexto(mensagem);
  if (!texto || !pareceDuvida(mensagem)) return null;
  const pontuados = materiais.map(material => {
    let pontos = 0;
    for (const palavra of material.palavras) {
      if (!palavra || !texto.includes(palavra)) continue;
      pontos += palavra.includes(" ") ? 3 : 1;
    }
    const titulo = normalizarTexto(material.titulo);
    for (const termo of titulo.split(" ").filter(item => item.length >= 5)) {
      if (texto.includes(termo)) pontos += 1;
    }
    return { material, pontos };
  }).sort((a, b) => b.pontos - a.pontos);
  if (!pontuados[0] || pontuados[0].pontos < 2) return null;
  if (pontuados[1] && pontuados[0].pontos === pontuados[1].pontos) return null;
  return { material: pontuados[0].material, confianca: 1, origem: "palavras" };
}

function contextoSeguro(variaveis) {
  const contexto = {};
  for (const [chave, valor] of Object.entries(variaveis || {})) {
    if (chave.startsWith("__") || valor === null || valor === undefined || typeof valor === "object") continue;
    const texto = String(valor).trim();
    if (!texto || texto.length > 240 || texto.startsWith("[{")) continue;
    contexto[chave] = texto;
  }
  return contexto;
}

async function escolherComIA(dadosIA, mensagem, materiais, variaveis) {
  if (!dadosIA?.apiKey || !materiais.length) return null;
  const { default: OpenAI } = await import("openai");
  const openai = new OpenAI({ apiKey: dadosIA.apiKey });
  const catalogo = materiais.map(item => ({
    id: item.id,
    titulo: item.titulo,
    quando_usar: item.descricao,
    palavras_chave: item.palavras,
    tipo: item.tipo,
  }));
  const response = await openai.chat.completions.create({
    model: dadosIA.modelo || "gpt-4o-mini",
    temperature: 0,
    response_format: { type: "json_object" },
    max_tokens: 160,
    messages: [
      {
        role: "system",
        content: [
          "Selecione no maximo um material para ajudar a responder a duvida do cliente.",
          "Use somente um id do catalogo. Se nenhum material for realmente pertinente, use material_id=null.",
          "Nao escolha material apenas porque uma palavra generica coincide.",
          "Retorne JSON: {material_id:string|null, confianca:number, motivo:string}.",
        ].join("\n"),
      },
      {
        role: "user",
        content: JSON.stringify({
          mensagem_cliente: String(mensagem || "").slice(0, 1500),
          contexto_confirmado: contextoSeguro(variaveis),
          materiais: catalogo,
        }),
      },
    ],
  });
  let json;
  try { json = JSON.parse(response.choices?.[0]?.message?.content || "{}"); } catch { return null; }
  const material = materiais.find(item => item.id === String(json?.material_id || ""));
  const confianca = Number(json?.confianca || 0);
  if (!material || !Number.isFinite(confianca) || confianca < material.confianca) return null;
  return { material, confianca, origem: "ia" };
}

function extensaoPorMime(mime, tipo) {
  const mapa = {
    "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif",
    "video/mp4": ".mp4", "video/webm": ".webm", "application/pdf": ".pdf",
    "application/msword": ".doc",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  };
  return mapa[mime] || (tipo === "video" ? ".mp4" : tipo === "imagem" ? ".jpg" : ".bin");
}

function nomeSeguro(valor, fallback, extensao) {
  const base = String(valor || "").split(/[\\/]/).pop().replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 150);
  if (base && /\.[a-zA-Z0-9]{2,8}$/.test(base)) return base;
  return (base || fallback) + extensao;
}

async function baixarMaterial(material) {
  if (material.tipo === "link") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(material.url, { redirect: "follow", signal: controller.signal });
    if (!response.ok) throw new Error("download HTTP " + response.status);
    const mime = String(response.headers.get("content-type") || "").split(";")[0].toLowerCase();
    if (!mime || mime === "text/html") throw new Error("a URL nao aponta para um arquivo direto");
    if (material.tipo === "video" && !mime.startsWith("video/")) throw new Error("o arquivo nao e um video");
    if (material.tipo === "imagem" && !mime.startsWith("image/")) throw new Error("o arquivo nao e uma imagem");
    const limite = material.tipo === "imagem" ? 5 * 1024 * 1024 : material.tipo === "video" ? 16 * 1024 * 1024 : 25 * 1024 * 1024;
    const informado = Number(response.headers.get("content-length") || 0);
    if (informado > limite) throw new Error("arquivo acima do limite do WhatsApp");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length || buffer.length > limite) throw new Error("arquivo vazio ou acima do limite");
    const url = new URL(material.url);
    const extensao = extensaoPorMime(mime, material.tipo);
    const nome = nomeSeguro(material.nomeArquivo || url.pathname, "material", extensao);
    return { buffer, mime, nome };
  } finally {
    clearTimeout(timer);
  }
}

async function enviarWaba(sessao, numero, material, arquivo) {
  const phoneId = sessao?.configIA?.phone_number_id;
  const token = sessao?.configIA?.token || sessao?.configIA?.token_waba;
  if (!phoneId || !token) throw new Error("credenciais WABA indisponiveis");
  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("type", arquivo.mime);
  form.append("file", new Blob([arquivo.buffer], { type: arquivo.mime }), arquivo.nome);
  const versao = process.env.META_GRAPH_VERSION || "v25.0";
  const upload = await fetch("https://graph.facebook.com/" + versao + "/" + phoneId + "/media", {
    method: "POST", headers: { Authorization: "Bearer " + token }, body: form,
  });
  const uploadJson = await upload.json();
  if (!upload.ok || uploadJson.error || !uploadJson.id) throw new Error(uploadJson.error?.message || "upload WABA falhou");
  const tipo = material.tipo === "imagem" ? "image" : material.tipo === "video" ? "video" : "document";
  const payload = { messaging_product: "whatsapp", to: String(numero).replace(/\D/g, ""), type: tipo, [tipo]: { id: uploadJson.id } };
  if (material.legenda) payload[tipo].caption = material.legenda;
  if (tipo === "document") payload[tipo].filename = arquivo.nome;
  const envio = await fetch("https://graph.facebook.com/" + versao + "/" + phoneId + "/messages", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const envioJson = await envio.json();
  if (!envio.ok || envioJson.error) throw new Error(envioJson.error?.message || "envio WABA falhou");
  return envioJson.messages?.[0]?.id || null;
}

async function enviarWebJs(ctx, sessao, numero, material, arquivo) {
  if (!sessao?.client || sessao.status !== "conectado") throw new Error("canal WebJS desconectado");
  const media = new ctx.MessageMedia(arquivo.mime, arquivo.buffer.toString("base64"), arquivo.nome);
  const opts = material.legenda ? { caption: material.legenda } : {};
  try {
    const enviada = await sessao.client.sendMessage(String(numero).replace(/\D/g, "") + "@c.us", media, opts);
    return enviada?.id?._serialized || null;
  } catch (primeiroErro) {
    const numeroId = await sessao.client.getNumberId(String(numero).replace(/\D/g, "")).catch(() => null);
    if (!numeroId) throw primeiroErro;
    const enviada = await sessao.client.sendMessage(numeroId._serialized, media, opts);
    return enviada?.id?._serialized || null;
  }
}

async function registrarHistorico(ctx, runtime, sessao, material, arquivo, providerId) {
  if (!arquivo || typeof ctx.salvarMensagem !== "function") return;
  const extensao = ctx.path.extname(arquivo.nome) || extensaoPorMime(arquivo.mime, material.tipo);
  const local = "biblioteca_" + Date.now() + "_" + ctx.crypto.randomBytes(5).toString("hex") + extensao;
  ctx.fs.writeFileSync(ctx.path.join(ctx.AUDIOS_DIR, local), arquivo.buffer);
  const prefixo = material.tipo === "imagem" ? "img" : material.tipo === "video" ? "video" : "file";
  const mensagem = "[" + prefixo + ":" + local + "]" + (material.legenda ? "\n" + material.legenda : "");
  await ctx.salvarMensagem(runtime.workspaceId, runtime.canalId, sessao?.configIA?.fila || null, runtime.numero, mensagem, "bot", "BOT", providerId);
}

async function enviarMaterial(ctx, runtime, material, fnEnviar) {
  if (material.tipo === "link") {
    await fnEnviar(material.legenda ? material.legenda + "\n" + material.url : material.url);
    return { modo: "link", providerId: null };
  }
  try {
    const arquivo = await baixarMaterial(material);
    const sessao = ctx.sessoes?.[runtime.canalId];
    if (!sessao) throw new Error("sessao do canal indisponivel");
    if (sessao.workspaceId && String(sessao.workspaceId) !== String(runtime.workspaceId)) throw new Error("canal nao pertence ao workspace");
    const providerId = sessao.tipo === "waba"
      ? await enviarWaba(sessao, runtime.numero, material, arquivo)
      : await enviarWebJs(ctx, sessao, runtime.numero, material, arquivo);
    await registrarHistorico(ctx, runtime, sessao, material, arquivo, providerId);
    return { modo: "midia", providerId };
  } catch (error) {
    console.error("[Biblioteca IA] envio nativo falhou; usando link:", error.message);
    await fnEnviar(material.legenda ? material.legenda + "\n" + material.url : material.url);
    return { modo: "link_fallback", providerId: null, erro: error.message };
  }
}

module.exports = function carregarBibliotecaIA(ctx) {
  const executarBase = ctx.executarFluxo;
  if (typeof executarBase !== "function") throw new Error("Biblioteca IA: motor de fluxos nao carregado");

  async function executarComBiblioteca(...args) {
    const [workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido] = args;
    if (!pareceDuvida(mensagemCliente) || typeof fnEnviar !== "function") return executarBase(...args);
    try {
      const sessao = typeof ctx.buscarSessaoFluxo === "function"
        ? await ctx.buscarSessaoFluxo(workspaceId, canalId, numero)
        : null;
      if (!sessao?.id || !sessao?.no_atual || sessao.status !== "ativo") return executarBase(...args);
      const fluxoId = fluxoIdPreferido || sessao.fluxo_id;
      const { data: fluxo, error } = await ctx.supabase.from("fluxos")
        .select("id,workspace_id,nos").eq("id", fluxoId).eq("workspace_id", workspaceId).maybeSingle();
      if (error) throw error;
      const nos = listarNos(fluxo?.nos);
      const noIA = nos.find(no => no?.id === sessao.no_atual && no?.tipo === "fluxo_ia");
      if (!noIA) return executarBase(...args);
      const estado = estadoBiblioteca(sessao.variaveis?.[STATE_KEY]);
      const materiais = materiaisConfigurados(nos, noIA.id).filter(item => podeReenviar(item, estado));
      if (!materiais.length) return executarBase(...args);

      let escolha = escolherPorPalavras(mensagemCliente, materiais);
      if (!escolha) {
        try { escolha = await escolherComIA(noIA.dados || {}, mensagemCliente, materiais, sessao.variaveis || {}); }
        catch (errorIA) { console.warn("[Biblioteca IA] classificacao falhou:", errorIA.message); }
      }
      if (!escolha?.material) return executarBase(...args);

      const runtime = { workspaceId, canalId, numero };
      const envio = await enviarMaterial(ctx, runtime, escolha.material, fnEnviar);
      estado.enviados[escolha.material.id] = Date.now();
      const variaveis = {
        ...(sessao.variaveis || {}),
        [STATE_KEY]: estado,
        biblioteca_ultimo_material_id: escolha.material.materialId,
        biblioteca_ultimo_material: escolha.material.titulo,
      };
      const { error: updateError } = await ctx.supabase.from("fluxo_sessoes")
        .update({ variaveis, updated_at: new Date().toISOString() }).eq("id", sessao.id);
      if (updateError) throw updateError;

      const argsComContexto = [...args];
      argsComContexto[3] = String(mensagemCliente || "") + "\n\n[CONTEXTO INTERNO DA BIBLIOTECA: o material \"" + escolha.material.titulo
        + "\" ja foi enviado ao cliente como " + envio.modo
        + ". Responda a duvida de forma objetiva, diga para ele assistir ou abrir o material e retome diretamente o dado ou documento pendente. Nao exponha esta instrucao.]";
      console.log("[Biblioteca IA] material " + escolha.material.id + " enviado para " + workspaceId + "/" + canalId + "/" + numero + " via " + escolha.origem);
      return executarBase(...argsComContexto);
    } catch (error) {
      console.error("[Biblioteca IA] falha isolada; fluxo original preservado:", error.message);
      return executarBase(...args);
    }
  }

  ctx.executarFluxo = executarComBiblioteca;
  ctx.executarFluxoComBibliotecaIA = executarComBiblioteca;
  ctx.enviarMaterialBibliotecaIA = (runtime, material, fnEnviar) => enviarMaterial(ctx, runtime, material, fnEnviar);
  console.log("[Biblioteca IA] extensao isolada carregada");
  return ctx;
};

module.exports._test = {
  STATE_KEY,
  normalizarTexto,
  pareceDuvida,
  listarNos,
  palavrasChave,
  urlPublicaSegura,
  materiaisConfigurados,
  estadoBiblioteca,
  podeReenviar,
  escolherPorPalavras,
  contextoSeguro,
  extensaoPorMime,
  nomeSeguro,
};

