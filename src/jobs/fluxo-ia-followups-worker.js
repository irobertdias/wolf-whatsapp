"use strict";

const STATUS_ATENDIMENTO_ENCERRADO = new Set(["resolvido", "finalizado", "encerrado", "fechado"]);

function atendimentoEstaEncerrado(status) {
  return STATUS_ATENDIMENTO_ENCERRADO.has(String(status || "").trim().toLowerCase());
}

function atendimentoEncerraSessao(atendimento, sessao, agoraMs = Date.now()) {
  if (!atendimentoEstaEncerrado(atendimento?.status)) return false;
  const bloqueadoAte = new Date(atendimento?.bloqueado_ate || 0).getTime();
  if (Number.isFinite(bloqueadoAte) && bloqueadoAte > agoraMs) return true;
  const encerradoEm = new Date(atendimento?.updated_at || 0).getTime();
  const sessaoCriadaEm = new Date(sessao?.created_at || 0).getTime();
  return Number.isFinite(encerradoEm) && Number.isFinite(sessaoCriadaEm) && encerradoEm >= sessaoCriadaEm;
}

function canalValidoParaSessao(config, sessao) {
  if (!config) return { valido: false, motivo: "canal_inexistente" };
  if (String(config.workspaceId || "") !== String(sessao.workspace_id || "")) return { valido: false, motivo: "workspace_do_canal_divergente" };
  if (String(config.modo || "") !== "fluxo") return { valido: false, motivo: "automacao_do_canal_desativada" };
  if (String(config.fluxoId || "") !== String(sessao.fluxo_id || "")) return { valido: false, motivo: "fluxo_desvinculado_do_canal" };
  return { valido: true, motivo: null };
}
module.exports = function carregar_fluxo_ia_followups_worker(ctx) {
  const { supabase, sessoes, getConfigCanal, salvarMensagem, enviarMensagemWaba, enviarTextoWebjs, substituirVariaveis, FOLLOWUPS_IA_STATE_KEY, verificarBloqueioManualBot, criarErroBotBloqueado } = ctx;
  const INTERVALO_MS = 30000;
  let executando = false;
  const texto = (valor) => valor === null || valor === undefined ? "" : String(valor);
  const numeroLimpo = (valor) => texto(valor).replace(/\D/g, "");
  const lerEstado = (variaveis) => {
    const bruto = variaveis?.[FOLLOWUPS_IA_STATE_KEY];
    if (!bruto) return {};
    if (typeof bruto === "object") return { ...bruto };
    try { return JSON.parse(bruto) || {}; } catch (_) { return {}; }
  };

  async function cancelarAgendamento(sessao, motivo) {
    const variaveis = { ...(sessao.variaveis || {}) };
    const atual = lerEstado(variaveis);
    if (atual.motivoCancelamento === motivo && atual.aguardandoRespostaCliente !== true && !atual.agendadoPara && !atual.dispararEm) return false;
    variaveis[FOLLOWUPS_IA_STATE_KEY] = {
      ...atual, aguardandoRespostaCliente: false, agendadoPara: null, dispararEm: null, enviadoEm: null,
      canceladoEm: new Date().toISOString(), motivoCancelamento: motivo,
    };
    const { error } = await supabase.from("fluxo_sessoes").update({ variaveis, updated_at: new Date().toISOString() })
      .eq("id", sessao.id).eq("status", "ativo");
    if (error) throw error;
    console.log(`[Follow-ups IA] sessão=${sessao.id} agendamento cancelado: ${motivo}`);
    return true;
  }

  async function cancelarSessaoOrfa(sessao, motivo) {
    const variaveis = { ...(sessao.variaveis || {}) };
    variaveis[FOLLOWUPS_IA_STATE_KEY] = {
      ...lerEstado(variaveis), aguardandoRespostaCliente: false, agendadoPara: null, dispararEm: null, enviadoEm: null,
      canceladoEm: new Date().toISOString(), motivoCancelamento: motivo,
    };
    const { error } = await supabase.from("fluxo_sessoes").update({
      status: "finalizado", aguardando_input: false, tipo_input_aguardado: null,
      variaveis, updated_at: new Date().toISOString(),
    }).eq("id", sessao.id).eq("status", "ativo");
    if (error) throw error;
    console.log(`[Follow-ups IA] sessão órfã=${sessao.id} encerrada definitivamente: ${motivo}`);
    return true;
  }
  async function cancelarSeAtendimentoEncerrado(sessao) {
    const numero = numeroLimpo(sessao.numero);
    const { data, error } = await supabase.from("atendimentos")
      .select("status,updated_at,bloqueado_ate")
      .eq("workspace_id", sessao.workspace_id)
      .eq("canal_id", sessao.canal_id)
      .in("numero", [numero, `+${numero}`])
      .in("status", [...STATUS_ATENDIMENTO_ENCERRADO])
      .order("updated_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    if (!atendimentoEncerraSessao(data, sessao)) return false;
    const variaveis = { ...(sessao.variaveis || {}) };
    variaveis[FOLLOWUPS_IA_STATE_KEY] = {
      ...lerEstado(variaveis), aguardandoRespostaCliente: false,
      agendadoPara: null, dispararEm: null, enviadoEm: null,
      canceladoEm: new Date().toISOString(), motivoCancelamento: "atendimento_encerrado",
    };
    const { error: erroSessao } = await supabase.from("fluxo_sessoes").update({
      status: "finalizado", aguardando_input: false, tipo_input_aguardado: null,
      variaveis, updated_at: new Date().toISOString(),
    }).eq("id", sessao.id).eq("status", "ativo");
    if (erroSessao) throw erroSessao;
    console.log(`[Follow-ups IA] sessão=${sessao.id} cancelada definitivamente: atendimento ${data.status}`);
    return true;
  }

  async function enviar(sessao, mensagem) {
    if (await cancelarSeAtendimentoEncerrado(sessao)) return false;
    const controle = await verificarBloqueioManualBot(sessao.workspace_id, sessao.canal_id, sessao.numero);
    if (controle.bloqueado) { await cancelarAgendamento(sessao, "bot_bloqueado"); return false; }
    const config = await getConfigCanal(sessao.canal_id);
    const canal = canalValidoParaSessao(config, sessao);
    if (!canal.valido) { await cancelarSessaoOrfa(sessao, canal.motivo); return false; }
    const numero = numeroLimpo(sessao.numero);
    const tipo = config.tipo || sessoes[String(sessao.canal_id)]?.tipo || "webjs";
    let providerId = null;
    if (tipo === "waba") {
      const resposta = await enviarMensagemWaba(config, numero, mensagem);
      providerId = resposta?.messages?.[0]?.id || null;
    } else {
      const canal = sessoes[String(sessao.canal_id)];
      if (!canal?.client || canal.status !== "conectado") throw new Error(`Canal WebJS ${sessao.canal_id} desconectado`);
      const resposta = await enviarTextoWebjs(canal.client, numero, mensagem);
      if (!resposta?.success) throw new Error(resposta?.error || "Falha no envio WebJS");
    }
    // A mensagem já foi entregue ao cliente neste ponto. Uma falha só em
    // registrar o histórico não pode propagar e reverter o estado do
    // agendamento (ver catch em processar()) — isso faria o próximo ciclo
    // do worker (30s depois) reenviar a mesma mensagem já entregue.
    try {
      await salvarMensagem(sessao.workspace_id, sessao.canal_id, config.fila || null, numero, mensagem, "bot", numero, providerId);
    } catch (erroRegistro) {
      console.error(`[Follow-ups IA] mensagem entregue mas falhou ao registrar no histórico (sessão=${sessao.id}):`, erroRegistro.message);
    }
    return true;
  }

  async function reservar(sessao, variaveis, estado, extra = {}) {
    variaveis[FOLLOWUPS_IA_STATE_KEY] = estado;
    let query = supabase.from("fluxo_sessoes").update({ variaveis, updated_at: new Date().toISOString(), ...extra })
      .eq("id", sessao.id).eq("status", "ativo").eq("aguardando_input", true);
    if (sessao.updated_at) query = query.eq("updated_at", sessao.updated_at);
    const { data, error } = await query.select("id").maybeSingle();
    if (error) throw error;
    return Boolean(data?.id);
  }

  function lembretes(config) {
    if (config.reengajamento_ativo !== true) return [];
    const itens = Array.isArray(config.reengajamento_lembretes) ? config.reengajamento_lembretes.slice(0, 20) : [];
    return itens.map((item) => ({ minutos: Math.max(1, Math.min(10080, Number(item?.minutos || 10))), mensagem: texto(item?.mensagem).trim() })).filter((item) => item.mensagem);
  }

  async function finalizarPorInatividade(sessao, variaveis, estado) {
    const agora = new Date().toISOString();
    estado.finalizadoEm = agora; estado.motivoFinalizacao = "limite_lembretes";
    if (!await reservar(sessao, variaveis, estado, { status: "finalizado", aguardando_input: false, tipo_input_aguardado: null })) return;
    const numero = numeroLimpo(sessao.numero);
    let { error } = await supabase.from("atendimentos").update({ status: "resolvido", updated_at: agora })
      .eq("workspace_id", sessao.workspace_id).eq("canal_id", sessao.canal_id).in("numero", [numero, `+${numero}`]);
    if (error) ({ error } = await supabase.from("atendimentos").update({ status: "resolvido" })
      .eq("workspace_id", sessao.workspace_id).eq("canal_id", sessao.canal_id).in("numero", [numero, `+${numero}`]));
    if (error) throw error;
    console.log(`[Follow-ups IA] atendimento ${numero} finalizado após limite de lembretes`);
  }

  async function processar(sessao, fluxo) {
    if (await cancelarSeAtendimentoEncerrado(sessao)) return;
    const controle = await verificarBloqueioManualBot(sessao.workspace_id, sessao.canal_id, sessao.numero);
    if (controle.bloqueado) { await cancelarAgendamento(sessao, "bot_bloqueado"); return; }
    const no = (fluxo?.nos || []).find((item) => item.id === sessao.no_atual && item.tipo === "fluxo_ia");
    if (!no) return;
    const config = no.dados || {}; const variaveis = { ...(sessao.variaveis || {}) }; const estado = lerEstado(variaveis); const agoraMs = Date.now();
    if (config.reengajamento_inteligente_ativo !== false && estado.agendadoPara && !estado.enviadoEm) {
      const dispararMs = new Date(estado.dispararEm || estado.agendadoPara).getTime();
      if (Number.isFinite(dispararMs) && dispararMs <= agoraMs) {
        const novoEstado = { ...estado, enviadoEm: new Date().toISOString() };
        if (!await reservar(sessao, variaveis, novoEstado)) return;
        const mensagem = substituirVariaveis(texto(config.reengajamento_inteligente_mensagem).trim() || "Oi, {{nome}}! 😊 Estou passando conforme combinamos. Podemos continuar exatamente de onde paramos?", variaveis);
        try { const enviado = await enviar(sessao, mensagem); if (!enviado) return; console.log(`[Follow-ups IA] retorno inteligente enviado (sessão=${sessao.id})`); }
        catch (error) {
          novoEstado.enviadoEm = null; novoEstado.ultimoErro = error.message; variaveis[FOLLOWUPS_IA_STATE_KEY] = novoEstado;
          await supabase.from("fluxo_sessoes").update({ variaveis }).eq("id", sessao.id); throw error;
        }
      }
      return;
    }
    if (estado.aguardandoHorario) return;
    // Lembretes comuns só podem sair quando a última ação foi uma resposta do bot.
    // Se o cliente já respondeu e a IA ainda não continuou, quem está devendo a
    // mensagem é o sistema; nesse caso o worker não pode cobrar o cliente.
    if (estado.aguardandoRespostaCliente !== true) return;
    const lista = lembretes(config);
    if (!lista.length) return;
    const enviados = Math.max(0, Number(estado.lembretesEnviados || 0));
    if (enviados >= lista.length) {
      if (config.reengajamento_finalizar_automatico !== true) return;
      const minutos = Math.max(1, Math.min(10080, Number(config.reengajamento_finalizar_apos_minutos || 120)));
      const referencia = new Date(estado.ultimoLembreteEm || sessao.updated_at || sessao.created_at).getTime();
      if (Number.isFinite(referencia) && agoraMs - referencia >= minutos * 60000) await finalizarPorInatividade(sessao, variaveis, estado);
      return;
    }
    const atual = lista[enviados];
    const referencia = new Date(estado.ultimoLembreteEm || estado.respondeuEm || sessao.updated_at || sessao.created_at).getTime();
    if (!Number.isFinite(referencia) || agoraMs - referencia < atual.minutos * 60000) return;
    const mensagem = substituirVariaveis(atual.mensagem, variaveis).trim();
    if (!mensagem) return;
    const novoEstado = { ...estado, lembretesEnviados: enviados + 1, ultimoLembreteEm: new Date().toISOString() };
    if (!await reservar(sessao, variaveis, novoEstado)) return;
    try { const enviado = await enviar(sessao, mensagem); if (!enviado) return; console.log(`[Follow-ups IA] lembrete ${enviados + 1}/${lista.length} enviado (sessão=${sessao.id})`); }
    catch (error) {
      novoEstado.lembretesEnviados = enviados; novoEstado.ultimoLembreteEm = estado.ultimoLembreteEm || null; novoEstado.ultimoErro = error.message;
      variaveis[FOLLOWUPS_IA_STATE_KEY] = novoEstado; await supabase.from("fluxo_sessoes").update({ variaveis }).eq("id", sessao.id); throw error;
    }
  }

  async function verificarFollowupsFluxoIA() {
    if (executando || process.env.FLUXO_IA_FOLLOWUPS_ENABLED === "false") return;
    executando = true;
    try {
      const { data: sessoesAtivas, error } = await supabase.from("fluxo_sessoes")
        .select("id,workspace_id,canal_id,fluxo_id,numero,no_atual,variaveis,created_at,updated_at")
        .eq("status", "ativo").eq("aguardando_input", true).eq("tipo_input_aguardado", "fluxo_ia").order("updated_at", { ascending: true }).limit(300);
      if (error) throw error;
      if (!(sessoesAtivas || []).length) return;
      const ids = [...new Set(sessoesAtivas.map((item) => item.fluxo_id).filter(Boolean))];
      const { data: fluxos, error: erroFluxos } = await supabase.from("fluxos").select("id,workspace_id,nos").in("id", ids).eq("ativo", true);
      if (erroFluxos) throw erroFluxos;
      const mapa = new Map((fluxos || []).map((fluxo) => [String(fluxo.id), fluxo]));
      for (const sessao of sessoesAtivas) {
        try {
          const configCanal = await getConfigCanal(sessao.canal_id);
          const canal = canalValidoParaSessao(configCanal, sessao);
          if (!canal.valido) { await cancelarSessaoOrfa(sessao, canal.motivo); continue; }
          const fluxo = mapa.get(String(sessao.fluxo_id));
          if (!fluxo || fluxo.workspace_id !== sessao.workspace_id) { await cancelarSessaoOrfa(sessao, "fluxo_inativo_ou_excluido"); continue; }
          const extensaoAtiva = typeof ctx.extensaoFluxoIAAtiva === "function"
            && await ctx.extensaoFluxoIAAtiva(ctx.CHAVES_EXTENSOES_FLUXO_IA.followups, sessao.workspace_id, sessao.canal_id, sessao.numero, sessao.fluxo_id);
          if (!extensaoAtiva) { await cancelarAgendamento(sessao, "followup_desativado"); continue; }
          await processar(sessao, fluxo);
        } catch (erro) { console.error(`[Follow-ups IA] sessão=${sessao.id}:`, erro.message); }
      }
    } catch (erro) { console.error("[Follow-ups IA] erro no worker:", erro.message); }
    finally { executando = false; }
  }
  setInterval(verificarFollowupsFluxoIA, INTERVALO_MS).unref?.();
  setTimeout(verificarFollowupsFluxoIA, 5000).unref?.();
  ctx.verificarFollowupsFluxoIA = verificarFollowupsFluxoIA;
  ctx.processarFollowupFluxoIA = processar;
  console.log("[Follow-ups IA] worker isolado ativo (30s)");
  return ctx;
};

module.exports._test = { atendimentoEstaEncerrado, atendimentoEncerraSessao, canalValidoParaSessao };
