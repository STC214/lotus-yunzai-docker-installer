import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { prepare, qq, upstream } from "../bootstrap.mjs";

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lotus-installer-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const git = { origin: upstream, head: "a".repeat(40), fetched: "a".repeat(40) };
  const execute = (args) => {
    calls.push(args);
    if (args[1] === "init") fs.mkdirSync(path.join(args[2], ".git"), { recursive: true });
    if (args[1] === "checkout")
      fs.writeFileSync(path.join(root, "app/package.json"), JSON.stringify({
        packageManager: options.version ?? "bun@1.4.4",
      }));
  };
  const query = args => args[0] === "rev-parse" ? (args.at(-1) === "HEAD" ? git.head : git.fetched) :
    args[0] === "status" ? (git.dirty ?? "") : git.origin;
  return { root, calls, git, options: { execute, query } };
}
test("fresh install sets low, a random token and exact master mapping", t => {
  const f = fixture(t);
  prepare(f.root, "main", "123456789", "987654321", f.options);
  const read = n => JSON.parse(fs.readFileSync(path.join(f.root, "app/config", n), "utf8"));
  assert.equal(read("bot.yaml").imageRenderPreset, "low");
  assert.match(read("server.yaml").onebot_token, /^[a-f0-9]{64}$/);
  assert.deepEqual(read("other.yaml").master, ["stdin:stdin", "123456789:987654321"]);
  const initial = fs.readFileSync(path.join(f.root, "app/config/server.yaml"), "utf8");
  prepare(f.root, "main", "123456789", "987654321", f.options);
  assert.equal(fs.readFileSync(path.join(f.root, "app/config/server.yaml"), "utf8"), initial);
  assert.equal(f.calls.length, 4);
});
test("no supplied QQ grants terminal access only", t => {
  const f = fixture(t);
  prepare(f.root, "main", "", "", f.options);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, "app/config/other.yaml"))).master, ["stdin:stdin"]);
});
test("existing settings and tokens are never overwritten", t => {
  const f = fixture(t);
  prepare(f.root, "main", "", "", f.options);
  assert.throws(() => prepare(f.root, "other-ref", "", "", f.options), /differ/);
  assert.throws(() => prepare(f.root, "main", "", "", { ...f.options, name: "other" }), /differ/);
  assert.throws(() => prepare(f.root, "main", "", "", { ...f.options, home: "/other" }), /differ/);
});
test("unmanaged source directory is rejected", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "app"));
  fs.writeFileSync(path.join(f.root, "app/user-file"), "preserve");
  assert.throws(() => prepare(f.root, "main", "", "", f.options), /not empty/);
  assert.equal(fs.readFileSync(path.join(f.root, "app/user-file"), "utf8"), "preserve");
});
test("version mismatch never writes runtime configuration", t => {
  const f = fixture(t, { version: "bun@99.0.0" });
  assert.throws(() => prepare(f.root, "main", "", "", f.options), /version changed/);
  assert.equal(fs.existsSync(path.join(f.root, "app/config")), false);
});
test("invalid QQ mapping is rejected before executing Git", t => {
  const f = fixture(t);
  for (const pair of [["12345", ""], ["12345", "12345"], ["1;whoami", "98765"]])
    assert.throws(() => prepare(f.root, "main", ...pair, f.options));
  assert.equal(f.calls.length, 0);
});
test("unsafe source refs are rejected", t => {
  const f = fixture(t);
  for (const ref of ["--upload-pack=evil", "../bad", "main;id", "main\n"])
    assert.throws(() => prepare(f.root, ref, "", "", f.options), /Invalid source ref/);
});
test("QQ validator accepts only bounded positive numeric identifiers", () => {
  assert.equal(qq("123456789"), "123456789");
  assert.throws(() => qq("0"));
  assert.throws(() => qq("123456789012345"));
});
test("an interrupted write resumes without changing the token or fetching again", t => {
  const f = fixture(t);
  const link = fs.linkSync;
  const mock = t.mock.method(fs, "linkSync", (from, to) => {
    if (path.basename(to) === "other.yaml") throw new Error("simulated storage failure");
    link(from, to);
  });
  const run = () => prepare(f.root, "main", "", "", f.options);
  assert.throws(run, /simulated storage failure/);
  mock.mock.restore();
  const server = path.join(f.root, "app/config/server.yaml");
  const journal = path.join(f.root, ".prepare-pending.json");
  const marker = path.join(f.root, "managed.json");
  const original = fs.readFileSync(server, "utf8");
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(journal), true);
  const botConfig = path.join(f.root, "app/config/bot.yaml");
  const initialBot = fs.readFileSync(botConfig);
  fs.writeFileSync(botConfig, '{"imageRenderPreset":"high"}');
  assert.throws(run, /differs from interrupted preparation/);
  assert.equal(fs.readFileSync(botConfig, "utf8"), '{"imageRenderPreset":"high"}');
  assert.equal(fs.existsSync(path.join(f.root, "app/config/other.yaml")), false);
  fs.writeFileSync(botConfig, initialBot);
  run();
  assert.equal(fs.readFileSync(server, "utf8"), original);
  assert.equal(fs.existsSync(journal), false);
  assert.equal(JSON.parse(fs.readFileSync(marker)).commit, f.git.head);
  assert.equal(f.calls.length, 4);
});
test("managed install checks real origin, HEAD and required config without overwriting", t => {
  const f = fixture(t);
  const run = () => prepare(f.root, "main", "", "", f.options);
  run();
  f.git.origin = "https://example.invalid/other";
  assert.throws(run, /Unexpected Git remote/);
  f.git.origin = upstream;
  f.git.head = "b".repeat(40);
  assert.throws(run, /Git HEAD differs/);
  f.git.head = f.git.fetched;
  f.git.dirty = " M package.json";
  assert.throws(run, /Tracked files in app have local changes/);
  f.git.dirty = "";
  const bot = path.join(f.root, "app/config/bot.yaml");
  fs.writeFileSync(bot, '{"imageRenderPreset":"high"}');
  assert.throws(run, /Expected imageRenderPreset: low/);
  assert.equal(fs.readFileSync(bot, "utf8"), '{"imageRenderPreset":"high"}');
  fs.writeFileSync(bot, '{"imageRenderPreset":"low"}');
  fs.unlinkSync(path.join(f.root, "app/config/server.yaml"));
  assert.throws(run, /Missing or invalid file: server.yaml/);
  assert.equal(f.calls.length, 4);
});
test("managed validation preserves supported master forms and rejects incompatible OneBot settings", t => {
  const f = fixture(t);
  const run = () => prepare(f.root, "main", "", "", f.options);
  run();
  const config = path.join(f.root, "app/config");
  for (const master of [[], "stdin:stdin", ["12345:98765"]]) {
    fs.writeFileSync(path.join(config, "other.yaml"), JSON.stringify({ master }));
    run();
  }
  fs.writeFileSync(path.join(config, "other.yaml"), '{"master":["invalid"]}');
  assert.throws(run, /Invalid master list/);
  for (const change of [{ onebot_enable: false }, { onebot_port: 2537 }, { onebot_token: "with spaces" }]) {
    fs.writeFileSync(path.join(config, "server.yaml"), JSON.stringify({ port: 2536, onebot_token: "fixture", ...change }));
    assert.throws(run, /Incompatible OneBot/);
  }
});
test("pre-existing config is preserved before an interrupted checkout can fetch again", t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, "app/.git"), { recursive: true });
  fs.mkdirSync(path.join(f.root, "app/config"));
  const file = path.join(f.root, "app/config/bot.yaml");
  fs.writeFileSync(file, "local settings");
  assert.throws(() => prepare(f.root, "main", "", "", f.options), /Pre-existing config/);
  assert.deepEqual(f.calls, []);
  assert.equal(fs.readFileSync(file, "utf8"), "local settings");
});
test("failure before the staged repository has an origin leaves app retryable", t => {
  const f = fixture(t);
  assert.throws(() => prepare(f.root, "main", "", "", {
    ...f.options, execute(args) {
      if (args[1] === "-C") throw new Error("failed to set origin");
      f.options.execute(args);
    },
  }), /failed to set origin/);
  assert.deepEqual(fs.readdirSync(path.join(f.root, "app")), []);
  prepare(f.root, "main", "", "", f.options);
  assert.equal(fs.existsSync(path.join(f.root, "managed.json")), true);
});
test("managed validation reads an actual local Git checkout and rejects a changed HEAD", t => {
  const { root } = fixture(t);
  const source = path.join(root, "local-upstream");
  fs.mkdirSync(source);
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  };
  const commit = cwd => git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-m", "test revision");
  git(source, "init");
  fs.writeFileSync(path.join(source, "package.json"), '{"packageManager":"bun@1.4.4"}');
  git(source, "add", "package.json");
  commit(source);
  const ref = git(source, "rev-parse", "HEAD");
  const options = {
    execute(args, cwd) {
      if (args[1] === "fetch") git(cwd, "fetch", "--depth=1", source, ref);
      else git(cwd, ...args.slice(1));
    },
  };
  prepare(root, ref, "", "", options);
  prepare(root, ref, "", "", options);
  const app = path.join(root, "app");
  assert.equal(git(app, "rev-parse", "HEAD"), ref);
  git(app, "remote", "set-url", "origin", source);
  assert.throws(() => prepare(root, ref, "", "", options), /Unexpected Git remote/);
  git(app, "remote", "set-url", "origin", upstream);
  fs.writeFileSync(path.join(app, "different.txt"), "local change");
  git(app, "add", "different.txt");
  commit(app);
  assert.throws(() => prepare(root, ref, "", "", options), /Git HEAD differs/);
});
