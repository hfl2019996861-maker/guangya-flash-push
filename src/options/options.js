import { GITHUB_URL } from "../shared/app-meta.js";

// 光鸭闪推 - 设置页逻辑（事件驱动，改动自动保存）

const $ = (id) => document.getElementById(id);
const send = (msg) => chrome.runtime.sendMessage(msg);

let settings = null;
let blacklistTimer = 0;
let blacklistDirty = false;
let httpExtsTimer = 0;
let httpExtsDirty = false;

const FIELD_MAP = {
  optConfirm: "confirmBeforePush",
  optNotify: "notifyOnSuccess",
  optAutoRefresh: "autoRefresh",
  optSniffEnabled: "sniffEnabled",
  optSniffMagnet: "sniffMagnet",
  optSniffEd2k: "sniffEd2k",
  optSniffThunder: "sniffThunder",
  optSniffHttp: "sniffHttp",
  optSniffBareHash: "sniffBareHash",
  optPlainText: "sniffPlainText",
  optPanel: "showPagePanel",
  optDebug: "debugMode",
};

function showToast(text, isErr) {
  const el = $("toast");
  el.textContent = text;
  el.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(el._t);
  el._t = setTimeout(() => (el.className = "toast"), 1800);
}

// ---------- 账号与设置加载 ----------

async function load() {
  const state = await send({ type: "GY_GET_STATE" }).catch(() => null);
  settings = state?.settings || {};

  const el = $("accountStatus");
  if (state?.loggedIn) {
    const name = state.userInfo?.nickname || `账号 ${(state.creds?.sub || "").slice(0, 8)}`.trim();
    const exp = state.creds?.expiresAt
      ? `，token 有效期至 ${new Date(state.creds.expiresAt).toLocaleString()}`
      : "";
    const rt = `，refresh_token：${state.creds?.hasRefreshToken ? "正常" : "缺失"}`;
    el.className = "account-status ok";
    el.textContent = "";
    const avatar = state.userInfo?.avatar;
    try {
      const avatarUrl = new URL(avatar);
      const trusted =
        avatarUrl.protocol === "https:" &&
        (avatarUrl.hostname === "guangyapan.com" ||
          avatarUrl.hostname.endsWith(".guangyapan.com"));
      if (trusted) {
        const img = document.createElement("img");
        img.src = avatarUrl.href;
        img.alt = "";
        img.className = "acc-avatar";
        img.referrerPolicy = "no-referrer";
        img.onerror = () => img.remove();
        el.appendChild(img);
      }
    } catch {}
    el.appendChild(
      document.createTextNode(`✓ 已登录：${name || "光鸭云盘账号"}${rt}${exp}`)
    );
    $("btnLogout").style.display = "";
  } else {
    el.textContent = "未登录 —— 请打开光鸭云盘网页版登录，插件会自动同步";
    el.className = "account-status err";
    $("btnLogout").style.display = "none";
  }

  for (const [id, key] of Object.entries(FIELD_MAP)) {
    const field = $(id);
    if (field && document.activeElement !== field) field.checked = !!settings[key];
  }
  if (!blacklistDirty && document.activeElement !== $("optBlacklist")) {
    $("optBlacklist").value = settings.blacklist || "";
  }
  if (!httpExtsDirty && document.activeElement !== $("optHttpExts")) {
    $("optHttpExts").value = settings.sniffHttpExts || "";
  }

  $("debugPanels").style.display = settings.debugMode ? "" : "none";
}

// ---------- 自动保存 ----------

async function savePatch(patch) {
  const resp = await send({ type: "GY_UPDATE_SETTINGS", patch }).catch(() => null);
  if (resp?.ok) {
    settings = resp.settings;
    if ("blacklist" in patch) blacklistDirty = false;
    if ("sniffHttpExts" in patch) httpExtsDirty = false;
    showToast("✓ 已保存");
  } else {
    showToast("保存失败，请重试", true);
  }
}

for (const [id, key] of Object.entries(FIELD_MAP)) {
  $(id)?.addEventListener("change", () => {
    savePatch({ [key]: $(id).checked });
    if (id === "optDebug") {
      $("debugPanels").style.display = $(id).checked ? "" : "none";
      if ($(id).checked) loadDebugPanels();
    }
  });
}

$("optBlacklist").addEventListener("input", () => {
  blacklistDirty = true;
  clearTimeout(blacklistTimer);
  blacklistTimer = setTimeout(() => savePatch({ blacklist: $("optBlacklist").value.trim() }), 800);
});

$("optBlacklist").addEventListener("blur", () => {
  if (!blacklistDirty) return;
  clearTimeout(blacklistTimer);
  savePatch({ blacklist: $("optBlacklist").value.trim() });
});

$("optHttpExts").addEventListener("input", () => {
  httpExtsDirty = true;
  clearTimeout(httpExtsTimer);
  httpExtsTimer = setTimeout(
    () => savePatch({ sniffHttpExts: $("optHttpExts").value.trim() }),
    800
  );
});

$("optHttpExts").addEventListener("blur", () => {
  if (!httpExtsDirty) return;
  clearTimeout(httpExtsTimer);
  savePatch({ sniffHttpExts: $("optHttpExts").value.trim() });
});

window.addEventListener("pagehide", () => {
  const patch = {};
  if (blacklistDirty) {
    clearTimeout(blacklistTimer);
    patch.blacklist = $("optBlacklist").value.trim();
  }
  if (httpExtsDirty) {
    clearTimeout(httpExtsTimer);
    patch.sniffHttpExts = $("optHttpExts").value.trim();
  }
  if (Object.keys(patch).length) {
    send({ type: "GY_UPDATE_SETTINGS", patch }).catch(() => {});
  }
});

// ---------- 账号与历史操作 ----------

$("btnOpenLogin").addEventListener("click", () => send({ type: "GY_OPEN_LOGIN" }));

$("btnClearHistory").addEventListener("click", async () => {
  if (!confirm("确定清除本地推送去重历史？清除后页面将不再显示“已推过”标记。")) return;
  const resp = await send({ type: "GY_CLEAR_HISTORY" }).catch(() => null);
  showToast(resp?.ok ? "✓ 已清除推送历史" : "清除失败", !resp?.ok);
});

$("optionsGithub").href = GITHUB_URL;

$("btnOptionsCheckUpdate").addEventListener("click", async () => {
  const button = $("btnOptionsCheckUpdate");
  const status = $("updateStatus");
  button.disabled = true;
  button.textContent = "检查中…";
  status.textContent = "正在请求 GitHub 最新 Release…";
  const resp = await send({ type: "GY_CHECK_UPDATE", force: true }).catch(() => null);
  button.disabled = false;
  button.textContent = "检查更新";
  if (!resp?.ok) {
    status.textContent = `检查失败：${resp?.error || "网络异常"}`;
    return;
  }
  status.textContent = resp.update.updateAvailable
    ? `发现新版本 v${resp.update.latestVersion}，当前 v${resp.update.currentVersion}。`
    : `已是最新版本 v${resp.update.currentVersion}。`;
});

$("btnRefresh").addEventListener("click", async () => {
  const btn = $("btnRefresh");
  btn.disabled = true;
  btn.textContent = "续期中…";
  try {
    const resp = await send({ type: "GY_FORCE_REFRESH" }).catch(() => null);
    if (resp?.ok) {
      showToast(
        `✓ 续期成功，新有效期至 ${resp.expiresAt ? new Date(resp.expiresAt).toLocaleString() : "未知"}`
      );
    } else {
      showToast(resp?.error || "续期失败，请重新打开网页版登录", true);
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "立即续期 Token";
    load();
  }
});

$("btnLogout").addEventListener("click", async () => {
  if (!confirm("确定清除插件中保存的登录态？（不影响网页版登录）")) return;
  await send({ type: "GY_LOGOUT" }).catch(() => {});
  load();
});

$("btnImport").addEventListener("click", async () => {
  const raw = $("importToken").value.trim();
  if (!raw) {
    showToast("请粘贴 access_token", true);
    return;
  }
  const [accessToken, refreshToken] = raw.split(/\s+/);
  const resp = await send({ type: "GY_IMPORT_CREDS", accessToken, refreshToken }).catch(() => null);
  if (resp?.ok) {
    showToast("✓ 导入成功");
    $("importToken").value = "";
    load();
  } else {
    showToast(resp?.error || "导入失败", true);
  }
});

// ---------- 调试面板（修复漏读 gyUserRaw） ----------

async function loadDebugPanels() {
  if (!settings?.debugMode) return;
  const store = await chrome.storage.local.get([
    "gyCaptureLog",
    "gyDiag",
    "gyCredShape",
    "gyUserRaw",
  ]);

  const cap = store.gyCaptureLog;
  $("captureLogPre").textContent = cap
    ? `${new Date(cap.at).toLocaleTimeString()} access:${cap.accessLen}字符 refresh:${cap.hasRefresh ? cap.refreshLen + "字符" : "无"}`
    : "（尚未收到网页版凭证消息）";

  const diag = store.gyDiag;
  $("diagPre").textContent = diag
    ? `页面: ${diag.url}\n识别: ${diag.found} 个\n链接: ${(diag.labels || []).join(" | ") || "无"}\n错误: ${diag.lastError || "无"}`
    : "（打开任意网页后显示最近一次嗅探信息）";

  const userRaw = store.gyUserRaw;
  $("userRawPre").textContent = userRaw
    ? `${new Date(userRaw.at).toLocaleTimeString()} ${JSON.stringify(userRaw.fields)}`
    : "（触发一次状态刷新后显示）";

  const shape = store.gyCredShape;
  $("shapePre").textContent = shape
    ? `存储键: ${shape.key}\n结构: ${JSON.stringify(shape.shape)}\n提取: ${JSON.stringify(shape.capture || "-")}`
    : "（打开一次光鸭云盘网页版后显示）";
}

// ---------- 启动（用 storage.onChanged 替代 5 秒轮询） ----------

load().then(() => loadDebugPanels());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.creds || changes.userInfo || changes.settings) {
    load().then(() => loadDebugPanels());
    return;
  }
  if (changes.gyCaptureLog || changes.gyDiag || changes.gyCredShape || changes.gyUserRaw) {
    loadDebugPanels();
  }
});
