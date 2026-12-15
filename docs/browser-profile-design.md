# 浏览器客户端

## 设备与 Profile

aBridge for Browser 是 TypeScript 实现的独立 Chromium 扩展，每个安装实例注册为一个 `browser` 设备，直接连接 Server。不同浏览器或 Profile 中的扩展分别命名、绑定、暂停和撤销。扩展与 App 独立运行。

Agent 用 `devices_list` 找到浏览器设备，再用设备 ID 开启只请求 `browser` 能力的会话。这个设备 ID 已经选定 Profile。会话失联后，请重新连接原设备并建立会话。

## 首次绑定

在选好的 Chrome Profile 中安装扩展。开发时先运行 `npm run build`，再到 `chrome://extensions` 加载 `dist/browser/`。[Chrome 应用商店](https://chromewebstore.google.com/detail/abridge-for-browser/jbkhngckehhhhkbgpjlifbbchhbeodjc)

点击工具栏图标，选择「连接浏览器」，填写 Server 地址和设备名称。远程连接建议使用 HTTPS。使用远程 HTTP 时，先确认地址，再允许扩展访问该站点。本机回环地址只需授予站点访问权限。

选择「在浏览器授权」后，扩展通过 `chrome.identity.launchWebAuthFlow` 打开管理台。登录并确认后，扩展用一次性授权码和 PKCE 换取 Device Key，保存在本地。

首次绑定时的默认名称是 `Chrome · Profile`，你可以直接修改。点击「使用 Profile 账户」时，扩展按需请求 `identity.email` 权限，用 `chrome.identity.getProfileUserInfo({ accountStatus: "ANY" })` 读取邮箱，并建议 `Chrome · 邮箱` 作为名称。浏览器未提供邮箱时保留默认名称。建议仅用于尚未编辑的首次绑定表单，授权进行中和已保存的名称会原样保留。Server 收到的是你最终选定的设备名称。

扩展通过 `/ws/browser` 连接，在首条认证消息中提交 Device Key。为 Agent 配置 MCP 时使用 Agent Key。

如果 Agent 连接只允许访问指定设备，请在管理台为这台浏览器开启 `browser`。如果连接允许全部设备（含新设备），且默认能力包含 `browser`，新浏览器会自动加入。修改连接范围后可以继续使用原 Agent Key。

发起授权后，后台 worker 负责等待浏览器回调，期间仍可读取状态和使用本机控制。工具栏弹窗可以查看进度，连接页可以取消申请。回调地址为 `https://<id>.chromiumapp.org/abridge-authorize`，其中 `<id>` 为当前扩展 ID。绑定只在授权成功后写入。浏览器异常退出、请求被取消或过期时，请重新发起授权。

任务结束、扩展重启或网络重连时继续使用现有绑定，暂停设置也会保留。设备凭据被撤销后，需要重新绑定。网站会话到期时，请按网站提示重新登录。

## 任务与工具

每个会话会在当前 Profile 中打开自己的任务标签页，沿用这个 Profile 的网站会话。默认在后台打开。安装时启用 `foreground_tabs` 后，新建和导航会激活对应标签，不抢占桌面焦点。用户切换标签不会改变会话的操作目标。任务只在这些标签中运行。关闭会话、断连或停止任务时，扩展会清理任务资源。标签页也受浏览器的恢复设置影响。清理失败时，扩展保留记录并暂停接收新任务。

| 工具              | 行为                                                  |
| ----------------- | ----------------------------------------------------- |
| `browser_open`    | 导航自有任务页，并在同一次调用中返回有界页面观察      |
| `browser_observe` | 刷新同一任务页，聚焦已加载文本或检查加载状态          |
| `browser_act`     | 对当前观察的精确引用执行输入，默认等 2 秒后附带新观察 |
| `browser_read`    | 分页读取正文或表格，保留读取快照                      |
| `browser_wait`    | 等待页面出现指定控件、文字或值                        |
| `browser_exec`    | 在会话 QuickJS 中运行 JavaScript                      |
| `browser_state`   | 读取任务页地址、标题、加载状态和对话框，保留观察引用  |

`browser_exec` 运行期间也可调用 `browser_state`。JavaScript 对话框阻塞任务页时，`browser_state` 返回对话框的类型和消息。可用 `session_close` 结束会话。

`browser_observe` 和 `browser_read(mode="fields")` 要求选择器只命中一个容器。命中多个时，错误消息最多列出四个在当前文档中核对过的唯一选择器。调用方选择范围后再读。原生下拉框的 `select` 接受选项值。误传标签时，工具拒绝操作，能确定唯一可用选项时提示对应值。

观察结果中的 `value: ""` 表示确认字段为空。省略 `value` 时，观察没有提供字段值。提交前核对任务需要的字段，必要时用 `browser_read(mode="fields")` 获取实时值。

观察结果中的组合框（`role: "combobox"`）用 `native_select: true` 标记原生 `<select>`，用 `native_select: false` 标记使用其他 DOM 标签的组合框。无法确认 DOM 元素标签时省略 `native_select`。带 `native_select` 的组合框只在确认只读时返回 `read_only: true`。

`browser_open` 和 `page.goto` 的导航完成表示文档已载入。`browser_open` 生成预览前，扩展可为页面声明的忙碌状态或近期同源内容请求等待最多 2.5 秒。`page.goto` 返回导航回执。需要确认指定内容时用 `browser_wait` 或 `page.wait({selector})`。确认当前文档返回 HTTP 4xx 或 5xx 时，导航预览会包含 `document_http_status`，正文和控件引用仍可用。

`browser_act` 的外层参数 `wait_after_ms` 决定动作完成后、读取页面与截图前的等待时间，默认 `2000` 毫秒，可设 `0–10000` 的整数。例如 `3000` 等待 3 秒，`0` 立即观察。`observe_after=false` 不等待，单独的 `browser_open` 与 `browser_observe` 不新增固定等待。等待计入已有时间预算，可被取消或会话关闭打断。动作已经执行但后续观察失败时，只重新观察，不重复点击。

### 读懂一次观察

预览和主动观察包含正文摘要。变化视图通过区域和控件报告变化，`text` 可以为空。先看 `view`，再用本轮的 `observation_id` 和 `element_ref` 操作。

| `view`      | 如何使用                                                               |
| ----------- | ---------------------------------------------------------------------- |
| `preview`   | 打开新页、无法比较或变化过大时，查看当前页面的主要内容和操作入口       |
| `changes`   | 查看上次可比观察以来变化的区域和相关控件。后台更新也可能出现在这里     |
| `unchanged` | 可比范围内没有检测到变化。继续使用本轮新引用，另行核对保存等操作的结果 |
| `snapshot`  | 主动调用 `browser_observe` 得到的独立观察，可限定容器或查询条件        |

`changes` 和 `unchanged` 省略正文。`elements_total` 是整页候选数，`elements_returned` 是本轮提供引用的数量。`truncated` 说明当前视图是否遇到扫描或输出限制。需要其他控件时，调用 `browser_observe`。

例如列表中两个商品都有“加入购物车”按钮。找到按钮的 `element.region`，用它匹配 `regions` 中的 `id`，沿 `parent` 找所属条目。区域只说明控件的位置，不能用区域编号点击。归属不清时，先缩小观察范围。带 `change` 的条目指出新增、变化或移动。页面变化不能证明后台已保存数据。

`removed_count` 只统计可比范围内不再出现的候选元素，不能据此判断记录已被删除。扩展会核对输入值所在的实际节点，包含 Shadow DOM 中的控件。发现 CSS 遮蔽、无法确认字段安全性或待核对的节点超过 12 个时，扩展省略可编辑值，标记 `scan.values_limited` 并停用本次比较。滚动后返回新预览，优先提供视口中可命中的控件。

预览会优先返回有语义的控件，也可以用 StaticText 引用定位文字、用指针目标定位未命名的可见图标。引用绑定到会话和文档版本，最长有效 60 秒。执行动作或导航后，旧引用失效。即使新旧编号相同，也要核对本轮目标。扩展会对能识别的列表项、表格行等条目核对身份。若页面复用同一节点显示其他记录，检测到变化后会拒绝旧引用。

`browser_observe` 的 `selector` 可把观察范围缩小到一个 CSS 容器。`query` 接受一个非空字符串或 1–20 个非空字符串。正文与控件都按忽略大小写的子串匹配，数组中命中任一项即可。每项最多 200 字符，总长最多 2,000 字符。`page_summary` 提供未过滤的短摘要，`scan`、`elements_total` 和 `elements_returned` 说明扫描范围。结果提供后续偏移量时，用同一查询，把 `next_element_offset` 传入 `element_offset`，并保留原 `selector`（如有）。续页会重新扫描当前页面并签发引用，动态页面上的顺序可能变化。读取长正文可用 `browser_read`。

同一次正文读取可附带可选的 `structure`：上限 400 字符，只含已声明的 aria-current、aria-sort、aria-busy，以及非表单链接、表头或按钮的短可见标签，还有表选择器、表头文本和行数，不含表单值；装不进既有观察预算时整段省略。表选择器仅在能唯一定位该表时返回。读取表格时，显式选择器必须唯一命中一个元素。

零个匹配表示本次扫描在已加载内容中没有找到结果。链接的 `target` 来自页面声明，实际新标签见回执中的 `opened_tabs`。需要截图时，在观察请求中明确开启，MCP 会返回图片块。[执行契约](architecture.md)

点击、按键和悬停由扩展通过 Chrome debugger 执行。原生动作会先滚动并核对目标。填充使用浏览器文本输入，原生下拉框使用 DOM 语义事件。`scroll` 改变最近可滚动容器或页面的 DOM 偏移，回执返回实际移动量。Document 引用的 `available_actions` 列出按键和滚动。这些动作保留当前键盘焦点。指针准备保持原焦点，按元素引用发送按键时才定位焦点。

发现目标只读、类型不匹配或被覆盖时，扩展会在预检中拒绝并保留任务页。若是嵌套容器裁剪，扩展可以尝试滚动到可见位置后再次检查。收到执行回执后，使用新观察核对站点是否完成了预期操作或导航。

直接工具和脚本里的 `page` 共用主任务页。用户切换窗口不会改变操作目标。`opened_tabs` 最多列出本次输入打开的三个子页。每项含页面标识 `id`、浏览器标签编号 `tab_id` 和可取得的地址、标题。地址太长时会标注 `url_omitted: true`。用 `browser.page(id)` 操作原来的子页，可以保留 POST 结果和网页脚本状态。若窗口稍后才出现，用 `await browser.pages()` 核对来源和地址，避免重复点击。

## 连接与本机控制

扩展在连接握手中上报浏览器声明的平台标签与扩展版本，并在可得时上报浏览器品牌、浏览器主版本、宿主系统和平台架构。macOS 和 Android 仅在浏览器提供可用的宿主版本时上报该值。设备名可由用户填写为 Profile 标签，宿主主机名与运行用户名由原生客户端上报。Server 保存最近一次成功连接的上报信息，更新扩展后成功重连即可刷新详情。

后台通过 WebSocket 心跳确认在线。只要浏览器还在运行，Chrome alarms 就可以重新唤起被终止的 worker，并使用原来的设备身份和暂停状态。退出浏览器或整机进入睡眠后，设备会离线。

工具栏弹窗显示浏览器和当前连接状态，可以暂停访问、恢复访问或停止任务。暂停由本机用户解除，重连时继续保留。停止任务会清理任务标签，设备继续连接。需要改名、查看 Server 地址、排障或解除绑定时，从工具栏打开「管理连接」。解除绑定会删除本机凭据，并通知 Server 撤销设备。

遇到连接问题时，先在弹窗检查在线与暂停状态，再到「管理连接」查看启动时间、最近确认的心跳、关闭时间和关闭码。

## 限制

- 支持 HTTP(S) 任务页面。
- 密码管理器、原生对话框、验证码和多因素验证可能需要用户操作。
- 网站登录、浏览器调试提示、跨进程 iframe 和各站点后台行为受浏览器与站点实现约束。
- 接入新场景时，可以先用自有页面在目标浏览器中验证。

## 编程执行与按需读取

`browser_exec` 的 `code` 是一段支持 `await` 和 `return` 的 JavaScript。Server 在会话首次运行代码时创建 QuickJS 环境。每次调用都有自己的局部变量。写入 `globalThis` 的函数和对象能跨调用复用，`state` 可存放 JSON 数据。`help()` 列出可用接口，`await help("session")` 列出已保存的全局变量名、任务页和脚本登记的订阅。

直接工具 `browser_observe`、`browser_act`、`browser_read`、`browser_wait`、`browser_state` 各完成主任务页上的一次观察、动作、分页读取或等待。

`browser_open` 和 `browser_act` 随回执返回简短预览，其中的元素引用可以直接使用。正文预览最多 1400 个字符。`text_truncated` 表示还有正文，预览可能优先展示靠后的控件。只有返回 `next_element_offset` 时才能据此续读。否则从头观察、用 `query` 查找目标，或用 `browser_read` 分页读取正文。主动调用 `browser_observe` 时正文预算为 4000 个字符。控件需要续页且可唯一识别主内容时，`next_step` 可给出缩小观察范围的选择器。

脚本里的局部读取仍是结构化结果。已有观察或正文够用时直接读。`await page.info()` 一次返回 URL 和标题；`await page.url()` 与 `await page.title()` 会各自再调用它，调用时要写 `await`。正文是 `(await page.read()).text`。`page.observe`、`sdk.inspect`、`page.locator` 和 `sdk.extractTable` 只描述这次读到的容器或快照。`sdk.inspect` 省略选择器时读取 `body`，默认 `limit` 为 1，文本、属性和控件会截断。

`page.evaluate(fn, arg, options?)`、`page.$eval(css, fn, arg, options?)` 与 `page.$$eval(css, fn, arg, options?)` 在网页里执行，能使用 `document`、`window`、`fetch` 和 `location`。函数看不到 QuickJS 局部变量，额外数据放在一个 JSON 参数里。`$eval` 把首个匹配元素传给函数；零个匹配抛出明确错误，空元素仍会调用函数。`$$eval` 把匹配元素数组传给函数，零个匹配时数组为空。多个匹配时 `$eval` 只传第一个。`page.locator(css).count()` 只接受 CSS 选择器，返回当前匹配数量，0 是正常结果。它不执行调用方脚本，不改页面，也不使当前观察引用失效；非法 CSS 返回 `invalid_selector`，不会记成 `outcome_unknown`。`page.evaluate`、`page.$eval` 与 `page.$$eval` 仍可能写入，脚本一旦提交就会使观察引用失效，提交后的异常按可能已生效处理。成功的脚本回执或未附新观察的动作回执可以通过 `invalidated_observation_id` 指出已失效的旧观察。点击等动作仍要求唯一目标。同源 iframe 用 `page.frameLocator(css)` 上的同一组方法；子页用 `browser.page(id)`。调用形式见 `help("page.$eval")` 与 `help("page.$$eval")`。

```javascript
// 首个匹配。没有元素时抛错；空元素仍把该元素交给函数。
await page.$eval(".title", (el) => (el.textContent || "").trim());
// 全部匹配。没有元素时函数收到空数组。
await page.$$eval(".title", (nodes) => nodes.map((el) => (el.textContent || "").trim()));
// 匹配数量。0 是正常结果。动作仍要求唯一目标。
await page.locator(".title").count();
```

`return` 提交结果，`console.log` 输出少量样本。保存在环境里的数组不会自动发给模型。

`help()` 是简短索引。`help("page.read")` 会打印并返回该调用的签名、返回和限制；不要再 `return` 同一段说明。`help("page.$")` 会说明没有这个方法，并指向 `page.$eval` 或 `page.locator`。拼写接近的名字会给出对应方法。对象上真实存在、但没有专条的方法不会被说成未知。`await help("session")` 仍只返回已保存的全局名字、任务页和订阅。

`sdk.keep(rows, {source, scope})` 在 filter、sort、map 或 return 之前复制调用方给出的 JSON 行，并用捕获时的下标取回。`rows` 可以是 `extractTable` 的数据行、`page.$$eval` 的列表，或 `page.evaluate` 已经返回的数组。返回值要赋给 `globalThis` 才能跨调用使用。`source` 和 `scope` 只在传入字符串时出现。Server 与扩展都支持大回执时，页面求值回执可在 512 KiB UTF-8 JSON 预算内交给 QuickJS。把原行留在脚本里，用 `return` 返回所需片段。

### Browser SDK

| 接口                                                                     | 行为                                                                                                                                                                    |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `browser.pages()` / `browser.page(id)`                                   | 前者异步列出本任务的页面，后者按标识取得页面对象                                                                                                                        |
| `await browser.newPage(url?)` / `await child.close()`                    | 新建和关闭任务页。已关闭页面的标识失效                                                                                                                                  |
| `page.goto(url)` / `await page.info()` / `url()` / `title()`             | 导航只返回回执，完成只表示文档已载入。`info()` 一次返回 url 与 title。`url()` 与 `title()` 各自再调用它，不扫描正文                                                     |
| `page.observe({selector, query})` / `page.act({observation_id, action})` | 观察指定容器，使用本次观察返回的元素引用操作。默认不附后观察                                                                                                            |
| `page.locator(css)`                                                      | 动作定位唯一元素，支持 click、fill、press、select、hover、scroll、read 和 waitFor。`count()` 返回全部匹配数，0 正常                                                     |
| `page.read(options)` / `page.wait(options)`                              | 正文在 `(await page.read()).text`。表格模式返回 `rows`。等待文字、控件状态或表单值                                                                                      |
| `page.frameLocator(css)`                                                 | 在单层同源 iframe 内使用 locator、read、wait、evaluate、`$eval` 或 `$$eval`。子页用 `browser.page(id)`                                                                  |
| `await page.$eval(css, fn, arg, options?)`                               | 在页面内执行 `fn(element, arg)`。`element` 为首个匹配。零个匹配抛出错误，空元素仍会调用函数。多个匹配只传第一个                                                         |
| `await page.$$eval(css, fn, arg, options?)`                              | 在页面内执行 `fn(elements, arg)`。`elements` 为匹配元素数组，`arg` 为 JSON。零个匹配时数组为空                                                                          |
| `sdk.inspect(page, {selector, limit: 1})`                                | 读取 DOM 样本。省略 `selector` 时为 `body`，默认 `limit` 为 1，文本、属性和控件会截断。`include` 加入 `"ax"` 可附带唯一容器的语义观察                                   |
| `sdk.extractTable(page, {selector})`                                     | 沿同一快照续读一张表，返回扁平的 `columns`、`rows`、`coverage`、`source_url`、`snapshot_id`、`truncated`、`captured_rows`。首行命名各列，`header: false` 时首行也是数据 |
| `sdk.keep(rows, {source?, scope?})`                                      | 复制这些 JSON 行。`at(index)`、`slice(start, end)`、`pick(indexes)` 按原下标取回。句柄序列化只含有界样本                                                                |
| `display(await page.screenshot({selector}))`                             | 将截图作为独立的 MCP 图片块交付。可省略参数截取视口，或传 `{clip: {x,y,width,height}}`。截图引用只在本次调用有效                                                        |
| `page.mouse` / `page.keyboard`                                           | 使用视口 CSS 坐标调用 `click(x,y)`、`move(x,y)`、`wheel(deltaX,deltaY,x,y)`。键盘支持 `press(key)` 和 `type(text)`                                                      |

`coverage`、`source_url`、`snapshot_id` 与 `columns`、`rows` 同在顶层，取自这次读取，例如 `loaded_main_document` 或 `loaded_same_origin_frame`。省略 `selector` 时按默认根节点读取。`captured_rows` 是快照中的原始行数，含表头；`rows` 只含数据行。`truncated: true` 只表示该快照在捕获预算处被截断，不表示远端数据已经取完。没有数据行时同时看 `captured_rows` 和 `truncated`。

`page.locator` 的点击、填充等动作每次都重新定位唯一目标。`page.locator(css).count()` 只读取当前全部匹配数，0 是正常结果，不放宽动作的唯一目标要求。这次读取保留当前观察引用，已过期的引用不会被续期。

用 `page.read({mode: "fields", selector: "#settings"})` 核对表单。直接工具 `browser_read` 接受相同的参数。选择器须匹配一个字段或容器。结果包括文本值 `value`、复选框和单选框的 `checked`，以及原生下拉框的 `selected_options`（选项值与标签）。密码及页面遮蔽的值标为 `value_omitted`，隐藏及文件输入不返回。读取最多 50 个字段，截断时返回 `truncated: true`，可用更窄的选择器再读。读取保留原观察引用和到期时间。

### 定位与输入

`page.locator({within: "#item-42", role: "button", name: "加入购物车"})` 按角色和完整的可访问名称定位。`within` 限定唯一 CSS 容器，省略后查找整个文档。控件缺少名称时，观察可能用描述作为显示文本。若 `accessible_name` 为空或显示文本被截断，可改用元素引用。

原生输入回执中的 `input_dispatched: true` 表示已发送输入。要核对页面是否按预期变化，可给 `browser_act` 或 locator 动作传入 `verify`。例如，已知商品数量是 2，点击后检查目标值是否变成 3。

```javascript
const receipt = await page.locator("#sku-42 .add").click({
  verify: { selector: "#sku-42 input.qty", state: "value", value: "3" },
});
return { dispatched: receipt.input_dispatched, matched: receipt.verification.matched };
```

原生动作遇到定位错误时，错误中的 `input_dispatched: false` 表示目标动作尚未投递；`"unknown"` 表示投递过程缺少完整回执。点击原生提交按钮或尝试用 Enter 提交字段时，`form.event` 记录浏览器行为。`invalid` 附带字段和校验提示，`submit` 附带网页是否接管了默认提交，`unconfirmed` 表示缺少事件证据（例如导航销毁了原文档）。网站是否保存，要用结果区的新增记录或确认信息作为 `verify` 条件。草稿中的文字也能命中全文搜索。

核验超时仍保留输入回执。`matched` 为假时先核对实际数量，避免重复点击。核验默认沿用动作所在的 Frame，可用 `verify.frame_selector` 指定其他同源 Frame。定位或核验需要唯一目标时，多个匹配会返回 `target_not_unique`。CSS 语法错误返回 `invalid_selector`，没有定位目标返回 `target_missing`。

`select(valueOrValues)` 使用原生选项的 value。`scroll(deltaY, deltaX?)` 滚动最近的可滚动容器或页面，回执包含实际移动量。按键支持 Enter、Tab、Escape、方向键等命名键和单字符，也支持 `Control+a`（`Ctrl+a`）、`Control+Home`（`Ctrl+Home`）、`Shift+Home` 和 `Shift+End`，组合键拼写不区分大小写。跨源 iframe 会返回 `unsupported_frame`，不会转到主文档重试。嵌套 Frame、文件传输和原生文件对话框暂无专用接口。

局部观察会从选定容器读取无障碍树。后台标签页无需切到前台。若层级太多或有分支无法读取，返回值会标记 `scan.ax_limited: true`，可改选更小的容器。

### CDP 与事件

`help("page.cdp")` 列出支持的命令和事件。`await page.cdp.send("Page.getLayoutMetrics")` 查询当前页布局，`await page.cdp.subscribe("Page.frameNavigated")` 记录导航。扩展管理调试目标、连接和事件开关。原生输入使用 SDK 的操作接口。

```javascript
// 先等监听就绪，再触发请求。两次调用之间，扩展继续收集匹配的响应。
globalThis.watch = await page.network.watch({ url: "**/products*" });
await page.locator("#next").click();
```

```javascript
// 下一次调用读取积累的事件。空列表只表示此刻还没有记录。
const batch = await watch.read();
if (batch.events.length) await watch.close();
return batch;
```

`page.network.watch` 订阅 `Network.responseReceived`。网址过滤支持 `*` 通配符。`read()` 取走未读记录并返回 `dropped`，表示丢失的条数。网络事件只记录请求标识、网址、状态等信息。若仍需等待，保留订阅，下次继续读。每个订阅保留最近 64 条记录。任务不再需要这些事件时调用 `await watch.close()`。页面关闭、调试连接中断或会话结束都会使相关订阅失效。

### 出错时怎样继续

- 逐个 `await` 浏览器操作。`wait_timeout`、定位失败和 `result_too_large` 等错误可用 `try/catch` 捕获。错误对象提供 `code`、`status`、`method` 和 `operation_id`。
- `evaluation_budget_exhausted` 表示 Server 未派发页面求值。`evaluation_setup_timeout` 表示设备收到操作，页面脚本尚未提交。`outcome_unknown` 表示输入或页面脚本可能已生效。先检查页面。显式设置的求值时限先到期且总预算尚存时，可用 `try/catch` 处理设备返回的 `evaluation_timeout`（回执中的 `error.cause.code`），接着读取或观察。其他未确认的步骤会停止后续派发。
- QuickJS 报错时，`last_completed_step` 提供最近一次已返回的浏览器步骤，`steps_completed` 提供总数。求值返回只说明该步骤交回结果。输入投递、原生表单事件和核验结果各有自己的字段。等待条件用 `await page.wait({selector: "#ready"})`，等待一段时间用 `await page.sleep(ms)`。
- 调用结束不会撤销已做的输入或赋值。收到 `runtime_reset: true` 时，旧环境里的函数和数据已失效。可对空闲会话调用 `browser_exec({session_id, reset: true})` 清除脚本环境和订阅，保留任务页。`unread_events_discarded` 给出丢弃的未读事件数。`network_disable_failures` 表示订阅已移除，但部分标签未确认关闭网络监听。取消导致清理中断时，`subscription_cleanup_pending` 表示下次执行前会再次清理。`reset` 与 `code` 不能同时传入。
- 主任务页丢失会返回 `task_tab_missing`。若会话仍有效，使用 `browser_open` 创建任务页。旧子页标识失效会返回 `page_closed`。断连、暂停、会话结束或 Server 重启后需要新建会话。
- 清理失败时，按 `recovery` 提示停止任务并重试清理。`cause` 与 `cleanup_error` 提供诊断。清理完成前暂停接收新任务。

### 执行与数据限制

| 范围     | 限制与处理                                                                                                                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 调用时间 | `timeout_ms` 限制脚本运行时间，默认 20 秒，最长 120 秒。`wait_seconds` 只控制 HTTP 回执等待时间，默认 15 秒，范围为 0–30 秒。等待到期且脚本仍在运行时，回执含原 `operation_id`，可用 `operation_status` 查询或用 `operation_cancel` 取消。                                                       |
| 网页脚本 | `page.evaluate`、`page.$eval`、`page.$$eval` 和同源 Frame 的对应方法继承派发时的剩余时长。可传 `{timeout_ms: 3000}` 缩短单步等待。独立求值默认 10 秒。脚本内的求值回执上限为 512 KiB UTF-8 JSON，旧版 Server 或扩展仍按 24,000 个 JSON 字符处理。超过上限时返回 `result_too_large`。脚本已执行。 |
| 分页     | 每个任务页保留一份 `page.read` 快照，最多 100 万字符。用 `snapshot_id` 和 `offset: next_offset` 续读。文本按字符、表格按行分页，每次最多 200 行。新快照替换旧快照                                                                                                                                |
| 运行环境 | QuickJS 内存 16 MiB。每段代码最多发起 1,000 次调用，单次 RPC 的普通 JSON 数据上限 1 MiB。连续计算有中断限额                                                                                                                                                                                      |
| 模型输出 | 日志最多 100 条、12,000 字符。最终 `value` 超过 24,000 个 JSON 字符时，返回 `value_truncated` 和预览。留在 `globalThis` 里的数据可继续切片                                                                                                                                                       |
| 原行副本 | `sdk.keep` 最多保存 400,000 个 JSON 字符，超出则抛错且不保存。一次 `slice` 或 `pick` 最多 20 行、8,000 字符。样本最多 3 行、2,000 字符，超长行省略而不截短字符串。不写 `complete`。`reset`、会话结束或 Server 重启后消失；导航不会清掉                                                           |

### 原生长按与等待

`page.locator(css).click({hold_ms:1500})` 原生按住鼠标左键 1500 毫秒后释放。`browser_act` 的 `click` 动作同样接受 `hold_ms`（0–10000 的整数，省略为普通单击）。保持期间关闭或取消会话会中断等待并清理任务页。页面导航导致结果未知，不重放。原生长按能否触发点赞、三连等业务行为仍由页面决定，DOM `dispatchEvent` 不能代替原生输入验证。Server 等待动作终态回执的预算为 30 秒，加上显式长按时长及核验超时（核验默认 10 秒），合计最多 60 秒。后观察和 `wait_after_ms` 共用原有预算。设备接受操作的开始期限仍为 30 秒，`browser_exec` 的外层超时独立生效。

`browser_exec` 外层没有 `setTimeout`、`setInterval` 或 DOM 全局。页面条件用 `page.wait` 或 `locator.waitFor`。`await page.sleep(ms)` 仍可暂停 0–10000 毫秒，等待可被取消并计入代码总超时，不计入浏览器步骤数。`page.evaluate`、`page.$eval` 与 `page.$$eval` 在网页里执行且可能写入，提交后会使观察引用失效。`locator(css).count()` 只在页面里计算 CSS 匹配数，不接受调用方脚本，不改页面，也不使观察引用失效。它们都与外层隔离运行时不同。批次后续代码出错不会回滚先前点击，应读取状态后再决定下一步。

### 手动 Device Token 绑定

在连接标签页的「绑定方式」选择「设备凭证」，输入管理台为浏览器设备生成的凭据后验证并连接。Token 默认隐藏，可手动显示；验证成功才替换本地绑定，保留暂停状态并清理旧任务会话，不重放旧操作。HTTP 确认与 Server Origin 精确绑定并保存在设备配置中；worker 独立复核确认，未确认时不发送 Token，也不建立 WS。扩展 CSP 允许 HTTP/WS 连接，实际地址仍由站点权限和绑定确认限制。浏览器授权继续使用 PKCE 与浏览器管理的授权窗口，两种方式取得相同的 Device Key。
