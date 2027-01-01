# FinWise Backend `k6` Benchmarks

Two reproducible load & correctness benchmarks verifying:
1. **`cache-latency.js`** — `p50 / p95 / p99` latency and throughput of `GET /reports/overview` and `GET /reports/cash-flow` with cache disabled (`CACHE_ENABLED=false`, pure PostgreSQL) vs Redis cache enabled (`REDIS_ENABLED=true CACHE_ENABLED=true`).
2. **`concurrency-wallet.js`** — Fires 50 concurrent debits, 20 concurrent transfers, and a 20-VU identical `Idempotency-Key` burst against the same wallet, verifying:
   - `sourceBalanceDrift === 0` and `targetBalanceDrift === 0` (Serializable ACID isolation)
   - `idempotencyBurstCreated === 1` (zero duplicate debits on double-submit bursts)

## Run via GitHub Actions (Recommended)
Trigger the **FinWise k6 Benchmarks** workflow (`.github/workflows/benchmark.yml`) manually from GitHub Actions (`workflow_dispatch`). It spins up clean `postgres:16-alpine` and `redis:7-alpine` containers, seeds the DB, runs both phases, and prints Markdown tables directly to the job summary.

## Run Locally with Docker (`grafana/k6`)
Ensure the backend is running against a **disposable local database** (never run against production/Supabase):

```bash
# Phase A: Cache latency (start BE with CACHE_ENABLED=false for uncached, or REDIS_ENABLED=true CACHE_ENABLED=true for redis)
docker run --rm --network host -i grafana/k6 run -e MODE=uncached -e BASE_URL=http://127.0.0.1:8888/api/v1 - < benchmarks/k6/cache-latency.js
docker run --rm --network host -i grafana/k6 run -e MODE=redis    -e BASE_URL=http://127.0.0.1:8888/api/v1 - < benchmarks/k6/cache-latency.js

# Phase B: Concurrency & Idempotency burst
docker run --rm --network host -i grafana/k6 run -e BASE_URL=http://127.0.0.1:8888/api/v1 - < benchmarks/k6/concurrency-wallet.js
```
