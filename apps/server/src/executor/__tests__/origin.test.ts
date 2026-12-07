import { describe, expect, it } from "vitest";
import { repoOfOrigin, sameRepo } from "../origin.ts";

/**
 * Which repository a clone's origin names: what decides whether a folder on a
 * machine is offered as "already here", and whether the server accepts it.
 */
describe("repoOfOrigin", () => {
  it.each([
    ["https://github.com/octo/real.git", "octo/real"],
    ["https://github.com/octo/real", "octo/real"],
    ["https://github.com/octo/real/", "octo/real"],
    ["https://x-access-token:abc@github.com/octo/real.git", "octo/real"],
    ["HTTPS://GitHub.com/Octo/Real.git", "Octo/Real"],
    ["git@github.com:octo/real.git", "octo/real"],
    ["git@github.com:octo/real", "octo/real"],
    ["ssh://git@github.com/octo/real.git", "octo/real"],
    ["ssh://git@github.com:22/octo/real.git", "octo/real"],
    ["  https://github.com/octo/real.git\n", "octo/real"],
    ["https://github.com/octo/real.js.git", "octo/real.js"],
  ])("reads %s as %s", (origin, repo) => {
    expect(repoOfOrigin(origin)).toBe(repo);
  });

  it.each([
    "https://gitlab.com/octo/real.git",
    "https://github.com.evil.example/octo/real.git",
    "https://evil.example/github.com/octo/real.git",
    "git@gitlab.com:octo/real.git",
    "https://github.com/octo/real/tree/main",
    "https://github.com/octo",
    "/home/casey/real.git",
    "C:/repos/real.git",
    "",
  ])("names no GitHub repository for %s", (origin) => {
    expect(repoOfOrigin(origin)).toBeNull();
  });

  it("reads another host when told to", () => {
    expect(repoOfOrigin("https://github.example/octo/real.git", "github.example")).toBe("octo/real");
    expect(repoOfOrigin("https://githubXexample/octo/real.git", "github.example")).toBeNull();
  });
});

describe("sameRepo", () => {
  it("ignores case, as GitHub does, and nothing else", () => {
    expect(sameRepo("Octo/Real", "octo/real")).toBe(true);
    expect(sameRepo("octo/real", "octo/real2")).toBe(false);
  });
});
