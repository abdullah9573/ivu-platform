#!/bin/sh
# Renders the Valkey ACL file from the container environment onto a tmpfs
# (never on disk, never on the command line), then starts Valkey with it.
# Passwords are stored as SHA-256 hashes in the ACL file.
#
# Users (local development; production ACLs are defined with the AWS work):
#   default  off: no anonymous or password-only access
#   api      keys and channels ivu:api:*; every command except @admin and
#            @dangerous, plus INFO and CLIENT SETNAME/GETNAME/INFO
#   worker   BullMQ: keys and channels bull:* (default prefix); every command
#            except @admin and @dangerous, plus what BullMQ documents it needs:
#            INFO (version and maxmemory checks), CLIENT SETNAME/GETNAME/LIST/INFO
#            (connection names, worker discovery); EVAL/EVALSHA, blocking and
#            stream commands are already in the allowed categories
#   ai_gateway  the AI gateway's tenant quotas, idempotency keys and claimed
#            scope token ids (Milestone 2 tasks 17, 18a): keys ivu:aigw:* only; GET, SET, DEL,
#            INCRBY, PEXPIRE in MULTI/EXEC, PING and INFO (the client's ready
#            check); created only when VALKEY_AI_GATEWAY_PASSWORD is set
#   health   PING only, for the container health check
set -eu

ACL_FILE=/run/valkey/users.acl

hash() {
  printf '%s' "$1" | sha256sum | cut -d' ' -f1
}

for name in VALKEY_API_PASSWORD VALKEY_WORKER_PASSWORD VALKEY_HEALTH_PASSWORD; do
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "valkey: $name is not set (see .env.example)" >&2
    exit 1
  fi
done

umask 077
cat >"$ACL_FILE" <<EOF
user default off resetkeys resetchannels -@all
user api on #$(hash "$VALKEY_API_PASSWORD") resetkeys resetchannels ~ivu:api:* &ivu:api:* +@all -@admin -@dangerous +info +client|setname +client|getname +client|info
user worker on #$(hash "$VALKEY_WORKER_PASSWORD") resetkeys resetchannels ~bull:* &bull:* +@all -@admin -@dangerous +info +client|setname +client|getname +client|list +client|info
user health on #$(hash "$VALKEY_HEALTH_PASSWORD") resetkeys resetchannels -@all +ping
EOF

if [ -n "${VALKEY_AI_GATEWAY_PASSWORD:-}" ]; then
  echo "user ai_gateway on #$(hash "$VALKEY_AI_GATEWAY_PASSWORD") resetkeys resetchannels ~ivu:aigw:* -@all +get +set +del +incrby +pexpire +multi +exec +discard +ping +info" >>"$ACL_FILE"
fi

unset VALKEY_API_PASSWORD VALKEY_WORKER_PASSWORD VALKEY_AI_GATEWAY_PASSWORD
exec valkey-server --aclfile "$ACL_FILE" --appendonly yes --maxmemory-policy noeviction
