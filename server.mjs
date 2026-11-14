import "dotenv/config";
import express from "express";
import { Webhook } from "standardwebhooks";

const app = express();
const ordenesProcesadas = new Set();
const clientesSSE = new Set();

app.post(
  "/webhooks/pey",
  express.raw({ type: "application/json" }),
  (req, res) => {
    try {
      const wh = new Webhook(process.env.PEY_WEBHOOK_SECRET);
      const payload = wh.verify(req.body, req.headers);

      if (
        (payload.type === "codi.qr.payment_received" ||
          payload.type === "codi.pn.payment_received") &&
        !ordenesProcesadas.has(payload.transactionId)
      ) {
        ordenesProcesadas.add(payload.transactionId);
        console.log("Pago confirmado:", payload);

        for (const cliente of clientesSSE) {
          cliente.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      }
      res.status(200).send("ok");
    } catch (err) {
      console.error("Firma inválida:", err.message);
      res.status(400).send("invalid signature");
    }
  }
);

app.use(express.json());

app.post("/api/cobrar", async (req, res) => {
  const { amount = 0.01, concept = "Prueba Hackaton", numRef = "101" } = req.body;
  const r = await fetch("https://api.pey.mx/codi/qr", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.PEY_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount, concept, expiration: 600, numRef }),
  });
  const data = await r.json();
  res.status(r.status).json(data);
});

app.get("/api/eventos", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  clientesSSE.add(res);
  req.on("close", () => clientesSSE.delete(res));
});

app.use(express.static("public"));
app.listen(3000, () => console.log("Servidor listo en http://localhost:3000"));
