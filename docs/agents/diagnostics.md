# Clean up one diagnostic anomaly at a time

Use the ranked report to choose one issue for an agent session. Run it from
the Buildmesh checkout with the project's supported Node.js version.

```sh
npm run diag:report -- --profile hub --since 24h
```

1. Read the first result, its measured value and threshold, and the evidence
   from the first and last observations. Check the starting point in the code
   and look for an existing issue before filing one. A sample identifies where
   to investigate. Establish the cause before changing code.
2. File a focused issue with the profile, time window, measurements, and
   redacted evidence, or reproduce the problem with a failing test and fix it.
3. Rerun the report against new observations and compare the original signal.
   Use `--since` to fit the post-fix window. Check the warnings before treating
   an empty result as evidence of recovery.

Use `--profile dev` for the development instance or `--profile-dir PATH` for
an explicit app-data directory. Use `--json diag-report.json` to save a
copy for local comparisons. The destination must be new. Review evidence lines
for sensitive values before sharing a report or filing an issue.

See [report configuration and signal coverage](../development/diagnostics.md#ranked-diagnostics-report).
