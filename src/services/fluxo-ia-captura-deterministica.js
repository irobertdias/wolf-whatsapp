"use strict";

function normalizarTexto(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function mensagemEhControle(valor) {
  const texto = normalizarTexto(valor);
  if (!texto || /[?]/.test(String(valor || ""))) return true;
  return /^(sim|nao|ok|okay|certo|correto|confirmo|confirmado|isso|isso mesmo|beleza|perfeito|pode seguir|pode continuar|nao sei|depois|mais tarde)[.! ]*$/.test(texto);
}

function extrairCep(valor) {
  const encontrado = String(valor || "").match(/(?:^|\D)(\d{5}[.\s-]?\d{3})(?:\D|$)/);
  return encontrado ? encontrado[1].replace(/\D/g, "") : null;
}

function extrairNumero(valor) {
  const texto = String(valor || "").trim();
  const textoBusca = normalizarTexto(texto);
  const rotulado = textoBusca.match(/(?:^|\b)(?:n(?:umero)?\.?\s*[:º°-]?\s*)(\d+(?:[.,]\d+)?)(?:\b|$)/i);
  if (rotulado) return rotulado[1];
  return /^-?\d+(?:[.,]\d+)?$/.test(texto) ? texto : null;
}

function extrairDadosDeterministicos({ campos, valoresAtuais, mensagem, validarValor, normalizarValor }) {
  const lista = Array.isArray(campos) ? campos : [];
  const atuais = valoresAtuais && typeof valoresAtuais === "object" ? valoresAtuais : {};
  const validar = typeof validarValor === "function" ? validarValor : () => false;
  const normalizar = typeof normalizarValor === "function" ? normalizarValor : (_tipo, valor) => String(valor || "").trim();
  const dados = {};
  const pendentes = lista.filter((campo) => campo?.obrigatoria && !validar(campo.tipo, atuais[campo.nome]));
  const cep = extrairCep(mensagem);
  if (cep) {
    const camposCep = pendentes.filter((campo) => campo.tipo === "cep");
    if (camposCep.length === 1) dados[camposCep[0].nome] = cep;
  }
  if (pendentes.length !== 1 || mensagemEhControle(mensagem)) return dados;
  const campo = pendentes[0];
  if (Object.prototype.hasOwnProperty.call(dados, campo.nome)) return dados;
  let candidato = null;
  if (campo.tipo === "numero") candidato = extrairNumero(mensagem);
  else if (campo.tipo === "texto") candidato = String(mensagem || "").trim();
  if (candidato !== null && validar(campo.tipo, candidato)) {
    dados[campo.nome] = normalizar(campo.tipo, candidato);
  }
  return dados;
}

function campoEhCep(campo) {
  const nome = normalizarTexto(campo?.nome).replace(/\s+/g, "_");
  const label = normalizarTexto(campo?.label);
  const tipo = normalizarTexto(campo?.tipo);
  return tipo === "cep" || /(^|_)cep($|_)/.test(nome) || /\bcep\b/.test(label);
}

function camposCepDoNo(no) {
  const variaveis = Array.isArray(no?.dados?.variaveis) ? no.dados.variaveis : [];
  return variaveis.filter(campoEhCep).map((campo) =>
    String(campo?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_")
  ).filter(Boolean);
}

async function buscarFluxoDaExecucao(ctx, workspaceId, fluxoIdPreferido, sessao) {
  const fluxoId = sessao?.fluxo_id || fluxoIdPreferido;
  let query = ctx.supabase.from("fluxos").select("id,workspace_id,nos,conexoes");
  if (fluxoId) query = query.eq("id", fluxoId);
  else query = query.eq("workspace_id", workspaceId).eq("ativo", true).limit(1);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data || null;
}

function noIaDaExecucao(fluxo, sessao) {
  const nos = Array.isArray(fluxo?.nos) ? fluxo.nos : [];
  if (sessao?.no_atual) {
    const atual = nos.find((no) => no.id === sessao.no_atual);
    if (atual?.tipo === "fluxo_ia") return atual;
  }
  return nos.find((no) => no.tipo === "fluxo_ia") || null;
}

function aplicarCepNoEstado(no, variaveis, cep) {
  const camposCep = camposCepDoNo(no);
  if (camposCep.length !== 1) return { alterado: false, variaveis };
  const campo = camposCep[0];
  const estadoKey = "__fluxo_ia_" + no.id;
  let estado = {};
  try { estado = JSON.parse(variaveis[estadoKey] || "{}"); } catch {}
  estado.valores_coletados = { ...(estado.valores_coletados || {}), [campo]: cep };
  const consultas = Array.isArray(no?.dados?.consultas) ? no.dados.consultas : [];
  estado.consultas = { ...(estado.consultas || {}) };
  estado.contexto_consultas = { ...(estado.contexto_consultas || {}) };
  for (const consulta of consultas) {
    const gatilho = String(consulta?.variavel_gatilho || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
    if (gatilho !== campo) continue;
    delete estado.consultas[String(consulta?.id || "")];
    if (consulta?.nome) delete estado.contexto_consultas[String(consulta.nome)];
  }
  return {
    alterado: true,
    campo,
    variaveis: { ...variaveis, [campo]: cep, [estadoKey]: JSON.stringify(estado) },
  };
}

function registrarCapturaDeterministica(ctx) {
  const executarFluxoBase = ctx.executarFluxo;
  if (typeof executarFluxoBase !== "function") {
    throw new Error("Captura deterministica precisa ser carregada depois do motor principal");
  }
  async function executarComCaptura(
    workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}
  ) {
    const cep = extrairCep(mensagemCliente);
    if (!cep) return executarFluxoBase(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    try {
      const sessao = typeof ctx.buscarSessaoFluxo === "function"
        ? await ctx.buscarSessaoFluxo(workspaceId, canalId, numero)
        : null;
      const fluxo = await buscarFluxoDaExecucao(ctx, workspaceId, fluxoIdPreferido, sessao);
      const no = noIaDaExecucao(fluxo, sessao);
      if (no && sessao?.id && sessao.no_atual === no.id) {
        const aplicado = aplicarCepNoEstado(no, { ...(sessao.variaveis || {}) }, cep);
        if (aplicado.alterado) {
          const { error } = await ctx.supabase.from("fluxo_sessoes")
            .update({ variaveis: aplicado.variaveis, updated_at: new Date().toISOString() })
            .eq("id", sessao.id).eq("status", "ativo");
          if (error) throw error;
          console.log(`[Captura IA] CEP ${cep} salvo deterministicamente em ${aplicado.campo}`);
        }
      } else if (no) {
        const camposCep = camposCepDoNo(no);
        if (camposCep.length === 1) {
          opts = { ...opts, variaveisIniciais: { ...(opts.variaveisIniciais || {}), [camposCep[0]]: cep } };
          console.log(`[Captura IA] CEP inicial ${cep} injetado em ${camposCep[0]}`);
        }
      }
    } catch (error) {
      console.error("[Captura IA] falha isolada; preservando motor principal:", error.message);
    }
    return executarFluxoBase(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
  }
  ctx.executarFluxo = executarComCaptura;
  ctx.executarFluxoComCapturaDeterministica = executarComCaptura;
  console.log("[Captura IA] modulo isolado ativo (CEP nao depende da interpretacao do modelo)");
  return ctx;
}

module.exports = Object.assign(registrarCapturaDeterministica, {
  normalizarTexto,
  mensagemEhControle,
  extrairCep,
  extrairNumero,
  extrairDadosDeterministicos,
  campoEhCep,
  camposCepDoNo,
  aplicarCepNoEstado,
});
