module.exports = function carregar_fluxos(ctx) {
  let {
    crypto,
    nodemailer,
    express,
    app,
    supabase,
    dataHojeSaoPauloISO,
    resolverVendedorVendaPelaRoleta,
    MAX_NOS_POR_EXECUCAO,
    SESSAO_TTL_HORAS
  } = ctx;

const { coletarVariaveisProduzidasPorOutrosBlocos } = require("../shared/fluxo-validator");

const CACHE_MODULO_VENDEDOR_IA = new Map();
const ADMIN_WOLF_EMAIL = "robert.dias@live.com";

async function workspacePossuiVendedorIA(workspaceId) {
  const chave = String(workspaceId || "").trim();
  if (!chave) return false;
  const agora = Date.now();
  const cache = CACHE_MODULO_VENDEDOR_IA.get(chave);
  if (cache && agora - cache.em < 60000) return cache.ativo;
  try {
    const { data: workspace, error: erroWorkspace } = await supabase.from("workspaces").select("owner_email").eq("username", chave).maybeSingle();
    if (erroWorkspace) throw erroWorkspace;
    const ownerEmail = String(workspace?.owner_email || "").trim().toLowerCase();
    if (ownerEmail === ADMIN_WOLF_EMAIL) {
      CACHE_MODULO_VENDEDOR_IA.set(chave, { ativo: true, em: agora });
      return true;
    }
    if (!ownerEmail) {
      CACHE_MODULO_VENDEDOR_IA.set(chave, { ativo: false, em: agora });
      return false;
    }
    const { data: cadastro, error: erroCadastro } = await supabase.from("cadastros").select("modulo_vendedor_ia").eq("email", ownerEmail).maybeSingle();
    if (erroCadastro) throw erroCadastro;
    const ativo = cadastro?.modulo_vendedor_ia === true;
    CACHE_MODULO_VENDEDOR_IA.set(chave, { ativo, em: agora });
    return ativo;
  } catch (erro) {
    console.error(`[Vendedor IA] falha ao validar módulo do workspace ${chave}; permitindo por segurança:`, erro.message);
    return true;
  }
}

function substituirVariaveis(texto, variaveis) {
  if (!texto) return "";
  if (typeof texto !== "string") texto = String(texto);
  return texto.replace(/\{\{(\w+)\}\}/g, (match, nome) => {
    if (variaveis[nome] !== undefined && variaveis[nome] !== null) return String(variaveis[nome]);
    // Variáveis especiais (sempre disponíveis)
    if (nome === "data") return new Date().toISOString().slice(0, 10);
    if (nome === "hora") return new Date().toTimeString().slice(0, 5);
    // Nunca deixa o placeholder técnico {{nome}} vazar pra mensagem do
    // cliente — fica só o aviso no log pra quem configurou o fluxo corrigir.
    console.warn(`[substituirVariaveis] variável "${nome}" não encontrada; removendo placeholder da mensagem`);
    return "";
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
      .eq("workspace_id", workspaceId).eq("canal_id", canalId).eq("numero", numero)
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
        nome && !nome.startsWith("__") && !["data", "hora", "numero", "mensagem"].includes(nome) && valor !== undefined && valor !== null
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


const agrupamentosFluxoIA = new Map();

async function agruparMensagemFluxoIA(chave, mensagem, esperaMs) {
  const atual = agrupamentosFluxoIA.get(chave) || { versao: 0, mensagens: [] };
  atual.versao += 1;
  atual.mensagens.push(String(mensagem || "").trim());
  agrupamentosFluxoIA.set(chave, atual);
  const minhaVersao = atual.versao;
  await new Promise(resolve => setTimeout(resolve, esperaMs));
  const final = agrupamentosFluxoIA.get(chave);
  if (!final || final.versao !== minhaVersao) return null;
  agrupamentosFluxoIA.delete(chave);
  return final.mensagens.filter(Boolean).join("\n");
}
function validarValorFluxoIA(tipo, valor) {
  const texto = String(valor ?? "").trim();
  if (!texto) return false;
  switch (tipo) {
    case "nome":
      return !/^\d+$/.test(texto) && (texto.match(/[A-Za-z]/g) || []).length >= 2;
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(texto);
    case "cpf":
      return texto.replace(/\D/g, "").length === 11;
    case "cep":
      return texto.replace(/\D/g, "").length === 8;
    case "telefone":
      return texto.replace(/\D/g, "").length >= 10;
    case "numero":
      return /^-?\d+(?:[.,]\d+)?$/.test(texto);
    case "data":
      return /^(\d{2}[\/.-]\d{2}[\/.-]\d{2,4}|\d{4}-\d{2}-\d{2})$/.test(texto);
    default:
      return texto.length >= 2;
  }
}

function normalizarValorFluxoIA(tipo, valor) {
  const texto = String(valor ?? "").trim();
  if (tipo === "cep" || tipo === "cpf") return texto.replace(/\D/g, "");
  return texto;
}

function normalizarComparacaoFluxoIA(tipo, valor) {
  const texto = String(valor ?? "").trim();
  if (tipo === "cpf" || tipo === "cep" || tipo === "telefone") return texto.replace(/\D/g, "");
  return texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

function extrairJsonFluxoIA(texto) {
  const limpo = String(texto || "").trim();
  try { return JSON.parse(limpo); } catch {}
  const inicio = limpo.indexOf("{");
  const fim = limpo.lastIndexOf("}");
  if (inicio >= 0 && fim > inicio) {
    try { return JSON.parse(limpo.slice(inicio, fim + 1)); } catch {}
  }
  return null;
}

function clienteConfirmouResumoFluxoIA(texto) {
  const normalizado = String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!normalizado) return false;

  // Nao avanca se a mesma mensagem indicar correcao, negacao ou ressalva.
  if (/\b(nao|incorreto|errado|corrigir|correcao|ajustar|alterar|trocar|mas|porem)\b/.test(normalizado)) return false;

  return /^(sim|confirmo|confirmado|correto|certo|ok|okay|beleza|perfeito)(\b|[.! ,])/i.test(normalizado)
    || /\b(esta correto|esta certo|esta tudo correto|esta tudo certo|ta correto|ta certo|tudo certo|isso mesmo|pode seguir|pode continuar|pode finalizar|ja confirmei|confirmo sim|certo sim|correto sim)\b/.test(normalizado);
}

function inferirTipoCampoFluxoIA(campo) {
  const configurado = String(campo?.tipo || "texto").trim().toLowerCase();
  const nome = String(campo?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const label = normalizarComparacaoFluxoIA("texto", campo?.label || "");

  // Campos criticos sao reconhecidos pelo significado, mesmo quando o editor
  // antigo os salvou como Texto. Assim CPF nunca depende da interpretacao da IA.
  if (/(^|_)cpf($|_)/.test(nome) || /\bcpf\b/.test(label)) return "cpf";
  if (/(^|_)cep($|_)/.test(nome) || /\bcep\b/.test(label)) return "cep";
  if (/data.*nascimento|nascimento.*data/.test(nome) || /data.*nascimento/.test(label)) return "data";
  return configurado || "texto";
}

async function executarFluxoPorIA(dados, variaveis, mensagemUsuario, estadoAtual = {}) {
  if (!dados.apiKey) return { erro: "API Key nao configurada" };
  const campos = (Array.isArray(dados.variaveis) ? dados.variaveis : [])
    .map(campo => ({
      nome: String(campo?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      label: String(campo?.label || campo?.nome || "").trim(),
      tipo: inferirTipoCampoFluxoIA(campo),
      obrigatoria: campo?.obrigatoria !== false,
      diferenteDe: String(campo?.diferente_de || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_"),
    }))
    .filter(campo => campo.nome);
  if (!campos.length) return { erro: "Nenhuma variavel configurada" };

  // Os valores coletados pela IA ficam separados das variaveis internas do motor.
  // Isto e essencial para nomes reservados como "numero": no motor, variaveis.numero
  // e o telefone do contato; no bloco Fluxo por IA, "numero" pode ser o numero da casa.
  const valoresColetadosEstado = estadoAtual.valores_coletados && typeof estadoAtual.valores_coletados === "object"
    ? estadoAtual.valores_coletados
    : {};
  const consultasConfiguradas = normalizarConsultasFluxoIA(dados);
  const entradasConsultaNegativas = new Map();
  for (const consulta of consultasConfiguradas) {
    const anterior = estadoAtual?.consultas?.[consulta.id];
    if (anterior?.sucesso === true && resultadoIndicaIndisponibilidade(anterior.resultado)) {
      entradasConsultaNegativas.set(consulta.variavelGatilho, String(anterior.valor || "").trim());
      delete variaveis[consulta.variavelGatilho];
      delete valoresColetadosEstado[consulta.variavelGatilho];
    }
  }

  const valoresAtuais = {};
  for (const campo of campos) {
    const existeNoEstado = Object.prototype.hasOwnProperty.call(valoresColetadosEstado, campo.nome);
    const valor = existeNoEstado
      ? valoresColetadosEstado[campo.nome]
      : (campo.nome === "numero" ? undefined : variaveis[campo.nome]);
    const entradaNegativa = entradasConsultaNegativas.get(campo.nome);
    const valorNormalizado = normalizarValorFluxoIA(campo.tipo, valor);
    if (entradaNegativa && String(valorNormalizado) === entradaNegativa) continue;
    if (validarValorFluxoIA(campo.tipo, valor)) valoresAtuais[campo.nome] = valorNormalizado;
  }
  const camposPendentesAtuais = campos
    .filter(campo => campo.obrigatoria && !validarValorFluxoIA(campo.tipo, valoresAtuais[campo.nome]))
    .map(campo => campo.label || campo.nome);

  // CPF e comparacoes criticas nao dependem da interpretacao do modelo.
  // Quando ha um unico campo CPF pendente e a mensagem contem 11 digitos,
  // o backend captura e compara os numeros exatos.
  const dadosDeterministicos = {};
  const validacoesDeterministicas = [];
  const digitosMensagem = String(mensagemUsuario || "").replace(/\D/g, "");
  const camposCpfPendentes = campos.filter(campo => campo.tipo === "cpf" && !validarValorFluxoIA("cpf", valoresAtuais[campo.nome]));
  if (camposCpfPendentes.length === 1 && digitosMensagem.length === 11) {
    const campoCpf = camposCpfPendentes[0];
    const referencia = campoCpf.diferenteDe
      ? (valoresColetadosEstado[campoCpf.diferenteDe] ?? variaveis[campoCpf.diferenteDe])
      : undefined;
    const novoNormalizado = normalizarComparacaoFluxoIA("cpf", digitosMensagem);
    const anteriorNormalizado = normalizarComparacaoFluxoIA("cpf", referencia);
    const igualAoAnterior = Boolean(campoCpf.diferenteDe && anteriorNormalizado && novoNormalizado === anteriorNormalizado);
    validacoesDeterministicas.push({
      campo: campoCpf.nome,
      diferente_de: campoCpf.diferenteDe || null,
      resultado: igualAoAnterior ? "IGUAL" : "DIFERENTE",
    });
    if (!igualAoAnterior) dadosDeterministicos[campoCpf.nome] = novoNormalizado;
  }

  const camposDataPendentes = campos.filter(campo => campo.tipo === "data" && !validarValorFluxoIA("data", valoresAtuais[campo.nome]));
  const dataEncontrada = String(mensagemUsuario || "").match(/\b(?:\d{2}[\/.-]\d{2}[\/.-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/)?.[0];
  if (camposDataPendentes.length === 1 && dataEncontrada && validarValorFluxoIA("data", dataEncontrada)) {
    const campoData = camposDataPendentes[0];
    dadosDeterministicos[campoData.nome] = normalizarValorFluxoIA("data", dataEncontrada);
    validacoesDeterministicas.push({ campo: campoData.nome, resultado: "VALIDO" });
  }

  const historico = Array.isArray(estadoAtual.historico) ? estadoAtual.historico.slice(-16) : [];

  // Captura RG quando a ultima mensagem realmente enviada pediu RG.
  const ultimaRespostaAssistente = [...historico].reverse().find(item => item?.role === "assistant");
  const jsonUltimaResposta = extrairJsonFluxoIA(ultimaRespostaAssistente?.content);
  const textoUltimaResposta = normalizarComparacaoFluxoIA(
    "texto",
    jsonUltimaResposta?.mensagem || ultimaRespostaAssistente?.content || ""
  );
  const campoRgPendente = campos.find(campo =>
    !validarValorFluxoIA(campo.tipo, valoresAtuais[campo.nome])
    && /(^|_)rg($|_)/.test(campo.nome)
  );
  const rgMensagem = String(mensagemUsuario || "").trim().replace(/[^0-9a-zA-Z.-]/g, "");
  if (campoRgPendente && /\brg\b/.test(textoUltimaResposta) && /^[0-9A-Za-z.-]{4,20}$/.test(rgMensagem)) {
    dadosDeterministicos[campoRgPendente.nome] = rgMensagem;
    validacoesDeterministicas.push({ campo: campoRgPendente.nome, resultado: "VALIDO" });
  }

  const prompt = [
    substituirVariaveis(dados.prompt || "Voce coleta dados para um atendimento comercial.", variaveis),
    "",
    "[REGRAS OBRIGATORIAS DO FLUXO]",
    "A identidade, o tom de voz, a personalidade, as informacoes comerciais e a forma de conversar definidos no PROMPT PRINCIPAL acima sao prioridade absoluta em toda resposta ao cliente.",
    "Fale sempre como a pessoa ou atendente definida no prompt principal. A resposta deve parecer uma conversa humana normal, nunca uma resposta de formulario ou de chatbot engessado.",
    "Nunca mencione configuracao, prompt, sistema, fluxo, bloco, variavel, campo cadastrado, regra interna, banco de dados ou qualquer mecanismo tecnico.",
    "Nunca use frases como 'conforme a configuracao', 'segundo o sistema', 'os dias cadastrados' ou equivalentes.",
    "Quando o cliente fizer uma pergunta, responda com naturalidade usando apenas as informacoes do prompt principal, do historico e dos dados validos ja coletados.",
    "Se a resposta exata nao estiver no prompt principal, no historico ou nos dados disponiveis, nao invente. Diga de forma humana que vai confirmar ou que a equipe pode confirmar, seguindo o comportamento definido no prompt principal, e depois retome o atendimento sem soar repetitivo.",
    "Responda a duvida e retome o assunto principal na mesma mensagem de forma fluida, sem colar uma resposta robotica com uma pergunta desconectada no final.",
    "Converse naturalmente e colete os campos abaixo, um por vez quando fizer sentido.",
    JSON.stringify(campos),
    "Dados validos ja coletados: " + JSON.stringify(valoresAtuais),
    "Campos obrigatorios que ainda faltam: " + JSON.stringify(camposPendentesAtuais),
    "Validacoes deterministicas feitas pelo backend: " + JSON.stringify(validacoesDeterministicas),
    "As validacoes deterministicas sao fatos. Resultados DIFERENTE ou VALIDO devem ser aceitos. Nunca diga que um valor aceito e igual, invalido ou ainda esta faltando. Se o resultado for IGUAL, solicite outro valor.",
    "Os dados validos ja coletados sao a fonte oficial. Nunca volte a pedi-los, mesmo que mensagens antigas do historico tenham dito que eram invalidos.",
    "Enquanto existir qualquer campo obrigatorio faltando, NUNCA mostre o resumo final, NUNCA pergunte se esta tudo correto e NUNCA encerre ou transfira o atendimento.",
    "Se o cliente tentar confirmar enquanto ainda falta algum campo, responda com naturalidade e peca somente o primeiro campo faltante. Nesse caso cliente_confirmou deve ser false.",
    "Resultados de consultas automaticas ja realizadas: " + JSON.stringify(estadoAtual.contexto_consultas || {}),
    "O sistema esta aguardando confirmacao do resumo: " + (estadoAtual.aguardando_confirmacao === true ? "SIM" : "NAO"),
    "O cliente pode responder um campo diferente do que foi perguntado. Classifique pelo significado e salve na variavel correta, independentemente da ordem.",
    "Exemplo: se pediu CPF e recebeu data de nascimento, salve em data_nascimento se configurada e depois volte a pedir o CPF.",
    "Nunca grave uma resposta apenas porque ela veio depois de uma pergunta. Primeiro confira se o valor combina com o tipo e significado da variavel.",
    "Se o cliente fizer uma pergunta ou apresentar uma duvida, responda primeiro de forma util usando as informacoes do prompt comercial e depois retome naturalmente a pergunta do dado que ainda falta.",
    "Pergunta, duvida ou pedido de explicacao NAO e valor de variavel. Nesses casos, devolva dados como objeto vazio, a menos que a mesma mensagem tambem contenha um valor real e identificavel.",
    "Nunca trate frases como 'quais dias tem?', 'por que precisa?', 'como funciona?' ou perguntas semelhantes como dado invalido. Responda a pergunta e mantenha a coleta aberta.",
    "Se o cliente apresentar uma objecao, responda conforme o prompt comercial, faca o contorno de objecao e depois volte com naturalidade ao dado pendente.",
    "cliente_recusou deve permanecer false durante duvidas e objecoes recuperaveis. So marque true quando houver recusa explicita em continuar ou fornecer os dados.",
    "O cliente pode dividir uma resposta em varias mensagens. Nao transforme opcao numerica ou trecho incompleto em nome.",
    "Nunca invente. Se um valor estiver estranho, pergunte novamente.",
    "Quando houver resultado de consulta automatica, interprete-o em linguagem simples e siga o atendimento conforme o prompt. Nunca mostre codigo, URL, cabecalhos ou chaves ao cliente.",
    "Disponibilidade, cobertura, aprovacao ou qualquer outro resultado que dependa de consulta automatica so pode ser afirmado quando existir um resultado bem-sucedido no contexto. O resultado da consulta e um fato soberano: nunca o contradiga e nunca invente um resultado.",
    "Responda SOMENTE JSON valido neste formato:",
    '{"mensagem":"texto para o cliente","dados":{"variavel":"valor"},"cliente_confirmou":false,"cliente_recusou":false}',
    "cliente_recusou so pode ser true quando o cliente disser claramente que nao quer continuar, nao quer fornecer os dados ou deseja desistir.",
    "cliente_confirmou so pode ser true se o sistema informar que aguardava confirmacao e o cliente confirmou os dados.",
  ].join("\n");

  const { default: OpenAI } = await import("openai");
  const openai = new OpenAI({ apiKey: dados.apiKey });
  const mensagens = [
    { role: "system", content: prompt },
    ...historico,
    { role: "user", content: String(mensagemUsuario || "Inicie a coleta de dados.") },
  ];
  const response = await openai.chat.completions.create({
    model: dados.modelo || "gpt-4o-mini",
    messages: mensagens,
    response_format: { type: "json_object" },
    max_tokens: 700,
  });
  const bruto = response.choices[0].message.content || "";
  const json = extrairJsonFluxoIA(bruto);
  if (!json || typeof json !== "object") return { erro: "A IA nao retornou dados estruturados" };

  const aceitos = {};
  const invalidos = [];
  const recebidosIA = json.dados && typeof json.dados === "object" ? json.dados : {};
  const recebidos = { ...recebidosIA, ...dadosDeterministicos };
  const digitosDaMensagemAtual = String(mensagemUsuario || "").replace(/\D/g, "");
  for (const campo of campos) {
    if (!(campo.nome in recebidos)) continue;
    const entradaNegativa = entradasConsultaNegativas.get(campo.nome);
    const recebidoNormalizado = normalizarValorFluxoIA(campo.tipo, recebidos[campo.nome]);
    // A IA nao pode recuperar do historico um CEP ja reprovado. Para tentar
    // novamente, o valor precisa estar escrito ou transcrito na mensagem atual.
    if (entradaNegativa && String(recebidoNormalizado) === entradaNegativa
      && !digitosDaMensagemAtual.includes(entradaNegativa.replace(/\D/g, ""))) {
      continue;
    }
    if (!validarValorFluxoIA(campo.tipo, recebidos[campo.nome])) {
      // A IA costuma repetir campos ja salvos como string vazia. Um vazio novo
      // nunca invalida nem apaga um valor que o backend ja validou.
      if (validarValorFluxoIA(campo.tipo, valoresAtuais[campo.nome])) continue;
      invalidos.push(campo.label || campo.nome);
      continue;
    }
    const valorNormalizado = normalizarValorFluxoIA(campo.tipo, recebidos[campo.nome]);
    if (campo.diferenteDe) {
      const referencia = valoresColetadosEstado[campo.diferenteDe] ?? variaveis[campo.diferenteDe];
      const igual = normalizarComparacaoFluxoIA(campo.tipo, valorNormalizado)
        === normalizarComparacaoFluxoIA(campo.tipo, referencia);
      if (referencia !== undefined && referencia !== null && String(referencia).trim() && igual) {
        invalidos.push((campo.label || campo.nome) + " deve ser diferente de " + campo.diferenteDe);
        continue;
      }
    }
    aceitos[campo.nome] = valorNormalizado;
  }

  const consolidados = { ...valoresAtuais, ...aceitos };
  const faltantes = campos
    .filter(campo => campo.obrigatoria && !validarValorFluxoIA(campo.tipo, consolidados[campo.nome]))
    .map(campo => campo.label || campo.nome);

  historico.push({ role: "user", content: String(mensagemUsuario || "Inicie a coleta de dados.") });
  historico.push({ role: "assistant", content: JSON.stringify(json) });

  let mensagemOriginal = String(json.mensagem || "").trim();
  const validacaoAceita = validacoesDeterministicas.find(item => ["DIFERENTE", "VALIDO"].includes(item.resultado) && aceitos[item.campo]);
  if (validacaoAceita) {
    const campoAceito = campos.find(campo => campo.nome === validacaoAceita.campo);
    const proximoCampo = faltantes[0];
    mensagemOriginal = proximoCampo
      ? ("Perfeito, " + (campoAceito?.label || validacaoAceita.campo) + " foi validado. Agora me informe " + proximoCampo + ", por favor. 😊")
      : ("Perfeito, " + (campoAceito?.label || validacaoAceita.campo) + " foi validado. 😊");
  }
  const tentouFinalizarComPendencia = faltantes.length > 0 && (
    json.cliente_confirmou === true ||
    /esta tudo correto|está tudo correto|vou encaminhar|prontinho|conferir seus dados|resumo dos dados/i.test(mensagemOriginal)
  );
  let mensagemSegura = tentouFinalizarComPendencia
    ? ("Antes de concluir, ficou faltando so " + faltantes[0] + ". Pode me enviar, por favor? 😊")
    : mensagemOriginal;

  // Perguntas e duvidas nao mudam a etapa. A IA responde, mas o backend
  // remove pedidos de campos errados e retoma o primeiro campo pendente.
  const textoUsuarioNormalizado = normalizarComparacaoFluxoIA("texto", mensagemUsuario);
  const usuarioFezPergunta = /[?]/.test(String(mensagemUsuario || ""))
    || /^(como|qual|quais|por que|porque|posso|pode|voce|vc|quando|onde|se eu|tem|vai|e se)\b/.test(textoUsuarioNormalizado);
  if (usuarioFezPergunta && faltantes.length > 0 && !Object.keys(aceitos).length) {
    const aliasesCampos = campos.flatMap(campo => {
      const nome = normalizarComparacaoFluxoIA("texto", campo.nome).replace(/_/g, " ");
      const label = normalizarComparacaoFluxoIA("texto", campo.label || campo.nome);
      const aliases = [nome, label];
      if (/(^| )rg($| )/.test(nome) || /(^| )rg($| )/.test(label)) aliases.push("rg");
      if (nome.includes("cpf") || label.includes("cpf")) aliases.push("cpf");
      if (nome.includes("cep") || label.includes("cep")) aliases.push("cep");
      return aliases.filter(Boolean);
    });
    const partes = String(mensagemSegura || "").split(/\n{2,}|(?<=[.!?])\s+(?=[A-ZÁÀÂÃÉÊÍÓÔÕÚÇ])/u);
    const respostaSemPedidoErrado = partes.filter(parte => {
      const normalizada = normalizarComparacaoFluxoIA("texto", parte);
      const parecePedido = /(me informa|me informe|me envia|me envie|me passa|me passe|preciso d|so preciso|podemos continuar|para continuar|vamos continuar)/.test(normalizada);
      const citaCampo = aliasesCampos.some(alias => alias.length >= 2 && normalizada.includes(alias));
      return !(parecePedido && citaCampo);
    }).join("\n\n").trim();
    const campoPendente = String(faltantes[0])
      .replace(/\s+d[oa]\s+cliente\b/gi, "")
      .trim();
    const retomada = "Para continuarmos de onde paramos, me informe " + campoPendente + ", por favor. 😊";
    mensagemSegura = respostaSemPedidoErrado ? respostaSemPedidoErrado + "\n\n" + retomada : retomada;
  }

  // Guarda exatamente a mensagem realmente entregue ao cliente.
  if (historico.length && historico[historico.length - 1]?.role === "assistant") {
    historico[historico.length - 1] = {
      role: "assistant",
      content: JSON.stringify({
        mensagem: mensagemSegura,
        dados: aceitos,
        cliente_confirmou: json.cliente_confirmou === true,
        cliente_recusou: json.cliente_recusou === true,
      }),
    };
  }

  return {
    mensagem: mensagemSegura,
    dados: aceitos,
    consolidados,
    faltantes,
    invalidos,
    clienteConfirmou: estadoAtual.aguardando_confirmacao === true && json.cliente_confirmou === true,
    clienteRecusou: json.cliente_recusou === true,
    historico: historico.slice(-16),
  };
}

async function gerarContornoObjecaoFluxoIA(dados, variaveis, mensagemCliente, estadoAtual, tentativa, limite) {
  try {
    const promptPrincipal = substituirVariaveis(
      dados.prompt || "Voce e um vendedor consultivo e humano.",
      variaveis
    );
    const historico = (Array.isArray(estadoAtual?.historico) ? estadoAtual.historico : [])
      .slice(-10)
      .map(item => {
        if (item?.role !== "assistant") return item;
        const json = extrairJsonFluxoIA(item.content);
        return { role: "assistant", content: String(json?.mensagem || item.content || "") };
      });
    const limiteTexto = limite > 0 ? String(limite) : "sem limite automatico";
    const instrucao = [
      promptPrincipal,
      "",
      "[CONTORNO DE OBJECAO OBRIGATORIO]",
      "O cliente acabou de demonstrar que quer desistir, mas o limite de tentativas ainda NAO foi atingido.",
      "Voce continua sendo o vendedor definido no prompt principal. Nao aceite a desistência imediatamente.",
      "Responda de forma humana, curta e persuasiva. Acolha a fala, descubra ou trate o motivo real e tente recuperar o interesse.",
      "Use as informacoes comerciais do prompt e da conversa. Nao invente desconto, cobertura, prazo ou beneficio.",
      "Nao se despeça, nao encerre, nao agradeca pelo tempo e nao diga que estara disponivel caso mude de ideia.",
      "Nao volte diretamente a pedir CPF ou outro dado cadastral. Primeiro recupere o interesse com uma pergunta comercial natural.",
      "Esta e a tentativa de contorno " + tentativa + " de " + limiteTexto + ".",
      "Retorne somente a mensagem que sera enviada ao cliente, sem JSON e sem explicacoes tecnicas.",
    ].join("\n");

    const { default: OpenAI } = await import("openai");
    const openai = new OpenAI({ apiKey: dados.apiKey });
    const response = await openai.chat.completions.create({
      model: dados.modelo || "gpt-4o-mini",
      messages: [
        { role: "system", content: instrucao },
        ...historico,
        { role: "user", content: String(mensagemCliente || "Nao quero continuar.") },
      ],
      max_tokens: 280,
      temperature: 0.7,
    });
    return String(response.choices?.[0]?.message?.content || "").trim();
  } catch (erro) {
    console.error("[Fluxo por IA] falha ao gerar contorno de objecao:", erro.message);
    return "Entendo. Mas antes de encerrar, me conta o que fez voce desistir: foi o valor, o plano ou ficou alguma duvida? Talvez eu consiga encontrar uma opcao melhor para voce. 😊";
  }
}

function normalizarConsultasFluxoIA(dados) {
  return (Array.isArray(dados?.consultas) ? dados.consultas : [])
    .map((consulta, indice) => ({
      id: String(consulta?.id || "consulta_" + indice),
      nome: String(consulta?.nome || "Consulta " + (indice + 1)).trim(),
      descricao: String(consulta?.descricao || "").trim(),
      tipo: consulta?.tipo === "script" ? "script" : "http",
      variavelGatilho: String(consulta?.variavel_gatilho || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      variavelResultado: String(consulta?.variavel_resultado || ("resultado_consulta_" + (indice + 1))).trim().toLowerCase().replace(/[^a-z0-9_]/g, "_"),
      obrigatoria: consulta?.obrigatoria !== false,
      config: consulta || {},
    }))
    .filter(consulta => consulta.variavelGatilho && consulta.variavelResultado);
}

function textoSeguroResultadoConsulta(valor) {
  if (valor === undefined || valor === null) return "";
  const texto = typeof valor === "string" ? valor : JSON.stringify(valor);
  return String(texto).slice(0, 6000);
}

function normalizarTextoResultadoConsulta(valor) {
  return String(valor || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function resultadoIndicaIndisponibilidade(valor) {
  const texto = normalizarTextoResultadoConsulta(valor);
  return /\bnao\s+(?:temos|ha|existe|possui)\s+(?:disponibilidade|disnibilidade|cobertura)\b/.test(texto)
    || /\bsem\s+(?:disponibilidade|disnibilidade|cobertura)\b/.test(texto)
    || /\b(?:disponibilidade|cobertura)\s+indisponivel\b/.test(texto);
}

async function executarConsultasFluxoIA(dados, variaveis, estadoAtual, campos) {
  const consultas = normalizarConsultasFluxoIA(dados);
  const estadoConsultas = { ...(estadoAtual?.consultas || {}) };
  const contextoConsultas = { ...(estadoAtual?.contexto_consultas || {}) };
  const executadas = [];
  const falhas = [];
  const resultados = [];

  for (const consulta of consultas) {
    const campoGatilho = campos.find(campo => campo.nome === consulta.variavelGatilho);
    const valorGatilho = variaveis[consulta.variavelGatilho];
    if (!campoGatilho || !validarValorFluxoIA(campoGatilho.tipo, valorGatilho)) continue;

    const assinatura = String(valorGatilho).trim();
    const anterior = estadoConsultas[consulta.id];
    // Resultado bem-sucedido pode ser reaproveitado enquanto a entrada nao mudar,
    // mas continua sendo devolvido como fato oficial para bloquear um retorno negativo.
    // Falha deve poder ser tentada novamente, inclusive com o mesmo valor.
    if (anterior && anterior.valor === assinatura && anterior.sucesso === true) {
      resultados.push({
        id: consulta.id,
        nome: consulta.nome,
        variavelGatilho: consulta.variavelGatilho,
        variavelResultado: consulta.variavelResultado,
        sucesso: true,
        resultado: textoSeguroResultadoConsulta(anterior.resultado),
        erro: "",
      });
      continue;
    }

    let sucesso = false;
    let resultado = "";
    let erro = "";

    if (consulta.tipo === "script") {
      const execucao = await executarScript(consulta.config.codigo || "", variaveis);
      sucesso = execucao.sucesso === true;
      resultado = textoSeguroResultadoConsulta(
        variaveis[consulta.variavelResultado] !== undefined
          ? variaveis[consulta.variavelResultado]
          : execucao.resultado
      );
      erro = execucao.erro || "";
    } else {
      const execucao = await executarHttpRequest({
        url: consulta.config.url,
        metodo: consulta.config.metodo || "GET",
        headers: consulta.config.headers || "",
        body: consulta.config.body || "",
        variavel_resposta: consulta.variavelResultado,
        variavel_status: consulta.config.variavel_status || "",
      }, variaveis);
      sucesso = execucao.sucesso === true;
      resultado = textoSeguroResultadoConsulta(
        variaveis[consulta.variavelResultado] !== undefined
          ? variaveis[consulta.variavelResultado]
          : execucao.data
      );
      erro = execucao.erro || (!sucesso ? "HTTP " + (execucao.status || "sem resposta") : "");
    }

    if (!resultado && erro) resultado = erro;
    estadoConsultas[consulta.id] = { valor: assinatura, sucesso, resultado };
    contextoConsultas[consulta.nome] = {
      descricao: consulta.descricao,
      entrada: assinatura,
      sucesso,
      resultado,
    };
    executadas.push(consulta.nome);
    if (!sucesso) falhas.push(consulta.nome);
    resultados.push({
      id: consulta.id,
      nome: consulta.nome,
      variavelGatilho: consulta.variavelGatilho,
      variavelResultado: consulta.variavelResultado,
      sucesso,
      resultado,
      erro,
    });
    console.log("[Fluxo por IA] consulta " + consulta.nome + ": " + (sucesso ? "OK" : "ERRO"));
  }

  const pendentes = consultas
    .filter(consulta => {
      if (!consulta.obrigatoria) return false;
      const campoGatilho = campos.find(campo => campo.nome === consulta.variavelGatilho);
      const valor = variaveis[consulta.variavelGatilho];
      if (!campoGatilho || !validarValorFluxoIA(campoGatilho.tipo, valor)) return false;
      return estadoConsultas[consulta.id]?.sucesso !== true;
    })
    .map(consulta => consulta.nome);

  return { estadoConsultas, contextoConsultas, executadas, falhas, pendentes, resultados };
}

function resumoFluxoIA(campos, valores) {
  return campos
    .filter(campo => valores[campo.nome] !== undefined)
    .map(campo => "- " + (campo.label || campo.nome) + ": " + valores[campo.nome])
    .join("\n");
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
  if (opts.forcarNovaSessao && sessao) {
    await finalizarSessaoFluxo(workspaceId, numero);
    sessao = null;
  }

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
  if (opts.variaveisIniciais && typeof opts.variaveisIniciais === "object") Object.assign(variaveis, opts.variaveisIniciais);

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
    const inicio = opts.iniciarNoId
      ? fluxo.nos.find(n => n.id === opts.iniciarNoId)
      : fluxo.nos.find(n => n.tipo === "inicio");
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
    const resultado = await processarNo(fluxo, no, variaveis, mensagemCliente, processarInput, fnEnviar, { workspaceId, canalId, numero, canalTipo: opts.canalTipo, fnEnviarBotoes: opts.fnEnviarBotoes, proposta: opts.proposta, processadoresNoExtensoes: ctx.processadoresNoExtensoes });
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

  // Extensão genérica e isolada: o motor apenas delega os tipos registrados.
  const processadorExtensao = ctx?.processadoresNoExtensoes?.get(no.tipo);
  if (typeof processadorExtensao === "function") {
    return processadorExtensao({
      fluxo,
      no,
      variaveis,
      mensagemCliente,
      processarInput,
      fnEnviar,
      runtime: ctx,
    });
  }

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


    case "fluxo_ia": {
      const moduloLiberado = await workspacePossuiVendedorIA(ctx?.workspaceId);
      if (!moduloLiberado) {
        console.warn(`[Vendedor IA] execução bloqueada para workspace ${ctx?.workspaceId || "desconhecido"}`);
        if (ctx?.workspaceId && ctx?.numero) {
          await aplicarEtiquetaErroFluxo(ctx.workspaceId, ctx.numero, ctx.canalId, "Módulo Vendedor IA não contratado");
        }
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }

      // Nunca pergunte ao cliente por uma variável que outro bloco do mesmo
      // fluxo já preenche sozinho (ex.: bloco "variavel", saída de HTTP/OpenAI).
      // Isso é o que causou o bug histórico do fluxo 24/abcservicos: campos
      // internos de controle (resultado_final, etapa_atendimento, etc.) foram
      // cadastrados aqui como se fossem dados a coletar do cliente.
      const variaveisInternasDoFluxo = coletarVariaveisProduzidasPorOutrosBlocos(fluxo?.nos || []);
      const variaveisConfiguradas = Array.isArray(d.variaveis) ? d.variaveis : [];
      const nomesInternosIgnorados = [];
      const variaveisPermitidas = variaveisConfiguradas.filter(campo => {
        const nomeNormalizado = String(campo?.nome || "").trim().toLowerCase();
        const blocoProdutor = variaveisInternasDoFluxo.get(nomeNormalizado);
        if (blocoProdutor && String(blocoProdutor) !== String(no.id)) {
          nomesInternosIgnorados.push(campo?.nome);
          return false;
        }
        return true;
      });
      if (nomesInternosIgnorados.length) {
        console.warn(`[Fluxo por IA] ${no.id}: ignorando campo(s) interno(s) já preenchido(s) por outro bloco do fluxo (nunca perguntar ao cliente): ${nomesInternosIgnorados.join(", ")}`);
      }
      const dParaIA = { ...d, variaveis: variaveisPermitidas };

      const campos = variaveisPermitidas
        .map(campo => ({
          nome: String(campo?.nome || "").trim().toLowerCase().replace(/[^a-z0-9_]/g, "_"),
          label: String(campo?.label || campo?.nome || "").trim(),
          tipo: inferirTipoCampoFluxoIA(campo),
          obrigatoria: campo?.obrigatoria !== false,
        }))
        .filter(campo => campo.nome);
      if (!d.apiKey || !campos.length) {
        if (ctx?.workspaceId && ctx?.numero) {
          await aplicarEtiquetaErroFluxo(ctx.workspaceId, ctx.numero, ctx.canalId, "Bloco Fluxo por IA sem API Key ou variaveis");
        }
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }

      const estadoKey = "__fluxo_ia_" + no.id;
      let estado = {};
      try { estado = JSON.parse(variaveis[estadoKey] || "{}"); } catch {}

      // Em automacoes e continuacoes de venda, a primeira mensagem pode ser
      // configurada como literal. Ela e enviada exatamente como foi escrita e
      // a IA so assume depois que o cliente responder.
      if (!processarInput && d.mensagem_inicial_literal === true && estado.mensagem_inicial_enviada !== true) {
        const mensagemInicialLiteral = substituirVariaveis(d.mensagem_inicial || "", variaveis).trim();
        if (mensagemInicialLiteral) {
          await fnEnviar(mensagemInicialLiteral);
          estado = {
            historico: [{ role: "assistant", content: mensagemInicialLiteral }],
            aguardando_confirmacao: false,
            mensagem_inicial_enviada: true,
            valores_coletados: estado.valores_coletados || {},
            consultas: estado.consultas || {},
            contexto_consultas: estado.contexto_consultas || {},
            recusas: Number(estado.recusas || 0),
          };
          variaveis[estadoKey] = JSON.stringify(estado);
          return { aguardarInput: true };
        }
      }

      let entrada = processarInput ? mensagemCliente : (d.mensagem_inicial || "Inicie a coleta dos dados.");
      if (processarInput) {
        const esperaMs = Math.max(0, Math.min(Number(d.agrupamento_ms || 3500), 10000));
        if (esperaMs > 0) {
          const agrupada = await agruparMensagemFluxoIA(ctx.workspaceId + ":" + ctx.canalId + ":" + ctx.numero + ":" + no.id, entrada, esperaMs);
          if (!agrupada) return { aguardarInput: true };
          entrada = agrupada;
        }
      }

      // Depois que o backend exibiu o resumo, a confirmacao deixa de depender
      // da interpretacao da IA. O texto agrupado evita criar a venda se o
      // cliente enviar em seguida uma ressalva ou uma correcao.
      if (processarInput && estado.aguardando_confirmacao === true && clienteConfirmouResumoFluxoIA(entrada)) {
        Object.assign(variaveis, estado.valores_coletados || {});
        delete variaveis[estadoKey];
        console.log("[Fluxo por IA] confirmacao positiva reconhecida diretamente; liberando Enviar Venda");
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }

      let resultado = await executarFluxoPorIA(dParaIA, variaveis, entrada, estado);

      if (resultado.erro) {
        console.error("[Fluxo por IA] " + resultado.erro);
        if (ctx?.workspaceId && ctx?.numero) {
          await aplicarEtiquetaErroFluxo(ctx.workspaceId, ctx.numero, ctx.canalId, resultado.erro);
        }
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }

      const dadosAceitos = resultado.dados || {};
      Object.assign(variaveis, dadosAceitos);
      estado = {
        historico: resultado.historico || [],
        aguardando_confirmacao: estado.aguardando_confirmacao === true,
        valores_coletados: { ...(estado.valores_coletados || {}), ...dadosAceitos },
        consultas: estado.consultas || {},
        contexto_consultas: estado.contexto_consultas || {},
        recusas: Number(estado.recusas || 0),
      };

      const consultas = await executarConsultasFluxoIA(d, variaveis, estado, campos);
      estado.consultas = consultas.estadoConsultas;
      estado.contexto_consultas = consultas.contextoConsultas;

      // Falha de consulta nunca e entregue para a IA interpretar.
      if (consultas.falhas.length || consultas.pendentes.length) {
        estado.aguardando_confirmacao = false;
        for (const consulta of consultas.resultados.filter(item => item.sucesso !== true)) {
          delete variaveis[consulta.variavelGatilho];
          delete variaveis[consulta.variavelResultado];
          delete estado.valores_coletados[consulta.variavelGatilho];
        }
        variaveis[estadoKey] = JSON.stringify(estado);
        const nomes = [...new Set([...consultas.falhas, ...consultas.pendentes])];
        console.warn("[Fluxo por IA] consulta obrigatoria nao concluida: " + nomes.join(", "));
        await fnEnviar("Nao consegui confirmar essa informacao agora. Confira o dado e me envie novamente, por favor.");
        return { aguardarInput: true };
      }

      // Retorno negativo e decidido pelo backend, nunca pelo modelo.
      const consultaIndisponivel = consultas.resultados.find(
        item => item.sucesso === true && resultadoIndicaIndisponibilidade(item.resultado)
      );
      if (consultaIndisponivel) {
        estado.aguardando_confirmacao = false;
        delete variaveis[consultaIndisponivel.variavelGatilho];
        delete estado.valores_coletados[consultaIndisponivel.variavelGatilho];
        variaveis[estadoKey] = JSON.stringify(estado);
        console.log("[Fluxo por IA] indisponibilidade confirmada por consulta; aguardando novo dado");
        await fnEnviar("Consultei aqui e, no momento, ainda nao temos disponibilidade para esse CEP. Se quiser, me envie outro CEP para eu verificar. 😕");
        return { aguardarInput: true };
      }

      if (consultas.executadas.length) {
        const fatosConsulta = consultas.resultados
          .filter(item => item.sucesso === true)
          .map(item => item.nome + ": " + item.resultado)
          .join(" | ");
        const retornoConsulta = await executarFluxoPorIA(
          dParaIA,
          variaveis,
          "RESULTADO OFICIAL DA CONSULTA (fato soberano, nao contradiga): " + fatosConsulta + ". Continue o atendimento sem expor detalhes tecnicos.",
          estado
        );
        if (retornoConsulta.erro) {
          console.error("[Fluxo por IA] " + retornoConsulta.erro);
          if (ctx?.workspaceId && ctx?.numero) {
            await aplicarEtiquetaErroFluxo(ctx.workspaceId, ctx.numero, ctx.canalId, retornoConsulta.erro);
          }
          return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
        }
        const dadosConsulta = retornoConsulta.dados || {};
        Object.assign(variaveis, dadosConsulta);
        estado.valores_coletados = { ...(estado.valores_coletados || {}), ...dadosConsulta };
        resultado = retornoConsulta;
        estado.historico = retornoConsulta.historico || estado.historico;
      }

      if (resultado.clienteRecusou) {
        estado.recusas = Number(estado.recusas || 0) + 1;
        // Ausente usa 5 por seguranca comercial; zero explicito continua sem limite.
        const limite = Math.max(0, Number(d.limite_recusas ?? 5));
        const limiteAtingido = limite > 0 && estado.recusas >= limite;

        if (!limiteAtingido) {
          const mensagemContorno = await gerarContornoObjecaoFluxoIA(
            d, variaveis, entrada, estado, estado.recusas, limite
          );
          if (estado.historico.length && estado.historico[estado.historico.length - 1]?.role === "assistant") {
            estado.historico[estado.historico.length - 1] = {
              role: "assistant",
              content: JSON.stringify({
                mensagem: mensagemContorno,
                dados: {},
                cliente_confirmou: false,
                cliente_recusou: true,
              }),
            };
          }
          await fnEnviar(mensagemContorno);
          variaveis[estadoKey] = JSON.stringify(estado);
          console.log("[Fluxo por IA] contorno de objecao " + estado.recusas + (limite > 0 ? "/" + limite : ""));
          return { aguardarInput: true };
        }

        if (resultado.mensagem) await fnEnviar(resultado.mensagem);
        variaveis.tentativas_ia = String(estado.recusas);
        delete variaveis[estadoKey];
        console.log("[Fluxo por IA] limite de recusas atingido: " + estado.recusas);
        return { proximoNoId: proximoNo(fluxo, no.id, 2)?.id || null };
      }

      if (resultado.invalidos?.length) {
        estado.aguardando_confirmacao = false;
        variaveis[estadoKey] = JSON.stringify(estado);
        const mensagemNatural = String(resultado.mensagem || "").trim();
        await fnEnviar(mensagemNatural || ("Esse dado não parece válido: " + resultado.invalidos.join(", ") + ". Pode informar novamente?"));
        return { aguardarInput: true };
      }

      if (resultado.faltantes?.length) {
        estado.aguardando_confirmacao = false;
        variaveis[estadoKey] = JSON.stringify(estado);
        const mensagem = resultado.mensagem || ("Ainda preciso de: " + resultado.faltantes.join(", ") + ".");
        await fnEnviar(mensagem);
        return { aguardarInput: true };
      }

      if (estado.aguardando_confirmacao && resultado.clienteConfirmou) {
        // Entrega ao proximo bloco exatamente os valores que o cliente confirmou,
        // inclusive quando o nome da variavel coincide com uma variavel interna.
        Object.assign(variaveis, estado.valores_coletados || {}, resultado.consolidados || {});
        delete variaveis[estadoKey];
        console.log("[Fluxo por IA] dados confirmados: " + campos.map(c => c.nome).join(", "));
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      }

      estado.aguardando_confirmacao = true;
      variaveis[estadoKey] = JSON.stringify(estado);
      const resumo = resumoFluxoIA(campos, resultado.consolidados || variaveis);
      await fnEnviar("Confira os dados:\n\n" + resumo + "\n\nEsta tudo certo? Responda sim para confirmar ou informe o que deseja corrigir.");
      return { aguardarInput: true };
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
          canal_id: canalId || null,
          fluxo_id: fluxo.id || null,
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
        // Mantem o WhatsApp que realmente originou a venda separado dos
        // telefones informados pelo cliente. O motor de reversao usa este valor.
        extras.numero_origem_whatsapp = String(numero || "").replace(/\D/g, "");
        proposta.dados_customizados = extras;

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
    // Porta de entrada assíncrona: no fluxo normal apenas segue.
    case "gatilho_crm": {
      return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
    }

    // Atualiza a mesma venda que originou a automação.
    case "atualizar_venda": {
      const propostaId = Number(variaveis.proposta_id || ctx?.proposta?.id);
      if (!propostaId || !ctx?.workspaceId) return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      try {
        const { data: atual, error: erroBusca } = await supabase.from("proposta").select("*")
          .eq("id", propostaId).eq("workspace_id", ctx.workspaceId).maybeSingle();
        if (erroBusca || !atual) throw erroBusca || new Error("Venda não encontrada");
        const updates = {};
        const customizados = { ...(atual.dados_customizados || {}) };
        for (const item of (Array.isArray(d.atualizacoes) ? d.atualizacoes : [])) {
          if (!item?.campo) continue;
          const valorConfigurado = String(item.valor || "").trim();
          let bruto;
          if (item.origem === "variavel") {
            if (!Object.prototype.hasOwnProperty.call(variaveis, valorConfigurado)) {
              throw new Error("Variavel nao encontrada para atualizar a venda: " + valorConfigurado);
            }
            bruto = variaveis[valorConfigurado];
          } else if (Object.prototype.hasOwnProperty.call(variaveis, valorConfigurado)) {
            // Protecao contra configuracao equivocada: se o usuario escreveu
            // exatamente o nome de uma variavel no modo Valor/texto, usamos o
            // conteudo dela em vez de gravar o nome literalmente no CRM.
            bruto = variaveis[valorConfigurado];
          } else {
            bruto = substituirVariaveis(valorConfigurado, variaveis);
          }
          if (item.campo.startsWith("custom.")) customizados[item.campo.slice(7)] = bruto;
          else updates[item.campo] = bruto;
        }
        if (Object.keys(customizados).length) updates.dados_customizados = customizados;
        if (!Object.keys(updates).length) throw new Error("Nenhum campo configurado para atualizar");
        const { error } = await supabase.from("proposta").update(updates).eq("id", propostaId).eq("workspace_id", ctx.workspaceId);
        if (error) throw error;
        for (const [campo, valorNovo] of Object.entries(updates)) {
          if (campo === "dados_customizados") continue;
          await supabase.from("proposta_logs").insert({ workspace_id: ctx.workspaceId, proposta_id: propostaId,
            acao: "Automação do fluxo", campo, valor_anterior: atual[campo] == null ? "" : String(atual[campo]),
            valor_novo: valorNovo == null ? "" : String(valorNovo), usuario_nome: "Motor de automações" });
        }
        Object.assign(variaveis, updates, customizados);
        const msgOk = substituirVariaveis(d.mensagem_sucesso || "", variaveis);
        if (msgOk) await fnEnviar(msgOk);
        return { proximoNoId: proximoNo(fluxo, no.id, 0)?.id || null };
      } catch (erro) {
        console.error("[atualizar_venda]", erro.message);
        const msgErro = substituirVariaveis(d.mensagem_erro || "", variaveis);
        if (msgErro) { try { await fnEnviar(msgErro); } catch {} }
        return { proximoNoId: proximoNo(fluxo, no.id, 1)?.id || null };
      }
    }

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


app.get("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, numero, canalId } = req.query;
  if (!workspaceId) return res.status(400).json({ success: false, error: "workspaceId obrigatório" });
  if (!numero) return res.status(400).json({ success: false, error: "numero obrigatório" });

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    let query = supabase.from("fluxo_variaveis").select("nome, valor, updated_at")
      .eq("workspace_id", workspaceId)
      .eq("numero", numeroLimpo);

    if (canalId) query = query.or(`canal_id.eq.${canalId},canal_id.is.null`);

    const { data, error } = await query.order("nome");
    if (error) throw error;

    // Transforma array em objeto { nome: valor }
    const variaveis = {};
    (data || []).forEach(v => { variaveis[v.nome] = v.valor; });

    res.json({ success: true, variaveis, total: (data || []).length });
  } catch (e) {
    console.error("❌ /fluxo-variaveis GET:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// POST /fluxo-variaveis
// Body: { workspaceId, canalId?, numero, nome, valor }
// Seta UMA variável manualmente (ex: marcar cliente como VIP)
app.post("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, canalId, numero, nome, valor } = req.body;
  if (!workspaceId || !numero || !nome) {
    return res.status(400).json({ success: false, error: "workspaceId, numero e nome são obrigatórios" });
  }

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    const { error } = await supabase.from("fluxo_variaveis").upsert({
      workspace_id: workspaceId,
      canal_id: canalId || null,
      numero: numeroLimpo,
      nome,
      valor: valor === null || valor === undefined ? "" : String(valor),
      updated_at: new Date().toISOString(),
    }, { onConflict: "workspace_id,canal_id,numero,nome" });
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error("❌ /fluxo-variaveis POST:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// DELETE /fluxo-variaveis?workspaceId=X&numero=Y[&nome=Z]
// Apaga 1 variável (com nome) ou todas (sem nome)
app.delete("/fluxo-variaveis", async (req, res) => {
  const { workspaceId, numero, nome, canalId } = req.query;
  if (!workspaceId || !numero) {
    return res.status(400).json({ success: false, error: "workspaceId e numero obrigatórios" });
  }

  try {
    const numeroLimpo = String(numero).replace(/\D/g, "");
    let query = supabase.from("fluxo_variaveis").delete()
      .eq("workspace_id", workspaceId)
      .eq("numero", numeroLimpo);
    if (nome) query = query.eq("nome", nome);
    if (canalId) query = query.eq("canal_id", canalId);

    const { error } = await query;
    if (error) throw error;
    res.json({ success: true });
  } catch (e) {
    console.error("❌ /fluxo-variaveis DELETE:", e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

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
    validarValorFluxoIA,
    extrairJsonFluxoIA,
    executarFluxoPorIA,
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
