"use strict";

const { spawn } = require("node:child_process");
const { ConfigStore } = require("./config");
const { findChromeExecutable } = require("./chrome-finder");

async function main() {
  const store = new ConfigStore();
  const settings = store.getSettings();
  const bin = findChromeExecutable({
    executablePath: settings.browser?.executablePath || "",
    channel: settings.browser?.channel || "auto"
  });
  const targetUrl = settings.browser?.geminiUrl || "https://gemini.google.com/app";

  console.log("============================================================");
  console.log("Gemini Task Auto — Clean Native One-Time Login");
  console.log(`Browser : ${bin}`);
  console.log(`Profile : ${store.profileDir}`);
  console.log("");
  console.log("NOTE: Launching 100% stock Chrome/Edge with ZERO Playwright / ZERO CDP / ZERO automation flags.");
  console.log("1. Sign in to your Google account in the opened window.");
  console.log("2. Wait until https://gemini.google.com/app finishes loading your chats.");
  console.log("3. Close that browser window — your session credentials will be persisted automatically.");
  console.log("============================================================\n");

  const args = [
    `--user-data-dir=${store.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--window-size=1440,900",
    targetUrl
  ];

  const child = spawn(bin, args, { stdio: "inherit" });

  process.on("SIGINT", () => {
    try {
      child.kill("SIGTERM");
    } catch {}
  });

  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });

  if (store.hasSavedProfile()) {
    console.log(`\n[OK] Persistent credentials saved in: ${store.profileDir}`);
    console.log('Run "npm start" to run silently in the hidden background browser.');
  } else {
    console.log("\n[Notice] Browser exited, but no profile data was detected yet. Re-run `npm run login` if needed.");
  }
}

main().catch((err) => {
  console.error("[Login Error]", err.message || err);
  process.exit(1);
});
