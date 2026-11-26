import { createServer, type Server } from 'node:http';
import { renderMetrics, type HealthSnapshot } from '@/modules/monitoring/monitoring.service.js';
import type { Logger } from '@/shared/logger.js';

/**
 * Minimal HTTP endpoints for container healthchecks and scraping:
 * GET /healthz → 200/503 with a small JSON body, GET /metrics → Prometheus text.
 * It binds to loopback by default and exposes no user data.
 */
export function startHealthServer(options: {
  host: string;
  port: number;
  snapshot: () => Promise<HealthSnapshot>;
  logger: Logger;
}): Promise<Server> {
  const server = createServer((req, res) => {
    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }
    const path = (req.url ?? '/').split('?')[0];
    if (path !== '/healthz' && path !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    options
      .snapshot()
      .then((s) => {
        if (path === '/metrics') {
          res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(renderMetrics(s));
        } else {
          res
            .writeHead(s.ok ? 200 : 503, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({ ok: s.ok, database: s.database, uptimeSeconds: s.uptimeSeconds }),
            );
        }
      })
      .catch((err: unknown) => {
        options.logger.warn({ err }, 'Health endpoint failed');
        res.writeHead(500).end();
      });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      options.logger.info({ host: options.host, port: options.port }, 'Health server listening');
      resolve(server);
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
