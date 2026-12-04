import { describe, expect, it } from 'vitest';
import type { UpstreamDef } from '@/lib/api';
import {
  formatRedactedUpstreamEndpoint,
  REDACTED_MASK,
  REDACTED_PLACEHOLDER,
  redactArgsWith,
  redactErrorText,
  redactSecretMap,
  redactSecretValue,
  redactUpstreamDefinition,
  redactUrlWith,
  resolveRedactedUpstreamJsonPreview,
} from '@/lib/redact';

describe('redact utilities aligned with backend UpstreamDef::redacted_clone', () => {
  it('masks env secrets, embedded DSNs, Cookie headers, CLI args and URLs while preserving templates', () => {
    const draft: UpstreamDef = {
      transport: 'stdio',
      command: 'npx',
      args: [
        '-y',
        '@example/mcp-server',
        '--token',
        'test-tok-space',
        '--api-key',
        'test-api-space',
        '-p',
        'test-short-pw',
        '--pat=test-pat-eq',
        '--auth=Bearer test-auth-space-val',
        '--password=foo;bar',
        '-H',
        'Authorization: Bearer test-header-tok',
        '-H',
        'Cookie: sid=test-cookie-val',
        '--header=X-Api-Key: test-header-key',
        'postgres://db_user:test-pg-pass@127.0.0.1:5432/app?token=test-q-tok#sig=test-frag-sig',
        '--token',
        `\${env:KEEP_SPACE_TOKEN}`,
        `--pat=\${env:KEEP_EQ_PAT}`,
        '-H',
        `Authorization: Bearer \${env:KEEP_AUTH}`,
        `postgresql://db_user:\${env:PG_PASS}@127.0.0.1:5432/app`,
        '--port',
        '8080',
      ],
      env: {
        API_KEY: 'test-env-secret',
        KEEP_KEY: `\${env:REAL_KEY}`,
        NODE_ENV: 'production',
        DATABASE_URL: 'postgres://app:test-db-pass@127.0.0.1:5432/core?api_key=test-db-key',
        DSN_CONN: 'host=127.0.0.1;password=test-dsn-pw;dbname=app',
      },
      headers: {
        Authorization: 'Bearer test-hdr-tok',
        Cookie: 'session=test-cookie-sid',
        'X-Custom-Token': `\${env:HDR_TOKEN}`,
        'X-Profile': 'prod',
      },
      url: `https://alice:test-url-pass@mcp.example.com/sse?token=test-url-q&api_key=\${env:KEEP_Q}&mode=fast#sig=test-url-frag`,
    };

    const redacted = redactUpstreamDefinition(draft);

    expect(redacted.env).toEqual({
      API_KEY: REDACTED_MASK,
      KEEP_KEY: `\${env:REAL_KEY}`,
      NODE_ENV: 'production',
      DATABASE_URL: `postgres://app:${REDACTED_MASK}@127.0.0.1:5432/core?api_key=${REDACTED_MASK}`,
      DSN_CONN: `host=127.0.0.1;password=${REDACTED_MASK};dbname=app`,
    });

    expect(redacted.headers).toEqual({
      Authorization: REDACTED_MASK,
      Cookie: REDACTED_MASK,
      'X-Custom-Token': `\${env:HDR_TOKEN}`,
      'X-Profile': 'prod',
    });

    expect(redacted.args).toEqual([
      '-y',
      '@example/mcp-server',
      '--token',
      REDACTED_MASK,
      '--api-key',
      REDACTED_MASK,
      '-p',
      REDACTED_MASK,
      `--pat=${REDACTED_MASK}`,
      `--auth=${REDACTED_MASK}`,
      `--password=${REDACTED_MASK}`,
      '-H',
      `Authorization: Bearer ${REDACTED_MASK}`,
      '-H',
      `Cookie: ${REDACTED_MASK}`,
      `--header=X-Api-Key: ${REDACTED_MASK}`,
      `postgres://db_user:${REDACTED_MASK}@127.0.0.1:5432/app?token=${REDACTED_MASK}#sig=${REDACTED_MASK}`,
      '--token',
      `\${env:KEEP_SPACE_TOKEN}`,
      `--pat=\${env:KEEP_EQ_PAT}`,
      '-H',
      `Authorization: Bearer \${env:KEEP_AUTH}`,
      `postgresql://db_user:\${env:PG_PASS}@127.0.0.1:5432/app`,
      '--port',
      '8080',
    ]);

    expect(redacted.url).toBe(
      `https://alice:${REDACTED_MASK}@mcp.example.com/sse?token=${REDACTED_MASK}&api_key=\${env:KEEP_Q}&mode=fast#sig=${REDACTED_MASK}`,
    );

    const serialized = JSON.stringify(redacted);
    for (const secret of [
      'test-tok-space',
      'test-api-space',
      'test-short-pw',
      'test-pat-eq',
      'test-auth-space-val',
      'foo;bar',
      'test-header-tok',
      'test-cookie-val',
      'test-header-key',
      'test-pg-pass',
      'test-q-tok',
      'test-frag-sig',
      'test-env-secret',
      'test-db-pass',
      'test-db-key',
      'test-dsn-pw',
      'test-hdr-tok',
      'test-cookie-sid',
      'test-url-pass',
      'test-url-q',
      'test-url-frag',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('handles jdbc URLs, bare userinfo tokens and non-UTF-8-like multilingual args safely', () => {
    expect(redactUrlWith('jdbc:postgresql://admin:test-jdbc-pw@127.0.0.1:5432/app')).toBe(
      `jdbc:postgresql://admin:${REDACTED_MASK}@127.0.0.1:5432/app`,
    );
    expect(redactUrlWith('https://test-bare-tok@mcp.example.com/mcp')).toBe(
      `https://${REDACTED_MASK}@mcp.example.com/mcp`,
    );
    expect(redactArgsWith(['--dir', '项目目录', '--token', '中文密钥值'])).toEqual([
      '--dir',
      '项目目录',
      '--token',
      REDACTED_MASK,
    ]);
  });

  it('formats redacted stdio and http endpoints without exposing space-separated secrets or headers', () => {
    const stdioEndpoint = formatRedactedUpstreamEndpoint({
      transport: 'stdio',
      command: 'npx',
      args: [
        '-y',
        'mcp-remote',
        'https://api.example.com/mcp?api_key=test-q-secret',
        '--token',
        'test-cli-secret',
        '-p',
        'test-pw-secret',
        '-H',
        'Authorization: Bearer test-hdr-secret',
      ],
    });
    expect(stdioEndpoint).toBe(
      `npx -y mcp-remote https://api.example.com/mcp?api_key=${REDACTED_MASK} --token ${REDACTED_MASK} -p ${REDACTED_MASK} -H Authorization: Bearer ${REDACTED_MASK}`,
    );

    const httpEndpoint = formatRedactedUpstreamEndpoint({
      transport: 'http',
      url: 'https://user:test-http-pw@mcp.example.com/v1?token=test-http-tok',
    });
    expect(httpEndpoint).toBe(
      `https://user:${REDACTED_MASK}@mcp.example.com/v1?token=${REDACTED_MASK}`,
    );
  });

  it('re-renders redacted draft preview on any non-secret field edit instead of showing stale redactedDefinition', () => {
    const original: UpstreamDef = {
      transport: 'stdio',
      title: '旧标题',
      command: 'npx',
      args: ['-y', '@example/mcp', '--token', 'test-arg-secret'],
      env: { API_KEY: 'test-env-secret' },
      tools: { allow: ['read_file'], deny: [] },
    };
    const originalRedacted = redactUpstreamDefinition(original);

    const unchanged = resolveRedactedUpstreamJsonPreview({
      name: 'demo',
      original,
      originalRedacted,
      draft: { ...original },
    });
    expect(unchanged.changed).toBe(false);
    expect(unchanged.json).toContain('旧标题');
    expect(unchanged.json).not.toContain('test-arg-secret');
    expect(unchanged.json).not.toContain('test-env-secret');

    const titleUpdated = resolveRedactedUpstreamJsonPreview({
      name: 'demo',
      original,
      originalRedacted,
      draft: {
        ...original,
        title: '新标题',
        icon: 'github',
        args: ['-y', '@example/mcp', '--token', 'test-arg-secret', '--verbose'],
        tools: { allow: ['read_file', 'list_dir'], deny: [] },
      },
    });
    expect(titleUpdated.changed).toBe(true);
    expect(titleUpdated.json).toContain('新标题');
    expect(titleUpdated.json).toContain('"icon": "github"');
    expect(titleUpdated.json).toContain('--verbose');
    expect(titleUpdated.json).toContain('list_dir');
    expect(titleUpdated.json).not.toContain('test-arg-secret');
    expect(titleUpdated.json).not.toContain('test-env-secret');
  });

  it('aligns with backend redaction for jdbc semicolon props, quoted/braced DSNs, space values and bare tokens', () => {
    const fakeGhpArg = ['ghp', 'testfake123456'].join('_');
    const fakeGhpEnv = ['ghp', 'testenv123456'].join('_');
    const args = [
      'jdbc:sqlserver://host:1433;databaseName=db;password=raw_jdbc_pw',
      'jdbc:sqlserver://sa:raw_sa_pw@host:1433;databaseName=db;password=raw_jdbc_pw2',
      `jdbc:sqlserver://host:1433;databaseName=db;password=\${env:KEEP_JDBC_PW}`,
      'Authorization=Bearer raw_space_bearer',
      'Authorization=Basic dXNlcjpwYXNz==',
      `Authorization=Bearer \${env:KEEP_AUTH}`,
      'password=foo bar',
      "host=127.0.0.1 password='my secret' dbname=app",
      'host=127.0.0.1 password="my \\"quoted\\" secret" dbname=app',
      "host=127.0.0.1 password='a;b' dbname=app",
      "Server=127.0.0.1;Password='semi;secret';Database=app",
      'Server=127.0.0.1;Password={brace;secret};Database=app',
      'Bearer raw_pos_bearer',
      'sk-proj-rawsecret123456',
      fakeGhpArg,
      'zv_adm_rawadmintok',
      'zv_ent_rawentrytok',
    ];

    const masked = redactArgsWith(args, REDACTED_PLACEHOLDER, true);
    expect(masked).toEqual([
      'jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>',
      'jdbc:sqlserver://sa:<REDACTED>@host:1433;databaseName=db;password=<REDACTED>',
      `jdbc:sqlserver://host:1433;databaseName=db;password=\${env:KEEP_JDBC_PW}`,
      'Authorization=<REDACTED>',
      'Authorization=<REDACTED>',
      `Authorization=Bearer \${env:KEEP_AUTH}`,
      'password=<REDACTED>',
      'host=127.0.0.1 password=<REDACTED> dbname=app',
      'host=127.0.0.1 password=<REDACTED> dbname=app',
      'host=127.0.0.1 password=<REDACTED> dbname=app',
      'Server=127.0.0.1;Password=<REDACTED>;Database=app',
      'Server=127.0.0.1;Password=<REDACTED>;Database=app',
      'Bearer <REDACTED>',
      '<REDACTED>',
      '<REDACTED>',
      '<REDACTED>',
      '<REDACTED>',
    ]);

    const cleanMap = redactSecretMap(
      {
        CUSTOM_HDR: 'Bearer raw_env_bearer',
        CUSTOM_VAL: 'sk-envsecret12345678',
        CUSTOM_GH: fakeGhpEnv,
        CUSTOM_ADM: 'zv_adm_env1234',
        CUSTOM_ENT: 'zv_ent_env1234',
        JDBC_CONN: 'jdbc:sqlserver://host:1433;databaseName=db;password=raw_env_jdbc',
        KEEP_TEMPLATE: `Bearer \${env:MY_TOK}`,
      },
      REDACTED_MASK,
      true,
    );
    expect(cleanMap).toEqual({
      CUSTOM_HDR: `Bearer ${REDACTED_MASK}`,
      CUSTOM_VAL: REDACTED_MASK,
      CUSTOM_GH: REDACTED_MASK,
      CUSTOM_ADM: REDACTED_MASK,
      CUSTOM_ENT: REDACTED_MASK,
      JDBC_CONN: `jdbc:sqlserver://host:1433;databaseName=db;password=${REDACTED_MASK}`,
      KEEP_TEMPLATE: `Bearer \${env:MY_TOK}`,
    });
  });

  it('redacts multiline Cookie, quoted Bearer, unquoted sensitive colon keys and value-level secret modes', () => {
    expect(redactErrorText('Cookie: theme=dark; JSESSIONID=raw_sid_999\nHost: example.com')).toBe(
      'Cookie: <REDACTED>\nHost: example.com',
    );
    expect(redactErrorText('Set-Cookie: sid=raw_set_sid; Path=/; HttpOnly')).toBe(
      'Set-Cookie: <REDACTED>',
    );
    expect(redactErrorText('header="Cookie: theme=dark; JSESSIONID=raw_q_sid" status=401')).toBe(
      'header="Cookie: <REDACTED>" status=401',
    );
    expect(redactErrorText('Authorization: Bearer "raw_quoted_tok"')).toBe(
      'Authorization: Bearer "<REDACTED>"',
    );
    expect(redactErrorText("Authorization: Bearer 'raw_sq_tok'")).toBe(
      "Authorization: Bearer '<REDACTED>'",
    );
    expect(redactErrorText('Authorization: Bearer "raw_cut_tok')).not.toContain('raw_cut_tok');

    for (const [input, expected] of [
      ['private_key: raw_pem_1', 'private_key: <REDACTED>'],
      ['privateKey: raw_pem_2', 'privateKey: <REDACTED>'],
      ['credential: raw_cred_3', 'credential: <REDACTED>'],
      ['jwt: eyJraw.jwt.sig', 'jwt: <REDACTED>'],
      ['pwd: raw_pwd_4', 'pwd: <REDACTED>'],
      ['pat: raw_pat_5', 'pat: <REDACTED>'],
    ]) {
      expect(redactErrorText(input)).toBe(expected);
    }

    expect(
      redactErrorText(
        'connect failed: jdbc:sqlserver://host:1433;databaseName=db;password=raw_err_jdbc_pw',
      ),
    ).toBe('connect failed: jdbc:sqlserver://host:1433;databaseName=db;password=<REDACTED>');

    // 值级脱敏支持全遮蔽与保留短前后缀，并对多行密钥强制全遮蔽
    expect(redactSecretValue('test-secret-abcdef9876', { mode: 'full' })).toBe(REDACTED_MASK);
    expect(redactSecretValue('test-secret-abcdef9876', { mode: 'partial' })).toBe(
      'test-s••••••••••••9876',
    );
    expect(redactSecretValue('Bearer zv_ent_test_12345678', { mode: 'partial' })).toBe(
      'Bearer zv_ent••••••••••••5678',
    );
    expect(redactSecretValue('line1-secret\nline2-secret', { mode: 'partial' })).toBe(
      REDACTED_MASK,
    );
    expect(redactSecretValue(`\${env:KEEP_ME}`, { mode: 'partial' })).toBe(`\${env:KEEP_ME}`);
  });
});
