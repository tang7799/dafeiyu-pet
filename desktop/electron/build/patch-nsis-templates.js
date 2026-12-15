#!/usr/bin/env node
/**
 * patch-nsis-templates.js — 大肥鱼桌宠 1.1.21 起使用
 *
 * 背景（事件日志证据）：
 *   DafeiyuPet-Setup 在部分机器上双击后 1 秒内崩溃退出（“点了没反应”）：
 *   AppCrash: System.dll, 0xc0000005, 偏移 00001621/00001581（2018 版与 2025 版 System.dll 均中招）。
 *   崩溃发生在 .onInit（窗口还没画出来），当时仅加载了 UAC.dll + System.dll，
 *   对应 electron-builder 模板里两处 System.dll 插件调用：
 *     1) include/allowOnlyOneInstallerInstance.nsh：System::Call kernel32::CreateMutex / user32::GetWindowText
 *     2) multiUser.nsh setInstallModePerUser：System::Store S + SHGetKnownFolderPath + '*$2(&w1024 .s)' + Store L
 *   另外「为所有用户 / 仅为当前用户」选择页会加载 2018 版 nsDialogs.dll 并调用
 *   System::Call advapi32::GetUserName —— 1.1.0 时代 nsDialogs 就出过崩溃，一并绕开。
 *
 * 做法：
 *   - multiUser.nsh：per-user 默认目录改为直接拼 "$LocalAppData\Programs\${APP_FILENAME}"，不再调 System 插件
 *   - allowOnlyOneInstallerInstance.nsh：去掉 CreateMutex / FindWindow / GetWindowText，只保留 BringToFront
 *   - build/installer.nsh 中定义 customInstallMode（固定“仅当前用户”）以跳过安装模式选择页
 *
 * 幂等：已打过补丁则直接跳过。每次 npm install 覆盖 node_modules 后、打包前重新执行本脚本即可：
 *   node build/patch-nsis-templates.js
 */
const fs = require("fs");
const path = require("path");

const MARK = "[Dudu-1.1.21]";
const nsisDir = path.join(
  path.dirname(require.resolve("app-builder-lib/package.json")),
  "templates",
  "nsis"
);

let changed = 0;

function patchFile(rel, marker, transform) {
  const file = path.join(nsisDir, rel);
  if (!fs.existsSync(file)) {
    console.error("[patch-nsis] MISSING: " + file);
    process.exitCode = 1;
    return;
  }
  const raw = fs.readFileSync(file);
  const crlf = raw.includes("\r\n");
  let text = raw.toString("utf8").replace(/\r\n/g, "\n");
  if (text.includes(marker)) {
    console.log("[patch-nsis] already patched: " + rel);
    return;
  }
  const next = transform(text);
  if (next === text) {
    console.error("[patch-nsis] anchor not found in " + rel + " — 模板版本可能已变化，需要人工检查");
    process.exitCode = 1;
    return;
  }
  const out = crlf ? next.replace(/\n/g, "\r\n") : next;
  fs.writeFileSync(file, out, "utf8");
  console.log("[patch-nsis] patched: " + rel);
  changed++;
}

/* 1) multiUser.nsh：per-user 安装目录不再调用 System::Store / SHGetKnownFolderPath / '*$2(&w1024 .s)' */
patchFile("multiUser.nsh", MARK, (t) => {
  const startAnchor = '      StrCpy $0 "$LocalAppData\\Programs"\n';
  const endAnchor = '      StrCpy $INSTDIR "$0\\${APP_FILENAME}"\n';
  const i = t.indexOf(startAnchor);
  const j = t.indexOf(endAnchor, i + startAnchor.length);
  if (i < 0 || j < 0) return t;
  const rep =
    "      # " + MARK + " 不调用 System.dll 插件：移除 System::Store / SHGetKnownFolderPath / *$2(&w.. .s)，\n" +
    "      # 这些调用曾在 .onInit 阶段触发 0xc0000005（见 CHANGELOG 1.1.21）；直接拼装默认目录，结果等价。\n" +
    '      StrCpy $INSTDIR "$LocalAppData\\Programs\\${APP_FILENAME}"\n';
  return t.slice(0, i) + rep + t.slice(j + endAnchor.length);
});

/* 2) allowOnlyOneInstallerInstance.nsh：去掉 onInit 里的 System::Call（CreateMutex / GetWindowText / SetForegroundWindow） */
patchFile("include/allowOnlyOneInstallerInstance.nsh", MARK, (t) => {
  const re =
    /(!macro ALLOW_ONLY_ONE_INSTALLER_INSTANCE\n) {2}BringToFront\n[\s\S]*?( {2}launch:\n)(!macroend\n)/;
  if (!re.test(t)) return t;
  const rep =
    "$1" +
    "  # " + MARK + " 不再用 System.dll 插件做单实例检测（System::Call CreateMutex / GetWindowText 曾在\n" +
    "  # .onInit 阶段触发 0xc0000005，窗口都来不及出现）。只保留 BringToFront。\n" +
    "  BringToFront\n" +
    "$3";
  return t.replace(re, rep);
});

console.log("[patch-nsis] done, changed=" + changed);
