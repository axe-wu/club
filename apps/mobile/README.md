# Club 手机端

手机端连接一台运行中的电脑。先完成[桌面快速开始](../../README.md)，或配置[自建消息服务](../../docs/self-hosting.md)。本仓库提供 Expo 原生客户端源码，使用自定义原生模块，不能用 Expo Go 替代。

在仓库根目录安装完整依赖。桌面启动只安装桌面需要的部分。

```sh
npx --yes pnpm@12.14.0 install --frozen-lockfile
```

只选需要的平台，使用 Node.js 26.13.1。使用真机时，配置自己的签名身份。

- **iOS** 需要 macOS、Xcode、CocoaPods 和 ARM64 模拟器或设备。运行 `npx --yes pnpm@12.14.0 --filter @t3tools/mobile run ios:dev`。首次构建会按仓库清单取回并校验上游原生库。真机在 Xcode 里选择自己的开发团队和唯一的 Bundle ID。
- **Android** 需要 Android Studio、Android SDK、JDK 以及已启动的模拟器或已连接的设备。运行 `npx --yes pnpm@12.14.0 --filter @t3tools/mobile run android:dev`。

这两个开发命令会重新生成对应的原生工程。已有手动原生修改时请先保留修改。开发期间保持 Metro 和电脑上的 Club 运行。

- 不配置消息服务，打开手机端后按[手机配对步骤](../../docs/user/remote-access.md)操作。模拟器可以直接输入配对地址和配对码。
- 使用 IM，将电脑上配置的 `CLUB_HUB_URL` 写入仓库根目录 `.env` 再启动构建。不要把数据库密码、邀请码或其他服务端密钥打包进客户端。第一次连接电脑需要在电脑确认。
- 打开「＋ → 发起群聊」可以选择同一台电脑上已配置好的 Agent。联机模式还可以邀请团队成员。

如需重新连接被移除的设备，先在手机的机器列表中移除原来的连接。本机群聊仍保留在电脑。
