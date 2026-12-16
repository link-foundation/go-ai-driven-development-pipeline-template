import { strict as assert } from "node:assert";
import { test } from "node:test";
import { verifyVersionCommit } from "./verify-version-commit.mjs";

test("rejects unexpected release ancestry, changes, tag targets and stale versions", () => {
  const valid = {
    HEAD: "generated",
    generated: "parent",
    "refs/tags/v1.2.3^{commit}": "generated",
    diff: "M\0pkg/mypackage/mypackage.go\0M\0CHANGELOG.md\0D\0.changeset/change.md\0",
    "generated:pkg/mypackage/mypackage.go": 'const Version = "1.2.3"',
    "generated:CHANGELOG.md": "## [1.2.3] - today",
  };
  const check = (overrides) => verifyVersionCommit("parent", "1.2.3", "v1.2.3", "changeset",
    (...args) => ({ ...valid, ...overrides })[args[0] === "diff" ? "diff" : args.at(-1)]);
  assert.equal(check({}), "generated");
  assert.throws(() => check({ generated: "other" }), /parent/);
  assert.throws(() => check({ "refs/tags/v1.2.3^{commit}": "parent" }), /tag mismatch/);
  assert.throws(() => check({ diff: valid.diff + "M\0go.mod\0" }), /Unexpected release change/);
  for (const key of ["generated:CHANGELOG.md", "generated:pkg/mypackage/mypackage.go"])
    assert.throws(() => check({ [key]: valid[key].replace("1.2.3", "1.2.2") }), /Stale/);
});
