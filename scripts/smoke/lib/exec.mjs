/**
 * Process helpers for the smoke: run a command, capture its output, stream it
 * when asked. Nothing here knows about Restow.
 */
import { spawn } from "node:child_process";

/** Lines of a failed command's output kept in its error: the end, and earlier error lines. */
const TAIL_LINES = 40;
const ERROR_LINES = 20;
const ERROR_LINE =
  /\b(error|failed|fatal|denied|refused|unhealthy|timed? ?out|toomanyrequests)\b/iu;

/**
 * What a failed command said: its last {@link TAIL_LINES} lines, and before them up to
 * {@link ERROR_LINES} earlier lines that name an error. A build or `compose up` writes its
 * progress to the same stream, so the line that says what went wrong is often far from the
 * end (a pull that failed while another image was still building).
 */
export function failureText(output) {
  const lines = output.trim().split("\n");
  const tail = lines.slice(-TAIL_LINES);
  const earlier = lines
    .slice(0, -TAIL_LINES)
    .filter((line) => ERROR_LINE.test(line))
    .slice(-ERROR_LINES);
  return earlier.length > 0 ? [...earlier, "…", ...tail].join("\n") : tail.join("\n");
}

export class CommandError extends Error {
  constructor(command, args, result) {
    super(
      `${command} ${args.join(" ")} exited with ${result.code}\n${failureText(`${result.stderr}\n${result.stdout}`)}`,
    );
    this.name = "CommandError";
    this.result = result;
  }
}

/**
 * Whether a failed command's output names a network failure on the way to a registry or a
 * download site (a reset connection, a timeout, a busy registry, a name that did not
 * resolve): worth one more try, unlike a failure of the build or the code under test.
 */
const TRANSIENT =
  /connection reset by peer|i\/o timeout|TLS handshake timeout|unexpected EOF|context deadline exceeded|toomanyrequests|too many requests|502 Bad Gateway|503 Service Unavailable|504 Gateway Time-?out|no such host|temporary failure in name resolution|network is unreachable|connection refused/iu;

export function isTransientFailure(error) {
  if (!(error instanceof CommandError)) {
    return false;
  }
  // 124: the command ran into its own time limit (a download that hung).
  return (
    error.result.code === 124 || TRANSIENT.test(`${error.result.stderr}\n${error.result.stdout}`)
  );
}

/**
 * {@link run} that tries again (up to `attempts` in all, after 15 and 30 seconds) when a
 * try failed for a transient network reason; any other failure is thrown at once. For the
 * image builds and the `compose up` of the smoke and the recovery tests, whose downloads
 * (base images, the MySQL client programs, npm packages) come from sites outside our control.
 */
export async function runRetrying(
  command,
  args = [],
  options = {},
  { attempts = 3, log, pauseMs = (attempt) => attempt * 15_000 } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run(command, args, options);
    } catch (error) {
      if (attempt >= attempts || !isTransientFailure(error)) {
        throw error;
      }
      log?.(
        `${command} ${args.slice(0, 3).join(" ")}: attempt ${attempt} of ${attempts} failed for a network reason; trying again in ${Math.round(pauseMs(attempt) / 1000)} s`,
      );
      await sleep(pauseMs(attempt));
    }
  }
}

/**
 * Run `command` and resolve with `{ code, stdout, stderr }`. Rejects with a
 * CommandError on a non-zero exit unless `allowFailure` is set.
 *
 * Options: `cwd`, `env` (merged over process.env), `input` (written to stdin),
 * `stream` (mirror output to the console), `allowFailure`, `timeoutMs`.
 */
export function run(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, options.timeoutMs)
      : null;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (options.stream) {
        process.stdout.write(chunk);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (options.stream) {
        process.stderr.write(chunk);
      }
    });
    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      const result = { code: timedOut ? 124 : (code ?? 1), stdout, stderr };
      if (result.code !== 0 && !options.allowFailure) {
        reject(new CommandError(command, args, result));
      } else {
        resolve(result);
      }
    });
    if (options.input !== undefined) {
      child.stdin.write(options.input);
    }
    child.stdin.end();
  });
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Call `attempt` until it returns a truthy value or `timeoutMs` passes. A
 * thrown error counts as "not yet"; the last one is reported on timeout.
 */
export async function waitFor(
  description,
  attempt,
  { timeoutMs = 60_000, intervalMs = 1_000 } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  for (;;) {
    try {
      const value = await attempt();
      if (value) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      const reason = lastError
        ? `: ${lastError instanceof Error ? lastError.message : lastError}`
        : "";
      throw new Error(
        `timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${description}${reason}`,
      );
    }
    await sleep(intervalMs);
  }
}
