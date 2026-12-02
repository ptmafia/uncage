---
title: "能力授权"
description: "站点定义所需的能力，用户在本机批准，agent 执行授权。"
---

## 能力清单

每个网站都提交版本化的能力清单。它描述工作区访问、允许的网络主机、Shell 使用、网站工具与技能、运行时范围及最高权限级别。`createHub({ capabilities })` 在启动时检查清单。Agent 会重新计算并比对清单哈希。

```ts
type RunPermission = 'read' | 'write' | 'grant';

type CapabilityManifest = {
  version: number;                 // raise it when you change the manifest
  files: 'workspace';              // 1.0: only the site's own folder
  network: { allow: string[] };    // extra hosts the site's runs may reach; the site's own origin is implied
  shell: 'none' | 'workspace';     // 'workspace' = may run any command inside the sandbox
  tools: string[];                 // site tool names (defineTool)
  skills: string[];                // site skill names
  runtimes?: string[];             // runtime ids allowed; omitted = every runtime on the computer
  maxPermission: RunPermission;    // the highest run tier: 'read' | 'write' | 'grant'
};
```

## 确认与执行

首次配对和清单变更时，agent 在电脑上显示网站地址、具体能力与隔离方面的提示。用户可以在本机对话框或终端确认。无人确认时，清单保持待处理，除非命令已指定准确的 `--accept-grant <manifestHash>`。

Agent 将已确认的清单保存为本机签名授权，之后检查每个命令、工具调用与审批。Hub 上的副本用于显示。`read`、`write` 与 `grant` 确定可请求的操作范围；[沙箱](/docs/zh-cn/reference/sandbox/)提供操作系统级隔离。

使用 `uncage sites accept <site>` 查看并确认待处理清单，或使用 `uncage sites revoke <site>` 撤销连接。

[英文版包含完整 schema、确认流程与权限边界](/docs/concepts/grants/)
