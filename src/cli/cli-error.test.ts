import { afterEach, describe, expect, it, vi } from "vitest";
import { reportCliError } from "./cli-error.js";

function capture(fn: () => void): string[] {
  const lines: string[] = [];
  const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

describe("reportCliError", () => {
  afterEach(() => {
    // biome-ignore lint/performance/noDelete: unsetting an environment variable requires delete
    delete process.env.DEBUG;
  });

  it("ENOENT はスタックトレースなしでコンテナへのコピー方法を案内する", () => {
    const e = Object.assign(new Error("ENOENT: no such file or directory, open '/tmp/x.csv'"), {
      code: "ENOENT",
      path: "/tmp/x.csv",
    });
    const out = capture(() => reportCliError(e));
    expect(out[0]).toBe("Error: ファイルが見つかりません: /tmp/x.csv");
    expect(out.join("\n")).toContain("docker compose cp");
    expect(out.join("\n")).not.toContain("at ");
  });

  it("一般の Error はメッセージのみ表示する", () => {
    const out = capture(() => reportCliError(new Error("成績 CSV の 2 行目が不正です")));
    expect(out).toEqual(["Error: 成績 CSV の 2 行目が不正です"]);
  });

  it("DEBUG=1 なら従来どおり生のエラーを表示する", () => {
    process.env.DEBUG = "1";
    const e = new Error("boom");
    const out = capture(() => reportCliError(e));
    expect(out[0]).toContain("boom");
    expect(out[0]).toContain("Error: boom");
  });
});
