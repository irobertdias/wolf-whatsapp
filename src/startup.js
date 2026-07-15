module.exports = function carregar_startup(ctx) {
  let {
    AUDIOS_DIR,
    app,
    supabase,
    sessaoWebjsSalva,
    getConfigCanal,
    criarSessaoWebjs,
    criarSessaoWaba,
    retomarDisparosAposReinicio
  } = ctx;

async function restaurarCanaisWebjsNoBoot(canais) {
  const comSessao = canais.filter(canal => sessaoWebjsSalva(canal.id));
  const semSessao = canais.filter(canal => !sessaoWebjsSalva(canal.id));

  for (const canal of semSessao) {
    console.log(`💤 Canal ${canal.id} (${canal.nome}) | Tipo: webjs | WS: ${canal.workspace_id} | Sem sessão — aguardando QR`);
  }
  if (comSessao.length === 0) return;

  const tamanhoLote = 2;
  const intervaloEntreLotesMs = comSessao.length > 10 ? 3000 : 1500;
  console.log(`⚡ Restaurando ${comSessao.length} canal(is) WebJS em lotes de ${tamanhoLote}`);

  for (let inicio = 0; inicio < comSessao.length; inicio += tamanhoLote) {
    const lote = comSessao.slice(inicio, inicio + tamanhoLote);
    const configuracoes = await Promise.all(lote.map(async canal => {
      try {
        const config = await getConfigCanal(canal.id);
        return { canal, config };
      } catch (erro) {
        console.error(`❌ [boot] Canal ${canal.id}: erro ao carregar configuração:`, erro.message);
        return { canal, config: null };
      }
    }));

    for (const { canal, config } of configuracoes) {
      if (!config) continue;
      console.log(`▶️ Canal ${canal.id} (${canal.nome}) | Tipo: webjs | WS: ${canal.workspace_id} | Restaurando sessão salva...`);
      criarSessaoWebjs(config);
    }

    if (inicio + tamanhoLote < comSessao.length) {
      await new Promise(resolve => setTimeout(resolve, intervaloEntreLotesMs));
    }
  }

  console.log(`✅ Todos os canais WebJS salvos foram enviados para restauração`);
}

app.listen(process.env.PORT || 3001, async () => {
  console.log(`🚀 Wolf WhatsApp rodando na porta ${process.env.PORT || 3001}`);
  console.log(`🐺 Motor de fluxos ativo! | 🎤 Áudios: ${AUDIOS_DIR}`);
  console.log(`🔒 Blindagem multi-tenant ATIVA — todos os endpoints validam workspace_id`);
  try {
    await supabase.from("conexoes").update({ status: "desconectado", numero: "" }).eq("status", "conectado").eq("tipo", "webjs");
    console.log(`🧹 Canais WebJS resetados!`);

    const { data: canais } = await supabase.from("conexoes").select("*").order("created_at", { ascending: true });
    if (canais && canais.length > 0) {
      const wabas = canais.filter(c => c.tipo === "waba");
      const webjs = canais.filter(c => c.tipo === "webjs");
      console.log(`🔄 ${canais.length} canal(is) no banco: ${wabas.length} WABA (carregar), ${webjs.length} WebJS (lazy)`);

      for (const c of wabas) {
        const config = await getConfigCanal(c.id);
        if (!config) continue;
        console.log(`▶️ Canal ${c.id} (${c.nome}) | Tipo: waba | WS: ${c.workspace_id}`);
        criarSessaoWaba(config);
      }

      // A restauração roda fora do callback de boot e em lotes pequenos. Assim a
      // API fica disponível imediatamente e os Chromiums não abrem todos juntos.
      restaurarCanaisWebjsNoBoot(webjs).catch(erro => {
        console.error("❌ Erro ao restaurar canais WebJS no boot:", erro.message);
      });
    } else { console.log(`ℹ️ Nenhum canal no banco ainda`); }

    setTimeout(retomarDisparosAposReinicio, 10000);
  } catch (e) { console.error("Erro ao inicializar:", e.message); }
});

  Object.assign(ctx, {
    restaurarCanaisWebjsNoBoot
  });
  return ctx;
};
