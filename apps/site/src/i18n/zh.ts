import type { Dict } from './schema.ts';

/**
 * Simplified Chinese (zh-CN) homepage copy. Native marketing copy written against the English
 * (en.ts), with the same claims. Terminology follows apps/docs/i18n-glossary.md; the approval
 * buttons match the real UI (packages/react-ui/src/i18n.ts: 允许执行 / 拒绝).
 * Spacing: a half-width space between Chinese and Latin words, as on the zh-cn help site.
 */
export const pending = false;

export const zh: Dict = {
  meta: {
    title: 'Uncage：你的 coding agent，无处不在',
    description: "Uncage 将你的产品连接到用户电脑上的 agent。用户可以批准每个网站可以访问的权限。开源，MIT 许可。",
    ogAlt: 'Uncage。你的 coding agent，无处不在。本地 harness，即服务。',
  },
  tagline: '本地 harness，即服务。',
  a11y: {
    skip: '跳到正文',
    home: 'Uncage 首页',
    mainNav: '主导航',
    menu: '菜单',
    language: '语言',
    copy: '复制',
    copied: '已复制',
    external: '在新标签页打开',
    installOs: '操作系统',
  },
  nav: {
    product: '产品',
    how: '工作原理',
    security: '安全',
    docs: '文档',
    demo: '演示',
    tryDemo: '体验演示',
  },
  langHint: {
    text: '本页面也提供简体中文版。',
    switch: '切换到简体中文',
    dismiss: '关闭',
  },
  hero: {
    eyebrow: "1.0 · 能力授权",
    title: '你的 coding agent，|*无处不在。*',
    lede: "接入用户已经在使用的 agent。用户在自己的电脑上查看并确认网站能访问什么。任务在本机执行，你的产品实时展示回复和审批请求。",
    primary: "体验演示",
    secondary: "查看快速入门",
    installLabel: "示例网站安装命令",
  },
  flow: {
    label: "你的网站发出对话请求，经由用户电脑主动建立的连接到达在本机运行的 agent。",
    browserTitle: 'your.site',
    online: '电脑在线',
    userMessage: '为这次发布做一个落地页并上线',
    toolNote: '在你的服务器上运行',
    assistant: '页面已写好。要发布到你的网站吗？',
    allow: '允许执行',
    deny: '拒绝',
    wire: "由用户电脑发起 WebSocket 或 HTTPS 长轮询",
    termSkill: '已加载技能',
    termWrite: '已写入',
    termWaiting: '等待审批…',
  },
  why: {
    kicker: '为什么选 Uncage',
    title: "让 agent 留在用户电脑上。",
    titleLine2: "为每个网站开设独立工作区。",
    sub: "用户使用自己的 agent 和模型账号。你的网站运行 hub，并保存收到的对话记录。",
    points: [
      "使用用户自己的 coding agent 和模型账号",
      "每个网站拥有独立的工作区和能力授权",
      "本机操作受授权和沙箱范围约束",
      "即使用户电脑离线，网站仍可读取对话记录",
    ],
  },
  how: {
    kicker: '工作原理',
    title: '三个组件，一套协议。',
    sub: "浏览器与网站的 hub 通信。根据部署方式，agent 主动建立 WebSocket 或使用 HTTPS 长轮询。",
    steps: [
      {
        tag: '连接',
        title: "用户配对自己的电脑",
        body: "运行安装命令或使用 uncage connect。用户在浏览器批准配对，再在本机确认网站的能力授权。",
      },
      {
        tag: '指令',
        title: '由你的网站下达指令',
        body: "产品内的对话发起运行，实时显示事件，并对需要审批的操作弹出确认卡片。",
      },
      {
        tag: '交付',
        title: '结果回到你的网站',
        body: "agent 可以调用授权范围内的网站工具。你的后端使用当前登录用户的 ID 运行工具处理函数。",
      },
    ],
  },
  features: {
    kicker: '功能',
    title: '连接你的产品与用户的 agent，所需的一切。',
    sub: '开源的构建模块。直接用默认 UI，或者用 hooks 打造完全自定义的界面。',
    statuses: {
      live: '已实测验证',
      mock: '已使用模拟运行时验证',
      preview: '预览',
      unverified: '尚未验证',
    },
    statusScope: {
      'codex-v1-smoke': 'Codex 适配器冒烟测试',
      'claude-v1': 'Local Mode 中的 Claude Code',
      'launchd-v1': 'macOS 后台服务',
    },
    available: [
      {
        title: "实时输出与审批",
        body: "在界面中实时显示回复和工具步骤。用户可以通过审批卡片允许或拒绝本地策略涵盖的请求。",
      },
      {
        title: "网站工具",
        body: "使用 Zod schema 定义工具。运行时调用授权范围内的工具，hub 执行处理函数。",
      },
      {
        title: "网站技能",
        body: "在能力授权中提供 Markdown 指南。各运行时支持的技能有所不同。",
      },
      {
        title: "Hub 保存历史",
        body: "刷新页面或 agent 离线后，仍可查看对话和审批记录。",
      },
      {
        title: "开箱即用的 React UI",
        body: "使用现成的对话、审批、运行时选择和附件界面，也可用 React hooks 构建自定义界面。",
      },
      {
        title: "Node、Vercel 和 Cloudflare",
        body: "可以部署为长期运行的 Node 服务或使用 HTTPS 长轮询。部署指南介绍如何选择存储和消息总线。",
      },
      {
        title: "原生运行时与 ACP",
        body: "内置 Claude Code、Codex 和支持 Agent Client Protocol 的 agent 适配器。",
      },
      {
        title: "macOS、Windows 与 Linux",
        body: "以当前用户身份安装 agent 服务。隔离能力因操作系统而异。",
      },
      {
        title: "移动应用",
        body: "React Native 示例使用同一客户端进行对话、审批和推送，尚待真机验证。",
      },
      {
        title: "浏览器扩展",
        body: "Chrome 侧边栏示例使用网站 Cookie 和扩展的精确 origin 连接 hub。",
      },
      {
        title: "一个 agent，多个网站",
        body: "每个已连接的网站都有独立的授权和工作区。用户可在本地控制面板中断开网站。",
      },
    ],
  },
  code: {
    kicker: '面向开发者',
    title: '挂载 hub，放入对话框。',
    sub: '你的认证、你的数据库、你的服务器或 Serverless 函数平台。Uncage 直接接入你现有的技术栈。',
    moreTitle: '从零到连上一台电脑',
    moreBody: "在快速入门中运行参考对话网站、配对电脑，并学习如何把 hub 接入自己的应用。",
    more: '查看 Connected 模式快速入门',
  },
  security: {
    kicker: '安全',
    title: "网站只能使用用户授予的权限。",
    sub: "网站可以在授权范围内请求 agent 执行操作。即使网站被入侵，当前授权也会持续生效，直到用户撤销。",
    points: [
      {
        title: "每个网站独立工作区",
        body: "文件和 Shell 访问遵循授权。操作系统隔离较弱时，agent 可能读取工作区以外的文件。",
      },
      {
        title: "限定网络访问范围",
        body: "授权中列出可访问的网络地址。网站会收到对话事件和 agent 发给它的文件。",
      },
      {
        title: "在本机确认",
        body: "变更授权时，agent 会请用户确认。用户可以在本机断开网站。",
      },
      {
        title: "活动记录",
        body: "通过 {activity} 查看各网站的请求和审批决定。",
      },
    ],
    more: '了解信任模型',
  },
  final: {
    title: '让用户的 agent 在你的产品里开工。',
    sub: "MIT 许可 · 开源",
    primary: "体验演示",
    secondary: '阅读文档',
  },
  footer: {
    product: '产品',
    developers: '开发者',
    project: '项目',
    features: '功能',
    quickstart: '快速入门',
    api: 'API 参考',
    forAgents: '面向 coding agent',
    changelog: '更新日志',
    license: 'MIT 许可证',
    rights: '基于 MIT 许可证发布。',
  },
  notFound: {
    title: '页面不存在',
    body: '你要找的页面不存在，或者已经移动。',
    home: '返回首页',
    docs: '打开文档',
  },
};
