# AquaPay Twin · CoDi 0% Comisión

Gemelo digital **2D** de un kiosco de purificación de agua inteligente, conectado a pagos reales **CoDi** vía [pey](https://pey.mx). Demo lista para hackathon en México.

## El problema

En México, muchas purificadoras de barrio aún dependen de **monedas y efectivo**:

- Máquinas que se atascan o se quedan sin cambio
- Riesgo de robo y manejo de efectivo
- Sin telemetría ni trazabilidad de ventas
- Comisiones altas si se intenta cobrar con tarjetas tradicionales

## La solución

**AquaPay Twin** combina tres piezas:

1. **pey + CoDi** — cobro instantáneo con QR bancario y **0% de comisión**
2. **Webhook firmado** — confirmación segura del pago en el servidor (`standardwebhooks`)
3. **Gemelo digital 2D** — personaje + kiosco SVG reaccionan en tiempo real (LED, UV, enjuague, llenado del garrafón, indicadores de litros/%)

En modo demo de hackathon el cobro es siempre **$0.01 MXN**, con precios de referencia reales mostrados en la UI ($10 / $18 / $20).

## Arquitectura (flujo del webhook)

```
Cliente (celular / app bancaria)
        │  escanea QR CoDi
        ▼
   pey / SPEI CoDi
        │  evento firmado (Standard Webhooks)
        ▼
POST /webhooks/pey  ──► verifica firma (PEY_WEBHOOK_SECRET)
        │                idempotencia por transactionId
        │                marca orden PAGADA (o PAGO_TARDIO si EXPIRADA)
        ▼
GET /api/eventos (SSE) ──► frontend recibe pago / errores
        │
        ▼
   Gemelo 2D anima despacho (enjuague opcional → llenado)
        │
        ▼
POST /api/ordenes/:numRef/estado ──► DISPENSANDO → COMPLETADA
```

### Ciclo de vida de una orden

`PENDIENTE` → `PAGADA` → `DISPENSANDO` → `COMPLETADA`

Estados de error / borde:

- `ERROR_500` / `ERROR_API` — fallo al llamar `https://api.pey.mx/codi/qr` (o `forceError500` en demo)
- `EXPIRADA` — QR sin pago tras 600 s
- `PAGO_TARDIO` — webhook llega después de la expiración (se registra, **no** se despacha)

### Endpoints

| Método | Ruta | Descripción |
|--------|------|-------------|
| `POST` | `/api/cobrar` | Crea orden (`tipoServicio`, `litros`, `incluirEnjuague`, opcional `forceError500`), genera QR en `https://api.pey.mx/codi/qr` |
| `POST` | `/webhooks/pey` | Webhook pey con `express.raw` + `standardwebhooks` |
| `GET`  | `/api/eventos` | Stream SSE (pagos, errores de firma, expiraciones, actualizaciones) |
| `GET`  | `/api/ordenes` | Lista de órdenes + métricas + último webhook verificado |
| `POST` | `/api/ordenes/:numRef/estado` | Transiciones `PAGADA`→`DISPENSANDO`→`COMPLETADA` |
| `GET`  | `/api/orden/:numRef` | Consulta una orden (polling de respaldo) |
| `GET`  | `/api/estado` | Métricas acumuladas y conteos por estatus |
| `POST` | `/api/demo-simular` | Respaldo para el pitch si falla la red celular/bancaria |

## Cómo probarlo en tu propia computadora

El servidor corre en la máquina de quien clona el repo. No depende de la computadora del autor. Las llaves pey no van en git.

```bash
git clone https://github.com/victordavidmx/pey-digital-twin.git
cd pey-digital-twin
npm install
npm start
```

Abre [http://localhost:3000](http://localhost:3000).

Sin `.env`, la app arranca en **modo demo**: el QR no cobra en el banco. Genera el QR y pulsa **Simular webhook (solo respaldo)** para ver el pago, el despacho y la orden en **COMPLETADA**.

### Cobro CoDi real

Hace falta una cuenta pey propia:

```bash
cp .env.example .env
```

```env
PEY_API_KEY=sk_live_...
PEY_WEBHOOK_SECRET=whsec_...
```

Reinicia con `npm start`. El puerto se puede cambiar con `PORT` (por defecto `3000`).

### Exponer el webhook (obligatorio para pagos reales)

El banco/pey **no puede** llamar a `localhost`. Sin una URL pública en la máquina que corre el servidor, el QR sí se genera, pero la UI **no se entera** del pago.

Ejemplo con Cloudflare Tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

O con ngrok:

```bash
ngrok http 3000
```

En el portal de pey (Desarrollador → engrane de tu API key) configura:

```text
https://<tu-tunel>/webhooks/pey
```

En la consola del servidor deberías ver `[webhook] hit` y luego `Pago confirmado:` al pagar.

### Probar el flujo

1. Elige un servicio (10 L, 20 L o Enjuague + 20 L).
2. Pulsa **Generar QR CoDi ($0.01 MXN)** y escanea con tu app bancaria.
3. Al confirmarse el pago (webhook → SSE o polling), el gemelo 2D anima el despacho y la tabla **Órdenes y Transacciones** se actualiza en vivo.
4. Si la red bancaria o el túnel fallan en el pitch, usa **Simular webhook (solo respaldo)**.
5. Para demostrar manejo de errores ante el jurado: **Simular Error 500** (banner + reintento) o **Ver log de webhooks** (payload + badges Standard Webhooks / Idempotencia).

## UI del demo

- Gemelo **SVG 2D**: personaje con garrafón + kiosco (tanque, filtros, UV, bahía, LED) y tablero grande de litros / %
- Banner de errores con código HTTP y **Reintentar cobro**
- Panel **Órdenes y Transacciones** (estatus con pills de color)
- Drawer **Modo Dev / Webhook Log**
- Chiming Web Audio (apagable en el header)

## Stack

- **Backend:** Node.js, Express, `dotenv`, `standardwebhooks`
- **Frontend:** HTML + CSS + SVG (sin bundler; QRCode por CDN)
- **Pagos:** pey CoDi QR (`amount: 0.01` en demo)

## Nota de integridad

Se conserva la lógica original de verificación de webhooks (`express.raw` + Standard Webhooks), idempotencia por `transactionId`, SSE en `/api/eventos` e integración con `https://api.pey.mx/codi/qr`. Las mejoras añaden ciclo de vida de órdenes, manejo de errores/expiración/pago tardío y el gemelo 2D sin romper ese núcleo.
