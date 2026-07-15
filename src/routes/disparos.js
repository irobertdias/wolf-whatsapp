module.exports = function carregar_disparos(ctx) {
  let {
    app,
    supabase,
    sessoes,
    sessaoWebjsSalva,
    getConfigCanal,
    enviarTemplateWaba,
    enviarTextoWebjs,
    criarSessaoWebjs,
    validarCanalDoWorkspace,
    validarTemplateDoWorkspace,
    validarDisparoDoWorkspace,
    DISPAROS_EM_PROGRESSO
  } = ctx;

async function processarDisparo(disparoId) {
  if (DISPAROS_EM_PROGRESSO.has(disparoId)) {
    console.log(`⚠️ Disparo ${disparoId} já está sendo processado`);
    return;
  }
  DISPAROS_EM_PROGRESSO.add(disparoId);

  try {
    const { data: disparo } = await supabase.from("disparos").select("*").eq("id", disparoId).single();
    if (!disparo) { DISPAROS_EM_PROGRESSO.delete(disparoId); return; }
    if (disparo.status !== "rodando" && disparo.status !== "pendente") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    // 🗓️ Defesa em profundidade: se alguém chamar processarDisparo num agendado, ignora.
    if (disparo.agendado_para && new Date(disparo.agendado_para).getTime() > Date.now()) {
      console.log(`🗓️ [Disparo ${disparoId}] Agendado pra ${disparo.agendado_para} — ainda não chegou a hora, pulando`);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    if (disparo.tipo === "waba") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return processarDisparoWaba(disparoId);
    }

    console.log(`🚀 [Disparo ${disparoId}] Iniciando processamento WebJS (canal ${disparo.canal_id})`);

    if (disparo.status === "pendente") {
      await supabase.from("disparos").update({ status: "rodando", iniciado_em: new Date().toISOString() }).eq("id", disparoId);
    }

    let falhasSeguidas = 0;

    while (true) {
      const { data: atual } = await supabase.from("disparos").select("status, delay_min_seg, delay_max_seg, canal_id, mensagem, workspace_id").eq("id", disparoId).single();
      if (!atual || atual.status !== "rodando") {
        console.log(`⏸️ [Disparo ${disparoId}] Parou (status=${atual?.status})`);
        break;
      }

      let sessao = sessoes[atual.canal_id];
      if (!sessao) {
        if (sessaoWebjsSalva(atual.canal_id)) {
          console.log(`🔄 [Disparo ${disparoId}] Canal ${atual.canal_id} não está em memória, restaurando...`);
          const configCanal = await getConfigCanal(atual.canal_id);
          if (configCanal && configCanal.tipo === "webjs") {
            criarSessaoWebjs(configCanal);
            sessao = sessoes[atual.canal_id];
            for (let i = 0; i < 60; i++) {
              if (sessao?.status === "conectado") break;
              await new Promise(r => setTimeout(r, 500));
            }
          }
        }
      }

      if (!sessao || sessao.tipo !== "webjs" || sessao.status !== "conectado" || !sessao.client) {
        console.log(`⏸️ [Disparo ${disparoId}] Canal ${atual.canal_id} desconectado, pausando`);
        await supabase.from("disparos").update({ status: "pausado", pausado_motivo: "canal_desconectado" }).eq("id", disparoId);
        break;
      }

      const { data: contatos } = await supabase.from("disparo_contatos").select("*").eq("disparo_id", disparoId).eq("status", "pendente").order("id").limit(1);
      if (!contatos || contatos.length === 0) {
        const { data: stats } = await supabase.from("disparo_contatos").select("status").eq("disparo_id", disparoId);
        const total = stats?.length || 0;
        const enviados = stats?.filter(s => s.status === "enviado").length || 0;
        const falhas = stats?.filter(s => s.status === "falha").length || 0;
        await supabase.from("disparos").update({
          status: "concluido",
          finalizado_em: new Date().toISOString(),
          total_enviados: enviados,
          total_falhas: falhas
        }).eq("id", disparoId);
        console.log(`✅ [Disparo ${disparoId}] CONCLUÍDO: ${enviados}/${total} enviados, ${falhas} falhas`);
        break;
      }

      if (!sessao._warmedUp) {
        try {
          console.log(`🔥 [Disparo ${disparoId}] Aquecendo Store do WhatsApp Web...`);
          await Promise.race([
            sessao.client.getChats(),
            new Promise((_, rej) => setTimeout(() => rej(new Error("warm-up timeout 10s")), 10000))
          ]);
          console.log(`🔥 [Disparo ${disparoId}] Store pronto!`);
        } catch (eWarm) {
          console.log(`⚠️ [Disparo ${disparoId}] Warm-up falhou (${eWarm.message}) — seguindo sem ele`);
        }
        sessao._warmedUp = true;
      }

      const contato = contatos[0];
      const numeroSanitizado = String(contato.numero).replace(/\D/g, "");

      // 💰 Se o contato tem vars, substitui {{var}} na mensagem (cobrança personalizada).
      //    Se não tem (disparo clássico), usa a mensagem como está.
      let msgFinal = atual.mensagem;
      if (contato.vars && typeof contato.vars === "object") {
        msgFinal = msgFinal.replace(/\{\{(\w+)\}\}/g, (_, k) => {
          const v = contato.vars[k];
          return (v === undefined || v === null) ? "" : String(v);
        });
      }

      const resEnvio = await enviarTextoWebjs(sessao.client, numeroSanitizado, msgFinal, { timeoutMs: 20000 });
      const sucesso = resEnvio.success;
      const erroMsg = resEnvio.error || null;

      if (sucesso) {
        await supabase.from("disparo_contatos").update({ status: "enviado", enviado_em: new Date().toISOString() }).eq("id", contato.id);
        await supabase.from("mensagens").insert([{
          numero: numeroSanitizado, mensagem: msgFinal, de: "humano",
          workspace_id: atual.workspace_id, canal_id: atual.canal_id
        }]);
        console.log(`📤 [Disparo ${disparoId}] ✅ ${numeroSanitizado} (via ${resEnvio.via})`);
        falhasSeguidas = 0;
      } else {
        await supabase.from("disparo_contatos").update({ status: "falha", erro: erroMsg || "erro desconhecido" }).eq("id", contato.id);
        console.log(`📤 [Disparo ${disparoId}] ❌ ${numeroSanitizado}: ${erroMsg}`);
        falhasSeguidas++;

        if (falhasSeguidas >= 3) {
          console.log(`⛔ [Disparo ${disparoId}] 3 falhas seguidas, PAUSANDO`);
          await supabase.from("disparos").update({ status: "pausado", pausado_motivo: "muitas_falhas" }).eq("id", disparoId);
          break;
        }
      }

      const { count: totalEnviados } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "enviado");
      const { count: totalFalhas } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "falha");
      await supabase.from("disparos").update({ total_enviados: totalEnviados || 0, total_falhas: totalFalhas || 0 }).eq("id", disparoId);

      const delayMs = (Math.floor(Math.random() * (atual.delay_max_seg - atual.delay_min_seg + 1)) + atual.delay_min_seg) * 1000;
      console.log(`⏳ [Disparo ${disparoId}] Aguardando ${Math.round(delayMs/1000)}s...`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  } catch (e) {
    console.error(`❌ [Disparo ${disparoId}] Erro:`, e.message);
    await supabase.from("disparos").update({ status: "erro", erro_msg: e.message }).eq("id", disparoId);
  }

  DISPAROS_EM_PROGRESSO.delete(disparoId);
}

// ═════════════════════════════════════════════════════════════════════
// 🚀 WORKER DE DISPAROS EM MASSA — WABA (API OFICIAL) — intacto
// ═════════════════════════════════════════════════════════════════════

async function processarDisparoWaba(disparoId) {
  if (DISPAROS_EM_PROGRESSO.has(disparoId)) return;
  DISPAROS_EM_PROGRESSO.add(disparoId);

  try {
    const { data: disparo } = await supabase.from("disparos").select("*").eq("id", disparoId).single();
    if (!disparo) { DISPAROS_EM_PROGRESSO.delete(disparoId); return; }
    if (disparo.status !== "rodando" && disparo.status !== "pendente") {
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    // 🗓️ Defesa em profundidade: se alguém chamar processarDisparoWaba num agendado, ignora.
    if (disparo.agendado_para && new Date(disparo.agendado_para).getTime() > Date.now()) {
      console.log(`🗓️ [Disparo WABA ${disparoId}] Agendado pra ${disparo.agendado_para} — ainda não chegou a hora, pulando`);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    console.log(`🚀 [Disparo WABA ${disparoId}] Iniciando (canal ${disparo.canal_id}, template ${disparo.template_name})`);

    if (disparo.status === "pendente") {
      await supabase.from("disparos").update({ status: "rodando", iniciado_em: new Date().toISOString() }).eq("id", disparoId);
    }

    const { data: canal } = await supabase.from("conexoes").select("*").eq("id", disparo.canal_id).eq("tipo", "waba").single();
    if (!canal || !canal.phone_number_id || !canal.token_waba) {
      console.log(`❌ [Disparo WABA ${disparoId}] Canal sem credenciais WABA`);
      await supabase.from("disparos").update({ status: "erro", erro_msg: "Canal sem credenciais WABA" }).eq("id", disparoId);
      DISPAROS_EM_PROGRESSO.delete(disparoId);
      return;
    }

    const configEnvio = {
      phone_number_id: canal.phone_number_id,
      token: canal.token_waba
    };

    let falhasSeguidas = 0;

    while (true) {
      const { data: atual } = await supabase.from("disparos").select("status, delay_min_seg, delay_max_seg").eq("id", disparoId).single();
      if (!atual || atual.status !== "rodando") {
        console.log(`⏸️ [Disparo WABA ${disparoId}] Parou (status=${atual?.status})`);
        break;
      }

      const { data: contatos } = await supabase.from("disparo_contatos").select("*").eq("disparo_id", disparoId).eq("status", "pendente").order("id").limit(1);
      if (!contatos || contatos.length === 0) {
        const { data: stats } = await supabase.from("disparo_contatos").select("status").eq("disparo_id", disparoId);
        const enviados = stats?.filter(s => s.status === "enviado").length || 0;
        const falhas = stats?.filter(s => s.status === "falha").length || 0;
        await supabase.from("disparos").update({
          status: "concluido", finalizado_em: new Date().toISOString(),
          total_enviados: enviados, total_falhas: falhas
        }).eq("id", disparoId);
        console.log(`✅ [Disparo WABA ${disparoId}] CONCLUÍDO: ${enviados} enviados, ${falhas} falhas`);
        break;
      }

      const contato = contatos[0];
      const numeroSanitizado = String(contato.numero).replace(/\D/g, "");

      const components = [];
      try {
        const templateComps = disparo.template_components || [];
        const varsFixas = disparo.template_vars_fixas || {};
        const varsContato = contato.variaveis || {};

        for (const comp of templateComps) {
          if (comp.type === "BODY" && comp.text) {
            const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
            if (vars.length > 0) {
              const parameters = vars.map(varNum => ({
                type: "text",
                text: String(varsContato[varNum] ?? varsFixas[varNum] ?? `{{${varNum}}}`)
              }));
              components.push({ type: "body", parameters });
            }
          }
          if (comp.type === "HEADER" && comp.format === "TEXT" && comp.text) {
            const vars = [...(comp.text.matchAll(/\{\{(\d+)\}\}/g) || [])].map(m => m[1]);
            if (vars.length > 0) {
              const parameters = vars.map(varNum => ({
                type: "text",
                text: String(varsContato[varNum] ?? varsFixas[varNum] ?? `{{${varNum}}}`)
              }));
              components.push({ type: "header", parameters });
            }
          }
        }
      } catch (e) { console.error(`[Disparo WABA ${disparoId}] Erro ao montar vars:`, e.message); }

      let sucesso = false;
      let erroMsg = null;
      let erroCode = null;
      let providerMessageId = null;

      try {
        const resposta = await enviarTemplateWaba(configEnvio, numeroSanitizado, disparo.template_name, disparo.template_language || "pt_BR", components);
        sucesso = true;
        providerMessageId = resposta?.messages?.[0]?.id || null;
      } catch (e) {
        erroMsg = e.message || String(e);
        erroCode = e.code ? String(e.code) : null;
      }

      if (sucesso) {
        await supabase.from("disparo_contatos").update({
          status: "enviado",
          enviado_em: new Date().toISOString(),
          provider_message_id: providerMessageId,
        }).eq("id", contato.id);
        let previewMsg = `[Template: ${disparo.template_name}]`;
        try {
          const bodyComp = (disparo.template_components || []).find(c => c.type === "BODY");
          if (bodyComp?.text) {
            let txt = bodyComp.text;
            const varsFixas = disparo.template_vars_fixas || {};
            const varsContato = contato.variaveis || {};
            txt = txt.replace(/\{\{(\d+)\}\}/g, (match, num) => varsContato[num] ?? varsFixas[num] ?? match);
            previewMsg = txt;
          }
        } catch (e) {}
        await supabase.from("mensagens").insert([{
          numero: numeroSanitizado, mensagem: previewMsg, de: "humano",
          workspace_id: disparo.workspace_id, canal_id: disparo.canal_id,
          provider_message_id: providerMessageId,
          status_entrega: "enviado"
        }]);
        console.log(`📤 [Disparo WABA ${disparoId}] ✅ ${numeroSanitizado} (wamid: ${providerMessageId?.substring(0, 20)}...)`);
        falhasSeguidas = 0;
      } else {
        await supabase.from("disparo_contatos").update({
          status: "falha",
          erro: erroMsg || "erro desconhecido",
          erro_code: erroCode,
        }).eq("id", contato.id);
        console.log(`📤 [Disparo WABA ${disparoId}] ❌ ${numeroSanitizado}: ${erroMsg}`);
        falhasSeguidas++;
        if (falhasSeguidas >= 5) {
          console.log(`⛔ [Disparo WABA ${disparoId}] 5 falhas seguidas, PAUSANDO`);
          await supabase.from("disparos").update({
            status: "pausado",
            pausado_motivo: "muitas_falhas",
            erro_msg: erroMsg || "Muitas falhas seguidas no envio",
          }).eq("id", disparoId);
          break;
        }
      }

      const { count: totalEnviados } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "enviado");
      const { count: totalFalhas } = await supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "falha");
      await supabase.from("disparos").update({ total_enviados: totalEnviados || 0, total_falhas: totalFalhas || 0 }).eq("id", disparoId);

      const delayMs = (Math.floor(Math.random() * (atual.delay_max_seg - atual.delay_min_seg + 1)) + atual.delay_min_seg) * 1000;
      if (delayMs > 0) {
        console.log(`⏳ [Disparo WABA ${disparoId}] Aguardando ${Math.round(delayMs/1000)}s...`);
        await new Promise(r => setTimeout(r, delayMs));
      }
    }
  } catch (e) {
    console.error(`❌ [Disparo WABA ${disparoId}] Erro:`, e.message);
    await supabase.from("disparos").update({ status: "erro", erro_msg: e.message }).eq("id", disparoId);
  }

  DISPAROS_EM_PROGRESSO.delete(disparoId);
}

async function retomarDisparosAposReinicio() {
  try {
    const { data: disparos } = await supabase.from("disparos").select("*").in("status", ["rodando"]);
    if (disparos && disparos.length > 0) {
      console.log(`🔄 Retomando ${disparos.length} disparo(s) interrompido(s) pelo reinício...`);
      for (const d of disparos) {
        console.log(`▶️ Retomando disparo ${d.id} (canal ${d.canal_id}, tipo ${d.tipo || 'webjs'})`);
        setTimeout(() => processarDisparo(d.id), 5000);
      }
    }
  } catch (e) { console.error("Erro ao retomar disparos:", e.message); }
}

// ─── 🗓️ SCHEDULER DE DISPAROS AGENDADOS ──────────────────────────────────────
// Roda a cada 30s. Busca disparos pendentes cujo agendado_para já passou e dispara.
// Tolerante: se a coluna agendado_para não existir (migration não rodada), só avisa e segue.
async function tickDisparosAgendados() {
  try {
    const agoraISO = new Date().toISOString();
    const { data: prontos, error } = await supabase.from("disparos")
      .select("id, tipo, agendado_para, workspace_id")
      .eq("status", "pendente")
      .not("agendado_para", "is", null)
      .lte("agendado_para", agoraISO)
      .limit(50);
    if (error) {
      if (String(error.message || "").toLowerCase().includes("agendado_para")) {
        console.warn(`⚠️ [Scheduler] coluna disparos.agendado_para não existe — rode migration-disparos-agendamento.sql`);
      } else {
        console.error("❌ [Scheduler] erro:", error.message);
      }
      return;
    }
    if (!prontos || prontos.length === 0) return;
    for (const d of prontos) {
      if (DISPAROS_EM_PROGRESSO.has(d.id)) continue;
      console.log(`🗓️ [Scheduler] Disparo ${d.id} chegou na hora marcada (${d.agendado_para}) — disparando ${d.tipo || "webjs"}`);
      if (d.tipo === "waba") processarDisparoWaba(d.id);
      else processarDisparo(d.id);
    }
  } catch (e) {
    console.error("❌ [Scheduler] exception:", e.message);
  }
}
setInterval(tickDisparosAgendados, 30000);
setTimeout(tickDisparosAgendados, 15000);
console.log(`🗓️ Scheduler de disparos agendados ativo (tick a cada 30s)`);

// ─── ROTAS DE DISPAROS ───────────────────────────────────────────────────────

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


  Object.assign(ctx, {
    processarDisparo,
    processarDisparoWaba,
    retomarDisparosAposReinicio,
    tickDisparosAgendados
  });
  return ctx;
};
