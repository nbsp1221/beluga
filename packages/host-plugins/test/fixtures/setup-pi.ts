import { loadPi } from '../../src/pi/tool.js';

// Warm Node's CJS cache for Pi once per Vitest worker before any test timer starts.
loadPi();
