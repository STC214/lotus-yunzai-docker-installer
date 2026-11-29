import fs from "node:fs";
import path from "node:path";
import { prepare, upstream } from "../bootstrap.mjs";

const args = process.argv.slice(2);
const [action, sub, format] = args;
const file = process.env.MOCK_STATE;
fs.appendFileSync(process.env.MOCK_EVENTS, JSON.stringify(args) + "\n");
const state = JSON.parse(fs.readFileSync(file, "utf8"));
const save = () => fs.writeFileSync(file, JSON.stringify(state));
const output = value => { if (value !== undefined) console.log(value); };
const fail = (code = 1) => process.exit(code);
const option = flag => args[args.indexOf(flag) + 1];
const id = name => "id:" + name;
const containerName = value => value?.startsWith("id:") ? value.slice(3) : value;
const name = containerName(args.at(-1));
const host = process.env.LOTUS_HOME;
const home = process.env.MOCK_HOME;
const container = state.containers[name];
const imageId = "sha256:" + "a".repeat(64);

switch (action) {
  case "context": output(state.endpoint ?? "unix:///var/run/docker.sock"); break;
  case "info":
    if (sub === "--format") output(format.includes("DriverStatus") ? (state.driverType ?? "") : process.env.MOCK_DOCKER_ROOT);
    break;
  case "image":
    if (!state.image) fail();
    if (format === "-f") output(imageId);
    break;
  case "build":
    if (name !== "-" || !fs.readFileSync(0, "utf8").startsWith("ARG BUN_VERSION=1.4.4")) fail(44);
    state.image = true;
    save();
    break;
  case "container":
    if (sub === "ls") {
      if (state.containerListFails) fail(47);
      for (const [key, item] of Object.entries(state.containers)) output((item.listNames ?? key) + " " + id(key));
      break;
    }
    if (sub !== "inspect" || !container || args.at(-1) !== id(name)) fail();
    if (format === "-f") {
      const template = args[3];
      if (template.includes('lotus-easy.home')) output(container.home + "\n" + container.prefix);
      else if (template.includes(".Mounts")) output(container.mountDest + ":" + container.mount + (container.extraMount ?? ""));
      else if (template.includes(".NetworkID")) output(container.networkName + ":" + container.networkId + (container.extraNetwork ?? ""));
      else if (template.includes(".Aliases")) output(container.alias);
      else if (template.includes(".Name")) output(`/${name}:${container.status}`);
      else if (template === "{{.State.Status}}") output(container.status);
      else if (template === "{{.State.ExitCode}}") output(container.exitCode ?? 0);
      else if (template === "{{.Image}}") output(container.image);
      else fail(44);
    }
    break;
  case "network": {
    if (sub === "create") {
      const id = "network-id:" + name;
      state.networks[name] = { home: host, prefix: process.env.LOTUS_NAME, id };
      save();
      output(id);
    } else if (sub === "ls") {
      if (state.networkListFails) fail(47);
      for (const [key, value] of Object.entries(state.networks)) output(key + " " + value.id);
      if (state.duplicateNetwork) output("lotus-easy-net additional-network-id");
    } else {
      const net = Object.values(state.networks).find(net => net.id === name);
      if (sub !== "inspect" || !net) fail();
      if (format === "-f") {
        const template = args[3];
        output(template.includes("lotus-easy.home") ? net.home + "\n" + net.prefix : net.id);
      }
    }
    break;
  }
  case "start":
  case "stop":
    if (!container || args.at(-1) !== id(name)) fail();
    if (action === "start" && state.botStartFails && name.endsWith("-bot")) fail();
    container.status = action === "start" ? "running" : "exited";
    if (action === "start" && !container.networkId) container.networkId = container.configuredNetworkId;
    save();
    break;
  case "logs":
    if (!container || args.at(-1) !== id(name)) fail();
    output(`logs for ${name}`);
    break;
  case "exec": {
    if (state.containers[containerName(sub)]?.status !== "running" || format !== "timeout") fail();
    if (args[4] === "valkey-cli") output(state.ping ?? "PONG");
    else if (args[4] !== "bun" || state.botNotReady) fail();
    break;
  }
  case "create":
  case "run": {
    const job = args.includes("--name") ? option("--name") : "";
    if (args.includes("-d") || action === "create") {
      const labels = args.flatMap((arg, idx) => arg === "--label" ? [args[idx + 1]] : []);
      const label = key => labels.find(s => s.startsWith(`${key}=`))?.slice(key.length + 1);
      const mount = option("--mount").match(/^type=bind,src=(.*),dst=(.*)$/);
      const net = Object.values(state.networks).find(net => net.id === option("--network"));
      if (!net || !mount || mount[2] !== (action === "create" ? "/app" : "/data")) fail(44);
      state.containers[job] = {
        home: label("io.stc214.lotus-easy.home"), prefix: label("io.stc214.lotus-easy.name"),
        mount: "bind:true:" + mount[1], mountDest: mount[2], image: option("--entrypoint") === "bun" ? imageId : null,
        status: action === "create" ? "created" : "running",
        networkId: action === "create" ? "" : net.id, configuredNetworkId: net.id,
        networkName: Object.keys(state.networks).find(name => state.networks[name] === net),
        alias: args.includes("--network-alias") ? option("--network-alias") : undefined,
      };
      save();
      output(id(job));
    } else if (args.includes("prepare")) {
      const [, root, ref, bot, master, instance, hostHome] = args.slice(args.indexOf("prepare"));
      if (root !== "/state" || hostHome !== host || instance !== process.env.LOTUS_NAME) fail(44);
      prepare(home, ref, bot, master, {
        name: instance, home: hostHome,
        execute(argv) {
          if (argv[1] === "init") fs.mkdirSync(path.join(argv[2], ".git"));
          if (argv[1] === "checkout") fs.writeFileSync(path.join(home, "app/package.json"), '{"packageManager":"bun@1.4.4"}');
        },
        query: argv => argv[0] === "rev-parse" ? "a".repeat(40) : argv[0] === "status" ? "" : upstream,
      });
    } else if (name === "live") {
      if (state.initFails) fail(42);
    } else if (name === "--version") {
      output(state.bunVersion ?? "1.4.4");
    } else if (option("--entrypoint") === "tar") {
      const mount = args.find(arg => arg.includes(",dst=/backup"));
      const source = mount.slice("type=bind,src=".length, mount.indexOf(",dst=/backup"));
      if (!source.startsWith(host + "/backups/")) fail(44);
      const archive = path.join(home, source.slice(host.length + 1), "archive.partial");
      if (args.includes("-czf")) {
        fs.writeFileSync(archive, "mock archive");
        if (state.archiveOrphan) {
          state.containers[job] = { status: "running" };
          save();
          fail(43);
        }
        if (state.holdArchive) {
          fs.writeFileSync(process.env.MOCK_GATE + ".entered", "");
          for (let remaining = 200; !fs.existsSync(process.env.MOCK_GATE); remaining--) {
            if (remaining === 0) fail(45);
            await new Promise(resolve => setTimeout(resolve, 50));
          }
        }
        if (state.archiveFails) fail(43);
      } else if (!args.includes("-tzf") || !fs.existsSync(archive) || state.verifyFails) fail(43);
    } else fail(44);
    break;
  }
  default: fail(44);
}
