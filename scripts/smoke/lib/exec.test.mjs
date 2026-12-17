import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CommandError, failureText, isTransientFailure, run, runRetrying } from "./exec.mjs";

const lines = (count, prefix = "line") =>
  Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}`);

test("a failure keeps the last 40 lines and the earlier lines that name an error", () => {
  const output = [
    "#3 [mysql 1/2] ADD https://cdn.example/mysql.tar.xz",
    "#3 ERROR: read tcp 10.0.0.1:1->10.0.0.2:443: read: connection reset by peer",
    ...lines(60),
  ].join("\n");
  const text = failureText(output);
  assert.match(text, /^#3 ERROR: read tcp .* connection reset by peer\n…\nline 21\n/u);
  assert.ok(text.endsWith("line 60"));
  assert.doesNotMatch(text, /line 20\n/u);
  assert.equal(failureText(lines(10).join("\n")), lines(10).join("\n"));
});

test("network failures count as transient, other failures do not", () => {
  const failed = (stderr, code = 1) =>
    new CommandError("docker", ["build"], { code, stdout: "", stderr });
  for (const stderr of [
    "read: connection reset by peer",
    "dial tcp: lookup registry-1.docker.io: no such host",
    "toomanyrequests: You have reached your pull rate limit",
    "net/http: TLS handshake timeout",
    "unexpected EOF",
    "failed to fetch: 503 Service Unavailable",
  ]) {
    assert.equal(isTransientFailure(failed(stderr)), true, stderr);
  }
  assert.equal(isTransientFailure(failed("", 124)), true, "a command that ran into its time limit");
  assert.equal(
    isTransientFailure(
      failed('ERROR: failed to solve: process "/bin/sh -c pnpm build" did not complete'),
    ),
    false,
  );
  assert.equal(
    isTransientFailure(new Error("connection reset by peer")),
    false,
    "only a failed command",
  );
});

test("a network failure is tried again, another failure is not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-test-"));
  try {
    const counter = join(dir, "count");
    writeFileSync(counter, "0");
    // Fails twice for a network reason, then succeeds.
    const flaky = `n=$(($(cat ${counter}) + 1)); echo $n > ${counter}; [ $n -ge 3 ] && exit 0; echo "read: connection reset by peer" >&2; exit 1`;
    const logged = [];
    const result = await runRetrying(
      "sh",
      ["-c", flaky],
      {},
      { log: (line) => logged.push(line), pauseMs: () => 1 },
    );
    assert.equal(result.code, 0);
    assert.equal(readFileSync(counter, "utf8").trim(), "3");
    assert.equal(logged.length, 2);
    assert.match(logged[0], /attempt 1 of 3 failed for a network reason/u);

    writeFileSync(counter, "0");
    const broken = `n=$(($(cat ${counter}) + 1)); echo $n > ${counter}; echo "syntax error" >&2; exit 2`;
    await assert.rejects(runRetrying("sh", ["-c", broken], {}, { pauseMs: () => 1 }), CommandError);
    assert.equal(readFileSync(counter, "utf8").trim(), "1");

    writeFileSync(counter, "0");
    const down = `n=$(($(cat ${counter}) + 1)); echo $n > ${counter}; echo "i/o timeout" >&2; exit 1`;
    await assert.rejects(
      runRetrying("sh", ["-c", down], {}, { attempts: 2, pauseMs: () => 1 }),
      CommandError,
    );
    assert.equal(readFileSync(counter, "utf8").trim(), "2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run still reports the exit code and the end of the output", async () => {
  await assert.rejects(run("sh", ["-c", "echo boom >&2; exit 3"]), (error) => {
    assert.ok(error instanceof CommandError);
    assert.equal(error.result.code, 3);
    assert.match(error.message, /exited with 3\n[\s\S]*boom/u);
    return true;
  });
});
