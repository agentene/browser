"""Shared harness for the smoke tests in .github/tests.

Used two ways: by the runner-side scripts (settings.py, console-restart.py,
console-routing.py import it from this directory) and by scripts fed to a
container's python3 with .github/tests mounted read-only at /tests and
PYTHONPATH=/tests/lib (desktop-background.py). Import it as `import lib`.

It provides the one implementation of docker() and wait_for().
"""
import subprocess
import time


class DockerError(subprocess.CalledProcessError):
    """A failed docker command whose message carries the command's stderr and stdout."""

    def __init__(self, args, result):
        super().__init__(result.returncode, ["docker", *args], output=result.stdout, stderr=result.stderr)

    def __str__(self):
        parts = [f"docker {' '.join(map(str, self.cmd[1:]))} exited with status {self.returncode}"]
        for label, stream in (("stderr", self.stderr), ("stdout", self.stdout)):
            if stream and stream.strip():
                parts.append(f"--- {label} ---\n{stream.rstrip()}")
        return "\n".join(parts)


def docker(*args):
    """Run docker and return its stripped stdout.

    Raises DockerError (a CalledProcessError, so existing handlers still catch
    it) whose message includes what docker printed on stderr and stdout.
    """
    result = subprocess.run(["docker", *args], capture_output=True, text=True)
    if result.returncode != 0:
        raise DockerError(args, result)
    return result.stdout.strip()


def wait_for(check, timeout=50, interval=0.25, ignore=(OSError, ValueError, subprocess.CalledProcessError), message=None):
    """Call check() until it returns a truthy value, which is returned.

    Tries are `interval` seconds apart. An exception of one of the `ignore`
    classes means "not yet" and is retried; any other exception propagates.
    After `timeout` seconds raises AssertionError(message), or
    AssertionError("timed out: <last exception>") when message is None.
    """
    deadline = time.monotonic() + timeout
    last = None
    while True:
        try:
            result = check()
            if result:
                return result
        except ignore as error:
            last = error
        if time.monotonic() >= deadline:
            break
        time.sleep(interval)
    raise AssertionError(message if message is not None else f"timed out: {last}")
