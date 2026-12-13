import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCommand, decide } from "../../.claude/hooks/guard-commit-staging.mjs";

describe("classifyCommand", () => {
  const plain = (c: string) => classifyCommand(c);

  it("flags a bare commit as a plain commit", () => {
    expect(plain("git commit -m 'fix thing'")).toEqual({ isCommit: true, isPlainCommit: true });
    expect(plain("git commit -F msg.txt")).toEqual({ isCommit: true, isPlainCommit: true });
    expect(plain("git commit")).toEqual({ isCommit: true, isPlainCommit: true });
  });

  it("does NOT treat inline-staging commits as plain (can't judge pre-add state)", () => {
    expect(plain("git add -A && git commit -m x").isPlainCommit).toBe(false);
    expect(plain("git add src/a.ts; git commit -m x").isPlainCommit).toBe(false);
  });

  it("skips -a/--all/-am, --amend, --allow-empty", () => {
    expect(plain("git commit -am 'x'").isPlainCommit).toBe(false);
    expect(plain("git commit --all -m 'x'").isPlainCommit).toBe(false);
    expect(plain("git commit --amend --no-edit").isPlainCommit).toBe(false);
    expect(plain("git commit --allow-empty -m 'x'").isPlainCommit).toBe(false);
  });

  it("is not a commit for unrelated commands", () => {
    expect(plain("git status").isCommit).toBe(false);
    expect(plain("git push origin main").isCommit).toBe(false);
    expect(plain("echo hello world").isCommit).toBe(false);
    expect(plain("npm run build").isCommit).toBe(false);
  });

  it("detects a commit after a shell separator", () => {
    expect(plain("cd repo && git commit -m x")).toEqual({ isCommit: true, isPlainCommit: true });
  });

  it("is not fooled by another command's a-flag in a compound (#1)", () => {
    // `ls -la` must NOT make the plain commit look auto-staged.
    expect(plain("ls -la && git commit -m 'wip'")).toEqual({ isCommit: true, isPlainCommit: true });
  });

  it("is not fooled by 'git add' inside the commit MESSAGE (#2)", () => {
    expect(plain("git commit -m \"run git add first\"")).toEqual({
      isCommit: true,
      isPlainCommit: true,
    });
  });

  it("recognises `git -C <path> commit` (#3)", () => {
    expect(plain("git -C /path/to/repo commit -m x")).toEqual({
      isCommit: true,
      isPlainCommit: true,
    });
  });

  it("does NOT treat `git push origin commit-branch` as a commit (no false block)", () => {
    expect(plain("git push origin commit-branch").isCommit).toBe(false);
  });

  it("skips when a staging command runs earlier in a subshell chain", () => {
    expect(plain("(cd x && git add .) && git commit -m y").isPlainCommit).toBe(false);
  });

  it("does NOT flag `gh pr create` whose heredoc body merely mentions git commit", () => {
    // The dog-food bug: a PR body describing the hook contains "&& git commit".
    const cmd =
      "gh pr create --body-file - <<'EOF'\n" +
      "Adds a hook that denies a plain `git commit` with nothing staged.\n" +
      "It is segment-scoped so `ls -la && git commit` is handled.\n" +
      "EOF";
    expect(plain(cmd).isCommit).toBe(false);
  });

  it("still flags a real `git commit -F - <<EOF` (heredoc is the message, not a command)", () => {
    const cmd = "git commit -F - <<'EOF'\nfix: do thing\n\nmentions git add in the body\nEOF";
    expect(plain(cmd)).toEqual({ isCommit: true, isPlainCommit: true });
  });

  it("does NOT flag a non-git command that quotes 'git commit'", () => {
    expect(plain('echo "remember to git commit later"').isCommit).toBe(false);
  });
});

describe("decide", () => {
  const stateWith = (stagedCount: number, statusShort = "") => () => ({ stagedCount, statusShort });

  it("denies a plain commit with nothing staged", () => {
    const v = decide("git commit -m 'fix'", stateWith(0, " M src/a.ts\n M src/b.ts"));
    expect(v?.permissionDecision).toBe("deny");
    expect(v?.permissionDecisionReason).toContain("Nothing is staged");
    expect(v?.permissionDecisionReason).toContain("src/a.ts"); // shows the working tree
  });

  it("allows a plain commit that has staged changes", () => {
    expect(decide("git commit -m 'fix'", stateWith(3))).toBeNull();
  });

  it("denies an empty commit even when chained after an unrelated a-flagged command (#1)", () => {
    const v = decide("ls -la && git commit -m wip", stateWith(0));
    expect(v?.permissionDecision).toBe("deny");
  });

  it("allows (skips) an add && commit even when currently nothing is staged", () => {
    // The add hasn't run yet at PreToolUse time, so we must not judge it.
    expect(decide("git add -A && git commit -m x", stateWith(0))).toBeNull();
  });

  it("allows --allow-empty commits", () => {
    expect(decide("git commit --allow-empty -m x", stateWith(0))).toBeNull();
  });

  it("allows non-commit commands without consulting git state", () => {
    let called = false;
    const provider = () => {
      called = true;
      return { stagedCount: 0, statusShort: "" };
    };
    expect(decide("git status", provider)).toBeNull();
    expect(called).toBe(false);
  });

  it("fails open if reading git state throws (e.g. not a repo)", () => {
    const provider = () => {
      throw new Error("not a git repository");
    };
    expect(decide("git commit -m x", provider)).toBeNull();
  });
});

const SPAWN_CHILD_TIMEOUT_MS = 60_000;
const SPAWN_TEST_TIMEOUT_MS = 210_000;

describe("PowerShell commands", () => {
  it("classifies a here-string commit message as message text, not commands", () => {
    const cmd = "git commit -m @'\nfix: don't stage\n\ngit add happens later\n'@";
    expect(classifyCommand(cmd)).toEqual({ isCommit: true, isPlainCommit: true });
  });

  it("denies an empty commit run through the PowerShell tool entrypoint", () => {
    const hookPath = join(__dirname, "..", "..", ".claude", "hooks", "guard-commit-staging.mjs");
    const repo = mkdtempSync(join(tmpdir(), "buildmesh-staging-hook-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo, timeout: SPAWN_CHILD_TIMEOUT_MS });
      writeFileSync(join(repo, "a.ts"), "export {};\n");
      const env = { ...process.env };
      delete env.VITEST;
      const run = (toolName: string) =>
        spawnSync(process.execPath, [hookPath], {
          input: JSON.stringify({ tool_name: toolName, tool_input: { command: "git commit -m 'wip'" }, cwd: repo }),
          encoding: "utf8",
          env,
          timeout: SPAWN_CHILD_TIMEOUT_MS,
        });
      const powershell = run("PowerShell");
      expect(powershell.error, "hook spawn timed out or failed to start").toBeUndefined();
      expect(powershell.status).toBe(0);
      expect(JSON.parse(powershell.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
      const read = run("Read");
      expect(read.error, "hook spawn timed out or failed to start").toBeUndefined();
      expect(read.stdout).toBe("");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }, SPAWN_TEST_TIMEOUT_MS);
});
