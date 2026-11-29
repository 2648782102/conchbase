import assert from 'node:assert/strict';
import test from 'node:test';
import { attentionQuestion } from '../src/runtime/boss-mode-service.js';

/**
 * A request keeps only a digest on its ledger record, so the sentence a person
 * is asked to answer has to be lifted out of the worker's output before the
 * request is recorded. These cases pin what counts as a question at all.
 */

test('a worker question is read from its ATTENTION line', () => {
  assert.equal(attentionQuestion('结果如下。\nATTENTION: 需要确认是否继续抓取。'),
    '需要确认是否继续抓取。');
  assert.equal(attentionQuestion('ATTENTION: 是否归档项目？'), '是否归档项目？');
});

test('a multi-line question stays one bounded sentence', () => {
  assert.equal(attentionQuestion('ATTENTION: 第一行\n第二行   第三行'), '第一行 第二行 第三行');
});

test('the marker has to open the text, not be mentioned inside prose', () => {
  assert.equal(attentionQuestion('我在报告里写了 ATTENTION: 这个词，但并没有提问。'), '');
  assert.equal(attentionQuestion('没有任何标记。'), '');
});

test('a question is bounded and stripped of control characters', () => {
  const long = attentionQuestion(`ATTENTION: ${'甲'.repeat(900)}`);
  assert.equal([...long].length, 600);
  assert.equal(attentionQuestion('ATTENTION: 有\u0000控制\u0007字符'), '有 控制 字符');
});

test('an empty marker yields no body rather than an empty row', () => {
  assert.equal(attentionQuestion('ATTENTION:   '), '');
});
