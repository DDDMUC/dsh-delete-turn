# 更新日志 / Changelog

本文档按语言分节；每条对应一个版本号。

## 中文

**0.4.6** —— 修复删除定位、持久化回执与批量删除索引。

- 删除入口按实际挂载的原生 user-actions 槽工作，避免重复按钮和错误落点。
- 共享事件索引快照，保证编辑、批量删除和分叉后的定位一致。
- 持久化回执区分成功、拒绝、超时、错误与未确认状态。

**0.4.5** —— 用户消息的删除入口改走宿主 0.3.0 的官方槽 `conversation.chat.user-actions`（issue #3）。

- 0.3.0-rc.1 起，宿主给「开启一轮的用户消息」提供了
  `conversation.chat.user-actions` 槽（list，scope session，ownerProps
  `{ messageId }`），渲染在宿主自己的操作栏里（复制按钮后）。在此之前，用户消息的
  删除按钮靠 DOM 注入去找 `[class*="_actions"]` 之类的落点 —— 别的插件 shadow 了
  user 行（`dsh-plugin-message-edit` 就是）时选择器匹配不上，按钮就悬浮到行右上角
  （issue #3 的成因）。
- 现在注册该槽：`view.ids`（messageId → seq）里查得到、且 `view.surface` 包含它
  的消息，渲染「删除这条消息」与「删除这一轮」两个按钮；目标直接用
  `{ mode, messageId }` —— 服务端 `resolveTargetSeq` 本来就按 messageId 解析。
  `turnSeqs` 里没有这个 seq 时只渲染「删除这条消息」（与 DOM 路径同一条门）。
- 槽存在时，DOM 注入的用户行只保留多选框（badge-only），同一条消息不会出现两个
  删除按钮。`data-chat-node-key` 等 0.3.0 的兼容路径照旧。
- 槽不存在（0.3.0 之前）、或槽的声明被 shadow 掉（`ctx.slots.inject` 的回调不
  运行 / 被收回）时，DOM 注入的老路径原样生效。
- 新增 6 条测试：surface 上渲染、两个按钮以 messageId 为目标、压缩掉的不渲染、
  turnSeqs 门、槽存在时 DOM 让位、旧宿主保持原样。

123 pass / 0 fail。

**0.4.4** —— 长 session id 不再被拒（issue #12）。

- **截断问题**：`SESSION_ID_RE` 把 session id 限制在 128 字符以内
  (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`)。这个上限**没有任何依据** —— 它既不是宿主的
  规则，也不是文件系统的规则。
- 宿主的 `SessionId` 是 **unvalidated branded string**（`z.string().min(1)` 级别，无上界），
  真正让它变成安全路径的是持久化层的 `encodeSegment`：字符集 `[A-Za-z0-9._-]`，其余
  逐字符转义，`.` / `..` 单独处理。**插件的守卫本该只镜像这个字符集。**
- 于是 `@ggboy123/dsh-paper-reader` 生成的 id（`dpr-<base64url payload>-1`，实测 150–250
  字符）在删除/编辑/重跑时全部返回 400 `invalid session id`。
- **改成 254**：`encodeSegment` 对这些字符不做展开（长度不变），而 255 是 NTFS / APFS /
  ext4 的单个路径组件上限，留 1 个字符余量。
- 字符集不变，所以 `a/b`、`..`、`../etc`、`.hidden`、含空格的 id 仍然被拒。

117 pass / 0 fail（新增 4 条 id 边界测试：169 字符的真实形状、254 上限、255 被拒、路径不安全的仍被拒）。

**0.4.3** —— 删掉回复之后，它前面的思考不再留在屏幕上（issue #10）。

- 问题：删除单条回复后，那一轮的过程行（思考、工具调用）仍留在转录里；再删掉
  提问，它还在。
- 根因：宿主 0.3.0-rc.1 换了过程组的 DOM 契约。
  - 旧版是 `["process", "<memberKey>", "<part>"]`，锚点在第 2 项；
  - 新版是 `["<nodeKey>", "<groupPart>"]`，锚点在第 1 项，**纯 node key 挪到了
    `data-chat-node-key`**，而 `data-chat-flow-key` 成了复合值。
  - 插件只认旧形状，于是过程行一律解析不出锚点、也查不到快照节点 → 既不隐藏、
    也没有按钮，留在屏幕上。
- 改法：优先用 `data-chat-node-key` 取节点 key（旧宿主没有这个属性时回落到
  flow-key，两个版本都成立）；`groupAnchorKey` 同时认新旧两种复合形状；过程组
  的外壳（`data-chat-group-key` / `data-step-process`）跟着「这一轮还剩不剩内容行」
  一起收起来 —— 删掉一轮的回复之后，外壳不该留一条孤零零的横条。
- 三条回归测试，且都验证过「把对应的修复撤掉，测试立刻变红」。测试夹具也一并
  修正：快照的钥匙是节点 key（不是复合 flow-key），包装行不该有自己的快照条目 ——
  否则测出来的东西和真实环境不是一回事。

113 pass / 0 fail。

**0.4.2** —— 空闲会话不再持续写 DOM。

- 问题（issue #9）：会话完全空闲时插件仍在消耗渲染 —— 桌面端约 18% 单核，手机上约 30%
  CPU 且明显发烫。根因是每 2 秒一次的兜底 pass **每一趟都无条件写 DOM**，即使值没变化：
  `classList.add` 一个已存在的 token、`setAttribute` 一个相同的值、`dataset` 赋同一个值，
  全都会产生 mutation 记录并让样式失效。上百行的会话因此每一趟都要写掉数百次属性。
- 实测确认（真实 Chromium）：`classList.add(已存在)` 产生 1 条记录，`setAttribute` 同值
  也产生 1 条 —— 这跟"值没变就不写"的直觉相反，所以必须显式比较。
- 改法：所有写入改成「先比较再写」——
  `injectRowAction` 里的 `aria-pressed` / `aria-label` / `classList` 的几个标记 /
  `dataset` / `style.display`，以及 applyDom 里落在**行**上的 `data-dshdt-turn` /
  `data-dshdt-no-target`（这两处不在 `injectRowAction` 内，第一版漏了，靠真实环境测量
  才找出来）。DOM 最终状态完全一致，行为不变。
- 兜底间隔 `PASS_SAFETY_INTERVAL_MS` 从 2 秒改成 15 秒。这个 tick 是给"观察者看不到的宿主
  变化"准备的自愈网，0.5 Hz 太勤了。
- **实测（真实 Chromium + 真实 client.js，130 行**合成**转录、3 轮无关变更；合成数据，脚本可复现）**：

  | 写入点 | 改前 | 改后 |
  |---|---|---|
  | `class` @ 行 | 1170 | 0 |
  | `aria-pressed` @ 按钮 | 390 | 0 |
  | `class` @ 宿主 | 390 | 0 |
  | `data-dshdt-anchor` @ 宿主 | 390 | 0 |
  | `data-dshdt-turn` @ 行 | 390 | 0 |
  | 合计 | **2733** | **0** |

  （合成转录的规模是脚本参数，换任何机器结果相同；改后剩下的 3 条是测量脚本自己插入的噪声元素，与插件无关。）
- 新增回归测试：一趟「无事可做」的强制 pass 必须产生 **零次** 属性写入（不是"更少"）。
  测试还自检 fixture 真的走到了「删这一轮」那条分支 —— 否则它会在不覆盖
  `data-dshdt-turn` 的情况下静默通过，这正是第一版测试的毛病。

**0.4.1** —— `clear()` 真的取消已排队的帧。

- 问题（issue #8）：`clear()` 只把 `frameHandle` 置空，从不取消已经排队的
  `requestAnimationFrame` / `setTimeout`。构造函数里那句注释写着「`frameHandle`
  exists solely so a later cancel could find the callback」—— 意图在，实现没做。
- 危害比「多渲染一帧」更深：`clear()` 跑在浮层卸载时（切换会话、关闭会话）。那一刻
  队列里可能还压着一帧，而 `clear()` 已经把 refs 清空、把 `pending` 复位。于是新会话
  的 `setInputs` 又排一帧——**队列里两个回调，却只剩一个 handle**，谁先触发谁把 handle
  清掉，另一个就再也取消不掉了。
- 改法：`schedule()` 记下句柄的**种类**（`requestAnimationFrame` 还是 `setTimeout`），
  `clear()` 按种类调对应的取消函数。拿 rAF 的句柄去 `clearTimeout`（或反过来）是静默
  无效操作，所以种类必须存下来——句柄本身在浏览器里一个是整数、一个是 timer 对象，
  在 Node 里又都是整数，看不出来。
- 顺带说明：issue 里「会把旧状态再渲染回去」不会发生 —— refs 已经清空，`run()` 第一行
  就返回。真正的问题是队列与 handle 失去对应关系。

两条回归测试：排队中卸载必须走取消（并验证去掉取消动作后测试会红）；无 rAF 环境下
必须用 `clearTimeout` 而不是 `cancelAnimationFrame`。108 pass / 0 fail。

**0.4.0** —— 删除之后上下文水位真的下降：replace 带上影子价格。

- 问题（issue #7）：删掉消息 / 一个回复步骤 / 一整轮之后，输入框旁的上下文环不下降，
  分解面板的「对话消息」长期偏大且永不自愈。根因在宿主的 `@deepseek-ai/dsh-token-meter`：
  它的投影（`surface-projection` / `breakdown-projection`）只把**紧跟**在
  `compaction/summary` 或 `compaction/prune` 之后的 replace 当作有计量，其余 replace
  一律按**零增量**折叠 —— 新节点不计价、被替换区间也不扣价，被删内容的价格永久留在
  总额里。
- 改法：写完 replace 之前先写一条 `compaction/prune`，用 `shadowedRange` /
  `shadowedSeqs` / `shadowedTokenCount` 把这段区间的价格报出来。价格取自宿主自己的
  估算器（`ctx.tokenMeter.estimateMessage(session.deriveEventMessage(event))`），不自己编。
  这不是绕路：宿主的 `dsh-compaction-tool-result-pruner` 原样这么做，注释写明是给纯
  消费者用的。
- **计量事件与载体一次批量提交**（`Session.append([...])`）。宿主会先把整批过一遍
  `surfaceManager.prepareBatch`，任何一条不合格都在写日志**之前**抛出，一条都不落。
  分开写会出事：计量事件进了日志、载体却被拒，留下的 `compaction/prune` 挂着一条
  永不消费的 claim，下一个 replace 撞上就因为区间不匹配把宿主投影抛崩。
- 只在**支持批量提交**的宿主（`append` 认数组，0.2.2 起）上写计量事件。老宿主退回
  只写载体：价格照旧偏大（就是修这个 bug 之前的行为），但绝不崩。

实测（用宿主自己的 `foldSurfaceProjection`）：写影子价格后，删除让总额降到只剩载体本身；
不写时总额一分不扣、停在删除前，正是 issue 报的现象。106 pass / 0 fail。

**0.3.3** —— 调度器的排队标志改用布尔值，同步 rAF 下不再卡死。

- 问题：`PassScheduler.schedule()` 把 `requestAnimationFrame` 的**返回值**当作「已有一趟排队」的标志，守卫写的是 `!== null`。当环境里的 rAF **同步执行**回调时（测试桩、polyfill、跳过动画的路径），回调先跑完把标志清成 `null`，rAF 随后才返回 `undefined` —— 于是标志变成 `undefined`，`undefined !== null` 成立，此后每一趟都被守卫拦下，这一整个会话再也不会有 pass。
- 改法：判断「有没有排队」改成独立的布尔字段 `pending`，`frameHandle` 只用来记录句柄。同步 rAF 时回调自己把 `pending` 清回 `false`，返回的句柄不参与判断；异步时 `pending` 保持到回调触发，一帧合并一趟的语义不变。`clear()` 一并重置 `pending` / `forced` / `frameHandle`。
- 行为不变：真实浏览器里 rAF 是异步的，合并与门控逻辑一个字没动。

**0.3.2** —— 流式输出不再按帧跑全量扫描（开销不再随出字速度增长）。

- 问题：回复流式输出时，聊天快照每几帧就是一个**新对象**；overlay 的 effect 依赖整个
  快照，并在 effect 里**同步**跑一趟全量 pass。于是每发布一次快照就跑一趟：全文档两遍
  `[data-chat-flow-key]` 查询、逐行 `getBoundingClientRect()`（强制布局）、每个导航标记
  一次 `style.transform` 写入。出字越快、发布越密，开销越大 —— 这就是「一直在输出当前
  步骤时越用越卡」的来源。
- pass 现在由**每会话一个调度器**按帧合并（一帧最多一趟），并用它真正读取的输入门控：
  - `view`：控制器发布过（删除了、账本刷新了、对话框或多选变了）；
  - 节点签名：某个节点的 kind/作用域变了（一步结束、`finalNode` 拿到 messageId、工具卡
    拿到 root seq）；
  - `domVersion`：观察者看到的不属于本插件的节点增删（行挂载、编辑器打开、外部操作栏出现）。
  流式帧这三样都不变，于是每帧只剩一次廉价哈希，不再有 pass。
- 观察者从「每次发布重建一个」改为**每会话一个**：不再每帧断开重连，也不会丢掉一帧的记录。
- **纯文本变更不再唤醒 pass**：文本节点不可能带 flow key、开编辑器或发布操作栏，那只是流式
  markdown 在原地重写。这一条单独就掐断了「出字越快越贵」。
- 账本刷新（`/state`）**不在门控内**：3 秒节流的 fetch 必须照跑，否则转录越长，账本越不知道
  自己新追加的 seq。
- 兜底：每 2 秒一次强制 pass（隐藏标签页不跑），覆盖「没有 childList 变更但布局变了」的情况
  —— CSS 折叠掉的导航标记、插件重载与本实例竞争时被扫掉的宿主 —— 保证页面自愈。
- 新增 9 条回归测试：30 帧流式发布 0 次 pass、文本批次不唤醒、自有节点与文本混在批次里
  也不唤醒（同批次里有宿主元素仍会）、10 条记录一帧合并成 1 趟、视图变化与节点作用域
  变化照跑、门控外仍会请求账本刷新、2 秒兜底照跑。

**0.3.1** —— 落点选择器可配置（issue #3）。

- 问题：用户消息的删除按钮只认宿主自己的操作栏（`[class*="_actions"]`）。当另一个插件
  **接管了** `conversation.chat.node` 的 user 槽位、自己画操作栏时（`dsh-plugin-message-edit`
  发布 `.mtx-actions`，没有下划线），那个片段匹配不上 —— 于是走绝对值定位的兜底分支，
  垃圾桶跑到编辑按钮**上方**；进入编辑态后连操作栏都被拆掉，垃圾桶就压在编辑框右上角。
- 现在落点是**一个可配置的选择器列表**（一行一个，第一个命中的赢），默认
  `[class*="mtx-actions"]`、`[class*="_actions"]`。别的 shadow 插件作者自己往列表里加即可，
  不需要改这个文件、也不需要在升级后被覆盖。
- 落进的哪个选择器会写进 `data-dshdt-anchor`，CSS 按它把 28px 圆形按钮降到该操作栏自己的
  度量（`.mtx-actions` 是 26×26 / 圆角 7）。
- 编辑态不再悬浮：行内出现 `.mtx-editor` / `.mtx-editor-actions` / `.mtx-editor-outside` /
  `textarea` 时，悬浮的那一份直接隐藏；编辑器关掉后观察者会重跑一遍，按钮自己回到位。
  另有一条 CSS 兜底（`:has(.mtx-editor)`）盖住观察者还没赶上那一帧。
- 插件设置页新增「按钮落点选择器」文本框（多行）+「恢复默认」。半行的选择器不会写进存储：
  草稿归草稿，提交以行为单位。
- 存储里的空行会被丢掉；写错到 DOM 会抛的选择器被跳过，不会让整趟 apply 挂掉。

**0.3.0** —— 观察者不再把自己写的变更当成新消息。

- 修改记录：`applyDom` 会往它自己监听的 `document.body` 子树里写注入宿主，
  重新插入宿主本身就是一个 childList 变更，于是每次 pass 都会把下一次 pass
  排上队，循环自持。实测（会话空闲时）：单核长期跑满、连续几十秒不停、出现大批
  超过 50ms 的长任务，每秒数百次宿主移动与样式重算、帧率跌到个位数；最小化
  窗口后降到 5%，是"帧驱动"而非"定时器驱动"的指纹。
- 现在一批 MutationRecord 如果只提到本插件自己注入的节点，就不再排下一次
  pass；提到宿主画的节点（新行、被重渲染的行）仍然照常唤醒。带 `dshdt-` 类
  但由宿主画的行（`data-chat-flow-key`）依旧算外来节点。
- 补了三条回归测试：仅自有节点不唤醒、宿主行唤醒、被本插件加过类的宿主行仍唤醒。

**0.2.9** —— 宿主不再被 `/state` 的重复解码拖垮。

- `/state` 先问宿主要内存快照（`session.snapshotEvents()`），只有冷会话才走
  `readSession`（那条路会把整份日志重新解码并逐条深冻结，20MB 的日志要数秒）。
- 派生结果按**事件数组引用**缓存：日志没动就直接返回上次的 payload，一次计算都不做。
  （不用「事件数 + 末 seq」做键 —— 那个会撞，不同会话拿到同一份结果。）
- 同一会话的并发请求单飞，不做各算各的。
- 前端 `document.hidden` 时跳过刷新；记录往返耗时供退避使用。

**0.2.8** —— 错误不再一律报「任务正在运行」。

- 停止运行中的那一轮失败时，代码从 `busy` 改成 `stop-failed`，并把内核给的原始原因带出来；只有「压缩中」仍然报 `busy`，「停不下来」报 `stop-timeout`。以前内核 API 一变，用户会看到「会话正在进行中」这种误导提示，永远查不到真因。
- 新增 `error.internal` 文案：插件内部异常说明「可能与当前内核不兼容，内容没有被删」。
- 删除窗口计算加了 `withoutHead()` 兜底：万一窗口从头节点（system prompt）开始，把它摘掉再算，整段都是头节点才拒绝。当前内核下不可达，纯防御。



**0.2.6** —— 队列里的待发消息也能撤回了。

- 「已发送、没请求」的消息只存在于宿主输入队列（`agent/inbox/spliced`），日志里没有事件，重启即消失。
  这类行现在注入「撤回排队消息」入口，走 `sessionController.updateQueue({ action: { kind: 'remove' } })`。
- 队列行按 flow key 里的消息 id 匹配；撤回成功后该行隐藏。
- 已落盘的消息仍然走原来的轮次删除。

**0.2.5** —— 官方的复制出现，我们的删除也必须出现。

- 有些行（刚发出的消息）宿主会画出来、snapshot 却还没节点；官方复制照常显示，我们的按钮却因为
  「查不到节点」整个消失。现在 `/state` 额外下发 `ids`（消息 id → seq），客户端在节点缺失时按行 key
  里的 id 反查；key 里只有数字时，取落在 surface 上的最大值兜底。
- 新增回归：snapshot 无节点、key 里带已知 id 的行，仍然注入删除入口。

**0.2.4** —— 多选条的「退出多选」改名「取消」。

**0.2.3** —— 多选工具条不再压住输入框。

- 位置从“输入框正中的大胶囊”改成**输入框上方右对齐的小条**（`right:24px; bottom:150px`），
  体量缩小（12px 字号、5×10 内边距、更轻的阴影），按钮改成小号；
- 多选状态仍然由标题栏的入口开/关，退出与删除都在这一条上。

**0.2.2** —— 设置卡片只挂在包自己的页面上。

- 去掉 `plugins.row.config` 注册：不再给行加「配置」按钮，删除设置只出现在 `#/panel/plugins/dsh-delete-turn`。
- 同一张卡、同一个组件，只有一个入口。

**0.2.1** —— 设置卡片同时出现在包自己的页面上。

- 新增 `plugins.bundle.config` 注册（key 是裸包名）：`#/panel/plugins/dsh-delete-turn` 直接能看到删除设置，不再只能从 `…/dsh-delete-turn/dsh-delete-turn` 那一层进去。
- 与 `plugins.row.config` 注册的是同一个组件，设置只有一份来源。

**0.2.0** —— 多选删除；载体带上「第几次删、删了第几轮」的标注。

- **多选删除**：标题栏常驻入口进入多选，行内出现勾选框，底部浮条报出已选条数；一次请求带走全部目标，宿主侧把相邻窗口融合成一条替换、非相邻的按表面顺序依次落地，任何一次拒绝都不会只删一半。
- **载体标注**：载体 `source` 现在写 `op: 'delete'`、`turn`；**整轮删除**额外写 `deletedTurn` 与 `deleteIndex`。有了这两个字段，任何读者都能还原「可见轮 ↔ 日志轮」：
  `可见轮(L) = L − #{ 已删日志轮 < L }`。同一批里删多轮时，每条载体各占一个递增的 `deleteIndex`。
- **兼容**：路由、错误码、`/state` 既有字段不变；旧日志照读，旧载体只是没有新字段。

**0.1.15** —— 设置卡导出给组合包。

- **设置卡导出**：`exports.ConfigCard`（就是 `AskBeforeDeleteOption` 那个组件）现在对外导出，于是聚合包 dsh-as-aistudio 能在自己的插件页上渲染**这同一张卡**，而不是照着重画一份。同一份「删除前询问」、同一份存储键，两个入口不会漂移；单独装本插件时那张卡仍在本插件自己的行上。

**0.1.14** —— 修复：轮次导航不再被误删，空槽会被补上。

- **静默载体按会话判适配器**：删除载体原来在加载时只看 `dsh-llm-pi-ai` 是否打了 `dsh-delete-turn:skip-empty-user`，所以用 DeepSeek 适配器的宿主也一直写零宽空格 —— 模型能看到它。现在按会话日志里的 `model/selection` 取 provider，再查 `ctx.llm.adapters` 里该 provider 的适配器是否原生丢弃空 user/assistant 消息（DeepSeek 适配器有 `prepareExtensions`，pi-ai 没有），是就用空载体，判不出来仍旧用零宽兜底。
- **误删**：官方「轮次导航」的标记按**它在导轨里的位置**编号（`跳转到第 N 轮` 的 N 是位置，不是日志回合号）。在只加载了后段回合的会话里，「第 1 轮」可能对应日志里很靠后的回合；旧逻辑把 N 当回合号去匹配 `data-chat-turn`，于是把**存活的**标记当成空回合隐藏 —— 实测出现过「对话视图还有十几轮、导航只剩两三个」以及长会话导航整条空掉。
- **与对话视图对齐**：导轨给会话里每一轮留一个标记，`跳转到第 N 轮` 的 N 就是真实轮号（之前误当成位置序号，所以会误隐藏）。现在按**行是否可见**判断一轮会不会出现在对话视图：有行且全部隐藏 → 隐藏它的标记；其余标记按序重排并在宿主自己的梯子里居中；**容器高度保持宿主原值**（宿主虚拟化按它测量窗口，改小会让后面的标记被卸载）；完全没有行的轮次（只是没加载）保持不动。
- **测试**：73 全绿。

**0.1.13** —— 两处行为变更：生成中删除会先停止该回合；窗口里夹着别的内容时改为强制确认。

- **生成中删除 = 先停止，再删除。** 以前回合进行中只回一句"请等回复结束"。现在点删除会走官方 `sessionController.cancel`（与你按停止键同一条路，**保留排队的输入**），等这一轮真正收尾（`turn/end` 落地）后再删；默认等待上限 15 秒，超时返回 `stop-timeout` 并提示稍后再试。正在压缩（没有"停止"语义）或停止被拒时仍拒绝并说明原因。
- **窗口里夹着别的内容不再直接拒绝，改为强制询问。** 整轮/回复删除的窗口若还覆盖到"别的插件留下的、**有可读内容**"的节点，第一次请求只回报会多删 N 项（`range-not-clean` + `details.foreign`），客户端据此把确认框切成强制询问（主按钮「一并删除」），你确认后才带 `force` 真正执行。自有占位符与其他插件的静默载体仍免费骑过，不打扰。
- **文档**：更新日志拆到独立的 `CHANGELOG.md`（中英分节），README 保留链接；该文件已加入 `files`，随包发布。
- **测试**：64 → 72 全绿。

**0.1.12** —— 两处修复：整轮删除后失败卡不再残留；系统提示词头的保护规则改为按窗口判断。

- **修复：整轮删除后，回合级的披露行（「处理失败」「已思考」「重试」等）不再留在屏幕上。** 这些行是按「回合」画的、不挂在被遮蔽的节点上，所以删光一轮的内容后它们会变成孤儿。现在：某一回合只要没有可见的内容行，它的披露行（`turn-error` / `model-retry` / `turn-tail` / `turn-process`）一并隐藏。
- **修复：系统提示词头的保护规则改为「窗口不得覆盖 surface 节点 0」。** 宿主每轮都会重写系统提示词头，重写后的头带的是「当前轮号」；旧的「头所在轮不可删」判据会**误拒当前轮**（真实会话上复现：该轮的提问不在 `turnSeqs` 里）。现在头本身仍不可删，但引入它的那一轮可以正常整轮删除（头被排除在窗口外、留在原位）。
- 顺带：README 里测试用的真实会话 id 隐去。

**0.1.11** —— 整轮删除改为单次范围替换（移除 `mode: 'splice'` 的重放实现）。三种原 mode 一个字节未改。

- 入口不变（用户消息行上第二个按钮，文案改为「删除这一轮」），删除只做一次普通的 `replace`：窗口 = 这一轮自己的全部表面节点，后面的轮次原地保留，**不重放、不重编号、不碰代理循环**。
- 「接上后面」过去靠重放后续轮次；现在后续轮本就不动，所以对话视图与模型上下文的结果一致，而日志更小、轮号不再被抬高。
- 移除 `buildSpliceReplayWrites`、`planSplice`、`spliceableSeqs`、`syncLoopTurn` 与响应里的 `spliceId`/`replayTurns`/`sync`；`/state` 的 `spliceSeqs` 更名为 `turnSeqs`（由 `turnableSeqs` 广告，逻辑不变：广告即承诺）。
- 兼容性不变：载体仍是 `plugin:dsh-delete-turn` + 无可读内容，dsh-rerun-turn 仍把它认作「已退役的提问」。

**0.1.9** —— 新动作：整轮删除并接上后面（`mode: 'splice'`）。现有三种 mode 的行为一个字节未改。

- **新动作**：用户消息行上多一个入口（路由新增 `mode: 'splice'`），一次写两类事件：① 一条 turn-less 的替换载体，遮蔽**被删轮的第一个节点 → 当前面最后一个节点**；② 把它之后的每一轮**逐事件重放**成新轮次（新轮号 = 日志的 `nextTurn`、新消息 id、`sourceEventSeqs` 重映射到副本、丢弃 `usage`/内嵌 stream、工具调用只成对复制、`TOOL_NOT_STARTED` 修复保持精确形状、系统消息与纯记账事件不复制）。重放实现与 `dsh-rerun-turn` 的 `buildReplayWrites` 等价（本仓库独立：是抄写，不是跨包 import），另加「丢掉只装系统消息的空步骤、保留步骤重新连续编号」。
- **循环计数器**：重放写完的同一 tick 里把代理循环的空闲轮号计数器同步到日志的真实最大轮号（与 `dsh-rerun-turn` 的 `syncLoopTurn` 等价）。不做这一步，循环的下一次提问会复用重放占用的号，日志随后冷读失败。
- **对话视图的验收**：用平台自己的折叠算（`session.surface.nodes` + `deriveEventMessage`）—— 折叠后是 A + 载体 + C′ + D′，载体是折叠里唯一多出来的空节点（客户端按 `hiddenVia` 隐藏它那一行），所以画出来就是 A、C′、D′。在一份上万事件的真实长会话上实测：删掉中间某一轮之后，它之后各轮的节点全部退场、再重放成新的轮次，`session.surface.nodes` 少一个节点，节点的可见文本多重集**只少了被删那一轮的两行**（逐行比对，无重复、无缺口）。
- **只用真实校验器验收**：新增 `test/contract.test.js`（3 例，需要已安装的 `@deepseek-ai/dsh-session` / `-format-catalog`，解析见 `tools/dsh-modules.mjs`）与 `tools/verify-real-session.mjs`（对真实会话跑一次，可重复）。两者都用平台的 `sessionFormatCatalog.createRestore` **严格冷读**证明整份日志（含重放、以及之后循环自己开的新轮）仍然合法；两条负向控制：只遮蔽被删的那一轮 → 折叠后 C、D 各出现两次（校验器看不出来，由断言抓住）；重放沿用原轮号 → 冷读拒绝 `turn/start does not open the expected turn`。
- **广告即承诺**：`/state` 新增 `spliceSeqs`，客户端只在被广告的行上显示入口；真实会话上每一处广告都可规划。
- **测试**：38 → 62 全绿（纯逻辑 11、宿主路由 4、真实校验器 3、客户端 DOM 6）。

**0.1.7** —— 重新 apply 时清理自己的注入节点（互操作契约 I3）。只修 Bug，交互语义不变。

- **修复：插件被重新 apply（HMR / 插件开关 / bundle 组重载）时不再堆出幽灵按钮**。每次 apply 都是新的模块实例、新的 `WeakMap`，而上一次 apply 注入的宿主还留在行里，于是同一条行上叠出多个删除按钮——真机 CDP 只读探针曾在同一行数到 3 个 `.dshdt-action-host`。现在：①注入前先按命名空间属性 `[data-dshdt-action-host="1"]` 查一次已有宿主，找到就**复用同一个节点**（不 remove + re-insert），上一版留下、还没有属性的旧节点按 `.dshdt-action-host` 兜底认领并补上属性；②行内宿主与思考卡宿主分别用 `data-dshdt-action-host` / `data-dshdt-think-action` 认领，行不会把思考卡里的步骤按钮抢走；③`ctx.effect` 的清理函数里按命名空间属性**全局扫掉**本插件注入的宿主（槽根节点也带上了命名空间标记），只删自己的节点，宿主的按钮与兄弟插件的节点一律不动。新增 4 条 `test/client.test.js` 用例覆盖「apply → dispose → 再 apply」与两个实例同时在场的时序。

**0.1.6** —— 隐藏归因（互操作契约 I4）。只修 Bug，交互语义不变。

- **修复：兄弟插件隐藏的行，本插件不再替它显示出来**。旧的「恢复可见」分支无条件把 `row.style.display` 清成 `''`——那一行若正被 **dsh-edit-turn**（`data-dshet-hidden`）或 **dsh-rerun-turn**（`data-dsrr-hidden`）按归属属性隐藏着，本插件一恢复就把别人的隐藏一并抹掉（行「复活」）。现在按契约 §4 在本地拷入 `foreignHideOn(row,'dshdt')`：交还自己那份归属属性与折叠样式之前先确认没有别的归属属性，有则**保持 `display:none`**，等对方自己解除；轮次导航标记同理，别人声明隐藏的回合不再留下跳转点。新增 `test/client.test.js`（用 DOM stub 加载真实 client bundle，8 例）。

## English

**0.3.3** —— the scheduler's queue flag is a boolean, so a synchronous rAF cannot wedge it.

- The problem: `PassScheduler.schedule()` used the **return value** of `requestAnimationFrame` as the "a pass is already queued" flag, guarding with `!== null`. When the environment's rAF runs its callback **synchronously** (a test stub, a polyfill, a reduced-motion path), the callback clears the flag to `null` before rAF returns `undefined` - so the flag ends up `undefined`, `undefined !== null` holds, and every later pass is refused for the rest of the session.
- The fix: "is a pass queued" is now its own boolean field `pending`, with `frameHandle` kept only to record the handle. A synchronous rAF clears `pending` from inside the callback and the returned handle takes no part in the check; with an asynchronous rAF `pending` stays set until the callback runs, so coalescing to one pass per frame is unchanged. `clear()` resets `pending` / `forced` / `frameHandle` as well.
- No behaviour change: in a real browser rAF is asynchronous and the coalescing and gate logic is untouched.

**0.3.2** —— a streaming reply no longer costs one full pass per frame.

- The problem: while a reply streams, the chat snapshot is a NEW object every few
  frames, and the overlay's effect depended on the whole snapshot and ran a full
  pass **synchronously** from that effect. So every publish ran one: two
  document-wide `[data-chat-flow-key]` queries, a `getBoundingClientRect()` per row
  (forced layout) and a `style.transform` write per rail mark. The faster the
  output, the denser the publishes, the higher the cost - exactly the "it gets
  heavier while the current step keeps streaming" report.
- The pass is now coalesced to one per frame by **one scheduler per session**, and
  gated on the inputs it actually reads:
  - `view`: the controller published (a deletion landed, the ledger refreshed,
    the dialog or the selection changed);
  - a node signature: a node's kind or scope changed (a step finished and its
    `finalNode` gained a message id, a tool card got its root seq);
  - `domVersion`: the observer saw a node it cannot attribute to this plugin
    added or removed (a row mounted, an editor opened, a foreign strip appeared).
  A streaming frame changes none of the three, so a frame costs one cheap hash
  and no pass.
- One observer per session instead of one per publish: no reconnect every frame,
  and no frame's records dropped by the teardown.
- **A text-only batch no longer wakes a pass**: a text node cannot carry a flow
  key, open an editor or publish an action strip - it is streamed markdown being
  rewritten in place. This alone is what decoupled the cost from the token rate.
- The ledger refresh (`/state`) stays **outside the gate**: the 3 s throttled fetch
  must keep running, or a growing transcript would never learn its own new seqs.
- Backstop: a forced pass every 2 s (skipped while the tab is hidden) covers
  "layout changed but no childList mutation" - a rail mark whose row collapsed by
  CSS, a host swept by a reload racing this instance - so the page self-heals.
- Nine regression tests: 30 streaming publishes run 0 passes, a text batch does not
  wake one, a batch of our own node plus text does not either (a foreign element in
  the same batch still does), ten records in a frame collapse into one pass, a view
  or node-scope change still runs one, the ledger refresh still fires when the pass
  is gated out, and the 2 s backstop still runs.

**0.3.1** —— the landing-spot selectors are configurable (issue #3).

- The problem: the delete action for a user message only recognised the host's own
  action strip (`[class*="_actions"]`). When another plugin **shadows** the
  `conversation.chat.node` user slot and draws its own strip
  (`dsh-plugin-message-edit` publishes `.mtx-actions`, no underscore), that
  fragment matches nothing - so the absolute-positioning fallback took over and
  the trash landed *above* the edit button; once the row entered edit mode even
  the strip was dismantled and the trash sat on the editor box's top-right corner.
- The landing spot is now a **configurable selector list** (one per line, first
  match wins), defaulting to `[class*="mtx-actions"]` and `[class*="_actions"]`.
  A shadow plugin's author adds their own entry instead of patching this file and
  losing it on the next upgrade.
- Which selector a host landed in travels back on `data-dshdt-anchor`, so CSS can
  shrink the 28px circle to that strip's own metrics (`.mtx-actions` is 26x26 /
  radius 7).
- No floating while editing: when the row holds `.mtx-editor` /
  `.mtx-editor-actions` / `.mtx-editor-outside` / a `textarea`, the floating host
  hides; the observer re-runs a pass once the editor closes and the button returns
  by itself. One CSS backstop (`:has(.mtx-editor)`) covers the frame the observer
  has not reached yet.
- The plugin settings page gains a multi-line "Action strip selectors" field and a
  "Reset to defaults" button. A half-typed line is never committed: the textarea
  holds a draft and commits per line.
- Blank entries from storage are dropped; a selector the DOM rejects is skipped
  instead of taking the whole apply pass down.

**0.3.0** —— the observer no longer treats its own writes as news.

- The transcript overlay observes `document.body` to pick up rows the host
  appends, and `applyDom` writes injected hosts into that same subtree.
  Re-inserting a host is itself a childList change, so every pass queued the
  next one and the loop never settled. Measured live on a long idle transcript:
  one core pegged for tens of seconds at a stretch, long tasks piling up, host
  moves and style recalculations in the hundreds per second, and frame rate
  collapsing to single digits. Minimising the window made it fall away - the
  fingerprint of a frame-driven loop, not a timer.
- A MutationRecord batch that names only nodes this plugin injected no longer
  schedules a pass. A batch naming a node the host drew (a new row, a
  rereendered row) still does, and a row that carries `dshdt-` classes but was
  drawn by the host (`data-chat-flow-key`) still counts as foreign.
- Three regression tests: self-only batch ignored, host row wakes the pass,
  classed host row still wakes it.

**0.2.9** —— the host is no longer hammered by repeated `/state` decodes.

- `/state` asks the host for its in-memory snapshot first (`session.snapshotEvents()`);
  `readSession` (which re-decodes the whole log and deep-freezes every event — seconds
  for a 20 MB log) is only used for cold sessions.
- Derived results are cached by **events array identity**: an unchanged log returns
  the previous payload without recomputing. (A `length:lastSeq` fingerprint collides
  — different sessions can produce the same pair and receive each other's payload.)
- Concurrent requests for one session share a single computation.
- The client skips refreshes while `document.hidden`, and records round-trip cost
  for backoff.

**0.1.15** — the settings card is exported for composing bundles.

- **Settings card export**: `exports.ConfigCard` (the `AskBeforeDeleteOption` component) is now exported, so the composing bundle dsh-as-aistudio renders **that same card** on its own plugin page instead of re-implementing it. One `ask before deleting` preference, one storage key, and the two surfaces cannot drift; installed on its own, the card stays on this plugin's own row.

**0.1.14** — fix: rail marks are no longer removed by mistake, and empty slots are closed.

- **The wrong hiding**: `跳转到第 N 轮` carries the **real turn number**, and the old code read it as a position. In a windowed session the two disagree, so the number was matched against `data-chat-turn` and **live** marks were hidden as if their turn were empty - observed as a ten-turn transcript left with two marks, and a blank rail in long sessions.
- **Aligned with the view**: the rail keeps one mark per turn and the number in `跳转到第 N 轮` is the real turn (the old code read it as a position, which hid live marks). A turn is "in the view" when it has at least one visible row: turns whose rows are all hidden lose their mark and the remaining marks are re-spaced, centred inside the host's own ladder; the container keeps the host's height (its virtualisation measures that height, so shrinking it unmounts the marks past the new window); a turn with no row at all is merely unloaded and keeps its mark.
- **Tests**: 73 green.

**0.1.13** — two behaviour changes: deleting during a running turn now stops that turn first; a window that covers someone else's content now asks for a forced confirmation instead of refusing.

- **Deleting during a running turn stops it first.** It goes through the official `sessionController.cancel` (the same path the UI's own stop button uses, **queued inbox preserved**), waits for the turn to actually close (`turn/end` landed), and only then deletes. The wait is bounded (15 s default) and reports `stop-timeout`; a running compaction (which has no stop semantics) or a refused stop is still reported with a reason.
- **A window that also covers someone else's readable content is no longer refused outright - it asks.** The first request only reports how many extra nodes it would remove (`range-not-clean` + `details.foreign`); the client turns that into a forced confirmation (primary button "Delete all of it") that re-submits with `force`. Own placeholders and other plugins' silent carriers still ride along for free.
- **Docs**: the changelog moved to its own `CHANGELOG.md` (zh/en sections), linked from the README and shipped in the package (`files`).
- **Tests**: 64 → 72.

**0.1.12** — two fixes — (1) turn-level disclosure rows (failure card, process disclosure, retry notice, turn tail) are now hidden once their turn has no visible content row left; they are drawn per turn, not per surface node, so a whole-turn delete used to leave them orphaned; (2) the system-prompt-head guard is now window-based ("the window may never cover surface node 0") — the host rewrites the head every turn and the rewritten head carries the current turn number, so the old "the head's turn cannot be deleted" test falsely refused that turn on real sessions. The head itself stays undeletable; the turn that introduced it is deletable. Also: the real session id in the README is withheld.

**0.1.11** — the whole-turn delete is now a single ordinary range replace (`mode: 'turn'`): window = the turn's own surface nodes, one turn-less carrier, later turns untouched — no replay, no renumbering, no loop counter. `buildSpliceReplayWrites` / `planSplice` / `spliceableSeqs` / `syncLoopTurn` are gone; `/state` advertises `turnSeqs`. Carrier interop with dsh-rerun-turn is unchanged.

**0.1.9** — a new action, `mode: 'splice'` — delete one whole turn (prompt included) and replay every later turn back as fresh events under new consecutive turn numbers. Two writes: one turn-less replacement carrier over the window "the deleted turn's first node → the last surface node", then event-by-event replays of the tail (fresh turn numbers from the log's `nextTurn`, fresh ids, `sourceEventSeqs` remapped onto the copies, `usage`/streams dropped, tool calls copied only as complete pairs, `TOOL_NOT_STARTED` repairs kept exact, system messages and log-only records skipped). The replay is a copy of dsh-rerun-turn's `buildReplayWrites` (the repos are independent), plus dropping steps that held nothing but a system message and renumbering the rest. In the same tick as the last write the agent loop's idle turn counter is re-pointed at the log's true last turn (`syncLoopTurn`, equivalent to the sibling's), without which the loop's next prompt would collide and the log would stop passing its cold read. Acceptance is measured on the platform's OWN fold (`session.surface.nodes` + `deriveEventMessage`): A + carrier + C′ + D′, where the carrier is the one extra node the fold adds and the client hides its row via `hiddenVia` — so the transcript draws A, C′, D′. Verified on a real long session: deleting a middle turn retires the nodes after it, replays them under fresh numbers, and moves `session.surface.nodes` down by one while the visible-text multiset loses exactly the deleted turn's two rows (every row compared, no duplicate and no gap). The strict cold read (`sessionFormatCatalog.createRestore`) accepts the whole log plus the loop's next turn, and two negative controls are asserted: shadowing only the deleted turn duplicates C and D (the validator cannot see it — the assertion catches it), while a replay that reuses the original turn numbers is refused with `turn/start does not open the expected turn`. `/state` now advertises `spliceSeqs`, computed by the same window check the route plans with, so the UI entry cannot become a doomed click (every advertised row on a real session was plannable). The three original modes are untouched; 38 → 62 tests.

**0.1.7** — re-applying the bundle (HMR, plugin toggle, group reload) no longer stacks ghost buttons — every injected host carries `data-dshdt-action-host="1"` (a reasoning host additionally `data-dshdt-think-action="1"`), an injection adopts the host a previous apply left in the row instead of adding a second one, and the `ctx.effect` teardown sweeps every node this plugin injected, matched by its own namespace, while host and sibling nodes are left alone. 4 new `test/client.test.js` cases cover apply → dispose → apply.

**0.1.6** — rows another plugin is keeping hidden are no longer revealed by this plugin's restore pass — a local `foreignHideOn(row, 'dshdt')` (contract §4) leaves `display:none` in force while `data-dshet-hidden` / `data-dsrr-hidden` is present, so a sibling's hide survives until the sibling lifts it; the turn-navigation rail no longer keeps a jump mark for a turn another plugin declared hidden. New `test/client.test.js` loads the real client bundle against a DOM stub (8 cases).
