// Opens the FIFO named by the first argument for writing after the second
// argument's milliseconds, then closes it. A reader blocked on that FIFO is
// released then, so a test that opens one wrongly fails instead of hanging.
// The open neither creates nor truncates anything, and it waits off the main
// thread, so the third argument's milliseconds, a hard limit, still come: the
// writer then kills itself, whatever it is doing. The test that starts it
// stops it sooner when it finishes; the limit holds if that test could not.
import { constants } from "node:fs";
import { open } from "node:fs/promises";

const [fifo, ms, limit] = process.argv.slice(2);
const hard = setTimeout(() => process.kill(process.pid, "SIGKILL"), Number(limit));
setTimeout(() => {
  open(fifo, constants.O_WRONLY)
    .then((handle) => handle.close())
    .catch(() => {})
    .finally(() => clearTimeout(hard));
}, Number(ms));
