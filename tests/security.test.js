import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

process.env.JWT_SECRET = "zakapro-test-secret-with-at-least-32-characters";

const { authReady, signToken, getSession, readBody, validateWebhookUrl, resolveWebhookDestination } = await import("../api/_lib.js");

function requestFrom(value, headers = {}) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const req = Readable.from([body]);
  req.headers = { "content-length": String(body.length), ...headers };
  return req;
}

test("JWT auth requires a configured strong secret and verifies HS256 sessions", () => {
  assert.equal(authReady(), true);
  const token = signToken({ id: "user-test", email: "test@example.com", name: "Test" });
  const session = getSession({ headers: { cookie: `zakapro_token=${token}` } });
  assert.equal(session.sub, "user-test");
  assert.equal(session.email, "test@example.com");
});

test("readBody parses valid JSON objects", async () => {
  const result = await readBody(requestFrom(JSON.stringify({ action: "ping", amount: 250 })));
  assert.deepEqual(result, { action: "ping", amount: 250 });
});

test("readBody rejects arrays and primitive JSON values", async () => {
  await assert.rejects(readBody(requestFrom("[1,2,3]")), /Corps JSON invalide/);
  await assert.rejects(readBody(requestFrom('"text"')), /Corps JSON invalide/);
});

test("readBody rejects requests larger than the configured byte limit", async () => {
  const req = requestFrom(Buffer.from("12345678901"));
  await assert.rejects(readBody(req, 10), /trop volumineux/);
  const declared = Readable.from([]);
  declared.headers = { "content-length": "11" };
  await assert.rejects(readBody(declared, 10), /trop volumineux/);
});

test("webhook validation rejects localhost and private IP destinations", async () => {
  await assert.rejects(validateWebhookUrl("http://127.0.0.1/hook"), /privées/);
  await assert.rejects(validateWebhookUrl("http://10.0.0.8/hook"), /privées/);
  await assert.rejects(validateWebhookUrl("http://localhost/hook"), /privées/);
  await assert.rejects(validateWebhookUrl("http://[::1]/hook"), /privées/);
});

test("webhook validation rejects credentials and non-HTTP protocols", async () => {
  await assert.rejects(validateWebhookUrl("https://user:pass@example.com/hook"), /identifiants/);
  await assert.rejects(validateWebhookUrl("file:///etc/passwd"), /HTTP ou HTTPS/);
});


test("webhook DNS resolution rejects mixed public and private answers", async () => {
  const resolver = async () => [
    { address: "93.184.216.34", family: 4 },
    { address: "127.0.0.1", family: 4 },
  ];
  await assert.rejects(
    resolveWebhookDestination("https://example.com/hook", resolver),
    /uniquement vers des adresses IP publiques/
  );
});

test("webhook DNS resolution pins a verified public address", async () => {
  const resolver = async () => [
    { address: "93.184.216.34", family: 4 },
  ];
  const destination = await resolveWebhookDestination("https://example.com/hook", resolver);
  assert.equal(destination.hostname, "example.com");
  assert.equal(destination.address, "93.184.216.34");
  assert.equal(destination.family, 4);
});

test("webhook validation rejects IPv4 special-use and IPv6 transition addresses", async () => {
  await assert.rejects(validateWebhookUrl("http://192.0.2.10/hook"), /privées/);
  await assert.rejects(validateWebhookUrl("http://203.0.113.10/hook"), /privées/);
  await assert.rejects(validateWebhookUrl("http://[2002::1]/hook"), /privées/);
});
