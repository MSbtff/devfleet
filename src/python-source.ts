import { toPort } from './stack.ts';

export type Framework = 'fastapi' | 'flask';

export interface AppObject {
  framework: Framework;
  name: string;
  factory: boolean;
}

export interface SelfRun {
  port: number | null;
  envName: string | null;
}

export const DEFAULT_PORTS: Record<Framework, number> = { fastapi: 8000, flask: 5000 };

const TOKEN = /("""|''')[\s\S]*?\1|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|#.*/g;
const CONSTRUCTOR = /^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:\w+\.)?(FastAPI|Flask)\s*\(/gm;
const FROM_FACTORY = /^(\w+)\s*(?::\s*[\w.]+\s*)?=\s*(?:\w+\.)?(?:create_app|make_app|get_app)\s*\(/gm;
const FACTORY = /^def\s+(create_app|make_app)\s*\(/m;
const ENV_REF = /(?:os\.)?(?:environ\.get|getenv)\(\s*["'](\w+)["']\s*(?:,\s*([^()]*?)\s*)?\)|(?:os\.)?environ\[\s*["'](\w+)["']\s*\]/g;

export function cleanPython(text: string): string {
  return text.replace(TOKEN, (token, triple: string | undefined) => (triple ? '""' : token.startsWith('#') ? '' : token));
}

export function findApp(code: string, dependsOn: (name: string) => boolean, preferred: string | null): AppObject | null {
  const apps: AppObject[] = [...code.matchAll(CONSTRUCTOR)]
    .map((m) => ({ framework: m[2] === 'Flask' ? ('flask' as const) : ('fastapi' as const), name: m[1]!, factory: false }))
    .filter((app) => imports(code, app.framework));
  const framework = apps[0]?.framework ?? frameworkOf(code, dependsOn);
  if (!framework) return null;
  for (const m of code.matchAll(FROM_FACTORY)) apps.push({ framework, name: m[1]!, factory: false });
  const factory = FACTORY.exec(code);
  if (factory && imports(code, framework) && takesNoArguments(code, factory.index + factory[0].length)) {
    apps.push({ framework, name: factory[1]!, factory: true });
  }
  return apps.find((app) => app.name === preferred) ?? apps[0] ?? null;
}

export function findSelfRun(
  code: string,
  app: AppObject | null,
  dependsOn: (name: string) => boolean,
): (SelfRun & { framework: Framework }) | null {
  if (!/^if\s+__name__\s*==\s*["']__main__["']/m.test(code)) return null;
  for (const m of code.matchAll(/\b(\w+)\.run\s*\(/g)) {
    const owner = m[1]!;
    const flask = app ? app.framework === 'flask' && app.name === owner : dependsOn('flask') && isAppName(code, owner);
    if (owner !== 'uvicorn' && !flask) continue;
    const framework = flask ? 'flask' : 'fastapi';
    const args = splitArguments(code, m.index + m[0].length);
    const positional = args.filter((arg) => !/^\w+\s*=[^=]/.test(arg));
    const value = args.map((arg) => /^port\s*=\s*([\s\S]+)$/.exec(arg)?.[1]).find(Boolean) ?? (flask ? positional[1] : undefined);
    if (args.some((arg) => arg.startsWith('**'))) return { framework, port: null, envName: null };
    if (value === undefined) return { framework, port: DEFAULT_PORTS[framework], envName: null };
    return { framework, ...evaluatePort(resolveName(value, code)) };
  }
  return null;
}

export function importsFrom(code: string, name: string): boolean {
  return new RegExp(`^\\s*(?:from|import)\\s+${name}\\b`, 'm').test(code);
}

function imports(code: string, framework: Framework): boolean {
  return importsFrom(code, framework);
}

function frameworkOf(code: string, dependsOn: (name: string) => boolean): Framework | null {
  const all: Framework[] = ['fastapi', 'flask'];
  return all.find((name) => imports(code, name)) ?? all.find((name) => dependsOn(name)) ?? null;
}

function isAppName(code: string, name: string): boolean {
  return (
    new RegExp(`^\\s*from\\s+[\\w.]+\\s+import\\s+[^\\n]*\\b${name}\\b`, 'm').test(code) ||
    new RegExp(`^\\s*${name}\\s*=\\s*(?:\\w+\\.)?(?:create_app|make_app|get_app)\\s*\\(`, 'm').test(code)
  );
}

function takesNoArguments(code: string, start: number): boolean {
  return splitArguments(code, start).every((arg) => arg.startsWith('*') || arg.includes('='));
}

function splitArguments(code: string, start: number): string[] {
  const args: string[] = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (let i = start; i < code.length; i += 1) {
    const ch = code[i]!;
    if (quote) {
      if (ch === '\\') current += code[i++];
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") quote = ch;
    else if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) {
      if (depth === 0) break;
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += code[i] ?? '';
  }
  args.push(current.trim());
  return args.filter(Boolean);
}

function resolveName(expr: string, code: string): string {
  if (!/^[A-Za-z_]\w*$/.test(expr)) return expr;
  const definitions = [...code.matchAll(new RegExp(`^[ \\t]*${expr}\\s*(?::\\s*\\w+\\s*)?=(?!=)\\s*(.+)$`, 'gm'))];
  return definitions.length === 1 ? definitions[0]![1]!.trim() : expr;
}

function evaluatePort(expr: string): SelfRun {
  const names = new Set<string>();
  const rest = expr
    .replace(ENV_REF, (_, called: string | undefined, fallback: string | undefined, indexed: string | undefined) => {
      names.add((called ?? indexed)!);
      return fallback ?? '';
    })
    .replace(/\b(?:int|str)\s*\(/g, '(')
    .replace(/\bor\b/g, ' ');
  if (names.size > 1) return { port: null, envName: null };
  const envName = [...names][0] ?? null;
  const numbers = new Set(rest.match(/\d+/g) ?? []);
  const plain = /^[\s\d()"']*$/.test(rest);
  if (!plain || numbers.size > 1) return { port: null, envName: null };
  return { port: toPort([...numbers][0]), envName };
}
