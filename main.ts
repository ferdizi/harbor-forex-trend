// Sandbox entrypoint: copy the bind receipt to the output directory.
// The live bot (bot.mjs) runs on our own machine; this file only proves the
// PREDICTED.json committed at the repo root, byte for byte.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  console.error(`could not copy PREDICTED.json from ${botDir}: ${(err as Error).message}`);
  process.exit(1);
}
console.log('Harbor Forex Trend: PREDICTED.json bind receipt copied to output');
