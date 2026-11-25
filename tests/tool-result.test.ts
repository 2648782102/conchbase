import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TOOL_RESULT_STATUSES,
  toolResultStatus,
  withToolStatus,
} from '../src/runtime/tool-result.js';

test('toolResultStatus reads a bounded status from evidence', () => {
  assert.deepEqual([...TOOL_RESULT_STATUSES], [
    'ok',
    'empty',
    'truncated',
    'partial',
    'needs_confirmation',
    'unavailable',
    'blocked',
    'secret_withheld',
  ]);
  for (const status of TOOL_RESULT_STATUSES) {
    const result = withToolStatus({
      ok: true,
      summary: 'done',
      digest: 'sha256:test',
      bytes: 4,
    }, status);
    assert.equal(toolResultStatus(result), status);
  }
});

test('toolResultStatus ignores unknown statuses', () => {
  assert.equal(toolResultStatus({
    ok: true,
    summary: 'done',
    digest: 'sha256:test',
    bytes: 4,
    evidence: { facts: { status: 'surprise' } },
  }), undefined);
  assert.equal(toolResultStatus({
    ok: true,
    summary: 'done',
    digest: 'sha256:test',
    bytes: 4,
  }), undefined);
});

test('withToolStatus adds status facts without replacing existing facts', () => {
  const original = {
    ok: true,
    summary: 'done',
    digest: 'sha256:test',
    bytes: 4,
    truncated: true,
    errorCode: 'partial_result',
    evidence: { facts: { path: 'a.txt', status: 'ok' } },
  };
  const result = withToolStatus(original, 'partial', { count: 2 });
  assert.notEqual(result, original);
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'done');
  assert.equal(result.digest, 'sha256:test');
  assert.equal(result.bytes, 4);
  assert.equal(result.truncated, true);
  assert.equal(result.errorCode, 'partial_result');
  assert.deepEqual({ ...result.evidence?.facts }, {
    path: 'a.txt',
    status: 'partial',
    count: 2,
  });
  assert.equal(Object.isFrozen(result), true);
});
