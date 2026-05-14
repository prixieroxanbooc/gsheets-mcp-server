import express from 'express';
import { Firestore } from '@google-cloud/firestore';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { google } from 'googleapis';
import { z } from 'zod';

const {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GCP_PROJECT_ID = 'your-gcp-project-id',
  SERVICE_URL = '',
  ADMIN_KEY,
  PORT = '8080',
} = process.env;

const CALLBACK_URL = `${SERVICE_URL}/auth/callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/userinfo.email',
];

const FIRESTORE_COLLECTION = 'gsheets_users';

const db = new Firestore({ projectId: GCP_PROJECT_ID });

// ── Token storage (Firestore) ─────────────────────────────────────────────

async function getTokens(userToken) {
  const snap = await db.collection(FIRESTORE_COLLECTION).doc(userToken).get();
  return snap.exists ? snap.data() : null;
}

async function saveTokens(userToken, tokens) {
  await db.collection(FIRESTORE_COLLECTION).doc(userToken).set({
    refreshToken: tokens.refresh_token,
    updatedAt: new Date().toISOString(),
  }, { merge: true });
}

function makeOAuthClient() {
  return new google.auth.OAuth2(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, CALLBACK_URL);
}

async function getAuthClient(userToken) {
  const stored = await getTokens(userToken);
  if (!stored?.refreshToken) return null;
  const client = makeOAuthClient();
  client.setCredentials({ refresh_token: stored.refreshToken });
  return client;
}

function authUrl(userToken) {
  return makeOAuthClient().generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    state: userToken,
    scope: SCOPES,
    login_hint: userToken,
  });
}

function notAuthenticatedResponse(userToken) {
  const url = `${SERVICE_URL}/auth/start?userToken=${encodeURIComponent(userToken)}`;
  return {
    content: [{
      type: 'text',
      text: `🔐 You need to authorize first. Click this link to connect your Google account:\n\n${url}\n\nAfter authenticating, try again.`,
    }],
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function extractSpreadsheetId(input) {
  if (!input.includes('/')) return input;
  return input.match(/\/d\/([a-zA-Z0-9_-]+)/)?.[1] ?? input;
}

// ── MCP Server factory ────────────────────────────────────────────────────

function buildMcpServer(userToken) {
  const server = new McpServer({ name: 'gsheets-mcp', version: '1.0.0' });

  async function getApis() {
    const auth = await getAuthClient(userToken);
    if (!auth) return null;
    return {
      sheets: google.sheets({ version: 'v4', auth }),
      drive: google.drive({ version: 'v3', auth }),
    };
  }

  // ── Spreadsheet operations ─────────────────────────────────────────────

  server.tool('create_spreadsheet',
    'Create a new Google Sheets spreadsheet.',
    { title: z.string().describe('Title of the new spreadsheet.') },
    async ({ title }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const { data } = await apis.sheets.spreadsheets.create({
        requestBody: { properties: { title } },
      });
      return { content: [{ type: 'text', text: JSON.stringify({ spreadsheetId: data.spreadsheetId, title: data.properties.title, url: data.spreadsheetUrl }) }] };
    });

  server.tool('get_spreadsheet',
    'Get metadata about a spreadsheet (title, sheets/tabs, locale, etc.).',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or full URL.'),
    },
    async ({ spreadsheetId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.get({
        spreadsheetId: id,
        fields: 'spreadsheetId,properties,sheets(properties),spreadsheetUrl',
      });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    });

  // ── Sheet (tab) management ─────────────────────────────────────────────

  server.tool('add_sheet',
    'Add a new sheet (tab) to a spreadsheet.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      title: z.string().describe('Name of the new sheet/tab.'),
      rowCount: z.number().int().optional().describe('Number of rows (default: 1000).'),
      columnCount: z.number().int().optional().describe('Number of columns (default: 26).'),
    },
    async ({ spreadsheetId, title, rowCount, columnCount }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.batchUpdate({
        spreadsheetId: id,
        requestBody: {
          requests: [{
            addSheet: {
              properties: {
                title,
                ...(rowCount ? { gridProperties: { rowCount, columnCount: columnCount ?? 26 } } : {}),
              },
            },
          }],
        },
      });
      const reply = data.replies?.[0]?.addSheet?.properties;
      return { content: [{ type: 'text', text: JSON.stringify(reply) }] };
    });

  server.tool('delete_sheet',
    'Delete a sheet (tab) from a spreadsheet by sheet ID.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      sheetId: z.number().int().describe('The numeric sheet ID (from get_spreadsheet).'),
    },
    async ({ spreadsheetId, sheetId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      await apis.sheets.spreadsheets.batchUpdate({
        spreadsheetId: id,
        requestBody: { requests: [{ deleteSheet: { sheetId } }] },
      });
      return { content: [{ type: 'text', text: `Sheet ${sheetId} deleted.` }] };
    });

  server.tool('rename_sheet',
    'Rename a sheet (tab) in a spreadsheet.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      sheetId: z.number().int().describe('The numeric sheet ID.'),
      newTitle: z.string().describe('New name for the sheet.'),
    },
    async ({ spreadsheetId, sheetId, newTitle }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      await apis.sheets.spreadsheets.batchUpdate({
        spreadsheetId: id,
        requestBody: {
          requests: [{
            updateSheetProperties: {
              properties: { sheetId, title: newTitle },
              fields: 'title',
            },
          }],
        },
      });
      return { content: [{ type: 'text', text: `Sheet renamed to "${newTitle}".` }] };
    });

  // ── Read / write values ────────────────────────────────────────────────

  server.tool('read_range',
    'Read values from a range in a spreadsheet. Use A1 notation (e.g. "Sheet1!A1:D10", "A1:Z").',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      range: z.string().describe('A1 notation range (e.g. "Sheet1!A1:D10").'),
      valueRenderOption: z.enum(['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA']).optional().default('FORMATTED_VALUE'),
    },
    async ({ spreadsheetId, range, valueRenderOption }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.values.get({
        spreadsheetId: id,
        range,
        valueRenderOption,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ range: data.range, values: data.values ?? [], majorDimension: data.majorDimension }) }] };
    });

  server.tool('read_multiple_ranges',
    'Read values from multiple ranges in one call.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      ranges: z.array(z.string()).describe('Array of A1 notation ranges.'),
      valueRenderOption: z.enum(['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA']).optional().default('FORMATTED_VALUE'),
    },
    async ({ spreadsheetId, ranges, valueRenderOption }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.values.batchGet({
        spreadsheetId: id,
        ranges,
        valueRenderOption,
      });
      const result = (data.valueRanges ?? []).map(vr => ({
        range: vr.range,
        values: vr.values ?? [],
      }));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    });

  server.tool('write_range',
    'Write values to a range in a spreadsheet. Provide values as a 2D array (rows × columns).',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      range: z.string().describe('A1 notation range (e.g. "Sheet1!A1").'),
      values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).describe('2D array of values — each inner array is a row.'),
      valueInputOption: z.enum(['RAW', 'USER_ENTERED']).optional().default('USER_ENTERED'),
    },
    async ({ spreadsheetId, range, values, valueInputOption }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.values.update({
        spreadsheetId: id,
        range,
        valueInputOption,
        requestBody: { values },
      });
      return { content: [{ type: 'text', text: JSON.stringify({ updatedRange: data.updatedRange, updatedRows: data.updatedRows, updatedColumns: data.updatedColumns, updatedCells: data.updatedCells }) }] };
    });

  server.tool('append_rows',
    'Append rows to the end of a sheet. Values are added after the last row with data.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      range: z.string().describe('A1 notation of the table to append to (e.g. "Sheet1!A:E").'),
      values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).describe('2D array of rows to append.'),
      valueInputOption: z.enum(['RAW', 'USER_ENTERED']).optional().default('USER_ENTERED'),
    },
    async ({ spreadsheetId, range, values, valueInputOption }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.values.append({
        spreadsheetId: id,
        range,
        valueInputOption,
        insertDataOption: 'INSERT_ROWS',
        requestBody: { values },
      });
      return { content: [{ type: 'text', text: JSON.stringify({ tableRange: data.tableRange, updatedRange: data.updates?.updatedRange, updatedRows: data.updates?.updatedRows, updatedCells: data.updates?.updatedCells }) }] };
    });

  server.tool('clear_range',
    'Clear all values in a range (keeps formatting).',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      range: z.string().describe('A1 notation range to clear.'),
    },
    async ({ spreadsheetId, range }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.values.clear({
        spreadsheetId: id,
        range,
      });
      return { content: [{ type: 'text', text: `Cleared: ${data.clearedRange}` }] };
    });

  // ── Batch update (formatting, merges, etc.) ────────────────────────────

  server.tool('batch_update',
    'Apply a batch of updates to a spreadsheet (formatting, merging cells, sorting, adding charts, etc.). See the Google Sheets API batchUpdate reference for request structure.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
      requests: z.array(z.object({}).passthrough()).describe('Array of Sheets API request objects.'),
    },
    async ({ spreadsheetId, requests }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const { data } = await apis.sheets.spreadsheets.batchUpdate({
        spreadsheetId: id,
        requestBody: { requests },
      });
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
    });

  // ── Search / list spreadsheets via Drive ───────────────────────────────

  server.tool('list_spreadsheets',
    "List the user's Google Sheets spreadsheets. scope='mine' (default), 'sharedWithMe', or 'all'.",
    {
      maxResults: z.number().int().min(1).max(50).optional().default(10),
      scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine'),
    },
    async ({ maxResults, scope }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      let q = "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false";
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({
        q,
        pageSize: maxResults,
        fields: 'files(id,name,modifiedTime,webViewLink,owners)',
        orderBy: 'modifiedTime desc',
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope === 'all',
        corpora: scope === 'all' ? 'allDrives' : 'user',
      });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });

  server.tool('search_spreadsheets',
    "Search Google Sheets by keyword.",
    {
      query: z.string(),
      scope: z.enum(['mine', 'sharedWithMe', 'all']).optional().default('mine'),
    },
    async ({ query, scope }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const safe = query.replace(/'/g, "\\'");
      let q = `mimeType='application/vnd.google-apps.spreadsheet' and trashed=false and fullText contains '${safe}'`;
      if (scope === 'mine') q += " and 'me' in owners";
      else if (scope === 'sharedWithMe') q += ' and sharedWithMe=true';
      const { data } = await apis.drive.files.list({
        q,
        pageSize: 10,
        fields: 'files(id,name,modifiedTime,webViewLink,owners)',
        supportsAllDrives: true,
        includeItemsFromAllDrives: scope === 'all',
        corpora: scope === 'all' ? 'allDrives' : 'user',
      });
      return { content: [{ type: 'text', text: JSON.stringify(data.files, null, 2) }] };
    });

  // ── Copy / delete spreadsheet via Drive ────────────────────────────────

  server.tool('copy_spreadsheet',
    'Create a copy of a spreadsheet.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL to copy.'),
      newTitle: z.string().optional().describe('Title for the copy.'),
    },
    async ({ spreadsheetId, newTitle }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      const requestBody = {};
      if (newTitle) requestBody.name = newTitle;
      const { data } = await apis.drive.files.copy({
        fileId: id,
        requestBody,
        fields: 'id,name,webViewLink',
        supportsAllDrives: true,
      });
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    });

  server.tool('delete_spreadsheet',
    'Move a spreadsheet to trash.',
    {
      spreadsheetId: z.string().describe('Spreadsheet ID or URL.'),
    },
    async ({ spreadsheetId }) => {
      const apis = await getApis();
      if (!apis) return notAuthenticatedResponse(userToken);
      const id = extractSpreadsheetId(spreadsheetId);
      await apis.drive.files.update({ fileId: id, requestBody: { trashed: true }, supportsAllDrives: true });
      return { content: [{ type: 'text', text: `Moved to trash: ${id}` }] };
    });

  return server;
}

// ── Express app ───────────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, x-admin-key, Authorization, mcp-session-id');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ── Auth endpoints ────────────────────────────────────────────────────────

app.get('/auth', (_req, res) => {
  res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Google Sheets MCP — Sign In</title>
<style>
  body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f5f5f5}
  .card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:400px;width:100%;text-align:center}
  h1{margin:0 0 .5rem;font-size:1.4rem}
  p{color:#555;font-size:.95rem;margin:0 0 1.5rem}
  input{width:100%;padding:.7rem;font-size:1rem;border:1px solid #ccc;border-radius:8px;box-sizing:border-box;margin-bottom:1rem}
  button{width:100%;padding:.75rem;font-size:1rem;background:#0f9d58;color:#fff;border:none;border-radius:8px;cursor:pointer}
  button:hover{background:#0b8043}
</style></head><body>
<div class="card">
  <h1>Google Sheets MCP</h1>
  <p>Enter your email to authorize access.</p>
  <form onsubmit="event.preventDefault(); const e=document.getElementById('email').value.trim(); if(e) window.location.href='/auth/start?userToken='+encodeURIComponent(e);">
    <input id="email" type="email" placeholder="you@example.com" required>
    <button type="submit">Authorize with Google</button>
  </form>
</div>
</body></html>`);
});

app.get('/auth/start', (req, res) => {
  const userToken = req.query.userToken;
  if (!userToken) return res.status(400).send('Missing userToken parameter.');
  res.redirect(authUrl(userToken));
});

app.get('/auth/callback', async (req, res) => {
  const { code, state: userToken, error: oauthError } = req.query;

  if (oauthError) {
    const hint = oauthError === 'access_denied'
      ? ' Most likely cause: the Google OAuth app is still in Testing mode and your account has not been added as a test user.'
      : '';
    return res.status(400).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization Error</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#0f9d58;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#0b8043}</style></head><body>
<div class="card"><h1>Authorization Failed</h1><div class="reason">Google OAuth error: "${oauthError}".${hint}</div><a href="/auth">Try Again</a></div></body></html>`);
  }

  if (!code || !userToken) return res.status(400).send('Missing code or state.');
  try {
    const client = makeOAuthClient();
    const { tokens } = await client.getToken(code);

    // Verify the Google account email matches the claimed userToken
    client.setCredentials(tokens);
    const oauth2 = google.oauth2({ version: 'v2', auth: client });
    const { data: profile } = await oauth2.userinfo.get();
    const googleEmail = profile.email?.toLowerCase();
    const claimedEmail = userToken.toLowerCase();

    if (googleEmail !== claimedEmail) {
      return res.status(403).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Email Mismatch</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#0f9d58;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#0b8043}</style></head><body>
<div class="card"><h1>Email Mismatch</h1><div class="reason">You logged in as <strong>${googleEmail}</strong> but your API key is <strong>${claimedEmail}</strong>. You can only authorize your own email.</div><a href="/auth">Try Again</a></div></body></html>`);
    }

    await saveTokens(userToken, tokens);
    res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorized!</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#f0fdf4}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:400px;width:100%;text-align:center}h1{color:#0f9d58;margin:0 0 1rem;font-size:1.4rem}p{color:#555;font-size:.95rem;line-height:1.5;margin:0}</style></head><body>
<div class="card"><h1>Google Sheets Connected!</h1><p>You can now close this tab.</p></div></body></html>`);
  } catch (err) {
    res.status(500).send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorization Error</title>
<style>body{font-family:system-ui,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0;background:#fef2f2}.card{background:#fff;padding:2.5rem;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:480px;width:100%;text-align:center}h1{color:#dc2626;margin:0 0 1rem;font-size:1.4rem}.reason{background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:.75rem 1rem;color:#b91c1c;font-size:.9rem;margin-bottom:1.5rem;word-break:break-word}a{display:inline-block;padding:.75rem 1.5rem;background:#0f9d58;color:#fff;text-decoration:none;border-radius:8px;font-size:1rem}a:hover{background:#0b8043}</style></head><body>
<div class="card"><h1>Authorization Failed</h1><div class="reason">${err.message.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div><a href="/auth">Try Again</a></div></body></html>`);
  }
});

// ── Admin endpoints ──────────────────────────────────────────────────────

app.get('/admin/users', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  const snap = await db.collection(FIRESTORE_COLLECTION).get();
  const users = snap.docs.map(d => ({ userToken: d.id, updatedAt: d.data().updatedAt }));
  res.json(users);
});

app.delete('/admin/users/:email', async (req, res) => {
  if (req.headers['x-admin-key'] !== ADMIN_KEY) return res.status(401).json({ error: 'Unauthorized' });
  await db.collection(FIRESTORE_COLLECTION).doc(req.params.email).delete();
  res.json({ deleted: req.params.email });
});

app.get('/health', (_, res) => res.json({ status: 'ok', version: '1.0.0', service: 'gsheets-mcp' }));

// ── MCP transport ────────────────────────────────────────────────────────

function extractUserToken(req) {
  return req.headers['x-api-key']
    ?? req.headers['authorization']?.replace('Bearer ', '')
    ?? req.query.apiKey
    ?? null;
}

app.all('/mcp', async (req, res) => {
  const userToken = extractUserToken(req);
  if (!userToken) {
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'x-api-key header (user email) required' },
      id: null,
    });
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await buildMcpServer(userToken).connect(transport);
  await transport.handleRequest(req, res, req.body);
});

// SSE fallback
const sseTransports = {};
app.get('/sse', async (req, res) => {
  const userToken = extractUserToken(req);
  if (!userToken) return res.status(401).json({ error: 'x-api-key header (user email) required' });
  const transport = new SSEServerTransport('/messages', res);
  sseTransports[transport.sessionId] = { transport, userToken };
  res.on('close', () => delete sseTransports[transport.sessionId]);
  await buildMcpServer(userToken).connect(transport);
});
app.post('/messages', async (req, res) => {
  const entry = sseTransports[req.query.sessionId];
  if (!entry) return res.status(404).json({ error: 'Session not found' });
  await entry.transport.handlePostMessage(req, res);
});

app.listen(Number(PORT), () => console.log(`gsheets-mcp v1.0.0 on :${PORT}`));
