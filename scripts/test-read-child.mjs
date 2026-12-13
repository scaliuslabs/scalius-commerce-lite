// Loaded through NODE_OPTIONS into every Node process a test spawns (scripts/test-read-recorder.mjs):
// what the child reads goes to the test's log, which the test merges into its record.
import { installRecorder, LOG_ENV } from "./test-read-recorder.mjs";

if (process.env[LOG_ENV]) installRecorder({ log: process.env[LOG_ENV], child: true });
