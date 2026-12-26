# 自建 IM

一个团队共用一个 Club 消息服务和一个独立的 PostgreSQL 数据库。这里配置的账号与电脑本机模式相互独立。团队服务存储成员、群、消息和附件。项目与运行程序继续在各自的电脑上运行。

## 已经有服务

1. 在仓库根目录复制 `.env.example` 为 `.env`，写入管理员提供的完整地址，例如 `CLUB_HUB_URL=https://club.example.org`。
2. 用 `npm start` 启动桌面。点「用邀请码注册」，输入账号、至少 8 位的密码和管理员给的邀请码。账号用 2 至 48 位英文字母、数字、点、短横线或下划线，以字母或数字开头。
3. 登录后在「＋」里发起群聊，用第二个账号加入同一个团队。电脑创建自己的 Agent 后，手机通过同一份服务配置和同一个账号登录。首次连接新设备时，在电脑核对确认码。
4. 删除根目录的 `CLUB_HUB_URL` 并重启即可回到本机模式。本机和各个消息服务分开保存数据。旧版自定义目录的处理见[数据与开发](../README.md#数据与开发)。

## 分享任务

默认复制 `club://threads/…`。把链接粘贴到另一台设备的 Club 里，接收方需要已连接相应电脑并有权查看任务。链接不包含凭据，也不会为对方自动配对。

如果已经部署了 Club 网页版，在电脑和手机构建用的根目录 `.env` 填入同一个 `CLUB_WEB_URL`，例如 `https://app.example.org`。重启桌面并重新构建手机端。这个地址需要能打开 `/threads/…` 页面，支持路径前缀。只部署了消息服务时留空。

如果把网页部署在 `https://app.example.org/club`，请用 `pnpm --filter @t3tools/web run build --base=/club/` 构建网页，并让服务器将 `/club/threads/…` 交给 `/club/index.html`。浏览器唤起应用需要系统已关联 Club。未关联时，直接把任务链接发到 Club 对话里。

## 在自己的服务器搭建

安装 Docker 和 Docker Compose，在仓库根目录运行以下命令。

```sh
npm run im
```

第一次会创建只供服务端使用的 `apps/hub/.env`，随机生成数据库密码和注册邀请码，再启动 PostgreSQL 16 与消息服务。已经存在的文件不会被覆盖。用 `http://127.0.0.1:4300/api/hub/healthz` 检查是否返回 `{"ok":true}`。

- 仅本机测试可在根目录 `.env` 写 `CLUB_HUB_URL=http://127.0.0.1:4300`。手机客户端上的回环地址指向手机自身，真机要填写能访问的 HTTPS 地址。
- 共享给其他设备时，需要自己提供域名和 HTTPS 证书。反向代理把该域名的 HTTP 请求和 WebSocket 升级请求一起转到 `127.0.0.1:4300`。保留路径和查询串，设置 `X-Forwarded-Proto` 和 `X-Forwarded-Host` 为对外的协议和域名，以便生成正确的远程安装地址。不要公开数据库端口。
- 只把 `HUB_INVITE_CODE` 的值私下交给要邀请的人。邀请码可以重复使用，修改后重新执行 `npm run im`，旧码即失效。留空关闭新注册，已有账号仍可登录。不要更改已有数据库卷对应的数据库密码。
- `docker compose --env-file apps/hub/.env down` 停止服务，保留数据卷。升级前备份数据库，不要使用 `down -v`。
- 默认未开通手机系统推送。打开应用即可接收消息，推送需要自备平台凭据。

## 已有 PostgreSQL

为 Club 新建独立的空数据库。把 [服务端样例](../apps/hub/.env.example) 复制为 `apps/hub/.env`，设置 `HUB_DATABASE_URL` 和自己生成的随机 `HUB_INVITE_CODE`。安装好 Node.js 和 `tar` 后，运行 `npm run hub`。启动时会建立表结构，默认只在本机 4300 端口监听。把数据库密码留在服务端。

## 添加远程电脑

两种自建方式都会生成远程电脑的运行包。首次部署需要联网。直接从源码启动时，修改源码后可用 `npm run hub -- --rebuild` 重新打包。

1. 在已登录的桌面打开「设置 → 机器 → 添加机器」，选择目标系统。只在自己信任的机器上执行生成的一次性命令。
2. 目标机器需要 Node.js、npm、tar 和访问消息服务及 npm 的网络。推荐使用 Node.js 26.13.1。使用 shell 脚本时还需要 curl。Linux 上使用终端建议选用带 glibc 的 x64 或 ARM64 发行版。
3. 等待机器上线。手机或另一台客户端首次连接时仍需在目标机器核对并批准确认码。普通手机配对不需要安装这个运行包。

在目标机器上进入安装目录（默认 `~/.club/headless`）。以下命令适用于 shell 和 PowerShell。先查看待批准设备，核对电脑名和手机上的确认码，确认是自己的设备后再将 `XXXX-XXXX` 替换为实际确认码。

```sh
node runtime/dist/bin.mjs auth connect-device list --base-dir $(node -p "require('./config.json').dataRel")
node runtime/dist/bin.mjs auth connect-device approve XXXX-XXXX --base-dir $(node -p "require('./config.json').dataRel")
```

不要分享安装命令或 `config.json`。更新运行包时，在服务端重新构建，再在目标机器的同一安装目录执行安装命令。默认自建版不会自动推送运行包更新。

## 手机

按 [手机端说明](../apps/mobile/README.md) 构建，确保构建时使用和桌面相同的 `CLUB_HUB_URL`。消息服务地址变化后需要重新构建，开发时可以重新启动 Metro。

## 检查

用两个账号建立私有群并收发消息。使用同一账号登录手机和电脑，检查电脑确认前不能远程操作，确认后可以打开电脑上的会话。退出一个账号或移除一台设备时，其他账号的会话应继续工作。
