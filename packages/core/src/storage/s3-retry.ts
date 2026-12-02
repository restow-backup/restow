/**
 * How a `data` S3 client waits out a provider that is briefly unavailable (docs/STORAGE.md,
 * "When the provider is unavailable").
 *
 * The SDK's own standard strategy gives up after three attempts within well under a second.
 * Some providers answer bursts of 503 ServiceUnavailable lasting tens of seconds, and a
 * backup then fails although the storage is back a minute later. This strategy tries a
 * request up to {@link S3_RETRY_DELAYS_MS}.length + 1 times, waiting about 1.5 minutes in all,
 * and only for errors the SDK classifies as transient (5xx, timeouts, connection resets) or
 * throttling (SlowDown and the like). Everything else (403, 404, a bad request) fails at once.
 *
 * Unlike the SDK's strategy it keeps no retry quota shared across requests: a quota drained
 * by one burst would make every later request in the burst fail at its first error, which is
 * exactly when waiting helps. Uploads of a stream are never retried by the SDK (the body is
 * gone); restic and the callers retry those themselves.
 *
 * Every request that needed a retry is logged once, as one JSON line on stderr, with the
 * provider's request ids of the failed attempts: enough for the provider's support to find
 * them, and nothing else (no bucket, no key, no credentials).
 */

/** The waits before the 2nd, 3rd, … attempt; jittered by up to −50 %. */
export const S3_RETRY_DELAYS_MS: readonly number[] = [
  1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000,
];

/** A provider's Retry-After is honoured up to this long. */
const MAX_RETRY_AFTER_MS = 60_000;

/** At most this many failed request ids are logged per request. */
const LOGGED_REQUEST_IDS = 8;

type RetryErrorType = "THROTTLING" | "TRANSIENT" | "SERVER_ERROR" | "CLIENT_ERROR";

/** What the SDK's retry middleware hands a strategy for a failed attempt. */
export interface S3RetryErrorInfo {
  readonly errorType: RetryErrorType;
  readonly error?: unknown;
  readonly retryAfterHint?: Date;
}

/** One request's way through its attempts. */
export class S3RetryToken {
  readonly $retryLog = { acquisitionDelay: 0 };

  constructor(
    private readonly count: number,
    private readonly delay: number,
    /** What the failed attempts so far came back with. */
    readonly failures: readonly S3AttemptFailure[],
  ) {}

  getRetryCount(): number {
    return this.count;
  }

  getRetryDelay(): number {
    return this.delay;
  }

  getRetryCost(): number {
    return 0;
  }
}

/** A failed attempt, as far as the provider identified it. */
export interface S3AttemptFailure {
  readonly errorName: string;
  readonly httpStatusCode?: number;
  readonly requestId?: string;
  readonly extendedRequestId?: string;
}

export interface S3RetryStrategyOptions {
  readonly delaysMs?: readonly number[];
  /** 0 ≤ random() < 1, for the jitter (tests). */
  readonly random?: () => number;
  /** Where the summary line goes (tests); stderr by default. */
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

/** The provider's identification of a failed attempt, from the SDK error's `$metadata`. */
export function s3AttemptFailureOf(error: unknown): S3AttemptFailure {
  const named = error as {
    name?: unknown;
    $metadata?: {
      httpStatusCode?: unknown;
      requestId?: unknown;
      extendedRequestId?: unknown;
    };
  } | null;
  const metadata = named?.$metadata;
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);
  return {
    errorName: text(named?.name) ?? "Error",
    ...(typeof metadata?.httpStatusCode === "number"
      ? { httpStatusCode: metadata.httpStatusCode }
      : {}),
    ...(text(metadata?.requestId) ? { requestId: text(metadata?.requestId) } : {}),
    ...(text(metadata?.extendedRequestId)
      ? { extendedRequestId: text(metadata?.extendedRequestId) }
      : {}),
  };
}

/** The SDK's RetryStrategyV2 for `data` clients (see the module comment). */
export class S3RetryStrategy {
  readonly mode = "standard";
  private readonly delays: readonly number[];
  private readonly random: () => number;
  private readonly log: (line: string) => void;
  private readonly now: () => number;

  constructor(options: S3RetryStrategyOptions = {}) {
    this.delays = options.delaysMs ?? S3_RETRY_DELAYS_MS;
    this.random = options.random ?? Math.random;
    this.log = options.log ?? ((line) => console.error(line));
    this.now = options.now ?? Date.now;
  }

  /** Attempts a request gets in all. */
  get maxAttempts(): number {
    return this.delays.length + 1;
  }

  async acquireInitialRetryToken(_scope: string): Promise<S3RetryToken> {
    return new S3RetryToken(0, 0, []);
  }

  async refreshRetryTokenForRetry(
    token: S3RetryToken,
    errorInfo: S3RetryErrorInfo,
  ): Promise<S3RetryToken> {
    const failures = [...token.failures, s3AttemptFailureOf(errorInfo.error)];
    const retryable = errorInfo.errorType === "TRANSIENT" || errorInfo.errorType === "THROTTLING";
    const planned = this.delays[token.getRetryCount()];
    if (!retryable || planned === undefined) {
      // A first answer that is final (403, 404, …) is the caller's business, not a retry's.
      if (retryable || failures.length > 1) {
        this.report("error", "storage request failed after retries", failures, failures.length);
      }
      throw new Error("No retry token available");
    }
    let delay = Math.round(planned * (0.5 + this.random() / 2));
    if (errorInfo.retryAfterHint instanceof Date) {
      const hinted = errorInfo.retryAfterHint.getTime() - this.now();
      delay = Math.max(delay, Math.min(hinted, MAX_RETRY_AFTER_MS));
    }
    return new S3RetryToken(token.getRetryCount() + 1, delay, failures);
  }

  recordSuccess(token: S3RetryToken): void {
    if (token.failures.length > 0) {
      this.report(
        "warn",
        "storage request succeeded after retries",
        token.failures,
        token.failures.length + 1,
      );
    }
  }

  private report(
    level: "error" | "warn",
    message: string,
    failures: readonly S3AttemptFailure[],
    attempts: number,
  ): void {
    const last = failures.at(-1);
    const logged = failures.slice(-LOGGED_REQUEST_IDS);
    this.log(
      JSON.stringify({
        level,
        message,
        attempts,
        errorName: last?.errorName,
        httpStatusCode: last?.httpStatusCode,
        requestIds: logged
          .map((failure) => failure.requestId)
          .filter((id): id is string => id !== undefined),
        extendedRequestIds: logged
          .map((failure) => failure.extendedRequestId)
          .filter((id): id is string => id !== undefined),
      }),
    );
  }
}
