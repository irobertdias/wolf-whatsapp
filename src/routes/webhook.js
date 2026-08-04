module.exports = function carregar_webhook(ctx) {
  let {
    formatarErroMetaWaba,
    sessoes,
    fs,
    path,
    AUDIOS_DIR,
    app,
    supabase,
    marcarWamidProcessado,
    statusProcessados,
    marcarStatusProcessado,
    wamidsProcessados,
    salvarMensagem,
    getConfigCanal,
    responderComIA,
    responderComTypebot,
    enviarMensagemWaba,
    enviarBotoesWaba,
    executarFluxo,
    criarSessaoWaba,
    mapearStatusMeta,
    normalizarMotivoRejeicaoMeta,
    transcreverAudio,
    obterApiKeyTranscricao,
    verificarBloqueioManualBot,
    criarErroBotBloqueado
  } = ctx;

app.get("/webhook/meta", (req, res) => {
  const mode = req.query["hub.mode"]; const token = req.query["hub.verify_token"]; const challenge = req.query["hub.challenge"];
  console.log(`🔍 [WEBHOOK META GET] token=${token}`);
  if (mode === "subscribe" && token) {
    supabase.from("conexoes").select("*").eq("webhook_token", token).eq("tipo", "waba").then(({ data }) => {
      if (data && data.length > 0) { console.log(`✅ [WEBHOOK META] Verificação OK`); res.status(200).send(challenge); }
      else { console.log(`❌ [WEBHOOK META] Token inválido`); res.sendStatus(403); }
    });
  } else res.sendStatus(403);
});

app.post("/webhook/meta", async (req, res) => {
  res.sendStatus(200);
  try {
    const body = req.body;
    if (body.object !== "whatsapp_business_account") return;
    for (const entry of body.entry || []) {
      const { data: canal } = await supabase.from("conexoes").select("*").eq("waba_id", entry.id).eq("tipo", "waba").maybeSingle();
      if (!canal) { console.log("❌ [WEBHOOK META] Nenhum canal para waba_id:", entry.id); continue; }

      const canalId = canal.id;
      const workspaceId = canal.workspace_id;

      for (const change of entry.changes || []) {
        const value = change.value;

        // Mantem o banco alinhado no instante em que a Meta aprova, rejeita ou
        // recategoriza um template. A sincronizacao periodica continua como garantia.
        if (["message_template_status_update", "template_category_update"].includes(change.field)) {
          try {
            const templateMetaId = value?.message_template_id || value?.template_id || value?.id;
            const templateNome = value?.message_template_name || value?.template_name || value?.name;
            const agora = new Date().toISOString();
            const patchTemplate = { ultima_sincronizacao: agora, updated_at: agora };

            if (change.field === "message_template_status_update" && value?.event) {
              patchTemplate.status = mapearStatusMeta(value.event);
              patchTemplate.motivo_rejeicao = normalizarMotivoRejeicaoMeta(value.reason || value.rejected_reason);
              if (patchTemplate.status === "aprovado") patchTemplate.aprovado_em = agora;
            }

            if (change.field === "template_category_update") {
              const categoriaAtual = value?.new_category || value?.current_category || value?.category;
              if (categoriaAtual) patchTemplate.categoria = categoriaAtual;
            }

            let queryTemplate = supabase.from("templates_waba").update(patchTemplate).eq("canal_id", canalId);
            if (templateMetaId) queryTemplate = queryTemplate.eq("meta_template_id", String(templateMetaId));
            else if (templateNome) queryTemplate = queryTemplate.eq("meta_template_name", templateNome);
            else queryTemplate = null;

            if (queryTemplate) {
              const { error: erroTemplate } = await queryTemplate;
              if (erroTemplate) throw erroTemplate;
              console.log(`[Template Meta] ${change.field}: id=${templateMetaId || "-"}, nome=${templateNome || "-"}, categoria=${patchTemplate.categoria || "-"}, status=${patchTemplate.status || "-"}`);
            }
          } catch (e) {
            console.error(`[Template Meta] Falha ao processar ${change.field}:`, e.message);
          }
          continue;
        }

        if (value?.statuses && Array.isArray(value.statuses)) {
          for (const st of value.statuses) {
            try {
              const wamid = st.id;
              const novoStatus = st.status;

              // 🆕 DEDUPE ATÔMICO — Meta retransmite cada status em duplicata.
              // Sem isso, cada sent/delivered/read gerava 2 UPDATEs no banco.
              if (wamid && novoStatus) {
                const dedupeKey = `${wamid}::${novoStatus}`;
                if (statusProcessados.has(dedupeKey)) {
                  continue; // já processamos esse (wamid, status) — pula silencioso
                }
                marcarStatusProcessado(wamid, novoStatus);
              }

              const timestamp = st.timestamp ? new Date(parseInt(st.timestamp) * 1000).toISOString() : new Date().toISOString();
              const erros = st.errors || [];
              const erroMeta = erros[0] || null;
              const erroMsg = erroMeta ? formatarErroMetaWaba("Falha na entrega", { error: erroMeta }) : null;

              console.log(`📊 [WABA Status] ${wamid?.substring(0, 30)}... → ${novoStatus}${erroMsg ? " — " + erroMsg : ""}`);

              const patchDisparo = { status_meta_raw: novoStatus };
              if (novoStatus === "delivered") patchDisparo.entregue_em = timestamp;
              if (novoStatus === "read") patchDisparo.lido_em = timestamp;
              if (novoStatus === "failed") {
                patchDisparo.status = "falha";
                patchDisparo.erro = erroMsg || "falha na entrega (Meta)";
                patchDisparo.erro_code = erros[0]?.code ? String(erros[0].code) : null;
              }
              const { data: contatoAtualizado } = await supabase.from("disparo_contatos")
                .update(patchDisparo)
                .eq("provider_message_id", wamid)
                .select("disparo_id")
                .maybeSingle();

              // O worker conta a mensagem como enviada quando a Meta aceita a requisicao.
              // Se o webhook depois informar falha (pagamento, bloqueio, limite etc.),
              // recalcula os totais para o historico refletir o resultado real da entrega.
              if (novoStatus === "failed" && contatoAtualizado?.disparo_id) {
                const disparoId = contatoAtualizado.disparo_id;
                const [{ count: enviados }, { count: falhas }] = await Promise.all([
                  supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "enviado"),
                  supabase.from("disparo_contatos").select("id", { count: "exact", head: true }).eq("disparo_id", disparoId).eq("status", "falha"),
                ]);
                await supabase.from("disparos").update({
                  total_enviados: enviados || 0,
                  total_falhas: falhas || 0,
                  erro_msg: erroMsg || "Falha na entrega informada pela Meta",
                }).eq("id", disparoId);
              }

              await supabase.from("mensagens").update({ status_entrega: novoStatus }).eq("provider_message_id", wamid);
            } catch (e) {
              console.error("❌ [WABA Status] erro processando:", e.message);
            }
          }
          continue;
        }

        if (!value?.messages) continue;
        for (const msg of value.messages) {
          // 🆕 ═══════════════════════════════════════════════════════════════
          // IDEMPOTÊNCIA ATÔMICA — Set em memória (síncrono, sem race condition)
          // ═══════════════════════════════════════════════════════════════
          // A Meta retransmite webhooks em paralelo às vezes. Sem dedupe em
          // memória, 2 webhooks simultâneos passavam pelo SELECT do banco
          // antes de qualquer um INSERT, gerando dupla chamada de IA e
          // dupla resposta pro cliente real.
          // .has() + .add() são síncronos no Node — operação atômica.
          const wamid = msg.id || null;
          if (wamid) {
            if (wamidsProcessados.has(wamid)) {
              console.log(`⏭️  [Canal:${canalId}/WABA] wamid já processado (memória): ${String(wamid).substring(0, 30)}... — pulando webhook duplicado`);
              continue;
            }
            marcarWamidProcessado(wamid);
            // Fallback no banco — se o processo reiniciou e perdeu o cache em memória,
            // o banco ainda lembra (até onde o TTL do Set foi limpo).
            try {
              const { data: jaProcessado } = await supabase.from("mensagens")
                .select("id")
                .eq("provider_message_id", wamid)
                .limit(1)
                .maybeSingle();
              if (jaProcessado) {
                console.log(`⏭️  [Canal:${canalId}/WABA] wamid já processado (banco): ${String(wamid).substring(0, 30)}... — pulando`);
                continue;
              }
            } catch (e) {
              console.error(`⚠️  [Canal:${canalId}/WABA] erro ao verificar dedupe (seguindo fluxo):`, e.message);
            }
          }

          // 🆕 ═══════════════════════════════════════════════════════════════
          // FIX MÍDIA WABA — antes ignorava qualquer msg que não fosse texto.
          // Agora trata: text, image, video, document, audio, voice, sticker.
          // Tipos não suportados (location, contacts, button, interactive) seguem
          // sendo pulados — futuro: podem virar "[localização]", "[contato]" etc.
          // ═══════════════════════════════════════════════════════════════
          const numeroRaw = msg.from;
          if (!numeroRaw) continue;
          const contato = (value.contacts || []).find(c => c.wa_id === msg.from);
          const nomeContato = contato?.profile?.name || `+${numeroRaw}`;

          let texto = null;
          let textoParaAutomacao = null;

          if (msg.type === "text") {
            texto = msg.text?.body;
            if (!texto) continue;
          } else if (msg.type === "interactive") {
            // 🆕 v20: cliente TOCOU num botão/lista interativa (resposta de input_botao em WABA).
            // Pega o título do botão (ex: "SIM") pra casar com o nome do botão no fluxo.
            const it = msg.interactive || {};
            texto = it.button_reply?.title || it.list_reply?.title
                 || it.button_reply?.id || it.list_reply?.id || null;
            if (!texto) continue;
            console.log(`🔘 [WABA Canal:${canalId}] botão interativo: "${texto}"`);
          } else if (msg.type === "button") {
            // 🆕 v20: resposta de botão de TEMPLATE (quick reply)
            texto = msg.button?.text || msg.button?.payload || null;
            if (!texto) continue;
          } else if (msg.type === "image" || msg.type === "video" || msg.type === "document" || msg.type === "audio" || msg.type === "voice" || msg.type === "sticker") {
            // Mídia: faz download via Graph API (precisa do media_id e token do canal)
            try {
              const mediaObj = msg[msg.type] || {};
              const mediaId = mediaObj.id;
              if (!mediaId) {
                console.warn(`⚠️ [WABA Canal:${canalId}] msg.${msg.type} sem media_id — ignorando`);
                continue;
              }

              // 1) Pega URL temporária do mídia (válida por 5 min)
              const urlResp = await fetch(`https://graph.facebook.com/v19.0/${mediaId}`, {
                headers: { "Authorization": `Bearer ${canal.token_waba}` }
              });
              const urlData = await urlResp.json();
              if (!urlData.url) {
                console.warn(`⚠️ [WABA Canal:${canalId}] não conseguiu URL do media ${mediaId}: ${JSON.stringify(urlData).substring(0,200)}`);
                continue;
              }

              // 2) Baixa o conteúdo (precisa do mesmo token de auth)
              const fileResp = await fetch(urlData.url, {
                headers: { "Authorization": `Bearer ${canal.token_waba}` }
              });
              if (!fileResp.ok) {
                console.warn(`⚠️ [WABA Canal:${canalId}] download falhou (${fileResp.status})`);
                continue;
              }
              const arrayBuffer = await fileResp.arrayBuffer();
              const buffer = Buffer.from(arrayBuffer);

              // 3) Determina extensão pelo mime_type
              const mimetype = (mediaObj.mime_type || urlData.mime_type || "application/octet-stream").toLowerCase();
              let ext = "bin";
              if (msg.type === "image") ext = mimetype.includes("png") ? "png" : mimetype.includes("webp") ? "webp" : mimetype.includes("gif") ? "gif" : "jpg";
              else if (msg.type === "video") ext = mimetype.includes("webm") ? "webm" : mimetype.includes("ogg") ? "ogv" : "mp4";
              else if (msg.type === "audio" || msg.type === "voice") ext = mimetype.includes("mpeg") ? "mp3" : mimetype.includes("wav") ? "wav" : mimetype.includes("mp4") ? "m4a" : "ogg";
              else if (msg.type === "sticker") ext = mimetype.includes("webp") ? "webp" : "png";
              else if (msg.type === "document") {
                const origName = mediaObj.filename || "";
                const m = origName.match(/\.([a-z0-9]{2,5})$/i);
                if (m) ext = m[1].toLowerCase();
                else if (mimetype.includes("pdf")) ext = "pdf";
                else if (mimetype.includes("spreadsheet") || mimetype.includes("excel")) ext = "xlsx";
                else if (mimetype.includes("word")) ext = "docx";
                else if (mimetype.includes("zip")) ext = "zip";
                else ext = "bin";
              }

              // 4) Salva no disco
              let filename;
              if (msg.type === "document") {
                const origName = mediaObj.filename || `documento.${ext}`;
                const safe = origName.replace(/[^\w.\-]/g, "_");
                filename = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${safe}`;
              } else {
                filename = `midia_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.${ext}`;
              }
              const filepath = path.join(AUDIOS_DIR, filename);
              fs.writeFileSync(filepath, buffer);

              // Audio WABA e transcrito antes de chegar ao Fluxo por IA.
              if ((msg.type === "audio" || msg.type === "voice") && typeof transcreverAudio === "function") {
                const configAudio = await getConfigCanal(canalId);
                const openaiKey = await obterApiKeyTranscricao(configAudio || { canalId, workspaceId, fluxoId: canal.fluxo_id });
                const transcricao = await transcreverAudio(filepath, openaiKey);
                if (transcricao) {
                  textoParaAutomacao = transcricao;
                  console.log("[WABA Audio] Transcricao para automacao: " + transcricao.substring(0, 100));
                } else {
                  console.warn("[WABA Audio] Audio salvo, mas nao foi possivel transcrever");
                }
              }

              // 5) Define prefixo + legenda (caption pra image/video/document)
              const prefixo = (msg.type === "image" || msg.type === "sticker") ? "img"
                             : msg.type === "video" ? "video"
                             : (msg.type === "audio" || msg.type === "voice") ? "audio"
                             : "file"; // document
              const legenda = mediaObj.caption || "";
              texto = legenda ? `[${prefixo}:${filename}]\n${legenda}` : `[${prefixo}:${filename}]`;
              if (textoParaAutomacao) texto += "\n📝 " + textoParaAutomacao;

              const tamanhoKB = (buffer.length / 1024).toFixed(1);
              console.log(`📎 [WABA Canal:${canalId}] ${msg.type} de ${nomeContato}: ${filename} (${tamanhoKB}KB)${legenda ? ` legenda="${legenda.substring(0,40)}"` : ""}`);
            } catch (err) {
              console.error(`❌ [WABA Canal:${canalId}] Erro ao baixar ${msg.type}:`, err.message);
              continue;
            }
          } else {
            // Tipos não suportados: location, contacts, button, interactive, reaction, etc
            console.log(`ℹ️ [WABA Canal:${canalId}] msg.type=${msg.type} ainda não suportado — ignorando`);
            continue;
          }

          if (!texto) continue;
          console.log(`📩 [Canal:${canalId}/WABA] ${nomeContato}: ${texto.substring(0, 60)}`);
          const __resBloqWaba = await salvarMensagem(workspaceId, canalId, canal.fila || "Fila Principal", numeroRaw, texto, "cliente", nomeContato, wamid);
          if (__resBloqWaba && __resBloqWaba.bloqueado) { console.log(`🔒 [WABA Canal:${canalId}] ${numeroRaw} bloqueado — automação parada`); continue; }
          if (__resBloqWaba && __resBloqWaba.duplicada) { console.log(`⏭️ [WABA Canal:${canalId}] ${numeroRaw} mensagem duplicada (wamid=${wamid}) — ignorando reentrega`); continue; }

          const configAtual = await getConfigCanal(canalId);
          const modo = configAtual?.modo || "nenhum";
          const fluxoPendente = typeof ctx.buscarSessaoFluxo === "function" ? await ctx.buscarSessaoFluxo(workspaceId, canalId, numeroRaw) : null;

          const bloqueioManual = await verificarBloqueioManualBot(workspaceId, canalId, numeroRaw);
          if (bloqueioManual.bloqueado) {
            console.log(`[Parar BOT] WABA bloqueado: canal=${canalId} numero=${numeroRaw}`);
            continue;
          }

          if (configAtual?.pararSeAtendente) {
            const numerosAtendimento = typeof ctx.variantesNumeroCliente === "function"
              ? ctx.variantesNumeroCliente(numeroRaw)
              : [numeroRaw];
            const { data: at } = await supabase.from("atendimentos")
              .select("id, atendente, status")
              .eq("workspace_id", workspaceId)
              .eq("canal_id", canalId)
              .in("numero", numerosAtendimento)
              .in("status", ["pendente", "aberto", "em_atendimento"])
              .order("created_at", { ascending: false }).limit(1).maybeSingle();

            if (at?.atendente === "Humano") {
              console.log(`[WABA] Humano assumiu - automacao parada`);
              continue;
            }
            if (at?.atendente && at.atendente !== "BOT") {
              console.log(`[WABA] Canal ${canalId}: bot em paralelo com atendente ${at.atendente}`);
            }
          }

          // A midia so entra no Fluxo por IA quando a extensao isolada estiver ativa.
          const midiaPendenteFluxoIA = Boolean(
            fluxoPendente?.aguardando_input
            && fluxoPendente?.tipo_input_aguardado === "fluxo_ia"
            && /^\[(?:img|file):[^\]\r\n]+\]/i.test(String(texto || ""))
          );
          if (msg.type !== "text" && msg.type !== "interactive" && msg.type !== "button" && !textoParaAutomacao && !midiaPendenteFluxoIA) continue;
          const entradaAutomacao = textoParaAutomacao || texto;

          const garantirBotAtivo = async () => {
            const controle = await verificarBloqueioManualBot(workspaceId, canalId, numeroRaw);
            if (controle.bloqueado) throw criarErroBotBloqueado(workspaceId, canalId, numeroRaw);
          };
          const fnEnviar = async (resposta) => {
            await garantirBotAtivo();
            await enviarMensagemWaba(configAtual, numeroRaw, resposta);
            await salvarMensagem(workspaceId, canalId, canal.fila || "Fila Principal", numeroRaw, resposta, "bot", nomeContato);
          };
          // 🆕 v20: envio de botões interativos (só WABA). O fluxo usa isso quando o bloco
          // input_botao está em modo "interativo"; em Web esse fn não existe → cai pra numerado.
          const fnEnviarBotoes = async (textoBtn, botoes) => {
            await garantirBotAtivo();
            await enviarBotoesWaba(configAtual, numeroRaw, textoBtn, botoes);
            const resumo = `${textoBtn}\n[botões: ${botoes.join(" | ")}]`;
            await salvarMensagem(workspaceId, canalId, canal.fila || "Fila Principal", numeroRaw, resumo, "bot", nomeContato);
          };

          if (fluxoPendente?.aguardando_input) await ctx.executarFluxo(workspaceId, canalId, numeroRaw, entradaAutomacao, fnEnviar, fluxoPendente.fluxo_id, { canalTipo: "waba", fnEnviarBotoes });
          else if (modo === "fluxo") await ctx.executarFluxo(workspaceId, canalId, numeroRaw, entradaAutomacao, fnEnviar, configAtual.fluxoId, { canalTipo: "waba", fnEnviarBotoes });
          else if (modo === "ia" && configAtual.apiKey) {
            if (!sessoes[canalId]) criarSessaoWaba(configAtual);
            sessoes[canalId].configIA = configAtual;
            const resposta = await responderComIA(sessoes[canalId], numeroRaw, entradaAutomacao, workspaceId, canalId);
            if (resposta) await fnEnviar(resposta);
          }
          // 🆕 TYPEBOT — recebe lista de mensagens, envia uma a uma pelo WhatsApp WABA
          else if (modo === "typebot" && configAtual.typebot_url) {
            if (!sessoes[canalId]) criarSessaoWaba(configAtual);
            sessoes[canalId].configIA = configAtual;
            const respostas = await responderComTypebot(sessoes[canalId], workspaceId, canalId, numeroRaw, entradaAutomacao);
            for (const r of respostas) {
              if (r) await fnEnviar(r);
            }
          }
        }
      }
    }
  } catch (error) {
    if (error?.code === "BOT_BLOQUEADO") {
      console.log(`[Parar BOT] envio WABA cancelado: ${error.message}`);
      return;
    }
    console.error("Erro webhook Meta:", error.message);
  }
});
  return ctx;
};
