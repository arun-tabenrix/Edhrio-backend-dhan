const { execFileSync, spawn } = require("child_process");
const net = require("net");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
require("dotenv").config({ path: path.join(projectRoot, ".env"), override: false });

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || "0.0.0.0";
const nodemonBin = path.join(projectRoot, "node_modules", "nodemon", "bin", "nodemon.js");

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function findWindowsPortListeners(targetPort) {
  const output = execFileSync("netstat", ["-ano", "-p", "tcp"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pids = [];

  output.split(/\r?\n/).forEach((line) => {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[0] !== "TCP") return;

    const localAddress = parts[1] || "";
    const state = parts[3] || "";
    const pid = parts[4] || "";
    if (state !== "LISTENING") return;
    if (!localAddress.endsWith(`:${targetPort}`)) return;
    if (pid === String(process.pid)) return;
    pids.push(pid);
  });

  return unique(pids);
}

function findUnixPortListeners(targetPort) {
  try {
    const output = execFileSync("lsof", ["-ti", `tcp:${targetPort}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return unique(output.split(/\s+/).filter((pid) => pid !== String(process.pid)));
  } catch (_) {
    return [];
  }
}

function findPortListeners(targetPort) {
  return process.platform === "win32"
    ? findWindowsPortListeners(targetPort)
    : findUnixPortListeners(targetPort);
}

function killProcessTree(pid) {
  if (process.platform === "win32") {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return;
  }

  try {
    process.kill(Number(pid), "SIGTERM");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
}

function canListen(targetPort, targetHost) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => {
      server.close(() => resolve(true));
    });
    server.listen(targetPort, targetHost);
  });
}

async function waitForPort(targetPort, targetHost) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await canListen(targetPort, targetHost)) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

function startNodemon() {
  const child = spawn(process.execPath, [nodemonBin, "index.js"], {
    cwd: projectRoot,
    env: process.env,
    stdio: "inherit",
  });

  const forwardSignal = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.once("SIGINT", () => forwardSignal("SIGINT"));
  process.once("SIGTERM", () => forwardSignal("SIGTERM"));

  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

async function main() {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT value: ${process.env.PORT}`);
  }

  const listeners = findPortListeners(port);
  for (const pid of listeners) {
    console.log(`[DevStart] Stopping existing process on port ${port}: PID ${pid}`);
    killProcessTree(pid);
  }

  const portFree = await waitForPort(port, host);
  if (!portFree) {
    throw new Error(`Port ${port} is still busy after cleanup.`);
  }

  startNodemon();
}

main().catch((err) => {
  console.error(`[DevStart] ${err.message}`);
  process.exit(1);
});
