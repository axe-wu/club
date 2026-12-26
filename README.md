<p align="center"><img src="./assets/club/icon-192.png" width="72" alt="Club"></p>

<h1 align="center">Club</h1>

用同一个工作台和自己的 AI Agent 私聊、建群、派任务。电脑负责运行，手机可以接着看进度和发消息。自己用不需要 Club 账号、消息服务器或数据库。

## 快速开始

先安装 [Node.js](https://nodejs.org/) 和 Git。推荐 Node.js 26.13.1，已有 Node.js 20 或以上也可以使用。首次运行需要联网，启动脚本会准备指定版本的 Node.js、pnpm 和桌面依赖。支持图形桌面，部分系统需要安装原生模块编译工具。

```sh
git clone https://github.com/axe-wu/club.git
cd club
npm start
```

已经下载并解压源码的用户可以直接在根目录运行 `npm start`。不需要先跑 `npm install`，也不需要创建 `.env`。以后仍用同一条命令启动。手动改过源码时用 `npm start -- --rebuild`。

1. 在首页点「添加 Agent」，选择本机。
2. 选择已安装的运行程序，例如 Codex 或 Claude Code。没有可用选项时，先按[运行程序指南](docs/user/install.md)安装和登录，再点「重新扫描」。模型服务可能收费，账号、订阅或 API 密钥由你自己提供。
3. 选一个项目，或先选「无项目」。给 Agent 取名、选职责，然后发一句「只回复你好」。这就是一个能独立对话的 Bot。
4. 用「＋」再建一个 Agent，点「发起群聊」选中两位。第一位是主 Agent。可以在群里点名或分派工作，也可以让 Agent 单独建任务。

本机群和会话保存在电脑上。模型可能按你选择的运行程序调用外部服务。Agent 可以访问本机文件和执行命令，请从可信的项目开始。

## 手机接着用

打开手机上的 Club，点「扫码配对」。电脑打开「设置 → 机器 → 配对手机」，在同一可信 Wi-Fi 下扫码或输入电脑地址和配对码。两端确认码一致时，在电脑上同意。再次打开手机会自动重连。电脑需要保持运行。

本仓库提供 [iOS 和 Android 构建说明](apps/mobile/README.md)。当前提供源码，不包含已签名的手机安装包。

## 邀请团队

使用现有消息服务时，复制 [.env.example](.env.example) 为 `.env`，填写 `CLUB_HUB_URL` 并重新启动。首次用邀请码注册，此后用账号密码登录。同一服务的成员可私聊、组群、协作处理任务。手机登录同一账号后会发现你的在线电脑，新设备仍需确认。

有 Docker Compose 的用户可以用 `npm run im` 在本机搭建消息服务。详细步骤见[自建 IM](docs/self-hosting.md)。没有配置消息服务时，个人 Agent 和本机群可以独立使用。

## 数据与开发

- 桌面默认使用 `~/.club-community/local`。不同消息服务使用各自的数据目录。取消配置后可以回到原来的本机工作区。不会从其他版本自动导入历史。
- 自定义 `CLUB_HOME` 也按本机和消息服务分开存放。已有的旧目录保留在原位，已绑定的继续供原服务和账号使用，未绑定的留给本机。曾经混用的数据不会自动拆分。回退旧版本前请先备份，旧版只读取根目录，无法识别新版的子目录。
- 同一电脑的不同使用者应使用各自的系统账号。需要切换同一服务的联机账号时，为新账号配置单独的 `CLUB_HOME`。不要共享数据库、配对链接或登录凭据。
- 桌面源码版在应用运行期间保持登录，完全退出后重新登录。客户端不需要数据库密码。不要将真实配置提交到 Git。
- 开发使用 `npx --yes pnpm@12.14.0 install --frozen-lockfile`，运行 `pnpm dev:desktop --no-seed` 或 `pnpm dev --no-seed`。检查使用 `pnpm run typecheck` 和 `pnpm vp test run`。没有全局 pnpm 时，把命令中的 `pnpm` 换成 `npx --yes pnpm@12.14.0`。

## 致谢

Club 基于 [T3 Code](https://github.com/pingdotgg/t3code) 独立维护，使用 [MIT 许可](LICENSE)。上游版权与第三方材料说明见 [NOTICE](NOTICE)。
