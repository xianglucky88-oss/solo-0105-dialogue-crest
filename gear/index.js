// 工单换档校准的库入口（浏览器与 Node 同构，无 Node 内置依赖）。
export {processWorkOrder} from './process.js';
export {normalizeOrder, readOrderJson, WorkOrderError, ORDER_SCHEMA, REPORT_SCHEMA} from './order.js';
export {resolveEvidence, analyzeWindows} from './evidence.js';
export {measureChannel, measureChannels, wholePeak, FULL_SCALE} from './measure.js';
export {registerRms, decimalRat, ratEqual, ratProductEqual} from './decimal.js';
export {
  happyScenario, ceilingScenario, conflictScenario, ambiguousScenario, pinScenario,
  exclusionsScenario, noAnchorScenario, dialogueExclusionScenario, pairConflictScenario,
  allScenarios, writeScenarioDir, RATE, TABLE, DIALOGUE_RMS,
} from './fixture.js';
