function normalizarHorasBloqueioPosFinalizacao(valor, padrao = 24) {
  if (valor === null || valor === undefined || valor === "") return padrao;
  const horas = Number(valor);
  return Number.isFinite(horas) && horas >= 0 ? horas : padrao;
}

module.exports = function carregar_mensagens_service(ctx) {
  let {
    sessoes,
    supabase,
    formatarNumero,
    normalizarNumero
  } = ctx;

  // Trava exclusiva do bot acionada pelo botao "Parar BOT".
  // A memoria fecha a pequena janela entre o clique e a confirmacao do banco;
  // o banco continua sendo a fonte de verdade entre processos/reinicios.
  const botsParados = ctx.botsParados instanceof Map ? ctx.botsParados : new Map();
  ctx.botsParados = botsParados;
  const filasSalvarMensagem = new Map();

  function chaveControleBot(workspaceId, canalId, numero) {
    return `${String(workspaceId || "")}|${String(canalId || "")}|${normalizarNumero(numero)}`;
  }

  function variantesNumeroAtendimento(numero) {
    if (typeof ctx.variantesNumeroCliente === "function") {
      return ctx.variantesNumeroCliente(numero);
    }
    const bruto = String(numero || "").trim();
    const digitos = normalizarNumero(bruto);
    return [...new Set([bruto, digitos, digitos ? `+${digitos}` : ""].filter(Boolean))];
  }

  function marcarBotParado(workspaceId, canalId, numero) {
    botsParados.set(chaveControleBot(workspaceId, canalId, numero), Date.now() + 15000);
  }

  function liberarBotParado(workspaceId, canalId, numero) {
    botsParados.delete(chaveControleBot(workspaceId, canalId, numero));
  }

  async function buscarControleBot(workspaceId, canalId, numero) {
    const numeros = variantesNumeroAtendimento(numero);
    if (!workspaceId || !canalId || numeros.length === 0) return null;

    const { data, error } = await supabase
      .from("atendimentos")
      .select("id,atendente,status,bloqueado_fluxo,bloqueado_ia,bloqueado_typebot")
      .eq("workspace_id", workspaceId)
      .eq("canal_id", canalId)
      .in("numero", numeros)
      .in("status", ["pendente", "aberto", "em_atendimento"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  }

  async function verificarBloqueioManualBot(workspaceId, canalId, numero) {
    const chave = chaveControleBot(workspaceId, canalId, numero);
    const cacheAte = botsParados.get(chave) || 0;
    if (cacheAte > Date.now()) {
      return { bloqueado: true, origem: "memoria", atendimento: null };
    }
    if (cacheAte) botsParados.delete(chave);

    const atendimento = await buscarControleBot(workspaceId, canalId, numero);
    const bloqueado = Boolean(
      atendimento?.bloqueado_fluxo &&
      atendimento?.bloqueado_ia &&
      atendimento?.bloqueado_typebot
    );

    if (bloqueado) botsParados.set(chave, Date.now() + 5000);
    return { bloqueado, origem: bloqueado ? "banco" : null, atendimento };
  }

  function criarErroBotBloqueado(workspaceId, canalId, numero) {
    const erro = new Error(
      `BOT parado pelo atendente (workspace=${workspaceId}, canal=${canalId}, numero=${normalizarNumero(numero)})`
    );
    erro.code = "BOT_BLOQUEADO";
    return erro;
  }

async function distribuirViaRoleta(workspaceId, filaDoLead) {
  // 1. Busca config da roleta
  const { data: roleta } = await supabase.from("roleta_config").select("*")
    .eq("workspace_id", workspaceId).maybeSingle();

  if (!roleta || !roleta.ativa) return null;
  const usuariosElegiveis = Array.isArray(roleta.usuarios) ? [...roleta.usuarios] : [];
  if (usuariosElegiveis.length === 0) return null;

  // 2. Respeitar horário comercial?
  if (roleta.apenas_horario_comercial) {
    // 🆕 Comparação em horário de Brasília (servidor pode estar em UTC).
    // Converte "HH:MM" pra minutos totais pra comparar como número (evita bug "9:00" vs "09:00").
    const agora = new Date();
    const hhmmBR = new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit", minute: "2-digit", hour12: false
    }).format(agora);
    const toMin = (s) => { const [h, m] = String(s).split(":").map(Number); return (h || 0) * 60 + (m || 0); };
    const minAgora = toMin(hhmmBR);
    const minIni = toMin(roleta.horario_inicio || "00:00");
    const minFim = toMin(roleta.horario_fim || "23:59");
    if (minAgora < minIni || minAgora > minFim) {
      console.log(`🎯 [Roleta] Fora do horário BR (${hhmmBR}, janela ${roleta.horario_inicio}-${roleta.horario_fim}) — lead fica pendente`);
      return null;
    }
  }

  // 3. Respeitar fila? — filtra apenas atendentes da mesma fila do lead
  // 🆕 MULTI-FILA: campo "fila" em usuarios_workspace agora aceita CSV ("FLIX,SKY").
  // Antes: .eq("fila", filaDoLead) só pegava match exato → atendente em "FLIX,SKY" não recebia
  // lead "FLIX" porque o eq compara string completa.
  // Agora: busca todos os atendentes do workspace com fila não-vazia, filtra no JS pra
  // checar se filaDoLead está no CSV de cada um. Mais simples que regex no SQL.
  let listaFinal = usuariosElegiveis;
  if (roleta.respeitar_fila && filaDoLead) {
    const { data: todosUsers } = await supabase.from("usuarios_workspace")
      .select("email, fila").eq("workspace_id", workspaceId);
    const emailsNaFila = new Set(
      (todosUsers || [])
        .filter(u => {
          if (!u.fila) return false;
          const filasDoUser = String(u.fila).split(",").map(s => s.trim()).filter(Boolean);
          return filasDoUser.includes(filaDoLead);
        })
        .map(u => u.email)
    );
    listaFinal = usuariosElegiveis.filter(email => emailsNaFila.has(email));
    if (listaFinal.length === 0) {
      console.log(`🎯 [Roleta] Nenhum atendente da fila "${filaDoLead}" na roleta — fica pendente`);
      return null;
    }
  }

  // 4. Aplica a lógica escolhida
  let escolhido = null;

  if (roleta.tipo === "aleatoria") {
    escolhido = listaFinal[Math.floor(Math.random() * listaFinal.length)];
  }
  else if (roleta.tipo === "ranqueada") {
    // 🆕 Pega o atendente com MENOS atendimentos ativos.
    // Em caso de empate (vários com mesmo count), sorteia entre eles pra distribuir parelho.
    const contagens = [];
    for (const email of listaFinal) {
      const { count } = await supabase.from("atendimentos")
        .select("*", { count: "exact", head: true })
        .eq("atendente", email).eq("workspace_id", workspaceId)
        .in("status", ["pendente", "aberto", "em_atendimento"]);
      contagens.push({ email, count: count || 0 });
    }
    if (contagens.length > 0) {
      const minCount = Math.min(...contagens.map(c => c.count));
      const empatados = contagens.filter(c => c.count === minCount);
      escolhido = empatados[Math.floor(Math.random() * empatados.length)].email;
    }
  }
  else {
    // Balanceada (round-robin) — default
    const idx = (roleta.proximo_index || 0) % listaFinal.length;
    escolhido = listaFinal[idx];
    // Incrementa o ponteiro pra próxima vez
    await supabase.from("roleta_config")
      .update({ proximo_index: (roleta.proximo_index || 0) + 1 })
      .eq("workspace_id", workspaceId);
  }

  return escolhido;
}


// ═══════════════════════════════════════════════════════════════════════════════
// 💰 CRM + ROLETA — vendedor da proposta deve ser o mesmo atendente do lead
// ═══════════════════════════════════════════════════════════════════════════════
function dataHojeSaoPauloISO() {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => partes.find(p => p.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function atendenteEhEmailReal(valor) {
  const email = String(valor || "").trim().toLowerCase();
  if (!email || !email.includes("@")) return false;
  return !["bot", "humano", "sistema", "system"].includes(email);
}

async function buscarAtendimentoAtivoVenda(workspaceId, canalId, numero) {
  try {
    const numeroLimpo = normalizarNumero(numero);
    const numeroVariantes = variantesNumeroAtendimento(numero);
    let query = supabase.from("atendimentos")
      .select("id, atendente, status, fila")
      .eq("workspace_id", workspaceId)
      .in("numero", numeroVariantes)
      .in("status", ["pendente", "aberto", "em_atendimento", "bot"])
      .order("updated_at", { ascending: false })
      .limit(1);

    if (canalId) query = query.eq("canal_id", canalId);

    const { data, error } = await query.maybeSingle();
    if (error && error.code !== "PGRST116") {
      console.warn("⚠️ [enviar_venda/roleta] erro buscando atendimento:", error.message);
      return null;
    }
    return data || null;
  } catch (e) {
    console.warn("⚠️ [enviar_venda/roleta] exception buscando atendimento:", e.message);
    return null;
  }
}

async function atualizarIndiceRoletaVendaNoFluxo(fluxo, noId, proximoIndex) {
  try {
    if (!fluxo?.id || !Array.isArray(fluxo.nos)) return;
    const nosAtualizados = fluxo.nos.map(n => {
      if (n.id !== noId) return n;
      return {
        ...n,
        dados: {
          ...(n.dados || {}),
          roleta_vendas_index: proximoIndex,
        },
      };
    });
    const { error } = await supabase.from("fluxos")
      .update({ nos: nosAtualizados, updated_at: new Date().toISOString() })
      .eq("id", fluxo.id);
    if (error) console.warn(`⚠️ [enviar_venda/roleta] não consegui salvar índice da roleta no fluxo ${fluxo.id}: ${error.message}`);
    else fluxo.nos = nosAtualizados;
  } catch (e) {
    console.warn("⚠️ [enviar_venda/roleta] exception salvando índice:", e.message);
  }
}

async function resolverVendedorVendaPelaRoleta(workspaceId, canalId, numero, dadosBloco, fluxo, no) {
  const usarAtendenteAtual = dadosBloco?.usar_vendedor_atendimento !== false;
  const roletaVendasAtiva = dadosBloco?.roleta_vendas_ativa !== false;
  const atendimento = await buscarAtendimentoAtivoVenda(workspaceId, canalId, numero);

  if (usarAtendenteAtual && atendenteEhEmailReal(atendimento?.atendente)) {
    return {
      vendedor: String(atendimento.atendente).trim().toLowerCase(),
      atendimentoId: atendimento.id,
      origem: "atendimento_existente",
    };
  }

  const vendedoresBloco = Array.isArray(dadosBloco?.roleta_vendedores)
    ? dadosBloco.roleta_vendedores.map(v => String(v || "").trim().toLowerCase()).filter(atendenteEhEmailReal)
    : [];

  let vendedor = "";
  let origem = "sem_vendedor";

  if (roletaVendasAtiva && vendedoresBloco.length > 0) {
    const indexAtual = Number.isFinite(Number(dadosBloco?.roleta_vendas_index)) ? Number(dadosBloco.roleta_vendas_index) : 0;
    const idx = ((indexAtual % vendedoresBloco.length) + vendedoresBloco.length) % vendedoresBloco.length;
    vendedor = vendedoresBloco[idx];
    origem = "roleta_vendas_bloco";
    await atualizarIndiceRoletaVendaNoFluxo(fluxo, no?.id, idx + 1);
  } else {
    const vendedorRoletaAtendimento = await distribuirViaRoleta(workspaceId, atendimento?.fila || "");
    if (atendenteEhEmailReal(vendedorRoletaAtendimento)) {
      vendedor = String(vendedorRoletaAtendimento).trim().toLowerCase();
      origem = "roleta_atendimento_global";
    }
  }

  if (!atendenteEhEmailReal(vendedor)) {
    return {
      vendedor: "",
      atendimentoId: atendimento?.id || null,
      origem: roletaVendasAtiva ? "roleta_vendas_sem_usuario" : origem,
    };
  }

  if (atendimento?.id) {
    const { error } = await supabase.from("atendimentos")
      .update({
        atendente: vendedor,
        status: "aberto",
        // A roleta apenas atribui o vendedor. Somente o clique manual
        // em "Parar BOT" pode ativar simultaneamente os tres bloqueios.
        bloqueado_ia: false,
        bloqueado_fluxo: false,
        bloqueado_typebot: false,
        bloqueado_ate: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", atendimento.id);

    if (error) {
      console.warn(`⚠️ [enviar_venda/roleta] não consegui transferir atendimento ${atendimento.id} para ${vendedor}: ${error.message}`);
    } else {
      console.log(`🎯 [enviar_venda/roleta] venda e atendimento ${atendimento.id} atribuídos para ${vendedor} (origem=${origem})`);
    }
  }

  return {
    vendedor,
    atendimentoId: atendimento?.id || null,
    origem,
  };
}

async function salvarMensagemSemFila(workspaceId, canalId, fila, numeroRaw, mensagem, de, nome, providerMessageId = null) {
  try {
    const numeroLimpo = normalizarNumero(numeroRaw);
    const numeroVariantes = variantesNumeroAtendimento(numeroRaw);
    if (!numeroLimpo) return;
    const numeroFormatado = nome || formatarNumero(numeroRaw);

    // 🆕 IDEMPOTÊNCIA POR WAMID — se a mensagem já foi salva (webhook duplicado da Meta),
    // pula completamente. Sem isso, cada retry do webhook duplicava mensagens no banco.
    // Só roda a verificação se temos o ID externo (mensagens internas/sistema passam null).
    if (providerMessageId) {
      const { data: jaExiste } = await supabase.from("mensagens")
        .select("id")
        .eq("provider_message_id", providerMessageId)
        .limit(1)
        .maybeSingle();
      if (jaExiste) {
        console.log(`⏭️  [salvarMsg] DUPLICADA (provider_message_id=${String(providerMessageId).substring(0, 24)}...) — pulando`);
        return { duplicada: true };
      }
    }

    const { error: erroInsercaoMensagem } = await supabase.from("mensagens").insert([{
      numero: numeroLimpo,
      mensagem,
      de,
      workspace_id: workspaceId,
      canal_id: canalId,
      provider_message_id: providerMessageId,  // 🆕 salva wamid pra rastreio + UNIQUE INDEX
    }]);
    // Sob concorrência real (dois webhooks quase simultâneos passando pelo
    // SELECT de duplicidade acima antes de qualquer um gravar), o SELECT
    // pode não pegar a duplicata — mas a UNIQUE INDEX no banco pega. Sem
    // tratar esse erro aqui, o chamador não sabia que era duplicata e
    // seguia processando a mensagem de novo (dupla resposta ao cliente).
    if (erroInsercaoMensagem?.code === "23505") {
      console.log(`⏭️  [salvarMsg] DUPLICADA (constraint única, provider_message_id=${String(providerMessageId).substring(0, 24)}...) — pulando`);
      return { duplicada: true };
    }
    if (erroInsercaoMensagem) {
      console.error("[salvarMsg] erro ao inserir mensagem:", erroInsercaoMensagem.message);
    }

    // 🆕 ═══════════════════════════════════════════════════════════════
    // VERIFICAÇÃO DE BLOQUEIO PÓS-FINALIZAÇÃO (só pra mensagens DO CLIENTE)
    // ═══════════════════════════════════════════════════════════════
    // Antes de abrir/atualizar atendimento, verifica se existe um atendimento RESOLVIDO recente
    // com bloqueado_ate ainda no futuro. Se existir:
    //   1) NÃO cria/atualiza atendimento ativo (cliente continua "fora do sistema")
    //   2) Mensagem dele JÁ FOI registrada acima (linha 212) — não perde dado
    //   3) Bot manda automático explicando o bloqueio
    // Quando bloqueado_ate passa do agora, o atendimento resolvido é REABERTO no mesmo
    // atendente que finalizou (atendente_finalizou).
    if (de === "cliente") {
      try {
        const { data: ultimoResolvido } = await supabase.from("atendimentos")
          .select("id, bloqueado_ate, atendente_finalizou, fila")
          .in("numero", numeroVariantes)
          .eq("workspace_id", workspaceId)
          .eq("canal_id", canalId)
          .eq("status", "resolvido")
          .not("bloqueado_ate", "is", null)
          .order("updated_at", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (ultimoResolvido?.bloqueado_ate) {
          const { data: workspaceBloqueio, error: erroWorkspaceBloqueio } = await supabase.from("workspaces")
            .select("bloqueio_pos_finalizacao_horas")
            .eq("username", workspaceId)
            .maybeSingle();
          if (erroWorkspaceBloqueio) throw erroWorkspaceBloqueio;
          const horasBloqueioWorkspace = normalizarHorasBloqueioPosFinalizacao(
            workspaceBloqueio?.bloqueio_pos_finalizacao_horas,
            0
          );
          console.log(`[Bloqueio Config] workspace=${workspaceId} salvo=${workspaceBloqueio?.bloqueio_pos_finalizacao_horas ?? "ausente"} efetivo=${horasBloqueioWorkspace}h`);

          if (horasBloqueioWorkspace === 0) {
            const { error: erroLimpezaBloqueio } = await supabase.from("atendimentos")
              .update({ bloqueado_contato: false, bloqueado_ate: null, atendente_finalizou: null, updated_at: new Date().toISOString() })
              .eq("id", ultimoResolvido.id);
            if (erroLimpezaBloqueio) throw erroLimpezaBloqueio;
            console.log("[Bloqueio] " + numeroLimpo + ": desativado no workspace; bloqueio antigo removido e novo atendimento liberado");
          } else {
          const bloqueioFim = new Date(ultimoResolvido.bloqueado_ate).getTime();
          const agora = Date.now();

          if (agora < bloqueioFim) {
            // ── AINDA BLOQUEADO ──
            const minutosRestantes = Math.ceil((bloqueioFim - agora) / 60000);
            const horasRestantes = Math.floor(minutosRestantes / 60);
            const minSobra = minutosRestantes % 60;
            const tempoFmt = horasRestantes > 0
              ? `${horasRestantes}h${minSobra > 0 ? ` ${minSobra}min` : ""}`
              : `${minutosRestantes}min`;

            console.log(`🔒 [Bloqueio] ${numeroLimpo} bloqueado por mais ${tempoFmt} — atendimento NÃO reabre`);

            // Envia mensagem automática avisando o cliente (uma vez por bloqueio é o ideal,
            // mas pra simplicidade, envia toda vez que ele tenta — se quiser dedupe, dá pra
            // armazenar última_msg_bloqueio em algum lugar e checar)
            try {
              const sessao = sessoes[canalId];
              if (sessao?.client && sessao.tipo === "webjs") {
                const chatId = `${numeroLimpo}@c.us`;
                const liberacao = new Date(bloqueioFim).toLocaleString("pt-BR", {
                  day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit"
                });
                const aviso = `🔒 *Atendimento finalizado*\n\nSeu atendimento anterior foi finalizado. Pra evitar contatos repetidos, novos atendimentos nesse número estão temporariamente em standby.\n\n⏰ Você poderá iniciar um novo contato a partir de *${liberacao}*.\n\nObrigado pela compreensão!`;
                await sessao.client.sendMessage(chatId, aviso);
                console.log(`📨 [Bloqueio] Aviso enviado pra ${numeroLimpo}`);
              } else if (sessao?.tipo === "waba") {
                // WABA não envia mensagem automática livre fora da janela 24h — pode dar erro.
                // Pula o aviso pra WABA (regra Meta) e só registra no log.
                console.log(`⏸️ [Bloqueio] WABA — aviso pulado (regra Meta da janela 24h)`);
              }
            } catch (e) {
              console.error("Erro ao enviar aviso de bloqueio:", e.message);
            }

            return { bloqueado: true }; // ⛔ SAI — caller deve parar de processar
          } else {
            // ── BLOQUEIO EXPIROU — REABRE ──
            console.log(`🔓 [Bloqueio] ${numeroLimpo} bloqueio expirou — reabrindo no atendente ${ultimoResolvido.atendente_finalizou}`);

            // Reabre o atendimento original mantendo o histórico, redirecionado pro mesmo atendente
            // (ou pra "Aguardando" se o atendente saiu do workspace)
            let atendenteParaReabrir = ultimoResolvido.atendente_finalizou;
            if (atendenteParaReabrir) {
              const { data: aindaExiste } = await supabase.from("usuarios_workspace")
                .select("email").eq("workspace_id", workspaceId).eq("email", atendenteParaReabrir).maybeSingle();
              const { data: workspace } = await supabase.from("workspaces")
                .select("owner_email").eq("username", workspaceId).single();
              if (!aindaExiste && workspace?.owner_email !== atendenteParaReabrir) {
                console.log(`   → atendente ${atendenteParaReabrir} saiu do workspace, vai pra Aguardando`);
                atendenteParaReabrir = null;
              }
            }

            await supabase.from("atendimentos").update({
              status: atendenteParaReabrir ? "aberto" : "pendente",
              atendente: atendenteParaReabrir,
              mensagem,
              bloqueado_ate: null,         // limpa bloqueio
              atendente_finalizou: null,   // limpa quem finalizou
              updated_at: new Date().toISOString(),
            }).eq("id", ultimoResolvido.id);

            return; // SAI — atendimento já reabriu, não precisa criar novo nem entrar no fluxo abaixo
          }
        }
        }
      } catch (e) {
        console.error("Erro ao verificar bloqueio (ignorando):", e.message);
        // continua o fluxo normal se a verificação falhar
      }
    }
    // 🆕 ═══════════════════════════════════════════════════════════════ FIM BLOQUEIO

    const { data: existente } = await supabase.from("atendimentos").select("id, status, atendente")
      .in("numero", numeroVariantes).eq("workspace_id", workspaceId).eq("canal_id", canalId)
      .in("status", ["pendente", "aberto", "em_atendimento"])
      .order("created_at", { ascending: false }).limit(1).maybeSingle();

    if (!existente) {
      let atendenteInicial = null;
      let canalTemBot = false;  // rastreia se canal tem IA/fluxo pra log

      if (de === "humano") {
        atendenteInicial = "Humano";
      } else {
        try {
          const { data: canal } = await supabase.from("conexoes").select("modo").eq("id", canalId).single();
          if (canal && (canal.modo === "ia" || canal.modo === "fluxo")) {
            atendenteInicial = "BOT";
            canalTemBot = true;
          }
        } catch (e) { /* sem canal → Aguardando */ }
      }

      // 🆕 ROLETA — atribui atendente MESMO se tem IA/fluxo ativo.
      // O bot continua respondendo normal, mas o atendente já vê o lead na aba dele
      // e pode clicar em "Parar BOT/IA" pra assumir quando quiser.
      if (de === "cliente") {
        try {
          const atendenteRoleta = await distribuirViaRoleta(workspaceId, fila);
          if (atendenteRoleta) {
            atendenteInicial = atendenteRoleta;
            console.log(`🎯 [Roleta] Lead ${numeroLimpo} atribuído a ${atendenteRoleta}${canalTemBot ? " (bot continua ativo)" : ""}`);
          }
        } catch (e) {
          console.error("❌ Roleta falhou (ignorando):", e.message);
        }
      }

      await supabase.from("atendimentos").insert([{
        numero: numeroLimpo,
        nome: numeroFormatado,
        mensagem,
        status: "pendente",
        fila: fila || "Fila Principal",
        workspace_id: workspaceId,
        canal_id: canalId,
        atendente: atendenteInicial
        // bloqueado_ia/fluxo ficam default (false) — bot continua respondendo até atendente clicar "Parar BOT/IA"
      }]);
    } else {
      // 🆕 Sempre seta updated_at explícito pra a lista de atendimentos ordenar pela última atividade real
      // (antes dependia de trigger do Supabase, que pode não existir — agora garantimos sempre).
      const patch = { mensagem, updated_at: new Date().toISOString() };

      // 🆕 Só sobrescreve o atendente se ele NÃO for um email real (atribuído pela roleta).
      // Antes, toda msg do bot sobrescrevia atendente="BOT", roubando o lead do atendente da roleta.
      const atendenteAtual = existente.atendente;
      const atendenteEhEmailReal = !!atendenteAtual && !["BOT", "Humano"].includes(atendenteAtual);

      // 🐛 DEBUG — temporário, ajuda a diagnosticar comportamento da roleta
      console.log(`💾 [salvarMsg] existente.id=${existente.id} de="${de}" atendente_atual="${atendenteAtual}" ehEmailReal=${atendenteEhEmailReal}`);

      if (de === "bot" && !atendenteEhEmailReal) {
        patch.atendente = "BOT";
        console.log(`   → vai setar atendente = "BOT"`);
      } else if (de === "humano") {
        patch.atendente = "Humano";
        console.log(`   → vai setar atendente = "Humano"`);
      } else {
        console.log(`   → mantém atendente atual (${atendenteAtual})`);
      }

      await supabase.from("atendimentos").update(patch).eq("id", existente.id);
    }
  } catch (error) { console.error("Erro ao salvar:", error.message); }
}

async function salvarMensagem(...args) {
  const [workspaceId, canalId, , numeroRaw] = args;
  const chave = typeof ctx.chaveCliente === "function"
    ? ctx.chaveCliente(workspaceId, canalId, numeroRaw)
    : `${String(workspaceId || "")}|${String(canalId || "")}|${normalizarNumero(numeroRaw)}`;
  const anterior = filasSalvarMensagem.get(chave) || Promise.resolve();
  const atual = anterior.catch(() => undefined).then(() => salvarMensagemSemFila(...args));
  filasSalvarMensagem.set(chave, atual);
  try {
    return await atual;
  } finally {
    if (filasSalvarMensagem.get(chave) === atual) filasSalvarMensagem.delete(chave);
  }
}

// ─── CONFIGURAÇÃO DA IA ───────────────────────────────────────────────────────

async function getConfigCanal(canalId) {
  try {
    const { data } = await supabase.from("conexoes").select("*").eq("id", canalId).single();
    if (data) {
      return {
        canalId: data.id,
        workspaceId: data.workspace_id,
        tipo: data.tipo,
        nome: data.nome,
        numero: data.numero,
        ia: data.ia || "gpt",
        apiKey: data.api_key || "",
        prompt: data.prompt || "",
        fila: data.fila || "Fila Principal",
        modo: data.modo || "nenhum",
        fluxoId: data.fluxo_id || "",
        pararSeAtendente: data.parar_se_atendente !== false,
        phone_number_id: data.phone_number_id,
        waba_id: data.waba_id,
        token: data.token_waba,
        webhook_token: data.webhook_token,
        // 🆕 TYPEBOT — campos novos pra modo === "typebot"
        typebot_url: data.typebot_url || "",
        typebot_msg_invalida: data.typebot_msg_invalida || "Desculpe, não entendi sua resposta. Pode tentar de novo?",
        typebot_msg_boas_vindas: data.typebot_msg_boas_vindas || "",
        // 🆕 IA — configuração de encerramento (A+B+C)
        ia_palavras_encerramento: data.ia_palavras_encerramento || "",
        ia_marker_encerrar: data.ia_marker_encerrar !== false,
        ia_max_historico: data.ia_max_historico || 500,
        ia_crm_ativo: data.ia_crm_ativo === true,
        ia_crm_mapeamento: data.ia_crm_mapeamento && typeof data.ia_crm_mapeamento === "object" ? data.ia_crm_mapeamento : {},
        ia_crm_campos_obrigatorios: Array.isArray(data.ia_crm_campos_obrigatorios) ? data.ia_crm_campos_obrigatorios : [],
        ia_agrupamento_ms: Number(data.ia_agrupamento_ms || 3500),
        // Canal exclusivo da tela "Validação de números". Este marcador vem
        // da própria conexão e impede que a sessão seja tratada como canal de
        // atendimento, mesmo que alguém altere nome, fila ou modo do canal.
        modulos: Array.isArray(data.modulos) ? data.modulos : [],
        somenteValidacaoNumeros: Array.isArray(data.modulos) && data.modulos.includes("validacao_numeros"),
      };
    }
  } catch (e) {}
  return null;
}

// ═══════════════════════════════════════════════════════════════════════
// 🆕 IA v2 — persistência no banco + detecção de encerramento (A+B+C)
// ═══════════════════════════════════════════════════════════════════════
//
// MUDANÇAS:
//
// A) PERSISTÊNCIA — histórico fica em ia_historico (sobrevive a restart do PM2).
//    Antes: RAM (sessao.conversas) → reiniciava após restart e bot achava que
//    cliente tava começando agora → "Olá! Tudo bem?" depois cliente já tinha falado.
//
// B) MARKER [ENCERRAR] — IA pode terminar resposta com [ENCERRAR] pra sinalizar fim.
//    Sistema ANEXA instrução invisível ao prompt do system. Quando detecta o marker:
//      - Remove [ENCERRAR] do texto antes de enviar pro cliente
//      - Seta bloqueado_ia=true → bot não responde mais
//
// C) HEURÍSTICA DE PALAVRAS — detecta automaticamente frases típicas de encerramento.
//    Ex: "vou encaminhar", "aguarde o atendente", "obrigada pelo contato".
//    Configurável por canal (campo ia_palavras_encerramento).

// Frases-padrão que indicam encerramento (case insensitive, sem acento)
// Aplicado em TODA resposta do bot. Quando detecta uma, bloqueia automaticamente.
const PALAVRAS_ENCERRAMENTO_PADRAO = [
  "vou encaminhar",
  "encaminhar para",
  "encaminhar pra",
  "aguarde o atendente",
  "aguarde um atendente",
  "obrigada pelo contato",
  "obrigado pelo contato",
  "atendimento finalizado",
  "atendimento foi encerrado",
  "tenha um bom dia",
  "tenha uma boa noite",
  "fique atento ao celular",
  "ligação será de",
  "vai entrar em contato pra confirmar",
];

// Normaliza string pra comparação (lowercase + sem acento)

  Object.assign(ctx, {
    distribuirViaRoleta,
    dataHojeSaoPauloISO,
    atendenteEhEmailReal,
    buscarAtendimentoAtivoVenda,
    atualizarIndiceRoletaVendaNoFluxo,
    resolverVendedorVendaPelaRoleta,
    salvarMensagem,
    getConfigCanal,
    PALAVRAS_ENCERRAMENTO_PADRAO,
    variantesNumeroAtendimento,
    marcarBotParado,
    liberarBotParado,
    buscarControleBot,
    verificarBloqueioManualBot,
    criarErroBotBloqueado,
    normalizarHorasBloqueioPosFinalizacao
  });
  return ctx;
};

module.exports._internals = { normalizarHorasBloqueioPosFinalizacao };
