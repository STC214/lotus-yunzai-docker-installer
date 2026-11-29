import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
test("POSIX shell syntax is valid", () => {
  const result = spawnSync("sh", ["-n", "deploy.sh"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
test("help does not require Docker or start any container", () => {
  const result = spawnSync("sh", ["deploy.sh", "help"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /install\|status\|logs/);
});
test("unknown command is rejected before Docker operations", () => {
  const result = spawnSync("sh", ["deploy.sh", "destroy-everything"], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /Unknown command/);
});
test("deployment does not contain a destructive container cleanup command", () => {
  const script = fs.readFileSync(new URL("../deploy.sh", import.meta.url), "utf8");
  assert.doesNotMatch(script, /docker\s+(?:system\s+prune|volume\s+(?:prune|rm)|rm)\b/);
  assert.doesNotMatch(script, /--privileged|docker\.sock|--publish/);
  assert.match(script, /--appendonly yes/);
  assert.match(script, /--memory/);
});
test("the handbook install example contains plain shell assignments", () => {
  const handbook = fs.readFileSync(new URL("../AI_DEPLOYMENT.md", import.meta.url), "utf8");
  const line = handbook.split(/\r?\n/).find(line => line.startsWith("LOTUS_HOME=/mnt/") && line.endsWith("sh deploy.sh install"));
  assert.match(line ?? "", /^(?:[A-Z_]+=[^\s+]+ )+sh deploy\.sh install$/);
});
test("Dockerfile uses the pinned Bun base and the matching Debian runtime package", () => {
  const dockerfile = fs.readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  assert.match(dockerfile, /^ARG BUN_VERSION=1\.4\.4$/m);
  assert.match(dockerfile, /^FROM oven\/bun:\$\{BUN_VERSION\}$/m);
  assert.match(dockerfile, /\blibvips42t64\b/);
  assert.doesNotMatch(dockerfile, /\blibvips42\b|^\s*(?:COPY|ADD)\s/im);
});

const slashes = file => file.replaceAll("\\", "/");
function fixture(t) {
  // Git for Windows supplies POSIX absolute paths and shell tools.
  const windows = process.platform === "win32";
  const execPath = windows && spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout?.trim();
  const shell = windows ? path.resolve(execPath || ".", "../../../bin/sh.exe") : "/bin/sh";
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lotus-cli-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const location = spawnSync(shell, ["-c", "pwd -P"], { cwd: temp, encoding: "utf8" });
  assert.equal(location.status, 0, location.error?.message ?? location.stderr);
  const posix = location.stdout.trim();
  const home = path.join(temp, "home");
  const bindHome = posix + "/home";
  const stateFile = path.join(temp, "state.json");
  const events = path.join(temp, "events.jsonl");
  const gate = path.join(temp, "gate");
  const write = (file, data) => fs.writeFileSync(path.join(temp, file), data, { mode: 0o755 });
  fs.mkdirSync(path.join(temp, "docker-store"));
  fs.mkdirSync(path.join(temp, "containerd-store"));
  fs.mkdirSync(path.join(temp, "bin"));
  write("bin/docker", '#!/bin/sh\nexec "$MOCK_NODE" "$MOCK_DOCKER" "$@"\n');
  write("bin/date", "#!/bin/sh\nprintf '%s\\n' 20260101-000000\n");
  write("bin/sleep", "#!/bin/sh\nexit 0\n");
  write("bin/df", `#!/bin/sh
printf '%s\\n' 'Filesystem 1024-blocks Used Available Capacity Mounted on'
case "$2" in
  "$MOCK_DOCKER_ROOT") free=$MOCK_DOCKER_FREE;;
  "$MOCK_CONTAINERD_ROOT") free=$MOCK_CONTAINERD_FREE;;
  "$LOTUS_HOME") free=$MOCK_HOME_FREE;;
  *) exit 46;;
esac
printf 'disk 99999999 0 %s 0%% /\\n' "$free"
`);
  const get = () => JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const put = state => fs.writeFileSync(stateFile, JSON.stringify(state));
  const set = changes => put({ ...get(), ...changes });
  put({ image: true, containers: {}, networks: {} });
  const env = {
    ...process.env, MSYS2_ARG_CONV_EXCL: "*", MSYS2_ENV_CONV_EXCL: "*",
    LOTUS_HOME: bindHome, LOTUS_NAME: "lotus-easy", LOTUS_REF: "main", LOTUS_IMAGE: "mock/lotus:test",
    BOT_QQ: "", MASTER_QQ: "", DOCKER_HOST: "", DOCKER_CONTEXT: "",
    MIN_FREE_KB: "100", MIN_DOCKER_FREE_KB: "100", CONTAINERD_ROOT: "",
    MOCK_BIN: posix + "/bin", MOCK_NODE: slashes(process.execPath),
    MOCK_DOCKER: slashes(fileURLToPath(new URL("./mock-docker.mjs", import.meta.url))),
    MOCK_STATE: slashes(stateFile), MOCK_EVENTS: slashes(events), MOCK_HOME: slashes(home),
    MOCK_GATE: slashes(gate), MOCK_DOCKER_ROOT: posix + "/docker-store",
    MOCK_CONTAINERD_ROOT: posix + "/containerd-store",
    MOCK_HOME_FREE: "1000", MOCK_DOCKER_FREE: "1000", MOCK_CONTAINERD_FREE: "1000",
  };
  const parameters = (mode, overrides) => [
    shell, ["-c", 'PATH="$MOCK_BIN:$PATH"; export PATH; [ "$(command -v docker)" = "$MOCK_BIN/docker" ] || exit 48; exec /bin/sh deploy.sh "$1"', "mock", mode],
    { cwd: root, env: { ...env, ...overrides }, encoding: "utf8" },
  ];
  const run = (mode, overrides) => spawnSync(...parameters(mode, overrides));
  return {
    home, gate, bindHome, get, put, set, run, containerd: env.MOCK_CONTAINERD_ROOT,
    spawn: mode => spawn(...parameters(mode)),
    events: () => fs.readFileSync(events, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    path: name => path.join(home, name),
  };
}
const ok = result => assert.equal(result.status, 0, result.error?.message ?? result.stderr);
const read = file => fs.readFileSync(file, "utf8");
const failWith = (result, expected) => {
  assert.notEqual(result.status, 0, result.stdout);
  assert.match(result.stderr, expected);
};
const bot = "lotus-easy-bot";
const db = "lotus-easy-valkey";
test("install checks both filesystems and passes only the Dockerfile to build", t => {
  const f = fixture(t);
  f.set({ image: false });
  failWith(f.run("install", { MOCK_HOME_FREE: "99" }), /Insufficient free space for LOTUS_HOME/);
  failWith(f.run("install", { MOCK_DOCKER_FREE: "99" }), /Insufficient free space for Docker Root Dir/);
  assert.equal(f.events().some(([action]) => action === "build"), false);
  ok(f.run("install"));
  assert.deepEqual(f.events().find(([action]) => action === "build"),
    ["build", "-t", "mock/lotus:test", "--build-arg", "BUN_VERSION=1.4.4", "-"]);
  assert.equal(f.get().containers[bot].mount, `bind:true:${f.bindHome}/app`);
});
test("retry reuses prepared config and database; partial status, logs, connection and stop work", t => {
  const f = fixture(t);
  f.set({ initFails: true });
  assert.equal(f.run("install").status, 42);
  assert.equal(fs.existsSync(f.path(".install-lock")), false);
  assert.equal(f.get().containers[bot], undefined);
  const server = read(f.path("app/config/server.yaml"));
  const status = f.run("status");
  failWith(status, /Bot container missing/);
  assert.match(status.stdout, /PONG/);
  const logs = f.run("logs");
  ok(logs);
  assert.match(logs.stdout, /logs for lotus-easy-valkey/);
  const connection = f.run("connection");
  ok(connection);
  assert.match(connection.stdout, /ws:\/\/lotus-easy-bot:2536\/OneBotv11/);
  assert.doesNotMatch(connection.stdout, /[a-f0-9]{64}/);
  ok(f.run("stop"));
  assert.equal(f.get().containers[db].status, "exited");
  f.set({ initFails: false });
  ok(f.run("install"));
  assert.equal(read(f.path("app/config/server.yaml")), server);
  assert.equal(f.events().filter(args => args[0] === "run" && args.includes("-d")).length, 1);
  failWith(f.run("install"), /Already active/);
});
test("directory binding, actual mounts, and network membership reject mismatched instances", t => {
  const f = fixture(t);
  ok(f.run("install"));
  failWith(f.run("install", { LOTUS_NAME: "something-else" }), /bound to another instance/);
  const state = f.get();
  state.containers[db].mount = "bind:true:/different/data";
  f.put(state);
  failWith(f.run("stop"), /Unexpected data mount/);
  assert.equal(f.get().containers[bot].status, "running");
  state.containers[db].mount = `bind:true:${f.bindHome}/valkey`;
  state.containers[db].networkId = "foreign-network";
  f.put(state);
  failWith(f.run("restart"), /not attached exclusively to the instance network/);
  state.containers[db].networkId = state.containers[db].configuredNetworkId;
  state.containers[db].extraNetwork = "\nforeign-network:foreign-id";
  f.put(state);
  failWith(f.run("restart"), /not attached exclusively to the instance network/);
  delete state.containers[db].extraNetwork;
  state.containers[db].alias = "";
  f.put(state);
  failWith(f.run("restart"), /Valkey is missing the required network alias/);
  state.containers[db].prefix = "some-other";
  f.put(state);
  failWith(f.run("stop"), /not owned by this installation/);
});
test("legacy owner is not guessed or rewritten", t => {
  const f = fixture(t);
  fs.mkdirSync(f.home);
  fs.writeFileSync(f.path(".installer-owner"), f.bindHome + "\n");
  failWith(f.run("install", { LOTUS_NAME: "something-else" }), /Legacy installation lacks an instance binding/);
  assert.equal(read(f.path(".installer-owner")), f.bindHome + "\n");
  assert.equal(f.events().some(([action]) => action === "run"), false);
});
test("invalid install inputs and nested instances leave the filesystem untouched", t => {
  const f = fixture(t);
  failWith(f.run("install", { BOT_QQ: "12345" }), /Supply different bot and master/);
  failWith(f.run("install", { LOTUS_REF: "--invalid" }), /Invalid source ref/);
  failWith(f.run("install", { VALKEY_IMAGE: "--invalid" }), /Image overrides must be Docker image references/);
  failWith(f.run("install", { LOTUS_NAME: "a".repeat(57) }), /LOTUS_NAME must be at most 56 characters/);
  failWith(f.run("install", { LOTUS_HOME: f.bindHome + "\r" }), /Docker bind paths must not contain/);
  assert.equal(fs.existsSync(f.home), false);
  fs.mkdirSync(f.home);
  fs.writeFileSync(f.path(".installer-owner"), f.bindHome + "\nlotus-easy\n");
  failWith(f.run("install", { LOTUS_HOME: f.bindHome + "/nested/path", LOTUS_NAME: "other" }), /nested inside another installation/);
  assert.equal(fs.existsSync(f.path("nested")), false);
});
test("containerd storage and actual Bun version are checked before preparation", t => {
  const f = fixture(t);
  f.set({ driverType: "io.containerd.snapshotter.v1", bunVersion: "1.4.3" });
  failWith(f.run("install"), /Set CONTAINERD_ROOT/);
  failWith(f.run("install", { CONTAINERD_ROOT: f.containerd, MOCK_CONTAINERD_FREE: "99" }),
    /Insufficient free space for containerd image store/);
  failWith(f.run("install", { CONTAINERD_ROOT: f.containerd }), /Installer image must run Bun 1.4.4/);
  assert.equal(f.events().some(args => args.includes("prepare") || args[0] === "build"), false);
  assert.equal(fs.existsSync(f.path("managed.json")), false);
});
test("install retry recognizes a created bot before Docker allocates its endpoint", t => {
  const f = fixture(t);
  f.set({ botStartFails: true });
  failWith(f.run("install"), /Bot startup or TCP port/);
  assert.equal(f.get().containers[bot].status, "created");
  assert.equal(f.get().containers[bot].networkId, "");
  f.set({ botStartFails: false, duplicateNetwork: true });
  failWith(f.run("install"), /Multiple networks/);
  f.set({ duplicateNetwork: false });
  ok(f.run("install"));
  assert.equal(f.events().filter(args => args[0] === "create").length, 1);
  assert.equal(f.events().filter(args => args[0] === "run" && args.at(-1) === "live").length, 1);
  assert.equal(f.get().containers[bot].status, "running");
});
test("cold backup holds the shared lock, verifies recovery in order, and generates unique archives", async t => {
  const f = fixture(t);
  ok(f.run("install"));
  f.set({ holdArchive: true });
  const from = f.events().length;
  const proc = f.spawn("backup");
  const done = new Promise((resolve, reject) => {
    let stdout = "", stderr = "";
    proc.stdout.on("data", data => { stdout += data; });
    proc.stderr.on("data", data => { stderr += data; });
    proc.on("error", reject);
    proc.on("close", status => resolve({ status, stdout, stderr }));
  });
  try {
    for (let remaining = 150; !fs.existsSync(f.gate + ".entered"); remaining--) {
      assert.ok(remaining > 0 && proc.exitCode === null, "backup did not enter the archive step");
      await delay(50);
    }
    for (const mode of ["install", "start", "restart", "stop", "backup"])
      failWith(f.run(mode), /Another operation is active/);
  } finally {
    fs.writeFileSync(f.gate, "");
    await done;
  }
  const backup = await done;
  ok(backup);
  assert.match(backup.stdout, /Archive created and verified:[^\n]+\nService recovery verified/);
  const operations = f.events().slice(from).filter(args =>
    ["start", "stop", "exec"].includes(args[0]) || args.includes("-czf") || args.includes("-tzf"));
  assert.deepEqual(operations.map(args => args[0] === "run" ? (args.includes("-czf") ? "archive" : "verify") :
    [args[0], (args[0] === "stop" ? args.at(-1) : args[1]).replace(/^id:/, "")].join(" ")),
  [`stop ${bot}`, `stop ${db}`, "archive", "verify", `start ${db}`, `exec ${db}`, `start ${bot}`, `exec ${bot}`]);
  ok(f.run("backup"));
  const directories = fs.readdirSync(f.path("backups"));
  assert.equal(directories.length, 2);
  for (const dir of directories) assert.deepEqual(fs.readdirSync(f.path(`backups/${dir}`)), ["lotus.tgz"]);
});
test("archive verification failure restores service; readiness failure retains only the verified archive", t => {
  const f = fixture(t);
  ok(f.run("install"));
  f.set({ verifyFails: true });
  const broken = f.run("backup");
  assert.equal(broken.status, 43, broken.stderr);
  assert.match(broken.stderr, /Archive verification failed/);
  assert.doesNotMatch(broken.stdout, /Archive created/);
  assert.match(broken.stdout, /Service recovery verified/);
  assert.deepEqual(fs.readdirSync(f.path("backups")), []);
  assert.equal(f.get().containers[bot].status, "running");
  f.set({ verifyFails: false, botNotReady: true });
  const notReady = f.run("backup");
  failWith(notReady, /Service recovery failed: bot startup or TCP port 2536/);
  assert.match(notReady.stdout, /Archive created and verified/);
  assert.doesNotMatch(notReady.stdout, /Service recovery verified/);
  assert.equal(fs.readdirSync(f.path("backups")).length, 1);
  assert.equal(fs.existsSync(f.path(".install-lock")), false);
});
test("backup does not start services that were already stopped", t => {
  const f = fixture(t);
  ok(f.run("install"));
  ok(f.run("stop"));
  const from = f.events().length;
  ok(f.run("backup"));
  assert.equal(f.events().slice(from).some(([action]) => ["start", "stop", "exec"].includes(action)), false);
  ok(f.run("start"));
  ok(f.run("restart"));
  assert.equal(f.get().containers[bot].status, "running");
});
test("backup stops safely on inventory errors, paused services, or a force-kill", t => {
  const f = fixture(t);
  ok(f.run("install"));
  const from = f.events().length;
  f.set({ containerListFails: true });
  failWith(f.run("backup"), /Could not list Docker containers/);
  const state = f.get();
  state.containerListFails = false;
  state.containers[db].status = "paused";
  state.containers[db].listNames = 'other/legacy-link,' + db;
  f.put(state);
  failWith(f.run("backup"), /Valkey not to be paused/);
  assert.equal(f.events().slice(from).some(([action]) => action === "stop"), false);
  state.containers[db].status = "running";
  state.containers[db].exitCode = 137;
  f.put(state);
  const killed = f.run("backup");
  failWith(killed, /Valkey was force-killed/);
  assert.match(killed.stdout, /Service recovery verified/);
  assert.equal(f.get().containers[bot].status, "running");
  assert.deepEqual(fs.readdirSync(f.path("backups")), []);
});
test("backup holds the lock if the archive client exits but the job remains", t => {
  const f = fixture(t);
  ok(f.run("install"));
  f.set({ archiveOrphan: true });
  const orphan = f.run("backup");
  failWith(orphan, /Backup job exit could not be confirmed/);
  assert.doesNotMatch(orphan.stdout, /Service recovery verified/);
  assert.equal(f.get().containers[bot].status, "exited");
  assert.equal(f.get().containers[db].status, "exited");
  assert.equal(fs.existsSync(f.path(".install-lock")), true);
  failWith(f.run("start"), /Another operation is active/);
});
