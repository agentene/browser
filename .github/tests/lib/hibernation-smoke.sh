# shellcheck shell=bash
# The context-hibernation smoke test — the real, unmodified Playwright CLI
# against the image's context browsers — as one function ci.yaml's verify job
# runs. Source smoke-lib.sh first (wait_until, smoke_cleanup). Takes CI_IMAGE
# (the image under test) and PLAYWRIGHT_DEPS (the verify job's test-only
# Playwright install) from the environment. Function definitions only.

hibernation_smoke() {
    CI_IMAGE="${CI_IMAGE:?CI_IMAGE (the verify job env) is required}"
    PLAYWRIGHT_DEPS="${PLAYWRIGHT_DEPS:?PLAYWRIGHT_DEPS (the output of the Playwright install step) is required}"
    smoke_cleanup hibernation-smoke tail -200 /tmp/cdp-gateway.log
    for backend in cdp-wayland cdp-x11 wayland x11; do
      selkies=true
      display_backend="${backend#cdp-}"
      if [[ "$backend" = cdp-* ]]; then selkies=false; fi
      # Built-in extension workers generate Playwright setup traffic at
      # arbitrary times, changing LRU order even when test tabs are idle.
      settings_dir="$(mktemp -d)"
      smoke_cleanup_path "$settings_dir"
      printf '%s\n' '{"contexts":{"maxRunning":2,"maxHibernated":2}}' > "$settings_dir/settings.json"
      # All fixtures use loopback or Playwright routes. Keep Chrome's New
      # Tab page offline so its one-google-bar frame commits immediately
      # even when the external service is unreachable. A pending navigation
      # has no WebMCP utility world, even before the first hibernation.
      docker run -d --network none --name hibernation-smoke --shm-size=1g \
        -e ENABLE_AUTH=false -e ENABLE_SELKIES="$selkies" \
        -e DISPLAY_BACKEND="$display_backend" \
        -e CHROMIUM_EXTRA_ARGS=--disable-component-extensions-with-background-pages \
        -v "$settings_dir:/browser/settings" \
        -v "$PWD/.github/tests:/tests:ro" -v "$PLAYWRIGHT_DEPS:/test-deps/node_modules:ro" \
        "$CI_IMAGE"
      wait_until 60 1 "the CDP listing (hibernation smoke, backend=$backend)" \
        docker exec hibernation-smoke curl -sfo /dev/null --max-time 5 http://127.0.0.1:9222/json/list
      docker logs hibernation-smoke 2>&1 | grep "starting CDP gateway .*desktop=$display_backend," >/dev/null
      docker exec -e CDP_ENDPOINT=http://127.0.0.1:9222 -e CONSOLE_ENDPOINT=http://127.0.0.1:80 \
        -e PLAYWRIGHT_CLI_JS=/test-deps/node_modules/cli-current/playwright-cli.js \
        hibernation-smoke node /tests/context-window-close.mjs
      for cli in cli-current cli-previous; do
        echo "Context hibernation: backend=$backend cli=$cli"
        docker exec -e CDP_ENDPOINT=http://127.0.0.1:9222 -e CONSOLE_ENDPOINT=http://127.0.0.1:80 \
          -e PLAYWRIGHT_CLI_JS="/test-deps/node_modules/$cli/playwright-cli.js" \
          hibernation-smoke node /tests/context-hibernation.mjs
      done
      docker exec hibernation-smoke sh -c 'test -z "$(ls -A /browser/contexts)"'
      docker rm -f hibernation-smoke >/dev/null
      rm -rf "$settings_dir"
    done
}
