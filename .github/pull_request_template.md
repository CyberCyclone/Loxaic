<!--
Pull requests target `dev`, and every commit needs a DCO sign-off (`git commit -s`) —
see CONTRIBUTING.md. Keep this short. The E2E and Screenshots sections are the ones reviewers rely on —
see "Testing" in AGENTS.md and apps/e2e/AGENTS.md. A pull request opened through Loxaic is
signed for you (apps/server/src/egress/attribution.ts appends the generated-by line
naming the model); do not add one yourself.
-->

## Summary

<!-- What changes and why, in a couple of sentences. -->

## Changes

<!-- The notable ones. Skip anything mechanical. -->

## E2E coverage

- [ ] Added or updated specs in `apps/e2e/src/specs/` covering the changed behaviour
- [ ] New interactive elements have `testID`s following the `area.element` convention
- [ ] Not user-visible, so no e2e change — because: <!-- reason -->

## Screenshots

<!--
Drag PNGs from apps/e2e/artifacts/<platform>/<run>/ straight into this box.
Never commit them — that directory is gitignored.
-->

## Testing

<!-- What you ran: suites, platforms, anything checked by hand. -->

## What you need to do

<!-- Actions only the repository owner can take, in order. If there are none, leave this line. -->
Nothing. Merge when CI is green.
