import { Readable } from "node:stream";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { describe, expect, it } from "vitest";
import { S3_RETRY_DELAYS_MS, S3RetryStrategy, s3AttemptFailureOf } from "./s3-retry.js";

const UNAVAILABLE =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>ServiceUnavailable</Code><Message>Service is unable to handle request.</Message></Error>';

interface Answer {
  readonly status: number;
  readonly body?: string;
  readonly requestId?: string;
  readonly headers?: Record<string, string>;
}

/** An S3 client whose HTTP answers come from `answers`, in order; the last one repeats. */
function clientAnswering(answers: readonly Answer[], strategy: S3RetryStrategy) {
  const seen: string[] = [];
  let index = 0;
  const client = new S3Client({
    region: "nbg1",
    endpoint: "https://s3.example",
    forcePathStyle: true,
    credentials: { accessKeyId: "a", secretAccessKey: "b" },
    maxAttempts: strategy.maxAttempts,
    retryStrategy: strategy,
    requestHandler: {
      handle: async (request: { method: string; path: string }) => {
        seen.push(`${request.method} ${request.path}`);
        const answer = answers[Math.min(index, answers.length - 1)] as Answer;
        index += 1;
        return {
          response: {
            statusCode: answer.status,
            reason: undefined,
            headers: {
              ...(answer.requestId ? { "x-amz-request-id": answer.requestId } : {}),
              ...(answer.body?.startsWith("<") ? { "content-type": "application/xml" } : {}),
              ...answer.headers,
            },
            body: Readable.from([Buffer.from(answer.body ?? "")]),
          },
        };
      },
    } as never,
  });
  return { client, seen };
}

function quickStrategy(lines: string[], delaysMs: readonly number[] = [1, 1, 1]) {
  return new S3RetryStrategy({ delaysMs, random: () => 0, log: (line) => lines.push(line) });
}

describe("S3RetryStrategy", () => {
  it("tries a data request eight times over about a minute and a half", () => {
    expect(new S3RetryStrategy().maxAttempts).toBe(8);
    const total = S3_RETRY_DELAYS_MS.reduce((sum, delay) => sum + delay, 0);
    expect(total).toBe(90_000);
  });

  it("waits out a provider's 503s and logs the request ids it got", async () => {
    const lines: string[] = [];
    const { client, seen } = clientAnswering(
      [
        { status: 503, body: UNAVAILABLE, requestId: "req-1" },
        { status: 503, body: UNAVAILABLE, requestId: "req-2" },
        { status: 200, body: "restic config" },
      ],
      quickStrategy(lines),
    );
    const result = await client.send(new GetObjectCommand({ Bucket: "b", Key: "config" }));
    expect(await result.Body?.transformToString()).toBe("restic config");
    expect(result.$metadata.attempts).toBe(3);
    expect(seen).toHaveLength(3);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        level: "warn",
        message: "storage request succeeded after retries",
        attempts: 3,
        errorName: "ServiceUnavailable",
        httpStatusCode: 503,
        requestIds: ["req-1", "req-2"],
        extendedRequestIds: [],
      },
    ]);
  });

  it("gives up after its last wait and says so once", async () => {
    const lines: string[] = [];
    const { client, seen } = clientAnswering(
      [{ status: 503, body: UNAVAILABLE, requestId: "req-x" }],
      quickStrategy(lines),
    );
    const failure = await client
      .send(new GetObjectCommand({ Bucket: "b", Key: "config" }))
      .catch((error: unknown) => error);
    expect((failure as Error).name).toBe("ServiceUnavailable");
    expect((failure as { $metadata: { attempts: number } }).$metadata.attempts).toBe(4);
    expect(seen).toHaveLength(4);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: "error",
      message: "storage request failed after retries",
      attempts: 4,
      httpStatusCode: 503,
      requestIds: ["req-x", "req-x", "req-x", "req-x"],
    });
  });

  it("retries a 503 without a body too (the SDK's UnknownError)", async () => {
    const lines: string[] = [];
    const { client, seen } = clientAnswering(
      [
        { status: 503, requestId: "req-empty" },
        { status: 200, body: "pack" },
      ],
      quickStrategy(lines),
    );
    const result = await client.send(new GetObjectCommand({ Bucket: "b", Key: "packs/ab/x" }));
    expect(await result.Body?.transformToString()).toBe("pack");
    expect(seen).toHaveLength(2);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ requestIds: ["req-empty"] });
  });

  it("does not retry an answer that is final, and logs nothing for it", async () => {
    const lines: string[] = [];
    const { client, seen } = clientAnswering(
      [
        {
          status: 404,
          body: '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>gone</Message></Error>',
        },
      ],
      quickStrategy(lines),
    );
    const failure = await client
      .send(new GetObjectCommand({ Bucket: "b", Key: "missing" }))
      .catch((error: unknown) => error);
    expect((failure as Error).name).toBe("NoSuchKey");
    expect(seen).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it("retries a buffered upload as well", async () => {
    const lines: string[] = [];
    const { client, seen } = clientAnswering(
      [{ status: 503, body: UNAVAILABLE }, { status: 200 }],
      quickStrategy(lines),
    );
    await client.send(new PutObjectCommand({ Bucket: "b", Key: "locks/1", Body: "lock" }));
    expect(seen).toEqual(["PUT /b/locks/1", "PUT /b/locks/1"]);
  });

  it("jitters each wait down by up to half and honours a Retry-After", async () => {
    const strategy = new S3RetryStrategy({
      delaysMs: [1_000, 2_000],
      random: () => 0,
      now: () => 0,
    });
    const first = await strategy.refreshRetryTokenForRetry(
      await strategy.acquireInitialRetryToken(""),
      { errorType: "TRANSIENT" },
    );
    expect(first.getRetryDelay()).toBe(500);
    const second = await strategy.refreshRetryTokenForRetry(first, {
      errorType: "THROTTLING",
      retryAfterHint: new Date(5_000),
    });
    expect(second.getRetryDelay()).toBe(5_000);
    const patient = new S3RetryStrategy({ delaysMs: [1_000], random: () => 0, now: () => 0 });
    const capped = await patient.refreshRetryTokenForRetry(
      await patient.acquireInitialRetryToken(""),
      { errorType: "THROTTLING", retryAfterHint: new Date(3_600_000) },
    );
    expect(capped.getRetryDelay()).toBe(60_000);
  });
});

describe("s3AttemptFailureOf", () => {
  it("takes the provider's ids and nothing else", () => {
    expect(
      s3AttemptFailureOf(
        Object.assign(new Error("Service is unable to handle request."), {
          name: "ServiceUnavailable",
          $metadata: { httpStatusCode: 503, requestId: "r", extendedRequestId: "x", cfId: "c" },
        }),
      ),
    ).toEqual({
      errorName: "ServiceUnavailable",
      httpStatusCode: 503,
      requestId: "r",
      extendedRequestId: "x",
    });
    expect(s3AttemptFailureOf("boom")).toEqual({ errorName: "Error" });
  });
});
