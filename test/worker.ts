// Test worker. CUSTOM_DORM: a database class of the user's own, with extra columns (as in template-extended.ts).
import { DurableObject } from "cloudflare:workers";
import { Migratable } from "migratable-object";
import { Queryable } from "queryable-object";
import { DORM as DefaultDORM, withStripeflare } from "../stripeflare";

@Migratable({
  migrations: {
    1: [
      `CREATE TABLE users (
        access_token TEXT PRIMARY KEY,
        balance INTEGER DEFAULT 0,
        name TEXT,
        email TEXT,
        verified_email TEXT,
        verified_user_access_token TEXT,
        card_fingerprint TEXT,
        client_reference_id TEXT,
        subscription_tier TEXT DEFAULT 'free'
      )`,
    ],
  },
})
@Queryable()
class CustomDORM extends DurableObject {
  sql: SqlStorage;
  constructor(state: DurableObjectState, env: any) {
    super(state, env);
    this.sql = state.storage.sql;
  }
}

declare const CUSTOM_DORM: boolean;
export const DORM = CUSTOM_DORM ? CustomDORM : DefaultDORM;

export default {
  fetch: withStripeflare(async (request, env: any) => {
    // The same number in the overview database, for the test only
    if (new URL(request.url).pathname === "/overview") {
      const ns = env.DORM_NAMESPACE;
      const stub = ns.get(ns.idFromName("1-admin-readonly"));
      const r = await stub.exec("SELECT SUM(balance) AS balance FROM users");
      return Response.json(r.one);
    }
    return new Response("ok");
  }),
};
