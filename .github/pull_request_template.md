<!-- Title must be a Conventional Commit: type(scope): description — e.g. "feat(checkout): add coupon field". CI checks it. -->

## What and why

<!-- What changes, and the problem it solves. Link the issue if there is one. -->

## Type of change

- [ ] feat — new feature
- [ ] fix — bug fix
- [ ] refactor / perf / style — no behaviour change for users
- [ ] docs / test / build / ci / chore
- [ ] BREAKING CHANGE (describe migration below)

## How it was verified

- [ ] Typecheck, lint, format and unit tests pass locally (`test-and-fix` loop)
- [ ] Production build passes locally
- [ ] Browser checks at 375 / 768 / 1280 / 1920 — screenshots reviewed (UI changes)
- [ ] Accessibility: keyboard, focus, contrast, alt text (UI changes)
- [ ] CI is green on this pull request
- [ ] Vercel preview checked: key pages load, no console errors

## Screenshots

<!-- Before / after for UI changes. -->

## Deployment and rollback

- Environment variables added or changed (names only, never values):
- Database migrations (version-controlled, applied only with approval):
- Rollback plan: revert this PR, or roll back to the previous production deployment in Vercel.

## Security

- [ ] No secrets, tokens or `.env*` files committed
- [ ] New inputs validated at the trust boundary; authorization checked server-side
