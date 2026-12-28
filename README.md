# AU Dispatch Hub handoff

Resume work on job requests, responder activity, rosters and team messaging. The application at the root is the mobile refresh with the account-scoped alert opt-out fix. Keep each comparison variant separate until its behavior and tests have been reviewed. See [BRANCHES.md](BRANCHES.md) for the source map.

## Open the handoff

After the handoff branch is published to GitHub, select it explicitly.

```sh
git clone --branch handoff/mobile-refresh --single-branch https://github.com/WestonCombs/Driver-Activity-Tracker-AU.git au-dispatch-handoff
```

For an offline checkout, replace `<CURRENT_BUNDLE>` with the path to the bundle supplied with the latest handoff. Get the expected commit SHA from that same handoff notice. Check that the bundle lists that SHA for `refs/heads/handoff/mobile-refresh` before cloning. If the SHA differs, stop and obtain the current bundle.

```sh
git bundle list-heads "<CURRENT_BUNDLE>" refs/heads/handoff/mobile-refresh
git clone --branch handoff/mobile-refresh "<CURRENT_BUNDLE>" au-dispatch-handoff
cd au-dispatch-handoff
git rev-parse HEAD
git status --short --branch
```

Confirm that `HEAD` matches the expected SHA and that the checkout is clean before continuing.

## Run locally

Use Node 24 or newer. Run `node --test tests/*.test.mjs` or pass each test file explicitly if your shell does not expand the glob. Run `node tests/dispatch-ui-focus.cjs` for the browser checks. Set `DISPATCH_TEST_EDGE` to an installed Chromium executable if Edge is outside its standard Windows installation location. The harness starts its own loopback server and uses synthetic records and mocked notifications.

Run `node verification/backend/check-source.mjs` to check the backend fixture inputs. The [synthetic backend guide](verification/backend/README.md) describes the isolated integration test. For a separate application preview, use a loopback static server with the ignored configuration file created from `config.example.js` and isolated backend values. The application imports pinned browser libraries from CDNs. Run each variant's tests from its own directory. Keep the push sender inactive except in an explicitly isolated delivery test.

## Status and next work

- The device walkthrough can keep indicating that the app is installed after uninstall in the same open page session. Verify the current installed state and the manual setup fallback before adopting that flow.
- The shift opt-out suites cover rollover and fresh consent. Add a synthetic test with overlapping shifts that opts out of the selected shift, then confirms that only consent valid for the current shift and account controls delivery. Include a stale confirmation across the overlap boundary.
- Reconcile the competing setup dialogs before porting either. Use synthetic accounts to verify sign-in, role/building boundaries, message eligibility, gateway behavior and device delivery on an isolated stack. The mobile line supports open-app alerts. PWA background delivery remains prototype work.
- Production readiness still requires independent release review and verified recovery. Physical devices, other browser engines, live authorization, the hosted gateway and closed-app delivery remain outside this handoff's test evidence.

Use synthetic data and keep local configuration and credentials out of Git. See [PROVENANCE.md](PROVENANCE.md) for omissions and publication blockers.

## Checkout compatibility

The backend checker compares SQL and gateway copies with LF-normalized line endings. It tolerates LF, CRLF and mixtures across inputs, while detecting changes to the migration bytes and extracted helper bodies. Run its regression suite with `node --test verification/backend/check-source.test.mjs`. The prior bundle's checker passed in an LF checkout and failed on the extracted Supervisor helper in a default Windows CRLF checkout.

On fresh Windows Git clones, the checker passed with both default CRLF and explicit LF checkout settings. Each clone passed 18 Node tests covering five source checker regressions and 13 notification checks. The source checks do not execute SQL.

## Optional Auth email integration

The hosted Auth email adapter is omitted. The app can run against synthetic sign-in fixtures. The bundle does not provide the custom mail delivery and quota integration for hosted Auth flows such as account confirmation and password recovery. To evaluate those flows later, configure an isolated Auth project with synthetic addresses and a mail catcher. If a custom adapter is needed, verify its webhook authentication, quota enforcement, replay behavior and log redaction before enabling delivery. Keep provider credentials, account identifiers and production configuration outside the handoff.
