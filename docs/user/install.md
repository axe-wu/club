# 让第一个 Agent 回复

Club 使用电脑上的运行程序。已经登录过的程序可以直接选择。

- **Codex** 可用 `npm install -g @openai/codex` 安装。运行 `codex login` 并用自己的账号登录。也可以在 Club 的运行程序选择步骤里完成可用的登录引导。详见 [Codex](providers-codex.md)。
- **Claude Code** 请按 [官方安装说明](https://code.claude.com/docs/en/setup) 安装并先启动一次完成授权。详见 [Claude](providers-claude.md)。
- 也可以使用 [OpenCode](providers-opencode.md) 或其他 [ACP 运行程序](providers-acp.md)。

回到 Club，点「重新扫描」。选择运行程序、项目、名字和职责。暂时不需要项目时选「无项目」。先发一条简单消息确认模型能回复，再让 Agent 读写文件。

如果第一次安装卡在原生模块编译，请在 macOS 安装 Xcode Command Line Tools，在 Windows 安装带 C++ 桌面开发工具的 Visual Studio Build Tools，在 Linux 安装 Python 3、make 和 C++ 编译器。安装完成后再次运行 `npm start`。
