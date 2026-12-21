# Contributing

## Develop locally

Requirements: Node 24+; Python 3 + Pillow only for the cover / Midtown fetch
scripts.

```bash
npm ci
npm test
```

`npm test` builds the CSS, host runtime, and browser bundle before running all
five regression files. `npm run build` alone rebuilds the shipped artifacts:
`dist/runtime.mjs`, `client.js`, and the generated `build/` folder.

## Design rules

- The database must work **empty-first**. Do not add a first-boot seed, a
  personal dataset, bundled screenshots, or hard-coded user preferences.
- Keep action input/output schemas typed with zod and keep mutations
  idempotent. Empty/omitted values must not erase stored user marks.
- Treat the data directory as private runtime state. Never commit `app.db`,
  logs, scheduler state, covers fetched for a personal library, or reports
  generated from a user's data.
- If a change needs demo values, use clearly synthetic names in temporary test
  directories (see `tests/backend.test.mjs`).
- Do not add absolute machine paths; resolve paths from the package root or
  environment variables.

## Pull requests

1. Keep a change focused and update `CHANGELOG.md` for user-visible changes.
2. Run `npm test`; CI does the same on a clean Ubuntu runner.
3. Commit required built outputs (`client.js`, `dist/runtime.mjs`) when source
   changes affect them.
4. Describe any migration, privacy, or compatibility impact explicitly.
5. Do not include real user data, screenshots of a personal wall, tokens, or
   cookies in issues, commits, or PR descriptions.
