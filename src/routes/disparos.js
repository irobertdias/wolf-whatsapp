module.exports = function carregar_disparos(ctx) {
  let {
    app,
    supabase,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    validarDisparoDoWorkspace,
    processarDisparo,
    processarDisparoWaba
  } = ctx;

app.post("/disparos/criar", async (req, res) => {
  // 🗓️ agendarPara: ISO timestamp opcional. Se preenchido e no futuro, disparo só roda quando chegar a hora.
  // 💰 contatos (opcional): [{numero, vars: {nome, valor, ...}}] — cobrança personalizada por contato.
  //    Se vier, IGNORA `numeros` e usa esses contatos com vars.
  // 🏷️ origem (opcional): "manual" (default) | "cobranca" | "agendado". Pra distinguir na UI.
  const { workspaceId, canalId, criadoPor, nome, mensagem, numeros, contatos, delayMinSeg, delayMaxSeg, agendarPara, origem } = req.body;

  // Validações: aceita OU numeros[] (modo clássico) OU contatos[] (modo cobrança/personalizado)
  const temContatos = Array.isArray(contatos) && contatos.length > 0;
  const temNumeros = Array.isArray(numeros) && numeros.length > 0;
  if (!workspaceId || !canalId || !mensagem || (!temContatos && !temNumeros)) {
    return res.status(400).json({ success: false, error: "Campos obrigatórios faltando (workspaceId, canalId, mensagem, e numeros[] OU contatos[])" });
  }
  // 🔒 MULTI-TENANT CRÍTICO: valida que canal pertence ao workspace.
  // Antes, atacante podia criar disparo em massa usando WhatsApp de OUTRO cliente.
  const v = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  const totalSolicitado = temContatos ? contatos.length : numeros.length;
  if (totalSolicitado > 1000) return res.status(400).json({ success: false, error: "Máximo 1000 contatos por campanha" });

  const minSeg = Math.max(30, parseInt(delayMinSeg) || 30);
  const maxSeg = Math.min(300, parseInt(delayMaxSeg) || 60);
  if (minSeg > maxSeg) return res.status(400).json({ success: false, error: "Delay mínimo > máximo" });

  // 🗓️ Valida agendarPara se veio. null = roda agora; futuro = agendado.
  let agendadoParaISO = null;
  if (agendarPara) {
    const dt = new Date(agendarPara);
    if (isNaN(dt.getTime())) return res.status(400).json({ success: false, error: "agendarPara: data/hora inválida" });
    agendadoParaISO = dt.toISOString();
  }

  try {
    const { data: disparo, error: err1 } = await supabase.from("disparos").insert([{
      workspace_id: workspaceId, canal_id: canalId, criado_por: criadoPor || "sistema",
      nome: nome || `Disparo ${new Date().toLocaleString("pt-BR")}`,
      mensagem, delay_min_seg: minSeg, delay_max_seg: maxSeg,
      status: "pendente", total_contatos: totalSolicitado,
      tipo: "webjs",
      agendado_para: agendadoParaISO,  // 🗓️ null = roda agora
      origem: origem || "manual",       // 💰 "cobranca" pra filtrar na UI da cobrança
    }]).select().single();
    if (err1) throw err1;

    // 💰 Modo cobrança: cada contato tem suas vars próprias
    let contatosParaInserir;
    if (temContatos) {
      contatosParaInserir = contatos
        .map(c => ({
          numero: String(c.numero || "").replace(/\D/g, ""),
          vars: c.vars || null,
        }))
        .filter(c => c.numero.length >= 10 && c.numero.length <= 15)
        .map(c => ({ disparo_id: disparo.id, numero: c.numero, vars: c.vars, status: "pendente" }));
    } else {
      // Modo clássico: só números, sem vars
      contatosParaInserir = numeros
        .map(n => String(n).replace(/\D/g, ""))
        .filter(n => n.length >= 10 && n.length <= 15)
        .map(n => ({ disparo_id: disparo.id, numero: n, status: "pendente" }));
    }

    for (let i = 0; i < contatosParaInserir.length; i += 500) {
      const lote = contatosParaInserir.slice(i, i + 500);
      await supabase.from("disparo_contatos").insert(lote);
    }

    await supabase.from("disparos").update({ total_contatos: contatosParaInserir.length }).eq("id", disparo.id);

    // 🗓️ Se agendado pro futuro, NÃO dispara agora — scheduler pega quando chegar a hora.
    const ehFuturo = agendadoParaISO && new Date(agendadoParaISO).getTime() > Date.now();
    if (ehFuturo) {
      console.log(`🗓️ [Disparo WebJS ${disparo.id}] AGENDADO para ${agendadoParaISO} (${contatosParaInserir.length} contatos${temContatos ? ', personalizado' : ''})`);
    } else {
      console.log(`🚀 [Disparo WebJS ${disparo.id}] Criado: ${contatosParaInserir.length} contatos${temContatos ? ' (mensagem personalizada por contato)' : ''}${origem === 'cobranca' ? ' [COBRANÇA]' : ''}`);
      processarDisparo(disparo.id);
    }

    res.json({ success: true, disparoId: disparo.id, totalContatos: contatosParaInserir.length, agendadoPara: agendadoParaISO });
  } catch (e) { console.error("Erro /disparos/criar:", e.message); res.status(500).json({ success: false, error: e.message }); }
});

app.post("/disparos/criar-waba", async (req, res) => {
  // 🗓️ agendarPara: ISO timestamp opcional. Se preenchido e no futuro, disparo só roda quando chegar a hora.
  const {
    workspaceId, canalId, criadoPor, nome,
    templateId, varsFixas, contatos,
    delayMinSeg, delayMaxSeg, agendarPara
  } = req.body;

  if (!workspaceId || !canalId || !templateId || !Array.isArray(contatos) || contatos.length === 0) {
    return res.status(400).json({ success: false, error: "Campos obrigatórios faltando (workspaceId, canalId, templateId, contatos)" });
  }
  // 🔒 MULTI-TENANT CRÍTICO: valida canal E template pertencem ao workspace.
  // Antes, atacante podia disparar template alheio usando canal alheio.
  const vc = await validarCanalDoWorkspace(canalId, workspaceId);
  if (!vc.ok) return res.status(403).json({ success: false, error: vc.motivo });
  const vt = await validarTemplateDoWorkspace(templateId, workspaceId);
  if (!vt.ok) return res.status(403).json({ success: false, error: vt.motivo });

  if (contatos.length > 5000) return res.status(400).json({ success: false, error: "Máximo 5000 contatos por campanha WABA" });

  const minSeg = Math.max(0, parseInt(delayMinSeg) || 1);
  const maxSeg = Math.min(60, parseInt(delayMaxSeg) || 3);
  if (minSeg > maxSeg) return res.status(400).json({ success: false, error: "Delay mínimo > máximo" });

  // 🗓️ Valida agendarPara se veio. null = roda agora; futuro = agendado.
  let agendadoParaISO = null;
  if (agendarPara) {
    const dt = new Date(agendarPara);
    if (isNaN(dt.getTime())) return res.status(400).json({ success: false, error: "agendarPara: data/hora inválida" });
    agendadoParaISO = dt.toISOString();
  }

  try {
    // Recarrega o template com TODOS os campos (validador só pega básico)
    const { data: template } = await supabase.from("templates_waba").select("*").eq("id", templateId).single();
    if (!template) return res.status(404).json({ success: false, error: "Template não encontrado" });
    if (template.status !== "aprovado") return res.status(400).json({ success: false, error: `Template não está aprovado (status: ${template.status})` });
    if (template.canal_id !== parseInt(canalId)) return res.status(400).json({ success: false, error: "Template pertence a outro canal" });

    const contatosValidos = contatos
      .filter(c => c && c.numero)
      .map(c => ({
        numero: String(c.numero).replace(/\D/g, ""),
        vars: c.vars || {}
      }))
      .filter(c => c.numero.length >= 10 && c.numero.length <= 15);

    if (contatosValidos.length === 0) return res.status(400).json({ success: false, error: "Nenhum contato válido" });

    const bodyComp = (template.componentes || []).find(c => c.type === "BODY");
    const previewMsg = bodyComp?.text || `[Template: ${template.meta_template_name}]`;

    const { data: disparo, error: err1 } = await supabase.from("disparos").insert([{
      workspace_id: workspaceId, canal_id: parseInt(canalId), criado_por: criadoPor || "sistema",
      nome: nome || `Disparo WABA ${new Date().toLocaleString("pt-BR")}`,
      mensagem: previewMsg,
      delay_min_seg: minSeg, delay_max_seg: maxSeg,
      status: "pendente", total_contatos: contatosValidos.length,
      tipo: "waba",
      template_id: template.id,
      template_name: template.meta_template_name,
      template_language: template.idioma,
      template_components: template.componentes,
      template_vars_fixas: varsFixas || {},
      agendado_para: agendadoParaISO  // 🗓️ null = roda agora
    }]).select().single();
    if (err1) throw err1;

    const registros = contatosValidos.map(c => ({
      disparo_id: disparo.id,
      numero: c.numero,
      status: "pendente",
      variaveis: c.vars
    }));

    for (let i = 0; i < registros.length; i += 500) {
      const lote = registros.slice(i, i + 500);
      await supabase.from("disparo_contatos").insert(lote);
    }

    console.log(`🚀 [Disparo WABA ${disparo.id}] Criado: ${contatosValidos.length} contatos, template ${template.meta_template_name}`);

    // 🗓️ Se agendado pro futuro, NÃO dispara agora — scheduler pega quando chegar a hora.
    const ehFuturo = agendadoParaISO && new Date(agendadoParaISO).getTime() > Date.now();
    if (ehFuturo) {
      console.log(`🗓️ [Disparo WABA ${disparo.id}] AGENDADO para ${agendadoParaISO}`);
    } else {
      processarDisparoWaba(disparo.id);
    }

    res.json({ success: true, disparoId: disparo.id, totalContatos: contatosValidos.length, agendadoPara: agendadoParaISO });
  } catch (e) { console.error("Erro /disparos/criar-waba:", e.message); res.status(500).json({ success: false, error: e.message }); }
});

app.post("/disparos/pausar", async (req, res) => {
  const { disparoId, workspaceId } = req.body;
  if (!disparoId) return res.status(400).json({ success: false, error: "disparoId obrigatório" });
  // 🔒 MULTI-TENANT: valida disparo pertence ao workspace.
  // Antes, atacante podia pausar campanhas de outros workspaces (DoS).
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarDisparoDoWorkspace(disparoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    await supabase.from("disparos").update({ status: "pausado", pausado_motivo: "manual" }).eq("id", disparoId).eq("workspace_id", workspaceId).eq("status", "rodando");
    console.log(`⏸️ Disparo ${disparoId} pausado manualmente (ws=${workspaceId})`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/disparos/retomar", async (req, res) => {
  const { disparoId, workspaceId } = req.body;
  if (!disparoId) return res.status(400).json({ success: false, error: "disparoId obrigatório" });
  // 🔒 MULTI-TENANT: valida disparo pertence ao workspace.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarDisparoDoWorkspace(disparoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    await supabase.from("disparos").update({ status: "rodando", pausado_motivo: null }).eq("id", disparoId).eq("workspace_id", workspaceId).in("status", ["pausado"]);
    console.log(`▶️ Disparo ${disparoId} retomado (ws=${workspaceId})`);
    processarDisparo(disparoId);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post("/disparos/cancelar", async (req, res) => {
  const { disparoId, workspaceId } = req.body;
  if (!disparoId) return res.status(400).json({ success: false, error: "disparoId obrigatório" });
  // 🔒 MULTI-TENANT: valida disparo pertence ao workspace.
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório (segurança multi-tenant)" });
  const v = await validarDisparoDoWorkspace(disparoId, workspaceId);
  if (!v.ok) return res.status(403).json({ success: false, error: v.motivo });

  try {
    await supabase.from("disparos").update({ status: "cancelado", finalizado_em: new Date().toISOString() }).eq("id", disparoId).eq("workspace_id", workspaceId).in("status", ["rodando", "pausado", "pendente"]);
    console.log(`🛑 Disparo ${disparoId} cancelado (ws=${workspaceId})`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ═════════════════════════════════════════════════════════════════════
// 📨 TEMPLATES WABA — rotas + worker de sincronização (30min)
// ═════════════════════════════════════════════════════════════════════
  return ctx;
};
