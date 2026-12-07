// /console/*: the dashboard, the sidebar and input overlay scripts nginx
// injects into the Selkies page (all served on the web port), and the
// console's actions, POST/DELETE /console/api/<name>… (its state comes over
// the /console/ws WebSocket, console-live.mjs):
//   GET/POST /console/api/browsers          capabilities / create a console-owned browser
//   DELETE /console/api/<name>/tabs/<id>    close one page in that browser
//   POST   /console/api/main/start|stop     the main browser
//   POST   /console/api/<context>/wake|hibernate  wake a saved browser / put one to sleep
//   POST   /console/api/<name>/focus[/<id>] bring a browser (tab) to the front
//   DELETE /console/api/<context>           destroy a context (and end the
//                                           CDP connection that owns it)
//   GET    /console/api/settings            the server-side settings (settings.mjs)
//   PATCH  /console/api/settings            change some: {section: {key: value}}
//   GET/POST /console/api/restart             capability / restart the container

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { notifyChange } from './changes.mjs';
import { pipeOf } from './browsers.mjs';
import { BROWSER_ENABLED, CONSOLE_ACTIONS, CONSOLE_RESTART, ROOT } from './config.mjs';
import { consoleDenied } from './console-auth.mjs';
import { contexts } from './contexts.mjs';
import { focus } from './desktop.mjs';
import { mainBrowser } from './main-browser.mjs';
import { HttpError, readJson, send, sendScript } from './respond.mjs';
import { closeSettings, settingsView, updateSettings } from './settings.mjs';
import { requestLanguage } from './language.mjs';
import { log } from './util.mjs';

const FILES = {
  '/console/i18n.js': ['i18n.js', 'text/javascript; charset=UTF-8'],
  '/console/settings-ui.js': ['settings-ui.js', 'text/javascript; charset=UTF-8'],
  '/console/console-ui.js': ['console-ui.js', 'text/javascript; charset=UTF-8'],
  '/console/': ['dashboard.html', 'text/html; charset=UTF-8'],
  '/console/panel.js': ['panel.js', 'text/javascript; charset=UTF-8'],
  '/console/overlay.js': ['overlay.js', 'text/javascript; charset=UTF-8'],
};
const STATIC_CACHE = new Map(); // pathname -> { body, etag }

async function loadStatic(pathname, file) {
  let cached = STATIC_CACHE.get(pathname);
  if (!cached) {
    const body = await fs.readFile(path.join(ROOT, file));
    cached = { body, etag: `"${createHash('sha256').update(body).digest('hex')}"` };
    STATIC_CACHE.set(pathname, cached);
  }
  return cached;
}

// Why an action the console asked for did not happen — the capacity, a
// browser that did not start, a tab that is gone — reaches the client as a
// 409 with that reason, as wake's and hibernate's do. Only a plain Error is
// such a reason; anything else (a TypeError, a thrown string) is a fault of
// the gateway and stays what http.mjs makes of it: a 502, the details in
// the log.
function refused(err) {
  return err instanceof HttpError || err?.constructor === Error ? new HttpError(409, err.message) : err;
}

// Answers the request and returns true if it is one of these routes.
export async function consoleRoute(req, res, url, restart) {
  const p = url.pathname;
  if (p === '/console') {
    res.writeHead(302, { Location: '/console/' });
    res.end();
    return true;
  }
  if (!p.startsWith('/console/')) return false;
  const denied = await consoleDenied(req);
  if (denied) {
    send(res, denied[0], { error: denied[1] });
    return true;
  }
  if (FILES[p]) {
    const [file, type] = FILES[p];
    const { body, etag } = await loadStatic(p, file);
    // the scripts never change within a run and are asked for on every page
    // load: a reload that changed nothing is a 304 (respond.mjs)
    if (type.startsWith('text/javascript')) sendScript(res, req, body, type, etag);
    else send(res, 200, body, type);
    return true;
  }
  if (p === '/console/api/restart') {
    if (req.method === 'GET') send(res, 200, { enabled: CONSOLE_RESTART });
    else if (req.method !== 'POST') send(res, 405, { error: 'GET or POST' });
    else if (!CONSOLE_RESTART) send(res, 403, { error: 'console container restart is disabled' });
    else if (!restart) send(res, 503, { error: 'container restart is unavailable' });
    else {
      // Finish the response before shutdown closes the public connection.
      res.once('finish', () => closeSettings().then(restart).catch((err) => log(`console restart: ${err.message}`)));
      send(res, 202, { ok: true });
    }
    return true;
  }
  if (p === '/console/api/settings') {
    if (req.method === 'GET') {
      send(res, 200, { ...settingsView(), autoLanguage: requestLanguage() });
    } else if (req.method === 'PATCH') {
      try {
        send(res, 200, { ...await updateSettings(await readJson(req)), autoLanguage: requestLanguage() });
      } catch (err) {
        send(res, err.status ?? 500, { error: err.message, ...err.details });
      }
    } else {
      send(res, 405, { error: 'GET or PATCH' });
    }
    return true;
  }
  if (!BROWSER_ENABLED && p.startsWith('/console/api/')) {
    if (p === '/console/api/browsers' && req.method === 'GET') send(res, 200, { enabled: false });
    else send(res, 403, { error: 'browser service is disabled' });
    return true;
  }
  if (p === '/console/api/browsers') {
    if (req.method === 'GET') {
      send(res, 200, { enabled: CONSOLE_ACTIONS });
    } else if (req.method !== 'POST') {
      send(res, 405, { error: 'GET or POST' });
    } else if (!CONSOLE_ACTIONS) {
      send(res, 403, { error: 'console browser actions are disabled' });
    } else {
      let context;
      try {
        context = await contexts.create('console', {}, { hold: true });
      } catch (err) { throw refused(err); }
      try {
        await context.pipe.call('Target.createTarget', { url: 'about:blank' });
      } catch (err) {
        await context.destroy('console creation failed');
        throw refused(err);
      } finally { context.holds--; }
      notifyChange();
      send(res, 201, { name: context.name });
    }
    return true;
  }
  const closing = p.match(/^\/console\/api\/([\w.-]+)\/tabs\/([^/]+)$/);
  if (closing) {
    if (req.method !== 'DELETE') send(res, 405, { error: 'DELETE required' });
    else if (!CONSOLE_ACTIONS) send(res, 403, { error: 'console browser actions are disabled' });
    else {
      const pipe = pipeOf(closing[1]);
      const context = contexts.get(closing[1]);
      if (context && context.state !== 'running') throw new HttpError(409, 'wake this browser before closing a saved tab');
      // An id that is not even URI text is a bad request; one the browser
      // no longer knows (the tab closed, or it is from before a wake) is a tab not found.
      let id;
      try { id = decodeURIComponent(closing[2]); } catch { throw new HttpError(400, 'malformed tab id'); }
      let targetId;
      try { targetId = context?.physicalTarget(id) ?? id; } catch { throw new HttpError(404, 'tab not found in this browser'); }
      const info = await pipe?.call('Target.getTargetInfo', { targetId }).catch(() => null);
      if (info?.targetInfo?.type !== 'page') send(res, 404, { error: 'tab not found in this browser' });
      else {
        const result = await pipe.call('Target.closeTarget', { targetId });
        notifyChange();
        send(res, result.success ? 200 : 409, result.success ? { ok: true } : { error: 'tab could not be closed' });
      }
    }
    return true;
  }
  const a = p.match(/^\/console\/api\/([\w.-]+)(?:\/(focus|start|stop|wake|hibernate)(?:\/([^/]+))?)?$/);
  if (!a) return false;
  const [, name, action, targetId] = a;
  if (['wake', 'hibernate'].includes(action) && req.method === 'POST' && !targetId) {
    const context = contexts.get(name);
    if (!context) throw new HttpError(404, 'context not found');
    if (!CONSOLE_ACTIONS) throw new HttpError(403, 'console browser actions are disabled');
    try { await (action === 'wake' ? context.wake('console wake') : context.hibernate()); }
    catch (err) { throw refused(err); }
    send(res, 200, { ok: true, state: context.state });
    return true;
  }
  if ((action === 'start' || action === 'stop') && req.method === 'POST' && !targetId) {
    if (name !== 'main') send(res, 404, { error: 'only the main browser can be started or stopped' });
    else {
      try {
        if (action === 'start') await mainBrowser.ensure();
        else await mainBrowser.stop();
      } catch (err) { throw refused(err); }
      send(res, 200, { ok: true, state: mainBrowser.state });
    }
    return true;
  }
  if (action === 'focus' && req.method === 'POST') {
    let focused;
    if (name === 'main' && !mainBrowser.running) {
      send(res, 409, { error: `the main browser is ${mainBrowser.state}` });
      return true;
    }
    let decodedTarget;
    if (targetId !== undefined) {
      try { decodedTarget = decodeURIComponent(targetId); }
      catch { throw new HttpError(400, 'malformed tab id'); }
    }
    try { focused = await focus(name, decodedTarget); } catch (err) { throw refused(err); }
    if (!focused) {
      send(res, 404, { error: 'nothing to focus' });
    } else {
      notifyChange(); // the new current tab
      send(res, 200, { ok: true });
    }
    return true;
  }
  if (!action && req.method === 'DELETE') {
    const context = contexts.get(name);
    if (!context) {
      send(res, 404, { error: `no context ${name}` });
    } else {
      // its client's whole connection goes too: a client whose context
      // vanished under it would otherwise go on with a half-dead browser
      // (Playwright then reports the browser as disconnected)
      await context.destroy('deleted via API');
      context.mux?.close('context deleted via API');
      send(res, 200, { ok: true });
    }
    return true;
  }
  return false;
}
