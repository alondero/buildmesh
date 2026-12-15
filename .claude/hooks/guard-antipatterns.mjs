#!/usr/bin/env node
// PreToolUse guard: blocks edits that introduce catastrophic anti-patterns.
// See CLAUDE.md "Hard rules". Per-line escape hatches: `// allow-dispose`,
// `// allow-wsl-path`, `// allow-bare-rounded`, `# allow-native-condition`.
// Reads the Claude Code hook payload from stdin. Exit 2 + stderr = block the tool call.
// Fails open (exit 0) on any parse error so it can never wedge all edits.
//
// Pure helpers are exported for unit tests (tests/unit/guard-antipatterns.test.ts);
// main() only runs when this file is executed directly as a hook.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

function readStdin() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export function collectNewText(input) {
  // Returns the text the edit is trying to introduce, across Edit/Write/MultiEdit.
  if (typeof input?.content === "string") return input.content;
  if (typeof input?.new_string === "string") return input.new_string;
  if (Array.isArray(input?.edits)) {
    return input.edits.map((e) => e?.new_string ?? "").join("\n");
  }
  return "";
}

const RULES = [
  {
    id: "terminal-dispose",
    appliesTo: (path) => /Terminal/.test(path) && /\.tsx?$/.test(path),
    pattern: /\.dispose\s*\(/,
    allow: "allow-dispose",
    message:
      "Calling .dispose() on an xterm.js terminal causes permanent terminal blanking. " +
      "TerminalManager is a singleton whose instances must survive React remounts. " +
      "Only dispose when the agent node is actually deleted or archived — if so, add `// allow-dispose` on that line.",
  },
  {
    id: "wsl-path-outside-env",
    appliesTo: (path) => /\.rs$/.test(path) && !/(^|\/)src-tauri\/src\/env\//.test(path),
    pattern: /\\+wsl\$/,
    allow: "allow-wsl-path",
    message:
      "WSL UNC paths (\\\\wsl$\\...) must only be constructed inside src-tauri/src/env/. " +
      "Route path conversion through env::to_host_path instead of hand-building paths here — " +
      "if this really is the right place, add `// allow-wsl-path` on that line.",
  },
  {
    // Issue #733 — bare `rounded` (Tailwind's default 0.25rem) reads from a
    // different token than `rounded-md` (`--radius-md`). They render at the
    // same 4px today, but if `--radius-md` is ever retuned bare `rounded`
    // won't follow. Always reach for the explicit size (rounded-md, rounded-sm,
    // rounded-lg, rounded-full, etc.) so the value is token-bound.
    //
    // The negative lookahead excludes `rounded-full`/`-sm`/`-md`/`-lg`/`-xl`/
    // `-2xl`/`-3xl`/`-none`/`-pill` so legitimate sizes aren't flagged.
    id: "bare-rounded-in-component",
    appliesTo: (path) =>
      /(^|\/)src\/components\//.test(path) && /\.(tsx?|jsx?)$/.test(path),
    pattern: /\brounded\b(?![-])/,
    allow: "allow-bare-rounded",
    message:
      "Bare `rounded` in src/components bypasses the `--radius-md` token — it " +
      "renders 4px today but won't follow a future `--radius-md` retune. Use " +
      "`rounded-md` for control elements, or `rounded-sm`/`-lg`/`-full` for " +
      "intentionally distinct sizes. Bare `rounded` is allowed only on " +
      "intentionally smallest-radius decorative chips/status dots — add " +
      "`{/* allow-bare-rounded */}` on that line if this is one of them.",
  },
  {
    // Bare directional `rounded-r` / `rounded-l` / `rounded-t` / `rounded-b`
    // and their corner variants are the same token-system bug as bare
    // `rounded` — they need a size suffix (e.g. `rounded-r-md`) or an
    // arbitrary value (`rounded-r-[6px]`). The negative lookahead
    // excludes both forms.
    id: "bare-rounded-directional-in-component",
    appliesTo: (path) =>
      /(^|\/)src\/components\//.test(path) && /\.(tsx?|jsx?)$/.test(path),
    pattern:
      /\brounded-(r|l|t|b|tl|tr|bl|br)\b(?![-](?:sm|md|lg|xl|2xl|3xl|none|pill|full)\b|-\[)/,
    allow: "allow-bare-rounded",
    message:
      "Bare directional `rounded-r` / `-l` / `-t` / `-b` / `-tl` / `-tr` / " +
      "`-bl` / `-br` in src/components bypasses the `--radius-md` token. Use " +
      "`rounded-r-md` (etc.) or `rounded-r-[6px]` (arbitrary value) so the " +
      "radius is explicit. Add `{/* allow-bare-rounded */}` if this is " +
      "intentionally smallest-radius.",
  },
  {
    // Issue #1982 — PowerShell evaluates a command's OUTPUT, not its exit code,
    // so a silent native command used as a bare condition is always false.
    // `git merge-base --is-ancestor` prints nothing on success, which makes the
    // condition the empty string and sends every call down the `else` branch:
    // the check can never report success whatever the real state, and it fails
    // silently. Same trap for `git diff --quiet`, `gh`, `cargo`.
    //
    // Narrow on purpose. The condition must BE the command call, so an
    // explicit comparison does not match: in `if ((git status --porcelain)
    // .Length -gt 0)` the `.Length` follows the call, and `@(git ls-files)
    // .Count` starts with `@`. Cmdlets that return a value (`Test-Path`) never
    // match, and neither does the correct `$LASTEXITCODE` form.
    //
    // The terminator must accept more than `{` on the same line. PowerShell
    // conventionally puts the Allman brace on the next line and allows a
    // trailing comment; `elseif` and the idiomatic `-not` are standard control
    // flow. Requiring `)` or `{` immediately after the call missed all four and
    // let the trap through, which is worse than no rule: it reads as coverage.
    // Scoped to `.ps1` so the wrong form quoted in docs/agents/engineering.md to
    // teach this rule is not itself flagged.
    //
    // Known limits (documented, not silently absent): a condition split across
    // several lines is not seen, `$ok = git …` followed by `if ($ok)` loses the
    // exit code, and a native call in a *later* clause of a compound condition
    // (`if ($dirty -or (git diff --quiet))`) is not reached — matching it would
    // need arbitrary text before the command and would flag legitimate
    // comparisons like `if ($env:PATH -like "*git *")`. All need $LASTEXITCODE.
    id: "powershell-if-native-command",
    appliesTo: (path) => /\.ps1$/i.test(path),
    pattern:
      /\b(?:if|elseif|while|until)\s*\(\s*(?:!|-not\b)?\s*\(?\s*(?:git|gh|cargo|rustc|npm|npx|pnpm|yarn|node|dotnet|python3?)\s+[^()]*\)\s*(?:[){]|#|\r?$|-(?:and|or|xor|not)\b)/i,
    allow: "allow-native-condition",
    message:
      "PowerShell tests a command's OUTPUT, not its exit code, so a silent " +
      "native command (`git merge-base --is-ancestor`, `git diff --quiet`, " +
      "`gh`, `cargo`) as a bare condition is always false and fails silently. " +
      "Run the command, then branch on `$LASTEXITCODE -eq 0`, or compare its " +
      "output explicitly. See docs/agents/engineering.md, " +
      "'Verifying a push or merge'. If the command really does emit the value " +
      "being tested, add `# allow-native-condition` on that line.",
  },
];

export function checkContentViolations(filePath, newText) {
  // Returns an array of violation messages for the content-pattern rules.
  const normPath = filePath.replace(/\\/g, "/");
  const lines = newText.split("\n");
  const violations = [];
  for (const rule of RULES) {
    if (!rule.appliesTo(normPath)) continue;
    for (const line of lines) {
      if (rule.pattern.test(line) && !line.includes(rule.allow)) {
        violations.push(`[${rule.id}] ${rule.message}`);
        break; // one report per rule is enough
      }
    }
  }
  return violations;
}

export function checkWorktreeEscape(filePath, cwd) {
  // Catches the #1 recurring Windows trap: a session running inside a git worktree
  // (…/.worktrees/<name>/ or the legacy layout) editing an ABSOLUTE path in the main
  // checkout instead. The edit silently goes to the wrong branch and `cargo test`
  // greens against the unchanged tree. Returns a message string, or null if safe.
  // Set BUILDMESH_ALLOW_WORKTREE_ESCAPE=1 to deliberately edit outside the worktree.
  if (process.env.BUILDMESH_ALLOW_WORKTREE_ESCAPE === "1") return null;
  if (!filePath || !cwd) return null;

  const fp = filePath.replace(/\\/g, "/");
  // Edit/Write require absolute paths; relative paths resolve against cwd (the
  // worktree) and are inherently safe, so only police absolute paths.
  const isAbsolute = /^([a-zA-Z]:\/|\/)/.test(fp);
  if (!isAbsolute) return null;

  const normCwd = cwd.replace(/\\/g, "/");
  const wt = normCwd.match(/^(.*?)([/\\]?(?:\.worktrees|\.claude\/worktrees)\/[^/]+)/i);
  if (!wt) return null; // not inside a worktree — nothing to check

  const mainRoot = wt[1]; // e.g. X:/src/buildmesh
  const worktreeRoot = wt[1] + wt[2]; // e.g. X:/src/buildmesh/.claude/worktrees/red-rare-hedge

  const fpLc = fp.toLowerCase();
  const mainPrefix = (mainRoot + "/").toLowerCase();
  const wtPrefix = (worktreeRoot + "/").toLowerCase();

  if (fpLc.startsWith(mainPrefix) && !fpLc.startsWith(wtPrefix)) {
    return (
      "[worktree-escape] This session is inside the worktree:\n  " +
      worktreeRoot +
      "\nbut the edit targets a path in the main checkout (or another worktree):\n  " +
      fp +
      "\nOn Windows the file tools write to this path VERBATIM, so the edit lands on the\n" +
      "wrong branch and your worktree tests will green against an unchanged tree.\n" +
      "Rewrite the path under the worktree root above. If you truly mean to edit outside\n" +
      "the worktree, re-run with BUILDMESH_ALLOW_WORKTREE_ESCAPE=1 in the environment."
    );
  }
  return null;
}

function main() {
  const raw = readStdin();
  if (!raw.trim()) process.exit(0);

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const filePath = payload?.tool_input?.file_path ?? "";
  const newText = collectNewText(payload?.tool_input);
  if (!filePath) process.exit(0);

  const violations = [];

  const escape = checkWorktreeEscape(filePath, payload?.cwd ?? "");
  if (escape) violations.push(escape);

  if (newText) violations.push(...checkContentViolations(filePath, newText));

  if (violations.length) {
    process.stderr.write(
      "Blocked by buildmesh anti-pattern guard (.claude/hooks/guard-antipatterns.mjs):\n\n" +
        violations.join("\n\n") +
        "\n",
    );
    process.exit(2);
  }

  process.exit(0);
}

// Importing the rules must not consume stdin or exit the caller. URLs handle
// Windows drive letters and spaces consistently for direct hook execution.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
