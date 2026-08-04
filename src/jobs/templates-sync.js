module.exports = function carregar_templates_sync(ctx) {
  let {
    supabase,
    metaTemplateAPI,
    mapearStatusMeta,
    normalizarMotivoRejeicaoMeta
  } = ctx;

async function sincronizarCanalTemplates(canalId) {
  const { data: canal } = await supabase.from("conexoes").select("*").eq("id", canalId).eq("tipo", "waba").single();
  if (!canal || !canal.waba_id || !canal.token_waba) return { ok: false, motivo: "canal sem waba_id ou token_waba" };

  // 🆕 v4.4 — Sync agora IMPORTA templates novos da Meta também (antes só atualizava
  //    status de pendentes que já existiam no banco — por isso templates criados direto
  //    no painel da Meta nunca apareciam no Wolf System).

  console.log(`🔄 [WABA ${canal.waba_id}] Buscando templates na Meta...`);

  let importados = 0, atualizados = 0, mantidos = 0;

  try {
    // Inclui 'components' pra importar templates novos com corpo completo
    const respMeta = await metaTemplateAPI("GET", canal.waba_id, canal.token_waba, "/message_templates?fields=id,name,status,category,correct_category,language,rejected_reason,components&limit=200");
    const templatesMeta = respMeta.data || [];

    // Busca todos templates DESTE canal no banco pra fazer match
    const { data: existentes } = await supabase.from("templates_waba")
      .select("*").eq("canal_id", canalId);
    const existentesMap = new Map();
    (existentes || []).forEach(t => {
      if (t.meta_template_id) existentesMap.set(`id:${t.meta_template_id}`, t);
      // Fallback: nome+idioma (templates antigos podem não ter meta_template_id)
      existentesMap.set(`nome:${t.meta_template_name}|${t.idioma}`, t);
    });

    for (const meta of templatesMeta) {
      const existente = existentesMap.get(`id:${meta.id}`) || existentesMap.get(`nome:${meta.name}|${meta.language}`);
      const novoStatus = mapearStatusMeta(meta.status);

      if (!existente) {
        // 🆕 Template existe na Meta mas não no banco → IMPORTA
        const { error: errIns } = await supabase.from("templates_waba").insert([{
          workspace_id: canal.workspace_id,
          canal_id: canalId,
          waba_id: canal.waba_id,
          meta_template_id: meta.id,
          meta_template_name: meta.name,
          nome_amigavel: meta.name,
          categoria: meta.category || "MARKETING",
          idioma: meta.language || "pt_BR",
          status: novoStatus,
          componentes: meta.components || [],
          motivo_rejeicao: normalizarMotivoRejeicaoMeta(meta.rejected_reason),
          criado_por: "sincronizacao_meta",
          enviado_meta_em: new Date().toISOString(),
          ultima_sincronizacao: new Date().toISOString(),
          aprovado_em: novoStatus === "aprovado" ? new Date().toISOString() : null
        }]);
        if (errIns) {
          console.error(`⚠️ [Sync] Erro importando "${meta.name}":`, errIns.message);
          continue;
        }
        importados++;
        console.log(`📥 [Sync] Importado: ${meta.name} (${novoStatus})`);
      } else {
        // A Meta pode recategorizar UTILITY para MARKETING sem mudar APPROVED.
        // Por isso todos os campos controlados pela Meta são atualizados sempre.
        const statusMudou = novoStatus !== existente.status;
        const categoriaMeta = meta.category || existente.categoria;
        const idiomaMeta = meta.language || existente.idioma;
        const componentesMeta = meta.components || existente.componentes || [];
        const motivoMeta = normalizarMotivoRejeicaoMeta(meta.rejected_reason);
        const dadosMudaram =
          statusMudou ||
          categoriaMeta !== existente.categoria ||
          idiomaMeta !== existente.idioma ||
          String(meta.id) !== String(existente.meta_template_id || "") ||
          meta.name !== existente.meta_template_name ||
          JSON.stringify(componentesMeta) !== JSON.stringify(existente.componentes || []) ||
          motivoMeta !== normalizarMotivoRejeicaoMeta(existente.motivo_rejeicao);

        const patch = {
          meta_template_id: meta.id,
          meta_template_name: meta.name,
          status: novoStatus,
          categoria: categoriaMeta,
          idioma: idiomaMeta,
          componentes: componentesMeta,
          motivo_rejeicao: motivoMeta,
          ultima_sincronizacao: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (novoStatus === "aprovado" && !existente.aprovado_em) patch.aprovado_em = new Date().toISOString();

        await supabase.from("templates_waba").update(patch).eq("id", existente.id);
        if (dadosMudaram) {
          atualizados++;
          console.log(`[Sync] Template ${existente.id} "${meta.name}" atualizado pela Meta: status=${novoStatus}, categoria=${categoriaMeta}`);
        } else {
          mantidos++;
        }

        if (statusMudou && novoStatus === "aprovado") {
          await supabase.from("notificacoes_workspace").insert([{
            workspace_id: existente.workspace_id, tipo: "template_aprovado",
            titulo: "✅ Template aprovado!",
            mensagem: `Seu template "${existente.nome_amigavel || existente.meta_template_name}" foi aprovado pela Meta.`,
            icone: "✅", cor: "#16a34a", link: "/chatbot/templates"
          }]);
          console.log(`✅ [Template ${existente.id}] APROVADO!`);
        } else if (statusMudou && novoStatus === "rejeitado") {
          await supabase.from("notificacoes_workspace").insert([{
            workspace_id: existente.workspace_id, tipo: "template_rejeitado",
            titulo: "❌ Template rejeitado",
            mensagem: `"${existente.nome_amigavel || existente.meta_template_name}" foi rejeitado: ${motivoMeta || "motivo não informado"}`,
            icone: "❌", cor: "#dc2626", link: "/chatbot/templates"
          }]);
          console.log(`❌ [Template ${existente.id}] REJEITADO: ${meta.rejected_reason}`);
        }
      }
    }

    console.log(`✅ [WABA ${canal.waba_id}] Sync OK: ${importados} importados, ${atualizados} atualizados, ${mantidos} mantidos (${templatesMeta.length} na Meta)`);
    return { ok: true, count: templatesMeta.length, importados, atualizados, mantidos };
  } catch (e) {
    console.error(`❌ Erro sincronizando canal ${canalId}:`, e.message);
    return { ok: false, motivo: e.message };
  }
}

async function sincronizarTodosTemplates() {
  try {
    const { data: canais } = await supabase.from("conexoes").select("id").eq("tipo", "waba");
    if (!canais || canais.length === 0) return;

    console.log(`🔄 [Sync Templates] Iniciando sync de ${canais.length} canal(is) WABA...`);
    for (const c of canais) {
      try { await sincronizarCanalTemplates(c.id); }
      catch (e) { console.error(`Erro canal ${c.id}:`, e.message); }
      await new Promise(r => setTimeout(r, 1000));
    }
    console.log(`✅ [Sync Templates] Concluído.`);
  } catch (e) {
    console.error("Erro geral no sync de templates:", e.message);
  }
}

setInterval(sincronizarTodosTemplates, 30 * 60 * 1000);
setTimeout(sincronizarTodosTemplates, 60 * 1000);

  Object.assign(ctx, {
    sincronizarCanalTemplates,
    sincronizarTodosTemplates
  });
  return ctx;
};
