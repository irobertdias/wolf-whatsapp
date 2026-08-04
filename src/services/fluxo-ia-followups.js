"use strict";

const STATE_KEY = "__wolf_followups_v1";
const TIME_ZONE = "America/Sao_Paulo";

function texto(valor) { return valor === null || valor === undefined ? "" : String(valor); }
function normalizar(valor) {
  return texto(valor).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}
function lerEstado(variaveis) {
  const bruto = variaveis?.[STATE_KEY];
  if (!bruto) return {};
  if (typeof bruto === "object") return { ...bruto };
  try { return JSON.parse(bruto) || {}; } catch (_) { return {}; }
}
function gravarEstado(variaveis, estado) { return { ...(variaveis || {}), [STATE_KEY]: estado }; }
function reengajamentoInteligenteAtivo(config) { return config?.reengajamento_inteligente_ativo !== false; }

function partesAgora(data = new Date()) {
  const partes = new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(data);
  const obter = (tipo) => Number(partes.find((p) => p.type === tipo)?.value || 0);
  return { year: obter("year"), month: obter("month"), day: obter("day"), hour: obter("hour") % 24, minute: obter("minute"), second: obter("second") };
}
function dataLocalParaUtc(year, month, day, hour, minute) {
  const desejado = Date.UTC(year, month - 1, day, hour, minute, 0);
  let chute = desejado;
  for (let i = 0; i < 3; i += 1) {
    const visto = partesAgora(new Date(chute));
    const comoUtc = Date.UTC(visto.year, visto.month - 1, visto.day, visto.hour, visto.minute, 0);
    chute += desejado - comoUtc;
  }
  return new Date(chute);
}
function somarDias(data, dias) {
  const copia = new Date(Date.UTC(data.year, data.month - 1, data.day));
  copia.setUTCDate(copia.getUTCDate() + dias);
  return { year: copia.getUTCFullYear(), month: copia.getUTCMonth() + 1, day: copia.getUTCDate() };
}
function extrairHorario(mensagem) {
  const n = normalizar(mensagem).replace(/\b(\d{1,2})h\b/g, "$1:00");
  const periodo = /\b(?:da|de)\s+(manha|tarde|noite)\b/.exec(n)?.[1] || null;
  const combinado = /\b(?:as|a|pelas?|por volta das?)\s*(\d{1,2})(?:\s*[:h]\s*(\d{1,2}))?\b/.exec(n);
  const simples = /^(\d{1,2})(?:\s*[:h]\s*(\d{1,2}))?(?:\s*(?:horas?|hrs?))?(?:\s*(?:da|de)\s*(manha|tarde|noite))?[.! ]*$/.exec(n);
  const achado = combinado || simples;
  if (!achado) return null;
  let hora = Number(achado[1]); const minuto = Number(achado[2] || 0); const turno = achado[3] || periodo;
  if (turno === "tarde" && hora < 12) hora += 12;
  if (turno === "noite" && hora < 12) hora += 12;
  if (turno === "manha" && hora === 12) hora = 0;
  if (hora < 0 || hora > 23 || minuto < 0 || minuto > 59) return null;
  return { hora, minuto };
}
function pedidoExplicitoDeRetorno(mensagem) {
  const n = normalizar(mensagem);
  return /\b(me chama|me chame|me chamar|pode me chamar|fala comigo|fale comigo|manda mensagem|mande mensagem|me retorna|retorna pra mim|volta a falar|me procura)\b/.test(n)
    || /\b(agora nao|nao posso agora|vou dormir|estou com sono|to com sono|mais tarde eu vejo|depois eu vejo|ja ja te mando|daqui a pouco te mando)\b/.test(n)
    || /\b(?:logo logo|daqui a pouco|mais tarde|depois|quando der|quando puder).{0,35}\b(?:eu\s+)?(?:te\s+)?(?:mando|envio|chamo|falo|respondo)(?:\s+mensagem)?\b/.test(n)
    || /\b(?:eu\s+)?(?:te\s+)?(?:mando|envio|chamo|falo|respondo)(?:\s+mensagem)?.{0,35}\b(?:logo logo|daqui a pouco|mais tarde|depois|quando der|quando puder)\b/.test(n);
}
function intencaoContinuarAgora(mensagem) { return /\b(vamos continuar|pode continuar|continua agora|vamos la|agora posso|pode falar agora|quero continuar)\b/.test(normalizar(mensagem)); }
function apenasAgradecimento(mensagem) {
  const n = normalizar(mensagem).replace(/[.!?]/g, "").trim();
  return /^(ok|beleza|fechou|valeu|obrigad[oa]|muito obrigad[oa]|ta bom|esta bom|combinado|certo|show)(,? (valeu|obrigad[oa]))?$/.test(n);
}
function interpretarAgendamento(mensagem, estado = {}, agora = new Date(), config = {}) {
  const n = normalizar(mensagem);
  const relativo = /\b(?:daqui(?:\s+a)?|em)\s+(\d{1,4})\s*(minutos?|mins?|horas?|hrs?)\b/.exec(n);
  if (relativo && (pedidoExplicitoDeRetorno(mensagem) || estado.aguardandoHorario)) {
    const quantidade = Number(relativo[1]); const ms = /hora|hr/.test(relativo[2]) ? quantidade * 3600000 : quantidade * 60000;
    return { tipo: "agendar", quando: new Date(agora.getTime() + ms), relativo: true };
  }
  const pediu = pedidoExplicitoDeRetorno(mensagem);
  if (!pediu && !estado.aguardandoHorario) return null;
  if (intencaoContinuarAgora(mensagem)) return { tipo: "cancelar" };
  const atual = partesAgora(agora); let data = null;
  if (/\bamanha\b/.test(n)) data = somarDias(atual, 1);
  else if (/\bhoje\b/.test(n)) data = { year: atual.year, month: atual.month, day: atual.day };
  else {
    const dataTexto = /\b(\d{1,2})[\/](\d{1,2})(?:[\/](\d{2,4}))?\b/.exec(n);
    if (dataTexto) { const ano = Number(dataTexto[3] || atual.year); data = { year: ano < 100 ? 2000 + ano : ano, month: Number(dataTexto[2]), day: Number(dataTexto[1]) }; }
  }
  if (!data && estado.dataPretendida) data = estado.dataPretendida;
  const horario = extrairHorario(mensagem);
  if (!horario) return { tipo: "perguntar_horario", dataPretendida: data || somarDias(atual, 1) };
  if (!data) data = /\bamanha\b/.test(n) ? somarDias(atual, 1) : { year: atual.year, month: atual.month, day: atual.day };
  let quando = dataLocalParaUtc(data.year, data.month, data.day, horario.hora, horario.minuto);
  if (quando.getTime() <= agora.getTime() && !/\bhoje\b/.test(n) && !estado.dataPretendida) { data = somarDias(data, 1); quando = dataLocalParaUtc(data.year, data.month, data.day, horario.hora, horario.minuto); }
  const maxDias = Math.max(1, Math.min(365, Number(config.reengajamento_inteligente_maximo_dias || 30)));
  if (quando.getTime() <= agora.getTime() || quando.getTime() > agora.getTime() + maxDias * 86400000) return { tipo: "horario_invalido", dataPretendida: data };
  return { tipo: "agendar", quando };
}
function calcularDisparo(acao, config = {}, agoraMs = Date.now()) {
  const quandoMs = acao?.quando instanceof Date ? acao.quando.getTime() : new Date(acao?.quando).getTime();
  if (!Number.isFinite(quandoMs)) throw new Error("Horario de retorno invalido");
  // Pedidos relativos (daqui X minutos/horas) sao compromissos exatos.
  // A antecedencia configurada vale somente para horarios absolutos.
  const antecedencia = acao?.relativo === true
    ? 0
    : Math.max(0, Math.min(1440, Number(config.reengajamento_inteligente_antecedencia_minutos || 0)));
  return new Date(Math.max(agoraMs + 5000, quandoMs - antecedencia * 60000));
}
function formatarDataHora(data) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: TIME_ZONE, day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(data).replace(",", " às");
}
async function buscarContexto(ctx, workspaceId, canalId, numero) {
  const sessao = await ctx.buscarSessaoFluxo(workspaceId, canalId, numero);
  if (!sessao?.fluxo_id || !sessao?.no_atual || sessao.tipo_input_aguardado !== "fluxo_ia") return null;
  const { data: fluxo, error } = await ctx.supabase.from("fluxos").select("id,workspace_id,nos").eq("id", sessao.fluxo_id).eq("workspace_id", workspaceId).maybeSingle();
  if (error || !fluxo) return null;
  const no = (fluxo.nos || []).find((item) => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
  return no ? { sessao, config: no.dados || {} } : null;
}

module.exports = function carregar_fluxo_ia_followups(ctx) {
  const executarFluxoOriginal = ctx.executarFluxo;
  if (typeof executarFluxoOriginal !== "function") throw new Error("executarFluxo precisa ser carregado antes de fluxo-ia-followups");

  // Usado só depois que a decisão de agendamento já foi persistida no banco
  // (updates acima sempre rodam antes do envio). Se o envio falhar aqui, o
  // catch externo não pode cair no motor principal — isso processaria a
  // mesma mensagem do cliente de novo, além do agendamento já commitado
  // ter ficado sem a confirmação que o cliente deveria ter recebido.
  async function enviarDecisaoDeAgendamento(fnEnviar, sessaoId, mensagem) {
    try {
      await fnEnviar(mensagem);
    } catch (erroEnvio) {
      console.error(`[Follow-ups IA] agendamento já salvo (sessão=${sessaoId}), mas falhou ao enviar a confirmação:`, erroEnvio.message);
    }
  }

  async function executarPrincipalControlado(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts) {
    let botRespondeu = false;
    const enviarMonitorado = async (...args) => {
      const resultado = await fnEnviar(...args);
      botRespondeu = true;
      return resultado;
    };

    const resultado = await executarFluxoOriginal(workspaceId, canalId, numero, mensagemCliente, enviarMonitorado, fluxoIdPreferido, opts);

    try {
      const contextoAtual = await buscarContexto(ctx, workspaceId, canalId, numero);
      if (contextoAtual) {
        const variaveisAtuais = { ...(contextoAtual.sessao.variaveis || {}) };
        const estadoAtual = lerEstado(variaveisAtuais);
        const agora = new Date().toISOString();
        const novoEstado = {
          ...estadoAtual,
          aguardandoRespostaCliente: botRespondeu,
          lembretesEnviados: botRespondeu ? 0 : Math.max(0, Number(estadoAtual.lembretesEnviados || 0)),
          ultimoLembreteEm: botRespondeu ? null : (estadoAtual.ultimoLembreteEm || null),
          respondeuEm: botRespondeu ? agora : (estadoAtual.respondeuEm || agora),
        };
        await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveisAtuais, novoEstado) }).eq("id", contextoAtual.sessao.id);
      }
    } catch (error) {
      console.error("[Follow-ups IA] não foi possível atualizar o lado que aguarda resposta:", error.message);
    }

    return resultado;
  }

  async function executarFluxoComFollowups(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}) {
    const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
      && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.followups, workspaceId, canalId, numero, fluxoIdPreferido);
    if (!extensaoAtiva || process.env.FLUXO_IA_FOLLOWUPS_ENABLED === "false" || opts.forcarNovaSessao) return executarFluxoOriginal(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    try {
      const contexto = await buscarContexto(ctx, workspaceId, canalId, numero);
      if (!contexto) return executarFluxoOriginal(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
      const { sessao, config } = contexto; const variaveis = { ...(sessao.variaveis || {}) }; let estado = lerEstado(variaveis);
      if (estado.agendadoPara && !estado.enviadoEm) {
        const inteligenteAtivo = reengajamentoInteligenteAtivo(config);
        const reagendamento = inteligenteAtivo
          ? interpretarAgendamento(mensagemCliente, estado, new Date(), config)
          : null;
        if (reagendamento?.tipo === "agendar") {
          const dispararEm = calcularDisparo(reagendamento, config);
          estado = {
            lembretesEnviados: 0,
            agendadoPara: reagendamento.quando.toISOString(),
            dispararEm: dispararEm.toISOString(),
            criadoEm: new Date().toISOString(),
          };
          await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
          await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, `Pronto! Corrigi seu retorno para ${formatarDataHora(reagendamento.quando)}. Vou te chamar automaticamente no horário combinado. 😊`);
          return true;
        }
        if (reagendamento?.tipo === "perguntar_horario") {
          estado = { ...estado, aguardandoHorario: true, dataPretendida: reagendamento.dataPretendida, lembretesEnviados: 0 };
          await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
          await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, "Claro! Qual é o novo horário em que você quer que eu te chame? 😊");
          return true;
        }
        if (apenasAgradecimento(mensagemCliente)) { await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, "De nada! 😊 Seu retorno continua agendado. Falo com você no horário combinado."); return true; }
        estado = { lembretesEnviados: 0, respondeuEm: new Date().toISOString() };
        await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
        return executarPrincipalControlado(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
      }
      const inteligenteAtivo = reengajamentoInteligenteAtivo(config);
      if (inteligenteAtivo) {
        const acao = interpretarAgendamento(mensagemCliente, estado, new Date(), config);
        if (acao?.tipo === "perguntar_horario") {
          estado = { ...estado, aguardandoHorario: true, dataPretendida: acao.dataPretendida, lembretesEnviados: 0 };
          await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
          await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, "Combinado 😊 Qual horário fica melhor para eu te chamar?"); return true;
        }
        if (acao?.tipo === "horario_invalido") {
          estado = { ...estado, aguardandoHorario: true, dataPretendida: acao.dataPretendida };
          await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
          await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, "Esse horário já passou ou ficou muito distante. Qual outro horário fica melhor para você? 😊"); return true;
        }
        if (acao?.tipo === "agendar") {
          const dispararEm = calcularDisparo(acao, config);
          estado = { lembretesEnviados: 0, agendadoPara: acao.quando.toISOString(), dispararEm: dispararEm.toISOString(), criadoEm: new Date().toISOString() };
          await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
          await enviarDecisaoDeAgendamento(fnEnviar, sessao.id, `Combinado! Seu retorno ficou agendado para ${formatarDataHora(acao.quando)}. Vou te chamar automaticamente no horário combinado. 😊`); return true;
        }
      }
      estado = { ...estado, aguardandoHorario: false, dataPretendida: null, aguardandoRespostaCliente: false, lembretesEnviados: 0, ultimoLembreteEm: null, respondeuEm: new Date().toISOString() };
      await ctx.supabase.from("fluxo_sessoes").update({ variaveis: gravarEstado(variaveis, estado) }).eq("id", sessao.id);
    } catch (error) { console.error("[Follow-ups IA] gancho ignorado para preservar o fluxo principal:", error.message); }
    return executarPrincipalControlado(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
  }
  ctx.executarFluxoSemFollowups = executarFluxoOriginal;
  ctx.executarFluxo = executarFluxoComFollowups;
  ctx.FOLLOWUPS_IA_STATE_KEY = STATE_KEY;
  console.log("[Follow-ups IA] módulo isolado carregado (desative com FLUXO_IA_FOLLOWUPS_ENABLED=false)");
  return ctx;
};
module.exports._test = { STATE_KEY, normalizar, extrairHorario, pedidoExplicitoDeRetorno, interpretarAgendamento, calcularDisparo, formatarDataHora, reengajamentoInteligenteAtivo };
