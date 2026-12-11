#!/usr/bin/env node
// Conventional Commits 1.0.0 checker — no dependencies. Used by the commit-msg git hook and by CI
// (pull-request title). Generated into projects as .github/scripts/check-commit-msg.mjs.
//
//   node check-commit-msg.mjs <file>             # git commit-msg hook (.githooks/commit-msg)
//   node check-commit-msg.mjs --message "feat: add x"
//   node check-commit-msg.mjs --env PR_TITLE      # CI: the title arrives via env, never interpolated into shell
//
// Exit codes: 0 valid, 1 invalid, 2 usage error.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TYPES = [
  "feat",
  "fix",
  "docs",
  "style",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "chore",
  "revert",
];
const HEADER =
  /^(?<type>[a-z]+)(?:\((?<scope>[a-z0-9][a-z0-9._/-]*)\))?(?<bang>!)?: (?<desc>\S.*)$/;

export function check(message, { maxHeader = 100 } = {}) {
  const lines = String(message)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !l.startsWith("#"));
  while (lines.length && lines[lines.length - 1].trim() === "") lines.pop();
  const header = (lines[0] ?? "").trim();
  const errors = [];
  const warnings = [];
  if (
    /^(Merge (branch|pull request|remote-tracking branch)|Revert ")/.test(
      header,
    )
  ) {
    return { ok: true, errors, warnings, skipped: "git-generated message" };
  }
  if (/^(fixup|squash|amend)! /.test(header)) {
    warnings.push(
      "autosquash commit: squash it before the pull request is merged",
    );
    return { ok: true, errors, warnings, skipped: "autosquash" };
  }
  const m = HEADER.exec(header);
  if (!header) errors.push("empty commit message");
  else if (!m)
    errors.push(
      `header "${header}" does not match "type(scope)!: description" (e.g. "feat(cart): add coupon field")`,
    );
  else {
    if (!TYPES.includes(m.groups.type))
      errors.push(
        `unknown type "${m.groups.type}" — allowed: ${TYPES.join(", ")}`,
      );
    if (/\.$/.test(m.groups.desc))
      errors.push("description must not end with a period");
    if (/^[A-Z][a-z]/.test(m.groups.desc))
      warnings.push(
        'start the description lower-case, imperative mood ("add", not "Added")',
      );
  }
  if (header.length > maxHeader)
    errors.push(`header is ${header.length} characters (max ${maxHeader})`);
  else if (header.length > 72)
    warnings.push(
      `header is ${header.length} characters (72 or fewer reads best)`,
    );
  if (lines.length > 1 && lines[1].trim() !== "")
    errors.push("leave one blank line between the header and the body");
  const breaking =
    !!m?.groups.bang ||
    lines.slice(1).some((l) => /^BREAKING[ -]CHANGE: /.test(l));
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    type: m?.groups.type ?? null,
    scope: m?.groups.scope ?? null,
    breaking,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  let message;
  let source;
  if (args[0] === "--message" && args.length >= 2) {
    message = args[1];
    source = "message";
  } else if (args[0] === "--env" && args[1]) {
    message = process.env[args[1]];
    source = `$${args[1]}`;
    if (message === undefined) {
      console.error(
        `check-commit-msg: environment variable ${args[1]} is not set`,
      );
      process.exit(2);
    }
  } else if (args[0] && !args[0].startsWith("--")) {
    message = fs.readFileSync(args[0], "utf8");
    source = args[0];
  } else {
    console.error(
      'usage: check-commit-msg.mjs <commit-msg-file> | --message "<text>" | --env <VAR>',
    );
    process.exit(2);
  }
  const r = check(message);
  for (const w of r.warnings) console.log(`warning: ${w}`);
  if (r.ok) {
    console.log(
      `Conventional Commit OK (${source})${r.skipped ? ` — ${r.skipped}` : ""}${r.breaking ? " — BREAKING CHANGE" : ""}`,
    );
    process.exit(0);
  }
  for (const e of r.errors) console.error(`error: ${e}`);
  console.error(
    `\nFormat: <type>(<optional scope>)<optional !>: <description>\nTypes: ${TYPES.join(", ")}\nExample: fix(auth): refresh the session before redirecting`,
  );
  process.exit(1);
}
