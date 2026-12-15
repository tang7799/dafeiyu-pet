/**
 * 端到端验证：WorkBuddy 账号登录（补登录，1.1.15）
 *   ① 未登录时：🔑 按钮在、额度徽标显示「未登录」、不发无意义的"连接失败"
 *   ② 未登录点发送 → 弹登录引导，不发请求
 *   ③ 真实窗口链路：oauthOpen 打开本地 mock 登录页 → 302 跳到 callback 域名 →
 *      主进程在下发网络请求前截获，返回完整回调 URL（含 code/state）
 *   ④ 登录成功路径：替身 signInWithOAuth / handleWorkBuddyCallback / getSession，
 *      跑完 doLogin 后 authUser 有值、徽标变 👤、气泡出现「登录成功」
 *   ⑤ 退出登录：徽标回 🔑、authUser 清空
 *   ⑥ 已登录时点发送不再被拦（走到真正的 streamOnce 之前，不该出现登录提示）
 * 用法：node build/_verify_login.js [打包目录]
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
const ARGS = OUT ? ["--remote-debugging-port=9491"] : ["--remote-debugging-port=9491", ROOT];
const PORT = 9491;
const MOCK_PORT = 9499;
const CB_ORIGIN = "https://dafeiyu-pet-44081.app.workbuddy.host/";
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

/* ---- mock 登录页：/start 直接 302 到 callback 域名（带 code/state） ---- */
const mockHits = [];
const mockServer = http.createServer((req, res) => {
  mockHits.push(req.url);
  if (req.url.startsWith("/start")) {
    res.writeHead(302, { Location: CB_ORIGIN + "?provider=workbuddy&code=FAKE_CODE_123&state=FAKE_STATE_456" });
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end("<h1>mock login</h1>");
});

(async () => {
  await new Promise((r) => mockServer.listen(MOCK_PORT, "127.0.0.1", r));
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
      const ready = await cdpEval(hit.webSocketDebuggerUrl, 'typeof cloud !== "undefined" && !!window.__dfyAuth && typeof runTurn === "function"').catch(() => false);
      if (ready) chat = hit;
    } catch (e) {}
  }
  if (!chat) { console.log("❌ 聊天窗没起来"); child.kill(); mockServer.close(); process.exit(1); }
  const W = chat.webSocketDebuggerUrl;
  const E = (expr, t) => cdpEval(W, expr, t);

  /* ---------- ① 初始状态 ---------- */
  const st = JSON.parse(await E(`JSON.stringify({
    hasBtn: !!document.getElementById("login"),
    btnText: (document.getElementById("login")||{}).textContent,
    acc: (document.getElementById("acc")||{}).textContent,
    user: window.__dfyAuth ? window.__dfyAuth.user : "no-probe",
    hasAuthApi: !!(cloud && cloud.auth && typeof cloud.auth.signInWithOAuth === "function"),
  })`));
  check("登录按钮存在", st.hasBtn === true);
  check("SDK auth 接口可用（signInWithOAuth）", st.hasAuthApi === true);
  check("未登录时徽标显示「未登录」", st.acc === "未登录", st.acc);
  check("登录按钮显示钥匙 🔑", (st.btnText || "").includes("🔑"), st.btnText);

  /* 清掉页面里可能残留的引导气泡，方便计数 */
  await E(`document.getElementById("msgs").innerHTML = ""; 1`);

  /* ---------- ② 未登录点发送 → 引导登录 ---------- */
  await E(`(() => {
    document.getElementById("input").value = "你好";
    document.getElementById("send").click();
    return 1;
  })()`);
  await sleep(500);
  const sendGate = JSON.parse(await E(`JSON.stringify({
    texts: [...document.querySelectorAll("#msgs .msg")].map(e => e.textContent),
    hasInlineBtn: !!document.querySelector("#msgs .login-inline"),
    userMsgs: document.querySelectorAll("#msgs .msg.user").length,
  })`));
  check("未登录发送 → 出现登录引导", sendGate.texts.some((t) => t.includes("登录")), sendGate.texts.join(" | ").slice(0, 120));
  check("引导里带内联登录按钮", sendGate.hasInlineBtn === true);
  check("未登录不会真的把消息发出去（无 user 气泡）", sendGate.userMsgs === 0, String(sendGate.userMsgs));

  /* ---------- ③ 窗口拦截链路：mock 登录页 302 → 截获回调 URL ---------- */
  const cap = await E(`window.dafeiyu.oauthOpen("http://127.0.0.1:${MOCK_PORT}/start", "${CB_ORIGIN}")`, 20000);
  check("oauthOpen 返回成功", !!(cap && cap.ok), JSON.stringify(cap).slice(0, 160));
  check("截获到的回调 URL 带 code", !!(cap && cap.url && cap.url.includes("code=FAKE_CODE_123")), cap && cap.url);
  check("截获到的回调 URL 带 state", !!(cap && cap.url && cap.url.includes("state=FAKE_STATE_456")));
  check("mock 登录页确实被访问过", mockHits.some((u) => u.startsWith("/start")), mockHits.join(","));

  /* ---------- ④ 登录成功路径（替身网络层，只验 UI 与状态机） ---------- */
  const loginRes = JSON.parse(await E(`(async () => {
    /* 用替身把云端往返换掉：真实扫码登录无法在自动化里完成 */
    const origSignIn = cloud.auth.signInWithOAuth.bind(cloud.auth);
    const origCb = cloud.auth.handleWorkBuddyCallback.bind(cloud.auth);
    const origGetSession = cloud.auth.getSession.bind(cloud.auth);
    const origGetUser = cloud.auth.getUser.bind(cloud.auth);
    let signArgs = null;
    cloud.auth.signInWithOAuth = async (o) => { signArgs = o; return { data: { url: "http://127.0.0.1:${MOCK_PORT}/start" }, error: null }; };
    cloud.auth.handleWorkBuddyCallback = async (u) => ({ data: { user: { nickname: "测试小鱼" }, accessToken: "T" }, error: null });
    cloud.auth.getSession = async () => ({ data: { user: { nickname: "测试小鱼" }, accessToken: "T" }, error: null });
    cloud.auth.getUser = async () => ({ data: { nickname: "测试小鱼" }, error: null });
    document.getElementById("msgs").innerHTML = "";
    const r = await window.__dfyAuth.login();
    const out = {
      res: r,
      signArgs,
      user: window.__dfyAuth.user,
      btnText: (document.getElementById("login")||{}).textContent,
      acc: (document.getElementById("acc")||{}).textContent,
      texts: [...document.querySelectorAll("#msgs .msg")].map(e => e.textContent),
    };
    cloud.auth.signInWithOAuth = origSignIn;
    cloud.auth.handleWorkBuddyCallback = origCb;
    cloud.auth.getSession = origGetSession;
    cloud.auth.getUser = origGetUser;
    return JSON.stringify(out);
  })()`, 40000));
  check("doLogin 返回成功", !!(loginRes.res && loginRes.res.ok), JSON.stringify(loginRes.res));
  check("signInWithOAuth 传了 provider=workbuddy", !!(loginRes.signArgs && loginRes.signArgs.provider === "workbuddy"), JSON.stringify(loginRes.signArgs));
  check("redirectTo 用的是已注册回调域名", !!(loginRes.signArgs && String(loginRes.signArgs.redirectTo).startsWith("https://dafeiyu-pet-44081.app.workbuddy.host")), loginRes.signArgs && loginRes.signArgs.redirectTo);
  check("登录后 authUser 有值", !!(loginRes.user && (loginRes.user.nickname === "测试小鱼")), JSON.stringify(loginRes.user));
  check("登录按钮变成 👤", (loginRes.btnText || "").includes("👤"), loginRes.btnText);
  check("额度徽标变成「已登录」", loginRes.acc === "已登录", loginRes.acc);
  check("气泡出现「登录成功」", loginRes.texts.some((t) => t.includes("登录成功")), loginRes.texts.join(" | ").slice(0, 140));

  /* ---------- ⑤ 已登录点发送不再被拦 ---------- */
  await E(`document.getElementById("msgs").innerHTML = ""; 1`);
  await E(`(() => {
    /* 只测前置门禁：把 runTurn 换成探针，避免真的打网络 */
    window.__sent = 0;
    const orig = window.runTurn;
    window.__origRunTurn = orig;
    document.getElementById("input").value = "在吗";
    document.getElementById("send").click();
    return 1;
  })()`);
  await sleep(400);
  const gate2 = JSON.parse(await E(`JSON.stringify({
    hasLoginPrompt: [...document.querySelectorAll("#msgs .msg")].some(e => e.textContent.includes("登录 WorkBuddy") || e.textContent.includes("登录 WorkBuddy 账号才能")),
    userBubble: document.querySelectorAll("#msgs .msg.user").length,
    inputVal: document.getElementById("input").value,
  })`));
  check("已登录发送 → 不弹登录引导", gate2.hasLoginPrompt === false);
  check("已登录发送 → 消息进入流程（出现 user 气泡）", gate2.userBubble >= 1, String(gate2.userBubble));

  /* ---------- ⑥ 退出登录（指定 local，跳过询问框） ---------- */
  const outRes = JSON.parse(await E(`(async () => {
    const origSignOut = cloud.auth.signOut.bind(cloud.auth);
    let signOutCalled = 0;
    cloud.auth.signOut = async () => { signOutCalled++; return { data: null, error: null }; };
    document.getElementById("msgs").innerHTML = "";
    await window.__dfyAuth.logout("local");
    const out = {
      user: window.__dfyAuth.user,
      btnText: (document.getElementById("login")||{}).textContent,
      acc: (document.getElementById("acc")||{}).textContent,
      signOutCalled,
      texts: [...document.querySelectorAll("#msgs .msg")].map(e => e.textContent),
    };
    cloud.auth.signOut = origSignOut;
    return JSON.stringify(out);
  })()`, 20000));
  check("退出后 authUser 为空", outRes.user === null, JSON.stringify(outRes.user));
  check("退出后按钮回 🔑", (outRes.btnText || "").includes("🔑"), outRes.btnText);
  check("退出后徽标回「未登录」", outRes.acc === "未登录", outRes.acc);
  check("仅本机退出未通知服务端（不踢别的设备）", outRes.signOutCalled === 0, "signOutCalled=" + outRes.signOutCalled);
  check("退出后提示可见", outRes.texts.some((t) => t.includes("退出登录")), outRes.texts.join(" | ").slice(0, 120));

  /* ---------- ⑦ token 过期自愈（401 → 静默续期 → 重试） ---------- */
  const heal = JSON.parse(await E(`(async () => {
    const out = {};
    const oS = cloud.auth.getSession.bind(cloud.auth),
          oU = cloud.auth.getUser.bind(cloud.auth),
          oR = cloud.auth.refreshSession.bind(cloud.auth),
          oC = cloud.llm.chat.completions.create.bind(cloud.llm.chat.completions);
    cloud.auth.getSession = async () => ({ data: { user: { nickname: "测试小鱼" }, accessToken: "T" }, error: null });
    cloud.auth.getUser = async () => ({ data: { nickname: "测试小鱼" }, error: null });
    await window.__dfyAuth.refresh();

    /* 错误分类 */
    out.isAuth401 = isAuthErr({ status: 401, message: "HTTP 401" });
    out.isAuthLogin = isAuthErr({ message: "login_required" });
    out.isAuthOther = isAuthErr({ status: 500, message: "network down" });
    out.isAuthAbort = isAuthErr({ name: "AbortError", message: "aborted" });

    /* 续期：成功 / 失败 */
    cloud.auth.refreshSession = async () => ({ data: { accessToken: "N", refreshToken: "R2", expiresAt: Date.now() + 3600000, user: { nickname: "测试小鱼" } }, error: null });
    out.healOk = await silentRefreshAuth();
    cloud.auth.refreshSession = async () => ({ data: null, error: { kind: "unauthenticated", message: "invalid_grant" } });
    out.healFail = await silentRefreshAuth();
    out.stillUser = !!(window.__dfyAuth.user);

    /* 401 → 静默续期 → 原样重试一次，主人无感 */
    let createCalls = 0, refreshCalls = 0;
    cloud.auth.refreshSession = async () => { refreshCalls++; return { data: { accessToken: "N", refreshToken: "R3", expiresAt: Date.now() + 3600000, user: { nickname: "测试小鱼" } }, error: null }; };
    cloud.llm.chat.completions.create = function () {
      createCalls++;
      if (createCalls === 1) return (async function* () { const e = new Error("请先登录"); e.status = 401; throw e; })();
      return (async function* () { yield { choices: [{ delta: { content: "续上了" } }] }; })();
    };
    document.getElementById("msgs").innerHTML = "";
    const r1 = await streamOnce([{ role: "user", content: "hi" }]);
    out.retryText = r1.content; out.retryCreate = createCalls; out.retryRefresh = refreshCalls;

    /* 一直 401：只重试一次就抛，不无限循环 */
    createCalls = 0; refreshCalls = 0;
    cloud.llm.chat.completions.create = function () { createCalls++; return (async function* () { const e = new Error("请先登录"); e.status = 401; throw e; })(); };
    let threw = false;
    try { await streamOnce([{ role: "user", content: "hi" }]); } catch (e) { threw = true; }
    out.hardThrew = threw; out.hardCreate = createCalls; out.hardRefresh = refreshCalls;

    /* 已经吐字之后 401：不重试，避免同一句话吐两遍 */
    createCalls = 0;
    cloud.llm.chat.completions.create = function () { createCalls++; return (async function* () { yield { choices: [{ delta: { content: "说到一半" } }] }; const e = new Error("HTTP 401"); e.status = 401; throw e; })(); };
    threw = false;
    try { await streamOnce([{ role: "user", content: "hi" }]); } catch (e) { threw = true; }
    out.midThrew = threw; out.midCreate = createCalls;

    cloud.auth.getSession = oS; cloud.auth.getUser = oU;
    cloud.auth.refreshSession = oR; cloud.llm.chat.completions.create = oC;
    document.getElementById("msgs").innerHTML = "";
    return JSON.stringify(out);
  })()`, 45000));
  check("401 判定为登录失效", heal.isAuth401 === true);
  check("login_required 判定为登录失效", heal.isAuthLogin === true);
  check("普通网络错误不误判成登录失效", heal.isAuthOther === false);
  check("用户主动停止不误判成登录失效", heal.isAuthAbort === false);
  check("续期成功返回 true", heal.healOk === true);
  check("续期失败返回 false", heal.healFail === false);
  check("续期成功后登录态还在", heal.stillUser === true);
  check("401 后自动续期并重试，回复成功送达", heal.retryText === "续上了", heal.retryText);
  check("重试只发两次请求（原请求 + 1 次重试）", heal.retryCreate === 2, String(heal.retryCreate));
  check("重试前只续期一次", heal.retryRefresh === 1, String(heal.retryRefresh));
  check("持续 401 时只重试一次就放弃", heal.hardThrew === true && heal.hardCreate === 2, "calls=" + heal.hardCreate);
  check("已经吐字后的 401 不再重试（不重复吐字）", heal.midThrew === true && heal.midCreate === 1, "calls=" + heal.midCreate);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  try { child.kill(); } catch (e) {}
  try { mockServer.close(); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
