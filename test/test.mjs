// npm test: a payment is added to the balance once, however often Stripe sends its event.
// Runs in workerd (miniflare) with a fake Stripe API. Nothing leaves this machine.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const WEBHOOK_SECRET = "whsec_test";

async function start(customDorm) {
  const { outputFiles } = await build({
    entryPoints: [here("worker.ts")],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:workers"],
    define: { CUSTOM_DORM: String(customDorm) },
    tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    logLevel: "error",
  });
  return new Miniflare({
    modules: true,
    script: outputFiles[0].text,
    compatibilityDate: "2025-06-06",
    durableObjects: { DORM_NAMESPACE: { className: "DORM", useSQLite: true } },
    bindings: {
      DB_SECRET: "test-secret-of-32-characters-long",
      STRIPE_SECRET: "sk_test",
      STRIPE_PUBLISHABLE_KEY: "pk_test",
      STRIPE_WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET,
      STRIPE_PAYMENT_LINK: "https://example.com/pay",
      SKIP_LOGIN: "true",
    },
    handleRuntimeStdio(stdout, stderr) {
      stdout.resume(); // the library logs every checkout
      stderr.pipe(process.stderr);
    },
    // pi_<card> is paid with the card <card>
    outboundService(request) {
      const [, , kind, id] = new URL(request.url).pathname.split("/");
      if (kind === "payment_intents") return Response.json({ id, latest_charge: id.replace("pi_", "ch_") });
      return Response.json({ id, payment_method_details: { type: "card", card: { fingerprint: id.replace("ch_", "") } } });
    },
  });
}

for (const customDorm of [false, true]) {
  const mf = await start(customDorm);
  const call = async (path, init) => {
    const r = await mf.dispatchFetch("http://localhost" + path, init);
    return { status: r.status, text: await r.text(), cookie: r.headers.get("set-cookie")?.split(";")[0] };
  };
  const visitor = async () => {
    const { text, cookie } = await call("/me");
    return { cookie, ref: JSON.parse(text).client_reference_id };
  };
  const balance = async ({ cookie }) => JSON.parse((await call("/me", { headers: { cookie } })).text).balance;
  const overview = async () => JSON.parse((await call("/overview")).text).balance;
  const pay = async ({ ref }, session, amount, card) => {
    const body = JSON.stringify({
      id: "evt_" + randomUUID(),
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: session,
          object: "checkout.session",
          payment_status: "paid",
          amount_total: amount,
          client_reference_id: ref,
          customer_details: { email: "a@example.com", name: "A" },
          payment_intent: "pi_" + card,
        },
      },
    });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex");
    const r = await call("/stripe-webhook", { method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${v1}` } });
    assert.equal(r.status, 200, r.text);
  };
  const five = (...args) => Promise.all([1, 2, 3, 4, 5].map(() => pay(...args)));

  const a = await visitor();
  await pay(a, "cs_1", 500, "card1");
  assert.equal(await balance(a), 500, "first payment");
  await pay(a, "cs_1", 500, "card1");
  assert.equal(await balance(a), 500, "the same event again");
  await five(a, "cs_2", 300, "card1");
  assert.equal(await balance(a), 800, "five at once");

  const b = await visitor();
  await five(b, "cs_3", 200, "card2");
  assert.equal(await balance(b), 200, "five at once as a first payment");

  const a2 = await visitor(); // the card of a, in another browser
  await pay(a2, "cs_4", 100, "card1");
  await pay(a2, "cs_4", 100, "card1");
  assert.equal(await balance(a2), 900, "another browser, same card");
  await pay(a2, "cs_5", 50, "card1");
  assert.equal(await balance(a2), 950, "its next payment");
  assert.equal(await balance(a), 950, "both browsers see one balance");

  const rotated = await call("/rotate-token", { method: "POST", headers: { cookie: b.cookie } });
  await pay(b, "cs_3", 200, "card2");
  assert.equal(await balance(rotated), 200, "the same event after /rotate-token");

  await new Promise((r) => setTimeout(r, 300)); // the overview database is written in the background
  assert.equal(await overview(), 1150, "overview database");

  await mf.dispose();
  console.log(`ok: ${customDorm ? "own" : "default"} DORM class`);
}
