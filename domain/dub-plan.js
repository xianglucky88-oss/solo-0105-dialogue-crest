// 段内编辑规划：操作只发生在相邻同步点之间，不跨点、不改同步样帧、不动保护及签样。
// 每段独立枚举各周期的许可操作（保留/删除/尾部复制一次，各路同剪），
// 先最小化编辑总代价；同价比较所选操作的录入序号序列，前缀相等取短。
const RANK = {retain: 0, delete: 1, copy: 2};
const NAME = ['retain', 'delete', 'copy'];

export function segmentPlans(segment, periods) {
  const local = periods.filter(period => period.start >= segment.start && period.end <= segment.end);
  const plans = [];
  const chosen = new Array(local.length);
  const visit = (at, cost) => {
    if (at === local.length) {
      plans.push({cost, actions: chosen.slice(), periods: local.map(period => period.index)});
      return;
    }
    const period = local[at];
    for (const name of NAME) {
      if (!period.actions.has(name)) continue;
      chosen[at] = name;
      visit(at + 1, cost + period.actions.get(name));
    }
  };
  visit(0, 0);
  plans.sort((a, b) => (a.cost - b.cost) || compareActions(a.actions, b.actions));
  return plans;
}

function compareActions(left, right) {
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const diff = RANK[left[i]] - RANK[right[i]];
    if (diff) return diff;
  }
  return left.length - right.length;
}

// 段内动作序列在整单录入序号上的投影，用于跨段同价裁决。
export function actionSignature(plan, indexById) {
  return plan.actions.map((name, at) => indexById[plan.periods[at]] * 3 + RANK[name]);
}
