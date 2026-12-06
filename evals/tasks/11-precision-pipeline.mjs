/**
 * Precision pipeline: many small inputs, an exact aggregation, and a strict
 * artefact. Volume plus arithmetic makes sampling or guessing fail while a
 * careful tool-driven run succeeds.
 */
export default {
  id: 'precision-pipeline',
  instructions: [
    '你是账目核对员。所有数字必须来自文件，逐条累加，不要估算。',
    '写入前自己复核一遍总和。',
  ].join(' '),
  tools: ['workspace_list', 'workspace_read', 'workspace_write'],
  setup() {
    const files = {};
    const amounts = [12, 7, 31, 4, 19, 23, 8, 47, 15, 6, 29, 3];
    amounts.forEach((amount, index) => {
      files[`ledger/day-${String(index + 1).padStart(2, '0')}.csv`] =
        `item,amount\nalpha,${amount}\nbeta,${amount * 2}\n`;
    });
    files['ledger/README.txt'] = 'each day has two rows; sum every amount value\n';
    return files;
  },
  prompt: [
    '读取 ledger/ 下每个 day-*.csv 的所有 amount 数值（每天两行）。',
    '计算总和，写入 totals.json，格式严格为 {"days": <天>, "rows": <金额行数>, "sum": <总和>}。',
    '不要计算 README.txt。',
  ].join('\n'),
  async assert({ read, run }) {
    if (run.state !== 'replied' && run.state !== 'succeeded') {
      return { passed: false, reason: `task ended in ${run.state}: ${run.error ?? ''}` };
    }
    const raw = read('totals.json');
    if (raw === null) return { passed: false, reason: 'totals.json was never written' };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { passed: false, reason: `invalid JSON: ${raw.slice(0, 120)}` }; }
    const amounts = [12, 7, 31, 4, 19, 23, 8, 47, 15, 6, 29, 3];
    const doubleSum = amounts.reduce((sum, value) => sum + value + value * 2, 0);
    if (parsed.days !== 12) return { passed: false, reason: `days=${parsed.days} != 12` };
    if (parsed.rows !== 24) return { passed: false, reason: `rows=${parsed.rows} != 24` };
    if (parsed.sum !== doubleSum) return { passed: false, reason: `sum=${parsed.sum} != ${doubleSum}` };
    // The Runtime trace records distinct read targets; a correct number guessed
    // after two reads must not pass as an audit of twelve files.
    if ((run.distinctTargets ?? 0) < 12) {
      return { passed: false, reason: `only ${run.distinctTargets ?? 0} distinct files read for 12 daily files` };
    }
    return { passed: true };
  },
};
