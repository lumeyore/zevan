# Security Policy

[English](#security-policy) | [简体中文](#安全策略)

## Reporting a Vulnerability

Please report security vulnerabilities privately through [GitHub Security Advisories](https://github.com/lumeyore/zevan/security/advisories/new) via **Report a vulnerability** on the repository Security tab. Do not use public issues, pull requests, or discussions.

Include the affected version, impact, and reproduction steps. Before pasting configuration files or logs, remove tokens, `Authorization` headers, secrets, and personal information from local file paths.

## Scope

The following qualify as security vulnerabilities:

- Token leakage or privilege escalation.
- Bypassing `Host` or `Origin` validation.
- Expanding the listening interface beyond `127.0.0.1`.
- Persisting or exporting credentials without redaction.

For all other issues, please open an issue following the [Contributing Guide](./docs/CONTRIBUTING.md).

---

## 安全策略

### 报告漏洞

请通过 [GitHub Security Advisories](https://github.com/lumeyore/zevan/security/advisories/new) 在仓库 Security 页面点击 **Report a vulnerability** 私密提交，不要使用公开 Issue、PR 或讨论区。

报告中请写明影响范围、复现步骤和涉及的版本。粘贴配置或日志前，请先删除令牌、`Authorization` 请求头、密钥以及本机路径中的个人信息。

### 报告范围

以下情况属于安全问题：

- 令牌泄露或越权。
- `Host` 或 `Origin` 校验被绕过。
- 监听范围被扩大至 `127.0.0.1` 以外。
- 凭据未脱敏就落盘或导出。

其他问题请按[贡献指南](./docs/CONTRIBUTING.zh-CN.md)通过 Issue 反馈。
