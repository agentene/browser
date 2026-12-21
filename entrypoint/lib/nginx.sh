# shellcheck shell=bash
# nginx.sh — the public front door: web HTTP/HTTPS + CDP endpoint (nginx_start).
#
# One nginx instance serves the web HTTP/HTTPS listeners and the public CDP
# port. CONSOLE_SUBPATH goes to CONSOLE_SOCKET; the desktop under
# BROWSER_SUBPATH goes to SELKIES_SOCKET, via DESKTOP_WS_SOCKET for protected
# desktop upgrades. The CDP listener goes only to CDP_GATEWAY_SOCKET. The
# gateway shares browser state between its CDP and console Unix listeners.
# Web pages and console operations use the login session (check/web), while
# CDP uses the API key (check/cdp). Account endpoints are under the console
# prefix's /__auth/ on the web listeners.
# PORT_FORWARDS listeners are separate and not covered by built-in login.
# Every proxy supports WebSockets. ALLOWED_HOSTS protects the web and CDP
# listeners from DNS rebinding; unmatched hosts receive 421.
#
# nginx_start generates the config and checks it with `nginx -t`.

# Listener plan + PORT_FORWARDS / ALLOWED_HOSTS validation, run right after
# config_load: a port clash or a malformed forward/host stops the container
# before any service starts.
nginx_prepare() {
    nginx_plan_ports
    nginx_parse_port_forwards
    nginx_parse_allowed_hosts
    nginx_check_port_collisions
}

nginx_start() {
    local config_file=/tmp/nginx/nginx.conf nginx_out
    tls_prepare
    nginx_write_config "${config_file}"

    if ! nginx_out="$(nginx -t -c "${config_file}" 2>&1)"; then
        die "nginx config invalid: ${nginx_out}"
    fi

    local fronts="http:${HTTP_PORT}" i
    [ -n "${TLS_CERT}" ] && fronts="${fronts} https:${HTTPS_PORT}"
    [ "${ENABLE_CDP}" = "true" ] && fronts="${fronts} cdp:${CDP_PORT}"
    for i in "${!FORWARD_LISTEN_PORTS[@]}"; do
        fronts="${fronts} fwd:${FORWARD_LISTEN_PORTS[$i]}->${FORWARD_TARGETS[$i]}"
    done
    log "starting nginx (${fronts:-no listeners}; host-side publishing is up to docker)"
    start_service - nginx -c "${config_file}"
}

# The built-in listeners, into LISTEN_PORTS.
nginx_plan_ports() {
    LISTEN_PORTS=("${HTTP_PORT}")
    if [ "${ENABLE_HTTPS}" = "true" ]; then
        LISTEN_PORTS+=("${HTTPS_PORT}")
    fi
    if [ "${ENABLE_CDP}" = "true" ]; then
        LISTEN_PORTS+=("${CDP_PORT}")
    fi
    return 0
}

# --- extra port forwards (PORT_FORWARDS) --------------------------------------
# PORT_FORWARDS="3080=peer:80 6080=other:6080" (space or comma separated) makes
# nginx also listen on each LISTEN port and reverse-proxy it to HOST:PORT —
# typically a sibling container on the same docker network, reached by
# container name. Deliberate properties:
#   * same nginx instance & lifecycle as every other listener (no extra
#     process, no extra image dependency, dies with the container);
#   * the http-level proxy defaults apply: WebSocket upgrade, 24h read/write
#     timeouts, 50m bodies — forwarded apps that speak WS just work;
#   * the peer hostname is resolved PER REQUEST via docker's embedded DNS
#     (resolver below), not at config-parse time: this container starts fine
#     while the peer is still down, and picks up its new IP after a recreate
#     (valid=10s) — requests 502 until the peer answers, instead of the whole
#     front door failing `nginx -t`;
#   * HTTP reverse proxy, not a raw TCP pipe; an https:// upstream would need
#     proxy_ssl on (not exposed as a knob — none of our peers speak TLS).
# Each target is validated as a whole (nginx_forward_target_ok) before it
# goes into the config. Sets FORWARD_LISTEN_PORTS / FORWARD_TARGETS and the
# FORWARD_SERVERS blocks.
nginx_parse_port_forwards() {
    FORWARD_SERVERS=""
    FORWARD_LISTEN_PORTS=()
    FORWARD_TARGETS=()
    [ -n "${PORT_FORWARDS}" ] || return 0

    # nginx's resolver needs an explicit DNS server: take the container's own
    # (/etc/resolv.conf) — docker's embedded 127.0.0.11 on user-defined
    # networks, the host's resolver with network_mode: host or the default
    # bridge.
    local resolver specs=() spec fwd_listen fwd_target
    resolver="$(awk '$1 == "nameserver" { print $2; exit }' /etc/resolv.conf 2>/dev/null)"
    case "${resolver}" in
        '') resolver="127.0.0.11" ;;
        *%*) die "PORT_FORWARDS: nameserver '${resolver}' in /etc/resolv.conf has a zone id nginx cannot use" ;;
        *:*) resolver="[${resolver}]" ;;
    esac

    # Comma- or whitespace-separated (runs and empty entries collapse, as
    # before), but read into an array: a `for x in $(...)` split would also
    # pathname-expand its words — a lone * listed the entries of /.
    IFS=' ' read -r -a specs <<<"${PORT_FORWARDS//[$' \t\n,']/ }"
    for spec in "${specs[@]}"; do
        [ -n "${spec}" ] || continue
        case "${spec}" in
            *=*) : ;;
            *) die "PORT_FORWARDS entry '${spec}' must be LISTEN=HOST:PORT" ;;
        esac
        fwd_listen="${spec%%=*}"
        fwd_target="${spec#*=}"
        # A plain port number: leading zeros would read as another port to
        # nginx than to the collision check below.
        case "${fwd_listen}" in
            ''|0[0-9]*|*[!0-9]*) die "PORT_FORWARDS listen port '${fwd_listen}' is not a port number (entry '${spec}')" ;;
        esac
        { [ "${fwd_listen}" -ge 1 ] && [ "${fwd_listen}" -le 65535 ]; } \
            || die "PORT_FORWARDS listen port '${fwd_listen}' is outside 1-65535 (entry '${spec}')"
        nginx_forward_target_ok "${fwd_target}" \
            || die "PORT_FORWARDS target '${fwd_target}' must be HOST:PORT: a host name, IPv4 or [IPv6] address, then a port 1-65535 (entry '${spec}')"
        FORWARD_LISTEN_PORTS+=("${fwd_listen}")
        FORWARD_TARGETS+=("${fwd_target}")
        FORWARD_SERVERS="${FORWARD_SERVERS}
$(nginx_forward_server "${fwd_listen}" "${fwd_target}" "${resolver}")"
    done
}

# nginx_forward_target_ok <target>: whether a PORT_FORWARDS target is
# HOST:PORT and nothing else. It goes verbatim into the generated config
# (`set $fwd_upstream <target>;`), so it is matched as a whole: testing only
# for a colon let `peer:80;}` inject nginx syntax, which failed no earlier
# than `nginx -t` — after every service was already up.
#   HOST  a DNS host name (letters, digits, hyphens and the underscores of
#         docker service and container names; a label 1-63 characters),
#         an IPv4 address or an IPv6 address in brackets (common.sh)
#   PORT  1-65535
nginx_forward_target_ok() {
    local label='[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?' name_re
    local target="$1" host port
    case "${target}" in
        *:*) : ;;
        *) return 1 ;;
    esac
    host="${target%:*}"
    port="${target##*:}"
    [[ "${port}" =~ ^[1-9][0-9]{0,4}$ ]] || return 1
    [ "${port}" -le 65535 ] || return 1
    case "${host}" in
        \[*\])
            ipv6_literal_ok "${host:1:${#host}-2}" ;;
        *)
            name_re="^${label}(\.${label})*\$"
            [[ "${host}" =~ ${name_re} ]] || return 1
            [ "${#host}" -le 253 ] ;;
    esac
}

# Two listeners on one port would make nginx fail at bind time with a
# cryptic error; fail fast with a clear one.
nginx_check_port_collisions() {
    local all_ports=("${LISTEN_PORTS[@]}" "${FORWARD_LISTEN_PORTS[@]}")
    local i j
    for i in "${!all_ports[@]}"; do
        for j in "${!all_ports[@]}"; do
            if [ "${i}" -lt "${j}" ] && [ "${all_ports[$i]}" = "${all_ports[$j]}" ]; then
                die "port ${all_ports[$i]} is used more than once (listen: ${LISTEN_PORTS[*]:-none}; forwards: ${FORWARD_LISTEN_PORTS[*]:-none})"
            fi
        done
    done
}

# --- config rendering -----------------------------------------------------------

# ALLOWED_HOSTS validation & normalization (called from nginx_prepare so bad
# syntax fails fast before any service starts). Populates ALLOWED_HOST_ENTRIES,
# ALLOWED_HOST_GUARD, and ALLOWED_HOST_HAS_DOT_LOCALHOST.
nginx_parse_allowed_hosts() {
    ALLOWED_HOST_ENTRIES=()
    ALLOWED_HOST_GUARD=false
    ALLOWED_HOST_HAS_DOT_LOCALHOST=false
    [ -n "${ALLOWED_HOSTS}" ] || return 0

    local label='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?' host_re
    host_re="^(\*\.|\.)?${label}(\.${label})*\$"
    local raw=() parsed=() dotted=() entry lower seen existing domain
    IFS=' ' read -r -a raw <<<"${ALLOWED_HOSTS//[$' \t\n,']/ }"
    for entry in "${raw[@]}"; do
        [ -n "${entry}" ] || continue
        if [ "${entry}" = "*" ]; then
            ALLOWED_HOST_ENTRIES=()
            ALLOWED_HOST_GUARD=false
            ALLOWED_HOST_HAS_DOT_LOCALHOST=false
            return 0
        fi
        lower="$(printf '%s' "${entry}" | tr '[:upper:]' '[:lower:]')"
        if [ "${lower}" = "default" ] || ! [[ "${lower}" =~ ${host_re} ]]; then
            die "ALLOWED_HOSTS entry '${entry}' is not a valid host name or leading wildcard (*.example.com / .example.com)"
        fi
        ALLOWED_HOST_GUARD=true
        # localhost is always allowed by the map; skip exact duplicates
        [ "${lower}" = "localhost" ] && continue
        [ "${lower}" = ".localhost" ] && ALLOWED_HOST_HAS_DOT_LOCALHOST=true
        seen=false
        for existing in "${parsed[@]}"; do
            [ "${existing}" = "${lower}" ] && { seen=true; break; }
        done
        [ "${seen}" = "true" ] && continue
        parsed+=("${lower}")
        case "${lower}" in
            .*) dotted+=("${lower#.}") ;;
        esac
    done
    # In nginx `map ... hostnames`, `.example.com` covers both `example.com`
    # and `*.example.com` and conflicts with them if both appear. Drop any
    # entry already covered by a `.domain` entry.
    for entry in "${parsed[@]}"; do
        local covered=false
        for domain in "${dotted[@]}"; do
            if [ "${entry}" = "${domain}" ] || [ "${entry}" = "*.${domain}" ]; then
                covered=true
                break
            fi
        done
        [ "${covered}" = "true" ] && continue
        ALLOWED_HOST_ENTRIES+=("${entry}")
    done
}

# ALLOWED_HOSTS: $agentene_host_allowed is 1 for a listed host name (a
# leading dot or *. = its subdomains too), an IP address or localhost.
# Nothing when the list is empty (or *): every Host is answered.
nginx_host_map() {
    # Support callers (tests) that invoke nginx_host_map without nginx_prepare.
    if [ -n "${ALLOWED_HOSTS}" ] && [ "${ALLOWED_HOST_GUARD:-unset}" = "unset" ]; then
        nginx_parse_allowed_hosts
    fi
    [ "${ALLOWED_HOST_GUARD:-false}" = "true" ] || return 0
    local entry entries="" localhost_line="        localhost 1;"
    [ "${ALLOWED_HOST_HAS_DOT_LOCALHOST:-false}" = "true" ] && localhost_line=""
    for entry in "${ALLOWED_HOST_ENTRIES[@]}"; do
        entries="${entries}
        ${entry} 1;"
    done
    cat <<EOF

    # ALLOWED_HOSTS (DNS rebinding: a site pointing its own name here)
    map \$host \$agentene_host_allowed {
        hostnames;
        default 0;
${localhost_line:+${localhost_line}
}        ~^[0-9.]+\$ 1;
        # IPv6, colon required (nginx hands the host over in lower case):
        # without the colon every all-hex name — cafe.de — passed as an
        # address, though it is a name a DNS rebinder can be pointed at.
        ~*^\[?[0-9a-f]*:[0-9a-f:.]+\]?\$ 1;${entries}
    }
EOF
}

# The check every web / CDP server starts with (nginx_host_map).
nginx_host_guard() {
    [ -n "$(nginx_host_map)" ] || return 0
    cat <<'EOF'
        if ($agentene_host_allowed = 0) {
            return 421;
        }
EOF
}

nginx_write_config() {
    # Recreate afresh so a run-user symlink left across `docker restart`
    # cannot redirect root's write of nginx.conf. Keep /tmp/nginx itself
    # root-owned and hand only the worker temp subdirectories to the worker
    # user (RUN_USER, or nobody in RUN_USER=0 mode).
    rm -rf /tmp/nginx
    mkdir -p /tmp/nginx/client_body /tmp/nginx/proxy /tmp/nginx/fastcgi \
             /tmp/nginx/uwsgi /tmp/nginx/scgi \
        || die "cannot create /tmp/nginx"
    if [ -n "${RUN_UID}" ]; then
        give_to_run_user /tmp/nginx/client_body /tmp/nginx/proxy /tmp/nginx/fastcgi \
                         /tmp/nginx/uwsgi /tmp/nginx/scgi \
            || die "cannot own /tmp/nginx temp dirs"
    else
        chown nobody /tmp/nginx/client_body /tmp/nginx/proxy /tmp/nginx/fastcgi \
                     /tmp/nginx/uwsgi /tmp/nginx/scgi 2>/dev/null || true
    fi

    # nginx workers as the RUN_USER (the `user` directive takes a NAME, which
    # is why numeric ids get a synthesized passwd entry in privileges.sh);
    # empty (RUN_USER=0) = compiled default nobody.
    local user_conf="" worker_group web_servers="" cdp_server="" host_map=""
    if [ -n "${RUN_NAME}" ]; then
        # With no group nginx looks for a group named after the user.
        # RUN_USER=uid:gid can give the two different names.
        # shellcheck disable=SC2153 # RUN_GID is set separately from RUN_UID by privileges_setup
        worker_group="$(getent group "${RUN_GID}" | cut -d: -f1)" \
            || die "cannot resolve the nginx worker group for gid ${RUN_GID}"
        user_conf="user ${RUN_NAME} ${worker_group};"
    fi
    host_map="$(nginx_host_map)"
    web_servers="$(nginx_web_servers)"
    [ "${ENABLE_CDP}" = "true" ] && cdp_server="$(nginx_cdp_server)"

    cat > "$1" <<EOF
# generated by docker-entrypoint.sh at container start — do not edit
daemon off;
${user_conf}
# A fixed pair, not "auto": auto starts one worker per host core (cgroup CPU
# limits do not count), dozens on a big host, while this front door carries a
# handful of long-lived connections — 2 workers x 1024 connections is plenty
# (a proxied WebSocket takes two).
worker_processes 2;
pid /tmp/nginx/nginx.pid;
error_log /tmp/nginx/error.log warn;

events {
    worker_connections 1024;
}

http {
    access_log /tmp/nginx/access.log;
    # CDP clients poll /json/* (Playwright's connectOverCDP, health probes —
    # often once a second); the CDP port's servers leave them out of the
    # access log, which would otherwise grow by megabytes a day on /tmp.
    map \$uri \$agentene_cdp_loggable {
        ~^/json  0;
        default  1;
    }

    # temp dirs on the container's writable /tmp
    client_body_temp_path /tmp/nginx/client_body;
    proxy_temp_path       /tmp/nginx/proxy;
    fastcgi_temp_path     /tmp/nginx/fastcgi;
    uwsgi_temp_path       /tmp/nginx/uwsgi;
    scgi_temp_path        /tmp/nginx/scgi;

    # WebSocket upgrade handling (needed by CDP and Selkies signaling)
    map \$http_upgrade \$connection_upgrade {
        default upgrade;
        ''      close;
    }
    # Preserve an outer HTTPS reverse proxy's X-Forwarded-Proto on the plain
    # HTTP listener (and never let a header downgrade the HTTPS listener), so
    # same-origin checks and Secure cookies work behind TLS-terminating proxies.
    map "\$scheme:\$http_x_forwarded_proto" \$agentene_forwarded_proto {
        ~*^https:                 https;
        ~*^http:https(?:\s*,.*)?\$ https;
        default                   \$scheme;
    }
    # Desktop HTTP goes directly to Selkies. With web login enabled its
    # WebSockets go through the gateway so a revoked session can be closed.
    map \$http_upgrade \$agentene_desktop_upstream {
        ''      unix:${SELKIES_SOCKET};
        default unix:${DESKTOP_WS_SOCKET:-${SELKIES_SOCKET}};
    }
${host_map}

    # proxy defaults inherited by every server block below
    proxy_http_version 1.1;
    proxy_set_header Host \$http_host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$agentene_forwarded_proto;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$connection_upgrade;
    # idle DevTools/Selkies WebSocket sessions can outlive the 60s default
    proxy_read_timeout 86400s;
    proxy_send_timeout 86400s;
    proxy_buffering off;
    client_max_body_size 50m;

${web_servers}
${cdp_server}
${FORWARD_SERVERS}
}
EOF
}

# The web UI: HTTP always, HTTPS when tls_prepare found/made a pair.
nginx_web_servers() {
    # Relative redirects preserve the externally published host and port.
    local locations
    locations="$(nginx_console_locations)"
    if [ "${ENABLE_SELKIES}" = "true" ]; then
        locations="${locations}
        location ${BROWSER_SUBPATH}/ {
            proxy_request_buffering off;
            proxy_pass http://\$agentene_desktop_upstream;
        }
$(nginx_web_entry_locations)"
        if [ -n "${BROWSER_SUBPATH}" ]; then
            locations="${locations}
        location = ${BROWSER_SUBPATH} {
            absolute_redirect off;
            return 301 ${BROWSER_SUBPATH}/;
        }"
        fi
    fi
    if [ -n "${CONSOLE_SUBPATH}" ] && { [ "${ENABLE_SELKIES}" != "true" ] || [ -n "${BROWSER_SUBPATH}" ]; }; then
        local entry_path="${CONSOLE_SUBPATH}"
        [ "${ENABLE_SELKIES}" = "true" ] && entry_path="${BROWSER_SUBPATH}"
        locations="${locations}
        location = / {
            absolute_redirect off;
            return 302 ${entry_path}/;
        }
        location / {
            return 404;
        }"
    fi
    if auth_service_needed; then
        locations="${locations}
$(nginx_auth_ui_locations)"
    fi
    if [ "${ENABLE_AUTH}" = "true" ]; then
        locations="        # built-in login: a session for everything but the auth pages
        auth_request /.agentene-auth/web;
        error_page 401 = @agentene_login;
${locations}
$(nginx_auth_check_location web)"
    fi
    cat <<EOF
    # web UI over plain HTTP (always on)
    server {
        listen ${LISTEN_PREFIX}${HTTP_PORT};
        server_name _;
$(nginx_host_guard)
${locations}
    }
EOF
    [ -n "${TLS_CERT}" ] || return 0
    cat <<EOF
    # web UI over HTTPS (ENABLE_HTTPS=true)
    server {
        listen ${LISTEN_PREFIX}${HTTPS_PORT} ssl;
        server_name _;
        ssl_certificate ${TLS_CERT};
        ssl_certificate_key ${TLS_KEY};
        ssl_protocols TLSv1.2 TLSv1.3;
        ssl_session_cache shared:SSL:10m;
        ssl_session_timeout 1d;
$(nginx_host_guard)
${locations}
    }
EOF
}

# proxy_set_header is all-or-nothing per level, so a location that sets one
# repeats the http-level forwarding headers (selkies checks WebSocket Origins
# against Host, the gateway its console's).
nginx_fwd_headers() {
    cat <<'EOF'
            proxy_set_header Host $http_host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
            proxy_set_header X-Forwarded-Proto $agentene_forwarded_proto;
EOF
}

# Common authentication bootstrap for both entry pages. Load it before the
# page's own scripts (dashboard.html contains an inline script).
nginx_auth_script() {
    auth_service_needed || return 0
    printf '<script src="%s/client.js" data-web-login="%s"></script>' "${AUTH_SUBPATH}" "${ENABLE_AUTH}"
}

# A sub_filter needs a complete, uncompressed response on each load.
nginx_filter_headers() {
    nginx_fwd_headers
    cat <<EOF
            proxy_set_header Accept-Encoding "";
            proxy_set_header If-None-Match "";
            proxy_set_header If-Modified-Since "";
            proxy_set_header Range "";
            sub_filter_once on;
            add_header Cache-Control "no-cache" always;
EOF
}

nginx_html_filter() {
    nginx_filter_headers
    cat <<EOF
            sub_filter '</head>' '$1</head>';
EOF
}

# The desktop's entry page uses the configured console namespace for scripts,
# and brands Selkies' embedded index.html and localized web-app manifests.
nginx_web_entry_locations() {
    local scripts entry brand_dir="/usr/local/share/agentene/brand" brand_ver="" brand_filters=""
    scripts="$(nginx_auth_script)<script src=\"${CONSOLE_SUBPATH}/i18n.js\" defer></script><script src=\"${CONSOLE_SUBPATH}/settings-ui.js\" defer></script><script src=\"${CONSOLE_SUBPATH}/panel.js\" defer></script>"
    if [ "${ENABLE_CDP}" = "true" ]; then
        scripts="${scripts}<script src=\"${CONSOLE_SUBPATH}/overlay.js\" defer></script>"
    fi
    if [ -r "${brand_dir}/version" ]; then
        IFS= read -r brand_ver < "${brand_dir}/version"
        brand_filters="
            sub_filter 'href=\"icon.png\"' 'href=\"icon.png?v=${brand_ver}\"';
            sub_filter 'href=\"icon-512.png\"' 'href=\"icon-512.png?v=${brand_ver}\"';"
    fi
    for entry in "${BROWSER_SUBPATH}/" "${BROWSER_SUBPATH}/index.html"; do
        cat <<EOF
        location = ${entry} {
$(nginx_html_filter "${scripts}")
            sub_filter '<title>Selkies</title>' '<title>Browser</title>';
            sub_filter 'rel="manifest"' 'rel="manifest" data-zh-href="assets/manifest.zh-CN.json"';${brand_filters}
            proxy_pass http://unix:${SELKIES_SOCKET};
        }
EOF
    done
    nginx_selkies_core
    if [ -r "${brand_dir}/manifest.json" ]; then
        cat <<EOF
        location = ${BROWSER_SUBPATH}/manifest.json {
            default_type application/manifest+json;
            alias ${brand_dir}/manifest.json;
        }
        location = ${BROWSER_SUBPATH}/assets/manifest.zh-CN.json {
            default_type application/manifest+json;
            alias ${brand_dir}/manifest.zh-CN.json;
        }
EOF
    fi
}

# Keep both workarounds local to the embedded 2.3.1 client. Exercise the
# affected callbacks in selkies-stream.mjs on every release.
nginx_selkies_core() {
    [ "${DISPLAY_BACKEND}" = wayland ] || [ "${FILE_DIALOGS_ACTIVE}" = true ] || return 0
    cat <<EOF
        location = ${BROWSER_SUBPATH}/selkies-core.js {
$(nginx_filter_headers)
            sub_filter_types text/javascript application/javascript;
EOF
    # WebRTC sends the viewer DPI as capture starts. Both configure labwc,
    # and a cancelled pixelflux request can lose the new output serial and
    # block all later resizes. Wait for the initial video size first.
    if [ "${DISPLAY_BACKEND}" = wayland ]; then
        cat <<EOF
            sub_filter 'this.ondatachannelopen()' '$(<"${ENTRYPOINT_HOME}/assets/selkies-webrtc-open.js")';
EOF
    fi
    # Chrome closes an empty placeholder before createWritable replaces it.
    # The portal announces that first close and deletes the folder on GET.
    # Give an empty file time to settle before taking the one-shot download.
    if [ "${FILE_DIALOGS_ACTIVE}" = true ]; then
        cat <<'EOF'
            sub_filter 'e.event===`saved`&&typeof e.name==`string`&&l(r,e.name)'
                       'e.event===`saved`&&typeof e.name==`string`&&(e.size_bytes===0?setTimeout(l,1000,r,e.name):l(r,e.name))';
EOF
    fi
    cat <<EOF
            proxy_pass http://unix:${SELKIES_SOCKET};
        }
EOF
}

# Map the public prefix to the console socket's fixed internal /console/.
# Only the entry page receives the common authentication bootstrap.
nginx_console_locations() {
    if [ -n "${CONSOLE_SUBPATH}" ]; then
        cat <<EOF
        location = ${CONSOLE_SUBPATH} {
            absolute_redirect off;
            return 302 ${CONSOLE_SUBPATH}/\$is_args\$args;
        }
EOF
    fi
    local scripts
    scripts="$(nginx_auth_script)"
    cat <<EOF
        location = ${CONSOLE_SUBPATH}/ {
$(if [ -n "${scripts}" ]; then nginx_html_filter "${scripts}"; fi)
            proxy_pass http://unix:${CONSOLE_SOCKET}:/console/;
        }
        location ${CONSOLE_SUBPATH}/ {
            proxy_pass http://unix:${CONSOLE_SOCKET}:/console/;
        }
EOF
}

# Public CDP only. Forward the client's Host unchanged for /json/* URLs.
nginx_cdp_server() {
    cat <<EOF
    # public CDP endpoint, via its dedicated gateway socket
    server {
        listen ${LISTEN_PREFIX}${CDP_PORT};
        server_name _;
        access_log /tmp/nginx/access.log combined if=\$agentene_cdp_loggable;
$(nginx_host_guard)
        location / {
            auth_request /.agentene-auth/cdp;
            error_page 401 = @agentene_cdp_denied;
            error_page 403 = @agentene_cdp_throttled;
            proxy_pass http://unix:${CDP_GATEWAY_SOCKET};
        }
$(nginx_auth_check_location cdp)
        location @agentene_cdp_denied {
            default_type application/json;
            add_header WWW-Authenticate 'Bearer realm="CDP"' always;
            return 401 '{"error":"CDP API key missing or wrong: send it as Authorization: Bearer <key> or X-API-Key: <key>"}\n';
        }
        location @agentene_cdp_throttled {
            default_type application/json;
            return 429 '{"error":"too many failed CDP API key attempts, try again later"}\n';
        }
    }
EOF
}

# Auth subrequests and pages do not forward WebSocket upgrades.
nginx_auth_headers() {
    cat <<'EOF'
            proxy_set_header Host $http_host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-Proto $agentene_forwarded_proto;
            proxy_set_header Upgrade "";
            proxy_set_header Connection "";
EOF
}

# Public account pages and APIs belong exclusively to the web listeners.
nginx_auth_ui_locations() {
    cat <<EOF
        # Internal-only auth routes: stream watches use auth.sock directly,
        # /check/* is for internal auth_request subrequests, and /page is
        # served only by @agentene_login on 401.
        location = ${AUTH_SUBPATH}/api/watch { return 404; }
        location ^~ ${AUTH_SUBPATH}/check/ { return 404; }
        location = ${AUTH_SUBPATH}/page { return 404; }
        location ${AUTH_SUBPATH}/ {
            auth_request off;
            absolute_redirect off;
$(nginx_auth_headers)
            proxy_set_header X-Auth-Base "${AUTH_SUBPATH}/";
            proxy_set_header X-Auth-Home "${CONSOLE_SUBPATH}/";
            proxy_pass http://unix:${AUTH_SOCKET}:/;
        }
EOF
    [ "${ENABLE_AUTH}" = "true" ] || return 0
    cat <<EOF
        location @agentene_login {
            auth_request off;
$(nginx_auth_headers)
            proxy_set_header X-Auth-Base "${AUTH_SUBPATH}/";
            proxy_set_header X-Auth-Home "${CONSOLE_SUBPATH}/";
            proxy_pass_request_body off;
            proxy_set_header Content-Length "";
            rewrite ^ /page break;
            proxy_pass http://unix:${AUTH_SOCKET};
        }
EOF
}

# nginx_auth_check_location <web|cdp>: only the check this listener needs.
nginx_auth_check_location() {
    cat <<EOF
        location = /.agentene-auth/$1 {
            internal;
            auth_request off;
$(nginx_auth_headers)
            proxy_set_header X-Original-Method \$request_method;
            proxy_set_header X-Original-Upgrade \$http_upgrade;
            proxy_pass_request_body off;
            proxy_set_header Content-Length "";
            proxy_pass http://unix:${AUTH_SOCKET}:/check/$1;
        }
EOF
}

# nginx_forward_server <listen> <host:port> <resolver>: one PORT_FORWARDS block.
nginx_forward_server() {
    cat <<EOF
    # extra port forward $1 -> $2 (PORT_FORWARDS)
    server {
        listen ${LISTEN_PREFIX}$1;
        server_name _;
        # container DNS (docker's embedded 127.0.0.11 on compose networks);
        # per-request resolution keeps this listener (and the whole nginx)
        # up while the peer container is down
        resolver $3 valid=10s;
        location / {
            # variable target => resolved at request time via the resolver
            # above, NOT at config-parse time (nginx -t never needs the peer)
            set \$fwd_upstream $2;
            proxy_pass http://\$fwd_upstream;
        }
    }
EOF
}
