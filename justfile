# lancaster-events. Development runs the TypeScript directly (Node 22.18+ type stripping);
# production can run dist/ from `just build` on a Node without type stripping.

# Typecheck and unit tests (offline; the real-hub test is skipped)
check: typecheck test

# Strip types from src/**/*.ts into dist/**/*.js
build:
    node scripts/build.mjs

typecheck:
    npx tsc -p tsconfig.json

test:
    node --test test/*.test.ts test/collectors/*.test.ts

# Everything, including a real hub: just test-hub /path/to/tursodb (Turso CLI 0.8.2)
test-hub tursodb:
    TURSODB={{tursodb}} node --test test/*.test.ts test/collectors/*.test.ts

# Local sync hub on 127.0.0.1:8792: just hub /path/to/tursodb ./data/hub
hub tursodb dir:
    mkdir -p {{dir}} && {{tursodb}} {{dir}}/hub.db --sync-server 127.0.0.1:8792

# Calendar + sync proxy (page on :8790, proxy on :8791): just serve ./data/server ./data/sync-token
serve data_dir token_file:
    EVENTS_DATA_DIR={{data_dir}} EVENTS_SYNC_TOKEN_FILE={{token_file}} node src/cli.ts serve

# Fetch the calendar-API venues and print what would be written (no hub needed)
collect-dry-run:
    node src/cli.ts collect --dry-run

# Fetch and write through the local proxy: just collect ./data/sync-token
collect token_file replica="./data/writer.db":
    EVENTS_SYNC_URL=http://127.0.0.1:8791 EVENTS_SYNC_TOKEN_FILE={{token_file}} EVENTS_WRITER_REPLICA={{replica}} node src/cli.ts collect

# A new random sync token (keep it out of git; data/ is ignored)
token file:
    mkdir -p "$(dirname {{file}})" && umask 077 && node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64url"))' > {{file}}
