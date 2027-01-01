import { EventEmitter } from 'events';
import { Request, Response } from 'express';
import { cacheService } from '../common/services/cache.service';
import { ERROR_CODE } from '../common/errors/error-code';
import {
  IDEMPOTENCY_HEADER,
  IDEMPOTENCY_REPLAYED_HEADER,
  canonicalStringify,
  clearIdempotencyMemoryStore,
  idempotencyMiddleware,
} from './idempotency.middleware';

function createMockReq(options: {
  key?: string;
  userId?: string;
  method?: string;
  baseUrl?: string;
  path?: string;
  body?: unknown;
}): Partial<Request> {
  const headers: Record<string, string> = {};
  if (options.key !== undefined) {
    headers[IDEMPOTENCY_HEADER.toLowerCase()] = options.key;
  }

  return {
    method: options.method ?? 'POST',
    baseUrl: options.baseUrl ?? '/api/v1/transactions',
    path: options.path ?? '/',
    body: options.body ?? { amount: '100000', walletId: 'wallet-1' },
    user: options.userId
      ? {
          id: options.userId,
          email: 'user@finwise.local',
          role: 'USER' as any,
          permissions: ['TRANSACTION_CREATE'],
        }
      : undefined,
    header: jest.fn((name: string) => headers[name.toLowerCase()]) as any,
  };
}

function createMockRes() {
  const emitter = new EventEmitter();
  const headers: Record<string, string> = {};
  let jsonBody: unknown;
  const res: any = {
    statusCode: 200,
    writableEnded: false,
    headers,
    setHeader: jest.fn((name: string, value: string) => {
      headers[name] = value;
      return res;
    }),
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((body: unknown) => {
      jsonBody = body;
      res.writableEnded = true;
      return res;
    }),
    once: emitter.once.bind(emitter),
    emit: emitter.emit.bind(emitter),
    getJsonBody: () => jsonBody,
  };
  return res as Response & { headers: Record<string, string>; getJsonBody: () => unknown; emit: EventEmitter['emit'] };
}

describe('idempotencyMiddleware', () => {
  beforeEach(() => {
    clearIdempotencyMemoryStore();
    jest.restoreAllMocks();
    jest.spyOn(cacheService, 'isUsingRedis').mockReturnValue(false);
    jest.spyOn(cacheService, 'getRedisClient').mockReturnValue(null);
  });

  it('produces identical canonical JSON regardless of object key order', () => {
    const a = canonicalStringify({ b: 2, a: { y: 1, x: 3 } });
    const b = canonicalStringify({ a: { x: 3, y: 1 }, b: 2 });
    expect(a).toBe(b);
  });

  it('passes through untouched when Idempotency-Key header is missing', async () => {
    const req = createMockReq({ userId: 'u1' });
    const res = createMockRes();
    const next = jest.fn();

    await idempotencyMiddleware(req as Request, res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('returns 400 VALIDATION_ERROR for invalid Idempotency-Key format', async () => {
    const req = createMockReq({ userId: 'u1', key: 'invalid key with spaces!' });
    const res = createMockRes();
    const next = jest.fn();

    await idempotencyMiddleware(req as Request, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.getJsonBody()).toMatchObject({
      success: false,
      code: ERROR_CODE.VALIDATION_ERROR,
    });
  });

  it('caches 201 response and replays identical subsequent request with Idempotency-Replayed header', async () => {
    const payload = { amount: '250000', description: 'Coffee' };
    const req1 = createMockReq({ userId: 'u1', key: 'key-replay-1', body: payload });
    const res1 = createMockRes();
    const next1 = jest.fn();

    await idempotencyMiddleware(req1 as Request, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);
    res1.status(201).json({ success: true, data: { id: 'tx-123' } });

    const req2 = createMockReq({ userId: 'u1', key: 'key-replay-1', body: { description: 'Coffee', amount: '250000' } });
    const res2 = createMockRes();
    const next2 = jest.fn();

    await idempotencyMiddleware(req2 as Request, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.setHeader).toHaveBeenCalledWith(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    expect(res2.status).toHaveBeenCalledWith(201);
    expect(res2.getJsonBody()).toEqual({ success: true, data: { id: 'tx-123' } });
  });

  it('returns 422 when reusing key with a different payload', async () => {
    const req1 = createMockReq({ userId: 'u1', key: 'key-diff-1', body: { amount: '100' } });
    const res1 = createMockRes();
    const next1 = jest.fn();

    await idempotencyMiddleware(req1 as Request, res1, next1);
    res1.status(201).json({ success: true, data: { id: 'tx-1' } });

    const req2 = createMockReq({ userId: 'u1', key: 'key-diff-1', body: { amount: '999' } });
    const res2 = createMockRes();
    const next2 = jest.fn();

    await idempotencyMiddleware(req2 as Request, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.status).toHaveBeenCalledWith(422);
    expect(res2.getJsonBody()).toMatchObject({
      success: false,
      code: ERROR_CODE.IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_PAYLOAD,
    });
  });

  it('returns 409 when a concurrent request with the same key is still in progress', async () => {
    const payload = { amount: '50000' };
    const req1 = createMockReq({ userId: 'u1', key: 'key-inflight-1', body: payload });
    const res1 = createMockRes();
    const next1 = jest.fn();

    await idempotencyMiddleware(req1 as Request, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);

    const req2 = createMockReq({ userId: 'u1', key: 'key-inflight-1', body: payload });
    const res2 = createMockRes();
    const next2 = jest.fn();

    await idempotencyMiddleware(req2 as Request, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.status).toHaveBeenCalledWith(409);
    expect(res2.getJsonBody()).toMatchObject({
      success: false,
      code: ERROR_CODE.IDEMPOTENCY_REQUEST_IN_PROGRESS,
    });
  });

  it('releases lock on 5xx responses so retrying with the same key succeeds', async () => {
    const payload = { amount: '75000' };
    const req1 = createMockReq({ userId: 'u1', key: 'key-5xx-1', body: payload });
    const res1 = createMockRes();
    const next1 = jest.fn();

    await idempotencyMiddleware(req1 as Request, res1, next1);
    res1.status(500).json({ success: false, message: 'DB error' });

    const req2 = createMockReq({ userId: 'u1', key: 'key-5xx-1', body: payload });
    const res2 = createMockRes();
    const next2 = jest.fn();

    await idempotencyMiddleware(req2 as Request, res2, next2);
    expect(next2).toHaveBeenCalledTimes(1);
    res2.status(201).json({ success: true, data: { id: 'tx-retry-ok' } });

    const req3 = createMockReq({ userId: 'u1', key: 'key-5xx-1', body: payload });
    const res3 = createMockRes();
    const next3 = jest.fn();

    await idempotencyMiddleware(req3 as Request, res3, next3);
    expect(next3).not.toHaveBeenCalled();
    expect(res3.setHeader).toHaveBeenCalledWith(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    expect(res3.getJsonBody()).toEqual({ success: true, data: { id: 'tx-retry-ok' } });
  });

  it('uses Redis SET NX and replays stored response when Redis is connected', async () => {
    const store = new Map<string, string>();
    const fakeRedis = {
      set: jest.fn(async (k: string, v: string, _ex?: string, _ttl?: number, nx?: string) => {
        if (nx === 'NX' && store.has(k)) return null;
        store.set(k, v);
        return 'OK';
      }),
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      del: jest.fn(async (k: string) => {
        store.delete(k);
        return 1;
      }),
    };
    jest.spyOn(cacheService, 'isUsingRedis').mockReturnValue(true);
    jest.spyOn(cacheService, 'getRedisClient').mockReturnValue(fakeRedis as any);

    const req1 = createMockReq({ userId: 'u1', key: 'redis-key-1', body: { amount: '123' } });
    const res1 = createMockRes();
    const next1 = jest.fn();

    await idempotencyMiddleware(req1 as Request, res1, next1);
    expect(next1).toHaveBeenCalledTimes(1);
    res1.status(201).json({ success: true, data: { id: 'tx-redis-1' } });
    // Flush async completion hook
    await new Promise((resolve) => setImmediate(resolve));

    const req2 = createMockReq({ userId: 'u1', key: 'redis-key-1', body: { amount: '123' } });
    const res2 = createMockRes();
    const next2 = jest.fn();

    await idempotencyMiddleware(req2 as Request, res2, next2);
    expect(next2).not.toHaveBeenCalled();
    expect(res2.setHeader).toHaveBeenCalledWith(IDEMPOTENCY_REPLAYED_HEADER, 'true');
    expect(res2.getJsonBody()).toEqual({ success: true, data: { id: 'tx-redis-1' } });
  });

  it('fails open when Redis throws an error', async () => {
    const brokenRedis = {
      set: jest.fn(async () => {
        throw new Error('Redis connection reset');
      }),
      get: jest.fn(),
      del: jest.fn(),
    };
    jest.spyOn(cacheService, 'isUsingRedis').mockReturnValue(true);
    jest.spyOn(cacheService, 'getRedisClient').mockReturnValue(brokenRedis as any);

    const req = createMockReq({ userId: 'u1', key: 'redis-down-1', body: { amount: '123' } });
    const res = createMockRes();
    const next = jest.fn();

    await idempotencyMiddleware(req as Request, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });
});
