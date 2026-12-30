#!/usr/bin/env node
const pos = process.argv.indexOf("--lang");
const es = /^es/i.test((pos < 0 ? "" : process.argv.splice(pos, 2)[1]) || Intl.DateTimeFormat().resolvedOptions().locale);
/*
 * tapcheck: a thumb-first tester for web apps at real phone sizes.
 * Drives a hidden Chrome over CDP (Node 22+, zero dependencies), blocks external network,
 * walks your screens tapping buttons with reproducible randomness, and writes report.json and report.html.
 *
 * Usage:
 *   node tapcheck.mjs --site <folder or http://127.0.0.1:port> --out <folder>
 *     [--steps 60] [--seed 7] [--setup file.js] [--routes /,/settings] [--phones all|quick]
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";

// ============================================================================
// Fixed settings and catalogs
// ============================================================================

const CONCURRENCIA_MAX = 4;
const TOPE_POR_CELULAR_MS = 90_000;
const TIMEOUT_CDP_MS = 18_000;

// Only local traffic plus a few static font/library hosts. No test ever reaches a real server.
const HOSTS_PERMITIDOS = new Set([
  "127.0.0.1",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "cdn.jsdelivr.net",
]);

const CATALOGO_CELULARES = [
  { id: "iphone-se-320", nombre: "iPhone SE 320×568", ancho: 320, alto: 568, letraGrande: false, rapido: false },
  { id: "android-360", nombre: (es ? "Android chico 360×740" : "Small Android 360×740"), ancho: 360, alto: 740, letraGrande: true, rapido: true },
  { id: "iphone-se-375", nombre: "iPhone SE 375×667", ancho: 375, alto: 667, letraGrande: false, rapido: false },
  { id: "iphone-390", nombre: "iPhone 390×844", ancho: 390, alto: 844, letraGrande: true, rapido: true },
  { id: "android-412", nombre: "Android 412×915", ancho: 412, alto: 915, letraGrande: false, rapido: false },
  { id: "iphone-430", nombre: "iPhone 430×932", ancho: 430, alto: 932, letraGrande: false, rapido: true },
  { id: "tableta-768", nombre: (es ? "Tableta 768×1024" : "Tablet 768×1024"), ancho: 768, alto: 1024, letraGrande: false, rapido: false },
];

const TEMAS = ["claro", "oscuro"];

// Orden exigido en el informe: de lo más grave a lo dudoso.
const TIPOS_FALLO = [
  { clave: "error", ...(es ? {etiqueta: "Errores", singular: "Error"} : {etiqueta: "Errors", singular: "Error"}) },
  { clave: "tapado", ...(es ? {etiqueta: "Tapados", singular: "Botón tapado"} : {etiqueta: "Covered", singular: "Covered button"}) },
  { clave: "cortado", ...(es ? {etiqueta: "Cortados", singular: "Texto cortado"} : {etiqueta: "Clipped", singular: "Clipped text"}) },
  { clave: "se_sale", ...(es ? {etiqueta: "Se sale", singular: "Se sale por la derecha"} : {etiqueta: "Overflow", singular: "Overflows to the right"}) },
  { clave: "chico", ...(es ? {etiqueta: "Chicos", singular: "Botón chico"} : {etiqueta: "Too small", singular: "Tap target too small"}) },
  { clave: "contraste", ...(es ? {etiqueta: "Contraste", singular: "Contraste bajo"} : {etiqueta: "Contrast", singular: "Low contrast"}) },
  { clave: "dudoso", ...(es ? {etiqueta: "Dudosos", singular: "Dudoso (no hace nada)"} : {etiqueta: "Dead taps", singular: "Tap that does nothing"}) },
];

const ORDEN_TIPO = new Map(TIPOS_FALLO.map((t, i) => [t.clave, i]));
const ETIQUETA_SINGULAR = new Map(TIPOS_FALLO.map((t) => [t.clave, t.singular]));

const TIPOS_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

// ============================================================================
// Registro global de recursos para limpiar siempre (incluso en Ctrl+C o error)
// ============================================================================

const recursosActivos = new Set();
let servidorLocal = null;
let cerrando = false;

function limpiarSincrono() {
  for (const rec of [...recursosActivos]) {
    try {
      if (rec.ws && rec.ws.readyState === WebSocket.OPEN) rec.ws.close();
    } catch {}
    try {
      if (rec.proc && !rec.proc.killed) rec.proc.kill();
    } catch {}
  }
  // En Windows Chrome puede tardar unos milisegundos en soltar archivos del perfil;
  // maxRetries evita dejar carpetas huérfanas en TEMP.
  for (const rec of [...recursosActivos]) {
    if (!rec.perfil) continue;
    try {
      fs.rmSync(rec.perfil, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
    } catch {}
    recursosActivos.delete(rec);
  }
  if (servidorLocal) {
    try {
      servidorLocal.close();
    } catch {}
    servidorLocal = null;
  }
}

function instalarManejadoresSalida() {
  const salir = (codigo, motivo) => {
    if (cerrando) return;
    cerrando = true;
    if (motivo) console.error(motivo);
    limpiarSincrono();
    process.exit(codigo);
  };
  process.on("SIGINT", () => salir(130, "\nInterrumpido (Ctrl+C). Cerrando Chrome y limpiando perfiles..."));
  process.on("SIGTERM", () => salir(143, "\nDetenido. Cerrando Chrome y limpiando perfiles..."));
  process.on("uncaughtException", (err) => salir(1, (es ? `Error inesperado: ${err?.message || err}` : `Unexpected error: ${err?.message || err}`)));
  process.on("unhandledRejection", (err) => salir(1, `Promesa rechazada: ${err?.message || err}`));
}

// ============================================================================
// Utilidades generales
// ============================================================================

function dormir(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Generador determinista (Mulberry32) para que la misma --semilla repita el recorrido.
function crearAzar(semilla) {
  let a = semilla >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha1(bufOCadena) {
  return crypto.createHash("sha1").update(bufOCadena).digest("hex");
}

function escaparHtml(texto) {
  return String(texto ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizarClave(texto) {
  return String(texto ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function buscarChrome() {
  const candidatos = [
    process.env.CHROME_PATH,
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe")
      : null,
  ].filter(Boolean);

  for (const ruta of candidatos) {
    if (fs.existsSync(ruta)) return ruta;
  }
  throw new Error((es ? "No se encontró Chrome instalado en las rutas esperadas." : "Chrome was not found. Install it or set CHROME_PATH."));
}

// ============================================================================
// Lectura de argumentos de línea de comandos
// ============================================================================

function leerArgumentos(argv) {
  const opts = {
    sitio: "",
    salida: "",
    pasos: 60,
    semilla: 7,
    preparar: "",
    rutas: ["/"],
    celulares: "all",
  };

  const uso = [
    ...(es ? [    "Uso:",
    "  tapcheck --site <carpeta o http://127.0.0.1:puerto> --out <carpeta>",
    "    [--steps 60] [--seed 7] [--setup archivo.js] [--routes /,/entreno] [--phones all|quick]",] : [    "Usage:",
    "  tapcheck --site <folder or http://127.0.0.1:port> --out <folder>",
    "    [--steps 60] [--seed 7] [--setup file.js] [--routes /,/settings] [--phones all|quick]",]), "[--lang es|en]",
  ].join("\n");

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(uso);
      process.exit(0);
    }
    if (!arg.startsWith("--")) {
      throw new Error((es ? `Argumento desconocido: ${arg}\n${uso}` : `Unknown argument: ${arg}\n${uso}`));
    }
    const eq = arg.indexOf("=");
    const clave = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const valor = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (valor === undefined || (eq < 0 && valor.startsWith("--"))) {
      throw new Error((es ? `Falta valor para --${clave}\n${uso}` : `Missing value for --${clave}\n${uso}`));
    }

    switch (clave) {
      case "site":
        opts.sitio = valor;
        break;
      case "out":
        opts.salida = valor;
        break;
      case "steps": {
        const n = Number(valor);
        if (!Number.isInteger(n) || n < 0) throw new Error((es ? "--steps debe ser un entero mayor o igual a 0." : "--steps must be an integer of 0 or more."));
        opts.pasos = n;
        break;
      }
      case "seed": {
        const n = Number(valor);
        if (!Number.isFinite(n)) throw new Error((es ? "--seed debe ser un número." : "--seed must be a number."));
        opts.semilla = Math.trunc(n);
        break;
      }
      case "setup":
        opts.preparar = valor;
        break;
      case "routes": {
        const lista = valor
          .split(",")
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => (r.startsWith("/") ? r : `/${r}`));
        if (!lista.length) throw new Error((es ? "--routes no puede estar vacío." : "--routes cannot be empty."));
        opts.rutas = lista;
        break;
      }
      case "phones":
        if (valor !== "all" && valor !== "quick") {
          throw new Error((es ? '--phones debe ser "all" o "quick".' : '--phones must be "all" or "quick".'));
        }
        opts.celulares = valor;
        break;
      default:
        throw new Error((es ? `Opción no reconocida: --${clave}\n${uso}` : `Unknown option: --${clave}\n${uso}`));
    }
  }

  if (!opts.sitio || !opts.salida) {
    throw new Error((es ? `Faltan --site y/o --out.\n${uso}` : `--site and --out are required.\n${uso}`));
  }
  return opts;
}

// ============================================================================
// Servidor estático local (cuando --sitio es una carpeta)
// ============================================================================

async function prepararSitio(sitio) {
  if (/^https?:\/\//i.test(sitio)) {
    const u = new URL(sitio);
    // Seguridad: impedir apuntar por error a una web publicada o servidor real.
    if (u.hostname !== "127.0.0.1") {
      throw new Error((es ? "Por seguridad, --site solo acepta una carpeta local o una URL en http://127.0.0.1:<puerto>." : "For safety, --site only accepts a local folder or a http://127.0.0.1:<port> URL."));
    }
    const rutaBase = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
    return {
      urlBase: u.origin + rutaBase,
      origenBase: u.origin,
      cerrar: () => {},
    };
  }

  const raiz = path.resolve(sitio);
  if (!fs.existsSync(raiz) || !fs.statSync(raiz).isDirectory()) {
    throw new Error((es ? `La carpeta de --site no existe: ${raiz}` : `The --site folder does not exist: ${raiz}`));
  }

  // Reusa el encabezado CSP de _headers si el sitio trae uno. Una carpeta con regla propia usa la suya.
  const archivoHeaders = path.join(raiz, "_headers");
  const reglasCsp = [];
  if (fs.existsSync(archivoHeaders)) {
    let inicio = "/";
    for (const linea of fs.readFileSync(archivoHeaders, "utf8").split(/\r?\n/)) {
      if (linea.startsWith("/")) inicio = linea.trim().replace(/\*.*$/, "");
      const csp = linea.match(/^\s+Content-Security-Policy:\s*(.+)$/i);
      if (csp) reglasCsp.push({ inicio, csp: csp[1].trim() });
    }
    reglasCsp.sort((a, b) => b.inicio.length - a.inicio.length);
  }

  const srv = http.createServer((req, res) => {
    let rutaUrl = "/";
    try {
      rutaUrl = decodeURIComponent((req.url || "/").split("?")[0]);
    } catch {
      res.statusCode = 400;
      return res.end((es ? "URL inválida" : "Invalid URL"));
    }

    let archivo = path.resolve(raiz, "." + (rutaUrl.startsWith("/") ? rutaUrl : "/" + rutaUrl));
    // Evitar que peticiones con ".." salgan de la carpeta del sitio.
    if (archivo !== raiz && !archivo.startsWith(raiz + path.sep)) {
      res.statusCode = 403;
      return res.end(es ? "Prohibido" : "Forbidden");
    }

    if (fs.existsSync(archivo) && fs.statSync(archivo).isDirectory()) {
      archivo = path.join(archivo, "index.html");
    }

    // Soporte para exportaciones web de Expo / SPA: probar .html o caer a index.html si no tiene extensión.
    if (!fs.existsSync(archivo)) {
      if (fs.existsSync(archivo + ".html")) {
        archivo = archivo + ".html";
      } else if (!path.extname(rutaUrl) && fs.existsSync(path.join(raiz, "index.html"))) {
        archivo = path.join(raiz, "index.html");
      } else {
        res.statusCode = 404;
        return res.end(es ? "No encontrado" : "Not found");
      }
    }

    const regla = reglasCsp.find((r) => rutaUrl.startsWith(r.inicio));
    if (regla) res.setHeader("content-security-policy", regla.csp);
    const ext = path.extname(archivo).toLowerCase();
    res.setHeader("content-type", TIPOS_MIME[ext] || "application/octet-stream");
    if (archivo === path.join(import.meta.dirname, "demo", "index.html"))
      return res.end(fs.readFileSync(archivo, "utf8").replace("<html ", `<html data-lang="${es ? "es" : "en"}" `));
    res.end(fs.readFileSync(archivo));
  });

  await new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", resolve);
  });

  servidorLocal = srv;
  const puerto = srv.address().port;
  const origen = `http://127.0.0.1:${puerto}`;
  return {
    urlBase: origen,
    origenBase: origen,
    cerrar: () => {
      try {
        srv.close();
      } catch {}
      if (servidorLocal === srv) servidorLocal = null;
    },
  };
}

// ============================================================================
// Cliente CDP mínimo y manejo de Chrome oculto por celular
// ============================================================================

async function abrirChromeOculto(chromePath) {
  // Perfil nuevo y temporal por celular para aislar localStorage/IndexedDB entre pruebas.
  const perfil = fs.mkdtempSync(path.join(os.tmpdir(), "celulares-"));

  // Regla DNS como segunda capa de seguridad además de Fetch.enable:
  // incluso WebSockets o peticiones fuera de Fetch no pueden resolver servidores reales.
  const reglaHosts =
    "MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE fonts.googleapis.com, EXCLUDE fonts.gstatic.com, EXCLUDE cdn.jsdelivr.net";

  const args = [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${perfil}`,
    `--host-resolver-rules=${reglaHosts}`,
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-extensions",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--mute-audio",
    "about:blank",
  ];

  // windowsHide: true garantiza que nunca aparezca ventana ni robe foco.
  const proc = spawn(chromePath, args, {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });

  const registro = { proc, perfil, ws: null };
  recursosActivos.add(registro);

  const wsNavegador = await new Promise((resolve, reject) => {
    let acumulado = "";
    const temporizador = setTimeout(() => reject(new Error((es ? "Chrome tardó demasiado en abrir." : "Chrome took too long to open."))), 20_000);
    temporizador.unref();

    const alSalir = (codigo) => {
      clearTimeout(temporizador);
      reject(new Error((es ? `Chrome se cerró antes de iniciar (código ${codigo}).` : `Chrome closed before starting (code ${codigo}).`)));
    };
    proc.once("exit", alSalir);

    proc.stderr.on("data", (trozo) => {
      acumulado += trozo;
      const m = acumulado.match(/ws:\/\/[^\s]+/);
      if (m) {
        clearTimeout(temporizador);
        proc.off("exit", alSalir);
        resolve(m[0]);
      }
    });
  });

  const baseHttp = "http://" + new URL(wsNavegador).host;
  const respTarget = await fetch(baseHttp + "/json/new?about:blank", { method: "PUT" });
  const target = await respTarget.json();

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  registro.ws = ws;

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error((es ? "No se pudo conectar al WebSocket de Chrome." : "Could not connect to the Chrome WebSocket."))), 10_000);
    t.unref();
    ws.onopen = () => {
      clearTimeout(t);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(t);
      reject(new Error((es ? "Error conectando al WebSocket de Chrome." : "Error connecting to the Chrome WebSocket.")));
    };
  });

  let seq = 0;
  const pendientes = new Map();
  const escuchas = new Map();

  function rechazarTodo(motivo) {
    for (const [, p] of pendientes) {
      clearTimeout(p.t);
      p.reject(new Error(motivo));
    }
    pendientes.clear();
  }

  ws.onmessage = (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id) {
      const p = pendientes.get(msg.id);
      if (!p) return;
      pendientes.delete(msg.id);
      clearTimeout(p.t);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method) {
      const lista = escuchas.get(msg.method);
      if (lista) {
        for (const fn of lista) {
          try {
            fn(msg.params);
          } catch {}
        }
      }
    }
  };

  ws.onclose = () => rechazarTodo((es ? "Se cerró la conexión CDP." : "The CDP connection was closed."));
  ws.onerror = () => rechazarTodo((es ? "Error en la conexión CDP." : "CDP connection error."));

  function cdp(method, params = {}, timeoutMs = TIMEOUT_CDP_MS) {
    return new Promise((resolve, reject) => {
      if (ws.readyState !== WebSocket.OPEN) {
        return reject(new Error((es ? `CDP cerrado al llamar ${method}` : `CDP closed while calling ${method}`)));
      }
      const id = ++seq;
      const t = setTimeout(() => {
        pendientes.delete(id);
        reject(new Error((es ? `Tiempo agotado en CDP: ${method}` : `CDP timed out: ${method}`)));
      }, timeoutMs);
      t.unref();
      pendientes.set(id, { resolve, reject, t });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  function on(method, fn) {
    if (!escuchas.has(method)) escuchas.set(method, []);
    escuchas.get(method).push(fn);
  }

  async function evaluar(expresion, { replMode = false, timeoutMs = TIMEOUT_CDP_MS } = {}) {
    const r = await cdp(
      "Runtime.evaluate",
      {
        expression: expresion,
        awaitPromise: true,
        returnByValue: true,
        replMode,
      },
      timeoutMs
    );
    if (r?.exceptionDetails) {
      const desc =
        r.exceptionDetails.exception?.description ||
        r.exceptionDetails.text ||
        (es ? "Error evaluando JS en la página" : "Error evaluating JS in the page");
      throw new Error(desc.split("\n")[0]);
    }
    return r?.result?.value;
  }

  async function cerrar() {
    rechazarTodo("Cierre solicitado.");
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close();
    } catch {}
    try {
      await fetch(baseHttp + "/json/close/" + target.id).catch(() => {});
    } catch {}
    const yaSalio = proc.exitCode !== null;
    if (!yaSalio) {
      const esperaSalida = new Promise((resolve) => proc.once("exit", resolve));
      try {
        proc.kill();
      } catch {}
      await Promise.race([esperaSalida, dormir(1500)]);
    }
    // Esperar brevemente para que Windows libere archivos de perfil antes de borrar.
    await dormir(150);
    try {
      fs.rmSync(perfil, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch {}
    recursosActivos.delete(registro);
  }

  return { cdp, on, evaluar, cerrar };
}

// ============================================================================
// Funciones que se serializan y ejecutan dentro de la página (sin dependencias)
// ============================================================================

// Bloquea WebSocket hacia fuera como refuerzo adicional a Fetch.enable y DNS.
function scriptBloqueoWebSocket(es, hostsPermitidos) {
  const permitidos = new Set(hostsPermitidos);
  const WSOriginal = window.WebSocket;
  if (!WSOriginal) return;
  window.WebSocket = function WebSocketCerrado(url, protocolos) {
    try {
      const u = new URL(url, location.href);
      if (!permitidos.has(u.hostname)) {
        throw new Error((es ? "Conexión externa bloqueada en pruebas." : "External connection blocked during tests."));
      }
    } catch {
      throw new Error((es ? "Conexión externa bloqueada en pruebas." : "External connection blocked during tests."));
    }
    return protocolos !== undefined ? new WSOriginal(url, protocolos) : new WSOriginal(url);
  };
  window.WebSocket.prototype = WSOriginal.prototype;
  window.WebSocket.CONNECTING = WSOriginal.CONNECTING;
  window.WebSocket.OPEN = WSOriginal.OPEN;
  window.WebSocket.CLOSING = WSOriginal.CLOSING;
  window.WebSocket.CLOSED = WSOriginal.CLOSED;
}

// Obtiene la firma de la pantalla actual: títulos visibles + cantidad de botones.
function obtenerFirmaPantallaEnPagina(es) {
  const esVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
    const b = el.getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  };

  const titulos = [];
  const vistos = new Set();
  for (const el of document.querySelectorAll('h1, h2, h3, [role="heading"]')) {
    if (!esVisible(el)) continue;
    const txt = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 60);
    if (txt && !vistos.has(txt)) {
      vistos.add(txt);
      titulos.push(txt);
      if (titulos.length >= 4) break;
    }
  }

  const selBotones = 'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"], summary';
  let cantBotones = 0;
  for (const el of document.querySelectorAll(selBotones)) {
    if (esVisible(el)) cantBotones++;
  }

  const ruta = (location.pathname || "/") + (location.hash || "");
  const nombre = titulos.length
    ? titulos.slice(0, 2).join(" — ")
    : (document.title || "").trim() || ruta || (es ? "Inicio" : "Home");
  const firma = `${titulos.join(" | ") || ruta} :: ${cantBotones}`;

  return {
    firma,
    nombre,
    ruta,
    titulos,
    cantBotones,
    alto: Math.max(document.documentElement.scrollHeight || 0, document.body?.scrollHeight || 0),
    origen: location.origin,
  };
}

// Mide todos los problemas visuales/táctiles de la pantalla actual.
function medirPantallaEnPagina(es) {
  // When something overflows, mobile Chrome grows innerWidth until it fits and the bug vanishes.
  // The width of the root element is still the width of the phone.
  const W = Math.min(window.innerWidth, document.documentElement.clientWidth || window.innerWidth);
  const H = window.innerHeight;

  const textoLimpio = (el, max = 50) => {
    const raw =
      el.getAttribute?.("aria-label") ||
      el.getAttribute?.("title") ||
      el.textContent ||
      el.value ||
      el.placeholder ||
      el.name ||
      "";
    return String(raw).replace(/\s+/g, " ").trim().slice(0, max);
  };

  const etiquetaSimple = (el) => {
    const cls = typeof el.className === "string" ? el.className : el.className?.baseVal || "";
    const primeraClase = cls.trim().split(/\s+/).filter(Boolean)[0] || "";
    return el.tagName.toLowerCase() + (primeraClase ? "." + primeraClase.slice(0, 24) : "");
  };

  const esOcultoLector = (st, b) =>
    b.width <= 2 ||
    b.height <= 2 ||
    st.clip === "rect(0px, 0px, 0px, 0px)" ||
    st.clipPath === "inset(50%)";

  const esVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) < 0.05) return false;
    const b = el.getBoundingClientRect();
    if (b.width <= 0 || b.height <= 0) return false;
    return true;
  };

  // --- 1) Contenido que se sale por la derecha (reusa la lógica de _base-foto.mjs) ---
  const seSale = [];
  const padresDesbordados = new Set();
  for (const el of document.querySelectorAll("body *")) {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
    const b = el.getBoundingClientRect();
    if (!b.width || !b.height || b.right <= W + 1) continue;
    if (el.closest("[data-scroll], svg") || st.position === "fixed") continue;

    let p = el.parentElement;
    let contenidoEnScroll = false;
    let padreYaMarcado = false;
    while (p && p !== document.body) {
      if (padresDesbordados.has(p)) {
        padreYaMarcado = true;
        break;
      }
      const ox = getComputedStyle(p).overflowX;
      if (ox === "auto" || ox === "scroll" || ox === "hidden" || ox === "clip") {
        contenidoEnScroll = true;
        break;
      }
      p = p.parentElement;
    }
    if (contenidoEnScroll || padreYaMarcado) continue;

    padresDesbordados.add(el);
    const exceso = Math.round(b.right - W);
    const txt = textoLimpio(el, 45);
    seSale.push({
      tipo: "se_sale",
      textoBoton: txt || etiquetaSimple(el),
      claveElem: txt || etiquetaSimple(el),
      quePasa: (es ? `Se sale ${exceso} px por la derecha (${etiquetaSimple(el)})` : `Overflows ${exceso} px to the right (${etiquetaSimple(el)})`),
    });
    if (seSale.length >= 12) break;
  }

  // --- 2) Texto cortado: scrollWidth > clientWidth + 2 con overflow oculto y sin puntos suspensivos ---
  const cortados = [];
  const cortadosVistos = new Set();
  const selTocablesCortados = 'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"]';
  for (const el of document.querySelectorAll("body *")) {
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      continue;
    }
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) < 0.05) continue;
    if (st.overflowX !== "hidden" && st.overflowX !== "clip") continue;
    if (st.textOverflow === "ellipsis") continue;

    const b = el.getBoundingClientRect();
    if (b.width <= 2 || b.height <= 2 || esOcultoLector(st, b)) continue;
    if (el.clientWidth <= 0 || el.scrollWidth <= el.clientWidth + 2) continue;

    const txt = (el.textContent || "").replace(/\s+/g, " ").trim();
    if (!txt || txt.endsWith("…") || txt.endsWith("...")) continue;

    // Si algún hijo directo/interno también tiene overflow oculto cortado, dejamos el hijo más específico.
    let hijoCortado = false;
    for (const h of el.querySelectorAll("*")) {
      const hst = getComputedStyle(h);
      if ((hst.overflowX === "hidden" || hst.overflowX === "clip") && h.clientWidth > 0 && h.scrollWidth > h.clientWidth + 2) {
        hijoCortado = true;
        break;
      }
    }
    if (hijoCortado) continue;

    // Un brillo o una sombra que sobresale no es texto cortado: tiene que faltar un pedazo de letra o de botón.
    const faltaTexto = [el, ...el.querySelectorAll("*")].some((h) => {
      if (![...h.childNodes].some((n) => n.nodeType === 3 && n.data.trim()) && !h.matches(selTocablesCortados)) return false;
      const hb = h === el ? null : h.getBoundingClientRect();
      if (!hb) return true;
      return hb.width > 2 && (hb.right > b.right + 2 || hb.left < b.left - 2);
    });
    if (!faltaTexto) continue;

    const muestra = txt.slice(0, 50);
    if (cortadosVistos.has(muestra)) continue;
    cortadosVistos.add(muestra);
    const falta = Math.round(el.scrollWidth - el.clientWidth);
    cortados.push({
      tipo: "cortado",
      textoBoton: muestra,
      claveElem: muestra,
      quePasa: (es ? `Texto cortado (${falta} px ocultos, sin puntos suspensivos)` : `Clipped text (${falta} px hidden, no ellipsis)`),
    });
    if (cortados.length >= 12) break;
  }

  // --- 3) Botones chicos (< 40 px de alto o ancho) y 4) Botones tapados ---
  const selTocables =
    'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"], input:not([type="hidden"]), select, summary';
  const chicos = [];
  const tapados = [];
  const chicosVistos = new Set();
  const tapadosVistos = new Set();

  const estaRecortadoPorPadre = (el, cx, cy) => {
    let p = el.parentElement;
    while (p && p !== document.body && p !== document.documentElement) {
      const pst = getComputedStyle(p);
      if (
        pst.overflowX === "hidden" ||
        pst.overflowX === "auto" ||
        pst.overflowX === "scroll" ||
        pst.overflowX === "clip" ||
        pst.overflowY === "hidden" ||
        pst.overflowY === "auto" ||
        pst.overflowY === "scroll" ||
        pst.overflowY === "clip"
      ) {
        const pb = p.getBoundingClientRect();
        if (cx < pb.left || cx > pb.right || cy < pb.top || cy > pb.bottom) return true;
      }
      p = p.parentElement;
    }
    return false;
  };

  // Una ventana abierta tapa a propósito lo de atrás: eso no es un fallo.
  // Lo mismo con las apps que dejan la pantalla anterior montada debajo de la nueva (React Navigation).
  const esVentanaAbierta = (el, debajo) => {
    for (let p = el; p && !p.contains(debajo) && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      if (p.matches('dialog, [role="dialog"], [aria-modal="true"]')) return true;
      const b = p.getBoundingClientRect();
      if (getComputedStyle(p).position === "fixed" && b.width * b.height >= W * H * 0.2) return true;
      if (b.width >= W * 0.9 && b.height >= H * 0.6) return true;
    }
    return false;
  };

  // Lo que queda debajo de una barra fija se destapa al bajar. Solo cuenta si, puesto en el centro, sigue tapado.
  const sigueTapadoAlCentrar = (el) => {
    const previos = [];
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (p.scrollHeight > p.clientHeight || p.scrollWidth > p.clientWidth) previos.push([p, p.scrollTop, p.scrollLeft]);
    }
    const [sx, sy] = [window.scrollX, window.scrollY];
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const b = el.getBoundingClientRect();
    const encima = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    const tapa = encima && encima !== el && !el.contains(encima) && !encima.contains(el) ? encima : null;
    for (const [p, y, x] of previos) {
      p.scrollTop = y;
      p.scrollLeft = x;
    }
    window.scrollTo({ left: sx, top: sy, behavior: "instant" });
    return tapa;
  };

  for (const el of document.querySelectorAll(selTocables)) {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    if (!esVisible(el)) continue;
    const st = getComputedStyle(el);
    if (st.pointerEvents === "none") continue;
    const b = el.getBoundingClientRect();
    if (esOcultoLector(st, b)) continue;

    const txt = textoLimpio(el, 45) || etiquetaSimple(el);

    // Enlaces inline dentro de párrafos de texto no son botones; sí revisamos enlaces con caja o en barras de navegación.
    const esEnlaceInlineDeTexto =
      el.tagName === "A" && st.display === "inline" && !el.closest("nav, header, footer");

    if (!esEnlaceInlineDeTexto && (b.width < 40 || b.height < 40)) {
      const clave = `${txt}|${Math.round(b.width)}x${Math.round(b.height)}`;
      if (!chicosVistos.has(clave)) {
        chicosVistos.add(clave);
        chicos.push({
          tipo: "chico",
          textoBoton: txt,
          claveElem: txt,
          quePasa: (es ? `Botón muy chico (${Math.round(b.width)}×${Math.round(b.height)} px; mínimo 40×40 px)` : `Tap target too small (${Math.round(b.width)}×${Math.round(b.height)} px; minimum 40×40 px)`),
        });
      }
    }

    // Botón tapado: solo evaluamos si su centro está dentro de la pantalla visible y no recortado por scroll.
    const cx = b.left + b.width / 2;
    const cy = b.top + b.height / 2;
    if (cx >= 1 && cx < W - 1 && cy >= 1 && cy < H - 1 && !estaRecortadoPorPadre(el, cx, cy)) {
      let encima = document.elementFromPoint(cx, cy);
      if (encima && encima !== el && !el.contains(encima) && !encima.contains(el) && !esVentanaAbierta(encima, el)) {
        encima = sigueTapadoAlCentrar(el);
      } else {
        encima = null;
      }
      if (encima) {
        // Excepción legítima: un <label> asociado al mismo input.
        const esSuLabel =
          el.labels && Array.from(el.labels).some((lb) => lb === encima || lb.contains(encima));
        if (!esSuLabel && !tapadosVistos.has(txt)) {
          tapadosVistos.add(txt);
          const quien = textoLimpio(encima, 25) || etiquetaSimple(encima);
          tapados.push({
            tipo: "tapado",
            textoBoton: txt,
            claveElem: txt,
            quePasa: (es ? `Tapado en el centro por ${etiquetaSimple(encima)}${quien && quien !== etiquetaSimple(encima) ? ` («${quien}»)` : ""}` : `Covered at its center by ${etiquetaSimple(encima)}${quien && quien !== etiquetaSimple(encima) ? ` («${quien}»)` : ""}`),
          });
        }
      }
    }
  }

  // --- 5) Contraste bajo 4,5 en textos menores de 24 px con fondo sólido ---
  const contrastes = [];
  const contrastesVistos = new Set();

  let ctxColor = null;
  const parsearColor = (cadena) => {
    if (!cadena || cadena === "transparent") return [0, 0, 0, 0];
    const m = cadena.match(
      /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
    );
    if (m) {
      let a = 1;
      if (m[4] !== undefined) {
        a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      }
      return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), Math.max(0, Math.min(1, a))];
    }
    // Respaldo para formatos modernos (oklch, color(srgb ...), hsl, etc.).
    try {
      if (!ctxColor) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        ctxColor = c.getContext("2d", { willReadFrequently: true });
      }
      ctxColor.clearRect(0, 0, 1, 1);
      ctxColor.fillStyle = "rgba(0,0,0,0)";
      ctxColor.fillStyle = cadena;
      ctxColor.fillRect(0, 0, 1, 1);
      const d = ctxColor.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    } catch {
      return null;
    }
  };

  const mezclarSobre = (arriba, abajo) => {
    const a = arriba[3];
    return [
      arriba[0] * a + abajo[0] * (1 - a),
      arriba[1] * a + abajo[1] * (1 - a),
      arriba[2] * a + abajo[2] * (1 - a),
      1,
    ];
  };

  const luminancia = ([r, g, b]) => {
    const canal = (v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * canal(r) + 0.7152 * canal(g) + 0.0722 * canal(b);
  };

  const aHex = ([r, g, b]) =>
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
      .join("");

  const colorLienzo = /dark/.test(getComputedStyle(document.documentElement).colorScheme || "")
    ? [18, 18, 18, 1]
    : [255, 255, 255, 1];

  const obtenerFondoSolido = (el) => {
    const capas = [];
    let nodo = el;
    let opacidadAcumulada = 1;
    let encontroOpaco = false;

    while (nodo && nodo.nodeType === 1) {
      const nst = getComputedStyle(nodo);
      // Si hay degradado o imagen de fondo, no es fondo sólido: omitir para evitar falsos positivos.
      if (nst.backgroundImage && nst.backgroundImage !== "none") return null;
      const op = parseFloat(nst.opacity);
      if (Number.isFinite(op)) opacidadAcumulada *= op;

      const bg = parsearColor(nst.backgroundColor);
      if (!bg) return null;
      if (bg[3] > 0) {
        capas.push([bg[0], bg[1], bg[2], bg[3] * opacidadAcumulada]);
        if (bg[3] >= 0.99 && opacidadAcumulada >= 0.99) {
          encontroOpaco = true;
          break;
        }
      }
      nodo = nodo.parentElement;
    }

    let resultado = encontroOpaco ? capas.pop() : colorLienzo;
    for (let i = capas.length - 1; i >= 0; i--) {
      resultado = mezclarSobre(capas[i], resultado);
    }
    return { fondo: resultado, opacidadTexto: opacidadAcumulada };
  };

  for (const el of document.querySelectorAll("body *")) {
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "OPTION") {
      continue;
    }
    // Revisar solo elementos con texto directo propio para no repetir el mismo texto en cada padre.
    let tieneTextoDirecto = false;
    for (const n of el.childNodes) {
      if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) {
        tieneTextoDirecto = true;
        break;
      }
    }
    if (!tieneTextoDirecto) continue;
    if (el.closest('[disabled], [aria-disabled="true"]')) continue;
    if (!esVisible(el)) continue;

    const st = getComputedStyle(el);
    const b = el.getBoundingClientRect();
    if (esOcultoLector(st, b)) continue;

    const tamLetra = parseFloat(st.fontSize);
    if (!Number.isFinite(tamLetra) || tamLetra >= 24) continue;

    const fgRaw = parsearColor(st.color);
    if (!fgRaw || fgRaw[3] < 0.05) continue;

    const infoFondo = obtenerFondoSolido(el);
    if (!infoFondo) continue;

    const fgFinal = mezclarSobre(
      [fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * infoFondo.opacidadTexto],
      infoFondo.fondo
    );
    const l1 = luminancia(fgFinal);
    const l2 = luminancia(infoFondo.fondo);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

    if (ratio < 4.5) {
      const muestra = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 45);
      if (!muestra || contrastesVistos.has(muestra)) continue;
      contrastesVistos.add(muestra);
      contrastes.push({
        tipo: "contraste",
        textoBoton: muestra,
        claveElem: muestra,
        quePasa: (es ? `Contraste ${ratio.toFixed(1)}:1 (mínimo 4,5:1) en letra de ${Math.round(tamLetra)} px (${aHex(fgFinal)} sobre ${aHex(infoFondo.fondo)})` : `Contrast ${ratio.toFixed(1)}:1 (minimum 4.5:1) on ${Math.round(tamLetra)} px text (${aHex(fgFinal)} on ${aHex(infoFondo.fondo)})`),
      });
      if (contrastes.length >= 12) break;
    }
  }

  return {
    alto: Math.max(document.documentElement.scrollHeight || 0, document.body?.scrollHeight || 0),
    hallazgos: [...tapados, ...cortados, ...seSale, ...chicos.slice(0, 12), ...contrastes],
  };
}

// Multiplica por 1,3 el tamaño de letra calculado de cada elemento con texto sin acumular doble escala.
function aplicarLetraGrandeEnPagina(factor) {
  const lista = [];
  const tagsTexto = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON"]);

  // Paso 1: leer todos los tamaños calculados antes de modificar ningún estilo.
  for (const el of document.querySelectorAll("body *")) {
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") continue;

    let tieneTexto = tagsTexto.has(tag);
    if (!tieneTexto) {
      for (const n of el.childNodes) {
        if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) {
          tieneTexto = true;
          break;
        }
      }
    }
    if (!tieneTexto) continue;

    const px = parseFloat(getComputedStyle(el).fontSize);
    if (!Number.isFinite(px) || px <= 0) continue;

    lista.push({
      el,
      valorPrevio: el.style.getPropertyValue("font-size"),
      prioPrevia: el.style.getPropertyPriority("font-size"),
      nuevoPx: px * factor,
    });
  }

  // Paso 2: aplicar el tamaño multiplicado en píxeles exactos.
  window.__celularesLetraGrandePrevio = lista;
  for (const item of lista) {
    item.el.style.setProperty("font-size", `${item.nuevoPx.toFixed(2)}px`, "important");
  }
  return lista.length;
}

function restaurarLetraGrandeEnPagina() {
  const lista = window.__celularesLetraGrandePrevio;
  if (!Array.isArray(lista)) return;
  for (const item of lista) {
    try {
      if (item.valorPrevio) {
        item.el.style.setProperty("font-size", item.valorPrevio, item.prioPrevia || "");
      } else {
        item.el.style.removeProperty("font-size");
      }
    } catch {}
  }
  delete window.__celularesLetraGrandePrevio;
}

// Junta todos los elementos tocables visibles y seguros (filtrando acciones peligrosas y enlaces externos).
function listarTocablesEnPagina() {
  const sel =
    'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"], input, select, summary';

  const quitarTildes = (s) =>
    String(s || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();

  // Palabras de acciones destructivas, de pago o envío que el robot nunca debe activar.
  const regexProhibido =
    /\b(borrar|eliminar|cerrar\s+sesion|salir|enviar|publicar|comprar|pagar|suscribir\w*)\b/;

  const esVisible = (el) => {
    const st = getComputedStyle(el);
    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) < 0.05) return false;
    if (st.pointerEvents === "none") return false;
    const b = el.getBoundingClientRect();
    return b.width > 1 && b.height > 1;
  };

  const elementos = [];
  const conteoPorFirmaLocal = new Map();
  let indiceDom = 0;

  for (const el of document.querySelectorAll(sel)) {
    const idx = indiceDom++;
    if (el.disabled || el.getAttribute("aria-disabled") === "true") continue;
    const tag = el.tagName.toLowerCase();
    const tipoInput = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : "";
    if (tag === "input" && (tipoInput === "hidden" || tipoInput === "file")) continue;
    if (!esVisible(el)) continue;

    // Saltar enlaces hacia fuera u otros esquemas (mailto, tel, etc.).
    let hrefRuta = "";
    if (tag === "a" || el.hasAttribute("href")) {
      const rawHref = (el.getAttribute("href") || "").trim();
      if (/^(mailto:|tel:|sms:|whatsapp:)/i.test(rawHref)) continue;
      if (rawHref && !rawHref.startsWith("#") && !/^javascript:/i.test(rawHref)) {
        try {
          const u = new URL(rawHref, location.href);
          if ((u.protocol !== "http:" && u.protocol !== "https:") || u.origin !== location.origin) {
            continue;
          }
          hrefRuta = u.pathname + u.search + u.hash;
        } catch {
          continue;
        }
      }
    }

    const textoVisible = (
      el.getAttribute("aria-label") ||
      el.getAttribute("title") ||
      el.textContent ||
      (tipoInput === "submit" || tipoInput === "button" ? el.value : "") ||
      el.getAttribute("placeholder") ||
      el.getAttribute("name") ||
      ""
    )
      .replace(/\s+/g, " ")
      .trim();

    const textoCompleto = quitarTildes(
      [
        textoVisible,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        el.getAttribute("name"),
        el.getAttribute("placeholder"),
        tipoInput === "submit" || tipoInput === "button" ? el.value : "",
      ].join(" ")
    );

    if (regexProhibido.test(textoCompleto)) continue;

    const rol = (el.getAttribute("role") || "").toLowerCase();
    const baseClave = `${tag}|${rol}|${tipoInput}|${textoVisible.slice(0, 40)}|${hrefRuta.slice(0, 40)}`;
    const rep = conteoPorFirmaLocal.get(baseClave) || 0;
    conteoPorFirmaLocal.set(baseClave, rep + 1);

    elementos.push({
      idx,
      clave: `${baseClave}#${rep}`,
      tag,
      tipoInput,
      texto: textoVisible.slice(0, 60) || `${tag}${tipoInput ? `[${tipoInput}]` : ""}`,
    });
  }

  return elementos;
}

// Lleva el elemento elegido a la vista y devuelve su centro en coordenadas de pantalla.
function prepararToqueElementoEnPagina(idxObjetivo) {
  const sel =
    'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"], input, select, summary';
  const todos = document.querySelectorAll(sel);
  const el = todos[idxObjetivo];
  if (!el) return null;

  try {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  } catch {
    try {
      el.scrollIntoView();
    } catch {}
  }

  const b = el.getBoundingClientRect();
  if (b.width <= 0 || b.height <= 0) return null;
  const x = Math.round(Math.max(1, Math.min(window.innerWidth - 1, b.left + b.width / 2)));
  const y = Math.round(Math.max(1, Math.min(window.innerHeight - 1, b.top + b.height / 2)));
  // Si tras desplazar sigue fuera del área visible, no intentamos tocarlo.
  if (b.bottom <= 0 || b.top >= window.innerHeight || b.right <= 0 || b.left >= window.innerWidth) {
    return null;
  }
  // Una persona no puede tocar lo que está detrás de otra cosa: el robot tampoco.
  const encima = document.elementFromPoint(x, y);
  const esSuLabel = el.labels && Array.from(el.labels).some((lb) => lb.contains(encima));
  if (encima && encima !== el && !el.contains(encima) && !encima.contains(el) && !esSuLabel) return null;
  return { x, y };
}

// Escribe un valor de prueba inventado según el tipo de campo, compatible con React/Expo y HTML puro.
function rellenarCampoEnPagina(idxObjetivo, numeroPaso) {
  const sel =
    'button, a[href], [role="button"], [role="tab"], [role="radio"], [role="checkbox"], input, select, summary';
  let el = document.querySelectorAll(sel)[idxObjetivo];
  if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA" && el.tagName !== "SELECT")) {
    const activo = document.activeElement;
    if (activo && (activo.tagName === "INPUT" || activo.tagName === "TEXTAREA" || activo.tagName === "SELECT")) {
      el = activo;
    } else {
      return false;
    }
  }

  const tag = el.tagName.toLowerCase();
  if (tag === "select") {
    const opciones = Array.from(el.options).filter((o) => !o.disabled);
    if (opciones.length < 2) return false;
    const actual = opciones.findIndex((o) => o.value === el.value);
    const siguiente = opciones[(actual + 1) % opciones.length];
    el.value = siguiente.value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  if (tag !== "input" && tag !== "textarea") return false;
  const tipo = tag === "textarea" ? "textarea" : (el.getAttribute("type") || "text").toLowerCase();
  // Checkbox y radio ya cambiaron con el toque táctil.
  if (tipo === "checkbox" || tipo === "radio" || tipo === "button" || tipo === "submit" || tipo === "reset") {
    return false;
  }

  let valor = "Prueba demo";
  switch (tipo) {
    case "number":
    case "range": {
      const min = el.min !== "" && Number.isFinite(Number(el.min)) ? Number(el.min) : 1;
      const max = el.max !== "" && Number.isFinite(Number(el.max)) ? Number(el.max) : 100;
      const paso = el.step && el.step !== "any" && Number(el.step) > 0 ? Number(el.step) : 1;
      const base = min + Math.floor(((max - min) / 2) / paso) * paso;
      valor = String(Number.isFinite(base) ? base : 25);
      break;
    }
    case "email":
      valor = "prueba@ejemplo.test";
      break;
    case "password":
      valor = "ClavePrueba123!";
      break;
    case "tel":
      valor = "555010203";
      break;
    case "url":
      valor = "https://ejemplo.test";
      break;
    case "date":
      valor = "2026-05-15";
      break;
    case "time":
      valor = "09:30";
      break;
    case "datetime-local":
      valor = "2026-05-15T09:30";
      break;
    case "month":
      valor = "2026-05";
      break;
    case "week":
      valor = "2026-W20";
      break;
    case "color":
      valor = "#3b82f6";
      break;
    case "search":
      valor = "prueba";
      break;
    default:
      valor = numeroPaso % 2 === 0 ? "Texto de prueba" : "Dato demo";
      break;
  }

  if (el.maxLength && el.maxLength > 0 && valor.length > el.maxLength) {
    valor = valor.slice(0, el.maxLength);
  }

  // Usar el setter nativo del prototipo para que React/Expo detecten el cambio en inputs controlados.
  const proto = tag === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  try {
    el.focus();
  } catch {}
  if (desc?.set) desc.set.call(el, valor);
  else el.value = valor;

  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}

// Huella rápida del estado del DOM y del foco para detectar botones que no hacen nada.
function tomarHuellaEstadoEnPagina() {
  let h = 2166136261;
  const mezclar = (str) => {
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  };

  mezclar(location.href);
  mezclar("|" + Math.round(window.scrollY) + "|" + Math.round(window.scrollX) + "|");
  mezclar(document.body ? document.body.innerHTML : "");

  // Incluir valores/estados de campos porque innerHTML no siempre refleja .value ni .checked.
  for (const inp of document.querySelectorAll("input, textarea, select")) {
    mezclar(`|${inp.value || ""}:${inp.checked ? 1 : 0}:${inp.selectedIndex ?? ""}`);
  }

  const activo = document.activeElement;
  let foco = "ninguno";
  if (activo && activo !== document.body && activo !== document.documentElement) {
    const hermanos = activo.parentElement ? Array.from(activo.parentElement.children) : [];
    const pos = hermanos.indexOf(activo);
    foco = `${activo.tagName}#${activo.id || ""}|${activo.getAttribute("name") || ""}|${pos}|${(activo.textContent || "").trim().slice(0, 20)}`;
  }

  return {
    dom: (h >>> 0).toString(16),
    foco,
  };
}

// ============================================================================
// Ejecución de un celular completo (con tope de 90 s)
// ============================================================================

async function probarUnCelular({ tarea, urlBase, origenBase, rutas, pasos, semilla, codigoPreparar, dirFotos, chromePath }) {
  const inicio = Date.now();
  const limite = inicio + TOPE_POR_CELULAR_MS;
  const sinTiempo = () => Date.now() >= limite - 1500;

  const etiquetaCelular = (es ? `${tarea.dispositivo.nombre} (${tarea.tema})` : `${tarea.dispositivo.nombre} (${tarea.tema === "oscuro" ? "dark" : "light"})`);
  const etiquetaLetraGrande = (es ? `${tarea.dispositivo.nombre} (${tarea.tema}, letra grande)` : `${tarea.dispositivo.nombre} (${tarea.tema === "oscuro" ? "dark" : "light"}, large text)`);
  const slugBase = `${tarea.dispositivo.id}-${tarea.tema}`;

  const resultado = {
    id: slugBase,
    nombre: etiquetaCelular,
    ancho: tarea.dispositivo.ancho,
    alto: tarea.dispositivo.alto,
    tema: tarea.tema,
    conLetraGrande: tarea.dispositivo.letraGrande,
    duracionMs: 0,
    pantallasVistas: 0,
    toques: 0,
    peticionesBloqueadas: 0,
    tiempoAgotado: false,
    errorTecnico: null,
    hallazgos: [],
  };

  let sesion = null;
  let cancelado = false;
  let temporizadorTope = null;

  const ejecutar = async () => {
    const nuevaSesion = await abrirChromeOculto(chromePath);
    if (cancelado) {
      await nuevaSesion.cerrar().catch(() => {});
      return;
    }
    sesion = nuevaSesion;
    const { cdp, on, evaluar } = sesion;

    const urlsBloqueadas = new Set();
    let ultimoBloqueoMs = 0;
    let pantallaActual = { firma: "inicio", nombre: es ? "Inicio" : "Home", foto: "" };
    let ultimoBotonTocado = "";
    const erroresVistosEnPantalla = new Set();

    const esUrlPermitida = (rawUrl) => {
      if (!rawUrl) return true;
      try {
        const u = new URL(rawUrl);
        if (u.protocol === "data:" || u.protocol === "blob:" || u.protocol === "about:") return true;
        if (u.protocol === "http:" || u.protocol === "https:") {
          return HOSTS_PERMITIDOS.has(u.hostname);
        }
        return false;
      } catch {
        return false;
      }
    };

    const esRuidoDeBloqueo = (texto, url) => {
      const t = String(texto || "");
      if (/ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|Conexión externa bloqueada en pruebas|External connection blocked during tests/i.test(t)) return true;
      if (url && (/favicon\.ico/i.test(url) || urlsBloqueadas.has(url) || !esUrlPermitida(url))) return true;
      // Si acabamos de bloquear una petición externa, el rechazo "Failed to fetch" es efecto del bloqueo, no un fallo de la app.
      if (Date.now() - ultimoBloqueoMs < 2500 && /Failed to fetch|NetworkError|Load failed/i.test(t)) return true;
      return false;
    };

    const registrarErrorApp = (mensaje, url = "") => {
      const limpio = String(mensaje || "").replace(/\s+/g, " ").trim().slice(0, 180);
      if (!limpio || esRuidoDeBloqueo(limpio, url)) return;
      const claveUnica = `${pantallaActual.firma}|${limpio}`;
      if (erroresVistosEnPantalla.has(claveUnica)) return;
      erroresVistosEnPantalla.add(claveUnica);
      resultado.hallazgos.push({
        tipo: "error",
        quePasa: limpio,
        pantalla: pantallaActual.nombre,
        celular: etiquetaCelular,
        textoBoton: ultimoBotonTocado,
        claveElem: limpio,
        foto: pantallaActual.foto,
      });
    };

    // --- Listeners CDP: red cerrada, diálogos y errores ---
    on("Fetch.requestPaused", (p) => {
      const reqUrl = p.request?.url || "";
      if (esUrlPermitida(reqUrl)) {
        cdp("Fetch.continueRequest", { requestId: p.requestId }).catch(() => {});
      } else {
        resultado.peticionesBloqueadas++;
        ultimoBloqueoMs = Date.now();
        urlsBloqueadas.add(reqUrl);
        cdp("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }).catch(() => {});
      }
    });

    // Cerrar cualquier alert/confirm/prompt para que nunca congele la prueba.
    on("Page.javascriptDialogOpening", () => {
      cdp("Page.handleJavaScriptDialog", { accept: false }).catch(() => {});
    });

    on("Runtime.exceptionThrown", (p) => {
      const det = p.exceptionDetails || {};
      const msg = det.exception?.description?.split("\n")[0] || det.text || (es ? "Error de JavaScript" : "JavaScript error");
      registrarErrorApp(msg, det.url || "");
    });

    on("Runtime.consoleAPICalled", (p) => {
      if (p.type !== "error") return;
      const texto = (p.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type || ""))
        .join(" ")
        .trim();
      registrarErrorApp(texto);
    });

    on("Log.entryAdded", (p) => {
      const e = p.entry || {};
      if (e.level !== "error") return;
      // Los errores de fuente "javascript" ya llegan por Runtime.exceptionThrown.
      if (e.source === "javascript") return;
      registrarErrorApp(`${e.text || (es ? "Error de navegador" : "Browser error")}${e.url ? " (" + e.url + ")" : ""}`, e.url || "");
    });

    // --- Inicialización CDP ---
    await cdp("Runtime.enable");
    await cdp("Log.enable");
    await cdp("Page.enable");
    await cdp("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${scriptBloqueoWebSocket.toString()})(${es}, ${JSON.stringify([...HOSTS_PERMITIDOS])})`,
    });

    await cdp("Emulation.setFocusEmulationEnabled", { enabled: true });
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: tarea.dispositivo.ancho,
      height: tarea.dispositivo.alto,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await cdp("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: tarea.tema === "oscuro" ? "dark" : "light" }],
    });

    const esperarCarga = async () => {
      for (let i = 0; i < 60 && !sinTiempo(); i++) {
        try {
          const listo = await evaluar("document.readyState === 'complete'", { timeoutMs: 3000 });
          if (listo) break;
        } catch {}
        await dormir(100);
      }
      // Esperar fuentes con tope corto para no trabarse si no hay internet.
      try {
        await evaluar("Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 2000))]).then(() => 1)", {
          timeoutMs: 3500,
        });
      } catch {}
      await dormir(250);
    };

    // Las apps grandes muestran «Preparando…» sin botones: se espera al primer botón, hasta 25 s.
    let primerBoton = null;
    const esperarPrimerBoton = async () => {
      for (const fin = Date.now() + 25_000; Date.now() < fin && !sinTiempo(); ) {
        const lista = await evaluar(`(${listarTocablesEnPagina.toString()})()`).catch(() => null);
        if (lista?.length) {
          primerBoton = true;
          await dormir(400);
          return;
        }
        await dormir(250);
      }
      primerBoton ??= false;
    };

    const navegarA = async (ruta) => {
      const urlDestino = urlBase + ruta;
      await cdp("Page.navigate", { url: urlDestino });
      await esperarCarga();
      await esperarPrimerBoton();
    };

    const guardarFoto = async (nombreArchivo, altoDoc) => {
      const rutaRel = `fotos/${nombreArchivo}`;
      const rutaAbs = path.join(dirFotos, nombreArchivo);
      const altoCaptura = Math.min(Math.max(altoDoc || tarea.dispositivo.alto, tarea.dispositivo.alto), 7000);
      let im;
      try {
        im = await cdp("Page.captureScreenshot", {
          format: "png",
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: tarea.dispositivo.ancho, height: altoCaptura, scale: 1 },
        });
      } catch {
        im = await cdp("Page.captureScreenshot", { format: "png" });
      }
      fs.writeFileSync(rutaAbs, Buffer.from(im.data, "base64"));
      return rutaRel;
    };

    const fotoRapidaHash = async () => {
      try {
        const im = await cdp("Page.captureScreenshot", { format: "jpeg", quality: 40 }, 6000);
        return sha1(im.data);
      } catch {
        return "";
      }
    };

    const pantallasVistas = new Set();
    const toquesPorPantalla = new Map();
    let contadorFotos = 0;
    const azar = crearAzar(semilla);

    // Evalúa la pantalla si su firma es nueva; en 360 y 390 también repite la medición en letra grande (1,3×).
    const inspeccionarSiEsNueva = async () => {
      let info;
      try {
        info = await evaluar(`(${obtenerFirmaPantallaEnPagina.toString()})(${es})`);
      } catch {
        return null;
      }
      if (!info) return null;

      pantallaActual = {
        firma: info.firma,
        nombre: info.nombre,
        foto: pantallaActual.foto,
      };

      if (pantallasVistas.has(info.firma)) return info;
      pantallasVistas.add(info.firma);
      resultado.pantallasVistas++;
      contadorFotos++;

      let medicion;
      try {
        medicion = await evaluar(`(${medirPantallaEnPagina.toString()})(${es})`);
      } catch {
        medicion = { alto: info.alto, hallazgos: [] };
      }

      const fotoNormal = await guardarFoto(`${slugBase}-p${contadorFotos}.png`, medicion.alto || info.alto);
      pantallaActual.foto = fotoNormal;

      // Asignar la foto a errores ocurridos al cargar esta pantalla que todavía no tenían captura.
      for (const h of resultado.hallazgos) {
        if (!h.foto && h.pantalla === info.nombre) h.foto = fotoNormal;
      }

      for (const h of medicion.hallazgos || []) {
        resultado.hallazgos.push({
          ...h,
          pantalla: info.nombre,
          celular: etiquetaCelular,
          foto: fotoNormal,
        });
      }

      // Prueba adicional de letra grande (×1,3) en Android 360 y iPhone 390.
      if (tarea.dispositivo.letraGrande && !sinTiempo()) {
        try {
          await evaluar(`(${aplicarLetraGrandeEnPagina.toString()})(1.3)`);
          await evaluar("new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))");
          await dormir(80);
          const medGrande = await evaluar(`(${medirPantallaEnPagina.toString()})(${es})`);
          if (medGrande?.hallazgos?.length) {
            const fotoGrande = await guardarFoto(
              `${slugBase}-grande-p${contadorFotos}.png`,
              medGrande.alto || info.alto
            );
            for (const h of medGrande.hallazgos) {
              resultado.hallazgos.push({
                ...h,
                pantalla: info.nombre,
                celular: etiquetaLetraGrande,
                foto: fotoGrande,
              });
            }
          }
        } catch {
          // Si la página navegó o falló la medición en letra grande, seguimos sin romper el celular.
        } finally {
          await evaluar(`(${restaurarLetraGrandeEnPagina.toString()})()`).catch(() => {});
          await dormir(50);
        }
      }

      return info;
    };

    // Repartir los pasos entre las rutas configuradas.
    const pasosPorRuta = rutas.map((_, idx) => {
      const base = Math.floor(pasos / rutas.length);
      return base + (idx < pasos % rutas.length ? 1 : 0);
    });

    let prepararYaCorrio = false;

    for (let rIdx = 0; rIdx < rutas.length && !sinTiempo(); rIdx++) {
      const rutaInicial = rutas[rIdx];
      ultimoBotonTocado = "";
      await navegarA(rutaInicial);

      // Ejecutar --preparar una sola vez tras la primera carga y esperar a que termine.
      if (codigoPreparar && !prepararYaCorrio) {
        prepararYaCorrio = true;
        try {
          await evaluar(codigoPreparar, { replMode: true, timeoutMs: 25_000 });
        } catch (err) {
          if (/Illegal return statement/i.test(err.message)) {
            await evaluar(`(async () => {\n${codigoPreparar}\n})()`, { timeoutMs: 25_000 });
          } else {
            registrarErrorApp((es ? `Error en --setup: ${err.message}` : `Error in --setup: ${err.message}`));
          }
        }
        await esperarCarga();
      }

      let infoActual = await inspeccionarSiEsNueva();
      if (primerBoton === false) {
        registrarErrorApp("La página abrió sin ningún botón: puede estar en blanco (¿la bloquea su propia regla de seguridad?)");
        break;
      }
      let vueltasSinSalidaSeguidas = 0;

      for (let paso = 0; paso < pasosPorRuta[rIdx] && !sinTiempo(); paso++) {
        // Si algo sacó la pestaña del origen local (por ejemplo error de navegación), volver a la ruta inicial.
        if (!infoActual || infoActual.origen !== origenBase) {
          await navegarA(rutaInicial);
          infoActual = await inspeccionarSiEsNueva();
          if (!infoActual) break;
        }

        let tocables = [];
        try {
          tocables = (await evaluar(`(${listarTocablesEnPagina.toString()})()`)) || [];
        } catch {
          tocables = [];
        }

        // Pantalla sin salida: volver a la ruta inicial.
        if (!tocables.length) {
          vueltasSinSalidaSeguidas++;
          if (vueltasSinSalidaSeguidas >= 2) break;
          await navegarA(rutaInicial);
          infoActual = await inspeccionarSiEsNueva();
          continue;
        }
        vueltasSinSalidaSeguidas = 0;

        // Elegir con azar reproducible uno de los elementos menos tocados en esta pantalla.
        if (!toquesPorPantalla.has(infoActual.firma)) {
          toquesPorPantalla.set(infoActual.firma, new Map());
        }
        const conteo = toquesPorPantalla.get(infoActual.firma);
        let minToques = Infinity;
        for (const item of tocables) {
          const n = conteo.get(item.clave) || 0;
          if (n < minToques) minToques = n;
        }
        const candidatos = tocables.filter((item) => (conteo.get(item.clave) || 0) === minToques);
        const elegido = candidatos[Math.floor(azar() * candidatos.length)];
        conteo.set(elegido.clave, (conteo.get(elegido.clave) || 0) + 1);

        let coords = null;
        try {
          coords = await evaluar(`(${prepararToqueElementoEnPagina.toString()})(${elegido.idx})`);
        } catch {
          coords = null;
        }
        if (!coords) continue;

        await dormir(50);
        ultimoBotonTocado = elegido.texto;

        // Tomar estado previo (DOM, foco y foto rápida) para detectar botones que no hacen nada.
        const antes = await evaluar(`(${tomarHuellaEstadoEnPagina.toString()})()`).catch(() => null);
        const fotoAntes = await fotoRapidaHash();

        // Toque táctil real por CDP.
        try {
          await cdp("Input.dispatchTouchEvent", {
            type: "touchStart",
            touchPoints: [{ x: coords.x, y: coords.y, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
          });
          await dormir(40);
          await cdp("Input.dispatchTouchEvent", {
            type: "touchEnd",
            touchPoints: [],
          });
          resultado.toques++;
        } catch {
          continue;
        }

        // Si es un campo de texto/número/selector, escribir o elegir un valor de prueba.
        let escribioCampo = false;
        if (elegido.tag === "input" || elegido.tag === "textarea" || elegido.tag === "select") {
          try {
            escribioCampo = Boolean(
              await evaluar(`(${rellenarCampoEnPagina.toString()})(${elegido.idx}, ${paso})`)
            );
          } catch {}
        }

        await dormir(260);

        // Si el toque disparó una navegación completa, esperar a que cargue.
        try {
          const estadoDoc = await evaluar("document.readyState", { timeoutMs: 2500 });
          if (estadoDoc !== "complete") await esperarCarga();
        } catch {
          await esperarCarga();
        }

        // Comprobar si el botón no produjo ningún cambio (DOM, foco ni foto).
        if (!escribioCampo && antes) {
          const despues = await evaluar(`(${tomarHuellaEstadoEnPagina.toString()})()`).catch(() => null);
          if (despues && despues.dom === antes.dom && despues.foco === antes.foco) {
            const fotoDespues = await fotoRapidaHash();
            if (fotoAntes && fotoDespues && fotoAntes === fotoDespues) {
              resultado.hallazgos.push({
                tipo: "dudoso",
                quePasa: (es ? "Al tocarlo no cambió la pantalla, el contenido ni el foco" : "Tapping it changed neither the screen, the content nor the focus"),
                pantalla: pantallaActual.nombre,
                celular: etiquetaCelular,
                textoBoton: elegido.texto,
                claveElem: elegido.texto,
                foto: pantallaActual.foto,
              });
            }
          }
        }

        infoActual = await inspeccionarSiEsNueva();
      }
    }
  };

  try {
    const pEjecutar = ejecutar();
    // Evitar unhandledRejection si vence el tope de 90 s y al cerrar CDP falla un paso pendiente.
    pEjecutar.catch(() => {});

    await Promise.race([
      pEjecutar,
      new Promise((_, reject) => {
        temporizadorTope = setTimeout(() => {
          cancelado = true;
          resultado.tiempoAgotado = true;
          reject(new Error("TOPE_TIEMPO"));
        }, TOPE_POR_CELULAR_MS);
        temporizadorTope.unref();
      }),
    ]);
  } catch (err) {
    if (err?.message !== "TOPE_TIEMPO") {
      resultado.errorTecnico = err?.message || String(err);
    }
  } finally {
    cancelado = true;
    if (temporizadorTope) clearTimeout(temporizadorTope);
    if (sesion) await sesion.cerrar().catch(() => {});
    resultado.duracionMs = Date.now() - inicio;
  }

  return resultado;
}

// Ejecuta hasta `limite` promesas a la vez para no saturar CPU ni RAM.
async function ejecutarConLimite(elementos, limite, trabajador) {
  const resultados = new Array(elementos.length);
  let cursor = 0;

  const hilos = Array.from({ length: Math.min(limite, elementos.length) }, async () => {
    while (cursor < elementos.length) {
      const idx = cursor++;
      resultados[idx] = await trabajador(elementos[idx], idx);
    }
  });

  await Promise.all(hilos);
  return resultados;
}

// ============================================================================
// Agrupación de hallazgos y generación de informe.json e informe.html
// ============================================================================

function agruparHallazgos(resultadosCelulares) {
  const grupos = new Map();

  for (const cel of resultadosCelulares) {
    for (const h of cel.hallazgos) {
      const clave = [
        h.tipo,
        normalizarClave(h.pantalla),
        normalizarClave(h.claveElem || h.textoBoton || h.quePasa),
      ].join("|");

      let g = grupos.get(clave);
      if (!g) {
        g = {
          tipo: h.tipo,
          etiquetaTipo: ETIQUETA_SINGULAR.get(h.tipo) || h.tipo,
          quePasa: h.quePasa,
          pantalla: h.pantalla || (es ? "Inicio" : "Home"),
          celularesSet: new Set(),
          veces: 0,
          textoBoton: h.textoBoton || "",
          foto: h.foto || "",
        };
        grupos.set(clave, g);
      }

      g.celularesSet.add(h.celular);
      g.veces++;
      if (!g.foto && h.foto) g.foto = h.foto;
      if (!g.textoBoton && h.textoBoton) g.textoBoton = h.textoBoton;
    }
  }

  const filas = [...grupos.values()].map((g) => ({
    tipo: g.tipo,
    etiquetaTipo: g.etiquetaTipo,
    quePasa: g.quePasa,
    pantalla: g.pantalla,
    celulares: [...g.celularesSet].sort((a, b) => a.localeCompare(b, "es")),
    veces: g.veces,
    textoBoton: g.textoBoton,
    foto: g.foto,
  }));

  // Orden: errores, tapados, cortados, se sale, chicos, contraste, dudosos;
  // dentro de cada tipo, primero lo que afecta a más celulares y más veces.
  filas.sort((a, b) => {
    const oa = ORDEN_TIPO.get(a.tipo) ?? 99;
    const ob = ORDEN_TIPO.get(b.tipo) ?? 99;
    if (oa !== ob) return oa - ob;
    if (b.celulares.length !== a.celulares.length) return b.celulares.length - a.celulares.length;
    return b.veces - a.veces;
  });

  return filas;
}

function construirResumen(resultadosCelulares, filasAgrupadas) {
  const porTipo = Object.fromEntries(TIPOS_FALLO.map((t) => [t.clave, 0]));
  let fallosTotales = 0;

  for (const fila of filasAgrupadas) {
    if (fila.tipo in porTipo) porTipo[fila.tipo]++;
    fallosTotales += fila.veces;
  }

  return {
    celularesProbados: resultadosCelulares.length,
    celularesConFalloTecnico: resultadosCelulares.filter((c) => c.errorTecnico).length,
    pantallasVistas: resultadosCelulares.reduce((s, c) => s + c.pantallasVistas, 0),
    toques: resultadosCelulares.reduce((s, c) => s + c.toques, 0),
    peticionesBloqueadas: resultadosCelulares.reduce((s, c) => s + c.peticionesBloqueadas, 0),
    fallosAgrupados: filasAgrupadas.length,
    fallosTotales,
    porTipo,
  };
}

function generarInformeHtml(informe) {
  const { resumen, fallos, celulares, fecha, sitio } = informe;

  const tarjetasTipos = TIPOS_FALLO.map((t) => {
    const n = resumen.porTipo[t.clave] || 0;
    return `<button class="chip chip-${escaparHtml(t.clave)}" type="button" data-filtro="${escaparHtml(t.clave)}">
      <span class="chip-num">${n}</span>
      <span>${escaparHtml(t.etiqueta)}</span>
    </button>`;
  }).join("\n");

  const filasHtml = fallos.length
    ? fallos
        .map((f) => {
          const chipsCel = f.celulares
            .map((c) => `<span class="tag-cel">${escaparHtml(c)}</span>`)
            .join(" ");
          const fotoHtml = f.foto
            ? `<a class="foto-link" href="${escaparHtml(f.foto)}" target="_blank" rel="noopener noreferrer">
                <img src="${escaparHtml(f.foto)}" ${(es ? `alt="Captura de ` : `alt="Screenshot of `)}${escaparHtml(f.pantalla)}" loading="lazy">
              </a>`
            : `<span class="sin-foto"${(es ? `>Sin foto<` : `>No photo<`)}/span>`;

          return `<tr data-tipo="${escaparHtml(f.tipo)}">
            <td ${(es ? `data-label="Qué pasa"` : `data-label="What happens"`)}>
              <span class="insignia ins-${escaparHtml(f.tipo)}">${escaparHtml(f.etiquetaTipo)}</span>
              <div class="que-pasa">${escaparHtml(f.quePasa)}</div>
            </td>
            <td ${(es ? `data-label="Pantalla"` : `data-label="Screen"`)}>${escaparHtml(f.pantalla)}</td>
            <td ${(es ? `data-label="Botón / texto"` : `data-label="Button / text"`)}>${f.textoBoton ? `<code>${escaparHtml(f.textoBoton)}</code>` : `<span class="suave">—</span>`}</td>
            <td ${(es ? `data-label="Celulares"` : `data-label="Phones"`)}><div class="lista-cel">${chipsCel}</div></td>
            <td ${(es ? `data-label="Veces"` : `data-label="Times"`)} class="num">${f.veces}</td>
            <td ${(es ? `data-label="Foto"` : `data-label="Photo"`)}>${fotoHtml}</td>
          </tr>`;
        })
        .join("\n")
    : `<tr><td colspan="6" class="vacio">${(es ? `No se encontraron fallos en los celulares probados.` : `No issues found on the phones tested.`)}</td></tr>`;

  const resumenCelularesHtml = celulares
    .map((c) => {
      const estado = c.errorTecnico
        ? (es ? `Fallo técnico: ${c.errorTecnico}` : `Technical failure: ${c.errorTecnico}`)
        : c.tiempoAgotado
          ? (es ? "Tope de 90 s alcanzado" : "Hit the 90 s limit")
          : (es ? "Listo" : "Done");
      return `<tr>
        <td ${(es ? `data-label="Celular"` : `data-label="Phone"`)}>${escaparHtml(c.nombre)}${c.conLetraGrande ? (es ? " + letra grande" : " + large text") : ""}</td>
        <td ${(es ? `data-label="Pantallas"` : `data-label="Screens"`)} class="num">${c.pantallasVistas}</td>
        <td ${(es ? `data-label="Toques"` : `data-label="Taps"`)} class="num">${c.toques}</td>
        <td ${(es ? `data-label="Bloqueadas"` : `data-label="Blocked"`)} class="num">${c.peticionesBloqueadas}</td>
        <td ${(es ? `data-label="Tiempo"` : `data-label="Time"`)} class="num">${(c.duracionMs / 1000).toFixed(1)} s</td>
        <td ${(es ? `data-label="Estado"` : `data-label="Status"`)}>${escaparHtml(estado)}</td>
      </tr>`;
    })
    .join("\n");

  return `<!doctype html>
${(es ? `<html lang="es">` : `<html lang="en">`)}
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${(es ? `<title>Informe de pruebas en celulares</title>` : `<title>tapcheck report</title>`)}
<style>
  :root {
    --fondo: #f6f7f9;
    --tarjeta: #ffffff;
    --borde: #dde2e8;
    --texto: #161b22;
    --suave: #57606a;
    --codigo: #eef1f5;
    --acento: #0969da;
    --error-bg: #ffebe9; --error-fg: #a40e26;
    --tapado-bg: #fff1e5; --tapado-fg: #9a3412;
    --cortado-bg: #fff8c5; --cortado-fg: #7c4d00;
    --se_sale-bg: #fbefff; --se_sale-fg: #6639ba;
    --chico-bg: #ddf4ff; --chico-fg: #0550ae;
    --contraste-bg: #eef2ff; --contraste-fg: #3730a3;
    --dudoso-bg: #eaeef2; --dudoso-fg: #424a53;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-tema="claro"]) {
      --fondo: #0d1117;
      --tarjeta: #161b22;
      --borde: #30363d;
      --texto: #e6edf3;
      --suave: #8b949e;
      --codigo: #21262d;
      --acento: #58a6ff;
      --error-bg: #3d1418; --error-fg: #ff9492;
      --tapado-bg: #3b1f0b; --tapado-fg: #ffb178;
      --cortado-bg: #332700; --cortado-fg: #f2cc60;
      --se_sale-bg: #2b1a3d; --se_sale-fg: #d2a8ff;
      --chico-bg: #0c2d48; --chico-fg: #79c0ff;
      --contraste-bg: #1e2248; --contraste-fg: #a5b4fc;
      --dudoso-bg: #262c36; --dudoso-fg: #c9d1d9;
    }
  }
  :root[data-tema="oscuro"] {
    --fondo: #0d1117;
    --tarjeta: #161b22;
    --borde: #30363d;
    --texto: #e6edf3;
    --suave: #8b949e;
    --codigo: #21262d;
    --acento: #58a6ff;
    --error-bg: #3d1418; --error-fg: #ff9492;
    --tapado-bg: #3b1f0b; --tapado-fg: #ffb178;
    --cortado-bg: #332700; --cortado-fg: #f2cc60;
    --se_sale-bg: #2b1a3d; --se_sale-fg: #d2a8ff;
    --chico-bg: #0c2d48; --chico-fg: #79c0ff;
    --contraste-bg: #1e2248; --contraste-fg: #a5b4fc;
    --dudoso-bg: #262c36; --dudoso-fg: #c9d1d9;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px;
    background: var(--fondo);
    color: var(--texto);
    font: 15px/1.45 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  }
  .contenedor { max-width: 1120px; margin: 0 auto; }
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
  }
  h1 { margin: 0; font-size: 1.35rem; }
  .meta { color: var(--suave); font-size: 0.9rem; margin-top: 4px; word-break: break-word; }
  .btn-tema {
    min-height: 44px;
    padding: 8px 14px;
    border-radius: 10px;
    border: 1px solid var(--borde);
    background: var(--tarjeta);
    color: var(--texto);
    font: inherit;
    cursor: pointer;
  }
  .resumen {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
    gap: 10px;
    margin-bottom: 14px;
  }
  .caja {
    background: var(--tarjeta);
    border: 1px solid var(--borde);
    border-radius: 12px;
    padding: 12px;
  }
  .caja-num { font-size: 1.55rem; font-weight: 700; line-height: 1.15; }
  .caja-lbl { color: var(--suave); font-size: 0.85rem; margin-top: 2px; }
  .filtros {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 16px;
  }
  .chip {
    min-height: 40px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 999px;
    border: 1px solid var(--borde);
    background: var(--tarjeta);
    color: var(--texto);
    font: inherit;
    font-size: 0.9rem;
    cursor: pointer;
  }
  .chip.activo { outline: 2px solid var(--acento); outline-offset: 1px; }
  .chip-num { font-weight: 700; }
  .panel {
    background: var(--tarjeta);
    border: 1px solid var(--borde);
    border-radius: 12px;
    overflow: hidden;
    margin-bottom: 18px;
  }
  table { width: 100%; border-collapse: collapse; }
  th, td {
    padding: 12px;
    text-align: left;
    border-bottom: 1px solid var(--borde);
    vertical-align: top;
  }
  th { font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.03em; color: var(--suave); }
  tr:last-child td { border-bottom: 0; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .insignia {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 0.8rem;
    font-weight: 600;
    margin-bottom: 4px;
  }
  .ins-error { background: var(--error-bg); color: var(--error-fg); }
  .ins-tapado { background: var(--tapado-bg); color: var(--tapado-fg); }
  .ins-cortado { background: var(--cortado-bg); color: var(--cortado-fg); }
  .ins-se_sale { background: var(--se_sale-bg); color: var(--se_sale-fg); }
  .ins-chico { background: var(--chico-bg); color: var(--chico-fg); }
  .ins-contraste { background: var(--contraste-bg); color: var(--contraste-fg); }
  .ins-dudoso { background: var(--dudoso-bg); color: var(--dudoso-fg); }
  .que-pasa { word-break: break-word; }
  code {
    background: var(--codigo);
    padding: 2px 6px;
    border-radius: 6px;
    font-size: 0.88em;
    word-break: break-word;
  }
  .lista-cel { display: flex; flex-wrap: wrap; gap: 4px; }
  .tag-cel {
    background: var(--codigo);
    border-radius: 6px;
    padding: 2px 6px;
    font-size: 0.8rem;
  }
  .foto-link { display: inline-block; }
  .foto-link img {
    width: 76px;
    max-height: 130px;
    object-fit: cover;
    object-position: top;
    border-radius: 8px;
    border: 1px solid var(--borde);
    display: block;
  }
  .suave, .sin-foto { color: var(--suave); font-size: 0.88rem; }
  .vacio { text-align: center; padding: 28px; color: var(--suave); }
  details { background: var(--tarjeta); border: 1px solid var(--borde); border-radius: 12px; }
  summary { padding: 12px 14px; font-weight: 600; cursor: pointer; min-height: 44px; display: flex; align-items: center; }
  details table { border-top: 1px solid var(--borde); }

  /* En pantallas chicas cada fila se convierte en una tarjeta cómoda de leer en el celular. */
  @media (max-width: 760px) {
    body { padding: 10px; }
    thead { display: none; }
    table, tbody, tr, td { display: block; width: 100%; }
    tr { padding: 12px; border-bottom: 1px solid var(--borde); }
    td { padding: 4px 0; border: 0; }
    td::before {
      content: attr(data-label) ": ";
      font-weight: 600;
      color: var(--suave);
      font-size: 0.82rem;
    }
    td.num { text-align: left; }
    .foto-link img { width: 110px; margin-top: 6px; }
  }
</style>
</head>
<body>
<div class="contenedor">
  <header>
    <div>
      ${(es ? `<h1>Pruebas en celulares</h1>` : `<h1>tapcheck report</h1>`)}
      <div class="meta">${escaparHtml(sitio)} · ${escaparHtml(fecha)}</div>
    </div>
    <button class="btn-tema" type="button" id="cambiarTema"${(es ? `>Cambiar tema<` : `>Switch theme<`)}/button>
  </header>

  <section class="resumen" ${(es ? `aria-label="Resumen"` : `aria-label="Summary"`)}>
    <div class="caja"><div class="caja-num">${resumen.celularesProbados}</div><div class="caja-lbl"${(es ? `>Celulares probados<` : `>Phones tested<`)}/div></div>
    <div class="caja"><div class="caja-num">${resumen.pantallasVistas}</div><div class="caja-lbl"${(es ? `>Pantallas vistas<` : `>Screens seen<`)}/div></div>
    <div class="caja"><div class="caja-num">${resumen.toques}</div><div class="caja-lbl"${(es ? `>Toques</div>` : `>Taps</div>`)}</div>
    <div class="caja"><div class="caja-num">${resumen.fallosAgrupados}</div><div class="caja-lbl"${(es ? `>Fallos agrupados (${resumen.fallosTotales} veces)<` : `>Issues (${resumen.fallosTotales} times)<`)}/div></div>
    <div class="caja"><div class="caja-num">${resumen.peticionesBloqueadas}</div><div class="caja-lbl"${(es ? `>Peticiones externas bloqueadas<` : `>External requests blocked<`)}/div></div>
  </section>

  <section class="filtros" ${(es ? `aria-label="Filtrar por tipo de fallo"` : `aria-label="Filter by issue type"`)}>
    <button class="chip activo" type="button" data-filtro="todos"><span class="chip-num">${resumen.fallosAgrupados}</span>${(es ? `<span>Todos</span>` : `<span>All</span>`)}</button>
    ${tarjetasTipos}
  </section>

  <section class="panel" ${(es ? `aria-label="Fallos encontrados"` : `aria-label="Issues found"`)}>
    <table>
      <thead>
        <tr>
          ${(es ? `<th>Qué pasa</th>` : `<th>What happens</th>`)}
          ${(es ? `<th>Pantalla</th>` : `<th>Screen</th>`)}
          ${(es ? `<th>Botón / texto</th>` : `<th>Button / text</th>`)}
          ${(es ? `<th>En qué celulares</th>` : `<th>On which phones</th>`)}
          ${(es ? `<th class="num">Veces</th>` : `<th class="num">Times</th>`)}
          ${(es ? `<th>Foto</th>` : `<th>Photo</th>`)}
        </tr>
      </thead>
      <tbody id="tablaFallos">
        ${filasHtml}
      </tbody>
    </table>
  </section>

  <details>
    <summary>${(es ? `Detalle por celular (` : `Details per phone (`)}${celulares.length})</summary>
    <table>
      <thead>
        <tr>
          ${(es ? `<th>Celular</th>` : `<th>Phone</th>`)}
          ${(es ? `<th class="num">Pantallas</th>` : `<th class="num">Screens</th>`)}
          ${(es ? `<th class="num">Toques</th>` : `<th class="num">Taps</th>`)}
          ${(es ? `<th class="num">Bloqueadas</th>` : `<th class="num">Blocked</th>`)}
          ${(es ? `<th class="num">Tiempo</th>` : `<th class="num">Time</th>`)}
          ${(es ? `<th>Estado</th>` : `<th>Status</th>`)}
        </tr>
      </thead>
      <tbody>
        ${resumenCelularesHtml}
      </tbody>
    </table>
  </details>
</div>
<script>
  const chips = document.querySelectorAll("[data-filtro]");
  const filas = document.querySelectorAll("#tablaFallos tr[data-tipo]");
  for (const chip of chips) {
    chip.addEventListener("click", () => {
      const f = chip.getAttribute("data-filtro");
      for (const c of chips) c.classList.toggle("activo", c === chip);
      for (const fila of filas) {
        fila.style.display = f === "todos" || fila.getAttribute("data-tipo") === f ? "" : "none";
      }
    });
  }
  const btnTema = document.getElementById("cambiarTema");
  btnTema.addEventListener("click", () => {
    const raiz = document.documentElement;
    const actual = raiz.getAttribute("data-tema");
    const prefiereOscuro = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const siguiente = actual ? (actual === "oscuro" ? "claro" : "oscuro") : (prefiereOscuro ? "claro" : "oscuro");
    raiz.setAttribute("data-tema", siguiente);
  });
</script>
</body>
</html>`;
}

// ============================================================================
// Punto de entrada principal
// ============================================================================

async function main() {
  instalarManejadoresSalida();
  const opts = leerArgumentos(process.argv.slice(2));
  const chromePath = buscarChrome();

  let codigoPreparar = "";
  if (opts.preparar) {
    const rutaPrep = path.resolve(opts.preparar);
    if (!fs.existsSync(rutaPrep)) {
      throw new Error((es ? `No existe el archivo de --setup: ${rutaPrep}` : `The --setup file does not exist: ${rutaPrep}`));
    }
    codigoPreparar = fs.readFileSync(rutaPrep, "utf8");
  }

  const dirSalida = path.resolve(opts.salida);
  const dirFotos = path.join(dirSalida, "fotos");
  fs.mkdirSync(dirFotos, { recursive: true });

  const sitioSrv = await prepararSitio(opts.sitio);

  try {
    const dispositivos =
      opts.celulares === "quick"
        ? CATALOGO_CELULARES.filter((d) => d.rapido)
        : CATALOGO_CELULARES;

    const tareas = [];
    for (const dispositivo of dispositivos) {
      for (const tema of TEMAS) {
        tareas.push({ dispositivo, tema });
      }
    }

    const resultados = await ejecutarConLimite(tareas, CONCURRENCIA_MAX, (tarea) =>
      probarUnCelular({
        tarea,
        urlBase: sitioSrv.urlBase,
        origenBase: sitioSrv.origenBase,
        rutas: opts.rutas,
        pasos: opts.pasos,
        semilla: opts.semilla,
        codigoPreparar,
        dirFotos,
        chromePath,
      })
    );

    const fallosAgrupados = agruparHallazgos(resultados);
    const resumen = construirResumen(resultados, fallosAgrupados);

    const informe = {
      fecha: new Date().toISOString().replace("T", " ").slice(0, 19),
      sitio: opts.sitio,
      opciones: {
        pasos: opts.pasos,
        semilla: opts.semilla,
        rutas: opts.rutas,
        celulares: opts.celulares,
        preparar: opts.preparar || null,
      },
      resumen,
      celulares: resultados.map(({ hallazgos, ...sinHallazgos }) => sinHallazgos),
      fallos: fallosAgrupados,
    };

    const rutaJson = path.join(dirSalida, "report.json");
    const rutaHtml = path.join(dirSalida, "report.html");
    fs.writeFileSync(rutaJson, JSON.stringify(informe, null, 2), "utf8");
    fs.writeFileSync(rutaHtml, generarInformeHtml(informe), "utf8");

    // En la consola solo imprimimos el resumen pedido.
    console.log((es ? `Celulares probados: ${resumen.celularesProbados}${resumen.celularesConFalloTecnico ? ` (${resumen.celularesConFalloTecnico} con fallo técnico)` : ""}` : `Phones tested: ${resumen.celularesProbados}${resumen.celularesConFalloTecnico ? ` (${resumen.celularesConFalloTecnico} with a technical failure)` : ""}`));
    console.log((es ? `Pantallas vistas: ${resumen.pantallasVistas}` : `Screens seen: ${resumen.pantallasVistas}`));
    console.log((es ? `Toques: ${resumen.toques}` : `Taps: ${resumen.toques}`));
    console.log(
      (es ? "Fallos por tipo: " : "Issues by type: ") +
        TIPOS_FALLO.map((t) => `${t.etiqueta.toLowerCase()} ${resumen.porTipo[t.clave] || 0}`).join(", ")
    );
    // Sin toques no se probó nada: que un «0 fallos» no parezca un aprobado.
    const sinTocar = informe.celulares.filter((x) => !x.toques).length;
    if (sinTocar) {
      console.log((es ? `OJO: en ${sinTocar} celulares no se pudo tocar nada. Esta corrida no vale como prueba.` : `WARNING: nothing could be tapped on ${sinTocar} phones. This run does not count as a test.`));
      process.exitCode = 3;
    }
  } finally {
    sitioSrv.cerrar();
    limpiarSincrono();
  }
}

main().catch((err) => {
  console.error(err?.message || err);
  limpiarSincrono();
  process.exit(1);
});
