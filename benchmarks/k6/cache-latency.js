import http from 'k6/http';
import { check } from 'k6';
import { Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:8888/api/v1';
const USER_EMAIL = __ENV.USER_EMAIL || 'user@finwise.local';
const USER_PASSWORD = __ENV.USER_PASSWORD || 'User@123456';
const MODE = __ENV.MODE || 'redis';
const VUS = Number(__ENV.VUS || 20);
const DURATION = __ENV.DURATION || '15s';

const overviewLatency = new Trend('overview_latency', true);
const cashflowLatency = new Trend('cashflow_latency', true);

export const options = {
  vus: VUS,
  duration: DURATION,
  thresholds: {
    http_req_failed: ['rate<0.01'],
  },
};

function authHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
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

  if (MODE === 'redis') {
    // Warm cache entries before measuring steady-state Redis hit latency
    http.get(`${BASE_URL}/reports/overview?period=MONTH`, { headers: authHeaders(token) });
    http.get(`${BASE_URL}/reports/cash-flow?period=MONTH`, { headers: authHeaders(token) });
  }

  return { token };
}

export default function (data) {
  const headers = authHeaders(data.token);

  const overviewRes = http.get(`${BASE_URL}/reports/overview?period=MONTH`, { headers });
  overviewLatency.add(overviewRes.timings.duration);
  check(overviewRes, { 'overview 200': (r) => r.status === 200 });

  const cashflowRes = http.get(`${BASE_URL}/reports/cash-flow?period=MONTH`, { headers });
  cashflowLatency.add(cashflowRes.timings.duration);
  check(cashflowRes, { 'cash-flow 200': (r) => r.status === 200 });
}

function stat(metric, key) {
  const value = metric?.values?.[key];
  return typeof value === 'number' ? Number(value.toFixed(2)) : 0;
}

export function handleSummary(data) {
  const overview = data.metrics.overview_latency;
  const cashflow = data.metrics.cashflow_latency;
  const reqs = data.metrics.http_reqs;
  const failed = data.metrics.http_req_failed;

  const result = {
    mode: MODE,
    vus: VUS,
    duration: DURATION,
    totalRequests: reqs?.values?.count ?? 0,
    rps: stat(reqs, 'rate'),
    errorRate: stat(failed, 'rate'),
    overview: {
      avgMs: stat(overview, 'avg'),
      p50Ms: stat(overview, 'med'),
      p95Ms: stat(overview, 'p(95)'),
      p99Ms: stat(overview, 'p(99)'),
    },
    cashflow: {
      avgMs: stat(cashflow, 'avg'),
      p50Ms: stat(cashflow, 'med'),
      p95Ms: stat(cashflow, 'p(95)'),
      p99Ms: stat(cashflow, 'p(99)'),
    },
  };

  const md = [
    `### Cache Latency Benchmark (${MODE.toUpperCase()})`,
    `- VUs: \`${VUS}\` | Duration: \`${DURATION}\` | Total reqs: \`${result.totalRequests}\` | Throughput: \`${result.rps} req/s\` | Error rate: \`${(result.errorRate * 100).toFixed(2)}%\``,
    '',
    '| Endpoint | Avg (ms) | p50 (ms) | p95 (ms) | p99 (ms) |',
    '| :--- | ---: | ---: | ---: | ---: |',
    `| \`GET /reports/overview\` | ${result.overview.avgMs} | ${result.overview.p50Ms} | ${result.overview.p95Ms} | ${result.overview.p99Ms} |`,
    `| \`GET /reports/cash-flow\` | ${result.cashflow.avgMs} | ${result.cashflow.p50Ms} | ${result.cashflow.p95Ms} | ${result.cashflow.p99Ms} |`,
    '',
    `BENCHMARK_LATENCY_RESULT=${JSON.stringify(result)}`,
    '',
  ].join('\n');

  return {
    stdout: md,
  };
}
