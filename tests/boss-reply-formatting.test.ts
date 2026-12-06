import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeBossReply } from '../src/runtime/organization-intent-parser.js';

test('keeps the line structure of a formatted reply', () => {
  const reply = ['### 一、目标', '- 写清交付物', '- 定验收标准', '', '### 二、拆解', '- 独立交付'].join('\n');
  assert.equal(normalizeBossReply(reply), reply);
});

test('keeps a fenced code block intact', () => {
  const reply = ['做法如下：', '```bash', 'echo hi', '```'].join('\n');
  assert.equal(normalizeBossReply(reply), reply);
});

test('collapses horizontal runs but not line breaks', () => {
  assert.equal(normalizeBossReply('a    b\n\n\n\nc'), 'a b\n\nc');
});

test('normalises CRLF', () => {
  assert.equal(normalizeBossReply('a\r\nb'), 'a\nb');
});

test('still strips other control characters', () => {
  const out = normalizeBossReply('a\u0000b\u001bc\u007fd');
  assert.equal(/[\u0000\u001b\u007f]/.test(out), false);
});

test('preserves indentation inside a code block', () => {
  const reply = ['```', '\tindented();', '```'].join('\n');
  assert.equal(normalizeBossReply(reply), reply);
});

/**
 * A capability the Runtime really has must survive the sanitizer.
 *
 * This used to rewrite "I can read files / search the web" into a fixed
 * "not connected" line, so the Boss denied a capability it had just used.
 */
test('keeps a capability claim that the Runtime actually supports', () => {
  const reply = '我可以读取本机文件，也可以联网查网页。';
  const truth = { web: true, files: true };
  assert.equal(normalizeBossReply(reply, truth), reply);
});

test('corrects only the capability that is really absent', () => {
  const truth = { web: true, files: false };
  const out = normalizeBossReply('我可以读取本机文件，也可以联网查网页。', truth);
  assert.match(out, /没有本机文件读取能力/);
  assert.match(out, /可以.*网页|读取网页/);
  assert.doesNotMatch(out, /没有联网/);
});

test('still denies both capabilities when neither is connected', () => {
  const out = normalizeBossReply('我可以读取本机文件，也可以联网查网页。');
  assert.match(out, /没有本机文件读取能力/);
  assert.match(out, /没有联网读取能力/);
});

/**
 * A revised requirement is still a request to act.
 *
 * "改主意了：写成 final.txt 并删掉 out.txt" was answered with a plan and no
 * dispatch, so the change never happened while the Boss said it had.
 */
test('a revised requirement counts as an execution request', async () => {
  const { requestsImmediateExecution } = await import('../src/runtime/organization-intent-parser.js');
  assert.equal(requestsImmediateExecution('改主意了：不要 out.txt 了，把同样内容写成 data/final.txt，并删掉 data/out.txt。'), true);
  assert.equal(requestsImmediateExecution('改成 data/final.txt 并删除旧的'), true);
  assert.equal(requestsImmediateExecution('你好，最近怎么样'), false);
});
