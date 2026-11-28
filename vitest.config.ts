import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Claude Code のバックグラウンドタスクが .claude/worktrees/ に作る
    // 作業コピー内のテストまで拾って二重実行しないように除外する。
    exclude: ["**/node_modules/**", "**/.claude/**"],
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      // Focus coverage on protocol-critical code. CLI entry-points and UI
      // rendering are exercised via integration smoke tests
      // (`examples/csv/scenarios/*/run.sh`) rather than unit tests, so
      // including them in coverage just produces noise.
      include: [
        "src/audit/**/*.ts",
        "src/csv/**/*.ts",
        "src/gateway/audit-replay-core.ts",
        "src/gateway/client.ts",
        "src/gateway/config.ts",
        "src/gateway/server.ts",
        "src/jws/**/*.ts",
        "src/keys/**/*.ts",
        "src/messages/**/*.ts",
        "src/workflow/**/*.ts",
      ],
      exclude: ["**/index.ts", "**/*.test.ts", "**/*.d.ts"],
    },
  },
});
