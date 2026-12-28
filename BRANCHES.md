# Local source map

- **variants/background-push-prototype/**. Unversioned local AU-main PWA and background Web Push prototype.
- **variants/main-pr31/** at `73eae9f1809f523baa8d09e092899cb094935881`. Clean local main. The independent comparison reported that published main matched it.
- **variants/device-walkthrough/** at `5facdd76958006edbe551353d36de7466fc46ed9`. Committed device walkthrough variant.
- **variants/device-setup/**. Dirty device setup variant based on local 73eae9f.
- **variants/shift-opt-out/**. Dirty shift opt-out confirmation variant based on local 73eae9f.
- **handoff/mobile-refresh** at `41271d49e4c2bc7ed4c223a200cfd54b07ee3d44`. Local mobile refresh. Compare by content to published changes with different commit IDs.

Mobile refresh also preserves the separate validation changes from `1a4066481c47f37348c94bcf4ccd95081819a9fe` in the root snapshot. Device variants overlap in Settings, shift alerts, CSS and tests. Keep each source intact and review conflicts before reuse.

## Inspect the variants from this checkout

The top-level application is the mobile candidate. Each other source tree is stored separately under variants/. The single handoff branch therefore carries the actual source, assets, declared dependencies and tests without other local refs.

- **device-walkthrough** at 5facdd7 has a three-page walkthrough, explicit permission action, an account guard and PWA install handling.
- **device-setup** has separate device-availability messages and Android/iPhone setup illustrations in its own dialog implementation.
- **shift-opt-out** has targeted shift rollover and fresh-consent regressions. The opt-out variants still require investigation when shifts overlap.
- **background-push-prototype** includes PWA and Web Push sender code and a proposed schema change. Treat it as a distinct prototype snapshot.

Compare each device variant against variants/main-pr31 with a directory diff. Read its PROVENANCE.md first. To try one, copy that variant directory alone to a disposable folder, use its synthetic tests, and keep configuration isolated. To port work, start a separate branch from the intended baseline, review the variant's changed files against main-pr31, and apply only the reviewed hunks and corresponding tests/assets. The setup dialogs and shift consent paths overlap. Choose or reconcile their behavior explicitly, then exercise rollover, overlapping shifts, signed-out and account-switch cases before proposing integration.

## Additional local source snapshots

- **consent-candidate-1**. Earlier isolated consent candidate for comparison with the top-level 1a40664 validation. Kept as a stand-alone comparison snapshot.
- **consent-candidate-2**. Separate durable consent candidate. Kept as a stand-alone comparison snapshot.
- **consent-candidate-2-transfer**. Transfer snapshot at a1567c4 with durable opt-out and focus work. Kept as a stand-alone comparison snapshot.
- **navigation-dirty**. Dirty refresh-navigation experiment based on 873132b. Kept as a stand-alone comparison snapshot.
- **navigation-5819539**. Committed navigation restore at 5819539. Kept as a stand-alone comparison snapshot.
- **pre-pwa**. Unversioned local copy from before the PWA work. Kept as a stand-alone comparison snapshot.

These are comparison inputs. Their inclusion does not imply they add unpublished functionality. Use the upstream review to decide which changes already exist and which warrant porting.
