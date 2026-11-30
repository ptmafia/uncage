import type { Dict } from './schema.ts';

export const en: Dict = {
  meta: {
    title: 'Uncage: run your coding agent everywhere',
    description: "Uncage connects your product to an agent on the user’s computer. The user approves what each site can access. Open source, MIT.",
    ogAlt: 'Uncage. Run your coding agent everywhere. Local harness, as a service.',
  },
  tagline: 'Local harness, as a service.',
  a11y: {
    skip: 'Skip to content',
    home: 'Uncage home',
    mainNav: 'Main',
    menu: 'Menu',
    language: 'Language',
    copy: 'Copy',
    copied: 'Copied',
    external: 'opens in a new tab',
    installOs: 'Operating system',
  },
  nav: {
    product: 'Product',
    how: 'How it works',
    security: 'Security',
    docs: 'Docs',
    demo: 'Demo',
    tryDemo: 'Try the demo',
  },
  langHint: {
    text: 'This page is also available in English.',
    switch: 'Read it in English',
    dismiss: 'Dismiss',
  },
  hero: {
    eyebrow: "1.0 · Capability grants",
    title: 'Run your coding agent *everywhere.*',
    lede: "Connect the agent your users already run. Each user reviews what your site can access and confirms the grant on their computer. Your product streams responses and shows approval requests as the work runs locally.",
    primary: "Try the demo",
    secondary: "Follow the quickstart",
    installLabel: "Example site installer",
  },
  flow: {
    label: "A chat on your site sends requests through a connection opened by the user’s computer, where their agent runs.",
    browserTitle: 'your.site',
    online: 'Machine online',
    userMessage: 'Build a landing page for our launch and publish it',
    toolNote: 'runs on your server',
    assistant: 'Page written. Publish it to your site?',
    allow: 'Allow once',
    deny: 'Deny',
    wire: "WebSocket or HTTPS long polling, initiated by the user’s computer",
    termSkill: 'loaded skill',
    termWrite: 'wrote',
    termWaiting: 'waiting for approval…',
  },
  why: {
    kicker: 'Why Uncage',
    title: "Keep the agent on the user’s computer.",
    titleLine2: "Give each site its own workspace.",
    sub: "The user brings their own agent and model account. Your site hosts the hub and keeps the conversations it receives.",
    points: [
      "The user’s own coding agent and model account",
      "A workspace and capability grant for each site",
      "Access to local actions within the grant and sandbox limits",
      "Conversation history available on your site after the machine goes offline",
    ],
  },
  how: {
    kicker: 'How it works',
    title: 'Three moving parts. One protocol.',
    sub: "The browser talks to your hub. The agent opens an outbound WebSocket or uses HTTPS long polling, depending on deployment.",
    steps: [
      {
        tag: 'Connect',
        title: "The user pairs their computer",
        body: "Run the installer or use uncage connect. The user approves pairing in the browser and confirms the site’s capability grant locally.",
      },
      {
        tag: 'Instruct',
        title: 'Your site gives the instructions',
        body: "A chat in your product starts a run, streams events and presents actions that require approval.",
      },
      {
        tag: 'Deliver',
        title: 'Results land on your site',
        body: "The agent can call the site tools that the user granted. Tool handlers run in your backend with the signed-in account’s ID.",
      },
    ],
  },
  features: {
    kicker: 'Features',
    title: 'Everything between your product and their agent.',
    sub: 'Open-source building blocks. Use the default UI, or go headless with hooks.',
    statuses: {
      live: 'Verified live',
      mock: 'Verified against a fake runtime',
      preview: 'Preview',
      unverified: 'Not verified',
    },
    statusScope: {
      'codex-v1-smoke': 'Codex adapter smoke test',
      'claude-v1': 'Claude Code in Local Mode',
      'launchd-v1': 'macOS service',
    },
    available: [
      {
        title: "Streaming and approvals",
        body: "Stream responses and tool steps into your UI. Approval cards let users allow or deny requests covered by their local policy.",
      },
      {
        title: "Site tools",
        body: "Define a tool with a Zod schema. The runtime calls the tools in its grant and your hub runs their handlers.",
      },
      {
        title: "Site skills",
        body: "Include Markdown instructions in a capability grant. Runtime support for skills varies.",
      },
      {
        title: "Hub-backed history",
        body: "Read the conversation and approval history after a reload or when the agent is offline.",
      },
      {
        title: "Drop-in React UI",
        body: "Start with chat, approvals, a runtime picker and file attachments, or build a custom UI with React hooks.",
      },
      {
        title: "Node, Vercel and Cloudflare",
        body: "Choose a long-running Node server or an HTTPS long-poll deployment. Use the deploy guides to choose storage and a bus.",
      },
      {
        title: "Native and ACP runtimes",
        body: "Adapters ship for Claude Code, Codex and agents that speak the Agent Client Protocol.",
      },
      {
        title: "macOS, Windows and Linux",
        body: "Install the agent as a per-user service. Isolation varies by operating system.",
      },
      {
        title: "Mobile apps",
        body: "The React Native example uses the same client for chat, approvals and push. Device verification is pending.",
      },
      {
        title: "Browser extensions",
        body: "The Chrome side-panel example connects to the hub with the site’s cookie and the extension’s exact origin.",
      },
      {
        title: "One agent, multiple sites",
        body: "Each connected site has a separate grant and workspace. The local dashboard lets the user disconnect sites.",
      },
    ],
  },
  code: {
    kicker: 'For developers',
    title: 'Mount a hub. Drop in a chat.',
    sub: 'Your auth, your database, your server or functions platform. Uncage plugs into what you run today.',
    moreTitle: 'From zero to a connected computer',
    moreBody: "The quickstart runs a reference chat site, pairs your computer and shows how to mount the hub in your own app.",
    more: 'Follow the Connected Mode quickstart',
  },
  security: {
    kicker: 'Security',
    title: "Each site gets the access the user approves.",
    sub: "A site can ask the agent to act within its grant. If the site is compromised, that access remains in effect until the user revokes it.",
    points: [
      {
        title: "A workspace per site",
        body: "File and shell access follow the grant. Where OS isolation is weaker, an agent may read files outside its workspace.",
      },
      {
        title: "Scoped network access",
        body: "The grant lists allowed network destinations. The site receives conversation events and files the agent sends to it.",
      },
      {
        title: "Local confirmation",
        body: "The agent asks the user to confirm changes to the grant. The user can disconnect a site locally.",
      },
      {
        title: "Activity log",
        body: "{activity} shows requests and decisions for each connected site.",
      },
    ],
    more: 'Read the trust model',
  },
  final: {
    title: 'Put your users’ agents to work in your product.',
    sub: "MIT licensed · Open source",
    primary: "Try the demo",
    secondary: 'Read the docs',
  },
  footer: {
    product: 'Product',
    developers: 'Developers',
    project: 'Project',
    features: 'Features',
    quickstart: 'Quickstart',
    api: 'API reference',
    forAgents: 'For coding agents',
    changelog: 'Changelog',
    license: 'MIT License',
    rights: 'Released under the MIT License.',
  },
  notFound: {
    title: 'Page not found',
    body: 'The page you are looking for does not exist or has moved.',
    home: 'Back to the homepage',
    docs: 'Open the docs',
  },
};
