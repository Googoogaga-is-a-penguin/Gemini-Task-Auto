"use strict";

const { ConfigStore } = require("./config");
const { NativeBrowserWorker } = require("./browser-worker");
const { createDashboardServer } = require("./server");

function parseArgs(argv) {
  const args = {
    loginFirst: false,
    background: false,
    autoEnable: false,
    port: Number(process.env.PORT) || 3789,
    host: process.env.HOST || "127.0.0.1"
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--login") args.loginFirst = true;
    else if (a === "--background" || a === "--headless") args.background = true;
    else if (a === "--auto-enable") args.autoEnable = true;
    else if (a === "--port" && argv[i + 1]) args.port = Number(argv[++i]) || args.port;
    else if (a === "--host" && argv[i + 1]) args.host = argv[++i];
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const store = new ConfigStore();
  const settings = store.getSettings();

  if (args.autoEnable && !settings.enabled) {
    settings.enabled = true;
    store.saveSettings(settings);
  }

  const worker = new NativeBrowserWorker(store);
  const server = createDashboardServer({ store, worker });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(args.port, args.host, resolve);
  });

  const dashboardUrl = `http://${args.host}:${args.port}`;
  const openLogin = args.loginFirst || (!args.background && !store.hasSavedProfile());

  console.log("============================================================");
  console.log("Gemini Task Auto — Independent Background Browser Daemon");
  console.log(`Dashboard : ${dashboardUrl}`);
  console.log(`Profile   : ${store.profileDir}`);
  console.log(
    `Mode      : ${
      openLogin
        ? "Clean Native Login Window (zero CDP/Playwright — close window after login to enter background)"
        : "Hidden Background (--headless=new + Raw CDP)"
    }`
  );
  console.log("============================================================");

  try {
    if (openLogin) {
      await worker.startCleanLoginWindow();
    } else {
      await worker.startBackground();
    }
  } catch (err) {
    console.error(`[Startup Error] ${err.message}`);
    console.error(`Dashboard is still reachable at ${dashboardUrl}.`);
  }

  let exiting = false;
  async function shutdown(signal) {
    if (exiting) return;
    exiting = true;
    console.log(`\nReceived ${signal}, shutting down cleanly...`);
    try {
      await worker.stop();
    } catch {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
