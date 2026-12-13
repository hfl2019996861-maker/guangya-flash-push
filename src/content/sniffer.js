// 光鸭闪推 - 页面磁力/ed2k/迅雷/直链嗅探
// 识别页面中的下载链接（a 标签、data 属性、输入框、纯文本、Shadow DOM），
// 在链接旁追加推送按钮，并提供右下角可展开筛选的批量推送面板。
// 所有页面 UI 使用 Shadow DOM + adoptedStyleSheets 隔离，自适应浅色/深色主题。

(() => {
  if (window.__gyFlashPushLoaded) return;
  if (!chrome?.runtime?.id) return;
  window.__gyFlashPushLoaded = true;

  const MAGNET_URI_RE = /magnet:\?[^\s"'<>]+/gi;
  const MAGNET_HASH_RE = /xt=urn:bt(?:ih|mh):([a-z0-9]{32,64})/i;
  const ED2K_RE = /ed2k:\/\/\|file\|([^|]+)\|(\d+)\|([a-f0-9]{32})\|[^"\s<>]*/gi;
  const THUNDER_RE = /thunder:\/\/[A-Za-z0-9+/=]{10,}/gi;
  const HTTP_URI_RE = /https?:\/\/[^\s"'<>]+/gi;
  const BARE_HASH_RE = /\b([a-fA-F0-9]{40})\b/g;

  const DEFAULT_HTTP_EXTS =
    "mp4,mkv,avi,mov,wmv,flv,webm,ts,m2ts,iso,zip,rar,7z,tar,gz,xz,apk,dmg,exe,msi,pdf,epub,flac,mp3,wav,torrent";

  const DEFAULTS = {
    sniffEnabled: true,
    sniffMagnet: true,
    sniffEd2k: true,
    sniffThunder: true,
    sniffHttp: false,
    sniffHttpExts: DEFAULT_HTTP_EXTS,
    sniffPlainText: true,
    sniffBareHash: false,
    showPagePanel: true,
    blacklist: "",
    debugMode: false,
  };

  const state = {
    settings: null,
    isBlacklisted: false,
    httpExtSet: new Set(DEFAULT_HTTP_EXTS.split(",")),
    found: new Map(), // key -> { url, raw, label, type, key }
    pushedKeys: new Set(),
    buttonsByKey: new Map(), // key -> Set<hostEl>
    dirtyRoots: new Set(),
    scanTimer: 0,
    shadowScanAt: 0,
    observer: null,
    shadowRoots: new Set(),
    lastScanAt: 0,
    scanCooldown: 1500,
    shadowInterval: 10000,
    pendingScan: false,
    fullScanned: false,
    anchorDebug: [],
    lastError: "",
  };

  const SCAN_MIN_COOLDOWN = 1500;
  const SCAN_MAX_COOLDOWN = 45000;
  const SHADOW_BUDGET = 4000;
  const SHADOW_MIN_INTERVAL = 10000;
  const SHADOW_IDLE_INTERVAL = 30000;

  let scannedEls = new WeakSet();
  const shadowChecked = new WeakSet();
  let domRewriteBroken = false;

  // ---------- 工具 ----------

  function safeDecodeURIComponent(str) {
    try {
      return decodeURIComponent(str);
    } catch {
      return str;
    }
  }

  function thunderInner(url) {
    try {
      const raw = atob(url.slice("thunder://".length));
      const bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        bytes[i] = raw.charCodeAt(i);
      }
      let d;
      try {
        d = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        d = raw;
      }
      if (d.startsWith("AA") && d.endsWith("ZZ")) d = d.slice(2, -2);
      return d || url;
    } catch {
      return url;
    }
  }

  function extractMagnetName(magnetUrl, fallback) {
    try {
      const idx = magnetUrl.indexOf("?");
      if (idx >= 0) {
        const params = new URLSearchParams(magnetUrl.slice(idx + 1));
        const dn = params.get("dn");
        if (dn && dn.trim()) return dn.trim();
      }
    } catch {}
    return fallback;
  }

  function isDownloadableHttp(rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      const pathname = u.pathname || "";
      const lastSeg = pathname.split("/").pop() || "";
      const dotIdx = lastSeg.lastIndexOf(".");
      if (dotIdx <= 0 || dotIdx === lastSeg.length - 1) return false;
      const ext = lastSeg.slice(dotIdx + 1).toLowerCase();
      return state.httpExtSet.has(ext);
    } catch {
      return false;
    }
  }

  function compileSettings(rawSettings) {
    const s = { ...DEFAULTS, ...(rawSettings || {}) };
    state.settings = s;

    // 预编译黑名单（当前页面 hostname 固定，只需算一次）
    const host = location.hostname;
    const patterns = (s.blacklist || "")
      .split(/\n+/)
      .map((line) => line.trim())
      .filter(Boolean);
    state.isBlacklisted = patterns.some((pat) => {
      try {
        const re = new RegExp(
          "^" + pat.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^.]*") + "$",
          "i"
        );
        return re.test(host);
      } catch {
        return false;
      }
    });

    // 预编译 HTTP 直链后缀白名单
    const exts = String(s.sniffHttpExts || DEFAULT_HTTP_EXTS)
      .split(/[\s,;|]+/)
      .map((x) => x.trim().replace(/^\./, "").toLowerCase())
      .filter(Boolean);
    state.httpExtSet = new Set(exts);
  }

  function syncPushedKeys(historyList) {
    state.pushedKeys = new Set((historyList || []).map((item) => item?.key).filter(Boolean));
    for (const [key, btnSet] of state.buttonsByKey.entries()) {
      const pushed = state.pushedKeys.has(key);
      for (const btn of btnSet) {
        if (!btn.isConnected) {
          btnSet.delete(btn);
          continue;
        }
        if (pushed && btn.getState && btn.getState() === "idle") {
          btn.setState("pushed");
        }
      }
    }
    if (drawerOpen) renderDrawerList();
  }

  async function loadSettings() {
    const { settings, pushHistory } = await chrome.storage.local.get(["settings", "pushHistory"]);
    compileSettings(settings);
    syncPushedKeys(pushHistory);
    applyEnabledState();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.settings) {
      compileSettings(changes.settings.newValue);
      applyEnabledState();
    }
    if (changes.pushHistory) {
      syncPushedKeys(changes.pushHistory.newValue);
    }
  });

  // ---------- 链接识别 ----------

  function parseAllLinks(text, { fromPlainText = false } = {}) {
    const s = state.settings;
    if (!s || !text) return [];
    const results = [];
    const seenRaw = new Set();

    const pushItem = (item) => {
      if (!item || seenRaw.has(item.raw)) return;
      seenRaw.add(item.raw);
      results.push(item);
    };

    if (s.sniffMagnet && /magnet:/i.test(text)) {
      for (const m of text.matchAll(MAGNET_URI_RE)) {
        const raw = m[0].replace(/[),.;!?'”》]+$/, "");
        const h = raw.match(MAGNET_HASH_RE);
        if (h) {
          pushItem({
            type: "magnet",
            url: raw,
            raw,
            key: "bt:" + h[1].toUpperCase(),
            label: extractMagnetName(raw, raw),
          });
        }
      }
    }

    if (s.sniffEd2k && /ed2k:\/\//i.test(text)) {
      for (const m of text.matchAll(ED2K_RE)) {
        const raw = m[0];
        pushItem({
          type: "ed2k",
          url: raw,
          raw,
          key: "ed2k:" + m[3].toUpperCase(),
          label: safeDecodeURIComponent(m[1]),
        });
      }
    }

    if (s.sniffThunder && /thunder:\/\//i.test(text)) {
      for (const m of text.matchAll(THUNDER_RE)) {
        const raw = m[0];
        const inner = thunderInner(raw);
        const mh = inner.match(MAGNET_HASH_RE);
        const key = mh ? "bt:" + mh[1].toUpperCase() : "url:" + inner;
        pushItem({
          type: "thunder",
          url: inner,
          raw,
          key,
          label: extractMagnetName(inner, inner),
        });
      }
    }

    if (s.sniffHttp && /https?:\/\//i.test(text)) {
      for (const m of text.matchAll(HTTP_URI_RE)) {
        const raw = m[0].replace(/[),.;!?'”》]+$/, "");
        if (!isDownloadableHttp(raw)) continue;
        let label = raw;
        try {
          label = safeDecodeURIComponent(new URL(raw).pathname.split("/").pop() || raw);
        } catch {}
        pushItem({
          type: "http",
          url: raw,
          raw,
          key: "url:" + raw,
          label,
        });
      }
    }

    if (s.sniffBareHash && results.length === 0) {
      // 仅在纯文本或短字段中识别孤立 40 位十六进制 InfoHash
      if (!fromPlainText || text.length <= 2000) {
        for (const m of text.matchAll(BARE_HASH_RE)) {
          const raw = m[1];
          const hash = raw.toUpperCase();
          // 排除明显不是 hash 的全同字符（如 40 个 0）
          if (/^([0-9A-F])\1{39}$/.test(hash)) continue;
          const url = `magnet:?xt=urn:btih:${hash}`;
          pushItem({
            type: "magnet",
            url,
            raw,
            key: "bt:" + hash,
            label: `InfoHash: ${hash.slice(0, 12)}…`,
          });
        }
      }
    }

    return results;
  }

  function parseLink(text) {
    return parseAllLinks(text)[0] || null;
  }

  // ---------- 扫描 ----------

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "TEXTAREA", "INPUT", "CODE"]);

  function isOwnEl(el) {
    return !el || !!el.closest?.("[data-gy-el],[data-gy-skip]");
  }

  function registerLink(link) {
    if (state.found.has(link.key)) return;
    state.found.set(link.key, link);
    updatePanel();
  }

  function trackButton(btn, link) {
    let set = state.buttonsByKey.get(link.key);
    if (!set) {
      set = new Set();
      state.buttonsByKey.set(link.key, set);
    }
    set.add(btn);
    if (state.pushedKeys.has(link.key)) {
      btn.setState("pushed");
    }
  }

  function scanAnchor(root) {
    const scope = root || document;
    const anchors = scope.querySelectorAll ? scope.querySelectorAll("a[href]") : [];
    const collectDebug = !!state.settings?.debugMode;

    const handleAnchor = (a) => {
      if (scannedEls.has(a) || isOwnEl(a)) return;
      scannedEls.add(a);
      const href = a.getAttribute("href") || "";
      const link = parseLink(href);
      if (collectDebug && state.anchorDebug.length < 14) {
        state.anchorDebug.push(`${href.slice(0, 45)} => ${link ? "ok" : "?"}`);
      }
      if (!link) return;
      registerLink(link);
      if (!isGyEl(a.nextElementSibling)) {
        const btn = makePushButton();
        a.insertAdjacentElement("afterend", btn);
        bindButton(btn, link);
      }
    };

    if (scope.matches?.("a[href]")) handleAnchor(scope);
    for (const a of anchors) handleAnchor(a);

    const dataSelector = "[data-magnet],[data-clipboard-text],[data-clipboard]";
    const handleDataEl = (el) => {
      if (scannedEls.has(el) || isOwnEl(el)) return;
      scannedEls.add(el);
      for (const attr of ["data-magnet", "data-clipboard-text", "data-clipboard"]) {
        const link = parseLink(el.getAttribute(attr) || "");
        if (link) {
          registerLink(link);
          if (!isGyEl(el.nextElementSibling)) {
            const btn = makePushButton();
            el.insertAdjacentElement("afterend", btn);
            bindButton(btn, link);
          }
          break;
        }
      }
    };

    if (scope.matches?.(dataSelector)) handleDataEl(scope);
    if (scope.querySelectorAll) {
      for (const el of scope.querySelectorAll(dataSelector)) handleDataEl(el);
    }
  }

  function scanFields(root) {
    if (!state.settings?.sniffPlainText) return;
    const scope = root || document;
    const fieldSel = 'textarea, input[type="text"], input[type="search"], input:not([type])';
    const handleField = (f) => {
      if (scannedEls.has(f) || isOwnEl(f)) return;
      scannedEls.add(f);
      const links = parseAllLinks(f.value || "");
      if (!links.length) return;
      for (const l of links) registerLink(l);
      if (!isGyEl(f.nextElementSibling)) {
        const btn = makePushButton();
        try {
          f.insertAdjacentElement("afterend", btn);
          bindButton(btn, links[0]);
        } catch {}
      }
    };

    if (scope.matches?.(fieldSel)) handleField(scope);
    if (scope.querySelectorAll) {
      for (const f of scope.querySelectorAll(fieldSel)) handleField(f);
    }
  }

  function quickTextHint(text) {
    const s = state.settings;
    if (!s || !text || text.length < 10) return false;
    if (s.sniffMagnet && /magnet:/i.test(text)) return true;
    if (s.sniffEd2k && /ed2k:\/\//i.test(text)) return true;
    if (s.sniffThunder && /thunder:\/\//i.test(text)) return true;
    if (s.sniffHttp && /https?:\/\//i.test(text)) return true;
    if (s.sniffBareHash && /[a-fA-F0-9]{40}/.test(text)) return true;
    return false;
  }

  function scanText(root) {
    if (!state.settings?.sniffPlainText) return;
    const startNode = root || document.body;
    if (!startNode) return;

    const walker = document.createTreeWalker(startNode, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent || SKIP_TAGS.has(parent.tagName) || isOwnEl(parent) || parent.closest?.(".gy-sniffed,a[href]")) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!quickTextHint(node.nodeValue)) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    const matchedNodes = [];
    let node;
    while ((node = walker.nextNode()) && matchedNodes.length < 300) {
      matchedNodes.push(node);
    }

    for (const textNode of matchedNodes) {
      if (!textNode.isConnected) continue;
      const text = textNode.nodeValue || "";
      const links = parseAllLinks(text, { fromPlainText: true });
      if (!links.length) continue;

      for (const link of links) {
        registerLink(link);
      }

      if (!domRewriteBroken) {
        wrapTextNodeLinks(textNode, links);
      }
    }
  }

  // 支持同一文本节点内多条链接，且按 link.raw 精确切分（修复纯文本 thunder:// 找不到索引的问题）
  function wrapTextNodeLinks(node, links) {
    if (domRewriteBroken || !node.parentElement) return;
    const text = node.nodeValue || "";
    const spans = [];
    let searchFrom = 0;

    for (const link of links) {
      const idx = text.indexOf(link.raw, searchFrom);
      if (idx < 0) continue;
      spans.push({ link, start: idx, end: idx + link.raw.length });
      searchFrom = idx + link.raw.length;
    }
    if (!spans.length) return;

    try {
      const frag = document.createDocumentFragment();
      let cursor = 0;
      for (const { link, start, end } of spans) {
        if (start > cursor) {
          frag.appendChild(document.createTextNode(text.slice(cursor, start)));
        }
        const span = document.createElement("span");
        span.className = "gy-sniffed";
        span.setAttribute("data-gy-skip", "1");
        span.style.cssText = "position:relative;display:inline;";
        span.appendChild(document.createTextNode(text.slice(start, end)));
        const btn = makePushButton();
        span.appendChild(btn);
        bindButton(btn, link);
        frag.appendChild(span);
        cursor = end;
      }
      if (cursor < text.length) {
        frag.appendChild(document.createTextNode(text.slice(cursor)));
      }
      node.parentNode.replaceChild(frag, node);
    } catch {
      domRewriteBroken = true;
    }
  }

  function discoverShadow(root, depth, budget) {
    if (depth > 4 || !root || !root.querySelectorAll) return;
    let els;
    try {
      els = root.querySelectorAll("*");
    } catch {
      return;
    }
    for (const el of els) {
      if (budget && budget.n <= 0) return;
      if (shadowChecked.has(el)) continue;
      shadowChecked.add(el);
      if (budget) budget.n -= 1;
      const sr = el.shadowRoot;
      if (sr) {
        if (!state.shadowRoots.has(sr)) {
          state.shadowRoots.add(sr);
          scanAnchor(sr);
          scanText(sr);
          scanFields(sr);
          state.observer?.observe(sr, { childList: true, subtree: true });
        }
        discoverShadow(sr, depth + 1, budget);
      }
    }
  }

  function reportDiag(extra) {
    if (!state.settings?.debugMode) return;
    try {
      chrome.storage.local.set({
        gyDiag: {
          url: location.href.slice(0, 200),
          frame: window.top === window ? "top" : "iframe",
          found: state.found.size,
          keys: [...state.found.keys()].slice(0, 10),
          labels: [...state.found.values()].map((l) => (l.label || "").slice(0, 40)).slice(0, 10),
          anchorDebug: (state.anchorDebug || []).slice(0, 12),
          effSettings: state.settings
            ? `magnet:${!!state.settings.sniffMagnet} ed2k:${!!state.settings.sniffEd2k} thunder:${!!state.settings.sniffThunder} http:${!!state.settings.sniffHttp} hash:${!!state.settings.sniffBareHash} text:${!!state.settings.sniffPlainText} on:${!!state.settings.sniffEnabled}`
            : "none",
          lastError: state.lastError || "",
          at: Date.now(),
          ...(extra || {}),
        },
      });
    } catch {}
  }

  function scan({ full = false } = {}) {
    if (!document.body || !state.settings) return;
    if (!state.settings.sniffEnabled || state.isBlacklisted) {
      reportDiag({ skipped: true });
      return;
    }

    const before = state.found.size;
    const doFull = full || !state.fullScanned || state.dirtyRoots.size > 40;
    const targets = doFull ? [document.body] : [...state.dirtyRoots].filter((n) => n.isConnected);
    state.dirtyRoots.clear();

    try {
      for (const target of targets) {
        scanAnchor(target);
        scanText(target);
        scanFields(target);
      }
      if (doFull) state.fullScanned = true;
    } catch (e) {
      state.lastError = String((e && e.stack) || e).slice(0, 500);
    }

    const gained = state.found.size > before;
    state.scanCooldown = gained
      ? SCAN_MIN_COOLDOWN
      : Math.min((state.scanCooldown || SCAN_MIN_COOLDOWN) * 2, SCAN_MAX_COOLDOWN);
    state.lastScanAt = Date.now();

    const now = Date.now();
    if (now - state.shadowScanAt > state.shadowInterval) {
      state.shadowScanAt = now;
      const budget = { n: SHADOW_BUDGET };
      try {
        discoverShadow(document.body, 0, budget);
        state.shadowInterval = budget.n > 0 ? SHADOW_IDLE_INTERVAL : SHADOW_MIN_INTERVAL;
      } catch (e) {
        state.lastError = String((e && e.stack) || e).slice(0, 500);
      }
    }
    reportDiag();
  }

  function runScanIdle() {
    if (document.hidden) {
      state.pendingScan = true;
      return;
    }
    const idle = window.requestIdleCallback;
    if (typeof idle === "function") {
      idle(() => scan(), { timeout: 1200 });
    } else {
      scan();
    }
  }

  function scheduleScan() {
    clearTimeout(state.scanTimer);
    const elapsed = Date.now() - state.lastScanAt;
    const wait = Math.max(state.scanCooldown - elapsed, 280);
    state.scanTimer = setTimeout(runScanIdle, wait);
  }

  // ---------- 推送 ----------

  async function send(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch (e) {
      if (/context invalidated|Receiving end/i.test(String(e))) {
        toast("插件已更新，请刷新本页后使用", true);
      }
      throw e;
    }
  }

  async function pushOne(link, { skipConfirm = false } = {}) {
    return send({ type: "GY_PUSH", url: link.url, skipConfirm });
  }

  function fmtSize(n) {
    if (!n || n <= 0) return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
      n /= 1024;
      i += 1;
    }
    return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  async function startPush(link, btn) {
    btn?.setState("loading");
    let resp;
    try {
      resp = await pushOne(link);
    } catch (e) {
      btn?.setState("error");
      toast(`推送失败：${e?.message || e}`, true);
      return;
    }
    if (resp?.needLogin) {
      btn?.setState(state.pushedKeys.has(link.key) ? "pushed" : "idle");
      confirmCard({
        title: "请先登录光鸭云盘",
        body: "点击下方按钮打开光鸭云盘网页版登录，插件会自动同步登录状态。",
        confirmText: "去登录",
        onConfirm: () => send({ type: "GY_OPEN_LOGIN" }),
      });
      return;
    }
    if (resp?.needConfirm) {
      btn?.setState(state.pushedKeys.has(link.key) ? "pushed" : "idle");
      const info = resp.info || {};
      const size = fmtSize(info.size);
      confirmCard({
        title: "推送到光鸭云盘",
        body:
          (info.name ? `名称：${info.name}\n` : "") +
          (size ? `大小：${size}\n` : "") +
          (info.fileCount ? `文件数：${info.fileCount}\n` : "") +
          `\n${link.url}`,
        confirmText: "立即推送",
        onConfirm: async () => {
          btn?.setState("loading");
          try {
            const r = await pushOne(link, { skipConfirm: true });
            if (r?.ok) {
              btn?.setState("done");
            } else {
              btn?.setState("error");
              toast(`推送失败：${r?.error || "未知错误"}`, true);
            }
          } catch (e) {
            btn?.setState("error");
            toast(`推送失败：${e?.message || e}`, true);
          }
        },
      });
      return;
    }
    if (resp?.ok) {
      btn?.setState("done");
    } else {
      btn?.setState("error");
      toast(`推送失败：${resp?.error || "未知错误"}`, true);
    }
  }

  function bindButton(btn, link) {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (btn.disabled) return;
      startPush(link, btn);
    });
    btn.setTitle(link.label);
    trackButton(btn, link);
  }

  // ---------- 后台批量推送（交给 Service Worker 执行，不阻塞页面） ----------

  async function pushBatchLinks(links) {
    if (!links.length) {
      toast("未选择任何链接", true);
      return;
    }
    panelBusy(`后台推送 ${links.length} 个链接…`);
    try {
      const resp = await send({
        type: "GY_PUSH_BATCH",
        urls: links.map((l) => l.url),
      });
      if (resp?.needLogin) {
        toast("请先登录光鸭云盘网页版", true);
        send({ type: "GY_OPEN_LOGIN" });
        return;
      }
      if (resp?.ok) {
        toast(
          `批量推送完成：成功 ${resp.success} 个${resp.failed ? `，失败 ${resp.failed} 个` : ""}`,
          resp.failed > 0
        );
      } else {
        toast(`批量推送失败：${resp?.error || "未知错误"}`, true);
      }
    } catch (e) {
      toast(`批量推送失败：${e?.message || e}`, true);
    } finally {
      panelReset();
    }
  }

  // ---------- UI 工具（adoptedStyleSheets 共享样式 + 暗色模式） ----------

  let sharedBtnSheet = null;
  const BTN_CSS = `
    button {
      all: unset; cursor: pointer; display: inline-flex; align-items: center; gap: 3px;
      font: 500 11px/1 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      letter-spacing: .02em;
      color: #fbf6ee; background: #2a2018;
      border-radius: 5px; padding: 3.5px 7px;
      transition: background .14s, transform .1s, opacity .2s; user-select: none;
    }
    button:hover { background: #423225; }
    button:active { transform: scale(.94); }
    button:focus-visible { outline: 2px solid #a8561b; outline-offset: 1px; }
    button.loading { opacity: .6; pointer-events: none; }
    button.done { background: #4d6b3c; }
    button.pushed { background: #5f7a4b; opacity: .9; }
    button.pushed:hover { opacity: 1; }
    button.error { background: #b4503a; }
    @media (prefers-color-scheme: dark) {
      button { background: #f2e8d8; color: #1a1613; }
      button:hover { background: #d4c8b5; }
      button.done, button.pushed { background: #5f7a4b; color: #fbf6ee; }
      button.error { background: #b4503a; color: #fbf6ee; }
    }
  `;

  function getBtnSheet() {
    if (sharedBtnSheet !== null) return sharedBtnSheet;
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(BTN_CSS);
      sharedBtnSheet = sheet;
    } catch {
      sharedBtnSheet = false;
    }
    return sharedBtnSheet;
  }

  function shadowEl(hostStyle, builder) {
    const host = document.createElement("span");
    host.setAttribute("data-gy-el", "1");
    if (hostStyle) host.style.cssText = hostStyle;
    const shadow = host.attachShadow({ mode: "open" });
    builder(shadow, host);
    return host;
  }

  function isGyEl(el) {
    return !!(el && el.getAttribute && el.getAttribute("data-gy-el") === "1");
  }

  const BOLT_ICON =
    '<svg width="10" height="10" viewBox="0 0 24 24" fill="#e89b2c"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10"/></svg>';

  function makePushButton() {
    return shadowEl(
      "display:inline-block;vertical-align:middle;margin:0 4px;line-height:1;",
      (shadow, host) => {
        const sheet = getBtnSheet();
        if (sheet) {
          shadow.adoptedStyleSheets = [sheet];
          shadow.innerHTML = `<button part="btn">${BOLT_ICON}<span class="tx">推送</span></button>`;
        } else {
          shadow.innerHTML = `<style>${BTN_CSS}</style><button part="btn">${BOLT_ICON}<span class="tx">推送</span></button>`;
        }
        const btn = shadow.querySelector("button");
        let curState = "idle";
        let resetTimer = 0;

        host.getState = () => curState;
        host.setState = (s) => {
          clearTimeout(resetTimer);
          curState = s;
          btn.classList.remove("loading", "done", "pushed", "error");
          if (s === "loading") {
            btn.classList.add("loading");
            btn.innerHTML = '<span class="tx">推送中…</span>';
          } else if (s === "done") {
            btn.classList.add("done");
            btn.innerHTML = '<span class="tx">✓ 已推送</span>';
            resetTimer = setTimeout(() => host.setState("pushed"), 3500);
          } else if (s === "pushed") {
            btn.classList.add("pushed");
            btn.innerHTML = '<span class="tx">✓ 已推过</span>';
          } else if (s === "error") {
            btn.classList.add("error");
            btn.innerHTML = '<span class="tx">✗ 失败</span>';
            resetTimer = setTimeout(() => host.setState("idle"), 3000);
          } else {
            btn.innerHTML = `${BOLT_ICON}<span class="tx">推送</span>`;
          }
        };
        host.setTitle = (t) => {
          btn.title = `推送到光鸭云盘：${(t || "").slice(0, 120)}`;
        };
        Object.defineProperty(host, "disabled", {
          get: () => btn.classList.contains("loading"),
        });
      }
    );
  }

  // ---------- 右下角面板 + 可筛选批量抽屉 ----------

  let panelEl = null;
  let drawerOpen = false;
  const selectedKeys = new Set();

  function buildPanel() {
    return shadowEl("", (shadow, host) => {
      shadow.innerHTML = `
        <style>
          :host {
            --bg: #fffcf6; --paper: #fbf6ee; --ink: #2a2018; --ink-2: #6b5b49; --ink-3: #9c8b76;
            --on-ink: #fbf6ee; --line: #e4d8c5; --line-2: #efe5d6; --accent: #a8561b;
            --ok: #5f7a4b; --ok-soft: #edf2e7;
          }
          @media (prefers-color-scheme: dark) {
            :host {
              --bg: #251f19; --paper: #1a1613; --ink: #f2e8d8; --ink-2: #b3a48e; --ink-3: #857761;
              --on-ink: #1a1613; --line: #3a3128; --line-2: #2e2721; --accent: #db9050;
              --ok: #8fb07a; --ok-soft: #232a1d;
            }
          }
          .wrap {
            position: fixed; right: 16px; bottom: 16px; z-index: 2147483646;
            display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
            font: 12px/1.4 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
            color: var(--ink-2);
          }
          .drawer {
            width: min(360px, calc(100vw - 32px)); max-height: 360px;
            background: var(--bg); border: 1px solid var(--line); border-radius: 10px;
            box-shadow: 3px 3px 0 rgba(90,66,40,.18);
            display: flex; flex-direction: column; overflow: hidden;
          }
          .drawer.hidden { display: none; }
          .d-head {
            display: flex; gap: 6px; padding: 8px; border-bottom: 1px solid var(--line-2);
            background: var(--paper); align-items: center;
          }
          .d-filter {
            flex: 1; min-width: 0; border: 1px solid var(--line); border-radius: 6px;
            background: var(--bg); color: var(--ink); padding: 4px 8px; font-size: 11.5px; outline: none;
          }
          .d-filter:focus { border-color: var(--accent); }
          .d-tools {
            display: flex; gap: 8px; padding: 5px 10px; border-bottom: 1px solid var(--line-2);
            font-size: 11px; color: var(--ink-3); align-items: center;
          }
          .d-link-btn {
            all: unset; cursor: pointer; color: var(--accent); font-size: 11px; font-weight: 550;
          }
          .d-link-btn:hover { text-decoration: underline; }
          .d-list {
            list-style: none; margin: 0; padding: 0; overflow: auto; flex: 1; max-height: 220px;
          }
          .d-item {
            display: flex; align-items: center; gap: 7px; padding: 6px 10px;
            border-bottom: 1px solid var(--line-2); cursor: pointer;
          }
          .d-item:hover { background: var(--paper); }
          .d-item input { accent-color: var(--ink); cursor: pointer; flex-shrink: 0; }
          .d-name {
            flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
            color: var(--ink); font-size: 11.5px;
          }
          .d-tag {
            font-size: 10px; padding: 1px 5px; border-radius: 3px; flex-shrink: 0;
            background: var(--paper); border: 1px solid var(--line); color: var(--ink-3);
          }
          .d-tag.pushed { background: var(--ok-soft); color: var(--ok); border-color: transparent; }
          .d-foot {
            display: flex; gap: 6px; justify-content: flex-end; align-items: center;
            padding: 7px 10px; background: var(--paper); border-top: 1px solid var(--line-2);
          }
          .panel {
            display: flex; align-items: center; gap: 8px;
            background: var(--bg); border: 1px solid var(--line); border-radius: 10px; padding: 6px 6px 6px 10px;
            box-shadow: 2px 2px 0 rgba(90,66,40,.16);
            animation: gy-slide-in .22s cubic-bezier(.2,.8,.3,1);
          }
          @keyframes gy-slide-in {
            from { transform: translateY(12px); opacity: 0; }
            to { transform: translateY(0); opacity: 1; }
          }
          .mark {
            width: 20px; height: 20px; border-radius: 5px; background: var(--ink);
            display: flex; align-items: center; justify-content: center; flex-shrink: 0;
          }
          .count-btn {
            all: unset; cursor: pointer; color: var(--ink-2); font-size: 12px;
            display: inline-flex; align-items: center; gap: 3px;
          }
          .count-btn:hover { color: var(--ink); }
          .count-btn b { color: var(--accent); font-weight: 650; font-variant-numeric: tabular-nums; }
          .busy-text { color: var(--accent); font-weight: 550; display: none; }
          .busy-text.show { display: inline; }
          .count-btn.hidden { display: none; }
          button.act {
            all: unset; cursor: pointer; border-radius: 6px; font-size: 11.5px; font-weight: 550;
            letter-spacing: .02em; transition: background .14s, color .14s;
          }
          .push { background: var(--ink); color: var(--on-ink); padding: 5px 11px; }
          .push:hover { opacity: .88; }
          .outline { border: 1px solid var(--line); color: var(--ink-2); padding: 4px 9px; background: var(--bg); }
          .outline:hover { color: var(--ink); border-color: var(--ink-3); }
          .close { color: var(--ink-3); font-size: 12px; padding: 3px 7px; }
          .close:hover { color: var(--ink); background: var(--line-2); }
        </style>
        <div class="wrap">
          <div class="drawer hidden">
            <div class="d-head">
              <input class="d-filter" type="text" placeholder="关键词筛选（如 4K / 1080P / magnet）" />
            </div>
            <div class="d-tools">
              <button class="d-link-btn" data-act="all">全选</button>
              <button class="d-link-btn" data-act="unpushed">仅未推</button>
              <button class="d-link-btn" data-act="invert">反选</button>
              <span style="flex:1"></span>
              <span class="d-sel-info">已选 0</span>
            </div>
            <ul class="d-list"></ul>
            <div class="d-foot">
              <button class="act outline d-copy">复制链接</button>
              <button class="act push d-push-sel">推送选中</button>
            </div>
          </div>
          <div class="panel" part="panel">
            <span class="mark"><svg width="11" height="11" viewBox="0 0 24 24" fill="#e89b2c"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10"/></svg></span>
            <button class="count-btn" title="点击展开筛选列表">发现 <b part="n">0</b> 个链接 ▾</button>
            <span class="busy-text"></span>
            <button class="act push" part="all">全部推送</button>
            <button class="act close" title="在本页隐藏">✕</button>
          </div>
        </div>`;

      host._countBtn = shadow.querySelector(".count-btn");
      host._count = shadow.querySelector(".count-btn b");
      host._busy = shadow.querySelector(".busy-text");
      host._all = shadow.querySelector(".panel .push");
      host._drawer = shadow.querySelector(".drawer");
      host._filter = shadow.querySelector(".d-filter");
      host._list = shadow.querySelector(".d-list");
      host._selInfo = shadow.querySelector(".d-sel-info");

      shadow.querySelector(".close").addEventListener("click", () => {
        drawerOpen = false;
        host.remove();
        panelEl = null;
      });
      host._countBtn.addEventListener("click", () => {
        drawerOpen = !drawerOpen;
        host._drawer.classList.toggle("hidden", !drawerOpen);
        if (drawerOpen) {
          if (selectedKeys.size === 0) {
            for (const key of state.found.keys()) {
              if (!state.pushedKeys.has(key)) selectedKeys.add(key);
            }
            if (selectedKeys.size === 0) {
              for (const key of state.found.keys()) selectedKeys.add(key);
            }
          }
          renderDrawerList();
        }
      });
      host._filter.addEventListener("input", () => renderDrawerList());
      shadow.querySelectorAll(".d-link-btn").forEach((b) => {
        b.addEventListener("click", () => {
          const visible = getFilteredLinks();
          const act = b.dataset.act;
          if (act === "all") {
            visible.forEach((l) => selectedKeys.add(l.key));
          } else if (act === "unpushed") {
            selectedKeys.clear();
            visible.forEach((l) => {
              if (!state.pushedKeys.has(l.key)) selectedKeys.add(l.key);
            });
          } else if (act === "invert") {
            visible.forEach((l) => {
              if (selectedKeys.has(l.key)) selectedKeys.delete(l.key);
              else selectedKeys.add(l.key);
            });
          }
          renderDrawerList();
        });
      });
      shadow.querySelector(".d-copy").addEventListener("click", async () => {
        const chosen = [...state.found.values()].filter((l) => selectedKeys.has(l.key));
        if (!chosen.length) return toast("请先勾选要复制的链接", true);
        try {
          await navigator.clipboard.writeText(chosen.map((l) => l.url).join("\n"));
          toast(`已复制 ${chosen.length} 条链接`);
        } catch {
          toast("复制失败，浏览器未授予剪贴板权限", true);
        }
      });
      shadow.querySelector(".d-push-sel").addEventListener("click", () => {
        const chosen = [...state.found.values()].filter((l) => selectedKeys.has(l.key));
        drawerOpen = false;
        host._drawer.classList.add("hidden");
        pushBatchLinks(chosen);
      });
      host._all.addEventListener("click", () => {
        pushBatchLinks([...state.found.values()]);
      });
    });
  }

  function getFilteredLinks() {
    const q = (panelEl?._filter?.value || "").trim().toLowerCase();
    const all = [...state.found.values()];
    if (!q) return all;
    return all.filter(
      (l) =>
        (l.label || "").toLowerCase().includes(q) ||
        (l.url || "").toLowerCase().includes(q) ||
        (l.type || "").toLowerCase().includes(q)
    );
  }

  function renderDrawerList() {
    if (!panelEl || !drawerOpen) return;
    const ul = panelEl._list;
    const links = getFilteredLinks();
    ul.replaceChildren();
    const frag = document.createDocumentFragment();
    for (const l of links) {
      const li = document.createElement("li");
      li.className = "d-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedKeys.has(l.key);
      cb.addEventListener("change", () => {
        if (cb.checked) selectedKeys.add(l.key);
        else selectedKeys.delete(l.key);
        panelEl._selInfo.textContent = `已选 ${selectedKeys.size}`;
      });
      const name = document.createElement("span");
      name.className = "d-name";
      name.textContent = l.label || l.url;
      name.title = l.url;
      const tag = document.createElement("span");
      const pushed = state.pushedKeys.has(l.key);
      tag.className = "d-tag" + (pushed ? " pushed" : "");
      tag.textContent = pushed ? "已推过" : l.type;
      li.append(cb, name, tag);
      li.addEventListener("click", (e) => {
        if (e.target === cb) return;
        cb.checked = !cb.checked;
        cb.dispatchEvent(new Event("change"));
      });
      frag.appendChild(li);
    }
    ul.appendChild(frag);
    panelEl._selInfo.textContent = `已选 ${selectedKeys.size}`;
  }

  function ensurePanel() {
    if (window.top !== window) return;
    if (panelEl || !state.settings?.showPagePanel) return;
    panelEl = buildPanel();
    (document.documentElement || document.body).appendChild(panelEl);
  }

  function updatePanel() {
    ensurePanel();
    if (!panelEl) return;
    const n = state.found.size;
    if (!n) {
      drawerOpen = false;
      if (panelEl.isConnected) panelEl.remove();
      panelEl = null;
      return;
    }
    panelEl._count.textContent = String(n);
    if (drawerOpen) renderDrawerList();
  }

  function panelBusy(text) {
    if (!panelEl) return;
    panelEl._countBtn.classList.add("hidden");
    panelEl._busy.textContent = text;
    panelEl._busy.classList.add("show");
    panelEl._all.style.pointerEvents = "none";
    panelEl._all.style.opacity = ".5";
  }

  function panelReset() {
    if (!panelEl) return;
    panelEl._busy.classList.remove("show");
    panelEl._countBtn.classList.remove("hidden");
    panelEl._all.style.pointerEvents = "";
    panelEl._all.style.opacity = "";
    updatePanel();
  }

  // ---------- 确认卡片 / 轻提示 ----------

  function buildConfirm() {
    return shadowEl("", (shadow, host) => {
      shadow.innerHTML = `
        <style>
          :host {
            --bg: #fffcf6; --paper: #fbf6ee; --ink: #2a2018; --ink-2: #6b5b49;
            --ink-3: #9c8b76; --on-ink: #fbf6ee; --line: #e4d8c5; --line-2: #efe5d6;
          }
          @media (prefers-color-scheme: dark) {
            :host {
              --bg: #251f19; --paper: #1a1613; --ink: #f2e8d8; --ink-2: #b3a48e;
              --ink-3: #857761; --on-ink: #1a1613; --line: #3a3128; --line-2: #2e2721;
            }
          }
          .mask {
            position: fixed; inset: 0; z-index: 2147483647;
            background: rgba(28,27,25,.45); display: flex; align-items: center; justify-content: center;
            font: 14px/1.7 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
            animation: gy-fade .15s ease-out;
          }
          @keyframes gy-fade { from { opacity: 0; } to { opacity: 1; } }
          @keyframes gy-pop {
            from { transform: scale(.96); opacity: 0; }
            to { transform: scale(1); opacity: 1; }
          }
          .card {
            width: min(400px, calc(100vw - 48px)); background: var(--bg); border-radius: 12px;
            border: 1px solid var(--line);
            padding: 18px 20px; box-shadow: 0 20px 60px -12px rgba(0,0,0,.45);
            animation: gy-pop .18s ease-out;
          }
          .head { margin-bottom: 10px; }
          h3 { margin: 0; font-size: 14.5px; font-weight: 650; color: var(--ink); letter-spacing: .01em; }
          pre {
            margin: 0 0 14px; white-space: pre-wrap; word-break: break-all;
            font: 11.5px/1.75 ui-monospace, Menlo, Consolas, monospace;
            color: var(--ink-2); max-height: 170px; overflow: auto;
            background: var(--paper); border: 1px solid var(--line-2); border-radius: 8px; padding: 10px;
          }
          .row { display: flex; gap: 8px; justify-content: flex-end; }
          button {
            all: unset; cursor: pointer; border-radius: 7px; padding: 7.5px 15px;
            font-size: 12.5px; font-weight: 600; letter-spacing: .02em;
            transition: opacity .14s, color .14s;
          }
          .cancel { color: var(--ink-3); }
          .cancel:hover { color: var(--ink); }
          .ok { background: var(--ink); color: var(--on-ink); }
          .ok:hover { opacity: .88; }
        </style>
        <div class="mask">
          <div class="card">
            <div class="head"><h3 part="title"></h3></div>
            <pre part="body"></pre>
            <div class="row">
              <button class="cancel">取消</button>
              <button class="ok" part="ok"></button>
            </div>
          </div>
        </div>`;
      host._title = shadow.querySelector("h3");
      host._body = shadow.querySelector("pre");
      host._ok = shadow.querySelector(".ok");
      host._cancel = shadow.querySelector(".cancel");
      const close = () => host.remove();
      host._cancel.addEventListener("click", close);
      shadow.querySelector(".mask").addEventListener("click", (e) => {
        if (e.target.classList.contains("mask")) close();
      });
      host._ok.addEventListener("click", () => {
        const fn = host._onConfirm;
        close();
        fn && fn();
      });
    });
  }

  let confirmEl = null;
  function confirmCard({ title, body, confirmText, onConfirm }) {
    confirmEl?.remove();
    confirmEl = buildConfirm();
    (document.documentElement || document.body).appendChild(confirmEl);
    confirmEl._title.textContent = title;
    confirmEl._body.textContent = body;
    confirmEl._ok.textContent = confirmText;
    confirmEl._onConfirm = onConfirm;
  }

  function buildToast() {
    return shadowEl("", (shadow, host) => {
      shadow.innerHTML = `
        <style>
          .toast {
            position: fixed; left: 50%; top: 24px; transform: translate(-50%, 0);
            z-index: 2147483647; max-width: calc(100vw - 48px);
            background: #2a2018; color: #fbf6ee; border-radius: 9px;
            padding: 9px 16px; font: 12.5px/1.6 -apple-system, "PingFang SC", sans-serif;
            letter-spacing: .01em;
            box-shadow: 0 10px 32px -6px rgba(28,27,25,.45);
            animation: gy-slide-down .2s ease-out;
          }
          @keyframes gy-slide-down {
            from { transform: translate(-50%, -10px); opacity: 0; }
            to { transform: translate(-50%, 0); opacity: 1; }
          }
          .toast.err { background: #b4503a; }
        </style>
        <div class="toast" part="t"></div>`;
      host._t = shadow.querySelector(".toast");
    });
  }

  function toast(text, isErr = false) {
    const el = buildToast();
    (document.documentElement || document.body).appendChild(el);
    el._t.textContent = text;
    el._t.classList.toggle("err", !!isErr);
    setTimeout(() => el.remove(), isErr ? 4200 : 2600);
  }

  // ---------- 消息 ----------

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type === "GY_SNIFF_COLLECT") {
      sendResponse({
        ok: true,
        links: [...state.found.values()].map((l) => ({
          url: l.url,
          type: l.type,
          label: l.label,
          key: l.key,
          pushed: state.pushedKeys.has(l.key),
        })),
      });
      return;
    }
    if (msg?.type === "GY_SNIFF_RESCAN") {
      state.found.clear();
      state.buttonsByKey.clear();
      scannedEls = new WeakSet();
      document.querySelectorAll("[data-gy-el]").forEach((b) => b.remove());
      panelEl = null;
      drawerOpen = false;
      scan({ full: true });
      updatePanel();
      sendResponse({ ok: true, count: state.found.size });
      return;
    }
  });

  function applyEnabledState() {
    const s = state.settings;
    if (!s) return;
    if (!s.sniffEnabled || state.isBlacklisted) {
      if (state.observer) {
        state.observer.disconnect();
        state.observer = null;
      }
      panelEl?.remove();
      panelEl = null;
      drawerOpen = false;
      document.querySelectorAll("[data-gy-el]").forEach((b) => b.remove());
      state.found.clear();
      state.buttonsByKey.clear();
      scannedEls = new WeakSet();
      state.fullScanned = false;
      return;
    }

    // 单独关闭右下角面板时即时隐藏
    if (!s.showPagePanel && panelEl) {
      panelEl.remove();
      panelEl = null;
      drawerOpen = false;
    } else if (s.showPagePanel && state.found.size > 0 && !panelEl) {
      updatePanel();
    }

    scan({ full: !state.fullScanned });

    if (!state.observer) {
      state.observer = new MutationObserver((muts) => {
        let dirty = false;
        for (const m of muts) {
          for (const n of m.addedNodes) {
            if (n.nodeType !== 1 || isOwnEl(n)) continue;
            state.dirtyRoots.add(n);
            dirty = true;
          }
        }
        if (dirty) scheduleScan();
      });
      state.observer.observe(document.documentElement, { childList: true, subtree: true });
      for (const sr of state.shadowRoots) {
        try {
          state.observer.observe(sr, { childList: true, subtree: true });
        } catch {}
      }
    }
  }

  // ---------- 启动 ----------

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.pendingScan) {
      state.pendingScan = false;
      scheduleScan();
    }
  });

  loadSettings().then(() => {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", () => scan({ full: true }));
    } else {
      scheduleScan();
    }
  });
})();
