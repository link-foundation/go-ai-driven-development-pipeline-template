import { execFileSync } from "node:child_process";
import { git } from "./git-comparison.mjs";

const source = "pkg/mypackage/mypackage.go";

export function verifyVersionCommit(parent, version, tag, mode, read = git) {
  const sha = read("rev-parse", "HEAD").trim();
  if (read("show", "-s", "--format=%P", sha).trim() !== parent)
    throw new Error("Unexpected release parent");
  if (tag !== `v${version}` || read("rev-parse", `refs/tags/${tag}^{commit}`).trim() !== sha)
    throw new Error("Release tag mismatch");

  const changes = read("diff", "--no-renames", "--name-status", "-z", parent, sha).split("\0");
  const required = new Set([source, "CHANGELOG.md"]);
  for (let i = 0; i < changes.length - 1; i += 2) {
    const status = changes[i];
    const path = changes[i + 1];
    if (status === "M" && required.delete(path)) continue;
    if (path === "CHANGELOG.md" && status === "A" && required.delete(path)) continue;
    if (mode === "changeset" && status === "D" && /^\.changeset\/(?!README\.md$)[^/]+\.md$/.test(path)) continue;
    throw new Error(`Unexpected release change: ${path}`);
  }
  const go = read("show", `${sha}:${source}`);
  const notes = read("show", `${sha}:CHANGELOG.md`);
  if (required.size || go.match(/^const Version = "([^"]+)"$/m)?.[1] !== version ||
      notes.match(/^## \[([^\]]+)\] - /m)?.[1] !== version)
    throw new Error("Stale release metadata");
  return sha;
}

export function testVersionCommit(parent, version, tag, mode) {
  const sha = verifyVersionCommit(parent, version, tag, mode);
  console.log(`Release parent: ${parent}\nGenerated commit: ${sha}`);
  if (git("status", "--porcelain")) throw new Error("Dirty release checkout");
  execFileSync("go", ["test", "-race", "./..."], { stdio: "inherit" });
  if (verifyVersionCommit(parent, version, tag, mode) !== sha)
    throw new Error("Release changed during tests");
  return sha;
}
