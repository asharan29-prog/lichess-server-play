'use strict';
/*
 * The only way out of the test browser: a small local proxy that passes known host names to local servers and refuses
 * every other one. The browser is told to send everything through it, so no test can reach the internet, whatever
 * proxy or DNS the machine has. (Resolver flags alone are not enough: a machine-wide HTTPS proxy skips them.)
 */
const http = require('node:http'), net = require('node:net');

class Gateway {
  /** hosts: { 'lichess.org': port, ... } */
  constructor(hosts) {
    this.hosts = hosts; this.refused = new Set(); this.sockets = new Set();
    this.server = http.createServer((req, res) => { this.refused.add(req.headers.host || req.url); res.writeHead(502); res.end(); });
    this.server.on('connect', (req, client, head) => {
      const [host, port] = req.url.split(':'), to = port === '443' ? this.hosts[host] : undefined;
      client.on('error', () => {});
      if (!to) { this.refused.add(req.url); client.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const up = net.connect(to, '127.0.0.1', () => { client.write('HTTP/1.1 200 OK\r\n\r\n'); if (head.length) up.write(head); up.pipe(client); client.pipe(up); });
      up.on('error', () => client.destroy()); up.on('close', () => client.destroy()); client.on('close', () => up.destroy());
    });
    this.server.on('connection', s => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
  }
  start() { return new Promise(r => this.server.listen(0, '127.0.0.1', () => { this.url = 'http://127.0.0.1:' + this.server.address().port; r(this); })); }
  stop() { for (const s of this.sockets) s.destroy(); return new Promise(r => this.server.close(() => r())); }
}

module.exports = { Gateway };
