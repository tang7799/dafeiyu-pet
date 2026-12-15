// 中继流程探针：用真实的 oauth 分区（带用户登录 cookie）走一遍授权链，
// 不做任何 preventDefault，看最终回跳 URL 到底长什么样。
const { app, BrowserWindow, session } = require("electron");
const crypto = require("crypto");
const fs = require("fs");

const USERDATA = "C:\\Users\\Administrator\\AppData\\Roaming\\dafeiyu-desktop-pet";
const OUT = "C:\\Users\\Administrator\\AppData\\Local\\Temp\\oauth_probe.txt";
const RELAY = "https://www.workbuddy.cn/v2/as/genie-baas/oauth";
const CB = "https://dafeiyu-pet-44081.app.workbuddy.host/";

const lines = [];
function w(s) {
  lines.push(new Date().toISOString() + "  " + s);
  try { fs.writeFileSync(OUT, lines.join("\n") + "\n", "utf8"); } catch (e) {}
}
function mask(u) {
  try {
    const x = new URL(u);
    for (const k of ["code", "state", "code_challenge"]) {
      const v = x.searchParams.get(k);
      if (v) x.searchParams.set(k, v.slice(0, 8) + "…(" + v.length + ")");
    }
    return x.toString();
  } catch (e) { return u; }
}

app.setPath("userData", USERDATA);

const b64u = (b) => Buffer.from(b).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

app.whenReady().then(() => {
  const verifier = b64u(crypto.randomBytes(32));
  const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
  const url = new URL(RELAY + "/authorize");
  url.searchParams.set("provider", "workbuddy");
  url.searchParams.set("callback_url", CB);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");

  w("start url: " + mask(url.toString()));
  w("verifier len=" + verifier.length + " challenge=" + challenge.slice(0, 12) + "…");

  const ses = session.fromPartition("persist:dafeiyu-oauth");
  // 记录真正发出的网络请求（判断回调页是否被实际请求过）
  ses.webRequest.onBeforeRequest((d, cb) => {
    const u = d.url;
    if (u.indexOf("workbuddy") >= 0 && u.indexOf("_next") < 0 && u.indexOf(".js") < 0 && u.indexOf(".css") < 0 && u.indexOf(".png") < 0) {
      w("REQ [" + d.resourceType + "] " + mask(u).slice(0, 220));
    }
    cb({});
  });

  const bw = new BrowserWindow({
    width: 460, height: 700, show: true, autoHideMenuBar: true,
    webPreferences: { nodeIntegration: false, contextIsolation: true, partition: "persist:dafeiyu-oauth" },
  });
  bw.webContents.on("will-redirect", (_e, u) => w("will-redirect  " + mask(u)));
  bw.webContents.on("will-navigate", (_e, u) => w("will-navigate  " + mask(u)));
  bw.webContents.on("did-navigate", (_e, u) => w("did-navigate   " + mask(u)));
  bw.webContents.on("did-fail-load", (_e, code, desc, u) => w("did-fail-load  " + code + " " + desc + " " + mask(u || "")));
  bw.webContents.on("did-finish-load", () => w("did-finish-load " + mask(bw.webContents.getURL())));

  bw.loadURL(url.toString()).catch((e) => w("loadURL err " + e.message));

  setTimeout(() => {
    w("--- 结束（25s）最终 URL: " + mask(bw.webContents.getURL()));
    try { if (!bw.isDestroyed()) bw.close(); } catch (e) {}
    app.quit();
  }, 25000);
});
