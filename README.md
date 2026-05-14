# Google Sheets MCP Server

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that provides AI assistants with full access to the Google Sheets API. Deployed on Google Cloud Run with per-user OAuth 2.0 authentication, so each user works with their own Google Drive spreadsheets.

## What is MCP?

The Model Context Protocol is an open standard that lets AI applications (Claude, ChatGPT, Gemini, etc.) call external tools through a unified interface. This server exposes Google Sheets operations as MCP tools that any compatible AI client can invoke.

## Features

- **Per-user OAuth 2.0** -- each user authenticates with their own Google account
- **15 tools** covering spreadsheet CRUD, cell read/write, formatting, and search
- **Streamable HTTP + SSE transports** -- works with modern and legacy MCP clients
- **Firestore token storage** -- refresh tokens stored securely per user
- **Email verification** -- OAuth callback verifies the Google account matches the claimed identity
- **Admin API** -- list and revoke user authorizations

## Available Tools (15)

| Category | Tool | Description |
|----------|------|-------------|
| **Spreadsheet ops** | `create_spreadsheet` | Create a new spreadsheet |
| | `get_spreadsheet` | Get metadata (title, sheets/tabs, locale) |
| | `copy_spreadsheet` | Duplicate a spreadsheet |
| | `delete_spreadsheet` | Move a spreadsheet to trash |
| **Tab management** | `add_sheet` | Add a new sheet/tab |
| | `delete_sheet` | Delete a sheet/tab by ID |
| | `rename_sheet` | Rename a sheet/tab |
| **Read/Write** | `read_range` | Read values from a range (A1 notation) |
| | `read_multiple_ranges` | Read multiple ranges in one call |
| | `write_range` | Write values to a range (2D array) |
| | `append_rows` | Append rows after the last row with data |
| | `clear_range` | Clear values in a range (keeps formatting) |
| **Batch** | `batch_update` | Apply formatting, merges, sorting, charts, etc. |
| **Search** | `list_spreadsheets` | List spreadsheets (mine / sharedWithMe / all) |
| | `search_spreadsheets` | Full-text search spreadsheets |

## Tech Stack

- **Runtime:** Node.js 20
- **Framework:** Express.js
- **MCP SDK:** `@modelcontextprotocol/sdk`
- **Google APIs:** `googleapis` (Sheets v4, Drive v3)
- **Token storage:** Google Cloud Firestore
- **Schema validation:** Zod
- **Deployment:** Docker on Google Cloud Run

## Architecture

```mermaid
graph LR
    A[AI Client<br/>Claude / ChatGPT / Gemini] -->|HTTP + x-api-key| B[Cloud Run<br/>gsheets-mcp]
    B -->|OAuth tokens| C[Firestore<br/>gsheets_users]
    B -->|Sheets v4 / Drive v3| D[Google Sheets API]
```

## Setup

### Prerequisites

- Node.js >= 20
- A Google Cloud Platform project with the following APIs enabled:
  - Google Sheets API
  - Google Drive API
  - Cloud Firestore
- OAuth 2.0 Web Client credentials (GCP Console > APIs & Services > Credentials)

### Local Development

```bash
git clone https://github.com/your-username/gsheets-mcp-server.git
cd gsheets-mcp-server
npm install
```

Copy the example environment file and fill in your values:

```bash
cp .env.example .env
```

Start the server:

```bash
npm start
```

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `GOOGLE_CLIENT_ID` | Yes | OAuth 2.0 client ID from GCP Console |
| `GOOGLE_CLIENT_SECRET` | Yes | OAuth 2.0 client secret from GCP Console |
| `GCP_PROJECT_ID` | Yes | GCP project ID (used for Firestore) |
| `SERVICE_URL` | Yes | Public URL of this service (e.g. `https://your-service-url.a.run.app`) |
| `ADMIN_KEY` | Yes | Secret key for admin endpoints |
| `PORT` | No | Server port (default: `8080`) |

## Deployment (Google Cloud Run)

### 1. Create OAuth Web Client

In GCP Console > APIs & Services > Credentials, create an OAuth 2.0 Client ID (Web application). Leave the redirect URI blank for now.

### 2. First Deploy

```bash
gcloud run deploy gsheets-mcp \
  --source . \
  --region asia-southeast1 \
  --allow-unauthenticated \
  --project your-gcp-project-id \
  --set-env-vars="GOOGLE_CLIENT_ID=<CLIENT_ID>,GOOGLE_CLIENT_SECRET=<CLIENT_SECRET>,SERVICE_URL=https://placeholder,GCP_PROJECT_ID=your-gcp-project-id,ADMIN_KEY=<ADMIN_KEY>"
```

### 3. Add Redirect URI

Copy the service URL from the deploy output, then add the callback URI to your OAuth client:

```
https://<service-url>/auth/callback
```

### 4. Re-deploy with Real SERVICE_URL

```bash
gcloud run deploy gsheets-mcp \
  --source . \
  --region asia-southeast1 \
  --allow-unauthenticated \
  --project your-gcp-project-id \
  --update-env-vars="SERVICE_URL=https://<real-service-url>"
```

## Usage

### Connecting an MCP Client

Configure your MCP client with:

| Field | Value |
|-------|-------|
| MCP URL | `https://<your-service-url>/mcp` |
| Authentication | API Key |
| Header Name | `x-api-key` |
| Header Value | User's email address |

The first time a user calls a tool, they will be prompted to authorize via Google OAuth. After authorization, all subsequent calls use the stored refresh token.

### Admin Endpoints

- `GET /admin/users` -- list registered users (requires `x-admin-key` header)
- `DELETE /admin/users/:email` -- revoke a user's token (requires `x-admin-key` header)

### Health Check

```
GET /health
```

## Project Structure

| File | Purpose |
|------|---------|
| `server.js` | MCP server with all 15 Sheets/Drive tools |
| `package.json` | Node.js dependencies and scripts |
| `Dockerfile` | Container image for Cloud Run |
| `.env.example` | Template for environment variables |

## License

MIT License. See [LICENSE](LICENSE) for details.
