import assert from "node:assert/strict";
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
process.env.PACKAGES_JSON = JSON.stringify({
  diamonds_100: { label: "100 diamonds", amount: 100 }
});
process.env.ADMIN_TOKEN = "test-admin-token";
process.env.VOLSEVER_API_KEY = "test-volsever-key";
process.env.ALLOWED_ORIGINS = "https://nursulton2012nurs-png.github.io";

const { app, orders } = await import("../server.js");
let apiServer;
let baseUrl;
let volseverRequests = 0;
let volseverHttpStatus = 200;
let volseverPayload = playerId => ({
  status: true,
  data: { username: "Nick_RU", user_id: playerId, region: "RU", level: 42 }
});
let volseverFailure = null;
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.origin === "https://gate.volsever.com") {
    volseverRequests += 1;
    assert.equal(url.pathname, "/proxy/api/game/free-fire-global");
    assert.equal(init.method, "GET");
    assert.equal(init.headers["X-API-Key"], "test-volsever-key");
    assert.ok(url.searchParams.get("id"));
    if (volseverFailure) throw volseverFailure;
    const body = typeof volseverPayload === "function"
      ? volseverPayload(url.searchParams.get("id"))
      : volseverPayload;
    return new Response(JSON.stringify(body), {
      status: volseverHttpStatus,
      headers: { "content-type": "application/json" }
    });
  }
  return nativeFetch(input, init);
};

before(async () => {
  apiServer = app.listen(0, "127.0.0.1");
  await once(apiServer, "listening");
  baseUrl = `http://127.0.0.1:${apiServer.address().port}`;
});

after(async () => {
  const closed = once(apiServer, "close");
  apiServer.close();
  await closed;
  globalThis.fetch = nativeFetch;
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
  assert.equal(result.volseverConfigured, true);
  assert.equal("mvpConfigured" in result, false);
  assert.deepEqual(result.packages, [{
    id: "diamonds_100",
    label: "100 diamonds",
    amount: 100,
    currency: "сом"
  }]);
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

test("Volsever validates IDs and controls the nickname saved with orders", async () => {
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
    player: { id: "1234567890", name: "Nick_RU", region: "RU", level: 42 }
  });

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
  assert.equal(order.playerRegion, "RU");
  assert.equal(order.playerLevel, 42);
  assert.equal(order.amount, 100);
  assert.equal(volseverRequests, 2);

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

test("Volsever not-found and malformed player responses are rejected", async () => {
  volseverPayload = { status: false };
  const missing = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, "Volsever API did not find this player ID");

  const missingOrder = await fetch(`${baseUrl}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890", packageId: "diamonds_100" })
  });
  assert.equal(missingOrder.status, 404);
  assert.equal((await missingOrder.json()).error, "Volsever API did not find this player ID");

  volseverHttpStatus = 404;
  const notFoundStatus = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(notFoundStatus.status, 404);
  assert.equal((await notFoundStatus.json()).error, "Volsever API did not find this player ID");
  volseverHttpStatus = 200;

  volseverPayload = playerId => ({
    status: true,
    data: { username: "Nick_RU", user_id: `${playerId}1`, region: "RU", level: 42 }
  });
  const mismatchedId = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(mismatchedId.status, 502);
  assert.equal((await mismatchedId.json()).error, "Volsever API returned an invalid player record");

  volseverPayload = playerId => ({
    status: true,
    data: { username: " ", user_id: playerId, region: "RU", level: 42 }
  });
  const emptyNickname = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(emptyNickname.status, 502);
  assert.equal((await emptyNickname.json()).error, "Volsever API returned an invalid player record");
  volseverPayload = playerId => ({
    status: true,
    data: { username: "Nick_RU", user_id: playerId, region: "RU", level: 42 }
  });
});

test("Volsever HTTP errors and timeout have distinct safe responses", async () => {
  for (const [providerStatus, httpStatus, expectedMessage] of [
    [401, 502, "Volsever API authentication failed"],
    [402, 503, "Volsever API account requires payment"],
    [429, 503, "Volsever API rate limit exceeded"],
    [503, 502, "Volsever API is temporarily unavailable"]
  ]) {
    volseverHttpStatus = providerStatus;
    const response = await fetch(`${baseUrl}/api/player/validate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ playerId: "1234567890" })
    });
    const result = await response.json();
    assert.equal(response.status, httpStatus);
    assert.equal(result.error, expectedMessage);
    assert.equal(result.providerStatus, providerStatus);
    assert.equal(JSON.stringify(result).includes("test-volsever-key"), false);
  }
  volseverHttpStatus = 200;
  volseverFailure = Object.assign(new Error("timeout"), { name: "TimeoutError" });
  const timeout = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(timeout.status, 504);
  assert.equal((await timeout.json()).error, "Volsever API request timed out");

  volseverFailure = new TypeError("network unavailable");
  const unavailable = await fetch(`${baseUrl}/api/player/validate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error, "Volsever API is unavailable");
  volseverFailure = null;
});

test("Volsever admin diagnostics never return API credentials", async () => {
  const response = await fetch(`${baseUrl}/api/admin/volsever-debug`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-admin-token",
      "content-type": "application/json"
    },
    body: JSON.stringify({ playerId: "1234567890" })
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.ok, true);
  assert.deepEqual(result.player, {
    id: "1234567890",
    nickname: "Nick_RU",
    region: "RU",
    level: 42
  });
  assert.equal(JSON.stringify(result).includes("test-volsever-key"), false);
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
