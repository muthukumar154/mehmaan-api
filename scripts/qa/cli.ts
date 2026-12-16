/** Tiny `--name value` argument reader shared by the QA scripts. */

export function arg(name: string, argv: string[] = process.argv): string | undefined {
  const at = argv.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const value = argv[at + 1];
  return value && !value.startsWith('--') ? value : '';
}

export function flag(name: string, argv: string[] = process.argv): boolean {
  return argv.includes(`--${name}`);
}

export function numberArg(name: string, fallback: number, argv: string[] = process.argv): number {
  const value = Number(arg(name, argv));
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function listArg(name: string, fallback: string[], argv: string[] = process.argv): string[] {
  const value = arg(name, argv);
  return value
    ? value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : fallback;
}
