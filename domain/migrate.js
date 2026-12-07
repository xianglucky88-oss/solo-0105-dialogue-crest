// 迁移流程的便捷入口别名。主实现与文档见 ./migration.js。
// 同时导出常用函数与若干同义名，便于不同调用方引用。

export {
  MIGRATION_SCHEMA,
  runMigration,
  runMigration as migrate,
  runMigration as migrateDialogue,
  runMigration as planAndMigrate,
  normalizeOrder,
  normalizeSentences,
  normalizeDecisions,
  readPcm16,
  writePcm16,
  synthesizeSegment,
  meanSquaredError,
  sliceFrames,
  segmentLength,
  roundHalfUp,
} from './migration.js';

export {buildRows, analyzeRows, scoreSentence, lexBetter} from './migrate-plan.js';
export {buildMainFixture, buildTieFixture} from './migrate-fixture.js';
