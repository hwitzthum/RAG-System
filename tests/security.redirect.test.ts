import assert from "node:assert/strict";
import test from "node:test";
import { safeRedirectPath } from "../lib/security/redirect";

test("safeRedirectPath keeps paths on this origin unchanged", () => {
  for (const path of ["/", "/admin", "/admin?tab=users&page=2", "/#top", "/?u=https://example.com/a"]) {
    assert.equal(safeRedirectPath(path), path);
  }
});

test("safeRedirectPath rejects targets that leave this origin", () => {
  for (const target of [
    "//evil.example",
    "/\\evil.example",
    "/\\/evil.example",
    "/\t/evil.example",
    "/\n/evil.example",
    "/.//evil.example",
    "/a/..//evil.example",
    "https://evil.example",
    "javascript:alert(1)",
    "\\\\evil.example",
    "//",
    "",
    null,
    undefined,
  ]) {
    assert.equal(safeRedirectPath(target), "/", JSON.stringify(target));
  }
});

test("safeRedirectPath returns the given fallback", () => {
  assert.equal(safeRedirectPath("/\\evil.example", "/login"), "/login");
});
