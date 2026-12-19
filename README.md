# Escrow Backend

Express + TypeScript backend for the Soroban milestone escrow platform.

## Tech Stack

- Node.js + Express
- TypeScript
- Stellar SDK
- Soroban RPC

## Table of Contents

- [Setup](#setup)
- [Architecture](#architecture)
- [API Documentation](#api-documentation)
- [API Endpoints](#api-endpoints)
  - [System & Health](#system--health)
    - [GET /health](#get-health)
  - [Jobs API](#jobs-api)
    - [GET /api/jobs/:contractId](#get-apijobscontractid)
    - [GET /api/jobs/by-wallet/:address](#get-apijobsby-walletaddress)
    - [POST /api/jobs/create-job-draft](#post-apijobscreate-job-draft)
    - [GET /api/jobs/drafts/:id](#get-apijobsdraftsid)
    - [GET /api/jobs/query](#get-apijobsquery-and-post-apijobsquery)
    - [GET /api/jobs/whitelisted-tokens](#get-apijobswhitelisted-tokens)
    - [GET /api/jobs/:contractId/history](#get-apijobscontractidhistory)
    - [GET /api/jobs/:contractId/fee-preview](#get-apijobscontractidfee-preview)
    - [GET /api/jobs/:contractId/whitelist](#get-apijobscontractidwhitelist)
    - [POST /api/jobs/:contractId/whitelist/update](#post-apijobscontractidwhitelistupdate)
    - [POST /api/jobs/build-tx](#post-apijobsbuild-tx)
    - [POST /api/jobs/:contractId/milestones/:index/partial-release](#post-apijobscontractidmilestonesindexpartial-release)
    - [GET /api/jobs/:contractId/milestones/:index/time-remaining](#get-apijobscontractidmilestonesindextime-remaining)
    - [POST /api/jobs/:contractId/milestones/:index/claim-auto-release](#post-apijobscontractidmilestonesindexclaim-auto-release)
    - [POST /api/jobs/submit](#post-apijobssubmit)
    - [GET /api/jobs/tx/:hash](#get-apijobstxhash)
  - [Admin API](#admin-api)
    - [GET /api/admin/indexer-status](#get-apiadminindexer-status)
    - [POST /api/admin/undecodable-events/retry](#post-apiadminundecodable-eventsretry)
    - [GET /api/admin/metrics](#get-apiadminmetrics)
    - [GET /api/admin/overview](#get-apiadminoverview)
    - [GET /api/admin/jobs](#get-apiadminjobs)
    - [GET /api/admin/webhook-subscriptions](#get-apiadminwebhook-subscriptions)
    - [GET /api/admin/webhook-subscriptions/:id/deliveries](#get-apiadminwebhook-subscriptionsiddeliveries)
    - [POST /api/admin/webhook-subscriptions/:id/rotate-secret](#post-apiadminwebhook-subscriptionsidrotate-secret)
    - [POST /api/admin/backfill](#post-apiadminbackfill)
    - [GET /api/admin/backfill](#get-apiadminbackfill)
    - [GET /api/admin/contracts](#get-apiadmincontracts)
    - [POST /api/admin/contracts](#post-apiadmincontracts)
    - [DELETE /api/admin/contracts/:contractId](#delete-apiadmincontractscontractid)
  - [Webhooks API](#webhooks-api)
    - [POST /api/webhooks/subscribe](#post-apiwebhookssubscribe)
    - [POST /api/webhooks/unsubscribe](#post-apiwebhooksunsubscribe)
    - [GET /api/webhooks/subscriptions](#get-apiwebhookssubscriptions)
- [Error Responses](#error-responses)
- [Related Repos](#related-repos)

## Setup

```bash
npm install
cp .env.example .env  # configure required production / local keys
npm run dev
```

### Request body size

JSON request bodies are limited by `JSON_BODY_LIMIT` (default `64kb`, passed to
`express.json()`). Requests above the limit return `413` with the standard JSON
error envelope: `{ "success": false, "error": "Payload too large" }`.

`CONTRACT_ID` is read through the central config getter, so `/health`, the
indexer and the route layer always see the current value, even when the
environment changes after module import.

## Architecture

- [Architecture overview](./docs/ARCHITECTURE.md) — live request/indexer paths and reachability table
- [CSV serialization guide](./docs/CSV_SERIALIZATION_GUIDE.md)
- [Webhook delivery](./docs/webhooks.md) — event types, payload shapes, retry policy, idempotency
- [OpenAPI 3.0 specification](./docs/openapi.yaml) — complete machine-readable route definitions, parameter schemas, and response shapes

### Webhook idempotency

Webhooks are delivered at least once, so receivers must tolerate duplicates.
Each POST body includes an `event_id`, and each request carries:

- `X-Milesto-Event-Id`: stable per on-chain event (the RPC event id; events indexed before it was stored use `<contract_id>:<ledger_sequence>:<event_type>`). **Dedupe on this.**
- `X-Milesto-Delivery-Id`: UUID per logical delivery (event to subscriber), constant across all of its retries, including those made by the background retry sweep.
- `X-Milesto-Delivery-Attempt`: the attempt number, starting at `1`.

See [docs/webhooks.md](./docs/webhooks.md#idempotency) for the full contract.

## API Documentation

The complete OpenAPI specification is maintained in [docs/openapi.yaml](./docs/openapi.yaml).

### API Versioning

New integrations should use `/api/v1`. Existing `/api` routes remain available
for backwards compatibility and return `Deprecation: true`.

### Authentication Model

- **Public endpoints**: Endpoints that simulate public contract reads (`/api/jobs/:contractId`, `/api/jobs/by-wallet/:address`, `/api/jobs/:contractId/whitelist`, etc.) or construct unsigned transactions for the caller's wallet to sign require no API key.
- **Admin endpoints**: `/api/admin/*` requires an admin key passed via `x-api-key: <ADMIN_API_KEY>` or `Authorization: Bearer <ADMIN_API_KEY>`.
- **Client endpoints**: When `API_KEYS` is configured, client integrations pass their key via `x-api-key: <API_KEY>`.

---

## API Endpoints

### System & Health

#### GET /health

Check server and contract configuration health.
- **Auth**: None (Public)
- **Response**: `{ "status": "ok", "contract": "<CONTRACT_ID>" }`

---

### Jobs API

#### GET /api/jobs/:contractId

Get current job state simulated directly from the Soroban contract.
- **Auth**: None (Public read)
- **Rate Limit**: 30 requests / minute (`JOB_CONTRACT_RATE_MAX`)
- **Params**: `contractId` (Stellar contract C... address)

#### GET /api/jobs/by-wallet/:address

Get indexed jobs associated with a participant wallet address (as client, freelancer, or arbiter).
- **Auth**: None (Public read)
- **Rate Limit**: 30 requests / minute (`BY_WALLET_RATE_LIMIT_MAX`)
- **Params**: `address` (Stellar G... account address)
- **Query**: `page` (default: 1), `limit` (default: 10, max: 100), `role` (`client` | `freelancer` | `arbiter`), `state` (`open` | `closed`), `cursor` (opaque base64 pagination cursor), `q` (3–56 char prefix search on contract ID or participant address)

#### POST /api/jobs/create-job-draft

Validate and persist an off-chain job escrow draft before deploying on-chain.
- **Auth**: None (Public)
- **Rate Limit**: 5 requests / minute (`CREATE_JOB_DRAFT_RATE_MAX`)
- **Body**: `{ client, freelancer, arbiter, token, autoReleaseDays?, milestones: [{ amount, description? }] }`

#### GET /api/jobs/drafts/:id

Fetch a job draft saved by `create-job-draft` (#667).
- **Auth**: None (Public)
- **Response**: the stored draft, or `404` when no draft has that ID

#### GET /api/jobs/query and POST /api/jobs/query

Execute read-only simulation queries against a Soroban contract.
- **Auth**: None (Public)
- **Rate Limit**: 30 requests / minute (`JOB_CONTRACT_RATE_MAX`)
- **Body/Query**: `contractId` (required), `method` (required), `args` (optional, build-tx argument format)
- **Allowed methods**: `get_escrow_state`, `is_emergency_paused`, `is_paused` (compat alias of `is_emergency_paused`), `get_whitelisted_tokens`, `get_platform_fee_allocation`, `get_reputation(address)`, `get_revision_count(u32)`
- **Args**: only `get_reputation` (`[{ "type":"address", "value":"G..." }]`) and `get_revision_count` (`[{ "type":"u32", "value":0 }]`) accept arguments; other methods reject non-empty `args`.
- **Response**: `{ success: true, data: { contractId, method, result } }` where `result` is the decoded contract return value (i128/u64 values are returned as strings).

#### GET /api/jobs/whitelisted-tokens

Frontend query alias to fetch accepted token contract IDs for a contract.
- **Auth**: None (Public)
- **Query**: `contractId` (required)

#### GET /api/jobs/:contractId/history

Fetch indexed contract lifecycle events (funded, milestone approved, completed, etc.).
- **Auth**: None (Public)
- **Query**: `page` (default: 1), `limit` (default: 10, max: 100), `order` (`asc`/`desc`; `desc` under `/api/v1`, `asc` on the legacy path), `before`/`after` (event row id cursors), `includeTotal` (set `true` to compute `total`)
- **Response**: `{ success: true, data: { events, page, limit, nextCursor, total? } }`. Each event is `{ eventId, eventType, ledger, timestamp, txHash, data }` with `data` parsed into an object.

#### GET /api/jobs/:contractId/fee-preview

Calculate the platform fee breakdown for a specified amount.
- **Auth**: None (Public)
- **Query**: `amount` (required)

#### GET /api/jobs/:contractId/whitelist

Get the list of whitelisted payment token contract addresses accepted by the escrow contract.
- **Auth**: None (Public)
- **Rate Limit**: 20 requests / minute (`JOB_WHITELIST_RATE_MAX`)

#### POST /api/jobs/:contractId/whitelist/update

Build an unsigned transaction to add or remove whitelisted tokens.
- **Auth**: None (Public; wallet signature required on-chain)
- **Rate Limit**: 10 requests / minute (`JOB_WHITELIST_UPDATE_RATE_MAX`)
- **Body**: `{ token, action: "add" | "remove", adminAddress }` or `{ addresses: [...] }`

#### POST /api/jobs/build-tx

Build an unsigned transaction XDR for authorized contract entrypoints.
- **Auth**: None (Public; caller wallet signs)
- **Rate Limit**: 20 requests / minute (`BUILD_TX_RATE_MAX`)
- **Body**: `{ contractId, method, args, sourceAddress }`; each arg is `{ type, value }` with `type` one of `address`, `i128`, `u32`, `u64`, `bool`, `bytes` (hex string) or `vec`
- **Response**: `{ success: true, data: { xdr } }`

#### POST /api/jobs/:contractId/milestones/:index/partial-release

Build an unsigned transaction XDR for partial milestone release.
- **Auth**: None (Public; caller wallet signs)
- **Rate Limit**: 10 requests / minute (`PARTIAL_RELEASE_RATE_MAX`)
- **Params**: `contractId`, `index` (milestone index)
- **Body**: `{ amount, sourceAddress }`
- **Response**: `{ success: true, data: { xdr } }`

#### GET /api/jobs/:contractId/milestones/:index/time-remaining (and /auto-release)

Get seconds remaining until an unapproved milestone is eligible for auto-release.
Also available via alias route `GET /api/jobs/:contractId/milestones/:index/auto-release`.
- **Auth**: None (Public)
- **Rate Limit**: 60 requests / minute (`TIME_REMAINING_RATE_MAX`)
- **Params**: `contractId`, `index` (milestone index)

#### POST /api/jobs/:contractId/milestones/:index/claim-auto-release

Build an unsigned transaction XDR to claim an auto-released milestone.
- **Auth**: None (Public; caller wallet signs)
- **Rate Limit**: 10 requests / minute (`CLAIM_AUTO_RELEASE_RATE_MAX`)
- **Params**: `contractId`, `index`
- **Body**: `{ sourceAddress }`
- **Response**: `{ success: true, data: { xdr } }`

#### POST /api/jobs/submit

Submit a signed transaction to the Stellar network and return execution status.
- **Auth**: None (Public)
- **Rate Limit**: 5 requests / minute (`SUBMIT_RATE_MAX`)
- **Body**: `{ signedXdr, sourceAddress? }`
- **Errors**: `400` when `signedXdr` is not a decodable transaction. When the network rejects the transaction, `{ success: false, error, errorCode? }` where `errorCode` is the network result code (e.g. `tx_bad_seq`); rejections without a more specific status are `422 "Transaction rejected by network"`.

#### GET /api/jobs/tx/:hash

Status of a transaction submitted via `/api/jobs/submit`. A `PENDING` submit only means the transaction was queued; poll this until it is `SUCCESS` or `FAILED`.
- **Auth**: None (Public)
- **Rate Limit**: 30 requests / minute (`JOB_CONTRACT_RATE_MAX`)
- **Params**: `hash` (64 hex characters)
- **Response**: `{ success: true, data: { status, ledger, createdAt, resultCode, error? } }` where `status` is `NOT_FOUND`, `SUCCESS` or `FAILED`; `error` is set only for `FAILED` (the contract error's message, e.g. `Escrow is already funded`; `Contract execution reverted (error code N)` for an unknown code; otherwise `Transaction failed on-chain`). Terminal states are cached for 60s; `NOT_FOUND` is never cached.

```js
async function waitForTx(hash, { intervalMs = 2000, timeoutMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`/api/jobs/tx/${hash}`);
    const { data } = await res.json();
    if (data.status !== "NOT_FOUND") return data; // SUCCESS or FAILED
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("Transaction not confirmed in time");
}
```

---

### Admin API

#### GET /api/admin/indexer-status

Retrieve indexer health, current ledger, event counters, uptime, and reconciliation status.
- **Auth**: Admin API Key (`x-api-key: <ADMIN_API_KEY>` or `Bearer`)
- **Response**: `{ success: true, data: { lastIndexedLedger, totalEvents, uptimeSeconds, lastEventAt, eventsByType, skippedLedgerRange, undecodableEvents, reconciliation, failedDeliveries, deadDeliveries, consecutiveFailures, lastSuccessfulPollAt, pollIntervalMs, ledgerLag } }` (`ledgerLag` is `null` when the RPC head cannot be read)

#### POST /api/admin/undecodable-events/retry

Re-decode events that were parked in `undecodable_events` after a decoder failure (#933). Recovered events are inserted through the normal indexer path (participants, cache invalidation and webhooks) and removed from the table.
- **Auth**: Admin API Key
- **Response**: `{ success: true, retried, recovered, stillFailing }`

#### GET /api/admin/metrics

Snapshot of the indexer metrics collector.
- **Auth**: Admin API Key
- **Response**: `{ success: true, metrics }`; `500` if the metrics cannot be collected

#### GET /api/admin/overview

Platform activity overview with job counts by state (`open`, `closed`, `disputed`) and a 30-day UTC daily series of created jobs and funded/released volume per token, cached for 5 minutes (#1174). Also available without an admin key at `GET /api/stats/overview`.
- **Auth**: Admin API Key (`GET /api/admin/overview`) / Public (`GET /api/stats/overview`)
- **Response**: `{ success: true, data: { jobs: { open, closed, disputed }, days: [{ date, jobsCreated, funded, released }], updatedAt } }`

#### GET /api/admin/jobs

Monitored jobs with their participants, latest event and open-dispute flag, newest activity first (#961).
- **Auth**: Admin API Key
- **Query**: `status` (`disputed`, `active` or `completed`, optional), `limit` (1–100, default 20), `cursor` (the previous page's `nextCursor`)
- **Response**: `{ success: true, jobs, nextCursor }`; `400` for an unknown `status`

#### GET /api/admin/webhook-subscriptions

Every webhook subscription, plus the `active` and `disabled` subsets. A subscription is auto-disabled after `WEBHOOK_DISABLE_AFTER` consecutive failed deliveries (#701); subscribing again re-enables it.
- **Auth**: Admin API Key
- **Response**: `{ success: true, subscriptions, active, disabled }`

#### GET /api/admin/webhook-subscriptions/:id/deliveries

One subscription delivery history for "we never got the webhook" reports (#941): its `webhook_deliveries` rows newest first, joined to the event (`eventType`, `ledgerSequence`, `eventId`) plus the deterministic `X-Milesto-Delivery-Id` as `deliveryId`. The webhook URL query string is masked.
- **Auth**: Admin API Key
- **Query**: `status` (`pending`, `delivered`, `failed` or `dead`, optional), `limit` (1–200, default 50), `before` (the previous page `nextBefore`)
- **Response**: `{ success: true, subscription, deliveries, nextBefore }`; `404` for an unknown subscription, `400` for a bad query

#### POST /api/admin/webhook-subscriptions/:id/rotate-secret

Replace the secret that signs this subscription's deliveries and return the new one, once (#1140). Later deliveries carry `X-Webhook-Signature` computed with the new secret only. See [docs/webhooks.md](docs/webhooks.md#delivery-signatures-694-1140).
- **Auth**: Admin API Key
- **Response**: `{ success: true, subscription_id, signing_secret }`; `404` for an unknown subscription

#### POST /api/admin/backfill

Import a historical ledger range in the background (#703). One backfill runs at a time.
- **Auth**: Admin API Key
- **Body**: `{ startLedger, endLedger, contractId? }` (inclusive range; `contractId` limits the import to one contract)
- **Response**: `202` with the job ID; `409` while another backfill is running; `400` for an invalid range

#### GET /api/admin/backfill

Status of the current or last backfill: `running`, `done` or `failed`, with `eventsFound` / `eventsImported`, or `{ status: "idle" }`.
- **Auth**: Admin API Key

#### GET /api/admin/contracts

List the contracts the indexer monitors, with label, active flag, ledger pointer and start ledger (#659).
- **Auth**: Admin API Key

#### POST /api/admin/contracts

Register a contract for indexing (#659).
- **Auth**: Admin API Key
- **Body**: `{ contractId, label?, startLedger? }`
- **Response**: `201` with the registered contract

#### DELETE /api/admin/contracts/:contractId

Stop indexing a contract (#659).
- **Auth**: Admin API Key

---

### Webhooks API

#### POST /api/webhooks/subscribe

Register a webhook URL to receive real-time notifications for contract events.
- **Auth**: None (Public)
- **Body**: `{ contract_id, webhook_url, event_types?: [...] }`
- **Response**: `{ success: true, subscription, signing_secret?, traceId }`. `signing_secret` is returned only by the call that creates it; deliveries are signed with it (`X-Webhook-Signature`, `X-Webhook-Timestamp`, see [docs/webhooks.md](docs/webhooks.md#delivery-signatures-694-1140)) (#1140)

#### POST /api/webhooks/unsubscribe

Unsubscribe an existing webhook registration.
- **Auth**: None (Public)
- **Body**: `{ contract_id, webhook_url }`

#### POST /api/webhooks/test

Send a test ping to a webhook endpoint without creating a delivery row (#858).
- **Auth**: Admin
- **Body**: `{ contract_id, webhook_url }`

#### POST /api/admin/webhook-deliveries/replay

Reset dead (or matching) webhook deliveries so they are retried.
- **Auth**: Admin

#### GET /api/admin/audit-log

List recorded administrative actions (#928).
- **Auth**: Admin

#### GET /api/webhooks/subscriptions

List the webhook subscriptions for a contract (#705). Query strings in webhook URLs are masked.
- **Auth**: API Key
- **Query**: `?contract_id=C...`
- **Response**: `{ success: true, data: { subscriptions: [{ id, webhook_url, event_types, created_at }] } }`

---

### Arbiters API

#### GET /api/arbiters

Public arbiter directory with each arbiter's active job count, disputes raised, disputes resolved, splits, and last activity timestamp, ordered by `disputesResolved` descending then `address` ascending (#1175).
- **Auth**: None (Public read)
- **Rate Limit**: `BY_WALLET_RATE_LIMIT_MAX`
- **Query**: `limit` (1–100, default 20), `cursor` (opaque pagination cursor)
- **Response**: `{ success: true, data: { arbiters: [{ address, jobs, disputesRaised, disputesResolved, splits, lastActiveAt }], nextCursor } }`

#### GET /api/arbiters/:address

Dispute history, resolution outcomes, and summary counts for a single arbiter, newest first with cursor pagination (#1176). Unknown addresses return an empty list with HTTP `200`.
- **Auth**: None (Public read)
- **Rate Limit**: `BY_WALLET_RATE_LIMIT_MAX`
- **Params**: `address` (Stellar G... account address)
- **Query**: `limit` (1–100, default 20), `cursor` (opaque pagination cursor)
- **Response**: `{ success: true, data: { address, summary: { disputes, open, released, refunded, split, escalated }, disputes: [{ contractId, milestoneIndex, raisedAt, resolvedAt, resolutionSeconds, outcome, evidenceCount, escalated }], nextCursor } }`

---

## Error Responses

All endpoints return JSON errors in a consistent shape.

### Validation error

```json
{
  "success": false,
  "error": "Request validation failed",
  "fields": [
    {
      "field": "contractId",
      "message": "contractId is required"
    }
  ]
}
```

### Unauthorized

```json
{
  "success": false,
  "error": "Unauthorized"
}
```

### Rate limited

```json
{
  "success": false,
  "error": "Too many requests, please try again later"
}
```

### Not found

```json
{
  "success": false,
  "error": "Job not found"
}
```

### Server error

```json
{
  "success": false,
  "error": "Internal server error"
}
```

## Related Repos

- [escrow-contract](https://github.com/Goldii-locks/escrow-contract) — Soroban smart contract
- [escrow-frontend](https://github.com/Goldii-locks/escrow-frontend) — Next.js frontend
