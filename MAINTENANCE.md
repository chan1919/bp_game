# 维护说明

## 数据是怎么来的

1. `qihuohangqing.js` → 新浪期货的全部品种（名称 + mark，如 `jd_qh`）
2. `Market_Center.getHQFuturesData?node=<mark>` → 该品种当前挂牌的全部合约
   （**合约代码前缀要从这里反推**：白糖的 mark 是 `bst_qh`，合约却是 `SR2701`）
3. `InnerFuturesNewService.getDailyKLine?symbol=<合约>` → 日线
   `{d: 日期, o/h/l/c: 开高低收, v: 成交量, p: 持仓, s: 结算价}`
   （本项目统一取 `c` 收盘价，缺失时才回退 `s` 结算价）

### 交割合约的判定

从**当前月**开始逐月往前试探日线，最多回看 `MAX_MONTHS_BACK` 个月，按下列规则判断是否已交割：

- 月份 < 当前月：已交割；月份 > 当前月：未交割（避免日线延迟时把下月合约误判成交割价）。
- 当月合约：持仓 = 0 → 已交割。
- 当月合约已不在挂牌列表、且最后一根日线**早于**全市场最新交易日 → 已交割（例如 BU2611）。
- 当月合约仍在挂牌，但日线落后最新交易日 > 3 天 → 已交割；如果最后一根日线就是最新交易日，则不判交割，防止挂牌列表短暂漏掉仍在交易的合约（例如 EG2611）。

每个品种收集最近 **3 个**已交割合约（老 → 新），最后一个作为当前基准，写入 `data/index.json` 的 `deliveries`；行内图左侧 3 根灰柱直接读取该字段。

交割价 = 该合约**最后一个持仓 > 0 的交易日**的收盘价。
（新浪会给已交割合约追加几根 `p=0`、价格失真的占位行，直接取最后一根会拿到错的数。）

### 僵尸品种过滤

- **品种层面**：`EXCLUDE_EXCHANGE = {"cffex"}` 剔除中金所；`EXCLUDE_PREFIX` 剔除贵金属和已无成交的历史遗留品种（强麦 WH、普麦 PM、粳稻 JR、早籼稻 RI、晚籼稻 LR、菜籽 RS、动力煤 ZC、线材 WR、纤维板 FB、胶合板 BB 等）。
- **只按品种过滤，不按单个合约过滤**：品种内部的所有挂牌合约都保留。否则容易把最近交割月或低成交但仍在挂牌的合约误删，导致基准错月（例如 BU2611）。
- 总成交量与总持仓量都为 0 的品种会自动跳过；过滤后活跃合约不足 `MIN_LIVE`（默认 3）个的品种也会跳过。

## 页面口径（前端计算）

`index.html` 直接读取 `data/index.json` 的 `chain`，为每个品种同时算两个合约：

- **相对最优**：排除最近月 `chain[0]`，以 `latest_trade_date` 为时间起点，在方向与最高月效率合约一致的 `chain[1:]` 里取 `|basis_rate| − λ × 剩余月数` 最大者，`λ = min(22% × 最高月效率, 4.0)`。
- **绝对最优**：`chain` 里 `|basis_rate|` 最大者。

顶部排行图只展示当前口径下 `|基差率| ≥ 5%` 的品种；下方表格保留全部，排序跟随顶部切换。行内柱状图的蓝点 / 橙点分别标记两者。左侧 3 根灰柱来自数据端的 `deliveries`（最近 3 个交割价），不参与相对/绝对最优计算；这些最优口径在前端计算，`pipeline.py` 不需要改。

## 生意社参考价

`spot.py` 抓取 <https://www.100ppi.com/sf/> 的现期表，写入 `data/spot.json`，前端在「品种」和「相对最优」之间展示。只保留本站品种池里有的代码；没有参考价的品种显示“—”。玻璃、烧碱、鸡蛋、生猪的现货单位与期货不同，用页面自带的现期差折算成期货口径，原始现货价和单位在 `raw` / `raw_unit` 里，鼠标悬停可看。抓取失败时保留旧文件，不影响行情更新。

## 常见维护

### 加/减品种

默认跑新浪品种表里的全部商品期货。想临时排除某个品种：

```python
# pipeline.py
EXCLUDE_PREFIX = {
    "AU",   # 黄金
    ...
    "XX",   # 你的品种
}
```

或者直接在 README 写 `## 品种` 小节做白名单（每行 `代码`，可选中文名）：

```markdown
## 品种

- JD 鸡蛋
- RB 螺纹钢
```

写了白名单就只跑白名单里的品种，顺序也会按白名单顺序。

### 新浪加了新品种

品种表是运行时抓的，新品种会自动出现。但如果它的合约代码前缀和预期不同，
看日志里打印的 `交割 XXXXX @价格 | 活跃 N`，前缀就是从合约代码反推出来的，
把它写进 `EXCLUDE_PREFIX` 或白名单即可。

### 某个品种没数据

日志里会有三种提示，按顺序排查：

| 日志 | 含义 |
| --- | --- |
| `合约太少(N)` | 该品种挂牌合约不足 3 个，多半已停止交易 |
| `未找到交割合约` | 往前探 30 个月都没找到已交割的合约，检查合约代码前缀 |
| `有效合约太少 / 时间轴过短` | 日线接口没数据，或合约刚上市 |

### 数据文件

```
data/index.json     品种索引 + 更新时间 + 每个品种的合约阶梯（chain），一览页直接读取
data/<CODE>.json    {delivery, dates[], contracts[{...,prices[]}]}，历史明细备用
```

`prices` 与 `dates` 等长，未上市/停牌为 `null`。

## 定时任务

### 本机计划任务（主）

- 运行 `scripts\install_local_task.ps1` 注册 Windows 计划任务，工作日 15:05 / 15:35 / 17:45 执行 `scripts\local_update.ps1`
- 脚本先 `git pull`，再跑 `pipeline.py` + `spot.py`；按 `latest_trade_date` 判断是否出现新交易日
- 没有新交易日（休市或数据源未出）时回滚 `data/`，不提交
- 有新数据时提交 `data/` 并 push，push 触发 `pages.yml` 部署 Pages
- 日志：`%LOCALAPPDATA%\bp-updater\logs\update-YYYY-MM-DD.log`
- 脚本在 15:05 前直接退出；已关闭 `StartWhenAvailable`，错过的触发不会在次日早上补跑
- 如果 15:05 / 15:35 / 17:45 都错过，由云端 21:30 兜底
- 电脑需保持开机并登录；这是本机任务能使用 SSH key 推送的前提

### GitHub Actions（兜底）

`.github/workflows/daily_update.yml`：

- 云端只在工作日北京 21:30 跑一次，防止本机整天离线
- 云端计划任务同样只在 15:05 后执行；被 GitHub 延迟到次日凌晨/早上会跳过
- 15:05 后是否更新看数据：`latest_trade_date` 落后就补跑
- 15:xx 采集的是收盘价初稿；**17:30 之后采集的才算定稿**
- 今天已定稿但数据源仍停在前一交易日时，视为休市/数据未出，跳过
- 每月 1 日一次 keepalive，防止 GitHub 因 60 天无活动自动停用定时任务
- 修改 `README.md` / `pipeline.py` / workflow 本身也会触发
- 也可以手动触发：Actions → Daily Basis Update → Run workflow
- 提交数据后由同一 workflow 的 `deploy` job 直接部署 Pages；`pages.yml` 负责人工 push 的部署

> 本机任务由 `scripts\local_update.ps1` 直接 push，因此 `pages.yml` 会正常触发；云端兜底用 `GITHUB_TOKEN` 推送，不会触发其他 workflow，所以 workflow 内自带 deploy job。

GitHub Pages 由 `pages.yml` 在 push 后发布。
