// Print the main browser's state from the console's live state snapshot.
// Run inside the container under test, with the tests mounted at /tests:
//
//   docker exec ondemand-smoke node /tests/console-main-state.mjs
//
// Used by the on-demand smoke test as a condition: a failed connection or a
// snapshot without the main browser exits non-zero.
import { consoleSnapshot } from '/tests/lib/cdp.mjs';

const snapshot = await consoleSnapshot('http://127.0.0.1:80');
const main = snapshot.browsers?.find((b) => b.main);
if (!main) throw new Error(`the console snapshot lists no main browser: ${JSON.stringify(snapshot).slice(0, 300)}`);
console.log(main.state);
