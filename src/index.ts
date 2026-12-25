/**
 * Entry point bundled into dist/index.js and run by the Actions runner.
 */

import * as core from '@actions/core';
import { run } from './main';

run({ core }).catch((error: unknown) => {
  core.setFailed(error instanceof Error ? error.message : String(error));
});
