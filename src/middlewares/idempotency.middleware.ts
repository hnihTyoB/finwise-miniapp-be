import crypto from 'crypto';
import { NextFunction, Request, Response } from 'express';
import { ERROR_CODE } from '../common/errors/error-code';
import { cacheService } from '../common/services/cache.service';
import { LoggerService } from '../common/services/logger.service';

export const IDEMPOTENCY_HEADER = 'Idempotency-Key';
export const IDEMPOTENCY_REPLAYED_HEADER = 'Idempotency-Replayed';

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{1,128}$/;
const IN_PROGRESS_TTL_SECONDS = 60;
const COMPLETED_TTL_SECONDS = 86_400; // 24 hours
const MAX_MEMORY_ENTRIES = 5_000;

const logger = new LoggerService('IdempotencyMiddleware');

interface IdempotencyInProgressRecord {
  state: 'IN_PROGRESS';
  requestHash: string;
  createdAt: number;
}

interface IdempotencyCompletedRecord {
  state: 'COMPLETED';
  requestHash: string;
  statusCode: number;
  body: unknown;
  completedAt: number;
}

type IdempotencyRecord = IdempotencyInProgressRecord | IdempotencyCompletedRecord;

interface MemoryEntry {
  record: IdempotencyRecord;
  expiresAt: number;
}

const memoryStore = new Map<string, MemoryEntry>();

export function clearIdempotencyMemoryStore(): void {
  memoryStore.clear();
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortValue);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) {
        sorted[key] = sortValue(record[key]);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortValue(value ?? {}));
}

function pruneMemoryStore(now: number): void {
  for (const [key, entry] of memoryStore.entries()) {
    if (now >= entry.expiresAt) {
      memoryStore.delete(key);
    }
  }
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const toDelete = Math.ceil(MAX_MEMORY_ENTRIES * 0.1);
    let deleted = 0;
    for (const key of memoryStore.keys()) {
      memoryStore.delete(key);
      deleted += 1;
      if (deleted >= toDelete) break;
    }
  }
}

function shouldSkipCachingStatus(statusCode: number): boolean {
  return statusCode >= 500 || statusCode === 409 || statusCode === 429;
}

function handleExistingRecord(
  res: Response,
  record: IdempotencyRecord,
  requestHash: string,
): void {
  if (record.requestHash !== requestHash) {
    res.status(422).json({
      success: false,
      message: 'Idempotency-Key was already used with a different request payload',
      code: ERROR_CODE.IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD,
    });
    return;
  }

  if (record.state === 'IN_PROGRESS') {
    res.status(409).json({
      success: false,
      message: 'A request with this Idempotency-Key is currently in progress',
      code: ERROR_CODE.IDEMPOTENCY_REQUEST_IN_PROGRESS,
    });
    return;
  }

  res.setHeader(IDEMPOTENCY_REPLAYED_HEADER, 'true');
  res.status(record.statusCode).json(record.body);
}

function interceptResponse(
  res: Response,
  onComplete: (statusCode: number, body: unknown) => Promise<void> | void,
  onAbort: () => Promise<void> | void,
): void {
  let handled = false;
  const originalJson = res.json.bind(res);

  res.json = ((body: unknown) => {
    if (!handled) {
      handled = true;
      const statusCode = res.statusCode;
      void Promise.resolve(onComplete(statusCode, body)).catch((err) => {
        logger.warn(`Failed to finalize idempotency record: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    return originalJson(body);
  }) as Response['json'];

  res.once('close', () => {
    if (!handled && !res.writableEnded) {
      handled = true;
      void Promise.resolve(onAbort()).catch((err) => {
        logger.warn(`Failed to release aborted idempotency lock: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  });
}

export async function idempotencyMiddleware(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const rawKey = req.header(IDEMPOTENCY_HEADER);
  if (rawKey === undefined || rawKey.trim() === '') {
    next();
    return;
  }

  const key = rawKey.trim();
  if (!IDEMPOTENCY_KEY_REGEX.test(key)) {
    res.status(400).json({
      success: false,
      message: 'Invalid Idempotency-Key header format. Must be 1-128 chars matching [A-Za-z0-9._:-].',
      code: ERROR_CODE.VALIDATION_ERROR,
    });
    return;
  }

  if (!req.user?.id) {
    next();
    return;
  }

  const normalizedPath = `${req.baseUrl}${req.path}`.replace(/\/+$/, '') || '/';
  const storageKey = `finwise:idempotency:${req.user.id}:${req.method.toUpperCase()}:${normalizedPath}:${key}`;
  const requestHash = crypto
    .createHash('sha256')
    .update(canonicalStringify(req.body))
    .digest('hex');

  const isUsingRedis = cacheService.isUsingRedis();
  const redisClient = cacheService.getRedisClient();

  if (isUsingRedis && redisClient) {
    try {
      const inProgressPayload: IdempotencyInProgressRecord = {
        state: 'IN_PROGRESS',
        requestHash,
        createdAt: Date.now(),
      };

      const lockResult = await redisClient.set(
        storageKey,
        JSON.stringify(inProgressPayload),
        'EX',
        IN_PROGRESS_TTL_SECONDS,
        'NX',
      );

      if (lockResult !== 'OK') {
        const existingRaw = await redisClient.get(storageKey);
        if (!existingRaw) {
          // Key expired between SET NX and GET — fail open
          next();
          return;
        }
        const existingRecord = JSON.parse(existingRaw) as IdempotencyRecord;
        handleExistingRecord(res, existingRecord, requestHash);
        return;
      }

      interceptResponse(
        res,
        async (statusCode, body) => {
          try {
            if (shouldSkipCachingStatus(statusCode)) {
              await redisClient.del(storageKey);
              return;
            }
            const completed: IdempotencyCompletedRecord = {
              state: 'COMPLETED',
              requestHash,
              statusCode,
              body,
              completedAt: Date.now(),
            };
            await redisClient.set(
              storageKey,
              JSON.stringify(completed),
              'EX',
              COMPLETED_TTL_SECONDS,
            );
          } catch (error) {
            logger.warn(
              `Redis write failed while saving idempotency result for "${storageKey}": ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        },
        async () => {
          try {
            await redisClient.del(storageKey);
          } catch {
            // Best-effort release
          }
        },
      );

      next();
      return;
    } catch (error) {
      logger.warn(
        `Redis unavailable for idempotency check, failing open: ${error instanceof Error ? error.message : String(error)}`,
      );
      next();
      return;
    }
  }

  // In-memory fallback (used when REDIS_ENABLED=false in dev/test)
  const now = Date.now();
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    pruneMemoryStore(now);
  }

  const existing = memoryStore.get(storageKey);
  if (existing && now < existing.expiresAt) {
    handleExistingRecord(res, existing.record, requestHash);
    return;
  }

  memoryStore.set(storageKey, {
    record: {
      state: 'IN_PROGRESS',
      requestHash,
      createdAt: now,
    },
    expiresAt: now + IN_PROGRESS_TTL_SECONDS * 1000,
  });

  interceptResponse(
    res,
    (statusCode, body) => {
      if (shouldSkipCachingStatus(statusCode)) {
        memoryStore.delete(storageKey);
        return;
      }
      memoryStore.set(storageKey, {
        record: {
          state: 'COMPLETED',
          requestHash,
          statusCode,
          body,
          completedAt: Date.now(),
        },
        expiresAt: Date.now() + COMPLETED_TTL_SECONDS * 1000,
      });
    },
    () => {
      memoryStore.delete(storageKey);
    },
  );

  next();
}
