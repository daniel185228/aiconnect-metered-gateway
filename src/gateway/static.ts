import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { listModelPricing } from './pricing.js';
import { CSP_CONNECT_SRC, type CustomRouteHandler } from '../server.js';

function findProjectRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

const PROJECT_ROOT = findProjectRoot(import.meta.dirname);
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const AICONNECT_DIST_DIR = path.join(
  PROJECT_ROOT,
  'node_modules',
  '@tensorpass',
  'aiconnect',
  'dist',
);
const EVENTSOURCE_INDEX_PATH = path.join(
  PROJECT_ROOT,
  'node_modules',
  'eventsource-parser',
  'dist',
  'index.js',
);

const IMPORT_MAP_SCRIPT = JSON.stringify({
  imports: {
    '@tensorpass/aiconnect': '/vendor/aiconnect/client.js',
    'eventsource-parser': '/vendor/eventsource-parser/index.js',
  },
});
const IMPORT_MAP_HASH = createHash('sha256')
  .update(IMPORT_MAP_SCRIPT, 'utf8')
  .digest('base64');

export const HTML_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  `script-src 'self' 'sha256-${IMPORT_MAP_HASH}'`,
  "style-src 'self'",
  `connect-src ${CSP_CONNECT_SRC}`,
  "img-src 'self' data:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ');

const STATIC_PUBLIC_FILES: Readonly<Record<string, { file: string; contentType: string }>> = {
  '/styles.css': { file: 'styles.css', contentType: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', contentType: 'text/javascript; charset=utf-8' },
};

async function serveFile(
  res: ServerResponse,
  filePath: string,
  contentType: string,
  extraHeaders?: Record<string, string>,
): Promise<boolean> {
  try {
    const content = await readFile(filePath);
    res.statusCode = 200;
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'no-store');
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    res.end(content);
    return true;
  } catch {
    return false;
  }
}

export function createStaticHandler(config: AppConfig): CustomRouteHandler {
  return async (req: IncomingMessage, res: ServerResponse, ctx): Promise<boolean> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return false;
    }

    const pathname = ctx.url.pathname;

    if (pathname === '/' || pathname === '/index.html') {
      const htmlPath = path.join(PUBLIC_DIR, 'index.html');
      try {
        const raw = await readFile(htmlPath, 'utf8');
        const rendered = raw.replace('__IMPORT_MAP_JSON__', IMPORT_MAP_SCRIPT);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Security-Policy', HTML_CONTENT_SECURITY_POLICY);
        res.setHeader('Cache-Control', 'no-store');
        res.end(req.method === 'HEAD' ? undefined : rendered);
        return true;
      } catch {
        return false;
      }
    }

    if (pathname === '/client-config.json') {
      const payload = {
        siteKey: config.siteKey,
        demoAccountId: config.demoAccountId,
        isProduction: config.isProduction,
        // Never expose a local demo API key in production mode.
        demoApiKey: config.isProduction ? null : config.demoApiKey || null,
        models: listModelPricing().map((m) => m.model),
      };
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(payload));
      return true;
    }

    const pub = STATIC_PUBLIC_FILES[pathname];
    if (pub) {
      return serveFile(res, path.join(PUBLIC_DIR, pub.file), pub.contentType);
    }

    if (pathname === '/vendor/eventsource-parser/index.js') {
      return serveFile(
        res,
        EVENTSOURCE_INDEX_PATH,
        'text/javascript; charset=utf-8',
      );
    }

    if (pathname.startsWith('/vendor/aiconnect/')) {
      const rel = pathname.slice('/vendor/aiconnect/'.length);
      if (
        !rel ||
        rel.includes('\0') ||
        rel.includes('\\') ||
        !rel.endsWith('.js')
      ) {
        return false;
      }
      const normalized = path.posix.normalize(rel);
      if (normalized.startsWith('..') || path.posix.isAbsolute(normalized)) {
        return false;
      }
      const resolved = path.resolve(AICONNECT_DIST_DIR, normalized);
      if (!resolved.startsWith(`${AICONNECT_DIST_DIR}${path.sep}`)) {
        return false;
      }
      return serveFile(res, resolved, 'text/javascript; charset=utf-8');
    }

    return false;
  };
}
