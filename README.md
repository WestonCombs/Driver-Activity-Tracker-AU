# AU Dispatch Hub handoff

Resume work on job requests, responder activity, rosters and team messaging. The application at the root is the mobile refresh with the account-scoped alert opt-out fix. Keep each comparison variant separate until its behavior and tests have been reviewed. See [BRANCHES.md](BRANCHES.md) for the source map.

## Open the bundle

The bundle contains one branch and has no HEAD. Select the branch explicitly.

```sh
git clone --branch handoff/mobile-refresh AU-Dispatch-Hub-Handoff-Minimized.bundle au-dispatch-handoff
cd au-dispatch-handoff
git status --short --branch
```

## Run locally

Use Node 24 or newer. Run `node --test tests/*.test.mjs` or pass each test file explicitly if your shell does not expand the glob. Run `node tests/dispatch-ui-focus.cjs` for the browser checks. Set `DISPATCH_TEST_EDGE` to an installed Chromium executable if Edge is outside its standard Windows installation location. The harness starts its own loopback server and uses synthetic records and mocked notifications.

Run `node verification/backend/check-source.mjs` to check the backend fixture inputs. The [synthetic backend guide](verification/backend/README.md) describes the isolated integration test. For a separate application preview, use a loopback static server with the ignored configuration file created from `config.example.js` and isolated backend values. The application imports pinned browser libraries from CDNs. Run each variant's tests from its own directory. Keep the push sender inactive except in an explicitly isolated delivery test.

## Status and next work

- The device walkthrough can keep indicating that the app is installed after uninstall in the same open page session. Verify the current installed state and the manual setup fallback before adopting that flow.
- The shift opt-out suites cover rollover and fresh consent. Add a synthetic test with overlapping shifts that opts out of the selected shift, then confirms that only consent valid for the current shift and account controls delivery. Include a stale confirmation across the overlap boundary.
- Reconcile the competing setup dialogs before porting either. Use synthetic accounts to verify sign-in, role/building boundaries, message eligibility, gateway behavior and device delivery on an isolated stack. The mobile line supports open-app alerts. PWA background delivery remains prototype work.
- Production readiness still requires independent release review and verified recovery. Physical devices, other browser engines, live authorization, the hosted gateway and closed-app delivery remain outside this handoff's test evidence.

Use synthetic data and keep local configuration and credentials out of Git. See [PROVENANCE.md](PROVENANCE.md) for omissions and publication blockers.
