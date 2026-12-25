// Refuses to go on unless every local settings file of the demo stack points
// at this machine (env.js, assertLocalSettings). `pnpm demo:up` runs it first;
// it always checks and exits non-zero on any problem (fails closed).
import { assertLocalSettings } from './env.js';

assertLocalSettings();
