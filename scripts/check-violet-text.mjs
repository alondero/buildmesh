// The violet accent has two steps: `accent-violet` is the graphic step (glyph,
// stripe, border/wash) and `accent-violet-strong` is the step that is safe as
// text. Using the graphic step for a label fails contrast against its own wash;
// #2592 and #2354 shipped that defect twice, and a stale line in review of
// #2750 could have brought it back. This is a changed-line rule, so legacy
// lines are not re-flagged, and a genuine graphic consumer opts out with a
// same-line reason (issue #2825).
const SOURCE = /^src\/.*\.tsx?$/;
const GRAPHIC_VIOLET_AS_TEXT = /(?<![\w-])text-accent-violet(?!-strong)(?![\w-])/;
const OPT_OUT = /allow-graphic-violet:/;

export function violetTextViolations(file, source, addedLines) {
  if (!SOURCE.test(file)) return [];
  const lines = source.split('\n');
  const failures = [];
  for (const lineNumber of [...addedLines].sort((a, b) => a - b)) {
    const line = lines[lineNumber - 1];
    if (line === undefined || OPT_OUT.test(line)) continue;
    if (!GRAPHIC_VIOLET_AS_TEXT.test(line)) continue;
    failures.push(
      `${file}:${lineNumber}: graphic violet used as a text colour. Use the text-safe \`text-accent-violet-strong\`, `
        + 'or justify a graphic consumer with `// allow-graphic-violet: <reason>`.',
    );
  }
  return failures;
}
