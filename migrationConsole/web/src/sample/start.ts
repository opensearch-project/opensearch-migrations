import { setupWorker } from "msw/browser";

import { sampleHandlers } from "./handlers";

const worker = setupWorker(...sampleHandlers(sessionStorage));
await worker.start({ quiet: true, onUnhandledRequest: "bypass" });
await import("../main");
