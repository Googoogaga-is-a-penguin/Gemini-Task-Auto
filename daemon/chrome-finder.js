"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.F_OK);
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function whichBinary(name) {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    return first && isExecutable(first) ? first : null;
  } catch {
    return null;
  }
}

function getCandidatePaths(preferredChannel = "auto") {
  const platform = process.platform;
  const groups = { chrome: [], msedge: [], brave: [], chromium: [] };

  if (platform === "darwin") {
    groups.chrome.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
      path.join(process.env.HOME || "", "Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
    );
    groups.msedge.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    groups.brave.push("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");
    groups.chromium.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
  } else if (platform === "win32") {
    const pf = process.env.PROGRAMFILES || "C:\\Program Files";
    const pf86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const localApp = process.env.LOCALAPPDATA || "";
    groups.chrome.push(
      path.join(pf, "Google\\Chrome\\Application\\chrome.exe"),
      path.join(pf86, "Google\\Chrome\\Application\\chrome.exe"),
      localApp ? path.join(localApp, "Google\\Chrome\\Application\\chrome.exe") : ""
    );
    groups.msedge.push(
      path.join(pf86, "Microsoft\\Edge\\Application\\msedge.exe"),
      path.join(pf, "Microsoft\\Edge\\Application\\msedge.exe"),
      localApp ? path.join(localApp, "Microsoft\\Edge\\Application\\msedge.exe") : ""
    );
    groups.brave.push(
      path.join(pf, "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
      localApp ? path.join(localApp, "BraveSoftware\\Brave-Browser\\Application\\brave.exe") : ""
    );
    groups.chromium.push(
      localApp ? path.join(localApp, "Chromium\\Application\\chrome.exe") : ""
    );
  } else {
    groups.chrome.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/opt/google/chrome/google-chrome"
    );
    groups.msedge.push("/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable");
    groups.brave.push("/usr/bin/brave-browser", "/usr/bin/brave");
    groups.chromium.push("/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium");
  }

  const order =
    preferredChannel === "msedge"
      ? ["msedge", "chrome", "brave", "chromium"]
      : preferredChannel === "brave"
        ? ["brave", "chrome", "msedge", "chromium"]
        : preferredChannel === "chromium"
          ? ["chromium", "chrome", "msedge", "brave"]
          : ["chrome", "msedge", "brave", "chromium"];

  return order.flatMap((k) => groups[k]).filter(Boolean);
}

function findChromeExecutable({ executablePath = "", channel = "auto" } = {}) {
  const envPath = process.env.CHROME_PATH || process.env.BROWSER_PATH || "";
  const explicit = String(executablePath || envPath).trim();
  if (explicit) {
    if (isExecutable(explicit)) return explicit;
    throw new Error(`Configured browser executable not found: ${explicit}`);
  }

  for (const candidate of getCandidatePaths(channel)) {
    if (isExecutable(candidate)) return candidate;
  }

  const binNames =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe", "brave.exe"]
      : ["google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser", "chromium", "chromium-browser"];

  for (const name of binNames) {
    const found = whichBinary(name);
    if (found) return found;
  }

  throw new Error(
    "Could not locate an installed Chrome / Edge / Brave / Chromium binary. " +
      "Install Google Chrome or set CHROME_PATH (or Browser Executable Path in Dashboard Settings)."
  );
}

module.exports = { findChromeExecutable, getCandidatePaths };
