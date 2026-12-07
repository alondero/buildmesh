const COMPONENT = /^src\/.*\.tsx$/;
const COLOUR = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/;
const OPT_OUT = /allow-hex-colour/;

export function hardcodedColourViolations(file, source, addedLines) {
  if (!COMPONENT.test(file)) return [];
  const lines = source.split('\n');
  const failures = [];
  for (const lineNumber of [...addedLines].sort((a, b) => a - b)) {
    const line = lines[lineNumber - 1];
    if (line === undefined || OPT_OUT.test(line)) continue;
    const match = COLOUR.exec(line);
    if (!match) continue;
    failures.push(
      `${file}:${lineNumber}: hardcoded colour "${match[0]}". Use a theme token from DESIGN.md, or justify an exception with \`// allow-hex-colour: <reason>\`.`,
    );
  }
  return failures;
}
