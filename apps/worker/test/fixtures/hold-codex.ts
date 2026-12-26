import { openAppServer } from "../../dist/codex/process.js";

// A worker stand-in that keeps one App Server open until it is killed or
// paused by the test parent, which then checks what a next start does.
const [executable, home] = process.argv.slice(2) as [string, string];
openAppServer(
  { executable, codexHome: home, home },
  new AbortController().signal,
);
process.stdout.write("open\n");
setInterval(() => {}, 1_000);
