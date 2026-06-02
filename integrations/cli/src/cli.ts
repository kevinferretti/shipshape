#!/usr/bin/env node
import { runCli } from './runCli.js';

runCli(process.argv.slice(2)).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Ship CLI failed';
  console.error(message);
  process.exitCode = 1;
});
