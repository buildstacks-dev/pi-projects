#!/usr/bin/env node
// Run by /project agy models. A process of its own, because the ACP client refuses to work under a --mode flag, and Pi has one.
import { discoverAgyModels } from "../src/config/agy.js";

const [binary = ""] = process.argv.slice(2);
// Pi holds the other end. When Pi goes away, so does this process, and then the client's watchdog ends AGY.
process.stdin.on("end", () => process.exit(1)).on("error", () => process.exit(1)).resume();
let result: { models: readonly string[] } | { error: string };
try { result = { models: await discoverAgyModels(binary) }; } catch (error) { result = { error: (error as Error).message }; }
process.stdout.write(JSON.stringify(result), () => process.exit(0));
