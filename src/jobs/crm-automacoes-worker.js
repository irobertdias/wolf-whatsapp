module.exports = function carregar_crm_automacoes_worker(ctx) {
  const { supabase, sessoes, getConfigCanal, salvarMensagem, enviarMensagemWaba, enviarTemplateWaba, enviarTextoWebjs, executarFluxo } = ctx;
  // Polling curto com leitura em lote: alteracoes do CRM entram no fluxo em
  // poucos segundos sem fazer uma consulta separada para cada proposta.
  const INTERVALO_MS = 2000;
  let executando = false;
  let pausadoPorMigracao = false;
  const texto = (valor) => valor === null || valor === undefined ? "" : String(valor);
  const numeroLimpo = (valor) => texto(valor).replace(/\D/g, "");

  function lerCampo(proposta, campo) {
    if (!campo) return undefined;
    if (campo.startsWith("custom.")) return (proposta.dados_customizados || {})[campo.slice(7)];
    return proposta[campo];
  }

  function corresponde(gatilho, anterior, atual) {
    const operador = gatilho.operador || "mudou_para";
    const esperado = texto(gatilho.valor).trim().toLowerCase();
    const antes = texto(anterior).trim().toLowerCase();
    const agora = texto(atual).trim().toLowerCase();
    if (operador === "alterou") return antes !== agora;
    if (operador === "mudou_de") return antes === esperado && antes !== agora;
    if (operador === "igual") return agora === esperado;
    if (operador === "contem") return agora.includes(esperado);
    if (operador === "preenchido") return agora !== "" && antes !== agora;
    if (operador === "vazio") return agora === "" && antes !== agora;
    return agora === esperado && antes !== agora;
  }

  function proximoNo(fluxo, noId) {
    const aresta = (fluxo.conexoes || []).find(a => a.de === noId && Number(a.saidaIndex || 0) === 0);
    return aresta?.para || null;
  }

  async function localizarNumeroOrigem(proposta) {
    const salvo = numeroLimpo(proposta.dados_customizados?.numero_origem_whatsapp);
    if (salvo) return salvo;

    // A sessao que criou a proposta recebe proposta_id nas variaveis. Procuramos
    // somente sessoes criadas antes da venda para nao confundir com uma sessao
    // aberta posteriormente pela propria automacao.
    let consulta = supabase.from("fluxo_sessoes")
      .select("numero,canal_id,created_at")
      .eq("workspace_id", proposta.workspace_id)
      .filter("variaveis->>proposta_id", "eq", texto(proposta.id));
    if (proposta.created_at) consulta = consulta.lte("created_at", proposta.created_at);
    const { data: sessaoOrigem, error } = await consulta
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) console.warn("[CRM Automacao] nao foi possivel localizar sessao de origem:", error.message);
    const numeroSessao = numeroLimpo(sessaoOrigem?.numero);
    if (numeroSessao) return numeroSessao;

    return numeroLimpo(proposta.telefone1 || proposta.telefone2 || proposta.telefone3);
  }

  async function localizarCanal(proposta, numero) {
    if (proposta.canal_id) return proposta.canal_id;
    const candidatos = [numero, `+${numero}`];
    const { data: atendimento } = await supabase.from("atendimentos").select("canal_id")
      .eq("workspace_id", proposta.workspace_id).in("numero", candidatos).not("canal_id", "is", null)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (atendimento?.canal_id) return atendimento.canal_id;
    const { data: mensagem } = await supabase.from("mensagens").select("canal_id")
      .eq("workspace_id", proposta.workspace_id).in("numero", candidatos).not("canal_id", "is", null)
      .order("created_at", { ascending: false }).limit(1).maybeSingle();
    return mensagem?.canal_id || null;
  }

  async function criarEnvio(proposta, canalId, numero, gatilho) {
    const config = await getConfigCanal(canalId);
    if (!config) throw new Error(`Canal ${canalId} não encontrado`);
    const tipo = config.tipo || sessoes[String(canalId)]?.tipo || "webjs";
    const nome = proposta.nome || numero;
    const salvar = async (mensagem, providerId = null) => {
      await salvarMensagem(proposta.workspace_id, canalId, config.fila || null, numero, mensagem, "bot", nome, providerId);
    };
    const enviarTexto = async (mensagem) => {
      const corpo = texto(mensagem).trim();
      if (!corpo) return;
      if (tipo === "waba") {
        const resposta = await enviarMensagemWaba(config, numero, corpo);
        await salvar(corpo, resposta?.messages?.[0]?.id || null);
        return;
      }
      const sessao = sessoes[String(canalId)];
      if (!sessao?.client || sessao.status !== "conectado") throw new Error(`Canal WebJS ${canalId} desconectado`);
      const resposta = await enviarTextoWebjs(sessao.client, numero, corpo);
      if (!resposta?.success) throw new Error(resposta?.error || "Falha no envio WebJS");
      await salvar(corpo);
    };
    if (tipo === "waba" && gatilho.modo_primeiro_envio === "template" && gatilho.template_nome) {
      const resposta = await enviarTemplateWaba(config, numero, gatilho.template_nome, gatilho.template_idioma || "pt_BR", []);
      await salvar(`[Template: ${gatilho.template_nome}]`, resposta?.messages?.[0]?.id || null);
    }
    return { enviarTexto, tipo };
  }

  function variaveisDaProposta(proposta, campo, anterior, atual) {
    const vars = {};
    for (const [chave, valor] of Object.entries(proposta)) {
      if (chave !== "dados_customizados" && valor !== null && valor !== undefined) vars[chave] = texto(valor);
    }
    Object.assign(vars, proposta.dados_customizados || {});
    vars.proposta_id = texto(proposta.id);
    vars.crm_campo_alterado = campo;
    vars.crm_valor_anterior = texto(anterior);
    vars.crm_valor_novo = texto(atual);
    return vars;
  }

  async function liberarFluxoBotParaAutomacaoCrm(workspaceId, canalId, numero) {
    const candidatos = ctx.variantesNumeroCliente
      ? ctx.variantesNumeroCliente(numero)
      : [String(numero), `+${String(numero).replace(/^\+/, "")}`];
    const { data: atendimento, error } = await supabase.from("atendimentos")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .in("numero", candidatos)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) {
      console.warn(`⚠️ [CRM Automação] Não foi possível localizar o atendimento: ${error.message}`);
      return;
    }
    if (!atendimento) return;

    const { error: erroLiberacao } = await supabase.from("atendimentos")
      .update({
        atendente: "BOT",
        status: "aberto",
        bloqueado_fluxo: false,
        bloqueado_ia: false,
        bloqueado_typebot: false,
        bloqueado_ate: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", atendimento.id)
      .eq("workspace_id", workspaceId);

    if (erroLiberacao) throw erroLiberacao;
    console.log(`🔓 [CRM Automação] Atendimento ${atendimento.id} retomado pelo gatilho do CRM`);
  }
  async function disparar(proposta, fluxo, no, snapshot) {
    const campo = no.dados?.campo || "status_venda";
    const anterior = lerCampo(snapshot, campo);
    const atual = lerCampo(proposta, campo);
    if (!corresponde(no.dados || {}, anterior, atual)) return;
    const iniciarNoId = proximoNo(fluxo, no.id);
    if (!iniciarNoId) throw new Error(`Gatilho CRM ${no.id} sem bloco conectado`);
    const evento = { workspace_id: proposta.workspace_id, proposta_id: proposta.id, fluxo_id: fluxo.id, no_id: no.id,
      campo, valor_anterior: texto(anterior), valor_novo: texto(atual), proposta_updated_at: proposta.updated_at, status: "processando" };
    const { data: criado, error: erroEvento } = await supabase.from("crm_automacao_eventos").insert(evento).select("id").maybeSingle();
    if (erroEvento) { if (erroEvento.code === "23505") return; throw erroEvento; }
    try {
      const numero = await localizarNumeroOrigem(proposta);
      if (!numero) throw new Error("Venda sem numero de origem para a automacao");
      const canalId = await localizarCanal(proposta, numero);
      if (!canalId) throw new Error("Não foi possível localizar o canal que originou a venda");
      await liberarFluxoBotParaAutomacaoCrm(proposta.workspace_id, canalId, numero);
      const envio = await criarEnvio(proposta, canalId, numero, no.dados || {});
      await supabase.from("crm_automacao_eventos").update({ canal_id: canalId, numero }).eq("id", criado.id);
      await ctx.executarFluxo(proposta.workspace_id, canalId, numero, "", envio.enviarTexto, fluxo.id, {
        canalTipo: envio.tipo, forcarNovaSessao: true, iniciarNoId,
        variaveisIniciais: variaveisDaProposta(proposta, campo, anterior, atual), proposta,
      });
      await supabase.from("crm_automacao_eventos").update({ status: "concluido", processed_at: new Date().toISOString() }).eq("id", criado.id);
      console.log(`✅ [CRM Automação] proposta=${proposta.id} campo=${campo} ${texto(anterior)} → ${texto(atual)} fluxo=${fluxo.id}`);
    } catch (erro) {
      await supabase.from("crm_automacao_eventos").update({ status: "erro", erro: erro.message, processed_at: new Date().toISOString() }).eq("id", criado.id);
      throw erro;
    }
  }

  async function verificarAutomacoesCrm() {
    if (executando || pausadoPorMigracao) return;
    executando = true;
    try {
      const { data: fluxos, error: erroFluxos } = await supabase.from("fluxos").select("id,workspace_id,nos,conexoes").eq("ativo", true);
      if (erroFluxos) throw erroFluxos;
      const porWorkspace = new Map();
      for (const fluxo of (fluxos || [])) {
        const gatilhos = (fluxo.nos || []).filter(no => no.tipo === "gatilho_crm" && no.dados?.ativo !== false);
        if (!gatilhos.length) continue;
        if (!porWorkspace.has(fluxo.workspace_id)) porWorkspace.set(fluxo.workspace_id, []);
        porWorkspace.get(fluxo.workspace_id).push({ ...fluxo, gatilhos });
      }
      if (!porWorkspace.size) return;
      const { data: propostas, error: erroPropostas } = await supabase.from("proposta").select("*")
        .in("workspace_id", Array.from(porWorkspace.keys())).order("updated_at", { ascending: false }).limit(1000);
      if (erroPropostas) throw erroPropostas;
      const listaPropostas = propostas || [];
      const idsPropostas = listaPropostas.map(proposta => proposta.id).filter(id => id !== null && id !== undefined);
      let estados = [];
      if (idsPropostas.length) {
        const { data, error: erroEstados } = await supabase.from("crm_automacao_estado")
          .select("proposta_id,snapshot,proposta_updated_at")
          .in("proposta_id", idsPropostas);
        if (erroEstados) throw erroEstados;
        estados = data || [];
      }
      const estadoPorProposta = new Map(estados.map(estado => [String(estado.proposta_id), estado]));
      const propostasSemEstado = listaPropostas.filter(proposta => !estadoPorProposta.has(String(proposta.id)));
      if (propostasSemEstado.length) {
        const novosEstados = propostasSemEstado.map(proposta => ({
          proposta_id: proposta.id,
          workspace_id: proposta.workspace_id,
          snapshot: proposta,
          proposta_updated_at: proposta.updated_at,
        }));
        const { error: erroNovosEstados } = await supabase.from("crm_automacao_estado").upsert(novosEstados);
        if (erroNovosEstados) throw erroNovosEstados;
      }

      for (const proposta of listaPropostas) {
        const estado = estadoPorProposta.get(String(proposta.id));
        if (!estado) continue;
        if (texto(estado.proposta_updated_at) === texto(proposta.updated_at)) continue;
        for (const fluxo of (porWorkspace.get(proposta.workspace_id) || [])) {
          for (const gatilho of fluxo.gatilhos) {
            try { await disparar(proposta, fluxo, gatilho, estado.snapshot || {}); }
            catch (erro) { console.error(`❌ [CRM Automação] proposta=${proposta.id} gatilho=${gatilho.id}:`, erro.message); }
          }
        }
        await supabase.from("crm_automacao_estado").upsert({ proposta_id: proposta.id, workspace_id: proposta.workspace_id,
          snapshot: proposta, proposta_updated_at: proposta.updated_at, updated_at: new Date().toISOString() });
      }
    } catch (erro) {
      if (/crm_automacao_|updated_at/i.test(erro.message || "")) {
        pausadoPorMigracao = true;
        console.warn("⚠️ Motor CRM aguardando a migration 20260716_motor_automacoes_crm.sql:", erro.message);
      } else console.error("❌ [CRM Automação] erro no worker:", erro.message);
    } finally { executando = false; }
  }

  setInterval(verificarAutomacoesCrm, INTERVALO_MS).unref?.();
  setTimeout(verificarAutomacoesCrm, 1500).unref?.();
  console.log("🤖 Motor de automações do CRM ativo (checagem em lote a cada 2s)");
  Object.assign(ctx, { verificarAutomacoesCrm });
  return ctx;
};
