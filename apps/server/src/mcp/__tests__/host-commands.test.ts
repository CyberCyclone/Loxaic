import { describe, expect, it } from "vitest";
import { catalogChildSecrets, McpAdminRequiredError, runsHostCommand, stdioPolicy } from "../host-commands.ts";

describe("which servers run a command on the host", () => {
  const custom = { transport: "stdio", builtinKey: null };
  const catalog = { transport: "stdio", builtinKey: "brave" };
  const http = { transport: "http", builtinKey: null };

  it("is only a custom stdio server", () => {
    expect(runsHostCommand(custom)).toBe(true);
    expect(runsHostCommand(catalog)).toBe(false);
    expect(runsHostCommand(http)).toBe(false);
  });

  it("needs an admin owner for that, and nothing else does", () => {
    expect(stdioPolicy(custom, false)).toBe("admin_required");
    expect(stdioPolicy(custom, true)).toBe("allowed");
    expect(stdioPolicy(catalog, false)).toBe("allowed");
    expect(stdioPolicy(http, false)).toBe("allowed");
  });

  it("names the server and the reason when it refuses", () => {
    const err = new McpAdminRequiredError("Shell");
    expect(err.message).toContain('"Shell"');
    expect(err.message).toContain("only an administrator can allow");
    expect(err.code).toBe("admin_required");
  });
});

describe("a catalog server's secrets", () => {
  it("are only the ones its entry declares", () => {
    const secrets = { BRAVE_API_KEY: "k", NODE_OPTIONS: "--import=x", LD_PRELOAD: "/x.so" };
    expect(catalogChildSecrets(secrets, [{ env: "BRAVE_API_KEY" }])).toEqual({ BRAVE_API_KEY: "k" });
    expect(catalogChildSecrets(secrets, [])).toEqual({});
  });
});
