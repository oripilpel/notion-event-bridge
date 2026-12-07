#!/usr/bin/env node

async function entry(): Promise<void> {
  try {
    await import("node:sqlite");
  } catch {
    process.stderr.write("node:sqlite is unavailable. Use Node.js 22.5 or newer.\n");
    process.exit(1);
  }
  const { run } = await import("./main.js");
  const code = await run(process.argv.slice(2));
  process.exit(code);
}

entry().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
