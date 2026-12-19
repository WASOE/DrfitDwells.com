# Isolated B1 operational rehearsal

Run from the repository root with Docker available:

```bash
docker build -t drift-b1-operational-rehearsal \
  -f scripts/release-safety/operational-rehearsal/Dockerfile \
  scripts/release-safety/operational-rehearsal
mkdir -p /tmp/opencode/b1-operational
for scenario in success failed-activation interrupted-probe changed-id; do
  docker run --rm --init --network none \
    -e "REHEARSAL_SCENARIO=$scenario" \
    -v "$PWD:/workspace:ro" drift-b1-operational-rehearsal \
    bash scripts/release-safety/operational-rehearsal/inside.sh "$scenario" \
    > "/tmp/opencode/b1-operational/$scenario.log" 2>&1 || exit 1
done
grep -E 'FORWARD_PREFLIGHT|UNJOURNALED_PROBE|alreadyRestored|FINAL_IDENTITIES' \
  /tmp/opencode/b1-operational/*.log
sha256sum /tmp/opencode/b1-operational/*.log
```

Each container has its own disposable `/home/illoc` tree, PM2 daemon, real
Node API/worker processes, loopback listeners and `/proc` identities. The
unmodified coordinator CLI invokes the guarded API and worker-sync CLIs in
subprocesses; the guarded preflights, probes, cutovers, monitoring and PM2 save
run as written. The final JSON records the API PM2 ID/PID/release/cwd, every
worker PM2 ID/PID/executable/cwd, frontend pointer and absence of a pending
journal. Recovery is repeated after the interrupted-probe and changed-ID cases.

The ESM loader substitutes **only** the external production artifact download
and Apache/public HTTP frontend checks with pre-staged local evidence and
isolated outcomes. It calls the real `activatePreparedRelease` and
`recoverActivation` for frontend pointer/journal operations. Fixture APIs and
workers are minimal inert processes, and the fixture database observer returns
zero counts; this is not a test of the real application, MongoDB, GitHub
provenance, Apache, Stripe, public network or production deployment. The
container has no external network access; the repository bind mount is
read-only. A small preload logs fetch exceptions without changing responses
or guard decisions. Never use these synthetic release identities on a live
host.
