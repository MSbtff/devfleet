export interface Args {
  _: string[];
  [flag: string]: string | boolean | string[] | undefined;
}

const VALUE_FLAGS = new Set(['config', 'only', 'local', 'n']);
const ALIASES: Record<string, string> = { c: 'config', q: 'quiet', f: 'follow', h: 'help', v: 'version', w: 'watch' };

export function parseArgs(argv: readonly string[]): Args {
  const opts: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      opts._.push(...argv.slice(i + 1));
      break;
    }
    const long = arg.match(/^--([^=]+)(?:=(.*))?$/);
    const short = arg.match(/^-([A-Za-z])$/);
    if (!long && !short) {
      opts._.push(arg);
      continue;
    }
    const key = long ? long[1]! : (ALIASES[short![1]!] ?? short![1]!);
    if (key.startsWith('no-')) {
      opts[key.slice(3)] = false;
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const inline = long?.[2];
      const value = inline ?? argv[i + 1];
      if (value == null || value === '' || (inline == null && /^-./.test(value))) throw new Error(`--${key} needs a value.`);
      if (inline == null) i += 1;
      opts[key] = value;
    } else {
      opts[key] = long?.[2] ?? true;
    }
  }
  return opts;
}

export function flagLabel(key: string, value: Args[string]): string {
  if (value === false) return `--no-${key}`;
  return key.length === 1 ? `-${key}` : `--${key}`;
}

export function unknownFlags(opts: Args, allowed: readonly string[]): string[] {
  return Object.keys(opts)
    .filter((key) => key !== '_' && !allowed.includes(key))
    .map((key) => flagLabel(key, opts[key]));
}
