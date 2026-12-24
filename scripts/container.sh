#!/bin/bash
# Run the Redis, Postgres and MySQL servers that the tests need.
#
# With apple/container, all checkouts share one set of containers on fixed ports.
# With Docker, each checkout has its own containers on free ports, so that test
# runs in different worktrees cannot conflict. Use "exec" to run a command with
# the correct ports.
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
CONTAINER_NAME="idempot-js-dev"

if command -v container >/dev/null 2>&1; then
    RUNTIME=container
elif command -v docker >/dev/null 2>&1; then
    RUNTIME=docker
    # Two checkouts can have the same directory name, but not the same path.
    CONTAINER_NAME="$CONTAINER_NAME-$(basename "$ROOT" | tr -c 'a-zA-Z0-9\n' '-')-$(cksum <<<"$ROOT" | cut -d' ' -f1)"
else
    RUNTIME=""
fi

REDIS_CONTAINER="$CONTAINER_NAME-redis"
POSTGRES_CONTAINER="$CONTAINER_NAME-postgres"
MYSQL_CONTAINER="$CONTAINER_NAME-mysql"

require_runtime() {
    if [ -z "$RUNTIME" ]; then
        echo "Error: install apple/container (https://github.com/apple/container) or Docker" >&2
        exit 1
    fi
}

container_exists() {
    if [ "$RUNTIME" = docker ]; then
        docker container inspect "$1" >/dev/null 2>&1
        return
    fi
    local output
    output=$(container inspect "$1" 2>/dev/null)
    [ -n "$output" ] && [ "$output" != "[]" ]
}

container_running() {
    if [ "$RUNTIME" = docker ]; then
        [ "$(docker container inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]
        return
    fi
    container inspect "$1" 2>/dev/null | grep -q '"status":"running"'
}

container_state() {
    if container_running "$1"; then
        echo running
    elif container_exists "$1"; then
        echo stopped
    else
        echo "not created"
    fi
}

# Print the host port of a server.
host_port() {
    if [ "$RUNTIME" = docker ]; then
        docker port "$1" | head -n 1 | sed 's/.*://'
        return
    fi
    # Postgres and MySQL stay off the default ports, which local servers
    # usually occupy.
    case "$1" in
        "$REDIS_CONTAINER") echo 6379 ;;
        "$POSTGRES_CONTAINER") echo 5433 ;;
        "$MYSQL_CONTAINER") echo 3307 ;;
    esac
}

# Start an existing container, or create it when absent.
start_container() {
    local name="$1"
    shift

    if container_running "$name"; then
        return
    fi
    echo "Starting $name..."
    if container_exists "$name"; then
        "$RUNTIME" start "$name" >/dev/null
    else
        "$RUNTIME" run -d --name "$name" "$@" >/dev/null
    fi
}

# Wait until a server is ready in its container and reachable from the host.
# Docker opens the host port before the server listens, so the port alone does
# not show that the server is ready.
wait_for() {
    local name="$1" port
    shift

    port=$(host_port "$name")
    for _ in {1..60}; do
        if "$RUNTIME" exec "$name" "$@" >/dev/null 2>&1 && nc -z 127.0.0.1 "$port" 2>/dev/null; then
            return
        fi
        sleep 1
    done
    echo "ERROR: $name is not ready on host port $port"
    echo "If the container is from an earlier version of this script, run: $0 restart"
    "$RUNTIME" logs "$name"
    exit 1
}

start() {
    require_runtime

    local redis_args postgres_args mysql_args mysql_image
    if [ "$RUNTIME" = docker ]; then
        # Docker selects free host ports. The data stays in memory.
        redis_args=(-p 127.0.0.1::6379 --tmpfs /data redis:7-alpine)
        postgres_args=(-p 127.0.0.1::5432 --tmpfs /var/lib/postgresql/data)
        mysql_args=(-p 127.0.0.1::3306 --tmpfs /var/lib/mysql)
        mysql_image=mysql:8
    else
        redis_args=(-p "$(host_port "$REDIS_CONTAINER"):6379" arm64v8/redis:7-alpine)
        postgres_args=(-p "$(host_port "$POSTGRES_CONTAINER"):5432")
        mysql_args=(-p "$(host_port "$MYSQL_CONTAINER"):3306")
        mysql_image=arm64v8/mysql:8
    fi

    start_container "$REDIS_CONTAINER" "${redis_args[@]}" \
        redis-server --appendonly yes

    start_container "$POSTGRES_CONTAINER" "${postgres_args[@]}" \
        -e POSTGRES_USER=idempot \
        -e POSTGRES_PASSWORD=idempot \
        -e POSTGRES_DB=test \
        postgres:16-alpine

    start_container "$MYSQL_CONTAINER" "${mysql_args[@]}" \
        -e MYSQL_ROOT_PASSWORD=rootpass \
        -e MYSQL_USER=idempot \
        -e MYSQL_PASSWORD=idempot \
        -e MYSQL_DATABASE=test \
        "$mysql_image"

    # The images start a temporary server without TCP during their setup, so
    # the checks must use TCP.
    wait_for "$REDIS_CONTAINER" redis-cli ping
    wait_for "$POSTGRES_CONTAINER" pg_isready -h 127.0.0.1 -U idempot
    wait_for "$MYSQL_CONTAINER" mysqladmin ping -h 127.0.0.1

    echo "$CONTAINER_NAME is running (Redis on $(host_port "$REDIS_CONTAINER"), Postgres on $(host_port "$POSTGRES_CONTAINER"), MySQL on $(host_port "$MYSQL_CONTAINER"))"
}

# Run a command with the ports of the servers in its environment. A port that
# is already set stays as it is. If all are set, no container starts.
exec_with_ports() {
    if [ $# -eq 0 ]; then
        echo "Usage: $0 exec <command> [arguments]" >&2
        exit 1
    fi
    if [ -z "$REDIS_PORT" ] || [ -z "$POSTGRES_PORT" ] || [ -z "$MYSQL_PORT" ]; then
        start >&2
        export REDIS_PORT="${REDIS_PORT:-$(host_port "$REDIS_CONTAINER")}"
        export POSTGRES_PORT="${POSTGRES_PORT:-$(host_port "$POSTGRES_CONTAINER")}"
        export MYSQL_PORT="${MYSQL_PORT:-$(host_port "$MYSQL_CONTAINER")}"
    fi
    exec "$@"
}

stop() {
    require_runtime
    echo "Stopping $CONTAINER_NAME..."
    local name
    for name in "$REDIS_CONTAINER" "$POSTGRES_CONTAINER" "$MYSQL_CONTAINER"; do
        "$RUNTIME" stop "$name" >/dev/null 2>&1 || true
        if [ "$RUNTIME" = docker ]; then
            docker rm -v "$name" >/dev/null 2>&1 || true
        else
            container delete "$name" 2>/dev/null || true
        fi
    done
    echo "$CONTAINER_NAME is stopped"
}

status() {
    require_runtime
    echo "Container status:"
    echo "Redis: $(container_state "$REDIS_CONTAINER")"
    echo "Postgres: $(container_state "$POSTGRES_CONTAINER")"
    echo "MySQL: $(container_state "$MYSQL_CONTAINER")"
}

# Postgres and MySQL log to stderr, which "docker logs" keeps separate.
print_logs() {
    echo "=== $1 logs ==="
    if container_exists "$2"; then
        "$RUNTIME" logs "$2" 2>&1
    else
        echo "$1 container not found"
    fi
}

logs() {
    require_runtime
    print_logs Redis "$REDIS_CONTAINER"
    echo ""
    print_logs Postgres "$POSTGRES_CONTAINER"
    echo ""
    print_logs MySQL "$MYSQL_CONTAINER"
}

restart() {
    stop
    start
}

case "$1" in
    start) start ;;
    stop) stop ;;
    status) status ;;
    logs) logs ;;
    restart) restart ;;
    exec)
        shift
        exec_with_ports "$@"
        ;;
    *) echo "Usage: $0 {start|stop|status|logs|restart|exec <command>}" ;;
esac
