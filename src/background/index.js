import { loadState } from "./store.js";
import { registerBrowserListeners, registerMessageListener } from "./Controller.js";

const ready = loadState();
registerBrowserListeners(ready);
registerMessageListener(ready);
ready.catch(console.error);
