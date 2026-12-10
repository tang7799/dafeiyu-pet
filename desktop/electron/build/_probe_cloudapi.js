/**
 * 探针：摸清云端 SDK 实例在真实 Electron 渲染层里暴露了哪些登录 API
 * 用法：node build/_probe_cloudapi.js [打包目录]
 */
const path = require("path");
const fs = require("fs");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const OUT = process.argv[2] || null;
function pickExe(dir) {
  const base = path.join(ROOT, dir, "win-unpacked");
  for (const name of ["DafeiyuPet.exe", "DafeiyuPetClean.exe"]) {
    if (fs.existsSync(path.join(base, name))) return path.join(base, name);
  }
  return path.join(base, "DafeiyuPet.exe");
}
const EXE = OUT ? pickExe(OUT) : path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const ARGS = OUT ? ["--remote-debugging-port=9488"] : ["--remote-debugging-port=9488", ROOT];
const PORT = 9488;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: p, timeout: 3000 }, (res) => {
      let d = ""; res.on("data", (c) => (d += c));
      res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("timeout")));
  });
}
function cdpEval(wsUrl, expression, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error("cdp timeout")); }, timeoutMs || 30000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (m.result && m.result.exceptionDetails) {
        const d = m.result.exceptionDetails;
        reject(new Error((d.exception && d.exception.description || d.text || "异常").slice(0, 400)));
      } else resolve(m.result && m.result.result ? m.result.result.value : undefined);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
  });
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(EXE, ARGS, { env, stdio: "ignore", cwd: ROOT });
  let chat = null, pet = null;
  for (let i = 0; i < 40 && !pet; i++) {
    await sleep(500);
    try { const t = await getJson("/json/list"); pet = (t || []).find((x) => x.url.includes("pet.html")); } catch (e) {}
  }
  if (pet) await cdpEval(pet.webSocketDebuggerUrl, "window.dafeiyu.openChat(); 1").catch(() => {});
  for (let i = 0; i < 90 && !chat; i++) {
    await sleep(500);
    try {
      const t = await getJson("/json/list");
      const hit = t.find((x) => x.url.includes("chat.html"));
      if (!hit) continue;
      const ready = await cdpEval(hit.webSocketDebuggerUrl, 'typeof cloud !== "undefined" && !!cloud && typeof runTurn === "function"').catch(() => false);
      if (ready) chat = hit;
    } catch (e) {}
  }
  if (!chat) { console.log("❌ 聊天窗没起来"); child.kill(); process.exit(1); }

  const r = await cdpEval(chat.webSocketDebuggerUrl, `(async () => {
    const out = {};
    out.isSecureContext = window.isSecureContext;
    out.hasSubtle = !!(window.crypto && window.crypto.subtle);
    try { sessionStorage.setItem("__t","1"); out.sessionStorage = sessionStorage.getItem("__t") === "1"; sessionStorage.removeItem("__t"); } catch (e) { out.sessionStorage = false; }
    out.llmKeys = Object.keys(cloud.llm || {});
    out.llmProto = Object.getOwnPropertyNames(Object.getPrototypeOf(cloud.llm || {}));
    try {
      const s = await cloud.auth.getSession();
      out.session = s && s.error ? { error: s.error.message || String(s.error) } : { ok: true, kind: (s && s.data && s.data.session) ? "session" : "empty", data: s && s.data ? Object.keys(s.data) : [] };
    } catch (e) { out.session = { thrown: e && e.message }; }
    try {
      const u = await cloud.auth.signInWithOAuth({ provider: "workbuddy", redirectTo: "https://dafeiyu-pet-44081.app.workbuddy.host/" });
      out.oauth = u && u.error ? { error: u.error.message || String(u.error) } : { url: (u && u.data && u.data.url || "").slice(0, 400) };
    } catch (e) { out.oauth = { thrown: e && e.message }; }
    return JSON.stringify(out, null, 1);
  })()`, 60000);

  console.log(r);
  try { child.kill(); } catch (e) {}
  process.exit(0);
})();
