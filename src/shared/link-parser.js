const MAGNET_URI_RE = /magnet:\?[^\s"'<>]+/gi;
const MAGNET_HASH_RE = /xt=urn:bt(?:mh|ih):([A-Za-z0-9]{32,64})/i;
const ED2K_RE = /ed2k:\/\/\|file\|([^|]+)\|(\d+)\|([a-fA-F0-9]{32})\|[^"\s<>]*/gi;
const THUNDER_RE = /thunder:\/\/[A-Za-z0-9+/=]{10,}/gi;
const HTTP_CANDIDATE_RE = /https?:\/\/[^\s"'<>]+/gi;
const HTTP_RE = /^https?:\/\/\S+$/i;
const BARE_HEX_HASH_RE = /\b([a-fA-F0-9]{40})\b/g;
const BARE_HEX_EXACT_RE = /^[a-fA-F0-9]{40}$/;

export const DEFAULT_HTTP_EXTS = [
  "mp4",
  "mkv",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "ts",
  "m2ts",
  "iso",
  "zip",
  "rar",
  "7z",
  "tar",
  "gz",
  "xz",
  "apk",
  "dmg",
  "exe",
  "msi",
  "pdf",
  "epub",
  "flac",
  "mp3",
  "wav",
  "torrent",
];

export function decodeThunder(url) {
  try {
    const raw = atob(url.slice("thunder://".length));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    let decoded;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      decoded = raw;
    }
    if (decoded.startsWith("AA") && decoded.endsWith("ZZ")) {
      decoded = decoded.slice(2, -2);
    }
    return decoded || url;
  } catch {
    return url;
  }
}

export function getLinkKey(rawUrl) {
  const source = String(rawUrl || "").trim();
  if (!source) return "";
  const magnetHash = source.match(MAGNET_HASH_RE);
  if (magnetHash) return `bt:${magnetHash[1].toUpperCase()}`;
  const ed2kMatch = source.match(/ed2k:\/\/\|file\|[^|]+\|\d+\|([a-fA-F0-9]{32})\|/i);
  if (ed2kMatch) return `ed2k:${ed2kMatch[1].toUpperCase()}`;
  if (/^thunder:\/\//i.test(source)) {
    const inner = decodeThunder(source);
    if (inner !== source) return getLinkKey(inner);
  }
  return `url:${source}`;
}

export function normalizeLink(raw, { allowBareHash = true } = {}) {
  let source = String(raw || "").trim();
  source = source.replace(/[),.;!?'”》]+$/, "");
  if (!source) return null;

  const magnet = source.match(/magnet:\?[^\s"'<>]+/i)?.[0];
  if (magnet && MAGNET_HASH_RE.test(magnet)) {
    return { type: "magnet", url: magnet, key: getLinkKey(magnet) };
  }

  const ed2k = source.match(/ed2k:\/\/\|file\|[^|]+\|\d+\|[a-fA-F0-9]{32}\|[^"\s<>]*/i)?.[0];
  if (ed2k) {
    return { type: "ed2k", url: ed2k, key: getLinkKey(ed2k) };
  }

  const thunder = source.match(/thunder:\/\/[A-Za-z0-9+/=]{10,}/i)?.[0];
  if (thunder) {
    const inner = decodeThunder(thunder);
    return { type: "thunder", url: thunder, inner, key: getLinkKey(inner) };
  }

  if (HTTP_RE.test(source)) {
    return { type: "http", url: source, key: getLinkKey(source) };
  }

  if (allowBareHash) {
    if (BARE_HEX_EXACT_RE.test(source)) {
      const url = `magnet:?xt=urn:btih:${source.toUpperCase()}`;
      return { type: "magnet", url, key: `bt:${source.toUpperCase()}` };
    }
    const bareMatch = source.match(/\b([a-fA-F0-9]{40})\b/);
    if (bareMatch && source.length <= 120) {
      const hash = bareMatch[1].toUpperCase();
      const url = `magnet:?xt=urn:btih:${hash}`;
      return { type: "magnet", url, key: `bt:${hash}` };
    }
  }

  return null;
}

export function extractLinks(text, { allowBareHash = true } = {}) {
  const source = String(text || "");
  const candidates = [
    ...[...source.matchAll(MAGNET_URI_RE)].map((m) => m[0]),
    ...[...source.matchAll(ED2K_RE)].map((m) => m[0]),
    ...[...source.matchAll(THUNDER_RE)].map((m) => m[0]),
    ...[...source.matchAll(HTTP_CANDIDATE_RE)].map((m) => m[0]),
  ];

  // 逐行检查纯 40 位 InfoHash，避免把 URL 路径或长串误拆
  if (allowBareHash) {
    for (const line of source.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (BARE_HEX_EXACT_RE.test(trimmed)) {
        candidates.push(trimmed);
      } else if (!/https?:\/\/|magnet:|ed2k:|thunder:/i.test(trimmed)) {
        for (const m of trimmed.matchAll(BARE_HEX_HASH_RE)) {
          candidates.push(m[1]);
        }
      }
    }
  }

  const seen = new Set();
  const links = [];
  for (const candidate of candidates) {
    const link = normalizeLink(candidate, { allowBareHash });
    if (!link) continue;
    const dedupKey = link.key || link.url;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    links.push(link);
  }
  return links;
}
