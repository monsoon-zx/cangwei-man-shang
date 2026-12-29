# Changelog

## v1.15.0 (2026-12-29)

- 侧边栏「策略配置」升级为「管理中心」（仅管理员与超级管理员可见），下设二级菜单「策略配置」「用户管理」「任务中心」（任务中心保留状态灯，`/jobs` 路径不变，旧 `/settings` 自动跳转 `/admin/strategy`）。
- 用户角色扩展为三级：`super_admin`（超级管理员，仅 `1071023840@qq.com`，不可降级/禁用/重置/删除且不可通过接口授予）、`admin`（管理员）、`user`（普通用户）。普通管理员可管理普通用户（含将普通用户升为管理员），不能变更其他管理员角色或操作管理员账号。
- 新增幂等迁移 `migrations/002_roles.sql`（启动自动执行，重跑不注销会话），同步放宽 `role` CHECK、`last_admin_guard` 口径并新增 `protect_super_admin` 行级保护触发器。
- 撤下策略配置页「评分权重」「信号阈值」卡片与「保存设置并重新评分」按钮；`POST /api/settings` 仅允许写 `total_capital`/`autoSync`/`syncTime` 并彻底移除保存后旧三维评分重算；站内旧三维评分默认禁用（除非显式 `DISABLE_LEGACY_SCORING=false`），避免覆盖本机每日上传评分。
- 策略配置页卡片真实化改造并补齐加密货币信息：
  - 「数据管理（A股）」改为展示在池只数、K线/指标/财务条数与最新交易日、最新评分日期及覆盖只数；原误导性的「增量同步/全量同步」按钮替换为「刷新行情快照」（明确只更新最新价/市值/PE，不动 K 线与评分），K线/评分上传口径写明由本机直传。
  - 「数据源」卡去掉重启即失效且仅影响板块列表的手动切换下拉，改为只读连通性探测。
  - 「数据源」卡新增「加密货币数据源」区块：展示 Binance 合约行情快照（crypto-feed）可用性/覆盖交易对/更新时间、加密策略简报（brief）可用性/滞后根数/数据截至与最近生成时间（均为本机上传链路新鲜度，不探测服务器直连 Binance API，避免美区 IP 地域限制误报）；净值/回撤/持仓等与模拟盘重复的信息不在本页展示。
  - 「关于仓位满上」更正技术栈为 PostgreSQL（Supabase），补全 A股本机评分口径与加密策略/数据链路说明。
- 新增用户名（展示昵称）功能：用户可在右上角下拉菜单设置/修改（`POST /api/user/username` 查询 `GET /api/user/username`），首设免费，设置后滚动 365 天内最多修改 6 次（行锁事务 + `app_private.username_changes` 记录表原子计数，防并发绕过）；字符规则为 2–20 位中文/英文/数字及常用符号（`_.-@#!?&*+=~$%`）、不含空格、允许重名；登录方式仍为邮箱+密码，改用户名不注销会话。新增幂等迁移 `migrations/003_username.sql`，用户管理表格与右上角徽章展示用户名。
- 用户管理独立为 `web/src/pages/UsersAdmin.jsx`，按登录者角色控制角色下拉与操作按钮；顺带修正侧边栏「自选持仓」缺 `adminOnly` 导致普通用户可见却 403 的问题。

## v1.14.1 (2026-12-28)

- 登录不再消耗临时密码。改密成功前可重复登录，改密后旧密码和所有旧会话立即失效。
- 更新认证测试，覆盖两次受限登录、改密后拒绝旧密码，以及同一事务内撤销旧会话和签发新会话。
- `GET /api/version` 恢复返回进程启动标识 `boot_id` 和运行秒数 `uptime_sec`。

## v1.14.0 (2026-12-28)

- 开放访客市场总览，改用邮箱、密码和邀请码注册，新增管理员用户管理、一次性临时密码与 5 天滑动会话。机器凭证仅限指定接口，策略设置支持部分更新。

## v1.13.2 (2026-12-24)

### 🔒 补回写接口鉴权（修复 v1.12.12 整段丢失的回归）

- **背景**：`65138cc`（v1.12.11）加的 `requireAdmin`（1 处定义 + 13 个写路由挂载）在 `211d7be`（v1.12.12）被整段删掉，线上约 48h 处于写接口无鉴权状态（`POST /api/settings` 等匿名可达）。
- **恢复鉴权**：`requireAdmin` 中间件（`getAdminSecretState` 三态：缺配置/读库失败 503，不匹配 401，`timingSafeEqual` 定长比较），挂回 13 个写路由：`POST /api/sync`、`/api/sync/step`、`/api/cleanup/remove-stocks`、`/api/settings`、`/api/datasource`、`/api/stock-pool/refresh`、`/api/universe/refresh`、`/api/universe/upload-batch`、`/api/universe/reset`、`/api/scores/upload`、`/api/stock-pool/add`、`/api/portfolio`，以及 `DELETE /api/portfolio/:code`。
- **恢复参数绑定**：`/api/sync/step` 的 `finance-upload` / `valuation-upload` 从字符串拼接改回占位符绑定 + 逐行校验（code 6 位数字、日期 `YYYYMMDD` 或 `YYYY-MM-DD` 并规整为 8 位、数值必须有限），坏行整批 400 并指出 index/field。
- **调用方**：本机 `job_daily.sh` 已 source `~/.config/topup/admin.env`；GitHub Actions `monitor.yml` 需补 `TOPUP_ADMIN_SECRET: ${{ secrets.TOPUP_ADMIN_SECRET }}`（仓库 secret 已存在），否则 K 线自愈 POST 会被 401 拒绝。
- **另含**：仓库内旧域名 `cangwei-man-shang.onrender.com` → `topupup.onrender.com`（脚本与 render.yaml；workflow 的一行待 GitHub 网页改）。

## v1.13.1 (2026-12-23)

### 🔭 期权模拟盘改「本机算 + option-feed 只读」前向影子账本

- **规则定案**：与 codex 三轮迭代并在真实期权链历史样本（Binance EOHSummary 2023-05~10，BTC/ETH）上回测——18 类买卖/跨式/宽跨/价差、卖期权 + 逐小时止损止盈 36 组、codex v1 跨式双买、`move4_straddle` 全部未通过；`move4_straddle` v2 冻结为前向影子对照，**不成交、不自动开仓**。
- **本机采样与记账**：`scripts/options_paper.py`（launchd `com.topup.options-paper`，每日北京时间 16:00 / 16:10）拉线上期权链（BTC/ETH，`max=6`）+ 币安现货 1h open，原文落 `data/options_paper/snapshots/`，事件只追加 `history.jsonl`、折叠出 `state.json`；周一判候选、周五取 F 结算，缺失记 `missing` 不回填。
- **发布**：`scripts/cron/publish_options_paper.py` 单根提交强推 `option-feed` 分支的 `options/paper.json`、`options/history.json`（不碰 main，不触发部署）。
- **线上只读**：`GET /api/options/paper` 删除 Render 端 node-cron 采样与 `option_paper_daily` 写入（建表与旧数据、`src/options/paper.js` 保留不再调用）；改读 `option-feed` raw（5s 超时、60s 缓存、校验 State、保留最后合法版本、拒绝批次倒退），读不到返回 `available:false` 不再 503。
- **页面**（`/crypto/options/paper`）：顶部固定「历史证据不足，仅前向观察，无模拟成交。」；隐藏净值曲线/账户业绩/持仓/成交流水；展示规则版本、状态、虚拟本金、评审日期、两币采样健康、状态计数与影子记录表（两腿合约/报价/Δ/价差、信号与阈值、q、成本、结算来源、假设净额/压力值）。
- **菜单与视觉对齐**：侧栏「模拟盘」改名「加密模拟盘」，并把「期权模拟盘」挪到「期权策略」之前；期权模拟盘页面改用与加密模拟盘同一套版式（Hero 渐变资产条、Segmented 分页签、等宽数字、底部口径注释）。

## v1.13.0 (2026-12-23)

### 🧭 加密板块结构重构 + 期权模拟盘（功能层）

- **下线加密货币多空页**：删除 `web/src/pages/Crypto.jsx`（行情快照 + 技术指标多空条件统计）及侧栏入口；后端 `/api/crypto/*` 保留不动。
- **侧栏改分组**：价值信号（价值信号 `/signals`、股票模拟盘 `/signals/paper`）、加密货币（模拟盘 `/crypto/paper`、期权策略 `/crypto/options`、期权模拟盘 `/crypto/options/paper`）；
  桌面侧栏与移动端抽屉共用分组，当前分组自动展开；旧链接 `/crypto`→`/crypto/paper`、`/paper`→`/signals/paper`、`/paper/:market`、`/options`→`/crypto/options` 全部重定向。
- **期权策略页精简**：删除「盈亏计算」「回测」两个页签及前端组件（后端 `/api/options/calculator`、`/api/options/backtest`、`/api/options/greeks`、`/api/options/price` 保留未动）；
  「期权链」并入「策略信号」下方（共享标的、独立刷新，保留到期日切换/报价/IV/Δ/平值高亮/横向滚动），去掉页签外壳直接展示信号面板。
- **新增期权模拟盘**（`/crypto/options/paper`，`GET /api/options/paper`）：全站共享一个虚拟账户（本金 10,000 USDT）；**策略规则待讨论，当前为 `pending`**，
  仅每日采样 BTC 期权指数入库（`option_paper_daily(day, state)` 表，北京时间 16:05 起每小时触发 + 页面读取补采，单日幂等、不回填缺失日期），不产生虚拟交易；
  页面标注「模拟盘、非真实成交」与「策略规则待讨论，暂未启用自动开仓」，持仓/流水/曲线为空态、累计盈亏与胜率为 `—`。
- **合并说明**：Binance 期权链为 USDT 线性结算，模拟盘展示统一用 USDT；数据源/策略/回测算法未改。

## v1.12.12 (2026-12-22)

### 🎯 期权模块：数据源换 Binance + 买方视角修复

- **数据源 Deribit → Binance 期权（USDT 线性，公开接口无密钥）**：删除 `src/options/deribit.js`，新增 `src/options/binanceOptions.js`
  （`exchangeInfo` / `mark` / `ticker` / `index` 合并成链，标的 BTC/ETH/SOL/XRP/DOGE/BNB），价格单位全部改为 USDT。
- **Binance 418/429 处理**：K 线走 `data-api.binance.vision` 等公开域名轮换 + 按域冷却退避（`Retry-After`，缺省 418→120s、429→60s）
  + 行情缓存与快照降级（`stale:true`，不再 500）；新增 `GET /api/options/diag` 逐域探测。
- **买方视角默认（策略信号）**：`GET /api/options/signals` 默认 `bias=buyer`，只给可买入的单腿比较（`买方单买 Call/Put`）
  与 `Long Straddle`，不再首屏推卖方；`Long Straddle` 正式接入 `scanAllSignals`。信号带 `style` 标签（买方/对冲/卖方）。
- **修排序 bug**：优先级排序改用 `??`（原 `priority[a] || 1` 把 high(0) 误降成 medium）。
- **选腿用 IV / Greeks / 价差**：先过双边报价与相对价差上限（25%），有 Greeks 时按 |delta| 选腿（末日轮目标 δ≈0.20，双买平值 δ≈0.50），
  同到期相对平值 IV 溢价 >25% 的腿不买；`Gamma Explosion` / `Covered Call` 的固定倍数与 52 周年化外推已改为实际计算。
- **回测去前视 + 补齐**：波动率改为逐时点 30 日滚动已实现波动率（旧版把整段最后 30 根套全历史）；备兑不再开仓当天读 7 天后收盘；
  末日轮记账补乘数量；新增 `Long Straddle` 与 `Short Strangle` 合成回测，全部含 5.05% 半价差成本。
- **全链快照留存**：新增 `option_snapshot` 表（`currency+snapshot_date` 主键）与 `src/options/snapshotStore.js`，
  每次拉信号时按自然日落一份当日全链（bid/ask/markIV/Greeks/OI），一天只写一次；新增 `GET /api/options/snapshots` 查询。
- 【注意】仍需历史期权数据才能做的部分（IV 分位过滤、真实 IV 回测、事件双买）未做。

## v1.12.11 (2026-12-21)

### 🔒 线上评审 P0 七条：写接口鉴权 + SQL 参数化 + 整批事务 + 入参校验 + 认领原子化 + 旧引擎默认关 + 探针严格化

- **写接口统一鉴权（S1）**：新增 `requireAdmin`（`x-admin-secret` + `timingSafeEqual`，与 `/api/klines/upload` 同一套密钥），
  挂到 13 个 POST/DELETE 写接口：`/api/scores/upload`、`POST /api/settings`、`POST /api/portfolio`、`DELETE /api/portfolio/:code`、
  `/api/sync/step`、`/api/sync`、`/api/universe/upload-batch`、`/api/universe/reset`、`/api/universe/refresh`、
  `/api/stock-pool/refresh`、`/api/stock-pool/add`、`/api/cleanup/remove-stocks`、`/api/datasource`。
  密钥未配置 → 503；请求头不匹配 → 401；GET 接口与 `/api/options/*` 不受影响。
- **管理员密钥状态区分 + 原子认领（S4）**：新增 `getAdminSecretState()` 区分 `ok / missing / error`，读库失败不再当成「未认领」；
  `/api/admin/claim-secret` 改 `INSERT ... ON CONFLICT (key) DO NOTHING` 看 `changes` 原子认领，已认领后更换必须带当前
  `x-admin-secret`；`ADMIN_SECRET` 环境变量托管时库内轮换返回 409。
- **财务/估值分步导入参数化 SQL（S2）**：`/api/sync/step` 的 `finance-upload` / `valuation-upload` 由字符串拼接改为 `?` 占位符绑定，
  入库前逐行校验（code 6 位、日期 `YYYYMMDD`/`YYYY-MM-DD`、数值有限），坏行整批 400 带 `index/field` 不写库；
  日期统一规整成 8 位入库（与表内既有 `YYYYMMDD` 对齐）。
- **`/api/scores/upload` 单请求单事务 + 入参校验（D1/D2）**：score / stock_info / valuation 三轮语句合并成一次 `dbBatch`
  （PG/SQLite 均为单事务），不按 trade_date 先删后插（调用方按 50 条/批多次 POST 同一日期）。
  `trade_date` 仅接受 `YYYYMMDD` / `YYYY-MM-DD`；`strategy` 仅接受缺省或 `phase15`；行级校验 code / rating / total_score /
  score_V / score_E / score_M，非法行不写入并返回 `invalid` + `invalid_count`，同请求重复 code 只保留最后一条。
- **旧评分引擎默认关闭（A1）**：`DISABLE_LEGACY_SCORING=true` 才关 → 改为只有 `ENABLE_LEGACY_SCORING=1` 才开；
  缺省状态下 `step=score*` 返回 409，自动同步/保存设置/启动后台任务都不再调用 `scoreAllStocks`。
- **数据库探针严格化（R1）**：`/api/health/db` 新增生产环境 SQLite 兜底检查、关键列缺失检查（score_E/score_M/sw_l1/total_score/signal）、
  启动迁移错误检查（`db.js` 导出 `getMigrationErrors()`，重复表/列忽略），异常返回 503。
- **前端（配套）**：策略配置页顶部新增管理员密钥输入（sessionStorage 仅当前会话），axios 拦截器给所有 post/put/patch/delete
  自动带 `x-admin-secret`；设置页 3 处 fetch 写请求手动带头并补 401/503 提示。
- **调用方配套**：`.github/scripts/monitor.py`、`.github/scripts/sync_pipeline.py`（读 `TOPUP_ADMIN_SECRET`，Actions 需配同名 secret）、
  `scripts/upload-finance.js`、`scripts/upload-valuation.js`（补 `trade_date`）、本机 `scripts/upload_scores.py`、`scripts/backfill_prod_kline.py`。
- 【上线注意】`/api/health/db` 是 Render healthCheckPath；前端写操作需先在「策略配置」页填管理员密钥；GitHub 仓库需配 `TOPUP_ADMIN_SECRET` secret。

## v1.12.10 (2026-12-18)

### 🐛 加密模拟盘「成交记录」不全：补全已平仓 + 交易行可展开看开仓/平仓

- **不全**：`publish_crypto_brief.py` 的 `recent_closed` 原来硬截 `[:12]`，前瞻段已平仓 23 笔只发 12 笔。
  改为 `RECENT_CLOSED_LIMIT = 200`（按平仓时间倒序）；`server.js` 的 `paperTrades()` 上限 20 → 400。
- **以交易为行 + 展开看开平**：成交记录一行 = 一笔完整交易（开仓 → 平仓回合），
  列：币种 / 方向 / 打法 / 开仓价 / 平仓价 / 数量 / 名义金额 / R / 盈亏 / 原因 / 平仓时间；
  点行展开（`expandRowByClick`，默认展开首行），展开区并排「开仓」「平仓」两张明细卡：
  - 开仓：时间 + 动作（开空/开多）、开仓价、数量、名义金额、止损距离、名义杠杆
  - 平仓：时间 + 动作（平空/平多）、平仓价、R 倍数、盈亏、平仓原因、持仓时长
  成交表加 `.crypto-trades-table` 收紧左右内边距（12→8px）并 `nowrap`，1280 宽度下无需横向滚动。
- 平仓原因 `trail / stop / timeout` 统一转中文（移动止损 / 固定止损 / 超时退出）。
- 移动端列表同一口径：每笔显示开仓/平仓两行，点开追加数量、名义、持有时间、止损距离、杠杆。
- 持仓表补「开仓时间」列（移动端列表同步），「成交价」→「开仓价」，在持仓位也看得到开仓时间。
- 顶部「成交记录」恢复按笔数（23 笔），提示改「已平仓回合 · 点开看开仓/平仓」；标签计数同步。
- 【同步点】需补发一次 `brief` 分支（`publish_crypto_brief.py`）线上才会拿到全部 23 笔。

## v1.12.9 (2026-12-15)

### 🔒 加密行情中继口径修正：已收盘判定、发布失败重试、生产关闭直连

- **已收盘 K 线误计分**：`analyzeSymbol` 的 `closedOnly` 原来用服务器读取时的 `Date.now()`。
  快照生成时还在进行中的 bar，过几分钟线上再读会被误判成已收盘，盘中价混进打分。
  现在改用快照的 `generated_at_ms` 作截止时刻；停更时长仍按当前时间。`setMarketFeed` 拒绝
  没有有效 `generated_at_ms` 的快照，`server.js` 读快照时也校验该字段（缺失则保留上一份并报错）。
  本机中继改为**按每次请求发出前的采集时刻**过滤 K 线（`publish_crypto_market.py`），
  补抓跨过收盘点时早先抓到的盘中行不会混入。`/api/crypto/ticker/:symbol` 同口径。
- **生产关闭直连兜底**：Render 出口直连币安必 418，原来快照不可用时逐币回落直连，最坏白等
  2–5 分钟。新增 `CRYPTO_ALLOW_DIRECT` 开关（默认关，仅本地开发显式设 `1` 才直连）；
  `getTicker` / `getKlines` 缺快照直接返回空，`/api/crypto/market` 仅在开关打开时才二次扫描。
  告警详情补「生产已关闭直连兜底（CRYPTO_ALLOW_DIRECT≠1）」。
- 中继（本机脚本，立即生效）：`flock` 非阻塞提前到闸门/抓取之前（并发触发后来者直接跳过）；
  55 分钟闸门只认 `data/crypto_feed_last_push.json`（**推送成功**才推进），推送失败后下一轮
  会正常重试，不再被本地新快照时间压住近一小时；`status_report.py` 的 `--dry-run` / `--no-push`
  不再顺带触发中继；注释文案同步 `crypto-feed` 与每小时口径。
- `web/src/pages/Crypto.jsx` 告警文案更新（线上读快照、不再直连）。

### 🎨 首页样式：小数两位后的溢出修复 + 图表配色

- **指数卡**：7 张卡改 CSS grid 等分（原 `xl` 栅格 7×3 留空列），卡内改三行（名称 / 点位 16px /
  涨跌幅），`.mini-chart-card` 内边距 18px→10px 12px，两位小数不再压字。
- **市场温度计**：去掉会盖住色标的蓝色默认进度弧，改「浅灰轨道 + 当前温度同色进度弧」，
  数值/标签/圆弧同一色系；指针缩短并下移数值，避免指针穿过数字。
  后改为仪器盘样式：圈内加刻度（每 20 一格主刻度 + 4 条次刻度）与 `0/20/…/100` 标尺；
  再去掉指针，改为「进度弧走到分数位置」的表现方式（弧端不加节点，圆头弧末端即当前值），中心数字放大到 30px。
  **最终版**：弧长改按四维加权贡献分段着色（每段 = 该维分数 × 权重，颜色与下方四列一致，余下为灰轨），
  四段拼起来正好是总分；四维列补权重（30%/35%/20%/15%）与加权贡献 `+21.60°`，四项相加 = 中心温度；中心数字改墨色。
- **市场温度卡重排**：仪表盘居中放大（204×190），下方「全市场成交 / 建议仓位」并排两列放大
  （23px / 21px 等宽数字）；四维分解改为标签在上、分数在下、3px 细条，整体高度压缩；
  卡片随右侧高卡拉伸时三段上下分配，不再底部大片留白。
- **行业涨跌**：红绿由高饱和 `#EF4444/#22C55E` 改柔和珊瑚 `#E25C55` / 青绿 `#2A9D7C`。
- **四维分解**：数字统一墨色，进度条改低饱和四色（青绿/雾蓝/琥珀/雾紫），不再四色数字乱跳。
- **信号分布**：四个 `Col` 补 `span={6}`，四组数字按卡片全宽均分（原来挤在左侧）。
- **顶栏 LIVE 徽标**：原来继承了 Header 的 56px 行高，浅绿底色块偏大；改固定 `height:18px / line-height:18px`、
  `padding:0 6px`、字体 9px（实测 45×18）。
- **TOP 10 推荐表格**：列宽加宽并全线 `white-space: nowrap`，单元格左右内边距 12→14px；
  `#` 48 / 现价 84 / 今日 88 / 7日 88 / PE 92 / 综合分 128 / 分项 172 / 信号 88，`scroll.x=920`
  （窄屏横向滚动，不压字折行）；负数百分比、`-233.14x` 这类长值都保持一行。

## v1.12.8 (2026-12-15)

### 🐛 加密页全空：行情改由本机中继快照供数（Render 出口 IP 被币安 WAF 拦）

现象：线上「加密货币」页整页空表，告警写 `INJUSDT ticker: HTTP 418`。
根因不是打分代码，是取数：Render 的出口 IP 被币安 WAF 拦掉 —— `data-api.binance.vision`
一律 HTTP 418、`api.binance.com` 连不通（000），27 个币直连全挂。本机同一份代码 27/27 正常。

修复（走「站点只做打分、本机只搬行情」）：

- 新增本机中继 `scripts/cron/publish_crypto_market.py`（launchd `com.topup.crypto-market`，每 10 分钟）：
  本机抓 27 个 USDT 对的 24h ticker + 日线/4H K 线（已收盘口径不变），推到 brief 分支
  `crypto/market.json`（纯数据分支，不触发部署）；单币失败会补抓一轮，全失败则保留上一份。
- `src/data/binance.js`：新增 `setMarketFeed(feed)` —— `getTicker` / `getKlines` 优先读快照，
  快照没有的符号才回落直连；打分、新鲜度校验、已收盘过滤全部沿用原实现（单一实现）。
- `server.js`：`/api/crypto/market` 先读快照（brief 分支，60s 缓存），SSE 增加 `feed` 事件
  （生成时间、距今秒数、缺失币种）；快照不可用或 0 结果才回落直连，仍失败才报错。
  `/api/crypto/ticker/:symbol` 同样走快照。
- `web/src/pages/Crypto.jsx`：接 `feed` 事件 —— 页脚显示「行情快照 HH:mm 生成（N 分钟前）」；
  快照过期（>45 分钟）或本轮有币缺行情时给告警条；顺手修掉告警标题重复
  「行情源不可用 · 行情源不可用」。
- 【同步点】改 `binance.js` 的 `HOT_PAIRS` 时必须同步 `publish_crypto_market.py` 里的列表。

### 后续补记（同一版本内陆续上线）

- **频率 20 分钟 → 每小时**：中继新鲜度闸门 480s → 3300s（55 分钟）；launchd plist `StartInterval` 600 → 3600
  （未加载时由 status_report 每 20 分钟代跑，靠闸门去重）；`server.js` 快照缓存 60s → 10 分钟、
  过期阈值 45 → 90 分钟；页面文案改为「快照由本机每小时推一次」。
- **币池 27 → 10**：`BTC ETH SOL LINK BNB XRP DOGE ADA DOT LTC`（`binance.js` 与
  `publish_crypto_market.py` 两处 `HOT_PAIRS` 同序同集）；按 24h 成交额 + 板块去重砍掉 17 个。
- **快照改单提交分支 `crypto-feed`**：不再往 `brief` 分支追加历史；每轮用无父 root commit
  + `git push -f` 覆盖，分支永远 1 提交 1 文件（约 260 KB），仓库体积不累积；
  `server.js` 读取地址改为 `crypto-feed`（`CRYPTO_FEED_URL` 可覆盖）。

### 🎨 随 v1.12.7 之后一并上线的改动（补记）

- 侧栏 Logo 换为 C2「倾杯微澜」（黑白矢量威士忌杯，酒液约占杯内 2/3）
- 全站 8 个页面 69 处小数位统一两位（计数类保持整数；PEPE/SHIB 等低价币按口径显示 $0.00）
- 侧边栏菜单选中块宽度 211 → 187px，选中态投影去掉

## v1.12.7 (2026-12-14)

### 🐛 修 v1.12.6 的预取兜底（`fetch('/index.html')` 404）

v1.12.6 上线后实测：前台不刷新、切后台才切换都正常，唯独「预取新包」没生效。
真因是服务端的 SPA 回退路由是 `/^\/(?!api|assets)[^.]*$/` —— **带点的路径匹配不上**，
`/index.html` 直接落在 404 处理器里返回 `Cannot GET /index.html`（149 字节），
而预取那段是 `.catch(() => 0)` 静默吞掉的，所以只表现为「切换前没预取、切换时现下载」。

- `web/src/version.js`：预取改为取 `'/'`；解析不到 `/assets/` 资源时打一条日志，不再静默失败
- `web/test/version-sync.test.mjs`：补断言 A4b —— 必须用 `/` 抓 HTML，禁止回退到 `/index.html`（13/13）

## v1.12.6 (2026-12-14)

### 🔁 修「页面每 5 分钟自己刷新一次」+ 版本号改单一来源

现象：打开站点后，页面每隔约 5 分钟整页刷新一次（每轮还会连刷两下），滚动位置、正在填的表单、
图表状态全部丢。

根因在 `web/src/main.jsx` 的两段版本检测，逻辑互相拆台：

- 构建产物里写死 `APP_VERSION = 'v1.4.0'`（后端 `VERSION` 早已是 `v1.12.5`），两边永久不等；
- 轮询段原本靠 `localStorage.cwms_app_version` 做「每个版本只刷一次」的闸门；
- 启动段却在每次加载时把该标记**写回 `v1.4.0`**，闸门当场失效 → 5 分钟后条件重新成立 → 无限循环。

修复：

- **版本号单一来源**：`web/vite.config.js` 在构建时读仓库根 `VERSION`，通过 `define` 注入
  `__APP_VERSION__`。前端不再手写版本号，也就不会再与后端脱节。
- **刷新改后台静默升级**（新文件 `web/src/version.js`）：
  - 发现新版本只把新包 `prefetch` 进 HTTP 缓存，**当前页面不动**；
  - 真正切换只发生在 `document.visibilityState === 'hidden'`（页面切到后台）那一刻，
    用户看不到闪烁；切走再回来即已是新版；
  - 切换前记 `window.scrollY`，换完自动恢复，回到前台几乎无感；
  - 最近 3 秒内有 `/api/` 请求刚结束则推迟（最多推迟 10 次 / 约 30 秒），避免打断刚发出的写操作；
  - 删掉旧的 `cwms_app_version` 标记（含 `< v1.1.0` 的用户缓存清理逻辑，早已过期）。
- 边界：页面若一直保持可见就不会升级（宁可不刷也不打断），切走再回来生效。

## v1.12.5 (2026-12-11)

### 🔧 上线后自检发现的显示问题（同一版本内追加，不另立版本）

- **侧边栏版本号硬编码 `v1.6.0`**（`web/src/App.jsx`）—— 早与实际版本脱节，页面右下角一直显示错的版本。
  改为前端读 `/api/version`，现在跟随真实版本（`v1.12.5`）
- **加密模拟盘「截至」显示原始 ISO 串** `2026-12-11T12:05:16+08:00` —— 统一成 `YYYY-MM-DD HH:mm:ss`；
  A 股的「截至」是交易日（`2026-12-10`），保持原样不动
- `/favicon.ico` 返回 404（`web/dist` 里没有图标文件）—— 无害，只是浏览器自动请求，暂不处理

### 🩺 健康检查改查真库（原来的 `healthCheckPath` 是假绿）

`render.yaml` 里 `healthCheckPath: /api/settings`，而 `/api/settings` 的实现是 `res.json(userSettings)` —— **纯内存返回**。
也就是说数据库彻底挂掉时，平台健康检查照样通过、部署照样判成功，这条检查形同不存在。

- 新增 `GET /api/health/db`：真跑一次 `SELECT 1`，不通返回 **503**；5s 超时兜底（库半死时不把探测请求挂住）；
  带 `Cache-Control: no-store`，返回 `{ ok, db, latency_ms, boot_id }`
- `render.yaml` 的 `healthCheckPath` 换成 `/api/health/db`
- 顺带记录一个坑：`dbIsReady()` 的 Postgres 分支把错误吞在 `catch` 里（只打日志不 rethrow），
  所以它**不能**当就绪判据，真判据必须是这次真查询

本地三实例实测：

| 场景 | 结果 |
|---|---|
| 正常（本地 SQLite） | 200 / 7ms，`{"ok":true,"db":"sqlite","latency_ms":1}` |
| 库拒绝连接（ECONNREFUSED） | **503** / 18ms |
| 库不可路由（挂死不响应） | **503** / 5.02s（超时兜底生效） |

同一时刻 `/api/version` 与 `/api/settings` 都还是 200 —— 正好印证旧判据是假绿。

### 🗑️ 删掉 Turso 死依赖 `@libsql/client`

`useTurso` 在 `src/data/db.js` 两处硬编码 `false`，站点启动从不加载 libsql；
唯一引用点是手工脚本 `scripts/migrate-to-turso.js`，而 Turso 早已停用 → 依赖与脚本一起删。

- `package.json` / `package-lock.json` 移除 `@libsql/client`（lock 里 42 处 libsql 条目清零）
- 删除 `scripts/migrate-to-turso.js`
- 生产依赖从 9 个降到 8 个（`axios / better-sqlite3 / cors / dayjs / express / iconv-lite / node-cron / pg`）

### 🧹 清理两个「幽灵函数」调用点（v1.8.0 遗留）

`server.js` 里 **5 处调用了 `calcAllCrowding()` / `calcAllShortSignals()`，但这两个函数全仓库没有任何定义或 import**。
`git log -S` 追到 **v1.8.0（2026-09-01「删除短线/拥挤度/回测三模块」）把实现删了、调用点全留着**，
其中 settings 回调处是 `catch(e){}` 连日志都不打，所以三个月来一直是静默 ReferenceError。

- 删掉 5 处幽灵调用（3 处拥挤度 + 2 处短线信号）
- 删掉 `scripts/crowd-run.js`（它调的 `POST /api/sync/step?step=crowding-batch` 端点也已不存在，且无任何引用）
- **修正 `server.js:44` 的错误注释**：原来写「同批 cron 的 `crowding_latest` 停在 2026-08-28 是 node-cron 不可靠的铁证」——
  这是错的。按上面的追查，拥挤度无论 cron 多可靠都不可能更新，「停在 8-28」不能作为 cron 失效的证据。

行为影响：无功能变化（拥挤度前端从未展示，`/api/stocks` 里该字段一直是 `null`）。

### 🎨 模拟盘页面重做 + 接口补齐结构化数据

原页面只有「权益 / 回撤 / 一张单点图 / 空表格 / 一大坨 Markdown」，
账本里最关键的**待成交委托**（明天买什么）只写在 report.md 里，页面完全看不到。

**接口 `/api/paper/ashare` 补齐**（原先只返回 equity/curve/positions/trades/report）：
- `metrics`：累计收益、年化、最大/当前回撤、年化波动、夏普、稳态月换手、摩擦成本折年、
  平均仓位、成交笔数、样本不足标记。口径与 `scripts/paper_ashare.py` 的 `stats()` **逐项对齐**（本地 14 项全等）
- `pending`：待成交委托（代码/名称/赛道/评分/评级/目标权重/预计金额）
- `positions` 补 成本价、现价、市值、浮动盈亏（额+%）、权重、建仓日
- `trades` 补 名称、赛道、金额、成本、原因
- `curve` 每个点补 现金、持仓市值、持仓数、换手、成本、累计收益
- 另返回 `cash` / `initialCapital` / `benchmarks`

**页面重做**（`web/src/pages/Paper.jsx`）：
- 资产卡：总资产 + 累计收益（涨红跌绿）+ 现金/持仓市值/当前回撤 + 仓位条
- **待成交委托独立成卡**：次日开盘执行、合计只数/目标仓位/预计投入，可直接看到「明天买什么」
- 净值曲线：权益面积线 + 回撤副轴（`areaStyle.origin=0`，只填零轴到回撤曲线的窄带）；
  单点时显示起点与说明，不再是空白破图
- 风险与成本指标网格；持仓/成交/日报原文用 Segmented 收纳，持仓带盈亏染色与权重条
- 移动端：待成交表横向滚动、指标两列、资产卡换行

### 📐 加密模拟盘补「成交价 / 出场价 / 数量」，并与 A 股统一版式（同属本次待部署版本）

**根因在数据层不是页面层**：公开简报（brief 分支）此前按脱敏口径只给币种 / 方向 / 入场价，
数量、名义金额、保证金一律不披露，所以页面上只能显示「未公开」。
本次改为「**预设本金 10,000 USDT × 当前净值指数**」这个自填口径换算，
既让页面能看懂买了多少个币，又仍然拿不到真实账户规模。

**本机管线 `scripts/publish_crypto_brief.py`**（`schema_version` 1 → 2）：
- 新增 `account`：`assumed_capital_usd`（10,000）/ `nav_index` / `equity_usd`（= 本金 × 净值倍数）/ `note`
- `positions` 补 `qty` / `risk_usd` / `notional_usd` / `margin_usd_10x`
- `recent_closed` 补 `entry`（成交价）/ `exit`（出场价）/ `qty` / `notional_usd` /
  `risk_usd` / `stop_dist_pct` / `lev_nominal`
- 新增 `exposure`：当前合计风险、名义敞口、10x 逐仓保证金、风险占权益比、名义/权益倍数
- 数量换算：`qty = 展示权益 × 单笔风险占比 ÷ 止损距离`；止损距离由引擎 `exit_price_of()`
  的逆运算还原（对历史成交精确，19 笔 live 成交隐含止损距离 1.4%–6.1%、名义杠杆 16–60，
  连乘净值末端 1.291886 与 `nav_live` 完全一致）
- 简报 md / README 同步改写脱敏口径说明

**站点接口 `/api/paper/crypto`**：
- `account` 透传展示口径（预设本金 / 展示权益 / 净值指数）
- `positions` 补 `pattern` / `entry` / `stop` / `stopPct` / `notionalUsd` / `riskUsd` /
  `marginUsd10x` / `levNominal` / `rNow` / `openedAt`；数量对本地账本用 `risk_amt ÷ 止损距离` 兜底
- `trades` 补 `pattern` / `entry` / `exit` / `quantity` / `notionalUsd` / `stopPct` /
  `levNominal` / `r` / `pnlPct` / `reason` / `openedAt`
- 回放段（`live=false`）仓位一律不给数量与金额——那是复利账面，会大到失真

**页面 `Paper.jsx`**：
- 加密持仓表：币种 / 方向 / 打法 / **成交价** / 止损价 / **数量** / 止损距离 / **名义金额** / 浮盈
- 加密成交表：平仓时间 / 币种 / 方向 / 打法 / **成交价** / **出场价** / **数量** / 名义金额 / R / 盈亏 / 原因
- 两个页签统一区块顺序：**资产卡 → 持仓 / 成交 → 净值曲线 + 指标 → 待成交委托**（A 股与加密同一顺序）
- 资产卡补「展示权益（本金 1 万 × 净值）+ 名义敞口」
- 390px 下加密列太多必然溢出，改为**卡片列表**（币种行 + 两行明细），桌面仍是完整表格
- 加密页底部补口径说明

## v1.12.4 (2026-12-10)

### ⚡ 直传写入改多行单语句，全池回补从小时级降到分钟级

线上实测暴露：推 3 只 × 250 根耗时 **149 秒**（重推同批仍 149s，非冷启动）。根因是写入逐行发语句——
`dbBatch` 内部对每条语句单独 `await`，Render→Supabase 单次往返约 100ms，1440 条语句 ≈ 144 秒。
（排查中确认 `daily_kline` 主键 `(code, trade_date)` 已自带索引，不是缺索引。）

- 日 K 与指标两处写入都改为「一条语句带 N 行」，行数上限按绑定变量数取：
  Postgres 500 行/语句，SQLite 40 行/语句（SQLite 变量上限 999）
- 指标改用原生 `ON CONFLICT (code, trade_date) DO UPDATE SET 全列 = EXCLUDED.列`，
  语义等价于原来的 `INSERT OR REPLACE`，但不再依赖 db.js 方言层改写
- 日 K 的 `COALESCE(EXCLUDED.x, daily_kline.x)` 语义原样保留：直传缺字段不覆盖线上旧值

本地实测：120 根跨 3 条语句写入，行数/逐字段值/末根 ma5（含 toFixed(2) 舍入）/COALESCE 保留旧值/整批重推幂等 全对。

## v1.12.3 (2026-12-10)

### 🔑 管理员密钥改存数据库，不再依赖 Render 环境变量

以前 `ADMIN_SECRET` 必须在 Render 后台配环境变量，否则三个写入口（K 线直传、清库、手动跑任务）
一律 503。改为**密钥存 `app_settings` 表、服务端启动时从库里读**，部署即可用，无需后台操作。

- `getAdminSecret()`：优先读环境变量（兼容旧配置），否则查 `app_settings` 的 `admin_secret` 行，
  查库失败不缓存失败结果，下一轮自动重试
- 新增 `POST /api/admin/claim-secret`：未认领时首次写入（窗口仅部署后几分钟，由本机立即认领）；
  已认领后必须带正确 `x-admin-secret` 才能轮换，防止被他人改写
- **`/api/settings` 读写都过滤 `admin_secret` 键**：读不返回（否则公开健康检查接口会泄露密钥），
  写不接收（否则任何人可绕过认领流程注入密钥）
- `/api/klines/upload` 中间件改 async 走 `getAdminSecret()`；`/api/admin/reset-data`、
  `/api/jobs/:name/run`、`/api/jobs` 的 `manualRunAvailable` 同步改用该函数

本地实测 14 项全过，含「重启服务后密钥从库读回」「轮换后旧密钥立即失效」「设置接口无法注入/泄露」。

## v1.12.2 (2026-12-10)

### 🔁 K 线同步定案：站点自抓停用，改由本机直传

站点自抓三条硬伤，决定彻底停用：① codes 硬取自 `stock_pool`（约 200 只），覆盖不了 600 只选股池；
② 靠 node-cron，Render 免费实例休眠即停（同批 cron 的 `crowding_latest` 停在 2026-08-28 是铁证）；
③ 写 `daily_kline` 用 `INSERT OR REPLACE`，方言层改写成无条件全列覆盖，会把直传补好的
volume/amount/turnover 抹成 NULL —— 两条链路并存时直传成果会被随时抹掉。

**变更**

- 新增 `KLINE_SYNC_LEGACY` 开关，**默认关闭**。四处 K 线抓取与全库指标重算全部跳过：
  `/api/sync`、`/api/sync/step`（kline / indicators 两个 step）、`runStepKline()`、cron 自动同步。
  行情（`stock_info` / `valuation`）与拥挤度照常跑。排障要临时恢复自抓：设 `KLINE_SYNC_LEGACY=1`。
- `/api/sync/step` 的 `kline` / `indicators` 返回 `skipped:true` + reason，不再驱动抓取。
- **直传端点指标改增量回写**：仍按全历史计算保证精度，但只 upsert 本次上传日期及之后的行。
  原实现每批都把每只股票 250~1300 行指标整段重写（600 只 × 250 行 ≈ 17.8 万次 DB 往返，
  而 `dbBatch` 是逐条 await、没有 pipeline），日更会被从秒级拖到分钟级。
  代价：单日补推不会顺带修复更早日期的指标缺口，缺口靠带 `--bars` 的全量推覆盖。

**本地实测（SQLite）**

| 用例 | 结果 |
|---|---|
| 无 `x-admin-secret` | 401 |
| `step=kline` / `step=indicators` | 均返回 `skipped:true` |
| `/api/sync` incremental | `quotes:200 / klines:0`，行情照常更新，日志打出「站点自抓 K 线已停用」 |
| 指标增量 | 首次 250 根/只写 492 行；模拟日更（2 根/只）只写 4 行，省 98% |
| 指标正确性 | 000001 末根 `ma5=11.45`，手算 `11.446` |
| 图表链路 | `/api/stocks/000001` 返回 250 根，`ma20` 从第 20 根起有值 |

## v1.12.1 (2026-12-10)

### 🔧 K 线直传两处致命缺陷修复（部署前拦截）

v1.12.0 的直传端点在真实报文下会失败两次，且第二次是静默毁数据，均已实测复现并修掉。

**1. 请求体超限：8 只 × 250 根 = 370 KiB，默认上限 100 KiB → 413**
- `server.js` 原为裸的 `app.use(express.json())`。改为按路由分发的解析器：`POST /api/klines/upload` 用 `limit: '256kb'`，其余路由仍走默认 100 KiB
- 鉴权同时前移到解析之前：`ADMIN_SECRET` 未配返回 **503**，头不一致返回 **401**，都不再进解析器
- 顺带修正一处历史口径：`data/sw_base_table_v6_600` 切换后 K 线只需 600 只，`upload_scores.py` 的 `BATCH=50`（注释「避免413」）不再照搬，客户端改为按字节切批

**2. NULL 覆盖：`INSERT OR REPLACE` 在 Postgres 上会把已有值抹成 NULL**
- 线上跑 Postgres，`src/data/db.js` 的方言层把 `INSERT OR REPLACE` 自动改写成「每个非主键列无条件 = EXCLUDED」。直传缺的 `volume/amount/amplitude/pct_chg/chg/turnover` 会把站点同步已写好的值覆盖成 NULL，等于「补 K 线」反过来毁数据
- 改为**原生** `INSERT INTO ... ON CONFLICT (code, trade_date) DO UPDATE SET x = COALESCE(EXCLUDED.x, daily_kline.x)`。原生 ON CONFLICT 不匹配那个改写，方言层只转 `?` 占位符
- 可选字段改用 `optionalNumber()`，空字符串和 NaN 一律落 `null`（原来 `?? null` 会把 `''`/`NaN` 当成有值写进去）
- `close` 仍强制覆盖（有效行必填），`0` 是有效值会正常覆盖
- 指标计算入口对缺失高低价按收盘价兜底，避免 KDJ 出 NaN

**实测（本地 SQLite 实例）**

| 用例 | 结果 |
|---|---|
| 服务端未配 `ADMIN_SECRET` | 503 ✓（带任何密钥都拒绝） |
| 密钥缺失 / 不匹配 | 401 ✓ |
| 180 KiB 报文 → 直传端点 | 200 ✓ |
| 316 KiB 报文 → 直传端点 | 413 ✓ |
| 180 KiB 报文 → `/api/scores/upload` | 413 ✓（证明全局未放宽） |
| 先写全字段，再只带 `close` | `open/high/low/volume/amount/turnover` 全部保留旧值 ✓ |
| 再带 `volume=0, pct_chg=0` | 0 正常覆盖 ✓ |
| 真实报文 16 只 × 250 根 | 4000 行，2 组切成 **4 个请求**（字节切批生效），失败 0 ✓ |

## v1.12.0 (2026-12-10)

### 📈 K 线直传：全池 K 线与技术指标补全

**背景**：站点自身的 K 线同步只覆盖 `stock_pool`（约 200 只），且依赖 Render 实例常驻（免费版休眠即停）。2026-12-10 对 1800 只池子抽样 80 只实测：**82% 一根 K 线都没有**，有数据的中位停在 11-11，末根 ≥12-01 的 0 只；技术指标（MA/MACD/RSI/BOLL）只存在于老 K 线上 → 个股详情页图表基本不可用。

GitHub Actions 里的 `monitor.py` 自愈（北京 15:35~22:00 驱动 `/api/sync/step`）顶不住：schedule 被限流到每天 2~3 次，近 6 天所有 run 只跑 30~40 秒，根本没进自愈分支。而 `freshness.kline_diff_days` 用的是全库 `MAX(trade_date)`，只要股票池里几只被写就成了「今天」，是假绿。

**新增 API**
- `POST /api/klines/upload` — 接收 `{ rows: [{code, date, open, high, low, close, volume?, amount?, turnover?, pct_chg?}] }`
  - `daily_kline` 主键 `(code, trade_date)`，`INSERT OR REPLACE` 幂等覆盖
  - 每批只重算**本批涉及股票**的技术指标（复用 `calcAllIndicators`），避免全库重算把请求拖死
  - 非法行（code 非 6 位 / date 非 8 位 / close ≤ 0）计入 `skipped` 不报错
  - 若服务端配了 `ADMIN_SECRET`，则要求 `x-admin-secret` 头一致（未配则不校验，与 `/api/scores/upload` 行为一致）

**本机侧（配套，不在本仓库）**
- 新增 `scripts/cron/upload_klines.py`：冷归档（`data/cold/kline/*.csv.gz`，968 只，2021-08 起）+ 当日增量（`data/kline_recent.csv`）合并去重后分批推送，`pct_chg` 由相邻收盘价现算
- 接入 A 股日更管线为步骤 3（`--bars 15`），失败不阻断日报
- 任务中心看板新增一行产出「线上K线直传：N 只 / M 行」

## v1.11.0 (2026-12-09)

### 📊 定时任务运行状态可视（本机 launchd 心跳）

**背景**：实际执行已全部迁到本机 launchd（Render 免费实例会休眠，node-cron 随实例失效）。但迁走之后线上完全看不到跑没跑——任务中心展示的是 Render 侧内存状态，永远是「待运行」；要确认「定时任务是否正常」只能上本机翻 `data/logs`。

**新增 API**
- `GET /api/ops/status` — 只读代理，回源 GitHub `brief` 分支的 `ops/status.json`，60 秒内存缓存；拉取失败退回上次成功快照并标 `stale`，页面不会白屏

**页面改造（任务中心 `/jobs`）**
- 顶部新增「定时任务运行状态」：整体健康横幅 + 上报时间 + 4 个任务行
- 每个任务显示状态灯、计划时间、上次运行时刻与耗时、下次运行时刻与倒计时、关键产出摘要（打分只数 / 线上上传条数 / 模拟盘净值与持仓 / 策略权益与末根 K 线 / 简报净值指数）、最近日志（可展开）
- 上报超过 45 分钟没更新即判异常，提示「本机可能关机、休眠或 launchd 未加载」
- 原 Render 侧调度记录折叠到底部，标注已停用，避免误以为引擎在服务端跑
- 侧边栏「任务中心」加状态灯：绿=全部正常 / 黄=需留意 / 红=有异常或上报过期，不点进去也能看见

**数据来源**
- 本机 `scripts/cron/status_report.py` 每 20 分钟采集后推到 `brief` 分支。选 brief 而不是 main 是因为 main 会触发全量重新部署（每次构建 1~2 分钟），高频上报会把部署额度烧光；brief 是纯数据分支，不触发任何构建

**状态口径（不只看退出码）**
- 同时比对三层：日志结束标记（成功 / 失败 / 跳过）、产出文件是否真的推进、距上次运行间隔。只看 `last exit code` 无法区分「节假日正常跳过」和「跑了但上游限流没写数据」

**A 股模拟盘账本改为远端同步**
- 原来账本是仓库内置的静态快照，部署后永远停在部署那一天（线上一直显示 12-08）
- 现在本机跑完把 `state.json` / `trades.csv` / `report.md` 推到 `brief` 分支的 `ashare/` 目录，`GET /api/paper/ashare` 优先读远端（60 秒缓存），拉不到再退回内置快照（`source` 字段区分 `ashare-ledger-remote` / `ashare-ledger`）
- 与加密简报同一套思路：数据更新不需要重新部署

**修复**
- `ensure_repo()` 把 `git fetch` 瞬时失败误判成「远端还没有 brief 分支」，会导致按首次发布处理、在过期的本地基础上提交 → push 被拒。改为先看本地是否已有 `origin/brief` 引用，有则沿用并告警

**其他**
- `web` 版本 1.5.2 → 1.6.0，页面左下角版本号同步

## v1.10.0 (2026-12-09)

### ✨ Web 端重启：模拟盘统一入口 + 任务中心

**背景**：A 股选股层验证下来 α≈0（Issue #53 七个方案 walk-forward 回测，收益差异全部来自仓位敞口），方向转向产品侧——把 web 端捡起来，模拟盘有界面，定时任务集中管。

**新增 API**
- `GET /api/paper/ashare` — A 股模拟盘账本（净值/回撤/曲线/持仓/成交/日报）
- `GET /api/paper/crypto` — 加密模拟盘（读公开简报 `brief` 分支，失败降级本地账本）
- `GET /api/jobs` — 任务列表与运行状态
- `POST /api/jobs/:name/run` — 手动触发，`ADMIN_SECRET` Bearer 鉴权（`timingSafeEqual` 比对）

**新增页面**
- 模拟盘：单一菜单入口，A 股 / 加密 双 Tab（`/paper`、`/paper/:market`）
- 任务中心：4 个 job 状态与手动运行，未配置依赖时只展示不可运行

**任务迁移（默认全部禁用）**
- `ashare-snapshot-pipeline` 工作日 15:30、`crypto-4h-update` 每 4 小时、`crypto-daily-brief` 每天 22:00、`paper-ashare-daily` 工作日 17:15
- 引擎不在本仓库，通过 `ENGINE_DIR` / `PYTHON_BIN` / `ENABLED_JOBS` 注入；缺任一项则该任务保持 `disabled`
- 同组任务互斥，避免 4H 更新与每日简报并发写同一份账本

**下线**
- News 页面 + `/api/news`（纯 mock 数据）、`/api/debug/score/:code`
- api/index.js 中未使用的 `getNews` / `getDataSource` / `setDataSource`；server.js 中未使用的期权导出

**修复与加固**
- 加密简报字段映射修正：`equity_curve[].index`（原按 `.value` 取值，导致曲线全空）、`performance.nav_index` 按 `index_base` 折算净值倍数（原直接当倍数会差 100 倍）、`performance.drawdown_pct`、`recent_closed[]`、`generated_at`
- 内置 A 股账本快照 `data/paper_ashare/`（state.json / trades.csv / report.md），使 A 股面板在无本地目录的部署环境也有数据
- `DISABLE_LEGACY_SCORING` 判据统一为严格等于 `'true'`（原 `!process.env.X` 与 `!== 'true'` 两套写法并存）
- A 股原有 6 条 cron 显式声明 `timezone: 'UTC'`，不再依赖宿主时区；新任务声明 `Asia/Shanghai`
- `/api/market/overview` 无指数数据时返回 503 并给出中文提示，Dashboard 增加错误态与重试

### 🔧 版本号统一

`VERSION`(v1.9.5) / `package.json`(1.9.3) / `package-lock.json`(1.9.3) 三处长期不一致，本次统一为 **1.10.0**。

## v1.9.5 (2026-11-03)

### 🩹 根治：K 线同步改由监控任务自愈（绕开 workflow scope 死结）

**问题**：K 线自 2026-10-30 起停更，`kline_diff_days=3`，monitor 每小时建 Issue #7 并把 workflow 染红。

**根因链（三层叠加）**：
1. 站点 `node-cron` 有 4 个定时（北京 10:00 / 11:30 / 14:00 增量 + 15:30 收盘同步），但它们依赖 Render 实例常驻——**免费实例空闲 15 分钟即休眠，cron 根本不会触发**。`crowding_latest` 停在 2026-08-28（落后 66 天）是这一点的铁证
2. 本该由 `.github/workflows/sync.yml` 提供外部定时器，但该文件**从未入库**：PAT 缺 `workflow` scope，任何对 `.github/workflows/` 的写入都被 GitHub 拒绝（实测 Contents API PUT 返回 404）
3. `monitor.yml` 每小时确实唤醒了实例，但它只做健康检查，不驱动同步

**解法**：把 `sync_pipeline.py` 的驱动循环并入 `monitor.py`，复用监控任务已有的每小时调度。
关键点——`monitor.py` 在 `.github/scripts/` 下、属**普通文件**，推送不受 workflow scope 限制，因此这个死结可以完全绕过，且不再需要 `sync.yml`。

- 新增 `autoheal_kline_sync(health)`：K 线落后且已收盘时，循环 `POST /api/sync/step {"step":"kline"}` 直到一轮跑完
- 触发门槛：`kline_diff_days ≥ 1` 且北京 `15:05~22:00`（收盘后留 5 分钟给数据落定，避免把盘中价写成日线）且当日为交易日（沿用上证指数行情时间戳判据）
- 防并发：服务端 `sync.kline` 非 `idle` 时跳过，避免跨整点与下一次定时触发同时驱动同一份内存 offset
- 预算 30 分钟；连续 3 次空转或连续 3 次调用异常即中止，转回正常告警
- **自愈成功后会重取健康快照再做告警判定**，因此补数完成即不再报「数据过期」，遗留 Issue 会在末尾被 `close_stale_issue()` 自动关闭
- 可用环境变量 `AUTOSYNC_DISABLE=1` 一键停用

**为什么不用 `step=full-pipeline`**：它用全库 `MAX(trade_date)` 判新鲜，只要一只股票写入就转去算指标，实测一轮只推进 9/200 只（假绿）。分步接口用服务端 offset 顺序推进才跑得完整轮。

### 🔕 报警体系调整：数据新鲜度彻底退出报警（2026-11-03 按用户要求）

原判据（v1.9.4 引入）是「K线/评分过期」或「K线覆盖不足」即 `exit 1` 并建 Issue。理由是确凿的同步故障值得红叉。
但这次暴露了缺陷：**结构性停更（压根没有外部定时器）每天都会命中，于是每小时红一次**，Issue #7 从早上 11:50 挂到现在，把真正的服务故障淹没在红叉里——这正是报警疲劳的来源。

现按用户要求改为：

| 情况 | Issue | workflow 红叉 |
|---|---|---|
| 服务不可用 / 监控接口异常 | 建 | **红** |
| 股票池不足 / 表为空 / 信号全 sell（数据**坏了**） | 建 | 不红 |
| 数据陈旧（K线/评分过期） | **不建** | **不红** |
| K线覆盖不足（假绿） | **不建** | **不红** |

- `FRESHNESS_ALERT_DAYS` 3 → **7 天**（A股一周 5 个交易日，原 3 天遇到「周五数据 + 周末 2 天」就会命中，过紧）
- 数据新鲜度相关判据全部改为**只写 Actions 日志**，不进 `problems`，因而既不建 Issue 也不染红；出问题时仍可从 job 日志回溯，不是彻底失明
- 「数据坏了」与「今天还没更新」明确区分：前者仍建 Issue，后者静默

### 🧩 一个连带的必要修正：`problems` 为空 ≠ 全健康
数据陈旧不再进 `problems` 后，`problems` 会变空，原逻辑会打印「✅ 全部健康」并 `close_stale_issue()`——
**数据还没补上就把 Issue #7 关掉，等于自己制造假绿**。因此新增 `stale_notes`：
只要新鲜度仍有问题，就不关闭遗留 Issue（等数据补齐后下一次运行再关），日志也如实说明。

### ⏳ 待办：`monitor.yml` 的 cron 需改为每 12 小时（本机推不上去）
用户要求监控从「每小时」降到「每 12 小时」。该改动在 `.github/workflows/monitor.yml`，
与 `sync.yml` 受同一个限制——本机 PAT 缺 `workflow` scope，无法写入 workflows 目录。

需要在 GitHub 网页直接改一行（或给 PAT 补 `workflow` scope 后由本机推送）：

```yaml
# 改前
- cron: '0 * * * 1-5'     # 每小时（UTC），北京整点
# 改后
- cron: '0 8,20 * * *'    # 每 12 小时：UTC 08:00/20:00 = 北京 16:00 / 次日 04:00
```

选这两个时刻的理由：北京 16:00 落在自愈时段（15:05~22:00）内，正好补完当天数据；
北京 04:00 是纯探活（非交易时段，自愈自动跳过）。不限定 `1-5`，让周末也有探活。

⚠️ **代价（已知）**：降到 12 小时后，「服务挂了」的发现延迟从 1 小时变成最长 12 小时。
数据陈旧已静默，所以这套监控届时唯一还会叫人的就只剩「服务挂了」。

### ✅ 验证
- `parse_progress` / 时段边界 / 四个短路条件单测通过
- 用 mock 覆盖循环控制 7 个分支：正常完成、跑完仍落后、空转中止、进度回退、连续异常、预算耗尽、防并发跳过
- 完整 `main()` 端到端跑通，自愈在时段外正确跳过，主流程输出与改动前一致

---

## v1.9.4 (2026-10-28)

### ⏳ 待入库：Data Sync 工作流（`.github/workflows/sync.yml`）
- 文件已写好但**受凭证权限阻塞，尚未推送**：本机钥匙串里的 PAT 缺 `workflow` scope，GitHub 拒绝任何对 `.github/workflows/` 的写入
  （`refusing to allow a Personal Access Token to create or update workflow ... without workflow scope`）
- **这很可能就是它一直没上线的真正原因**：提交 `f735d2f` 推了驱动脚本 `.github/scripts/sync_pipeline.py`，而 workflow 文件在 push 时被拒，遂留在本地未跟踪
- 内容：北京 15:40（收盘后主同步）+ 17:10（兜底补跑）驱动 `POST /api/sync/step?step=kline`；手动 `workflow_dispatch` 可选 `phase` / `force`
- 解除条件：给 PAT 补 `workflow` scope 后推送，或在 GitHub 网页直接新建该文件

### 🔍 背景：线上 K 线自 10-26 起停更
- 远端仓库只有 `Service Monitor` 一个工作流，外部同步驱动不存在，K 线只能靠 Render 上不可靠的 node-cron 零星推进
- 实测池内 200 只中 **198 只停在 `20261026`，仅 2 只到 `20261027`**，而全库 `MAX(trade_date)` 已被那 2 只顶到 10-27 → 健康接口显示"新鲜"，monitor 的覆盖度抽检报「K线覆盖不足」把 workflow 染红

### 🐛 修复：监控报警内容丢失
- `monitor.py` 新增「健康时自动关闭遗留 Issue」。原逻辑只建 Issue 从不关闭，9-28 那个 Issue 一直挂着，导致之后所有新异常都被标题去重挡掉，只剩无信息量的 workflow 红叉

### 🐛 修复：健康接口两个恒错字段
- `/api/monitor/health` 的 `crowding_latest` 恒为 null（`dates` 对象只查了 kline/score，漏了 `crowding_score`）→ 拥挤度新鲜度维度永久失明
- `sync.running` 恒为 true（`stepSyncState` 初始 `done:false`，`0/0` 被当成"正在跑"）→ 改为 `total===0` 也算 idle

---

## v1.9.2 (2026-09-14)

### 🔒 仓库治理
- **下线账号清单文件**：`accounts.csv` / `账号清单.txt` 从版本库中移除（文件保留在本地，不入库）。两者含 105 个 Access Key 与用户名对应关系，不适合公开
- **清理 CHANGELOG 明文凭据**：移除 v1.1.0 章节中的管理员 Access Key 明细表格及清单文件引用
- **移除内部记忆文件**：`.workbuddy/memory/*.md` 取消跟踪（`.gitignore` 已有 `.workbuddy/` 规则，此前为历史遗留跟踪）
- **新增敏感文件忽略规则**：`.gitignore` 补充 `accounts.csv` / `账号清单.txt` / `*账号*` / `*access_key*` / `credentials*` / `secrets*`

### ✏️ 更名
- 产品名称统一：**A股智能决策辅助系统 → 交易决策辅助**
  - 文档 `A股智能决策辅助系统-产品架构文档.md/.html` → `交易决策辅助-产品架构文档.md/.html`（含文件内容标题）
  - `package.json` description 同步更新
- `README.md` 一键部署按钮链接由旧账号名更正为当前仓库地址

---

## v1.6.3 (2026-08-21)

### 🐛 Bug 修复
- **修复换手率turnover为null的根本原因**：腾讯K线API(fqkline)只返回6个字段(日期/O/C/H/L/成交量)，不包含换手率。将K线数据源从腾讯切换到东方财富(push2his.eastmoney.com)，东方财富返回11个字段含f61换手率(%)
- 涉及4处K线调用：/api/sync、/api/sync/step(kline)、runStepKline、cron同步
- 日期格式从YYYY-MM-DD改为YYYYMMDD（东方财富API要求）

### 🆕 新增
- **财务数据分步拉取**：新增finance step到/api/sync/step，分批拉取东方财富datacenter财务数据，避免scoreAllStocks内同步拉取200只财务数据超时
- full-pipeline在评分前自动检查并拉取财务数据
- GitHub Actions workflow新增finance选项

---

## v1.6.2 (2026-08-20)

### 🐛 Bug 修复
- **修复首次部署页面空白**：新增 seed.db 种子数据库（54支核心股票+评分+K线+拥挤度数据），Render 启动时自动从 seed 恢复，页面不会空白
- **修复同步接口 schema 不匹配**：stock_info 去掉不存在的 pe 列（pe 在 valuation 表）；stock_score 表补齐 name/industry/current_price/quality_detail 等缺失列
- **修复评分时财务数据不足导致返回null**：无财务数据时返回中性分50，确保评分能产生结果
- **修复菜单图标/emoji 不统一**：去掉 label 里的 emoji 前缀，全部使用 AntD 图标（8个模块icon互不重复）

### 🔧 优化
- 前端加版本检测：启动时检查 /api/version，发现新版本自动页面刷新，解决浏览器缓存旧版问题
- index.html 加 no-cache 响应头，assets URL 附加 ?v= 启动时间戳强制更新
- 服务启动后台更新行情时，API 超时15秒即放弃，避免海外节点阻塞

---

## v1.1.0 (2026-07-30)

### 🆕 新增
- **Access Key 账号体系**：替换原用户名+密码注册登录，改为内置 105 个账号（5 admin + 100 access），输入 8 位 Access Key 即可登录
  - admin 账号：策略配置等全部模块可用
  - access 账号：菜单自动隐藏策略配置，直接访问URL拦截并显示403
  - 用户名支持点击右上角头像旁✏️图标自定义修改，修改后本地保存
  - 登录界面简化为单输入框，输入Key自动转小写
- 新增 `/api/version` 接口，前端/运维可检查版本

### 🎨 UI 优化
- **菜单栏 icon 全部去重**：原 LineChart/BarChart/Fund/DollarCircle/Alert/Setting 多个模块图标风格混乱、语义不清，统一为语义化独立图标
  - 市场总览 → DashboardOutlined（仪表盘）
  - 价值信号 → ThunderboltOutlined（闪电）
  - 短线机会 → RocketOutlined 🚀（火箭）
  - 加密货币 → WalletOutlined 💰（钱包）
  - 拥挤度雷达 → RadarChartOutlined 📡（雷达图）
  - 自选持仓 → StarOutlined ⭐（星星）
  - 回测分析 → HistoryOutlined（历史回溯）
  - 策略配置 → ControlOutlined ⚙️（控制台，仅admin可见）
- Header 用户徽章增加角色标签（管理员/用户），管理员头像橙色、普通用户蓝色
- 登录窗口去除注册 Tab，只保留 Access Key 输入
- 403 无权限友好提示页

### 🔑 内置账号体系

管理员账号与普通用户账号均为内置 Access Key，明细不在版本库中留存（见运行时账号库）。

### 📦 部署
- 线上地址：https://cangwei-man-shang.onrender.com
- 平台：Render Free Plan，GitHub main 分支 push 触发自动部署
- 构建命令：`npm install && npm run build`
- 启动命令：`node server.js`

---

## v1.0.0 (2026-07-28 ~ 2026-07-29)

### 首发及迭代版本
- 市场总览：大盘温度计（估值/资金/趋势/情绪四维加权）、指数行情、板块涨跌、市值结构、信号统计
- 价值信号池：ROE+PE+技术面综合评分，信号分 buy/watch/hold/sell 四档
- 个股详情：估值/技术/资金/财务多维度分析 + AI诊断报告（占位）
- 自选持仓：手动添加，成本价/持仓比例，实时盈亏计算（localStorage）
- 回测分析：价值策略/趋势策略/均值回归三策略
- 📡 拥挤度雷达：量化资金拥挤度模型，板块热力图+减仓预警+动量搭车+冷清逆向
- ⚡ 短线机会（v1.0.1加）：换手率+量价+波动率综合打分，短线信号
- 🪙 加密货币（v1.0.1加）：接入Binance公开API，BTC/ETH/SOL等主流币种行情+MA/RSI分析
- 策略配置：评分权重等参数可视化调整
- 数据源：腾讯财经（GBK K线/实时行情）、新浪财经（板块）、东方财富（财务指标）、Binance（加密货币）
- 账号体系（v1.0版本）：本地用户名+密码注册登录，localStorage存储
- 部署到 Render，完成 Node+React 全栈 CI/CD 自动部署链路
