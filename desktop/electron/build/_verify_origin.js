/**
 * 验证 1.1.23：聊天页(file://) 发出的所有 /.cloud/ 请求（登录、user/me、models、chat）都会被主进程补上 Origin
 *   本地起一个 echo 服务，在 chat.html 里 fetch 它，检查服务端收到的 Origin 头
 * 用法：node build/_verify_origin.js [打包目录]
 */
const path = require("path"), fs = require("fs"), http = require("http"), os = require("os");
const { spawn } = require("child_process");
const ROOT = path.join(__dirname, "..");
const OUT = process.argv[2] || null;
function pickExe(dir) {
  const base = path.join(ROOT, dir, "win-unpacked");
  for (const name of ["DafeiyuPet.exe", "DafeiyuPetClean.exe"]) { const p = path.join(base, name); if (fs.existsSync(p)) return p; }
  return path.join(base, "DafeiyuPet.exe");
}
const PORT = 9495, CDP = 9496;
const EXE = OUT ? pickExe(OUT) : path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, ok, detail) { if (ok) { pass++; console.log("  ✅ " + name + (detail ? "  → " + detail : "")); } else { fail++; console.log("  ❌ " + name + "  → " + String(detail).slice(0, 300)); } }
function getJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: CDP, path: p, timeout: 3000 }, (res) => {
      let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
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
      const m = JSON.parse(ev.data); if (m.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (m.result && m.result.exceptionDetails) reject(new Error(((m.result.exceptionDetails.exception && m.result.exceptionDetails.exception.description) || "异常").slice(0, 300)));
      else resolve(m.result && m.result.result ? m.result.result.value : undefined);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
  });
}
(async () => {
  let lastReq = null; const reqs = [];
  const srv = http.createServer((req, res) => {
    lastReq = { method: req.method, url: req.url, origin: req.headers["origin"] || null };
    reqs.push(lastReq);
    res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((r) => srv.listen(PORT, "127.0.0.1", r));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const udd = path.join(os.tmpdir(), "dfy-verify-origin-" + Date.now());
  const child = spawn(EXE, ["--remote-debugging-port=" + CDP, "--user-data-dir=" + udd, ROOT], { env, stdio: "ignore", cwd: ROOT });
  let pet = null, chat = null;
  for (let i = 0; i < 60 && !pet; i++) { await sleep(400); try { const t = await getJson("/json/list"); pet = (t || []).find((x) => x.url.includes("pet.html")); } catch (e) {} }
  for (let round = 0; round < 8 && !chat; round++) {
    await cdpEval(pet.webSocketDebuggerUrl, "window.dafeiyu && window.dafeiyu.openChat(); 1").catch(() => {});
    for (let i = 0; i < 12 && !chat; i++) { await sleep(500); try { const t = await getJson("/json/list"); chat = (t || []).find((x) => x.url.includes("chat.html")); } catch (e) {} }
  }
  check("聊天窗口起来", !!chat);
  await sleep(1200);
  const origin = "http://127.0.0.1:" + PORT;
  /* 1.1.23：所有 /.cloud/ 请求都要补 Origin（user/me、llm/models、chat 也一样校验客户端）；
     1.1.22 只补了 login-workbuddy，导致 user/me 返回 401 并把刚拿到的会话清掉 */
  const paths = [
    ["POST", "/.cloud/auth/v1/login-workbuddy"],
    ["GET", "/.cloud/auth/v1/user/me"],
    ["GET", "/.cloud/llm/models"],
    ["POST", "/.cloud/llm/chat/completions"],
  ];
  const r = await cdpEval(chat.webSocketDebuggerUrl, `(async () => {
    const out = [];
    for (const [m, p] of ${JSON.stringify(paths)}) {
      const res = await fetch(${JSON.stringify(origin)} + p, {
        method: m,
        headers: { "Content-Type": "application/json", "Authorization": "Bearer test" },
        body: m === "POST" ? "{}" : undefined,
      });
      out.push(res.status);
    }
    const res2 = await fetch(${JSON.stringify(origin)} + "/other", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    const res3 = await fetch(${JSON.stringify(origin)} + "/not-cloud/.cloud/x", { method: "GET" });
    return { statuses: out, other: res2.status, notCloud: res3.status, loc: location.protocol };
  })()`);
  check("chat 页面是 file: 协议", r && r.loc === "file:", r && r.loc);
  check("四个 /.cloud/ 接口请求都发出", r && r.statuses && r.statuses.every((x) => x === 200), r && JSON.stringify(r.statuses));
  for (const [, p] of paths) {
    const hit = reqs.find((x) => x.url === p && x.method !== "OPTIONS");
    check("Origin 已补全 " + p, hit && hit.origin === origin, hit && JSON.stringify(hit));
  }
  /* 非 /.cloud/ 路径不应被塞 Origin（Chromium 对 file:// 跨域 POST 本来就不带） */
  const other = reqs.find((x) => x.url === "/other");
  check("其他路径保持原样（未被误改）", other && other.origin === null, other && JSON.stringify(other));
  const nc = reqs.find((x) => x.url === "/not-cloud/.cloud/x");
  check("仅在路径开头是 /.cloud/ 时才补（前缀精确匹配）", nc && nc.origin === null, nc && JSON.stringify(nc));
  console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
  try { child.kill(); } catch (e) {}
  srv.close();
  await sleep(300);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("探针异常：" + (e && e.message)); process.exit(1); });
