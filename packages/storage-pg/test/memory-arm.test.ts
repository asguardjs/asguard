// The memory arm of the store contract. `createMemoryStores` (core's reference implementation)
// is registered against the same cases the pg arms run, so this file is the proof that the
// contract suite is GREEN WITH NO DATABASE — no ASGUARD_PG_TEST_URL, no harness, no pool.
//
// Each `make` builds a fresh bundle, which is all the isolation the suite needs: the cases
// key their writes so they never collide (see contract-suite.ts).
import { createMemoryStores } from "@triptip-org/asguard-core";
import { defineAnchorFilterContract, defineStoreContract } from "./contract-suite";

defineStoreContract("memory", async () => createMemoryStores());

defineAnchorFilterContract("memory", async (filter) =>
  createMemoryStores({ anchorFilter: filter }),
);
