'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'store.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Active SSE sessions for legacy MCP SSE transport
const sseSessions = new Map();

function loadStore() {
  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  return JSON.parse(raw);
}

function saveStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(store, null, 2), 'utf8');
}

function getEnvOrSetting(envKey, fallback) {
  return process.env[envKey] && process.env[envKey].trim() !== ''
    ? process.env[envKey].trim()
    : fallback;
}

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-MCP-API-Key, Mcp-Session-Id');
}

function sendJson(res, status, payload) {
  setCorsHeaders(res);
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, contentType, content) {
  setCorsHeaders(res);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(content),
  });
  res.end(content);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getSiteUrl(req, store) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const configured = store.settings.siteUrl || `https://${store.settings.domain || 'oasisdigital.store'}`;
  const host = req.headers.host;
  if (host && (host.startsWith('localhost') || host.startsWith('127.0.0.1'))) {
    return `http://${host}`;
  }
  return configured.replace(/\/$/, '');
}

function generateOrderId() {
  return 'OAS-' + Math.floor(10000 + Math.random() * 89999);
}

function generateLicenseKey(customerName = 'USER') {
  const clean = customerName.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4).padEnd(4, 'X');
  const rand = crypto.randomBytes(2).toString('hex').toUpperCase();
  const rand2 = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `OAS-${rand}-${clean}-${rand2}`;
}

function computeStats(store) {
  const totalRevenueUsd = store.orders
    .filter((o) => o.status !== 'refunded')
    .reduce((sum, o) => {
      const rate = (store.settings.currencies[o.currency] || { rate: 1 }).rate || 1;
      return sum + Number(o.total || 0) / rate;
    }, 0);
  return {
    storeName: store.settings.storeName,
    domain: store.settings.domain,
    totalRevenueUsd: Math.round(totalRevenueUsd * 100) / 100,
    totalOrders: store.orders.length,
    totalProducts: store.products.length,
    activeGateways: store.settings.gateways.filter((g) => g.enabled).length,
    mcpCallsCount: store.settings.mcp.callsCount || 0,
  };
}

function createOrderRecord(store, input) {
  const currency = store.settings.currencies[input.currency] ? input.currency : 'USD';
  const rate = store.settings.currencies[currency].rate;
  const requestedItems = Array.isArray(input.items) ? input.items : [];
  if (requestedItems.length === 0) {
    throw new Error('Order must contain at least one item.');
  }

  const normalizedItems = [];
  let subtotalUsd = 0;

  for (const item of requestedItems) {
    const product = store.products.find((p) => p.id === item.id || p.sku === item.sku);
    if (!product) {
      throw new Error(`Product not found: ${item.id || item.sku}`);
    }
    const qty = Math.max(1, Math.min(50, Number(item.qty || item.quantity || 1)));
    subtotalUsd += product.priceUsd * qty;
    normalizedItems.push({
      id: product.id,
      sku: product.sku,
      titleEn: product.titleEn,
      titleAr: product.titleAr,
      qty,
      priceUsd: product.priceUsd,
      downloadUrl: product.downloadUrl,
    });
  }

  const promoKey = (input.promoCode || '').toUpperCase().trim();
  const discountPct = store.settings.promoCodes[promoKey] || 0;
  const discountUsd = Math.round(subtotalUsd * discountPct * 100) / 100;
  const totalUsd = Math.max(0, subtotalUsd - discountUsd);

  const gatewayId = input.paymentMethod || 'stripe';
  const gateway = store.settings.gateways.find((g) => g.id === gatewayId && g.enabled);
  if (!gateway) {
    throw new Error(`Payment gateway not available: ${gatewayId}`);
  }

  const order = {
    id: generateOrderId(),
    customerName: String(input.customerName || 'Global Customer').trim(),
    customerEmail: String(input.customerEmail || '').trim() || 'buyer@example.com',
    currency,
    subtotal: Math.round(subtotalUsd * rate * 100) / 100,
    discount: Math.round(discountUsd * rate * 100) / 100,
    total: Math.round(totalUsd * rate * 100) / 100,
    promoCode: discountPct > 0 ? promoKey : null,
    paymentMethod: gateway.id,
    paymentMode: gateway.mode,
    status: gateway.mode === 'manual' ? 'pending' : 'paid',
    createdAt: new Date().toISOString(),
    licenseKey: generateLicenseKey(input.customerName || 'USER'),
    items: normalizedItems,
  };

  store.orders.unshift(order);
  saveStore(store);
  return { order, gateway };
}

// ============================================================
// Model Context Protocol (MCP) Definitions & Handler
// Compatible with Google Gemini, Claude Desktop/Remote, ChatGPT
// ============================================================

const MCP_TOOLS = [
  {
    name: 'list_products',
    description: 'List digital products and services from the Oasis (الواحة) international store. Supports optional filtering by category (ai, templates, digital, services) or type (digital, service).',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: ['all', 'ai', 'templates', 'digital', 'services'],
          description: 'Filter products by category',
        },
        type: {
          type: 'string',
          enum: ['digital', 'service'],
          description: 'Filter by delivery type',
        },
      },
    },
  },
  {
    name: 'get_product',
    description: 'Get full bilingual details, features, pricing, and delivery info for a specific Oasis product or service by ID or SKU.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Product ID (e.g. prod-mcp-blueprint) or SKU (e.g. OAS-MCP-001)' },
      },
      required: ['id'],
    },
  },
  {
    name: 'search_catalog',
    description: 'Search Oasis products and services in English or Arabic by keyword.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search keyword in English or Arabic' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_payment_methods',
    description: 'List all active international payment gateways supported by Oasis (Stripe, PayPal, Crypto USDT/BTC/ETH, Bank Wire SWIFT/SEPA, Wise/Payoneer, Paddle).',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'create_order',
    description: 'Create an international order in Oasis for digital products or services. Returns order ID, total, payment instructions, and license key.',
    inputSchema: {
      type: 'object',
      properties: {
        customerName: { type: 'string', description: 'Buyer full name' },
        customerEmail: { type: 'string', description: 'Buyer email for digital delivery' },
        currency: { type: 'string', enum: ['USD', 'EUR', 'GBP'], default: 'USD' },
        paymentMethod: {
          type: 'string',
          enum: ['stripe', 'paypal', 'crypto', 'bank_wire', 'wise_payoneer', 'paddle_mor'],
          description: 'Chosen international payment gateway ID',
        },
        promoCode: { type: 'string', description: 'Optional promo code (e.g. OASIS10)' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Product ID or SKU' },
              qty: { type: 'number', default: 1 },
            },
            required: ['id'],
          },
          description: 'List of products/services to order',
        },
      },
      required: ['customerName', 'customerEmail', 'paymentMethod', 'items'],
    },
  },
  {
    name: 'get_order_status',
    description: 'Check the status, payment method, and delivery details of an Oasis order by its Order ID (e.g. OAS-84920).',
    inputSchema: {
      type: 'object',
      properties: {
        orderId: { type: 'string', description: 'Order ID starting with OAS-' },
      },
      required: ['orderId'],
    },
  },
  {
    name: 'get_store_stats',
    description: 'Retrieve live Oasis store KPIs including revenue (USD), total orders, product count, active payment gateways, and MCP call count.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

function executeMcpTool(name, args = {}) {
  const store = loadStore();
  store.settings.mcp.callsCount = (store.settings.mcp.callsCount || 0) + 1;
  saveStore(store);

  switch (name) {
    case 'list_products': {
      let items = store.products;
      if (args.category && args.category !== 'all') {
        items = items.filter((p) => p.category === args.category);
      }
      if (args.type) {
        items = items.filter((p) => p.type === args.type);
      }
      return {
        store: store.settings.storeName,
        domain: store.settings.domain,
        count: items.length,
        products: items.map((p) => ({
          id: p.id,
          sku: p.sku,
          titleEn: p.titleEn,
          titleAr: p.titleAr,
          category: p.category,
          type: p.type,
          priceUsd: p.priceUsd,
          deliveryEn: p.deliveryEn,
          deliveryAr: p.deliveryAr,
          rating: p.rating,
        })),
      };
    }
    case 'get_product': {
      const target = String(args.id || '').trim();
      const product = store.products.find((p) => p.id === target || p.sku === target);
      if (!product) throw new Error(`Product not found: ${target}`);
      return product;
    }
    case 'search_catalog': {
      const q = String(args.query || '').toLowerCase().trim();
      const matches = store.products.filter((p) =>
        [p.titleEn, p.titleAr, p.descEn, p.descAr, p.category, p.sku]
          .filter(Boolean)
          .some((field) => field.toLowerCase().includes(q))
      );
      return { query: q, count: matches.length, results: matches };
    }
    case 'list_payment_methods': {
      return {
        currencySupport: Object.keys(store.settings.currencies),
        gateways: store.settings.gateways
          .filter((g) => g.enabled)
          .map((g) => ({
            id: g.id,
            nameEn: g.nameEn,
            nameAr: g.nameAr,
            mode: g.mode,
            badge: g.badge,
            wallets: g.wallets || undefined,
            bankDetails: g.bankDetails || undefined,
          })),
      };
    }
    case 'create_order': {
      const { order, gateway } = createOrderRecord(store, args);
      return {
        success: true,
        order,
        gateway: { id: gateway.id, nameEn: gateway.nameEn, mode: gateway.mode },
        message: `Order ${order.id} created via ${gateway.nameEn}.`,
      };
    }
    case 'get_order_status': {
      const orderId = String(args.orderId || '').trim().toUpperCase();
      const order = store.orders.find((o) => o.id.toUpperCase() === orderId);
      if (!order) throw new Error(`Order not found: ${orderId}`);
      return order;
    }
    case 'get_store_stats': {
      return computeStats(store);
    }
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

function handleJsonRpc(msg, store) {
  const { id = null, method, params = {} } = msg || {};

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: store.settings.mcp.protocolVersion || '2025-03-26',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
        },
        serverInfo: {
          name: store.settings.mcp.serverName || 'oasis-store-mcp',
          version: '1.0.0',
        },
      },
    };
  }

  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: MCP_TOOLS },
    };
  }

  if (method === 'resources/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        resources: [
          {
            uri: 'oasis://catalog',
            name: 'Oasis Store Full Catalog (AR/EN)',
            mimeType: 'application/json',
          },
          {
            uri: 'oasis://gateways',
            name: 'Oasis Active Payment Gateways',
            mimeType: 'application/json',
          },
        ],
      },
    };
  }

  if (method === 'resources/read') {
    const uri = params.uri;
    if (uri === 'oasis://catalog') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(store.products, null, 2) }],
        },
      };
    }
    if (uri === 'oasis://gateways') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(store.settings.gateways, null, 2) }],
        },
      };
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32602, message: `Unknown resource URI: ${uri}` },
    };
  }

  if (method === 'tools/call') {
    try {
      const data = executeMcpTool(params.name, params.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
          isError: false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: err.message }) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

function buildOpenApiSchema(siteUrl, store) {
  return {
    openapi: '3.1.0',
    info: {
      title: `${store.settings.storeName} Store API (ChatGPT & Gemini Actions)`,
      version: '1.0.0',
      description: 'International digital products & services store API with multi-gateway checkout (Stripe, PayPal, Crypto, Bank Wire, Wise/Payoneer, Paddle).',
    },
    servers: [{ url: siteUrl }],
    paths: {
      '/api/products': {
        get: {
          operationId: 'listProducts',
          summary: 'List all Oasis digital products and services',
          responses: { '200': { description: 'Product catalog array' } },
        },
      },
      '/api/store': {
        get: {
          operationId: 'getStoreOverview',
          summary: 'Get store settings, active payment gateways, and KPIs',
          responses: { '200': { description: 'Store overview JSON' } },
        },
      },
      '/api/orders': {
        post: {
          operationId: 'createOrder',
          summary: 'Create a new digital order using Stripe, PayPal, Crypto, Bank Wire, Wise, or Paddle',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['customerName', 'customerEmail', 'paymentMethod', 'items'],
                  properties: {
                    customerName: { type: 'string' },
                    customerEmail: { type: 'string' },
                    currency: { type: 'string', enum: ['USD', 'EUR', 'GBP'] },
                    paymentMethod: { type: 'string', enum: ['stripe', 'paypal', 'crypto', 'bank_wire', 'wise_payoneer', 'paddle_mor'] },
                    promoCode: { type: 'string' },
                    items: {
                      type: 'array',
                      items: {
                        type: 'object',
                        properties: { id: { type: 'string' }, qty: { type: 'number' } },
                        required: ['id'],
                      },
                    },
                  },
                },
              },
            },
          },
          responses: { '201': { description: 'Order created with license key' } },
        },
      },
    },
  };
}

function serveStatic(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon',
  };
  if (!fs.existsSync(filePath)) return false;
  const content = fs.readFileSync(filePath);
  sendText(res, 200, mimeTypes[ext] || 'application/octet-stream', content);
  return true;
}

function verifyMcpAuth(req, store) {
  const configuredKey = getEnvOrSetting('MCP_API_KEY', '');
  if (!configuredKey) return true; // Open sandbox mode when MCP_API_KEY env var is not set
  const auth = req.headers.authorization || '';
  const altKey = req.headers['x-mcp-api-key'] || '';
  return auth === `Bearer ${configuredKey}` || altKey === configuredKey;
}

const server = http.createServer(async (req, res) => {
  setCorsHeaders(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  try {
    // Health check
    if (pathname === '/api/health' && req.method === 'GET') {
      const store = loadStore();
      return sendJson(res, 200, { ok: true, service: 'oasis-store', mcp: store.settings.mcp.enabled, domain: store.settings.domain });
    }

    // OpenAPI 3.1 schema for ChatGPT Actions / Gemini Extensions
    if (pathname === '/api/openapi.json' && req.method === 'GET') {
      const store = loadStore();
      return sendJson(res, 200, buildOpenApiSchema(getSiteUrl(req, store), store));
    }

    // MCP Info metadata
    if (pathname === '/api/mcp' && req.method === 'GET') {
      const store = loadStore();
      const siteUrl = getSiteUrl(req, store);
      return sendJson(res, 200, {
        name: store.settings.mcp.serverName,
        brand: `${store.settings.storeName} (${store.settings.storeNameAr})`,
        protocolVersion: store.settings.mcp.protocolVersion,
        transports: {
          streamableHttp: `${siteUrl}/api/mcp`,
          sse: `${siteUrl}/api/mcp/sse`,
          openApi: `${siteUrl}/api/openapi.json`,
        },
        tools: MCP_TOOLS.map((t) => ({ name: t.name, description: t.description })),
      });
    }

    // MCP Streamable HTTP JSON-RPC 2.0 endpoint
    if (pathname === '/api/mcp' && req.method === 'POST') {
      const store = loadStore();
      if (!store.settings.mcp.enabled) {
        return sendJson(res, 503, { error: 'MCP server is currently disabled by store admin.' });
      }
      if (!verifyMcpAuth(req, store)) {
        return sendJson(res, 401, { error: 'Unauthorized: invalid MCP Bearer token.' });
      }
      const body = await readBody(req);
      if (Array.isArray(body)) {
        const responses = body.map((msg) => handleJsonRpc(msg, store)).filter(Boolean);
        return sendJson(res, 200, responses);
      }
      const response = handleJsonRpc(body, store);
      if (!response) {
        res.writeHead(202);
        res.end();
        return;
      }
      return sendJson(res, 200, response);
    }

    // MCP Legacy SSE transport
    if (pathname === '/api/mcp/sse' && req.method === 'GET') {
      const sessionId = crypto.randomBytes(12).toString('hex');
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(`event: endpoint\ndata: /api/mcp/messages?sessionId=${sessionId}\n\n`);
      sseSessions.set(sessionId, res);
      req.on('close', () => sseSessions.delete(sessionId));
      return;
    }

    if (pathname === '/api/mcp/messages' && req.method === 'POST') {
      const store = loadStore();
      const sessionId = reqUrl.searchParams.get('sessionId');
      const body = await readBody(req);
      const response = handleJsonRpc(body, store);
      const sseRes = sessionId && sseSessions.get(sessionId);
      if (sseRes && response) {
        sseRes.write(`event: message\ndata: ${JSON.stringify(response)}\n\n`);
      }
      return sendJson(res, 202, response || { ok: true });
    }

    // Store bootstrap data
    if (pathname === '/api/store' && req.method === 'GET') {
      const store = loadStore();
      return sendJson(res, 200, {
        settings: store.settings,
        products: store.products,
        orders: store.orders,
        stats: computeStats(store),
        siteUrl: getSiteUrl(req, store),
      });
    }

    // Products CRUD
    if (pathname === '/api/products' && req.method === 'GET') {
      const store = loadStore();
      return sendJson(res, 200, { products: store.products });
    }

    if (pathname === '/api/products' && req.method === 'POST') {
      const store = loadStore();
      const body = await readBody(req);
      const id = 'prod-' + crypto.randomBytes(4).toString('hex');
      const product = {
        id,
        sku: body.sku || 'OAS-' + Math.floor(100 + Math.random() * 899),
        category: body.category || 'digital',
        type: body.type || 'digital',
        priceUsd: Math.max(1, Number(body.priceUsd || 49)),
        originalPriceUsd: Number(body.originalPriceUsd || Math.round(Number(body.priceUsd || 49) * 1.3)),
        featured: Boolean(body.featured),
        rating: 5.0,
        salesCount: 0,
        icon: body.icon || '✨',
        titleEn: body.titleEn || 'New Digital Product',
        titleAr: body.titleAr || 'منتج رقمي جديد',
        descEn: body.descEn || 'International digital product delivered instantly.',
        descAr: body.descAr || 'منتج رقمي عالمي بتسليم فوري.',
        deliveryEn: body.deliveryEn || 'Instant Download',
        deliveryAr: body.deliveryAr || 'تحميل فوري',
        featuresEn: Array.isArray(body.featuresEn) ? body.featuresEn : ['Instant global access', 'Commercial license'],
        featuresAr: Array.isArray(body.featuresAr) ? body.featuresAr : ['وصول فوري عالمي', 'رخصة استخدام تجاري'],
        downloadUrl: body.downloadUrl || `https://${store.settings.domain}/vault/${id}`,
      };
      store.products.unshift(product);
      saveStore(store);
      return sendJson(res, 201, { product });
    }

    if (pathname.startsWith('/api/products/') && req.method === 'DELETE') {
      const id = pathname.split('/').pop();
      const store = loadStore();
      store.products = store.products.filter((p) => p.id !== id);
      saveStore(store);
      return sendJson(res, 200, { ok: true });
    }

    // Orders CRUD
    if (pathname === '/api/orders' && req.method === 'GET') {
      const store = loadStore();
      return sendJson(res, 200, { orders: store.orders });
    }

    if (pathname === '/api/orders' && req.method === 'POST') {
      const store = loadStore();
      const body = await readBody(req);
      const { order, gateway } = createOrderRecord(store, body);
      return sendJson(res, 201, { order, gateway });
    }

    if (pathname.startsWith('/api/orders/') && req.method === 'PATCH') {
      const id = pathname.split('/').pop();
      const body = await readBody(req);
      const store = loadStore();
      const order = store.orders.find((o) => o.id === id);
      if (!order) return sendJson(res, 404, { error: 'Order not found' });
      if (body.status) order.status = body.status;
      saveStore(store);
      return sendJson(res, 200, { order });
    }

    // Settings update (domain, gateway toggles, MCP key rotation)
    if (pathname === '/api/settings' && req.method === 'PATCH') {
      const body = await readBody(req);
      const store = loadStore();
      if (body.domain) {
        const clean = String(body.domain).replace(/^https?:\/\//, '').replace(/\/$/, '').trim();
        store.settings.domain = clean;
        store.settings.siteUrl = `https://${clean}`;
      }
      if (body.toggleGatewayId) {
        const gw = store.settings.gateways.find((g) => g.id === body.toggleGatewayId);
        if (gw) gw.enabled = !gw.enabled;
      }
      if (body.rotateMcpKey) {
        store.settings.mcp.apiKey = 'oasis_mcp_' + crypto.randomBytes(8).toString('hex');
      }
      if (typeof body.mcpEnabled === 'boolean') {
        store.settings.mcp.enabled = body.mcpEnabled;
      }
      saveStore(store);
      return sendJson(res, 200, { settings: store.settings, stats: computeStats(store) });
    }

    // Static assets & downloadable digital products
    if (pathname === '/logo-oasis.svg' || pathname === '/manifest.json' || pathname === '/sw.js') {
      if (serveStatic(res, path.join(PUBLIC_DIR, pathname.slice(1)))) return;
    }
    if (pathname.startsWith('/vault/')) {
      const safeName = path.basename(pathname);
      if (serveStatic(res, path.join(PUBLIC_DIR, 'vault', safeName))) return;
    }

    // Default SPA fallback -> public/index.html
    if (serveStatic(res, path.join(PUBLIC_DIR, 'index.html'))) return;

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, 500, { error: err.message || 'Internal server error' });
  }
});

server.listen(PORT, () => {
  console.log(`\n🌴 Oasis Store (الواحة) is running at http://localhost:${PORT}`);
  console.log(`🔌 MCP Endpoint (HTTP): http://localhost:${PORT}/api/mcp`);
  console.log(`📡 MCP Endpoint (SSE):  http://localhost:${PORT}/api/mcp/sse`);
  console.log(`📘 OpenAPI Schema:      http://localhost:${PORT}/api/openapi.json\n`);
});
