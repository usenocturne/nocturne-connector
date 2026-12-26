import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function windowsLog(level: string): string {
  const state = mkdtempSync(join(tmpdir(), "connector-logs-"));
  try {
    const script = `
      Object.defineProperty(process, "platform", { value: "win32" });
      const { createLogger } = await import("./logger.ts");
      const log = createLogger("fixture");
      log.info("startup");
      log.error("failed", new Error("test exception"));
    `;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      cwd: import.meta.dir,
      env: { ...process.env, NOCTURNE_CONNECTOR_STATE_DIR: state, LOG_LEVEL: level },
    });
    expect(result.exitCode).toBe(0);
    return readFileSync(join(state, "logs", "connector.log"), "utf8");
  } finally {
    rmSync(state, { force: true, recursive: true });
  }
}

test("Windows log files preserve Error messages and stacks", () => {
  const log = windowsLog("error");
  expect(log).toContain("Error: test exception");
  expect(log).toContain("at ");
  expect(log).not.toContain("startup");
});

test.each(["INFO", "unsupported"])("level %s still reports info and errors", (level) => {
  const log = windowsLog(level);
  expect(log).toContain("startup");
  expect(log).toContain("[ERROR]");
});
