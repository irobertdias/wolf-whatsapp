module.exports = function carregar_canais(ctx) {
  let {
    sessoes,
    LocalAuth,
    path,
    ROOT_DIR,
    crypto,
    app,
    supabase,
    jobsRecuperacao,
    jobAtivoPorCanal,
    filaRecuperacao,
    operacoesWebjsEmAndamento,
    matarChromium,
    validarCanalDoWorkspace,
    apagarPastaSeExistir,
    sessaoWebjsSalva,
    limparLocksSessaoWebjs,
    getConfigCanal,
    finalizarSessaoFluxo,
    criarSessaoWebjs,
    periodoRecuperacao,
    jobRecuperacaoPublico,
    executarFilaRecuperacao,
    criarSessaoWaba,
    variantesNumeroAtendimento,
    marcarBotParado,
    liberarBotParado,
    normalizarNumero
  } = ctx;

async function destruirClienteWebjsComLimite(client, limiteMs = 10000) {
  if (!client) return;
  await Promise.race([
    Promise.resolve().then(() => client.destroy()).catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, limiteMs)),
  ]);
}

app.post("/configurar-ia", async (req, res) => {
  const { canalId, workspaceId, ia, apiKey, prompt, fila, modo, fluxoId, iaCrmAtivo, iaCrmMapeamento, iaCrmCamposObrigatorios, iaAgrupamentoMs } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    let fluxoValidado = null;
    if (modo === "fluxo") {
      const fluxoNumerico = Number(fluxoId);
      if (!Number.isInteger(fluxoNumerico) || fluxoNumerico <= 0) {
        return res.status(400).json({ success: false, error: "Selecione um fluxo válido" });
      }
      const { data: fluxo, error: erroFluxo } = await supabase.from("fluxos")
        .select("id,nome,workspace_id,ativo")
        .eq("id", fluxoNumerico)
        .eq("workspace_id", workspaceId)
        .maybeSingle();
      if (erroFluxo) throw erroFluxo;
      if (!fluxo) return res.status(404).json({ success: false, error: "Fluxo não encontrado neste workspace" });
      if (fluxo.ativo === false) return res.status(400).json({ success: false, error: "O fluxo selecionado está inativo" });
      fluxoValidado = fluxo;
    }

    const { data: canalAnterior, error: erroAnterior } = await supabase.from("conexoes")
      .select("id,fluxo_id")
      .eq("id", canalId)
      .eq("workspace_id", workspaceId)
      .maybeSingle();
    if (erroAnterior) throw erroAnterior;
    if (!canalAnterior) return res.status(404).json({ success: false, error: "Canal não encontrado" });

    const patch = {
      ia: ia || "gpt",
      prompt: prompt || "",
      fila: fila || "",
      modo: modo || "nenhum",
      fluxo_id: fluxoValidado ? String(fluxoValidado.id) : "",
      fluxo_nome: fluxoValidado?.nome || "",
    };
    if (apiKey) patch.api_key = apiKey;

    const { data: canalAtualizado, error: erroAtualizacao } = await supabase.from("conexoes")
      .update(patch)
      .eq("id", canalId)
      .eq("workspace_id", workspaceId)
      .select("id,workspace_id,modo,fluxo_id,fluxo_nome")
      .maybeSingle();
    if (erroAtualizacao) throw erroAtualizacao;
    if (!canalAtualizado) throw new Error("O banco não confirmou a atualização do canal");

    const fluxoMudou = String(canalAnterior.fluxo_id || "") !== String(canalAtualizado.fluxo_id || "");
    if (sessoes[canalId]) {
      const configAtual = sessoes[canalId].configIA || {};
      sessoes[canalId].configIA = {
        ...configAtual,
        ia: patch.ia,
        apiKey: apiKey || configAtual.apiKey || "",
        prompt: patch.prompt,
        fila: patch.fila,
        modo: patch.modo,
        fluxoId: canalAtualizado.fluxo_id || "",
        fluxoNome: canalAtualizado.fluxo_nome || "",
        ia_crm_ativo: iaCrmAtivo === true,
        ia_crm_mapeamento: iaCrmMapeamento || {},
        ia_crm_campos_obrigatorios: Array.isArray(iaCrmCamposObrigatorios) ? iaCrmCamposObrigatorios : [],
        ia_agrupamento_ms: Number(iaAgrupamentoMs || 3500),
      };
    }
    if (fluxoMudou) {
      await supabase.from("fluxo_sessoes").update({ status: "finalizado", updated_at: new Date().toISOString() })
        .eq("workspace_id", workspaceId).eq("canal_id", canalId).eq("status", "ativo");
    }
    console.log("🔄 Config canal " + canalId + ": modo=" + patch.modo + " fluxo=" + (canalAtualizado.fluxo_id || "nenhum"));
    res.json({ success: true, canal: canalAtualizado, fluxo_alterado: fluxoMudou });
  } catch (e) {
    console.error("❌ Config canal " + canalId + ":", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post("/canal/criar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
    if (config.tipo === "webjs") criarSessaoWebjs(config);
    else if (config.tipo === "waba") criarSessaoWaba(config);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/resetar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio (seguranca multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const chaveCanal = String(canalId);
  if (operacoesWebjsEmAndamento.has(chaveCanal)) {
    return res.status(409).json({ success: false, error: "Este canal ja esta sendo conectado. Aguarde alguns segundos." });
  }
  operacoesWebjsEmAndamento.add(chaveCanal);

  try {
    const sessao = sessoes[canalId];
    if (sessao) sessao.substituida = true;
    await destruirClienteWebjsComLimite(sessao?.client);
    delete sessoes[canalId];

    limparLocksSessaoWebjs(canalId, "/resetar");
    apagarPastaSeExistir(path.join(ROOT_DIR, ".wwebjs_auth", "session-canal_" + canalId));
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");

    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal nao encontrado" });
    if (config.tipo !== "webjs") {
      return res.status(400).json({ success: false, error: "Novo QR esta disponivel somente para WhatsApp Web" });
    }

    await new Promise((resolve) => setTimeout(resolve, 500));
    const novaSessao = criarSessaoWebjs(config);
    return res.status(202).json({
      success: true,
      status: novaSessao?.status || "inicializando",
      mensagem: "Nova sessao iniciada. O QR aparecera assim que o WhatsApp Web responder.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  } finally {
    operacoesWebjsEmAndamento.delete(chaveCanal);
  }
});

// 🆕 ═══════════════════════════════════════════════════════════════════════
// 🆕 v4.5 — AUTO-RECUPERAÇÃO DE CHROMIUM ZUMBI
//
// Sintoma: canal WebJS deixa de responder (Runtime.callFunctionOn timed out,
//          navigating frame was detached, target closed, etc). Antes era
//          preciso SSH + curl /reconectar manualmente. Agora os endpoints
//          de envio detectam o erro e auto-reconectam em background.



app.post("/sincronizar-conversas", async (req, res) => {
  const { canalId, workspaceId } = req.body || {};
  if (!canalId || !workspaceId) return res.status(400).json({ success: false, error: "Canal e workspace são obrigatórios" });
  const validacao = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!validacao.ok) return res.status(403).json({ success: false, error: validacao.motivo });

  try {
    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal não encontrado" });
    if (config.tipo !== "webjs") {
      return res.status(400).json({ success: false, error: "A recuperação retroativa está disponível somente para WhatsApp Web" });
    }
    const sessao = sessoes[canalId];
    if (!sessao || sessao.status !== "conectado" || !sessao.client) {
      return res.status(409).json({ success: false, error: "Conecte o canal antes de recuperar as conversas" });
    }
    if (String(sessao.workspaceId) !== String(workspaceId)) {
      return res.status(403).json({ success: false, error: "A sessão não pertence a este workspace" });
    }

    const ativoId = jobAtivoPorCanal.get(Number(canalId));
    const ativo = ativoId ? jobsRecuperacao.get(ativoId) : null;
    if (ativo && ["aguardando", "processando"].includes(ativo.status)) {
      return res.json({ success: true, existente: true, job: jobRecuperacaoPublico(ativo) });
    }

    const periodo = periodoRecuperacao(req.body);
    const job = {
      id: crypto.randomUUID(),
      canalId: Number(canalId),
      workspaceId: String(workspaceId),
      fila: config.fila || "Fila Principal",
      ...periodo,
      status: "aguardando",
      etapa: "Na fila de recuperação",
      criadoEm: new Date().toISOString(),
      totalConversas: 0,
      conversasProcessadas: 0,
      mensagensAnalisadas: 0,
      importadas: 0,
      recebidas: 0,
      enviadas: 0,
      duplicadas: 0,
      ignoradas: 0,
      falhas: 0,
      avisos: [],
      limitado: false,
    };
    jobsRecuperacao.set(job.id, job);
    jobAtivoPorCanal.set(Number(canalId), job.id);
    filaRecuperacao.push(job.id);
    executarFilaRecuperacao().catch(erro => console.error("❌ Fila de recuperação:", erro.message));
    return res.status(202).json({ success: true, job: jobRecuperacaoPublico(job) });
  } catch (erro) {
    return res.status(400).json({ success: false, error: erro.message });
  }
});

app.get("/sincronizar-conversas/status", (req, res) => {
  const { jobId, canalId, workspaceId } = req.query || {};
  if (!workspaceId) return res.status(400).json({ success: false, error: "Workspace obrigatório" });
  const id = jobId || jobAtivoPorCanal.get(Number(canalId));
  const job = id ? jobsRecuperacao.get(String(id)) : null;
  if (!job) return res.status(404).json({ success: false, error: "Recuperação não encontrada ou já encerrada há mais de uma hora" });
  if (String(job.workspaceId) !== String(workspaceId) || (canalId && Number(job.canalId) !== Number(canalId))) {
    return res.status(403).json({ success: false, error: "Recuperação não pertence a este workspace" });
  }
  return res.json({ success: true, job: jobRecuperacaoPublico(job) });
});

// /reconectar — RECONECTA o canal SEM apagar a pasta de sessão LocalAuth.
// ═══════════════════════════════════════════════════════════════════════
// Diferença crítica em relação ao /resetar:
//
//   /resetar    → destrói cliente + APAGA pasta .wwebjs_auth/session-canal_X
//                 → usuário precisa escanear QR de novo (perdeu o login)
//                 → uso: trocar número, problema grave, sessão corrompida
//
//   /reconectar → destrói cliente atual + recria sessão Puppeteer
//                 → LocalAuth restaura o login automaticamente do disco
//                 → uso: tirar do "detached frame", reconectar após queda
//                 → SEM perder QR, SEM precisar escanear de novo!
//
// É a solução pro problema "todo restart eu perco sessões e tenho que escanear
// QR de cliente em cliente" — agora você usa /reconectar pro caso comum e
// /resetar só quando precisar mesmo trocar o número/conta WhatsApp.
app.post("/reconectar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatorio (seguranca multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const chaveCanal = String(canalId);
  if (operacoesWebjsEmAndamento.has(chaveCanal)) {
    return res.status(409).json({ success: false, error: "Este canal ja esta sendo conectado. Aguarde alguns segundos." });
  }
  operacoesWebjsEmAndamento.add(chaveCanal);

  try {
    const sessaoAtual = sessoes[canalId];
    if (sessaoAtual?.status === "conectado" && sessaoAtual.client) {
      return res.json({ success: true, conectado: true, sessao_salva: true, mensagem: "Canal ja esta conectado." });
    }

    if (sessaoAtual) sessaoAtual.substituida = true;
    await destruirClienteWebjsComLimite(sessaoAtual?.client);
    delete sessoes[canalId];
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");
    limparLocksSessaoWebjs(canalId, "/reconectar");

    const config = await getConfigCanal(canalId);
    if (!config) return res.status(404).json({ success: false, error: "Canal nao encontrado" });
    if (config.tipo !== "webjs") {
      return res.status(400).json({ success: false, error: "Reconectar esta disponivel somente para WhatsApp Web" });
    }

    const temSessaoSalva = sessaoWebjsSalva(canalId);
    await new Promise((resolve) => setTimeout(resolve, 750));
    const novaSessao = criarSessaoWebjs(config);
    return res.status(202).json({
      success: true,
      status: novaSessao?.status || "inicializando",
      sessao_salva: temSessaoSalva,
      mensagem: temSessaoSalva ? "Reconectando com a sessao salva." : "Aguardando um novo QR.",
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  } finally {
    operacoesWebjsEmAndamento.delete(chaveCanal);
  }
});

app.post("/desconectar", async (req, res) => {
  const { canalId, workspaceId } = req.body;
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatorio" });
  // 🔒 MULTI-TENANT: workspaceId obrigatório + valida canal pertence ao workspace.
  // Antes, atacante podia desconectar WhatsApp de outros workspaces (DoS).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    const sessao = sessoes[canalId];
    if (sessao?.client) {
      try { await sessao.client.logout(); console.log(`🚪 Logout canal ${canalId}`); } catch (e) {}
      try { await sessao.client.destroy(); } catch (e) {}
    }
    delete sessoes[canalId];
    apagarPastaSeExistir(path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`));
    await ctx.atualizarStatusCanal(canalId, "desconectado", "");
    console.log(`✅ Canal ${canalId} desconectado`);
    res.json({ success: true });
  } catch (error) { res.status(500).json({ success: false, error: error.message }); }
});

app.get("/qr-data", async (req, res) => {
  const canalId = req.query.canalId;
  const workspaceId = req.query.workspaceId;
  if (!canalId) return res.status(400).json({ error: "canalId obrigatorio" });
  if (!workspaceId) return res.status(400).json({ error: "workspaceId obrigatorio (seguranca multi-tenant)" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ error: v.motivo });

  const s = sessoes[canalId];
  if (!s) return res.json({ status: "desconectado", qr: null, numero: null, erro: null });
  return res.json({
    status: s.status,
    qr: s.qrCode || null,
    numero: s.numeroConectado || null,
    erro: s.erroInicializacao || null,
  });
});

app.post("/assumir", async (req, res) => {
  const { numero, canalId, workspaceId, atendenteEmail } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório (segurança multi-tenant)" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });

  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const numeroNormalizado = normalizarNumero(numero);
  const numerosEquivalentes = variantesNumeroAtendimento(numero);
  marcarBotParado(workspaceId, canalId, numero);
  if (sessoes[canalId]) {
    sessoes[canalId].assumidos.add(numero);
    if (numeroNormalizado) sessoes[canalId].assumidos.add(numeroNormalizado);
  }

  const atendenteValor = atendenteEmail || "Humano";
  console.log(`[Parar BOT] ws=${workspaceId} canal=${canalId} numero=${numeroNormalizado} atendente=${atendenteValor}`);
  try {
    const { data, error } = await supabase.from("atendimentos").update({
      atendente: atendenteValor,
      status: "aberto",
      bloqueado_ia: true,
      bloqueado_fluxo: true,
      bloqueado_typebot: true,
    })
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .in("numero", numerosEquivalentes)
      .in("status", ["pendente", "aberto", "em_atendimento"])
      .select("id");

    if (error) throw error;
    if (!data?.length) {
      liberarBotParado(workspaceId, canalId, numero);
      return res.status(404).json({ success: false, error: "Atendimento ativo nao encontrado para parar o BOT." });
    }
    return res.json({ success: true, atendimentosAtualizados: data.length });
  } catch (error) {
    liberarBotParado(workspaceId, canalId, numero);
    console.error(`[Parar BOT] Falha ao gravar bloqueio: ${error.message}`);
    return res.status(500).json({ success: false, error: "Nao foi possivel parar o BOT." });
  }
});
app.post("/devolver", async (req, res) => {
  const { numero, canalId, workspaceId } = req.body;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  if (!canalId) return res.status(400).json({ success: false, error: "canalId obrigatório (segurança multi-tenant)" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const numeroNormalizado = normalizarNumero(numero);
  const numerosControle = variantesNumeroAtendimento(numero);
  const { data: atendimentosLiberados, error: erroLiberacao } = await supabase.from("atendimentos").update({
    atendente: "BOT",
    status: "aberto",
    bloqueado_ia: false,
    bloqueado_fluxo: false,
    bloqueado_typebot: false,
  })
    .eq("workspace_id", workspaceId)
    .eq("canal_id", canalId)
    .in("numero", numerosControle)
    .in("status", ["pendente", "aberto", "em_atendimento"])
    .select("id");
  if (erroLiberacao) {
    console.error(`[Devolver BOT] Falha ao liberar automacao: ${erroLiberacao.message}`);
    return res.status(500).json({ success: false, error: "Nao foi possivel devolver o atendimento ao BOT." });
  }
  if (!atendimentosLiberados?.length) {
    return res.status(404).json({ success: false, error: "Atendimento ativo nao encontrado para devolver ao BOT." });
  }
  liberarBotParado(workspaceId, canalId, numero);
  if (sessoes[canalId]) {
    sessoes[canalId].assumidos.delete(numero);
    if (numeroNormalizado) sessoes[canalId].assumidos.delete(numeroNormalizado);
  }
  // Devolver ao BOT apenas libera a automacao. A sessao do fluxo permanece
  // ativa para continuar exatamente na variavel em que o humano interrompeu.

  // Compatibilidade com atendimentos que foram devolvidos ao BOT por uma
  // versao anterior, que finalizava a sessao do fluxo. Somente sessoes abertas
  // por uma alteracao do CRM sao restauradas aqui; vendas normais permanecem
  // intocadas.
  try {
    const numeroTexto = String(numero).trim();
    const numeroDigitos = numeroTexto.replace(/\D/g, "");
    const numerosEquivalentes = [...new Set([
      numeroTexto,
      numeroDigitos,
      numeroDigitos ? `+${numeroDigitos}` : "",
    ].filter(Boolean))];

    const { data: sessoesCliente, error: erroSessoes } = await supabase
      .from("fluxo_sessoes")
      .select("id,status,canal_id,fluxo_id,no_atual,variaveis,aguardando_input,tipo_input_aguardado,updated_at")
      .eq("workspace_id", workspaceId)
      .in("numero", numerosEquivalentes)
      .or(`canal_id.eq.${canalId},canal_id.is.null`)
      .order("updated_at", { ascending: false })
      .limit(20);
    if (erroSessoes) throw erroSessoes;

    const lerVariaveis = (valor) => {
      if (valor && typeof valor === "object") return valor;
      if (typeof valor !== "string") return {};
      try { return JSON.parse(valor); } catch { return {}; }
    };
    const sessaoCrm = (sessoesCliente || []).find((sessao) => {
      const vars = lerVariaveis(sessao.variaveis);
      return Boolean(
        sessao.fluxo_id
        && sessao.no_atual
        && sessao.aguardando_input === true
        && vars.crm_campo_alterado
      );
    });

    if (sessaoCrm) {
      const agora = new Date().toISOString();
      const outrasAtivas = (sessoesCliente || [])
        .filter((sessao) => sessao.id !== sessaoCrm.id && sessao.status === "ativo")
        .map((sessao) => sessao.id);
      if (outrasAtivas.length) {
        const { error: erroEncerrarDuplicadas } = await supabase
          .from("fluxo_sessoes")
          .update({ status: "finalizado", updated_at: agora })
          .in("id", outrasAtivas);
        if (erroEncerrarDuplicadas) throw erroEncerrarDuplicadas;
      }

      const { error: erroRetomada } = await supabase
        .from("fluxo_sessoes")
        .update({
          status: "ativo",
          aguardando_input: true,
          tipo_input_aguardado: sessaoCrm.tipo_input_aguardado || "fluxo_ia",
          updated_at: agora,
        })
        .eq("id", sessaoCrm.id)
        .eq("workspace_id", workspaceId);
      if (erroRetomada) throw erroRetomada;
      console.log(`[Devolver BOT] Sessao CRM ${sessaoCrm.id} restaurada no ponto ${sessaoCrm.no_atual}`);
    }
  } catch (erroRetomada) {
    // A liberacao do BOT nao pode falhar por causa da restauracao opcional.
    console.error(`[Devolver BOT] Nao foi possivel restaurar a sessao CRM: ${erroRetomada.message}`);
  }
  res.json({ success: true });
});

// ═══════════════════════════════════════════════════════════════════════
// 🆕 ROTAS DE VARIÁVEIS DE FLUXO (acesso externo às variáveis salvas)
// ═══════════════════════════════════════════════════════════════════════
// Permite consultar variáveis capturadas pelos fluxos do CRM, dashboards, etc.
// Sempre exige workspaceId (segurança multi-tenant).

// GET /fluxo-variaveis?workspaceId=X&numero=Y[&canalId=Z]
// Retorna todas as variáveis salvas pra esse cliente
  return ctx;
};
