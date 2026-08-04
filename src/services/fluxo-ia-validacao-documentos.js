"use strict";

function normalizarTexto(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function extrairSequenciaFormatada(valor, quantidade) {
  const regex = new RegExp(`(?:^|\\D)((?:\\d[.\\s-]*){${quantidade - 1}}\\d)(?=\\D|$)`);
  const encontrado = String(valor || "").match(regex);
  if (!encontrado) return null;
  const digitos = encontrado[1].replace(/\D/g, "");
  return digitos.length === quantidade ? digitos : null;
}

function extrairCep(valor) {
  return extrairSequenciaFormatada(valor, 8);
}

function extrairCpf(valor) {
  return extrairSequenciaFormatada(valor, 11);
}

function cpfValido(valor) {
  const cpf = String(valor || "").replace(/\D/g, "");
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calcular = tamanho => {
    let soma = 0;
    for (let i = 0; i < tamanho; i += 1) {
      soma += Number(cpf[i]) * (tamanho + 1 - i);
    }
    const resto = (soma * 10) % 11;
    return resto === 10 ? 0 : resto;
  };
  return calcular(9) === Number(cpf[9]) && calcular(10) === Number(cpf[10]);
}

function nomeCampo(campo) {
  return normalizarTexto(campo?.nome).replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function campoEhCpf(campo) {
  const nome = nomeCampo(campo);
  const label = normalizarTexto(campo?.label);
  const tipo = normalizarTexto(campo?.tipo);
  return tipo === "cpf" || /(^|_)cpf($|_)/.test(nome) || /\bcpf\b/.test(label);
}

function lerEstado(sessao, no) {
  try {
    const bruto = sessao?.variaveis?.[`__fluxo_ia_${no.id}`];
    return typeof bruto === "string" ? JSON.parse(bruto || "{}") : (bruto || {});
  } catch {
    return {};
  }
}

function ultimaMensagemAssistente(estado) {
  const historico = Array.isArray(estado?.historico) ? estado.historico : [];
  const registro = [...historico].reverse().find(item => item?.role === "assistant");
  if (!registro) return "";
  try {
    const json = JSON.parse(String(registro.content || ""));
    return normalizarTexto(json?.mensagem || registro.content);
  } catch {
    return normalizarTexto(registro.content);
  }
}

function valorCampo(sessao, estado, campo) {
  const nome = nomeCampo(campo);
  return estado?.valores_coletados?.[nome] ?? sessao?.variaveis?.[nome];
}

function contextoCpfPendente(sessao, no) {
  const campos = Array.isArray(no?.dados?.variaveis) ? no.dados.variaveis : [];
  const estado = lerEstado(sessao, no);
  const camposCpfPendentes = campos
    .filter(campoEhCpf)
    .filter(campo => !String(valorCampo(sessao, estado, campo) || "").trim());
  if (camposCpfPendentes.length !== 1) return false;
  const obrigatoriosPendentes = campos.filter(campo =>
    campo?.obrigatoria && !String(valorCampo(sessao, estado, campo) || "").trim()
  );
  return obrigatoriosPendentes.length === 1 || /\bcpf\b/.test(ultimaMensagemAssistente(estado));
}

async function buscarContexto(ctx, workspaceId, canalId, numero, fluxoIdPreferido) {
  if (typeof ctx.buscarSessaoFluxo !== "function") return null;
  const sessao = await ctx.buscarSessaoFluxo(workspaceId, canalId, numero);
  const fluxoId = sessao?.fluxo_id || fluxoIdPreferido;
  if (!sessao?.id || !fluxoId || !sessao.no_atual) return null;
  const { data: fluxo, error } = await ctx.supabase.from("fluxos")
    .select("id,workspace_id,nos")
    .eq("id", fluxoId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  if (error) throw error;
  const no = (fluxo?.nos || []).find(item => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
  return no ? { sessao, no } : null;
}

function somenteDocumentoFormatado(mensagem, documento) {
  const semRotulo = String(mensagem || "")
    .replace(/\b(cep|cpf)\b\s*[:=-]?/ig, "")
    .replace(/[.\s-]/g, "");
  return semRotulo === documento;
}

module.exports = function carregarValidacaoDocumentos(ctx) {
  const executarAnterior = ctx.executarFluxo;
  if (typeof executarAnterior !== "function") {
    throw new Error("Validação documental precisa ser carregada depois do motor principal");
  }

  async function executarComValidacao(
    workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}
  ) {
    if (process.env.FLUXO_IA_DOCUMENTOS_VALIDACAO_ENABLED === "false" || opts.forcarNovaSessao) {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }

    const cep = extrairCep(mensagemCliente);
    const cpf = extrairCpf(mensagemCliente);
    if (!cep && !cpf) {
      return executarAnterior(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }

    let mensagemTratada = mensagemCliente;
    try {
      if (cep && somenteDocumentoFormatado(mensagemCliente, cep)) {
        mensagemTratada = cep;
        console.log(`[Validação documentos IA] CEP normalizado: ${cep}`);
      }

      if (cpf) {
        const contexto = await buscarContexto(ctx, workspaceId, canalId, numero, fluxoIdPreferido);
        if (contextoCpfPendente(contexto?.sessao, contexto?.no)) {
          if (!cpfValido(cpf)) {
            await fnEnviar("Esse CPF não é válido. Confira os 11 dígitos e me envie novamente, por favor.");
            console.log(`[Validação documentos IA] CPF inválido recusado antes do motor: final ${cpf.slice(-4)}`);
            return { aguardarInput: true };
          }
          if (somenteDocumentoFormatado(mensagemCliente, cpf)) {
            mensagemTratada = cpf;
            console.log(`[Validação documentos IA] CPF válido e normalizado: final ${cpf.slice(-4)}`);
          }
        }
      }
    } catch (error) {
      console.error("[Validação documentos IA] falha isolada; preservando motor principal:", error.message);
    }

    return executarAnterior(
      workspaceId, canalId, numero, mensagemTratada, fnEnviar, fluxoIdPreferido, opts
    );
  }

  ctx.executarFluxoSemValidacaoDocumentos = executarAnterior;
  ctx.executarFluxo = executarComValidacao;
  ctx.cpfValido = cpfValido;
  console.log("[Validação documentos IA] filtro isolado de CEP e CPF carregado");
  return ctx;
};

module.exports._test = {
  normalizarTexto,
  extrairSequenciaFormatada,
  extrairCep,
  extrairCpf,
  cpfValido,
  campoEhCpf,
  contextoCpfPendente,
  buscarContexto,
  somenteDocumentoFormatado,
};
