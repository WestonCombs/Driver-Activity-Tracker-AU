# Synthetic backend checks

Run from the application root.

```sh
node verification/backend/check-source.mjs
```

The checker compares both migration inputs and the gateway module with the included application source. It also checks predecessor helper extraction, delimiter balance and migration order.

To execute the SQL and HTTP assertions, use Node and compatible PostgreSQL command-line tools and PostgREST on a disposable isolated machine. With delivery blocked and both tools on PATH, run `node verification/backend/run.mjs --run-disposable-loopback`. The runner starts disposable loopback child processes and uses synthetic accounts and records. It uses local trust authentication, so keep the environment separate from other users and workloads. Hosted authorization and deployment behavior still require separate verification.

### Interrupted fixture run

Save the temporary workspace path printed by the runner. Normal exit stops its child processes. If the runner is interrupted, check the disposable PostgreSQL instance using the printed workspace's `pgdata` subdirectory. Use the same PostgreSQL tools as the runner.

```sh
pg_ctl status -D "<fixture-workspace>/pgdata"
pg_ctl stop -D "<fixture-workspace>/pgdata" -m fast -w -t 20
```

Run the stop command only if that fixture instance is still running. If PostgREST remains, identify the child from the fixture run using your OS process tools and stop only that process. Confirm both children have exited before removing the synthetic workspace. If process ownership is unclear, shut down the dedicated disposable environment before cleaning up. Retain fixture logs only as long as needed for local diagnosis.
