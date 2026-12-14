import "dotenv/config";
import { createHash } from "crypto";
import express from "express";
import { Webhook } from "standardwebhooks";

const app = express();
const ordenesProcesadas = new Set();
const clientesSSE = new Set();

/** @type {Map<string, object>} */
const ordenes = new Map();
/** @type {object[]} */
const ordenesLista = [];

/** @type {object | null} */
let ultimoWebhookVerificado = null;

const QR_EXPIRATION_SEC = 600;

const metricas = {
  litrosDespachados: 0,
  ordenesPagadas: 0,
  comisionesPagadas: 0,
};

const CONCEPTOS = {
  "10L": "Agua Purificada 10L",
  "20L": "Agua Purificada 20L",
  "20L+enjuague": "Enjuague + Llenado 20L",
};

const TRANSICIONES = {
  PAGADA: new Set(["DISPENSANDO"]),
  DISPENSANDO: new Set(["COMPLETADA"]),
};

function generarNumRef() {
  const suffix = String(Date.now()).slice(-6);
  let n = suffix;
  let i = 0;
  while (ordenes.has(n) && i < 100) {
    n = String((Number(suffix) + ++i) % 1_000_000).padStart(6, "0");
  }
  return n;
}

function headerValue(headers, name) {
  const v = headers[name] ?? headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}

function webhookHeaders(req) {
  return {
    "webhook-id": headerValue(req.headers, "webhook-id"),
    "webhook-timestamp": headerValue(req.headers, "webhook-timestamp"),
    "webhook-signature": headerValue(req.headers, "webhook-signature"),
  };
}

function broadcastSSE(data) {
  const msg = `data: ${JSON.stringify(data)}\n\n`;
  for (const cliente of clientesSSE) {
    try {
      cliente.write(msg);
    } catch {
      /* cliente desconectado */
    }
  }
}

function syncLista(orden) {
  const idx = ordenesLista.findIndex((o) => o.numRef === orden.numRef);
  if (idx >= 0) ordenesLista.splice(idx, 1);
  ordenesLista.unshift(orden);
}

function crearOrdenBase({
  numRef,
  tipoServicio,
  litros,
  incluirEnjuague,
  concept,
  amount,
  status = "PENDIENTE",
  errorDetail = null,
}) {
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(
    Date.parse(createdAt) + QR_EXPIRATION_SEC * 1000
  ).toISOString();
  return {
    numRef,
    tipoServicio,
    litros,
    incluirEnjuague,
    concept,
    amount,
    status,
    transactionId: null,
    errorDetail,
    pagoTardio: false,
    simulado: false,
    createdAt,
    paidAt: null,
    expiresAt,
  };
}

function ordenExpiradaPorTiempo(orden) {
  if (!orden?.expiresAt) return false;
  return Date.now() > Date.parse(orden.expiresAt);
}

function confirmarPagoOrden(payload, { simulado = false } = {}) {
  const numRef = String(payload.numRef ?? "");
  const orden = ordenes.get(numRef);

  if (orden) {
    const late =
      orden.status === "EXPIRADA" ||
      (orden.status === "PENDIENTE" && ordenExpiradaPorTiempo(orden));

    if (late) {
      orden.status = "PAGO_TARDIO";
      orden.pagoTardio = true;
      orden.paidAt = new Date().toISOString();
      orden.transactionId = payload.transactionId ?? null;
      orden.simulado = simulado;
      syncLista(orden);

      const evento = {
        type: "pago_tardio",
        ...payload,
        simulado,
        litros: orden.litros,
        incluirEnjuague: orden.incluirEnjuague,
        tipoServicio: orden.tipoServicio,
        orden: { ...orden },
        metricas: { ...metricas },
      };
      broadcastSSE(evento);
      return evento;
    }

    if (orden.status === "PENDIENTE") {
      orden.status = "PAGADA";
      orden.paidAt = new Date().toISOString();
      orden.transactionId = payload.transactionId ?? null;
      orden.simulado = simulado;

      metricas.litrosDespachados += orden.litros;
      metricas.ordenesPagadas += 1;
      metricas.comisionesPagadas = 0;

      syncLista(orden);
    }
  }

  const evento = {
    type: "pago_confirmado",
    ...payload,
    simulado,
    litros: orden?.litros ?? null,
    incluirEnjuague: orden?.incluirEnjuague ?? false,
    tipoServicio: orden?.tipoServicio ?? null,
    orden: orden ? { ...orden } : null,
    metricas: { ...metricas },
  };

  broadcastSSE(evento);
  return evento;
}

function barrerExpiradas() {
  const now = Date.now();
  for (const orden of ordenes.values()) {
    if (orden.status !== "PENDIENTE") continue;
    if (now <= Date.parse(orden.expiresAt)) continue;
    orden.status = "EXPIRADA";
    syncLista(orden);
    broadcastSSE({
      type: "orden_expirada",
      numRef: orden.numRef,
      orden: { ...orden },
      metricas: { ...metricas },
      message: "El QR CoDi expiró sin pago",
    });
  }
}

setInterval(barrerExpiradas, 5000);

function verifyPeyWebhook(rawBody, headers) {
  const secret = process.env.PEY_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error("PEY_WEBHOOK_SECRET missing");

  const attempts = [
    { label: "standard", wh: new Webhook(secret) },
    { label: "raw-full", wh: new Webhook(secret, { format: "raw" }) },
    {
      label: "raw-noprefix",
      wh: new Webhook(secret.replace(/^whsec_/, ""), { format: "raw" }),
    },
  ];

  const bodyBuf = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody ?? "");
  const bodyStr = bodyBuf.toString("utf8");
  let lastErr;
  for (const { label, wh } of attempts) {
    for (const body of [bodyBuf, bodyStr]) {
      try {
        const payload = wh.verify(body, headers);
        return { payload, mode: label };
      } catch (err) {
        lastErr = err;
      }
    }
  }

  // Diagnostic: recompute expected v1 signature with standard mode
  try {
    const wh = new Webhook(secret);
    const id = headers["webhook-id"];
    const ts = headers["webhook-timestamp"];
    const got = headers["webhook-signature"];
    const expected = id && ts ? wh.sign(id, new Date(Number(ts) * 1000), bodyBuf) : null;
    console.error("[webhook] verify debug", {
      modeFailed: attempts.map((a) => a.label).join(","),
      contentLength: headers["content-length"] ?? "(n/a)",
      bodyBytes: bodyBuf.length,
      bodySha256: createHash("sha256").update(bodyBuf).digest("hex").slice(0, 16),
      webhookId: id,
      webhookTs: ts,
      gotSig: got,
      expectedSig: expected,
      bodyHead: bodyStr.slice(0, 120),
    });
  } catch (diagErr) {
    console.error("[webhook] diag failed:", diagErr.message);
  }

  throw lastErr ?? new Error("webhook verify failed");
}

app.post(
  "/webhooks/pey",
  express.raw({ type: () => true }),
  (req, res) => {
    try {
      const headers = {
        ...webhookHeaders(req),
        "content-length": headerValue(req.headers, "content-length"),
      };
      console.log(
        "[webhook] hit",
        "bytes=",
        req.body?.length ?? 0,
        "ct=",
        req.headers["content-type"],
        "id=",
        Boolean(headers["webhook-id"]),
        "ts=",
        Boolean(headers["webhook-timestamp"]),
        "sig=",
        Boolean(headers["webhook-signature"]),
        "secret=",
        process.env.PEY_WEBHOOK_SECRET
          ? `whsec_…(${process.env.PEY_WEBHOOK_SECRET.trim().length})`
          : "MISSING"
      );

      const { payload, mode } = verifyPeyWebhook(req.body, headers);
      console.log("[webhook] verified via", mode);
      ultimoWebhookVerificado = {
        recibidoEn: new Date().toISOString(),
        payload,
        standardWebhooks: true,
        idempotencia:
          Boolean(payload?.transactionId) &&
          ordenesProcesadas.has(payload.transactionId),
      };

      if (
        (payload.type === "codi.qr.payment_received" ||
          payload.type === "codi.pn.payment_received") &&
        !ordenesProcesadas.has(payload.transactionId)
      ) {
        ordenesProcesadas.add(payload.transactionId);
        ultimoWebhookVerificado.idempotencia = true;
        console.log("Pago confirmado:", payload);
        confirmarPagoOrden(payload, { simulado: false });
      } else {
        console.log("[webhook] ignorado o duplicado:", {
          type: payload?.type,
          transactionId: payload?.transactionId,
        });
      }
      res.status(200).send("ok");
    } catch (err) {
      console.error("Firma inválida / webhook error:", err.message);
      broadcastSSE({
        type: "webhook_error",
        code: 400,
        message: "Firma inválida",
        detail: err.message,
      });
      res.status(400).send("invalid signature");
    }
  }
);

app.use(express.json());

app.post("/api/cobrar", async (req, res) => {
  const {
    tipoServicio = "20L",
    litros = 20,
    incluirEnjuague = false,
    forceError500 = false,
  } = req.body ?? {};

  const numRef = generarNumRef();
  const concept =
    CONCEPTOS[tipoServicio] || `Agua Purificada ${litros}L`;
  const amount = 0.01;

  const orden = crearOrdenBase({
    numRef,
    tipoServicio,
    litros: Number(litros) || 20,
    incluirEnjuague: Boolean(incluirEnjuague),
    concept,
    amount,
  });

  if (forceError500 === true) {
    orden.status = "ERROR_500";
    orden.errorDetail = {
      code: "ERROR_500",
      message: "Error simulado del API CoDi",
      detail: "forceError500=true (demo hackathon)",
    };
    ordenes.set(numRef, orden);
    syncLista(orden);
    broadcastSSE({
      type: "orden_error",
      numRef,
      orden: { ...orden },
      metricas: { ...metricas },
      ...orden.errorDetail,
      error: true,
    });
    return res.status(500).json({
      error: true,
      code: "ERROR_500",
      message: orden.errorDetail.message,
      detail: orden.errorDetail.detail,
      numRef,
    });
  }

  ordenes.set(numRef, orden);
  syncLista(orden);

  const apiKey = process.env.PEY_API_KEY?.trim();
  if (!apiKey) {
    orden.simulado = true;
    syncLista(orden);
    return res.status(201).json({
      id: `demo_${numRef}`,
      qrString: `DEMO|AquaPay|${numRef}|${amount}|${concept}`,
      numRef,
      demo: true,
      orden: { ...orden },
    });
  }

  try {
    const r = await fetch("https://api.pey.mx/codi/qr", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount,
        concept,
        expiration: QR_EXPIRATION_SEC,
        numRef,
      }),
    });

    let data = null;
    try {
      data = await r.json();
    } catch {
      data = null;
    }

    if (!r.ok) {
      const is5xx = r.status >= 500;
      const code = is5xx ? "ERROR_500" : "ERROR_API";
      const message = is5xx
        ? "Error del API CoDi (servidor)"
        : `Error del API CoDi (HTTP ${r.status})`;
      const detail =
        (data && (data.message || data.error || data.detail)) ||
        `Respuesta no exitosa de pey: ${r.status}`;

      orden.status = code;
      orden.errorDetail = { code, message, detail: String(detail) };
      syncLista(orden);

      broadcastSSE({
        type: "orden_error",
        numRef,
        orden: { ...orden },
        metricas: { ...metricas },
        error: true,
        code,
        message,
        detail: String(detail),
      });

      return res.status(r.status).json({
        error: true,
        code,
        message,
        detail: String(detail),
        numRef,
      });
    }

    res.status(r.status).json({ ...data, numRef, orden: { ...orden } });
  } catch (err) {
    console.error("Error en /api/cobrar:", err.message);
    orden.status = "ERROR_500";
    orden.errorDetail = {
      code: "ERROR_500",
      message: "No se pudo generar el QR CoDi",
      detail: err.message,
    };
    syncLista(orden);
    broadcastSSE({
      type: "orden_error",
      numRef,
      orden: { ...orden },
      metricas: { ...metricas },
      error: true,
      ...orden.errorDetail,
    });
    res.status(500).json({
      error: true,
      code: "ERROR_500",
      message: orden.errorDetail.message,
      detail: orden.errorDetail.detail,
      numRef,
    });
  }
});

app.get("/api/estado", (_req, res) => {
  const porStatus = {};
  for (const o of ordenes.values()) {
    porStatus[o.status] = (porStatus[o.status] || 0) + 1;
  }
  res.json({
    metricas: { ...metricas },
    ordenesPendientes: porStatus.PENDIENTE || 0,
    ordenesCount: ordenesLista.length,
    porStatus,
    sseClientes: clientesSSE.size,
    modo: process.env.PEY_API_KEY?.trim() ? "pey" : "demo",
  });
});

app.get("/api/ordenes", (_req, res) => {
  res.json({
    ordenes: ordenesLista.map((o) => ({ ...o })),
    metricas: { ...metricas },
    ultimoWebhook: ultimoWebhookVerificado,
  });
});

app.get("/api/orden/:numRef", (req, res) => {
  const orden = ordenes.get(String(req.params.numRef));
  if (!orden) {
    return res.status(404).json({ error: "Orden no encontrada" });
  }
  res.json({ orden: { ...orden }, metricas: { ...metricas } });
});

app.post("/api/ordenes/:numRef/estado", (req, res) => {
  const numRef = String(req.params.numRef);
  const orden = ordenes.get(numRef);
  if (!orden) {
    return res.status(404).json({ error: true, message: "Orden no encontrada" });
  }

  const next = String(req.body?.status ?? "").toUpperCase();
  const allowed = TRANSICIONES[orden.status];
  if (!allowed || !allowed.has(next)) {
    return res.status(409).json({
      error: true,
      message: `Transición inválida: ${orden.status} → ${next}`,
      orden: { ...orden },
    });
  }

  orden.status = next;
  syncLista(orden);

  const evento = {
    type: "orden_actualizada",
    numRef,
    orden: { ...orden },
    metricas: { ...metricas },
  };
  broadcastSSE(evento);
  res.json({ ok: true, orden: { ...orden }, metricas: { ...metricas } });
});

app.post("/api/demo-simular", (req, res) => {
  const { numRef: bodyRef } = req.body ?? {};

  let orden = bodyRef ? ordenes.get(String(bodyRef)) : null;
  if (!orden || orden.status !== "PENDIENTE") {
    orden = [...ordenes.values()]
      .reverse()
      .find((o) => o.status === "PENDIENTE");
  }

  if (!orden) {
    return res.status(404).json({
      error: "No hay orden pendiente para simular",
    });
  }

  const payload = {
    type: "codi.qr.payment_received",
    transactionId: `sim_${Date.now()}`,
    numRef: orden.numRef,
    amount: orden.amount,
    concept: orden.concept,
  };

  ordenesProcesadas.add(payload.transactionId);
  ultimoWebhookVerificado = {
    recibidoEn: new Date().toISOString(),
    payload,
    standardWebhooks: true,
    idempotencia: true,
    simulado: true,
  };

  console.log("[SIMULADO] Webhook de respaldo activado:", payload);
  const evento = confirmarPagoOrden(payload, { simulado: true });
  res.json({ ok: true, evento });
});

app.get("/api/eventos", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  res.write(`: connected\n\n`);
  clientesSSE.add(res);
  console.log("[sse] cliente conectado, total=", clientesSSE.size);

  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping\n\n`);
    } catch {
      clearInterval(heartbeat);
    }
  }, 15000);

  req.on("close", () => {
    clearInterval(heartbeat);
    clientesSSE.delete(res);
    console.log("[sse] cliente desconectado, total=", clientesSSE.size);
  });
});

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use(express.static("public"));
const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Servidor listo en http://localhost:${PORT}`);
  if (process.env.PEY_API_KEY?.trim()) {
    console.log(
      "Webhook pey debe apuntar a una URL pública → /webhooks/pey (usa ngrok/cloudflared en local)"
    );
  } else {
    console.log(
      "Sin PEY_API_KEY: modo demo. El QR no cobra; usa Simular webhook para despachar."
    );
  }
});
