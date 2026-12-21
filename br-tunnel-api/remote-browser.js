const { randomBytes } = require("node:crypto");

const WIDTH = 1100;
const HEIGHT = 720;
const MAX_SESSIONS = 1;
const IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_ACTION_TEXT = 2500;
const ALLOWED_KEYS = new Set([
  "Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown",
  "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown", "Space"
]);

function readJson(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Pedido demasiado grande."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("JSON inválido."));
      }
    });
    req.on("error", reject);
  });
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function createRemoteBrowserManager({ validateTarget, send, region }) {
  const sessions = new Map();
  let browser = null;
  let browserStarting = null;

  function browserIsConnected(instance) {
    if (!instance) return false;
    // Puppeteer 26 exposes `connected` as a property; older versions used isConnected().
    if (typeof instance.isConnected === "function") return instance.isConnected();
    return instance.connected === true;
  }

  async function getBrowser() {
    if (browserIsConnected(browser)) return browser;
    if (browserStarting) return browserStarting;

    browserStarting = (async () => {
      const [{ default: chromium }, puppeteer] = await Promise.all([
        import("@sparticuz/chromium"),
        Promise.resolve(require("puppeteer-core"))
      ]);
      // Keep Chromium's default graphics stack enabled. Disabling it can cause
      // incomplete rendering or blank captures in headless environments.
      const launched = await puppeteer.launch({
        args: await puppeteer.defaultArgs({ args: chromium.args, headless: "shell" }),
        executablePath: await chromium.executablePath(),
        headless: "shell",
        defaultViewport: { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 },
        timeout: 45_000,
        protocolTimeout: 30_000
      });
      launched.on("disconnected", () => {
        if (browser === launched) browser = null;
      });
      browser = launched;
      return launched;
    })();

    try {
      return await browserStarting;
    } finally {
      browserStarting = null;
    }
  }

  async function closeSession(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    try { await session.context.close(); } catch {}
    if (sessions.size === 0 && browser) {
      const oldBrowser = browser;
      browser = null;
      try { await oldBrowser.close(); } catch {}
    }
  }

  async function closeExpiredSessions() {
    const now = Date.now();
    for (const [id, session] of sessions) {
      if (now - session.lastUsed > IDLE_TIMEOUT_MS) {
        await closeSession(id);
      }
    }
  }

  const cleanupTimer = setInterval(() => {
    closeExpiredSessions().catch(error => {
      console.warn("Remote browser cleanup failed:", error.message);
    });
  }, 60_000);
  cleanupTimer.unref?.();

  async function safeTarget(raw) {
    if (typeof raw !== "string" || raw.length > 2048) {
      throw new Error("Endereço inválido.");
    }
    let parsed;
    try { parsed = new URL(raw); }
    catch { throw new Error("Introduz um endereço HTTP ou HTTPS válido."); }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      throw new Error("O navegador remoto só abre páginas HTTP ou HTTPS.");
    }
    await validateTarget(parsed.href);
    return parsed.href;
  }

  async function allowRequest(raw) {
    let parsed;
    try { parsed = new URL(raw); }
    catch { return false; }
    if (["data:", "blob:", "about:"].includes(parsed.protocol)) return true;

    let candidate = parsed.href;
    if (parsed.protocol === "ws:") candidate = candidate.replace(/^ws:/i, "http:");
    else if (parsed.protocol === "wss:") candidate = candidate.replace(/^wss:/i, "https:");
    else if (!["http:", "https:"].includes(parsed.protocol)) return false;

    try {
      await validateTarget(candidate);
      return true;
    } catch {
      return false;
    }
  }

  async function attachRequestGuard(page) {
    await page.setRequestInterception(true);
    page.on("request", request => {
      const raw = request.url();
      allowRequest(raw).then(allowed => {
        if (allowed) return request.continue().catch(() => {});
        return request.abort("blockedbyclient").catch(() => {});
      }).catch(() => request.abort("blockedbyclient").catch(() => {}));
    });
    page.on("dialog", dialog => dialog.accept().catch(() => {}));
    page.setDefaultNavigationTimeout(25_000);
    page.setDefaultTimeout(12_000);
  }

  async function waitForVisualReady(page) {
    await page.evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise(resolve => setTimeout(resolve, 1800))
        ]);
      }
      const visibleImages = Array.from(document.images).filter(img => {
        const rect = img.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 &&
          rect.bottom > 0 && rect.right > 0 &&
          rect.top < window.innerHeight && rect.left < window.innerWidth;
      });
      await Promise.race([
        Promise.all(visibleImages.map(img => img.decode().catch(() => undefined))),
        new Promise(resolve => setTimeout(resolve, 1800))
      ]);
      await new Promise(resolve => requestAnimationFrame(() =>
        requestAnimationFrame(resolve)
      ));
    }).catch(() => {});
  }

  async function snapshot(session) {
    if (session.page.isClosed()) throw new Error("A página remota foi fechada.");
    await waitForVisualReady(session.page);
    const image = await session.page.screenshot({
      type: "jpeg",
      quality: 58,
      optimizeForSpeed: true
    });
    session.lastUsed = Date.now();
    return {
      ok: true,
      sessionId: session.id,
      title: (await session.page.title().catch(() => "")) || "Página remota",
      url: session.page.url(),
      region,
      viewport: { width: WIDTH, height: HEIGHT },
      // Puppeteer may return Uint8Array rather than Buffer; normalize before base64 encoding.
      screenshot: Buffer.from(image).toString("base64")
    };
  }

  async function create(req, res) {
    await closeExpiredSessions();
    if (sessions.size >= MAX_SESSIONS) {
      return send(res, 429, {
        ok: false,
        error: "browser_busy",
        detail: "Esta região já tem uma sessão de navegador ativa. Fecha-a ou tenta outra região."
      });
    }

    let context;
    try {
      const body = await readJson(req);
      const target = await safeTarget(body.url);
      const launched = await getBrowser();
      context = await launched.createBrowserContext();
      const page = await context.newPage();
      await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
      await attachRequestGuard(page);

      try {
        await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25_000 });
      } catch (error) {
        if (page.url() === "about:blank") throw error;
      }
      await wait(900);

      const id = randomBytes(24).toString("base64url");
      const session = { id, context, page, lastUsed: Date.now() };
      sessions.set(id, session);
      return send(res, 200, await snapshot(session));
    } catch (error) {
      if (context) {
        try { await context.close(); } catch {}
      }
      if (sessions.size === 0 && browser) {
        const oldBrowser = browser;
        browser = null;
        try { await oldBrowser.close(); } catch {}
      }
      const message = error && error.message ? error.message : "Não foi possível iniciar o navegador remoto.";
      console.error("Remote browser create failed:", message);
      return send(res, 502, { ok: false, error: "browser_start_failed", detail: message.slice(0, 300) });
    }
  }

  async function action(req, res) {
    let body;
    try { body = await readJson(req); }
    catch (error) { return send(res, 400, { ok: false, error: error.message }); }

    const session = sessions.get(String(body.sessionId || ""));
    if (!session) return send(res, 404, { ok: false, error: "A sessão expirou. Cria uma nova sessão." });

    try {
      const page = session.page;
      switch (body.action) {
        case "navigate": {
          const target = await safeTarget(body.url);
          try { await page.goto(target, { waitUntil: "domcontentloaded", timeout: 25_000 }); }
          catch (error) {
            if (page.url() === "about:blank") throw error;
          }
          break;
        }
        case "back":
          await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          break;
        case "forward":
          await page.goForward({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          break;
        case "reload":
          await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          break;
        case "click": {
          const x = Number(body.x);
          const y = Number(body.y);
          if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > WIDTH || y > HEIGHT) {
            throw new Error("Coordenadas de clique inválidas.");
          }
          await page.mouse.click(x, y);
          break;
        }
        case "type": {
          const value = String(body.text || "");
          if (value.length > MAX_ACTION_TEXT) throw new Error("Texto demasiado comprido.");
          await page.keyboard.insertText(value);
          break;
        }
        case "key": {
          const key = String(body.key || "");
          if (!ALLOWED_KEYS.has(key)) throw new Error("Tecla não permitida.");
          await page.keyboard.press(key);
          break;
        }
        case "scroll": {
          const deltaX = Math.max(-1200, Math.min(1200, Number(body.deltaX) || 0));
          const deltaY = Math.max(-1200, Math.min(1200, Number(body.deltaY) || 0));
          await page.mouse.wheel({ deltaX, deltaY });
          break;
        }
        default:
          throw new Error("Ação de navegador desconhecida.");
      }
      await wait(body.action === "navigate" ? 800 : 300);
      session.lastUsed = Date.now();
      return send(res, 200, await snapshot(session));
    } catch (error) {
      const message = error && error.message ? error.message : "A ação não foi concluída.";
      return send(res, 400, { ok: false, error: message.slice(0, 300) });
    }
  }

  async function view(res, url) {
    const session = sessions.get(String(url.searchParams.get("id") || ""));
    if (!session) return send(res, 404, { ok: false, error: "A sessão expirou. Cria uma nova sessão." });
    try {
      return send(res, 200, await snapshot(session));
    } catch (error) {
      return send(res, 400, { ok: false, error: error.message || "Não foi possível obter a imagem." });
    }
  }

  async function handle(req, res, url) {
    if (url.pathname === "/api/browser/status" && req.method === "GET") {
      return send(res, 200, {
        ok: true,
        available: true,
        mode: "remote-chromium",
        region,
        activeSessions: sessions.size,
        maxSessions: MAX_SESSIONS,
        sessionIdleMinutes: IDLE_TIMEOUT_MS / 60_000
      });
    }
    if (url.pathname === "/api/browser/create" && req.method === "POST") return create(req, res);
    if (url.pathname === "/api/browser/action" && req.method === "POST") return action(req, res);
    if (url.pathname === "/api/browser/view" && req.method === "GET") return view(res, url);
    if (url.pathname === "/api/browser/close" && req.method === "POST") {
      try {
        const body = await readJson(req);
        await closeSession(String(body.sessionId || ""));
        return send(res, 200, { ok: true, closed: true });
      } catch (error) {
        return send(res, 400, { ok: false, error: error.message || "Não foi possível fechar a sessão." });
      }
    }
    return send(res, 404, { ok: false, error: "browser_endpoint_not_found" });
  }

  return { handle };
}

module.exports = { createRemoteBrowserManager };
