/**
 * 验证 1.1.19：浏览器登录的「剪贴板自动抓取」链路
 *   ① preload 暴露 clipboardRead / clipboardWrite，主进程读写一致
 *   ② isCallbackUrl 判定矩阵（正/负样本、hash 里的 code、外部域名不认）
 *   ③ 打开弹窗时剪贴板里是无关文字 → 弹窗在、不提交
 *   ④ 用户在浏览器 Ctrl+C 复制回调链接 → 1 秒内自动填入并自动提交、弹窗关闭
 *   ⑤ 重开弹窗且剪贴板里已是同一链接（旧链接）→ 只填入不提交
 *   ⑥ 点「读剪贴板」按钮：有回调就填入；没有就提示
 *   ⑦ 没有 code 的地址不当作回调
 *   ⑧ 带 error= 的失败回调 → 自动提交被拦下并给中文提示
 *   ⑨ 取消 → 返回 null、pasteWaiter 清空、轮询停止
 * 用法：node build/_verify_paste.js [打包目录]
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
    const p = path.join(base, name);
    if (fs.existsSync(p)) return p;
  }
  return path.join(base, "DafeiyuPet.exe");
}
const PORT = 9493;
const EXE = OUT ? pickExe(OUT) : path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const ARGS = OUT ? ["--remote-debugging-port=" + PORT] : ["--remote-debugging-port=" + PORT, ROOT];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CB = "https://dafeiyu-pet-44081.app.workbuddy.host/?provider=workbuddy&code=FAKE_CODE_123&state=FAKE_STATE_456";
const CB_ERR = "https://dafeiyu-pet-44081.app.workbuddy.host/?provider=workbuddy&error=access_denied&state=FAKE_STATE_456";
const CB_NOCODE = "https://dafeiyu-pet-44081.app.workbuddy.host/?provider=workbuddy&state=FAKE_STATE_456";

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log("  ✅ " + name + (detail ? "  → " + detail : "")); }
  else { fail++; console.log("  ❌ " + name + "  → " + String(detail).slice(0, 400)); }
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
        reject(new Error(((d.exception && d.exception.description) || d.text || "异常").slice(0, 400)));
      } else resolve(m.result && m.result.result ? m.result.result.value : undefined);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
  });
}

(async () => {
  if (!fs.existsSync(EXE)) { console.log("找不到 electron.exe：" + EXE); process.exit(1); }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const udd = path.join(require("os").tmpdir(), "dfy-verify-paste-" + Date.now());
  const child = spawn(EXE, ["--remote-debugging-port=" + PORT, "--user-data-dir=" + udd, ROOT], {
    env, stdio: "ignore", cwd: ROOT,
  });

  let pet = null, chat = null;
  for (let i = 0; i < 60 && !pet; i++) {
    await sleep(400);
    try { const t = await getJson("/json/list"); pet = (t || []).find((x) => x.url.includes("pet.html")); } catch (e) {}
  }
  check("桌宠窗口起来", !!pet, pet && pet.url);
  if (!pet) { try { child.kill(); } catch (e) {} process.exit(1); }

  /* pet 页的 preload 有时还没挂好，openChat 要多催几次 */
  for (let round = 0; round < 8 && !chat; round++) {
    await cdpEval(pet.webSocketDebuggerUrl, "window.dafeiyu && window.dafeiyu.openChat(); 1").catch(() => {});
    for (let i = 0; i < 12 && !chat; i++) {
      await sleep(500);
      try { const t = await getJson("/json/list"); chat = (t || []).find((x) => x.url.includes("chat.html")); } catch (e) {}
    }
  }
  check("聊天窗口起来", !!chat, chat && chat.url);
  if (!chat) { try { child.kill(); } catch (e) {} process.exit(1); }

  const W = chat.webSocketDebuggerUrl;

  /* chat.html 主脚本排在 CDN SDK 之后，网络慢时要等它注册出来 */
  let ready = false;
  for (let i = 0; i < 80 && !ready; i++) {
    await sleep(500);
    ready = await cdpEval(W, "typeof askPasteCallback === 'function' && typeof isCallbackUrl === 'function'").catch(() => false);
  }
  check("登录相关函数注册完成", !!ready, ready ? "" : "30s 内没等到（CDN 卡住？）");
  if (!ready) { try { child.kill(); } catch (e) {} process.exit(1); }

  /* ① preload / 主进程剪贴板 */
  const api = await cdpEval(W, "({r: typeof window.dafeiyu.clipboardRead, w: typeof window.dafeiyu.clipboardWrite})");
  check("preload 暴露 clipboardRead / clipboardWrite", api && api.r === "function" && api.w === "function", JSON.stringify(api));

  const rt = await cdpEval(W, `(async () => {
    await window.dafeiyu.clipboardWrite("DFY_CLIP_TEST_中文_42");
    const r = await window.dafeiyu.clipboardRead();
    return { ok: !!r.ok, text: r.text };
  })()`);
  check("主进程剪贴板读写一致（含中文）", rt && rt.ok && rt.text === "DFY_CLIP_TEST_中文_42", JSON.stringify(rt));

  /* ② 判定矩阵 */
  const mtx = await cdpEval(W, `(() => {
    const cases = [
      [${JSON.stringify(CB)}, true, "标准回调"],
      [${JSON.stringify(CB_ERR)}, true, "失败回调也算回调"],
      ["https://dafeiyu-pet-44081.app.workbuddy.host/?provider=workbuddy&state=x", false, "没有 code/error"],
      ["https://evil.example.com/?code=abc&state=xyz", false, "外部域名不认"],
      ["随便一段话 code=x", false, "不是链接"],
      ["https://dafeiyu-pet-44081.app.workbuddy.host/#code=abc&state=def", true, "hash 里的 code"],
      ["", false, "空串"],
    ];
    return cases.map(([u, want, name]) => ({ name, want, got: isCallbackUrl(u) }));
  })()`);
  (mtx || []).forEach((c) => check("isCallbackUrl：" + c.name, c.got === c.want, "want=" + c.want + " got=" + c.got));

  /* ③ 打开弹窗，剪贴板是无关文字 */
  await cdpEval(W, `window.dafeiyu.clipboardWrite("hello 这段不是链接")`);
  const s3 = await cdpEval(W, `(async () => {
    window.__p = { v: "PENDING" };
    askPasteCallback().then(v => { window.__p.v = v; });
    await new Promise(r => setTimeout(r, 1000));
    return {
      show: document.getElementById("paste-box").classList.contains("show"),
      val: document.getElementById("paste-url").value,
      waiter: !!pasteWaiter,
      resolved: window.__p.v,
      hint: (document.querySelector("#paste-box p.ok") || {}).textContent || "",
    };
  })()`);
  check("弹窗打开且未误提交", s3 && s3.show === true && s3.val === "" && s3.resolved === "PENDING", JSON.stringify(s3));
  check("弹窗里写明「链接不完整」是正常的", !!(s3 && /链接不完整/.test(s3.hint)), s3 && s3.hint.slice(0, 40));

  /* ④ 用户复制回调链接 → 自动完成 */
  const s4 = await cdpEval(W, `(async () => {
    await window.dafeiyu.clipboardWrite(${JSON.stringify(CB)});
    await new Promise(r => setTimeout(r, 1800));
    return {
      resolved: window.__p.v,
      show: document.getElementById("paste-box").classList.contains("show"),
      waiterNull: pasteWaiter === null,
    };
  })()`);
  check("复制后被自动读取并提交", s4 && s4.resolved === CB, s4 && String(s4.resolved).slice(0, 60));
  check("提交后弹窗自动关闭、等待器清空", s4 && s4.show === false && s4.waiterNull === true, JSON.stringify(s4));

  /* ⑤ 重开弹窗：剪贴板里还是同一条旧链接 → 只填入不提交 */
  const s5 = await cdpEval(W, `(async () => {
    window.__q = { v: "PENDING" };
    askPasteCallback().then(v => { window.__q.v = v; });
    await new Promise(r => setTimeout(r, 1300));
    return {
      show: document.getElementById("paste-box").classList.contains("show"),
      val: document.getElementById("paste-url").value,
      resolved: window.__q.v,
      tag: document.getElementById("paste-auto").textContent,
    };
  })()`);
  check("旧链接只填入、不自动提交", s5 && s5.show === true && s5.val === CB && s5.resolved === "PENDING", JSON.stringify(s5));
  check("填入时给出「已自动读取」提示", !!(s5 && /已自动读取/.test(s5.tag)), s5 && s5.tag);

  /* ⑥ 「读剪贴板」按钮：剪贴板没有回调时给中文提示 */
  const s6 = await cdpEval(W, `(async () => {
    await window.dafeiyu.clipboardWrite("这只是一句普通文字");
    document.getElementById("paste-clip").click();
    await new Promise(r => setTimeout(r, 600));
    return { err: document.getElementById("paste-err").textContent, resolved: window.__q.v };
  })()`);
  check("剪贴板无回调时按钮给提示", !!(s6 && /复制/.test(s6.err || "")), s6 && s6.err);

  /* ⑦ 没有 code 的地址不触发自动化 */
  const s7 = await cdpEval(W, `(async () => {
    await window.dafeiyu.clipboardWrite(${JSON.stringify(CB_NOCODE)});
    await new Promise(r => setTimeout(r, 1400));
    return { resolved: window.__q.v, show: document.getElementById("paste-box").classList.contains("show") };
  })()`);
  check("无 code 的地址不会被当成回调", s7 && s7.resolved === "PENDING" && s7.show === true, JSON.stringify(s7));

  /* ⑧ 失败回调（error=）→ 拦下并给提示 */
  const s8 = await cdpEval(W, `(async () => {
    await window.dafeiyu.clipboardWrite(${JSON.stringify(CB_ERR)});
    await new Promise(r => setTimeout(r, 1600));
    return {
      resolved: window.__q.v,
      show: document.getElementById("paste-box").classList.contains("show"),
      err: document.getElementById("paste-err").textContent,
      val: document.getElementById("paste-url").value,
    };
  })()`);
  check("失败回调被拦下，不交出去换会话", s8 && s8.resolved === "PENDING" && s8.show === true, JSON.stringify(s8));
  check("失败回调给出中文说明", !!(s8 && /失败回调|error/.test(s8.err || "")), s8 && s8.err);

  /* ⑨ 取消 */
  const s9 = await cdpEval(W, `(async () => {
    document.getElementById("paste-cancel").click();
    await new Promise(r => setTimeout(r, 300));
    return {
      resolved: window.__q.v,
      show: document.getElementById("paste-box").classList.contains("show"),
      waiterNull: pasteWaiter === null,
    };
  })()`);
  check("取消返回 null 并关闭弹窗", s9 && s9.resolved === null && s9.show === false, JSON.stringify(s9));
  check("取消后等待器清空（轮询已停）", s9 && s9.waiterNull === true, JSON.stringify(s9));

  /* 恢复剪贴板，别给主人留垃圾 */
  await cdpEval(W, `window.dafeiyu.clipboardWrite("")`).catch(() => {});

  console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
  try { child.kill(); } catch (e) {}
  await sleep(300);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log("探针异常：" + (e && e.message)); process.exit(1); });
