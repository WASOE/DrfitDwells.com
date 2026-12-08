# MongoDB Standalone-to-Replica-Set Migration Plan

## Status and scope

**Plan only. Do not execute without explicit operational approval.**

This runbook converts the production MongoDB deployment from standalone mode to
a replica set so the application can use multi-document transactions. It does
not deploy application code, merge a pull request, activate winter operations,
or enable reservation-credit requests or approvals.

The following flags must remain unset or `0` before, during, and after this
migration:

- `RESERVATION_CREDIT_REQUESTS_ENABLED`
- `RESERVATION_CREDIT_APPROVAL_ENABLED`

Current verified production facts:

- MongoDB version: 7.0.28
- Topology: standalone (`setName: null`)
- Application transaction probe: `canUseMongoTransactions() === false`

## Target topology and availability

The minimum target is a **single-member replica set** using the existing MongoDB
data files. This enables transactions but **does not provide high availability**:
the one member remains a single point of failure, and every MongoDB restart is
an application outage.

A three-member replica set is the preferred high-availability target, but it
requires separately approved hosts, networking, authentication, monitoring,
backup, and failover testing. Do not silently expand this runbook to provision
new infrastructure.

Before the change, approve and record:

- Replica-set name, for example `rs0`
- The member hostname and port advertised by `rs.initiate`
- Confirmation that the advertised address is resolvable and reachable from the
  API, workers, backup scripts, and operator shell
- Whether MongoDB authorization is enabled and, if so, the approved internal
  authentication keyfile location and permissions
- Exact `/etc/mongod.conf` path, `dbPath`, bind addresses, service unit, and
  MongoDB service account
- Exact application and worker process stop/start list
- Named migration operator, independent verifier, maintenance window, and
  rollback decision owner

Do not use `localhost` as the advertised member address unless every current and
future client runs on that same host. Do not expose MongoDB publicly as part of
this change.

## Downtime assessment

The application must be write-quiesced while MongoDB restarts and the replica
set is initialized. For an in-place single-member conversion with no data copy,
the expected write outage is approximately **5–15 minutes**, but this is only a
planning estimate. Reserve a **60-minute maintenance window** until the exact
procedure has been rehearsed on a production-like restore.

Downtime begins when the API and every MongoDB-writing worker are stopped. It
ends only after:

1. the replica-set member is writable primary;
2. the application URI includes the approved `replicaSet` value;
3. the transaction probe passes;
4. core application health checks pass; and
5. the two reservation-credit flags are reconfirmed off.

If the rehearsal or preflight indicates a data-file upgrade, hostname change,
authentication repair, initial sync, or restore is required, discard the
5–15-minute estimate and reassess the window before approval.

## Required preflight

Complete these checks without changing production topology:

1. Record `mongod --version`, free disk, data-directory size, filesystem type,
   current `mongod` arguments, and a redacted `db.adminCommand({ getCmdLineOpts:
   1 })`.
2. Record `db.adminCommand({ hello: 1 })` and confirm it still reports no
   `setName`.
3. Confirm the current application URI source (`MONGODB_URI`, then `MONGO_URI`)
   without printing credentials.
4. Verify the approved member address resolves from every client location.
5. Confirm sufficient free space for the oplog plus a new backup. Set an
   explicit oplog size appropriate to observed write volume and retention
   needs; do not rely on an unreviewed default.
6. Inventory all writers, including the API, confirmation and message workers,
   scheduled jobs, ad-hoc importers, and operator scripts.
7. Confirm no MongoDB feature-compatibility-version or storage-engine blocker.
8. Confirm monitoring can detect MongoDB down, non-primary state, replication
   lag, disk pressure, and application DB health.
9. Rehearse the full conversion and rollback on a disposable host restored from
   a recent production backup. Record actual outage time and transaction-probe
   output.

Stop if any client cannot use replica-set discovery, the advertised member
address is not reachable, authentication requirements are unclear, the backup
cannot be restored, or rollback has not been rehearsed.

## Backup and restore validation

Use the existing production backup tooling documented in
`ops/driftdwells-production/BACKUP.md`.

At least one day before the window:

1. Run `/home/illoc/bin/driftdwells-backup.sh`.
2. Run `/home/illoc/bin/driftdwells-restore-verify.sh <backup-set>`.
3. Confirm SHA-256 verification, restore into `driftdwells_restore_test`, and all
   configured collection-count comparisons pass.
4. Copy the verified set into the non-expiring `manual/` tier and record its
   path, timestamp, checksum, and size.
5. Copy the verified backup off-host to the approved protected location. The
   current local backup alone does not protect against host or disk loss.

During the maintenance window, after all writers are stopped:

1. Prove the API and every worker are stopped.
2. Create a final quiesced backup with
   `/home/illoc/bin/driftdwells-backup.sh`.
3. Copy that set to `manual/pre-replica-set-<UTC timestamp>`.
4. Verify its checksums and archive readability.
5. Capture critical pre-change counts, including bookings, installments,
   availability blocks, night claims, credit requests, vouchers, voucher
   events, stay credits, payments, and audit events.

Because writers are stopped, the final dump is the rollback recovery point.
Never print or copy the MongoDB URI into the change record.

## Cutover procedure

All commands below are templates. The operator must substitute only reviewed
values and must not run them before approval.

1. Announce maintenance and block traffic that can create writes.
2. Stop the API and every MongoDB-writing worker. Disable scheduled writers for
   the duration of the window.
3. Confirm no unexpected application write operations remain in
   `db.currentOp()`.
4. Complete the final quiesced backup described above.
5. Save protected copies of:
   - `/etc/mongod.conf`;
   - relevant systemd overrides;
   - the application `.env` or secret-manager version metadata; and
   - current service/process status.
6. If authorization is enabled, provision the approved replica-set internal
   authentication keyfile before restart. It must be readable only by the
   MongoDB service account. Do not commit or log it.
7. Add the reviewed replication configuration to `mongod.conf`:

   ```yaml
   replication:
     replSetName: <approved-set-name>
     oplogSizeMB: <approved-size>
   ```

8. Validate the configuration using the installed MongoDB tooling, then restart
   only `mongod`.
9. Confirm `mongod` starts cleanly and the existing production database and
   collection counts are visible. If startup fails, go directly to rollback.
10. Initiate the set once:

    ```javascript
    rs.initiate({
      _id: "<approved-set-name>",
      members: [{ _id: 0, host: "<approved-member-host>:27017" }]
    })
    ```

11. Wait for `db.adminCommand({ hello: 1 })` to report:
    - the expected `setName`;
    - `isWritablePrimary: true`; and
    - the expected primary/member address.
12. Confirm `rs.status()` is healthy and the member is `PRIMARY`. Do not proceed
    while it is `STARTUP`, `RECOVERING`, `ROLLBACK`, or `UNKNOWN`.
13. Update the application and backup-tool URI through the existing secret
    process so it includes the approved replica-set name, for example:

    ```text
    mongodb://<redacted-host>/<database>?replicaSet=<approved-set-name>
    ```

    Preserve all existing authentication, TLS, and URI options. Do not log the
    resulting URI.
14. Start one application instance with reservation-credit flags still off.
15. Run the application transaction probe from `server/`:

    ```bash
    node -e "require('dotenv').config(); const m=require('mongoose'); const {DEFAULT_MONGO_URI}=require('./config/dbDefaults'); const {canUseMongoTransactions}=require('./utils/mongoTransactions'); (async()=>{await m.connect(process.env.MONGODB_URI||process.env.MONGO_URI||DEFAULT_MONGO_URI); const ok=await canUseMongoTransactions(); console.log({canUseMongoTransactions:ok}); await m.disconnect(); process.exit(ok?0:1)})().catch(e=>{console.error(e.message);process.exit(1)})"
    ```

16. If the probe passes, start the remaining approved processes and reopen
    normal traffic.

Do not enable either reservation-credit flag as part of this procedure.

## Post-cutover validation

The independent verifier must confirm:

- `hello` and `rs.status()` identify the expected healthy primary.
- The application transaction probe returns `true`.
- A deliberate test transaction in a non-production test collection commits,
  and a deliberate aborted transaction leaves no document behind.
- Pre/post critical collection counts match, allowing only documented writes
  made after traffic reopened.
- API DB health, booking reads, availability reads, and authenticated OPS reads
  succeed.
- Existing payment, confirmation, messaging, and backup workers reconnect
  without repeated errors.
- A new backup succeeds through the replica-set URI.
- Restore verification succeeds against the new topology.
- MongoDB logs show no authentication, discovery, replication, or storage
  errors.
- PM2/systemd logs show no connection storm or repeated process restarts.
- `RESERVATION_CREDIT_REQUESTS_ENABLED` and
  `RESERVATION_CREDIT_APPROVAL_ENABLED` remain off.

Observe for at least 30 minutes before closing the maintenance window. Keep
enhanced monitoring for 24 hours.

## Rollback

### Rollback triggers

Rollback immediately if:

- `mongod` does not start with the reviewed configuration;
- the member does not become writable primary within the approved timeout;
- authentication or replica-set discovery fails for any required client;
- the transaction probe is false;
- critical collection counts differ unexpectedly;
- application or worker errors persist; or
- backup tooling cannot connect through the new URI.

### Topology rollback using the existing data files

This is the preferred rollback when the data files are healthy:

1. Stop traffic, the API, and every MongoDB-writing worker again.
2. Capture logs and `rs.status()` for the incident record.
3. Stop `mongod`.
4. Restore the protected pre-change `mongod.conf` and systemd configuration.
5. Restore the prior application URI through the secret process, removing only
   the replica-set option added by this migration.
6. Start `mongod` in standalone mode.
7. Confirm the production database, critical counts, and standalone `hello`
   output.
8. Start one application instance, run read/health checks, then start remaining
   processes and reopen traffic.
9. Confirm both reservation-credit flags remain off.

Do not delete `local.oplog.rs` or other replica-set metadata manually. The
application database uses the same data files, so ordinary writes made after
cutover should remain present after topology rollback.

### Data restore fallback

Use the final quiesced backup only if the existing data files are damaged or
critical validation fails and the rollback owner explicitly approves restore:

1. Keep all writers stopped.
2. Preserve the failed data directory and logs; do not overwrite the only copy.
3. Provision a clean standalone recovery target.
4. Restore the final backup to a non-production test database first and verify
   checksums, collection counts, indexes, and representative documents.
5. Restore to the approved clean production target only after independent
   sign-off.
6. Reconcile all post-backup Stripe activity before reopening writes.
7. Re-run availability/iCal reconciliation if the outage crossed sync windows.

The restore fallback has an RPO equal to the final quiesced backup. Any external
payment activity after that point requires explicit reconciliation.

## Separate activation decision

Successful topology migration removes only the transaction-capability blocker.
Reservation-credit activation remains a separate change requiring:

- merged and deployed reviewed application code;
- green CI and focused transaction tests;
- independent production validation;
- explicit approval to enable each feature flag; and
- an activation-specific rollback and monitoring decision.

Until that approval, leave the feature flags off.
