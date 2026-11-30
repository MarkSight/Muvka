# Maintaining Muvka

A checklist for maintainers (collaborators with write access). The rules themselves are in
[GOVERNANCE.md](../GOVERNANCE.md); this page is the practical routine.

## Triage routine (at least weekly)

1. New issues: apply a type label and, if needed, `needs-info`, `good first issue`, `help wanted` or `accepted`.
2. Stale pull requests (no author activity 30 days after review comments): close with a friendly note.
3. Check `main` is protected as recommended in GOVERNANCE section 5 and that Dependabot / secret scanning
   alerts, if enabled, are handled.

Create the standard labels once (any maintainer, `gh` logged in):

```bash
for l in bug enhancement documentation i18n licensing question "good first issue" "help wanted" accepted needs-info duplicate wontfix; do
  gh label create "$l" --repo MarkSight/Muvka 2>/dev/null || true
done
```

## Reviewing an external pull request

External pull requests (from forks or non-collaborators) are reviewed by **Asher** (@xieyikui699-ai) and
merge only after his approval; other maintainers do not merge them without it (GOVERNANCE section 4).
Contributor code is untrusted until reviewed.

1. Read the diff **before** running anything. Pay special attention to `package.json` scripts and lifecycle
   hooks (`postinstall`), `scripts/`, lockfile changes, new dependencies and their licenses, new network calls
   and anything touching the protected areas in GOVERNANCE section 4.
2. Check out the branch locally: `gh pr checkout <number>`; run `pnpm install --frozen-lockfile` only after the
   diff looks safe, then the package tests, `pnpm lint` and `pnpm typecheck` (and `TURBO_FORCE=true pnpm validate`
   for behavior changes). There is no hosted CI, so this is the gate.
3. Verify the template: scope, tests that fail without the fix, Dark/Light screenshots for UI, three-language
   text, provenance of any copied text or code (reject incompatible licenses), AI disclosure, CLA box ticked.
4. Request changes with *blocking* / *nit* labels. Approve when the requirements in GOVERNANCE section 3 hold.

## Merging

- An external pull request is merged only after Asher has approved it. Use **Squash and merge** only. The title must read `type: summary`; do not add tool attribution lines.
  Keep the contributor as the commit author (the default). Add `Co-authored-by:` only for human co-authors.
- Edit `CHANGELOG.md` wording if the contributor added a line; add one yourself for user-visible changes.
- Never push directly to `main` or force-push it. Delete the merged branch.
- Maintainers' own pull requests follow the no-self-approval rule and the waiting periods in GOVERNANCE
  section 4.

## Releasing

1. `main` is up to date and clean; `CHANGELOG.md` has the entries for the release.
2. Bump versions for all workspace packages together: `node scripts/version.mjs patch` (or `minor`).
   Major versions are decided by the lead maintainer.
3. Validate: `TURBO_FORCE=true pnpm validate`.
4. Tag and push: `node scripts/muvka.mjs release vX.Y.Z` (maintainers only; it checks that the tag matches every
   workspace version, that `main` equals `origin/main`, and that the validated build belongs to this commit).
5. Create the GitHub Release from the tag with user-facing notes. Build and attach the Windows package with
   `pnpm package:portable` if you distribute binaries, and keep the license files and notices in the archive.

## Security reports

Handle them privately (see [SECURITY.md](../SECURITY.md)). Develop the fix in a private fork or advisory
branch, merge, release, then disclose and credit the reporter.

## Onboarding and offboarding a maintainer

- Add: the lead maintainer grants write access to the repository after a record of good contributions and
  reviews and adds the person to [`.github/CODEOWNERS`](../.github/CODEOWNERS) for the areas they will review.
- Remove: after 6 months of inactivity, or on request, write access is removed and the person is listed as
  emeritus. Their commits and authorship stay exactly as they are.
