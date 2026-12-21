const http = require("node:http");

const PORT = Number(process.env.PORT || 10000);
const ALLOWED_ORIGIN = "https://br-tunnel-lab.onrender.com";

function send(res, status, body, origin) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "access-control-allow-origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null",
    "vary": "Origin",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || "";
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null",
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-max-age": "600",
      "vary": "Origin"
    });
    return res.end();
  }

  const url = new URL(req.url, "http://localhost");
  if (req.method !== "GET") return send(res, 405, { ok: false, error: "method_not_allowed" }, origin);

  if (url.pathname === "/healthz") {
    return send(res, 200, { ok: true, service: "BR Tunnel Gateway", mode: "server-egress-diagnostic" }, origin);
  }

  if (url.pathname === "/api/status") {
    return send(res, 200, {
      ok: true,
      service: "BR Tunnel Gateway",
      configuredRegion: "Frankfurt, Germany",
      capability: "server_egress_test",
      vpn: false,
      proxyBrowsing: false
    }, origin);
  }

  if (url.pathname === "/api/egress-ip") {
    try {
      const response = await fetch("https://api.ipify.org?format=json", {
        headers: { "accept": "application/json" },
        signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error("upstream_unavailable");
      const data = await response.json();
      const octets = typeof data.ip === "string" ? data.ip.split(".") : [];
      if (octets.length !== 4 || octets.some(part => !/^[0-9]{1,3}$/.test(part) || Number(part) > 255)) {
        throw new Error("invalid_upstream_response");
      }
      return send(res, 200, {
        ok: true,
        serverEgressIp: data.ip,
        configuredRegion: "Frankfurt, Germany",
        explanation: "Este é o IP de saída do pedido feito pelo servidor BR Tunnel. Não é o IP do teu dispositivo e não altera a tua ligação."
      }, origin);
    } catch {
      return send(res, 502, { ok: false, error: "egress_check_failed" }, origin);
    }
  }

  return send(res, 404, { ok: false, error: "not_found" }, origin);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("BR Tunnel Gateway listening on " + PORT);
});
