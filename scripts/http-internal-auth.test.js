const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

async function main() {
  process.env.WOLF_INTERNAL_AUTH_ENABLED = "true";
  process.env.WOLF_SIGNATURE_PROXY_SECRET = "a".repeat(64);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wolf-http-auth-"));
  const ctx = { fs, AUDIOS_DIR: dir };
  require("../src/config/http.js")(ctx);
  ctx.app.get("/privado", (_req, res) => res.json({ ok: true }));
  ctx.app.get("/webhook/meta", (_req, res) => res.json({ publico: true }));
  const server = ctx.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/privado`)).status, 401);
    assert.equal((await fetch(`${base}/privado`, { headers: { "x-wolf-internal-secret": "errado" } })).status, 401);
    assert.equal((await fetch(`${base}/privado`, { headers: { "x-wolf-internal-secret": "a".repeat(64) } })).status, 200);
    assert.equal((await fetch(`${base}/webhook/meta`)).status, 200);
    console.log("HTTP_INTERNAL_AUTH_OK: rota privada fechada e webhook público preservado");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main().catch((error) => { console.error(error); process.exit(1); });
