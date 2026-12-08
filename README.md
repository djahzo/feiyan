# feiyan

B 站 UP 主个人站点与后台，包含舰长管理、托管排期看板、数据分析和桌宠。

应用代码在 `apps/web`（Next.js 14 + sql.js），仓库用 pnpm workspace + turbo 管理。

## 开发

```bash
pnpm install
cp apps/web/.env.example apps/web/.env.local   # 填写 BILIBILI_UID、ADMIN_SESSION_SECRET 等
pnpm dev
```

首次启动后访问 `/admin/setup` 创建管理员。

## 构建与运行

```bash
pnpm build
pnpm --filter web start
```

数据库默认写在 `apps/web/data/site.db`，可用环境变量 `SQLITE_PATH` 修改。环境变量说明见 `apps/web/.env.example`。
