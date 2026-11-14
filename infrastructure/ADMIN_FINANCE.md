# Admin finance reports and verification

Payments, coupons, reports and reconciliation require an authenticated ADMIN account.

## Revenue report definitions

- Subscription retention groups users by UTC signup month. Month 0 is the signup baseline. Later months count each user once if a recorded subscription covered month end; the current month uses the current time. Future months show **Not yet**. This measures subscription coverage, not website visits or daily engagement. Historical results are limited to recorded subscription periods and cancellation timestamps.
- Refund charts use the first locally confirmed refund timestamp (`BillingRefund.processed_at`). Provider-dashboard refunds use receipt of a successfully processed `refund.processed` notification. Notification replay is deduplicated by refund ID, and later checks do not move a completed refund into another month.
- Old refunds without a confirmation record or matching notification cannot be reliably dated. Their recorded amount is shown separately as undated history instead of being assigned to the purchase month. Do not backfill these dates from purchase dates or mutable `updated_at` values.
- Reconciliation reads standard nested Razorpay capture notifications and supported older payload shapes. CREATED, AUTHORIZED and FAILED orders awaiting confirmation are included. A diagnostic match does not itself activate a subscription; Sync uses the existing provider verification service.

## Deployment

Deploy migration `20261103000000_refund_confirmation_time` before starting the updated application. It adds one nullable timestamp and preserves existing data. The normal migration image runs `prisma migrate deploy`; Docker builds generate the updated Prisma client. Native development also requires `prisma generate` and a backend/worker restart after updating the schema.

## Checks

From `backend`, run `npm run test:workspace` and `npm run test:billing`. Finance controller tests use isolated coupon records and mocked provider calls. The billing PostgreSQL integration test rolls its fixtures back; it checks refund completion timestamps and repeat synchronization. Run database tests only against a local test database.

Browser verification covers payment filters, pagination and CSV export, coupon form opening, revenue tables/charts, and recovery/reconciliation refresh. These checks do not issue real refunds, create real vouchers or manually reconcile real payments.
