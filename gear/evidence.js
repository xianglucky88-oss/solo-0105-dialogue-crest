// 证据核对与倍率恢复。
//
// 流程：
//  1. 逐窗测原录 RMS，按工单帧区间确定所属换档；
//     含触满幅样本 / 跨多个档 / RMS 为零 / 不落在任何换档区间的窗不作定标物证。
//  2. 有效证据构成图：档为节点，同组关系与台账精确对为边；标称是档上的一元约束。
//  3. 每个连通分量（一组证据）在有限正倍率表上做约束求解：
//     - 标称容差：|20log10(r*m) - 标称dB| <= nominalDb 容差；
//     - 同组容差：组内任意两窗恢复值 dB 极差 <= groupDb 容差；
//     - 台账精确对：登记 RMS（统一精度）× 各自倍率，BigInt 分数精确相等。
//  4. 分量无解 => 证据合不起来，挂起经有效参考相连的全部档；
//     有解但无有效绝对标称锚 => 不能绝对定标，全部档不证；
//     有锚且有解 => 逐档求“在所有相容校准中可取的倍率集合”，恰有一个才可用。

import {measureChannel} from './measure.js';
import {registerRms, decimalRat, ratKey, ratProductEqual, ratToNumber} from './decimal.js';

const DB_EPS = 1e-9;

export function dbFromLinear(value) {
  return value > 0 ? 20 * Math.log10(value) : -Infinity;
}

// ---------------------------------------------------------------------------
// 窗口测量与物证资格
// ---------------------------------------------------------------------------

export function analyzeWindows(order, audio) {
  const records = [];
  const byId = new Map(order.windowById); // 规范化时已放入全部窗定义

  for (const channel of order.channels) {
    for (const def of channel.windows) {
      const measured = measureChannel(audio, def.channel, def.start, def.end);
      const overlaps = channel.shifts.filter(sh => sh.start < def.end && sh.end > def.start);

      const reasons = [];
      let gear = null;
      if (overlaps.length === 0) {
        reasons.push('no-registered-shift');
      } else if (overlaps.length > 1) {
        reasons.push('spans-multiple-gears');
      } else {
        gear = overlaps[0].gear;
        if (def.gearDeclared != null && def.gearDeclared !== gear) {
          throw new Error(`参考窗 ${def.id} 声明档位 ${def.gearDeclared} 与源帧区间所属档 ${gear} 不一致；工单以源帧换档区间为准。`);
        }
      }
      if (measured.fullScale) reasons.push('full-scale-sample');
      if (measured.zeroRms) reasons.push('zero-rms');

      const precision = order.rmsPrecision;
      const registeredText = def.registeredRms != null
        ? registerRms(def.registeredRms, precision) // 工单直接登记值同样按统一精度书写
        : registerRms(measured.rms, precision);
      // 零 RMS 窗是排除物证，不参与精确等式，无需（也不能）构造正分数。
      const registeredRat = measured.rms > 0 || def.registeredRms != null ? decimalRat(registeredText) : null;

      const record = {
        id: def.id,
        channel: def.channel,
        start: def.start,
        end: def.end,
        group: def.group,
        nominalDb: def.nominalDb,
        nominalRms: def.nominalRms,
        toleranceDb: def.toleranceDb,
        measured,
        rms: measured.rms,
        registeredRmsText: registeredText,
        registeredRms: registeredRat ? ratToNumber(registeredRat) : 0,
        registeredRat,
        overlaps: overlaps.map(sh => ({ id: sh.id, gear: sh.gear, start: sh.start, end: sh.end })),
        gear,
        eligible: reasons.length === 0,
        reasons,
      };
      records.push(record);
    }
  }
  return { records, byId };
}

// 标称约束下某个候选倍率是否通过容差。
export function nominalAllows(record, candidate, order) {
  let nominalDb = record.nominalDb;
  if (nominalDb == null && record.nominalRms != null) nominalDb = dbFromLinear(record.nominalRms);
  if (nominalDb == null) return true; // 无标称的窗不构成一元约束
  const tol = record.toleranceDb ?? order.tolerances.nominalDb;
  const recoveredDb = dbFromLinear(record.rms * candidate.value);
  return Math.abs(recoveredDb - nominalDb) <= tol + DB_EPS;
}

// ---------------------------------------------------------------------------
// 证据图与约束
// ---------------------------------------------------------------------------

function buildPairChecks(records, order, pairResults) {
  const checks = [];

  // 同组：组内每一对有效窗构成一条 dB 极差约束。
  const groups = new Map();
  for (const rec of records) {
    if (!rec.eligible || !rec.group) continue;
    if (!groups.has(rec.group)) groups.set(rec.group, []);
    groups.get(rec.group).push(rec);
  }
  for (const [groupId, members] of groups) {
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i], b = members[j];
        checks.push({
          kind: 'group',
          id: `group:${groupId}:${a.id}~${b.id}`,
          group: groupId,
          wa: a, wb: b,
          gears: new Set([a.gear, b.gear]),
          test(assignment) {
            const ma = assignment.get(a.gear), mb = assignment.get(b.gear);
            if (!ma || !mb) return true; // 尚未全部赋值
            const da = dbFromLinear(a.rms * ma.value);
            const db = dbFromLinear(b.rms * mb.value);
            return Math.abs(da - db) <= order.tolerances.groupDb + DB_EPS;
          },
          describe(assignment) {
            const ma = assignment.get(a.gear), mb = assignment.get(b.gear);
            return {
              kind: 'group', group: groupId, windows: [a.id, b.id],
              gears: [a.gear, b.gear],
              recoveredDb: [ma ? dbFromLinear(a.rms * ma.value) : null, mb ? dbFromLinear(b.rms * mb.value) : null],
              toleranceDb: order.tolerances.groupDb,
            };
          },
        });
      }
    }
  }

  // 台账精确对：仅当两端窗都是有效物证时成为硬约束并连边。
  for (const pair of pairResults) {
    if (!pair.usable) continue;
    const a = pair.recordA, b = pair.recordB;
    checks.push({
      kind: 'exact',
      id: `pair:${pair.id}`,
      pairId: pair.id,
      wa: a, wb: b,
      gears: new Set([a.gear, b.gear]),
      test(assignment) {
        const ma = assignment.get(a.gear), mb = assignment.get(b.gear);
        if (!ma || !mb) return true;
        return ratProductEqual(a.registeredRat, ma.rat, b.registeredRat, mb.rat);
      },
      describe(assignment) {
        const ma = assignment.get(a.gear), mb = assignment.get(b.gear);
        return {
          kind: 'exact', pair: pair.id, windows: [a.id, b.id], gears: [a.gear, b.gear],
          registeredRms: [a.registeredRmsText, b.registeredRmsText],
          multipliers: [ma ? ma.value : null, mb ? mb.value : null],
          exact: assignment.size === 0 ? null : this.test(assignment),
        };
      },
    });
  }

  return { checks, groups };
}

function evaluatePairs(order, recordById) {
  return order.ledgerPairs.map(pair => {
    const a = recordById.get(pair.a);
    const b = recordById.get(pair.b);
    if (!a || !b) throw new Error(`台账参考对 ${pair.id ?? `${pair.a}-${pair.b}`} 引用了不存在的参考窗：${!a ? pair.a : pair.b}。`);
    const result = {
      id: pair.id, a: pair.a, b: pair.b, recordA: a, recordB: b,
      usable: false, reason: null, satisfying: [],
    };
    if (!a.eligible || !b.eligible) {
      const bad = [!a.eligible ? a : null, !b.eligible ? b : null].filter(Boolean);
      result.reason = `endpoint-not-evidence:${bad.map(r => `${r.id}(${r.reasons.join('|')})`).join(',')}`;
      return result;
    }
    result.usable = true;
    // 报告用：表内哪些倍率组合满足精确等式。
    for (const ma of order.multipliers) {
      for (const mb of order.multipliers) {
        if (ratProductEqual(a.registeredRat, ma.rat, b.registeredRat, mb.rat)) {
          result.satisfying.push({ gearA: a.gear, multiplierA: ma.value, keyA: ma.key, gearB: b.gear, multiplierB: mb.value, keyB: mb.key });
        }
      }
    }
    return result;
  });
}

function componentsOf(gears, edges) {
  const parent = new Map(gears.map(g => [g, g]));
  const find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const union = (a, b) => { parent.set(find(a), find(b)); };
  for (const e of edges) union(e.a, e.b);
  const map = new Map();
  for (const g of gears) {
    const root = find(g);
    if (!map.has(root)) map.set(root, []);
    map.get(root).push(g);
  }
  return [...map.values()].map(members => ({ id: members.slice().sort().join('|'), gears: members.sort() }));
}

// 一个分量的约束求解：findSolution 返回首个相容赋值（gear -> candidate）。
function solver(componentGears, domain, checks) {
  const relevant = checks.filter(c => [...c.gears].every(g => componentGears.includes(g)));
  const variables = [...componentGears].sort((a, b) => domain[a].length - domain[b].length || a.localeCompare(b));

  function findSolution(fixes = {}) {
    const assignment = new Map();
    for (const [g, cand] of Object.entries(fixes)) {
      if (!componentGears.includes(g)) continue;
      if (!domain[g].some(c => c.key === cand.key)) return null;
      assignment.set(g, cand);
    }
    const ordered = variables.filter(g => !(g in fixes));

    const okIncremental = (gearJustAssigned) => {
      for (const check of relevant) {
        if (!check.gears.has(gearJustAssigned)) continue;
        let ready = true;
        for (const g of check.gears) if (!assignment.has(g)) { ready = false; break; }
        if (ready && !check.test(assignment)) return false;
      }
      return true;
    };

    function dfs(depth) {
      if (depth === ordered.length) {
        // 兜底：所有约束在完整赋值下再验一次。
        for (const check of relevant) if (!check.test(assignment)) return null;
        return new Map(assignment);
      }
      const gear = ordered[depth];
      for (const cand of domain[gear]) {
        assignment.set(gear, cand);
        if (okIncremental(gear)) {
          const found = dfs(depth + 1);
          if (found) return found;
        }
        assignment.delete(gear);
      }
      return null;
    }

    // 先放固定变量并做一次增量检查。
    for (const g of Object.keys(fixes)) {
      if (!okIncremental(g)) return null;
    }
    return dfs(0);
  }

  return { findSolution, relevant };
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

export function resolveEvidence(order, audio) {
  const { records } = analyzeWindows(order, audio);
  const recordById = new Map(records.map(r => [r.id, r]));
  const pairResults = evaluatePairs(order, recordById);
  const validRecords = records.filter(r => r.eligible);
  const { checks, groups } = buildPairChecks(records, order, pairResults);

  // 档节点：至少有一个有效参考窗的档。
  const gearSet = new Set(validRecords.map(r => r.gear));
  const gears = [...gearSet].sort();

  // 边：同组连接 + 有效台账对连接。
  const edges = [];
  for (const check of checks) {
    if (check.kind === 'group') edges.push({ a: check.wa.gear, b: check.wb.gear, via: check.id });
    if (check.kind === 'exact') edges.push({ a: check.wa.gear, b: check.wb.gear, via: check.id });
  }
  const components = componentsOf(gears, edges);

  // 每个档的一元标称定义域（所有该档有效标称窗的允许候选交集）。
  const nominalByGear = new Map(gears.map(g => [g, []]));
  for (const rec of validRecords) {
    if (rec.nominalDb != null || rec.nominalRms != null) nominalByGear.get(rec.gear).push(rec);
  }

  const gearVerdicts = new Map();
  const componentReports = [];
  let anchoredAny = false;

  for (const component of components) {
    const cg = component.gears;
    const domain = {};
    for (const g of cg) {
      let allowed = [...order.multipliers];
      for (const rec of nominalByGear.get(g)) {
        allowed = allowed.filter(cand => nominalAllows(rec, cand, order));
      }
      domain[g] = allowed;
    }
    const { findSolution, relevant } = solver(cg, domain, checks);
    const baseline = findSolution({});

    const hasNominalEvidence = cg.some(g => nominalByGear.get(g).length > 0);
    const hasValidAnchor = hasNominalEvidence && baseline != null;
    if (hasValidAnchor) anchoredAny = true;

    const report = {
      id: component.id,
      gears: cg,
      anchored: hasNominalEvidence,
      anchorUsable: hasValidAnchor,
      status: null,
      solution: null,
      gearVerdicts: {},
      constraints: relevant.map(c => ({ id: c.id, kind: c.kind, ...(c.describe ? c.describe(new Map()) : {}) })),
    };

    if (!baseline) {
      report.status = 'conflict';
      for (const g of cg) {
        const empty = domain[g].length === 0;
        gearVerdicts.set(g, {
          gear: g, componentId: component.id, proven: false, suspended: true,
          reason: empty ? 'nominal-no-candidate' : 'evidence-conflict',
          possibleMultipliers: [], multiplier: null,
        });
        report.gearVerdicts[g] = gearVerdicts.get(g);
      }
      componentReports.push(report);
      continue;
    }

    report.solution = assignmentToJson(baseline);

    if (!hasNominalEvidence) {
      report.status = 'unanchored';
      for (const g of cg) {
        const possible = domain[g].filter(c => findSolution({ [g]: c }) !== null);
        const verdict = {
          gear: g, componentId: component.id, proven: false, suspended: false,
          reason: 'missing-absolute-anchor', multiplier: null,
          possibleMultipliers: possible.map(c => c.value),
        };
        gearVerdicts.set(g, verdict);
        report.gearVerdicts[g] = verdict;
      }
      componentReports.push(report);
      continue;
    }

    report.status = 'resolved';
    for (const g of cg) {
      const possible = domain[g].filter(c => findSolution({ [g]: c }) !== null);
      const unique = possible.length === 1 ? possible[0] : null;
      const verdict = {
        gear: g, componentId: component.id,
        proven: unique != null,
        suspended: false,
        reason: unique ? null : 'multiplier-not-unique',
        multiplier: unique ? unique.value : null,
        multiplierKey: unique ? unique.key : null,
        possibleMultipliers: possible.map(c => c.value),
      };
      gearVerdicts.set(g, verdict);
      report.gearVerdicts[g] = verdict;
    }
    componentReports.push(report);
  }

  // 仅在换档区间出现、但没有任何有效参考窗的档：无证据，不可定标。
  for (const gearName of order.gearNames) {
    if (!gearVerdicts.has(gearName)) {
      gearVerdicts.set(gearName, {
        gear: gearName, componentId: null, proven: false, suspended: false,
        reason: 'no-valid-reference', multiplier: null, possibleMultipliers: [],
      });
    }
  }

  return {
    records, recordById, pairResults, groups: [...groups.entries()].map(([id, members]) => ({
      id, windows: members.map(m => m.id),
    })),
    components: componentReports,
    gearVerdicts,
    anchoredAny,
    validCount: validRecords.length,
    invalidCount: records.length - validRecords.length,
  };
}

function assignmentToJson(assignment) {
  const out = {};
  for (const [g, cand] of assignment) out[g] = cand.value;
  return out;
}
