import assert from 'node:assert/strict';
import test from 'node:test';
import { cosineSimilarity, embedText } from '../src/runtime/memory-embedding.js';
import { InMemoryAgentMemoryStore, renderMemoryIndex } from '../src/runtime/agent-memory.js';

test('embedding is deterministic and normalized', () => {
  const a = embedText('Deploy on Friday');
  const b = embedText('deploy   on friday');
  assert.ok(Math.abs(cosineSimilarity(a, b) - 1) < 1e-9, 'case and whitespace must not change the vector');
  assert.ok(cosineSimilarity(a, embedText('unrelated topic')) < 0.2, 'unrelated text must not look similar');
});

test('similar text scores higher than unrelated text', () => {
  const query = embedText('When is the deploy window?');
  const related = embedText('Deploy window is Friday after 18:00');
  const unrelated = embedText('The cat prefers wet food');
  assert.ok(cosineSimilarity(query, related) > cosineSimilarity(query, unrelated));
});

test('Chinese subword overlap is detected without tokenization', () => {
  const query = embedText('周五部署窗口是什么时候');
  const related = embedText('部署窗口在周五 18 点后');
  const unrelated = embedText('猫咪喜欢吃湿粮');
  assert.ok(cosineSimilarity(query, related) > cosineSimilarity(query, unrelated));
});

test('vector recall surfaces a paraphrase buried behind newer notes', () => {
  const store = new InMemoryAgentMemoryStore();
  store.write({ scope: 'agent', scopeId: 'a1', key: 'deploy', title: 'Deploy window', body: 'Friday after 18:00' });
  for (let index = 0; index < 12; index += 1) {
    store.write({ scope: 'agent', scopeId: 'a1', key: `k${index}`, title: `Unrelated ${index}`, body: 'nothing relevant' });
  }
  const index = renderMemoryIndex(store.list({ scope: 'agent', scopeId: 'a1' }), 3, undefined, 'when is the deploy window');
  assert.match(index, /Deploy window/);
});
