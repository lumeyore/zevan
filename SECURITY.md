# 安全策略

## 报告漏洞

请通过仓库 Security 页面的 **Report a vulnerability** 私密提交，不要使用公开 Issue、PR 或讨论区。

报告中请写明影响范围、复现步骤和涉及的版本。粘贴配置或日志前，请先删除令牌、`Authorization` 请求头、密钥以及本机路径中的个人信息。

## 报告范围

以下情况属于安全问题：

- 令牌泄露或越权。
- `Host` 或 `Origin` 校验被绕过。
- 监听范围被扩大。
- 凭据未脱敏就落盘或导出。

其他问题请按[贡献指南](./docs/CONTRIBUTING.md)通过 Issue 反馈。
