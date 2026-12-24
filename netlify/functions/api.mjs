// API de la tienda: catálogo, pedidos, configuración de pagos y login del admin.
// Todo se guarda en Netlify Blobs (viene incluido en Netlify, no requiere configurar nada).
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export const config = { path: "/api/*" };

/* ───────────── utilidades ───────────── */

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const bad = (message, status = 400) => {
  const e = new Error(message);
  e.status = status;
  throw e;
};

const readBody = async (req) => {
  try {
    return (await req.json()) || {};
  } catch {
    return {};
  }
};

const money = (n) => "$" + Number(n).toLocaleString("es-AR");

const toList = (v, max, maxLen) => {
  const arr = Array.isArray(v) ? v : String(v ?? "").split(/[\n,]+/);
  const out = [];
  for (const x of arr) {
    const s = String(x).trim().slice(0, maxLen);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= max) break;
  }
  return out;
};

/** Convierte links de página de Imgur (imgur.com/abc) en link directo (i.imgur.com/abc.jpg). */
function normImg(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    return "";
  }
  if (!/^https?:$/.test(u.protocol)) return "";
  if (/(^|\.)imgur\.com$/i.test(u.hostname) && u.hostname.toLowerCase() !== "i.imgur.com") {
    const m = u.pathname.match(/^\/([A-Za-z0-9]{5,10})\/?$/);
    if (m) return `https://i.imgur.com/${m[1]}.jpg`;
    return ""; // álbumes (/a/..) y galerías no se pueden usar como imagen directa
  }
  return u.toString();
}

/** Link de Mercado Pago: solo https y dominios de Mercado Pago. */
function normMP(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let u;
  try {
    u = new URL(s);
  } catch {
    bad("El link de Mercado Pago no es una URL válida");
  }
  if (u.protocol !== "https:" || !/(^|\.)(mercadopago|mpago)\.[a-z.]+$/i.test(u.hostname)) {
    bad("El link de Mercado Pago debe ser https y de mercadopago.com / mpago.la");
  }
  return u.toString();
}

/** WhatsApp: acepta un número (+54 9 11 ...) o un link wa.me. Devuelve la base https://wa.me/... */
function waBase(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      const host = u.hostname.toLowerCase();
      if (host === "wa.me") return u.origin + u.pathname.replace(/\/$/, "");
      if (host === "api.whatsapp.com" || host === "web.whatsapp.com") {
        const phone = (u.searchParams.get("phone") || "").replace(/\D/g, "");
        return phone.length >= 8 ? `https://wa.me/${phone}` : "";
      }
    } catch {
      /* cae al return vacío */
    }
    return "";
  }
  const digits = s.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15 ? `https://wa.me/${digits}` : "";
}

const withText = (base, text) => `${base}${base.includes("?") ? "&" : "?"}text=${encodeURIComponent(text)}`;

/* ───────────── autenticación ───────────── */

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString("hex");

async function getAuth(s) {
  let a = await s.get("auth", { type: "json" });
  if (!a) {
    a = { secret: crypto.randomBytes(32).toString("hex") };
    await s.setJSON("auth", a);
  }
  return a;
}

async function isConfigured(s) {
  if (process.env.ADMIN_PASSWORD) return true;
  const a = await s.get("auth", { type: "json" });
  return !!(a && a.hash);
}

async function passwordOk(s, pw) {
  if (typeof pw !== "string" || !pw) return false;
  if (process.env.ADMIN_PASSWORD) return safeEq(pw, process.env.ADMIN_PASSWORD);
  const a = await getAuth(s);
  return !!a.hash && safeEq(hashPw(pw, a.salt), a.hash);
}

async function makeToken(s) {
  const { secret } = await getAuth(s);
  const payload = Buffer.from(JSON.stringify({ exp: Date.now() + 7 * 24 * 3600 * 1000 })).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

async function checkToken(s, req) {
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const { secret } = await getAuth(s);
  const expected = crypto.createHmac("sha256", secret).update(payload).digest("base64url");
  if (!safeEq(sig, expected)) return false;
  try {
    return JSON.parse(Buffer.from(payload, "base64url").toString()).exp > Date.now();
  } catch {
    return false;
  }
}

const checkPasswordRules = (pw) => {
  if (typeof pw !== "string" || pw.length < 8) bad("La contraseña debe tener al menos 8 caracteres");
};

/* ───────────── licencia (control de cuotas) ─────────────
   Si están definidas las variables LICENSE_URL, LICENSE_ID y LICENSE_KEY, la tienda le pregunta
   al panel de licencias si el cliente está al día. Sin esas variables la tienda funciona sin control.
   Si el panel no responde (caída, sin internet) se usa el último estado conocido: nunca se bloquea
   una tienda por un problema del panel. */

let licMem = { at: 0, data: null };

async function getLicencia(s) {
  const url = process.env.LICENSE_URL;
  const id = process.env.LICENSE_ID;
  const key = process.env.LICENSE_KEY;
  if (!url || !id || !key) return null;
  const ttlSeg = Number(process.env.LICENSE_TTL_SECONDS);
  const ttl = (ttlSeg >= 0 ? ttlSeg : 300) * 1000;
  if (licMem.data && Date.now() - licMem.at < ttl) return licMem.data;

  let data = null;
  try {
    const r = await fetch(`${url}${url.includes("?") ? "&" : "?"}id=${encodeURIComponent(id)}&key=${encodeURIComponent(key)}`, {
      signal: AbortSignal.timeout(4000),
      headers: { accept: "application/json" },
    });
    if (r.status === 403 || r.status === 404) {
      data = { estado: "bloqueada", invalida: true, bloquearTienda: false, mensaje: "La licencia de esta tienda no es válida. Contactá a tu proveedor." };
    } else if (r.ok) {
      data = await r.json();
    }
  } catch {
    /* sin conexión con el panel: se usa el último estado conocido */
  }
  if (data && data.estado) {
    licMem = { at: Date.now(), data };
    try { await s.setJSON("licencia", data); } catch { /* no es crítico */ }
    return data;
  }
  const last = licMem.data || (await s.get("licencia", { type: "json" }).catch(() => null));
  if (last) licMem = { at: Date.now() - ttl + 60000, data: last }; // reintenta en 1 minuto
  return last || null;
}

const licBloquea = (l) => !!l && (l.estado === "bloqueada" || l.estado === "suspendida");
const licMantenimiento = (l) => !!l && (l.estado === "suspendida" || (l.estado === "bloqueada" && l.bloquearTienda && !l.invalida));
const licResumen = (l) =>
  l ? { estado: l.estado, mensaje: l.mensaje || "", cuotas: l.cuotas || "", vence: l.vence || "", diasRestantes: l.diasRestantes ?? null } : null;

/* ───────────── datos ───────────── */

const ph =(bg, text) => `https://placehold.co/600x750/${bg}/ffffff/png?text=${encodeURIComponent(text).replace(/%20/g, "+")}`;

const SEED = () => [
  { nombre: "Calza Seamless Push-Up", precio: 28900, precioAnterior: 34900, categoria: "Calzas", descripcion: "Calza sin costuras de tiro alto con efecto modelador. Tela elástica de secado rápido, ideal para gym y running.", imagenes: [ph("1a1a1a", "Calza Seamless")], talles: ["S", "M", "L", "XL"], colores: ["Negro", "Gris", "Rosa"] },
  { nombre: "Top Deportivo Soporte Medio", precio: 17500, precioAnterior: 0, categoria: "Tops", descripcion: "Top con bretel ancho y buen soporte para entrenamientos de intensidad media. Con almohadillas removibles.", imagenes: [ph("7c2d52", "Top Deportivo")], talles: ["S", "M", "L"], colores: ["Negro", "Bordo", "Blanco"] },
  { nombre: "Short Biker Compresivo", precio: 19900, precioAnterior: 0, categoria: "Shorts", descripcion: "Short biker de tela compresiva, no se transparenta. Bolsillo lateral para el celular.", imagenes: [ph("234e70", "Short Biker")], talles: ["S", "M", "L", "XL"], colores: ["Negro", "Azul", "Verde"] },
  { nombre: "Remera Oversize Dry-Fit", precio: 15900, precioAnterior: 18900, categoria: "Remeras", descripcion: "Remera holgada de microfibra liviana que absorbe la transpiración. Corte unisex.", imagenes: [ph("3b3b3b", "Remera Dry-Fit")], talles: ["M", "L", "XL", "XXL"], colores: ["Blanco", "Negro", "Gris"] },
  { nombre: "Campera Rompevientos", precio: 46900, precioAnterior: 0, categoria: "Camperas", descripcion: "Campera liviana, repelente al agua, con capucha guardable y cierre completo.", imagenes: [ph("0f4c3a", "Campera")], talles: ["S", "M", "L", "XL"], colores: ["Negro", "Verde"] },
  { nombre: "Jogger Training Slim", precio: 32500, precioAnterior: 0, categoria: "Pantalones", descripcion: "Jogger de friza liviana con puño en el tobillo y bolsillos con cierre.", imagenes: [ph("2b2b2b", "Jogger Training")], talles: ["S", "M", "L", "XL"], colores: ["Negro", "Gris"] },
  { nombre: "Musculosa Racerback", precio: 12900, precioAnterior: 0, categoria: "Remeras", descripcion: "Musculosa de espalda nadadora, tela suave y respirable.", imagenes: [ph("8a3b12", "Musculosa")], talles: ["S", "M", "L"], colores: ["Blanco", "Rosa", "Negro"], agotado: true },
  { nombre: "Conjunto Seamless 2 piezas", precio: 41900, precioAnterior: 49900, categoria: "Conjuntos", descripcion: "Top + calza a tono, sin costuras. Cómodo, elástico y con gran soporte.", imagenes: [ph("5b21b6", "Conjunto Seamless")], talles: ["S", "M", "L"], colores: ["Violeta", "Negro", "Verde"] },
].map((p) => ({ id: crypto.randomUUID().slice(0, 8), activo: true, agotado: false, linkMP: "", creado: Date.now(), ...p }));

const DEFAULT_CONFIG = {
  nombreTienda: "FitWear",
  eslogan: "Ropa deportiva para entrenar con todo",
  banner: "Envíos a todo el país · Cambios sin costo en 30 días",
  whatsapp: "",
  linkMercadoPago: "",
  logo: "",
  slides: [],
};

/** Imagen obligatoria-si-viene: devuelve link directo o avisa del error. */
function imgOrBad(raw, que) {
  const s = String(raw || "").trim();
  if (!s) return "";
  const out = normImg(s);
  if (!out) bad(`${que}: el link no es válido. Usá el link directo de la imagen (https://i.imgur.com/xxxx.jpg), no el de un álbum.`);
  return out;
}

/** Enlace del botón de un slide: vacío, ancla interna (#catalogo) o https. */
function normLink(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  if (/^#[A-Za-z0-9_-]{1,40}$/.test(s)) return s;
  let u;
  try {
    u = new URL(s);
  } catch {
    bad("El enlace del botón debe ser una URL https:// completa o #catalogo");
  }
  if (u.protocol !== "https:") bad("El enlace del botón debe empezar con https://");
  return u.toString().slice(0, 500);
}

function cleanSlides(v) {
  const arr = Array.isArray(v) ? v.slice(0, 8) : [];
  const out = [];
  arr.forEach((s, i) => {
    const imagen = imgOrBad(s?.imagen, `Slide ${i + 1}`);
    if (!imagen) return; // un slide sin imagen se descarta
    out.push({
      imagen,
      titulo: String(s.titulo || "").trim().slice(0, 80),
      subtitulo: String(s.subtitulo || "").trim().slice(0, 160),
      boton: String(s.boton || "").trim().slice(0, 30),
      enlace: normLink(s.enlace),
    });
  });
  return out;
}

async function getProductos(s) {
  let p = await s.get("productos", { type: "json" });
  if (!p) {
    p = SEED();
    await s.setJSON("productos", p);
  }
  return p;
}
const getConfig = async (s) => ({ ...DEFAULT_CONFIG, ...((await s.get("config", { type: "json" })) || {}) });
const getPedidos = async (s) => (await s.get("pedidos", { type: "json" })) || [];

function cleanProducto(b) {
  const nombre = String(b.nombre || "").trim().slice(0, 120);
  if (!nombre) bad("Falta el nombre del producto");
  const precio = Number(b.precio);
  if (!Number.isFinite(precio) || precio < 0) bad("El precio no es válido");
  const anterior = b.precioAnterior === "" || b.precioAnterior == null ? 0 : Number(b.precioAnterior);
  if (!Number.isFinite(anterior) || anterior < 0) bad("El precio anterior no es válido");
  const imagenes = toList(Array.isArray(b.imagenes) ? b.imagenes : String(b.imagenes || "").split(/[\s,]+/), 6, 600)
    .map(normImg)
    .filter(Boolean);
  return {
    nombre,
    precio: Math.round(precio),
    precioAnterior: anterior > precio ? Math.round(anterior) : 0,
    categoria: String(b.categoria || "").trim().slice(0, 40) || "General",
    descripcion: String(b.descripcion || "").trim().slice(0, 1500),
    imagenes,
    talles: toList(b.talles, 20, 12),
    colores: toList(b.colores, 20, 24),
    linkMP: normMP(b.linkMP),
    activo: b.activo !== false,
    agotado: !!b.agotado,
  };
}

/* ───────────── rutas ───────────── */

export default async (req) => {
  try {
    const s = getStore({ name: "tienda", consistency: "strong" });
    const { pathname } = new URL(req.url);
    const parts = pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
    const method = req.method;

    /* ── público ── */
    if (parts[0] === "tienda" && method === "GET") {
      if (licMantenimiento(await getLicencia(s))) {
        const c = await getConfig(s);
        return json({ mantenimiento: true, nombreTienda: c.nombreTienda, mensaje: "Estamos en mantenimiento. Volvemos pronto." });
      }
      const [productos, cfg] = await Promise.all([getProductos(s), getConfig(s)]);
      const visibles = productos.filter((p) => p.activo !== false);
      return json({
        config: {
          nombreTienda: cfg.nombreTienda,
          eslogan: cfg.eslogan,
          banner: cfg.banner,
          logo: cfg.logo || "",
          slides: Array.isArray(cfg.slides) ? cfg.slides : [],
          tieneWhatsapp: !!waBase(cfg.whatsapp),
          tieneMP: !!cfg.linkMercadoPago || visibles.some((p) => p.linkMP),
        },
        // el link de pago de cada producto NO se expone acá: solo se entrega al registrar un pedido
        productos: visibles.map(({ linkMP, ...p }) => p),
      });
    }

    if (parts[0] === "pedido" && method === "POST") {
      if (licMantenimiento(await getLicencia(s))) bad("La tienda está en mantenimiento. Volvé a intentar más tarde.", 503);
      const b = await readBody(req);
      const [productos, cfg] = await Promise.all([getProductos(s), getConfig(s)]);
      const metodo = b.metodo === "mercadopago" ? "mercadopago" : "whatsapp";
      const raw = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
      if (!raw.length) bad("El carrito está vacío");

      const items = [];
      for (const it of raw) {
        const p = productos.find((x) => x.id === it.id && x.activo !== false && !x.agotado);
        if (!p) bad("Algún producto del carrito ya no está disponible. Revisá tu carrito.", 409);
        const talle = p.talles.includes(it.talle) ? it.talle : "";
        const color = p.colores.includes(it.color) ? it.color : "";
        if (p.talles.length && !talle) bad(`Elegí un talle para ${p.nombre}`);
        if (p.colores.length && !color) bad(`Elegí un color para ${p.nombre}`);
        const cantidad = Math.min(Math.max(parseInt(it.cantidad, 10) || 1, 1), 20);
        items.push({ id: p.id, nombre: p.nombre, precio: p.precio, cantidad, talle, color, linkMP: p.linkMP || "" });
      }
      const total = items.reduce((t, i) => t + i.precio * i.cantidad, 0);
      const id = crypto.randomBytes(3).toString("hex").toUpperCase();

      const base = waBase(cfg.whatsapp);
      let url = "";
      let urlComprobante = "";

      if (metodo === "whatsapp") {
        if (!base) bad("Esta tienda todavía no tiene WhatsApp configurado", 503);
        const lineas = items.map(
          (i) => `• ${i.cantidad} x ${i.nombre}${i.talle ? ` — Talle ${i.talle}` : ""}${i.color ? ` — ${i.color}` : ""} (${money(i.precio * i.cantidad)})`
        );
        const msg = `Hola! Quiero hacer este pedido (#${id}):\n\n${lineas.join("\n")}\n\nTotal: ${money(total)}`;
        url = withText(base, msg);
      } else {
        const unico = items.length === 1 && items[0].cantidad === 1 ? items[0].linkMP : "";
        url = unico || cfg.linkMercadoPago;
        if (!url) bad("Este pedido no se puede pagar con Mercado Pago. Pedilo por WhatsApp.", 503);
        if (base) urlComprobante = withText(base, `Hola! Pagué el pedido #${id} por ${money(total)} con Mercado Pago. Te envío el comprobante.`);
      }

      const pedidos = await getPedidos(s);
      pedidos.unshift({
        id,
        fecha: Date.now(),
        metodo,
        total,
        estado: "nuevo",
        items: items.map(({ linkMP, ...i }) => i),
      });
      await s.setJSON("pedidos", pedidos.slice(0, 300));
      return json({ ok: true, id, total, metodo, url, urlComprobante });
    }

    /* ── autenticación ── */
    if (parts[0] === "estado" && method === "GET") return json({ configurado: await isConfigured(s) });

    if (parts[0] === "setup" && method === "POST") {
      if (await isConfigured(s)) bad("La contraseña ya fue creada", 403);
      const { password } = await readBody(req);
      checkPasswordRules(password);
      const a = await getAuth(s);
      a.salt = crypto.randomBytes(16).toString("hex");
      a.hash = hashPw(password, a.salt);
      await s.setJSON("auth", a);
      return json({ token: await makeToken(s) });
    }

    if (parts[0] === "login" && method === "POST") {
      const { password } = await readBody(req);
      if (!(await passwordOk(s, password))) {
        await new Promise((r) => setTimeout(r, 800)); // frena la fuerza bruta
        bad("Contraseña incorrecta", 401);
      }
      return json({ token: await makeToken(s) });
    }

    /* ── administrador (requiere token) ── */
    if (parts[0] === "admin") {
      if (!(await checkToken(s, req))) bad("Sesión vencida", 401);
      const [recurso, id] = [parts[1], parts[2]];

      // licencia: con la cuota vencida pasada la gracia, el panel queda en solo lectura
      const lic = await getLicencia(s);
      if (method !== "GET" && licBloquea(lic)) bad(lic.mensaje || "El panel está en modo solo lectura.", 402);

      if (recurso === "datos" && method === "GET") {
        const [productos, cfg, pedidos] = await Promise.all([getProductos(s), getConfig(s), getPedidos(s)]);
        return json({ productos, config: cfg, pedidos, passwordEnEntorno: !!process.env.ADMIN_PASSWORD, licencia: licResumen(lic) });
      }

      if (recurso === "productos") {
        const productos = await getProductos(s);
        if (method === "POST" && !id) {
          const p = { id: crypto.randomUUID().slice(0, 8), creado: Date.now(), ...cleanProducto(await readBody(req)) };
          if (productos.length >= 500) bad("Límite de 500 productos alcanzado");
          productos.unshift(p);
          await s.setJSON("productos", productos);
          return json({ producto: p });
        }
        const i = productos.findIndex((x) => x.id === id);
        if (i < 0) bad("Producto no encontrado", 404);
        if (method === "PUT") {
          productos[i] = { ...productos[i], ...cleanProducto(await readBody(req)) };
          await s.setJSON("productos", productos);
          return json({ producto: productos[i] });
        }
        if (method === "DELETE") {
          productos.splice(i, 1);
          await s.setJSON("productos", productos);
          return json({ ok: true });
        }
      }

      if (recurso === "config" && method === "PUT") {
        const b = await readBody(req);
        const wa = String(b.whatsapp || "").trim();
        if (wa && !waBase(wa)) bad("El WhatsApp debe ser un número (ej: +54 9 11 1234 5678) o un link wa.me");
        const cfg = {
          nombreTienda: String(b.nombreTienda || "").trim().slice(0, 60) || DEFAULT_CONFIG.nombreTienda,
          eslogan: String(b.eslogan || "").trim().slice(0, 120),
          banner: String(b.banner || "").trim().slice(0, 160),
          whatsapp: wa.slice(0, 200),
          linkMercadoPago: normMP(b.linkMercadoPago),
          logo: imgOrBad(b.logo, "Logo"),
          slides: cleanSlides(b.slides),
        };
        await s.setJSON("config", cfg);
        return json({ config: cfg });
      }

      if (recurso === "pedidos" && id) {
        const pedidos = await getPedidos(s);
        const i = pedidos.findIndex((x) => x.id === id);
        if (i < 0) bad("Pedido no encontrado", 404);
        if (method === "PUT") {
          const { estado } = await readBody(req);
          if (!["nuevo", "pagado", "enviado", "cancelado"].includes(estado)) bad("Estado inválido");
          pedidos[i].estado = estado;
        } else if (method === "DELETE") {
          pedidos.splice(i, 1);
        } else {
          bad("Método no permitido", 405);
        }
        await s.setJSON("pedidos", pedidos);
        return json({ ok: true });
      }

      if (recurso === "password" && method === "POST") {
        if (process.env.ADMIN_PASSWORD) bad("La contraseña se administra desde la variable ADMIN_PASSWORD en Netlify", 400);
        const { actual, nueva } = await readBody(req);
        if (!(await passwordOk(s, actual))) bad("La contraseña actual no es correcta", 401);
        checkPasswordRules(nueva);
        const a = await getAuth(s);
        a.salt = crypto.randomBytes(16).toString("hex");
        a.hash = hashPw(nueva, a.salt);
        a.secret = crypto.randomBytes(32).toString("hex"); // invalida sesiones anteriores
        await s.setJSON("auth", a);
        return json({ token: await makeToken(s) });
      }
    }

    return json({ error: "No encontrado" }, 404);
  } catch (e) {
    if (e.status) return json({ error: e.message }, e.status);
    console.error(e);
    return json({ error: "Error interno del servidor" }, 500);
  }
};
