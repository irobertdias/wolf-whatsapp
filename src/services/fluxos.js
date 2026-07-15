module.exports = function carregar_fluxos(ctx) {
  let {
    crypto,
    nodemailer,
    supabase,
    dataHojeSaoPauloISO,
    resolverVendedorVendaPelaRoleta,
    MAX_NOS_POR_EXECUCAO,
    SESSAO_TTL_HORAS
  } = ctx;

function substituirVariaveis(texto, variaveis) {
  if (!texto) return "";
  if (typeof texto !== "string") texto = String(texto);
  return texto.replace(/\{\{(\w+)\}\}/g, (match, nome) => {
    if (variaveis[nome] !== undefined && variaveis[nome] !== null) return String(variaveis[nome]);
    // Variáveis especiais (sempre disponíveis)
    if (nome === "data") return new Date().toISOString().slice(0, 10);
    if (nome === "hora") return new Date().toTimeString().slice(0, 5);
    return match; // mantém {{nome}} se não encontrou (visível como debug)
  });
}

// 🆕 ═══════════════════════════════════════════════════════════════════════
// Substituição SEGURA pra contexto de código JavaScript.
// ═══════════════════════════════════════════════════════════════════════
// Diferenças vs substituirVariaveis comum:
//   1. {{var}} solto → vira string literal completa (com aspas + escape).
//      Ex.: `String({{cpf}}).replace(...)` → `String("12345678900").replace(...)`
//   2. {{var}} já dentro de aspas → substitui SÓ o conteúdo (sem duplicar aspas).
//      Ex.: `const x = "{{cpf}}"` → `const x = "12345678900"` (não `""12345678900""`)
//   3. Variáveis NÃO definidas viram `""` — evita SyntaxError "Unexpected token '{'".
function substituirVariaveisCodigo(texto, variaveis) {
  if (!texto) return "";
  if (typeof texto !== "string") texto = String(texto);

  // Resolve valor de uma variável (com fallback pra especiais e indefinidas)
  const valorDe = (nome) => {
    let v = variaveis[nome];
    if (v === undefined || v === null) {
      if (nome === "data") v = new Date().toISOString().slice(0, 10);
      else if (nome === "hora") v = new Date().toTimeString().slice(0, 5);
      else v = "";
    }
    return String(v);
  };

  // 1ª passada: trata {{var}} CERCADO de aspas (mantém as aspas do usuário,
  // substitui só o valor com escape interno).
  // "{{cpf}}"  → "12345678900"
  // '{{cpf}}'  → '12345678900'
  // `{{cpf}}`  → `12345678900`
  texto = texto.replace(/(["'`])\{\{(\w+)\}\}\1/g, (_m, quote, nome) => {
    const v = valorDe(nome);
    // Escape robusto via JSON.stringify, remove aspas externas, reaplica as do user
    const escaped = JSON.stringify(v).slice(1, -1);
    return quote + escaped + quote;
  });

  // 2ª passada: trata {{var}} solto (sem aspas ao redor) — vira string literal completa.
  texto = texto.replace(/\{\{(\w+)\}\}/g, (_m, nome) => JSON.stringify(valorDe(nome)));

  return texto;
}

// ═══════════════════════════════════════════════════════════════════════
// AVALIAÇÃO DE CONDIÇÕES (bloco "condicao")
// ═══════════════════════════════════════════════════════════════════════
// Suporta operadores: =, !=, contains, not_contains, >, <, >=, <=, vazio, preenchido
// Suporta combinações OR/AND quando o bloco tem múltiplas condições.
//
// Formato esperado de dados.condicoes: [{ variavel, operador, valor }, ...]
// Formato esperado de dados.juncao: "AND" ou "OR" (default: AND)
//
// Para retrocompatibilidade, ainda suporta condição única (variavel, operador, valor) direto em dados.
function avaliarCondicao(dados, variaveis) {
  // Múltiplas condições com OR/AND
  if (Array.isArray(dados.condicoes) && dados.condicoes.length > 0) {
    const juncao = (dados.juncao || "AND").toUpperCase();
    const resultados = dados.condicoes.map(c => avaliarCondicaoSimples(c.variavel, c.operador, c.valor, variaveis));
    return juncao === "OR" ? resultados.some(r => r) : resultados.every(r => r);
  }
  // Condição única (formato legado)
  return avaliarCondicaoSimples(dados.variavel, dados.operador, dados.valor, variaveis);
}

function avaliarCondicaoSimples(variavel, operador, valor, variaveis) {
  const valorVar = variaveis[variavel];
  const valorEsperado = substituirVariaveis(String(valor || ""), variaveis);

  // Operadores que não dependem do valor da variável
  if (operador === "vazio" || operador === "empty") {
    return valorVar === undefined || valorVar === null || String(valorVar).trim() === "";
  }
  if (operador === "preenchido" || operador === "exists") {
    return valorVar !== undefined && valorVar !== null && String(valorVar).trim() !== "";
  }

  // 🆕 Regex — case-SENSITIVE no padrão (pra preservar metacaracteres tipo \d vs \D).
  // Usuário pode usar flags inline: `(?i)olá` pra case-insensitive, `(?s)` pra dotall, etc.
  if (operador === "match_regex" || operador === "regex") {
    try {
      return new RegExp(valorEsperado).test(String(valorVar || ""));
    } catch (e) {
      console.warn(`⚠️ [Fluxo] Regex inválida em match_regex: "${valorEsperado}" — ${e.message}`);
      return false;
    }
  }
  if (operador === "nao_match_regex" || operador === "no_regex") {
    try {
      return !(new RegExp(valorEsperado).test(String(valorVar || "")));
    } catch (e) {
      console.warn(`⚠️ [Fluxo] Regex inválida em nao_match_regex: "${valorEsperado}" — ${e.message}`);
      return false;
    }
  }

  const v = String(valorVar || "").toLowerCase().trim();
  const c = valorEsperado.toLowerCase().trim();

  switch (operador) {
    case "=": case "==": case "igual":
      return v === c;
    case "!=": case "diferente":
      return v !== c;
    case "contains": case "contém": case "contem":
      return v.includes(c);
    case "not_contains": case "não contém": case "nao_contem":
      return !v.includes(c);
    case "starts_with": case "começa_com": case "comeca_com":
      return v.startsWith(c);
    case "ends_with": case "termina_com":
      return v.endsWith(c);
    case ">":
      return parseFloat(v) > parseFloat(c);
    case "<":
      return parseFloat(v) < parseFloat(c);
    case ">=":
      return parseFloat(v) >= parseFloat(c);
    case "<=":
      return parseFloat(v) <= parseFloat(c);
    default:
      console.warn(`⚠️ [Fluxo] Operador desconhecido: ${operador}`);
      return false;
  }
}

// ═══════════════════════════════════════════════════════════════════════
// VALIDAÇÃO DE INPUT
// ═══════════════════════════════════════════════════════════════════════
// Quando cliente responde a um bloco de input, valida se o tipo bate.
// Retorna { valido: bool, motivo?: string }
function validarInput(tipo, valor) {
  const v = String(valor || "").trim();
  if (!v) return { valido: false, motivo: "Resposta vazia" };

  switch (tipo) {
    case "input_email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)
        ? { valido: true }
        : { valido: false, motivo: "Email inválido. Tente: nome@dominio.com" };
    case "input_website":
      return /^(https?:\/\/)?[\w.-]+\.[\w]{2,}/.test(v)
        ? { valido: true }
        : { valido: false, motivo: "URL inválida. Tente: https://exemplo.com" };
    case "input_numero":
      return !isNaN(parseFloat(v))
        ? { valido: true }
        : { valido: false, motivo: "Digite só números." };
    case "input_telefone":
      // Aceita 10-15 dígitos (com ou sem máscara)
      const digitos = v.replace(/\D/g, "");
      return (digitos.length >= 10 && digitos.length <= 15)
        ? { valido: true }
        : { valido: false, motivo: "Telefone inválido. Use 10 ou 11 dígitos." };
    case "input_data":
      return !isNaN(Date.parse(v))
        ? { valido: true }
        : { valido: false, motivo: "Data inválida. Tente: 25/12/2025 ou 2025-12-25" };
    default:
      return { valido: true }; // texto/botão/outros: aceita qualquer coisa
  }
}

// ═══════════════════════════════════════════════════════════════════════
// HELPERS DE BANCO — sessões e variáveis
// ═══════════════════════════════════════════════════════════════════════

async function buscarSessaoFluxo(workspaceId, canalId, numero) {
  try {
    // Tenta primeiro com canal_id (multi-canal). Se não achar, busca legado (sem canal_id)
    const { data: comCanal } = await supabase.from("fluxo_sessoes").select("*")
      .eq("workspace_id", workspaceId).eq("canal_id", canalId).eq("numero", numero)
      .eq("status", "ativo").maybeSingle();
    if (comCanal) return comCanal;

    // Fallback legado (canal_id null pra sessões antigas)
    const { data: legado } = await supabase.from("fluxo_sessoes").select("*")
      .eq("workspace_id", workspaceId).is("canal_id", null).eq("numero", numero)
      .eq("status", "ativo").maybeSingle();
    return legado;
  } catch (e) {
    console.error("Erro buscar sessão:", e.message);
    return null;
  }
}

async function salvarSessaoFluxo(workspaceId, canalId, numero, fluxoId, noAtual, variaveis, aguardandoInput, tipoInputAguardado) {
  try {
    const expiraEm = new Date(Date.now() + SESSAO_TTL_HORAS * 60 * 60 * 1000).toISOString();

    // 🆕 Log pra debug
    console.log(`💾 [Sessão] Salvando: numero=${numero} no_atual=${noAtual||"null"} aguardando_input=${aguardandoInput} tipo=${tipoInputAguardado||"—"}`);

    // ⚠️ CONHECIDO: race condition mínima — se 2 msgs do mesmo cliente chegam EXATAMENTE
    //    no mesmo milissegundo, ambas podem ler "não existe" e dar 2 INSERT. Mas isso
    //    é praticamente impossível em uso real (latência WhatsApp >> latência banco).
    //    Solução definitiva exigiria UNIQUE constraint parcial — não vale o risco de
    //    migration agora. Aceito.
    const { data: existente } = await supabase.from("fluxo_sessoes").select("id")
      .eq("workspace_id", workspaceId).eq("numero", numero)
      .eq("status", "ativo").maybeSingle();

    if (existente) {
      await supabase.from("fluxo_sessoes").update({
        fluxo_id: fluxoId,
        canal_id: canalId,
        no_atual: noAtual,
        variaveis,
        aguardando_input: aguardandoInput || false,
        tipo_input_aguardado: tipoInputAguardado || null,
        ultimo_no_executado: noAtual,
        expira_em: expiraEm,
        updated_at: new Date().toISOString(),
      }).eq("id", existente.id);
    } else {
      await supabase.from("fluxo_sessoes").insert([{
        workspace_id: workspaceId,
        canal_id: canalId,
        fluxo_id: fluxoId,
        numero,
        no_atual: noAtual,
        variaveis,
        status: "ativo",
        aguardando_input: aguardandoInput || false,
        tipo_input_aguardado: tipoInputAguardado || null,
        ultimo_no_executado: noAtual,
        expira_em: expiraEm,
      }]);
    }
  } catch (e) {
    console.error("Erro salvar sessão:", e.message);
  }
}

async function finalizarSessaoFluxo(workspaceId, numero) {
  try {
    await supabase.from("fluxo_sessoes").update({ status: "finalizado", updated_at: new Date().toISOString() })
      .eq("workspace_id", workspaceId).eq("numero", numero).eq("status", "ativo");
  } catch (e) {
    console.error("Erro finalizar sessão:", e.message);
  }
}

// 🆕 PERSISTE variáveis no banco (cada uma é uma linha em fluxo_variaveis)
// Por que: variáveis são informações VALIOSAS (CEP, CPF, plano escolhido) que precisam
// sobreviver a restarts do PM2 e ser consultáveis depois (CRM, dashboard, outros fluxos).
async function persistirVariaveis(workspaceId, canalId, numero, variaveis) {
  if (!variaveis || Object.keys(variaveis).length === 0) return;
  try {
    const linhas = Object.entries(variaveis)
      .filter(([nome, valor]) =>
        // Pula variáveis especiais ou nomes vazios
        nome && !["data", "hora", "numero", "mensagem"].includes(nome) && valor !== undefined && valor !== null
      )
      .map(([nome, valor]) => ({
        workspace_id: workspaceId,
        canal_id: canalId,
        numero: String(numero).replace(/\D/g, ""),
        nome,
        valor: String(valor),
        updated_at: new Date().toISOString(),
      }));

    if (linhas.length === 0) return;

    // Upsert em batch — uma chamada só
    await supabase.from("fluxo_variaveis").upsert(linhas, {
      onConflict: "workspace_id,canal_id,numero,nome"
    });
  } catch (e) {
    console.error("Erro persistir variáveis:", e.message);
  }
}

// 🆕 CARREGA variáveis salvas pra esse cliente (usado quando sessão começa)
// Permite que fluxos posteriores leiam variáveis de fluxos anteriores.
async function carregarVariaveis(workspaceId, canalId, numero) {
  try {
    const { data } = await supabase.from("fluxo_variaveis").select("nome, valor")
      .eq("workspace_id", workspaceId)
      .eq("numero", String(numero).replace(/\D/g, ""))
      .or(`canal_id.eq.${canalId},canal_id.is.null`); // pega do canal específico OU globais

    const result = {};
    (data || []).forEach(v => { result[v.nome] = v.valor; });
    return result;
  } catch (e) {
    console.error("Erro carregar variáveis:", e.message);
    return {};
  }
}

// ═══════════════════════════════════════════════════════════════════════
// NAVEGAÇÃO ENTRE NÓS
// ═══════════════════════════════════════════════════════════════════════

function proximoNo(fluxo, noAtualId, saidaIndex) {
  const conexao = fluxo.conexoes.find(c => c.de === noAtualId && c.saidaIndex === saidaIndex);
  if (!conexao) return null;
  return fluxo.nos.find(n => n.id === conexao.para) || null;
}

// ═══════════════════════════════════════════════════════════════════════
// HELPERS DE EXECUÇÃO DE BLOCOS ESPECIAIS
// ═══════════════════════════════════════════════════════════════════════

// 🆕 HTTP Request — agora salva o resultado em `variaveis.resposta_variavel` se configurado
async function executarHttpRequest(dados, variaveis) {
  try {
    const url = substituirVariaveis(dados.url, variaveis);
    if (!url) return { sucesso: false, erro: "URL vazia" };
    const metodo = (dados.metodo || "GET").toUpperCase();
    let headers = { "Content-Type": "application/json" };
    if (dados.headers) {
      try {
        const headersStr = substituirVariaveis(dados.headers, variaveis);
        const parsed = typeof headersStr === "string" ? JSON.parse(headersStr) : headersStr;
        headers = { ...headers, ...parsed };
      } catch (e) {
        console.warn("⚠️ [HTTP] Headers inválidos (ignorando):", e.message);
      }
    }
    const opts = { method: metodo, headers };
    if (metodo !== "GET" && dados.body) {
      opts.body = substituirVariaveis(dados.body, variaveis);
    }

    console.log(`🌐 [HTTP] ${metodo} ${url}`);
    const resp = await fetch(url, opts);
    const texto = await resp.text();

    let data = texto;
    try { data = JSON.parse(texto); } catch (e) { /* não é JSON, mantém texto */ }

    // Salva resposta em variável se configurado
    if (dados.variavel_resposta) {
      // Se for objeto, faz JSON.stringify; senão, texto puro
      variaveis[dados.variavel_resposta] = (typeof data === "object")
        ? JSON.stringify(data)
        : String(data).trim();
    }
    if (dados.variavel_status) {
      variaveis[dados.variavel_status] = String(resp.status);
    }

    return { sucesso: resp.ok, status: resp.status, data };
  } catch (e) {
    console.error("❌ [HTTP] Erro:", e.message);
    return { sucesso: false, erro: e.message };
  }
}

// 🆕 OpenAI dentro do fluxo — chama API e retorna texto
async function executarOpenAI(dados, variaveis, mensagemUsuario) {
  try {
    if (!dados.apiKey) return null;
    const prompt = substituirVariaveis(dados.prompt || "", variaveis);
    const userMsg = substituirVariaveis(dados.mensagem_usuario || mensagemUsuario || "", variaveis);

    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey: dados.apiKey });
    const response = await openai.chat.completions.create({
      model: dados.modelo || "gpt-4o-mini",
      messages: [{ role: "system", content: prompt }, { role: "user", content: userMsg }],
      max_tokens: 500
    });
    const resposta = response.choices[0].message.content;
    if (dados.variavel_resposta) variaveis[dados.variavel_resposta] = resposta;
    return resposta;
  } catch (e) {
    console.error("❌ [OpenAI Fluxo]:", e.message);
    return null;
  }
}

// 🆕 Claude AI dentro do fluxo
async function executarClaudeAI(dados, variaveis, mensagemUsuario) {
  try {
    if (!dados.apiKey) return null;
    const prompt = substituirVariaveis(dados.prompt || "", variaveis);
    const userMsg = substituirVariaveis(dados.mensagem_usuario || mensagemUsuario || "", variaveis);

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": dados.apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: dados.modelo || "claude-sonnet-4-20250514",
        max_tokens: 500,
        system: prompt,
        messages: [{ role: "user", content: userMsg }]
      })
    });
    const data = await response.json();
    const resposta = data?.content?.[0]?.text || "";
    if (dados.variavel_resposta) variaveis[dados.variavel_resposta] = resposta;
    return resposta;
  } catch (e) {
    console.error("❌ [Claude Fluxo]:", e.message);
    return null;
  }
}

// 🆕 Script JS — agora com setVariable, getVariable, fetch, log, sleep
// E AGORA substitui {{variaveis}} no código antes de executar.
async function executarScript(codigo, variaveis) {
  try {
    if (!codigo) return { sucesso: true };
    // 🆕 Substituição SEGURA — variáveis viram string literal (com aspas + escape).
    // Antes era textual: `String({{cpf}}).replace(...)` virava `String(74480-150)...`
    // que JS interpreta como subtração. Agora vira `String("74480-150").replace(...)`.
    const codigoSubstituido = substituirVariaveisCodigo(codigo, variaveis);

    // API exposta pro script:
    //   setVariable(nome, valor)   → seta variável (persiste no fluxo)
    //   getVariable(nome)          → lê variável atual
    //   variaveis                  → objeto direto (acesso completo)
    //   fetch(url, opts)           → fetch nativo
    //   log(...)                   → console.log com prefixo [Script]
    //   sleep(ms)                  → await sleep(1000) pra esperar
    const setVariable = (nome, valor) => {
      if (!nome) return;
      variaveis[String(nome)] = valor === null || valor === undefined ? "" : String(valor);
    };
    const getVariable = (nome) => variaveis[nome];
    const log = (...args) => console.log("📜 [Script]", ...args);
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    // Roda o código numa Function (sandbox leve — não é seguro contra atacantes,
    // mas o user é o dono do workspace, ele POSSUI o sistema. Não é uma plataforma pública.)
    const fn = new Function(
      "variaveis", "setVariable", "getVariable", "fetch", "log", "sleep",
      `return (async () => { ${codigoSubstituido} })();`
    );
    const resultado = await fn(variaveis, setVariable, getVariable, fetch, log, sleep);
    return { sucesso: true, resultado };
  } catch (e) {
    console.error("❌ [Script] Erro:", e.message);
    console.error("   Código:", codigo?.slice(0, 200));
    return { sucesso: false, erro: e.message };
  }
}

// ═══════════════════════════════════════════════════════════════════════
// EXECUTOR PRINCIPAL — executa fluxo de um cliente
// ═══════════════════════════════════════════════════════════════════════

async function executarFluxo(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido = null, opts = {}) {
  // 1. Busca sessão ativa (se houver)
  let sessao = await buscarSessaoFluxo(workspaceId, canalId, numero);

  // 🆕 LOG DETALHADO — facilita debug quando bot "reinicia" inesperadamente
  console.log(`🔍 [Fluxo] executarFluxo workspace=${workspaceId} canal=${canalId} numero=${numero} msg="${String(mensagemCliente).slice(0,40)}"`);
  if (sessao) {
    console.log(`🔍 [Fluxo] Sessão encontrada: id=${sessao.id} no_atual=${sessao.no_atual} aguardando_input=${sessao.aguardando_input} tipo_input=${sessao.tipo_input_aguardado || "—"} status=${sessao.status}`);
  } else {
    console.log(`🔍 [Fluxo] Sem sessão ativa pra esse cliente — vai começar do início`);
  }

  // 2. Carrega o fluxo
  let fluxo;
  if (sessao && sessao.fluxo_id) {
    const { data } = await supabase.from("fluxos").select("*").eq("id", sessao.fluxo_id).maybeSingle();
    fluxo = data;
  } else if (fluxoIdPreferido) {
    const { data } = await supabase.from("fluxos").select("*").eq("id", fluxoIdPreferido).maybeSingle();
    fluxo = data;
  } else {
    // Pega primeiro fluxo ativo do workspace
    const { data } = await supabase.from("fluxos").select("*").eq("workspace_id", workspaceId).eq("ativo", true).limit(1).maybeSingle();
    fluxo = data;
  }

  if (!fluxo) {
    console.log(`⚠️ [Fluxo] Nenhum fluxo encontrado pra workspace ${workspaceId}`);
    return false;
  }

  // 3. Carrega variáveis: combina sessão atual + persistidas no banco
  let variaveis = sessao?.variaveis || {};
  if (!sessao) {
    // Sessão nova: carrega variáveis salvas do cliente (de fluxos anteriores)
    const persistidas = await carregarVariaveis(workspaceId, canalId, numero);
    variaveis = { ...persistidas, ...variaveis };
  }

  // Variáveis especiais sempre disponíveis
  variaveis.numero = String(numero).replace(/\D/g, "");
  variaveis.mensagem = mensagemCliente || "";

  // 4. Determina nó atual
  let noAtualId = sessao?.no_atual;
  let processarInput = false;

  // 🆕 Se a sessão tem no_atual mas o nó NÃO EXISTE mais (fluxo foi editado),
  // não reinicia do zero — mantém os dados e tenta seguir do início. Variáveis preservadas.
  if (sessao && noAtualId && !fluxo.nos.find(n => n.id === noAtualId)) {
    console.log(`⚠️ [Fluxo] Nó ${noAtualId} não existe mais no fluxo (foi editado). Mantendo sessão e variáveis.`);
    noAtualId = null;
    sessao = { ...sessao, aguardando_input: false };
  }

  if (sessao && sessao.aguardando_input && sessao.no_atual) {
    // Sessão estava aguardando input → mensagem atual É a resposta
    processarInput = true;

    // Valida tipo de input se necessário (só pra inputs com validação real: email, telefone, data, etc)
    // input_texto NÃO valida — qualquer texto é válido
    const tiposComValidacao = ["input_email", "input_website", "input_telefone", "input_data", "input_numero"];
    if (sessao.tipo_input_aguardado && tiposComValidacao.includes(sessao.tipo_input_aguardado)) {
      const validacao = validarInput(sessao.tipo_input_aguardado, mensagemCliente);
      if (!validacao.valido) {
        // Input inválido — informa cliente, NÃO avança nó, incrementa tentativas
        const tentativas = (sessao.tentativas_input || 0) + 1;
        if (tentativas >= 3) {
          await fnEnviar(`❌ Tentativa inválida ${tentativas}. ${validacao.motivo}\n\nDigite "atendente" pra falar com humano.`);
        } else {
          await fnEnviar(`❌ ${validacao.motivo}\n\nTente de novo:`);
        }
        await supabase.from("fluxo_sessoes").update({
          tentativas_input: tentativas,
          updated_at: new Date().toISOString()
        }).eq("id", sessao.id);
        return true;
      }
    }
    // Input válido — RESETA tentativas pro próximo input (bug fix)
    if (sessao.tentativas_input && sessao.tentativas_input > 0) {
      await supabase.from("fluxo_sessoes").update({ tentativas_input: 0 }).eq("id", sessao.id);
    }
  } else if (sessao) {
    // 🆕 Sessão existe mas:
    //   - aguardando_input=false → fluxo completou
    //   - OU no_atual=null (mesmo se aguardando_input=true por algum bug) → fluxo travado
    //   Em ambos casos: NÃO reinicia o fluxo. Atendente humano deve assumir.
    //
    // EXCEÇÃO: cliente digitou "/reiniciar" ou "/menu" pra começar de novo.
    const msgLower = String(mensagemCliente).toLowerCase().trim();
    if (msgLower === "/reiniciar" || msgLower === "/menu" || msgLower === "reiniciar atendimento") {
      console.log(`🔄 [Fluxo] ${numero}: cliente solicitou reinício do fluxo`);
      await finalizarSessaoFluxo(workspaceId, numero);
      // Recursão controlada: chama de novo SEM sessão pra começar do início
      return await executarFluxo(workspaceId, canalId, numero, mensagemCliente, fnEnviar, fluxoIdPreferido, opts);
    }
    console.log(`💤 [Fluxo] ${numero}: fluxo já completou ou travou (no_atual=${sessao.no_atual||"null"} aguardando=${sessao.aguardando_input}). Mensagem ignorada — atendente humano deve assumir.`);

    // 🆕 ═══════════════════════════════════════════════════════════════════
    // ETIQUETA AUTOMÁTICA — fluxo já completou e cliente continua mandando mensagem.
    // Significa que ele saiu por um caminho terminal do fluxo (ex.: respondeu CPF
    // inválido várias vezes e foi pro fim) e agora precisa de atendente humano.
    // Marca com etiqueta verde "🤖 Aguardando humano" pra atendente saber.
    // ═══════════════════════════════════════════════════════════════════
    try {
      const etiqId = await buscarOuCriarEtiqueta(
        workspaceId,
        "🤖 Aguardando humano",
        "#f59e0b",
        "🤖"
      );
      if (etiqId) {
        await aplicarEtiquetaAtendimento(workspaceId, numero, etiqId);
      }
    } catch (e) {
      console.error(`[etiqueta-aguardando] exception:`, e.message);
    }

    return true;
  } else {
    // Sessão NOVA (primeira mensagem do cliente) → começa do nó "inicio"
    const inicio = fluxo.nos.find(n => n.tipo === "inicio");
    if (!inicio) {
      console.log(`⚠️ [Fluxo] Fluxo ${fluxo.id} sem nó "inicio"`);
      return false;
    }
    noAtualId = inicio.id;
    processarInput = false;
  }

  // 5. LOOP DE EXECUÇÃO — processa nós até parar (input/fim) ou atingir limite
  let nosExecutados = 0;
  const visitados = new Set(); // detecta loops infinitos

  while (noAtualId && nosExecutados < MAX_NOS_POR_EXECUCAO) {
    const no = fluxo.nos.find(n => n.id === noAtualId);
    if (!no) {
      console.log(`⚠️ [Fluxo] Nó ${noAtualId} não existe — finalizando`);
      break;
    }

    // Detecta loop: se mesmo nó visitado 2x sem input, é loop bug
    const chaveVisita = `${no.id}_${nosExecutados}`;
    if (visitados.has(no.id) && nosExecutados > 5) {
      console.warn(`⚠️ [Fluxo] Possível loop em ${no.id} — abortando`);
      break;
    }
    visitados.add(no.id);

    console.log(`▶️ [Fluxo] Executando nó ${no.id} (tipo: ${no.tipo})`);
    const resultado = await processarNo(fluxo, no, variaveis, mensagemCliente, processarInput, fnEnviar, { workspaceId, canalId, numero, canalTipo: opts.canalTipo, fnEnviarBotoes: opts.fnEnviarBotoes });
    nosExecutados++;

    // Bloco terminou o fluxo
    if (resultado.parar) {
      await persistirVariaveis(workspaceId, canalId, numero, variaveis);
      await finalizarSessaoFluxo(workspaceId, numero);
      return true;
    }

    // Bloco aguarda input do cliente — para o loop, salva sessão
    if (resultado.aguardarInput) {
      await persistirVariaveis(workspaceId, canalId, numero, variaveis);
      await salvarSessaoFluxo(
        workspaceId, canalId, numero, fluxo.id,
        no.id, variaveis,
        true, no.tipo
      );
      return true;
    }

    // Avança pro próximo nó
    noAtualId = resultado.proximoNoId || null;
    processarInput = false; // só primeiro nó processa input
  }

  // Fim de fluxo (nenhum próximo nó conectado)
  await persistirVariaveis(workspaceId, canalId, numero, variaveis);
  if (nosExecutados >= MAX_NOS_POR_EXECUCAO) {
    console.warn(`⚠️ [Fluxo] Limite de ${MAX_NOS_POR_EXECUCAO} nós atingido — abortando`);
    await finalizarSessaoFluxo(workspaceId, numero);
    return true;
  }
  // 🆕 Fluxo completou normalmente (chegou ao fim).
  // NÃO finaliza sessão — deixa marcada como concluída pra próximas mensagens
  // não reiniciarem o fluxo. O atendente humano deve assumir.
  // Salva sessão sem aguardando_input (sinal que o fluxo terminou mas o atendimento continua).
  console.log(`✅ [Fluxo] ${numero}: completou ${nosExecutados} nó(s). Aguardando atendente humano.`);
  await salvarSessaoFluxo(
    workspaceId, canalId, numero, fluxo.id,
    null, variaveis, // no_atual = null indica que fluxo completou
    false, null
  );
  return true;
}

// ═══════════════════════════════════════════════════════════════════════
// PROCESSADOR DE NÓ — switch case por tipo de bloco
// ═══════════════════════════════════════════════════════════════════════
// Retorna: {
//   proximoNoId?: string  → ID do próximo nó (ou null se acabou)
//   aguardarInput?: bool  → true = pausa fluxo até cliente responder
//   parar?: bool          → true = finaliza fluxo agora
// }
// ═══════════════════════════════════════════════════════════════════════
// 🆕 v18: HELPERS DO BLOCO "enviar_venda"
// ═══════════════════════════════════════════════════════════════════════
// Bloco do fluxo que SINALIZA pro frontend que a venda está pronta pra ser
// criada (Opção C — híbrida). A VPS NÃO cria a proposta; só aplica uma
// etiqueta no atendimento. O frontend (ChatSection) detecta essa etiqueta,
// exibe botão "💰 Finalizar Venda" pro vendedor, lê as variáveis salvas em
// fluxo_sessoes.variaveis e cria a proposta com os campos pré-preenchidos.
//
// Vantagens da Opção C vs criação automática:
//   • Vendedor revisa antes de criar (segurança contra dados ruins)
//   • Não duplica lógica de criar proposta (reusa /crm/vendas)
//   • A VPS faz só trabalho leve (insert em atendimento_etiquetas)
// ═══════════════════════════════════════════════════════════════════════

/**
 * Acha (ou cria) uma etiqueta pelo nome dentro do workspace.
 * Retorna o ID, ou null se falhou.
 */
async function buscarOuCriarEtiqueta(workspaceId, nomeEtiqueta, cor = "#16a34a", icone = "💰") {
  try {
    const { data: existente } = await supabase.from("etiquetas")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("nome", nomeEtiqueta)
      .maybeSingle();
    if (existente?.id) return existente.id;

    const { data: nova, error } = await supabase.from("etiquetas")
      .insert([{
        workspace_id: workspaceId,
        nome: nomeEtiqueta,
        cor,
        icone,
      }])
      .select("id")
      .single();
    if (error) {
      console.warn(`[etiqueta] erro criando "${nomeEtiqueta}":`, error.message);
      return null;
    }
    return nova?.id || null;
  } catch (e) {
    console.error(`[etiqueta] exception:`, e.message);
    return null;
  }
}

/**
 * Liga uma etiqueta ao atendimento atual do contato (linha em atendimento_etiquetas).
 * Não duplica se já estava aplicada.
 */
async function aplicarEtiquetaAtendimento(workspaceId, numero, etiquetaId) {
  try {
    // 🆕 Filtra por status ATIVO — não faz sentido aplicar etiqueta em atendimento
    // já resolvido. Antes (sem esse filtro), a função pegava o "mais recente por
    // created_at" mesmo que estivesse resolvido — etiqueta saía no atendimento errado.
    const { data: atend } = await supabase.from("atendimentos")
      .select("id")
      .eq("workspace_id", workspaceId)
      .eq("numero", numero)
      .in("status", ["pendente", "aberto", "em_atendimento"])
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (!atend?.id) {
      console.warn(`[etiqueta] atendimento não encontrado pra ${numero} no workspace ${workspaceId}`);
      return false;
    }

    const { data: jaLigada } = await supabase.from("atendimento_etiquetas")
      .select("atendimento_id")
      .eq("atendimento_id", atend.id)
      .eq("etiqueta_id", etiquetaId)
      .maybeSingle();
    if (jaLigada) return true;

    const { error } = await supabase.from("atendimento_etiquetas")
      .insert([{ atendimento_id: atend.id, etiqueta_id: etiquetaId }]);
    if (error) {
      console.warn(`[etiqueta] erro ligando atend ${atend.id} → etiq ${etiquetaId}:`, error.message);
      return false;
    }
    return true;
  } catch (e) {
    console.error(`[etiqueta] exception:`, e.message);
    return false;
  }
}

/**
 * 🆕 Aplica etiqueta automática quando um nó do fluxo dá erro.
 * Também bloqueia o fluxo (bloqueado_fluxo=true) pra ele não tentar
 * executar o mesmo nó com erro de novo quando o cliente mandar mensagem.
 * O atendente humano resolve manualmente.
 *
 * Ideal pra:
 *   - Erro em bloco "script" (sintaxe, API timeout, etc)
 *   - Erro em "http_request" (URL down, 500, etc)
 *   - Erro em "openai"/"claude_ai" (API key inválida, rate limit, etc)
 */
async function aplicarEtiquetaErroFluxo(workspaceId, numero, canalId, motivo) {
  try {
    // Cria/busca etiqueta vermelha
    const etiqId = await buscarOuCriarEtiqueta(
      workspaceId,
      "⚠️ Fluxo parou",
      "#dc2626",
      "⚠️"
    );
    if (etiqId) {
      await aplicarEtiquetaAtendimento(workspaceId, numero, etiqId);
    }

    // Bloqueia o fluxo pra não re-tentar (atendente vai resolver manualmente)
    if (canalId) {
      await supabase.from("atendimentos").update({
        bloqueado_fluxo: true,
        updated_at: new Date().toISOString(),
      })
        .eq("workspace_id", workspaceId)
        .eq("numero", numero)
        .eq("canal_id", canalId)
        .in("status", ["pendente", "aberto"]);
    }

    console.log(`🏷️ [Etiqueta-Erro] ${numero}: "${motivo}" — fluxo bloqueado, aguardando humano`);
  } catch (e) {
    console.error(`[etiqueta-erro] exception:`, e.message);
  }
}

/**
 * 🆕 v19: Normaliza datas em qualquer formato pra DD/MM/AAAA.
 * Lida com entradas malucas: "13 01 1991", "13011991", "13/01/91", "13-01-91", etc.
 * Retorna a string ORIGINAL se não conseguir interpretar (preserva caso o user já
 * tenha mandado formatado certinho ou tenha colocado coisa não-numérica).
 */
function normalizarDataBR(valor) {
  if (valor === null || valor === undefined) return null;
  const original = String(valor).trim();
  if (!original) return null;

  // 🆕 v20: Detecta formato ISO ANTES de fazer strip de não-dígitos.
  //    Antes, "1990-03-15" virava "19900315" → era parseado como DDMMAAAA
  //    → mes=90, dia=19, ano=0315 → inválido → retornava como veio → quebrava
  //    o CRM que espera DD/MM/AAAA. Agora detecta e converte corretamente.
  //
  //    Suporta:
  //      - "1990-03-15"   → ISO completo
  //      - "1990/03/15"   → ISO com barras
  //      - "19900315"     → ISO sem separadores (8 dígitos começando com 19/20)
  const isoFull = original.match(/^(19|20)\d{2}[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (isoFull) {
    const a = parseInt(original.slice(0, 4));
    const m = parseInt(isoFull[2]);
    const d = parseInt(isoFull[3]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31) {
      const dateObj = new Date(a, m - 1, d);
      if (dateObj.getDate() === d && dateObj.getMonth() === m - 1 && dateObj.getFullYear() === a) {
        return `${String(d).padStart(2, "0")}/${String(m).padStart(2, "0")}/${a}`;
      }
    }
  }

  const numeros = original.replace(/\D/g, "");

  let dia, mes, ano;
  if (numeros.length === 8) {
    // 🆕 v20: distingue ISO (AAAAMMDD) vs BR (DDMMAAAA).
    //    Se os 4 primeiros dígitos são 19xx ou 20xx, é ISO.
    //    Senão, assume BR (DDMMAAAA).
    const primeiros4 = numeros.slice(0, 4);
    if (/^(19|20)\d{2}$/.test(primeiros4)) {
      ano = primeiros4;
      mes = numeros.slice(4, 6);
      dia = numeros.slice(6, 8);
    } else {
      dia = numeros.slice(0, 2);
      mes = numeros.slice(2, 4);
      ano = numeros.slice(4, 8);
    }
  } else if (numeros.length === 6) {
    // DDMMYY — adiciona século (yy >= 30 → 19XX, yy < 30 → 20XX)
    dia = numeros.slice(0, 2);
    mes = numeros.slice(2, 4);
    const yy = parseInt(numeros.slice(4, 6));
    ano = String(yy >= 30 ? 1900 + yy : 2000 + yy);
  } else {
    console.warn(`📅 [normalizarDataBR] formato não reconhecido: "${original}" (${numeros.length} dígitos)`);
    return original; // tamanho impossível — retorna como veio
  }

  const d = parseInt(dia), m = parseInt(mes), a = parseInt(ano);
  if (m < 1 || m > 12 || d < 1 || d > 31 || a < 1900 || a > new Date().getFullYear() + 5) {
    console.warn(`📅 [normalizarDataBR] data inválida: "${original}" → dia=${d} mes=${m} ano=${a}`);
    return original;
  }

  // Valida com Date pra rejeitar 31/02/1995 e similares
  const dateObj = new Date(a, m - 1, d);
  if (dateObj.getDate() !== d || dateObj.getMonth() !== m - 1 || dateObj.getFullYear() !== a) {
    console.warn(`📅 [normalizarDataBR] data impossível: "${original}" (ex: 31/02)`);
    return original;
  }

  return `${dia.padStart(2, "0")}/${mes.padStart(2, "0")}/${ano}`;
}

// ═══════════════════════════════════════════════════════════════════════
// PROCESSADOR DE NÓ — switch case por tipo de bloco
// 🆕 v18: parâmetro `ctx` adicionado pra carregar workspaceId/canalId/numero
//        usados pelo case "enviar_venda".
// ═══════════════════════════════════════════════════════════════════════
async function processarNo(fluxo, no, variaveis, mensagemCliente, processarInput, fnEnviar, ctx) {
  const d = no.dados || {};

  switch (no.tipo) {

    // ═══ EVENTOS ═══
    case "inicio": {
      const msg = substituirVariaveis(d.mensagem, variaveis);
      if (msg) await fnEnviar(msg);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "comando": {
      const cmd = (d.comando || "/").toLowerCase();
      if (mensagemCliente.toLowerCase().startsWith(cmd)) {
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }
      return { proximoNoId: null };
    }

    // ═══ MÍDIA ═══
    case "texto": {
      const msg = substituirVariaveis(d.texto, variaveis);
      if (msg) await fnEnviar(msg);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "imagem": case "video": case "audio": case "embed": {
      const url = substituirVariaveis(d.url, variaveis);
      const legenda = substituirVariaveis(d.legenda || "", variaveis);
      if (url) {
        await fnEnviar(legenda ? `${url}\n${legenda}` : url);
      }
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    // ═══ INPUTS (param fluxo até receber resposta) ═══
    case "input_texto":
    case "input_email":
    case "input_website":
    case "input_telefone":
    case "input_data":
    case "input_hora":
    case "input_arquivo":
    case "input_numero": {
      if (processarInput) {
        // Cliente acabou de responder
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }
      // Faz a pergunta
      const pergunta = substituirVariaveis(d.pergunta || d.texto || "", variaveis);
      if (pergunta) await fnEnviar(pergunta);
      return { aguardarInput: true };
    }

    case "input_avaliacao": {
      if (processarInput) {
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }
      const pergunta = substituirVariaveis(d.pergunta || "", variaveis);
      const max = d.max || 5;
      const escala = Array.from({ length: max }, (_, i) => i + 1).join(" | ");
      await fnEnviar(`${pergunta}\n\n[ ${escala} ]`);
      return { aguardarInput: true };
    }

    case "input_botao": {
      if (processarInput) {
        const botoes = d.botoes || [];
        const respLower = String(mensagemCliente).toLowerCase().trim();

        // Tenta match por número (1, 2, 3...)
        let idx = -1;
        const numMatch = parseInt(respLower);
        if (!isNaN(numMatch) && numMatch >= 1 && numMatch <= botoes.length) {
          idx = numMatch - 1;
        } else {
          // Tenta match por nome do botão
          idx = botoes.findIndex(b => respLower.includes(String(b).toLowerCase()));
        }

        // Salva variável (texto do botão)
        if (d.variavel) {
          variaveis[d.variavel] = idx >= 0 ? botoes[idx] : mensagemCliente;
        }

        return { proximoNoId: proximoNo(fluxo, no.id, idx >= 0 ? idx : 0)?.id || null };
      }
      const texto = substituirVariaveis(d.texto || "", variaveis);
      const listaBotoes = (d.botoes || []).filter(b => String(b).trim());
      const modoEnvio = d.modo_envio === "numerado" ? "numerado" : "interativo";

      // 🆕 v20: BOTÃO INTERATIVO nativo — só WABA. Web (sem fnEnviarBotoes) cai pra numerado.
      if (modoEnvio === "interativo" && ctx.canalTipo === "waba" && typeof ctx.fnEnviarBotoes === "function" && listaBotoes.length > 0) {
        try {
          await ctx.fnEnviarBotoes(texto, listaBotoes);
          return { aguardarInput: true };
        } catch (e) {
          console.error(`[input_botao] botão interativo falhou, caindo pra numerado:`, e.message);
          // segue pro fallback numerado abaixo
        }
      }

      // Fallback / modo numerado: lista de texto "1. opção"
      const botoesNumerados = listaBotoes.map((b, i) => `${i + 1}. ${b}`).join("\n");
      await fnEnviar(`${texto}\n\n${botoesNumerados}`);
      return { aguardarInput: true };
    }

    // 🆕 v20: META PIXEL / CONVERSIONS API — dispara evento de conversão pra Meta.
    // Só roda quando o fluxo PASSA por este bloco (manual). Telefone vai com hash SHA-256.
    // Saída 0 = Sucesso, Saída 1 = Erro.
    case "meta_capi": {
      const pixelId = substituirVariaveis(d.pixel_id || "", variaveis).trim();
      const token = substituirVariaveis(d.access_token || "", variaveis).trim();
      const apiVersion = d.api_version || "v21.0";
      const eventName = d.evento === "custom"
        ? (substituirVariaveis(d.evento_custom || "", variaveis).trim() || "CustomEvent")
        : (d.evento || "Lead");

      if (!pixelId || !token) {
        console.warn(`📈 [meta_capi] pixel_id ou access_token ausente — seguindo saída Erro`);
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }

      try {
        const sha256 = (v) => crypto.createHash("sha256").update(String(v).trim().toLowerCase()).digest("hex");
        const telLimpo = String(ctx.numero || "").replace(/\D/g, "");
        const user_data = {};
        if (telLimpo) user_data.ph = sha256(telLimpo); // E.164 sem "+", hasheado (exigência da Meta)

        const custom_data = {};
        const valorRaw = substituirVariaveis(String(d.valor || ""), variaveis).replace(",", ".").trim();
        const valorNum = parseFloat(valorRaw);
        if (!isNaN(valorNum)) { custom_data.value = valorNum; custom_data.currency = d.moeda || "BRL"; }

        const evento = {
          event_name: eventName,
          event_time: Math.floor(Date.now() / 1000),
          action_source: "business_messaging",
          messaging_channel: "whatsapp",
          user_data,
        };
        if (Object.keys(custom_data).length > 0) evento.custom_data = custom_data;

        const body = { data: [evento] };
        if (d.test_event_code) body.test_event_code = d.test_event_code;

        const resp = await fetch(`https://graph.facebook.com/${apiVersion}/${pixelId}/events?access_token=${encodeURIComponent(token)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const dataResp = await resp.json();
        if (dataResp.error) throw new Error(dataResp.error.message);

        console.log(`📈 [meta_capi] evento "${eventName}" enviado pro pixel ${pixelId} (events_received: ${dataResp.events_received ?? "?"})`);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null }; // Sucesso
      } catch (e) {
        console.error(`📈 [meta_capi] erro ao enviar evento:`, e.message);
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null }; // Erro
      }
    }

    case "input_cards": {
      if (processarInput) {
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        const cards = d.cards || [];
        const numMatch = parseInt(mensagemCliente);
        const idx = (!isNaN(numMatch) && numMatch >= 1 && numMatch <= cards.length) ? numMatch - 1 : 0;
        return { proximoNoId: proximoNo(fluxo, no.id, idx)?.id || null };
      }
      const cards = (d.cards || []).map((c, i) => `${i + 1}. *${c.titulo}*\n   ${c.descricao || ""}`).join("\n\n");
      await fnEnviar(cards);
      return { aguardarInput: true };
    }

    case "input_selecao_imagem": {
      if (processarInput) {
        if (d.variavel) variaveis[d.variavel] = mensagemCliente;
        const itens = d.itens || [];
        const numMatch = parseInt(mensagemCliente);
        const idx = (!isNaN(numMatch) && numMatch >= 1 && numMatch <= itens.length) ? numMatch - 1 : 0;
        return { proximoNoId: proximoNo(fluxo, no.id, idx)?.id || null };
      }
      const itens = (d.itens || []).map((it, i) => `${i + 1}. ${it.titulo || it.nome || "Opção"}`).join("\n");
      const pergunta = substituirVariaveis(d.pergunta || "Escolha:", variaveis);
      await fnEnviar(`${pergunta}\n\n${itens}`);
      return { aguardarInput: true };
    }

    // ═══ LÓGICA ═══
    case "condicao": {
      const passou = avaliarCondicao(d, variaveis);
      console.log(`🔀 [Condição] resultado=${passou}`);
      // Saída 0 = SIM (true), Saída 1 = NÃO/SENÃO (false)
      return { proximoNoId: proximoNo(fluxo, no.id, passou ? 0 : 1)?.id || null };
    }

    case "variavel": {
      if (!d.nome) {
        console.warn(`⚠️ [Variável] Bloco sem nome — pulando`);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }
      // 🆕 3 modos: texto literal, expressão (substitui {{var}}), código JS (executa)
      const modo = d.modo_valor || "texto";
      let valorFinal;

      if (modo === "codigo") {
        // Executa o JS e usa o RETURN como valor
        try {
          // 🆕 Usa substituicao SEGURA (JSON.stringify) — protege contra valores
          // sem aspas que quebrariam o parser, e variáveis indefinidas que
          // virariam {{nome}} literal no código.
          const codigoSubstituido = substituirVariaveisCodigo(d.valor || "", variaveis);

          // 🆕 COMPATIBILIDADE TYPEBOT — se o código é uma expressão simples
          // sem `return` (ex.: `String({{cep}}).replace(/\D/g, "")`), envolve
          // automaticamente em `return (...)`. No Typebot, a última expressão
          // é o valor retornado; aqui no Node precisamos do return explícito.
          // Se o usuário já escreveu `return`, deixa como está.
          let codigoFinal = codigoSubstituido;
          if (!/\breturn\b/.test(codigoFinal)) {
            codigoFinal = `return (${codigoFinal})`;
          }

          const setVariable = (nome, valor) => {
            if (nome) variaveis[String(nome)] = valor === null || valor === undefined ? "" : String(valor);
          };
          const getVariable = (nome) => variaveis[nome];
          const log = (...args) => console.log("📜 [Var-Code]", ...args);
          const sleep = (ms) => new Promise(r => setTimeout(r, ms));
          const fn = new Function(
            "variaveis", "setVariable", "getVariable", "fetch", "log", "sleep",
            `return (async () => { ${codigoFinal} })();`
          );
          valorFinal = await fn(variaveis, setVariable, getVariable, fetch, log, sleep);
          // Se retorno é objeto, vira JSON; senão, string
          if (typeof valorFinal === "object" && valorFinal !== null) {
            valorFinal = JSON.stringify(valorFinal);
          }
          valorFinal = String(valorFinal === undefined || valorFinal === null ? "" : valorFinal);
        } catch (e) {
          console.error(`❌ [Variável Code] Erro ao executar:`, e.message);
          // Se configurado, salva erro em outra variável
          if (d.salvar_erro_em) {
            variaveis[d.salvar_erro_em] = e.message || "Erro desconhecido";
          }
          valorFinal = ""; // Variável principal vira vazia em caso de erro
        }
      } else if (modo === "expressao") {
        // Substitui {{var}} no valor
        valorFinal = substituirVariaveis(d.valor || "", variaveis);
      } else {
        // Texto literal (padrão)
        valorFinal = d.valor || "";
      }

      variaveis[d.nome] = valorFinal;
      console.log(`📝 [Variável] ${d.nome} = "${String(valorFinal).slice(0, 80)}${String(valorFinal).length > 80 ? "..." : ""}" (modo: ${modo})`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "script": {
      const result = await executarScript(d.codigo, variaveis);
      if (!result.sucesso) {
        // 🆕 Log detalhado pra facilitar debug — mostra qual nó deu erro
        console.error(`❌ [Fluxo:script] Nó ${no.id} falhou: ${result.erro || "erro desconhecido"}`);
        console.error(`   Código:`, (d.codigo || "").slice(0, 200));
        console.error(`   Variáveis no momento:`, JSON.stringify(variaveis).slice(0, 300));

        // 🆕 Aplica etiqueta de erro pra atendente saber que parou aqui
        if (ctx?.workspaceId && ctx?.numero) {
          await aplicarEtiquetaErroFluxo(
            ctx.workspaceId, ctx.numero, ctx.canalId,
            `Erro no bloco script: ${result.erro || "desconhecido"}`
          );
        }
      } else {
        console.log(`✅ [Fluxo:script] Nó ${no.id} executou com sucesso`);
      }
      // Saída 0 = sucesso, Saída 1 = erro
      return { proximoNoId: proximoNo(fluxo, no.id, result.sucesso ? 0 : 1)?.id || null };
    }

    case "espera": {
      const segundos = parseInt(d.segundos) || 1;
      const ms = Math.min(segundos * 1000, 30000); // max 30s
      await new Promise(r => setTimeout(r, ms));
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "teste_ab": {
      const pctA = parseInt(d.percentual_a) || 50;
      const random = Math.random() * 100;
      const escolheuA = random < pctA;
      console.log(`🎲 [A/B] random=${random.toFixed(1)} → ${escolheuA ? "A" : "B"}`);
      return { proximoNoId: proximoNo(fluxo, no.id, escolheuA ? 0 : 1)?.id || null };
    }

    case "pular": case "retornar": {
      const alvo = fluxo.nos.find(n => n.id === d.alvo);
      return { proximoNoId: alvo?.id || null };
    }

    // ═══ INTEGRAÇÕES ═══
    case "webhook": case "http_request": {
      const result = await executarHttpRequest(d, variaveis);
      // 🆕 Etiqueta de erro se HTTP falhou e não tem saída de erro conectada
      if (!result.sucesso && ctx?.workspaceId && ctx?.numero) {
        await aplicarEtiquetaErroFluxo(
          ctx.workspaceId, ctx.numero, ctx.canalId,
          `Erro no HTTP request: ${result.erro || result.status || "desconhecido"}`
        );
      }
      // Saída 0 = sucesso (2xx), Saída 1 = erro
      return { proximoNoId: proximoNo(fluxo, no.id, result.sucesso ? 0 : 1)?.id || null };
    }

    case "openai": {
      const resposta = await executarOpenAI(d, variaveis, mensagemCliente);
      if (!resposta && ctx?.workspaceId && ctx?.numero) {
        // 🆕 OpenAI retornou vazio/erro
        await aplicarEtiquetaErroFluxo(
          ctx.workspaceId, ctx.numero, ctx.canalId,
          "Erro no bloco OpenAI (resposta vazia ou falha de API)"
        );
      }
      if (resposta && d.enviar_resposta !== false) await fnEnviar(resposta);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "claude_ai": {
      const resposta = await executarClaudeAI(d, variaveis, mensagemCliente);
      if (!resposta && ctx?.workspaceId && ctx?.numero) {
        // 🆕 Claude retornou vazio/erro
        await aplicarEtiquetaErroFluxo(
          ctx.workspaceId, ctx.numero, ctx.canalId,
          "Erro no bloco Claude AI (resposta vazia ou falha de API)"
        );
      }
      if (resposta && d.enviar_resposta !== false) await fnEnviar(resposta);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    case "redirecionar": {
      // Manda link pro cliente
      const url = substituirVariaveis(d.url || "", variaveis);
      if (url) await fnEnviar(`🔗 ${url}`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    // ═══ AÇÕES ESPECIAIS ═══
    case "finalizar": {
      // Finaliza o fluxo (atendimento continua, mas sem bot)
      const msg = substituirVariaveis(d.mensagem || "", variaveis);
      if (msg) await fnEnviar(msg);
      // Marca atendimento como bloqueado pra fluxo (não reabre o bot)
      return { parar: true };
    }

    case "transferir": {
      // 🆕 Dois modos:
      //   • equipe (padrão): joga o atendimento na fila escolhida — qualquer atendente da equipe pega
      //   • humano: atribui DIRETO pro atendente escolhido (atendimentos.atendente = email)
      const modo = d.modo || "equipe";
      const { workspaceId, numero } = ctx || {};
      const msg = substituirVariaveis(d.mensagem || "Transferindo pra um atendente humano...", variaveis);
      if (msg) await fnEnviar(msg);

      if (workspaceId && numero) {
        try {
          // Acha o atendimento ATIVO desse número no workspace
          const { data: atend } = await supabase.from("atendimentos")
            .select("id")
            .eq("workspace_id", workspaceId)
            .eq("numero", numero)
            .in("status", ["pendente", "aberto", "em_atendimento"])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();

          if (atend?.id) {
            const updates = { bloqueado_ia: true, bloqueado_fluxo: true, bloqueado_typebot: true };
            if (modo === "humano" && d.atendente_email) {
              // Atendente humano específico — atribui direto
              updates.atendente = d.atendente_email;
              updates.status = "em_atendimento";
              console.log(`👤 [transferir] atendimento ${atend.id} → atendente ${d.atendente_email}`);
            } else {
              // Equipe/fila — joga na fila, qualquer atendente da equipe pega
              if (d.fila) updates.fila = d.fila;
              updates.status = "pendente";
              console.log(`📋 [transferir] atendimento ${atend.id} → fila "${d.fila || '(sem fila)'}"`);
            }
            await supabase.from("atendimentos").update(updates).eq("id", atend.id);
          } else {
            console.warn(`⚠️ [transferir] nenhum atendimento ativo encontrado pra ${numero}`);
          }
        } catch (e) {
          console.error(`❌ [transferir] exception:`, e.message);
        }
      }

      return { parar: true };
    }

    // ═══ 💰 CRM — Enviar Venda — CRIA proposta no banco ═══
    // 🆕 v19: Cria a proposta DIRETO na tabela `proposta` a partir das variáveis
    // do fluxo, mapeadas conforme configurado no bloco (modo manual ou automático).
    // Antes (v18) só aplicava etiqueta — vendedor tinha que clicar "Finalizar Venda"
    // pra criar manualmente. Agora a proposta já fica salva quando o cliente
    // termina o fluxo.
    case "enviar_venda": {
      const { workspaceId, canalId, numero } = ctx || {};

      if (!workspaceId || !numero) {
        console.error("[enviar_venda] ctx incompleto:", ctx);
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null }; // saída 1 = Erro
      }

      try {
        // ─── 1. Whitelist de colunas (evita injeção de campos inválidos) ───
        // Esta lista DEVE espelhar o schema real da tabela `proposta`.
        const camposValidos = new Set([
          "data_proposta", "nome", "cpf", "data_nascimento", "nome_mae", "rg",
          "email", "endereco", "cep", "cidade", "estado",
          "telefone1", "telefone2", "telefone3", "vencimento", "forma_pagamento",
          "plano", "valor_plano", "data_agendamento", "periodo_instalacao",
          "vendedor", "status_venda", "data_instalacao", "data_cancelamento", "operadora",
        ]);

        // ─── 2. Montar objeto da proposta ───
        const proposta = {
          workspace_id: workspaceId,
          telefone1: numero,                                    // default: número do contato
          data_proposta: dataHojeSaoPauloISO(),                 // default: hoje em YYYY-MM-DD para o CRM
          status_venda: d.status_inicial || "aguardando",
        };

        const modoMap = d.modo_mapeamento || "automatico";

        if (modoMap === "manual") {
          // Modo manual: usa SÓ os campos que o user mapeou no editor
          const mapManual = d.mapeamento || {}; // { coluna: nome_variavel }
          for (const [coluna, varName] of Object.entries(mapManual)) {
            if (!camposValidos.has(coluna)) continue; // ignora coluna inválida
            if (!varName) continue;
            const valor = variaveis[varName];
            if (valor !== undefined && valor !== null && String(valor).trim() !== "") {
              proposta[coluna] = (coluna === "valor_plano")
                ? parseFloat(String(valor).replace(",", ".")) || null
                : String(valor);
            }
          }
        } else {
          // Modo automático: mapeia variáveis com mesmo nome da coluna, + aliases comuns
          const aliases = {
            cpf:        ["cpf", "cpf_limpo", "cpf_valido"],
            cep:        ["cep", "cep_limpo"],
            telefone1:  ["telefone", "telefone1", "fone", "celular", "whatsapp", "numero"],
            telefone2:  ["telefone2", "telefone_secundario"],
            nome:       ["nome", "nome_completo", "nome_cliente"],
            forma_pagamento: ["forma_pagamento", "pagamento", "pagamento_final"],
          };
          for (const coluna of camposValidos) {
            if (proposta[coluna] !== undefined) continue; // já tem default
            // Tenta nome igual ao da coluna primeiro
            const candidatos = [coluna, ...(aliases[coluna] || [])];
            for (const c of candidatos) {
              const v = variaveis[c];
              if (v !== undefined && v !== null && String(v).trim() !== "") {
                proposta[coluna] = (coluna === "valor_plano")
                  ? parseFloat(String(v).replace(",", ".")) || null
                  : String(v);
                break;
              }
            }
          }
        }

        // ─── 3. dados_customizados: variáveis que não bateram com nenhuma coluna ───
        // Útil pra debug/audit (atendente pode ver tudo que o cliente respondeu).
        const camposUsados = new Set(Object.keys(proposta));
        const extras = {};
        for (const [k, v] of Object.entries(variaveis)) {
          if (camposUsados.has(k)) continue;
          if (v === undefined || v === null || String(v).trim() === "") continue;
          extras[k] = String(v);
        }
        if (Object.keys(extras).length > 0) {
          proposta.dados_customizados = extras;
        }

        // ─── 3.5. 🆕 v20: Normaliza colunas de DATA pra DD/MM/AAAA ───
        // Suporta os formatos: DD/MM/AAAA, DDMMAAAA, DDMMYY, AAAA-MM-DD (ISO),
        // AAAAMMDD, datas com hífen/ponto/espaço. Logs detalhados pra debug.
        const colunasDeData = ["data_nascimento", "data_agendamento", "data_instalacao", "data_cancelamento"];
        for (const col of colunasDeData) {
          if (proposta[col]) {
            const antes = proposta[col];
            proposta[col] = normalizarDataBR(antes);
            if (antes !== proposta[col]) {
              console.log(`📅 [enviar_venda] ${col}: "${antes}" → "${proposta[col]}"`);
            }
          }
        }

        // ─── 3.6. Resolve vendedor integrado com atendimento/roleta ───
        // Regra:
        //   1) se o atendimento já tem atendente real, usa esse mesmo e-mail na proposta
        //   2) se ainda estiver sem atendente/BOT/Humano, sorteia pela roleta_config oficial
        //   3) se a roleta sortear, grava o mesmo vendedor em atendimentos.atendente e proposta.vendedor
        // data_proposta nunca vem do fluxo: sempre recebe a data real do cadastro no CRM.
        proposta.data_proposta = dataHojeSaoPauloISO();

        const vendedorResolvido = await resolverVendedorVendaPelaRoleta(workspaceId, canalId, numero, d, fluxo, no);
        if (vendedorResolvido.vendedor) {
          proposta.vendedor = vendedorResolvido.vendedor;
          console.log(`👤 [enviar_venda] vendedor="${vendedorResolvido.vendedor}" origem=${vendedorResolvido.origem} atendimento=${vendedorResolvido.atendimentoId || "-"}`);
        } else {
          console.log(`⚠️ [enviar_venda] proposta criada sem vendedor definido (origem=${vendedorResolvido.origem})`);
        }


        // ─── 4. INSERT na tabela proposta ───
        const { data: propCriada, error: errProp } = await supabase
          .from("proposta")
          .insert([proposta])
          .select("id")
          .single();

        if (errProp) throw new Error(`Supabase: ${errProp.message}`);

        const propostaId = propCriada?.id;
        console.log(`💰 [enviar_venda] proposta #${propostaId} criada (ws=${workspaceId}, campos=${Object.keys(proposta).length}, extras=${Object.keys(extras).length})`);

        // ─── 5. Aplica etiqueta no atendimento (sinaliza pro frontend) ───
        let etiquetaAplicada = false;
        if (d.aplicar_etiqueta !== false && d.etiqueta) {
          const nomeEtiqueta = String(d.etiqueta).trim();
          if (nomeEtiqueta) {
            const etiquetaId = await buscarOuCriarEtiqueta(
              workspaceId, nomeEtiqueta, "#16a34a", "💰"
            );
            if (etiquetaId) {
              etiquetaAplicada = await aplicarEtiquetaAtendimento(workspaceId, numero, etiquetaId);
              if (etiquetaAplicada) {
                console.log(`🏷️ [enviar_venda] etiqueta "${nomeEtiqueta}" aplicada`);
              }
            }
          }
        }

        // ─── 6. Envia mensagem ao cliente (com {{proposta_id}} disponível) ───
        variaveis.proposta_id = String(propostaId); // disponibiliza pro template
        const msgOk = substituirVariaveis(d.mensagem_sucesso || "", variaveis);
        if (msgOk) await fnEnviar(msgOk);

        console.log(`✅ [enviar_venda] OK pra ${numero} → proposta=${propostaId} etiqueta=${etiquetaAplicada}`);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null }; // saída 0 = Sucesso
      } catch (e) {
        console.error(`❌ [enviar_venda] exception:`, e.message, e.stack);
        // 🆕 Etiqueta automática de erro pra atendente intervir
        try {
          await aplicarEtiquetaErroFluxo(
            workspaceId, numero, canalId,
            `Erro ao criar proposta: ${e.message}`
          );
        } catch {}
        const msgErr = substituirVariaveis(d.mensagem_erro || "", variaveis);
        if (msgErr) {
          try { await fnEnviar(msgErr); } catch {}
        }
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null }; // saída 1 = Erro
      }
    }

    // ═══ 📨 GMAIL / SMTP — envia email via qualquer servidor SMTP ═══
    // 🆕 Funcional via nodemailer. Saídas: 0 = Enviado, 1 = Erro.
    case "gmail": {
      if (!nodemailer) {
        console.error("❌ [gmail] nodemailer não instalado. Rode: cd /root/wolf-whatsapp && npm install nodemailer");
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }
      try {
        const host = d.smtp_host || "smtp.gmail.com";
        const port = parseInt(d.smtp_port || 587, 10);
        const secure = !!d.smtp_secure;
        const user = d.smtp_user;
        const pass = d.smtp_pass;
        if (!user || !pass) {
          console.error("❌ [gmail] smtp_user/smtp_pass faltando");
          return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
        }

        const para = substituirVariaveis(d.para || "", variaveis).trim();
        const assunto = substituirVariaveis(d.assunto || "", variaveis);
        const corpo = substituirVariaveis(d.corpo || "", variaveis);
        if (!para) {
          console.error("❌ [gmail] destinatário (Para) vazio após substituição de variáveis");
          return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
        }

        const transporter = nodemailer.createTransport({
          host, port, secure,
          auth: { user, pass },
        });

        const fromName = d.from_name ? `${d.from_name} <${user}>` : user;
        const ehHtml = /<\/?[a-z][\s\S]*>/i.test(corpo); // detecta HTML automaticamente
        const info = await transporter.sendMail({
          from: fromName,
          to: para,
          subject: assunto || "(sem assunto)",
          [ehHtml ? "html" : "text"]: corpo,
        });
        console.log(`📨 [gmail] enviado pra ${para} (messageId=${info.messageId})`);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null }; // saída 0 = Enviado
      } catch (e) {
        console.error(`❌ [gmail] falha SMTP:`, e.message);
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null }; // saída 1 = Erro
      }
    }

    // ═══ 📊 GOOGLE SHEETS — via Apps Script Webhook (sem OAuth) ═══
    // 🆕 O usuário publica um Apps Script Web App que aceita POST. Backend só faz
    //    fetch pro webhook_url passando { acao, aba, dados }. Saídas: 0 = Sucesso, 1 = Erro.
    case "google_sheets": {
      try {
        const webhookUrl = (d.webhook_url || "").trim();
        if (!webhookUrl) {
          console.error("❌ [google_sheets] webhook_url vazia");
          return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
        }
        if (!/^https:\/\/script\.google\.com\//.test(webhookUrl)) {
          console.warn(`⚠️ [google_sheets] webhook_url não parece ser Apps Script: ${webhookUrl}`);
        }

        const dadosStr = substituirVariaveis(d.dados || "", variaveis);
        const payload = {
          acao: d.acao || "append",
          aba: d.aba || "",
          dados: dadosStr,
        };

        const resp = await fetch(webhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          redirect: "follow",
        });
        const texto = await resp.text();
        let json = null;
        try { json = JSON.parse(texto); } catch { /* mantém texto */ }

        if (!resp.ok || (json && json.ok === false)) {
          console.error(`❌ [google_sheets] falha: HTTP ${resp.status} ${json?.erro || texto.slice(0, 200)}`);
          return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
        }

        // Salva resposta numa variável se configurado
        if (d.variavel_resposta) {
          variaveis[d.variavel_resposta] = json || texto;
        }
        console.log(`📊 [google_sheets] ${payload.acao} OK (aba=${payload.aba || "default"})`);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      } catch (e) {
        console.error(`❌ [google_sheets] exception:`, e.message);
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }
    }

    // ═══ NÃO IMPLEMENTADOS (avisa nos logs, segue) ═══
    case "input_pagamento": {
      console.warn(`⚠️ [Fluxo] Bloco "${no.tipo}" ainda não implementado — pulando`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    // 🆕 v19: bloco "Aplicar Etiqueta" — usa em qualquer ponto do fluxo
    case "etiqueta": {
      const { workspaceId, numero } = ctx || {};
      if (!workspaceId || !numero) {
        console.error("[etiqueta] ctx incompleto:", ctx);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }
      try {
        const nome = String(d.nome || "").trim();
        if (!nome) {
          console.warn(`⚠️ [etiqueta] Nó ${no.id} sem nome — pulando`);
          return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
        }
        if (d.acao === "remover") {
          // Remove a etiqueta do atendimento ATIVO se estiver aplicada
          const { data: et } = await supabase.from("etiquetas")
            .select("id")
            .eq("workspace_id", workspaceId)
            .eq("nome", nome)
            .maybeSingle();
          if (et?.id) {
            const { data: atend } = await supabase.from("atendimentos")
              .select("id")
              .eq("workspace_id", workspaceId)
              .eq("numero", numero)
              .in("status", ["pendente", "aberto", "em_atendimento"])
              .order("created_at", { ascending: false })
              .limit(1)
              .maybeSingle();
            if (atend?.id) {
              await supabase.from("atendimento_etiquetas").delete()
                .eq("atendimento_id", atend.id)
                .eq("etiqueta_id", et.id);
              console.log(`🗑️ [etiqueta] removida "${nome}" do atendimento ${atend.id}`);
            }
          }
        } else {
          // Aplica (cria se não existir)
          const cor = d.cor || "#3b82f6";
          const icone = d.icone || "🏷️";
          const etiquetaId = await buscarOuCriarEtiqueta(workspaceId, nome, cor, icone);
          if (etiquetaId) {
            const ok = await aplicarEtiquetaAtendimento(workspaceId, numero, etiquetaId);
            if (ok) console.log(`🏷️ [etiqueta] "${nome}" aplicada no atendimento de ${numero}`);
          }
        }
      } catch (e) {
        console.error(`❌ [etiqueta] exception:`, e.message);
      }
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    default: {
      console.log(`❓ [Fluxo] Tipo desconhecido: ${no.tipo} — pulando`);
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }
  }
}


// ─── CRIAÇÃO DE SESSÃO WEBJS ──────────────────────────────────────────────────


  Object.assign(ctx, {
    substituirVariaveis,
    substituirVariaveisCodigo,
    avaliarCondicao,
    avaliarCondicaoSimples,
    validarInput,
    buscarSessaoFluxo,
    salvarSessaoFluxo,
    finalizarSessaoFluxo,
    persistirVariaveis,
    carregarVariaveis,
    proximoNo,
    executarHttpRequest,
    executarOpenAI,
    executarClaudeAI,
    executarScript,
    executarFluxo,
    buscarOuCriarEtiqueta,
    aplicarEtiquetaAtendimento,
    aplicarEtiquetaErroFluxo,
    normalizarDataBR,
    processarNo
  });
  return ctx;
};
