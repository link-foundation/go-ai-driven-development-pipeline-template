import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { describe, test } from "node:test";

const WORKFLOW_DIRECTORY = ".github/workflows";
const RELEASE_WORKFLOW = `${WORKFLOW_DIRECTORY}/release.yml`;
const AUDIT_WORKFLOW = `${WORKFLOW_DIRECTORY}/dependency-audit.yml`;

function readWorkflow(path = RELEASE_WORKFLOW) {
  return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
}

function workflowPaths() {
  return readdirSync(WORKFLOW_DIRECTORY)
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => `${WORKFLOW_DIRECTORY}/${file}`);
}

function jobNames(workflow) {
  return [...workflow.slice(workflow.indexOf("\njobs:"))
    .matchAll(/^  ([a-zA-Z0-9_-]+):[ \t]*$/gm)]
    .map((match) => match[1]);
}

function jobBlock(workflow, name) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.notEqual(start, -1, `missing job ${name}`);
  const relativeEnd = lines
    .slice(start + 1)
    .findIndex((line) => /^  [a-zA-Z0-9_-]+:\s*$/.test(line));
  const end = relativeEnd === -1 ? lines.length : start + 1 + relativeEnd;
  return lines.slice(start, end).join("\n");
}

function runScripts(workflow) {
  const lines = workflow.split("\n");
  const scripts = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const block = line.match(/^(\s*)run:\s*[|>][-+]?\s*$/);
    if (block) {
      const keyIndent = block[1].length;
      const body = [];
      for (index += 1; index < lines.length; index += 1) {
        const bodyLine = lines[index];
        if (bodyLine.trim() && bodyLine.match(/^\s*/)[0].length <= keyIndent) {
          index -= 1;
          break;
        }
        body.push(bodyLine);
      }
      scripts.push(body.join("\n"));
      continue;
    }

    const inline = line.match(/^\s*run:\s+(.+)$/);
    if (inline) scripts.push(inline[1]);
  }

  return scripts;
}

describe("release workflow policy", () => {
  const workflow = readWorkflow();

  test("keeps cancellation away from release writers", () => {
    assert.doesNotMatch(workflow, /^concurrency:/m);
    for (const name of ["auto-release", "instant-release", "changeset-release"]) {
      const job = jobBlock(workflow, name);
      assert.match(job, /group: main-writer-\$\{\{ github\.repository \}\}-main/);
      assert.match(job, /cancel-in-progress: false/);
      assert.match(job, /queue: max/);
    }
  });

  test("bounds every workflow job with an explicit job-level timeout", () => {
    for (const path of workflowPaths()) {
      const source = readWorkflow(path);
      const jobs = jobNames(source);
      assert.ok(jobs.length, `${path} has no jobs`);
      for (const name of jobs) {
        const job = jobBlock(source, name);
        const reusable = job.match(/^    uses: \.\/(\.github\/workflows\/[^\s]+)$/m);
        // A reusable workflow caller cannot set a timeout. Its jobs are checked separately.
        if (reusable) {
          assert.ok(workflowPaths().includes(reusable[1]), `${path}: ${name} must call a checked workflow`);
          continue;
        }
        const timeout = job.match(/^    timeout-minutes: ([1-9]\d*)$/m);
        assert.ok(timeout, `${path}: ${name} needs an explicit job timeout`);
        assert.ok(Number(timeout[1]) < 360, `${path}: ${name} timeout is too long`);
      }
    }
  });

  test("runs required checks on dispatch despite intentionally skipped detection", () => {
    assert.match(jobBlock(workflow, "detect-changes"), /if: github\.event_name != 'workflow_dispatch'/);
    for (const name of ["lint", "test"]) {
      const job = jobBlock(workflow, name);
      assert.match(job, /^    needs: \[detect-changes(?:, changeset-check)?\]$/m);
      assert.match(job, /!cancelled\(\) &&\s+\(needs\.detect-changes\.result == 'success' \|\|\s+\(github\.event_name == 'workflow_dispatch' && needs\.detect-changes\.result == 'skipped'\)\) &&/);
    }
  });

  test("gates build and publication on successful direct prerequisites", () => {
    const build = jobBlock(workflow, "build");
    assert.match(build, /^    needs: \[lint, test\]$/m);
    assert.match(build, /!cancelled\(\) &&\s+needs\.lint\.result == 'success' && needs\.test\.result == 'success'/);

    const prerequisites = /needs\.lint\.result == 'success' && needs\.test\.result == 'success' && needs\.build\.result == 'success'/;
    for (const mode of ["auto", "instant", "changeset"]) {
      const job = jobBlock(workflow, `${mode}-release`);
      assert.match(job, /^    needs: \[lint, test, build, dependency-audit\]$/m);
      const condition = job.match(/^    if: \|\n((?:^      .+\n)+)/m)?.[1] ?? "";
      assert.match(condition, /!cancelled\(\) &&/);
      assert.match(condition, prerequisites);
      if (mode === "auto") {
        assert.match(condition, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
      } else {
        assert.ok(condition.includes(`github.event_name == 'workflow_dispatch' && inputs.release_mode == '${mode}' &&`));
        assert.match(job, /name: Require a release commit\n +if: steps\.version\.outputs\.version_committed != 'true'\n +run: \|\n +echo .+\n +exit 1/);
        assert.ok(job.indexOf("name: Require a release commit") < job.indexOf("name: Verify module availability"));
      }
    }
  });

  test("requires successful audit results for every release mode", () => {
    const auditCondition = "needs.dependency-audit.result == 'success'";
    for (const name of ["auto-release", "instant-release", "changeset-release"]) {
      const job = jobBlock(workflow, name);
      const condition = job.match(/^    if: \|\n((?:^      .+\n)+)/m)?.[1] ?? "";
      const clauses = condition.trim().split(/\s*&&\s*/);
      const otherClauses = {
        "!cancelled()": true,
        "github.event_name == 'push'": name === "auto-release",
        "github.ref == 'refs/heads/main'": true,
        "github.event_name == 'workflow_dispatch'": name !== "auto-release",
        "inputs.release_mode == 'instant'": name === "instant-release",
        "inputs.release_mode == 'changeset'": name === "changeset-release",
        "needs.lint.result == 'success'": true,
        "needs.test.result == 'success'": true,
        "needs.build.result == 'success'": true,
      };
      for (const result of ["success", "failure", "skipped", "cancelled"]) {
        const mocked = { ...otherClauses, [auditCondition]: result === "success" };
        assert.ok(clauses.every((clause) => Object.hasOwn(mocked, clause)), `${name}: unexpected condition`);
        assert.equal(clauses.every((clause) => mocked[clause]), result === "success", `${name}: audit ${result}`);
      }
    }
  });

  test("runs the same read-only Go audit on the event SHA and on a schedule", () => {
    const caller = jobBlock(workflow, "dependency-audit");
    const audit = readWorkflow(AUDIT_WORKFLOW);
    assert.match(caller, /^    uses: \.\/\.github\/workflows\/dependency-audit\.yml$/m);
    assert.doesNotMatch(caller, /needs:|if:|secrets:|continue-on-error:/);
    for (const name of ["lint", "test", "build"])
      assert.doesNotMatch(jobBlock(workflow, name), /dependency-audit/);
    assert.match(audit, /^on:\n  workflow_call:\n(?:.*\n)*?  schedule:\n    - cron: '.+'$/m);
    assert.match(audit, /^permissions:\n  contents: read$/m);
    assert.doesNotMatch(audit, /: write|continue-on-error:/);
    assert.match(audit, /ref: \$\{\{ github\.sha \}\}\n +persist-credentials: false/);
    assert.match(audit, /GOFLAGS: -mod=readonly/);
    assert.match(audit, /go install golang\.org\/x\/vuln\/cmd\/govulncheck@v\d+\.\d+\.\d+/);
    assert.match(audit, /run: govulncheck \.\/\.\.\./);
  });

  test("grants write permission only to release writers", () => {
    const beforeJobs = workflow.slice(0, workflow.indexOf("\njobs:"));
    assert.match(beforeJobs, /permissions:\n  contents: read/);
    assert.doesNotMatch(beforeJobs, /contents: write|pull-requests: write/);

    for (const name of ["auto-release", "instant-release", "changeset-release"]) {
      const job = jobBlock(workflow, name);
      assert.match(job, /permissions:\n      contents: write/);
    }
  });

  test("makes Codecov behavior explicit and deterministic", () => {
    const testJob = jobBlock(workflow, "test");
    assert.match(testJob, /CODECOV_TOKEN: \$\{\{ secrets\.CODECOV_TOKEN \}\}/);
    assert.match(testJob, /codecov\/codecov-action@[0-9a-f]{40} # v7/);
    assert.match(testJob, /token: \$\{\{ env\.CODECOV_TOKEN \}\}/);
    assert.match(testJob, /disable_search: true/);
    assert.match(testJob, /fail_ci_if_error: true/);
    assert.doesNotMatch(testJob, /continue-on-error:/);
    assert.match(testJob, /CODECOV_TOKEN is not configured/);
  });

  test("passes every expression to shell scripts through the environment", () => {
    for (const path of workflowPaths()) {
      for (const script of runScripts(readWorkflow(path))) {
        assert.doesNotMatch(
          script,
          /\$\{\{/,
          `${path} interpolates an expression directly into a run block`
        );
      }
    }
  });

  test("quotes every GITHUB_OUTPUT redirection", () => {
    for (const script of runScripts(workflow)) {
      assert.doesNotMatch(script, />>\s+\$GITHUB_OUTPUT\b/);
    }
  });

  test("verifies every published version before creating its release", () => {
    for (const name of ["auto-release", "instant-release", "changeset-release"]) {
      const job = jobBlock(workflow, name);
      const verify = job.indexOf("name: Verify module availability");
      const announce = job.indexOf("name: Create GitHub Release");
      assert.ok(verify >= 0, `${name} does not verify module availability`);
      assert.ok(announce > verify, `${name} announces before verification`);
    }
  });
  test("recovers a tagged release after its changesets have been consumed", () => {
    const job = jobBlock(workflow, "auto-release");
    const audit = readWorkflow(AUDIT_WORKFLOW);
    assert.match(audit, /run: bun scripts\/check-release-needed\.mjs/);
    assert.match(audit, /git switch --detach "\$tag_sha"\n +govulncheck \.\/\.\.\.\n +echo "tag_sha=\$tag_sha"/);
    assert.match(job, /name: Verify audited recovery tag/);
    assert.match(
      job,
      /needs\.dependency-audit\.outputs\.recovery_sha != ''/
    );
    assert.match(job, /git rev-parse --verify "refs\/tags\/\$TAG\^\{commit\}"/);
    assert.match(job, /if \[\[ "\$tag_sha" != "\$AUDITED_SHA" \]\]; then/);
    assert.ok(job.indexOf("name: Verify audited recovery tag") < job.indexOf("name: Verify module availability"));
    for (const step of [
      "Verify module availability",
      "Create GitHub Release",
    ]) {
      const block = job
        .slice(job.indexOf(`name: ${step}`))
        .split(/\n      - name:/)[0];
      assert.match(block, /steps\.recovery\.outcome == 'success'/);
      assert.doesNotMatch(block, /has_changesets/);
    }
  });

  test("ends with a status gate that explains every failure", () => {
    const job = jobBlock(workflow, "pipeline-status");
    const jobs = jobNames(workflow).filter((name) => name !== "pipeline-status");
    for (const name of jobs)
      assert.match(job, new RegExp(`\\b${name},`), `gate does not need ${name}`);
    assert.match(job, /if: always\(\)/);
    assert.match(job, /permissions:\n      actions: read\n      checks: read\n      contents: read/);
    assert.match(job, /NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/);
    assert.match(job, /RELEASE_MODE: \$\{\{ inputs\.release_mode \}\}/);
    assert.match(job, /run: bun scripts\/ci\/check-pipeline-status\.mjs/);
  });

  test("does not require changesets from Dependabot pin bumps", () => {
    const job = jobBlock(workflow, "changeset-check");
    assert.match(
      job,
      /github\.event\.pull_request\.user\.login != 'dependabot\[bot\]'/
    );
  });

  test("pins hosted runners and tool versions", () => {
    for (const path of workflowPaths()) {
      const source = readWorkflow(path);
      assert.doesNotMatch(source, /(?:ubuntu|macos|windows)-latest/);
      assert.doesNotMatch(source, /(?:bun-version|go-version):\s*['"]?latest/);
      assert.doesNotMatch(
        source,
        /uses: actions\/(?:checkout|setup-go)@v[45]\b/
      );
    }
  });

  test("all Bun installs retry once with identical uncached inputs", () => {
    let count = 0;
    for (const path of workflowPaths()) {
      const source = readWorkflow(path);
      assert.ok(!source.includes("oven-sh/setup-bun"));
      for (const [step] of source.matchAll(/uses: [.]+\/\.github\/actions\/setup-bun-verified\n(?:^ {8,}.*\n)*/gm)) {
        count++;
        assert.match(step, /^          no-cache: true$/m);
        assert.match(step, /^          bun-version: '1.4.5'$/m);
      }
    }
    assert.equal(count, 10);
    const action = Bun.YAML.parse(readWorkflow(".github/actions/setup-bun-verified/action.yml"));
    const [first, delay, retry, verify] = action.runs.steps;
    assert.equal(first["continue-on-error"], true);
    assert.ok(!retry["continue-on-error"]);
    assert.equal(first.uses, retry.uses);
    assert.deepEqual(first.with, retry.with);
    assert.equal(delay.run, "sleep 5");
    assert.equal(delay.if, "steps.first.outputs.bun-path == ''");
    assert.equal(retry.if, delay.if);
    for (const [path, version, status] of [
      ["", Bun.version, 1],
      [process.execPath, "0.0.0", 1],
      [process.execPath, Bun.version, 0],
    ]) {
      const result = Bun.spawnSync(["bash", "-c", verify.run], {
        env: { ...process.env, BUN_PATH: path, EXPECTED: version },
      });
      assert.equal(result.exitCode, status);
    }
  });
});

describe("infrastructure failure policy", () => {
  const rerun = readWorkflow(`${WORKFLOW_DIRECTORY}/rerun-unacquired.yml`);

  test("reruns only failed same-repository CI/CD runs", () => {
    const release = readWorkflow();
    const name = release.match(/^name: (.+)$/m)[1];
    assert.match(rerun, new RegExp(`workflows: \\['${name.replace(/[/]/g, "\\/")}'\\]`));
    assert.match(rerun, /types: \[completed\]/);
    assert.match(rerun, /github\.event\.workflow_run\.conclusion == 'failure'/);
    assert.match(
      rerun,
      /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/
    );
    assert.match(rerun, /run: >-\n\s+bun scripts\/ci\/rerun-unacquired\.mjs/);
  });

  test("never runs code from the triggering run and holds minimal permissions", () => {
    assert.match(rerun, /^permissions:\n  contents: read$/m);
    assert.match(rerun, /actions: write\n      checks: read\n      contents: read/);
    assert.match(rerun, /persist-credentials: false/);
    assert.doesNotMatch(rerun, /ref:|head_sha|head_branch|pull_requests/);
    assert.match(rerun, /timeout-minutes: 5/);
  });
});

describe("Dependabot policy", () => {
  test("proposes weekly grouped bumps for pinned actions", () => {
    const config = readFileSync(".github/dependabot.yml", "utf8");
    assert.match(config, /package-ecosystem: github-actions\n    directory: \//);
    assert.match(config, /interval: weekly/);
    assert.match(config, /cooldown:\n      default-days: 7/);
    assert.match(config, /patterns: \['\*'\]/);
  });
});
