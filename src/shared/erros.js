module.exports = function carregar_erros(ctx) {
const wamidsProcessados = new Set();
const WAMID_TTL_MS = 5 * 60 * 1000;

function marcarWamidProcessado(wamid) {
  if (!wamid) return;
  wamidsProcessados.add(wamid);
  setTimeout(() => wamidsProcessados.delete(wamid), WAMID_TTL_MS);
}

// 🆕 Dedupe para webhooks de STATUS (sent/delivered/read/failed).
// Chave: `wamid::status` — porque um mesmo wamid legitimamente passa por
// sent → delivered → read, mas a Meta retransmite cada um em duplicata.
const statusProcessados = new Set();
const STATUS_TTL_MS = 5 * 60 * 1000;

function marcarStatusProcessado(wamid, status) {
  if (!wamid || !status) return;
  const key = `${wamid}::${status}`;
  statusProcessados.add(key);
  setTimeout(() => statusProcessados.delete(key), STATUS_TTL_MS);
}

function formatarErroMetaWaba(etapa, data, httpStatus) {
  const err = data?.error || {};
  const partes = [
    etapa,
    err.error_user_title,
    err.error_user_msg,
    err.title,
    err.message || "Erro desconhecido da Meta",
    err.error_data?.details,
    err.code ? `code=${err.code}` : null,
    err.type ? `type=${err.type}` : null,
    err.error_subcode ? `subcode=${err.error_subcode}` : null,
    err.fbtrace_id ? `fbtrace_id=${err.fbtrace_id}` : null,
    httpStatus ? `http=${httpStatus}` : null,
  ].filter(Boolean).map(parte => String(parte).trim()).filter(Boolean);
  return [...new Set(partes)].join(" | ");
}

  Object.assign(ctx, {
    wamidsProcessados,
    WAMID_TTL_MS,
    marcarWamidProcessado,
    statusProcessados,
    STATUS_TTL_MS,
    marcarStatusProcessado,
    formatarErroMetaWaba
  });
  return ctx;
};
