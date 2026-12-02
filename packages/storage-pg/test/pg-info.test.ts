// The Task 7 amendment: the factory describes where the data lives. `PgStores.info` is
// `PgStorageInfo` — kind, host, port, database, schema — derived at construction from the
// connection string (default port 5432, query strings like `?sslmode=disable` ignored) and
// the resolved schema.
//
// Three blocks:
//   · the derivation cases run UN-gated on the black-hole endpoint: construction is
//     fail-open (a database that is down is a normal state), so building a bundle needs no
//     server, and the derivation is string work that a live server could only ever confirm;
//   · the credentials pin runs UN-gated for the same reason, and because it is the owner's
//     hard constraint it must hold on the plain `npm test` path, not only when a database
//     happens to be configured;
//   · one live case asserts the derivation against a REAL connection string — the gated
//     server is the witness that the fields describe the database the bundle actually runs on.
import { describe, expect, it } from "vitest";
import { Pool } from "pg";
import { createPgStores } from "../src/create-pg-stores";
import { DEFAULT_PG_SCHEMA } from "../src/schema";
import { describePg, PG_URL } from "./pg-harness";

/** Nothing listens here — construction is fail-open, so no database is needed. */
const BLACK_HOLE =
  "postgres://triptip_user:triptip_password@127.0.0.1:5999/triptip?sslmode=disable";

describe("PgStorageInfo — derived at construction", () => {
  it("carries host, port, database and schema — and never the query string", async () => {
    const stores = await createPgStores({ connectionString: BLACK_HOLE });
    try {
      // `?sslmode=disable` is a transport directive, not a place the data lives — it must
      // not leak into any field the way it must not leak into the banner.
      expect(stores.info).toEqual({
        kind: "pg",
        host: "127.0.0.1",
        port: 5999,
        database: "triptip",
        schema: DEFAULT_PG_SCHEMA,
      });
    } finally {
      await stores.close();
    }
  });

  it("an explicit schema wins; absent means the default", async () => {
    const custom = await createPgStores({ connectionString: BLACK_HOLE }, { schema: "myapp_asguard" });
    try {
      expect(custom.info.schema).toBe("myapp_asguard");
    } finally {
      await custom.close();
    }
    const fallback = await createPgStores({ connectionString: BLACK_HOLE }, {});
    try {
      expect(fallback.info.schema).toBe("asguard");
    } finally {
      await fallback.close();
    }
  });

  it("a URL with no port still has a port: pg's own default, 5432", async () => {
    const stores = await createPgStores({
      connectionString: "postgres://postgres:asguard@127.0.0.1/triptip",
    });
    try {
      expect(stores.info).toMatchObject({ port: 5432, database: "triptip", host: "127.0.0.1" });
    } finally {
      await stores.close();
    }
  });

  it("an injected pool is described by its own config, not left blank", async () => {
    // A pool built from a URL: the same fields, read off the pool the bundle runs on.
    const fromUrl = new Pool({
      connectionString: "postgres://postgres:asguard@127.0.0.1:5999/otherdb",
      statement_timeout: 5000,
    });
    const viaUrl = await createPgStores({ pool: fromUrl });
    try {
      expect(viaUrl.info).toEqual({
        kind: "pg",
        host: "127.0.0.1",
        port: 5999,
        database: "otherdb",
        schema: DEFAULT_PG_SCHEMA,
      });
    } finally {
      await viaUrl.close(); // injected pool — stays open, ended here
      await fromUrl.end();
    }

    // A pool configured field-by-field: pg's defaults fill the gaps (the database defaults
    // to the user name, exactly as a libpq client would resolve it).
    const discrete = new Pool({
      host: "127.0.0.1",
      port: 5999,
      database: "discrete",
      user: "disco_user",
      password: "disco_password",
    });
    const viaFields = await createPgStores({ pool: discrete });
    try {
      expect(viaFields.info).toEqual({
        kind: "pg",
        host: "127.0.0.1",
        port: 5999,
        database: "discrete",
        schema: DEFAULT_PG_SCHEMA,
      });
    } finally {
      await viaFields.close();
      await discrete.end();
    }
  });

  it("a connectionString that is not a URL at all does not turn boot into a throw", async () => {
    // pg tolerates garbage at construction and fails per operation; the info must inherit
    // that tolerance — boot never fails on configuration any more than on a down database.
    const stores = await createPgStores({ connectionString: "not a url" });
    try {
      expect(stores.info.kind).toBe("pg");
      expect(typeof stores.info.port).toBe("number");
      expect(stores.info.schema).toBe(DEFAULT_PG_SCHEMA);
      expect(JSON.stringify(stores.info)).not.toContain("not a url");
    } finally {
      await stores.close();
    }
  });
});

describe("PgStorageInfo — credentials never print", () => {
  // THE owner constraint (2026-11-30), pinned un-gated so it holds on every `npm test`:
  // the info has NO user/password field by shape, and its serialization carries neither.
  it("the shape has exactly the five fields — no user, no password", async () => {
    const stores = await createPgStores({ connectionString: BLACK_HOLE });
    try {
      expect(Object.keys(stores.info).sort()).toEqual(["database", "host", "kind", "port", "schema"]);
    } finally {
      await stores.close();
    }
  });

  it("JSON.stringify(info) carries neither the URL's username nor its password", async () => {
    const stores = await createPgStores({ connectionString: BLACK_HOLE });
    try {
      const rendered = JSON.stringify(stores.info);
      expect(rendered).not.toContain("triptip_user");
      expect(rendered).not.toContain("triptip_password");
      // and the URL itself is not recoverable from any single field
      expect(rendered).not.toContain("postgres://");
      expect(rendered).not.toContain("sslmode");
    } finally {
      await stores.close();
    }
  });
});

describePg("PgStorageInfo — against the live server", () => {
  it("describes the connection string the bundle actually runs on", async () => {
    const parsed = new URL(PG_URL as string);
    const stores = await createPgStores({ connectionString: PG_URL as string });
    try {
      await expect(stores.provision()).resolves.toEqual({ ok: true });
      expect(stores.info).toEqual({
        kind: "pg",
        host: parsed.hostname,
        port: Number(parsed.port) || 5432,
        database: parsed.pathname.replace(/^\//, ""),
        schema: DEFAULT_PG_SCHEMA,
      });
      // The credentials discipline's live witness is the SHAPE, not a substring: the harness
      // URL's username ("postgres") and password ("asguard") both collide with legitimate
      // field values here — the database is literally named "postgres" and the schema
      // "asguard" — so `not.toContain(credential)` would be vacuous. The load-bearing pin is
      // the un-gated one above, whose URL uses credentials that appear nowhere else.
      expect(Object.keys(stores.info).sort()).toEqual(["database", "host", "kind", "port", "schema"]);
    } finally {
      await stores.close();
    }
  });
});
