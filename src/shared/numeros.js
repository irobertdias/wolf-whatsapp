module.exports = function carregar_numeros(ctx) {
  let {
    fs,
    path,
    ROOT_DIR
  } = ctx;

function formatarNumero(numeroRaw) {
  const limpo = numeroRaw.replace("@c.us", "").replace("@lid", "").replace(/\D/g, "");
  if (limpo.length === 13) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,9)}-${limpo.slice(9)}`;
  if (limpo.length === 12) return `+${limpo.slice(0,2)} (${limpo.slice(2,4)}) ${limpo.slice(4,8)}-${limpo.slice(8)}`;
  return `+${limpo}`;
}

function normalizarNumero(from) {
  if (!from) return "";
  return from.split("@")[0].replace(/\D/g, "");
}

function numeroValido(from) {
  if (!from) return false;
  if (from === "status@broadcast") return false;
  if (from.includes("broadcast")) return false;
  if (from.includes("@g.us")) return false;
  if (from.includes("@newsletter")) return false;
  return true;
}

function apagarPastaSeExistir(caminho) {
  try { if (fs.existsSync(caminho)) { fs.rmSync(caminho, { recursive: true, force: true }); console.log(`Removido: ${caminho}`); } } catch (e) {}
}

function sessaoWebjsSalva(canalId) {
  const caminho = path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`);
  try { return fs.existsSync(caminho); } catch (e) { return false; }
}

function limparLocksSessaoWebjs(canalId, origem = "auto-reconectar") {
  try {
    const sessaoDir = path.join(ROOT_DIR, ".wwebjs_auth", `session-canal_${canalId}`);
    if (!fs.existsSync(sessaoDir)) return;
    const locks = ["SingletonLock", "SingletonCookie", "SingletonSocket", "lockfile"];
    for (const lock of locks) {
      const lockPath = path.join(sessaoDir, lock);
      try {
        if (fs.existsSync(lockPath) || fs.lstatSync(lockPath, { throwIfNoEntry: false })) {
          fs.unlinkSync(lockPath);
          console.log(`🧹 [${origem}] Canal ${canalId}: removido ${lock}`);
        }
      } catch (e) {}
    }
  } catch (e) {
    console.warn(`⚠️ [${origem}] Canal ${canalId}: erro ao limpar locks:`, e.message);
  }
}


// ─── SINCRONIZAÇÃO BANCO ──────────────────────────────────────────────────────

  Object.assign(ctx, {
    formatarNumero,
    normalizarNumero,
    numeroValido,
    apagarPastaSeExistir,
    sessaoWebjsSalva,
    limparLocksSessaoWebjs
  });
  return ctx;
};
