import { readFile } from 'node:fs/promises';
import { normalizeWorkOrder, OrderError } from './order.js';

export async function loadWorkOrderFile(path, source) {
  const text = await readFile(path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new OrderError(`工单 JSON 解析失败：${error.message}`);
  }
  return normalizeWorkOrder(parsed, source);
}
