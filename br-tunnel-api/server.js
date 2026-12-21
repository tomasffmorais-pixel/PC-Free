const http = require("node:http");
const https = require("node:https");
const dns = require("node:dns").promises;
const net = require("node:net");
const { createRemoteBrowserManager } = require("./remote-browser");

const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || "https://br-tunnel-lab.onrender.com";
const REGION_LABEL = process.env.REGION_LABEL || "Frankfurt, Alemanha";
const MAX_BYTES = 1_000_000;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 12;
const requestsByIp = new Map();

function send(res, status, body, origin) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "Accept, Content-Type",
    "vary": "Origin",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer"
  });
  res.end(JSON.stringify(body));
}

function ipv4Number(ip) {
  return ip.split(".").reduce((n, octet) => ((n * 256) + Number(octet)) >>> 0, 0) >>> 0;
}
function inCidr(ip, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4Number(ip) & mask) === (ipv4Number(base) & mask);
}
function isPublicIpv4(ip) {
  if (net.isIP(ip) !== 4) return false;
  const blocked = [
    ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],
    ["169.254.0.0",16],["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],
    ["192.168.0.0",16],["198.18.0.0",15],["198.51.100.0",24],
    ["203.0.113.0",24],["224.0.0.0",4],["240.0.0.0",4]
  ];
  return !blocked.some(([base,bits]) => inCidr(ip,base,bits));
}


function isPublicIpv6(ip) {
  if (net.isIP(ip) !== 6) return false;
  const value = ip.toLowerCase();
  if (value === "::" || value === "::1" || value.startsWith("fc") ||
      value.startsWith("fd") || /^fe[89ab]/.test(value) ||
      value.startsWith("ff") || value.startsWith("::ffff:") ||
      value.startsWith("2001:db8:")) return false;
  const firstGroup = parseInt(value.split(":")[0] || "0", 16);
  return firstGroup >= 0x2000 && firstGroup <= 0x3fff;
}

function takeRateLimit(ip) {
  const now = Date.now();
  const entry = requestsByIp.get(ip);
  if (!entry || now - entry.startedAt >= RATE_WINDOW_MS) {
    requestsByIp.set(ip, { startedAt: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= RATE_LIMIT;
}

async function validateTarget(raw) {
  if (typeof raw !== "string" || raw.length > 2048) throw new Error("URL inválido ou demasiado comprido.");
  let target;
  try { target = new URL(raw); } catch { throw new Error("Introduz um endereço HTTP ou HTTPS válido."); }

  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Só são aceites páginas web públicas HTTP ou HTTPS.");
  }
  const standardPort = target.protocol === "https:" ? "443" : "80";
  if (target.port && target.port !== standardPort) {
    throw new Error("Por segurança, só são permitidas as portas web normais (80 para HTTP e 443 para HTTPS).");
  }
  const hostname = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostname || net.isIP(hostname) || hostname === "localhost" ||
      hostname.endsWith(".localhost") || hostname.endsWith(".local") ||
      hostname.endsWith(".internal")) {
    throw new Error("Este endereço não é permitido.");
  }

  let records;
  try { records = await dns.lookup(hostname, { all: true, verbatim: true }); }
  catch { throw new Error("Não foi possível encontrar esse domínio."); }

  const ipv4 = records.filter(record => record.family === 4);
  const ipv6 = records.filter(record => record.family === 6);
  if (ipv4.length === 0 || ipv4.some(record => !isPublicIpv4(record.address)) ||
      ipv6.some(record => !isPublicIpv6(record.address))) {
    throw new Error("O domínio não tem apenas endereços IP públicos permitidos.");
  }

  return { target, pinnedAddress: ipv4[0].address };
}

const remoteBrowser = createRemoteBrowserManager({ validateTarget, send, region: REGION_LABEL });

function requestPinned(target, address) {
  return new Promise((resolve, reject) => {
    const secure = target.protocol === "https:";
    const transport = secure ? https : http;
    const port = target.port ? Number(target.port) : (secure ? 443 : 80);
    const options = {
      protocol: target.protocol,
      hostname: target.hostname,
      ...(secure ? { servername: target.hostname } : {}),
      port,
      path: target.pathname + target.search,
      method: "GET",
      headers: {
        "user-agent": "BRTunnel-Reader/1.0 (+https://br-tunnel-lab.onrender.com)",
        "accept": "text/html, text/plain;q=0.9",
        "accept-encoding": "identity"
      },
      lookup: (_hostname, options, callback) => {
        // Node.js may request all DNS records when autoSelectFamily is enabled.
        // In that mode the lookup callback must receive an array of { address, family }.
        if (typeof options === "function") {
          callback = options;
          options = {};
        }
        if (!address || net.isIP(address) !== 4) {
          return callback(new Error("O gateway não tem um IPv4 de destino válido."));
        }
        if (options && options.all) {
          return callback(null, [{ address, family: 4 }]);
        }
        return callback(null, address, 4);
      }
    };
    const req = transport.request(options, response => {
      const status = response.statusCode || 0;
      const location = response.headers.location || null;
      const contentType = String(response.headers["content-type"] || "").toLowerCase();
      const declaredLength = Number(response.headers["content-length"] || 0);
      if (declaredLength > MAX_BYTES) {
        response.destroy();
        return reject(new Error("A página é demasiado grande para o leitor."));
      }

      const chunks = [];
      let total = 0;
      response.on("data", chunk => {
        total += chunk.length;
        if (total > MAX_BYTES) {
          response.destroy(new Error("A página excede o limite de tamanho."));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => resolve({
        status, location, contentType, body: Buffer.concat(chunks).toString("utf8")
      }));
      response.on("error", reject);
    });
    req.setTimeout(10_000, () => req.destroy(new Error("A página demorou demasiado tempo a responder.")));
    req.on("error", reject);
    req.end();
  });
}

function decodeEntities(value) {
  const named = { amp:"&",lt:"<",gt:">",quot:'"',apos:"'",nbsp:" ",copy:"©",reg:"®",mdash:"—",ndash:"–",hellip:"…" };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === "#") {
      const hex = entity[1].toLowerCase() === "x";
      const code = parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
      try { return Number.isFinite(code) ? String.fromCodePoint(code) : match; } catch { return match; }
    }
    return Object.prototype.hasOwnProperty.call(named, entity.toLowerCase()) ? named[entity.toLowerCase()] : match;
  });
}
function cleanText(html) {
  return decodeEntities(html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|form|template|head)[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(br|\/p|\/div|\/article|\/section|\/h[1-6]|\/li|\/tr|\/blockquote)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
  ).trim().slice(0, 35_000);
}
function extractPage(html, baseUrl) {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? cleanText(titleMatch[1]).slice(0, 180) : new URL(baseUrl).hostname;
  const links = [];
  const anchorRegex = /<a\b[^>]*href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
  let match;
  while ((match = anchorRegex.exec(html)) && links.length < 35) {
    const href = decodeEntities(match[1] || match[2] || match[3] || "").trim();
    const label = cleanText(match[4] || "").slice(0, 110);
    if (!href || !label) continue;
    try {
      const u = new URL(href, baseUrl);
      if (["http:", "https:"].includes(u.protocol) && !links.some(item => item.url === u.href)) {
        links.push({ title: label, url: u.href });
      }
    } catch {}
  }
  const text = cleanText(html);
  return { title, text, links };
}

async function readPublicPage(rawUrl) {
  let current = rawUrl;
  for (let hop = 0; hop <= 4; hop += 1) {
    const { target, pinnedAddress } = await validateTarget(current);
    const response = await requestPinned(target, pinnedAddress);
    if ([301,302,303,307,308].includes(response.status) && response.location) {
      if (hop === 4) throw new Error("A página redirecionou demasiadas vezes.");
      const next = new URL(response.location, target);
      current = next.href;
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error("O site respondeu com o código HTTP " + response.status + ".");
    }
    if (!response.contentType.includes("text/html") &&
        !response.contentType.includes("application/xhtml+xml") &&
        !response.contentType.includes("text/plain")) {
      throw new Error("Este leitor só apresenta páginas de texto ou HTML.");
    }
    const page = extractPage(response.body, target.href);
    if (!page.text) throw new Error("Não foi encontrado texto legível nesta página.");
    return {
      ok: true,
      title: page.title,
      url: target.href,
      region: REGION_LABEL,
      mode: "reader-relay",
      text: page.text,
      links: page.links,
      note: "Conteúdo público obtido pelo servidor BR Tunnel. É um leitor por relay, não uma VPN; scripts, sessões e formulários não são transferidos."
    };
  }
  throw new Error("Não foi possível abrir esta página.");
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "Accept, Content-Type",
      "access-control-max-age": "600",
      "vary": "Origin"
    });
    return res.end();
  }
  const url = new URL(req.url, "http://localhost");
  if (url.pathname.startsWith("/api/browser/")) {
    if (url.pathname === "/api/browser/create" && req.method === "POST") {
      const clientIp = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown").split(",")[0].trim();
      if (!takeRateLimit("browser:" + clientIp)) {
        return send(res, 429, { ok: false, error: "Limite temporário de criação de sessões atingido." }, origin);
      }
    }
    return remoteBrowser.handle(req, res, url);
  }
  if (req.method !== "GET") return send(res, 405, { ok: false, error: "method_not_allowed" }, origin);
  if (url.pathname === "/healthz") {
    return send(res, 200, { ok: true, service: "BR Tunnel Gateway", mode: "remote-chromium-reader-relay" }, origin);
  }
  if (url.pathname === "/api/status") {
    return send(res, 200, {
      ok: true, service: "BR Tunnel Gateway", region: REGION_LABEL,
      capability: "public_http_https_remote_browser_and_reader", vpn: false, remoteBrowser: true, deviceWideVpn: false
    }, origin);
  }
  if (url.pathname === "/api/egress-ip") {
    try {
      const providers = [
        {
          url: "https://api.ipify.org/?format=json",
          parse: body => JSON.parse(body).ip
        },
        {
          url: "https://checkip.amazonaws.com/",
          parse: body => body.trim()
        },
        {
          url: "https://icanhazip.com/",
          parse: body => body.trim()
        },
        {
          url: "https://ifconfig.me/ip",
          parse: body => body.trim()
        }
      ];
      const failures = [];
      let publicIp = null;
      for (const provider of providers) {
        try {
          const { target, pinnedAddress } = await validateTarget(provider.url);
          const response = await requestPinned(target, pinnedAddress);
          if (response.status !== 200) throw new Error("HTTP " + response.status);
          const candidate = provider.parse(response.body);
          if (typeof candidate !== "string" || net.isIP(candidate) !== 4 || !isPublicIpv4(candidate)) {
            throw new Error("A resposta não continha um IPv4 público válido.");
          }
          publicIp = candidate;
          break;
        } catch (error) {
          const host = new URL(provider.url).hostname;
          const reason = error && error.message ? error.message : "falha sem detalhe";
          failures.push(host + ": " + reason);
          console.warn("Egress IP provider failed (" + host + "): " + reason);
        }
      }
      if (!publicIp) {
        throw new Error(failures.join(" | ") || "Nenhuma fonte de IP respondeu.");
      }
      return send(res, 200, {
        ok: true, serverEgressIp: publicIp, region: REGION_LABEL,
        explanation: "IP público usado pelo servidor para o pedido. Não é o IP do dispositivo."
      }, origin);
    } catch (error) {
      const detail = error && error.message ? error.message : "Nenhuma fonte de IP respondeu.";
      console.error("Egress IP check failed: " + detail);
      return send(res, 502, {
        ok: false, error: "egress_check_failed", detail: detail.slice(0, 500)
      }, origin);
    }
  }
  if (url.pathname === "/api/read") {
    const clientIp = String(req.socket.remoteAddress || "unknown");
    if (!takeRateLimit(clientIp)) return send(res, 429, { ok: false, error: "Limite temporário de pedidos atingido. Tenta novamente mais tarde." }, origin);
    try {
      const result = await readPublicPage(url.searchParams.get("url"));
      return send(res, 200, result, origin);
    } catch (error) {
      return send(res, 400, { ok: false, error: error.message || "Não foi possível ler esta página." }, origin);
    }
  }
  return send(res, 404, { ok: false, error: "not_found" }, origin);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("BR Tunnel Gateway reader-relay listening on " + PORT);
});
