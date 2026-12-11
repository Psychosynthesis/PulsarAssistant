import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeToolCall, executeTool, TOOL_DEFINITIONS } from "../lib/builtin/tools.js";

function makeContext(cwd) {
  return {
    cwd,
    sessionId: "test-session",
    signal: new AbortController().signal,
    policy: { allowCommands: false },
    host: {},
  };
}

function makeRepository(root) {
  const gitDir = path.join(root, ".git");
  fs.mkdirSync(path.join(gitDir, "objects"), { recursive: true });
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(path.join(gitDir, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n");
}

const args = (cwd, command = "rev-parse --show-toplevel") => JSON.stringify({ command, ...(cwd === undefined ? {} : { cwd }) });

test("git cwd selects a nested repository and defaults to the project root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-cwd-"));
  const repoA = path.join(root, "repo-a");
  const repoB = path.join(root, "repo-b");
  makeRepository(repoA);
  makeRepository(repoB);
  const ctx = makeContext(root);
  try {
    for (const [cwd, expected] of [["repo-a", repoA], [repoB, repoB]]) {
      const result = await executeTool(ctx, "git", args(cwd));
      assert.match(result.output, /^exit 0\n/);
      const reported = result.output.split("\n")[1];
      assert.equal(fs.realpathSync(reported), fs.realpathSync(expected));
    }
    const rootResult = await executeTool(ctx, "git", args(undefined));
    assert.doesNotMatch(rootResult.output, /^exit 0\n/);

    const meta = describeToolCall("git", args("repo-a", "add file.txt"), ctx);
    assert.equal(meta.needsPermission, true);
    assert.equal(meta.rawInput.cwd, repoA);
    assert.ok(meta.title.includes("repo-a"));
    assert.equal(describeToolCall("git", args(undefined, "status"), ctx).rawInput.cwd, root);
    const schema = TOOL_DEFINITIONS.find((tool) => tool.function.name === "git").function.parameters;
    assert.equal(schema.properties.cwd.type, "string");
    assert.ok(!schema.required.includes("cwd"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("git cwd rejects traversal, invalid types, and -C", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-cwd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-outside-"));
  const ctx = makeContext(root);
  try {
    for (const cwd of [path.join("..", path.basename(outside)), "", null, 123]) {
      assert.throws(() => describeToolCall("git", args(cwd, "status"), ctx));
      await assert.rejects(executeTool(ctx, "git", args(cwd, "status")));
    }
    assert.throws(() => describeToolCall("git", args(".", "-C repo status"), ctx), /-C.*not allowed/);
    await assert.rejects(executeTool(ctx, "git", args(".", "-C repo status")), /-C.*not allowed/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("git cwd never uses an absolute outside path", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-cwd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-outside-"));
  const ctx = makeContext(root);
  try {
    makeRepository(outside);
    if (process.platform === "win32") {
      assert.throws(() => describeToolCall("git", args(outside), ctx), /outside the project/i);
      await assert.rejects(executeTool(ctx, "git", args(outside)), /outside the project/i);
    } else {
      // POSIX paths outside the root are interpreted as project-relative.
      const inside = path.join(root, outside.slice(path.parse(outside).root.length));
      makeRepository(inside);
      assert.equal(describeToolCall("git", args(outside), ctx).rawInput.cwd, inside);
      const result = await executeTool(ctx, "git", args(outside));
      assert.match(result.output, /^exit 0\n/);
      assert.equal(fs.realpathSync(result.output.split("\n")[1]), fs.realpathSync(inside));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("git cwd rejects a symlink to an outside directory", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-cwd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "pulsar-git-outside-"));
  const link = path.join(root, "outside-link");
  try {
    try {
      fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) {
        t.skip("Directory links are not supported in this environment");
        return;
      }
      throw error;
    }
    const ctx = makeContext(root);
    assert.throws(() => describeToolCall("git", args("outside-link", "status"), ctx), /outside the project/i);
    await assert.rejects(executeTool(ctx, "git", args("outside-link", "status")), /outside the project/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
