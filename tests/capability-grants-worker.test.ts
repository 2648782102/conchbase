import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultWorkerGrants } from '../src/runtime/capability-grants.js';
import { createBuiltinReadTools } from '../src/runtime/tool-provider.js';

test('dynamically hired workers inherit web extraction only when the runtime registered it', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const withoutWeb = defaultWorkerGrants(readOnly, []);
  assert.equal(withoutWeb.some((grant) => grant.name === 'web_extract'), false);

  const withWeb = {
    ...readOnly,
    list: () => Object.freeze([...readOnly.list(), {
      id: 'web_extract', version: 1 as const, description: 'x', sideEffect: 'external' as const,
    }]),
  };
  const grants = defaultWorkerGrants(withWeb, []);
  assert.equal(grants.some((grant) => grant.name === 'web_extract'), true);
});

test('default worker grants never include document tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const withDocuments = {
    ...readOnly,
    list: () => Object.freeze([
      ...readOnly.list(),
      ...['document_read', 'document_info', 'archive_list'].map((id) => Object.freeze({
        id, version: 1 as const, description: 'x', sideEffect: 'read' as const,
      })),
    ]),
  };
  const grants = defaultWorkerGrants(withDocuments, []);
  for (const name of ['document_read', 'document_info', 'archive_list']) {
    assert.equal(grants.some((grant) => grant.name === name), false);
  }
});

test('default worker grants never include local time tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const ids = [
    'calendar_list', 'calendar_create', 'calendar_update', 'calendar_delete',
    'reminder_list', 'reminder_create', 'reminder_snooze', 'reminder_complete',
  ];
  const withTime = {
    ...readOnly,
    list: () => Object.freeze([
      ...readOnly.list(),
      ...ids.map((id) => Object.freeze({ id, version: 1 as const, description: 'x', sideEffect: 'write' as const })),
    ]),
  };
  const grants = defaultWorkerGrants(withTime, []);
  for (const name of ids) {
    assert.equal(grants.some((grant) => grant.name === name), false);
  }
});


test('default worker grants never include local draft tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const ids = ['mail_draft_create', 'mail_draft_update', 'mail_draft_list', 'mail_draft_delete', 'message_draft_create', 'message_draft_update', 'message_draft_list', 'message_draft_delete'];
  const withDrafts = { ...readOnly, list: () => Object.freeze([...readOnly.list(), ...ids.map((id) => Object.freeze({ id, version: 1 as const, description: 'x', sideEffect: 'write' as const }))]) };
  const grants = defaultWorkerGrants(withDrafts, []);
  for (const name of ids) assert.equal(grants.some((grant) => grant.name === name), false);
});


test('default worker grants never include knowledge tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const ids = ['memory_list', 'memory_propose', 'memory_retract', 'project_status', 'project_export'];
  const withKnowledge = { ...readOnly, list: () => Object.freeze([...readOnly.list(), ...ids.map((id) => Object.freeze({ id, version: 1 as const, description: 'x', sideEffect: 'write' as const }))]) };
  const grants = defaultWorkerGrants(withKnowledge, []);
  for (const name of ids) assert.equal(grants.some((grant) => grant.name === name), false);
});


test('default worker grants never include developer tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const ids = ['diff_apply', 'test_run', 'repo_search'];
  const withDeveloper = { ...readOnly, list: () => Object.freeze([...readOnly.list(), ...ids.map((id) => Object.freeze({ id, version: 1 as const, description: 'x', sideEffect: 'write' as const }))]) };
  const grants = defaultWorkerGrants(withDeveloper, []);
  for (const name of ids) assert.equal(grants.some((grant) => grant.name === name), false);
});


test('default worker grants never include device tools', () => {
  const readOnly = createBuiltinReadTools({ root: process.cwd() });
  const ids = ['system_info', 'notify', 'clipboard_read', 'clipboard_write'];
  const withDevice = { ...readOnly, list: () => Object.freeze([...readOnly.list(), ...ids.map((id) => Object.freeze({ id, version: 1 as const, description: 'x', sideEffect: 'write' as const }))]) };
  const grants = defaultWorkerGrants(withDevice, []);
  for (const name of ids) assert.equal(grants.some((grant) => grant.name === name), false);
});
