# 外观与主题

在网页和桌面应用中打开 **设置 → 外观**，选择系统、浅色或深色模式。主题、颜色和字体使用现有的设备设置保存；打开页面不会重置已有选择。

## 视觉风格

- **主题**：选择已有主题，或使用导入按钮导入 T3 / VS Code 主题。复制按钮把当前主题的 JSON 写入剪贴板。
- **强调色、背景、前景**：使用预设色或六位 HEX 色值。修改基础色会重新生成当前模式的整套界面层次。
- **字体**：选择已安装的界面字体，选择“系统”恢复系统字体。无法枚举字体时，可在选择器内输入可用的字体名称或 CSS 字体列表。

`ChatGPT` 是按 Codex 默认颜色生成的原生主题预设，浅色背景为 `#FFFFFF`，深色背景为 `#181818`。它与已有主题使用同一套存储、浅深模式及颜色变量。

命令面板中的“外观设置”和原主题编辑快捷键都打开这个页面。**Change theme** 与 **Change appearance** 继续使用原有主题选择和模式切换能力。可在 **Settings → Keybindings** 修改快捷键。

## 高级

当前接入界面字号、代码字号、代码字体、对比度，以及 macOS 的字体平滑。数值范围和默认值沿用现有 T3 设置。

“重置为默认设置”只恢复这些高级项，保留模式、主题、强调色、背景、前景和界面字体。

## 环境主题

环境发布的主题继续出现在主题列表中，使用现有服务端同步规则。修改它的基础色会保存一份本地自定义主题。服务端停止发布某个主题后，客户端沿用原生的主题回退行为。

在服务端的 `~/.t3/userdata/themes/` 或自定义状态目录的 `themes/` 中保存主题 JSON，文件名作为主题 ID。更新时先写临时文件再重命名，避免客户端读到未完成的内容。

```bash
t3 theme set nightfall
t3 theme show
t3 theme clear
```

`set` 为连接中的客户端设置主题；离线客户端重连时应用。客户端之后的本地选择继续保留，直到下一次 `set`。`clear` 删除服务端默认值，不重置客户端的当前选择。

移动端继续使用自己的外观页面及主题能力，本轮桌面和网页设置替换不改变移动端。

### Background image

A published theme can have a full-size background image. Ask an agent, for example "use
~/Pictures/wallpaper.jpg as T3 Code's background", or save a JPEG, PNG, or WebP file of up to
16 MB beside the theme file: `nightfall.jpg` beside `nightfall.json`. The theme's CSS decides
where the image shows:

```css
[data-workspace-area="conversation"] {
  background: var(--theme-background-image) center / cover no-repeat;
}
```

Delete the image file to remove it.
