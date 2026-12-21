#!/usr/bin/env python3
"""Public web/CDP boundaries across service modes, TLS and desktop prefixes."""
import http.client
import http.cookiejar
import json
import os
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "lib"))
import lib  # noqa: E402

IMAGE = sys.argv[1]
TLS = ssl._create_unverified_context()  # disposable self-signed test certificates
DESKTOP_LOGO = (Path(__file__).resolve().parents[2] / "entrypoint/assets/chrome-logo.png").read_bytes()
WEBRTC_OPEN = (Path(__file__).resolve().parents[2] / "entrypoint/assets/selkies-webrtc-open.js").read_bytes().strip()


# docker() is the shared one (lib.docker): a failure raises DockerError, a
# CalledProcessError whose message carries docker's stderr and stdout.
docker = lib.docker


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def client():
    return urllib.request.build_opener(
        NoRedirect(), urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=TLS),
        urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))


def request(opener, url, status=200, method="GET", body=None, headers=None):
    headers = dict(headers or {})
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, method=method, headers=headers,
                                 data=None if body is None else json.dumps(body).encode())
    try:
        response = opener.open(req, timeout=5)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        raw = response.read()
        assert response.status == status, (url, response.status, raw[:300])
        return response.headers, raw


def websocket(url, status, cookie="", origin=None, extra_headers=None):
    parsed = urllib.parse.urlsplit(url)
    connection = (http.client.HTTPSConnection(parsed.netloc, context=TLS, timeout=3)
                  if parsed.scheme == "https" else http.client.HTTPConnection(parsed.netloc, timeout=3))
    try:
        headers = {"Connection": "Upgrade", "Upgrade": "websocket", "Sec-WebSocket-Version": "13",
                   "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Cookie": cookie}
        if origin is not None:
            headers["Origin"] = origin
        if extra_headers:
            headers.update(extra_headers)
        connection.request("GET", parsed.path, headers=headers)
        response = connection.getresponse()
        assert response.status == status, (url, response.status)
    finally:
        connection.close()


def free_ports(address):
    sockets = [socket.socket() for _ in range(3)]
    try:
        for item in sockets:
            item.bind((address, 0))
        return [item.getsockname()[1] for item in sockets]
    finally:
        for item in sockets:
            item.close()


def smoke(label, stream, cdp, prefix, user, https, auth, backend="wayland", host=False, console_prefix=None):
    name = f"console-routing-{os.getpid()}-{label}"
    desktop_value = "/browser" if prefix is None else prefix
    desktop_path = "/" + desktop_value.strip("/") if desktop_value.strip("/") else ""
    console_value = "/console" if console_prefix is None else console_prefix
    console_path = "/" + console_value.strip("/") if console_value.strip("/") else ""
    auth_path = console_path + "/__auth/"
    # Exercise the healthcheck on a specific host address.
    address = "127.0.0.2" if host else "127.0.0.1"
    http_port, https_port, cdp_port = free_ports(address) if host else (18080, 18443, 19222)
    args = ["run", "-d", "--name", name, "--shm-size=512m",
            "-e", f"ENABLE_SELKIES={str(stream).lower()}", "-e", f"ENABLE_CDP={str(cdp).lower()}",
            "-e", f"ENABLE_HTTPS={str(https).lower()}", "-e", f"ENABLE_AUTH={str(auth).lower()}",
            "-e", f"RUN_USER={user}", "-e", f"DISPLAY_BACKEND={backend}",
            "-e", "AUTH_SETUP_CODE=routing-test", "-e", f"HTTP_PORT={http_port}",
            "-e", f"HTTPS_PORT={https_port}", "-e", f"CDP_PORT={cdp_port}"]
    if prefix is not None:
        args += ["-e", f"BROWSER_SUBPATH={prefix}"]
    if console_prefix is not None:
        args += ["-e", f"CONSOLE_SUBPATH={console_prefix}"]
    if host:
        args += ["--network", "host", "-e", f"LISTEN_ADDR={address}"]
    else:
        args += ["-e", "LISTEN_ADDR=0.0.0.0"]
        for port in [http_port, https_port, cdp_port]:
            args += ["-p", f"127.0.0.1::{port}"]
    docker(*args, IMAGE)
    try:
        info = json.loads(docker("inspect", name))[0]
        def endpoint(port, scheme="http"):
            published = port if host else info["NetworkSettings"]["Ports"][f"{port}/tcp"][0]["HostPort"]
            return f"{scheme}://{address}:{published}"
        web, browser = endpoint(http_port), endpoint(cdp_port)
        viewer, anonymous = client(), client()
        for _ in range(240):
            try:
                request(anonymous, web + console_path + "/", 401 if auth else 200)
                break
            except (OSError, AssertionError):
                time.sleep(0.25)
        else:
            raise AssertionError("console did not become ready")
        if auth:
            _, page = request(anonymous, web + console_path + "/", 401)
            assert f'data-base="{auth_path}"'.encode() in page and b'data-mode="setup"' in page
            request(viewer, web + auth_path + "api/setup", method="POST", body={
                "code": "routing-test", "username": "admin", "password": "routing-password"})
        for origin in [web] + ([endpoint(https_port, "https")] if https else []):
            cookie = ""
            if auth:
                headers, _ = request(viewer, origin + auth_path + "api/login", method="POST",
                                     body={"username": "admin", "password": "routing-password"})
                cookie = headers["Set-Cookie"].split(";", 1)[0]
                if origin.startswith("https:"):
                    assert "Secure" in headers["Set-Cookie"]
                request(viewer, origin + auth_path + "api/renew", method="POST", body={})
                headers, _ = request(viewer, origin + auth_path.rstrip("/"), 301)
                assert headers["Location"] == auth_path
                _, account = request(viewer, origin + auth_path)
                assert f'data-home="{console_path}/"'.encode() in account
            if console_path:
                headers, _ = request(viewer, origin + console_path + "?view=settings", 302)
                assert headers["Location"] == console_path + "/?view=settings"
            _, console_page = request(viewer, origin + console_path + "/")
            bootstrap = f'src="{auth_path}client.js"'.encode()
            assert console_page.count(bootstrap) == int(auth or cdp)
            for asset in ["i18n.js", "settings-ui.js", "console-ui.js", "panel.js", "overlay.js"]:
                request(viewer, origin + console_path + "/" + asset)
            _, raw = request(viewer, origin + console_path + "/api/settings")
            capabilities = json.loads(raw)["capabilities"]
            assert capabilities["browser"] == cdp and capabilities["stream"] == stream
            request(viewer, origin + console_path + "/api/nope", 403, method="DELETE")
            websocket(origin + console_path + "/ws", 101, cookie, origin)
            websocket(origin + console_path + "/ws", 403, cookie, "https://evil.example")
            if auth:
                websocket(origin + console_path + "/ws", 401)
            websocket(origin + console_path + "/overlay", 101 if cdp and stream else 404, cookie, origin)
            request(viewer, origin + console_path + "/json/version", 404)
            websocket(origin + console_path + "/devtools/browser/x", 404, cookie, origin)
            if console_path and (not stream or desktop_path):
                headers, _ = request(viewer, origin + "/", 302)
                assert headers["Location"] == (desktop_path if stream else console_path) + "/"
            else:
                request(viewer, origin + "/")
            if stream:
                if desktop_path:
                    headers, _ = request(viewer, origin + desktop_path, 301)
                    assert headers["Location"] == desktop_path + "/"
                _, page = request(viewer, origin + desktop_path + "/")
                assert b"<title>Browser</title>" in page
                _, core = request(viewer, origin + desktop_path + "/selkies-core.js")
                # Catch a changed upstream callback or asset path on a Selkies bump.
                assert core.count(WEBRTC_OPEN) == int(backend == "wayland")
                assert request(viewer, origin + desktop_path + "/icon.png")[1] == DESKTOP_LOGO
                for filename, title in [("manifest.json", "Browser"), ("assets/manifest.zh-CN.json", "浏览器")]:
                    _, raw = request(viewer, origin + desktop_path + "/" + filename)
                    manifest = json.loads(raw)
                    assert manifest["name"] == manifest["short_name"] == title
                assert f'src="{console_path}/panel.js"'.encode() in page
                assert (f'src="{console_path}/overlay.js"'.encode() in page) == cdp
                assert page.count(bootstrap) == int(auth or cdp)
                request(viewer, origin + desktop_path + "/api/sessions")
                websocket(origin + desktop_path + "/api/websockets", 101, cookie, origin)
                websocket(origin + desktop_path + "/api/websockets", 403, cookie, "https://evil.example")
                if auth:
                    request(anonymous, origin + desktop_path + "/", 401)
                    request(anonymous, origin + desktop_path + "/selkies-core.js", 401)
                    websocket(origin + desktop_path + "/api/websockets", 401)
                    if origin.startswith("http:"):
                        # Simulate an outer TLS-terminating reverse proxy sending X-Forwarded-Proto: https.
                        https_origin = "https:" + origin[5:]
                        fwd = {"X-Forwarded-Proto": "https"}
                        headers, _ = request(viewer, origin + auth_path + "api/renew", method="POST", body={},
                                             headers={**fwd, "Origin": https_origin})
                        assert "Secure" in (headers.get("Set-Cookie") or "") or headers.get("Set-Cookie") is None
                        request(viewer, origin + auth_path + "api/renew", 403, method="POST", body={},
                                headers={**fwd, "Origin": origin})
                        websocket(origin + desktop_path + "/api/websockets", 101, cookie, https_origin, fwd)
                        websocket(origin + desktop_path + "/api/websockets", 403, cookie, origin, fwd)
                        websocket(origin + console_path + "/ws", 101, cookie, https_origin, fwd)
                        websocket(origin + console_path + "/ws", 403, cookie, origin, fwd)
                    else:
                        # An incoming X-Forwarded-Proto: http must never downgrade the container's own HTTPS listener.
                        http_origin = "http:" + origin[6:]
                        websocket(origin + desktop_path + "/api/websockets", 403, cookie, http_origin, {"X-Forwarded-Proto": "http"})
                        websocket(origin + console_path + "/ws", 403, cookie, http_origin, {"X-Forwarded-Proto": "http"})
            else:
                request(viewer, origin + desktop_path + "/", 404)
        docker("exec", name, "test", "-S", "/tmp/agentene/console.sock")
        if stream and auth:
            docker("exec", name, "test", "-S", "/tmp/agentene/desktop-ws.sock")
        else:
            docker("exec", name, "test", "!", "-S", "/tmp/agentene/desktop-ws.sock")
        if cdp:
            key = {"X-API-Key": "routing-api-key"}
            # Use HTTPS after a secure session cookie was issued.
            origin = endpoint(https_port, "https") if https else web
            body = {"apiKey": "routing-api-key"}
            if auth:
                body["currentPassword"] = "routing-password"
            request(viewer, origin + auth_path + "api/apikey", method="PUT", body=body)
            request(viewer, browser + "/json/version", 401)
            request(anonymous, origin + console_path + "/", 401 if auth else 200, headers=key)
            _, raw = request(anonymous, browser + "/json/version", headers=key)
            assert json.loads(raw)["webSocketDebuggerUrl"].startswith(browser.replace("http:", "ws:") + "/devtools/")
            for route in [console_path + "/", console_path + "/api/settings", auth_path, auth_path + "api/setup", "/__auth/"]:
                _, raw = request(viewer, browser + route, 404, headers=key)
                assert b"<html" not in raw.lower()
            docker("exec", name, "test", "-S", "/tmp/agentene/cdp-gateway.sock")
        else:
            docker("exec", name, "test", "!", "-S", "/tmp/agentene/cdp-gateway.sock")
        docker("exec", name, "/usr/local/lib/docker-entrypoint/helpers/healthcheck.sh")
        assert not docker("exec", name, "sh", "-c", "pgrep -x chrome || true"), "console and health probes must not start Chrome"
        if not host:
            observed = docker("exec", name, "python3", "-c",
                              "from pathlib import Path; print(' '.join(sorted({str(int(line.split()[1].split(':')[1],16)) for f in ['/proc/net/tcp','/proc/net/tcp6'] for line in Path(f).read_text().splitlines()[1:] if line.split()[3]=='0A'})))")
            expected = {http_port} | ({https_port} if https else set()) | ({cdp_port} if cdp else set())
            assert set(map(int, observed.split())) == expected, observed
        print(f"Console routing OK: {label}", flush=True)
    except BaseException:
        subprocess.run(["docker", "logs", name], check=False)
        subprocess.run(["docker", "exec", name, "cat", "/tmp/nginx/error.log", "/tmp/cdp-gateway.log"], check=False)
        raise
    finally:
        docker("rm", "-f", name)


# Configurations the entrypoint must refuse, each with the error it must print
# ([entrypoint] ERROR: <message>). One generic "ERROR" somewhere in the log
# would also accept a container that fails for the wrong reason.
INVALID_PREFIXES = [
    # console prefix, desktop prefix, message
    ("/console", "/console", "BROWSER_SUBPATH and CONSOLE_SUBPATH must use different paths"),
    ("/console", "/console/api", "BROWSER_SUBPATH='/console/api' overlaps a console resource"),
    ("/desk/api/admin", "/desk", "CONSOLE_SUBPATH='/desk/api/admin' overlaps a desktop resource"),
    ("", "", "BROWSER_SUBPATH and CONSOLE_SUBPATH must use different paths"),
    ("", "/__auth", "BROWSER_SUBPATH='/__auth' overlaps a console resource"),
    ("", "/api", "BROWSER_SUBPATH='/api' overlaps a console resource"),
    ("/index.html", "", "CONSOLE_SUBPATH='/index.html' overlaps a desktop resource"),
    ("/desk/selkies-core.js", "/desk", "CONSOLE_SUBPATH='/desk/selkies-core.js' overlaps a desktop resource"),
    ("/api/admin", "", "CONSOLE_SUBPATH='/api/admin' overlaps a desktop resource"),
    ("/assets", "", "CONSOLE_SUBPATH='/assets' overlaps a desktop resource"),
    ("/bad/../path", "/browser", "CONSOLE_SUBPATH='bad/../path' must be a plain URL path like /desk or /a/b"),
    ("/bad//path", "/browser", "CONSOLE_SUBPATH='bad//path' must be a plain URL path like /desk or /a/b"),
    ("/bad path", "/browser", "CONSOLE_SUBPATH='bad path' must be a plain URL path like /desk or /a/b"),
]
INVALID_OTHER = [
    ("CDP_PORT=80 with ENABLE_SELKIES=false", {"ENABLE_SELKIES": "false", "CDP_PORT": "80"}, "port 80 is used more than once"),
    ("ENABLE_SELKIES=false with ENABLE_CDP=false", {"ENABLE_SELKIES": "false", "ENABLE_CDP": "false"},
     "nothing to start (ENABLE_SELKIES and ENABLE_CDP both false?)"),
]
# The container has this long to exit with its refusal. Without it a validation
# regression — the entrypoint accepting the configuration and the container
# starting normally — would hold the step until the job's own timeout.
REFUSAL_TIMEOUT = 60


def refused(label, environment, message):
    """The image must refuse this configuration: exit non-zero and say exactly why."""
    name = f"console-routing-invalid-{os.getpid()}"
    command = ["docker", "run", "--rm", "--name", name]
    for key, value in environment.items():
        command += ["-e", f"{key}={value}"]
    try:
        result = subprocess.run(command + [IMAGE], capture_output=True, text=True, timeout=REFUSAL_TIMEOUT)
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", name], check=False, capture_output=True)
        raise AssertionError(f"{label}: still running after {REFUSAL_TIMEOUT}s — the entrypoint accepted an invalid configuration") from None
    output = result.stdout + result.stderr
    assert result.returncode != 0 and f"[entrypoint] ERROR: {message}" in output, (
        f"{label}: expected the entrypoint to refuse it with '{message}', got exit {result.returncode}: {output.strip()}")


for console_prefix, desktop_prefix, message in INVALID_PREFIXES:
    refused(f"BROWSER_SUBPATH={desktop_prefix!r} CONSOLE_SUBPATH={console_prefix!r}",
            {"BROWSER_SUBPATH": desktop_prefix, "CONSOLE_SUBPATH": console_prefix}, message)
for label, environment, message in INVALID_OTHER:
    refused(label, environment, message)
print(f"Invalid configurations refused with their own message: {len(INVALID_PREFIXES) + len(INVALID_OTHER)} cases", flush=True)

smoke("defaults", True, True, None, "browser", False, True)
smoke("root", True, True, "", "browser", False, True)
smoke("settings-x11", True, False, "/browser", "1002:1003", False, True, backend="x11")
smoke("open-desktop", True, False, "/browser", "browser", False, False)
smoke("nested-tls", True, True, "tools/desk///", "browser", True, True, console_prefix="tools/admin///")
smoke("console-tls", False, True, "/browser", "0", True, True, console_prefix="/admin")
smoke("host", False, True, "/browser", "browser", False, False, host=True, console_prefix="/control")
smoke("root-console", True, True, "/browser", "browser", False, True, console_prefix="")
smoke("root-only", False, True, "/browser", "browser", False, False, console_prefix="/")
smoke("nested-console", True, True, "/tools/browser", "browser", False, True, console_prefix="/tools/browser/control")
smoke("nested-desktop", True, True, "/tools/browser", "browser", False, True, console_prefix="/tools")
