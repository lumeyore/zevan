import type { ResolvedLanguage } from '@/lib/api';
import { type ClientIconId, findPresetClient } from '@/lib/format';
import { translateForLocale } from '@/lib/locale-store';

export interface ClientMcpSnippet {
  /** Card title without brackets. */
  title: string;
  /** Config snippet language identifier. */
  language: 'json' | 'toml' | 'yaml';
  /** Formatted configuration snippet body. */
  code: string;
  /** Suggested client config file path hint. */
  configPathHint?: string;
}

type SnippetClientKey = ClientIconId;

/** Resolve the preset client key bound to an entry token. */
function resolveSnippetClientKey(
  clientKind?: string | null,
  clientName?: string | null,
): SnippetClientKey | null {
  for (const raw of [clientKind, clientName]) {
    const clean = (raw || '').trim().toLowerCase();
    if (!clean || clean === 'default') continue;
    const preset = findPresetClient(clean);
    if (preset) return preset.id;
  }
  return null;
}

/** Build a ready-to-paste client MCP configuration snippet for the target client. */
export function buildClientMcpSnippet(
  mcpUrl: string,
  token: string,
  clientKind?: string | null,
  clientName?: string | null,
  serverName = 'zevan',
  locale?: ResolvedLanguage,
): ClientMcpSnippet {
  const bearer = `Bearer ${token}`;
  const json = (payload: unknown) => JSON.stringify(payload, null, 2);
  const key = resolveSnippetClientKey(clientKind, clientName);

  const titleFor = (client: string) =>
    translateForLocale('tokens.snippets.clientTitle', { client }, locale);

  switch (key) {
    case 'claude-code':
      return {
        title: titleFor('Claude Code'),
        language: 'json',
        configPathHint: '~/.claude.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'codex': {
      const tomlKey = /^[A-Za-z0-9_-]+$/.test(serverName) ? serverName : JSON.stringify(serverName);
      return {
        title: titleFor('Codex'),
        language: 'toml',
        configPathHint: '~/.codex/config.toml',
        code: `[mcp_servers.${tomlKey}]\nurl = ${JSON.stringify(mcpUrl)}\nhttp_headers = { "Authorization" = ${JSON.stringify(bearer)} }`,
      };
    }

    case 'zcode':
      return {
        title: titleFor('ZCode'),
        language: 'json',
        configPathHint: '~/.zcode/cli/config.json',
        code: json({
          mcp: {
            servers: {
              [serverName]: {
                type: 'http',
                url: mcpUrl,
                headers: { Authorization: bearer },
              },
            },
          },
        }),
      };

    case 'dsh':
      return {
        title: titleFor('DeepSeek Harness'),
        language: 'yaml',
        configPathHint: '$DSH_HOME/profiles/*/cordis.patch.yml',
        code: [
          '- insert:',
          `    - id: ${serverName}-mcp`,
          '      name: "@deepseek-ai/dsh-mcp-client"',
          '      config:',
          `        serverName: ${serverName}`,
          '        transport: streamable-http',
          `        url: ${JSON.stringify(mcpUrl)}`,
          '        headers:',
          `          Authorization: ${JSON.stringify(bearer)}`,
        ].join('\n'),
      };

    case 'antigravity':
      return {
        title: titleFor('Antigravity'),
        language: 'json',
        configPathHint: '~/.gemini/config/mcp_config.json',
        code: json({
          mcpServers: {
            [serverName]: {
              serverUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'cursor':
      return {
        title: titleFor('Cursor'),
        language: 'json',
        configPathHint: '~/.cursor/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'trae':
      return {
        title: titleFor('Trae'),
        language: 'json',
        configPathHint: '<userData>/User/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'workbuddy':
      return {
        title: titleFor('WorkBuddy'),
        language: 'json',
        configPathHint: '~/.workbuddy/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'opencode':
      return {
        title: titleFor('OpenCode'),
        language: 'json',
        configPathHint: '~/.config/opencode/opencode.json',
        code: json({
          mcp: {
            [serverName]: {
              type: 'remote',
              url: mcpUrl,
              headers: { Authorization: bearer },
              enabled: true,
            },
          },
        }),
      };

    case 'gemini-cli':
      return {
        title: titleFor('Gemini CLI'),
        language: 'json',
        configPathHint: '~/.gemini/settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              httpUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'qoder':
      return {
        title: titleFor('Qoder'),
        language: 'json',
        configPathHint: '~/.qoder/settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'vscode':
      return {
        title: titleFor('VS Code'),
        language: 'json',
        configPathHint: '.vscode/mcp.json',
        code: json({
          servers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'windsurf':
      return {
        title: titleFor('Windsurf'),
        language: 'json',
        configPathHint: '~/.codeium/windsurf/mcp_config.json',
        code: json({
          mcpServers: {
            [serverName]: {
              serverUrl: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'zed':
      return {
        title: titleFor('Zed'),
        language: 'json',
        configPathHint: 'settings.json',
        code: json({
          context_servers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'cline':
      return {
        title: titleFor('Cline'),
        language: 'json',
        configPathHint: 'settings/cline_mcp_settings.json',
        code: json({
          mcpServers: {
            [serverName]: {
              transport: {
                type: 'streamableHttp',
                url: mcpUrl,
                headers: { Authorization: bearer },
              },
            },
          },
        }),
      };

    case 'kimi':
      return {
        title: titleFor('Kimi Code'),
        language: 'json',
        configPathHint: '~/.kimi-code/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              transport: 'http',
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'pi':
      return {
        title: titleFor('Pi'),
        language: 'json',
        configPathHint: '~/.pi/agent/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'codebuddy':
      return {
        title: titleFor('CodeBuddy'),
        language: 'json',
        configPathHint: '~/.codebuddy/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    case 'kiro-cli':
      return {
        title: titleFor('Kiro CLI'),
        language: 'json',
        configPathHint: '~/.kiro/settings/mcp.json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };

    default:
      return {
        title: translateForLocale('tokens.snippets.genericTitle', undefined, locale),
        language: 'json',
        code: json({
          mcpServers: {
            [serverName]: {
              type: 'http',
              url: mcpUrl,
              headers: { Authorization: bearer },
            },
          },
        }),
      };
  }
}
