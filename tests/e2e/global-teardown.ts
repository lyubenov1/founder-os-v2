// Playwright calls this even when the setup was interrupted; a function
// returned by the setup would not exist yet.
export { stopServer as default } from "./global-setup.js";
