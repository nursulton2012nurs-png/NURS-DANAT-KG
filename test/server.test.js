import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { Signer } from "@mancho.devs/authorizer";

process.env.NODE_ENV = "test";
delete process.env.DATABASE_URL;
for (const name of [
  "FINIK_API_KEY", "FINIK_PRIVATE_PEM", "FINIK_ACCOUNT_ID", "FINIK_QR_NAME",
  "FINIK_PUBLIC_KEY", "PUBLIC_SERVER_URL", "SHOP_SUCCESS_URL"
]) delete process.env[name];
const packageFixtures = Array.from({ length: 15 }, (_, index) => {
  const amount = (index + 1) * 100;
  return { id: `diamonds_${amount}`, label: `${amount} diamonds`, amount };
});
process.env.PACKAGES_JSON = JSON.stringify(Object.fromEntries(
  packageFixtures.map(({ id, label, amount }) => [id, { label, amount }])
));
process.env.ADMIN_TOKEN = "test-admin-token";
process.env.MVP_API_KEY = "test-mvp-key";
process.env.MVP_API_URL = "http://127.0.0.1:1/v1/players/validate";
process.env.ALLOWED_ORIGINS = "https://nursulton2012nurs-png.github.io";

const { app, orders } = await import("../server.js");
let apiServer;
let mvpServer;
let baseUrl;
let mvpRequests = 0;

before(async () => {
  mvpServer = createServer((req, res) => {
    mvpRequests += 1;
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/v1/players/validate");
    assert.equal(req.headers.authorization, "Bearer test-mvp-key");
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      assert.deepEqual(request, {
        product_id: "ff.cis.dia.110",
        fields: { player_id: request.fields.player_id }
      });
      const playerId = request.fields.player_id;
      res.writeHead(200, { "content-type": "application/json" });
      const result = playerId === "1234567890"
        ? { status: "success", data: { player_id: playerId, nickname: "Nick_RU", region: "RU" } }
        : playerId === "1234567891"
          ? { status: "success", data: { player_id: playerId, nickname: " " } }
          : { status: "error", message: "Player not found" };
      res.end(JSON.stringify(result));
    });
  });
  mvpServer.listen(0, "127.0.0.1");
  await once(mvpServer, "listening");
  process.env.MVP_API_URL = `http://127.0.0.1:${mvpServer.address().port}/v1/players/validate`;

  apiServer = app.listen(0, "127.0.0.1");
  await once(apiServer, "listening");
  baseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  const closed = Promise.all([once(apiServer, "close"), once(mvpServer, "close")]);
  apiServer.close();
  mvpServer.close();
  await closed;
});

test("health and package config respond successfully", async () => {
  const root = await fetch(`${baseUrl}/`);
  assert.equal(root.status, 200);
  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const config = await fetch(`${baseUrl}/api/config`);
  const result = await config.json();
  assert.equal(config.status, 200);
  assert.equal(result.packages.length, 15);
  assert.deepEqual(result.packages[0], {
    id: "diamonds_100",
    label: "100 diamonds",
    amount: 100,
    currency: "сом"
  });
  assert.deepEqual(Object.keys(result.packages[0]).sort(), ["amount", "currency", "id", "label"]);
});

test("/api/config also normalizes the array package format", async () => {
  const previous = process.env.PACKAGES_JSON;
  process.env.PACKAGES_JSON = JSON.stringify(packageFixtures.map(item => ({
    ...item,
    currency: "KGS"
  })));
  try {
    const response = await fetch(`${baseUrl}/api/config`);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.packages.length, 15);
    assert.deepEqual(result.packages[0], {
      ...packageFixtures[0],
      currency: "KGS"
    });
  } finally {
    process.env.PACKAGES_JSON = previous;
  }
});

test("GitHub Pages CORS allows GET, POST, and preflight", async () => {
  const origin = "https://nursulton2012nurs-png.github.io";
  const response = await fetch(`${baseUrl}/api/config`, {
    method: "OPTIONS",
    headers: {
      Origin: origin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type"
    }
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  assert.match(response.headers.get("access-control-allow-methods"), /GET/);
  assert.match(response.headers.get("access-control-allow-methods"), /POST/);
  assert.match(response.headers.get("access-control-allow-methods"), /OPTIONS/);
});

test("MVP settings are required and the URL must be absolute", async () => {
  const apiKey = process.env.MVP_API_KEY;
  const apiUrl = process.env.MVP_API_URL;
  try {
    process.env.MVP_API_KEY = " ";
    const missingKey = await fetch(`${baseUrl}/api/player/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerId: "1234567890" })
    });
    assert.equal(missingKey.status, 503);
    assert.deepEqual((await missingKey.json()).missing, ["MVP_API_KEY"]);

    process.env.MVP_API_KEY = apiKey;
    process.env.MVP_API_URL = "not-an-absolute-url";
    const invalidUrl = await fetch(`${baseUrl}/api/player/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerId: "1234567890" })
    });
    assert.equal(invalidUrl.status, 503);
    assert.match((await invalidUrl.json()).error, /absolute URL/);
  } finally {
    process.env.MVP_API_KEY = apiKey;
    process.env.MVP_API_URL = apiUrl;
  }
});

test("MVP validates IDs and controls the nickname saved with orders", async () => {
  const invalid = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "123" })
  });
  assert.equal(invalid.status, 400);

  const validated = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.deepEqual(await validated.json(), {
    valid: true,
    nickname: "Nick_RU",
    player: { id: "1234567890", name: "Nick_RU", region: "RU" }
  });

  const invalidNickname = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567891" })
  });
  assert.equal(invalidNickname.status, 502);

  const notFound = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567892" })
  });
  assert.deepEqual(await notFound.json(), { valid: false });

  const created = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      playerId: "1234567890",
      nickname: "forged nickname",
      packageId: "diamonds_100"
    })
  });
  const { order } = await created.json();
  assert.equal(created.status, 201);
  assert.equal(order.nickname, "Nick_RU");
  assert.equal(order.amount, 100);
  assert.equal(mvpRequests, 4);

  const lookup = await fetch(`${baseUrl}/api/orders/${order.id}`);
  const lookupData = await lookup.json();
  assert.equal(lookup.status, 200);
  assert.equal(lookupData.order.nickname, "Nick_RU");
  assert.equal(lookupData.order.status, "pending");

  const payment = await fetch(`${baseUrl}/api/payments/finik/create`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ orderId: order.id })
  });
  assert.equal(payment.status, 503);
  assert.equal(orders.get(order.id).status, "pending");
});

test("admin review cannot approve an unpaid order", async () => {
  const created = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890", packageId: "diamonds_100" })
  });
  const { order } = await created.json();
  const denied = await fetch(`${baseUrl}/api/admin/orders/${order.id}/review`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-admin-token",
      "content-type": "application/json"
    },
    body: JSON.stringify({ decision: "approve" })
  });
  assert.equal(denied.status, 409);

  const unauthorized = await fetch(`${baseUrl}/api/admin/orders`);
  assert.equal(unauthorized.status, 401);

  const listed = await fetch(`${baseUrl}/api/admin/orders`, {
    headers: { authorization: "Bearer test-admin-token" }
  });
  assert.equal(listed.status, 200);
  assert.ok((await listed.json()).orders.some(item => item.id === order.id));
});

test("signed Finik success webhook alone marks a matching payment as paid", async () => {
  const order = {
    id: "finik-test-order",
    playerId: "1234567890",
    nickname: "Nick_RU",
    packageId: "diamonds_100",
    packageLabel: "100 diamonds",
    amount: 100,
    status: "payment_created",
    createdAt: new Date().toISOString(),
    finikPaymentId: "payment-id-241234",
    paymentUrl: "https://payments.example/checkout"
  };
  orders.set(order.id, order);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  process.env.FINIK_PUBLIC_KEY = publicKey.export({ type: "spki", format: "pem" });

  const body = {
    id: "transaction-id-15423_DEBIT",
    transactionId: "transaction-id-241234",
    status: "succeeded",
    amount: 100,
    fields: { amount: 100, paymentId: "payment-id-241234" },
    requestDate: Date.now(),
    transactionDate: Date.now()
  };
  const timestamp = String(Date.now());
  const requestData = {
    httpMethod: "POST",
    path: "/api/webhooks/finik",
    headers: { Host: new URL(baseUrl).host, "x-api-timestamp": timestamp },
    queryStringParameters: undefined,
    body
  };
  const signature = await new Signer(requestData).sign(
    privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  );
  const response = await fetch(`${baseUrl}/api/webhooks/finik`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-timestamp": timestamp, signature },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 200);
  assert.equal(orders.get(order.id).status, "paid");
  const duplicate = await fetch(`${baseUrl}/api/webhooks/finik`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-timestamp": timestamp, signature },
    body: JSON.stringify(body)
  });
  assert.deepEqual(await duplicate.json(), { ok: true, duplicate: true });

  const unpaid = { ...order, id: "unsigned-order", status: "payment_created", finikPaymentId: "unsigned-payment" };
  orders.set(unpaid.id, unpaid);
  const unsignedBody = {
    ...body,
    transactionId: "unsigned-transaction",
    fields: { ...body.fields, paymentId: "unsigned-payment" }
  };
  const unsigned = await fetch(`${baseUrl}/api/webhooks/finik`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-timestamp": timestamp },
    body: JSON.stringify(unsignedBody)
  });
  assert.equal(unsigned.status, 401);
  assert.equal(orders.get(unpaid.id).status, "payment_created");
});
