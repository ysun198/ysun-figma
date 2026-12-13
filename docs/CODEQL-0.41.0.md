# ysun figma 0.41.0 的 39 条 CodeQL 告警

2026 年 12 月 13 日核对 [0.41.0 的主分支提交](https://github.com/ysun198/ysun-figma/tree/e136fab8fb697d77967bae5982894e0a4b96dc87)。分析编号为 `2386456095`。按规则、路径、行号和列号，将 GitHub 当时开放的 39 条告警逐一匹配到原始 SARIF，复核 65 条显式数据流。另有 #211 在调用处直接读入构建文件，按该处源码核查。告警链接需要仓库的安全告警读取权限，源码链接固定到该提交。

**4 个可复现的问题涉及 7 个直接落点和 3 个重复检查。其余 29 条判为误报。** 下表按 0.41.0 的实际行为计数。落点表示沿告警对应的流程发现了可以修正的错误，不能据此推断存在远程攻击路径。比如 #318 的问题是凭据写回时序，扫描规则报告的是路径来源。

| 原规则     | 直接落点 | 同链重复 | 误报 | 合计 |
| ---------- | -------- | -------- | ---- | ---- |
| 路径注入   | 7        | 3        | 21   | 31   |
| 命令行注入 | 0        | 0        | 1    | 1    |
| 代码注入   | 0        | 0        | 7    | 7    |
| 合计       | 7        | 3        | 29   | 39   |

## 实测差异

| 临时目录中的复核                               | 0.41.0                                                              | 0.41.1 候选版                                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 刷新插件目录外的 OAuth 文件                    | 父目录从 0750 变成 0700                                             | 父目录保持 0750，凭据文件为 0600                                                         |
| 等待刷新时将凭据替换为另一份                   | 旧响应覆盖新值                                                      | 保留新值，返回 `REST_AUTH_CHANGED`                                                       |
| 默认、Dev、Widget 各交换一次主脚本或 UI 文件名 | 6 种异常清单均被接受                                                | 6 种均在改动桌面设置前被拒绝                                                             |
| 对三个入口各用一个指向临时副本的链接           | 3 个均被视作正常安装。Dev 与 Widget 的外部副本权限从 0644 变为 0600 | 校验、注册和安装均识别出链接，副本和链接保留。修复普通文件权限时，也保留其他硬链接的原件 |

## 判断边界

- 本机启动者有权选择绝对路径 `FIGMA_PLUGIN_STATE_DIR` 作为插件专用目录。设计文件内容和普通画布请求无法选择这个目录。继续支持隔离目录和含空格的合法路径。不要把共享目录或个人主目录本身指定为插件专用目录。
- 用户可以把 OAuth 文件放在插件专用目录之外。刷新只获得更新该文件的权限。候选版在网络等待结束后重新核对原配置与文件内容，使用同目录原子替换。这个机制无法约束其他进程恰好在最后核对与替换之间写入。
- 安装、注册和升级快照共享入口定义。运行期对目录和文件先检查类型，主脚本和 UI 只使用已知文件名。[Node.js 文件状态说明](https://nodejs.org/docs/latest-v24.x/api/fs.html#fslstatsyncpath-options)解释了如何检查链接本身。这里只覆盖正常的本机配置、安装和恢复，不将同账号恶意篡改整个安装环境纳入保证。
- [Node.js 的 vm.Script](https://nodejs.org/api/vm.html#class-vmscript) 将编译和运行分开。测试中执行的代码来自该仓库构建或测试自行创建的固定样例。判定依据是来源可核对，未假设 VM 可以安全执行任意不可信代码。

## 逐条审查

运行时代码位置省略 `src/host/`，所有位置省略 `.cjs`。同一行的不同列对应不同告警。每条只计入一个分组。

### 运行时的直接落点 · 7 条

| 告警                                                                     | 0.41.0 源码行与列                                                                                                                                        | 核查依据                                                                       | 处理                                                                               |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [#315](https://github.com/ysun198/ysun-figma/security/code-scanning/315) | [private-state L17:16](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L17)               | 刷新外部 OAuth 文件时，私有目录工具把调用者的父目录从 0750 改成 0700。         | 刷新只原子替换该文件，插件内部目录仍按原规则管理。                                 |
| [#318](https://github.com/ysun198/ysun-figma/security/code-scanning/318) | [private-state L24:30](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L24)               | 等待 OAuth 响应时凭据已切换，旧响应仍覆盖了目标文件。这是写回时序问题。        | 保存发起刷新时的凭据和配置，写回前重新比对。变化时保留新值并报 REST_AUTH_CHANGED。 |
| [#256](https://github.com/ysun198/ysun-figma/security/code-scanning/256) | [desktop-registration L47:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/desktop-registration.cjs#L47) | 注册时仅检查 main 指向的文件存在，主脚本指到 ui.html 也能通过。旧版未核对 ui。 | 由入口定义提供文件名，核对 ID、main、ui 及三个本地文件。                           |
| [#255](https://github.com/ysun198/ysun-figma/security/code-scanning/255) | [desktop-registration L44:49](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/desktop-registration.cjs#L44) | 清单读取会跟随链接，把外部清单当成已安装的清单。                               | 读取前核对入口目录和文件类型。                                                     |
| [#274](https://github.com/ysun198/ysun-figma/security/code-scanning/274) | [native-profiles L77:54](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/native-profiles.cjs#L77)           | Dev 或 Widget 比对时跟随链接，内容相同时后续 chmod 改到外部文件。              | 先检查文件类型。权限异常时原子替换受管副本，保留其他硬链接的原件。                 |
| [#304](https://github.com/ysun198/ysun-figma/security/code-scanning/304) | [state L60:52](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/state.cjs#L60)                               | 默认插件安装时跟随链接读取，内容相同就保留链接，实际入口仍依赖外部文件。       | 默认插件与其他入口使用同一套安装比对。                                             |
| [#320](https://github.com/ysun198/ysun-figma/security/code-scanning/320) | [state L48:25](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/state.cjs#L48)                               | 复用已有安装时，只要链接目标字节相同就被判为已就绪。                           | 复用和安装共用差异计算，检查文件类型、权限和内容。                                 |

### 同一问题的前置检查 · 3 条

| 告警                                                                     | 0.41.0 源码行与列                                                                                                                                        | 核查依据                                                 | 处理                       |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------- |
| [#254](https://github.com/ysun198/ysun-figma/security/code-scanning/254) | [desktop-registration L42:34](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/desktop-registration.cjs#L42) | 登记前的清单存在性检查也会跟随链接。                     | 与 #255 共用文件类型检查。 |
| [#273](https://github.com/ysun198/ysun-figma/security/code-scanning/273) | [native-profiles L77:26](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/native-profiles.cjs#L77)           | Dev 和 Widget 比对前的存在性检查不能区分普通文件与链接。 | 与 #274 一起处理。         |
| [#303](https://github.com/ysun198/ysun-figma/security/code-scanning/303) | [state L60:24](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/state.cjs#L60)                               | 默认插件安装前的存在性检查不能识别链接。                 | 与 #304 一起处理。         |

### 其他运行时代码 · 6 条

| 告警                                                                     | 0.41.0 源码行与列                                                                                                                          | 核查依据                                                                               | 处理                                                                |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [#305](https://github.com/ysun198/ysun-figma/security/code-scanning/305) | [desktop L152:25](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/desktop.cjs#L152)           | 旧会话记录参与定位 Figma。启动前核对应用身份、签名和完整性。修复安装也核验下载的应用。 | 使用固定的程序路径后缀和独立参数启动，未拼接 shell 命令。保留实现。 |
| [#313](https://github.com/ysun198/ysun-figma/security/code-scanning/313) | [private-state L14:16](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L14) | 建目录的输入来自本机状态目录或本机选定的凭据位置。                                     | 凭据刷新已移出此路径。保留插件私有目录创建。                        |
| [#314](https://github.com/ysun198/ysun-figma/security/code-scanning/314) | [private-state L15:20](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L15) | lstat 用于检查目录本身的类型。                                                         | 检查本身不写入数据，保留。                                          |
| [#316](https://github.com/ysun198/ysun-figma/security/code-scanning/316) | [private-state L23:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L23) | 在目标文件同目录独占创建带随机名称的临时文件，权限 0600。                              | 保留同目录写入，保证可以原子替换。                                  |
| [#317](https://github.com/ysun198/ysun-figma/security/code-scanning/317) | [private-state L24:19](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L24) | rename 的源参数是本次生成的临时文件。                                                  | 源文件名不来自远端。目标更新时序另见 #318。                         |
| [#319](https://github.com/ysun198/ysun-figma/security/code-scanning/319) | [private-state L26:15](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/src/host/private-state.cjs#L26) | 清理本次原子写入生成的临时路径。                                                       | 删除目标由本地临时文件命名逻辑确定，保留清理。                      |

### 脚本检查与测试 · 7 条

| 告警                                                                     | 0.41.0 源码行与列                                                                                                                                          | 核查依据                                                        | 处理                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| [#209](https://github.com/ysun198/ysun-figma/security/code-scanning/209) | [scripts/check L86:15](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/scripts/check.cjs#L86)                          | 构建检查对本地 plugin-runtime.js 创建 vm.Script。               | 仅验证语法，不运行该脚本。                               |
| [#210](https://github.com/ysun198/ysun-figma/security/code-scanning/210) | [scripts/check L106:17](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/scripts/check.cjs#L106)                        | 从构建产物 ui.html 中取得脚本并创建 vm.Script。                 | 仅检查编译结果，保留对最终 HTML 的验证。                 |
| [#211](https://github.com/ysun198/ysun-figma/security/code-scanning/211) | [test/helpers/figma L184:5](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/helpers/figma.cjs#L184)               | Figma 模拟环境加载本仓库编译出的内核。                          | 改为复用同一次构建的 nativePlugin，减少独立文件读取。    |
| [#212](https://github.com/ysun198/ysun-figma/security/code-scanning/212) | [test/native-profiles.test L69:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/native-profiles.test.cjs#L69)  | Widget 集成测试运行自行生成的临时安装文件，渲染定义是测试常量。 | 保留对安装产物的实际运行，验证用户定义在更新后仍可渲染。 |
| [#213](https://github.com/ysun198/ysun-figma/security/code-scanning/213) | [test/native-profiles.test L106:5](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/native-profiles.test.cjs#L106) | 单测读取固定的 Widget 入口源码并拼接启动调用。                  | 改走已构建内核的实际 Widget 分派。                       |
| [#214](https://github.com/ysun198/ysun-figma/security/code-scanning/214) | [test/native-profiles.test L132:5](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/native-profiles.test.cjs#L132) | 单测读取固定的 Dev 入口源码并拼接启动调用。                     | 改走内核的 codegen 入口，保留并发 CSS 与 JSON 验证。     |
| [#215](https://github.com/ysun198/ysun-figma/security/code-scanning/215) | [test/native-profiles.test L176:5](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/native-profiles.test.cjs#L176) | 测试通过字符串定位并截断固定源码，取决于源码排版。              | 复用本次构建的 nativeEntry，去掉截断和拼接。             |

### 隔离目录与测试数据 · 16 条

| 告警                                                                     | 0.41.0 源码行与列                                                                                                                                       | 核查依据                                                   | 处理                                     |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------- |
| [#222](https://github.com/ysun198/ysun-figma/security/code-scanning/222) | [test/updates.test L96:16](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/updates.test.cjs#L96)               | 创建临时更新状态目录。                                     | 直接使用本次测试创建的目录。             |
| [#223](https://github.com/ysun198/ysun-figma/security/code-scanning/223) | [test/updates.test L105:20](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/updates.test.cjs#L105)             | 写入测试用的更新状态。                                     | 写入同一临时目录。                       |
| [#224](https://github.com/ysun198/ysun-figma/security/code-scanning/224) | [test/updates.test L114:21](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/updates.test.cjs#L114)             | 读回状态以确认查询没有改动文件。                           | 保留逐字节比对。                         |
| [#276](https://github.com/ysun198/ysun-figma/security/code-scanning/276) | [test/desktop-setup.test L24:18](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L24)   | 创建测试用原生插件入口目录。                               | 测试改为在临时目录安装真实构建。         |
| [#277](https://github.com/ysun198/ysun-figma/security/code-scanning/277) | [test/desktop-setup.test L26:7](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L26)    | 写入测试清单。旧模拟清单还会给默认入口填写错误的主脚本名。 | 复用真实构建中的三份清单。               |
| [#278](https://github.com/ysun198/ysun-figma/security/code-scanning/278) | [test/desktop-setup.test L29:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L29)   | 写入空的模拟 code.js。                                     | 使用各入口真实的脚本。                   |
| [#279](https://github.com/ysun198/ysun-figma/security/code-scanning/279) | [test/desktop-setup.test L30:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L30)   | 写入空的模拟 ui.html。                                     | 使用构建生成的界面文件。                 |
| [#280](https://github.com/ysun198/ysun-figma/security/code-scanning/280) | [test/desktop-setup.test L349:28](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L349) | 检查模拟下载中断后的文件大小。                             | 从测试目录定位，保留 4096 字节断点断言。 |
| [#281](https://github.com/ysun198/ysun-figma/security/code-scanning/281) | [test/desktop-setup.test L353:25](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L353) | 断点续传完成后检查临时压缩包是否清理。                     | 沿用同一测试路径。                       |
| [#282](https://github.com/ysun198/ysun-figma/security/code-scanning/282) | [test/desktop-setup.test L465:16](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L465) | 创建模拟下载缓存目录。                                     | 直接使用本次下载测试的临时目录。         |
| [#283](https://github.com/ysun198/ysun-figma/security/code-scanning/283) | [test/desktop-setup.test L468:22](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L468) | 不同下载响应分支写入同一份固定测试数据。                   | 四条数据流都只触达临时文件。             |
| [#284](https://github.com/ysun198/ysun-figma/security/code-scanning/284) | [test/desktop-setup.test L483:32](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/desktop-setup.test.cjs#L483) | 检查恢复下载前保存的内容。                                 | 保留原始字节断言。                       |
| [#321](https://github.com/ysun198/ysun-figma/security/code-scanning/321) | [test/helpers/activation L10:19](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/helpers/activation.cjs#L10)   | 模拟中断的升级，将测试自建的 ui.html 复制到快照目录。      | 由测试把临时目录显式传给恢复模拟器。     |
| [#322](https://github.com/ysun198/ysun-figma/security/code-scanning/322) | [test/helpers/activation L16:5](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/helpers/activation.cjs#L16)    | 写入模拟的升级事务日志。                                   | 日志留在同一临时目录。                   |
| [#323](https://github.com/ysun198/ysun-figma/security/code-scanning/323) | [test/helpers/activation L19:20](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/helpers/activation.cjs#L19)   | 模拟激活中断，覆盖临时入口以测试回滚。                     | 保留真实文件恢复步骤，路径来自测试夹具。 |
| [#330](https://github.com/ysun198/ysun-figma/security/code-scanning/330) | [test/updates.test L802:20](https://github.com/ysun198/ysun-figma/blob/e136fab8fb697d77967bae5982894e0a4b96dc87/test/updates.test.cjs#L802)             | 升级失败后枚举临时安装目录，核对清理。                     | 直接使用测试创建的目录，保留恢复断言。   |

## 验证与范围

- 对照使用签名发布的 0.41.0 和本地 0.41.1 候选构建。OAuth 测试用临时文件与模拟响应，未读取个人凭据或访问真实账号。未使用 Figma 工作文件。
- 在独立的 HOME 和状态目录完成旧版安装、升级、同版重入和旧版再启动。九个原生文件的 inode 和 ctime 保持不变，Widget 定义和模拟未决回执保留，旧版启动没有触发降级。
- 本机 `npm test` 通过 411 项，跳过 1 项需要未安装 Figma 的干净 macOS 用例。`npm run check` 通过，`npm audit` 报告 0 项依赖告警。
- 本报告记录人工审查与本机行为验证。没有调整 CodeQL 规则、批量关闭告警或发布新版本。候选改动在 GitHub 上的扫描结果需要单独核实。
