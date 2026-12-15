// 验证：will-redirect 里 close 窗口是否会打断 preventDefault（导致回调请求真的发出去）
// 对照 A = 现在的写法（onNav 内部 finish→close，返回后再 preventDefault）
// 对照 B = 先 preventDefault，再异步 close
const { app, BrowserWindow, session } = require("electron");
const http = require("http");
const fs = require("fs");

const OUT = "C:\\Users\\Administrator\\AppData\\Local\\Temp\\capture_probe.txt";
const CB = "https://dafeiyu-pet-44081.app.workbuddy.host/";
const lines = [];
const w = (s) => { lines.push(s); try { fs.writeFileSync(OUT, lines.join("\n") + "\n", "utf8"); } catch (e) {} };

app.commandLine.appendSwitch("disable-http-cache");

function server() {
  return new Promise((res) => {
    const s = http.createServer((req, r) => {
      if (req.url.startsWith("/go")) {
        r.writeHead(302, { Location: CB + "?provider=workbuddy&code=FAKE&state=FAKE" });
        r.end();
      } else { r.writeHead(200); r.end("ok"); }
    });
    s.listen(9500, "127.0.0.1", () => res(s));
  });
}

async function run(mode) {
  const part = "probe-" + mode + "-" + Date.now();
  const ses = session.fromPartition(part);
  let hitCallback = 0;
  ses.webRequest.onBeforeRequest((d, cb) => {
    if (d.url.startsWith(CB)) { hitCallback++; w(`[${mode}] REQ 回调地址 resourceType=${d.resourceType}`); }
    cb({});
  });

  const bw = new BrowserWindow({ show: false, webPreferences: { partition: part } });
  let done = false;
  const finish = (u) => { if (done) return; done = true; w(`[${mode}] finish url=${String(u).slice(0, 60)}`); try { if (!bw.isDestroyed()) bw.close(); } catch (e) {} };

  if (mode === "A") {
    // 当前生产代码逻辑
    const onNav = (u) => { if (u && u.startsWith(CB)) { finish(u); return true; } return false; };
    bw.webContents.on("will-redirect", (ev, u) => { if (onNav(u)) ev.preventDefault(); });
    bw.webContents.on("will-navigate", (ev, u) => { if (onNav(u)) ev.preventDefault(); });
  } else {
    // 修正逻辑：先拦，再异步关窗
    bw.webContents.on("will-redirect", (ev, u) => {
      if (u && u.startsWith(CB)) { ev.preventDefault(); w(`[${mode}] preventDefault 已调用`); setImmediate(() => finish(u)); }
    });
    bw.webContents.on("will-navigate", (ev, u) => {
      if (u && u.startsWith(CB)) { ev.preventDefault(); w(`[${mode}] preventDefault 已调用(nav)`); setImmediate(() => finish(u)); }
    });
  }

  await bw.loadURL("http://127.0.0.1:9500/go").catch((e) => w(`[${mode}] load err ${e.message}`));
  await new Promise((r) => setTimeout(r, 3000));
  w(`[${mode}] 结果：回调地址被实际请求 ${hitCallback} 次`);
  try { ses.webRequest.onBeforeRequest(null); } catch (e) {}
  try { if (!bw.isDestroyed()) bw.close(); } catch (e) {}
  return hitCallback;
}

app.on("window-all-closed", () => { /* 保持运行，等两轮跑完 */ });

app.whenReady().then(async () => {
  const srv = await server();
  const a = await run("A");
  const b = await run("B");
  w(`\n=== 汇总 ===\nA(当前写法) 发出回调请求：${a} 次\nB(先拦后关) 发出回调请求：${b} 次`);
  srv.close();
  app.quit();
});
