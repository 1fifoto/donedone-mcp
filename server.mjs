import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const execFileAsync = promisify(execFile);
const configUrl = new URL('./donedone.local.json', import.meta.url);
const baseUrl = 'https://utcle.mydonedone.com/issuetracker/api/v2/';
const pageSize = 50;
const maxOffset = 2_147_483_647;
const projectId = z.string()
  .regex(/^[1-9][0-9]{0,9}$/u)
  .refine(id => Number(id) <= maxOffset);
const taskId = z.string()
  .regex(/^[1-9][0-9]{0,18}$/u)
  .refine(id => id.length < 19 || id <= '9223372036854775807',
    'Expected a positive signed 64-bit integer as a decimal string.');
const configSchema = z.strictObject({
  project_id: projectId,
  username: z.string().trim().min(1).regex(/^[^:\r\n]+$/u),
});

async function loadConfig() {
  let config;
  try {
    config = JSON.parse(await readFile(configUrl, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('Create donedone.local.json from donedone.example.json.');
    }
    throw new Error('Could not read donedone.local.json as JSON.');
  }

  const result = configSchema.safeParse(config);
  if (!result.success) {
    throw new Error('Set project_id as a decimal string and username as your DoneDone Classic sign-in username in donedone.local.json. See donedone.example.json.');
  }
  return result.data;
}

async function loadApiKey() {
  let apiKey;
  try {
    const { stdout } = await execFileAsync('/usr/bin/security', [
      'find-generic-password', '-s', 'DoneDone MCP', '-a', 'donedone-mcp', '-w',
    ]);
    apiKey = stdout.replace(/\r?\n$/u, '');
  } catch {
    // The subprocess error can contain captured output.
  }

  if (!apiKey) {
    throw new Error('Could not read the API key from the DoneDone MCP Keychain item for donedone-mcp.');
  }
  return apiKey;
}

function textResult(text) {
  return { content: [{ type: 'text', text }] };
}

const httpErrors = new Map([
  [401, 'DoneDone Classic rejected authentication (HTTP 401). Check the sign-in username and API token in Keychain.'],
  [403, 'DoneDone Classic denied access (HTTP 403). Check the project permissions.'],
  [404, 'DoneDone Classic could not find the requested resource in the configured project (HTTP 404).'],
  [409, 'DoneDone Classic rate limit reached (HTTP 409). Try again later.'],
  [410, 'The DoneDone Classic issue was deleted (HTTP 410).'],
  [429, 'DoneDone Classic rate limit reached (HTTP 429). Try again later.'],
]);

async function start() {
  const { project_id, username } = await loadConfig();
  const apiKey = await loadApiKey();
  const token = Buffer.from(`${username}:${apiKey}`, 'utf8').toString('base64');
  const headers = { Accept: 'application/json', Authorization: `Basic ${token}` };
  const server = new McpServer({ name: 'donedone', version: '1.0.0' });
  const projectPath = `projects/${project_id}/issues/`;

  function belongsToProject(issue) {
    return issue?.project?.id === Number(project_id);
  }

  async function get(url, signal) {
    let response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      });
    } catch {
      throw new Error('Could not reach DoneDone Classic or the request timed out.');
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status >= 300 && response.status < 400) {
        throw new Error('DoneDone Classic returned an unexpected redirect.');
      }
      throw new Error(httpErrors.get(response.status) ?? `DoneDone Classic request failed (HTTP ${response.status}).`);
    }

    let body;
    let text;
    let containsCredential = false;
    try {
      text = await response.text();
      body = JSON.parse(text, (key, value) => {
        if (key.includes(apiKey) || key.includes(token) ||
            (typeof value === 'string' && (value.includes(apiKey) || value.includes(token)))) {
          containsCredential = true;
        }
        return value;
      });
    } catch {
      throw new Error('DoneDone Classic returned an unreadable JSON response.');
    }
    if (containsCredential || text.includes(apiKey) || text.includes(token)) {
      throw new Error('DoneDone Classic returned an unexpected credential in its response.');
    }
    return { body, text };
  }

  async function listIssues(skip, take, signal) {
    const url = new URL(`${projectPath}all.json`, baseUrl);
    url.searchParams.set('skip', String(skip));
    url.searchParams.set('take', String(take));
    const result = await get(url, signal);
    const { issues, total_issues } = result.body ?? {};
    if (!Array.isArray(issues) || issues.length > take || !issues.every(belongsToProject) ||
        !Number.isSafeInteger(total_issues) || total_issues < 0 || total_issues > maxOffset) {
      throw new Error('DoneDone Classic returned an invalid issue list for the configured project.');
    }
    return result;
  }

  server.registerTool('search_tasks', {
    description: 'List or search issues by title or issue number in the configured DoneDone Classic project. Returns up to 50 issues per page.',
    inputSchema: z.strictObject({
      search_term: z.string().optional().describe('Title substring or issue number. Omit to list issues.'),
      page: z.int32().min(1).max(Math.floor(maxOffset / pageSize) + 1)
        .optional().describe('One-based page number. Defaults to 1.'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ search_term, page = 1 }, { signal }) => {
    let matchesToSkip = (page - 1) * pageSize;
    const query = search_term?.trim().toLowerCase();
    if (!query) {
      const { text } = await listIssues(matchesToSkip, pageSize, signal);
      return textResult(text);
    }

    // Classic exposes paginated issue lists. Apply the text filter before paginating matches.
    const issueNumber = query.replace(/^#/u, '');
    const matches = [];
    let offset = 0;
    let total;
    do {
      const { body } = await listIssues(offset, 500, signal);
      total = body.total_issues;
      if (body.issues.length === 0) break;
      offset += body.issues.length;
      for (const issue of body.issues) {
        const titleMatches = typeof issue.title === 'string' && issue.title.toLowerCase().includes(query);
        if (!titleMatches && String(issue.order_number) !== issueNumber) continue;
        if (matchesToSkip > 0) {
          matchesToSkip--;
        } else if (matches.length === pageSize) {
          return textResult(JSON.stringify({ issues: matches, page, has_more: true }));
        } else {
          matches.push(issue);
        }
      }
    } while (offset < total);

    return textResult(JSON.stringify({ issues: matches, page, has_more: false }));
  });

  server.registerTool('get_task', {
    description: 'Get issue details in the configured DoneDone Classic project using order_number from search results.',
    inputSchema: z.strictObject({
      task_id: taskId.describe('Classic issue order_number as a decimal string.'),
    }),
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async ({ task_id }, { signal }) => {
    const url = new URL(`${projectPath}${task_id}.json`, baseUrl);
    const { body, text } = await get(url, signal);
    if (!belongsToProject(body)) {
      throw new Error('DoneDone Classic returned an issue outside the configured project or with no project ID.');
    }
    return textResult(text);
  });

  await server.connect(new StdioServerTransport());
}

try {
  // Startup diagnostics go to stderr because stdout carries MCP messages.
  await start();
} catch (error) {
  console.error(`DoneDone MCP: ${error.message}`);
  process.exitCode = 1;
}
