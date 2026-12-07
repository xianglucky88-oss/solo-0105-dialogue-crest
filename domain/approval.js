// 批准状态机：补撤校验帧后以当前工单重判可交性、有效窗和档；再批准才替换旧批准件。
// 停交或退件时仍可取回旧批准件及其校验帧和档。原音与参考始终保留，不随批准件改动。
import {processTicket} from './ticket.js';

export function createApprovalStore() {
  let approved = null;
  return {
    // 用当前工单重新判定；通过且显式批准后替换旧件，返回新旧状态。
    submit(rawOrder, options = {}) {
      const result = processTicket(rawOrder, options);
      return {result, current: approved};
    },
    approve(result) {
      if (!result || !result.deliverable) throw new Error('只有可交件才能批准。');
      const previous = approved;
      approved = snapshot(result);
      return {approved, replaced: previous ?? null};
    },
    // 撤掉若干校验帧后，以剩余工单重新判定（不自动替换批准件）。
    revise(rawOrder, revokedFrames, options = {}) {
      const remaining = removeCheckFrames(rawOrder, revokedFrames);
      const result = processTicket(remaining, options);
      return {result, current: approved, revisedOrder: remaining};
    },
    current() {return approved;},
  };
}

function removeCheckFrames(rawOrder, revokedFrames) {
  const revoked = new Set(revokedFrames);
  return {...rawOrder, checks: rawOrder.checks.filter(check => !revoked.has(check.frame))};
}

function snapshot(result) {
  return {
    wav: result.wav,
    report: result.report,
    checkFrames: result.order.checkFrames.map(({frame, channel, code}) => ({frame, channel, code})),
    commonGain: {...result.gain.tier},
    solution: structuredClone(result.solution),
  };
}
