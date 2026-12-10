/* 探针：穿透状态链路逐值检查 */
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const ROOT = path.join(__dirname, "..");
const EXE = path.join(ROOT, "node_modules", "electron", "dist", "electron.exe");
const ARGS = ["--remote-debugging-port=9467", ROOT];
const PORT = 9467;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(p) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port: PORT, path: p, timeout: 3000 }, (res) => {
      let d = ""; res.on("data", (c) => (d += c)); res.on("end", () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("timeout")));
  });
}
function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} reject(new Error("cdp timeout")); }, 15000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (m.result && m.result.exceptionDetails) reject(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400)));
      else resolve(m.result && m.result.result ? m.result.result.value : undefined);
    };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("ws error")); };
  });
}
const env = Object.assign({}, process.env);
delete env.ELECTRON_RUN_AS_NODE;

(async () => {
  const child = spawn(EXE, ARGS, { env, stdio: "ignore", cwd: ROOT });
  let targets = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try { targets = await getJson("/json/list"); if (targets && targets.some((t) => t.url.includes("pet.html"))) break; } catch (e) {}
  }
  const petT = (targets || []).find((t) => t.url.includes("pet.html"));
  if (!petT) { console.log("❌ no pet target"); child.kill(); process.exit(1); }
  await sleep(1500);
  const E = (expr) => cdpEval(petT.webSocketDebuggerUrl, expr);

  await E(`S.scale = 1; savePrefs(); menuMode = null; applyScale(); prefs.hover = false; savePrefs(); nextDecide = 1e12; S.nextIdleFun = 1e12; "ok"`);
  await sleep(400);

  const info = JSON.parse(await E(`(() => {
    const r = fishRect();
    const fx = Math.round((r.left + r.right) / 2), fy = Math.round((r.top + r.bottom) / 2);
    const p = pet.getBoundingClientRect();
    const gx = Math.round((r.left + r.right) / 2), gy = Math.round(p.top + 6);
    return JSON.stringify({
      screenX: window.screenX, screenY: window.screenY,
      fish: { x: fx, y: fy, hit: hitTest(fx, fy) },
      gap: { x: gx, y: gy, hit: hitTest(gx, gy) },
      clip: curClipName,
    });
  })()`));
  console.log("screenX/Y:", info.screenX, info.screenY, "| clip:", info.clip);
  console.log("fish pt:", JSON.stringify(info.fish), " gap pt:", JSON.stringify(info.gap));

  const dispatch = (p) => E(`window.dispatchEvent(new MouseEvent("mousemove", { clientX: ${p.x}, clientY: ${p.y}, screenX: ${p.x + info.screenX}, screenY: ${p.y + info.screenY}, bubbles: true })); "ok"`);

  await dispatch(info.fish);
  let r1 = JSON.parse(await E(`JSON.stringify({ ignoring, lastSX: lastMouse.sx, lastSY: lastMouse.sy, screenX: window.screenX, nfish: nearFishScreen(lastMouse.sx, lastMouse.sy) })`));
  console.log("鱼点 mousemove 后:", JSON.stringify(r1));
  await sleep(200);
  let r2 = JSON.parse(await E(`JSON.stringify({ ignoring, nfish: nearFishScreen(lastMouse.sx, lastMouse.sy) })`));
  console.log("等 200ms 后（loop 校正）:", JSON.stringify(r2));

  await dispatch(info.gap);
  let r3 = JSON.parse(await E(`JSON.stringify({ ignoring, nfish: nearFishScreen(lastMouse.sx, lastMouse.sy) })`));
  console.log("透明点 mousemove 后:", JSON.stringify(r3));
  await sleep(200);
  let r4 = JSON.parse(await E(`JSON.stringify({ ignoring, nfish: nearFishScreen(lastMouse.sx, lastMouse.sy) })`));
  console.log("等 200ms 后:", JSON.stringify(r4));

  child.kill();
  process.exit(0);
})().catch((e) => { console.error("PROBE FAIL:", e.message); process.exit(2); });
