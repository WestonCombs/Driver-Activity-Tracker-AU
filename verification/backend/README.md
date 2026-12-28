# Synthetic backend checks

Run from the application root.

```sh
node verification/backend/check-source.mjs
```

The checker compares both migration inputs and the gateway module with the included application source. It also checks predecessor helper extraction, delimiter balance and migration order.

To execute the SQL and HTTP assertions, use Node and compatible PostgreSQL command-line tools and PostgREST on a disposable isolated machine. With delivery blocked and both tools on PATH, run `node verification/backend/run.mjs --run-disposable-loopback`. The runner starts disposable loopback child processes and uses synthetic accounts and records. It uses local trust authentication, so keep the environment separate from other users and workloads. Hosted authorization and deployment behavior still require separate verification.
