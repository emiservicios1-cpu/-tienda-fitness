# Tienda fitness para Netlify

Tienda online + administrador, sin Firebase ni base de datos externa.
Todo se guarda en **Netlify Blobs** (incluido en Netlify, no hay que configurar nada).

## Cómo subirla

**Opción A – con Git (recomendada)**
1. Subí esta carpeta a un repositorio de GitHub.
2. En Netlify: *Add new site → Import an existing project* y elegí el repo.
3. Dejá todo como viene (el `netlify.toml` ya define la carpeta `public` y las funciones) y tocá *Deploy*.

**Opción B – con Netlify CLI**
```
npm install
npx netlify deploy --prod
```
> Importante: arrastrar la carpeta a Netlify Drop **no** sirve, porque ese método no compila las funciones.

## Primer uso
1. Entrá a `https://TU-SITIO.netlify.app/admin/`.
2. La primera vez te pide **crear una contraseña** (mínimo 8 caracteres). Hacelo enseguida.
3. En **Pagos y tienda** cargá:
   - **WhatsApp**: tu número (`+54 9 11 1234 5678`) o un link `wa.me`.
   - **Link de Mercado Pago**: el link general de cobro (`https://mpago.la/...`).
4. En **Productos** reemplazá los 8 productos de ejemplo por los tuyos (o editalos).

> Opcional: si definís la variable de entorno `ADMIN_PASSWORD` en Netlify (*Site configuration → Environment variables*), esa pasa a ser la contraseña y se desactiva la creación desde el panel.

## Cómo funcionan los pagos
- **WhatsApp**: el cliente arma el carrito y la tienda abre WhatsApp con el pedido ya escrito (productos, talles, colores y total).
- **Mercado Pago**: los links se guardan en el servidor.
  - Si el cliente compra **1 unidad de un producto que tiene link propio**, va a ese link.
  - En cualquier otro caso va al **link general**.
  - Después se le ofrece mandar el comprobante por WhatsApp.
- Los botones solo aparecen si cargaste el medio de pago correspondiente.
- Cada pedido queda registrado en la pestaña **Pedidos** (nuevo / pagado / enviado / cancelado).
- El total se calcula siempre en el servidor, el cliente no puede alterar precios.

> Un link fijo de Mercado Pago cobra un monto fijo. Si querés que el monto cambie según el carrito, hay que crear la preferencia de pago con la API de Mercado Pago (Access Token). Se puede agregar como siguiente paso.

## Imágenes
Pegá links directos de Imgur (`https://i.imgur.com/abc123.jpg`), uno por línea. Si pegás el link de la página (`imgur.com/abc123`) se convierte solo. Los álbumes (`/a/...`) no funcionan.

## Estructura
```
public/index.html            tienda
public/admin/index.html      administrador
netlify/functions/api.mjs    API (productos, pedidos, pagos, login)
netlify.toml                 configuración
```
