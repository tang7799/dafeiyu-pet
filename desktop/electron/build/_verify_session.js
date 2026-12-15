/**
 * 端到端验证：登录态迁移（换电脑不踢旧设备）
 *   ① 导出/导入的纯逻辑（不碰文件对话框）
 *   ② 本机退出只清本地，不调 /v1/user/signout
 *   ③ diag 能看出云端是否轮换 refresh_token（多设备共用一条会话的前提）
 * 用法：node build/_verify_session.js [打包目录]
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
const ARGS = OUT ? ["--remote-debugging-port=9493"] : ["--remote-debugging-port=9493", ROOT];
const PORT = 9493;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("  ✅ " + name + (detail ? "  → " + detail : "")); }
  else { fail++; console.log("  ❌ " + name + "  → " + String(detail).slice(0, 300)); }
}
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

/* 一个长得像真会话的 mock（云端不会认，凡是需要联网的地方都改用替身） */
const MOCK_SESSION = {
  accessToken: "mock_access_" + "a".repeat(60),
  refreshToken: "mock_refresh_" + "r".repeat(50),
  expiresAt: Date.now() + 3600 * 1000,
  user: { id: "u_mock", name: "测试账号", raw: { sub: "u_mock" } },
};

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(EXE, ARGS, { env, stdio: "ignore", cwd: ROOT });

  let chat = null, pet = null;
  for (let i = 0; i < 60 && !pet; i++) {
    await sleep(400);
    try { const t = await getJson("/json/list"); pet = (t || []).find((x) => x.url.includes("pet.html")); } catch (e) {}
  }
  if (pet) await cdpEval(pet.webSocketDebuggerUrl, "window.dafeiyu.openChat(); 1").catch(() => {});
  for (let i = 0; i < 90 && !chat; i++) {
    await sleep(400);
    try {
      const t = await getJson("/json/list");
      const hit = (t || []).find((x) => x.url.includes("chat.html"));
      if (!hit) continue;
      const ready = await cdpEval(hit.webSocketDebuggerUrl, 'typeof cloud !== "undefined" && !!window.__dfyAuth && typeof window.__dfyAuth.buildPack === "function"').catch(() => false);
      if (ready) chat = hit;
    } catch (e) {}
  }
  if (!chat) { console.log("❌ 聊天窗没起来"); child.kill(); process.exit(1); }
  const W = chat.webSocketDebuggerUrl;
  const E = (expr, t) => cdpEval(W, expr, t);

  /* ---------- ① 接口就位 ---------- */
  const api = JSON.parse(await E(`JSON.stringify({
    hasBuild: typeof window.__dfyAuth.buildPack === "function",
    hasApply: typeof window.__dfyAuth.applyPack === "function",
    hasClear: typeof window.__dfyAuth.clearLocal === "function",
    hasDiag: typeof window.__dfyAuth.diag === "function",
    hasKeys: typeof window.__dfyAuth.allSessionKeys === "function",
    hasIpcExport: !!(window.dafeiyu && typeof window.dafeiyu.sessionExport === "function"),
    hasIpcImport: !!(window.dafeiyu && typeof window.dafeiyu.sessionImport === "function"),
    hasIpcAsk: !!(window.dafeiyu && typeof window.dafeiyu.logoutAsk === "function"),
    hasCfgBtns: !!document.getElementById("cfg-export-login") && !!document.getElementById("cfg-import-login"),
  })`));
  check("导出/导入纯逻辑已暴露", api.hasBuild && api.hasApply && api.hasKeys, JSON.stringify(api));
  check("本机清理接口已暴露", api.hasClear === true);
  check("诊断接口已暴露", api.hasDiag === true);
  check("主进程通道已挂上（导出/导入/退出询问）", api.hasIpcExport && api.hasIpcImport && api.hasIpcAsk);
  check("⚙ 面板里有导出/导入按钮", api.hasCfgBtns === true);

  /* ---------- ② 没登录时导出要给出明确原因 ---------- */
  await E(`window.__dfyAuth.allSessionKeys().forEach(k => localStorage.removeItem(k)); 1`);
  const notLogged = JSON.parse(await E(`JSON.stringify(window.__dfyAuth.buildPack())`));
  check("未登录时 buildPack 明确报 not-logged-in", notLogged.ok === false && notLogged.msg === "not-logged-in", JSON.stringify(notLogged));

  /* ---------- ③ 有会话时能打包成可迁移文件 ---------- */
  const packed = await E(`
    (() => {
      const s = ${JSON.stringify(MOCK_SESSION)};
      localStorage.setItem("workbuddy-cloud.session.wbpk_TESTKEY", JSON.stringify(s));
      const p = window.__dfyAuth.buildPack();
      if (!p.ok) return { ok:false, msg:p.msg };
      const o = JSON.parse(p.text);
      return { ok:true, textLen: p.text.length, key:o.key, hasSes: !!o.session, hasRefresh: !!o.session.refreshToken, ver:o.v };
    })()
  `);
  check("有会话时导出成功", packed.ok === true, JSON.stringify(packed).slice(0, 160));
  check("导出文件带完整 key（导入时按原 key 回写）", String(packed.key || "").indexOf("workbuddy-cloud.session.") === 0, packed.key);
  check("导出文件含 refreshToken 与版本号", packed.hasRefresh === true && packed.ver === 1);

  /* ---------- ④ 导入的校验分支 ---------- */
  const badJson = JSON.parse(await E(`(async () => JSON.stringify(await window.__dfyAuth.applyPack("{not json")))()`));
  check("导入非 JSON → bad-json", badJson.ok === false && badJson.msg === "bad-json", JSON.stringify(badJson));

  const badShape = JSON.parse(await E(`(async () => JSON.stringify(await window.__dfyAuth.applyPack(${JSON.stringify(
    JSON.stringify({ v: 1, key: "workbuddy-cloud.session.wbpk_TESTKEY", session: { accessToken: "x", expiresAt: 1 } })
  )})))()`));
  check("导入缺 refreshToken → bad-shape", badShape.ok === false && badShape.msg === "bad-shape", JSON.stringify(badShape));

  /* ---------- ⑤ 导入成功路径（getSession/getUser 用替身，不联网） ---------- */
  await E(`
    (() => {
      window.__origGetSession = cloud.auth.getSession;
      window.__origGetUser = cloud.auth.getUser;
      cloud.auth.getSession = async () => ({
        data: JSON.parse(localStorage.getItem(window.__dfyAuth.sessionKey() || "") || "null"), error: null,
      });
      cloud.auth.getUser = async () => ({ data: { name: "测试账号", nickname: "测试账号" }, error: null });
      localStorage.setItem("workbuddy-cloud.session.wbpk_OTHER", JSON.stringify({ accessToken:"old", refreshToken:"old", expiresAt: 1, user:{} }));
      return 1;
    })()
  `);
  const good = JSON.parse(await E(`
    (async () => {
      const p = window.__dfyAuth.buildPack();
      const r = await window.__dfyAuth.applyPack(p.text);
      return JSON.stringify({
        ok: r.ok, msg: r.msg || null,
        keys: window.__dfyAuth.allSessionKeys(),
        userName: r.user && r.user.name,
        badge: (document.getElementById("login")||{}).textContent,
      });
    })()
  `));
  check("合法文件能导入并核验通过", good.ok === true, JSON.stringify(good).slice(0, 200));
  check("导入后只剩一条会话（旧 key 被清掉）", (good.keys || []).length === 1 && good.keys[0] === "workbuddy-cloud.session.wbpk_TESTKEY", JSON.stringify(good.keys));
  check("导入后登录徽标变成 👤", String(good.badge || "").includes("👤"), good.badge);

  /* ---------- ⑥ 诊断：能看出云端返不返新 refresh_token ---------- */
  await E(`
    (() => {
      cloud.auth.refreshSession = async () => {
        const s = JSON.parse(localStorage.getItem("workbuddy-cloud.session.wbpk_TESTKEY") || "{}");
        const n = { accessToken: "new_access", refreshToken: s.refreshToken, expiresAt: Date.now() + 3600*1000, user: s.user };
        localStorage.setItem("workbuddy-cloud.session.wbpk_TESTKEY", JSON.stringify(n));
        return { data: n, error: null };
      };
      return 1;
    })()
  `);
  const dg = JSON.parse(await E(`(async () => JSON.stringify(await window.__dfyAuth.diag()))()`));
  check("诊断能跑通且返回布尔结论", dg.loggedIn === true && dg.refreshOk === true, JSON.stringify(dg).slice(0, 240));
  check("诊断能识别「刷新不换新 token」（不轮换 → 多设备可共用）", dg.refreshReturned === true && dg.refreshRotated === false, "rotated=" + dg.refreshRotated);

  /* ---------- ⑦ 本机退出：只清 localStorage，不调服务端 signOut ---------- */
  const outRes = JSON.parse(await E(`
    (async () => {
      let signOutCalls = 0;
      const orig = cloud.auth.signOut;
      cloud.auth.signOut = async () => { signOutCalls++; return { data: null, error: null }; };
      const r = await window.__dfyAuth.clearLocal();
      const keysAfter = window.__dfyAuth.allSessionKeys();
      cloud.auth.signOut = orig;
      return JSON.stringify({ cleared: r, keysAfter, signOutCalls });
    })()
  `));
  check("本机退出把会话清空", (outRes.keysAfter || []).length === 0, JSON.stringify(outRes.keysAfter));
  check("本机退出没有通知服务端（不踢别的设备）", outRes.signOutCalls === 0, "signOutCalls=" + outRes.signOutCalls);

  /* ---------- 恢复替身 ---------- */
  await E(`
    (() => {
      if (window.__origGetSession) cloud.auth.getSession = window.__origGetSession;
      if (window.__origGetUser) cloud.auth.getUser = window.__origGetUser;
      return 1;
    })()
  `);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  try { child.kill(); } catch (e) {}
  process.exit(fail === 0 ? 0 : 1);
})();
