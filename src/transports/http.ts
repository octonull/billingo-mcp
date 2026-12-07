// src/transports/http.ts
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { BillingoClient } from '../billingo/client.js';
import { loadHttpConfig, parseBooleanFlag } from '../config.js';
import type { HttpConfig } from '../config.js';
import { createServer } from '../server.js';
import { parseToolCategories } from '../tools/index.js';
import type { ToolCategory } from '../tools/index.js';

export const API_KEY_HEADER = 'x-billingo-api-key';
export const ALLOW_WRITE_HEADER = 'x-billingo-allow-write';
export const TOOL_CATEGORIES_HEADER = 'x-billingo-tool-categories';
/** Same list as the header, for clients that can set a URL but not a header. */
export const TOOL_CATEGORIES_QUERY = 'categories';

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * DNS-rebinding protection: the Host header must be one of the configured hosts,
 * compared as the whole header value (port included), as the SDK transport used to.
 * The SDK deprecated its own `allowedHosts` option in favour of checking it here.
 */
function hostAllowed(req: IncomingMessage, allowedHosts: string[] | undefined): boolean {
  if (allowedHosts === undefined || allowedHosts.length === 0) return true;
  const host = req.headers.host;
  return host !== undefined && allowedHosts.includes(host);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * Builds a fresh McpServer per request. This is the stateless design: the API key and
 * write scope come from this request's headers, so nothing is shared between tenants
 * and no credential outlives the request.
 */
export function createHandler(
  config: HttpConfig,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url?.startsWith('/health') === true) {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (req.url?.startsWith('/build_version') === true) {
      const buildVer =
        config.commitSha === undefined
          ? 'unknown'
          : config.buildVersion === undefined
            ? config.commitSha
            : `${config.commitSha}@${config.buildVersion}`;
      sendJson(res, 200, { buildVer });
      return;
    }

    if (!hostAllowed(req, config.allowedHosts)) {
      sendJson(res, 403, {
        jsonrpc: '2.0',
        error: { code: -32000, message: `Invalid Host header: ${req.headers.host ?? ''}` },
        id: null,
      });
      return;
    }

    const apiKey = readHeader(req, API_KEY_HEADER);
    if (apiKey === undefined || apiKey === '') {
      sendJson(res, 401, {
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message:
            'Missing X-Billingo-Api-Key header. Send your Billingo API key with every request.',
        },
        id: null,
      });
      return;
    }

    let categories: ToolCategory[] | undefined;
    try {
      const fromQuery = new URL(req.url ?? '/', 'http://localhost').searchParams.get(
        TOOL_CATEGORIES_QUERY,
      );
      // The header wins when it holds a value; an empty header falls back to the query.
      const fromHeader = readHeader(req, TOOL_CATEGORIES_HEADER);
      categories = parseToolCategories(
        fromHeader !== undefined && fromHeader.trim() !== ''
          ? fromHeader
          : (fromQuery ?? undefined),
      );
    } catch (error) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32602, message: error instanceof Error ? error.message : String(error) },
        id: null,
      });
      return;
    }

    const allowWrite = parseBooleanFlag(readHeader(req, ALLOW_WRITE_HEADER));
    const client = new BillingoClient({ apiKey, baseUrl: config.baseUrl });
    const server = createServer({ client, allowWrite, categories });
    // sessionIdGenerator is intentionally omitted rather than set to `undefined`: under
    // exactOptionalPropertyTypes, omitting an optional key and assigning it `undefined`
    // are different things to the type checker, and the SDK treats them the same at
    // runtime — "not provided" means stateless mode, which is what we want here.
    const transport = new StreamableHTTPServerTransport({});

    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res);
  };
}

export async function main(): Promise<void> {
  const config = loadHttpConfig(process.env);
  const handler = createHandler(config);
  const server = createHttpServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(config.port, () => {
      console.error(
        `billingo-mcp: http on :${String(config.port)} (stateless, per-request API key)`,
      );
      resolve();
    });
  });
}
