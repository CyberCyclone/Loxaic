import { cpSync } from "node:fs";
import { defineConfig } from "tsup";

export default defineConfig({
  // Two entries, one process each: the server, and the local executor the
  // desktop app spawns on the user's own machine (src/executor/main.ts). The
  // executor is built from this package because it reuses the host sandbox
  // provider, but it is a separate program — it never imports the database,
  // settings, or the server entry, and executor/__tests__/isolation.test.ts
  // fails the build if that ever changes.
  //
  // A third, `reset-password`, is the password-reset CLI (src/cli/): it shares
  // src/auth/password-reset.ts with the admin route and needs only
  // DATABASE_URL, so like the executor it never imports the server entry.
  //
  // A fourth, `node`, is a device node (#371): a desktop in client mode that
  // runs models of its own and offers them to its host. It reuses the llama/
  // module and the database, but never the server entry, its routes (other
  // than the local-model admin ones) or its sockets — node/__tests__/
  // isolation.test.ts enforces that.
  entry: {
    index: "src/index.ts",
    executor: "src/executor/main.ts",
    "reset-password": "src/cli/reset-password.ts",
    node: "src/node/main.ts",
  },
  format: ["esm"],
  clean: true,
  // The oldest Node that runs this output: the Docker image's node:22
  // (infra/docker/server.Dockerfile). The packaged desktop runs it under
  // Electron's Node (ELECTRON_RUN_AS_NODE), Node 24 in Electron 44.
  target: "node22",
  // Workspace packages ship raw TS with no build step; bundle them so dist
  // runs on any Node without native TS support. Real npm deps stay external —
  // drizzle-orm/postgres must therefore be direct deps of this package so the
  // bundled output can resolve them as bare specifiers.
  noExternal: [/^@loxaic\//],
  // The location tool's town list (src/geo/cities.ts looks for it at
  // dist/geo-data): data, not code, so it is copied rather than bundled.
  onSuccess: async () => {
    cpSync("src/geo/data", "dist/geo-data", { recursive: true });
  },
});
