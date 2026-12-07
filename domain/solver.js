// 串声接线求解器：在整数码域枚举换线点与每段每声道的接线（参考、延迟整帧、增益整档）。
// 校验帧上母带节目为零，回读码应等于串声码。
// 接线在其生效段内任一非片头帧超峰即不可用：超峰无法写入有效 PCM16 码。
import {scaleCode} from './pcm-codes.js';

// 计算某帧在给定接线下的串声整数码（半码远离零）；片头前参考为零，超峰返回 null。
export function crosstalkCode(order, frame, route) {
  const sourceFrame = frame - route.delay;
  if (sourceFrame < 0) return 0; // 片头前参考为零
  const reference = order.references[route.referenceIndex];
  return scaleCode(reference.codes[sourceFrame], route.tier.linear);
}

function routeKey(route) {return `${route.referenceIndex}:${route.delay}:${route.tierIndex}`;}

function enumerateAllRoutes(order) {
  const routes = [];
  for (let referenceIndex = 0; referenceIndex < order.references.length; referenceIndex++) {
    for (let delay = 0; delay <= order.delayMax; delay++) {
      for (let tierIndex = 0; tierIndex < order.routeTiers.length; tierIndex++) {
        routes.push({referenceIndex, delay, tierIndex, tier: order.routeTiers[tierIndex], key: routeKey({referenceIndex, delay, tierIndex})});
      }
    }
  }
  return routes;
}

// 预计算每条接线的逐帧超峰前缀计数：overflowPrefix[routeIndex][frame+1] 为 [0,frame] 内超峰帧数。
function buildOverflowPrefix(order, allRoutes) {
  const prefix = allRoutes.map(() => new Uint32Array(order.totalFrames + 1));
  for (let routeIndex = 0; routeIndex < allRoutes.length; routeIndex++) {
    const row = prefix[routeIndex];
    const route = allRoutes[routeIndex];
    for (let frame = 0; frame < order.totalFrames; frame++) {
      row[frame + 1] = row[frame] + (crosstalkCode(order, frame, route) === null ? 1 : 0);
    }
  }
  return prefix;
}

// 接线在段 [start,end) 内是否完全不超峰。
function validInSpan(prefixRow, start, end) {
  return prefixRow[end] - prefixRow[start] === 0;
}

function intersect(a, b) {
  const result = new Set();
  for (const value of a) if (b.has(value)) result.add(value);
  return result;
}

// 求解工单接线。
// 返回 status:
//   conflict —— 无相容接线（校验冲突或段内无可用接线）
//   ambiguous —— 多解且其余帧串码不一致，带 firstDifference {frame,channel}
//   unique —— 唯一（或多解但全片串码一致），带归一化 solution
export function solve(order) {
  const allRoutes = enumerateAllRoutes(order);
  const overflowPrefix = buildOverflowPrefix(order, allRoutes);

  // 单个校验观测的可行接线候选（在该帧不超峰且码在容差内）。
  const observations = order.checkFrames.map(observation => {
    const options = [];
    for (const route of allRoutes) {
      const code = crosstalkCode(order, observation.frame, route);
      if (code !== null && Math.abs(code - observation.code) <= order.tolerance) options.push(route);
    }
    return {...observation, options};
  });
  const unmatchable = observations.find(observation => observation.options.length === 0);
  if (unmatchable) {
    return {
      status: 'conflict',
      reason: '校验冲突：没有任何接线能解释该校验帧。',
      observation: {frame: unmatchable.frame, channel: unmatchable.channel, code: unmatchable.code},
    };
  }

  const feasiblePlans = []; // {switches, restrictions: 每段每声道可行接线键集合}
  const switches = [];

  function segmentOf(frame) {
    let segment = 0;
    while (segment < switches.length && frame >= switches[segment]) segment++;
    return segment;
  }

  function searchSwitches(switchIndex) {
    if (switchIndex === order.switchRanges.length) {
      const bounds = [0, ...switches, order.totalFrames];
      const grouped = Array.from({length: order.segmentCount}, () =>
        Array.from({length: order.master.count}, () => []));
      for (const observation of observations) grouped[segmentOf(observation.frame)][observation.channel].push(observation);

      const restrictions = [];
      let viable = true;
      for (let segmentIndex = 0; segmentIndex < order.segmentCount; segmentIndex++) {
        const start = bounds[segmentIndex];
        const end = bounds[segmentIndex + 1];
        // 该段内不超峰的全部接线。
        const spanValid = new Set();
        for (let routeIndex = 0; routeIndex < allRoutes.length; routeIndex++) {
          if (validInSpan(overflowPrefix[routeIndex], start, end)) spanValid.add(allRoutes[routeIndex].key);
        }
        if (spanValid.size === 0) {viable = false; break;} // 整段无可用接线，计划作废
        const channels = grouped[segmentIndex].map(cell => {
          if (cell.length === 0) return spanValid; // 无校验约束：取该段全部不超峰接线
          let common = new Set(cell[0].options.map(route => route.key));
          for (let k = 1; k < cell.length; k++) {
            common = intersect(common, new Set(cell[k].options.map(route => route.key)));
          }
          return intersect(common, spanValid); // 同时满足校验与段内不超峰
        });
        if (channels.some(routes => routes.size === 0)) {viable = false; break;}
        restrictions.push(channels);
      }

      if (viable) feasiblePlans.push({switches: [...switches], restrictions});
      return;
    }
    const [low, high] = order.switchRanges[switchIndex];
    const after = switchIndex === 0 ? 0 : switches[switchIndex - 1] + 1;
    for (let frame = Math.max(low, after); frame <= high; frame++) {
      switches[switchIndex] = frame;
      searchSwitches(switchIndex + 1);
    }
  }
  searchSwitches(0);

  if (feasiblePlans.length === 0) {
    return {status: 'conflict', reason: '校验冲突：换线点与接线无法同时满足全部校验帧，或段内接线超峰。'};
  }

  const difference = firstCrosstalkDifference(order, feasiblePlans, allRoutes);
  if (difference) return {status: 'ambiguous', reason: '多解且串码不一致。', ...difference};

  return {status: 'unique', solution: normalizeSolution(feasiblePlans[0], allRoutes)};
}

// 任何相容计划（换线点组合 × 每段每声道可行接线）在非校验帧上的串码都必须一致。
// 可行接线已保证段内不超峰，这里只需比较有效码，返回最早差帧与声道。
function firstCrosstalkDifference(order, plans, allRoutes) {
  const routeCount = allRoutes.length;
  const codeAt = new Int32Array(order.totalFrames * routeCount);
  for (let frame = 0; frame < order.totalFrames; frame++) {
    const base = frame * routeCount;
    for (let routeIndex = 0; routeIndex < routeCount; routeIndex++) {
      const code = crosstalkCode(order, frame, allRoutes[routeIndex]);
      codeAt[base + routeIndex] = code === null ? -1 : code;
    }
  }
  const membership = plans.map(plan => plan.restrictions.map(channels => channels.map(restricted => {
    const indices = [];
    for (let routeIndex = 0; routeIndex < routeCount; routeIndex++) {
      if (restricted.has(allRoutes[routeIndex].key)) indices.push(routeIndex);
    }
    return indices;
  })));

  for (let frame = 0; frame < order.totalFrames; frame++) {
    if (order.checkSet.has(frame)) continue;
    const base = frame * routeCount;
    for (let channel = 0; channel < order.master.count; channel++) {
      let expected;
      let initialized = false;
      for (let planIndex = 0; planIndex < plans.length; planIndex++) {
        const plan = plans[planIndex];
        let segmentIndex = 0;
        while (segmentIndex < plan.switches.length && frame >= plan.switches[segmentIndex]) segmentIndex++;
        for (const routeIndex of membership[planIndex][segmentIndex][channel]) {
          const code = codeAt[base + routeIndex];
          if (code === -1) continue;
          if (!initialized) {expected = code; initialized = true;}
          else if (code !== expected) return {firstDifference: {frame, channel}};
        }
      }
    }
  }
  return null;
}

function normalizeSolution(plan, allRoutes) {
  return {
    switches: [...plan.switches],
    segments: plan.restrictions.map(channels => channels.map(restricted =>
      ({...allRoutes.find(route => restricted.has(route.key))}))),
  };
}
