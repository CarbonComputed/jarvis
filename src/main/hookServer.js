'use strict';

const http = require('http');
const { EventEmitter } = require('events');

// Tiny localhost-only HTTP server that receives Cursor hook payloads from the
// forwarder shell script. It accepts any POST to `/hook/<eventName>` and
// re-emits a single `event` with the event name + parsed JSON payload, so
// downstream code can switch on event name without us hard-coding routes.
class HookServer extends EventEmitter {
  constructor() {
    super();
    this.server = null;
    this.port = null;
  }

  start(preferredPort = 53117) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this._handle(req, res));
      let resolved = false;
      server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          // Fall back to an OS-assigned port. The hook script reads the port
          // from the script body OR JARVIS_HOOK_PORT, but the script we ship
          // bakes in whatever port we end up on at install time, so this only
          // matters across restarts where we re-install if needed.
          server.listen(0, '127.0.0.1');
        } else if (!resolved) {
          resolved = true;
          reject(err);
        }
      });
      server.on('listening', () => {
        if (resolved) return;
        resolved = true;
        this.server = server;
        this.port = server.address().port;
        resolve(this.port);
      });
      server.listen(preferredPort, '127.0.0.1');
    });
  }

  stop() {
    if (this.server) this.server.close();
    this.server = null;
  }

  _handle(req, res) {
    if (req.method !== 'POST') {
      res.writeHead(405);
      return res.end();
    }
    let body = '';
    req.on('data', (c) => (body += c.toString('utf8')));
    req.on('end', () => {
      let payload = null;
      try {
        payload = body ? JSON.parse(body) : null;
      } catch (_) {
        payload = { raw: body };
      }

      const url = req.url || '/';
      // /hook/<eventName>[?...] — extract the event name from the path.
      const m = url.match(/^\/hook\/([A-Za-z][A-Za-z0-9_-]*)/);
      const eventName = m ? m[1] : null;

      if (eventName) {
        this.emit('event', { event: eventName, payload, receivedAt: Date.now() });
      } else {
        this.emit('event', { event: 'unknown', payload, url, receivedAt: Date.now() });
      }

      // Hook script always expects a JSON body; an empty object is the no-op
      // response Cursor needs to continue without modifying behavior.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  }
}

module.exports = { HookServer };
