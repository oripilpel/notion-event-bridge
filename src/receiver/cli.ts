#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { createReceiver } from "./server.js";

const secret = process.env.RECEIVER_SECRET ?? "";
if (secret.length < 16) {
  process.stderr.write("RECEIVER_SECRET is required (at least 16 characters).\n");
  process.exit(1);
}
const promptPath = path.resolve(process.env.CV_PROMPT_PATH ?? "prompts/cv-tailor.md");
const port = Number(process.env.RECEIVER_PORT ?? "8787");
const claudeArgs = (process.env.CLAUDE_EXTRA_ARGS ?? "").split(/\s+/).filter(Boolean);

const receiver = createReceiver({
  secret,
  promptTemplate: readFileSync(promptPath, "utf8"),
  claudeBin: process.env.CLAUDE_BIN ?? "claude",
  claudeArgs,
  stateDir: process.env.STATE_DIR ?? "./state",
  timeoutMs: Number(process.env.CLAUDE_TIMEOUT_MS ?? String(20 * 60 * 1000)),
});

// Loopback only: the bridge runs on the same machine.
receiver.server.listen(port, "127.0.0.1", () => {
  process.stderr.write(`claude receiver listening on http://127.0.0.1:${port}\n`);
});
process.on("SIGINT", () => receiver.server.close(() => process.exit(0)));
process.on("SIGTERM", () => receiver.server.close(() => process.exit(0)));
