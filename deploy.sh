#!/bin/sh
# POSIX sh: no Python, Git, Compose or Bun required on the Docker host.
set -eu
umask 077
export LC_ALL=C
MODE=${1:-install}
case "$MODE" in
  help|--help|-h)
    printf '%s\n' 'Usage: sh deploy.sh [install|status|logs|start|stop|restart|backup|connection]'
    printf '%s\n' 'Choose LOTUS_HOME; BOT_QQ and MASTER_QQ are optional as a pair. Read README.md first.'
    exit 0 ;;
  install|status|logs|start|stop|restart|backup|connection) ;;
  *) printf '%s\n' "Unknown command: $MODE" >&2; exit 2 ;;
esac
warn() { printf '%s\n' "$*" >&2; }
die() { warn "$@"; exit 1; }
physical_path() {
  # Preserve newlines in directory names until the caller can reject them.
  result=$(CDPATH= cd -- "$1" && pwd -P && printf '.') || return 1
  result=${result%?}
  printf '%s.' "${result%?}"
}
script_parent=$(dirname -- "$0" && printf '.')
script_parent=${script_parent%?}
script_parent=${script_parent%?}
HERE=$(physical_path "$script_parent")
HERE=${HERE%?}
CR=$(printf '\r')
check_mount_path() {
  case "$1" in *','*|*'"'*|*"$CR"*|*'
'*) die 'Docker bind paths must not contain commas, quotes or newlines.';; esac
}
check_mount_path "$HERE"
command -v docker >/dev/null 2>&1 || die 'Install and start Docker first.'
# Local bind paths and the host lock must refer to the daemon's own filesystem.
if [ -n "${DOCKER_CONTEXT:-}" ] || [ -z "${DOCKER_HOST:-}" ]; then
  endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}') || die 'Docker endpoint is unknown.'
else
  endpoint=$DOCKER_HOST
fi
case "$endpoint" in unix:///*) ;; *) die 'Run on the Docker host using a local Unix socket.';; esac
docker info >/dev/null 2>&1 || die 'Docker daemon is unavailable.'
HOME_DIR=${LOTUS_HOME:-/opt/lotus-easy}
PREFIX=${LOTUS_NAME:-lotus-easy}
case "$PREFIX" in ''|*[!a-z0-9-]*|-*) die 'LOTUS_NAME must contain lowercase letters, digits and hyphens.';; esac
[ "${#PREFIX}" -le 56 ] || die 'LOTUS_NAME must be at most 56 characters for Docker DNS names.'
IMAGE=${LOTUS_IMAGE:-local/lotus-easy:bun1.4.4-v1}
DB_IMAGE=${VALKEY_IMAGE:-valkey/valkey:8.1.12}
for image_ref in "$IMAGE" "$DB_IMAGE"; do
  case "$image_ref" in -*|*[[:space:]]*) die 'Image overrides must be Docker image references.';; esac
done
check_path() {
  case "$1" in /*) ;; *) die 'LOTUS_HOME must be absolute.';; esac
  check_mount_path "$1"
  case "$1" in /|/etc|/usr|/var|/opt|/mnt|/tmp|/home) die 'Choose a dedicated persistent subdirectory.';; esac
}
check_ancestors() {
  ancestor=$1
  while [ -n "$ancestor" ]; do
    [ ! -e "$ancestor/.installer-owner" ] && [ ! -L "$ancestor/.installer-owner" ] ||
      die 'LOTUS_HOME must not be nested inside another installation.'
    ancestor=${ancestor%/*}
  done
}
valid_qq() {
  case "$1" in '') return 0;; 0*|*[!0-9]*) return 1;; esac
  [ "${#1}" -ge 5 ] && [ "${#1}" -le 12 ]
}
REF=${LOTUS_REF:-64c033e7bdacb123018d0aab3a8a3e7fb1df01f3}
check_path "$HOME_DIR"
[ ! -L "$HOME_DIR" ] || die 'Installation root must be a real directory.'
if [ "$MODE" = install ]; then
  bot_qq=${BOT_QQ:-}; master_qq=${MASTER_QQ:-}
  valid_qq "$bot_qq" && valid_qq "$master_qq" || die 'Invalid QQ number.'
  if [ -n "$bot_qq$master_qq" ]; then
    [ -n "$bot_qq" ] && [ -n "$master_qq" ] && [ "$bot_qq" != "$master_qq" ] ||
      die 'Supply different bot and master QQ numbers together.'
  fi
  case "$REF" in [!A-Za-z0-9]*|*[!A-Za-z0-9._/-]*|*..*) die 'Invalid source ref.';; esac
  [ -f "$HERE/Dockerfile" ] && [ -f "$HERE/bootstrap.mjs" ] || die 'Upload the entire installer directory.'
  if [ ! -d "$HOME_DIR" ]; then
    parent=${HOME_DIR%/}
    while [ ! -d "$parent" ]; do parent=${parent%/*}; [ -n "$parent" ] || parent=/; done
    physical=$(physical_path "$parent")
    check_ancestors "${physical%?}"
  fi
  mkdir -p "$HOME_DIR"
fi
[ -d "$HOME_DIR" ] || die 'Installation directory missing.'
HOME_DIR=$(physical_path "$HOME_DIR")
HOME_DIR=${HOME_DIR%?}
check_path "$HOME_DIR"
check_ancestors "${HOME_DIR%/*}"
case "$HERE/" in "$HOME_DIR/"*) die 'LOTUS_HOME must not contain the installer directory.';; esac

BOT="$PREFIX-bot"
DB="$PREFIX-valkey"
NET="$PREFIX-net"
LABEL=io.stc214.lotus-easy.home
NAME_LABEL=io.stc214.lotus-easy.name
OWNER="$HOME_DIR/.installer-owner"
LOCK="$HOME_DIR/.install-lock"
archive_dir=
restore_needed=no
backup_inflight=no

container_list() { docker container ls --all --no-trunc --format '{{.Names}} {{.ID}}'; }
network_list() { docker network ls --no-trunc --format '{{.Name}} {{.ID}}'; }
find_ids() { printf '%s\n' "$1" | awk -v name="$2" '$1 == name {print $2}'; }
find_container_id() {
  # --no-trunc can show legacy link aliases along with the primary name.
  printf '%s\n' "$1" | awk -v name="$2" '{
    count = split($1, names, ",")
    for (i = 1; i <= count; i++) if (names[i] == name) {print $2; break}
  }'
}
inspect() { docker container inspect -f "$1" "$2"; }
owned() {
  label_format='{{index .Config.Labels "io.stc214.lotus-easy.home"}}{{println}}{{index .Config.Labels "io.stc214.lotus-easy.name"}}'
  [ "$(inspect "$label_format" "$1")" = "$identity" ] ||
    die "Existing container is not owned by this installation: $3"
  mount_format='{{range .Mounts}}{{.Destination}}:{{.Type}}:{{.RW}}:{{.Source}}{{println}}{{end}}'
  [ "$(inspect "$mount_format" "$1")" = "$4:bind:true:$HOME_DIR/$2" ] ||
    die "Unexpected data mount on container: $3"
}
network_owned() {
  [ -n "$network_id" ] || die "Network missing: $NET"
  [ "$(docker network inspect -f '{{index .Labels "io.stc214.lotus-easy.home"}}{{println}}{{index .Labels "io.stc214.lotus-easy.name"}}' "$network_id")" = "$identity" ] ||
    die "Network missing or not owned by this installation: $NET"
}
on_network() {
  details=$(inspect '{{range $name, $net := .NetworkSettings.Networks}}{{$name}}:{{$net.NetworkID}}{{println}}{{end}}' "$1")
  case "$details" in
    "$NET:$network_id") [ -n "$network_id" ] && return 0 ;;
    "$NET:") [ "$(inspect '{{.State.Status}}' "$1")" = created ] && return 0 ;;
  esac
  die "Container is not attached exclusively to the instance network: $2"
}
db_on_network() {
  on_network "$db_id" "$DB"
  aliases=$(inspect '{{with index .NetworkSettings.Networks "'"$NET"'"}}{{range .Aliases}}{{println .}}{{end}}{{end}}' "$db_id")
  printf '%s\n' "$aliases" | grep -Fx valkey >/dev/null ||
    die 'Valkey is missing the required network alias.'
}
ping_db() {
  pong=$(docker exec "$db_id" timeout 5 valkey-cli ping 2>/dev/null) && [ "$pong" = PONG ]
}
wait_for() {
  remaining=$1
  shift
  until "$@" >/dev/null 2>&1; do
    remaining=$((remaining - 1))
    [ "$remaining" -gt 0 ] || return 1
    sleep 2
  done
}
db_ready() {
  docker start "$db_id" >/dev/null && wait_for 60 ping_db
}
probe() {
  docker exec "$bot_id" timeout 5 bun -e '
    const s = await Bun.connect({hostname:"127.0.0.1",port:2536,socket:{
      data(){},open(s){s.end()},error(){process.exit(1)}
    }});'
}
bot_ready() {
  docker start "$bot_id" >/dev/null && wait_for 90 probe
}
start_pair() {
  db_ready || die 'Valkey startup or PONG check failed; inspect database logs.'
  bot_ready || die 'Bot startup or TCP port 2536 check failed; run logs to diagnose.'
  printf '%s\n' 'Bot TCP port 2536 and database ready. OneBot and QQ require separate acceptance.'
}
stop_bot() { docker stop -t 45 "$bot_id" >/dev/null; }
stop_db() { docker stop -t 30 "$db_id" >/dev/null; }
active() {
  case "$1" in running|restarting|paused) return 0;; *) return 1;; esac
}
restore_running() {
  if [ "$running_db" = yes ]; then
    db_ready || { warn 'Service recovery failed: Valkey startup or PONG check failed.'; return 1; }
  fi
  if [ "$running_bot" = yes ]; then
    bot_ready || { warn 'Service recovery failed: bot startup or TCP port 2536 check failed.'; return 1; }
  fi
}
cleanup() {
  rc=$?
  trap - 0
  trap '' HUP INT TERM
  if [ "$backup_inflight" = yes ]; then
    if ! current=$(container_list) || [ -n "$(find_container_id "$current" "$PREFIX-backup")" ]; then
      warn 'Backup job exit could not be confirmed; leaving services and lock unchanged for inspection.'
      exit 1
    fi
  fi
  if [ "$restore_needed" = yes ]; then
    if [ "$running_db$running_bot" = nono ]; then
      printf '%s\n' 'No services were running before backup.'
    elif restore_running; then
      printf '%s\n' 'Service recovery verified (only previously active services).'
    else
      rc=1
    fi
  fi
  if [ -n "$archive_dir" ] && [ ! -f "$archive_dir/lotus.tgz" ]; then
    rm -f "$archive_dir/archive.partial" || rc=1
    rmdir "$archive_dir" || rc=1
  fi
  rm -f "$LOCK/owner" || rc=1
  rmdir "$LOCK" || rc=1
  exit "$rc"
}

# Take the same lock before checking ownership or making any state changes.
case "$MODE" in
  install|start|stop|restart|backup)
    mkdir "$LOCK" 2>/dev/null || die 'Another operation is active or a stale .install-lock needs review.'
    trap cleanup 0
    trap 'exit 129' HUP
    trap 'exit 130' INT
    trap 'exit 143' TERM ;;
esac
for entry in .installer-owner app managed.json valkey backups; do
  [ ! -L "$HOME_DIR/$entry" ] || die "Unexpected symlink in instance directory: $entry"
done
identity=$(printf '%s\n%s' "$HOME_DIR" "$PREFIX")
new_home=no
if [ -f "$OWNER" ]; then
  saved_identity=$(cat "$OWNER")
  [ "$saved_identity" != "$HOME_DIR" ] ||
    die 'Legacy installation lacks an instance binding; review migration before use.'
  [ "$saved_identity" = "$identity" ] || die 'LOTUS_HOME is bound to another instance name or path.'
elif [ "$MODE" = install ]; then
  [ "$(ls -A "$HOME_DIR")" = .install-lock ] || die 'Nonempty unmanaged directory; select a new LOTUS_HOME.'
  new_home=yes
else
  die 'Installation owner record missing.'
fi

bot_id=
db_id=
network_id=
case "$MODE" in
  connection) ;;
  *)
    containers=$(container_list) || die 'Could not list Docker containers.'
    bot_id=$(find_container_id "$containers" "$BOT")
    db_id=$(find_container_id "$containers" "$DB") ;;
esac
# Read-only subcommands inspect only the objects they use.
case "$MODE" in
  connection) ;;
  logs)
    if [ -n "$bot_id" ]; then owned "$bot_id" app "$BOT" /app
    elif [ -n "$db_id" ]; then owned "$db_id" valkey "$DB" /data; fi ;;
  *)
    if [ -n "$bot_id" ]; then owned "$bot_id" app "$BOT" /app; fi
    if [ -n "$db_id" ]; then owned "$db_id" valkey "$DB" /data; fi ;;
esac
case "$MODE" in
  install|start|stop|restart|backup)
    for job in "$PREFIX-prepare" "$PREFIX-init" "$PREFIX-backup"; do
      [ -z "$(find_container_id "$containers" "$job")" ] ||
        die "An installer job still exists: $job; inspect it before retrying."
    done ;;
esac
case "$MODE" in
  install|start|restart|backup|connection)
    networks=$(network_list) || die 'Could not list Docker networks.'
    network_id=$(find_ids "$networks" "$NET")
    case "$network_id" in *'
'*) die "Multiple networks share the instance name: $NET";; esac ;;
esac

case "$MODE" in
  status)
    status=0
    if [ -n "$db_id" ]; then
      inspect '{{.Name}}:{{.State.Status}}' "$db_id"
      if ping_db; then printf '%s\n' PONG; else warn 'Valkey: not ready'; status=1; fi
    else warn 'Valkey container missing.'; status=1; fi
    if [ -n "$bot_id" ]; then
      inspect '{{.Name}}:{{.State.Status}}' "$bot_id"
      if probe >/dev/null 2>&1; then printf '%s\n' 'Bot TCP port 2536: ready'
      else warn 'Bot TCP port 2536: not ready'; status=1; fi
    else warn 'Bot container missing.'; status=1; fi
    exit "$status" ;;
  logs)
    if [ -n "$bot_id" ]; then exec docker logs --tail 100 -f "$bot_id"; fi
    if [ -n "$db_id" ]; then exec docker logs --tail 100 -f "$db_id"; fi
    die 'No instance container to show logs for.' ;;
  start|restart)
    [ -n "$bot_id" ] && [ -n "$db_id" ] ||
      die 'Start and restart require both containers; finish install first.'
    network_owned; on_network "$bot_id" "$BOT"; db_on_network
    if [ "$MODE" = restart ]; then stop_bot; fi
    start_pair
    exit 0 ;;
  stop)
    [ -n "$bot_id$db_id" ] || die 'No instance container to stop.'
    if [ -n "$bot_id" ]; then stop_bot; fi
    if [ -n "$db_id" ]; then stop_db; fi
    exit 0 ;;
  connection)
    network_owned
    [ ! -L "$HOME_DIR/app/config" ] && [ ! -L "$HOME_DIR/app/config/server.yaml" ] ||
      die 'Unexpected symlink in OneBot configuration.'
    [ -f "$HOME_DIR/app/config/server.yaml" ] && [ -f "$HOME_DIR/managed.json" ] ||
      die 'OneBot configuration has not been prepared yet.'
    printf 'WebSocket: ws://%s:2536/OneBotv11\nNetwork: %s\n' "$BOT" "$NET"
    printf 'Token: read onebot_token in %s/app/config/server.yaml privately.\n' "$HOME_DIR"
    exit 0 ;;
  backup)
    [ -d "$HOME_DIR/app" ] && [ -d "$HOME_DIR/valkey" ] && [ -f "$HOME_DIR/managed.json" ] ||
      die 'Backup requires prepared app, Valkey directory and managed record.'
    image_id=$(docker image inspect -f '{{.Id}}' "$IMAGE") ||
      die 'Local backup image missing; load the installer image first.'
    [ -n "$image_id" ] || die 'Local backup image ID is missing.'
    if [ -n "$db_id$bot_id" ]; then network_owned; fi
    running_db=no; running_bot=no
    if [ -n "$db_id" ]; then
      db_on_network
      db_state=$(inspect '{{.State.Status}}' "$db_id")
      [ "$db_state" != paused ] || die 'Backup requires Valkey not to be paused.'
      if active "$db_state"; then running_db=yes; fi
    fi
    if [ -n "$bot_id" ]; then
      on_network "$bot_id" "$BOT"
      bot_state=$(inspect '{{.State.Status}}' "$bot_id")
      [ "$bot_state" != paused ] || die 'Backup requires the bot not to be paused.'
      if active "$bot_state"; then running_bot=yes; fi
    fi
    mkdir -p "$HOME_DIR/backups"
    stamp=$(date +%Y%m%d-%H%M%S)
    archive_dir=$(mktemp -d "$HOME_DIR/backups/lotus-$stamp.XXXXXX")
    # The archive stays private even if later moved out of its private directory.
    : > "$archive_dir/archive.partial"
    restore_needed=yes
    if [ "$running_bot" = yes ]; then
      stop_bot
      bot_exit=$(inspect '{{.State.ExitCode}}' "$bot_id")
      [ "$bot_exit" != 137 ] || die 'Backup aborted: the bot was force-killed.'
      case "$bot_exit" in 0|143) ;; *) die 'Backup aborted: the bot exited with an unexpected status.';; esac
    fi
    if [ "$running_db" = yes ]; then
      stop_db
      db_exit=$(inspect '{{.State.ExitCode}}' "$db_id")
      [ "$db_exit" != 137 ] || die 'Backup aborted: Valkey was force-killed.'
      [ "$db_exit" = 0 ] || die 'Backup aborted: Valkey did not exit cleanly.'
    fi
    for id in "$bot_id" "$db_id"; do
      [ -n "$id" ] || continue
      state=$(inspect '{{.State.Status}}' "$id")
      case "$state" in created|exited) ;; *) die 'Backup aborted: a container is not stopped.';; esac
    done
    backup_inflight=yes
    docker run --rm --name "$PREFIX-backup" --network none --pull=never --entrypoint tar \
      --mount "type=bind,src=$HOME_DIR,dst=/state,readonly" \
      --mount "type=bind,src=$archive_dir,dst=/backup" \
      "$image_id" -czf /backup/archive.partial -C /state .installer-owner managed.json app valkey ||
      { rc=$?; warn 'Archive creation failed; no verified archive was published.'; exit "$rc"; }
    docker run --rm --name "$PREFIX-backup" --network none --pull=never --entrypoint tar \
      --mount "type=bind,src=$archive_dir,dst=/backup,readonly" \
      "$image_id" -tzf /backup/archive.partial >/dev/null ||
      { rc=$?; warn 'Archive verification failed; no verified archive was published.'; exit "$rc"; }
    backup_inflight=no
    mv "$archive_dir/archive.partial" "$archive_dir/lotus.tgz"
    archive="$archive_dir/lotus.tgz"
    printf 'Archive created and verified: %s\n' "$archive"
    exit 0 ;;
esac

if [ -n "$bot_id" ]; then
  bot_state=$(inspect '{{.State.Status}}' "$bot_id")
  ! active "$bot_state" || die 'Already active. Use status/restart; install will not overwrite a live deployment.'
fi
if [ -n "$network_id" ]; then network_owned; fi
if [ -n "$bot_id" ]; then on_network "$bot_id" "$BOT"; fi
if [ -n "$db_id" ]; then db_on_network; fi

docker_root=$(docker info --format '{{.DockerRootDir}}') || die 'Docker Root Dir is unknown.'
case "$docker_root" in /*) ;; *) die 'Docker Root Dir is not an absolute host path.';; esac
check_space() {
  case "$3" in ''|*[!0-9]*) die "Invalid free-space threshold for $1.";; esac
  [ -d "$2" ] || die "$1 is not accessible locally: $2"
  report=$(df -Pk "$2") || die "Free-space check failed for $1: $2"
  space=$(printf '%s\n' "$report" | awk 'NR > 1 {available=$4} END {print available}')
  case "$space" in ''|*[!0-9]*) die "Free space is unknown for $1: $2";; esac
  [ "$space" -ge "$3" ] || die "Insufficient free space for $1: need $3 KiB (available $space KiB)."
}
check_space LOTUS_HOME "$HOME_DIR" "${MIN_FREE_KB:-8388608}"
docker_min="${MIN_DOCKER_FREE_KB:-${MIN_FREE_KB:-8388608}}"
check_space 'Docker Root Dir' "$docker_root" "$docker_min"
driver_type=$(docker info --format '{{range .DriverStatus}}{{if eq (index . 0) "driver-type"}}{{index . 1}}{{end}}{{end}}') ||
  die 'Docker storage driver type is unknown.'
if [ "$driver_type" = io.containerd.snapshotter.v1 ]; then
  case "${CONTAINERD_ROOT:-}" in
    /*) check_space 'containerd image store' "$CONTAINERD_ROOT" "$docker_min" ;;
    *) die 'Set CONTAINERD_ROOT to the verified absolute containerd image store directory.' ;;
  esac
fi
if [ "$new_home" = yes ]; then
  printf '%s\n' "$identity" > "$LOCK/owner"
  mv "$LOCK/owner" "$OWNER"
fi
if ! image_id=$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null); then
  # Dockerfile is the entire input; never send the installer tree or local data.
  (unset BUILDX_BUILDER; docker build -t "$IMAGE" --build-arg BUN_VERSION=1.4.4 - < "$HERE/Dockerfile")
  image_id=$(docker image inspect -f '{{.Id}}' "$IMAGE")
fi
[ -n "$image_id" ] || die 'Local installer image ID is missing.'
runtime_version=$(docker run --rm --network none --pull=never --entrypoint bun "$image_id" --version)
[ "$runtime_version" = 1.4.4 ] || die 'Installer image must run Bun 1.4.4.'
if [ -n "$bot_id" ]; then
  [ "$(inspect '{{.Image}}' "$bot_id")" = "$image_id" ] ||
    die 'Existing bot uses a different image ID; manage it without reinstalling.'
fi
docker run --rm --name "$PREFIX-prepare" --pull=never --label "$LABEL=$HOME_DIR" --label "$NAME_LABEL=$PREFIX" \
  --cpus "${INIT_CPUS:-1}" --memory "${INIT_MEMORY:-2g}" \
  --env GITHUB_TOKEN --env GH_TOKEN \
  --mount "type=bind,src=$HOME_DIR,dst=/state" \
  --mount "type=bind,src=$HERE/bootstrap.mjs,dst=/bootstrap.mjs,readonly" \
  --entrypoint bun "$image_id" --no-env-file /bootstrap.mjs prepare /state "$REF" "$bot_qq" "$master_qq" "$PREFIX" "$HOME_DIR"
if [ -z "$network_id" ]; then
  network_id=$(docker network create --label "$LABEL=$HOME_DIR" --label "$NAME_LABEL=$PREFIX" "$NET")
  network_owned
fi
mkdir -p "$HOME_DIR/valkey"
if [ -z "$db_id" ]; then
  db_id=$(docker run -d --name "$DB" --label "$LABEL=$HOME_DIR" --label "$NAME_LABEL=$PREFIX" --restart unless-stopped \
    --network "$network_id" --network-alias valkey --log-opt max-size=10m --log-opt max-file=3 \
    --mount "type=bind,src=$HOME_DIR/valkey,dst=/data" "$DB_IMAGE" \
    valkey-server --dir /data --appendonly yes --appendfsync everysec --save '900 1' --protected-mode no)
fi
db_ready || die 'Valkey startup or PONG check failed; inspect database logs.'
if [ -z "$bot_id" ]; then
  # A bot object is created only after successful init. Retrying a failed
  # start of that object must not invalidate the prior initialization.
  docker run --rm --name "$PREFIX-init" --pull=never --label "$LABEL=$HOME_DIR" --label "$NAME_LABEL=$PREFIX" --network "$network_id" \
    --cpus "${INIT_CPUS:-1}" --memory "${INIT_MEMORY:-2g}" \
    --env GITHUB_TOKEN --env GH_TOKEN --env TZ=Asia/Shanghai \
    --env LOTUS_VALKEY_URL=redis://valkey:6379 \
    --mount "type=bind,src=$HOME_DIR/app,dst=/app" --workdir /app \
    --entrypoint bun "$image_id" --no-env-file run init live
  bot_id=$(docker create --name "$BOT" --pull=never --label "$LABEL=$HOME_DIR" --label "$NAME_LABEL=$PREFIX" --restart unless-stopped \
    --network "$network_id" --env TZ=Asia/Shanghai --env LOTUS_VALKEY_URL=redis://valkey:6379 \
    --log-opt max-size=10m --log-opt max-file=3 \
    --mount "type=bind,src=$HOME_DIR/app,dst=/app" --workdir /app \
    --entrypoint bun "$image_id" --no-env-file run start)
fi
bot_ready || die 'Bot startup or TCP port 2536 check failed; run logs to diagnose.'
printf '\nDeployment ready; configuration and data: %s\n' "$HOME_DIR"
printf 'OneBot URL: ws://%s:2536/OneBotv11\n' "$BOT"
printf 'Read README.md to attach LLBot to network %s and set the matching token.\n' "$NET"
printf '%s\n' 'No host port published. No QQ account or other running bot was changed.'
