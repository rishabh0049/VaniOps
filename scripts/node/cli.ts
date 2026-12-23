import { parseArgs, type ParseArgsConfig } from "node:util";

export interface Flag {
  type: "string" | "boolean";
  help: string;
  multiple?: boolean;
  default?: string | boolean | readonly string[];
  metavar?: string;
  choices?: readonly string[];
  required?: boolean;
}

export class CliExit extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

/** argparse-style parsing: --help, usage errors (exit 2) and choice / required checks. */
export function parseCli<T extends Record<string, Flag>>(prog: string, description: string, spec: T, argv = process.argv.slice(2)) {
  const usage = `usage: ${prog} [-h] ${Object.entries(spec).map(([name, flag]) => {
    const text = flag.type === "boolean" ? `--${name}` : `--${name} ${flag.metavar ?? name.toUpperCase()}`;
    return flag.required ? text : `[${text}]`;
  }).join(" ")}`;
  const error = (message: string): never => { throw new CliExit(2, `${usage}\n${prog}: error: ${message}`); };
  const options = Object.fromEntries(Object.entries(spec).map(([name, flag]) => [name,
    {type: flag.type, multiple: flag.multiple ?? false, ...(flag.default !== undefined && !flag.multiple ? {default: flag.default} : {})}]));
  let values: Record<string, string | boolean | Array<string | boolean> | undefined>;
  try {
    values = parseArgs({args: argv, options: {...options, help: {type: "boolean", short: "h"}},
      strict: true, allowPositionals: false} as ParseArgsConfig).values as typeof values;
  } catch (cause) { return error((cause as Error).message); }
  if (values.help) {
    const lines = Object.entries(spec).map(([name, flag]) => `  --${name}${flag.type === "string" ? ` ${flag.metavar ?? name.toUpperCase()}` : ""}  ${flag.help}`
      + (flag.choices ? ` (choices: ${flag.choices.join(", ")})` : "") + (flag.default !== undefined && !flag.multiple ? ` (default: ${String(flag.default)})` : ""));
    throw new CliExit(0, `${usage}\n\n${description}\n\noptions:\n  -h, --help  show this help message and exit\n${lines.join("\n")}`);
  }
  for (const [name, flag] of Object.entries(spec)) {
    const value = values[name];
    if (flag.required && value === undefined) error(`the following arguments are required: --${name}`);
    for (const item of flag.multiple ? (value as string[] | undefined) ?? [] : value === undefined ? [] : [value as string]) {
      if (flag.choices && !flag.choices.includes(String(item))) {
        error(`argument --${name}: invalid choice: '${String(item)}' (choose from ${flag.choices.join(", ")})`);
      }
    }
  }
  return {values, error};
}

/** Run a script's main; CliExit and uncaught errors become process exit codes. */
export async function runMain(main: () => Promise<number | void> | number | void) {
  try {
    const code = await main();
    if (typeof code === "number") process.exitCode = code;
  } catch (error) {
    if (error instanceof CliExit) {
      (error.code === 0 ? process.stdout : process.stderr).write(error.message + "\n");
      process.exitCode = error.code;
    } else {
      process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      process.exitCode = 1;
    }
  }
}

export const isMain = (url: string) => Boolean(process.argv[1]) && url === new URL(`file://${process.argv[1]}`).href;

/** Format a number the way Python prints a float: whole numbers keep a ".0". */
export const py = (value: number | null | undefined) =>
  value === null || value === undefined ? "None" : Number.isInteger(value) ? value.toFixed(1) : String(value);
