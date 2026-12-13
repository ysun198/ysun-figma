<h1 align="center">ysun figma</h1>

<p align="center">
  <strong>把想法说给 Codex，让它在 Figma 里做出来。</strong>
</p>

<p align="center">
  <strong>简体中文</strong> | <a href="README.en.md">English</a>
</p>

在对话里提到 **ysun figma**，或用 `/` 选择插件。

把图层链接和改动一起发给 Codex，例如「把这段文字从『报名』改成『已报名』，保留其他人的修改」。插件会核对原文、加载字体并读回结果。如果原文已经变化，会返回当前文案供核对。改宽高、位置、圆角、纯色填充和透明度也可以直接给出目标值。

插件目前仅支持 macOS，需要安装 Figma 桌面端。通过桌面端直接读写设计，本地调用不设月度额度，不消耗官方 MCP 额度。

多会话可以同时使用。建议把具体图层链接发给对应会话。不同文件可以并行，同一文件的原生操作会排队。两个会话都要根据原内容修改同一处时，用[条件写入](skills/ysun-figma/references/concurrency.md)检查变化。详见[并发审查与实测](docs/CONCURRENCY-REVIEW.md)。

新建复杂画面时可以复用文件中的组件、文字样式和颜色变量。用 [建稿树](skills/ysun-figma-create-design/SKILL.md) 创建的画面若中途停下，保留原脚本和操作编号。只要同一实例中的已有图层仍匹配原回执，就可以从缺失的图层接着做。

**0.41.0 脚本迁移**　`figma_design_system` 的组件、变量和样式统一从 `job.result.value.results[i].items` 读取。以前读取组件的 `.nodes` 请改为 `.items`。单独调用 `figma_find_nodes` 或 `figma_components` 时仍用 `.nodes`。

## 怎么安装

复制这句话发给 Codex：

```text
帮我安装 ysun figma：https://github.com/ysun198/ysun-figma
```

## 联系与反馈

欢迎通过 [981118963@qq.com](mailto:981118963@qq.com) 联系作者反馈问题和建议，或提交 PR。

进一步了解[安装与更新](docs/INSTALL.md)、[架构](docs/ARCHITECTURE.md)、[隐私与访问](docs/PRIVACY.md)和[第三方声明](NOTICE.md)。

## 支持作者

<p align="center">如果这个插件帮到了你，欢迎请作者喝杯咖啡。</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ysun198/ysun-figma/main/docs/assets/wechat-sponsor.png" alt="微信收款二维码" width="240" />
  <br />
  微信
</p>

---

采用 MIT 许可证。独立开发，与 Figma 或 OpenAI 无隶属关系。
