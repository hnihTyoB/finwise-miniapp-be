import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:8888/api/v1';
const USER_EMAIL = __ENV.USER_EMAIL || 'user@finwise.local';
const USER_PASSWORD = __ENV.USER_PASSWORD || 'User@123456';
const CONCURRENT_DEBIT_VUS = Number(__ENV.CONCURRENT_DEBIT_VUS || 50);
const CONCURRENT_TRANSFER_VUS = Number(__ENV.CONCURRENT_TRANSFER_VUS || 20);
const IDEMPOTENCY_BURST_VUS = Number(__ENV.IDEMPOTENCY_BURST_VUS || 20);
const DEBIT_AMOUNT = Number(__ENV.DEBIT_AMOUNT || 10000);
const TRANSFER_AMOUNT = Number(__ENV.TRANSFER_AMOUNT || 10000);
const BURST_AMOUNT = Number(__ENV.BURST_AMOUNT || 50000);
const INITIAL_BALANCE = 100000000;
const BURST_KEY = 'k6-idem-burst-fixed-key';
const TODAY = new Date().toISOString().slice(0, 10);

const debitSuccess = new Counter('debit_success');
const debitConflict = new Counter('debit_conflict_retry_exhausted');
const transferSuccess = new Counter('transfer_success');
const transferConflict = new Counter('transfer_conflict_retry_exhausted');
const burstFreshCreated = new Counter('burst_fresh_created');
const burstReplayed = new Counter('burst_replayed');
const burstInProgress = new Counter('burst_in_progress');
const burstUnexpected = new Counter('burst_unexpected');

export const options = {
  scenarios: {
    concurrent_debits: {
      executor: 'per-vu-iterations',
      exec: 'runConcurrentDebit',
      vus: CONCURRENT_DEBIT_VUS,
      iterations: 1,
      startTime: '0s',
    },
    concurrent_transfers: {
      executor: 'per-vu-iterations',
      exec: 'runConcurrentTransfer',
      vus: CONCURRENT_TRANSFER_VUS,
      iterations: 1,
      startTime: '6s',
    },
    idempotency_burst: {
      executor: 'per-vu-iterations',
      exec: 'runIdempotencyBurst',
      vus: IDEMPOTENCY_BURST_VUS,
      iterations: 1,
      startTime: '12s',
    },
  },
  thresholds: {
    debit_success: ['count>0'],
    transfer_success: ['count>0'],
    burst_fresh_created: ['count==1'],
    burst_unexpected: ['count==0'],
  },
};

function authHeaders(token, idemKey) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (idemKey) {
    headers['Idempotency-Key'] = idemKey;
  }
  return headers;
}

export function setup() {
  const loginRes = http.post(
    `${BASE_URL}/auth/login`,
    JSON.stringify({ email: USER_EMAIL, password: USER_PASSWORD }),
    { headers: { 'Content-Type': 'application/json' } },
  );
  if (loginRes.status !== 200) {
    throw new Error(`Login failed: ${loginRes.status} ${loginRes.body}`);
  }
  const token = loginRes.json('data.accessToken');

  const suffix = Date.now();
  const srcRes = http.post(
    `${BASE_URL}/wallets`,
    JSON.stringify({
      name: `k6-source-${suffix}`,
      balance: INITIAL_BALANCE.toFixed(2),
      currency: 'VND',
    }),
    { headers: authHeaders(token) },
  );
  if (srcRes.status !== 201) {
    throw new Error(`Create source wallet failed: ${srcRes.status} ${srcRes.body}`);
  }

  const dstRes = http.post(
    `${BASE_URL}/wallets`,
    JSON.stringify({
      name: `k6-target-${suffix}`,
      balance: '0.00',
      currency: 'VND',
    }),
    { headers: authHeaders(token) },
  );
  if (dstRes.status !== 201) {
    throw new Error(`Create target wallet failed: ${dstRes.status} ${dstRes.body}`);
  }

  const catRes = http.get(`${BASE_URL}/categories?type=EXPENSE&limit=50`, {
    headers: authHeaders(token),
  });
  if (catRes.status !== 200) {
    throw new Error(`Fetch categories failed: ${catRes.status} ${catRes.body}`);
  }
  const categories = catRes.json('data');
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new Error('No EXPENSE category found for benchmark');
  }

  return {
    token,
    sourceWalletId: srcRes.json('data.id'),
    targetWalletId: dstRes.json('data.id'),
    categoryId: categories[0].id,
    initialBalance: INITIAL_BALANCE,
    runId: String(suffix),
  };
}

export function runConcurrentDebit(data) {
  const res = http.post(
    `${BASE_URL}/transactions`,
    JSON.stringify({
      walletId: data.sourceWalletId,
      categoryId: data.categoryId,
      type: 'EXPENSE',
      amount: DEBIT_AMOUNT.toFixed(2),
      description: `k6-debit-${data.runId}-vu${__VU}`,
      date: TODAY,
    }),
    { headers: authHeaders(data.token, `k6-debit-${data.runId}-vu${__VU}`) },
  );

  if (res.status === 201) {
    debitSuccess.add(1);
  } else {
    debitConflict.add(1);
  }

  check(res, {
    'debit handled cleanly (201 or serialization conflict)': (r) =>
      r.status === 201 || r.status === 409 || r.status === 500,
  });
}

export function runConcurrentTransfer(data) {
  const res = http.post(
    `${BASE_URL}/transfers`,
    JSON.stringify({
      sourceWalletId: data.sourceWalletId,
      destinationWalletId: data.targetWalletId,
      amount: TRANSFER_AMOUNT.toFixed(2),
      note: `k6-transfer-${data.runId}-vu${__VU}`,
      transferredAt: TODAY,
    }),
    { headers: authHeaders(data.token, `k6-transfer-${data.runId}-vu${__VU}`) },
  );

  if (res.status === 201) {
    transferSuccess.add(1);
  } else {
    transferConflict.add(1);
  }

  check(res, {
    'transfer handled cleanly (201 or serialization conflict)': (r) =>
      r.status === 201 || r.status === 409 || r.status === 500,
  });
}

export function runIdempotencyBurst(data) {
  const res = http.post(
    `${BASE_URL}/transactions`,
    JSON.stringify({
      walletId: data.sourceWalletId,
      categoryId: data.categoryId,
      type: 'EXPENSE',
      amount: BURST_AMOUNT.toFixed(2),
      description: `k6-idem-burst-${data.runId}`,
      date: TODAY,
    }),
    { headers: authHeaders(data.token, `${BURST_KEY}-${data.runId}`) },
  );

  const replayed = res.headers['Idempotency-Replayed'] === 'true'
    || res.headers['idempotency-replayed'] === 'true';

  if (res.status === 201 && !replayed) {
    burstFreshCreated.add(1);
  } else if (res.status === 201 && replayed) {
    burstReplayed.add(1);
  } else if (res.status === 409) {
    burstInProgress.add(1);
  } else {
    burstUnexpected.add(1);
  }
}

export function teardown(data) {
  const srcRes = http.get(`${BASE_URL}/wallets/${data.sourceWalletId}`, {
    headers: authHeaders(data.token),
  });
  const dstRes = http.get(`${BASE_URL}/wallets/${data.targetWalletId}`, {
    headers: authHeaders(data.token),
  });
  const txRes = http.get(
    `${BASE_URL}/transactions?walletId=${data.sourceWalletId}&limit=100`,
    { headers: authHeaders(data.token) },
  );
  const trRes = http.get(
    `${BASE_URL}/transfers?walletId=${data.sourceWalletId}&limit=100`,
    { headers: authHeaders(data.token) },
  );

  const srcBalance = Number(srcRes.json('data.balance'));
  const dstBalance = Number(dstRes.json('data.balance'));
  const transactions = txRes.json('data') || [];
  const allTransfers = trRes.json('data') || [];
  const transfers = allTransfers.filter((tr) => tr.sourceWalletId === data.sourceWalletId);

  const totalTxDebits = transactions.reduce((sum, tx) => sum + Number(tx.amount), 0);
  const totalTransfers = transfers.reduce((sum, tr) => sum + Number(tr.amount), 0);
  const burstTransactions = transactions.filter(
    (tx) => tx.description === `k6-idem-burst-${data.runId}`,
  );
  const regularDebitCount = transactions.length - burstTransactions.length;

  const expectedSourceBalance = data.initialBalance - totalTxDebits - totalTransfers;
  const expectedTargetBalance = totalTransfers;
  const sourceBalanceDrift = Math.round((srcBalance - expectedSourceBalance) * 100) / 100;
  const targetBalanceDrift = Math.round((dstBalance - expectedTargetBalance) * 100) / 100;

  const summary = {
    concurrentDebitVUs: CONCURRENT_DEBIT_VUS,
    persistedDebits: regularDebitCount,
    concurrentTransferVUs: CONCURRENT_TRANSFER_VUS,
    persistedTransfers: transfers.length,
    idempotencyBurstVUs: IDEMPOTENCY_BURST_VUS,
    idempotencyBurstCreated: burstTransactions.length,
    initialBalance: data.initialBalance,
    finalSourceBalance: srcBalance,
    expectedSourceBalance,
    sourceBalanceDrift,
    finalTargetBalance: dstBalance,
    expectedTargetBalance,
    targetBalanceDrift,
  };

  console.log(`BENCHMARK_CONCURRENCY_RESULT=${JSON.stringify(summary)}`);

  if (sourceBalanceDrift !== 0 || targetBalanceDrift !== 0) {
    throw new Error(
      `BALANCE DRIFT DETECTED! sourceDrift=${sourceBalanceDrift}, targetDrift=${targetBalanceDrift}`,
    );
  }
  if (burstTransactions.length !== 1) {
    throw new Error(
      `IDEMPOTENCY BURST VIOLATION! Expected 1 persisted transaction, got ${burstTransactions.length}`,
    );
  }
}
