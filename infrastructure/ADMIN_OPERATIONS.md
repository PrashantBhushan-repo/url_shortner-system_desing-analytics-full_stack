# Admin Operations

## Webhook delivery

This page shows inbound payment-provider notifications, not delivery of customer-defined outbound webhooks. Filters select processing status and event type. Events without an error are **Pending** until processed; failures show their saved error. Completed events cannot be replayed from the UI. Retrying an incomplete event uses the existing provider verification and idempotent billing service.

## Approvals

Refunds and plan changes requiring approval must be decided by a different administrator from the requester. Decisions for the same request are serialized with a PostgreSQL transaction advisory lock; competing decisions receive a conflict. Unsupported actions, unavailable plans and invalid billing cycles fail without resolving the request. A failed provider operation leaves the approval pending, and refund retries use the billing service's durable idempotency key. Successful decisions are recorded in the admin audit log.

## Audit log

Action, target type, administrator, search and date filters also apply to included administrator login events. Pagination totals include the complete matching login history rather than just the first 100 records. Query failures are reported as errors instead of a successful empty audit trail.

## Traces

The admin page opens Grafana Explore and supplies a TraceQL query for all services, the backend or the worker. Select the **Tempo** data source in Explore and paste the displayed query. Traces remain in Grafana/Tempo; the application does not expose an unauthenticated trace-data proxy.

Local default: `http://localhost:3001/explore`, provided by the observability containers. For production, add the stack URL to `/pburls/production/runtime-env` in AWS Parameter Store:

```ini
GRAFANA_URL=https://YOUR_STACK.grafana.net
```

Use the Grafana website URL, not the OTLP endpoint, and do not include credentials or tokens. Redeploy after changing the parameter. The URL is read at runtime, so the frontend needs no environment-specific rebuild. Production shows a configuration message if the URL is missing. Grafana's own authentication and trace sampling still apply.

## Verification

`npm run test:workspace` includes isolated Operations action tests. `node --experimental-test-module-mocks --test test/adminOperationsPostgres.test.mjs` verifies independent concurrent decisions against local PostgreSQL with one rejection-only fixture and removes it afterward. Configure a local database before running that test. Browser checks cover the four pages, webhook filters, approval refresh, audit filtering, and the trace viewer link. No real webhook, approval or payment needs to be executed during those checks.
