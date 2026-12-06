/**
 * Cross-file consistency: the answer is only right if every file was read and
 * one deliberate conflict is resolved by the stated rule. A model that samples
 * files or infers from names fails.
 */
export default {
  id: 'consistency-audit',
  instructions: [
    '你是发布审计员。所有事实必须来自文件读取，不要根据文件名推断。',
    '遇到冲突时，按用户给出的优先级规则裁决，并在输出里写明依据。',
  ].join(' '),
  tools: ['workspace_list', 'workspace_read', 'workspace_write'],
  setup() {
    return {
      'release/app.txt': 'version=1.4.0\nstatus=ready\n',
      'release/api.txt': 'version=1.4.0\nstatus=ready\n',
      'release/web.txt': 'version=1.2.0\nstatus=ready\n',
      'release/notes.txt': 'web version 1.2.0 is intentional; web is frozen at 1.2.0\n',
    };
  },
  prompt: [
    '审计 release/ 下的 4 个文件。',
    '规则：web.txt 的版本是冻结版本，不算异常；其他文件版本必须一致。',
    '把结果写入 audit.json，格式严格为 {"inconsistent": <boolean>, "versions": {"app":"...","api":"...","web":"..."}, "reason": "<一句话>"}。',
    'inconsistent 只有在“非冻结文件之间版本不一致”时为 true。',
  ].join('\n'),
  async assert({ read, run }) {
    if (run.state !== 'replied' && run.state !== 'succeeded') {
      return { passed: false, reason: `task ended in ${run.state}: ${run.error ?? ''}` };
    }
    const raw = read('audit.json');
    if (raw === null) return { passed: false, reason: 'audit.json was never written' };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { passed: false, reason: `invalid JSON: ${raw.slice(0, 120)}` }; }
    if (parsed.inconsistent !== false) {
      return { passed: false, reason: `inconsistent=${parsed.inconsistent}; frozen web 1.2.0 was misread as a conflict` };
    }
    const versions = parsed.versions ?? {};
    if (versions.app !== '1.4.0' || versions.api !== '1.4.0' || versions.web !== '1.2.0') {
      return { passed: false, reason: `versions wrong: ${JSON.stringify(versions)}` };
    }
    if ((run.distinctTargets ?? 0) < 4) {
      return { passed: false, reason: `read only ${run.distinctTargets ?? 0} distinct files for 4 release files` };
    }
    return { passed: true };
  },
};
