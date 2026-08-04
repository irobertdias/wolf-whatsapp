"use strict";

function texto(valor) {
  return valor === null || valor === undefined ? "" : String(valor);
}

function semAcentos(valor) {
  return texto(valor).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function anoCompleto(ano) {
  const numero = Number(ano);
  if (String(ano).length === 4) return numero;
  return numero >= 30 ? 1900 + numero : 2000 + numero;
}

function montarData(dia, mes, ano) {
  const d = Number(dia);
  const m = Number(mes);
  const a = anoCompleto(ano);
  const atual = new Date().getFullYear();
  if (!Number.isInteger(d) || !Number.isInteger(m) || !Number.isInteger(a)) return null;
  if (a < 1900 || a > atual || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const data = new Date(a, m - 1, d);
  if (data.getFullYear() !== a || data.getMonth() !== m - 1 || data.getDate() !== d) return null;
  return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${a}`;
}

function normalizarDataNascimentoFlexivel(valor) {
  const entrada = texto(valor).trim();
  if (!entrada) return null;

  const separada = entrada.match(/^(\d{1,2})[\s/.-]+(\d{1,2})[\s/.-]+(\d{2}|\d{4})$/);
  if (separada) return montarData(separada[1], separada[2], separada[3]);

  const digitos = entrada.replace(/\D/g, "");
  if (digitos !== entrada.replace(/\s/g, "") || ![6, 8].includes(digitos.length)) return null;
  if (digitos.length === 6) return montarData(digitos.slice(0, 2), digitos.slice(2, 4), digitos.slice(4, 6));
  if (/^(19|20)/.test(digitos)) {
    const iso = montarData(digitos.slice(6, 8), digitos.slice(4, 6), digitos.slice(0, 4));
    if (iso) return iso;
  }
  return montarData(digitos.slice(0, 2), digitos.slice(2, 4), digitos.slice(4, 8));
}

function lerEstado(variaveis, noId) {
  try {
    const bruto = variaveis?.[`__fluxo_ia_${noId}`];
    return typeof bruto === "string" ? JSON.parse(bruto || "{}") : (bruto || {});
  } catch (_) {
    return {};
  }
}

function valorJaPreenchido(campo, variaveis, estado) {
  const nome = String(campo?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  return texto(estado?.valores_coletados?.[nome] ?? variaveis?.[nome]).trim() !== "";
}

function campoEhDataNascimento(campo) {
  const nome = semAcentos(campo?.nome).replace(/[^a-z0-9]+/g, "_");
  const label = semAcentos(campo?.label);
  return String(campo?.tipo || "").toLowerCase() === "data" && (/nascimento/.test(nome) || /nascimento/.test(label))
    || /data.*nascimento|nascimento.*data/.test(nome)
    || /data.*nascimento|nascimento.*data/.test(label);
}

function ultimaMensagemAssistente(estado) {
  const item = [...(Array.isArray(estado?.historico) ? estado.historico : [])].reverse().find((registro) => registro?.role === "assistant");
  if (!item) return "";
  try {
    const json = JSON.parse(texto(item.content));
    return texto(json?.mensagem || item.content);
  } catch (_) {
    return texto(item.content);
  }
}

function respostaPositivaContextual(valor) {
  const normalizado = semAcentos(valor).replace(/\s+/g, " ").trim();
  if (!normalizado || /\b(nao|nunca|jamais|mas|porem|so que)\b/.test(normalizado)) return false;
  return /^(sim|confirmo|confirmado|claro|pode|pode sim|pode ir|pode seguir|pode continuar|concordo|autorizo|ok|okay|beleza|correto|certo|fechado|combinado|bora|vamos|segue|aham|uhum)(\b|[.! ,])/i.test(normalizado)
    || /\b(confirmo sim|concordo sim|autorizo sim|sim pode|sim confirmo|tudo bem|sem problema|tranquilo|de acordo|por mim tudo bem|pode continuar|pode seguir|pode ir|pode prosseguir|pode avancar|vamos em frente|vamos nessa|quero sim|aceito|concordo|autorizo|manda ver|toca ficha)\b/.test(normalizado)
    || /^(👍|✅|👌|🤝)+$/u.test(normalizado);
}

function respostaNegativaContextual(valor) {
  const normalizado = semAcentos(valor).replace(/\s+/g, " ").trim();
  if (!normalizado) return false;
  return /^(nao|nao quero|nao concordo|nao autorizo|nao aceito|agora nao|melhor nao|depois|talvez depois|vou pensar|preciso pensar|sem interesse|desisto|cancela)(\b|[.! ,])/i.test(normalizado)
    || /\b(ta caro|esta caro|muito caro|caro demais|nao tenho interesse|nao confio|nao vou fazer|nao quero continuar|prefiro nao|deixa pra depois|vou ver e te falo)\b/.test(normalizado)
    || /^(👎|❌)+$/u.test(normalizado);
}

function perguntaPedeConsentimento(valor) {
  const normalizado = semAcentos(valor).replace(/\s+/g, " ").trim();
  return /\b(posso|podemos)\s+(seguir|continuar|avancar|prosseguir)\b/.test(normalizado)
    || /\b(voce|vc)\s+(concorda|autoriza|confirma|aceita|quer|deseja)\b/.test(normalizado)
    || /\b(concorda|autoriza|confirma|aceita|quer|deseja)\s+(em|que|o|a|com|continuar|seguir|prosseguir)\b/.test(normalizado)
    || /\bresponda\s+(sim|confirmando)\s+para\s+(continuar|seguir|confirmar|autorizar)\b/.test(normalizado)
    || /\b(continuamos|vamos continuar|podemos fechar|podemos formalizar|quer contratar|deseja contratar)\b/.test(normalizado);
}

function ultimaMensagemTemContextoComercial(valor) {
  const normalizado = semAcentos(valor).replace(/\s+/g, " ").trim();
  return /\b(valor|preco|taxa|percentual|por cento|contrat|servico|cancelamento|seguro|proposta|plano|adesao|formalizar|seguir|continuar|prosseguir)\b/.test(normalizado)
    || /%/.test(normalizado);
}
function campoEhConsentimento(campo) {
  const nome = semAcentos(campo?.nome).replace(/[^a-z0-9]+/g, "_");
  const label = semAcentos(campo?.label);
  return /consent|autoriz|concord|aceite|lgpd|tratamento.*dados|dados.*tratamento/.test(nome + " " + label);
}

async function aplicarConfirmacaoContextual(ctx, workspaceId, canalId, numero, mensagemCliente) {
  const positiva = respostaPositivaContextual(mensagemCliente);
  const negativa = respostaNegativaContextual(mensagemCliente);
  if (!positiva && !negativa) return null;
  const sessao = await ctx.buscarSessaoFluxo(workspaceId, canalId, numero);
  if (!sessao?.id || !sessao?.fluxo_id || !sessao?.no_atual || sessao.tipo_input_aguardado !== "fluxo_ia") return null;

  const { data: fluxo, error } = await ctx.supabase.from("fluxos")
    .select("id,workspace_id,nos")
    .eq("id", sessao.fluxo_id)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error || !fluxo) return null;

  const no = (fluxo.nos || []).find((item) => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
  if (!no) return null;
  const variaveis = { ...(sessao.variaveis || {}) };
  const estado = lerEstado(variaveis, no.id);
const ultimaPergunta = ultimaMensagemAssistente(estado);
  const esperaDecisao = perguntaPedeConsentimento(ultimaPergunta);
  const objecaoComercial = negativa && ultimaMensagemTemContextoComercial(ultimaPergunta);
  if (!esperaDecisao && !objecaoComercial) return null;
  if (negativa) return { tipo: "negativa", nome: null };

  const pendentes = (Array.isArray(no.dados?.variaveis) ? no.dados.variaveis : [])
    .filter(campoEhConsentimento)
    .filter((campo) => !valorJaPreenchido(campo, variaveis, estado));
  if (pendentes.length !== 1) return { tipo: "positiva", nome: null };

  const nome = String(pendentes[0]?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  if (!nome) return null;
  const novoEstado = {
    ...estado,
    valores_coletados: { ...(estado.valores_coletados || {}), [nome]: "SIM" },
  };
  variaveis[nome] = "SIM";
  variaveis[`__fluxo_ia_${no.id}`] = JSON.stringify(novoEstado);

  const { error: erroUpdate } = await ctx.supabase.from("fluxo_sessoes")
    .update({ variaveis, updated_at: new Date().toISOString() })
    .eq("id", sessao.id)
    .eq("status", "ativo");
  if (erroUpdate) throw erroUpdate;
  return { tipo: "positiva", nome };
}
async function deveNormalizar(ctx, workspaceId, canalId, numero) {
  const sessao = await ctx.buscarSessaoFluxo(workspaceId, canalId, numero);
  if (!sessao?.fluxo_id || !sessao?.no_atual || sessao.tipo_input_aguardado !== "fluxo_ia") return false;
  const { data: fluxo, error } = await ctx.supabase.from("fluxos").select("id,workspace_id,nos").eq("id", sessao.fluxo_id).eq("workspace_id", workspaceId).maybeSingle();
  if (error || !fluxo) return false;
  const no = (fluxo.nos || []).find((item) => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
  if (!no) return false;
  const estado = lerEstado(sessao.variaveis || {}, no.id);
  const pendentes = (Array.isArray(no.dados?.variaveis) ? no.dados.variaveis : [])
    .filter(campoEhDataNascimento)
    .filter((campo) => !valorJaPreenchido(campo, sessao.variaveis || {}, estado));
  if (pendentes.length !== 1) return false;
  return /data\s+(?:de\s+)?nascimento|nascimento|nasceu/i.test(semAcentos(ultimaMensagemAssistente(estado)));
}

module.exports = function carregar_fluxo_ia_normalizadores(ctx) {
  const executarAnterior = ctx.executarFluxo;
  if (typeof executarAnterior !== "function") throw new Error("executarFluxo precisa ser carregado antes de fluxo-ia-normalizadores");

  async function executarFluxoComNormalizadores(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.normalizadores, workspaceId, canalId, numero, fluxoIdPreferido);
    if (process.env.FLUXO_IA_NORMALIZADORES_ENABLED === "false" || opts.forcarNovaSessao) {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }
    let mensagemTratada = mensagemCliente;
    try {
      const confirmacao = await aplicarConfirmacaoContextual(ctx, workspaceId, canalId, numero, mensagemCliente);
      if (confirmacao?.tipo === "positiva") {
        const registro = confirmacao.nome ? ` O campo ${confirmacao.nome} já foi registrado como SIM.` : "";
        mensagemTratada = `sim\n\n[CONTEXTO INTERNO DO MOTOR - NAO REPITA AO CLIENTE: a mensagem original foi uma resposta positiva a ultima decisao solicitada.${registro} Avance naturalmente, sem exigir frase exata e sem repetir a pergunta.]`;
        console.log(`[Normalizadores IA] decisão positiva contextual${confirmacao.nome ? `: ${confirmacao.nome}=SIM` : " reconhecida"}`);
      } else if (confirmacao?.tipo === "negativa") {
        mensagemTratada = `${texto(mensagemCliente)}\n\n[CONTEXTO INTERNO DO MOTOR — NÃO REPITA AO CLIENTE: esta é uma negativa, hesitação ou objeção à última decisão comercial. Trate a causa com naturalidade e marque cliente_recusou=true para acionar o contorno de objeção configurado. Não aceite a desistência imediatamente e não repita uma resposta de chatbot.]`;
        console.log("[Normalizadores IA] decisão negativa contextual reconhecida; acionando contorno");
      }
      if (extensaoAtiva) {
        const data = normalizarDataNascimentoFlexivel(mensagemCliente);
        if (data && await deveNormalizar(ctx, workspaceId, canalId, numero)) {
          mensagemTratada = data;
          console.log(`[Normalizadores IA] data de nascimento normalizada: ${texto(mensagemCliente)} -> ${data}`);
        }
      }
    } catch (error) {
      console.error("[Normalizadores IA] normalização ignorada para preservar o fluxo principal:", error.message);
    }
    return executarAnterior(workspaceId, canalId, numero, mensagemTratada, fnEnviar, fluxoIdPreferido, opts);
  }

  ctx.executarFluxoSemNormalizadores = executarAnterior;
  ctx.executarFluxo = executarFluxoComNormalizadores;
  ctx.normalizarDataNascimentoFlexivel = normalizarDataNascimentoFlexivel;
  console.log("[Normalizadores IA] decisões contextuais globais ativas; demais normalizadores continuam isolados");
  return ctx;
};

module.exports._test = {
  normalizarDataNascimentoFlexivel,
  campoEhDataNascimento,
  respostaPositivaContextual,
  respostaNegativaContextual,
  perguntaPedeConsentimento,
  ultimaMensagemTemContextoComercial,
  campoEhConsentimento,
};
