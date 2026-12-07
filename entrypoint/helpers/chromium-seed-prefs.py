"""Seed a chromium profile's language (and HTTPS-First) prefs.

Usage: chromium-seed-prefs.py <profile>/Default/Preferences <lang>

navigator.language reads the languages from the profile, so a persisted
profile keeps the locale of its first run and the LANG env var alone cannot
retarget it (verified: seeding + LANG retargets a persisted profile to the
requested locale).
"""
import json, os, stat, sys, tempfile
path, lang = sys.argv[1], sys.argv[2]
langs = lang + "," + lang.split("-")[0]
try:
    with open(path) as source:
        prefs = json.load(source)
except (OSError, ValueError):
    prefs = {}
# a file holding something else (or nothing readable) starts over
if not isinstance(prefs, dict):
    prefs = {}
if not isinstance(prefs.get("intl"), dict):
    prefs["intl"] = {}
prefs["intl"]["accept_languages"] = langs
prefs["intl"]["selected_languages"] = langs
# HTTPS-First balanced mode is switched by this PREF, not by the
# --disable-features switch: a profile that ran once without the flag
# persists "enabled": true, and every later start ignores the flag and
# hard-fails http navigations on hosts whose https is broken
# (net::ERR_BLOCKED_BY_CLIENT). Pin it off so an existing profile heals.
prefs["https_first_balanced_mode_enabled"] = False
prefs["https_only_mode_auto_enabled"] = False

# Written the way chromium writes its own profile files: into a temporary
# file in the same directory, flushed to disk, then renamed over the target.
# A plain overwrite that gets killed half-way leaves a truncated file, which
# the next start cannot parse — and drops every preference.
directory = os.path.dirname(path) or "."
fd = tmp = None
try:
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".Preferences.", suffix=".tmp")
    # the target's mode, or the one a plain new file gets here (mkstemp
    # creates 0600)
    if os.path.exists(path):
        mode = stat.S_IMODE(os.stat(path).st_mode)
    else:
        umask = os.umask(0)
        os.umask(umask)
        mode = 0o666 & ~umask
    try:
        os.fchmod(fd, mode)
    except OSError:
        pass  # a nicety; the odd filesystem refuses it
    raw_fd = fd
    fd = None  # ownership transferred to os.fdopen()
    with os.fdopen(raw_fd, "w") as target:
        json.dump(prefs, target)
        target.flush()
        os.fsync(target.fileno())
    os.replace(tmp, path)
    tmp = None
except OSError as error:
    sys.exit(f"chromium-seed-prefs: cannot write {path}: {error}")
finally:
    # an open descriptor and a leftover file, whichever remain
    for action, leftover in ((os.close, fd), (os.unlink, tmp)):
        if leftover is not None:
            try:
                action(leftover)
            except OSError:
                pass
