const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// 使用页面中的真实函数，不启动网络请求或依赖第三方包。
const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const functions = script.split("/* ============================== 交互 ============================== */")[0];
const ctx = vm.createContext({});
vm.runInContext(functions, ctx);

const fixture = () => ({
  code: "T",
  delivery_contract: "T2611",
  delivery_price: 110,
  deliveries: [
    { contract: "T2609", ym: 2609, price: 115 },
    { contract: "T2611", ym: 2611, price: 110 },
  ],
  chain: [
    { code: "T2612", ym: 2612, last: 100, basis: 10, basis_rate: 10 },
    { code: "T2702", ym: 2702, last: 90, basis: 20, basis_rate: 22.22 },
    { code: "T2704", ym: 2704, last: 125, basis: -15, basis_rate: -12 },
  ],
});

// 模拟新版 pipeline 写入的参照口径字段 (参照合约自身为 null, 其余四舍五入到两位小数)
const fixtureWithRef = () => {
  const v = fixture();
  const rows = [
    [null, true, null, null, null, 0, null],
    ["T2612", false, 100, 10, 11.11, 2, 5.56],
    ["T2612", false, 100, -25, -20, 4, -5],
  ];
  v.chain.forEach((c, i) => {
    const [refCode, isRef, refPrice, refBasis, refRate, months, monthlyRate] = rows[i];
    Object.assign(c, {
      is_ref: isRef, ref_code: refCode, ref_price: refPrice,
      ref_basis: refBasis, ref_rate: refRate, months, monthly_rate: monthlyRate,
    });
  });
  return v;
};

function approx(actual, expected, precision = 10) {
  assert.ok(Math.abs(actual - expected) < Math.pow(10, -precision), `${actual} != ${expected}`);
}

test("交割柱仅作参考，围绕首个可交易合约计算基差率与月均速率", () => {
  const v = fixture();
  const before = JSON.stringify(v.chain);
  const bars = ctx.termBars(v);
  assert.equal(bars.length, 5);
  assert.equal(bars[0].isBase, true);
  assert.equal(bars[1].isBase, true);
  assert.equal(bars[0].rate, null);
  assert.equal(bars[1].rate, null);
  assert.equal(bars[2].isAnchor, true);
  assert.equal(bars[2].referenceCode, null);
  assert.equal(bars[2].referencePrice, null);
  assert.equal(bars[2].basis, null);
  assert.equal(bars[2].rate, null);
  assert.equal(bars[2].monthlyRate, null);
  assert.equal(bars[3].referenceCode, "T2612");
  assert.equal(bars[3].basis, 10);
  approx(bars[3].rate, 100 / 9);
  assert.equal(bars[3].months, 2); // 2612 → 2702，跨年
  approx(bars[3].monthlyRate, 50 / 9);
  assert.equal(bars[4].months, 4);
  assert.equal(bars[4].rate, -20);
  assert.equal(bars[4].monthlyRate, -5);
  assert.equal(JSON.stringify(v.chain), before); // 不改变 JSON 中的旧口径
  assert.equal(ctx.absContract(v).code, "T2704"); // 新口径：20% 大于 11.11%
  // 相对最优以参照合约 T2612 月份为时间起点, 与柱下月均速率同口径
  assert.equal(ctx.optimalContract(v, ctx.monthIndex(2611)).code, "T2702");
});

test("数据端 ref_* 字段与前端重算结果一致", () => {
  const a = ctx.basisChain(fixture());
  const b = ctx.basisChain(fixtureWithRef());
  assert.equal(a.length, b.length);
  assert.equal(b[0].isAnchor, true);
  assert.equal(b[0].referenceCode, null);
  assert.equal(b[0].basis, null);
  assert.equal(b[0].basis_rate, null);
  assert.equal(b[0].monthlyRate, null);
  for (let i = 1; i < a.length; i++) {
    assert.equal(b[i].isAnchor, a[i].isAnchor);
    assert.equal(b[i].referenceCode, a[i].referenceCode);
    assert.equal(b[i].months, a[i].months);
    approx(b[i].basis, a[i].basis);
    approx(b[i].basis_rate, a[i].basis_rate, 2);
    approx(b[i].monthlyRate, a[i].monthlyRate, 2);
  }
  // 数据端四舍五入后的月均速率直接进入排行 / 行内图
  assert.equal(b[1].monthlyRate, 5.56);
});

test("缺少下一个自然月时使用最近的挂牌合约", () => {
  const v = fixture();
  v.chain.shift(); // 交割 T2611 之后没有 T2612 或 T2701
  const bars = ctx.termBars(v);
  assert.equal(bars[2].code, "T2702");
  assert.equal(bars[2].isAnchor, true);
  assert.equal(bars[2].referenceCode, null);
  assert.equal(bars[2].rate, null);
  assert.equal(bars[3].referenceCode, "T2702");
  assert.equal(bars[3].months, 2);
  approx(bars[3].monthlyRate, -14);
});

test("无效价格、无效或非递增月份不生成错误速率", () => {
  const v = fixture();
  v.chain[1].ym = 2612; // 与参照合约同月
  v.chain[2].ym = 2713; // 不存在的月份
  let bars = ctx.termBars(v);
  assert.equal(bars[3].monthlyRate, null);
  assert.equal(bars[4].monthlyRate, null);

  v.chain[0].last = 0;
  bars = ctx.termBars(v);
  for (const b of bars.slice(2)) {
    assert.equal(b.rate, null);
    assert.equal(b.monthlyRate, null);
  }
  assert.doesNotMatch(ctx.rowChart(v), /NaN|Infinity/);
});

test("没有交割历史或挂牌合约时兼容旧数据", () => {
  const v = fixture();
  delete v.deliveries;
  const bars = ctx.termBars(v);
  assert.equal(bars[0].code, "T2611");
  assert.equal(bars[0].isBase, true);
  assert.equal(bars[1].referenceCode, null);
  v.chain = [];
  assert.equal(ctx.termBars(v).length, 1);
  assert.doesNotThrow(() => ctx.rowChart(v));
});

test("图中灰柱均标交割、无基准与跨区连线，近月柱按较交割价显示红绿且月均为彩虹块", () => {
  const v = fixture();
  const chart = ctx.rowChart(v);
  // 近月 T2612 收盘 100 < 交割价 110 -> 基差 +10，红柱
  assert.match(chart, /rbar-pos/);
  assert.match(chart, /rsep/);
  assert.match(chart, /近月合约 T2612/);
  assert.match(chart, />交割</);
  assert.match(chart, />近月</);
  assert.doesNotMatch(chart, />参照</);
  assert.doesNotMatch(chart, /rbar-anchor/);
  assert.doesNotMatch(chart, />基准</);
  assert.doesNotMatch(chart, /T2611 110 -&gt; T2612 100/);
  assert.match(chart, /交割价 110 · 基差 \+10（\+10\.00%）/);
  assert.match(chart, /基差基准：T2612 收盘 100/);
  assert.match(chart, /间隔 2 个月 · 月均基差速率 \+5\.56%\/月/);
  assert.match(chart, /后续合约以此合约收盘价为基准计算基差与月均速率/);
  assert.match(chart, /rmonth-label/);
  assert.match(chart, /class="rmonth-block"/);
  assert.match(chart, /fill="#e0344b"/);
  assert.match(chart, /fill="#12a06b"/);
  assert.match(chart, /月均基差速率 \+5\.56%\/月 · 5 块（每块 1%，最高 8 块）/);
  assert.match(chart, /月均基差速率 -5\.00%\/月 · 5 块（每块 1%，最高 8 块）/);
  assert.doesNotMatch(chart, /rmonthly|rmonth-bg|rmonth-track|rmonth-fill/);
  assert.match(chart, /T2612 100 -&gt; T2702 90/);
  assert.doesNotMatch(chart, /NaN|Infinity/);

  // 近月收盘 120 > 交割价 110 -> 基差 -10，绿柱
  const v2 = fixture();
  v2.chain[0].last = 120;
  const chart2 = ctx.rowChart(v2);
  assert.match(chart2, /交割价 110 · 基差 -10（-8\.33%）/);
  assert.match(chart2, /<rect class="rbar-neg"/);
  assert.match(chart2, /<text class="rrate neg"[^>]*>[\s\S]*?<\/title>近月<\/text>/);
});

test("月均速率每 1% 一块，2% 起显、8 块封顶，低于 2% 不显示", () => {
  const v = {
    code: "T",
    delivery_price: 110,
    deliveries: [{ contract: "T2611", ym: 2611, price: 110 }],
    chain: [
      { code: "T2612", ym: 2612, last: 100 },
      { code: "T2702", ym: 2702, last: 100 / 1.02 }, // 月均 1%，不显示
      { code: "T2703", ym: 2703, last: 100 / 1.09 }, // 月均 3%，3 块
      { code: "T2704", ym: 2704, last: 100 / 1.2 },  // 月均 5%，5 块
      { code: "T2705", ym: 2705, last: 100 / 1.35 }, // 月均 7%，7 块
      { code: "T2706", ym: 2706, last: 100 / 1.54 }, // 月均 9%，封顶 8 块
    ],
  };
  const chart = ctx.rowChart(v);
  assert.equal((chart.match(/<g class="rmonth-g">/g) || []).length, 4);
  assert.equal((chart.match(/class="rmonth-block"/g) || []).length, 23);
  assert.match(chart, /月均基差速率 \+3\.00%\/月 · 3 块（每块 1%，最高 8 块）/);
  assert.match(chart, /月均基差速率 \+5\.00%\/月 · 5 块（每块 1%，最高 8 块）/);
  assert.match(chart, /月均基差速率 \+7\.00%\/月 · 7 块（每块 1%，最高 8 块）/);
  assert.match(chart, /月均基差速率 \+9\.00%\/月 · 8 块（每块 1%，最高 8 块）/);
  assert.match(chart, /8% 及以上封顶 8 块/);
  // 中心红、外围暖色渐变
  assert.match(chart, /fill="#e0344b"/);
  assert.match(chart, /fill="#ef6820"/);
  assert.match(chart, /fill="#f79009"/);
  assert.match(chart, /fill="#eaaa08"/);
  // 低于 2% 的 T2702 不生成色块组，但提示里仍保留精确速率
  assert.doesNotMatch(chart, /\+1\.00%\/月 · 1 块/);
});

test("排行、筛选、最优合约和柱下基差率使用同一个新口径", () => {
  const v = fixture();
  v.name = "测试品种";
  v.exchange_short = "测试所";
  v._chain = ctx.basisChain(v);
  v._rel = ctx.optimalContract(v, ctx.monthIndex(2611));
  v._abs = ctx.absContract(v);
  ctx.fixture = v;
  vm.runInContext('state.index = {varieties: [fixture]}; state.rankMode = "abs"; state.minRate = 19;', ctx);
  assert.equal(ctx.filtered().length, 1);
  assert.equal(vm.runInContext('modeContract(fixture).code', ctx), "T2704");
  assert.equal(v._abs.basis, -25);
  assert.equal(v._abs.basis_rate, -20);
  const row = ctx.summaryRow(v);
  assert.match(row, /T2704/);
  assert.match(row, /-20\.00%/);
  assert.match(row, /基差 -25 · 2612/);
  assert.match(row, /近月合约 T2612/);
  assert.match(row, /<span>近月<\/span><b>100<\/b>/);
  assert.match(row, /基差基准：T2612 收盘 100/);
  // 相对/绝对最优合约的月均速率彩虹块更醒目（核心红/绿）
  assert.match(row, /class="rmonth-block opt"[^>]*fill="#e0344b"/);
  assert.match(row, /class="rmonth-block opt"[^>]*fill="#12a06b"/);
  vm.runInContext('state.minRate = 21', ctx);
  assert.equal(ctx.filtered().length, 0);
  // 相对最优时间起点 = 参照合约月份, 不再依赖传入的 nowMonth
  assert.equal(ctx.optimalContract(v, null).code, "T2702");
});

test("绝对最优与相对最优均排除参照合约，交割价不影响基差排行", () => {
  const v = fixture();
  v.delivery_price = 200;
  const abs = ctx.absContract(v);
  const rel = ctx.optimalContract(v, ctx.monthIndex(2611));
  assert.equal(abs.code, "T2704");
  assert.equal(abs.basis_rate, -20);
  assert.notEqual(rel.code, "T2612");
  assert.equal(ctx.termBars(v)[2].rate, null);
  assert.equal(ctx.termBars(v)[4].rate, abs.basis_rate);
  assert.equal(abs.referenceCode, "T2612");
});

test("全量真实数据的行内图可渲染，近月合约与月份正确", () => {
  const data = JSON.parse(fs.readFileSync(path.join(root, "data", "index.json"), "utf8"));
  assert.ok(data.varieties.length > 0);
  for (const v of data.varieties) {
    const bars = ctx.termBars(v);
    const active = bars.filter(b => !b.isBase);
    const chain = ctx.basisChain(v);
    assert.equal(active.length, v.chain.length, v.code);
    assert.equal(active[0].code, v.chain[0].code, v.code);
    assert.equal(active[0].monthlyRate, null, v.code);
    for (let i = 1; i < active.length; i++) {
      const c = v.chain[i];
      const anchor = v.chain[0];
      assert.equal(active[i].referenceCode, anchor.code, v.code);
      // 新版 JSON 直读 ref_* (两位小数); 旧 JSON 无该字段时校验全精度重算
      if (c.ref_rate != null) assert.equal(active[i].rate, c.ref_rate, v.code);
      else approx(active[i].rate, (anchor.last - c.last) / c.last * 100);
      const months = ctx.monthIndex(c.ym) - ctx.monthIndex(anchor.ym);
      assert.equal(active[i].months, months, v.code);
      if (c.monthly_rate != null) assert.equal(active[i].monthlyRate, c.monthly_rate, v.code);
      else approx(active[i].monthlyRate, active[i].rate / months);
      assert.equal(chain[i].basis_rate, active[i].rate, v.code);
    }
    const abs = ctx.absContract(v);
    const rel = ctx.optimalContract(v, null);
    assert.equal(active.find(b => b.code === abs.code).rate, abs.basis_rate, v.code);
    assert.equal(active.find(b => b.code === rel.code).rate, rel.basis_rate, v.code);
    const chart = ctx.rowChart(v);
    assert.match(chart, /<svg/);
    assert.match(chart, />近月</, v.code);
    assert.doesNotMatch(chart, />参照</, v.code);
    assert.doesNotMatch(chart, /NaN|Infinity/, v.code);
  }
});
