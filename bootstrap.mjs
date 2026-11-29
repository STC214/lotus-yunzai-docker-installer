import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const upstream = "https://github.com/MOPELotus/Lotus-Yunzai.git";
export function command(args, cwd) {
  const r = spawnSync(args[0], args.slice(1), { cwd, stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`Command failed (exit ${r.status}): ${args[0]} ${args[1] ?? ""}`);
}
export function qq(value) {
  if (value && !/^[1-9]\d{4,11}$/.test(value)) throw new Error("Invalid QQ number");
  return value;
}
function gitRead(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`Git verification failed: ${args[0]}`);
  return r.stdout.replace(/\r?\n$/, "");
}
function entry(file) { return fs.lstatSync(file, { throwIfNoEntry: false }); }
function assertDirectory(dir) {
  if (!entry(dir)?.isDirectory()) throw new Error(`Expected a real directory: ${path.basename(dir)}`);
}
function read(file) {
  if (!entry(file)?.isFile()) throw new Error(`Missing or invalid file: ${path.basename(file)}`);
  return fs.readFileSync(file, "utf8");
}
function readObject(file, parse = JSON.parse) {
  const raw = read(file);
  let value;
  try { value = parse(raw); } catch { /* Configuration parse errors may contain secrets. */ }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid configuration or record: ${path.basename(file)}`);
  return value;
}
const render = value => JSON.stringify(value, null, 2) + "\n";
function syncDirectory(dir) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
// Publish complete files without ever replacing an existing record or user config.
function publish(file, value) {
  const dir = path.dirname(file);
  const temporary = path.join(dir, `.lotus-prepare-${randomBytes(12).toString("hex")}.tmp`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, render(value));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.linkSync(temporary, file);
    syncDirectory(dir);
  } finally { fs.unlinkSync(temporary); }
}
const configNames = ["bot.yaml", "server.yaml", "other.yaml"];
function validateConfig(config, readConfig) {
  assertDirectory(config);
  const [bot, server, other] = configNames.map(name => readConfig(name));
  if (bot?.imageRenderPreset !== "low") throw new Error("Expected imageRenderPreset: low in bot.yaml");
  if (server?.port !== 2536 || (server.onebot_port !== undefined && server.onebot_port !== 2536) ||
      server.onebot_enable === false || typeof server.onebot_token !== "string" ||
      !/^[^\s\0]+$/.test(server.onebot_token))
    throw new Error("Incompatible OneBot port, listener setting or token in server.yaml");
  const masters = typeof other?.master === "string" ? [other.master] : other?.master;
  if (!Array.isArray(masters) || !masters.every(value => typeof value === "string" &&
      /^(?:stdin:stdin|[1-9]\d*:[1-9]\d*)$/.test(value)))
    throw new Error("Invalid master list in other.yaml");
}
export function prepare(root, ref, bot, master, {
  name = "lotus-easy", home = root, execute = command, query = gitRead,
} = {}) {
  qq(bot); qq(master);
  if (!!bot !== !!master || (bot && bot === master)) throw new Error("Supply different bot and master QQ numbers together");
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes("..")) throw new Error("Invalid source ref");
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("Invalid instance name");
  assertDirectory(root);
  const app = path.join(root, "app");
  const config = path.join(app, "config");
  const marker = path.join(root, "managed.json");
  const journal = path.join(root, ".prepare-pending.json");
  const settings = { upstream, ref, bot, master, name, home };
  const git = (...args) => query(args, app);
  function verifySettings(record) {
    if (Object.keys(settings).some(key => record[key] !== settings[key]))
      throw new Error("Existing installation settings differ; no automatic overwrite");
  }
  function verifyOrigin() {
    assertDirectory(app);
    assertDirectory(path.join(app, ".git"));
    if (git("config", "--local", "--get-all", "remote.origin.url") !== upstream ||
        git("remote", "get-url", "origin") !== upstream)
      throw new Error("Unexpected Git remote");
  }
  function verifyBun() {
    if (readObject(path.join(app, "package.json")).packageManager !== "bun@1.4.4")
      throw new Error("Upstream Bun version changed; update installer image first");
  }
  function verifyCommit(expected) {
    if (typeof expected !== "string" || !/^[a-f0-9]{40}$/.test(expected) ||
        git("rev-parse", "--verify", "HEAD") !== expected)
      throw new Error("Git HEAD differs from the recorded commit");
  }
  function verifyTrackedFiles() {
    if (git("status", "--porcelain", "--untracked-files=no", "--ignore-submodules=dirty"))
      throw new Error("Tracked files in app have local changes; no automatic overwrite");
  }
  if (entry(marker)) {
    const record = readObject(marker);
    verifySettings(record);
    verifyOrigin();
    verifyCommit(record.commit);
    verifyTrackedFiles();
    verifyBun();
    validateConfig(config, name => readObject(path.join(config, name), globalThis.Bun?.YAML?.parse ?? JSON.parse));
    if (entry(journal)) {
      const pending = readObject(journal);
      verifySettings(pending);
      if (pending.commit !== record.commit) throw new Error("Pending preparation disagrees with managed record");
      fs.unlinkSync(journal);
      syncDirectory(root);
    }
    return;
  }
  let pending;
  if (entry(journal)) {
    pending = readObject(journal);
    verifySettings(pending);
    verifyOrigin();
    verifyCommit(pending.commit);
    verifyTrackedFiles();
    verifyBun();
  } else {
    fs.mkdirSync(app, { recursive: true });
    assertDirectory(app);
    if (!entry(path.join(app, ".git"))) {
      if (fs.readdirSync(app).length) throw new Error("App directory is not empty");
      // Do not leave an app repository without an origin if initialization is interrupted.
      const staged = fs.mkdtempSync(path.join(root, ".prepare-git-"));
      try {
        execute(["git", "init", staged], root);
        execute(["git", "-C", staged, "remote", "add", "origin", upstream], root);
        fs.renameSync(path.join(staged, ".git"), path.join(app, ".git"));
        syncDirectory(app);
      } finally { fs.rmSync(staged, { recursive: true, force: true }); }
    }
    verifyOrigin();
    if (entry(config)) {
      assertDirectory(config);
      for (const name of configNames)
        if (entry(path.join(config, name))) throw new Error("Pre-existing config; manual review required");
    }
    verifyTrackedFiles();
    execute(["git", "fetch", "--depth=1", "origin", ref], app);
    execute(["git", "checkout", "--detach", "--no-overwrite-ignore", "FETCH_HEAD"], app);
    verifyBun();
    const commit = git("rev-parse", "--verify", "FETCH_HEAD");
    verifyCommit(commit);
    fs.mkdirSync(config, { recursive: true });
    assertDirectory(config);
    for (const name of configNames)
      if (entry(path.join(config, name))) throw new Error("Pre-existing config; manual review required");
    pending = { ...settings, commit, files: {
      "bot.yaml": { imageRenderPreset: "low" },
      "server.yaml": { port: 2536, onebot_token: randomBytes(32).toString("hex") },
      "other.yaml": { master: bot ? ["stdin:stdin", `${bot}:${master}`] : ["stdin:stdin"] },
    } };
    syncDirectory(app);
    publish(journal, pending);
  }
  validateConfig(config, name => pending.files?.[name]);
  const missing = [];
  for (const name of configNames) {
    const target = path.join(config, name);
    if (!entry(target)) missing.push(name);
    else if (read(target) !== render(pending.files[name]))
      throw new Error(`Config differs from interrupted preparation: ${name}; no overwrite`);
  }
  for (const name of missing) publish(path.join(config, name), pending.files[name]);
  syncDirectory(config);
  publish(marker, { ...settings, commit: pending.commit });
  fs.unlinkSync(journal);
  syncDirectory(root);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, root = "/state", ref = "64c033e7bdacb123018d0aab3a8a3e7fb1df01f3",
    bot = "", master = "", name = "lotus-easy", home = root] = process.argv.slice(2);
  try {
    if (mode !== "prepare") throw new Error("Expected prepare");
    prepare(root, ref, bot, master, { name, home });
    console.log("Configuration prepared; secret token was not printed.");
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
