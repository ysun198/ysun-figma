<h1 align="center">ysun figma</h1>

<p align="center">
  <strong>Tell Codex what you have in mind. Let it build your design in Figma.</strong>
</p>

<p align="center">
  <a href="README.md">简体中文</a> | <strong>English</strong>
</p>

ysun figma requires Figma Desktop and currently supports macOS only. Local canvas operations have no monthly limit and do not count against the official Figma MCP quota.

## Install

Send this message to Codex.

```text
Install ysun figma from https://github.com/ysun198/ysun-figma
```

[Installation and updates](docs/INSTALL.md) · [Latest release](https://github.com/ysun198/ysun-figma/releases/latest)

## Use the plugin

Mention **ysun figma** in a conversation or select it with `/`. Paste a link to the layer or page you want to work on.

- **Edit copy** — “Change this button from ‘Register’ to ‘Registered’. If the label has already changed, tell me what it says.”
- **Create a design** — “Build an editable boarding pass using this file’s buttons, text styles and color variables.”
- **Export** — “Export these two frames as separate 2× PNGs. Use the frame names as filenames.”

**Working across conversations** — Give each conversation its own target link. Different files can run in parallel. Native operations on one file run in sequence. If two conversations edit the same field, specify the old value so the plugin can [check it before writing](skills/ysun-figma/references/concurrency.md).

**Resuming a design** — Keep the original script and operation ID when building with [`bridge.compose`](skills/ysun-figma-create-design/SKILL.md#continue-an-interrupted-tree). In the same plugin instance, Codex can continue creating missing layers once the existing layer structure matches the composition receipt.

## Contact and feedback

[Open an issue](https://github.com/ysun198/ysun-figma/issues), submit a pull request or email [981118963@qq.com](mailto:981118963@qq.com).

[Architecture](docs/ARCHITECTURE.md) · [Privacy and access](docs/PRIVACY.md) · [Third-party notices](NOTICE.md)

## Support the author

<p align="center">If this plugin helped you, feel free to buy the author a coffee.</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/ysun198/ysun-figma/main/docs/assets/wechat-sponsor.png" alt="WeChat payment QR code" width="240" />
  <br />
  WeChat
</p>

---

Released under the MIT license. This independent project has no affiliation with Figma or OpenAI.
