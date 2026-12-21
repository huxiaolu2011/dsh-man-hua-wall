# Changelog

## 1.6.0

Neutral, empty-first release for GitHub.

- Removed the legacy first-boot seed system: no personal recommendations,
  preferences, reading marks, purchase marks, deal/buzz/key-issue datasets, or
  bundled cover assets are imported or shipped.
- Removed the five legacy `seed_*` actions; the public action surface is now
  30 generic actions.
- Client no longer imports bundled image assets; missing artwork falls back to
  the normal "no cover" UI state.
- Added a neutral backend integration test that boots from an empty temp
  database and covers preferences, recommendations, release variants,
  preorder/purchase marks, the purchase ledger, and restart persistence.
- Added `npm test` (build-first cross-platform runner), GitHub Actions CI,
  Dependabot, contributing and security docs.
- Version is bumped for the breaking removal of seed endpoints.

## Earlier versions

1.5.x and earlier were private development snapshots and are not part of this
repository history.
