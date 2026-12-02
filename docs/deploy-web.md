# 上线清单：官网 + 帮助站（Vercel）与在线 demo（Railway 或 Vercel）

官网（`/`、`/zh/`、`/ja/`）和帮助站（`/docs/`）是**一个** Vercel 静态部署；在线 demo 可以放在 Railway（传统模式：一个常驻 Node 进程，WebSocket）或另一个 Vercel 项目（FaaS 模式：Next.js 加一个 Postgres，HTTP 流式传输），两种都行，见 `examples/connected-demo/DEPLOY.md`。两边互相引用对方的地址，所以按下面顺序做。

## 1. Vercel：官网 + 帮助站

官网和帮助站在工作区一起构建。CI 会检查三语页面、链接、示例代码以及构建产物中的 canonical、sitemap 和 llms.txt。

推荐复用现在那个 `connected-demo` 项目（它的网址会从报错页变成官网）。也可以新建项目，设置相同。

> **网址已定为 https://uncage-dev.vercel.app。** 每个 npm 包的 homepage、各个 README 和帮助站的默认地址（`apps/docs/src/nav.mjs` 的 `SITE_ORIGIN`）都指向它。以后换域名（例如绑定自定义域名）时，要把这些引用一次性改掉，并同步 `SITE_URL`。

1. 打开项目 → **Settings → General**：
   - **Project Name**：`uncage-dev`（对应 `uncage-dev.vercel.app`）。
   - **Root Directory**：留空（仓库根目录 `./`）。
   - **Framework Preset**：`Other`。
   - **Build / Install / Output**：全部关掉 Override，由仓库根目录的 `vercel.json` 决定（`node scripts/build-web.mjs`，输出 `apps/site/dist`）。
   - **Node.js Version**：22.x 或更高。
2. **Settings → Environment Variables**（Production 和 Preview 都加）：
   - `SITE_URL` = 最终网址，`https://uncage-dev.vercel.app`（不带结尾 `/`）。用于 canonical、sitemap、OG 图、llms.txt。
   - `PUBLIC_DEMO_URL` = 第 2 步得到的 demo 地址（先不填也行，"在线体验"页会显示"本地运行 demo"的说明，不会出现死链）。
   - `ENABLE_EXPERIMENTAL_COREPACK` = `1`：让 Vercel 按根目录 `package.json` 的 `packageManager` 使用 pnpm 10（不设可能用别的 pnpm 版本）。第一次构建时在日志里确认 pnpm 版本。
3. **Deployments → Redeploy**（或合并 PR 后自动部署）。
4. 可选：**Settings → Domains** 绑定自定义域名，然后把 `SITE_URL` 改成该域名并重新部署。

## 2. 在线 demo：Railway 或 Vercel

**选项 A：Railway（传统模式）。**

照 `examples/connected-demo/DEPLOY.md` 操作，要点：

1. New project → Deploy from GitHub repo → 选 `ptmafia/uncage`。
2. 服务 **Settings → Config-as-code** 路径填 `examples/connected-demo/railway.json`。
3. **Variables**：
   - `DEMO_PUBLIC=1` 为浏览器和 Expo 客户端分配随机访客身份。
   - `DEMO_SECRET`（推荐）：用 `openssl rand -base64 48` 生成；设了之后重新部署不会让访客掉登录。
   - 可用 `CLIENT_IP_HEADER` 指定由可信代理设置的客户端 IP 请求头，例如 Cloudflare 的 `cf-connecting-ip`。Hub 在配对通知和限流中使用该地址。
   - `railway.json` 设置了 `watchPatterns`：只有 demo、`packages/`、`pnpm-lock.yaml` 或 `.dockerignore` 变化时才重新部署（没有 Volume 时每次部署都会清空数据）。
4. **Networking → Generate Domain**，得到 `https://xxx.up.railway.app`。
5. 回到官网的 Vercel 项目，把这个地址（Vercel 方案则是 demo 项目的 `https://<项目>.vercel.app`）填进 `PUBLIC_DEMO_URL`，重新部署。

**选项 B：Vercel（FaaS 模式）。** 在 Vercel 里**另建一个项目**，和第 1 步的官网项目分开（`connected-demo` 这个项目已经改作官网，所以 demo 项目要换一个新名字，例如 `uncage-demo`）。Root Directory 设为 `examples/connected-demo`，并准备一个 Postgres（例如 Vercel Marketplace 里的 Neon，用带连接池的连接串）。构建命令、环境变量（`UNCAGE_FAAS=1`、`DATABASE_URL`、`DEMO_PUBLIC=1`、`DEMO_SECRET`、`CRON_SECRET`、`PUBLIC_URL`）和 `/api/cron/sweep` 的每日维护任务见 [Vercel and HTTP-only mode](../examples/connected-demo/DEPLOY.md#vercel-and-http-only-mode)。

## 3. 收尾

- 原来的 GitHub Pages 部署已删除；组织里不需要再开 Pages。
- CI 里 "Docs" 工作流改名为 **Web**（只做构建与检查，不部署）。如果仓库设置了必需的状态检查（branch protection），把旧的 `build` / `Docs` 换成 `Web`。
- 部署后验收 canonical、sitemap 和 llms.txt：
  ```sh
  SITE_URL=https://uncage-dev.vercel.app pnpm smoke:web
  ```
- 打开官网下载或安装入口、三种语言的帮助站和在线 Demo。用 1.0 CLI 配对并完成一次实际运行。
