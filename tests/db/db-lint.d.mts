// Type declarations for db-lint.mjs.
export type LintLevel = "error" | "warn";
export type LintFinding = {
  rule: string;
  level: LintLevel;
  object: string;
  message: string;
};
export declare const RULES: Record<string, LintLevel>;
export declare function lintDatabase(
  query: (sql: string) => Promise<Record<string, unknown>[]>,
  opts?: { schemas?: string[] },
): Promise<LintFinding[]>;
export declare function formatFindings(findings: LintFinding[]): string;
