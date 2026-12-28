# Oasis (الواحة) — International Digital Products & Services Store

**Suggested Domain:** `https://oasisdigital.store` *(configurable inside the Admin Dashboard or `.env`)*

A complete, bilingual (**Arabic RTL / English LTR**) international store built for **digital products and services** with **multi-gateway payment support** (Stripe, PayPal, Crypto, Bank Wire SWIFT/SEPA, Wise/Payoneer, Paddle/Lemon Squeezy) and a **built-in Model Context Protocol (MCP) server** ready to connect directly to **Google Gemini**, **Claude**, and **ChatGPT**.

## Quick Start

```bash
cd oasis-store
cp .env.example .env
npm start
```

Open `http://localhost:3000` in your browser.

No `npm install` is required — `server.js` runs on pure Node.js 18+ with zero external dependencies!

## Live AI / MCP Endpoints

Once deployed to your domain (e.g. `https://oasisdigital.store`):

| Transport | URL | Best For |
| --- | --- | --- |
| **Streamable HTTP (JSON-RPC 2.0)** | `https://oasisdigital.store/api/mcp` | Google Gemini, Claude Remote MCP, ChatGPT MCP |
| **SSE Transport (Legacy)** | `https://oasisdigital.store/api/mcp/sse` | Clients requiring Server-Sent Events |
| **OpenAPI 3.1 Schema** | `https://oasisdigital.store/api/openapi.json` | ChatGPT Custom GPT Actions / REST tools |

### Available MCP Tools
- `list_products` — Browse catalog by category or type
- `get_product` — Full bilingual details & delivery info
- `search_catalog` — Search in English or Arabic
- `list_payment_methods` — Active international payment gateways
- `create_order` — Place an order & receive license key
- `get_order_status` — Track order status by Order ID (`OAS-XXXXX`)
- `get_store_stats` — Live revenue, orders, products & MCP KPIs

### Connect to Google Gemini / Antigravity (`mcp_config.json`)
```json
{
  "mcpServers": {
    "oasis-store": {
      "url": "https://oasisdigital.store/api/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_API_KEY"
      }
    }
  }
}
```

### Connect to Claude Desktop (`claude_desktop_config.json`)
```json
{
  "mcpServers": {
    "oasis-store": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://oasisdigital.store/api/mcp",
        "--header",
        "Authorization: Bearer YOUR_MCP_API_KEY"
      ]
    }
  }
}
```

### Connect to ChatGPT
1. **Remote MCP Connector:** Use `https://oasisdigital.store/api/mcp` with Bearer token.
2. **Custom GPT Actions:** Import `https://oasisdigital.store/api/openapi.json`.

## Payment Gateways Supported (International Only)
1. **Stripe** — Visa, Mastercard, Amex, Apple Pay, Google Pay
2. **PayPal** — Balance, Express Checkout & Buyer Protection
3. **Cryptocurrency** — USDT (TRC20/ERC20), BTC, ETH, USDC (NOWPayments / Coinbase Commerce / direct wallets)
4. **International Bank Wire** — SWIFT / SEPA / IBAN
5. **Wise / Payoneer Business** — Multi-currency cross-border transfers
6. **Paddle / Lemon Squeezy** — Merchant of Record (global VAT/Tax compliance)

> **Security Note:** Never commit `.env` or live payment secrets (`STRIPE_SECRET_KEY`, `PAYPAL_CLIENT_SECRET`, etc.) to Git. Add them in your hosting provider's environment variables dashboard (Railway, Render, Fly.io, DigitalOcean, etc.).
