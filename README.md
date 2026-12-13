<h1 align="center">ysun figma</h1>

<p align="center">
  <strong>把想法说给 Codex，让它在 Figma 里做出来。</strong>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a>
</p>

目前仅支持 macOS，需要 Figma 桌面端。本地画布操作不设月度额度，不消耗官方 MCP 额度。

## 安装

把这句话发给 Codex。

```text
帮我安装 ysun figma：https://github.com/ysun198/ysun-figma
```

[安装与更新](docs/INSTALL.md) · [最新发行版](https://github.com/ysun198/ysun-figma/releases/latest)

## 使用

在对话里提到 **ysun figma**，或用 `/` 选择插件。粘贴目标图层或页面的链接，再说出你想要的结果。

- **改文案**　「把这个按钮的『报名』改成『已报名』。如果原文已变，告诉我现在写的是什么。」
- **做设计**　「沿用这个文件里的按钮、文字样式和颜色变量，做一张可编辑的登船证。」
- **导出**　「把这两个画板分别导出为 2× PNG，文件名沿用画板名。」

**多会话协作**　把对应的图层链接分别发给各个会话。不同文件可并行处理，同一文件的原生操作依次执行。两边都要改同一处时，说清预期原值，插件会在写入前[检查变化](skills/ysun-figma/references/concurrency.md)。

**中断后续做**　使用 [`bridge.compose`](skills/ysun-figma-create-design/SKILL.md#continue-an-interrupted-tree) 建稿时，保留原脚本和操作编号。在同一个插件实例中，Codex 可以核对已有图层的结构，只补齐缺失的部分。

## 联系与反馈

欢迎提交 [Issue](https://github.com/ysun198/ysun-figma/issues) 或 PR，也可以发邮件至 [981118963@qq.com](mailto:981118963@qq.com)。

[架构](docs/ARCHITECTURE.md) · [隐私与访问](docs/PRIVACY.md) · [第三方声明](NOTICE.md)

## 支持作者

<p align="center">如果这个插件帮到了你，欢迎请作者喝杯咖啡。</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ysun198/ysun-figma/main/docs/assets/wechat-sponsor.png" alt="微信收款二维码" width="240" />
  <br />
  微信
</p>

---

采用 MIT 许可证。独立开发，与 Figma 或 OpenAI 无隶属关系。
