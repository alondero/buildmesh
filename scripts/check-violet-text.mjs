const SOURCE = /^src\/.*\.tsx?$/;
const GRAPHIC_VIOLET_AS_TEXT = /(?<![\w-])text-accent-violet(?!-strong)(?![\w-])/;
const OPT_OUT = /allow-graphic-violet:/;
const GRAPHIC_EXCEPTIONS = [
  { file: 'src/components/Circuits/circuitGraphModel.ts', text: "graphic: 'text-accent-violet'" },
];

export function violetTextViolations(file, source, addedLines) {
  if (!SOURCE.test(file)) return [];
  const lines = source.split('\n');
  const failures = [];
  for (const lineNumber of [...addedLines].sort((a, b) => a - b)) {
    const line = lines[lineNumber - 1];
    if (line === undefined || OPT_OUT.test(line)) continue;
    if (GRAPHIC_EXCEPTIONS.some(exception => exception.file === file && line.includes(exception.text))) continue;
    if (!GRAPHIC_VIOLET_AS_TEXT.test(line)) continue;
    failures.push(
      `${file}:${lineNumber}: graphic violet used as a text colour. Use the text-safe \`text-accent-violet-strong\`, `
        + 'or justify a graphic consumer with `// allow-graphic-violet: <reason>`.',
    );
  }
  return failures;
}
