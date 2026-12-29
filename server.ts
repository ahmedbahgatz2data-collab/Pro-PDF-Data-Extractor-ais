import express from "express";
import path from "path";
import http from "http";
import https from "https";
import dns from "dns/promises";
import net from "net";

type ProxyErrorCode =
  | "NETWORK_TIMEOUT"
  | "BLOCKED_OR_RATE_LIMITED"
  | "HTTP_ERROR"
  | "NOT_A_PDF"
  | "EMPTY_BODY"
  | "INVALID_URL";

const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 10;
const PDF_MAGIC_SCAN_BYTES = 1024;
const PDF_MAGIC_BYTES = Buffer.from("%PDF-", "ascii");

// Remember hosts whose TLS chain requires fallback so batch downloads skip wasted strict handshakes
const tlsFallbackHosts = new Set<string>();
const keepAliveHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const keepAliveHttpsInsecureAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 32,
  rejectUnauthorized: false,
});

const HARD_NETWORK_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ERR_PROXY_TUNNEL",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const TIMEOUT_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
]);

const DEFINITIVE_HTTP_STATUSES = new Set([401, 404, 410]);

const TLS_ERROR_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

class ProxyFetchError extends Error {
  code: ProxyErrorCode;
  status: number;
  httpStatus?: number;
  hardNetwork: boolean;

  constructor(
    code: ProxyErrorCode,
    message: string,
    status = 502,
    options?: { httpStatus?: number; hardNetwork?: boolean }
  ) {
    super(message);
    this.name = "ProxyFetchError";
    this.code = code;
    this.status = status;
    this.httpStatus = options?.httpStatus;
    this.hardNetwork = Boolean(options?.hardNetwork);
  }
}

function getErrorCode(err: any): string {
  return String(err?.code || err?.cause?.code || "").toUpperCase();
}

function isTlsError(err: any): boolean {
  if (!err) return false;
  const code = getErrorCode(err);
  const msg = String(err.message || err.cause?.message || "").toLowerCase();
  return (
    TLS_ERROR_CODES.has(code) ||
    code.startsWith("ERR_TLS") ||
    msg.includes("certificate") ||
    msg.includes("unable to verify") ||
    msg.includes("self signed") ||
    msg.includes("self-signed")
  );
}

function isHardNetworkError(err: any): boolean {
  if (!err) return false;
  const code = getErrorCode(err);
  const name = String(err?.name || "");
  if (HARD_NETWORK_ERROR_CODES.has(code) || TIMEOUT_ERROR_CODES.has(code)) {
    return true;
  }
  if (name === "TimeoutError") return true;
  const msg = String(err.message || err.cause?.message || "").toLowerCase();
  return (
    msg.includes("timed out") ||
    msg.includes("timeout") ||
    msg.includes("econnrefused") ||
    msg.includes("enotfound") ||
    msg.includes("ehostunreach") ||
    msg.includes("enetunreach") ||
    msg.includes("err_proxy_tunnel")
  );
}

function isTimeoutError(err: any): boolean {
  if (!err) return false;
  const code = getErrorCode(err);
  const name = String(err?.name || "");
  if (TIMEOUT_ERROR_CODES.has(code) || name === "TimeoutError") return true;
  const msg = String(err.message || err.cause?.message || "").toLowerCase();
  return msg.includes("timed out") || msg.includes("timeout");
}

function shouldDowngradeOrFallback(statusCode: number): boolean {
  return (
    statusCode === 400 ||
    statusCode === 403 ||
    statusCode === 406 ||
    statusCode >= 500
  );
}

function isPrivateOrBlockedIp(ip: string): boolean {
  const normalized = ip.toLowerCase().trim();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrBlockedIp(normalized.slice(7));
  }

  const version = net.isIP(normalized);
  if (version === 4) {
    const parts = normalized.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true; // unspecified, private, loopback
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // private 172.16/12
    if (a === 192 && b === 168) return true; // private 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (version === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
    if (
      normalized.startsWith("fe8") ||
      normalized.startsWith("fe9") ||
      normalized.startsWith("fea") ||
      normalized.startsWith("feb")
    ) {
      return true; // link-local fe80::/10
    }
    if (normalized.startsWith("ff")) return true; // multicast
    return false;
  }

  return true;
}

async function validateRemoteUrl(urlStr: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new ProxyFetchError("INVALID_URL", "Invalid URL format.", 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ProxyFetchError(
      "INVALID_URL",
      "Only http:// and https:// URLs are supported.",
      400
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "metadata.google.internal"
  ) {
    throw new ProxyFetchError(
      "INVALID_URL",
      "Blocked destination host.",
      400
    );
  }

  if (net.isIP(hostname)) {
    if (isPrivateOrBlockedIp(hostname)) {
      throw new ProxyFetchError(
        "INVALID_URL",
        "Private or loopback IP destinations are not allowed.",
        400
      );
    }
    return parsed;
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records || records.length === 0) {
      throw new ProxyFetchError(
        "HTTP_ERROR",
        `Host not found: ${hostname}`,
        502,
        { hardNetwork: true }
      );
    }
    for (const rec of records) {
      if (isPrivateOrBlockedIp(rec.address)) {
        throw new ProxyFetchError(
          "INVALID_URL",
          "Destination resolves to a private or blocked IP address.",
          400
        );
      }
    }
  } catch (err: any) {
    if (err instanceof ProxyFetchError) throw err;
    const code = getErrorCode(err);
    throw new ProxyFetchError(
      isTimeoutError(err) ? "NETWORK_TIMEOUT" : "HTTP_ERROR",
      `DNS lookup failed for ${hostname}${code ? ` (${code})` : ""}`,
      isTimeoutError(err) ? 504 : 502,
      { hardNetwork: true }
    );
  }

  return parsed;
}

function sanitizeFilename(name: string): string {
  const cleaned = name
    .replace(/[\r\n\0]/g, "")
    .replace(/[/\\:*?"<>|]/g, "_")
    .trim();
  if (!cleaned) return "document.pdf";
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}

function extractFilenameFromHeaders(
  contentDisposition: string | undefined,
  urlStr: string
): string {
  if (contentDisposition) {
    // RFC 5987: filename*=UTF-8''percent-encoded-name.pdf
    const rfc5987Match = contentDisposition.match(
      /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i
    );
    if (rfc5987Match?.[1]) {
      try {
        const decoded = decodeURIComponent(rfc5987Match[1].trim().replace(/^"|"$/g, ""));
        if (decoded) return sanitizeFilename(decoded);
      } catch {
        // fall through
      }
    }

    // Standard: filename="name.pdf" or filename=name.pdf
    const stdMatch = contentDisposition.match(/filename\s*=\s*(?:"([^"]+)"|([^;\r\n]+))/i);
    const rawName = (stdMatch?.[1] || stdMatch?.[2] || "").trim();
    if (rawName) {
      return sanitizeFilename(rawName);
    }
  }

  try {
    const parsed = new URL(urlStr);
    const segment = parsed.pathname.split("/").filter(Boolean).pop() || "";
    if (segment) {
      return sanitizeFilename(decodeURIComponent(segment));
    }
  } catch {
    // ignore
  }

  return "document.pdf";
}

function mergeCookies(existing: string, setCookieHeader: string | string[] | undefined): string {
  if (!setCookieHeader) return existing;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  const cookieMap = new Map<string, string>();
  for (const pair of existing.split(";")) {
    const idx = pair.indexOf("=");
    if (idx > 0) {
      cookieMap.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  for (const raw of list) {
    const first = raw.split(";")[0];
    const idx = first.indexOf("=");
    if (idx > 0) {
      cookieMap.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim());
    }
  }
  return Array.from(cookieMap.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

function verifyPdfPayload(buffer: Buffer, contentType: string): void {
  if (!buffer || buffer.length === 0) {
    throw new ProxyFetchError(
      "EMPTY_BODY",
      "The remote server returned an empty response body.",
      502
    );
  }

  const head = buffer.subarray(0, Math.min(PDF_MAGIC_SCAN_BYTES, buffer.length));
  const hasPdfMagic = head.includes(PDF_MAGIC_BYTES);
  const ctLower = contentType.toLowerCase();
  const headText = head.toString("latin1").trimStart().toLowerCase();
  const looksLikeHtml =
    headText.startsWith("<!doctype html") ||
    headText.startsWith("<html") ||
    headText.startsWith("<head") ||
    headText.startsWith("<body") ||
    ctLower.includes("text/html");

  if (!hasPdfMagic && (looksLikeHtml || !ctLower.includes("application/pdf"))) {
    throw new ProxyFetchError(
      "NOT_A_PDF",
      looksLikeHtml
        ? "The URL returned an HTML webpage instead of a PDF file."
        : `The URL did not return a valid PDF (Content-Type: ${contentType || "unknown"}).`,
      422
    );
  }
}

interface RemoteFetchResult {
  statusCode: number;
  statusMessage: string;
  contentType: string;
  contentDisposition: string;
  finalUrl: string;
  buffer: Buffer;
}

type GotScrapingFn = (options: any) => Promise<any>;
let cachedGotScraping: GotScrapingFn | null | undefined = undefined;

async function getGotScraping(): Promise<GotScrapingFn | null> {
  if (cachedGotScraping !== undefined) return cachedGotScraping;
  try {
    const mod: any = await import("got-scraping");
    cachedGotScraping = mod.gotScraping || mod.default?.gotScraping || null;
  } catch {
    cachedGotScraping = null;
  }
  return cachedGotScraping;
}

function throwForNetworkError(err: any, fallbackMsg: string): never {
  if (err instanceof ProxyFetchError) throw err;
  const code = getErrorCode(err);
  if (isTimeoutError(err)) {
    throw new ProxyFetchError(
      "NETWORK_TIMEOUT",
      `Request timed out while fetching remote PDF${code ? ` (${code})` : ""}.`,
      504,
      { hardNetwork: true }
    );
  }
  if (isHardNetworkError(err)) {
    throw new ProxyFetchError(
      "HTTP_ERROR",
      `Network error fetching remote PDF${code ? ` (${code})` : ""}: ${err?.message || fallbackMsg}`,
      502,
      { hardNetwork: true }
    );
  }
  throw new ProxyFetchError(
    "HTTP_ERROR",
    err?.message || fallbackMsg,
    502,
    { hardNetwork: false }
  );
}

async function fetchWithGotScraping(
  initialUrl: string,
  useHttp2: boolean,
  rejectUnauthorized = true
): Promise<RemoteFetchResult> {
  const gotScraping = await getGotScraping();
  if (!gotScraping) {
    throw new Error("got-scraping unavailable");
  }

  let currentUrl = initialUrl;
  let referer = new URL(initialUrl).origin + "/";
  let cookieHeader = "";

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = await validateRemoteUrl(currentUrl);
    const headers: Record<string, string> = {
      Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
      Referer: referer,
    };
    if (cookieHeader) {
      headers["Cookie"] = cookieHeader;
    }

    const res = await gotScraping({
      url: parsed.toString(),
      method: "GET",
      http2: useHttp2,
      followRedirect: false,
      throwHttpErrors: false,
      responseType: "buffer",
      retry: { limit: 0 },
      headers,
      headerGeneratorOptions: {
        browsers: ["chrome", "edge"],
        devices: ["desktop"],
        operatingSystems: ["windows", "macos"],
      },
      timeout: {
        lookup: CONNECT_TIMEOUT_MS,
        connect: CONNECT_TIMEOUT_MS,
        secureConnect: CONNECT_TIMEOUT_MS,
        request: REQUEST_TIMEOUT_MS,
      },
      https: {
        rejectUnauthorized,
      },
    });

    const statusCode = Number(res.statusCode || 0);
    const location = res.headers?.location ? String(res.headers.location) : "";
    cookieHeader = mergeCookies(cookieHeader, res.headers?.["set-cookie"]);

    if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
      if (hop >= MAX_REDIRECTS) {
        throw new ProxyFetchError(
          "HTTP_ERROR",
          `Too many redirects (exceeded ${MAX_REDIRECTS} hops).`,
          502
        );
      }
      referer = parsed.toString();
      currentUrl = new URL(location, parsed).toString();
      continue;
    }

    const rawBody = res.rawBody || res.body;
    const buffer = Buffer.isBuffer(rawBody)
      ? rawBody
      : rawBody
      ? Buffer.from(rawBody)
      : Buffer.alloc(0);

    return {
      statusCode,
      statusMessage: String(res.statusMessage || ""),
      contentType: String(res.headers?.["content-type"] || ""),
      contentDisposition: String(res.headers?.["content-disposition"] || ""),
      finalUrl: parsed.toString(),
      buffer,
    };
  }

  throw new ProxyFetchError("HTTP_ERROR", "Exceeded redirect limit.", 502);
}

async function fetchWithStandardFetch(initialUrl: string): Promise<RemoteFetchResult> {
  let currentUrl = initialUrl;
  let referer = new URL(initialUrl).origin + "/";
  let cookieHeader = "";

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = await validateRemoteUrl(currentUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const headers: Record<string, string> = {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
        Referer: referer,
      };
      if (cookieHeader) {
        headers["Cookie"] = cookieHeader;
      }

      const res = await fetch(parsed.toString(), {
        method: "GET",
        redirect: "manual",
        headers,
        signal: controller.signal,
      });

      const statusCode = res.status;
      const location = res.headers.get("location") || "";
      const setCookies =
        typeof (res.headers as any).getSetCookie === "function"
          ? (res.headers as any).getSetCookie()
          : res.headers.get("set-cookie") || undefined;
      cookieHeader = mergeCookies(cookieHeader, setCookies);

      if ([301, 302, 303, 307, 308].includes(statusCode) && location) {
        res.body?.cancel().catch(() => {});
        if (hop >= MAX_REDIRECTS) {
          throw new ProxyFetchError(
            "HTTP_ERROR",
            `Too many redirects (exceeded ${MAX_REDIRECTS} hops).`,
            502
          );
        }
        referer = parsed.toString();
        currentUrl = new URL(location, parsed).toString();
        continue;
      }

      const arrBuf = await res.arrayBuffer();
      return {
        statusCode,
        statusMessage: res.statusText || "",
        contentType: res.headers.get("content-type") || "",
        contentDisposition: res.headers.get("content-disposition") || "",
        finalUrl: parsed.toString(),
        buffer: Buffer.from(arrBuf),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  throw new ProxyFetchError("HTTP_ERROR", "Exceeded redirect limit.", 502);
}

function requestWithNodeSingle(
  parsed: URL,
  rejectUnauthorized: boolean,
  referer: string,
  cookieHeader: string
): Promise<{
  statusCode: number;
  statusMessage: string;
  headers: http.IncomingHttpHeaders;
  buffer: Buffer;
}> {
  return new Promise((resolve, reject) => {
    const isHttps = parsed.protocol === "https:";
    const transport = isHttps ? https : http;
    const headers: Record<string, string> = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      Accept: "application/pdf,application/octet-stream,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9,ar;q=0.8",
      Referer: referer,
    };
    if (cookieHeader) {
      headers["Cookie"] = cookieHeader;
    }

    let settled = false;
    let connected = false;
    const connectTimer = setTimeout(() => {
      if (!connected && !settled) {
        settled = true;
        const err: any = new Error("Connection timed out");
        err.code = "ETIMEDOUT";
        req.destroy(err);
        reject(err);
      }
    }, CONNECT_TIMEOUT_MS);

    const requestTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        const err: any = new Error("Request timed out while fetching remote PDF");
        err.code = "ETIMEDOUT";
        req.destroy(err);
        reject(err);
      }
    }, REQUEST_TIMEOUT_MS);

    const cleanupTimers = () => {
      clearTimeout(connectTimer);
      clearTimeout(requestTimer);
    };

    const req = transport.request(
      parsed,
      {
        method: "GET",
        headers,
        agent: isHttps ? (rejectUnauthorized ? undefined : keepAliveHttpsInsecureAgent) : keepAliveHttpAgent,
        ...(isHttps ? { rejectUnauthorized } : {}),
      },
      (res) => {
        connected = true;
        clearTimeout(connectTimer);
        const statusCode = res.statusCode || 0;
        const statusMessage = res.statusMessage || "";

        if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location) {
          res.resume();
          cleanupTimers();
          if (!settled) {
            settled = true;
            resolve({ statusCode, statusMessage, headers: res.headers, buffer: Buffer.alloc(0) });
          }
          return;
        }

        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          cleanupTimers();
          if (!settled) {
            settled = true;
            resolve({
              statusCode,
              statusMessage,
              headers: res.headers,
              buffer: Buffer.concat(chunks),
            });
          }
        });
        res.on("error", (err) => {
          cleanupTimers();
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
      }
    );

    req.on("socket", (socket) => {
      socket.on("connect", () => {
        connected = true;
        clearTimeout(connectTimer);
      });
      socket.on("secureConnect", () => {
        connected = true;
        clearTimeout(connectTimer);
      });
    });

    req.on("error", (err) => {
      cleanupTimers();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });

    req.end();
  });
}

async function fetchWithNodeClient(
  initialUrl: string,
  rejectUnauthorized: boolean
): Promise<RemoteFetchResult> {
  let currentUrl = initialUrl;
  let referer = new URL(initialUrl).origin + "/";
  let cookieHeader = "";

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const parsed = await validateRemoteUrl(currentUrl);
    const res = await requestWithNodeSingle(parsed, rejectUnauthorized, referer, cookieHeader);
    cookieHeader = mergeCookies(cookieHeader, res.headers["set-cookie"]);

    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      if (hop >= MAX_REDIRECTS) {
        throw new ProxyFetchError(
          "HTTP_ERROR",
          `Too many redirects (exceeded ${MAX_REDIRECTS} hops).`,
          502
        );
      }
      referer = parsed.toString();
      currentUrl = new URL(String(res.headers.location), parsed).toString();
      continue;
    }

    return {
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
      contentType: String(res.headers["content-type"] || ""),
      contentDisposition: String(res.headers["content-disposition"] || ""),
      finalUrl: parsed.toString(),
      buffer: res.buffer,
    };
  }

  throw new ProxyFetchError("HTTP_ERROR", "Exceeded redirect limit.", 502);
}

function classifyHttpStatus(statusCode: number, statusMessage: string): ProxyFetchError {
  if (statusCode === 403 || statusCode === 429) {
    return new ProxyFetchError(
      "BLOCKED_OR_RATE_LIMITED",
      `Remote server blocked or rate-limited the request (HTTP ${statusCode}${statusMessage ? `: ${statusMessage}` : ""}).`,
      statusCode,
      { httpStatus: statusCode }
    );
  }
  return new ProxyFetchError(
    "HTTP_ERROR",
    `Remote server returned HTTP ${statusCode}${statusMessage ? `: ${statusMessage}` : ""}.`,
    statusCode || 502,
    { httpStatus: statusCode }
  );
}

async function fetchRemotePdfSmart(
  targetUrl: string,
  useStealth: boolean = true
): Promise<RemoteFetchResult> {
  // Validate initial URL and IP before attempting any outbound request
  const initialParsed = await validateRemoteUrl(targetUrl);
  const initialHost = initialParsed.hostname.toLowerCase();

  let lastResult: RemoteFetchResult | null = null;
  let lastError: any = null;
  let sawTlsError = tlsFallbackHosts.has(initialHost);

  if (useStealth) {
    // Step 1: Stealth got-scraping with HTTP/2 (uses cached TLS fallback flag if host needs it)
    try {
      const res = await fetchWithGotScraping(targetUrl, true, !sawTlsError);
      if (res.statusCode >= 200 && res.statusCode < 300) return res;
      if (DEFINITIVE_HTTP_STATUSES.has(res.statusCode)) {
        throw classifyHttpStatus(res.statusCode, res.statusMessage);
      }
      lastResult = res;
      if (!shouldDowngradeOrFallback(res.statusCode)) {
        throw classifyHttpStatus(res.statusCode, res.statusMessage);
      }
    } catch (err: any) {
      if (err instanceof ProxyFetchError) throw err;
      if (isHardNetworkError(err)) throwForNetworkError(err, "Failed to reach remote server");
      if (isTlsError(err)) {
        sawTlsError = true;
        tlsFallbackHosts.add(initialHost);
      }
      lastError = err;
    }

    // Step 2: Downgrade to got-scraping with HTTP/1.1
    if (!sawTlsError) {
      try {
        const res = await fetchWithGotScraping(targetUrl, false, true);
        if (res.statusCode >= 200 && res.statusCode < 300) return res;
        if (DEFINITIVE_HTTP_STATUSES.has(res.statusCode)) {
          throw classifyHttpStatus(res.statusCode, res.statusMessage);
        }
        lastResult = res;
        if (!shouldDowngradeOrFallback(res.statusCode)) {
          throw classifyHttpStatus(res.statusCode, res.statusMessage);
        }
      } catch (err: any) {
        if (err instanceof ProxyFetchError) throw err;
        if (isHardNetworkError(err)) throwForNetworkError(err, "Failed to reach remote server");
        if (isTlsError(err)) {
          sawTlsError = true;
          tlsFallbackHosts.add(initialHost);
        }
        lastError = err;
      }
    }
  }

  // Step 3: Fallback to standard fetch (manual redirects, abort timeout)
  if (!sawTlsError) {
    try {
      const res = await fetchWithStandardFetch(targetUrl);
      if (res.statusCode >= 200 && res.statusCode < 300) return res;
      if (DEFINITIVE_HTTP_STATUSES.has(res.statusCode)) {
        throw classifyHttpStatus(res.statusCode, res.statusMessage);
      }
      lastResult = res;
    } catch (err: any) {
      if (err instanceof ProxyFetchError) throw err;
      if (isHardNetworkError(err)) throwForNetworkError(err, "Failed to reach remote server");
      if (isTlsError(err)) {
        sawTlsError = true;
        tlsFallbackHosts.add(initialHost);
      }
      lastError = err;
    }
  }

  // Step 4: TLS certificate-chain fallback (only for incomplete/self-signed chains, never on hard network errors)
  if (sawTlsError) {
    try {
      const res = await fetchWithNodeClient(targetUrl, false);
      if (res.statusCode >= 200 && res.statusCode < 300) return res;
      throw classifyHttpStatus(res.statusCode, res.statusMessage);
    } catch (err: any) {
      if (err instanceof ProxyFetchError) throw err;
      throwForNetworkError(err, "Failed to fetch remote PDF");
    }
  }

  if (lastResult) {
    throw classifyHttpStatus(lastResult.statusCode, lastResult.statusMessage);
  }
  throwForNetworkError(lastError, "Failed to fetch remote PDF");
}

async function handlePdfProxy(req: express.Request, res: express.Response) {
  const bodyUrl = req.body && typeof req.body.url === "string" ? req.body.url : "";
  const queryUrl = typeof req.query.url === "string" ? req.query.url : "";
  const rawUrl = (bodyUrl || queryUrl).trim();
  if (!rawUrl) {
    return res.status(400).json({
      error: "Missing url parameter.",
      code: "INVALID_URL" as ProxyErrorCode,
    });
  }

  const bodyStealth =
    req.body && typeof req.body.stealth === "boolean" ? req.body.stealth : undefined;
  const queryStealth =
    typeof req.query.stealth === "string"
      ? req.query.stealth !== "false" && req.query.stealth !== "0"
      : undefined;
  const useStealth = bodyStealth ?? queryStealth ?? true;

  try {
    const result = await fetchRemotePdfSmart(rawUrl, useStealth);

    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw classifyHttpStatus(result.statusCode, result.statusMessage);
    }

    verifyPdfPayload(result.buffer, result.contentType);

    const filename = extractFilenameFromHeaders(result.contentDisposition, result.finalUrl || rawUrl);
    const asciiSafeName = filename.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "_");
    const encodedName = encodeURIComponent(filename);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Length", String(result.buffer.length));
    res.setHeader("X-PDF-Filename", encodedName);
    res.setHeader("X-PDF-Size", String(result.buffer.length));
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiSafeName}"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader("Cache-Control", "no-store");
    res.send(result.buffer);
  } catch (err: any) {
    const proxyErr =
      err instanceof ProxyFetchError
        ? err
        : new ProxyFetchError(
            isTimeoutError(err) ? "NETWORK_TIMEOUT" : "HTTP_ERROR",
            err?.message || "Failed to fetch remote PDF.",
            isTimeoutError(err) ? 504 : 502
          );

    console.warn(`[PDF Proxy] ${proxyErr.code} (${rawUrl}): ${proxyErr.message}`);
    res.status(proxyErr.status).json({
      error: proxyErr.message,
      code: proxyErr.code,
      ...(proxyErr.httpStatus ? { httpStatus: proxyErr.httpStatus } : {}),
    });
  }
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
  const HOST = process.env.HOST || "0.0.0.0";

  app.use(express.json());

  // Smart PDF proxy endpoints (GET + POST share the same handler)
  app.get("/api/proxy-pdf", handlePdfProxy);
  app.get("/api/fetch-pdf", handlePdfProxy);
  app.post("/api/fetch-pdf", handlePdfProxy);

  // Health check
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  // Vite middleware for development (lazy dynamic import so production desktop builds do not need vite)
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath =
      process.env.APP_DIST_PATH ||
      process.env.STATIC_DIST_DIR ||
      path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
    if (process.env.ELECTRON_MODE === "1") {
      console.log(`READY_PORT:${actualPort}`);
    } else {
      console.log(`Server running on http://${HOST}:${actualPort}`);
    }
  });
}

startServer();
